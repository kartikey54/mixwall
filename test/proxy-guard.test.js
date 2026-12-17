import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createProxy, listen } from '../src/proxy.js';
import { readGuardLogs } from '../src/guard-log.js';

const here = path.dirname(fileURLToPath(import.meta.url));

async function withProxy(fn) {
  const calls = [];
  const fetchFor = (flow) => async (url, init) => {
    calls.push({ flow, url, method: init.method, body: init.body ? Buffer.from(init.body).toString() : null });
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x61' }), { headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' } });
  };
  const server = createProxy({ fetchFor });
  const { port } = await listen(server, 0);
  try { await fn(port, calls); } finally { server.close(); }
}

test('proxy forwards JSON-RPC for a BNB chain and strips hop-by-hop headers', async () => {
  await withProxy(async (port, calls) => {
    const r = await fetch(`http://127.0.0.1:${port}/rpc/bsc-testnet`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-mixwall-route'), 'mixnet');
    assert.equal(r.headers.get('content-encoding'), null);
    assert.equal((await r.json()).result, '0x61');
    assert.equal(calls[0].flow, 'proxy rpc bsc-testnet');
    assert.match(calls[0].body, /eth_chainId/);
  });
});

test('proxy refuses CONNECT and absolute-form requests (fails closed)', async () => {
  await withProxy(async (port, calls) => {
    const reply = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => s.write('CONNECT bsc-dataseed.bnbchain.org:443 HTTP/1.1\r\nHost: bsc-dataseed.bnbchain.org:443\r\n\r\n'));
      let d = ''; s.on('data', (c) => { d += c; }); s.on('close', () => resolve(d)); s.on('end', () => resolve(d));
    });
    assert.match(reply, /403/);
    const abs = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => s.write('GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n'));
      let d = ''; s.on('data', (c) => { d += c; }); s.on('end', () => resolve(d));
    });
    assert.match(abs, /403/);
    assert.equal(calls.length, 0, 'nothing was forwarded');
    const st = await (await fetch(`http://127.0.0.1:${port}/mixwall/status`)).json();
    assert.deepEqual(st.refused.map((x) => x.kind), ['CONNECT', 'absolute-form']);
  });
});

test('guard routes an unmodified child process through the proxy and blocks its direct sockets', async () => {
  await withProxy(async (port, calls) => {
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mixwall-')), 'guard.jsonl');
    const script = `
      const r = await fetch('https://api.example.com/v1/price?symbol=BNBUSDT', { method: 'POST', body: 'x' });
      console.log('fetch', r.status, r.headers.get('x-mixwall-route'));
      const http = await import('node:https');
      await new Promise((res) => http.get('https://bsc-dataseed.bnbchain.org/', () => res()).on('error', (e) => { console.log('https', e.code); res(); }));
      const dns = await import('node:dns');
      try { await dns.promises.lookup('api.binance.com'); } catch (e) { console.log('dns', e.code); }
    `;
    const guard = pathToFileURL(path.join(here, '..', 'src', 'guard.js')).href;
    const out = await new Promise((resolve) => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, NODE_OPTIONS: `--import ${guard}`, MIXWALL_PROXY: `http://127.0.0.1:${port}`, MIXWALL_GUARD_LOG: log },
      });
      let stdout = '';
      p.stdout.on('data', (c) => { stdout += c; });
      p.on('exit', (code) => resolve({ stdout, code }));
    });
    assert.match(out.stdout, /fetch 200 mixnet/);
    assert.equal(calls[0].url, 'https://api.example.com/v1/price?symbol=BNBUSDT');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].body, 'x');
    assert.match(out.stdout, /https EMIXWALL/);
    assert.match(out.stdout, /dns EMIXWALL/);
    const entry = readGuardLogs(log)[0];
    assert.deepEqual(entry.routedHosts, { 'api.example.com': 1 });
    assert.ok(entry.lock.blocked.some((b) => b.target.startsWith('bsc-dataseed.bnbchain.org')));
    assert.equal(entry.lock.bypasses.length, 0);
  });
});

test('proxy bridges a local WebSocket to the chain endpoint through the mixnet socket class', async () => {
  const { WebSocket } = await import('ws');
  const sent = [];
  class FakeMixWs extends EventTarget {
    constructor(url) { super(); this.url = url; setTimeout(() => this.dispatchEvent(new Event('open')), 5); }
    send(m) {
      sent.push({ url: this.url, m });
      const ev = new Event('message');
      ev.data = JSON.stringify({ jsonrpc: '2.0', method: 'eth_subscription', params: { result: { number: '0x10' } } });
      setTimeout(() => this.dispatchEvent(ev), 5);
    }
    async close() {}
  }
  const server = createProxy({ WsImpl: FakeMixWs });
  const { port } = await listen(server, 0);
  try {
    const got = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/bsc-testnet`);
      ws.on('open', () => ws.send('{"jsonrpc":"2.0","id":1,"method":"eth_subscribe","params":["newHeads"]}'));
      ws.on('message', (d) => { ws.close(); resolve(JSON.parse(d.toString())); });
      ws.on('error', reject);
    });
    assert.equal(got.params.result.number, '0x10');
    assert.equal(sent[0].url, 'wss://bsc-testnet-rpc.publicnode.com');
    assert.match(sent[0].m, /eth_subscribe/);
  } finally {
    server.close();
  }
});

test('proxy refuses DNS-rebinding hosts and browser-origin requests', async () => {
  await withProxy(async (port, calls) => {
    const raw = (req) => new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => s.write(req));
      let d = ''; s.on('data', (c) => { d += c; }); s.on('end', () => resolve(d));
    });
    const rebind = await raw(`GET /mixwall/status HTTP/1.1\r\nHost: attacker.example:${port}\r\nConnection: close\r\n\r\n`);
    assert.match(rebind, /^HTTP\/1.1 403/);
    const fromPage = await fetch(`http://127.0.0.1:${port}/rpc/bsc-testnet`, { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' });
    assert.equal(fromPage.status, 403);
    const ok = await fetch(`http://localhost:${port}/rpc/bsc-testnet`, { method: 'POST', headers: { 'user-agent': 'my-wallet/1.2 (MacBook)' }, body: '{}' });
    assert.equal(ok.status, 200);
    assert.equal(calls.length, 1);
  });
});
