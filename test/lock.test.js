import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dns from 'node:dns';
import dgram from 'node:dgram';
import { EgressLock, connectTarget, isLoopback, nodeSupportsSocketChannel } from '../src/lock.js';

test('node version gate matches the Nym guide', () => {
  assert.equal(nodeSupportsSocketChannel('22.16.0'), false);
  assert.equal(nodeSupportsSocketChannel('22.17.0'), true);
  assert.equal(nodeSupportsSocketChannel('24.1.9'), false);
  assert.equal(nodeSupportsSocketChannel('24.2.0'), true);
  assert.equal(nodeSupportsSocketChannel('23.0.0'), false);
  assert.equal(nodeSupportsSocketChannel('26.1.0'), true);
});

test('loopback detection', () => {
  for (const h of ['localhost', '127.0.0.1', '127.8.9.1', '::1', '[::1]']) assert.ok(isLoopback(h), h);
  for (const h of ['10.0.0.1', 'bsc-dataseed.bnbchain.org', '', undefined]) assert.ok(!isLoopback(h), String(h));
});

test('connectTarget parses every Socket#connect shape', () => {
  assert.deepEqual(connectTarget([{ host: 'a.b', port: 443 }]), { host: 'a.b', port: 443 });
  assert.deepEqual(connectTarget([[{ host: 'a.b', port: '9001' }, () => {}]]), { host: 'a.b', port: 9001 });
  assert.deepEqual(connectTarget([443, 'x.y']), { host: 'x.y', port: 443 });
  assert.deepEqual(connectTarget([8080]), { host: 'localhost', port: 8080 });
  assert.deepEqual(connectTarget(['/tmp/sock']), { path: '/tmp/sock' });
  assert.deepEqual(connectTarget([{ path: '/tmp/s' }]), { path: '/tmp/s' });
});

test('decide: setup learns tunnel hosts, app blocks everything else', () => {
  const l = new EgressLock();
  assert.equal(l.decide('tcp', 'validator.nymtech.net', 443), 'tunnel');
  assert.equal(l.decide('tcp', 'gw.example', 9001), 'tunnel');
  l.setPhase('app');
  assert.equal(l.decide('tcp', 'gw.example', 9001), 'tunnel');
  assert.equal(l.decide('tcp', '127.0.0.1', 8545), 'allowed');
  assert.equal(l.decide('tcp', 'bsc-dataseed.bnbchain.org', 443), 'blocked');
  assert.equal(l.decide('dns', 'api.binance.com', 53), 'blocked');
  l.setPhase('baseline');
  assert.equal(l.decide('tcp', 'bsc-dataseed.bnbchain.org', 443), 'baseline');
  assert.throws(() => l.setPhase('nope'));
});

test('detect mode reports a bypass instead of blocking', () => {
  const l = new EgressLock({ mode: 'detect' });
  l.setPhase('app');
  assert.equal(l.decide('tcp', 'evil.example', 443), 'bypass');
});

test('installed lock blocks a real direct connection, DNS lookup and UDP send; nothing gets through', async () => {
  const lock = new EgressLock().install();
  try {
    lock.setPhase('app');
    // TCP via node:http to a non-loopback host: must fail with EMIXWALL before any packet.
    const err = await new Promise((resolve) => {
      const req = http.get('http://example.invalid:81/', () => resolve(null));
      req.on('error', resolve);
    });
    assert.equal(err?.code, 'EMIXWALL');
    // fetch too.
    await assert.rejects(fetch('https://bsc-dataseed.bnbchain.org/'), (e) => e.cause?.code === 'EMIXWALL' || /EMIXWALL|blocked/.test(String(e.cause?.message ?? e.message)));
    // OS DNS lookup.
    await assert.rejects(dns.promises.lookup('api.binance.com'), { code: 'EMIXWALL' });
    // UDP (raw DNS, QUIC).
    const u = dgram.createSocket('udp4');
    assert.throws(() => u.send(Buffer.from('x'), 53, '8.8.8.8'), { code: 'EMIXWALL' });
    u.close();
    const s = lock.summary();
    assert.equal(s.pass, true, 'nothing got through');
    assert.ok(s.blocked.length >= 4, `blocked: ${JSON.stringify(s.blocked)}`);
  } finally {
    lock.uninstall();
  }
});

test('installed lock lets loopback through', async () => {
  const srv = http.createServer((q, r) => r.end('ok'));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const lock = new EgressLock().install();
  try {
    lock.setPhase('app');
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/`);
    assert.equal(await res.text(), 'ok');
    assert.equal(lock.summary().blocked.length, 0);
  } finally {
    lock.uninstall();
    srv.close();
  }
});

test('detect mode lets a leak through but the summary fails', async () => {
  const srv = http.createServer((q, r) => r.end('ok'));
  await new Promise((r) => srv.listen(0, '0.0.0.0', r));
  const lock = new EgressLock({ mode: 'detect' }).install();
  try {
    lock.setPhase('app');
    // Treat this host as "remote": connect via a non-loopback alias of this machine is not
    // portable in CI, so simulate with decide() + record, which is what the channel does.
    lock.record('tcp', 'leak.example', 443, lock.decide('tcp', 'leak.example', 443));
    const s = lock.summary();
    assert.equal(s.pass, false);
    assert.equal(s.bypasses[0].target, 'leak.example:443');
  } finally {
    lock.uninstall();
    srv.close();
  }
});

test('a hostname that starts with 127. is not loopback', () => {
  assert.equal(isLoopback('127.evil.example'), false);
  assert.equal(isLoopback('127.0.0.53'), true);
});

test('installed lock blocks dns.resolve*, dns.reverse and Resolver instances', async () => {
  const lock = new EgressLock().install();
  try {
    lock.setPhase('app');
    await assert.rejects(dns.promises.resolve4('api.binance.com'), { code: 'EMIXWALL' });
    await assert.rejects(new dns.promises.Resolver().resolveTxt('example.com'), { code: 'EMIXWALL' });
    await new Promise((resolve) => dns.resolve('example.com', (err) => { assert.equal(err?.code, 'EMIXWALL'); resolve(); }));
    await new Promise((resolve) => new dns.Resolver().resolve6('example.com', (err) => { assert.equal(err?.code, 'EMIXWALL'); resolve(); }));
    assert.ok(lock.summary().blocked.filter((b) => b.kind === 'dns').reduce((n, b) => n + b.count, 0) >= 4);
  } finally {
    lock.uninstall();
  }
});
