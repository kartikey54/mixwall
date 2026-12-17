// In-browser routing check, as in Nym's "Routing a browser app" guide:
// leak guard on window.fetch, CSP enforcement (the RPC host is not in connect-src),
// and a source-IP comparison through the mixnet and direct.
import { setupMixTunnel, mixFetch } from '@nymproject/mix-fetch';

export const RPC = 'https://data-seed-prebsc-1-s1.bnbchain.org:8545';
export const ROUTED = new Set([new URL(RPC).hostname, 'api.ipify.org']);
export const leaks = [];

export function installLeakGuard() {
  const nativeFetch = window.fetch;
  window.fetch = function guarded(input, init) {
    const url = input instanceof Request ? input.url : String(input);
    const host = new URL(url, location.href).hostname;
    if (ROUTED.has(host) && !(init && init.__directBaseline)) leaks.push(url);
    return nativeFetch.call(this, input, init);
  };
}

let tunnel;
export function ensureTunnel() {
  tunnel ??= setupMixTunnel({ connectTimeoutMs: 60_000 }).catch((e) => { tunnel = undefined; throw e; });
  return tunnel;
}

const rpcBody = (method, params = []) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });

// The first request after setup pays DNS, TCP and TLS inside the tunnel; retry it once.
async function once(fn) {
  try { return await fn(); } catch { return fn(); }
}

export async function rpcViaMixnet(method, params) {
  const t0 = performance.now();
  const r = await once(() => mixFetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: rpcBody(method, params) }));
  const j = await r.json();
  return { result: j.result, ms: Math.round(performance.now() - t0) };
}

export async function ipViaMixnet() {
  const r = await mixFetch('https://api.ipify.org');
  return (await r.text()).trim();
}

export async function ipDirect() {
  const r = await fetch('https://api.ipify.org', { __directBaseline: true });
  return (await r.text()).trim();
}

// A direct call to the RPC host: CSP must block it, and the leak guard must log it.
export async function tryDirectRpc() {
  try {
    await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: rpcBody('eth_chainId') });
    return { blocked: false };
  } catch (e) {
    return { blocked: true, error: String(e.message || e) };
  }
}
