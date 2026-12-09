// Library scanner: keeps series/books in sync with the files on disk.
//   Series = a folder that directly contains book files.  Book = a .cbz/.zip/.pdf file.
//   One-shots: every book file directly in the library folder (and in the optional one-shots folder) is
//   its own work, shown like any other work.
//
// The slow part (walking folders, opening archives, reading ComicInfo.xml and PDFs) runs in the scan
// service: a pool of lowest-priority worker processes (scan-worker.js), started when a scan begins and closed
// when there's nothing left to scan. A scan lists the
// files in one worker, then spreads the new/changed files over all workers, each reading several files at
// a time (Server settings: "Scan processes" and "Files at once per process"). Libraries are scanned one
// at a time; this process applies the results to the database.
const os = require('os');
const fs = require('fs');
const path = require('path');
const { fork } = require('child_process');
const core = require('./scan-core');
const store = require('./db');
const config = require('../config');
const metadata = require('./metadata');
const tasks = require('./tasks');
const backup = require('./backup');
const netshare = require('./netshare');

// Bump when what is read from files changes (2: ComicInfo genres kept apart from tags)
const READ_VERSION = 2;

const { BOOK_EXT, IMAGE_TYPES, parseComicInfo } = core;
const WORKER = path.join(__dirname, 'scan-worker.js');
const IN_PROCESS = process.env.THOTH_SCAN_IN_PROCESS === '1'; // debugging / platforms without fork

// libraryId -> { queued, full, startedAt, filesSeen, toAnalyze, analyzed, again, againFull, worker, mode }
const scanning = new Map();

/* ---------------- page images for the reader (main process, cached) ---------------- */
const entryCache = new Map(); // `${file}|${mtime}` -> sorted image entries
async function imageEntries(file, mtimeMs) {
  const key = `${file}|${mtimeMs}`;
  if (entryCache.has(key)) {
    const v = entryCache.get(key);
    entryCache.delete(key); entryCache.set(key, v); // LRU bump
    return v;
  }
  const images = await core.listImages(file);
  entryCache.set(key, images);
  if (entryCache.size > 64) entryCache.delete(entryCache.keys().next().value);
  return images;
}

/* ---------------- one-shots ----------------
 * Book files directly in the library folder are always one-shots (each its own work). lib.oneshots.folder
 * optionally names one more folder, relative to the library folder, whose files are one-shots too.
 */
function oneshotSettings(lib) {
  const o = lib.oneshots || {};
  // (Older settings had an on/off switch; the library folder itself no longer depends on it)
  return { folder: o.enabled === false ? '' : (o.folder || '') };
}
// "One-shots/", "\\Extras\\Singles" → "One-shots", "Extras<sep>Singles"; null if it tries to leave the library
function normalizeOneshotFolder(value) {
  const parts = String(value || '').split(/[\\/]+/).map(s => s.trim()).filter(Boolean);
  if (parts.some(p => p === '..' || p === '.') || /^[a-zA-Z]:/.test(parts[0] || '')) return null;
  return parts.join(path.sep);
}

/* ---------------- the scan service: a pool of worker processes ----------------
 * state: 'running' | 'stopped' | 'crashed' (gave up after repeated crashes)
 * mode:  'process' (worker processes) | 'inline' (inside the server: THOTH_SCAN_IN_PROCESS=1 or fork unavailable)
 * Whether it should run is saved (settings.scanServiceEnabled), so a stopped service stays stopped after a restart.
 * The processes only exist while there is work: they start when a scan begins and are closed IDLE_MS after the
 * last one ends (a running service with no processes is "idle").
 */
const IDLE_MS = Math.max(0, Number(process.env.THOTH_WORKER_IDLE_MS) || 10000);
const service = {
  mode: IN_PROCESS ? 'inline' : 'process',
  state: 'stopped', workers: [], startedAt: null,
  restarts: 0, crashTimes: [], lastError: null, idleTimer: null
};
let reqSeq = 0;
const cancelled = () => Object.assign(new Error('Scan stopped'), { code: 'cancelled' });

process.on('exit', () => { for (const w of service.workers) try { w.child.kill(); } catch { /* gone */ } });

function setEnabled(enabled) {
  store.db.settings.scanServiceEnabled = enabled;
  store.saveLibrary();
}
function serviceEnabled() { return store.db.settings.scanServiceEnabled !== false; }

function spawnWorker() {
  const child = fork(WORKER, [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], serialization: 'advanced' });
  // Lowest CPU priority so the web server always wins (nice 19 / idle priority on Windows)
  try { os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch { /* not allowed here */ }
  const w = { child, pid: child.pid, startedAt: new Date().toISOString(), stats: null, pending: new Map() };
  child.on('message', m => onWorkerMessage(w, m));
  child.on('error', e => { service.lastError = e.message; });
  child.on('exit', code => onWorkerExit(w, code));
  return w;
}

function startService({ persist = true } = {}) {
  if (persist) { setEnabled(true); service.lastError = null; }
  if (service.state === 'running') return;
  service.state = 'running';
  service.startedAt = new Date().toISOString();
  pump();
}

// The processes a scan needs (started on demand; a stopped idle timer keeps them)
function ensureWorkers() {
  clearTimeout(service.idleTimer); service.idleTimer = null;
  const missing = config.get().scanWorkers - service.workers.length; // (also tops up after a crash)
  if (service.mode !== 'process' || missing <= 0) return;
  try {
    const added = Array.from({ length: missing }, spawnWorker);
    service.workers = service.workers.concat(added);
    console.log(`[library] scan processes started: ${added.length}, pids ${added.map(w => w.pid).join(', ')}`);
  } catch (e) {
    console.warn(`[library] couldn't start scan processes (${e.message}); scanning inside the server`);
    for (const w of service.workers) try { w.child.kill(); } catch { /* ignore */ }
    service.workers = [];
    service.mode = 'inline';
    service.lastError = e.message;
  }
}
function killWorkers(reason) {
  clearTimeout(service.idleTimer); service.idleTimer = null;
  const workers = service.workers;
  service.workers = [];
  // Requests in flight are cancelled; the scan goes back to the front of the queue
  for (const w of workers) {
    for (const p of w.pending.values()) p.reject(cancelled());
    w.pending.clear();
    w.child.removeAllListeners('exit');
    w.child.on('exit', () => {});
    try { w.child.kill(); } catch { /* already gone */ }
  }
  if (workers.length) console.log(`[library] scan processes closed (${reason}; pids ${workers.map(w => w.pid).join(', ')})`);
}
// Nothing left to scan: close the processes after a short while (another scan soon reuses them)
function scheduleIdle() {
  clearTimeout(service.idleTimer);
  if (!service.workers.length) return;
  service.idleTimer = setTimeout(() => { if (!running.size && !queue.length) killWorkers('idle'); }, IDLE_MS);
  service.idleTimer.unref();
}

function stopService({ persist = true } = {}) {
  if (persist) setEnabled(false);
  Object.assign(service, { state: 'stopped', startedAt: null });
  killWorkers('service stopped');
}

function restartService() {
  stopService({ persist: false });
  service.restarts++;
  startService({ persist: true });
}

// Server settings changed: processes that are up restart with the new number (the scan in progress, if any,
// goes back to the front of the line and runs again with them); idle ones just use it next time
config.onChange(changed => {
  if (changed.includes('scanWorkers') && service.state === 'running' && service.mode === 'process' && service.workers.length) {
    killWorkers('settings changed');
    if (running.size || queue.length) ensureWorkers(); else return;
    pump();
  }
});

function request(w, msg, onProgress) {
  return new Promise((resolve, reject) => {
    const reqId = ++reqSeq;
    w.pending.set(reqId, { resolve, reject, onProgress });
    w.child.send(Object.assign({ reqId }, msg));
  });
}

function onWorkerMessage(w, m) {
  if (m.type === 'stats') { w.stats = { rss: m.rss, heapUsed: m.heapUsed, cpuMs: m.cpuMs, at: new Date().toISOString() }; return; }
  const p = w.pending.get(m.reqId);
  if (!p) return;
  if (m.type === 'progress') { if (p.onProgress) p.onProgress(m); }
  else if (m.type === 'result') { w.pending.delete(m.reqId); p.resolve(m.result); }
  else if (m.type === 'error') { w.pending.delete(m.reqId); p.reject(Object.assign(new Error(m.message), { code: m.code })); }
}

// A worker died on its own: fail what it was doing, then replace it (unless processes keep crashing)
function onWorkerExit(w, code) {
  if (!service.workers.includes(w)) return;
  const msg = `Scan process stopped unexpectedly (exit code ${code})`;
  console.error(`[library] ${msg} (pid ${w.pid})`);
  service.lastError = msg;
  service.workers = service.workers.filter(x => x !== w);
  for (const p of w.pending.values()) p.reject(new Error(msg));
  w.pending.clear();
  const now = Date.now();
  service.crashTimes = service.crashTimes.filter(t => now - t < 60000).concat(now);
  if (service.crashTimes.length >= 3) {
    stopService({ persist: false });
    service.state = 'crashed';
    service.lastError = msg;
    console.error('[library] scan processes crashed 3 times in a minute; not restarting them automatically');
    return;
  }
  setTimeout(() => {
    // Replaced only while there is work for it (otherwise the next scan starts a full set anyway)
    if (service.state !== 'running' || !service.workers.length || (!running.size && !queue.length)) return;
    try { service.workers.push(spawnWorker()); service.restarts++; pump(); } catch (e) { service.lastError = e.message; }
  }, 1000).unref();
}

/* ---------------- running one scan ---------------- */
async function listFiles(lib, status, prev, quick) {
  if (service.mode === 'inline') { status.mode = 'server'; return core.listFiles(lib.root, n => { status.filesSeen = n; }, { prev, quick }); }
  // (the least busy process: libraries scanned at the same time list their folders on different ones)
  const w = service.workers.slice().sort((a, b) => a.pending.size - b.pending.size)[0];
  if (!w || service.state !== 'running') throw cancelled();
  status.mode = 'worker';
  status.worker = w.pid;
  return request(w, { type: 'list', root: lib.root, prev, quick }, m => { status.filesSeen = m.filesSeen; });
}

/* ---------------- saved scan index (data/scan-index/<library>.json) ----------------
 * What the last scan saw: every folder with its modification time and its files' sizes/dates. A quick scan
 * reuses the entries of folders that haven't changed, so it only has to check folders, not every file. */
const INDEX_DIR = path.join(store.DATA_DIR, 'scan-index');
const indexFile = libraryId => path.join(INDEX_DIR, `${libraryId}.json`);
function loadIndex(libraryId) {
  try { return JSON.parse(fs.readFileSync(indexFile(libraryId), 'utf8')); } catch { return null; }
}
function saveIndex(libraryId, index) {
  try {
    fs.mkdirSync(INDEX_DIR, { recursive: true });
    const tmp = indexFile(libraryId) + `.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(index));
    fs.renameSync(tmp, indexFile(libraryId));
  } catch (e) { console.error('[library] could not save the scan index:', e.message); }
}
function forgetIndex(libraryId) { fs.rmSync(indexFile(libraryId), { force: true }); }

// Scan modes, lightest first:
//   quick   – folders unchanged since the last scan are not looked into (startup, schedule, triggers)
//   changes – every file's size and date is checked (the "Scan changes" button)
//   full    – every file is read again (first scan of a library, or the "Full scan" button)
// Only new or changed files are opened in quick/changes scans.
const MODES = ['quick', 'changes', 'full'];
const strongest = (a, b) => MODES[Math.max(MODES.indexOf(a), MODES.indexOf(b))];

// Spread the files to read over every worker; each reads `scanConcurrency` files at a time
async function analyzeFiles(lib, rels, status) {
  const concurrency = config.get().scanConcurrency;
  status.toAnalyze = rels.length;
  status.analyzed = 0;
  if (!rels.length) return [];
  if (service.mode === 'inline') return core.analyzeFiles(lib.root, rels, concurrency, n => { status.analyzed = n; });
  const workers = service.workers.slice();
  if (!workers.length || service.state !== 'running') throw cancelled();
  // Small batches handed out as workers finish, so a slow file doesn't hold up the others
  const size = Math.max(2, Math.min(50, Math.ceil(rels.length / (workers.length * 4))));
  const batches = [];
  for (let i = 0; i < rels.length; i += size) batches.push(rels.slice(i, i + size));
  const results = [];
  let next = 0, finished = 0;
  const inFlight = new Map();
  const report = () => { status.analyzed = finished + [...inFlight.values()].reduce((a, b) => a + b, 0); };
  await Promise.all(workers.map(async w => {
    while (next < batches.length) {
      if (service.state !== 'running') throw cancelled();
      const batch = batches[next++];
      inFlight.set(w, 0);
      const res = await request(w, { type: 'analyze', root: lib.root, files: batch, concurrency }, m => { inFlight.set(w, m.analyzed); report(); });
      inFlight.delete(w);
      finished += batch.length;
      report();
      results.push(...res);
    }
  }));
  return results;
}

/* ---------------- applying a scan to the database ---------------- */
async function runScan(job) {
  const { libraryId, status } = job;
  const lib = store.db.libraries[libraryId];
  if (!lib) throw Object.assign(new Error('Library not found'), { status: 404, code: 'notFound' });
  const started = Date.now();
  const log = (...a) => { if (job.task) job.task.log(...a); };
  try {
    status.phase = 'listing';
    log(`listing the files of ${lib.root}`);
    // The first scan of a library is always full; a quick scan needs the saved index of the last one
    const hasBooks = Object.values(store.db.books).some(b => b.libraryId === libraryId);
    if (!hasBooks && !lib.lastScan) job.mode = 'full';
    const prev = job.mode === 'full' ? null : loadIndex(libraryId);
    // A network share: reached first (signed in to with its saved user name and password when it asks, on a Windows
    // server); one that doesn't answer stops the scan here with nothing removed
    try { await netshare.reach(lib.root); } catch (e) { log(`the library folder can't be reached: ${e.code || e.message} — nothing removed`); throw e; }
    const listing = await listFiles(lib, status, prev, job.mode === 'quick');
    status.filesSeen = listing.files.length;
    const full = job.mode === 'full';

    // Read only new or changed files (by size and modification time), or every file for a full scan.
    // Books read by an older version of the reader (READ_VERSION) are read again once.
    const books = new Map(Object.values(store.db.books).filter(b => b.libraryId === libraryId).map(b => [b.relPath, b]));
    // A folder with no book files at all while the library had some: a drive or share that isn't there right now
    // (an empty mount point). Nothing is removed — works, reading progress, collections and read lists stay — and
    // the next scan picks the files up again. (Emptied on purpose: remove the library, or its works, instead.)
    if (!listing.files.length && books.size) {
      log(`no book files found, but the library had ${books.size}: the folder looks unavailable — nothing removed`);
      throw Object.assign(new Error('folderEmpty'), { code: 'folderEmpty' });
    }
    const toRead = listing.files.filter(f => {
      const b = books.get(f.rel);
      return full || !b || b.size !== f.size || b.fileModified !== f.fileModified || (b.readVersion || 1) < READ_VERSION;
    }).map(f => f.rel);
    log(`${listing.files.length} book files found` + (listing.stats && listing.stats.quick ? ` (${listing.stats.dirsReused || 0} of ${listing.stats.dirs || 0} folders unchanged)` : '') + `; ${toRead.length} to read`);
    for (const e of listing.errors.slice(0, 50)) log('cannot list:', typeof e === 'string' ? e : JSON.stringify(e));
    status.phase = 'reading';
    status.readingStartedAt = Date.now();
    const analysis = new Map((await analyzeFiles(lib, toRead, status)).map(r => [r.rel, r]));
    const unreadable = [...analysis.values()].filter(r => r.error);
    log(`read ${analysis.size} files` + (unreadable.length ? `, ${unreadable.length} unreadable` : ''));
    for (const r of unreadable.slice(0, 200)) log('unreadable:', r.rel, '-', r.error);
    status.phase = 'saving';
    if (!store.db.libraries[libraryId]) throw Object.assign(new Error('Library was removed'), { code: 'notFound' });

    const byRel = new Map(listing.files.map(f => [f.rel, Object.assign({}, f, analysis.has(f.rel) ? Object.assign({ changed: true }, analysis.get(f.rel)) : {})]));
    const now = new Date().toISOString();
    const seenBooks = new Set(), seenSeries = new Set();
    let added = 0, updated = 0, anyChange = false; // (anyChange: a work or book changed, appeared or went)

    // Group book files by folder → series. Files directly in the library folder (and in the optional
    // one-shots folder) each become their own work instead.
    const one = oneshotSettings(lib);
    const groups = new Map();
    for (const f of listing.files) {
      const dir = path.dirname(f.rel) === '.' ? '' : path.dirname(f.rel);
      if (dir === '' || (one.folder && dir === one.folder)) { groups.set('oneshot\0' + f.rel, { dir, files: [f.rel], oneshot: true }); continue; }
      if (!groups.has(dir)) groups.set(dir, { dir, files: [], oneshot: false });
      groups.get(dir).files.push(f.rel);
    }

    for (const { dir, files, oneshot } of groups.values()) {
      files.sort((a, b) => store.collator.compare(path.basename(a), path.basename(b)));
      const seriesId = oneshot ? store.stableId(libraryId, 'oneshot', files[0]) : store.stableId(libraryId, 'series', dir);
      seenSeries.add(seriesId);
      let series = store.db.series[seriesId];
      if (!series) {
        series = store.db.series[seriesId] = {
          id: seriesId, libraryId, relPath: oneshot ? files[0] : dir,
          name: oneshot ? path.basename(files[0]).replace(/\.[^.]+$/, '') : path.basename(dir),
          oneshot, meta: {}, overrides: {}, created: now, updated: now
        };
        backup.applyPending('series', series); // (edits a restored backup had for it)
        added++;
      }
      let seriesChanged = false;
      // The folder's own cover image (cover.jpg, cover.webp…): the work's cover when it has no metadata cover
      if (!oneshot && !(listing.unreadDirs || []).includes(dir)) {
        const c = (listing.covers || {})[dir];
        const fc = c ? { name: c[0], size: c[1], modified: c[2] } : null;
        if (JSON.stringify(fc) !== JSON.stringify(series.folderCover || null)) { if (fc) series.folderCover = fc; else delete series.folderCover; anyChange = true; }
      }

      for (let i = 0; i < files.length; i++) {
        const f = byRel.get(files[i]);
        const bookId = store.stableId(libraryId, 'book', f.rel);
        seenBooks.add(bookId);
        let book = store.db.books[bookId];
        const isNew = !book;
        if (isNew) {
          book = store.db.books[bookId] = {
            id: bookId, seriesId, libraryId, relPath: f.rel, fileName: path.basename(f.rel),
            format: BOOK_EXT[path.extname(f.rel).toLowerCase()], overrides: {}, created: now
          };
          backup.applyPending('books', book);
        }
        // A book can move between series when the one-shot setting changes; its id (and progress) stays
        if (book.seriesId !== seriesId) { book.seriesId = seriesId; seriesChanged = true; }
        if (book.index !== i) { book.index = i; seriesChanged = true; }
        if (f.changed) {
          book.pageCount = f.error ? (book.pageCount || 0) : f.pageCount;
          book.meta = f.meta || {};
          if (f.error) book.error = f.error; else delete book.error;
          book.size = f.size;
          book.fileModified = f.fileModified;
          book.analyzedAt = now;
          book.readVersion = READ_VERSION;
          if (!isNew) updated++;
          seriesChanged = true;
        }
      }

      if (seriesChanged) {
        anyChange = true;
        // Series-level metadata from the first book's ComicInfo (admin overrides still win)
        const list = files.map(rel => store.db.books[store.stableId(libraryId, 'book', rel)]).filter(Boolean);
        const first = list.find(b => b.meta && Object.keys(b.meta).length);
        const fm = (first && first.meta) || {};
        series.meta = {
          // A one-shot is named after its book (ComicInfo title first); a series after ComicInfo's series name
          title: (oneshot ? fm.title || fm.series : fm.series) || undefined,
          summary: fm.summary && files.length === 1 ? fm.summary : undefined,
          publisher: fm.publisher, readingDirection: fm.readingDirection, ageRating: fm.ageRating,
          genres: [...new Set(list.flatMap(b => (b.meta || {}).genres || []))],
          tags: [...new Set(list.flatMap(b => (b.meta || {}).tags || []))]
        };
        series.updated = now;
      }
    }

    // Remove books/series whose files are gone — not those under a folder that couldn't be read this time (a network
    // share that didn't answer for a moment): they stay as they were until a scan can read it
    const unread = listing.unreadDirs || [];
    const underUnread = rel => unread.some(d => d === '' || rel === d || String(rel).startsWith(d + path.sep));
    if (unread.length) log(`${unread.length} folder(s) couldn't be read this time: what the library has in them is kept`);
    let removed = 0;
    for (const b of Object.values(store.db.books)) {
      if (b.libraryId === libraryId && !seenBooks.has(b.id)) {
        if (underUnread(b.relPath)) { if (store.db.series[b.seriesId]) seenSeries.add(b.seriesId); continue; }
        delete store.db.books[b.id]; removed++;
      }
    }
    for (const s of Object.values(store.db.series)) {
      // (its folder is gone — maybe only for now: its Identify picks, edits, fetched metadata and cover are set
      // aside and given back if a scan finds it again)
      if (s.libraryId === libraryId && !seenSeries.has(s.id) && !(s.relPath && underUnread(s.relPath))) { const kept = backup.setAside(s); metadata.forgetSeries(s, { keepCover: kept }); delete store.db.series[s.id]; anyChange = true; }
    }
    // (collections and read lists keep the works and books that went: their ids come from their paths, so when a
    // folder that was unavailable comes back they're in them again. Only deleting works or a library removes them.)
    if (added || updated || removed) anyChange = true;

    // (a scan that found nothing new leaves the data's generation as it was: answers cached for it — also the
    // ones saved to disk and restored after a restart — stay good)
    if (anyChange) store.reindex();
    const cfg = config.get();
    if (listing.index) saveIndex(libraryId, listing.index); // the next quick scan starts from here
    const ls = listing.stats || {};
    lib.lastScan = {
      at: new Date().toISOString(), durationMs: Date.now() - started, mode: status.mode,
      scanMode: job.mode, full: full, reason: job.reason || 'manual',
      // quick scans: how many folders were unchanged (not looked into) and how many files were checked
      folders: ls.dirs || 0, foldersSkipped: ls.dirsReused || 0, filesChecked: ls.filesChecked != null ? ls.filesChecked : listing.files.length,
      processes: status.mode === 'worker' ? service.workers.length : 1, concurrency: cfg.scanConcurrency, read: toRead.length,
      series: seenSeries.size, books: seenBooks.size, added, updated, removed,
      unsupported: listing.unsupported.length, unsupportedExamples: listing.unsupported.slice(0, 5),
      errors: listing.errors.slice(0, 20),
      failedBooks: Object.values(store.db.books).filter(b => b.libraryId === libraryId && b.error).length
    };
    delete lib.scanError;
    store.saveLibrary(anyChange ? undefined : { quiet: true });
    console.log(`[library] ${job.mode} scan of "${lib.name}" (${job.reason || 'manual'}): ${seenSeries.size} series, ${seenBooks.size} books (+${added} new, ${updated} changed, ${removed} removed; read ${toRead.length} files` +
      (job.mode === 'quick' && ls.quick ? `; ${ls.dirsReused} of ${ls.dirs} folders unchanged` : '') + `) in ${Date.now() - started} ms`);
    // Online metadata for works that don't have it yet (in the background, if the library fetches it automatically)
    try { metadata.afterScan(libraryId); } catch (e) { console.error('[metadata]', e.message); }
    // Covers of new works into the cover cache, in the background
    require('./media').scheduleWarm();
    // Chapter files named with a site's label ("Chapter 5 - Oneshot.cbz"): renamed (a file job; only when there are)
    if (process.env.THOTH_NO_LABEL_RENAME !== '1') setImmediate(() => { try { require('./rename').fixLabelNames(); } catch (e) { console.error('[library] renaming labelled chapters:', e.message); } });
    return lib.lastScan;
  } catch (e) {
    if (e.code === 'cancelled') throw e; // stopped from the Processes page: not an error, it runs again later
    if (store.db.libraries[libraryId]) {
      lib.scanError = e.code === 'ENOENT' ? 'folderNotFound' : (e.code === 'EACCES' || e.code === 'EPERM') ? 'folderNoAccess' : e.code === 'folderEmpty' ? 'folderEmpty' : /^(share[A-Z]|folder[A-Z])/.test(e.code || '') ? e.code : e.message;
      store.saveLibrary();
    }
    console.error(`[library] scan of "${lib.name}" failed: ${e.message}`);
    throw e;
  }
}

/* ---------------- the queue: several libraries at a time ----------------
 * As many libraries are scanned at once as there are scan processes (one inside the server); each lists its
 * folders on the least busy process and spreads the files it reads over all of them. */
const queue = [];
const running = new Map(); // libraryId → job
const maxRunning = () => service.mode === 'inline' ? 1 : Math.max(1, Number(config.get().scanWorkers) || 1);

// mode: 'quick' | 'changes' | 'full' (see MODES); { full: true } is the same as mode 'full'.
// reason: 'startup' | 'schedule' | 'trigger' | 'manual' | 'settings' (shown in the scan report and log)
function scanLibrary(libraryId, { full = false, mode, reason = 'manual' } = {}) {
  if (!store.db.libraries[libraryId]) return Promise.reject(Object.assign(new Error('Library not found'), { status: 404, code: 'notFound' }));
  mode = full ? 'full' : MODES.includes(mode) ? mode : 'changes';
  const existing = scanning.get(libraryId);
  if (existing) {
    // Waiting in line: a stronger request upgrades it. Running: run once more afterwards
    // (settings may have changed), as the strongest mode asked for.
    const waiting = queue.find(j => j.libraryId === libraryId);
    if (waiting) { waiting.mode = strongest(waiting.mode, mode); existing.scanMode = waiting.mode; existing.full = waiting.mode === 'full'; }
    else { existing.again = true; existing.againMode = strongest(existing.againMode || 'quick', mode); existing.againReason = reason; }
    return Promise.resolve({ alreadyScheduled: true });
  }
  const status = { queued: true, full: mode === 'full', scanMode: mode, reason, filesSeen: 0, toAnalyze: 0, analyzed: 0 };
  scanning.set(libraryId, status);
  return new Promise((resolve, reject) => {
    queue.push({ libraryId, mode, reason, status, resolve, reject });
    pump();
  });
}

function pump() {
  if (service.state !== 'running') return;
  if (!queue.length) { if (!running.size) scheduleIdle(); return; }
  ensureWorkers();
  while (queue.length && running.size < maxRunning()) {
    const job = queue.shift();
    running.set(job.libraryId, job);
    runJob(job);
  }
}
async function runJob(job) {
  Object.assign(job.status, { queued: false, startedAt: new Date().toISOString(), filesSeen: 0, toAnalyze: 0, analyzed: 0 });
  // A task for the Processes page's Tasks tab, with its own log file
  const libName = (store.db.libraries[job.libraryId] || {}).name || job.libraryId;
  job.task = tasks.start({ kind: 'scan', title: `Scan of "${libName}" (${job.mode}, ${job.reason || 'manual'})`, progress: () => progressOf(job.status) });
  let result, error;
  try { result = await runScan(job); } catch (e) { error = e; }
  running.delete(job.libraryId);
  if (error) job.task.end(error.code === 'cancelled' ? 'stopped' : 'failed', error.code === 'cancelled' ? 'the scan service was stopped; the scan runs again when it starts' : error.message);
  else job.task.end('done', `${result.series} works, ${result.books} books (+${result.added} new, ${result.updated} changed, ${result.removed} removed; ${result.read} files read) in ${Math.round(result.durationMs / 100) / 10} s`);
  if (error && error.code === 'cancelled') {
    // Service stopped: back to the front of the line, to run when it starts again
    Object.assign(job.status, { queued: true, startedAt: null, filesSeen: 0, toAnalyze: 0, analyzed: 0 });
    queue.unshift(job);
  } else {
    scanning.delete(job.libraryId);
    if (error) job.reject(error); else job.resolve(result);
    if (job.status.again && store.db.libraries[job.libraryId]) scanLibrary(job.libraryId, { mode: job.status.againMode, reason: job.status.againReason }).catch(() => {});
  }
  pump();
}

// Progress of a running scan for progress bars: phase, done/total files, percent (null = unknown yet)
// and estimated time left (from the reading speed so far; null until there's enough to go on)
function progressOf(st) {
  if (!st || st.queued) return null;
  const now = Date.now();
  const p = { phase: st.phase || 'listing', done: st.analyzed || 0, total: st.toAnalyze || 0, filesSeen: st.filesSeen || 0,
    elapsedMs: st.startedAt ? now - Date.parse(st.startedAt) : 0, percent: null, etaMs: null };
  if (p.phase === 'reading') {
    p.percent = p.total ? Math.min(100, Math.floor(p.done / p.total * 100)) : 100;
    const spent = now - (st.readingStartedAt || now);
    if (p.total && p.done >= 2 && spent >= 500) p.etaMs = Math.round(spent / p.done * (p.total - p.done));
  } else if (p.phase === 'saving') { p.percent = 100; p.etaMs = 0; }
  return p;
}

// What the Processes page shows
function serviceInfo() {
  const name = id => (store.db.libraries[id] || {}).name || '';
  const cfg = config.get();
  const view = j => ({ libraryId: j.libraryId, name: name(j.libraryId), full: j.mode === 'full', scanMode: j.mode, reason: j.reason,
    startedAt: j.status.startedAt, filesSeen: j.status.filesSeen, toAnalyze: j.status.toAnalyze, analyzed: j.status.analyzed, progress: progressOf(j.status) });
  const now = [...running.values()];
  return {
    mode: service.mode, state: service.state, enabled: serviceEnabled(),
    idle: service.state === 'running' && service.mode === 'process' && !service.workers.length, idleCloseMs: IDLE_MS,
    startedAt: service.startedAt, restarts: service.restarts, lastError: service.lastError,
    processes: cfg.scanWorkers, concurrency: cfg.scanConcurrency,
    workers: service.workers.map(w => ({ pid: w.pid, startedAt: w.startedAt, stats: w.stats, busy: w.pending.size > 0 })),
    // (current: the first of them, for older views)
    running: now.map(view), current: now.length ? view(now[0]) : null,
    queue: queue.map(j => ({ libraryId: j.libraryId, name: name(j.libraryId), full: j.mode === 'full', scanMode: j.mode, reason: j.reason }))
  };
}

// On server start: start the service unless an admin stopped it
function init() {
  if (serviceEnabled()) startService({ persist: false });
}

// Scan every library now, and again every N minutes (settings.scanIntervalMinutes; 0 = never)
// Automatic scans (startup, schedule, and future file-change triggers) are quick scans.
let timer = null;
function scanAll(reason = 'startup') {
  for (const id of Object.keys(store.db.libraries)) scanLibrary(id, { mode: 'quick', reason }).catch(() => {});
}
function startSchedule() {
  clearInterval(timer);
  const minutes = Number(store.db.settings.scanIntervalMinutes) || 0;
  if (minutes > 0) timer = setInterval(() => scanAll('schedule'), minutes * 60 * 1000).unref();
}

module.exports = {
  scanLibrary, scanAll, startSchedule, init, scanning, imageEntries, IMAGE_TYPES, BOOK_EXT, parseComicInfo,
  oneshotSettings, normalizeOneshotFolder, forgetIndex, MODES,
  startService, stopService, restartService, serviceInfo, serviceState: () => service.state, progressOf
};
