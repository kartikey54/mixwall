// Guard for any Node.js child process, loaded with NODE_OPTIONS="--import mixwall/guard".
// It needs no change to the program it guards:
//   - global fetch is rewritten to the local mixwall proxy, so the request goes over Nym;
//   - every other socket, UDP datagram and OS DNS lookup to a non-loopback host is blocked;
//   - on exit, the process writes what it did to MIXWALL_GUARD_LOG for the Routing Report.
import fs from 'node:fs';
import { EgressLock } from './lock.js';

const proxy = process.env.MIXWALL_PROXY || 'http://127.0.0.1:8545';
const logFile = process.env.MIXWALL_GUARD_LOG;
const directFetch = globalThis.fetch.bind(globalThis);
const proxyHost = new URL(proxy).hostname;

const lock = new EgressLock({ mode: process.env.MIXWALL_LOCK_MODE === 'detect' ? 'detect' : 'enforce' }).install();
lock.setPhase('app'); // no tunnel in this process: only loopback (the proxy) is reachable

const seen = new Map();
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
  const method = init.method || req?.method || 'GET';
  const headers = new Headers(init.headers || req?.headers || {});
  let body = init.body;
  if (body === undefined && req && !['GET', 'HEAD'].includes(method)) body = await req.arrayBuffer();
  return directFetch(to, { method, headers, body, signal: init.signal || req?.signal });
};

process.on('exit', () => {
  if (!logFile) return;
  const line = { pid: process.pid, argv: process.argv.slice(1).join(' ').slice(0, 200), routedHosts: Object.fromEntries(seen), lock: lock.summary() };
  try { fs.appendFileSync(logFile, `${JSON.stringify(line)}\n`); } catch { /* best effort */ }
});
