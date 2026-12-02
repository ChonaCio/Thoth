// Work the cache processes do on their own, as tasks (Processes → Tasks): covers read ahead for the library's works
// (the Covers cache, after scans) and catalog covers fetched ahead (the Catalog thumbnails cache, after crawls).
// They report what they're doing with their stats every couple of seconds; this looks every 2 s and starts a task
// when one begins and ends it when it's done (stopped with Stop: the catalog's, whose queue is emptied).
const tasks = require('./tasks');

const WATCHED = [
  { kind: 'covers', cache: 'covers', title: 'Reading the library\'s covers ahead (Covers cache)',
    summary: w => `${w.total} work(s) looked at, ${w.added} cover(s) cached` },
  { kind: 'covers', cache: 'catthumbs', title: 'Fetching catalog covers ahead (Catalog thumbnails cache)',
    summary: w => `${w.done} of ${w.total} looked at, ${w.added} fetched, ${w.failed || 0} failed` + (w.waiting ? `, ${w.waiting} left` : '') }
];
const open = new Map(); // cache kind → { task, last }
const seenEnd = new Map(); // cache kind → the finishedAt of the last run recorded
let timer = null;

function warmOf(kind) {
  const c = require('./cache/client').allInfo().find(x => x.kind === kind);
  return c && c.pid && c.stats && c.stats.warm ? c.stats.warm : null;
}
function check() {
  for (const wd of WATCHED) {
    let w = null;
    try { w = warmOf(wd.cache); } catch { /* not there */ }
    const cur = open.get(wd.cache);
    if (w && w.running && !cur) {
      const st = { last: w };
      st.task = tasks.start({ kind: wd.kind, title: wd.title,
        progress: () => ({ done: st.last.done || 0, total: st.last.total || 0, percent: st.last.total ? Math.min(100, Math.floor((st.last.done || 0) / st.last.total * 100)) : null, errors: st.last.failed || 0 }),
        cancel: wd.cache === 'catthumbs' ? () => { require('./catalog').stopWarmCovers(); return true; } : null });
      open.set(wd.cache, st);
    } else if (cur && w && w.running) cur.last = w;
    else if (cur) {
      // (ended, or its process closed)
      const last = w || cur.last;
      cur.task.end(w ? 'done' : 'stopped', wd.summary(last) + (w ? '' : ' (its process closed)'));
      open.delete(wd.cache);
      if (w && w.finishedAt) seenEnd.set(wd.cache, w.finishedAt);
    } else if (w && !w.running && w.finishedAt && seenEnd.get(wd.cache) !== w.finishedAt && w.total) {
      // (begun and done between two looks: recorded as it went)
      seenEnd.set(wd.cache, w.finishedAt);
      const t = tasks.start({ kind: wd.kind, title: wd.title, startedAt: w.startedAt || w.finishedAt });
      t.end('done', wd.summary(w));
    }
  }
}
function start() {
  if (timer) return;
  timer = setInterval(check, 2000);
  timer.unref();
}
module.exports = { start, check };
