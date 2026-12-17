// Guard for any Node.js child process, loaded with NODE_OPTIONS="--import mixwall/guard".
// It needs no change to the program it guards:
//   - global fetch is rewritten to the local mixwall proxy, so the request goes over Nym;
//   - every other socket, UDP datagram and OS DNS lookup to a non-loopback host is blocked;
//   - it keeps a snapshot of what it did at MIXWALL_GUARD_LOG.<pid>.json for the Routing Report,
//     rewritten on every event, so even a killed process leaves its record.
import { EgressLock } from './lock.js';
import { writeSnapshot } from './guard-log.js';

const proxy = process.env.MIXWALL_PROXY || 'http://127.0.0.1:8545';
const logFile = process.env.MIXWALL_GUARD_LOG;
const directFetch = globalThis.fetch.bind(globalThis);
const proxyHost = new URL(proxy).hostname;

const lock = new EgressLock({ mode: process.env.MIXWALL_LOCK_MODE === 'detect' ? 'detect' : 'enforce' }).install();
lock.setPhase('app'); // no tunnel in this process: only loopback (the proxy) is reachable

const seen = new Map();
function snapshot() {
  if (!logFile) return;
  try {
    writeSnapshot(logFile, { pid: process.pid, argv: process.argv.slice(1).join(' ').slice(0, 200), routedHosts: Object.fromEntries(seen), lock: lock.summary() });
  } catch { /* best effort */ }
}
const record = lock.record.bind(lock);
lock.record = (...a) => { const ev = record(...a); snapshot(); return ev; };
snapshot();
export function rewrite(url) {
  const u = new URL(url);
  if (u.hostname === proxyHost || u.hostname === 'localhost' || u.hostname === '127.0.0.1') return null;
  return `${proxy}/fetch/${u.toString()}`;
}

globalThis.fetch = async (input, init = {}) => {
  const req = input instanceof Request ? input : null;
  const url = req ? req.url : String(input);
  const to = rewrite(url);
  if (!to) return directFetch(input, init);
  const host = new URL(url).hostname;
  seen.set(host, (seen.get(host) || 0) + 1);
  snapshot();
  const method = init.method || req?.method || 'GET';
  const headers = new Headers(init.headers || req?.headers || {});
  let body = init.body;
  if (body === undefined && req && !['GET', 'HEAD'].includes(method)) body = await req.arrayBuffer();
  return directFetch(to, { method, headers, body, signal: init.signal || req?.signal });
};

process.on('exit', snapshot);
