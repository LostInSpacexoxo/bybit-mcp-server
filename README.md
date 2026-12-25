# bybit-mcp-server

Install from GitHub with Node.js 20+ and npm.

```sh
npm install -g github:LostInSpacexoxo/bybit-mcp-server
bybit-mcp-server --version
```

Or launch directly over stdio.

```sh
npx github:LostInSpacexoxo/bybit-mcp-server
```

Version 0.1.0 provides public market data, authenticated account reads, and dry-run-first order previews for Bybit v5. It uses Siebly’s `bybit-api` (`RestClientV5`) because the SDK is straightforward to integrate: it ships typed v5 REST methods, handles HMAC request signing and mainnet/testnet/demo routing out of the box, and keeps broker attribution intact. The loopback suite compares referral headers against a direct SDK order. [SDK on npm](https://www.npmjs.com/package/bybit-api) · [SDK on GitHub](https://github.com/sieblyio/bybit-api)

## Connect an MCP client

**Claude Desktop and Cursor** use the following stdio configuration. Add it to Claude Desktop’s `claude_desktop_config.json` or Cursor’s `.cursor/mcp.json`. The client needs `npx` on its executable search path. [Claude Desktop local servers](https://modelcontextprotocol.io/docs/2026-07-28/develop/connect-local-servers) · [Cursor MCP configuration](https://cursor.com/docs/context/mcp)

```json
{
  "mcpServers": {
    "bybit": {
      "command": "npx",
      "args": ["-y", "github:LostInSpacexoxo/bybit-mcp-server", "--stdio"]
    }
  }
}
```

**Claude Code** can register the globally installed executable. [Claude Code MCP](https://code.claude.com/docs/en/mcp)

```sh
claude mcp add --transport stdio bybit -- bybit-mcp-server --stdio
```

**Codex** can launch the same executable from `config.toml`. [Codex MCP configuration](https://developers.openai.com/codex/mcp/)

```toml
[mcp_servers.bybit]
command = "bybit-mcp-server"
args = ["--stdio"]
```

**Streamable HTTP** serves MCP at `http://127.0.0.1:3000/mcp` by default when `--http` is set. Configure an MCP client with that URL. Set `BYBIT_MCP_TOKEN` in the server environment to require `Authorization: Bearer <token>` on every request. The CLI also accepts `--token`. HTTP is stateless and responds to POST requests. Keep stdin open when supervising the process. Both transports shut down on EOF, SIGINT or SIGTERM.

```sh
bybit-mcp-server --http --host 127.0.0.1 --port 3000
```

## Safety and configuration

Public tools and new-order previews work without keys. For account reads, pass `BYBIT_API_KEY` and `BYBIT_API_SECRET` to the server through its environment. Choose testnet with `BYBIT_TESTNET=true` or demo trading with `BYBIT_DEMO=true`. With neither set, the SDK defaults to mainnet. `BYBIT_BASE_URL` explicitly overrides routing for local fixtures or trusted custom endpoints. The server accepts HTTPS and loopback HTTP. Account requests to a custom endpoint carry signed authentication headers.

**Every write defaults to a preview.** A preview includes `dryRun`, the SDK `payload` and `estimatedNotionalUsd`. It can read instrument filters, prices or an existing order. Submitting requires all three conditions together:

1. Start the server with `--live`.
2. Include `"live": true` in that specific tool call.
3. Supply both API credentials in the server environment.

A live request with a missing gate returns a tool error. A successful live response includes the exchange acknowledgement under `result`. Execution and fills are asynchronous.

| CLI guard | Default | Hard ceiling | Enforcement |
| --- | ---: | ---: | --- |
| `--max-notional-usd` | 100 | 10,000 | Checks the estimated USD value of a live placement or the full amended order |
| `--max-open-orders` | 10 | 50 | Counts open orders across spot, inverse and linear settlement coins before each live placement that can increase exposure |

Cancellations and derivative `reduceOnly` exits bypass the open-order count. The notional cap still applies to exits. Writes are serialized within one process. Exchange snapshots can lag acknowledgements, and other clients can change the account between the check and submission. For a sell limit, the guard values quantity at the higher of the best bid and the limit price. A market-order estimate uses visible depth, so execution value can move before matching.

For example, these arguments to `bybit_place_order` preview a limit buy. Decimal strings preserve input precision.

```json
{"category":"spot","symbol":"BTCUSDT","side":"Buy","orderType":"Limit","qty":"0.0002","price":"50000"}
```

## Tools

Market inputs use `category` (`spot`, `linear` or `inverse`) and an uppercase `symbol`. Derivative-only tools accept `linear` and `inverse`. Monetary outputs from calculations are decimal strings. MCP returns JSON in text content and sets `isError` on tool failures.

| Tool | Inputs and behavior |
| --- | --- |
| `bybit_get_ticker` | Market. Returns the latest ticker for the symbol. |
| `bybit_get_orderbook` | Market, optional `limit` (1–200). Returns L2 bids and asks. |
| `bybit_get_klines` | Market, Bybit `interval`, optional millisecond `start`, `end`, `limit`. Returns OHLCV rows. |
| `bybit_get_funding_rate` | Perpetual market, optional history `limit`. Returns the current rate, next timestamp, recent history and simple annualized fraction using the instrument’s funding interval. |
| `bybit_get_open_interest` | Derivative market, optional `intervalTime` (default `5min`), `startTime`, `endTime`, `limit`, `cursor`. |
| `bybit_get_instrument_info` | Market. Returns tick size, quantity step, minimum quantity and quote notional, status, and maximum leverage where available. |
| `bybit_estimate_slippage` | Market, `side`, `size`, `unit` (`base` or `quoteUsd`). Walks asks for buys and bids for sells. Reports filled amounts, average price, basis points from best and whether depth covers the requested size. |
| `bybit_round_order` | Market, `qty`, optional `price` and `side`. Returns rounded values and checks for venue minima and the configured notional cap. |
| `bybit_get_wallet_balance` | Authenticated. Optional `coin`, including a comma-separated list. Returns unified account balances. |
| `bybit_get_positions` | Authenticated. Derivative market, optional `limit`, `cursor`. |
| `bybit_get_open_orders` | Authenticated. Market, optional `limit`, `cursor`. |
| `bybit_place_order` | Market, `side` (`Buy` or `Sell`), `orderType` (`Market` or `Limit`), `qty`, and `price` for limit orders. Optional `timeInForce`, `reduceOnly`, `takeProfit`, `stopLoss`, `orderLinkId`, `live`. |
| `bybit_amend_order` | Market, exactly one of `orderId` and `orderLinkId`, and at least one of `qty`, `price`, `takeProfit`, `stopLoss`. Optional `live`. Checks the existing open limit order for live changes. |
| `bybit_cancel_order` | Market and exactly one of `orderId` and `orderLinkId`. Optional `live`. |
| `bybit_cancel_all_orders` | Market, optional `live`. Cancellation is scoped to the supplied category and symbol. |

Order quantities round down. New limit buys round down and sells round up. Amendment and TP/SL prices round down. Spot market orders explicitly use base-coin quantities. Inverse order quantities denote USD contracts. USD estimates treat USD, USDT and USDC at parity and convert other quote coins through their spot USDT ticker. A market preview requires enough book depth to price the order. A keyless partial amendment reports a null estimate when an omitted field requires the existing order. Cancellations have zero new notional. [Bybit instrument filters](https://bybit-exchange.github.io/docs/v5/market/instrument) · [Bybit order parameters](https://bybit-exchange.github.io/docs/v5/order/create-order)

## Verification

Run the following from the clone. The Vitest suite starts the built server over both transports against a loopback exchange with ephemeral test credentials. Package verification requires npm registry access and `tar`. It inspects the archive, installs it in a temporary directory, then checks the installed CLI version and MCP handshake.

```sh
npm ci
npm run typecheck
npm run build
npm test
npm run verify:package
```

`npm run test:live` is the opt-in keyless check. It launches the built CLI on stdio, exercises BTCUSDT spot and linear markets, and prints a JSON summary. An unsuccessful check sets a nonzero exit status. Choose a test environment or a fixture explicitly when desired.

```sh
BYBIT_TESTNET=true npm run test:live
```

### Verified live output (2026-12-25, keyless mainnet)

```sh
$ npm run test:live
{"ok":true,"checks":["spot/get_ticker","spot/get_instrument_info","spot/get_orderbook","spot/estimate_slippage","spot/round_order","spot/place_order","linear/get_ticker","linear/get_instrument_info","linear/get_orderbook","linear/estimate_slippage","linear/round_order","linear/place_order","linear/get_funding_rate"]}
```

Verified over both stdio and Streamable HTTP (`--http --host 127.0.0.1 --port 34129 --token ...`) with real MCP JSON-RPC sessions (`initialize`, `tools/list` returning 15 tools: 11 read-only + 4 guarded write tools, and live keyless `tools/call` across `spot` BTCUSDT, `linear` BTCUSDT, and `inverse` BTCUSD):

```json
{
  "transport": "streamable-http",
  "tools": 15,
  "spotBtcLast": "50089.6",
  "linearBtcLast": "50066.50",
  "inverseBtcLast": "50038.50",
  "inverseTickSize": "0.10",
  "linearAnnualizedFunding": "-0.0014454",
  "linearOI": "70276.14999999",
  "slippage5kBps": "0",
  "roundedQty": "0.000512",
  "roundedPrice": "50000.1",
  "placePreviewDryRun": true,
  "placePreviewNotionalUsd": "25",
  "liveGateBlocked": true
}
```
