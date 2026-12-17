// One mixnet tunnel per process (the Nym SDK allows exactly one). Records setup time and
// which exit (IP packet router) the client picked, so the report can name the exit gateway.
import { setupMixTunnel, mixFetch, mixGetUrl, getTunnelState } from '@nymproject/mix-fetch';
import { MixWebSocket } from '@nymproject/mix-websocket';

const state = { up: false, setupMs: null, ipr: null, exitGatewayId: null, entryGateway: null, log: [] };
let pending = null;

// Parse the SDK's setup log lines. Exported for tests.
export function parseSetupLog(lines) {
  const out = { ipr: null, exitGatewayId: null, entryGateway: null };
  for (const line of lines) {
    const ipr = line.match(/IPR connected: (\S+)/);
    if (ipr) {
      out.ipr = ipr[1];
      out.exitGatewayId = ipr[1].split('@')[1] || null;
    }
    const ws = line.match(/Websocket to "(wss?:\/\/[^"]+)" is now open/);
    if (ws && !out.entryGateway) out.entryGateway = ws[1];
  }
  return out;
}

export async function bringUp({ quiet = true, opts = {} } = {}) {
  if (state.up) return state;
  if (pending) return pending;
  pending = (async () => {
    const methods = ['log', 'info', 'warn', 'debug'];
    const saved = Object.fromEntries(methods.map((m) => [m, console[m]]));
    for (const m of methods) {
      console[m] = (...a) => {
        state.log.push(a.map(String).join(' '));
        if (!quiet) saved[m](...a);
      };
    }
    const t0 = performance.now();
    try {
      await setupMixTunnel({ connectTimeoutMs: 60_000, ...opts });
    } finally {
      // Keep collecting setup lines a little longer: the IPR line can land after resolve.
      await new Promise((r) => setTimeout(r, 50));
      for (const m of methods) console[m] = saved[m];
    }
    state.setupMs = Math.round(performance.now() - t0);
    Object.assign(state, parseSetupLog(state.log), { up: true });
    return state;
  })();
  return pending;
}

export function tunnelInfo() {
  return { ...state, log: undefined };
}

export async function tunnelState() {
  try { return await getTunnelState(); } catch { return { state: 'unknown' }; }
}

export { mixFetch, mixGetUrl, MixWebSocket };
