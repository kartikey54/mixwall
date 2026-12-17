// Local egress proxy. Any tool that can talk to a local URL gets the mixnet:
//   POST http://127.0.0.1:8545/rpc/bsc-testnet        JSON-RPC to BSC testnet over Nym
//   POST http://127.0.0.1:8545/rpc/opbnb-testnet      JSON-RPC to opBNB testnet over Nym
//   ANY  http://127.0.0.1:8545/fetch/https://host/... any HTTPS API over Nym
//   WS   ws://127.0.0.1:8545/ws/bsc-testnet          eth_subscribe etc. over a mixnet WebSocket
//   GET  http://127.0.0.1:8545/mixwall/status         tunnel, flows and lock summary
// It binds to loopback only and fails closed: no request ever falls back to the clearnet.
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { CHAINS } from './chains.js';
import { routedFetch, flows } from './sdk.js';
import { MixWebSocket } from './tunnel.js';
import { tunnelInfo } from './tunnel.js';

const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'host', 'content-length', 'content-encoding', 'accept-encoding']);
const MAX_BODY = 5 * 1024 * 1024;

export function parseTarget(reqUrl, { allowHttp = false } = {}) {
  const u = new URL(reqUrl, 'http://127.0.0.1');
  const rpc = u.pathname.match(/^\/rpc\/([a-z0-9-]+)\/?$/);
  if (rpc) {
    const chain = CHAINS[rpc[1]];
    if (!chain) return { error: 404, message: `unknown chain ${rpc[1]}; known: ${Object.keys(CHAINS).join(', ')}` };
    return { kind: 'rpc', url: chain.rpc, flow: `proxy rpc ${chain.key}` };
  }
  if (u.pathname.startsWith('/fetch/')) {
    const raw = reqUrl.slice(reqUrl.indexOf('/fetch/') + '/fetch/'.length);
    let target;
    try { target = new URL(raw); } catch { return { error: 400, message: 'bad target URL' }; }
    if (target.protocol === 'http:' && !allowHttp) return { error: 403, message: 'plain http refused: the exit gateway would read it in full (use https)' };
    if (!['https:', 'http:'].includes(target.protocol)) return { error: 400, message: 'only http(s) targets' };
    return { kind: 'fetch', url: target.toString(), flow: `proxy fetch ${target.hostname}` };
  }
  const ws = u.pathname.match(/^\/ws\/([a-z0-9-]+)\/?$/);
  if (ws) {
    const chain = CHAINS[ws[1]];
    if (!chain?.wss) return { error: 404, message: `no websocket endpoint for ${ws[1]}` };
    return { kind: 'ws', url: chain.wss, flow: `proxy websocket ${chain.key}` };
  }
  if (u.pathname === '/mixwall/status') return { kind: 'status' };
  return { error: 404, message: 'use /rpc/<chain>, /fetch/<https-url> or /mixwall/status' };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > MAX_BODY) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function createProxy({ allowHttp = false, lock = null, refused = [], fetchFor = routedFetch, WsImpl = MixWebSocket } = {}) {
  const server = http.createServer(async (req, res) => {
    const send = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    // Absolute-form requests come from clients configured with HTTP_PROXY. Refuse: they
    // expect a transparent proxy, and plain http would be readable at the exit.
    if (/^[a-z]+:\/\//i.test(req.url)) {
      refused.push({ kind: 'absolute-form', target: req.url.slice(0, 200), at: Date.now() });
      return send(403, { error: 'mixwall: point the client at /fetch/<url> or /rpc/<chain>; transparent proxying is refused' });
    }
    // DNS rebinding: a web page that resolves its own name to 127.0.0.1 sends its own Host.
    // Only loopback names are accepted. Browser-initiated requests carry an Origin: refuse them,
    // so a page the user visits cannot use the proxy as a relay.
    const hostName = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    if (!['127.0.0.1', 'localhost', '::1'].includes(hostName)) return send(403, { error: 'mixwall: loopback Host only' });
    if (req.headers.origin && req.headers.origin !== 'null') return send(403, { error: 'mixwall: browser-origin requests refused' });
    const t = parseTarget(req.url, { allowHttp });
    if (t.error) return send(t.error, { error: t.message });
    if (t.kind === 'ws') return send(426, { error: 'websocket upgrade required' });
    if (t.kind === 'status') {
      return send(200, { tunnel: tunnelInfo(), flows: flows.list(), lock: lock?.summary() ?? null, refused });
    }
    try {
      const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req);
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k.toLowerCase())) headers[k] = v;
      headers['user-agent'] = 'mixwall'; // one generic agent string for every client
      const upstream = await fetchFor(t.flow)(t.url, { method: req.method, headers, body });
      const buf = Buffer.from(await upstream.arrayBuffer());
      const out = { 'x-mixwall-route': 'mixnet' };
      upstream.headers.forEach((v, k) => { if (!HOP.has(k.toLowerCase())) out[k] = v; });
      out['content-length'] = buf.length;
      res.writeHead(upstream.status, out);
      res.end(buf);
    } catch (e) {
      send(e.status || 502, { error: `mixwall: ${e.message}`, route: 'none (failed closed)' });
    }
  });
  // CONNECT would need a raw TCP stream; the mixnet SDK exposes HTTP and WebSocket only.
  // Refuse it, loudly, rather than open the connection directly.
  server.on('connect', (req, socket) => {
    refused.push({ kind: 'CONNECT', target: req.url, at: Date.now() });
    socket.end('HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nmixwall: CONNECT refused; use /fetch/https://... so the request goes through the mixnet\n');
  });
  // WebSocket bridge: local ws:// client <-> MixWebSocket to the chain's wss:// endpoint.
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const t = parseTarget(req.url);
    const hn = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    if (!['127.0.0.1', 'localhost', '::1'].includes(hn) || (req.headers.origin && req.headers.origin !== 'null')) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    if (t.kind !== 'ws') { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
    wss.handleUpgrade(req, socket, head, (local) => {
      flows.declare(t.flow, { url: t.url, route: 'mixnet', via: 'MixWebSocket (proxy bridge)' });
      const t0 = performance.now();
      const remote = new WsImpl(t.url);
      const queue = [];
      let open = false;
      remote.addEventListener('open', () => {
        open = true;
        flows.observe(t.flow, performance.now() - t0, true);
        for (const m of queue.splice(0)) remote.send(m);
      });
      remote.addEventListener('message', (ev) => { if (local.readyState === 1) local.send(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data)); });
      remote.addEventListener('close', () => local.close());
      remote.addEventListener('error', () => { flows.observe(t.flow, performance.now() - t0, false); local.close(1011, 'mixnet websocket error'); });
      local.on('message', (data, isBinary) => {
        const m = isBinary ? data : data.toString();
        if (open) remote.send(m); else queue.push(m);
      });
      local.on('close', () => { remote.close().catch?.(() => {}); });
    });
  });
  return server;
}

export function listen(server, port = 8545, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server.address()));
  });
}
