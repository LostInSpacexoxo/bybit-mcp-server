import { RestClientV5 } from 'bybit-api';
import { Decimal } from 'decimal.js';
import type { Config } from './config.js';
import type { Market } from './schema.js';

export const D = Decimal.clone({ precision: 100 });
export class ToolError extends Error {}
type Response<T> = { retCode: number, retMsg: string, result: T };

// Only return exchange codes and known-safe diagnostics. SDK errors can include signed request details.
export async function result<T>(request: Promise<Response<T>>) {
  let response;
  try {
    response = await request;
  } catch (e) {
    if (e && typeof e === 'object' && 'code' in e && typeof e.code === 'number') {
      throw new ToolError(`Bybit HTTP error ${e.code}`);
    }
    throw new ToolError('Bybit request failed during signing or transport');
  }
  if (response.retCode !== 0) {
    const reasons: Record<number, string> = { 10001: 'invalid parameters', 10003: 'invalid API key',
      10004: 'invalid signature', 10005: 'permission denied', 10006: 'rate limit exceeded' };
    throw new ToolError(`Bybit error ${response.retCode}: ${reasons[response.retCode] ?? 'request rejected'}`);
  }
  return response.result;
}

export function positive(value: Decimal.Value, field: string) {
  let n;
  try { n = new D(value); } catch { throw new ToolError(`Invalid ${field} from Bybit`); }
  if (!n.isFinite() || !n.gt(0)) throw new ToolError(`Invalid ${field} from Bybit`);
  return n;
}

export function quantize(value: Decimal.Value, step: string, up = false) {
  const quantum = positive(step, 'instrument increment');
  const units = new D(value).div(quantum);
  return (up ? units.ceil() : units.floor()).mul(quantum).toFixed();
}

export class Exchange {
  readonly sdk: RestClientV5;
  readonly authenticated: boolean;
  private readonly shutdown = new AbortController();
  private pending: Promise<unknown> = Promise.resolve();

  constructor(readonly config: Config) {
    const { key, secret, baseUrl, testnet, demoTrading } = config;
    this.authenticated = Boolean(key && secret);
    this.sdk = new RestClientV5({ baseUrl, testnet, demoTrading,
      ...(this.authenticated && { key, secret }) }, { timeout: 15000, maxRedirects: 0, signal: this.shutdown.signal });
  }

  close() {
    this.shutdown.abort();
  }

  requireAccount() {
    if (!this.authenticated) throw new ToolError('BYBIT_API_KEY and BYBIT_API_SECRET are required');
  }

  write<T>(live: boolean | undefined, action: () => Promise<T>) {
    if (!live) return action();
    if (!this.config.live) throw new ToolError('Live execution requires --live');
    this.requireAccount();
    const next = this.pending.then(action);
    this.pending = next.catch(() => {});
    return next;
  }

  async instrument(m: Market) {
    const { category, symbol } = m;
    const { list } = await result(this.sdk.getInstrumentsInfo({ category, symbol }));
    const i = list.find(i => i.symbol === m.symbol);
    if (!i) throw new ToolError('Instrument not found');
    const lot = i.lotSizeFilter;
    return {
      category, symbol, baseCoin: i.baseCoin, quoteCoin: i.quoteCoin, status: i.status, tickSize: i.priceFilter.tickSize,
      qtyStep: 'basePrecision' in lot ? lot.basePrecision : lot.qtyStep, minOrderQty: lot.minOrderQty || '0',
      minNotional: 'basePrecision' in lot ? lot.minOrderAmt : (lot.minNotionalValue ?? '0'),
      maxLeverage: 'leverageFilter' in i ? i.leverageFilter.maxLeverage : null,
      fundingIntervalMinutes: 'fundingInterval' in i ? i.fundingInterval : null
    };
  }

  async ticker({ category, symbol }: Market) {
    const { list } = category === 'spot'
      ? await result(this.sdk.getTickers({ category, symbol }))
      : await result(this.sdk.getTickers({ category, symbol }));
    const ticker = list.find(t => t.symbol === symbol);
    if (!ticker) throw new ToolError('Ticker not found');
    return ticker;
  }

  book({ category, symbol }: Market, limit = 200) {
    return result(this.sdk.getOrderbook({ category, symbol, limit }));
  }

  async usdRate(quoteCoin: string) {
    if (['USD', 'USDT', 'USDC'].includes(quoteCoin)) return new D(1);
    const ticker = await this.ticker({ category: 'spot', symbol: quoteCoin + 'USDT' });
    return positive(ticker.lastPrice, 'quote currency conversion');
  }

  async walk(m: Market, side: 'Buy' | 'Sell', size: Decimal, unit: 'base' | 'quote') {
    const snapshot = await this.book(m);
    const levels = side === 'Buy' ? snapshot.a : snapshot.b;
    let remaining = size;
    let base = new D(0);
    let quote = new D(0);
    for (const [price, qty] of levels) {
      const px = positive(price, 'book price');
      const amount = positive(qty, 'book size');
      const availableBase = m.category === 'inverse' ? amount.div(px) : amount;
      const availableQuote = m.category === 'inverse' ? amount : amount.mul(px);
      const fill = D.min(remaining, unit === 'base' ? availableBase : availableQuote);
      base = base.plus(unit === 'base' ? fill : fill.div(px));
      quote = quote.plus(unit === 'quote' ? fill : fill.mul(px));
      remaining = remaining.minus(fill);
      if (remaining.isZero()) break;
    }
    if (!base.gt(0)) throw new ToolError('Order book is empty');
    const average = quote.div(base);
    const best = positive(levels[0]![0], 'best price');
    const move = average.minus(best).div(best).mul(side === 'Buy' ? 10000 : -10000);
    return { filledBase: base.toFixed(), filledQuote: quote.toFixed(), averagePrice: average.toFixed(),
      slippageBps: move.toFixed(), complete: remaining.isZero(), bestPrice: best.toFixed() };
  }
}
