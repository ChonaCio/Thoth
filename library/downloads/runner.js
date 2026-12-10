// One run of a download job: `node runner.js <job folder>`, started detached by downloads/index.js. Like a catalog
// crawl, it doesn't depend on the server (it keeps going through restarts) and talks to it only through files in
// the job's folder (data/downloads/<job>/):
//   run.json       what to do (written by the server): the chapters, each with its sites' links in the job's
//                  order, the target file, and the sources' settings
//   state.json     every chapter's state: done (file, site, pages, size, width) | failed | locked (merged in)
//   progress.json  { runId, pid, status, startedAt, heartbeatAt, finishedAt, total, done, ok, failed, locked,
//                    current: [what is downloading now], bytes, error } (every second)
//   stop           present → no new chapter is started; the run ends after the ones in progress
//   cancel         present → the run ends at once; the chapters in progress are dropped (not saved)
// Each chapter is downloaded once, from the first site (or with "best quality" the site with the widest pages)
// that has a whole, readable copy; locked/premium copies are never unlocked or worked around.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createFetcher, refererFor } = require('../catalog/fetcher');
const { replaceFile } = require('../catalog/store');
const { chapterImages } = require('./pages');
const images = require('./images');
const { writeCbz } = require('./cbz');

const dir = path.resolve(process.argv[2] || '');
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return d; } };
const writeJson = (f, data) => { const file = path.join(dir, f), tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(data)); replaceFile(tmp, file); };

function main() {
  const run = read('run.json', null);
  if (!run || (!Array.isArray(run.chapters) && !run.plan)) { console.error('[downloads] no run.json in', dir); process.exit(2); }
  try { os.setPriority(process.pid, os.constants.priority.PRIORITY_LOW); } catch { /* not allowed here */ }
  const state = read('state.json', { chapters: {} });
  if (!state.chapters) state.chapters = {};
  const prog = { runId: run.runId, jobId: run.jobId, pid: process.pid, status: 'running', phase: run.plan ? 'planning' : 'downloading', full: Boolean(run.full), coversOnly: Boolean(run.coversOnly), covers: 0, startedAt: new Date().toISOString(), heartbeatAt: null, finishedAt: null,
    total: (run.chapters || []).length, done: 0, ok: 0, failed: 0, locked: 0, bytes: 0, current: [], error: null };
  const save = () => { prog.heartbeatAt = new Date().toISOString(); prog.mem = require('../procstats').own(); try { writeJson('progress.json', prog); } catch (e) { console.error('[downloads] progress:', e.message); } };
  let stopping = false, cancelling = false;
  save();
  const beat = setInterval(() => {
    save();
    if (!cancelling && fs.existsSync(path.join(dir, 'cancel'))) cancel();
    else if (!stopping && fs.existsSync(path.join(dir, 'stop'))) { stopping = true; log('stop asked: finishing the chapters in progress'); }
  }, 1000);
  // Cancel now: no request more, the chapters being downloaded dropped (nothing of them was written: a chapter's
  // file is written in one go once all its pages are in, and their state stays as it was, so they're downloaded
  // next time); the run ends at once (a request still waiting for its site isn't waited for)
  function cancel() {
    cancelling = stopping = true;
    prog.cancelled = true;
    prog.discarded = labels.size;
    log(`cancelled: ${labels.size} chapter(s) being downloaded dropped${labels.size ? ` (${[...labels.keys()].join(' | ')})` : ''}; nothing of them is saved`);
    for (const f of fetchers.values()) f.stop();
    setTimeout(() => { prog.status = 'stopped'; summary(); finish(); }, 1500).unref();
  }
  const log = (...a) => {
    const line = a.join(' ');
    console.log(new Date().toISOString(), line);
    if (run.logFile) try { fs.appendFileSync(run.logFile, new Date().toISOString().replace('T', ' ').slice(0, 19) + ' ' + line + '\n'); } catch { /* best effort */ }
  };
  // An error as a log line: its message, and what's under it (a network error's "fetch failed" says little alone:
  // ECONNRESET, ETIMEDOUT, a certificate…)
  const whyOf = e => {
    if (!e) return 'unknown error';
    let s = String(e.message || e);
    const c = e.cause;
    if (c && (c.code || c.message) && !s.includes(c.code || c.message)) s += ` (${[c.code, c.message].filter(Boolean).join(': ')})`;
    return s;
  };
  // (a bug, not a site's answer: where it happened too)
  const bugOf = e => whyOf(e) + (e && e.stack && !e.code && !e.status ? ' at ' + String(e.stack).split('\n').slice(1, 3).map(l => l.trim()).join(' / ') : '');
  // (a crash of this process: in the task's log too, not only in run.log, and the run marked failed)
  process.on('uncaughtException', e => {
    log('the download process crashed:', bugOf(e));
    try { Object.assign(prog, { status: 'failed', error: 'crashed: ' + whyOf(e), current: [], finishedAt: new Date().toISOString() }); saveState(); save(); } catch { /* as it can */ }
    process.exit(1);
  });
  process.on('unhandledRejection', e => log('an error nothing waited for:', bugOf(e)));
  // One polite fetcher per source (its pace, parallel requests and Access settings; robots.txt of every host asked)
  const fetchers = new Map();
  // Page images at once per chapter: the job's setting, else the site's own "requests at once". With the job's
  // setting a site may get up to chapters × pages requests at once (16 at most); its pause between requests,
  // robots.txt's crawl delay (one at a time) and slowing down when it answers "too many requests" still apply
  const chapterLanes = Math.max(1, Math.min(6, Number(run.concurrency) || 2));
  const pageLanes = Number(run.pageConcurrency) > 0 ? Math.max(1, Math.min(8, Math.round(Number(run.pageConcurrency)))) : 0;
  const siteLanes = s => Math.max(1, Math.min(4, Number(s.concurrency) || 2));
  const fetcherOf = id => {
    if (!fetchers.has(id)) {
      const s = run.sources[id] || {};
      fetchers.set(id, createFetcher({ gapMs: Math.max(250, Number(s.gapMs) || 1000), parallel: pageLanes ? Math.min(16, Math.max(siteLanes(s), chapterLanes * pageLanes)) : siteLanes(s), allowLocal: Boolean(run.allowLocal),
        access: Object.assign({ home: s.baseUrl || '' }, s.access || {}) }));
    }
    return fetchers.get(id);
  };
  const saveState = () => { try { writeJson('state.json', state); } catch (e) { log('could not save the state:', e.message); } };

  // The page list of one site's copy; `first`: its first page fetched too (best-quality comparison)
  async function copyOf(link, first) {
    const src = run.sources[link.sourceId];
    if (!src) return { ok: false, note: 'source removed' };
    const get = fetcherOf(link.sourceId).get;
    let r;
    try { r = await chapterImages({ link, source: src, get }); } catch (e) { return { ok: false, note: 'chapter page: ' + whyOf(e), blocked: e.code === 'blocked' }; }
    if (r.locked) return { ok: false, locked: true, note: r.locked };
    if (!r.images) return { ok: false, note: r.missing || r.error || 'no pages' };
    const copy = { ok: true, link, src, images: r.images, referer: r.referer || link.u, pages: new Array(r.images.length) };
    if (first) {
      const p = await page(copy, 0);
      if (!p.ok) return { ok: false, note: `page 1: ${p.reason}` };
      copy.pages[0] = p; copy.width = p.width;
    }
    return copy;
  }
  // One page image (a cut-off download, a server error or a network error tried once more; the first error logged)
  async function page(copy, i, label) {
    const url = copy.images[i];
    let last = 'not fetched';
    for (let attempt = 0; attempt < 2; attempt++) {
      let again = false;
      try {
        const r = await fetcherOf(copy.link.sourceId).get(url, { accept: 'image/avif,image/webp,image/*,*/*;q=0.8', headers: { Referer: refererFor(copy.referer, url) || copy.referer } });
        const c = images.checkPage(r.buf, r.type);
        if (c.ok) return Object.assign(c, { ok: true, buf: r.buf });
        last = c.reason;
        again = /cut off|empty/.test(c.reason);
      } catch (e) { last = whyOf(e); again = !(e.code === 'stopped' || e.code === 'blocked' || e.code === 'robots' || e.code === 'notPublic' || (e.status && e.status < 500 && e.status !== 429)); }
      if (!again || attempt) break;
      if (label) log(`${label}: page ${i + 1} of ${copy.images.length} from ${copy.src.name}: ${last}; trying it once more`);
    }
    return { ok: false, reason: `${last} (${url})` };
  }
  // Every page of a copy, the site's parallel requests at a time
  async function allPages(copy, label) {
    const n = copy.images.length, todo = [];
    for (let i = 0; i < n; i++) if (!copy.pages[i]) todo.push(i);
    let fail = null, got = n - todo.length;
    const lanes = pageLanes || siteLanes(copy.src);
    await Promise.all(Array.from({ length: Math.min(lanes, todo.length) }, async () => {
      while (todo.length && !fail) {
        const i = todo.shift();
        const p = await page(copy, i, label);
        if (!p.ok) { fail = `page ${i + 1} of ${n}: ${p.reason}`; return; }
        copy.pages[i] = p; got++;
        setLabel(label, `${label} · ${got}/${n} from ${copy.src.name}`);
      }
    }));
    if (fail) return { ok: false, note: fail };
    const dup = images.checkChapter(copy.pages);
    if (dup) return { ok: false, note: dup };
    return { ok: true };
  }
  const labels = new Map();
  const setLabel = (k, v) => { if (v) labels.set(k, v); else labels.delete(k); prog.current = [...labels.values()].slice(0, 8); };

  async function chapter(ch) {
    const label = `${ch.workTitle}${ch.edition && ch.edition !== 'base' ? ` (${ch.edition})` : ''} · ch. ${ch.n != null ? ch.n : ch.t || '?'}`;
    setLabel(label, label);
    const prev = state.chapters[ch.key] || {};
    const notes = [];
    let anyLocked = false;
    const open = [];
    const nameOf = id => (run.sources[id] || {}).name || id;
    const premium = [];
    for (const l of ch.links) {
      if (l.pr) { anyLocked = true; notes.push(`${nameOf(l.sourceId)}: premium`); premium.push(nameOf(l.sourceId)); continue; }
      open.push(l);
    }
    // (a site skipped because the chapter is premium there, when another can be tried)
    if (premium.length && open.length) log(`${label}: skipping ${premium.join(', ')} (premium there); trying ${open.map(l => nameOf(l.sourceId)).join(', ')}`);
    // Best quality: each site's copy looked at (its first page), the widest first; else the job's order
    let candidates = [];
    if (run.mode === 'quality' && open.length > 1) {
      const seen = [];
      for (const l of open) {
        const c = await copyOf(l, true);
        if (c.ok) { candidates.push(c); seen.push(`${nameOf(l.sourceId)} ${c.width || '?'}px`); }
        else { if (c.locked) anyLocked = true; notes.push(`${nameOf(l.sourceId)}: ${c.note}`); seen.push(`${nameOf(l.sourceId)} not usable (${c.note})`); }
      }
      candidates.sort((a, b) => (b.width || 0) - (a.width || 0));
      log(`${label}: best quality: ${seen.join(', ')}` + (candidates.length ? ` → ${candidates.map(c => c.src.name).join(', then ')} (widest first)` : ' → no site usable'));
    } else candidates = open;
    let done = null;
    for (let ci = 0; ci < candidates.length; ci++) {
      if (stopping) break;
      const cand = candidates[ci];
      const copy = cand.images ? cand : await copyOf(cand, false);
      const name = nameOf((cand.link || cand).sourceId);
      // (a site that didn't work: what went wrong, and the site tried next, if any)
      const next = candidates[ci + 1] ? nameOf((candidates[ci + 1].link || candidates[ci + 1]).sourceId) : null;
      const failed = why => { notes.push(`${name}: ${why}`); if (!stopping) log(`${label}: ${name} failed: ${why}${next ? `; changing to ${next}` : '; no other site to try'}`); };
      if (!copy.ok) { if (copy.locked) anyLocked = true; failed(copy.locked ? `locked (${copy.note})` : copy.note); continue; }
      const r = await allPages(copy, label);
      if (cancelling) break; // (cancelled meanwhile: not saved, even if every page came in)
      if (!r.ok) { failed(r.note); continue; }
      try {
        const bytes = writeCbz(ch.file, copy.pages, Object.assign({}, ch.meta || {}, { number: ch.n, title: ch.t, volume: ch.v, language: ch.l, web: copy.link.u, notes: `Downloaded by Thoth from ${name}` }));
        done = { status: 'done', source: copy.link.sourceId, sourceName: name, url: copy.link.u, file: ch.file, pages: copy.pages.length, bytes, width: images.qualityOf(copy.pages), at: new Date().toISOString() };
        prog.bytes += bytes;
      } catch (e) { notes.push(`saving: ${e.message}`); log(`${label}: saving ${ch.file} failed: ${whyOf(e)} (not tried from another site: the file couldn't be written)`); }
      break;
    }
    setLabel(label, null);
    if (stopping && !done) return; // (not tried to the end: left as it was)
    if (done) { state.chapters[ch.key] = done; prog.ok++; log(`${label}: ${done.pages} pages from ${done.sourceName} (${Math.round(done.bytes / 1024)} KB, ${done.width}px)${notes.length ? ` after: ${notes.join(' · ')}` : ''}`); }
    else if (anyLocked && !candidates.length) { state.chapters[ch.key] = { status: 'locked', error: notes.join(' · '), at: new Date().toISOString(), tries: (prev.tries || 0) + 1 }; prog.locked++; log(`${label}: locked (${notes.join(' · ')})`); }
    else { state.chapters[ch.key] = { status: anyLocked ? 'locked' : 'failed', error: notes.join(' · ') || 'no site has it', at: new Date().toISOString(), tries: (prev.tries || 0) + 1 }; if (anyLocked) prog.locked++; else prog.failed++; log(`${label}: ${anyLocked ? 'locked' : 'failed'} — ${notes.join(' · ') || 'no site has it'}`); }
    prog.done++;
    saveState();
  }

  // 1. What to download (in this process: the server only sent the job's settings): the library and the catalog
  //    read from disk, read-only
  if (run.plan) {
    const t0 = Date.now();
    log(run.coversOnly ? `looking for the folders of "${run.jobName}" without a cover…` : `working out what to download for "${run.jobName}"${run.full ? ' (full pass)' : run.only ? ` (retrying ${run.only.length} failed chapter(s))` : ''}…`);
    try { const p = require('./index').planFor(run.job, { full: Boolean(run.full), only: run.only || null, coversOnly: Boolean(run.coversOnly) }); run.chapters = p.chapters; run.covers = p.covers; }
    catch (e) { run.chapters = []; prog.error = 'planning: ' + e.message; log('could not work out what to download:', bugOf(e)); }
    prog.total = run.coversOnly ? (run.covers || []).length : run.chapters.length; prog.phase = 'downloading';
    const took = `worked out in ${Math.round((Date.now() - t0) / 100) / 10} s`;
    if (run.coversOnly) log((run.covers || []).length ? `${run.covers.length} folder(s) without a cover (${took})` : 'no folder of the job’s works is missing its cover');
    else log(run.chapters.length ? `${run.chapters.length} chapter(s) to download (${took})` : 'nothing new to download');
    save();
  }
  log(`download run of "${run.jobName}": ${run.chapters.length} chapter(s), ${chapterLanes} at a time, ${pageLanes ? `${pageLanes} page(s) at once each` : 'pages as many at once as each site allows'}, ${run.mode === 'quality' ? 'best quality' : 'in the job\'s source order'} (pid ${process.pid})`);
  const queue = run.chapters.slice();
  function summary() {
    if (run.coversOnly) { log(`${prog.status}: ${prog.covers || 0} cover(s) saved`); return; }
    const notStarted = Math.max(0, prog.total - prog.done - (cancelling ? prog.discarded || 0 : 0));
    log(`${prog.status}: ${prog.ok} downloaded, ${prog.failed} failed, ${prog.locked} locked${cancelling ? `, ${prog.discarded || 0} dropped (cancelled), ${notStarted} not started` : stopping ? `, ${notStarted} not started` : ''}`);
  }
  // 3. The works' covers into their folders (cover.jpg…, the library's folder cover) when a folder has none: the
  //    matched library work's own cover (c.file: "use the matched work's metadata"), else the copy the catalog keeps
  //    on disk, else asked of the site like a page image (its pace, robots.txt)
  async function saveCovers() {
    const coverfile = require('../catalog/coverfile');
    const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif' };
    let saved = 0;
    for (const c of run.covers || []) {
      if (stopping) break;
      if (run.coversOnly) { prog.done++; setLabel('cover', `${c.title} · cover`); }
      let names;
      try { names = fs.readdirSync(c.folder); } catch { continue; } // (no chapter saved there: no folder)
      if (names.some(n => /^cover\.(jpe?g|png|webp|gif|avif|bmp)$/i.test(n))) continue;
      let img = null, why = 'no cover', from = '';
      if (c.file) {
        try {
          const buf = fs.readFileSync(c.file);
          const type = coverfile.sniff(buf);
          if (EXT[type] && buf.length <= coverfile.MAX_IMAGE) { img = { buf, ext: EXT[type] }; from = ', the library work’s'; }
          else why = `the library work’s cover is not an image (${type || 'unknown'})`;
        } catch (e) { why = 'the library work’s cover: ' + whyOf(e); }
      }
      for (const s of img ? [] : c.sources || []) {
        try {
          const kept = await coverfile.read(s.url);
          const r = kept || await fetcherOf(s.sourceId).get(s.url, { accept: 'image/avif,image/webp,image/*,*/*;q=0.8', headers: s.referer ? { Referer: refererFor(s.referer, s.url) || s.referer } : {} });
          const type = coverfile.sniff(r.buf) || String(r.type || '').split(';')[0];
          if (!EXT[type] || r.buf.length > coverfile.MAX_IMAGE) { why = `not an image (${type || 'unknown'})`; continue; }
          img = { buf: r.buf, ext: EXT[type] };
          break;
        } catch (e) { why = whyOf(e); }
      }
      if (!img) { log(`${c.title}: cover not saved: ${why}`); continue; }
      const file = path.join(c.folder, 'cover.' + img.ext), tmp = `${file}.${process.pid}.tmp`;
      try { fs.writeFileSync(tmp, img.buf); fs.renameSync(tmp, file); saved++; prog.covers = saved; log(`${c.title}: cover saved (${path.basename(file)}${from})`); }
      catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* gone */ } log(`${c.title}: cover not saved: ${whyOf(e)}`); }
    }
    setLabel('cover', null);
    prog.covers = saved;
    if (run.coversOnly) log(`${saved} of ${(run.covers || []).length} missing cover(s) saved`);
  }
  let finished = false;
  function finish() {
    if (finished) return;
    finished = true;
    clearInterval(beat);
    for (const f of fetchers.values()) f.stop();
    prog.current = []; prog.finishedAt = new Date().toISOString();
    saveState(); save();
    fs.rmSync(path.join(dir, 'stop'), { force: true });
    fs.rmSync(path.join(dir, 'cancel'), { force: true });
    process.exit(0);
  }
  return Promise.all(Array.from({ length: Math.min(chapterLanes, queue.length) }, async () => {
    while (queue.length && !stopping) {
      const ch = queue.shift();
      try { await chapter(ch); } catch (e) { log(`${ch.workTitle} ch. ${ch.n}: failed: ${bugOf(e)}`); prog.done++; prog.failed++; }
    }
  })).then(async () => {
    if (finished) return;
    if (prog.error) { prog.status = 'failed'; return; } // (couldn't work out what to download)
    if (!stopping) await saveCovers();
    prog.status = stopping ? 'stopped' : 'done';
    summary();
  }, e => { prog.status = 'failed'; prog.error = e.message; log('failed:', bugOf(e)); }).finally(finish);
}

if (require.main === module) main();
module.exports = { main };
