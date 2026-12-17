// Flow registry: every outbound flow the agent makes, with its route and, for clearnet,
// the reason. Part 1 of the Routing Report is built from this plus the egress lock log.

export class FlowRegistry {
  constructor() {
    this.flows = new Map();
  }

  // route: 'mixnet' | 'clearnet'. A clearnet flow must carry a reason.
  declare(name, { url, route, reason = '', via = '' }) {
    if (route === 'clearnet' && !reason) throw new Error(`clearnet flow "${name}" needs a reason`);
    if (!['mixnet', 'clearnet'].includes(route)) throw new Error(`bad route ${route}`);
    const host = url ? safeHost(url) : '';
    const f = this.flows.get(name) || { name, host, route, reason, via, calls: 0, errors: 0, ms: [] };
    Object.assign(f, { host: host || f.host, route, reason, via: via || f.via });
    this.flows.set(name, f);
    return f;
  }

  observe(name, ms, ok = true) {
    const f = this.flows.get(name);
    if (!f) throw new Error(`undeclared flow ${name}`);
    f.calls += 1;
    if (ok) f.ms.push(ms);
    else f.errors += 1;
  }

  list() {
    return [...this.flows.values()];
  }

  hosts(route) {
    return new Set(this.list().filter((f) => !route || f.route === route).map((f) => f.host));
  }
}

export function safeHost(url) {
  try { return new URL(url).hostname; } catch { return String(url); }
}

export function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return Math.round(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2);
}
