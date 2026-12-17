#!/usr/bin/env node
// mixwall CLI: report | proxy | run -- <command>
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const [cmd, ...rest] = process.argv.slice(2);
const dash = rest.indexOf('--');
const flags = dash === -1 ? rest : rest.slice(0, dash);
const child = dash === -1 ? [] : rest.slice(dash + 1);
const flag = (name) => flags.includes(`--${name}`);
const opt = (name, dflt) => { const i = flags.indexOf(`--${name}`); return i === -1 ? dflt : flags[i + 1]; };

async function startProxy(port) {
  const { EgressLock } = await import('../src/lock.js');
  const { bringUp, tunnelInfo } = await import('../src/tunnel.js');
  const { createProxy, listen } = await import('../src/proxy.js');
  const lock = new EgressLock({ mode: 'enforce' }).install();
  console.error('[mixwall] bringing up the Nym mixnet tunnel...');
  await bringUp();
  lock.setPhase('app');
  const t = tunnelInfo();
  // Warm-up (Nym's advice): pay the cold DNS + TCP + TLS cost now, not on the first user call.
  // A failed warm-up means a bad exit: exit non-zero (fail closed) so a supervisor restarts us.
  const { routedFetch } = await import('../src/sdk.js');
  const { BSC_TESTNET } = await import('../src/chains.js');
  const w0 = performance.now();
  try {
    const r = await routedFetch('warm-up BSC testnet', { timeoutMs: 90_000 })(BSC_TESTNET.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":0,"method":"eth_chainId","params":[]}' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  } catch (e) {
    console.error(`[mixwall] warm-up through the mixnet failed (${e.message}); exiting so a new exit can be picked`);
    process.exit(3);
  }
  console.error(`[mixwall] warm-up request done in ${Math.round(performance.now() - w0)} ms`);
  const server = createProxy({ lock, allowHttp: flag('allow-http') });
  const addr = await listen(server, Number(port));
  console.error(`[mixwall] tunnel ready in ${t.setupMs} ms, exit gateway ${t.exitGatewayId}`);
  console.error(`[mixwall] proxy on http://127.0.0.1:${addr.port}  (/rpc/bsc-testnet, /rpc/opbnb-testnet, /fetch/<https-url>, /mixwall/status)`);
  return { server, lock, port: addr.port };
}

if (cmd === 'report') {
  const { buildReport } = await import('../src/report.js');
  const r = await buildReport({
    runs: Number(opt('runs', 3)), broadcast: !flag('no-broadcast'), plantLeak: flag('plant-leak'),
    redact: !flag('no-redact'), lockMode: flag('detect') ? 'detect' : 'enforce', outDir: opt('out', 'reports'),
    label: opt('label', os.hostname().includes('runner') ? 'ci' : 'local'), guardLog: opt('guard-log', null),
  });
  console.log(fs.readFileSync(path.join(opt('out', 'reports'), 'routing-report.md'), 'utf8'));
  process.exit(r.pass ? 0 : 1); // the tunnel keeps timers alive, so exit explicitly
} else if (cmd === 'proxy') {
  await startProxy(opt('port', 8545));
} else if (cmd === 'run') {
  if (!child.length) { console.error('usage: mixwall run [--port 8545] -- <command> [args]'); process.exit(2); }
  const { server, port } = await startProxy(opt('port', 8545));
  const guardLog = opt('guard-log', path.join(os.tmpdir(), `mixwall-guard-${process.pid}.jsonl`));
  const guard = pathToFileURL(path.join(here, '..', 'src', 'guard.js')).href;
  const env = { ...process.env, MIXWALL_PROXY: `http://127.0.0.1:${port}`, MIXWALL_GUARD_LOG: guardLog,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import ${guard}`.trim() };
  const p = spawn(child[0], child.slice(1), { stdio: 'inherit', env });
  p.on('exit', (code) => {
    server.close();
    const lines = fs.existsSync(guardLog) ? fs.readFileSync(guardLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    const blocked = lines.flatMap((l) => l.lock.blocked);
    console.error(`[mixwall] child exited ${code}; ${lines.length} guarded node process(es); routed hosts: ${[...new Set(lines.flatMap((l) => Object.keys(l.routedHosts)))].join(', ') || 'none'}; blocked: ${blocked.map((b) => b.target).join(', ') || 'none'}`);
    process.exit(code ?? 1);
  });
} else {
  console.error('mixwall report [--runs 3] [--no-broadcast] [--plant-leak] [--detect] [--no-redact] [--out reports] [--guard-log f]\nmixwall proxy [--port 8545] [--allow-http]\nmixwall run [--port 8545] -- <command>');
  process.exit(cmd ? 2 : 0);
}
