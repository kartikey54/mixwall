// Builds the Routing Report in the four-part format from Nym's docs
// (nym.com/docs/developers/routing-report): outbound flows, source IP, bypass check, latency.
// It runs the real agent over the mixnet, then the same flows direct as a baseline,
// and exits non-zero when any part fails. CI runs it on every push.
import fs from 'node:fs';
import path from 'node:path';
import { createPublicClient, http, keccak256 } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { JsonRpcProvider } from 'ethers';
import { EgressLock } from './lock.js';
import { readGuardLogs } from './guard-log.js';
import { bringUp, tunnelInfo } from './tunnel.js';
import { flows, directFetch, routedFetch, mixPublicClient, mixWalletClient, mixEthersProvider, mixSubscribeOnce, installGlobalFetch } from './sdk.js';
import { median, safeHost } from './flows.js';
import { BSC_TESTNET, OPBNB_TESTNET, ECHO_SERVICES, NYM_API, PRICE_API, CONTRACTS } from './chains.js';
import { runAgent, readChainlink, aggregatorAbi } from '../agent/agent.js';

export const DOC_IP = '203.0.113.7';
const IP_RE = /^(\d{1,3}\.){3}\d{1,3}$|^[0-9a-f]*:[0-9a-f:.]+$/i;

export async function echoIp(fetchFn, services = ECHO_SERVICES) {
  let lastErr;
  for (const svc of services) {
    try {
      const r = await fetchFn(svc, { signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error(`${svc} HTTP ${r.status}`);
      const ip = (await r.text()).trim();
      if (!IP_RE.test(ip)) throw new Error(`${svc} returned a non-IP body`);
      return { service: svc, ip };
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

export async function timeRuns(fn, runs) {
  const ms = [];
  let errors = 0;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    try { await fn(); ms.push(performance.now() - t0); } catch { errors += 1; }
  }
  return { median: median(ms), runs: ms.map(Math.round), errors };
}

// Find the exit gateway the tunnel used in Nym's public topology and return its IPs.
export async function lookupGateway(fetchFn, gatewayId) {
  if (!gatewayId) return null;
  const r = await fetchFn(`${NYM_API}/api/v1/nym-nodes/described?per_page=2000`, { signal: AbortSignal.timeout(30_000) });
  const j = await r.json();
  const node = (j.data || j).find((n) => n?.description?.host_information?.keys?.ed25519 === gatewayId);
  if (!node) return null;
  const hi = node.description.host_information;
  return { nodeId: node.node_id, hostname: hi.hostname, ips: hi.ip_address, location: node.description.auxiliary_details?.location ?? null };
}

function directSubscribeOnce(wssUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wssUrl);
    const t = setTimeout(() => { ws.close(); reject(new Error('timeout')); }, 60_000);
    ws.onopen = () => ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_subscribe', params: ['newHeads'] }));
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.method === 'eth_subscription') { clearTimeout(t); ws.close(); resolve(m.params.result); }
    };
    ws.onerror = () => { clearTimeout(t); reject(new Error('ws error')); };
  });
}

export async function buildReport({
  runs = 3, broadcast = true, plantLeak = false, redact = true, lockMode = 'enforce',
  outDir = 'reports', guardLog = null, label = 'local', log = console.error,
} = {}) {
  const startedAt = new Date().toISOString();
  const lock = new EgressLock({ mode: lockMode }).install();

  // ---- Tunnel setup (the only phase where new hosts are allowed) ----
  log('[mixwall] bringing up the Nym mixnet tunnel...');
  await bringUp();
  const tunnel = tunnelInfo();
  log(`[mixwall] tunnel ready in ${tunnel.setupMs} ms; exit ${tunnel.exitGatewayId}`);
  lock.setPhase('app');
  const restoreFetch = installGlobalFetch({ passthroughHosts: lock.tunnelHosts });

  // ---- App phase: everything through the mixnet ----
  const keyHex = process.env.MIXWALL_AGENT_KEY || generatePrivateKey();
  const account = privateKeyToAccount(keyHex.startsWith('0x') ? keyHex : `0x${keyHex}`);
  const payee = process.env.MIXWALL_PAYEE || privateKeyToAccount(keccak256(account.address)).address;
  const mix = {
    bsc: mixPublicClient(BSC_TESTNET.chain, BSC_TESTNET.rpc, 'BSC testnet JSON-RPC (viem)'),
    bscWallet: mixWalletClient(BSC_TESTNET.chain, BSC_TESTNET.rpc, account, 'BSC testnet JSON-RPC (viem)'),
    ethers: mixEthersProvider(BSC_TESTNET.rpc, BSC_TESTNET.chainId, 'BSC testnet JSON-RPC (ethers)'),
    opbnb: mixPublicClient(OPBNB_TESTNET.chain, OPBNB_TESTNET.rpc, 'opBNB testnet JSON-RPC (viem)'),
    fetch: routedFetch('Binance market data API'),
    subscribe: () => mixSubscribeOnce(BSC_TESTNET.wss, 'BSC testnet newHeads (WebSocket)'),
  };

  log('[mixwall] first request after setup (cold: DNS, TCP and TLS inside the tunnel)...');
  const cold = await timeRuns(() => mix.bsc.getChainId(), 1);

  log('[mixwall] running the BNB agent wallet over the mixnet...');
  let agent;
  try {
    agent = await runAgent(mix, { account, payee, broadcast, log: (n, d) => log(`  agent ${n} ${JSON.stringify(d)}`) });
  } catch (e) {
    agent = { error: e.message, steps: [] };
  }

  log('[mixwall] source IP through the mixnet...');
  let viaMixnet = null;
  try { viaMixnet = await echoIp(routedFetch('Echo service (source-IP check)')); } catch (e) { viaMixnet = { error: e.message }; }

  // Latency flows: same call, through the mixnet now and direct in the baseline phase.
  const direct = {
    bsc: createPublicClient({ chain: BSC_TESTNET.chain, transport: http(BSC_TESTNET.rpc, { fetchFn: directFetch }) }),
    ethers: new JsonRpcProvider(BSC_TESTNET.rpc, BSC_TESTNET.chainId, { staticNetwork: true, batchMaxCount: 1, cacheTimeout: -1 }),
    opbnb: createPublicClient({ chain: OPBNB_TESTNET.chain, transport: http(OPBNB_TESTNET.rpc, { fetchFn: directFetch }) }),
  };
  const latencyFlows = [
    { name: 'BSC eth_blockNumber (viem)', mix: () => mix.bsc.getBlockNumber({ cacheTime: 0 }), direct: () => direct.bsc.getBlockNumber({ cacheTime: 0 }) },
    { name: 'BSC Chainlink BNB/USD eth_call', mix: () => readChainlink(mix.bsc), direct: () => readChainlink(direct.bsc) },
    { name: 'BSC eth_getBalance (ethers)', mix: () => mix.ethers.getBalance(account.address), direct: () => direct.ethers.getBalance(account.address) },
    { name: 'opBNB eth_blockNumber (viem)', mix: () => mix.opbnb.getBlockNumber({ cacheTime: 0 }), direct: () => direct.opbnb.getBlockNumber({ cacheTime: 0 }) },
    { name: 'Binance BNBUSDT price (HTTPS GET)', mix: () => mix.fetch(PRICE_API).then((r) => r.json()), direct: () => directFetch(PRICE_API).then((r) => r.json()) },
    { name: 'BSC newHeads first event (WSS, includes wait for next block)', mix: () => mix.subscribe(), direct: () => directSubscribeOnce(BSC_TESTNET.wss) },
  ];
  log(`[mixwall] latency through the mixnet (${runs} runs per flow)...`);
  for (const f of latencyFlows) f.mixnet = await timeRuns(f.mix, runs);

  if (plantLeak) {
    // Deliberate bug for the negative test: a direct request in the app phase.
    log('[mixwall] PLANTED LEAK: direct fetch to bsc-dataseed.bnbchain.org');
    try { await directFetch('https://bsc-dataseed.bnbchain.org', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }); } catch { /* blocked in enforce mode */ }
  }

  // ---- Baseline phase: direct requests, after every app flow (socket-reuse caveat) ----
  lock.setPhase('baseline');
  log('[mixwall] baseline: the same flows without the mixnet...');
  let directIp = null;
  try { directIp = await echoIp(directFetch, viaMixnet?.service ? [viaMixnet.service, ...ECHO_SERVICES] : ECHO_SERVICES); } catch (e) { directIp = { error: e.message }; }
  for (const f of latencyFlows) f.direct = await timeRuns(f.direct, runs);

  // ---- Report phase: read Nym's public topology to name the exit gateway ----
  lock.setPhase('report');
  let gateway = null;
  try { gateway = await lookupGateway(directFetch, tunnel.exitGatewayId); } catch { gateway = null; }
  restoreFetch();

  // ---- Assemble ----
  const lockSummary = lock.summary();
  const childLogs = readGuardLogs(guardLog);
  const childBypass = childLogs.flatMap((c) => [...c.lock.bypasses, ...c.lock.blocked]);
  const ipDiffer = Boolean(viaMixnet?.ip && directIp?.ip && viaMixnet.ip !== directIp.ip);
  const family = (ip) => (ip?.includes(':') ? 6 : 4);
  const sameFamily = Boolean(viaMixnet?.ip && directIp?.ip && family(viaMixnet.ip) === family(directIp.ip));
  const exitMatch = Boolean(gateway?.ips?.includes(viaMixnet?.ip));
  const timed = latencyFlows.filter((f) => f.mixnet.median != null && f.direct.median != null);
  const e2e = ['payout.receipt', 'bep20.wrap.receipt'].every((n) => agent.steps?.some((s) => s.name === n && s.status === 'success'));

  const appHosts = new Set(lockSummary.rows.filter((r) => r.phase === 'app').map((r) => r.target.split(':')[0]));
  const outbound = [
    ...flows.list().map((f) => ({ flow: f.name, destination: f.host, route: 'mixnet', via: f.via, calls: f.calls, errors: f.errors, reason: '' })),
    { flow: 'Nym topology and exit discovery (nym-api)', destination: safeHost(NYM_API), route: 'clearnet', reason: 'The tunnel itself: the client needs the topology before it can send a packet into the mixnet.' },
    { flow: 'Entry gateway connection', destination: tunnel.entryGateway ? safeHost(tunnel.entryGateway) : 'entry gateway', route: 'clearnet', reason: 'The tunnel itself: carries the Sphinx packets. The gateway sees our IP, not the destinations.' },
    { flow: 'Direct baselines (echo service, BSC, opBNB, Binance, WSS)', destination: 'same hosts as above', route: 'clearnet', reason: 'Measurement only: run in a separate baseline phase after every app flow, to compare source IP and latency.' },
    { flow: 'Exit gateway lookup for this report', destination: safeHost(NYM_API), route: 'clearnet', reason: 'Report tooling only: reads public topology after the agent finished, to name the exit gateway.' },
  ];
  for (const c of childLogs) {
    for (const [host, n] of Object.entries(c.routedHosts)) outbound.push({ flow: `child process: ${c.argv.slice(0, 60)}`, destination: host, route: 'mixnet', via: 'mixwall guard -> local proxy', calls: n, reason: '' });
  }
  const declared = new Set([...outbound.map((o) => o.destination), ...lockSummary.tunnelHosts]);
  const undeclared = [...appHosts].filter((h) => !declared.has(h) && !['127.0.0.1', 'localhost', '::1'].includes(h));

  const parts = {
    flows: { pass: undeclared.length === 0 && lockSummary.bypasses.length === 0, undeclared },
    // Different addresses prove little if one is IPv4 and the other IPv6: require the same
    // family, or a match with the exit gateway's announced address.
    sourceIp: { pass: ipDiffer && (exitMatch || sameFamily), sameFamily },
    bypass: { pass: lockSummary.pass && childBypass.length === 0 && (lockMode === 'enforce' ? lockSummary.blocked.length === 0 : true) },
    latency: { pass: timed.length >= 3 },
    // End to end: the agent ran without error, and the payout was confirmed on chain
    // (or broadcasting was turned off on purpose, as in pull-request CI without a key).
    // Unfunded wallet: pass only if both writes simulate cleanly and the signed payout reached
    // the BSC node through the mixnet (it answers "insufficient funds"). Marked as simulated.
    e2e: { pass: !agent.error && (e2e || Boolean(agent.simulated) || !broadcast), broadcast, mode: e2e ? 'on-chain' : agent.simulated ? 'simulated (wallet unfunded)' : broadcast ? 'none' : 'reads only' },
  };
  const pass = Object.values(parts).every((p) => p.pass);

  const report = {
    title: 'Routing Report: mixwall BNB agent wallet',
    label, startedAt, finishedAt: new Date().toISOString(), node: process.versions.node, pass, parts,
    tunnel: { setupMs: tunnel.setupMs, entryGateway: tunnel.entryGateway, ipr: tunnel.ipr, exitGatewayId: tunnel.exitGatewayId, exitGateway: gateway, coldFirstRequestMs: cold.median },
    outbound,
    sourceIp: {
      service: viaMixnet?.service ?? null,
      mixnet: viaMixnet?.ip ?? viaMixnet?.error ?? null,
      direct: redact && directIp?.ip ? DOC_IP : (directIp?.ip ?? directIp?.error ?? null),
      directRedacted: Boolean(redact && directIp?.ip),
      differ: ipDiffer,
      mixnetIsExitGateway: exitMatch,
    },
    bypass: { ...lockSummary, children: childLogs.map((c) => ({ argv: c.argv, pass: c.lock.pass, blocked: c.lock.blocked, bypasses: c.lock.bypasses })), plantedLeak: plantLeak },
    latency: latencyFlows.map((f) => ({ flow: f.name, mixnetMs: f.mixnet.median, directMs: f.direct.median, mixnetRuns: f.mixnet.runs, directRuns: f.direct.runs, mixnetErrors: f.mixnet.errors, directErrors: f.direct.errors })),
    agent: { address: account.address, payee, e2e, steps: agent.steps, error: agent.error ?? null },
    contracts: CONTRACTS,
  };

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'routing-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  fs.writeFileSync(path.join(outDir, 'routing-report.md'), toMarkdown(report));
  lock.uninstall();
  return report;
}

const pf = (b) => (b ? 'PASS' : 'FAIL');

export function toMarkdown(r) {
  const L = [];
  L.push(`# ${r.title}`, '');
  L.push(`Run: ${r.label}, ${r.startedAt}. Node ${r.node}. Overall: **${pf(r.pass)}**.`, '');
  L.push(`Tunnel ready after ${r.tunnel.setupMs} ms. First request after setup (cold): ${r.tunnel.coldFirstRequestMs} ms.`);
  if (r.tunnel.exitGateway) L.push(`Exit gateway: ${r.tunnel.exitGateway.hostname} (${r.tunnel.exitGateway.location ?? '?'}), node ${r.tunnel.exitGateway.nodeId}, id \`${r.tunnel.exitGatewayId}\`.`);
  L.push('');
  L.push(`## 1. Outbound flows: ${pf(r.parts.flows.pass)}`, '');
  L.push('| Flow | Destination | Route | Via | Calls | Reason for clearnet |', '|---|---|---|---|---|---|');
  for (const o of r.outbound) L.push(`| ${o.flow} | ${o.destination} | ${o.route} | ${o.via ?? ''} | ${o.calls ?? ''} | ${o.reason} |`);
  if (r.parts.flows.undeclared.length) L.push('', `Undeclared hosts contacted: ${r.parts.flows.undeclared.join(', ')}`);
  L.push('');
  L.push(`## 2. Source IP seen by an echo service (${r.sourceIp.service}): ${pf(r.parts.sourceIp.pass)}`, '');
  L.push('| Path | IP |', '|---|---|');
  L.push(`| Mixnet | ${r.sourceIp.mixnet} |`, `| Direct | ${r.sourceIp.direct}${r.sourceIp.directRedacted ? ' (redacted documentation address; compared before redaction)' : ''} |`, '');
  L.push(`Result: ${r.sourceIp.differ ? 'the IPs differ' : 'the IPs do NOT differ'}. ${r.sourceIp.mixnetIsExitGateway ? 'The mixnet IP is the announced IP of the Nym exit gateway that the tunnel used (positive proof of a Nym exit).' : 'The mixnet IP did not match the exit gateway\'s announced IP list.'}`, '');
  L.push(`## 3. Bypass check: ${pf(r.parts.bypass.pass)}`, '');
  L.push(`Mechanism: ${r.bypass.mechanism}. Mode: ${r.bypass.mode}.`, '');
  L.push('| Kind | Host | Phase | Action | Count |', '|---|---|---|---|---|');
  for (const x of r.bypass.rows) L.push(`| ${x.kind} | ${x.target} | ${x.phase} | ${x.action} | ${x.count} |`);
  L.push('');
  if (r.bypass.children.length) {
    L.push('Child processes run under the mixwall guard:', '');
    for (const c of r.bypass.children) L.push(`- \`${c.argv}\`: ${pf(c.pass && !c.blocked.length)}${c.blocked.length ? `, blocked ${c.blocked.map((b) => b.target).join(', ')}` : ''}`);
    L.push('');
  }
  L.push(r.bypass.pass ? 'Result: PASS, no connection after setup to a host other than the tunnel hosts and loopback.' : `Result: FAIL, ${[...r.bypass.bypasses, ...r.bypass.blocked].map((b) => `${b.target} (${b.action})`).join(', ')}`);
  L.push('', 'Limits: the tunnel hosts stay allowed after setup; a socket reused from before the app phase would not show; other threads need their own guard (child processes get one through `mixwall run`).', '');
  L.push(`## 4. Latency (median of ${r.latency[0]?.mixnetRuns.length ?? 0} runs): ${pf(r.parts.latency.pass)}`, '');
  L.push('| Flow | Mixnet ms | Direct ms | Overhead |', '|---|---|---|---|');
  for (const x of r.latency) L.push(`| ${x.flow} | ${x.mixnetMs ?? 'error'} | ${x.directMs ?? 'error'} | ${x.mixnetMs != null && x.directMs ? `${(x.mixnetMs / x.directMs).toFixed(1)}x` : ''} |`);
  L.push('', `## 5. End to end on BNB Chain: ${pf(r.parts.e2e?.pass)}`, '');
  L.push(`Agent wallet \`${r.agent.address}\`, payee \`${r.agent.payee}\`. Writes: **${r.parts.e2e?.mode ?? (r.agent.e2e ? 'on-chain' : 'none')}**.`, '');
  if (r.parts.e2e?.mode === 'simulated (wallet unfunded)') L.push('The agent wallet holds no tBNB: every public BSC testnet faucet asks for a mainnet balance or a paid plan, and this project spends no real funds. Both writes (the payout and the WBNB wrap) were simulated against live BSC testnet state with a balance override, and the signed payout was broadcast through the mixnet; the node\'s own answer is below. With a funded key the same run confirms both on chain.', '');
  for (const s of r.agent.steps) L.push(`- ${s.name}: ${JSON.stringify(Object.fromEntries(Object.entries(s).filter(([k]) => k !== 'name')))}`);
  if (r.agent.error) L.push(`- error: ${r.agent.error}`);
  L.push('', '## What the destinations still see', '');
  L.push('- BSC and opBNB RPC, Binance and the echo service see the exit gateway\'s IP, not ours, plus request timing and content.');
  L.push('- The signed transaction is public once broadcast: on-chain address privacy is out of scope for this track and for mixwall.');
  L.push('- The entry gateway and the nym-api see our IP, but not where the requests go.');
  return `${L.join('\n')}\n`;
}
