import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Decimal } from 'decimal.js';

const client = new Client({ name: 'bybit-keyless-check', version: '0.1.0' });
const env = Object.fromEntries(['BYBIT_BASE_URL', 'BYBIT_TESTNET', 'BYBIT_DEMO']
  .filter(key => process.env[key]).map(key => [key, process.env[key]]));
const transport = new StdioClientTransport({ command: process.execPath,
  args: [fileURLToPath(new URL('../dist/cli.js', import.meta.url)), '--stdio'], env, stderr: 'inherit' });
const checks = [];

async function check(tool, input, validate) {
  const name = input.category + '/' + tool;
  const response = await client.callTool({ name: 'bybit_' + tool, arguments: input });
  if (response.isError) throw new Error(name + ' failed: ' + response.content[0]?.text);
  const data = JSON.parse(response.content[0].text);
  if (!validate(data)) throw new Error(name + ' returned unexpected data');
  checks.push(name);
  return data;
}

let error;
try {
  await client.connect(transport);
  for (const category of ['spot', 'linear']) {
    const market = { category, symbol: 'BTCUSDT' };
    const ticker = await check('get_ticker', market, t => new Decimal(t.lastPrice).gt(0));
    const i = await check('get_instrument_info', market, i => i.status === 'Trading' && new Decimal(i.qtyStep).gt(0));
    await check('get_orderbook', { ...market, limit: 5 }, b => b.a.length && b.b.length);
    await check('estimate_slippage', { ...market, side: 'Buy', size: '10', unit: 'quoteUsd' },
      fill => fill.complete && new Decimal(fill.filledUsd).eq(10));
    // Use venue minima even when the smallest tradable lot exceeds the default live cap.
    const qty = Decimal.max(i.minOrderQty, new Decimal(i.minNotional).mul(1.05).div(ticker.lastPrice), i.qtyStep)
      .div(i.qtyStep).ceil().mul(i.qtyStep).toFixed();
    const order = { ...market, qty, price: ticker.lastPrice, side: 'Buy' };
    const rounded = await check('round_order', order, r => r.meetsMinQty && r.meetsMinNotional);
    await check('place_order', { ...order, orderType: 'Limit' },
      p => p.dryRun === true && p.payload.qty === rounded.qty && p.payload.price === rounded.price);
    if (category === 'linear') {
      await check('get_funding_rate', market, f => new Decimal(f.annualizedRate).isFinite() && Number(f.nextFundingTime) > 0 && f.history.length);
    }
  }
} catch (e) {
  error = e instanceof Error ? e.message : 'Workflow failed';
  process.exitCode = 1;
} finally {
  await client.close();
  console.log(JSON.stringify({ ok: !error, checks, error }));
}
