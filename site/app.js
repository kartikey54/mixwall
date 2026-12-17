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
  const st = Object.fromEntries((r.agent?.steps || []).map((x) => [x.name, x]));
  const rowsA = [];
  if (st['bsc.chain']) rowsA.push(['BSC testnet', `chain ${st['bsc.chain'].chainId}, block ${st['bsc.chain'].block}${st['bsc.newHeads'] ? `, new head ${st['bsc.newHeads'].number} over WebSocket` : ''}`]);
  if (st['opbnb.chain']) rowsA.push(['opBNB testnet', `chain ${st['opbnb.chain'].chainId}, block ${st['opbnb.chain'].block}`]);
  if (st['price.check']) rowsA.push(['Price check', `Binance ${st['price.check'].binance}, Chainlink ${Number(st['price.check'].chainlink).toFixed(2)}, ${st['price.check'].agree ? 'agree' : 'disagree'}`]);
  if (st['bep20.read']) rowsA.push(['BEP-20', `${st['bep20.read'].symbol} balance ${st['bep20.read'].balance}`]);
  if (st['payout.sent']) rowsA.push(['Payout', `<a href="${esc(st['payout.sent'].explorer)}">${esc(st['payout.sent'].hash.slice(0, 18))}</a>`]);
  if (st['bep20.wrap.sent']) rowsA.push(['WBNB wrap', `<a href="${esc(st['bep20.wrap.sent'].explorer)}">${esc(st['bep20.wrap.sent'].hash.slice(0, 18))}</a>`]);
  if (st['payout.unfunded']) rowsA.push(['Payout and wrap', `simulated on live state; signed payout sent over Nym, node replied: ${esc(st['payout.unfunded'].nodeAnswer.split(':')[0])}`]);
  if (rowsA.length) $('[data-field="steps"]').innerHTML = rowsA.map(([k, v]) => `<li><b>${esc(k)}</b><span>${k === 'Payout' || k === 'WBNB wrap' || k === 'Payout and wrap' ? v : esc(v)}</span></li>`).join('');
  if (st['payout.unfunded']) $('[data-field="writesNote"]').textContent = 'The wallet holds no tBNB: public faucets ask for mainnet BNB or a paid plan, and this project spends nothing. With a funded testnet key the same run confirms both writes on chain.';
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
