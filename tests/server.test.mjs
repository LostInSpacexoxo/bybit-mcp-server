import { once } from 'node:events';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { RestClientV5 } from 'bybit-api';
import { exchangeFixture } from './fixture.mjs';

const exec = promisify(execFile);
const toolNames = ['get_ticker','get_orderbook','get_klines','get_funding_rate','get_open_interest','get_instrument_info',
  'estimate_slippage','round_order','get_wallet_balance','get_positions','get_open_orders','place_order','amend_order',
  'cancel_order','cancel_all_orders'];
const market = { category: 'spot', symbol: 'BTCUSDT' };
const order = { ...market, side: 'Buy', orderType: 'Limit', qty: '0.109999999999999999', price: '100.04999' };
const cli = 'dist/cli.js';
let fixture;
let cleanup;
beforeEach(async () => { fixture = await exchangeFixture(); cleanup = []; });
afterEach(async () => {
  try { for (const fn of cleanup.reverse()) await fn(); } finally { await fixture.close(); }
});

async function session(mode, flags = [], env = fixture.env) {
  const client = new Client({ name: 'loopback-check', version: '1' });
  let transport;
  if (mode === 'stdio') {
    transport = new StdioClientTransport({ command: process.execPath, args: [cli, ...flags], env: { ...env, BYBITTRACE: '1' } });
  } else {
    const token = randomBytes(20).toString('hex');
    const child = spawn(process.execPath, [cli, '--http', '--port', '0', ...flags], {
      env: { ...env, BYBIT_MCP_TOKEN: token }, stdio: ['pipe', 'pipe', 'pipe']
    });
    const exited = once(child, 'exit');
    cleanup.push(async () => {
      child.kill('SIGTERM');
      expect(await exited).toEqual([0, null]);
    });
    let logs = '';
    for await (const chunk of child.stderr.iterator({ destroyOnReturn: false })) {
      logs += chunk;
      if (logs.includes('/mcp')) break;
    }
    const url = new URL('http://' + logs.match(/127\.0\.0\.1:\d+\/mcp/)[0]);
    expect((await fetch(url, { method: 'POST' })).status).toBe(401);
    const headers = { Authorization: 'Bearer ' + token };
    expect((await fetch(url, { method: 'POST', headers: { ...headers, Origin: 'https://other.invalid' } })).status).toBe(403);
    transport = new StreamableHTTPClientTransport(url, { requestInit: { headers } });
  }
  const protocolErrors = [];
  client.onerror = err => protocolErrors.push(err.message);
  cleanup.push(async () => { await client.close(); expect(protocolErrors).toEqual([]); });
  await client.connect(transport);
  expect(client.getServerVersion()).toEqual({ name: 'bybit-mcp-server', version: '0.1.0' });
  async function call(name, args, expectedError) {
    const response = await client.callTool({ name: 'bybit_' + name, arguments: args });
    if (expectedError) {
      expect(response.isError).toBe(true);
      expect(response.content[0].text).toMatch(expectedError);
    } else {
      expect(response.isError, response.content[0].text).toBeFalsy();
      return JSON.parse(response.content[0].text);
    }
  }
  return { client, call };
}

describe.each(['stdio','http'])('%s transport', mode => {
  it('initializes, lists strict annotated tools and handles public and private reads', async () => {
    const { client, call } = await session(mode);
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name).sort()).toEqual(toolNames.map(n => 'bybit_' + n).sort());
    tools.forEach(t => {
      const write = /_(place|cancel|amend)_/.test(t.name);
      expect(t.annotations).toEqual({ readOnlyHint: !write, destructiveHint: write, idempotentHint: !write, openWorldHint: true });
      expect(t.inputSchema.additionalProperties).toBe(false);
    });
    expect((await call('get_ticker', market)).lastPrice).toBe('100');
    expect((await call('get_orderbook', market)).a).toHaveLength(2);
    expect(await call('get_instrument_info', market)).toMatchObject({ tickSize: '0.05', qtyStep: '0.001', minNotional: '5' });
    await call('get_klines', { ...market, interval: '15' });
    const perp = { ...market, category: 'linear' };
    expect(await call('get_funding_rate', perp)).toMatchObject({ annualizedRate: '0.1095', nextFundingTime: '1900000000000' });
    await call('get_open_interest', perp);
    await call('get_positions', perp);
    await call('get_wallet_balance', {});
    await call('get_open_orders', market);
    expect(fixture.requests.filter(r => r.signed).map(r => r.valid)).toEqual([true, true, true]);
    await call('get_funding_rate', market, /category/);
    await call('get_ticker', { ...market, extra: 1 }, /Unrecognized/);
    await call('get_ticker', { ...market, symbol: 'INVALID' }, /10001/);
  });

  it('previews without writes and signs gated orders with the native SDK referral header', async () => {
    const { call } = await session(mode, ['--live', '--max-open-orders', '1']);
    const preview = await call('place_order', order);
    expect(preview).toMatchObject({ dryRun: true, payload: { qty: '0.109', price: '100' }, estimatedNotionalUsd: '10.9' });
    const amend = { ...market, orderId: '1', qty: '0.18', price: '100' };
    await call('amend_order', amend);
    await call('cancel_order', { ...market, orderId: '1' });
    await call('cancel_all_orders', market);
    expect(fixture.requests.some(r => r.method === 'POST')).toBe(false);

    const ack = await call('place_order', { ...order, live: true });
    expect(ack).toMatchObject({ dryRun: false, payload: preview.payload, result: { orderId: '1' } });
    const wire = fixture.requests.find(r => r.method === 'POST');
    expect(wire.params).toEqual(preview.payload);
    await call('place_order', { ...order, live: true, symbol: 'ETHUSDT' }, /max-open-orders/);
    await call('place_order', { ...order, live: true, qty: '2' }, /max-notional-usd/);
    await call('amend_order', { ...market, orderId: '1', price: '1000', live: true }, /max-notional-usd/);
    await call('amend_order', { ...amend, live: true });
    await call('place_order', { ...order, category: 'linear', reduceOnly: true, live: true });
    await call('cancel_order', { ...market, orderId: '1', live: true });
    await call('cancel_all_orders', { ...market, live: true });
    // The control order goes directly through an untouched SDK instance to the same loopback server.
    const sdk = new RestClientV5({ key: fixture.key, secret: fixture.secret, baseUrl: fixture.baseUrl });
    await sdk.submitOrder(preview.payload);
    const broker = headers => Object.fromEntries(Object.entries(headers).filter(([k]) => /referer/i.test(k)));
    const expected = broker(fixture.requests.at(-1).headers);
    expect(Object.keys(expected).length).toBeGreaterThan(0);
    for (const r of fixture.requests.filter(r => r.method === 'POST')) {
      expect(broker(r.headers)).toEqual(expected);
      expect(r.valid).toBe(true);
    }
  });
});

it('requires both gates and credentials, rejects invalid limits and protects precision', async () => {
  const dry = await session('stdio');
  await dry.call('place_order', { ...order, live: true }, /--live/);
  const { call } = await session('stdio', ['--live'], { BYBIT_BASE_URL: fixture.baseUrl });
  await call('place_order', { ...order, live: true }, /BYBIT_API_KEY/);
  await call('get_wallet_balance', {}, /BYBIT_API_KEY/);
  await call('place_order', { ...order, reduceOnly: true }, /derivative/);
  await call('cancel_order', market, /identifier/);
  await call('amend_order', { ...market, orderId: '1' }, /change/);
  await call('place_order', { ...order, orderType: 'Market' }, /price/);
  expect(await call('round_order', { ...market, side: 'Sell', price: '100.000000000000000001', qty: '0.0099' }))
    .toMatchObject({ price: '100.05', qty: '0.009', estimatedNotionalUsd: '0.90045', meetsMinNotional: false });
  expect(await call('place_order', { ...market, side: 'Buy', orderType: 'Market', qty: '1' }))
    .toMatchObject({ payload: { qty: '1', marketUnit: 'baseCoin' }, estimatedNotionalUsd: '101' });
  expect(await call('estimate_slippage', { ...market, side: 'Buy', size: '1', unit: 'base' }))
    .toMatchObject({ averagePrice: '101', slippageBps: '100', complete: true });
  expect(await call('estimate_slippage', { ...market, side: 'Sell', size: '300', unit: 'quoteUsd' }))
    .toMatchObject({ filledUsd: '197', filledBase: '2', complete: false });
  expect(await call('round_order', { category: 'inverse', symbol: 'BTCUSD', qty: '15.7', price: '12345' }))
    .toMatchObject({ qty: '15', estimatedNotionalUsd: '15' });
  expect(fixture.requests.some(r => r.signed)).toBe(false);
  for (const [flag, value] of [['--max-open-orders','51'],['--max-notional-usd','10000.000000000000000001'],
    ['--max-open-orders','1.5'],['--max-notional-usd','0']]) {
    await expect(exec(process.execPath, [cli, flag, value])).rejects.toMatchObject({ code: 1 });
  }
});

it('executes the opt-in keyless script against loopback with no signed calls', async () => {
  const { stdout } = await exec(process.execPath, ['scripts/live.mjs'], { env: fixture.env });
  const summary = JSON.parse(stdout);
  expect(summary.ok).toBe(true);
  expect(summary.checks).toHaveLength(13);
  expect(fixture.requests.every(r => !r.signed && r.method === 'GET')).toBe(true);
});

it.each(['EOF','SIGTERM','SIGINT'])('closes stdio cleanly on %s', async reason => {
  const child = spawn(process.execPath, [cli], { env: fixture.env });
  const exited = once(child, 'exit');
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'shutdown-test', version: '1' }
  } }) + '\n');
  await once(child.stdout, 'data');
  if (reason === 'EOF') child.stdin.end(); else child.kill(reason);
  expect(await exited).toEqual([0, null]);
  expect(JSON.parse(output).result.serverInfo.version).toBe('0.1.0');
});

it('counts paginated orders across symbols and linear settlement coins and fails closed on read errors', async () => {
  const { call } = await session('http', ['--live', '--max-open-orders', '3']);
  fixture.state.pageSize = 1;
  fixture.orders.push({ ...order, symbol: 'ETHUSDT' }, { ...order, symbol: 'ETHBTC' },
    { ...order, category: 'linear', settleCoin: 'USDC' });
  await call('place_order', { ...order, live: true }, /max-open-orders/);
  expect(fixture.requests.some(r => r.params.cursor === '1')).toBe(true);
  expect(fixture.requests.some(r => r.params.settleCoin === 'USDC')).toBe(true);
  fixture.orders.length = 0;
  fixture.state.failPath = '/v5/order/realtime';
  await call('place_order', { ...order, live: true }, /HTTP error 503/);
  await call('place_order', { ...order, qty: '0.001', live: true }, /minimum/);
  expect(fixture.requests.every(r => r.method === 'GET')).toBe(true);
});

it('serializes competing live placements between HTTP requests', async () => {
  const { client } = await session('http', ['--live', '--max-open-orders', '1']);
  const request = { name: 'bybit_place_order', arguments: { ...order, live: true } };
  const responses = await Promise.all([client.callTool(request), client.callTool(request)]);
  expect(responses.filter(r => !r.isError)).toHaveLength(1);
  expect(responses.find(r => r.isError)?.content[0].text).toMatch(/max-open-orders/);
  expect(fixture.requests.filter(r => r.path === '/v5/order/create')).toHaveLength(1);
});

it('passes rounded derivative TP/SL and spot market unit through to the SDK', async () => {
  const { call } = await session('stdio', ['--live']);
  const derivatives = { ...order, category: 'inverse', symbol: 'BTCUSD', side: 'Sell', qty: '35.9',
    timeInForce: 'PostOnly', takeProfit: '92.038', stopLoss: '120.059', orderLinkId: 'fixture-limit', live: true };
  const { payload } = await call('place_order', derivatives);
  expect(fixture.requests.at(-1).params).toEqual(payload);
  expect(payload).toMatchObject({ qty: '35', price: '100.05', timeInForce: 'PostOnly',
    takeProfit: '92', stopLoss: '120.05', orderLinkId: 'fixture-limit' });
  await call('place_order', { ...market, qty: '0.3091', orderType: 'Market', side: 'Buy', live: true });
  expect(fixture.requests.at(-1).params).toMatchObject({ marketUnit: 'baseCoin', qty: '0.309' });
  await call('place_order', { ...market, qty: '3', orderType: 'Market', side: 'Buy', live: true }, /Insufficient/);
});

it('reports an unsuccessful keyless workflow as JSON with a nonzero exit', async () => {
  fixture.state.failPath = '/v5/market/tickers';
  await expect(exec(process.execPath, ['scripts/live.mjs'], { env: fixture.env })).rejects.toMatchObject({
    code: 1, stdout: expect.stringContaining('"ok":false')
  });
});

it('rejects a marketable sell whose execution value can exceed the cap at the best bid', async () => {
  const { call } = await session('stdio', ['--live']);
  const sell = { ...order, side: 'Sell', price: '5', qty: '2' };
  const preview = await call('place_order', sell);
  expect(preview).toMatchObject({ estimatedNotionalUsd: '198', withinNotionalCap: false, meetsMinNotional: true });
  await call('place_order', { ...sell, live: true }, /max-notional-usd/);
  fixture.orders.push({ ...sell, qty: '1', orderId: 'sell-1', orderStatus: 'New' });
  await call('amend_order', { ...market, orderId: 'sell-1', qty: '2', live: true }, /max-notional-usd/);
  expect(fixture.requests.every(r => r.method === 'GET')).toBe(true);
});

it('aborts an in-flight live preflight on stdin EOF', async () => {
  const started = new Promise(resolve => {
    fixture.state.stall = { path: '/v5/order/realtime', onRequest: resolve };
  });
  const child = spawn(process.execPath, [cli, '--live'], { env: fixture.env });
  const exited = once(child, 'exit');
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'preflight-test', version: '1' }
    } }) + '\n');
    await once(child.stdout, 'data');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'bybit_place_order', arguments: { ...order, live: true } } }) + '\n');
    await started;
    child.stdin.end();
    expect(await exited).toEqual([0, null]);
    expect(fixture.requests.every(r => r.method === 'GET')).toBe(true);
  } finally { child.kill(); }
});
