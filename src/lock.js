// Egress lock: detects AND blocks any network connection that goes around the mixnet.
//
// Detection uses the net.client.socket and udp.socket diagnostics channels (the method in
// Nym's Routing Report guide). Prevention patches the socket, UDP and DNS entry points in
// this process so that, after the tunnel is up, only the tunnel's own hosts and loopback
// can be reached. A blocked attempt fails with code EMIXWALL and is recorded.
import dc from 'node:diagnostics_channel';
import net from 'node:net';
import dgram from 'node:dgram';
import dns from 'node:dns';

export const PHASES = ['setup', 'app', 'baseline', 'report'];

export function nodeSupportsSocketChannel(version = process.versions.node) {
  const [major, minor] = version.split('.').map(Number);
  if (major === 22) return minor >= 17;
  if (major === 24) return minor >= 2;
  return major >= 25;
}

export function isLoopback(host) {
  if (!host) return false;
  const h = String(host).replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost') return true;
  const v = net.isIP(h);
  if (v === 4) return /^127\./.test(h);
  if (v === 6) return h === '::1' || h === '0:0:0:0:0:0:0:1' || /^::ffff:127\./.test(h);
  return false; // a hostname such as 127.evil.example is not loopback
}

// Pull host and port out of the many shapes of Socket#connect arguments.
export function connectTarget(args) {
  let a = args;
  if (Array.isArray(a[0])) a = a[0]; // Node's internal normalized form [options, cb]
  const first = a[0];
  if (first && typeof first === 'object') {
    if (first.path) return { path: first.path };
    return { host: first.host ?? 'localhost', port: Number(first.port) };
  }
  if (typeof first === 'string' && Number.isNaN(Number(first))) return { path: first };
  return { host: typeof a[1] === 'string' ? a[1] : 'localhost', port: Number(first) };
}

export class EgressLock {
  constructor({ mode = 'enforce', extraAllowed = [] } = {}) {
    if (!['enforce', 'detect'].includes(mode)) throw new Error(`unknown lock mode ${mode}`);
    this.mode = mode;
    this.phase = 'setup';
    this.tunnelHosts = new Set();
    this.allowed = new Set(extraAllowed);
    this.events = []; // { phase, kind, host, port, action }
    this.installed = false;
    this._restore = [];
  }

  setPhase(phase) {
    if (!PHASES.includes(phase)) throw new Error(`unknown phase ${phase}`);
    this.phase = phase;
  }

  // Decide what to do with an attempt to reach host:port. Pure, so it is unit tested.
  decide(kind, host, port) {
    if (isLoopback(host)) return 'allowed';
    if (this.phase === 'setup') {
      if (kind === 'tcp') this.tunnelHosts.add(host);
      return 'tunnel';
    }
    if (this.phase === 'baseline' || this.phase === 'report') return this.phase;
    if (this.tunnelHosts.has(host) || this.allowed.has(host)) return 'tunnel';
    return this.mode === 'enforce' ? 'blocked' : 'bypass';
  }

  record(kind, host, port, action) {
    const ev = { phase: this.phase, kind, host, port, action, at: Date.now() };
    this.events.push(ev);
    return ev;
  }

  install() {
    if (this.installed) return this;
    if (!nodeSupportsSocketChannel()) {
      throw new Error(`Node.js ${process.versions.node} does not publish every socket on net.client.socket; use 22.17+ or 24.2+`);
    }
    const lock = this;

    // 1. Prevention: TCP (covers fetch, WebSocket, node:http, node:https, http2, tls).
    const origConnect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function mixwallConnect(...args) {
      const t = connectTarget(args);
      if (t.path) return origConnect.apply(this, args);
      const action = lock.decide('tcp', t.host, t.port);
      if (action === 'blocked') {
        lock.record('tcp', t.host, t.port, 'blocked');
        const err = Object.assign(new Error(`mixwall: blocked direct TCP to ${t.host}:${t.port}; it must go through the mixnet`), { code: 'EMIXWALL' });
        process.nextTick(() => this.destroy(err));
        return this;
      }
      this.__mixwall = { action, phase: lock.phase };
      return origConnect.apply(this, args);
    };
    this._restore.push(() => { net.Socket.prototype.connect = origConnect; });

    // 2. Prevention: UDP (QUIC, raw DNS).
    const origSend = dgram.Socket.prototype.send;
    dgram.Socket.prototype.send = function mixwallSend(...args) {
      const address = typeof args.at(-1) === 'function' ? args.at(-2) : args.at(-1);
      const port = args.find((x, i) => i > 0 && typeof x === 'number');
      const host = typeof address === 'string' ? address : 'connected-peer';
      const action = lock.decide('udp', host, port);
      if (action === 'blocked') {
        lock.record('udp', host, port, 'blocked');
        throw Object.assign(new Error(`mixwall: blocked direct UDP to ${host}`), { code: 'EMIXWALL' });
      }
      lock.record('udp', host, port, action);
      return origSend.apply(this, args);
    };
    this._restore.push(() => { dgram.Socket.prototype.send = origSend; });

    // 3. Prevention: operating-system DNS. A lookup leaks the hostname to the local resolver.
    const origLookup = dns.lookup;
    const origPLookup = dns.promises.lookup;
    const guardDns = (host) => {
      const action = lock.decide('dns', host, 53);
      if (action === 'blocked') {
        lock.record('dns', host, 53, 'blocked');
        return Object.assign(new Error(`mixwall: blocked OS DNS lookup of ${host}`), { code: 'EMIXWALL' });
      }
      if (action === 'bypass') lock.record('dns', host, 53, 'bypass');
      return null;
    };
    dns.lookup = function mixwallLookup(host, ...rest) {
      const err = guardDns(host);
      if (err) {
        const cb = rest.at(-1);
        if (typeof cb === 'function') return process.nextTick(() => cb(err));
        throw err;
      }
      return origLookup.call(this, host, ...rest);
    };
    dns.promises.lookup = async function mixwallPLookup(host, ...rest) {
      const err = guardDns(host);
      if (err) throw err;
      return origPLookup.call(this, host, ...rest);
    };
    this._restore.push(() => { dns.lookup = origLookup; dns.promises.lookup = origPLookup; });

    // dns.resolve*, dns.reverse, lookupService and Resolver instances use c-ares with their
    // own sockets, which neither the dgram patch nor the diagnostics channel sees. Block them.
    const isQuery = (k) => /^(resolve|reverse|lookupService)/.test(k);
    const wrapCb = (orig) => function mixwallResolve(name, ...rest) {
      const err = guardDns(String(name));
      if (err) {
        const cb = rest.at(-1);
        if (typeof cb === 'function') return process.nextTick(() => cb(err));
        throw err;
      }
      return orig.call(this, name, ...rest);
    };
    const wrapP = (orig) => async function mixwallPResolve(name, ...rest) {
      const err = guardDns(String(name));
      if (err) throw err;
      return orig.call(this, name, ...rest);
    };
    const targets = [
      [dns, wrapCb], [dns.Resolver.prototype, wrapCb],
      [dns.promises, wrapP], [dns.promises.Resolver.prototype, wrapP],
    ];
    for (const [obj, wrap] of targets) {
      for (const k of Object.getOwnPropertyNames(obj)) {
        if (!isQuery(k) || typeof obj[k] !== 'function') continue;
        const orig = obj[k];
        obj[k] = wrap(orig);
        this._restore.push(() => { obj[k] = orig; });
      }
    }

    // 4. Detection: every new client socket and UDP socket, whoever opened it.
    const onSocket = ({ socket }) => {
      const phase = lock.phase;
      let host;
      let seen = false;
      socket.once('lookup', (_e, _a, _f, name) => { host = name; });
      socket.on('connectionAttempt', (ip, port) => {
        if (seen) return;
        seen = true;
        const h = host ?? ip;
        const prev = lock.phase;
        lock.phase = phase; // classify in the phase the socket opened in
        let action = lock.decide('tcp', h, port);
        lock.phase = prev;
        if (action === 'blocked') action = 'bypass'; // a socket that got this far was not stopped
        lock.record('tcp', h, port, action);
      });
    };
    const onUdp = () => { /* send() above records the destination */ };
    dc.subscribe('net.client.socket', onSocket);
    dc.subscribe('udp.socket', onUdp);
    this._restore.push(() => { dc.unsubscribe('net.client.socket', onSocket); dc.unsubscribe('udp.socket', onUdp); });

    this.installed = true;
    return this;
  }

  uninstall() {
    while (this._restore.length) this._restore.pop()();
    this.installed = false;
  }

  // Summary for the Routing Report, part 3.
  summary() {
    const by = new Map();
    for (const e of this.events) {
      const key = `${e.kind}|${e.host}:${e.port ?? ''}|${e.phase}|${e.action}`;
      by.set(key, (by.get(key) || 0) + 1);
    }
    const rows = [...by].map(([k, count]) => {
      const [kind, target, phase, action] = k.split('|');
      return { kind, target, phase, action, count };
    });
    const bypasses = rows.filter((r) => r.action === 'bypass');
    const blocked = rows.filter((r) => r.action === 'blocked');
    return {
      mechanism: 'net.client.socket + udp.socket diagnostics channels (detection); patched Socket#connect, dgram send, dns.lookup, dns.resolve* and dns.Resolver (prevention)',
      mode: this.mode,
      tunnelHosts: [...this.tunnelHosts],
      rows,
      bypasses,
      blocked,
      pass: bypasses.length === 0,
    };
  }
}
