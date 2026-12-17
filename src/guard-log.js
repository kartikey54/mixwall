// Guard logs: each guarded process keeps one snapshot file, <log>.<pid>.json, rewritten on
// every routed request or blocked attempt, so a process killed with SIGTERM or SIGKILL
// still leaves its record behind.
import fs from 'node:fs';
import path from 'node:path';

export function snapshotPath(log, pid = process.pid) {
  return `${log}.${pid}.json`;
}

export function writeSnapshot(log, entry) {
  const p = snapshotPath(log, entry.pid);
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(entry));
  fs.renameSync(tmp, p);
}

export function readGuardLogs(log) {
  if (!log) return [];
  const dir = path.dirname(log);
  const base = path.basename(log);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.startsWith(`${base}.`) && f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
}
