import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FlowRegistry, median, safeHost } from '../src/flows.js';
import { parseSetupLog } from '../src/tunnel.js';
import { parseTarget } from '../src/proxy.js';
import { pricesAgree } from '../agent/agent.js';
import { toMarkdown, echoIp, DOC_IP } from '../src/report.js';

test('median', () => {
  assert.equal(median([]), null);
  assert.equal(median([5]), 5);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 3);
});

test('flow registry demands a reason for clearnet', () => {
  const f = new FlowRegistry();
  assert.throws(() => f.declare('x', { url: 'https://a.b', route: 'clearnet' }), /reason/);
  f.declare('rpc', { url: 'https://rpc.example/x', route: 'mixnet' });
  f.observe('rpc', 10);
  f.observe('rpc', 0, false);
  assert.deepEqual(f.list()[0], { name: 'rpc', host: 'rpc.example', route: 'mixnet', reason: '', via: '', calls: 2, errors: 1, ms: [10] });
  assert.throws(() => f.observe('nope', 1));
  assert.equal(safeHost('not a url'), 'not a url');
});

test('setup log parsing finds the exit gateway and entry gateway', () => {
  const p = parseSetupLog([
    'Websocket to "wss://gw.example:9001/" is now open!',
    '[smolmix] IPR connected: Abc.Def@GatewayId123 (in 1.5s)',
  ]);
  assert.deepEqual(p, { ipr: 'Abc.Def@GatewayId123', exitGatewayId: 'GatewayId123', entryGateway: 'wss://gw.example:9001/' });
});

test('proxy routing table', () => {
  assert.deepEqual(parseTarget('/rpc/bsc-testnet'), { kind: 'rpc', url: 'https://data-seed-prebsc-1-s1.bnbchain.org:8545', flow: 'proxy rpc bsc-testnet' });
  assert.equal(parseTarget('/rpc/opbnb-testnet').flow, 'proxy rpc opbnb-testnet');
  assert.equal(parseTarget('/rpc/eth-mainnet').error, 404);
  assert.deepEqual(parseTarget('/fetch/https://api.example.com/v1?q=1'), { kind: 'fetch', url: 'https://api.example.com/v1?q=1', flow: 'proxy fetch api.example.com' });
  assert.equal(parseTarget('/fetch/http://plain.example/').error, 403);
  assert.equal(parseTarget('/fetch/http://plain.example/', { allowHttp: true }).kind, 'fetch');
  assert.equal(parseTarget('/fetch/ftp://x/').error, 400);
  assert.equal(parseTarget('/mixwall/status').kind, 'status');
});

test('agent pays only when price sources agree within 2%', () => {
  assert.equal(pricesAgree(440, 441), true);
  assert.equal(pricesAgree(440, 460), false);
  assert.equal(pricesAgree(0, 440), false);
  assert.equal(pricesAgree(NaN, 440), false);
});

test('echoIp falls through bad services and validates the body', async () => {
  const fake = async (url) => {
    if (url.includes('one')) return new Response('<html>blocked</html>');
    if (url.includes('two')) return new Response('nope', { status: 503 });
    return new Response(' 198.51.100.24\n');
  };
  assert.deepEqual(await echoIp(fake, ['https://one', 'https://two', 'https://three']), { service: 'https://three', ip: '198.51.100.24' });
  await assert.rejects(echoIp(fake, ['https://one']));
});

test('markdown report renders all four parts and redaction note', () => {
  const md = toMarkdown({
    title: 'T', label: 'test', startedAt: 'now', node: '24.2.0', pass: true,
    parts: { flows: { pass: true, undeclared: [] }, sourceIp: { pass: true }, bypass: { pass: true }, latency: { pass: true } },
    tunnel: { setupMs: 1, coldFirstRequestMs: 2, exitGateway: null },
    outbound: [{ flow: 'rpc', destination: 'h', route: 'mixnet', via: 'mixFetch', calls: 1, reason: '' }],
    sourceIp: { service: 'https://api.ipify.org', mixnet: '198.51.100.24', direct: DOC_IP, directRedacted: true, differ: true, mixnetIsExitGateway: true },
    bypass: { mechanism: 'm', mode: 'enforce', rows: [], children: [], bypasses: [], blocked: [], pass: true },
    latency: [{ flow: 'a', mixnetMs: 600, directMs: 100, mixnetRuns: [600], directRuns: [100] }],
    agent: { address: '0x1', payee: '0x2', e2e: true, steps: [{ name: 'payout.sent', hash: '0xabc' }] },
  });
  for (const h of ['## 1. Outbound flows: PASS', '## 2. Source IP', '## 3. Bypass check: PASS', '## 4. Latency', '6.0x', 'redacted', 'positive proof']) assert.ok(md.includes(h), h);
});
