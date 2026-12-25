import { z } from 'zod';

export const category = z.enum(['spot', 'linear', 'inverse']);
export const contract = z.enum(['linear', 'inverse']);
const symbol = z.string().regex(/^[A-Z0-9][A-Z0-9_-]{0,63}$/);
export const market = { category, symbol };
export const perp = { category: contract, symbol };
export type Market = { category: z.infer<typeof category>, symbol: string };
export const side = z.enum(['Buy', 'Sell']);
export const size = z.union([
  z.string().max(40).regex(/^\d+(\.\d+)?$/).refine(v => /[1-9]/.test(v), 'Expected a positive decimal'),
  z.number().positive().min(1e-30).max(1e30)
]).describe('Positive decimal. Send a string for exact precision.');
export const live = z.boolean().optional().describe('Request a live write. Defaults to a dry-run preview.');
export const page = { limit: z.int().min(1).max(50).optional(), cursor: z.string().max(2048).optional() };
const orderId = z.string().min(1).max(64).optional();
const orderLinkId = z.string().min(1).max(36).optional();
const ids = { orderId, orderLinkId };
export const place = z.strictObject({
  ...market, side, orderType: z.enum(['Limit', 'Market']), qty: size, price: size.optional(),
  timeInForce: z.enum(['GTC', 'IOC', 'FOK', 'PostOnly']).optional(),
  reduceOnly: z.boolean().optional(), takeProfit: size.optional(), stopLoss: size.optional(), orderLinkId, live
}).refine(p => (p.orderType === 'Limit') === (p.price !== undefined), 'Supply price only for limit orders')
  .refine(p => p.reduceOnly === undefined || p.category !== 'spot', 'reduceOnly requires a derivative')
  .refine(p => !p.reduceOnly || (!p.takeProfit && !p.stopLoss), 'Reduce-only exits cannot attach TP/SL');
const oneId = (v: { orderId?: string, orderLinkId?: string }) => Boolean(v.orderId) !== Boolean(v.orderLinkId);
export const cancel = z.strictObject({ ...market, ...ids, live }).refine(oneId, 'Supply exactly one order identifier');
export const amend = z.strictObject({ ...market, ...ids, qty: size.optional(), price: size.optional(),
  takeProfit: size.optional(), stopLoss: size.optional(), live })
  .refine(oneId, 'Supply exactly one order identifier')
  .refine(v => !!(v.qty || v.price || v.takeProfit || v.stopLoss), 'Supply a change to amend');
export const round = z.strictObject({ ...market, qty: size, price: size.optional(), side: side.default('Buy') });
export const slippage = z.strictObject({ ...market, side, size, unit: z.enum(['base', 'quoteUsd']) });
