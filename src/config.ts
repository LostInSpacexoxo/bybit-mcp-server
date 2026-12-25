import { parseArgs } from 'node:util';
import { Decimal } from 'decimal.js';

export const version = '0.1.0';
export const help = `bybit-mcp-server [--stdio | --http] [options]

  --stdio                  MCP over stdin/stdout (default)
  --http                   Streamable HTTP at /mcp
  --host HOST              HTTP bind address (default 127.0.0.1)
  --port PORT              HTTP port (default 3000)
  --token TOKEN            HTTP bearer token (or BYBIT_MCP_TOKEN)
  --live                   Permit explicitly requested live writes with credentials
  --max-notional-usd USD   Maximum estimated order value (default 100, ceiling 10000)
  --max-open-orders N      Maximum open orders (default 10, ceiling 50)
  --version                Print version
  --help                   Print help`;

function bounded(value: string, label: string, max: number, integer = true) {
  if (!/^\d+(\.\d+)?$/.test(value) || new Decimal(value).lte(0) ||
      new Decimal(value).gt(max) || (integer && !new Decimal(value).isInteger())) {
    throw new Error(`${label} must be positive and at most ${max}${integer ? ' (integer)' : ''}`);
  }
  return value;
}

function flag(value: string | undefined, name: string) {
  if (value && !['true', 'false'].includes(value)) throw new Error(`${name} must be true or false`);
  return value === 'true';
}

export function config(args: string[], env: NodeJS.ProcessEnv) {
  const { values: v } = parseArgs({ args, options: {
    stdio: { type: 'boolean' }, http: { type: 'boolean' }, host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '3000' }, token: { type: 'string' }, live: { type: 'boolean' },
    'max-notional-usd': { type: 'string', default: '100' }, 'max-open-orders': { type: 'string', default: '10' },
    version: { type: 'boolean' }, help: { type: 'boolean' }
  } });
  if (v.stdio && v.http) throw new Error('Choose one transport');
  let baseUrl;
  if (env.BYBIT_BASE_URL) {
    const url = new URL(env.BYBIT_BASE_URL);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.username || url.password || url.search || url.hash ||
        !(url.protocol === 'https:' || (loopback && url.protocol === 'http:'))) {
      throw new Error('BYBIT_BASE_URL requires HTTPS or loopback HTTP and a URL without credentials or query');
    }
    baseUrl = url.href.replace(/\/$/, '');
  }
  const testnet = flag(env.BYBIT_TESTNET, 'BYBIT_TESTNET');
  const demoTrading = flag(env.BYBIT_DEMO, 'BYBIT_DEMO');
  if (testnet && demoTrading) throw new Error('Choose one of BYBIT_TESTNET and BYBIT_DEMO');
  return {
    ...v, port: v.port === '0' ? 0 : Number(bounded(v.port, '--port', 65535)), token: v.token ?? env.BYBIT_MCP_TOKEN,
    maxNotional: bounded(v['max-notional-usd'], '--max-notional-usd', 10000, false),
    maxOrders: Number(bounded(v['max-open-orders'], '--max-open-orders', 50)),
    key: env.BYBIT_API_KEY, secret: env.BYBIT_API_SECRET, baseUrl, testnet, demoTrading
  };
}
export type Config = ReturnType<typeof config>;
