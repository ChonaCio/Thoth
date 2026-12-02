// Every process Thoth runs right now, as one list for the Processes page (Overview → "All processes"): the web
// server, its supervisor, the scan service's workers, the caches, the catalog's helper process, each crawl, each
// download run and the file-jobs process. Each row: { kind, name, pid, startedAt, rss, cpuMs, busy, link }
// (name: what it's working for — a source, a job, a cache — when there is one; rss/cpuMs null when not known).
// Processes started and closed within one request (a browser building a page for a crawl) aren't listed.
function processList() {
  const rows = [];
  const row = (kind, o) => rows.push(Object.assign({ kind, name: '', pid: null, startedAt: null, rss: null, cpuMs: null, busy: null, link: null }, o));
  const statsOf = s => (s ? { rss: s.rss != null ? s.rss : null, cpuMs: s.cpuMs != null ? s.cpuMs : null } : {});
  const safe = fn => { try { return fn(); } catch { return null; } };

  // The web server, and the supervisor that restarts it
  const self = require('./procstats').own();
  row('server', { pid: process.pid, startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(), rss: self.rss, cpuMs: self.cpuMs, busy: true });
  if (process.env.THOTH_SUPERVISOR_PID) row('supervisor', { pid: Number(process.env.THOTH_SUPERVISOR_PID) || null });

  // Library scans
  const sc = safe(() => require('./scanner').serviceInfo());
  for (const w of (sc && sc.workers) || []) row('scan', Object.assign({ pid: w.pid, startedAt: w.startedAt || null, busy: w.busy, link: '#processes' }, statsOf(w.stats)));

  // Caches (each its own process while it's open)
  for (const c of safe(() => require('./cache/client').allInfo()) || []) {
    if (c.pid) row('cache', Object.assign({ name: c.kind, pid: c.pid, startedAt: c.startedAt, busy: c.busy > 0 }, statsOf(c.stats)));
  }

  // The catalog: its helper (Test, Detect, previews), each crawl
  const cat = safe(() => require('./catalog').info());
  if (cat && cat.helper) row('catalogHelper', Object.assign({ pid: cat.helper.pid, startedAt: cat.helper.startedAt, busy: cat.helper.busy, link: '#catalog/sources' }, statsOf(cat.helper.stats)));
  for (const j of (cat && cat.crawls) || []) {
    if (j.pid) row('crawl', Object.assign({ name: j.name, pid: j.pid, startedAt: j.startedAt || null, busy: true, link: '#processes/tasks' }, statsOf(j.mem)));
  }

  // Download runs
  const dl = safe(() => require('./downloads').info());
  for (const r of (dl && dl.runs) || []) {
    if (r.pid) row('download', Object.assign({ name: r.name, pid: r.pid, startedAt: r.startedAt || null, busy: true, link: '#processes/tasks' }, statsOf(r.mem)));
  }

  // File jobs (renaming, merging, deleting)
  const rn = safe(() => require('./rename').info());
  if (rn && rn.worker) row('files', Object.assign({ pid: rn.worker.pid, startedAt: rn.worker.startedAt, busy: Boolean(rn.running), link: '#files' }, statsOf(rn.worker.stats)));

  return rows;
}
module.exports = { processList };
