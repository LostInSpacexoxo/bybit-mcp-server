import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const exec = promisify(execFile);
const temp = await mkdtemp(join(tmpdir(), 'bybit-package-'));
const npm = process.env.npm_execpath;
async function npmRun(args, cwd) {
  return exec(process.execPath, [npm, ...args], { cwd, maxBuffer: 8 * 1024 * 1024 });
}

try {
  // Lifecycle hooks may write build logs before npm's JSON output.
  await npmRun(['run', 'build'], process.cwd());
  const pack = await npmRun(['pack', '--ignore-scripts', '--json', '--pack-destination', temp], process.cwd());
  const [artifact] = JSON.parse(pack.stdout);
  const tarball = join(temp, artifact.filename);
  const listing = (await exec('tar', ['-tzf', tarball])).stdout.trim().split('\n');
  for (const path of listing) {
    assert.match(path, /^package\/(?:LICENSE|README\.md|package\.json|npm-shrinkwrap\.json|dist\/[\w-]+\.js|scripts\/live\.mjs)$/);
    const { stdout } = await exec('tar', ['-xOzf', tarball, path], { maxBuffer: 8 * 1024 * 1024 });
    for (const local of [process.cwd(), homedir(), temp]) {
      if (local.length > 1) assert.ok(!stdout.includes(local + '/'), 'Local path in ' + path);
    }
    assert.doesNotMatch(stdout, /(?:\/(?:Users|home|workspace)\/[^\s"']+|[A-Za-z]:\\(?:Users|workspace)\\)/);
    assert.doesNotMatch(stdout, /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|npm_)[a-zA-Z0-9_]{20,}/);
    assert.doesNotMatch(stdout, /(?:BYBIT_API_(?:KEY|SECRET)|BYBIT_MCP_TOKEN)\s*["']?\s*[:=]\s*["']?[A-Za-z0-9_+/=-]{12,}/);
  }
  const install = join(temp, 'consumer');
  await mkdir(install);
  await writeFile(join(install, 'package.json'), JSON.stringify({ name: 'smoke-test', private: true }));
  await npmRun(['install', '--no-fund', '--no-audit', tarball], install);
  const command = join(install, 'node_modules', '.bin', 'bybit-mcp-server');
  const version = (await exec(command, ['--version'])).stdout.trim();
  assert.equal(version, '0.1.0');
  const client = new Client({ name: 'package-smoke', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command, args: ['--stdio'], cwd: install }));
    assert.equal(client.getServerVersion()?.version, version);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 15);
    assert.ok(tools.some(t => t.name === 'bybit_place_order'));
    console.log(JSON.stringify({ package: artifact.filename, files: listing.length, version, tools: tools.length }));
  } finally { await client.close(); }
} finally { await rm(temp, { recursive: true, force: true }); }
