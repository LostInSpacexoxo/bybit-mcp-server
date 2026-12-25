import { createServer } from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';

export async function exchangeFixture() {
  const key = randomBytes(16).toString('hex');
  const secret = randomBytes(32).toString('hex');
  const requests = [];
  const orders = [];
  const state = { pageSize: 50, failPath: null };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    let body = '';
    for await (const chunk of req) body += chunk;
    const params = body ? JSON.parse(body) : Object.fromEntries(url.searchParams);
    const { category, symbol = 'BTCUSDT' } = params;
    const path = url.pathname;
    const headers = req.headers;
    const signed = !path.startsWith('/v5/market/');
    const message = [headers['x-bapi-timestamp'], key, headers['x-bapi-recv-window'], body || url.search.slice(1)].join('');
    const signature = createHmac('sha256', secret).update(message).digest('hex');
    const valid = headers['x-bapi-api-key'] === key && headers['x-bapi-sign'] === signature;
    requests.push({ path, params, headers, signed, valid, method: req.method });
    const derivative = category !== 'spot';
    const inverse = category === 'inverse';
    const instrument = {
      symbol, status: 'Trading', baseCoin: 'BTC', quoteCoin: inverse ? 'USD' : 'USDT',
      priceFilter: { tickSize: '0.05' },
      lotSizeFilter: derivative
        ? { minOrderQty: inverse ? '1' : '0.001', qtyStep: inverse ? '1' : '0.001', minNotionalValue: '5' }
        : { minOrderQty: '0.001', basePrecision: '0.001', minOrderAmt: '5' },
      ...(derivative && { fundingInterval: 480, settleCoin: inverse ? 'BTC' : 'USDT', leverageFilter: { maxLeverage: '100' } })
    };
    if (state.stall?.path === path) {
      state.stall.onRequest();
      return;
    }
    if (path === state.failPath) {
      res.writeHead(503);
      res.end('Fixture unavailable');
      return;
    }
    let result;
    let retCode = 0;
    let retMsg = 'OK';
    if (signed && !valid) {
      retCode = 10004;
      retMsg = 'Invalid fixture signature';
    } else if (symbol === 'INVALID') {
      retCode = 10001;
      retMsg = 'Invalid symbol';
    } else if (path === '/v5/market/instruments-info') {
      result = { list: [instrument], nextPageCursor: '' };
    } else if (path === '/v5/market/tickers') {
      result = { list: [{ symbol, lastPrice: '100', fundingRate: '0.0001', nextFundingTime: '1900000000000' }] };
    } else if (path === '/v5/market/orderbook') {
      result = { s: symbol, a: [['100','0.5'],['102','2']], b: [['99','1'],['98','1']] };
    } else if (path === '/v5/market/funding/history') {
      result = { list: [{ symbol, fundingRate: '0.0001' }] };
    } else if (path === '/v5/order/realtime') {
      const matches = orders.filter(o => o.category === category && (!params.symbol || o.symbol === symbol)
        && (!params.settleCoin || params.settleCoin === (o.settleCoin ?? 'USDT'))
        && (!params.orderId || o.orderId === params.orderId) && (!params.orderLinkId || o.orderLinkId === params.orderLinkId));
      const offset = Number(params.cursor ?? 0);
      result = { list: matches.slice(offset, offset + state.pageSize),
        nextPageCursor: offset + state.pageSize < matches.length ? String(offset + state.pageSize) : '' };
    } else if (path === '/v5/order/create') {
      const orderId = String(orders.length + 1);
      orders.push({ ...params, orderId, orderStatus: 'New' });
      result = { orderId };
    } else if (path === '/v5/order/cancel-all') {
      orders.splice(0, orders.length, ...orders.filter(o => o.symbol !== symbol || o.category !== category));
      result = { list: [] };
    } else if (['/v5/order/amend', '/v5/order/cancel'].includes(path)) {
      result = { orderId: params.orderId };
    } else if (['/v5/account/wallet-balance','/v5/position/list','/v5/market/kline','/v5/market/open-interest'].includes(path)) {
      result = { list: [] };
    } else {
      retCode = 10001;
      retMsg = 'Unknown fixture endpoint';
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ retCode, retMsg, time: Date.now(), result }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  return { baseUrl, key, secret, requests, orders,
    state, env: { BYBIT_BASE_URL: baseUrl, BYBIT_API_KEY: key, BYBIT_API_SECRET: secret },
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); })
  };
}
