// Fills the page from the latest routing report (published by CI), then wires the live check.
const LIVE_REPORT = 'https://raw.githubusercontent.com/kartikey54/mixwall/routing-reports/latest/routing-report.json';
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function loadReport() {
  for (const url of [LIVE_REPORT, './report.json']) {
    try {
      const r = await fetch(url, { cache: 'no-store' });
      if (r.ok) return { report: await r.json(), source: url === LIVE_REPORT ? 'CI' : 'saved run' };
    } catch { /* next */ }
  }
  return null;
}

function render({ report: r, source }) {
  const when = new Date(r.finishedAt || r.startedAt);
  $('[data-field="when"]').textContent = `${source}, ${when.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  for (const [k, v] of Object.entries(r.parts)) {
    const el = document.querySelector(`[data-part="${k}"]`);
    if (el) { el.textContent = v.pass ? 'PASS' : 'FAIL'; el.classList.toggle('fail', !v.pass); }
  }
  if (r.sourceIp?.mixnet) {
    $('[data-field="exit"]').textContent = r.sourceIp.mixnet;
    $('[data-field="mixIp"]').textContent = r.sourceIp.mixnet;
  }
  const g = r.tunnel?.exitGateway;
  if (g) $('[data-field="exitName"]').textContent = `${g.hostname}${g.location ? `, ${g.location}` : ''}`;
  $('[data-field="mixNote"]').textContent = r.sourceIp?.mixnetIsExitGateway
    ? "Matches the exit gateway in Nym’s topology." : 'Differs from the direct address.';
  const rows = (r.latency || []).filter((x) => x.mixnetMs != null && x.directMs != null);
  if (rows.length) {
    $('[data-field="latency"]').innerHTML = rows.map((x) =>
      `<tr><td>${esc(x.flow)}</td><td>mixnet</td><td class="r num fig">${x.mixnetMs} ms</td><td class="r num">${x.directMs} ms</td></tr>`).join('');
  }
  const clear = (r.outbound || []).filter((o) => o.route === 'clearnet');
  if (clear.length) {
    $('[data-field="clearnet"]').innerHTML = clear.map((o) => `<li><b>${esc(o.destination)}</b><span>${esc(o.reason)}</span></li>`).join('');
  }
}

loadReport().then((x) => x && render(x));

// ---- Live check in this tab ----
const step = (name, state, text) => {
  const li = document.querySelector(`[data-step="${name}"]`);
  li.dataset.state = state;
  li.querySelector('b').textContent = text;
};

let live;
$('#run').addEventListener('click', async (ev) => {
  const btn = ev.currentTarget;
  btn.disabled = true;
  btn.setAttribute('aria-busy', 'true');
  let current = 'tunnel';
  const at = (name, state, text) => { current = name; step(name, state, text); };
  try {
    live ??= await import('./live.bundle.js');
    live.installLeakGuard();
    at('tunnel', 'live', 'connecting');
    const t0 = performance.now();
    await live.ensureTunnel();
    step('tunnel', 'done', `ready in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    at('block', 'live', 'reading');
    const b = await live.rpcViaMixnet('eth_blockNumber');
    step('block', 'done', `#${parseInt(b.result, 16)} in ${b.ms} ms`);
    at('ip', 'live', 'asking');
    const [mix, direct] = await Promise.all([live.ipViaMixnet(), live.ipDirect().catch(() => 'blocked')]);
    step('ip', 'done', mix !== direct ? `${mix}, not yours` : 'same address: not routed');
    $('#leak').disabled = false;
  } catch (e) {
    step(current, 'error', `failed: ${String(e.message || e).slice(0, 60)}`);
    btn.disabled = false;
  } finally {
    btn.removeAttribute('aria-busy');
  }
});

$('#leak').addEventListener('click', async () => {
  step('csp', 'live', 'trying');
  const r = await live.tryDirectRpc();
  step('csp', r.blocked ? 'done' : 'error', r.blocked ? `blocked by CSP, guard logged ${live.leaks.length}` : 'went out: not enforced');
});
