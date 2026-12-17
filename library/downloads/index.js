// Downloads: jobs that download works of the external catalog into a library as CBZ files, on a schedule.
//   A job: a library, its works (picked one by one, or every work of some sites), the sites it may download from
//   in order (or the one with the best copy), the versions (Regular, Colored, Raw…), a chapter range, a blacklist
//   and a schedule. Every chapter is downloaded once; a premium/locked copy is never unlocked: the chapter waits
//   until a site has it for free; a broken copy (error page, cut-off or unreadable images) is replaced by
//   another site's.
//   Each run is its own detached process (runner.js) like a catalog crawl: it keeps going through server restarts
//   and talks to the server through files in data/downloads/<job>/ (run.json, state.json, progress.json, stop).
//   After a run the library is scanned (quick), so the new chapters appear.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const store = require('../db');
const tasks = require('../tasks');
const catalog = require('../catalog');
const terms = require('../metadata/terms');
const { EDITION_ORDER } = require('../titles');

const { db } = store;
if (!db.downloadJobs) db.downloadJobs = {};
const DIR = path.join(store.DATA_DIR, 'downloads');
const ALLOW_LOCAL = process.env.THOTH_CATALOG_ALLOW_LOCAL === '1'; // tests only
const MAX_RUNS = () => Math.max(1, Number(process.env.THOTH_MAX_DOWNLOADS) || 2);
const jobDir = id => path.join(DIR, id);
const err = (status, code, message) => Object.assign(new Error(message || code), { status, code });
const VERSIONS = ['base'].concat(EDITION_ORDER); // base, colored, raw, uncensored, animated
const COMBINED = ['any', 'all', 'never'];
const MODES = ['priority', 'quality'];
const ORDERS = ['title', 'added', 'updated', 'manual'];
const FAILED_RETRY_MS = 24 * 3600000; // a failed chapter is tried again once a day (every run on a full pass)

/* ---------------- schedule ---------------- */
function cleanSchedule(s = {}) {
  const type = ['manual', 'interval', 'daily', 'weekly'].includes(s.type) ? s.type : 'manual';
  const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(s.time || '')) ? s.time : '03:00';
  const days = [...new Set((Array.isArray(s.days) ? s.days : []).map(Number).filter(d => d >= 0 && d <= 6))].sort();
  return { type, hours: Math.max(1, Math.min(720, Math.round(Number(s.hours) || 24))), time, days: days.length ? days : [1] };
}
// The next time a schedule runs after `from` (server time), or null (manual)
function nextRun(s, from = Date.now()) {
  if (!s || s.type === 'manual') return null;
  if (s.type === 'interval') return new Date(from + s.hours * 3600000).toISOString();
  const [h, m] = s.time.split(':').map(Number);
  for (let i = 0; i <= 7; i++) {
    const d = new Date(from); d.setDate(d.getDate() + i); d.setHours(h, m, 0, 0);
    if (d.getTime() <= from) continue;
    if (s.type === 'daily' || s.days.includes(d.getDay())) return d.toISOString();
  }
  return null;
}

/* ---------------- jobs ---------------- */
const listOf = v => [...new Set((Array.isArray(v) ? v : String(v || '').split(/[\n,]+/)).map(x => String(x || '').replace(/\s+/g, ' ').trim().slice(0, 80)).filter(Boolean))].slice(0, 200);
const num = v => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));
function cleanJob(b, prev = {}) {
  const j = Object.assign({}, prev);
  if ('name' in b || !prev.name) j.name = String(b.name || '').trim().slice(0, 120) || 'Downloads';
  if ('libraryId' in b || !prev.libraryId) {
    if (!db.libraries[b.libraryId]) throw err(400, 'badLibrary', 'Pick the library the chapters are saved into');
    j.libraryId = b.libraryId;
  }
  if ('enabled' in b || !('enabled' in prev)) j.enabled = b.enabled !== false;
  if ('sourceOrder' in b || !prev.sourceOrder) {
    j.sourceOrder = [...new Set((Array.isArray(b.sourceOrder) ? b.sourceOrder : []).map(String).filter(id => db.catalogSources[id]))];
    if (!j.sourceOrder.length) throw err(400, 'noSources', 'Pick at least one site to download from');
  }
  if ('listSources' in b || !prev.listSources) j.listSources = [...new Set((Array.isArray(b.listSources) ? b.listSources : []).map(String).filter(id => db.catalogSources[id]))];
  if ('autoAll' in b || !('autoAll' in prev)) j.autoAll = Boolean(b.autoAll);
  if (j.autoAll && !j.listSources.length) throw err(400, 'noListSources', 'Pick the sites whose works are all downloaded');
  if ('mode' in b || !prev.mode) j.mode = MODES.includes(b.mode) ? b.mode : 'priority';
  if ('versions' in b || !prev.versions) {
    j.versions = [...new Set((Array.isArray(b.versions) ? b.versions : ['base']).filter(v => VERSIONS.includes(v)))];
    if (!j.versions.length) throw err(400, 'noVersions', 'Pick at least one version to download');
  }
  // A version that is several types at once ("Raw, Uncensored"): downloaded when 'any' of its types is ticked,
  // only when 'all' are, or 'never'
  if ('combined' in b || !prev.combined) j.combined = COMBINED.includes(b.combined) ? b.combined : 'any';
  if ('concurrency' in b || !prev.concurrency) j.concurrency = Math.max(1, Math.min(6, Math.round(Number(b.concurrency) || 2)));
  // Page images fetched at once for each chapter being downloaded (0: the site's own setting, its "requests at once")
  if ('pageConcurrency' in b || !('pageConcurrency' in prev)) j.pageConcurrency = Math.max(0, Math.min(8, Math.round(Number(b.pageConcurrency) || 0)));
  // The work's cover saved into each version's folder as cover.<ext> (the library's folder cover), when it has none
  if ('saveCover' in b || !('saveCover' in prev)) j.saveCover = b.saveCover !== false;
  // The metadata of the library work the catalog work is matched with (its authors, genres, tags, summary, year,
  // publisher — Edit or Identify's) written into the chapters instead of the site's, and its cover saved into the
  // folders before the site's; what the library work hasn't got still comes from the site
  if ('matchedMeta' in b || !('matchedMeta' in prev)) j.matchedMeta = Boolean(b.matchedMeta);
  if ('minChapter' in b) j.minChapter = num(b.minChapter);
  if ('maxChapter' in b) j.maxChapter = num(b.maxChapter);
  if ('maxPerRun' in b || !('maxPerRun' in prev)) j.maxPerRun = Math.max(0, Math.min(100000, Math.round(Number(b.maxPerRun) || 0)));
  if ('workOrder' in b || !prev.workOrder) j.workOrder = ORDERS.includes(b.workOrder) ? b.workOrder : 'title';
  if ('blacklist' in b) {
    const bl = { genres: listOf(b.blacklist && b.blacklist.genres), tags: listOf(b.blacklist && b.blacklist.tags) };
    if (bl.genres.length || bl.tags.length) j.blacklist = bl; else delete j.blacklist;
  }
  if ('schedule' in b || !prev.schedule) j.schedule = cleanSchedule(b.schedule || {});
  j.nextRunAt = j.enabled ? (prev.schedule && JSON.stringify(prev.schedule) === JSON.stringify(j.schedule) && prev.nextRunAt ? prev.nextRunAt : nextRun(j.schedule)) : null;
  return j;
}
// The catalog item a job's work is now (merges and splits regroup the sites' entries): by its key, else by one of
// the site entries it had
function itemOf(w) {
  const all = [w.key].concat(w.entries || []);
  for (const k of all) { const it = catalog.itemByKey(k); if (it) return it; }
  return null;
}
const entriesOf = it => it.sources.map(s => s.key);
function addWorks(id, keys) {
  const j = mustJob(id);
  const have = new Set(j.works.map(w => w.key));
  let added = 0;
  for (const k of (Array.isArray(keys) ? keys : []).map(String).slice(0, 5000)) {
    const it = catalog.itemByKey(k);
    if (!it || have.has(it.key)) continue;
    have.add(it.key);
    j.works.push({ key: it.key, title: it.title, entries: entriesOf(it), addedAt: new Date().toISOString(), position: j.works.length });
    j.excluded = (j.excluded || []).filter(x => x !== it.key);
    added++;
  }
  store.saveLibrary();
  return { added };
}
function removeWork(id, key) {
  const j = mustJob(id);
  const before = j.works.length;
  j.works = j.works.filter(w => w.key !== key);
  // (a work of "every work from these sites" stays out until brought back)
  if (j.autoAll && !(j.excluded || []).includes(key)) j.excluded = (j.excluded || []).concat(key);
  store.saveLibrary();
  return { removed: before - j.works.length };
}
function restoreExcluded(id) { const j = mustJob(id); const n = (j.excluded || []).length; j.excluded = []; store.saveLibrary(); return { restored: n }; }
function setPositions(id, keys) {
  const j = mustJob(id);
  const pos = new Map((Array.isArray(keys) ? keys : []).map((k, i) => [String(k), i]));
  for (const w of j.works) w.position = pos.has(w.key) ? pos.get(w.key) : pos.size + (w.position || 0);
  store.saveLibrary();
}
const mustJob = id => { const j = db.downloadJobs[id]; if (!j) throw err(404, 'notFound', 'No such download job'); return j; };
function createJob(body) {
  const id = 'dj' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const j = Object.assign(cleanJob(body), { id, works: [], excluded: [], createdAt: new Date().toISOString() });
  db.downloadJobs[id] = j;
  if (Array.isArray(body.works)) addWorks(id, body.works);
  store.saveLibrary();
  return view(j, { details: true });
}
function updateJob(id, body) {
  const j = mustJob(id);
  db.downloadJobs[id] = Object.assign(cleanJob(body, j), { id, works: j.works, excluded: j.excluded || [] });
  if (Array.isArray(body.works) && body.works.length) addWorks(id, body.works);
  if (Array.isArray(body.positions)) setPositions(id, body.positions);
  store.saveLibrary();
  return view(db.downloadJobs[id], { details: true });
}
function removeJob(id) {
  mustJob(id);
  stop(id);
  const qi = queue.findIndex(q => q.jobId === id); if (qi !== -1) queue.splice(qi, 1);
  delete db.downloadJobs[id];
  store.saveLibrary();
  // (its history; the downloaded files stay in the library). A run still ending removes its folder when it can.
  try { if (!liveRun(id)) fs.rmSync(jobDir(id), { recursive: true, force: true }); } catch { /* in use */ }
  return true;
}

/* ---------------- which works and chapters ---------------- */
const keyOfTerm = x => terms.keyOf(terms.canonical(x));
function blacklistHit(job, it) {
  const bl = job.blacklist;
  if (!bl) return null;
  const have = new Map((it.genres || []).map(g => [keyOfTerm(g), g]));
  for (const x of bl.genres.concat(bl.tags)) { const k = keyOfTerm(x); if (have.has(k)) return have.get(k); }
  return null;
}
// The job's works now: picked ones, plus (every work from these sites) the catalog's works on them, without the
// ones removed by hand → [{ key, title, item, auto, addedAt, position, blacklisted }]
function jobWorks(job) {
  const out = [], seen = new Set();
  for (const w of job.works) {
    const it = itemOf(w);
    const key = it ? it.key : w.key;
    if (seen.has(key)) continue; // (two works of the job merged into one in the catalog: downloaded once)
    seen.add(key);
    out.push({ key: w.key, title: it ? it.title : w.title, item: it, auto: false, addedAt: w.addedAt, position: w.position, blacklisted: it ? blacklistHit(job, it) : null });
  }
  if (job.autoAll && job.listSources.length) {
    const excluded = new Set(job.excluded || []);
    const want = new Set(job.listSources);
    for (const it of catalog.items()) {
      if (seen.has(it.key) || excluded.has(it.key)) continue;
      if (!(it._allSources || it.sources.map(s => s.sourceId)).some(id => want.has(id))) continue;
      seen.add(it.key);
      out.push({ key: it.key, title: it.title, item: it, auto: true, addedAt: job.createdAt, position: null, blacklisted: blacklistHit(job, it) });
    }
  }
  const byTitle = (a, b) => store.collator.compare(a.title || '', b.title || '');
  const sorts = {
    title: byTitle,
    added: (a, b) => String(a.addedAt || '').localeCompare(String(b.addedAt || '')) || byTitle(a, b),
    updated: (a, b) => String((b.item && b.item.updatedAt) || '').localeCompare(String((a.item && a.item.updatedAt) || '')) || byTitle(a, b),
    manual: (a, b) => (a.position == null) - (b.position == null) || (a.position || 0) - (b.position || 0) || byTitle(a, b)
  };
  return out.sort(sorts[job.workOrder] || sorts.title);
}
// Does the job download this version ('base', 'colored', 'raw+uncensored'…)? Its ticked types; a version of several
// types at once by the job's `combined` rule
function wantsVersion(job, edition) {
  const e = String(edition || 'base'), parts = e.split('+');
  if (parts.length === 1) return job.versions.includes(e);
  const rule = job.combined || 'any';
  if (rule === 'never') return false;
  return rule === 'all' ? parts.every(x => job.versions.includes(x)) : parts.some(x => x !== 'base' && job.versions.includes(x));
}
// The versions of a work the job downloads: [{ edition, item (that version's catalog entry) }]
function versionsOf(job, it) {
  const vs = (it.versions && it.versions.length ? it.versions : [{ key: it.key, edition: it.edition || 'base' }]);
  const out = [];
  for (const v of vs) {
    if (!wantsVersion(job, v.edition)) continue;
    // (a merged work with sites in several versions: that version's sites only)
    const unit = catalog.itemByKey(v.unitKey || v.key);
    if (unit) out.push({ edition: v.edition || 'base', item: unit });
  }
  return out;
}
const { safeName, workFolderName } = require('../naming');
const numText = n => { const x = parseFloat(n); return Number.isFinite(x) ? String(x) : null; };
// A site's label that isn't a chapter's name ("Oneshot" on every chapter, "New", "Read online": naming.isLabel), or
// a chapter word alone: left out of a numbered chapter's file name and title
const { isLabel } = require('../naming');
const GENERIC_TITLE = { test: s => isLabel(s) || /^[\s([]*(?:chapter|episode|ch\.?|ep\.?|-+)[\s)\]!.]*$/i.test(String(s || '').trim()) };
// A numbered chapter's own name, or '' (just its number — "Chapter 12", "Ep. 12", "12" — or a site's label)
function chapterName(c) {
  const n = numText(c.n), t = String(c.t || '').trim();
  if (!t || !n) return t;
  if (GENERIC_TITLE.test(t)) return '';
  if (/^(ch(apter|ap)?\.?|ep(isode)?\.?|#)?\s*[\d.]+$/i.test(t)) return '';
  // ("Chapter 12" or "Chapter 12: The Name": the name only; "Chapter 12 - Oneshot": nothing)
  const m = new RegExp('^(?:(?:ch(?:apter|ap)?|ep(?:isode)?)\\.?\\s*)?0*' + n.replace('.', '\\.') + '\\b\\s*[:.\\-–—|]*\\s*(.*)$', 'i').exec(t);
  if (m) return m[1] && !GENERIC_TITLE.test(m[1]) ? m[1].trim() : '';
  return t;
}
// The file a chapter is saved as, Thoth's way: "Chapter 12.cbz", "Chapter 12 - The Name.cbz"
function chapterFileName(c) {
  const n = numText(c.n);
  if (!n) return safeName(c.t || 'Chapter') + '.cbz';
  const name = chapterName(c);
  return safeName(`Chapter ${n}${name ? ' - ' + name : ''}`).slice(0, 140) + '.cbz';
}
// Where a version of a work goes in the library: its series' folder when the library has it, else a new folder
// named after it ("Title", "Title (Colored)")
// (light: the folder and work only, not the chapters it has)
// workKey + state (optional): with no library match, the folder where this job's downloaded chapters of that version
// are now — a work merged into another (File management → Merge) keeps getting its chapters there, whatever title
// the kept work has, instead of a new folder named after the site's title
function targetOf(job, unit, edition, { light = false, workKey = null, state = null } = {}) {
  const lib = db.libraries[job.libraryId];
  // The library's work only when it's this version: a version set by hand (one site's entry made Colored) is matched
  // to the work as a whole, whose folder is the Regular one's — that version gets its own folder, or its own work
  // already in the library ("Title (Colored)")
  const ed = String(edition || 'base');
  const sameEd = x => x && x.libraryId === job.libraryId && !x.oneshot && x.relPath != null && String(store.seriesMeta(x).edition || 'base') === ed;
  let s = unit.inLibrary && db.series[unit.inLibrary.seriesId];
  if (s && !sameEd(s)) s = (worksByKey().get(s.libraryId + '\0' + store.seriesMeta(s).workKey) || []).find(sameEd) || null;
  if (!s && workKey) {
    // (not a library work an administrator said isn't this one: "Not this work")
    const keys = (unit.sources || []).map(x => x.key);
    s = downloadedInto(job, workKey, ed, state, x => sameEd(x) && !(x.catalogUnmatched || []).some(k => keys.includes(k)));
  }
  if (s && sameEd(s) && light) return { folder: path.join(lib.root, s.relPath), have: null, seriesId: s.id };
  if (!s && light) return { folder: path.join(lib.root, workFolderName(unit.title, edition)), have: null, seriesId: null };
  if (s && sameEd(s)) {
    const have = new Set(store.booksOf(s.id).map(b => numText(store.bookMeta(b).number)).filter(Boolean));
    const folder = path.join(lib.root, s.relPath);
    for (const n of onDisk(folder)) have.add(n);
    return { folder, have, seriesId: s.id };
  }
  const folder = path.join(lib.root, workFolderName(unit.title, edition)); // (the same rule as File management → Folders)
  return { folder, have: onDisk(folder), seriesId: null };
}
// The library work (of this version) whose folder holds the most of this job's downloaded chapters of a work's
// version, as the job's records say where they are now (renamedFiles keeps them up to date when files move), or null
function downloadedInto(job, workKey, ed, state, ok) {
  const lib = db.libraries[job.libraryId];
  if (!lib) return null;
  const st = state || readState(job.id);
  const prefix = workKey + '|' + ed + '|';
  const count = new Map();
  for (const [k, c] of Object.entries(st.chapters || {})) {
    if (!k.startsWith(prefix) || !c || c.status !== 'done' || !c.file) continue;
    const dir = path.dirname(path.resolve(c.file));
    count.set(dir, (count.get(dir) || 0) + 1);
  }
  if (!count.size) return null;
  const norm = p => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
  const byFolder = new Map();
  for (const x of Object.values(db.series)) if (ok(x)) byFolder.set(norm(path.join(lib.root, x.relPath)), x);
  let best = null, most = 0;
  for (const [dir, n] of count) { const x = byFolder.get(norm(dir)); if (x && n > most) { best = x; most = n; } }
  return best;
}
// A version downloaded into a library work's folder is that catalog work: its sites' entries are matched with the
// library work as by hand (Catalog → Library matches), so the catalog doesn't take other works for it by a title
// they share. Not where an administrator said otherwise: "Not this work" for that pair, or an entry matched by hand
// with another library work. After a run's library scan, and before each run. → how many library works were tied
function tieDownloaded(job) {
  const lib = db.libraries[job.libraryId];
  if (!lib) return 0;
  // (the versions with chapters downloaded: chapter keys are "work|version|number")
  const state = readState(job.id);
  const done = new Set(Object.entries(state.chapters || {}).filter(([, c]) => c && c.status === 'done').map(([k]) => k.split('|').slice(0, 2).join('|')));
  if (!done.size) return 0;
  const norm = p => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
  const byFolder = new Map(), handTo = new Map();
  for (const s of Object.values(db.series)) {
    for (const k of s.catalogMatched || []) handTo.set(k, s.id);
    if (s.libraryId === job.libraryId && !s.hidden && s.relPath != null) byFolder.set(norm(path.join(lib.root, s.relPath)), s);
  }
  let tied = 0;
  for (const w of jobWorks(job)) {
    if (!w.item) continue;
    for (const v of versionsOf(job, w.item)) {
      if (!done.has(w.key + '|' + v.edition)) continue;
      let target; try { target = targetOf(job, v.item, v.edition, { light: true, workKey: w.key, state }); } catch { continue; }
      const s = byFolder.get(norm(target.folder));
      if (!s) continue;
      const keys = (v.item.sources || []).map(x => x.key), no = new Set(s.catalogUnmatched || []);
      if (!keys.length || keys.some(k => no.has(k))) continue;
      const add = keys.filter(k => !handTo.has(k));
      if (!add.length) continue;
      s.catalogMatched = [...new Set((s.catalogMatched || []).concat(add))];
      for (const k of add) handTo.set(k, s.id);
      store.saveLibrary({ series: s });
      tied++;
    }
  }
  return tied;
}
// The library's works by library and work (its versions together), rebuilt when the library changes
let worksMemo = { ver: null, map: null };
function worksByKey() {
  const ver = store.generation();
  if (worksMemo.ver === ver) return worksMemo.map;
  const map = new Map();
  for (const x of Object.values(db.series)) {
    const k = x.libraryId + '\0' + store.seriesMeta(x).workKey;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(x);
  }
  worksMemo = { ver, map };
  return map;
}
// The chapter numbers of the book files in a folder as they are on disk now (downloaded by another job, copied by
// hand, not scanned into the library yet): those aren't downloaded again. Read once per folder for a few seconds,
// and again as soon as the folder changes (its modification time: a file added by another job's run)
const diskMemo = new Map(); // folder → { at, mtime, set }
const BOOK_FILE = /\.(cbz|cbr|zip|rar|cb7|7z|pdf|epub)$/i;
function onDisk(folder) {
  const m = diskMemo.get(folder);
  let mtime = null; try { mtime = fs.statSync(folder).mtimeMs; } catch { /* not there yet */ }
  if (m && m.mtime === mtime && Date.now() - m.at < 5000) return new Set(m.set);
  const set = new Set(filesByNumber(folder).keys());
  if (diskMemo.size > 2000) diskMemo.clear();
  diskMemo.set(folder, { at: Date.now(), mtime, set });
  return new Set(set);
}
// The book files in a folder by their chapter number (as the file name says it): number → file name
function filesByNumber(folder) {
  const out = new Map();
  let names = [];
  try { names = fs.readdirSync(folder); } catch { /* not there yet */ }
  for (const name of names) {
    if (!BOOK_FILE.test(name)) continue;
    const base = name.replace(BOOK_FILE, '');
    const hit = /(?:^|[\s._-])(?:chapter|chap|ch|c|episode|ep|e|#)[\s._-]*0*(\d+(?:\.\d+)?)/i.exec(base) || /^0*(\d+(?:\.\d+)?)(?:\D|$)/.exec(base);
    const n = hit && numText(hit[1]);
    if (n && !out.has(n)) out.set(n, name);
  }
  return out;
}
const readState = id => { try { return JSON.parse(fs.readFileSync(path.join(jobDir(id), 'state.json'), 'utf8')); } catch { return { chapters: {} }; } };
const chapterKey = (workKey, edition, c) => `${workKey}|${edition}|${numText(c.n) || 't:' + String(c.t || '').toLowerCase()}`;
// One version's chapters with what the job knows of them
function versionChapters(job, w, v, state) {
  const d = catalog.detail(v.item.key);
  const order = job.sourceOrder;
  const target = targetOf(job, v.item, v.edition, { workKey: w.key, state });
  const out = [];
  for (const c of d.allChapters) {
    const x = parseFloat(c.n);
    if (job.minChapter != null && !(x >= job.minChapter)) continue;
    if (job.maxChapter != null && !(x <= job.maxChapter)) continue;
    const links = c.links.filter(l => order.includes(l.sourceId) && l.u).sort((a, b) => order.indexOf(a.sourceId) - order.indexOf(b.sourceId));
    const key = chapterKey(w.key, v.edition, c);
    const st = state.chapters[key] || null;
    const inLibrary = Boolean(numText(c.n) && target.have.has(numText(c.n)));
    out.push({ key, n: c.n, t: c.t, d: c.d, edition: v.edition, links, state: st, inLibrary, file: path.join(target.folder, chapterFileName(c)), meta: d });
  }
  splitChapters(out);
  return { target, chapters: out.sort((a, b) => (parseFloat(a.n) || 0) - (parseFloat(b.n) || 0)) };
}
// A chapter one site has whole (5) and another split in parts (5.1, 5.2): only one of the two is downloaded, the
// whole one first. A decimal chapter is a part of N only when none of the sites that have it has N itself (a site
// with both 5 and 5.5 has an extra chapter 5.5, downloaded as usual). Sets c.covered on the ones not downloaded:
//   { by: 'whole', n: '5' }          a part, when the whole chapter is downloaded (or will be)
//   { by: 'parts', parts: ['5.1'] }  the whole chapter, when its parts were downloaded already, or the whole one
//                                    can't be had (premium everywhere, failed) and the parts are downloaded instead
function splitChapters(chapters) {
  const isDone = c => Boolean((c.state && c.state.status === 'done') || c.inLibrary);
  const wholeOf = new Map();
  for (const c of chapters) { const x = parseFloat(c.n); if (Number.isInteger(x) && c.links.length) wholeOf.set(x, c); }
  const parts = new Map(); // whole chapter → its parts
  for (const c of chapters) {
    const x = parseFloat(c.n);
    if (!Number.isFinite(x) || Number.isInteger(x) || !c.links.length) continue;
    const w = wholeOf.get(Math.floor(x));
    if (!w) continue;
    const wholeSites = new Set(w.links.map(l => l.sourceId));
    if (c.links.some(l => wholeSites.has(l.sourceId))) continue; // (an extra chapter of a site that has the whole one)
    if (!parts.has(w)) parts.set(w, []);
    parts.get(w).push(c);
  }
  for (const [w, ps] of parts) {
    const names = ps.map(p => numText(p.n) || p.n);
    const wholeCanBeHad = w.links.some(l => !l.pr) && !(w.state && (w.state.status === 'failed' || w.state.status === 'locked'));
    if (isDone(w)) { for (const p of ps) if (!isDone(p)) p.covered = { by: 'whole', n: numText(w.n) }; }
    else if (ps.some(isDone) || !wholeCanBeHad) w.covered = { by: 'parts', parts: names };
    else for (const p of ps) p.covered = { by: 'whole', n: numText(w.n) };
  }
}
const statusOf = c => (c.state && c.state.status === 'done') || c.inLibrary ? 'done' : c.covered ? 'covered' : c.state ? c.state.status : !c.links.length ? 'nosource' : c.links.every(l => l.pr) ? 'locked' : 'pending';
// What a run downloads: per work in the job's order, the chapters not downloaded yet (new ones; locked ones, which
// may be free now; failed ones once a day, or all on a full pass; on a full pass also downloaded ones whose file is
// gone), up to maxPerRun
// only (a Set of chapter keys: Retry failed chapters): just those, whatever the run's limit
// covers (an array, optional): filled with the covers to save — [{ folder, title, sources: [{ url, referer, sourceId }] }]
// for each version whose folder exists or gets chapters now and has no cover image yet (job.saveCover)
// coversOnly (Save missing covers): no chapters; the cover of every version whose folder is in the library and has
// no cover image yet, whatever the job's saveCover
function plan(job, { full = false, only = null, covers = null, coversOnly = false } = {}) {
  const state = readState(job.id);
  const chapters = [];
  const now = Date.now();
  for (const w of jobWorks(job)) {
    if (!w.item || (w.blacklisted && !coversOnly)) continue;
    for (const v of versionsOf(job, w.item)) {
      if (coversOnly) {
        let target; try { target = targetOf(job, v.item, v.edition, { workKey: w.key, state }); } catch { continue; }
        if (covers.some(x => x.folder === target.folder) || !fs.existsSync(target.folder) || hasCoverFile(target.folder)) continue;
        const e = coverEntry(job, w, v, target);
        if (e) covers.push(e);
        continue;
      }
      let vc;
      try { vc = versionChapters(job, w, v, state); } catch { continue; }
      if (covers && job.saveCover !== false && !only) {
        const before = chapters.length;
        const wantCover = () => {
          if (covers.some(x => x.folder === vc.target.folder) || hasCoverFile(vc.target.folder)) return;
          if (!fs.existsSync(vc.target.folder) && chapters.length === before) return;
          const e = coverEntry(job, w, v, vc.target);
          if (e) covers.push(e);
        };
        vc.done = wantCover; // (after this version's chapters are listed)
      }
      const mm = job.matchedMeta ? matchedInfo(matchedSeries(w, v, vc.target)) : null;
      for (const c of vc.chapters) {
        if (c.inLibrary || !c.links.length) continue;
        if (only && !only.has(c.key)) continue;
        if (c.covered) continue; // (split chapters: the whole one, or its parts, is downloaded instead)
        const st = c.state;
        if (st && st.status === 'done' && !(full && st.file && !fs.existsSync(st.file))) continue;
        if (st && st.status === 'failed' && !full && now - Date.parse(st.at || 0) < FAILED_RETRY_MS) continue;
        if (c.links.every(l => l.pr) && st && st.status === 'locked' && !full) continue; // (still premium everywhere: nothing to ask)
        const m = c.meta;
        const meta = { series: path.basename(vc.target.folder), authors: (m.authors || []).slice(0, 8), genres: (m.genres || []).slice(0, 20), summary: String(m.summary || '').slice(0, 4000) };
        if (mm) {
          if (mm.authors.length) meta.authors = mm.authors.slice(0, 8);
          if (mm.genres.length) meta.genres = mm.genres.slice(0, 20);
          if (mm.summary) meta.summary = mm.summary.slice(0, 4000);
          if (mm.tags.length) meta.tags = mm.tags.slice(0, 30);
          if (mm.year) meta.year = mm.year;
          if (mm.publisher) meta.publisher = mm.publisher;
        }
        chapters.push({ key: c.key, workKey: w.key, workTitle: w.title, edition: v.edition, n: c.n != null ? numText(c.n) || c.n : null, t: chapterName(c), l: (c.links.find(l => l.l) || {}).l || null,
          file: c.file, links: c.links.map(l => ({ sourceId: l.sourceId, u: l.u, pr: Boolean(l.pr) })), meta });
        if (job.maxPerRun && !only && chapters.length >= job.maxPerRun) { if (vc.done) vc.done(); return chapters; }
      }
      if (vc.done) vc.done();
    }
  }
  return chapters;
}
// Does a folder have its cover image (cover.jpg, cover.webp…: what the library scan takes as the work's folder cover)?
const COVER_FILE = /^cover\.(jpe?g|png|webp|gif|avif|bmp)$/i;
function hasCoverFile(folder) {
  try { return fs.readdirSync(folder).some(n => COVER_FILE.test(n)); } catch { return false; }
}
// The library work a version's metadata and cover come from (job.matchedMeta): the one the catalog work is matched
// with — this version's own folder's work, else the version's match, else the work's — as the library shows it (a
// version other than the work's main one shows the main one's metadata and cover)
function matchedSeries(w, v, target) {
  const ids = [target && target.seriesId, v.item.inLibrary && v.item.inLibrary.seriesId, w.item && w.item.inLibrary && w.item.inLibrary.seriesId];
  for (const id of ids) {
    const s = id && db.series[id];
    if (s) return db.series[store.workOwnerId(s)] || s;
  }
  return null;
}
const personName = a => (typeof a === 'string' ? a : a && a.name) || '';
function matchedInfo(s) {
  if (!s) return null;
  const m = store.seriesMeta(s);
  return { authors: [...new Set((m.authors || []).map(personName).filter(Boolean))], genres: (m.genres || []).slice(), tags: (m.tags || []).slice(),
    summary: String(m.summary || ''), year: m.year || null, publisher: m.publisher || '' };
}
// A version's cover to save into its folder: { folder, title, file? (the matched library work's cover image, with
// job.matchedMeta), sources: [the catalog's cover on the job's sites first] } or null (none anywhere)
function coverEntry(job, w, v, target) {
  const e = { folder: target.folder, title: path.basename(target.folder), sources: [] };
  if (job.matchedMeta) {
    const s = matchedSeries(w, v, target);
    // (its own cover: chosen in Edit, a folder source's, Identify's; else its folder's cover.jpg, from another folder)
    let mc = s && store.metadataCover(s);
    if (!mc && s) { const fc = store.folderCover(s, { any: true }); if (fc && path.dirname(fc.file) !== path.resolve(target.folder)) mc = fc; }
    if (mc && fs.existsSync(mc.file)) e.file = mc.file;
  }
  const key = v.item.coverKey || v.item.key;
  const mine = catalog.coverSources(key).filter(s => job.sourceOrder.includes(s.sourceId) || !s.sourceId);
  e.sources = (mine.length ? mine : catalog.coverSources(key)).slice(0, 4);
  return e.file || e.sources.length ? e : null;
}

/* ---------------- runs: detached processes ---------------- */
const queue = []; // { jobId, full, reason }
const recent = new Map(); // jobId → runId of the last finished run noticed
const readProgress = id => { try { return JSON.parse(fs.readFileSync(path.join(jobDir(id), 'progress.json'), 'utf8')); } catch { return null; } };
const alive = pid => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function liveRun(id) {
  const p = readProgress(id);
  if (!p || (p.status !== 'running' && p.status !== 'starting')) return null;
  const beat = Date.parse(p.heartbeatAt || p.startedAt || 0) || 0;
  if (p.status === 'starting' && Date.now() - beat < 20000) return p;
  // (working out what to download reads the whole catalog in one go: its heartbeat can pause for a while)
  if (alive(p.pid) && Date.now() - beat < (p.phase === 'planning' ? 600000 : 30000)) return p;
  Object.assign(p, { status: 'failed', error: 'The download process stopped unexpectedly', finishedAt: new Date().toISOString() });
  try { fs.writeFileSync(path.join(jobDir(id), 'progress.json'), JSON.stringify(p)); } catch { /* gone */ }
  return null;
}
// only: just these chapter keys (Retry failed chapters); a run of everything already waiting takes them anyway
// coversOnly (Save missing covers): no chapter downloaded, only the covers of the job's works' folders that have none
function run(id, { full = false, reason = 'manual', only = null, coversOnly = false } = {}) {
  const j = mustJob(id);
  if (liveRun(id)) return { status: 'running' };
  const q = queue.find(x => x.jobId === id);
  if (q) {
    // (a download asked for while covers wait: the download, which saves covers too)
    if (q.coversOnly && !coversOnly) Object.assign(q, { coversOnly: false, full: Boolean(full), only: only && !full ? only.slice() : null });
    else if (!coversOnly) { q.full = q.full || full; q.only = q.only && only ? [...new Set(q.only.concat(only))] : null; }
    return { status: 'queued' };
  }
  queue.push(coversOnly ? { jobId: j.id, full: false, reason, only: null, coversOnly: true } : { jobId: j.id, full: Boolean(full), reason, only: only && !full ? only.slice() : null });
  pump();
  return { status: liveRun(id) ? 'running' : 'queued' };
}
// Stop: no new chapter is started, the ones downloading are finished and saved. force (Cancel now): the run ends at
// once — chapters still downloading are dropped (nothing of them saved, their state left as it was: downloaded
// again next time); chapters already saved stay
function stop(id, { force = false } = {}) {
  const qi = queue.findIndex(q => q.jobId === id);
  if (qi !== -1) queue.splice(qi, 1);
  if (!liveRun(id)) return qi !== -1;
  if (force) fs.writeFileSync(path.join(jobDir(id), 'cancel'), new Date().toISOString());
  fs.writeFileSync(path.join(jobDir(id), 'stop'), new Date().toISOString());
  return true;
}
const runTitle = (j, full, only, coversOnly) => `${coversOnly ? 'Saving missing covers' : full ? 'Full download pass' : only ? `Retry of ${only.length} failed chapter(s)` : 'Download'}: "${j.name}"`;
function startRun(q) {
  const j = db.downloadJobs[q.jobId];
  if (!j) return;
  try { tieDownloaded(j); } catch (e) { console.error('[downloads] matching the downloaded works:', e.message); }
  const dir = jobDir(j.id);
  fs.mkdirSync(dir, { recursive: true });
  // What to download is worked out by the run's own process (plan, in runner.js), not here: with thousands of
  // works (every work of some sites) reading their chapter lists takes a while, and the server stays free. The
  // process reads the library and the catalog from disk (read-only), so what's waiting to be saved is saved first;
  // the job's settings travel with it (a job just saved is planned as it is now).
  store.flushAll();
  const runId = 'd' + Date.now().toString(36);
  const startedAt = new Date();
  const logFile = tasks.logPathFor('download', runId, startedAt);
  try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); fs.writeFileSync(logFile, `# ${runTitle(j, q.full, q.only, q.coversOnly)}\n`); } catch { /* best effort */ }
  const sources = {};
  for (const sid of j.sourceOrder) {
    const s = db.catalogSources[sid];
    if (s) sources[sid] = { id: sid, name: s.name, type: s.type, baseUrl: s.baseUrl, gapMs: s.gapMs, concurrency: s.concurrency, access: s.access || null, selectors: s.selectors ? { pageImages: s.selectors.pageImages || null } : null };
  }
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ runId, jobId: j.id, jobName: j.name, full: q.full, reason: q.reason, logFile, allowLocal: ALLOW_LOCAL,
    mode: j.mode, concurrency: j.concurrency, pageConcurrency: j.pageConcurrency || 0, sources, plan: true, only: q.only || null, coversOnly: Boolean(q.coversOnly), job: j }));
  fs.rmSync(path.join(dir, 'stop'), { force: true });
  fs.rmSync(path.join(dir, 'cancel'), { force: true });
  fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify({ runId, jobId: j.id, status: 'starting', full: q.full, coversOnly: Boolean(q.coversOnly), startedAt: startedAt.toISOString(), total: 0, done: 0, phase: 'planning' }));
  const out = fs.openSync(path.join(dir, 'run.log'), 'a');
  const child = spawn(process.execPath, [path.join(__dirname, 'runner.js'), dir], { detached: true, stdio: ['ignore', out, out], windowsHide: true, env: Object.assign({}, process.env, { THOTH_DB_READONLY: '1' }) });
  fs.closeSync(out);
  child.unref();
  runTask(j.id, runId, q.full, logFile, startedAt, q.only, q.coversOnly);
  console.log(`[downloads] "${j.name}": run started as its own process (pid ${child.pid}): it works out what to ${q.coversOnly ? 'save' : 'download'}, then ${q.coversOnly ? 'saves' : 'downloads'} it`);
}
// In the run's process (runner.js): the chapters to download for this job (its settings as sent), from the library
// and the catalog as they are on disk
function planFor(job, { full = false, only = null, coversOnly = false } = {}) {
  if (!job || !Array.isArray(job.works)) throw new Error('No job settings');
  db.downloadJobs[job.id] = job; // (as the server sent it: the process doesn't save anything)
  const covers = [];
  const chapters = plan(job, { full, only: Array.isArray(only) ? new Set(only) : null, covers, coversOnly: Boolean(coversOnly) });
  return { chapters, covers };
}
function runTask(jobId, runId, full, logFile, startedAt, only, coversOnly) {
  if (tasks.find(runId)) return;
  const j = db.downloadJobs[jobId] || { name: jobId };
  tasks.start({ kind: 'download', id: runId, title: runTitle(j, full, only, coversOnly), logFile, startedAt, cancel: () => stop(jobId),
    progress: () => {
      const p = readProgress(jobId) || {};
      const started = Date.parse(p.startedAt || 0) || Date.now();
      const eta = p.done >= 2 && p.total ? Math.round((Date.now() - started) / p.done * (p.total - p.done)) : null;
      return { phase: 'downloading', done: p.done || 0, total: p.total || 0, percent: p.total ? Math.min(100, Math.floor((p.done || 0) / p.total * 100)) : null, etaMs: eta, current: p.current || [] };
    } });
}
let pumpTimer = null;
function pump() {
  // Runs still going from before a restart: their tasks again
  for (const id of Object.keys(db.downloadJobs)) {
    const p = liveRun(id);
    if (p && p.runId && !tasks.find(p.runId)) {
      let r = null; try { r = JSON.parse(fs.readFileSync(path.join(jobDir(id), 'run.json'), 'utf8')); } catch { /* none */ }
      if (r && r.runId === p.runId) runTask(id, p.runId, r.full, r.logFile, p.startedAt, r.only, r.coversOnly);
    }
  }
  let running = Object.keys(db.downloadJobs).filter(id => liveRun(id)).length;
  while (queue.length && running < MAX_RUNS()) {
    const q = queue.shift();
    if (liveRun(q.jobId)) continue;
    startRun(q);
    if (liveRun(q.jobId)) running++;
  }
  // Finished runs: noted once (the job's last run, the task, a library scan for the new files)
  for (const [id, j] of Object.entries(db.downloadJobs)) {
    const p = readProgress(id);
    if (!p || !p.finishedAt || recent.get(id) === p.runId) continue;
    const first = !recent.has(id) && !pumpTimer;
    recent.set(id, p.runId);
    if (first && j.lastRunId === p.runId) continue; // (noticed before a restart)
    const summary = p.error || (p.coversOnly ? (p.total ? `${p.covers || 0} of ${p.total} missing cover(s) saved` : 'no cover missing') + (p.status === 'stopped' ? ' (stopped)' : '') :
      p.status === 'done' && !p.total ? 'nothing new to download' : `${p.ok || 0} downloaded, ${p.failed || 0} failed, ${p.locked || 0} locked` +
      (p.status === 'stopped' ? (p.cancelled ? `, cancelled: ${p.discarded || 0} chapter(s) being downloaded dropped, ${Math.max(0, (p.total || 0) - (p.done || 0) - (p.discarded || 0))} not started` : `, ${(p.total || 0) - (p.done || 0)} not started (stopped)`) : ''));
    tasks.endById(p.runId, p.status === 'done' ? 'done' : p.status === 'stopped' ? 'stopped' : 'failed', summary);
    let full = false; try { full = JSON.parse(fs.readFileSync(path.join(jobDir(id), 'run.json'), 'utf8')).full; } catch { /* gone */ }
    Object.assign(j, { lastRunId: p.runId, lastRunAt: p.finishedAt, lastStatus: summary, nextRunAt: j.enabled ? nextRun(j.schedule) : null });
    if (full && p.status === 'done') j.fullPassAt = p.finishedAt;
    store.saveLibrary();
    // (then the works it downloaded into are tied to their catalog works)
    if ((p.ok || p.covers) && db.libraries[j.libraryId]) {
      require('../scanner').scanLibrary(j.libraryId, { mode: 'quick', reason: 'trigger' })
        .then(() => { const n = tieDownloaded(j); if (n) console.log(`[downloads] "${j.name}": ${n} library work(s) matched with the catalog works downloaded into them`); })
        .catch(e => { if (e && e.code !== 'notFound') console.error('[downloads] after the scan:', e.message); });
    }
    console.log(`[downloads] "${j.name}" ${p.status}: ${summary}`);
  }
  clearTimeout(pumpTimer);
  pumpTimer = setTimeout(pump, queue.length || running ? 2000 : 30000);
  pumpTimer.unref();
}
// Scheduled runs (checked every minute)
let tickTimer = null;
function tick() {
  const now = Date.now();
  for (const j of Object.values(db.downloadJobs)) {
    if (!j.enabled || !j.nextRunAt || Date.parse(j.nextRunAt) > now) continue;
    j.nextRunAt = nextRun(j.schedule, now);
    store.saveLibrary();
    run(j.id, { reason: 'schedule' });
  }
}
function start() {
  pump();
  clearInterval(tickTimer);
  tickTimer = setInterval(tick, 60000);
  tickTimer.unref();
}

/* ---------------- views ---------------- */
function counts(job, state) {
  const c = { done: 0, failed: 0, locked: 0, bytes: 0 };
  for (const s of Object.values(state.chapters || {})) { if (c[s.status] != null) c[s.status]++; if (s.status === 'done') c.bytes += s.bytes || 0; }
  return c;
}
function runView(id) {
  const q = queue.find(x => x.jobId === id);
  if (q) return { status: 'queued', full: q.full };
  const p = liveRun(id);
  if (!p) return null;
  const started = Date.parse(p.startedAt || 0) || Date.now();
  return { status: 'running', phase: p.phase || 'downloading', pid: p.pid || null, full: Boolean(p.full), coversOnly: Boolean(p.coversOnly), covers: p.covers || 0, startedAt: p.startedAt, total: p.total || 0, done: p.done || 0, ok: p.ok || 0, failed: p.failed || 0, locked: p.locked || 0,
    stopping: fs.existsSync(path.join(jobDir(id), 'stop')), cancelling: fs.existsSync(path.join(jobDir(id), 'cancel')),
    bytes: p.bytes || 0, current: p.current || [], etaMs: p.done >= 2 && p.total ? Math.round((Date.now() - started) / p.done * (p.total - p.done)) : null };
}
function view(j, { details = false } = {}) {
  const state = readState(j.id);
  const works = jobWorks(j);
  const v = {
    id: j.id, name: j.name, enabled: j.enabled, libraryId: j.libraryId, libraryName: (db.libraries[j.libraryId] || {}).name || null,
    sourceOrder: j.sourceOrder, listSources: j.listSources, autoAll: j.autoAll, mode: j.mode, versions: j.versions, combined: j.combined || 'any', saveCover: j.saveCover !== false, matchedMeta: Boolean(j.matchedMeta), concurrency: j.concurrency, pageConcurrency: j.pageConcurrency || 0,
    minChapter: j.minChapter != null ? j.minChapter : null, maxChapter: j.maxChapter != null ? j.maxChapter : null, maxPerRun: j.maxPerRun || 0, workOrder: j.workOrder,
    blacklist: j.blacklist || null, schedule: j.schedule, nextRunAt: j.enabled ? j.nextRunAt || null : null, lastRunAt: j.lastRunAt || null, lastStatus: j.lastStatus || null,
    fullPassAt: j.fullPassAt || null, excluded: (j.excluded || []).length, worksCount: works.length, someWorks: works.slice(0, 4).map(w => w.title),
    blacklisted: works.filter(w => w.blacklisted).length, counts: counts(j, state), run: runView(j.id)
  };
  if (details) v.works = works.map(w => workRow(j, w, state));
  return v;
}
// A work of the job with its chapters counted (every version the job downloads)
function workRow(job, w, state) {
  const row = { key: w.key, title: w.title, auto: w.auto, blacklisted: w.blacklisted, position: w.position, addedAt: w.addedAt, inCatalog: Boolean(w.item),
    cover: w.item ? w.item.cover && w.item.coverKey : null, chapters: 0, done: 0, pending: 0, locked: 0, failed: 0, folders: [] };
  if (!w.item) return row;
  for (const v of versionsOf(job, w.item)) {
    let vc; try { vc = versionChapters(job, w, v, state); } catch { continue; }
    row.folders.push(path.relative(db.libraries[job.libraryId].root, vc.target.folder));
    for (const c of vc.chapters) {
      row.chapters++;
      const s = statusOf(c);
      if (s === 'done' || s === 'covered') row.done++; else if (s === 'locked') row.locked++; else if (s === 'failed') row.failed++; else if (s === 'pending') row.pending++;
    }
  }
  return row;
}
function list() { return { jobs: Object.values(db.downloadJobs).map(j => view(j)).sort((a, b) => store.collator.compare(a.name, b.name)), versions: VERSIONS }; }
function get(id) { return view(mustJob(id), { details: true }); }
// One work's chapters in a job: per version, each chapter's state, its sites' links, the file
function workChapters(id, key) {
  const j = mustJob(id);
  const w = jobWorks(j).find(x => x.key === key);
  if (!w) throw err(404, 'notFound', 'That work is not in this job');
  if (!w.item) return { key, title: w.title, versions: [] };
  const state = readState(j.id);
  const names = id2 => (db.catalogSources[id2] || {}).name || id2;
  return {
    key, title: w.title, blacklisted: w.blacklisted,
    versions: versionsOf(j, w.item).map(v => {
      const vc = versionChapters(j, w, v, state);
      return { edition: v.edition, folder: path.relative(db.libraries[j.libraryId].root, vc.target.folder), chapters: vc.chapters.map(c => ({
        key: c.key, n: c.n, t: c.t, d: c.d, status: statusOf(c), inLibrary: c.inLibrary, file: path.basename(c.file), covered: c.covered || null,
        source: c.state && c.state.sourceName || null, pages: c.state && c.state.pages || null, bytes: c.state && c.state.bytes || null, width: c.state && c.state.width || null,
        error: c.state && c.state.status !== 'done' ? c.state.error || null : null, at: c.state ? c.state.at || null : null,
        links: c.links.map(l => ({ source: names(l.sourceId), u: l.u, pr: Boolean(l.pr) }))
      })) };
    })
  };
}
// Failed chapters tried again: the whole job's, one work's (key) or one chapter (chapter: its key); locked ones too
// with locked. They're no longer waiting for their once-a-day retry; with now, a run of just them starts at once
// (else the next run takes them)
function retry(id, { key = null, chapter = null, locked = false, now = false } = {}) {
  const j = mustJob(id);
  if (liveRun(id)) throw err(409, 'running', 'The job is downloading now: try again when it ends');
  const state = readState(j.id);
  const keys = [];
  for (const [k, s] of Object.entries(state.chapters)) {
    if (!(s.status === 'failed' || (locked && s.status === 'locked'))) continue;
    if (chapter ? k !== chapter : key && !k.startsWith(key + '|')) continue;
    delete state.chapters[k]; keys.push(k);
  }
  if (keys.length) {
    fs.mkdirSync(jobDir(j.id), { recursive: true });
    fs.writeFileSync(path.join(jobDir(j.id), 'state.json'), JSON.stringify(state));
  }
  const out = { retried: keys.length };
  if (now && keys.length) out.run = run(id, { reason: 'retry', only: keys }).status;
  return out;
}
// Check chapters: every chapter of the job's works matched again with the library and its folders, to see what's
// missing. A chapter recorded as downloaded whose file is gone is matched again with the file of its number in the
// folder (renamed or replaced by hand: relinked); with none, and the library without it, its record is dropped (gone:
// downloaded again by the next run). Then per version: the chapters the sites have that the library hasn't (by
// state: pending — the next run downloads them —, locked, failed, nosource) and the gaps (whole numbers between 1
// and the last chapter that neither the library nor any site has).
// → { checked: { works, versions, chapters, inLibrary }, relinked, gone, missing, locked, failed, nosource, gaps, works: [rows with something] }
function recheck(id) {
  const j = mustJob(id);
  if (liveRun(id)) throw err(409, 'running', 'The job is downloading now: try again when it ends');
  const state = readState(j.id);
  let changed = false;
  const out = { checked: { works: 0, versions: 0, chapters: 0, inLibrary: 0 }, relinked: 0, gone: 0, missing: 0, locked: 0, failed: 0, nosource: 0, gaps: 0, works: [] };
  const lib = db.libraries[j.libraryId];
  const LIST = 300;
  for (const w of jobWorks(j)) {
    if (!w.item) continue;
    out.checked.works++;
    for (const v of versionsOf(j, w.item)) {
      let vc; try { vc = versionChapters(j, w, v, state); } catch { continue; }
      out.checked.versions++;
      const folder = vc.target.folder, files = filesByNumber(folder);
      const row = { key: w.key, title: w.title, edition: v.edition, folder: lib ? path.relative(lib.root, folder) : folder, relinked: [], gone: [], missing: [], locked: [], failed: [], nosource: [], gaps: [] };
      const label = c => numText(c.n) || String(c.t || '?');
      for (const c of vc.chapters) {
        out.checked.chapters++;
        const st = c.state, n = numText(c.n);
        if (st && st.status === 'done' && !(st.file && fs.existsSync(st.file))) {
          if (n && files.has(n)) { st.file = path.join(folder, files.get(n)); row.relinked.push(label(c)); changed = true; }
          else if (!c.inLibrary) { delete state.chapters[c.key]; c.state = null; row.gone.push(label(c)); changed = true; }
        }
        const s = statusOf(c);
        if (s === 'done' || s === 'covered') { if (c.inLibrary || (c.state && c.state.status === 'done')) out.checked.inLibrary++; continue; }
        (s === 'pending' ? row.missing : row[s] || row.missing).push(label(c));
      }
      // Gaps: whole numbers up to the last chapter known (the library's or a site's) that nobody has
      const known = new Set(vc.target.have);
      for (const c of vc.chapters) { const n = numText(c.n); if (n) known.add(n); }
      const last = Math.max(0, ...[...known].map(Number).filter(Number.isFinite));
      if (known.size) for (let i = 1; i <= Math.min(last, 5000); i++) if (!known.has(String(i))) row.gaps.push(String(i));
      for (const k of ['relinked', 'gone', 'missing', 'locked', 'failed', 'nosource', 'gaps']) { out[k] += row[k].length; row[k] = row[k].sort((a, b) => parseFloat(a) - parseFloat(b)).slice(0, LIST); }
      if (['relinked', 'gone', 'missing', 'locked', 'failed', 'nosource', 'gaps'].some(k => row[k].length) && out.works.length < 1000) out.works.push(row);
    }
  }
  if (changed) {
    fs.mkdirSync(jobDir(j.id), { recursive: true });
    fs.writeFileSync(path.join(jobDir(j.id), 'state.json'), JSON.stringify(state));
  }
  return out;
}
// Files renamed by a file job (old path → new path): the jobs' records of downloaded chapters follow, so a full pass
// doesn't take them for gone (a job downloading now keeps its records: its chapters are found by number anyway)
function renamedFiles(moves) {
  let n = 0;
  for (const j of Object.values(db.downloadJobs)) {
    if (liveRun(j.id)) continue;
    const state = readState(j.id);
    let changed = false;
    for (const s of Object.values(state.chapters || {})) {
      const to = s.file && moves.get(path.resolve(s.file));
      if (to && fs.existsSync(to) && !fs.existsSync(s.file)) { s.file = to; changed = true; n++; }
    }
    if (changed) fs.writeFileSync(path.join(jobDir(j.id), 'state.json'), JSON.stringify(state));
  }
  return n;
}
// Book files deleted from the library (a work deleted with its files): the jobs forget they downloaded them, so the
// next run downloads those chapters again (a full pass would; a usual run only gets chapters not downloaded yet).
// paths: absolute paths → how many records were forgotten. (A job downloading now is left alone: its run saves its
// own records, and the chapters' files are looked for on disk anyway.)
function forgetFiles(paths) {
  const norm = p => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
  const gone = new Set([...paths].map(norm));
  let n = 0;
  if (!gone.size) return 0;
  for (const j of Object.values(db.downloadJobs)) {
    if (liveRun(j.id)) continue;
    const state = readState(j.id);
    let changed = false;
    for (const [k, c] of Object.entries(state.chapters || {})) {
      if (c && c.file && gone.has(norm(c.file))) { delete state.chapters[k]; changed = true; n++; }
    }
    if (changed) fs.writeFileSync(path.join(jobDir(j.id), 'state.json'), JSON.stringify(state));
  }
  return n;
}
// The download jobs that keep these library works (series ids: a work and its versions) up to date: a job's work
// whose version is downloaded into one of their folders → [{ jobId, name, key (the job's work), title, auto }]
function jobsOfSeries(ids) {
  const want = new Set(ids), out = [];
  if (!want.size) return out;
  // (only catalog works that may be these: matched with them, or with chapters downloaded into their folders)
  const norm = p => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
  const folders = new Set();
  for (const id of want) { const s = db.series[id], lib = s && db.libraries[s.libraryId]; if (lib && s.relPath != null) folders.add(norm(path.join(lib.root, s.relPath))); }
  const maybe = new Set(catalog.worksForSeries([...want]).map(x => x.key));
  for (const j of Object.values(db.downloadJobs)) {
    if (!db.libraries[j.libraryId]) continue;
    const state = readState(j.id);
    const here = new Set();
    for (const [k, c] of Object.entries(state.chapters || {})) if (c && c.status === 'done' && c.file && folders.has(norm(path.dirname(c.file)))) here.add(k.split('|')[0]);
    for (const w of jobWorks(j)) {
      if (!w.item || !(maybe.has(w.item.key) || maybe.has(w.key) || here.has(w.key))) continue;
      const hit = versionsOf(j, w.item).some(v => { try { const t = targetOf(j, v.item, v.edition, { light: true, workKey: w.key, state }); return t.seriesId && want.has(t.seriesId); } catch { return false; } });
      if (hit) out.push({ jobId: j.id, name: j.name, key: w.key, title: w.title, auto: w.auto });
    }
  }
  return out;
}
// Catalog work key → the jobs it's in ([{ id, name }]), for the catalog's marks; built once per data version
let jobIndexMemo = { ver: null, map: null };
function jobIndex() {
  const ver = catalog.dataVersion(); // (jobs are saved with the whole library: part of it)
  if (jobIndexMemo.ver === ver) return jobIndexMemo.map;
  const map = new Map();
  for (const j of Object.values(db.downloadJobs)) {
    for (const w of jobWorks(j)) {
      if (!w.item) continue;
      const keys = [w.item.key].concat((w.item.versions || []).map(v => v.key));
      for (const k of keys) { if (!map.has(k)) map.set(k, []); const l = map.get(k); if (!l.some(x => x.id === j.id)) l.push({ id: j.id, name: j.name }); }
    }
  }
  jobIndexMemo = { ver, map };
  return map;
}
// Catalog list items marked with their jobs (inJobs)
function markItems(items) { const idx = jobIndex(); if (!idx.size) return items; for (const it of items || []) { const j = idx.get(it.key); if (j) it.inJobs = j; } return items; }
// The jobs a catalog work is in (for its page's Download button)
function jobsOfWork(key) {
  const it = catalog.itemByKey(key);
  if (!it) return [];
  return Object.values(db.downloadJobs).filter(j => jobWorks(j).some(w => w.item && w.item.key === it.key)).map(j => ({ id: j.id, name: j.name }));
}
// The Processes page: every run is its own process (its pid), planning then downloading; what waits; what's next
function info() {
  const runs = [];
  for (const [id, j] of Object.entries(db.downloadJobs)) {
    const p = liveRun(id);
    if (p) runs.push({ jobId: id, name: j.name, pid: p.pid || null, mem: p.mem || null, phase: p.phase || 'downloading', full: Boolean(p.full), startedAt: p.startedAt || null, done: p.done || 0, total: p.total || 0, ok: p.ok || 0, failed: p.failed || 0, locked: p.locked || 0, current: (p.current || []).slice(0, 4) });
  }
  const next = Object.values(db.downloadJobs).filter(j => j.enabled && j.nextRunAt).sort((a, b) => String(a.nextRunAt).localeCompare(String(b.nextRunAt)))[0];
  return { jobs: Object.keys(db.downloadJobs).length, running: runs.length, runs, maxRuns: MAX_RUNS(),
    queued: queue.length, queue: queue.map(q => ({ jobId: q.jobId, name: (db.downloadJobs[q.jobId] || {}).name || q.jobId, full: q.full })),
    next: next ? { jobId: next.id, name: next.name, at: next.nextRunAt } : null };
}

module.exports = { splitChapters, statusOf, renamedFiles, forgetFiles, jobsOfSeries, list, get, createJob, updateJob, removeJob, addWorks, removeWork, restoreExcluded, workChapters, retry, recheck, run, stop, start, pump, plan, planFor, jobsOfWork, info, markItems, jobIndex,
  nextRun, cleanSchedule, chapterFileName, VERSIONS };
