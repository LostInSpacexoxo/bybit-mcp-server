import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema, CallToolRequestSchema, McpError, ErrorCode, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { version } from './config.js';
import { D, Exchange, ToolError, positive, result } from './exchange.js';
import { market, perp, side, page, live, round, slippage, place, amend, cancel } from './schema.js';
import { roundOrder, placeOrder, amendOrder, cancelOrders } from './orders.js';

function tool<S extends z.ZodObject>(name: string, description: string, schema: S,
                                    run: (input: z.output<S>) => Promise<unknown>, write = false) {
  const definition: Tool = { name: 'bybit_' + name, description,
    inputSchema: z.toJSONSchema(schema, { io: 'input', target: 'draft-7' }) as Tool['inputSchema'],
    annotations: { readOnlyHint: !write, destructiveHint: write, idempotentHint: !write, openWorldHint: true } };
  return { definition, async call(input: unknown) {
    const parsed = schema.safeParse(input);
    if (!parsed.success) throw new ToolError(parsed.error.issues.map(i => `${i.path.join('.') || 'input'}: ${i.message}`).join(', '));
    return run(parsed.data);
  } };
}

export function createServer(ex: Exchange) {
  const { sdk } = ex;
  const interval = z.enum(['1','3','5','15','30','60','120','240','360','720','D','W','M']);
  const time = z.int().nonnegative().optional();
  const limit = (max: number) => z.int().min(1).max(max).optional();
  const tools = [
    tool('get_ticker', 'Latest ticker for one symbol.', z.strictObject(market), p => ex.ticker(p)),
    tool('get_orderbook', 'Live L2 bids and asks.', z.strictObject({ ...market, limit: limit(200) }), p => ex.book(p, p.limit)),
    tool('get_klines', 'OHLCV candles. Times are Unix milliseconds.', z.strictObject({ ...market, interval,
      start: time, end: time, limit: limit(1000) }), p => result(sdk.getKline(p))),
    tool('get_funding_rate', 'Current perpetual funding, simple annualized fraction, next funding time and history.',
      z.strictObject({ ...perp, limit: limit(200) }), async ({ category, symbol, limit }) => {
        const [tickers, history, i] = await Promise.all([result(sdk.getTickers({ category, symbol })),
          result(sdk.getFundingRateHistory({ category, symbol, limit: limit ?? 8 })), ex.instrument({ category, symbol })]);
        const t = tickers.list.find(t => t.symbol === symbol);
        if (!t?.fundingRate || !t.nextFundingTime) throw new ToolError('Funding unavailable for this instrument');
        const minutes = t.fundingIntervalHour ? positive(t.fundingIntervalHour, 'funding interval').mul(60)
          : positive(i.fundingIntervalMinutes ?? 0, 'funding interval');
        return { currentRate: t.fundingRate, annualizedRate: new D(t.fundingRate).mul(525600).div(minutes).toFixed(),
          nextFundingTime: t.nextFundingTime, fundingIntervalMinutes: minutes.toFixed(), history: history.list };
      }),
    tool('get_open_interest', 'Historical derivative open interest.', z.strictObject({ ...perp,
      intervalTime: z.enum(['5min','15min','30min','1h','4h','1d']).default('5min'), startTime: time, endTime: time,
      ...page, limit: limit(200) }), p => result(sdk.getOpenInterest(p))),
    tool('get_instrument_info', 'Venue trading status, increments, minima and leverage.', z.strictObject(market), p => ex.instrument(p)),
    tool('estimate_slippage', 'Walk asks for a buy or bids for a sell. Report partial depth and slippage from best in bps.',
      slippage, async p => {
        const rate = await ex.usdRate((await ex.instrument(p)).quoteCoin);
        const size = new D(p.size);
        const fill = await ex.walk(p, p.side, p.unit === 'base' ? size : size.div(rate), p.unit === 'base' ? 'base' : 'quote');
        return { ...fill, filledUsd: new D(fill.filledQuote).mul(rate).toFixed() };
      }),
    tool('round_order', 'Round quantity and optional limit price, then check minimum quantity, notional and USD cap.',
      round, p => roundOrder(ex, p)),
    tool('get_wallet_balance', 'Read unified account balances, optionally filtered by coin.',
      z.strictObject({ coin: z.string().regex(/^[A-Z0-9]+(,[A-Z0-9]+)*$/).max(256).optional() }), p => {
        ex.requireAccount(); return result(sdk.getWalletBalance({ accountType: 'UNIFIED', ...p }));
      }),
    tool('get_positions', 'Read positions for a derivative symbol.', z.strictObject({ ...perp, ...page }), p => {
      ex.requireAccount(); return result(sdk.getPositionInfo(p));
    }),
    tool('get_open_orders', 'Read open orders for a symbol.', z.strictObject({ ...market, ...page }), p => {
      ex.requireAccount(); return result(sdk.getActiveOrders({ ...p, openOnly: 0 }));
    }),
    tool('place_order', 'Preview or submit a guarded limit or market order. Spot market quantity is in base coin.',
      place, p => placeOrder(ex, p), true),
    tool('amend_order', 'Preview or amend an open limit order by exactly one identifier. Prices round down.',
      amend, p => amendOrder(ex, p), true),
    tool('cancel_order', 'Preview or cancel one order by exactly one identifier.', cancel, p => cancelOrders(ex, p, false), true),
    tool('cancel_all_orders', 'Preview or cancel orders scoped to a single category and symbol.', z.strictObject({ ...market, live }),
      p => cancelOrders(ex, p, true), true)
  ];
  const server = new Server({ name: 'bybit-mcp-server', version }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: tools.map(t => t.definition) }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const t = tools.find(t => t.definition.name === params.name);
    if (!t) throw new McpError(ErrorCode.InvalidParams, 'Unknown tool');
    try {
      const data = await t.call(params.arguments ?? {});
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: e instanceof ToolError ? e.message : 'Invalid or missing data from Bybit' }] };
    }
  });
  return server;
}
