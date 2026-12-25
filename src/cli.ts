#!/usr/bin/env node
import { once } from 'node:events';
import { createHash, timingSafeEqual } from 'node:crypto';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { config, help, version } from './config.js';

async function main() {
  const options = config(process.argv.slice(2), process.env);
  if (options.version || options.help) {
    console.log(options.help ? help : version);
    return;
  }
  // The SDK reads this debug setting at module load and would print signed requests to stdout.
  delete process.env.BYBITTRACE;
  const { Exchange } = await import('./exchange.js');
  const { createServer } = await import('./server.js');
  const exchange = new Exchange(options);
  let stop: () => Promise<void>;
  if (options.http) {
    const app = createMcpExpressApp({ host: options.host });
    const digest = (s: string) => createHash('sha256').update(s).digest();
    app.all('/mcp', (req, res, next) => {
      if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
        res.sendStatus(403); return;
      }
      if (options.token && !timingSafeEqual(digest(req.headers.authorization ?? ''), digest('Bearer ' + options.token))) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        res.sendStatus(401); return;
      }
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        res.sendStatus(405); return;
      }
      next();
    });
    app.post('/mcp', async (req, res) => {
      const server = createServer(exchange);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.once('close', () => { void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    });
    const listener = app.listen(options.port, options.host);
    await once(listener, 'listening');
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('Missing TCP address');
    console.error(`Streamable HTTP listening on ${options.host}:${address.port}/mcp`);
    stop = () => new Promise(resolve => {
      listener.close(() => resolve());
      listener.closeAllConnections();
    });
  } else {
    const server = createServer(exchange);
    await server.connect(new StdioServerTransport());
    stop = () => server.close();
  }
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    exchange.close();
    await stop();
    process.stdin.pause();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  process.stdin.once('end', shutdown);
  if (!process.stdin.isTTY) process.stdin.resume();
}

main().catch(e => {
  // Argument parser errors can quote arbitrary argv text. Keep startup diagnostics credential-free.
  console.error(e instanceof Error && (e.message.startsWith('--max-') || e.message.startsWith('BYBIT_'))
    ? e.message : 'Unable to start bybit-mcp-server. Check --help, environment and bind address.');
  process.exitCode = 1;
});
