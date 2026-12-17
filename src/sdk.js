// SDK: drop-in transports so BNB Chain libraries send everything through the mixnet.
import { http, createPublicClient, createWalletClient } from 'viem';
import { FetchRequest, JsonRpcProvider } from 'ethers';
import { bringUp, mixFetch, mixGetUrl, MixWebSocket } from './tunnel.js';
import { FlowRegistry, safeHost } from './flows.js';

export const flows = new FlowRegistry();
export const directFetch = globalThis.fetch.bind(globalThis);

const DEFAULT_TIMEOUT = Number(process.env.MIXWALL_TIMEOUT_MS || 60_000);

function withTimeout(p, ms, what) {
  let t;
  return Promise.race([
    p,
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`mixwall: ${what} timed out after ${ms} ms`)), ms); }),
  ]).finally(() => clearTimeout(t));
}

// fetch() over the mixnet, recorded as a named flow. Fails closed: no clearnet fallback.
export function routedFetch(flow, { timeoutMs = DEFAULT_TIMEOUT } = {}) {
  return async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url ?? String(input);
    flows.declare(flow, { url, route: 'mixnet', via: 'mixFetch' });
    const t0 = performance.now();
    try {
      const res = await withTimeout(mixFetch(input, init), timeoutMs, `${flow} ${safeHost(url)}`);
      flows.observe(flow, performance.now() - t0, true);
      return res;
    } catch (e) {
      flows.observe(flow, performance.now() - t0, false);
      throw e;
    }
  };
}

// viem transport. Usage: createPublicClient({ chain: bscTestnet, transport: mixTransport(url, 'bsc-rpc') })
export function mixTransport(url, flow = `rpc ${safeHost(url)}`, opts = {}) {
  return http(url, { fetchFn: routedFetch(flow, opts), retryCount: 1, timeout: DEFAULT_TIMEOUT, ...opts.http });
}

export function mixPublicClient(chain, url, flow) {
  return createPublicClient({ chain, transport: mixTransport(url, flow) });
}

export function mixWalletClient(chain, url, account, flow) {
  return createWalletClient({ chain, account, transport: mixTransport(url, flow) });
}

// ethers v6 provider whose every request goes through mixGetUrl.
export function mixEthersProvider(url, chainId, flow = `rpc ${safeHost(url)} (ethers)`) {
  flows.declare(flow, { url, route: 'mixnet', via: 'mixGetUrl' });
  const req = new FetchRequest(url);
  req.timeout = DEFAULT_TIMEOUT;
  req.getUrlFunc = async (r, signal) => {
    const t0 = performance.now();
    try {
      const out = await mixGetUrl(r, signal);
      flows.observe(flow, performance.now() - t0, true);
      return out;
    } catch (e) {
      flows.observe(flow, performance.now() - t0, false);
      throw e;
    }
  };
  return new JsonRpcProvider(req, chainId, { staticNetwork: true, batchMaxCount: 1, cacheTimeout: -1 });
}

// One JSON-RPC subscription over a mixnet WebSocket. Resolves with the first notification.
export async function mixSubscribeOnce(wssUrl, flow, method = 'newHeads', { timeoutMs = DEFAULT_TIMEOUT } = {}) {
  flows.declare(flow, { url: wssUrl, route: 'mixnet', via: 'MixWebSocket' });
  const t0 = performance.now();
  const ws = new MixWebSocket(wssUrl);
  try {
    const first = await withTimeout(new Promise((resolve, reject) => {
      ws.addEventListener('error', () => reject(new Error(`websocket error ${safeHost(wssUrl)}`)));
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data));
        if (msg.method === 'eth_subscription') resolve(msg.params.result);
      });
      ws.opened().then(() => ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_subscribe', params: [method] })), reject);
    }), timeoutMs, `${flow} subscribe`);
    flows.observe(flow, performance.now() - t0, true);
    return first;
  } catch (e) {
    flows.observe(flow, performance.now() - t0, false);
    throw e;
  } finally {
    ws.close().catch(() => {});
  }
}

// Replace globalThis.fetch so any library that uses fetch is routed. Loopback stays local,
// and so do the tunnel's own hosts (the SDK may refresh its topology with fetch).
export function installGlobalFetch({ flowFor = (url) => `fetch ${safeHost(url)}`, passthroughHosts = new Set() } = {}) {
  const routed = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url ?? String(input);
    const host = safeHost(url);
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || passthroughHosts.has(host)) return directFetch(input, init);
    return routedFetch(flowFor(url))(input, init);
  };
  globalThis.fetch = routed;
  return () => { globalThis.fetch = directFetch; };
}

export { bringUp };
