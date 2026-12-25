import type { z } from 'zod';
import type { GetAccountOrdersParamsV5 } from 'bybit-api';
import { D, Exchange, ToolError, positive, quantize, result } from './exchange.js';
import type { Market, place, amend, round } from './schema.js';

type Instrument = Awaited<ReturnType<Exchange['instrument']>>;

async function valuation(ex: Exchange, instrument: Instrument, qty: string, side: 'Buy' | 'Sell', price?: string) {
  let quote;
  if (instrument.category === 'inverse') {
    quote = new D(qty); // Inverse contract quantity is USD face value.
  } else if (price !== undefined || new D(qty).isZero()) {
    quote = new D(qty).mul(price ?? 0);
  } else {
    const fill = await ex.walk(instrument, side, new D(qty), 'base');
    if (!fill.complete) throw new ToolError('Insufficient order book depth to value market order');
    quote = new D(fill.filledQuote);
  }
  // A marketable sell can execute above its limit. A low limit must not understate the USD guard.
  let capQuote = quote;
  if (price && side === 'Sell' && instrument.category !== 'inverse') {
    const bestBid = (await ex.book(instrument, 1)).b[0];
    if (bestBid) capQuote = D.max(quote, positive(bestBid[0], 'best bid').mul(qty));
  }
  const usd = capQuote.mul(await ex.usdRate(instrument.quoteCoin));
  return { estimatedNotionalUsd: usd.toFixed(), meetsMinNotional: quote.gte(instrument.minNotional),
    meetsMinQty: new D(qty).gt(0) && new D(qty).gte(instrument.minOrderQty),
    withinNotionalCap: usd.lte(ex.config.maxNotional) };
}

function checkOrder(i: Instrument, checks: Awaited<ReturnType<typeof valuation>>) {
  if (i.status !== 'Trading') throw new ToolError('Instrument is not trading');
  if (!checks.meetsMinQty || !checks.meetsMinNotional) throw new ToolError('Order below venue minimum quantity or notional');
  if (!checks.withinNotionalCap) throw new ToolError('Order exceeds --max-notional-usd');
}

function roundPrice(price: string | number, i: Instrument, up = false) {
  const rounded = quantize(price, i.tickSize, up);
  if (!new D(rounded).gt(0)) throw new ToolError('Price rounds to zero');
  return rounded;
}

function roundedTriggers(p: { takeProfit?: string | number, stopLoss?: string | number }, i: Instrument) {
  return { ...(p.takeProfit !== undefined && { takeProfit: roundPrice(p.takeProfit, i) }),
    ...(p.stopLoss !== undefined && { stopLoss: roundPrice(p.stopLoss, i) }) };
}

export async function roundOrder(ex: Exchange, p: z.infer<typeof round>) {
  const i = await ex.instrument(p);
  const qty = quantize(p.qty, i.qtyStep);
  const price = p.price === undefined ? undefined : roundPrice(p.price, i, p.side === 'Sell');
  return { qty, price, ...await valuation(ex, i, qty, p.side, price) };
}

async function pages<T>(fetch: (cursor?: string) => Promise<{ list: T[], nextPageCursor?: string }>,
                         visit: (list: T[]) => void) {
  const seen = new Set<string>();
  let cursor;
  do {
    const page = await fetch(cursor);
    visit(page.list);
    cursor = page.nextPageCursor;
    if (cursor && seen.has(cursor)) throw new ToolError('Bybit repeated a pagination cursor');
    if (cursor) seen.add(cursor);
  } while (cursor);
}

async function enforceOpenOrderCap(ex: Exchange) {
  let count = 0;
  async function countScope(scope: GetAccountOrdersParamsV5) {
    await pages(cursor => result(ex.sdk.getActiveOrders({ ...scope, openOnly: 0, limit: 50, cursor })), list => {
      count += list.length;
      if (count >= ex.config.maxOrders) throw new ToolError('Open order count reached --max-open-orders');
    });
  }
  await countScope({ category: 'spot' });
  await countScope({ category: 'inverse' });
  // Linear queries require a settlement coin or symbol. Discover settlement coins across all pages.
  const coins = new Set(['USDT', 'USDC']);
  await pages(cursor => result(ex.sdk.getInstrumentsInfo({ category: 'linear', limit: 1000, cursor })), list => {
    for (const i of list) {
      if (!i.settleCoin) throw new ToolError('Missing linear settlement coin');
      coins.add(i.settleCoin);
    }
  });
  for (const settleCoin of coins) await countScope({ category: 'linear', settleCoin });
}

export function placeOrder(ex: Exchange, p: z.infer<typeof place>) {
  return ex.write(p.live, async () => {
    const { live, category, symbol, side, orderType, timeInForce, orderLinkId, reduceOnly } = p;
    const i = await ex.instrument(p);
    const qty = quantize(p.qty, i.qtyStep);
    const price = p.price === undefined ? undefined : roundPrice(p.price, i, side === 'Sell');
    const payload = { category, symbol, side, orderType, qty, price, orderLinkId, timeInForce, reduceOnly,
      ...(category === 'spot' && orderType === 'Market' && { marketUnit: 'baseCoin' as const }),
      ...roundedTriggers(p, i) };
    const checks = await valuation(ex, i, qty, side, price);
    const preview = { dryRun: !live, payload, ...checks };
    if (!live) return preview;
    checkOrder(i, checks);
    if (!reduceOnly) await enforceOpenOrderCap(ex);
    return { ...preview, result: await result(ex.sdk.submitOrder(payload)) };
  });
}

export function amendOrder(ex: Exchange, p: z.infer<typeof amend>) {
  return ex.write(p.live, async () => {
    const { live, category, symbol, orderId, orderLinkId } = p;
    const identity = { category, symbol, orderId, orderLinkId };
    const i = await ex.instrument(p);
    const qty = p.qty === undefined ? undefined : quantize(p.qty, i.qtyStep);
    const price = p.price === undefined ? undefined : roundPrice(p.price, i);
    const payload = { ...identity, price, qty, ...roundedTriggers(p, i) };
    // A keyless preview cannot know the resting side. Use the conservative sell valuation.
    let side: 'Buy' | 'Sell' = 'Sell';
    let effectiveQty = qty;
    let effectivePrice = price;
    if (live || (ex.authenticated && (!qty || !price))) {
      const current = (await result(ex.sdk.getActiveOrders(identity))).list.find(o => o.symbol === symbol &&
        (orderId ? o.orderId === orderId : o.orderLinkId === orderLinkId));
      if (!current || current.orderType !== 'Limit' || !['New', 'PartiallyFilled', 'Untriggered'].includes(current.orderStatus)) {
        throw new ToolError('Amendment requires an open limit order');
      }
      side = current.side;
      effectiveQty ??= positive(current.qty, 'existing order quantity').toFixed();
      effectivePrice ??= positive(current.price, 'existing order price').toFixed();
    }
    const checks = effectiveQty && (effectivePrice || category === 'inverse')
      ? await valuation(ex, i, effectiveQty, side, effectivePrice) : undefined;
    const preview = { dryRun: !live, payload, estimatedNotionalUsd: null as string | null, ...checks };
    if (!live) return preview;
    if (!checks) throw new ToolError('Cannot value amended order');
    checkOrder(i, checks);
    return { ...preview, result: await result(ex.sdk.amendOrder(payload)) };
  });
}

export function cancelOrders(ex: Exchange, p: Market & { live?: boolean, orderId?: string, orderLinkId?: string }, all: boolean) {
  const { live, ...payload } = p;
  return ex.write(live, async () => {
    const preview = { dryRun: !live, estimatedNotionalUsd: '0', payload };
    if (!live) return preview;
    const ack = all ? await result(ex.sdk.cancelAllOrders(payload)) : await result(ex.sdk.cancelOrder(payload));
    return { ...preview, result: ack };
  });
}
