// External catalog: sites added as sources are crawled (by a separate process, catalog/worker.js) for every
// work they list, with metadata and chapter list. Here: the sources and their settings, the crawl queue and
// schedule, reading the catalog back, matching it against the library, merging the same work found on several
// sites (and suggesting merges), and covers (fetched by the server and cached, so browsers never call the sites).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { fork, spawn } = require('child_process');
const store = require('../db');
const cstore = require('./store');
const tasks = require('../tasks');
const { preferEnglish, parseTitle, EDITION_ORDER, isNotTitle, goodTitle, titleFromUrl, workEditions } = require('../titles');
const { chapterTitle } = require('../naming');
const { ADAPTERS, TYPES, untangle } = require('./adapters');
const { publicUrl, UA } = require('./fetcher');
const { normTitle, fromUrl } = require('../metadata/providers');
const terms = require('../metadata/terms');
const names = require('./names');
const sites = require('./sites');
const { cacheService } = require('../cache/client');
// A work's metadata-site entries ("anilist:123", "mangadex:…") from its links (read from its page)
const siteIds = w => Object.entries(w.links || {}).filter(([, id]) => id).map(([p, id]) => p + ':' + id);

const { db } = store;
if (!db.catalogSources) db.catalogSources = {};
if (!db.catalogMerges) db.catalogMerges = { groups: {}, dismissed: [] };
// Catalog-wide settings: titleRemove = text that's never part of a title (removed from every title, for merging)
if (!db.catalogSettings) db.catalogSettings = { titleRemove: [] };
const DIR = path.join(store.DATA_DIR, 'catalog');
const COVER_DIR = path.join(store.DATA_DIR, 'cache', 'catalog-covers');
const ALLOW_LOCAL = process.env.THOTH_CATALOG_ALLOW_LOCAL === '1'; // tests only
const IDLE_MS = Math.max(0, Number(process.env.THOTH_WORKER_IDLE_MS) || 10000);
const SCHEDULES = { manual: 0, daily: 86400000, weekly: 7 * 86400000 };
const sourceDir = id => path.join(DIR, id);
const err = (status, code) => Object.assign(new Error(code), { status, code });
// The catalog's own changes (sources, merges, settings: saved with the library) are counted apart: the catalog's
// works are worked out again for those, not for every save of the library. changed(): data replaced from outside
// (a backup restored).
let catGen = 0;
function saveCatalog() { catGen++; store.saveLibrary(); }
function changed() { catGen++; loaded.clear(); catalogVersion++; }

/* ---------------- sources ---------------- */
// Settings from a form/API body (validated); `current` when editing
function cleanActions(a) {
  const out = {};
  for (const k of ['list', 'work', 'chapters']) {
    // kind 'click' (default) or 'scroll' (loads: the requests the page makes when that list is scrolled)
    const list = (Array.isArray(a && a[k]) ? a[k] : []).map(x => {
      const kind = x && x.kind === 'scroll' ? 'scroll' : 'click';
      const out = { kind, selector: String((x && x.selector) || '').trim().slice(0, 300), mode: x && x.mode === 'open' ? 'open' : 'add' };
      if (kind === 'scroll') out.loads = [].concat((x && x.loads) || []).map(u => String(u || '').trim().slice(0, 1000)).filter(u => publicUrl(u, ALLOW_LOCAL)).slice(0, 2);
      return out;
    }).filter(x => x.selector || (x.kind === 'scroll' && x.loads.length)).slice(0, 5);
    if (list.length) out[k] = list;
  }
  return out;
}
function parseSource(body, current) {
  const b = body || {};
  const s = Object.assign({}, current || {});
  if ('type' in b || !current) {
    if (!TYPES.includes(b.type)) throw err(400, 'invalid');
    s.type = b.type;
  }
  const adapter = ADAPTERS[s.type];
  if ('name' in b || !current) { s.name = String(b.name || '').trim().slice(0, 80); if (!s.name) throw err(400, 'nameRequired'); }
  if ('baseUrl' in b || !current) {
    const url = String(b.baseUrl || adapter.defaults.baseUrl || '').trim().replace(/\/+$/, '');
    if (!publicUrl(url, ALLOW_LOCAL)) throw err(400, 'invalidUrl');
    s.baseUrl = url;
  }
  if ('languages' in b) s.languages = String(b.languages || '').toLowerCase().split(/[\s,]+/).filter(x => /^[a-z]{2}(-[a-z]{2,4})?$/.test(x)).slice(0, 10).join(',');
  else if (!current) s.languages = adapter.defaults.languages || '';
  if ('contentRating' in b) s.contentRating = String(b.contentRating || '').split(/[\s,]+/).filter(x => ['safe', 'suggestive', 'erotica', 'pornographic'].includes(x)).join(',') || 'safe,suggestive';
  if ('includeChapters' in b || !current) s.includeChapters = b.includeChapters !== false;
  if ('maxWorks' in b) s.maxWorks = Math.max(0, Math.min(1000000, Math.round(Number(b.maxWorks) || 0)));
  if ('schedule' in b || !current) s.schedule = Object.keys(SCHEDULES).includes(b.schedule) || b.schedule === 'hours' ? b.schedule : 'manual';
  if ('gapMs' in b) s.gapMs = Math.max(200, Math.min(60000, Math.round(Number(b.gapMs) || 0))) || adapter.defaults.gapMs;
  else if (!current) s.gapMs = adapter.defaults.gapMs || 1000;
  // Works read at the same time in a crawl (0: the server's setting)
  if ('concurrency' in b) { const n = Math.round(Number(b.concurrency) || 0); if (n) s.concurrency = Math.max(1, Math.min(8, n)); else delete s.concurrency; }
  if ('listPath' in b) s.listPath = String(b.listPath || '').trim().replace(/[^\w\-/]/g, '').slice(0, 80);
  if ('selectors' in b && b.selectors && typeof b.selectors === 'object') {
    const keys = ['listUrl', 'firstPage', 'maxPages', 'extraListUrls', 'linkPattern', 'item', 'link', 'title', 'cover', 'workTitle', 'workCover', 'summary', 'genres', 'tags', 'authors', 'altTitles', 'altSeparator', 'status', 'type', 'year', 'chapter', 'chapterLink', 'chapterTitle', 'chapterDate', 'chapterPremium', 'pageImages'];
    s.selectors = {};
    for (const k of keys) if (b.selectors[k] != null && String(b.selectors[k]).trim()) s.selectors[k] = String(b.selectors[k]).trim().slice(0, 400);
  }
  // Clean-up rules per field: { field: { counts, label, own, remove (a regular expression) } }
  if ('clean' in b) {
    const out = {};
    for (const [k, r] of Object.entries((b.clean && typeof b.clean === 'object') ? b.clean : {})) {
      if (!/^(workTitle|altTitles|summary|genres|tags|authors|status|type|year|title)$/.test(k) || !r || typeof r !== 'object') continue;
      const one = {};
      for (const x of ['counts', 'label', 'own']) if (r[x] === true) one[x] = true;
      const re = String(r.remove || '').slice(0, 200);
      if (re) { try { new RegExp(re, 'giu'); one.remove = re; } catch { throw err(400, 'invalidRegex'); } }
      if (Object.keys(one).length) out[k] = one;
    }
    if (Object.keys(out).length) s.clean = out; else delete s.clean;
  }
  // Clicks to make before collecting (other sites): { list, work, chapters: [{ selector, mode: 'open' | 'add' }] }
  if ('actions' in b) s.actions = cleanActions(b.actions);
  // Pages built in a headless browser on the server (sites that build their pages with scripts), and how long
  // their scripts get (ms)
  if ('render' in b) { if (b.render) s.render = true; else { delete s.render; delete s.renderWaitMs; } }
  if ('renderWaitMs' in b && s.render) s.renderWaitMs = Math.max(1000, Math.min(60000, Math.round(Number(b.renderWaitMs) || 8000)));
  // Blacklist: works with any of these genres/categories, tags or authors are left out of this source's entries
  if ('blacklist' in b) {
    const listOf = v => [...new Set((Array.isArray(v) ? v : String(v || '').split(/[\n,;]+/)).map(x => String(x || '').replace(/\s+/g, ' ').trim().slice(0, 80)).filter(Boolean))].slice(0, 300);
    const bl = { genres: listOf(b.blacklist && b.blacklist.genres), tags: listOf(b.blacklist && b.blacklist.tags), authors: listOf(b.blacklist && b.blacklist.authors) };
    if (bl.genres.length || bl.tags.length || bl.authors.length) s.blacklist = bl; else delete s.blacklist;
  }
  // "Every N hours" schedule
  if ('scheduleHours' in b) { const h = Math.round(Number(b.scheduleHours) || 0); if (h >= 1) s.scheduleHours = Math.min(24 * 30, h); else delete s.scheduleHours; }
  // Updates also re-read ongoing works when they're due (on by default)
  if ('checkOngoing' in b) { if (b.checkOngoing === false) s.checkOngoing = false; else delete s.checkOngoing; }
  // Complete chapter lists: the "Full chapter list URL" ({url} {slug} {id} {page} {skip} {take} {cursor}) and whether
  // to look for the rest at all (on by default)
  if ('chaptersUrl' in b) { const u = String(b.chaptersUrl || '').trim().slice(0, 400); if (u) s.chaptersUrl = u; else delete s.chaptersUrl; }
  if ('fullChapters' in b) { if (b.fullChapters === false) s.fullChapters = false; else delete s.fullChapters; }
  // Access for sites that answer 403: mode 'auto' | 'plain'; cookies / headers are write-only (kept unless new ones
  // are given or removeCookies / removeHeaders is set)
  if ('access' in b && b.access && typeof b.access === 'object') {
    const a = Object.assign({}, s.access || {});
    if (b.access.mode) a.mode = b.access.mode === 'plain' ? 'plain' : 'auto';
    const { cookiePairs, headerLines } = require('./fetcher');
    if (b.access.removeCookies) delete a.cookies; else if (String(b.access.cookies || '').trim()) a.cookies = cookiePairs(b.access.cookies).join('; ').slice(0, 4000);
    if (b.access.removeHeaders) delete a.headers; else if (String(b.access.headers || '').trim()) a.headers = headerLines(b.access.headers);
    if (!a.cookies) delete a.cookies;
    if (a.headers && !Object.keys(a.headers).length) delete a.headers;
    if (a.mode === 'auto' && !a.cookies && !a.headers) delete s.access; else s.access = a;
  }
  if ('enabled' in b) s.enabled = b.enabled !== false;
  if ('autoDetect' in b) s.autoDetect = b.autoDetect !== false;
  if ('siteUrl' in b) { const u = String(b.siteUrl || '').trim().replace(/\/+$/, ''); if (u && !publicUrl(u, ALLOW_LOCAL)) throw err(400, 'invalidUrl'); if (u) s.siteUrl = u; }
  // Found by "Detect" (or set by hand): list the works from the sitemaps, by the address pattern of work pages
  if ('listing' in b) s.listing = b.listing === 'sitemap' ? 'sitemap' : 'pages';
  if ('sitemaps' in b) s.sitemaps = (Array.isArray(b.sitemaps) ? b.sitemaps : String(b.sitemaps || '').split(/\s+/)).map(x => String(x).trim()).filter(u => publicUrl(u, ALLOW_LOCAL)).slice(0, 20);
  if ('workPattern' in b) s.workPattern = String(b.workPattern || '').trim().replace(/\s*,\s*|\s+/g, ' ').slice(0, 400);
  if ('chapterPattern' in b) s.chapterPattern = String(b.chapterPattern || '').trim().slice(0, 200);
  if ('iconUrl' in b) s.iconUrl = publicUrl(String(b.iconUrl || ''), ALLOW_LOCAL) ? String(b.iconUrl) : null;
  if (s.listing === 'sitemap' && !s.workPattern) throw err(400, 'workPatternRequired');
  return s;
}
function listSources() {
  return Object.values(db.catalogSources).sort((a, b) => String(a.created).localeCompare(String(b.created))).map(sourceView);
}
// (the administrator's cookies and headers never leave the server: only their names)
const accessView = a => (a ? { mode: a.mode || 'auto', cookieNames: String(a.cookies || '').split(/;\s*/).filter(Boolean).map(x => x.split('=')[0]), headerNames: Object.keys(a.headers || {}) } : { mode: 'auto', cookieNames: [], headerNames: [] });
function sourceView(s) {
  if (!liveCrawl(s.id)) adoptDetected(s.id); // (a finished crawl's detection, kept)
  const st = cstore.readState(sourceDir(s.id));
  const job = sourceJob(s.id);
  return Object.assign({}, s, {
    works: st.total != null ? st.total : (loaded.get(s.id) || { list: [] }).list.length,
    lastCrawlAt: st.lastCrawlAt || null, lastCompleteAt: st.lastCompleteAt || null, lastError: st.lastError || null, lastStats: st.stats || null,
    interrupted: Boolean(st.running && !job), job, label: ADAPTERS[s.type].label, icon: Boolean(s.iconUrl),
    hidden: s.blacklist ? (catalogItems(), hiddenBySource.get(s.id) || 0) : 0,
    // (works whose title the crawl read as a label — "On going" —, shown with another title; "Fix wrong titles")
    badTitles: badTitleSids(s.id).length,
    access: accessView(s.access)
  });
}
// A new source needs only a name and its address: the rest is detected now (robots.txt, every sitemap, the
// address patterns, the theme, the icon) and again at every crawl (autoDetect). Settings given in full (type
// included) are kept as given.
// A site template (sites.js) gives the settings in full: body.template (its id), or found by the address's host
// (unless body.detect asks for detection instead). The person's own choices (name, address for an engine,
// languages, schedule, limits) go over the template's.
const OVER_TEMPLATE = ['languages', 'schedule', 'scheduleHours', 'maxWorks', 'includeChapters', 'contentRating', 'blacklist', 'checkOngoing', 'access'];
function fromTemplate(t, body) {
  const url = String(body.baseUrl || body.url || '').trim();
  const settings = JSON.parse(JSON.stringify(t.settings || {}));
  if (t.needsUrl || !settings.baseUrl) { if (!publicUrl(url, ALLOW_LOCAL)) throw err(400, 'invalidUrl'); settings.baseUrl = new URL(url).origin; }
  const b = Object.assign(settings, { name: String(body.name || '').trim() || (t.needsUrl ? new URL(settings.baseUrl).hostname.replace(/^www\./, '') : t.name) });
  for (const k of OVER_TEMPLATE) if (k in body && body[k] !== '' && body[k] != null) b[k] = body[k];
  const s = parseSource(b);
  s.autoDetect = false;
  s.template = t.id;
  s.siteUrl = t.needsUrl ? settings.baseUrl : (t.url || settings.baseUrl);
  return s;
}
async function createSource(body) {
  body = body || {};
  let s;
  const tpl = body.template ? sites.get(String(body.template)) : (!body.type && !body.detect ? sites.forUrl(String(body.baseUrl || body.url || '')) : null);
  if (body.template && !tpl) throw err(404, 'notFound');
  if (tpl) s = fromTemplate(tpl, body);
  else if (!body.type) {
    const url = String(body.baseUrl || body.url || '').trim();
    if (!publicUrl(url, ALLOW_LOCAL)) throw err(400, 'invalidUrl');
    let d = null;
    try { d = await detectSource(url); } catch (e) { d = { error: e.message, notes: ['failed'] }; }
    const found = (d && d.settings) || {};
    s = parseSource(Object.assign({ type: 'custom', includeChapters: true }, found, { name: String(body.name || '').trim() || found.name || new URL(url).hostname, baseUrl: found.baseUrl || url }));
    s.siteUrl = url;
    s.autoDetect = true;
    s.detected = d ? { at: new Date().toISOString(), notes: d.notes || [], blocked: Boolean(d.blocked), error: d.error || null, found: d.found ? Object.assign({}, d.found, { patterns: undefined }) : null } : null;
  } else {
    s = parseSource(body);
    s.autoDetect = false;
  }
  s.id = 'src-' + crypto.randomBytes(5).toString('hex');
  s.created = new Date().toISOString();
  s.enabled = true;
  db.catalogSources[s.id] = s;
  saveCatalog();
  return sourceView(s);
}
function updateSource(id, body) {
  const cur = db.catalogSources[id];
  if (!cur) throw err(404, 'notFound');
  const s = parseSource(body, cur);
  s.updated = new Date().toISOString();
  db.catalogSources[id] = s;
  saveCatalog();
  return sourceView(s);
}
function removeSource(id) {
  if (!db.catalogSources[id]) throw err(404, 'notFound');
  // A crawl of it runs in its own process: it has to end first (it would write its folder again)
  if (liveCrawl(id)) throw err(409, 'catalogCrawling');
  stopCrawl(id);
  // Its works' kept covers go too (a cover is kept by its own address) — not the ones another source's works use
  // as well (the same site added twice, a mirror sharing its images)
  let covers = []; try { covers = sourceWorks(id).map(w => w.cover).filter(Boolean); } catch {}
  if (covers.length) {
    const shared = new Set();
    for (const other of Object.keys(db.catalogSources)) if (other !== id) try { for (const w of sourceWorks(other)) if (w.cover) shared.add(w.cover); } catch { /* unreadable */ }
    covers = covers.filter(u => !shared.has(u));
  }
  if (covers.length) thumbs.call('forget', { urls: covers }).catch(e => console.error('[catalog] removing covers:', e.message));
  delete db.catalogSources[id];
  // Its works leave the merge groups
  for (const [gid, g] of Object.entries(db.catalogMerges.groups)) {
    g.keys = g.keys.filter(k => !k.startsWith(id + ':'));
    if (g.keys.length < 2) delete db.catalogMerges.groups[gid];
  }
  if (db.catalogMerges.apart) db.catalogMerges.apart = db.catalogMerges.apart.filter(p => !p.split('|').some(k => k.startsWith(id + ':')));
  saveCatalog();
  fs.rmSync(sourceDir(id), { recursive: true, force: true });
  loaded.delete(id);
  catalogVersion++;
}

// Clear crawled data, for a clean crawl: the sources' works, chapters and crawl state (what was seen, sitemap
// hashes, discovery records, logs of progress: the next crawl is a full one that trusts nothing from before).
// Kept: the sources, their settings and what detection found. Options:
//   sources     only these sources (default: all; then the cached covers go too)
//   keepMerges  keep the manual merges, splits and "not the same" marks (they name works by source and address,
//               so they apply again once the works are back); otherwise those of the cleared sources go
//   crawl       start a full crawl of each cleared source right away
function clearCatalog({ sources = null, keepMerges = false, crawl: recrawl = false } = {}) {
  const all = Object.keys(db.catalogSources);
  const ids = Array.isArray(sources) && sources.length ? [...new Set(sources.map(String))] : all;
  for (const id of ids) if (!db.catalogSources[id]) throw err(404, 'notFound');
  if (ids.some(liveCrawl)) throw err(409, 'catalogCrawling');
  const whole = ids.length === all.length;
  let removed = 0;
  for (const id of ids) {
    removed += sourceWorks(id).length;
    // (a crawl waiting in line would have started from the old state: it's dropped, and asked again below)
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].sourceId === id) queue.splice(i, 1);
    const dir = sourceDir(id);
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (f !== 'detected.json') fs.rmSync(path.join(dir, f), { recursive: true, force: true });
    loaded.delete(id);
    recent.delete(id);
  }
  if (!keepMerges) {
    if (whole) db.catalogMerges = { groups: {}, dismissed: [], apart: [] };
    else {
      const ours = k => ids.some(id => String(k).startsWith(id + ':'));
      for (const [gid, g] of Object.entries(db.catalogMerges.groups || {})) {
        g.keys = g.keys.filter(k => !ours(k));
        if (g.keys.length < 2) delete db.catalogMerges.groups[gid];
      }
      db.catalogMerges.apart = (db.catalogMerges.apart || []).filter(p => !String(p).split('|').some(ours));
      db.catalogMerges.dismissed = (db.catalogMerges.dismissed || []).filter(d => !String(d).split(',').some(ours));
    }
  }
  saveCatalog();
  // (every source: the thumbnails cache emptied too — its memory, what it was fetching ahead, its folder; the works'
  // kept covers stay in data/catalog-covers/, used again when the crawl brings the works back)
  if (whole) { fs.rmSync(COVER_DIR, { recursive: true, force: true }); thumbs.call('clear', { disk: true }).catch(() => {}); }
  catalogVersion++;
  console.log(`[catalog] cleared ${whole ? 'every source' : ids.length + ' source(s)'}: ${removed} works removed (sources kept${keepMerges ? ', manual merges kept' : ''})`);
  const crawls = recrawl ? ids.filter(id => db.catalogSources[id].enabled !== false).map(id => crawl(id, { mode: 'full', reason: 'clean' })).filter(Boolean).length : 0;
  return { removed, sources: ids.length, crawls };
}

/* ---------------- crawling: independent crawler processes ----------------
 * Each crawl is its own detached process (crawler.js) that doesn't depend on the server: it keeps going through
 * server restarts and talks to the server only through files in the source's folder (job.json, progress.json
 * with a heartbeat, a "stop" file). Up to maxCrawls() run at once (different sites); others wait in line here.
 * The quick jobs (Test, Detect) use a small helper process (catalog/worker.js), started when needed. */
// (Server settings: catalogCrawls; THOTH_MAX_CRAWLS overrides it)
const maxCrawls = () => Math.max(1, Number(process.env.THOTH_MAX_CRAWLS) || Number(require('../../config').get().catalogCrawls) || 2);
// Works one crawl reads at the same time: the source's own setting, else the server's
const crawlConcurrency = s => Math.max(1, Math.min(8, Number(s.concurrency) || Number(require('../../config').get().catalogConcurrency) || 3));
const queue = []; // waiting crawls: { id, sourceId, mode, reason, createdAt }
let jobSeq = 0;
let autoMergedAtStart = false;
const recent = new Map(); // sourceId → last finished progress (for the list of crawls)
const proc = { child: null, pid: null, pending: new Map(), seq: 0, idleTimer: null };
const readProgress = id => { try { return JSON.parse(fs.readFileSync(path.join(sourceDir(id), 'progress.json'), 'utf8')); } catch { return null; } };
const alive = pid => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// A crawl in progress for this source (its process alive and beating), or null. A crawl whose process died
// without saying so is marked as failed.
function liveCrawl(id) {
  const p = readProgress(id);
  if (!p || (p.status !== 'running' && p.status !== 'starting')) return null;
  const beat = Date.parse(p.heartbeatAt || p.startedAt || 0) || 0;
  if (p.status === 'starting' && Date.now() - beat < 15000) return p;
  if (alive(p.pid) && Date.now() - beat < 30000) return p;
  p.status = 'failed'; p.error = 'The crawler process stopped unexpectedly'; p.finishedAt = new Date().toISOString();
  try { fs.writeFileSync(path.join(sourceDir(id), 'progress.json'), JSON.stringify(p)); } catch { /* the folder is gone */ }
  return null;
}
const jobView = (sourceId, p, queued) => queued
  ? { id: queued.id, sourceId, mode: queued.mode, status: 'queued', createdAt: queued.createdAt, progress: null, result: null, error: null }
  : p ? { id: p.jobId, sourceId, mode: p.mode, status: p.status === 'starting' ? 'running' : p.status, startedAt: p.startedAt || null, finishedAt: p.finishedAt || null,
    pid: p.pid || null, mem: p.mem || null, progress: liveProgress(p.progress), result: p.result || null, error: p.error || null } : null;
// The time left as of now (the crawler wrote it up to a second ago)
const liveProgress = pr => (pr && pr.etaMs != null && pr.at ? Object.assign({}, pr, { etaMs: Math.max(0, pr.etaMs - (Date.now() - pr.at)) }) : pr || null);
function sourceJob(id) {
  const q = queue.find(j => j.sourceId === id);
  if (q) return jobView(id, null, q);
  const p = liveCrawl(id);
  return p ? jobView(id, p) : null;
}
// A source's works whose title a crawl read as a label ("On going"): their site ids
function badTitleSids(id) { try { return sourceWorks(id).filter(w => w.badTitle).map(w => w.sid); } catch { return []; } }
// mode: 'full' | 'update' | 'titles' (only the works whose title is a label the site shows — "On going" — read again)
function crawl(sourceId, { mode = 'full', reason = 'manual' } = {}) {
  const s = db.catalogSources[sourceId];
  if (!s) throw err(404, 'notFound');
  const current = sourceJob(sourceId);
  if (current) return current;
  let sids = null;
  if (mode === 'titles') {
    sids = badTitleSids(sourceId);
    if (!sids.length) throw err(409, 'noBadTitles');
  }
  const job = { id: 'c' + Date.now().toString(36) + (++jobSeq), sourceId, mode: sids ? 'works' : mode === 'update' ? 'update' : 'full', sids, reason, createdAt: new Date().toISOString() };
  queue.push(job);
  pumpCrawls();
  return sourceJob(sourceId);
}
function runningCrawls() { return Object.keys(db.catalogSources).filter(id => liveCrawl(id)); }
function startCrawl(job) {
  const s = db.catalogSources[job.sourceId];
  if (!s) return;
  const dir = sourceDir(s.id);
  fs.mkdirSync(dir, { recursive: true });
  const st = cstore.readState(dir);
  // Its log (Processes → Tasks, Logs page): written by the crawler process itself
  const startedAt = new Date();
  const logFile = tasks.logPathFor('crawl', job.id, startedAt);
  try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); fs.writeFileSync(logFile, `# ${crawlTitle(s, job.mode)}\n`); } catch { /* best effort */ }
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ jobId: job.id, mode: job.mode, sids: job.sids || null, reason: job.reason, allowLocal: ALLOW_LOCAL, concurrency: crawlConcurrency(s), logFile,
    source: Object.assign({}, s, { lastCrawlAt: st.lastCrawlAt || null }) }));
  crawlTask(s.id, job.id, job.mode, logFile, startedAt);
  fs.rmSync(path.join(dir, 'stop'), { force: true });
  fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify({ jobId: job.id, sourceId: s.id, mode: job.mode, status: 'starting', startedAt: new Date().toISOString() }));
  const out = fs.openSync(path.join(dir, 'crawl.log'), 'a');
  const child = spawn(process.execPath, [path.join(__dirname, 'crawler.js'), dir], { detached: true, stdio: ['ignore', out, out], windowsHide: true, env: process.env });
  fs.closeSync(out);
  child.unref();
  console.log(`[catalog] ${job.mode} crawl of "${s.name}" started as its own process (pid ${child.pid})`);
}
// A crawl as a task (Processes → Tasks): its progress read from its progress file, Stop through the stop file
const crawlTitle = (s, mode) => (mode === 'works' ? `Reading again the works of "${s.name}" with a wrong title` : `${mode === 'update' ? 'Update' : 'Crawl'} of "${s.name}"`);
function crawlTask(sourceId, jobId, mode, logFile, startedAt) {
  if (tasks.find(jobId)) return;
  const s = db.catalogSources[sourceId] || { name: sourceId };
  tasks.start({ kind: 'crawl', id: jobId, title: crawlTitle(s, mode), logFile, startedAt, cancel: () => stopCrawl(sourceId),
    progress: () => {
      const j = sourceJob(sourceId), p = (j && j.progress) || {};
      const listing = !p.phase || p.phase === 'listing';
      return { phase: listing ? 'listing' : 'works', done: listing ? p.listed || 0 : p.done || 0, total: listing ? null : p.total || 0,
        percent: listing || !p.total ? null : Math.min(100, Math.floor((p.done || 0) / p.total * 100)), etaMs: listing ? null : p.etaMs != null ? p.etaMs : null, errors: p.errors || 0, requestsNow: p.requestsNow || null };
    } });
}
// Starts waiting crawls while there's room; notices finished ones (logged once)
let pumpTimer = null;
function pumpCrawls() {
  // Crawls still running from before a server restart: their tasks again
  for (const id of Object.keys(db.catalogSources)) {
    const p = liveCrawl(id);
    if (p && p.jobId && !tasks.find(p.jobId)) {
      let job = null; try { job = JSON.parse(fs.readFileSync(path.join(sourceDir(id), 'job.json'), 'utf8')); } catch { /* none */ }
      if (job && job.logFile && job.jobId === p.jobId) crawlTask(id, p.jobId, p.mode, job.logFile, p.startedAt);
    }
  }
  let running = runningCrawls().length;
  while (queue.length && running < maxCrawls()) { startCrawl(queue.shift()); running++; }
  // (at startup, old results aren't news: worked out once, not per source — the second source isn't "news" either)
  const first = !pumpTimer && recent.size === 0;
  let mergeNow = false;
  for (const id of Object.keys(db.catalogSources)) {
    const p = readProgress(id);
    if (p && p.finishedAt && (!recent.has(id) || recent.get(id).jobId !== p.jobId)) {
      recent.set(id, p);
      catalogVersion++;
      const r = p.result || {};
      tasks.endById(p.jobId, p.status === 'done' ? 'done' : p.status === 'stopped' ? 'stopped' : 'failed',
        p.error || `${r.listed || 0} listed, ${r.added || 0} new, ${r.read || 0} read, ${r.chapters || 0} chapters` + (r.premium ? ` (${r.premium} premium)` : '') + `, ${r.errors || 0} errors` + (r.maxActiveRequests ? `; up to ${r.maxActiveRequests} request(s) in progress at once` : ''));
      adoptDetected(id);
      if (!first) console.log(`[catalog] crawl of "${db.catalogSources[id].name}" ${p.status}${p.error ? `: ${p.error}` : ''}`);
      // Its covers fetched ahead (the ones not in the thumbnails cache yet)
      if (!first) warmCovers([id]);
      // (covers the crawl saved: counted again by the thumbnails cache, when it's open)
      if (!first && thumbs.info().pid) thumbs.call('recount').catch(() => {});
      // New works may be the same as others: merge the certain ones (also once at startup) — once for all the
      // crawls noticed now
      if (!first || !autoMergedAtStart) { autoMergedAtStart = true; mergeNow = true; }
      warmLists();
    }
  }
  if (mergeNow) try { autoMerge(); } catch (e) { console.error('[catalog] automatic merge:', e.message); }
  clearTimeout(pumpTimer);
  pumpTimer = setTimeout(pumpCrawls, queue.length || running ? 2000 : 30000);
  pumpTimer.unref();
}
// What a crawl's detection found, kept in the source's settings (automatic sources only)
function adoptDetected(id) {
  const s = db.catalogSources[id];
  if (!s || s.autoDetect !== true) return;
  let d;
  try { d = JSON.parse(fs.readFileSync(path.join(sourceDir(id), 'detected.json'), 'utf8')); } catch { return; }
  if (s.detected && s.detected.at === d.at) return;
  s.detected = { at: d.at, notes: d.notes || [], blocked: Boolean(d.blocked), error: d.error || null, found: d.found || null };
  if (d.settings) for (const k of ['type', 'baseUrl', 'listing', 'sitemaps', 'workPattern', 'chapterPattern', 'listPath', 'iconUrl']) if (d.settings[k] != null && d.settings[k] !== '') s[k] = d.settings[k];
  saveCatalog();
}
function stopCrawl(sourceId) {
  const i = queue.findIndex(j => j.sourceId === sourceId);
  if (i !== -1) queue.splice(i, 1);
  if (!liveCrawl(sourceId)) return i !== -1;
  fs.writeFileSync(path.join(sourceDir(sourceId), 'stop'), new Date().toISOString());
  return true;
}
function jobs() {
  return Object.keys(db.catalogSources).map(id => sourceJob(id) || jobView(id, readProgress(id))).filter(Boolean);
}
// The helper process for quick jobs (Test, Detect)
function ensureProcess() {
  clearTimeout(proc.idleTimer); proc.idleTimer = null;
  if (proc.child) return proc;
  const child = fork(path.join(__dirname, 'worker.js'), [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], serialization: 'advanced' });
  try { os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch { /* not allowed here */ }
  proc.child = child; proc.pid = child.pid; proc.startedAt = new Date().toISOString(); proc.stats = null;
  child.on('message', m => {
    if (m && m.type === 'stats') { proc.stats = m; return; }
    const p = m && proc.pending.get(m.reqId);
    if (!p || m.type === 'progress') return;
    proc.pending.delete(m.reqId);
    if (m.type === 'result') p.resolve(m.result); else p.reject(Object.assign(new Error(m.message), { code: m.code }));
  });
  const gone = e => { if (proc.child !== child) return; proc.child = null; proc.pid = null; for (const p of proc.pending.values()) p.reject(e); proc.pending.clear(); };
  child.on('error', gone);
  child.on('exit', code => gone(new Error(`Helper process stopped (exit code ${code})`)));
  return proc;
}
function closeWhenIdle() {
  clearTimeout(proc.idleTimer);
  proc.idleTimer = setTimeout(() => {
    if (proc.pending.size || !proc.child) return;
    const c = proc.child; proc.child = null; proc.pid = null;
    c.removeAllListeners('exit'); try { c.kill(); } catch { /* gone */ }
  }, IDLE_MS);
  proc.idleTimer.unref();
}
function ask(msg) {
  ensureProcess();
  return new Promise((resolve, reject) => {
    const reqId = ++proc.seq;
    proc.pending.set(reqId, { resolve, reject });
    proc.child.send(Object.assign({ reqId }, msg));
  }).finally(() => { if (!proc.pending.size) closeWhenIdle(); });
}

// What a source's settings find on the site (nothing saved)
function testSource(body) {
  // (editing a source: its saved cookies and headers are used too, unless the form gives new ones)
  const saved = body && body.sourceId && db.catalogSources[body.sourceId];
  const s = Object.assign(parseSource(body, saved && saved.access ? { access: saved.access } : undefined), { id: 'test' });
  // workUrls: works to read instead of the list's first one (≤ 10); listed: the list's entries they were chosen from
  const workUrls = (Array.isArray(body.workUrls) ? body.workUrls : []).map(u => String(u || '').trim()).filter(Boolean).slice(0, 10);
  if (workUrls.some(u => !publicUrl(u, ALLOW_LOCAL))) throw err(400, 'invalidUrl');
  const listed = (Array.isArray(body.listed) ? body.listed : []).slice(0, 200).filter(w => w && typeof w.url === 'string')
    .map(w => ({ sid: String(w.sid || '').slice(0, 500), url: w.url.slice(0, 2000), title: String(w.title || '').slice(0, 300) }));
  return ask({ type: 'test', source: s, allowLocal: ALLOW_LOCAL, workUrls, listed });
}
// What a site's robots.txt, sitemaps and pages say about it: proposed settings for a new source
function detectSource(url) {
  if (!publicUrl(String(url || ''), ALLOW_LOCAL)) throw err(400, 'invalidUrl');
  return ask({ type: 'detect', url, allowLocal: ALLOW_LOCAL });
}
/* ---------------- a source's site files (robots.txt, sitemaps) and pages (the wizard's picker) ---------------- */
// What's known of a source's robots.txt and sitemaps: the ones it uses, the ones detection found, and the ones its
// last crawl read (with their content hash, date and how many works each listed)
function siteFiles(id) {
  const s = db.catalogSources[id];
  if (!s) throw err(404, 'notFound');
  const origin = new URL(s.siteUrl || s.baseUrl).origin;
  const state = cstore.readSitemapState(sourceDir(id)) || { files: {} };
  const st = cstore.readState(sourceDir(id));
  let disc = {}; try { disc = JSON.parse(fs.readFileSync(path.join(sourceDir(id), 'discovery.json'), 'utf8')); } catch { /* not crawled since */ }
  const found = (s.detected && s.detected.found && s.detected.found.sitemaps) || [];
  // Every sitemap: what the crawls recorded about it, and the ones the settings or detection name that no crawl
  // read yet (status 'known')
  const all = new Map(Object.entries(disc.sitemaps || {}).map(([url, r]) => [url, Object.assign({ url }, r)]));
  const from = new Map();
  const add = (loc, why) => { if (!loc) return; if (!from.has(loc)) from.set(loc, []); if (!from.get(loc).includes(why)) from.get(loc).push(why); if (!all.has(loc)) all.set(loc, { url: loc, status: 'known' }); };
  (s.sitemaps || []).forEach(u => add(u, 'settings'));
  found.forEach(u => add(typeof u === 'string' ? u : u.loc || u.url, 'detected'));
  const KIND = { index: 0, works: 1, chapters: 2 };
  const sitemaps = [...all.values()].map(r => Object.assign(r, { from: from.get(r.url) || [], kept: Boolean(state.files && state.files[r.url]) }))
    .sort((a, b) => (KIND[a.kind] != null ? KIND[a.kind] : 3) - (KIND[b.kind] != null ? KIND[b.kind] : 3) || a.url.localeCompare(b.url));
  const count = x => sitemaps.filter(r => r.status === x).length;
  const robots = Object.values(disc.robots || {});
  if (!robots.some(r => r.origin === origin)) robots.unshift({ origin, status: 'unknown' });
  // How the source finds its works
  const method = s.type === 'mangadex' || s.type === 'webtoons' ? { kind: 'api', label: s.type === 'mangadex' ? 'MangaDex' : 'WEBTOON' }
    : s.listing === 'sitemap' ? { kind: 'sitemap', pattern: s.workPattern || '', chapterPattern: s.chapterPattern || '' }
    : { kind: 'pages', listUrl: (s.selectors && s.selectors.listUrl) || (s.listPath ? '/' + s.listPath + '/' : '') };
  return { id, name: s.name, origin, robots: origin + '/robots.txt', robotsFiles: robots, sitemaps, method, autoDetect: s.autoDetect === true,
    lastCrawlAt: st.lastCrawlAt || null, lastCompleteAt: st.lastCompleteAt || null, recordedAt: disc.at || null, recordedMode: disc.mode || null,
    crawling: Boolean(liveCrawl(id)), keptHashes: Object.keys(state.files || {}).length,
    summary: { sitemaps: sitemaps.length, read: count('read'), unchanged: count('unchanged'), skipped: count('skipped'), known: count('known'),
      problems: sitemaps.filter(r => ['failed', 'refused', 'not-sitemap', 'disallowed'].includes(r.status)).length,
      works: sitemaps.reduce((n, r) => n + (r.kind === 'works' && r.found ? r.found : 0), 0), chapters: sitemaps.reduce((n, r) => n + (r.kind === 'chapters' && r.found ? r.found : 0), 0) },
    crawledAt: state.at || null };
}
// Reads one of them now (only addresses of the source's own site, or sitemaps it knows)
function readSiteFile(id, url) {
  const files = siteFiles(id);
  let u; try { u = new URL(String(url || '')); } catch { throw err(400, 'invalidUrl'); }
  const hosts = new Set([new URL(files.origin).host, new URL(db.catalogSources[id].baseUrl).host]);
  if (!publicUrl(u.href, ALLOW_LOCAL) || (!hosts.has(u.host) && !files.sitemaps.some(x => x.url === u.href))) throw err(400, 'invalidUrl');
  return ask({ type: 'siteFile', url: u.href, allowLocal: ALLOW_LOCAL });
}
// A page of a site, made inert, for the source wizard's element picker (any public page: administrators only)
// actions: clicks to make first (as crawls make them), with a report of each
// render: the page built in a headless browser first (what a source with "Build pages in a browser" reads)
// Layout templates, and which fit a site (tried by the helper process: a few requests per template)
function templates() { return require('./templates').publicTemplates(); }
// Site templates (complete source settings for a site or an engine): the built-in ones and the administrator's.
// Saving one: from a source (body.sourceId: how it reads its site, never its access cookies or headers) or an
// imported template file ({ thothTemplate: 1, name, settings… }), validated like a source's settings.
function siteTemplates() { return sites.list().map(t => Object.assign(t, { used: Object.values(db.catalogSources).filter(s => s.template === t.id).length })); }
function saveSiteTemplate(body) {
  const b = body || {};
  if (b.sourceId) {
    const src = db.catalogSources[b.sourceId];
    if (!src) throw err(404, 'notFound');
    return sites.save({ name: b.name || src.name, description: b.description, notes: b.notes, settings: sites.settingsOf(src), from: src.id }, x => parseSource(x));
  }
  if (!b.settings || typeof b.settings !== 'object') throw err(400, 'invalid');
  return sites.save({ name: b.name, description: b.description, notes: b.notes, hosts: b.hosts, url: b.url, settings: Object.assign({}, b.settings, { access: undefined }) }, x => parseSource(x));
}
function removeSiteTemplate(id) { sites.remove(String(id)); }
function exportSiteTemplate(id) { const t = sites.get(String(id)); if (!t) throw err(404, 'notFound'); return sites.exported(t); }
function findTemplate(url) {
  if (!publicUrl(String(url || ''), ALLOW_LOCAL)) throw err(400, 'invalidUrl');
  return ask({ type: 'findTemplate', url: String(url), allowLocal: ALLOW_LOCAL });
}
function previewPage(url, { inert = false, actions = null, render = false, waitMs = 0 } = {}) {
  if (!publicUrl(String(url || ''), ALLOW_LOCAL)) throw err(400, 'invalidUrl');
  const acts = actions ? cleanActions({ work: actions }).work || [] : [];
  return ask({ type: 'preview', url: String(url), allowLocal: ALLOW_LOCAL, inert: Boolean(inert), actions: acts, render: Boolean(render),
    waitMs: render ? Math.max(1000, Math.min(60000, Math.round(Number(waitMs) || 8000))) : 0 });
}

// Scheduled crawls: an update when the schedule says so (a full crawl the first time or after an interruption)
let scheduleTimer = null;
function startSchedule() {
  pumpCrawls(); // crawls still running from before a restart are picked up
  clearInterval(scheduleTimer);
  scheduleTimer = setInterval(checkSchedule, 10 * 60 * 1000);
  scheduleTimer.unref();
  // A while after starting: every source's covers that aren't cached yet, fetched ahead
  clearTimeout(warmTimer);
  warmTimer = setTimeout(() => warmCovers(Object.keys(db.catalogSources)), Math.max(0, Number(process.env.THOTH_CATALOG_WARM_DELAY_MS) || 60000));
  warmTimer.unref();
  // (and the catalog's lists prepared a little after starting: the first look at them doesn't wait)
  warmLists(Math.max(0, Number(process.env.THOTH_CATALOG_LISTS_DELAY_MS) || 15000));
}
let warmTimer = null;
function checkSchedule() {
  for (const s of Object.values(db.catalogSources)) {
    const every = s.schedule === 'hours' ? (s.scheduleHours || 0) * 3600000 : SCHEDULES[s.schedule] || 0;
    if (!every || s.enabled === false) continue;
    const st = cstore.readState(sourceDir(s.id));
    const last = Date.parse(st.lastCrawlAt || 0) || 0;
    if (st.running) crawl(s.id, { mode: 'full', reason: 'schedule' });
    else if (Date.now() - last >= every) crawl(s.id, { mode: last ? 'update' : 'full', reason: 'schedule' });
  }
}

/* ---------------- reading the catalog ---------------- */
let catalogVersion = 0;
const loaded = new Map(); // sourceId → { mtime, size, at (when it was read), list }
// A source being crawled has its file written every 30 s: read again at most this often meanwhile (reading it and
// working out the catalog again holds up every other request for a moment, longer the bigger the catalog). Its
// last write, when the crawl ends, is read at once.
const reloadMs = () => (process.env.THOTH_CATALOG_RELOAD_MS != null ? Number(process.env.THOTH_CATALOG_RELOAD_MS) : 120000);
// The source's file as the catalog uses it now: { mtime, size } of the file on disk, or of what was read while a
// crawl's newer writes wait (`held`)
function fileStamp(id) {
  const st = fs.statSync(cstore.worksFile(sourceDir(id)), { throwIfNoEntry: false });
  const mtime = st ? st.mtimeMs : 0, size = st ? st.size : 0;
  const c = loaded.get(id);
  if (c && c.mtime !== mtime && c.mtime && Date.now() - c.at < reloadMs() && liveCrawl(id)) return { mtime: c.mtime, size: c.size, held: true };
  return { mtime, size, st };
}
// A site's work's version, found automatically (titles.js workEditions: its title, its address, its genres and tags)
// w: the stored work; p: parseTitle of its title → ['colored', …]
const detectedEditions = (w, p) => workEditions(p.editions, { url: w.url, terms: [].concat(w.genres || [], w.tags || []), type: w.type || w.typeFromTitle });
function sourceWorks(id) {
  const stamp = fileStamp(id), st = stamp.st, mtime = stamp.mtime;
  const c = loaded.get(id);
  if (c && c.mtime === mtime) return c.list;
  const data = st ? cstore.readWorks(sourceDir(id)) : { works: {} };
  // Titles as the site shows them can carry noise (" - engsub", "(Official)", the site's name) and the version
  // ("[AI ANIMATION]", "(Raw)", "Full Colored"): w.title is the clean title, w.rawTitle the site's, w.editions the version
  const src = db.catalogSources[id] || {};
  const names = [src.name, src.detected && src.detected.found && src.detected.found.name].filter(Boolean);
  const { fixMojibake, fixDeep } = require('./text');
  const list = Object.values(data.works).map(w => {
    // (text a site sent already garbled — "CafÃ©" — repaired)
    for (const k of ['title', 'rawTitle', 'summary']) if (typeof w[k] === 'string') w[k] = fixMojibake(w[k]);
    for (const k of ['altTitles', 'rawAltTitles', 'authors', 'genres']) if (Array.isArray(w[k])) w[k] = fixDeep(w[k]);
    // (works read before the readers kept each list to its own: an author that is a genre, a genre as a title… tidied)
    untangle(w);
    const remove = db.catalogSettings.titleRemove || [];
    // A "title" a crawl read that is a label the site shows next to the work ("On going", "Completed", "New"): shown
    // with another of its titles, or one from its address, at once (no crawl needed); "Fix wrong titles" reads
    // those works' pages again for their real name
    let given = w.rawTitle || w.title;
    if (isNotTitle(given)) {
      const alt = goodTitle((w.rawAltTitles || w.altTitles || []).concat([titleFromUrl(w.url)]));
      w.badTitle = String(given || '').trim() || '(none)';
      if (alt) given = alt;
      w.rawTitle = given;
    } else delete w.badTitle;
    const p = parseTitle(given, { sourceNames: names, remove });
    const alt = [...new Set((w.rawAltTitles || w.altTitles || []).map(a => parseTitle(a, { sourceNames: names, remove }).title).filter(a => a && a !== p.title))];
    // (the version an administrator set by hand wins over the title's; a kind the title names, "(Official Manhwa)",
    // is the type when the site gave none)
    const key = id + ':' + w.sid, set = (db.catalogSettings.editions || {})[key];
    if (!w.type && p.kind) w.typeFromTitle = p.kind;
    const found = detectedEditions(w, p);
    return Object.assign(w, { key, sourceId: id, rawTitle: w.rawTitle || w.title, title: p.title, editions: Array.isArray(set) ? set : found, titleEditions: found, editionSet: Array.isArray(set),
      rawAltTitles: w.rawAltTitles || w.altTitles || [], altTitles: alt });
  });
  loaded.set(id, { mtime, size: stamp.size, at: Date.now(), list, byKey: null });
  catalogVersion++; worksGen++;
  return list;
}
// After a crawl (and once at startup): the catalog's works and the merge suggestions' ties worked out now, in the
// background, so the first look at the catalog or the Merge tab doesn't wait for them (they're built once per
// change of the works; what the pages ask is then quick, and kept by the Catalog works cache)
let listsTimer = null;
function warmLists(delayMs = 3000) {
  clearTimeout(listsTimer);
  listsTimer = setTimeout(() => {
    if (!Object.keys(db.catalogSources).length) return;
    const t0 = Date.now();
    // (a task: Processes → Tasks)
    try {
      tasks.run({ kind: 'upkeep', title: 'Preparing the catalog lists (works, merge suggestions)' }, () => {
        const items = catalogItems(), s = mergeSuggestions({ limit: 1 }); // (with every suggestion's certainty)
        return `${items.length} works, ${s.total} merge suggestion(s)`;
      });
    } catch (e) { return console.error('[catalog] preparing the lists:', e.message); }
    if (Date.now() - t0 > 500) console.log(`[catalog] works and merge suggestions prepared (${Date.now() - t0} ms)`);
  }, delayMs);
  listsTimer.unref();
}
// The works' own version: moves only when a source's works are read again (its file changed, or titles and versions
// worked out again) or sources come and go — not with merges or settings. What's worked out from the works alone
// (merge suggestions' ties, covers that look alike) is kept for as long as it stays the same.
let worksGen = 0;
const worksVersion = () => worksGen + ':' + Object.keys(db.catalogSources).join(',');
// The catalog's data version, for cached answers (the works cache process): the library's and the settings'
// generation (merges, sources, title clean-up, blacklists: all saved with saveLibrary) and each source's crawled
// file as it is on disk now (a crawl writes it with its chapters every 30 s and at the end). Not catalogVersion:
// that one moves when a file is merely loaded, which would make the first answer after a load never count.
// The library's part: its whole-library saves and reindexes (settings, merges, scans: store.baseGeneration) and what
// the catalog shows of it (libraryIndex().sig: which works it has, their titles) — not every save of one work (a
// metadata lookup saving each work it looked up, someone's edit), which used to make every catalog answer be
// worked out again while anything was being saved.
function dataVersion() {
  const parts = [store.baseGeneration() + '/' + libraryIndex().sig];
  for (const id of Object.keys(db.catalogSources)) {
    const st = fileStamp(id);
    parts.push(id + '@' + (st.mtime ? st.mtime + '/' + st.size : 0));
  }
  return parts.join(':');
}
// The text removed from titles: { remove, affected (titles it changes) }; saving it reads every source's titles again
// and merges what's now certainly the same work
function titleCleanup() {
  const remove = db.catalogSettings.titleRemove || [];
  const res = remove.map(r => new RegExp(String(r).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
  const affected = allWorks().filter(w => res.some(re => re.test(w.rawTitle || w.title))).length;
  return { remove, affected };
}
function setTitleCleanup(list) {
  const remove = [...new Set((Array.isArray(list) ? list : String(list || '').split(/\r?\n/)).map(x => String(x || '').replace(/\s+/g, ' ').trim().slice(0, 100)).filter(x => x.length >= 2))].slice(0, 200);
  db.catalogSettings.titleRemove = remove;
  saveCatalog();
  loaded.clear(); catalogVersion++; // (titles worked out again)
  let merged = 0;
  try { merged = autoMerge(); } catch (e) { console.error('[catalog] automatic merge:', e.message); }
  return Object.assign(titleCleanup(), { merged });
}
// A version set by hand (found Regular by its title, but it's Colored): one site's entry (`source`, a source key
// of the work) or every entry of that version of the work gets the versions given (['colored'],
// ['raw', 'uncensored'], [] = Regular); null or 'auto' goes back to the titles'. A merged work whose sites end up
// in different versions shows one version per tab (still merged).
// → { key: the changed entry's version key now, edition, editionSet }
function setEdition(key, editions, source = null) {
  catalogItems();
  let it = itemsMemo.byKey.get(String(key || ''));
  if (!it) throw err(404, 'notFound');
  if (source) {
    // (any site of the work, whichever version it's in now)
    const s = it.sources.concat((it._view || it).sources, ...(it._parts || []).map(p => p.sources)).find(x => x.key === source);
    if (!s) throw err(400, 'invalid');
    it = Object.assign({}, it, { sources: [s] });
  } else it = it._view || it; // (the version shown: its sites)
  const auto = editions == null || editions === 'auto';
  const given = auto ? [] : Array.isArray(editions) ? editions : String(editions).split(/[+,]/);
  if (!auto && given.some(e => e !== 'base' && !EDITION_ORDER.includes(String(e)))) throw err(400, 'invalid');
  const list = EDITION_ORDER.filter(e => given.includes(e));
  const map = db.catalogSettings.editions || (db.catalogSettings.editions = {});
  for (const s of it.sources) { if (auto) delete map[s.key]; else map[s.key] = list; }
  saveCatalog();
  loaded.clear(); catalogVersion++; // (titles and versions worked out again)
  catalogItems();
  const now = itemsMemo.byKey.get(it.sources[0].key);
  const mine = now && now.sources.find(x => x.key === it.sources[0].key);
  return { key: now ? now.key : key, edition: mine ? mine.edition : editionKey(list), editionSet: Boolean(mine && mine.editionSet) };
}
function allWorks() { return Object.keys(db.catalogSources).flatMap(id => sourceWorks(id)); }
// (by key through an index per source: a grid asks for dozens of covers at once)
const workByKey = key => {
  const i = key.indexOf(':');
  if (i <= 0 || !db.catalogSources[key.slice(0, i)]) return null;
  const id = key.slice(0, i);
  const list = sourceWorks(id), c = loaded.get(id);
  if (!c || c.list !== list) return list.find(w => w.key === key) || null;
  if (!c.byKey) c.byKey = new Map(list.map(w => [w.key, w]));
  return c.byKey.get(key) || null;
};
function chaptersOf(key) {
  const i = key.indexOf(':');
  const id = key.slice(0, i), sid = key.slice(i + 1);
  return cstore.readShard(sourceDir(id), cstore.shardOf(sid))[sid] || { chapters: [], partial: false };
}

// Library: which works it already has (by site link, else by title). Memoized per library/catalog change.
let libIndexMemo = { ver: null, idx: null };
function libraryIndex() {
  const ver = store.generation();
  if (libIndexMemo.ver === ver) return libIndexMemo.idx;
  const byTitle = new Map(), byMain = new Map(), byLink = new Map(), bySite = new Map();
  const unmatched = new Map(); // a site's work key → the library works said not to be it (catalogUnmatched)
  const manual = new Map(); // a site's work key → the library work it was matched with by hand (catalogMatched)
  const tied = new Set(); // library works matched with catalog works by hand or by a download (catalogMatched)
  const novel = new Map(); // a library work → true (a novel) / false (a comic) when its type says
  // sig: a fingerprint of everything here and of the works' titles as shown — the same after a save that changed
  // nothing the catalog shows (a work's summary, a rating), so the catalog's matches and answers are kept
  const h = crypto.createHash('sha1');
  for (const s of Object.values(db.series)) {
    if (s.hidden) continue;
    for (const k of s.catalogUnmatched || []) { if (!unmatched.has(k)) unmatched.set(k, new Set()); unmatched.get(k).add(s.id); }
    for (const k of s.catalogMatched || []) manual.set(k, s.id);
    if ((s.catalogMatched || []).length) tied.add(s.id);
    const k = seriesKeysOf(s);
    h.update(k.sig);
    if (k.novel != null) novel.set(s.id, k.novel);
    // (every library work with that title, in order: one may not take it — see libraryMatch)
    for (const t of k.titles) { if (!byTitle.has(t)) { byTitle.set(t, []); h.update('t' + t + '\0'); } byTitle.get(t).push(s.id); }
    for (const t of k.main) { if (!byMain.has(t)) byMain.set(t, []); byMain.get(t).push(s.id); }
    for (const [u, x] of k.links) { byLink.set(u, s.id); if (x) bySite.set(x, s.id); }
    for (const x of k.matches) bySite.set(x, s.id);
  }
  libIndexMemo = { ver, idx: { byTitle, byMain, byLink, bySite, unmatched, manual, tied, novel, sig: h.digest('hex').slice(0, 16) } };
  return libIndexMemo.idx;
}
// A library work's part of the index, kept while its metadata is the same object (store.seriesMeta is memoized
// until the work changes): titles normalized, links, metadata-site matches, and its part of the fingerprint
const seriesKeys = new WeakMap();
function seriesKeysOf(s) {
  const m = store.seriesMeta(s), matches = (s.provider && s.provider.matches) || [];
  let k = seriesKeys.get(m);
  if (!k || k.matchList !== matches || k.unmatched !== s.catalogUnmatched || k.manual !== s.catalogMatched || k.name !== s.name) {
    const norm = list => [...new Set(list.map(t => normTitle(t)).filter(t => t && t.length > 1))];
    const titles = norm([m.title, s.name].concat(m.altTitles || []));
    const main = norm([m.title, s.name]); // (its own title and its folder's name, not the other titles)
    const links = (m.links || []).map(u => { const x = fromUrl(u); return [String(u).replace(/\/+$/, '').toLowerCase(), x ? x.provider + ':' + x.id : null]; });
    const ids = matches.map(x => x.provider + ':' + x.id);
    const novel = kindIsNovel(m.type);
    k = { titles, main, novel, links, matches: ids, matchList: matches, unmatched: s.catalogUnmatched, manual: s.catalogMatched, name: s.name,
      sig: [s.id, m.title, m.type || '', (s.catalogUnmatched || []).join(','), (s.catalogMatched || []).join(','), links.map(l => l[0]).join(' '), ids.join(' ')].join('\0') + '\n' };
    seriesKeys.set(m, k);
  }
  return k;
}
// What a site's work is matched by (its site ids and address, its titles normalized): worked out once per work read
const matchKeys = new WeakMap();
function matchKeysOf(w) {
  let k = matchKeys.get(w);
  if (!k) {
    const u = fromUrl(w.url || '');
    k = { ids: siteIds(w).concat(u ? [u.provider + ':' + u.id] : []), link: String(w.url || '').replace(/\/+$/, '').toLowerCase(),
      titles: [w.title].concat(w.altTitles || []).map(t => normTitle(t)).filter(Boolean), novel: kindIsNovel(w.type || w.typeFromTitle) };
    matchKeys.set(w, k);
  }
  return k;
}
// (a library work an administrator said isn't this site's work — "Not this work" — is never its match: the next
// way of matching is tried instead)
function libraryMatch(w) {
  const idx = libraryIndex();
  const no = idx.unmatched.get(w.key);
  const okId = id => (id && !(no && no.has(id)) ? id : null);
  // (matched by hand — Catalog → Library matches — first: it wins over every automatic way)
  const byHand = okId(idx.manual.get(w.key));
  if (byHand && db.series[byHand]) return { seriesId: byHand, by: 'manual' };
  const k = matchKeysOf(w);
  for (const x of k.ids) { const id = okId(idx.bySite.get(x)); if (id) return { seriesId: id, by: 'link' }; }
  const byLink = k.link && okId(idx.byLink.get(k.link));
  if (byLink) return { seriesId: byLink, by: 'link' };
  // By title: never a novel with a comic of the same name. A library work tied to its catalog work (matched by hand,
  // or downloaded from it) takes another site's work by the same main title only — not through one of the many other
  // titles either side has (the metadata sites' translations and old names), which other works share
  const sameKind = id => { const a = idx.novel.get(id); return a == null || k.novel == null || a === k.novel; };
  const first = (ids, ok) => (ids || []).map(okId).find(id => id && sameKind(id) && ok(id)) || null;
  const main = first(idx.byMain.get(k.titles[0]), () => true);
  if (main) return { seriesId: main, by: 'title' };
  for (const t of k.titles) { const id = first(idx.byTitle.get(t), x => !idx.tied.has(x)); if (id) return { seriesId: id, by: 'title' }; }
  return null;
}
// What a work's type says: a novel (true), a comic (false), or nothing (null)
const kindIsNovel = type => (!type ? null : /novel/i.test(String(type)));
// The sites' entries matched with these library works (by a link, by hand, or by one of their titles):
// seriesId → [entry key]. Merging works by hand (File management → Merge) hands them to the kept work as matched by
// hand, so its matches and downloads carry on — a work matched by a name the kept work doesn't use as its title (one
// of a work's many names) would otherwise be lost, and its download job would make a new folder for it.
function entriesMatchedTo(ids) {
  const want = new Set(ids), out = new Map();
  if (!want.size) return out;
  for (const w of allWorks()) {
    const m = libraryMatch(w);
    if (!m || !want.has(m.seriesId)) continue;
    if (!out.has(m.seriesId)) out.set(m.seriesId, []);
    out.get(m.seriesId).push(w.key);
  }
  return out;
}
// "Not this work": the catalog work (key: any of its keys) is no longer matched with the library work seriesId —
// every site's entry of it that was. undo: matched again. → { unmatched: the entries' keys }
function unmatchLibrary(key, seriesId, { undo = false } = {}) {
  const s = db.series[seriesId];
  if (!s) throw Object.assign(new Error('Series not found'), { status: 404, code: 'notFound' });
  const list = new Set(s.catalogUnmatched || []);
  let keys;
  if (undo) {
    // (key: a site's entry, as listed under "Not matched", or the catalog work)
    const it = itemByKey(key);
    keys = it ? it.sources.map(x => x.key).filter(k => list.has(k)) : [key].filter(k => list.has(k));
    if (!keys.length && list.has(key)) keys = [key];
    for (const k of keys) list.delete(k);
  } else {
    const it = itemByKey(key);
    if (!it) throw Object.assign(new Error('That work is not in the catalog'), { status: 404, code: 'notFound' });
    // (its sites' entries matched with this library work; all of them when none is — matched through a version)
    const members = it._members || [];
    keys = members.filter(m => (libraryMatch(m) || {}).seriesId === seriesId).map(m => m.key);
    if (!keys.length) keys = it.sources.map(x => x.key);
    for (const k of keys) list.add(k);
    // (a match set by hand for these entries is taken back too)
    if ((s.catalogMatched || []).some(k => keys.includes(k))) {
      const rest = s.catalogMatched.filter(k => !keys.includes(k));
      if (rest.length) s.catalogMatched = rest; else delete s.catalogMatched;
    }
  }
  if (list.size) s.catalogUnmatched = [...list]; else delete s.catalogUnmatched;
  store.saveLibrary({ series: s });
  return { unmatched: keys };
}
// The entries said not to be this library work, for its page (with a way back)
function unmatchedOf(s) {
  return (s.catalogUnmatched || []).map(k => {
    const w = workByKey(k);
    return { key: k, title: w ? w.title : k, source: w ? (db.catalogSources[w.sourceId] || {}).name || w.sourceId : null };
  });
}

/* ---------------- Catalog → Library matches: every match in one place ----------------
 * A match is a catalog work's version (its sites' entries) ↔ a library work: found by a site's address or id
 * ('link'), by title ('title'), or set by hand ('manual': s.catalogMatched, the entries' keys — wins over the
 * others). "Not this work" (s.catalogUnmatched) keeps an entry from ever matching that library work. */
const seriesRow = s => {
  const m = store.seriesMeta(s);
  return { id: s.id, title: m.title, edition: m.edition || 'base', libraryId: s.libraryId, library: (db.libraries[s.libraryId] || {}).name || '', path: s.relPath || '' };
};
// Every version of every catalog work that has a library match: [{ key, title, edition, sites, chapters, by, series }]
function matchedRows() {
  const items = catalogItems();
  const out = [], seen = new Set();
  for (const it of items) {
    for (const v of it.versions && it.versions.length ? it.versions : [{ key: it.key, unitKey: it.key, edition: it.edition || 'base' }]) {
      const x = itemsMemo.byKey.get(v.unitKey || v.key) || it;
      if (seen.has(x.key)) continue;
      seen.add(x.key);
      if (!x.inLibrary || !db.series[x.inLibrary.seriesId]) continue;
      out.push({ key: x.key, workKey: it.key, title: it.title, edition: v.edition || 'base', sites: [...new Set(x.sources.map(s => s.name))], chapters: x.chapters || 0,
        by: x.inLibrary.by, series: seriesRow(db.series[x.inLibrary.seriesId]) });
    }
  }
  // How many matches each side has: libMatches = the catalog works matched with the row's library work (any of
  // their versions); catMatches = the library works (a work and its versions count once) the row's catalog work is
  // matched with (any of its versions)
  const byLib = new Map(), byCat = new Map();
  for (const r of out) {
    if (!byLib.has(r.series.id)) byLib.set(r.series.id, new Set());
    byLib.get(r.series.id).add(r.workKey);
    if (!byCat.has(r.workKey)) byCat.set(r.workKey, new Set());
    byCat.get(r.workKey).add(store.workOwnerId(db.series[r.series.id]));
  }
  for (const r of out) { r.libMatches = byLib.get(r.series.id).size; r.catMatches = byCat.get(r.workKey).size; }
  return out;
}
// A number of matches as filtered: '1', '2', '3' (exactly), '2+', '4+' (at least) → a test, or null (any)
function countTest(count) {
  const m = /^(\d{1,3})(\+?)$/.exec(String(count || '').trim());
  if (!m) return null;
  const n = Number(m[1]);
  return m[2] ? x => x >= n : x => x === n;
}
// view: 'matched' (catalog work ↔ library work), 'library' (library works no catalog work is matched with),
// 'rejected' ("Not this work"). Filters: library, by ('link' | 'title' | 'manual'), q (words of either title);
// matched only: count ('1', '2+'…) with side ('library': the library work's number of catalog matches — the rows
// then sorted by library work, its matches together — or 'catalog': the catalog work's number of library matches).
// → { view, total, offset, items, counts: { matched, title, manual, library, rejected, several: { library, catalog } } }
function libraryMatches({ view = 'matched', library = '', by = '', q = '', side = 'library', count = '', offset = 0, limit = 100 } = {}) {
  const words = normTitle(q).split(' ').filter(Boolean);
  const has = (...texts) => { if (!words.length) return true; const all = normTitle(texts.filter(Boolean).join(' ')); return words.every(w => all.includes(w)); };
  const inLib = s => !library || s.libraryId === library;
  const matched = matchedRows();
  const sideOf = side === 'catalog' ? r => r.catMatches : r => r.libMatches;
  const nTest = countTest(count);
  const matchedIds = new Set(matched.map(r => r.series.id));
  const libraryRows = Object.values(db.series).filter(s => !s.hidden && !matchedIds.has(s.id)).map(seriesRow);
  const rejected = [];
  for (const s of Object.values(db.series)) {
    if (s.hidden || !(s.catalogUnmatched || []).length) continue;
    for (const u of unmatchedOf(s)) rejected.push({ key: u.key, title: u.title, sites: u.source ? [u.source] : [], series: seriesRow(s) });
  }
  const sortBy = f => (a, b) => store.collator.compare(f(a), f(b));
  const lists = {
    matched: matched.filter(r => inLib(r.series) && (!by || r.by === by) && (!nTest || nTest(sideOf(r))) && has(r.title, r.series.title))
      .sort(sortBy(nTest && side !== 'catalog' ? r => r.series.title + '\0' + r.series.edition + '\0' + r.series.id + '\0' + r.title + '\0' + r.edition : r => r.title + '\0' + r.edition)),
    library: libraryRows.filter(r => inLib(r) && has(r.title, r.path)).sort(sortBy(r => r.title)),
    rejected: rejected.filter(r => inLib(r.series) && has(r.title, r.series.title)).sort(sortBy(r => r.title))
  };
  const list = lists[view] || lists.matched;
  const off = Math.max(0, Number(offset) || 0), lim = Math.max(1, Math.min(500, Number(limit) || 100));
  return {
    view: lists[view] ? view : 'matched', total: list.length, offset: off, items: list.slice(off, off + lim),
    counts: { matched: matched.length, title: matched.filter(r => r.by === 'title').length, manual: matched.filter(r => r.by === 'manual').length,
      library: libraryRows.length, rejected: rejected.length,
      // (pairs whose library work has several catalog matches, or whose catalog work has several library matches)
      several: { library: matched.filter(r => r.libMatches > 1).length, catalog: matched.filter(r => r.catMatches > 1).length } }
  };
}
// Match a catalog work's version (key: its version's key, or a site's entry) with a library work by hand: its sites'
// entries are that work's and no other's from now on (a "Not this work" for that pair is taken back).
// → { key, seriesId, entries }
function setLibraryMatch(key, seriesId) {
  const s = db.series[seriesId];
  if (!s || s.hidden) throw Object.assign(new Error('Series not found'), { status: 404, code: 'notFound' });
  catalogItems();
  const it = itemByKey(key);
  if (!it) throw Object.assign(new Error('That work is not in the catalog'), { status: 404, code: 'notFound' });
  const entries = (it._view || it).sources.map(x => x.key);
  const changed = [];
  for (const o of Object.values(db.series)) {
    if (o === s || !(o.catalogMatched || []).some(k => entries.includes(k))) continue;
    const rest = o.catalogMatched.filter(k => !entries.includes(k));
    if (rest.length) o.catalogMatched = rest; else delete o.catalogMatched;
    changed.push(o);
  }
  s.catalogMatched = [...new Set((s.catalogMatched || []).concat(entries))];
  const un = (s.catalogUnmatched || []).filter(k => !entries.includes(k));
  if (un.length) s.catalogUnmatched = un; else delete s.catalogUnmatched;
  for (const o of changed.concat(s)) store.saveLibrary({ series: o });
  return { key: it.key, seriesId: s.id, entries };
}
// Take a match away: a match set by hand is forgotten, and the pair is marked "Not this work" (so it isn't found
// again automatically). → { unmatched }
function clearLibraryMatch(key, seriesId) {
  const s = db.series[seriesId];
  if (!s) throw Object.assign(new Error('Series not found'), { status: 404, code: 'notFound' });
  const it = itemByKey(key);
  const entries = it ? (it._view || it).sources.map(x => x.key) : [key];
  if ((s.catalogMatched || []).some(k => entries.includes(k))) {
    const rest = s.catalogMatched.filter(k => !entries.includes(k));
    if (rest.length) s.catalogMatched = rest; else delete s.catalogMatched;
  }
  return unmatchLibrary(key, seriesId);
}

// The other way round: the catalog works matched with these library works (a library work's page links to them).
// ids: the work and its versions' series ids. → [{ key, title, by, sources, chapters }]
let bySeriesMemo = { items: null, lib: null, map: null };
function worksForSeries(ids) {
  const items = catalogItems();
  if (bySeriesMemo.items !== items || bySeriesMemo.lib !== itemsMemo.lib) {
    const map = new Map();
    for (const it of items) if (it.inLibrary) { if (!map.has(it.inLibrary.seriesId)) map.set(it.inLibrary.seriesId, []); map.get(it.inLibrary.seriesId).push(it); }
    bySeriesMemo = { items, lib: itemsMemo.lib, map };
  }
  const seen = new Set(), out = [];
  for (const id of ids) for (const it of bySeriesMemo.map.get(id) || []) {
    if (seen.has(it.key)) continue;
    seen.add(it.key);
    out.push({ key: it.key, title: it.title, by: it.inLibrary.by, seriesId: it.inLibrary.seriesId, sources: [...new Set(it.sources.map(x => x.name))], chapters: it.chapters });
  }
  // (matched by a site's address first: surer than by title)
  return out.sort((a, b) => (a.by === 'link' ? 0 : 1) - (b.by === 'link' ? 0 : 1)).slice(0, 10);
}

// A catalog work's metadata for the library (the "External catalog" metadata site, metadata/providers.js), in the
// metadata sites' shape: titles, summary, people, genres, status, type, year, its cover's address (a copy saved
// while crawling is used, not the site asked again) and a link to one of its sites. null: no such work
function metadataOf(key) {
  catalogItems();
  const it = itemsMemo.byKey.get(String(key || ''));
  if (!it) return null;
  const cw = workByKey(it.coverKey) || {};
  const site = it.sources.find(s => s.url) || {};
  const opt = v => (v == null || v === '' || v === 'unknown' || (Array.isArray(v) && !v.length) ? undefined : v);
  return { id: it.key, url: site.url || undefined, title: it.title, altTitles: it.altTitles || [], summary: opt(it.summary), status: opt(it.status), type: opt(it.type), year: opt(it.year),
    authors: opt((it.authors || []).map(name => ({ name, role: 'writer' }))), genres: opt(it.genres), cover: opt(cw.cover), sites: [...new Set(it.sources.map(s => s.name))] };
}
// Catalog works whose titles or authors have these words (the Identify dialog's search on the catalog)
function metadataSearch(q) {
  const term = String(q || '').trim();
  if (!term) return [];
  return filtered({ q: term }).slice(0, 8).map(it => metadataOf(it.key)).filter(Boolean);
}

// Works as shown: merged groups count once (the primary's metadata, every source's chapters)
let itemsMemo ={ ver: null, items: null };
// A version's key: 'base', 'colored', 'raw+uncensored'…; its rank (Regular first, then as the library orders them)
const editionKey = list => (list && list.length ? list.slice().sort((a, b) => EDITION_ORDER.indexOf(a) - EDITION_ORDER.indexOf(b)).join('+') : 'base');
const editionRank = key => (key === 'base' ? 0 : key.includes('+') ? 10 + key.split('+').length : 1 + EDITION_ORDER.indexOf(key));
// Built again only when the catalog itself changed (a source's works read again, merges, settings: saveCatalog) —
// not when the library is saved. Which works the library has (`inLibrary`) is worked out apart
// (applyLibrary), again only when the library's matching part changed: a quick pass over the works.
function catalogItems() {
  const works = allWorks(); // (first: reading a changed source moves catalogVersion)
  const ver = catalogVersion + ':' + catGen + ':' + Object.keys(db.catalogSources).join(',') + ':' + JSON.stringify(Object.values(db.catalogSources).map(x => x.blacklist || 0)) + ':' + Object.keys(db.catalogMerges.groups).length + ':' + works.length;
  if (itemsMemo.ver !== ver) buildItems(works, ver);
  const lib = libraryIndex().sig;
  if (itemsMemo.lib !== lib) { applyLibrary(itemsMemo); itemsMemo.lib = lib; }
  return itemsMemo.items;
}
// Which library work each entry is (null: none), for every entry kept (works, their versions and parts); a work
// listed is in the library when any of its versions is
function applyLibrary(memo) {
  const all = new Set(memo.byKey.values());
  for (const x of memo.items) all.add(x);
  for (const x of all) {
    const lib = (x._members || []).map(libraryMatch).find(Boolean) || null;
    x.inLibrary = lib ? { seriesId: lib.seriesId, by: lib.by, title: db.series[lib.seriesId] ? store.seriesMeta(db.series[lib.seriesId]).title : '' } : null;
  }
  for (const main of memo.items) if (!main.inLibrary && main._group) main.inLibrary = (main._group.find(u => u.inLibrary) || {}).inLibrary || null;
}
function buildItems(works, ver) {
  hiddenBySource.clear();
  const units = unitItems(works);
  // Versions: units with the same clean title and different versions are one work (like a library's "Work" and
  // "Work (Colored)"); a second unit of a version already taken stays its own work
  const byTitle = new Map();
  for (const u of units) { const k = normTitle(u.title) || u.key; if (!byTitle.has(k)) byTitle.set(k, []); byTitle.get(k).push(u); }
  const items = [], byKey = new Map();
  for (const group of byTitle.values()) {
    group.sort((a, b) => editionRank(a.edition) - editionRank(b.edition) || b.chapters - a.chapters);
    const taken = new Map(), rest = [];
    for (const u of group) { if (taken.has(u.edition)) rest.push([u]); else taken.set(u.edition, u); }
    for (const list of [[...taken.values()], ...rest]) {
      const main = list[0];
      // One tab per version, with every site of that version: a merged work's sites in several versions (its
      // parts) and works listed as its versions by their titles ("Work (Colored)") together. Each tab is the
      // version's own sites and chapters (`unitKey`: what a download job takes for it); its link, the work's key
      // for the main version, else the version's own work's (or part's) key
      const byEd = new Map();
      for (const u of list) for (const p of u._parts || [u]) { if (!byEd.has(p.edition)) byEd.set(p.edition, []); byEd.get(p.edition).push(p); }
      const pieceOf = new Map();
      for (const [e, ps] of byEd) {
        let piece = ps[0];
        if (ps.length > 1) {
          const ms = ps.flatMap(p => p._members);
          piece = Object.assign(makeItem(ms[0], ms, null), { key: main.key + '~' + e, groupId: null, _part: true });
        }
        pieceOf.set(e, piece);
      }
      const versions = [...pieceOf].map(([e, p]) => ({ key: e === main.edition ? main.key : p.key, unitKey: p.key, edition: e, editions: p.editions, chapters: p.chapters, sources: p.sources.map(x => x.name) }))
        .sort((a, b) => editionRank(a.edition) - editionRank(b.edition));
      // Every version shows the work's metadata (the main version's: cover, genres and tags, summary…); only its
      // version tag, sites and chapters are its own
      const shared = { title: main.title, altTitles: main.altTitles, type: main.type, status: main.status, year: main.year, authors: main.authors, genres: main.genres,
        summary: main.summary || (list.find(u => u.summary) || {}).summary || '' };
      const withCover = main.cover ? main : list.find(u => u.cover);
      Object.assign(shared, { cover: Boolean(withCover), coverKey: (withCover || main).coverKey });
      const all = new Set(list.concat(list.flatMap(u => u._parts || []), [...pieceOf.values()]));
      for (const x of all) {
        x.versions = versions;
        if (x !== main) Object.assign(x, shared);
        byKey.set(x.key, x);
        const view = pieceOf.get(x.edition);
        if (view && view !== x) x._view = view;
      }
      if (shared.summary && !main.summary) main.summary = shared.summary;
      if (withCover && withCover !== main) Object.assign(main, { cover: true, coverKey: withCover.coverKey });
      // The work as listed: its main version, found by any version's titles and sources
      main._text = null;
      main._allTitles = [...new Set(list.flatMap(u => [u.title].concat(u._titles || u.altTitles)))];
      main._allSources = [...new Set(list.flatMap(u => u.sources.map(x => x.sourceId)))];
      main._group = list; // (its versions: in the library when any of them is — applyLibrary)
      items.push(main);
    }
    for (const u of group) for (const x of u.sources) byKey.set(x.key, u);
  }
  itemsMemo = { ver, items, byKey, lib: null };
}
// One entry per work of one version: a merged group (the same work on several sites) or a single work
function unitItems(works) {
  const byKey = new Map(works.map(w => [w.key, w]));
  const inGroup = new Map();
  for (const [gid, g] of Object.entries(db.catalogMerges.groups)) for (const k of g.keys) if (byKey.has(k)) inGroup.set(k, gid);
  const items = [], doneGroups = new Set();
  for (const w of works) {
    const gid = inGroup.get(w.key);
    if (gid) {
      if (doneGroups.has(gid)) continue;
      doneGroups.add(gid);
      const g = db.catalogMerges.groups[gid];
      const members = allowed(g.keys.map(k => byKey.get(k)).filter(Boolean));
      if (!members.length) continue;
      const primary = members.includes(byKey.get(g.primary)) ? byKey.get(g.primary) : members[0];
      // A merged work stays one work with all its sites, whatever their versions. Each site's version: the one set
      // by hand, else the main work's title's (works merged whose titles say otherwise follow it). When the sites
      // are in several versions (one site's entry set Colored by hand), each version also gets a part of its own
      // (`_parts`: the work's version tabs, and what a download job takes for that version: only its sites)
      const titleEd = editionKey(primary.titleEditions);
      const edOf = m => (m.editionSet ? editionKey(m.editions) : titleEd);
      const asEd = (m, e) => (editionKey(m.editions) === e ? m : Object.assign(Object.create(m), { editions: e === 'base' ? [] : e.split('+') }));
      const all = members.map(m => asEd(m, edOf(m)));
      const main = makeItem(all[members.indexOf(primary)], all, gid);
      items.push(main);
      const byEd = new Map();
      for (const m of all) { const e = editionKey(m.editions); if (!byEd.has(e)) byEd.set(e, []); byEd.get(e).push(m); }
      if (byEd.size > 1) {
        main._parts = [...byEd].map(([e, list]) => {
          const part = makeItem(list[0], list, gid);
          return Object.assign(part, { key: 'g:' + gid + '~' + e, title: main.title, _part: true });
        });
      }
    } else if (allowed([w]).length) items.push(makeItem(w, [w], null));
  }
  return items;
}
// Blacklists: an entry is left out when its source's blacklist names a genre, tag or author that any entry of the
// same work has (what all its sites say); the work stays through the other sites unless they block it too
let blacklistMemo = { ver: null, map: null };
function blacklists() {
  const ver = JSON.stringify(Object.values(db.catalogSources).map(x => x.blacklist || null));
  if (blacklistMemo.ver === ver) return blacklistMemo.map;
  const map = new Map();
  for (const x of Object.values(db.catalogSources)) {
    const bl = x.blacklist; if (!bl) continue;
    map.set(x.id, { terms: new Set(bl.genres.concat(bl.tags).map(g => terms.keyOf(terms.canonical(g)))), people: new Set(bl.authors.map(personKey).filter(Boolean)) });
  }
  blacklistMemo = { ver, map };
  return map;
}
const hiddenBySource = new Map();
function allowed(members) {
  const bls = blacklists();
  if (!bls.size || !members.some(m => bls.has(m.sourceId))) return members;
  const g = new Set(members.flatMap(m => m.genres || []).map(x => terms.keyOf(terms.canonical(x))));
  const p = new Set(members.flatMap(m => m.authors || []).map(personKey));
  return members.filter(m => {
    const bl = bls.get(m.sourceId);
    const out = bl && ([...bl.terms].some(k => g.has(k)) || [...bl.people].some(k => p.has(k)));
    if (out) hiddenBySource.set(m.sourceId, (hiddenBySource.get(m.sourceId) || 0) + 1);
    return !out;
  });
}
function makeItem(primary, members, groupId) {
  // The title shown: for works merged by hand, the main work's (the title the administrator saw for the one they
  // chose, kept with the merge; merges from before that: the main work's own title, as it was listed alone).
  // Otherwise English first (the main entry's, another source's, or one of the other titles)
  const g = groupId ? db.catalogMerges.groups[groupId] : null;
  const chosen = g && !g.auto ? g.title || preferEnglish([primary.title].concat(primary.altTitles || [])) : null;
  const title = chosen || preferEnglish([primary.title].concat(members.map(m => m.title), primary.altTitles || [], ...members.map(m => m.altTitles || []))) || primary.title || '';
  const genres = terms.unify(...members.map(m => (m.genres || []).concat(m.tags || [])));
  return {
    // (every title of every site, for searching: the altTitles shown are cut to 20, MangaDex works have more)
    _titles: [...new Set(members.flatMap(m => [m.title, m.rawTitle].concat(m.altTitles || [], m.rawAltTitles || [])).filter(Boolean))],
    key: groupId ? 'g:' + groupId : primary.key, groupId, primaryKey: primary.key, title, altTitles: [...new Set(members.flatMap(m => [m.title].concat(m.altTitles || [])).filter(t => t && t !== title))].slice(0, 20),
    editions: primary.editions || [], edition: editionKey(primary.editions), editionSet: Boolean(primary.editionSet), titleEdition: editionKey(primary.titleEditions),
    cover: Boolean(members.find(m => m.cover)), coverKey: (members.find(m => m.key === primary.key && m.cover) || members.find(m => m.cover) || primary).key,
    summary: primary.summary || (members.find(m => m.summary) || {}).summary || '', authors: [...new Set(members.flatMap(m => m.authors || []))].slice(0, 12), genres,
    status: primary.status || 'unknown', type: primary.type || (members.find(m => m.type) || {}).type || primary.typeFromTitle || (members.find(m => m.typeFromTitle) || {}).typeFromTitle || null, year: primary.year || null,
    sources: members.map(m => ({ key: m.key, sourceId: m.sourceId, name: (db.catalogSources[m.sourceId] || {}).name || m.sourceId, url: m.url,
      edition: editionKey(m.editions), titleEdition: editionKey(m.titleEditions), editionSet: Boolean(m.editionSet), chapters: m.chapterCount || 0, premium: m.premiumChapters || 0, lastChapter: m.lastChapter || null, partial: Boolean(m.partial) })),
    chapters: Math.max(0, ...members.map(m => m.chapterCount || 0)), lastChapter: members.map(m => m.lastChapter).filter(Boolean).sort((a, b) => parseFloat(b) - parseFloat(a))[0] || null,
    updatedAt: members.map(m => m.lastChapterAt || m.detailAt || m.addedAt || '').sort().pop() || null,
    inLibrary: null, // (applyLibrary)
    _text: null, _members: members
  };
}
const searchable = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
// Punctuation and spacing ignored (line breaks kept: one title per line)
const loose = s => String(s || '').replace(/[^\p{L}\p{N}\n]+/gu, ' ').replace(/ ?\n ?/g, '\n').trim();
// Filters (all optional): q (words in titles/authors), source, lacks (a source that doesn't have it), inLibrary
// (yes|no), genre, merged, type, status, sites ('1' | '2' | '3' = at least 3), updated ('day' | 'week' | 'month':
// a chapter or change within), with/without (genres or tags it must have / must not have, comma separated),
// author (part of an author's name), chapters ('yes': only works with chapters found, 'no': only works without),
// only (these works: their keys, comma separated — a library work's page shows the several catalog works matched with it)
function filtered(q, base = null) {
  let items = base || catalogItems();
  if (q.only) {
    const want = new Set(String(q.only).split(',').map(k => k.trim()).filter(Boolean).slice(0, 200).map(k => (itemByKey(k) || {}).key).filter(Boolean));
    items = items.filter(it => want.has(it.key));
  }
  const term = searchable(q.q);
  // (every title of every site and version, and authors; also with punctuation ignored: "Solo Leveling Ragnarok"
  // finds "Solo Leveling: Ragnarok")
  // (the Search cache's answer when the server asked it: the works whose titles or authors match)
  if (term && q.keys instanceof Set) items = items.filter(it => q.keys.has(it.key));
  else if (term) {
    const lt = loose(term);
    items = items.filter(it => {
      if (!it._text) { it._text = searchable((it._allTitles || [it.title].concat(it._titles || it.altTitles)).concat(it.authors).join('\n')); it._loose = loose(it._text); }
      return it._text.includes(term) || (lt && it._loose.includes(lt));
    });
  }
  if (q.source) items = items.filter(it => (it._allSources || it.sources.map(s => s.sourceId)).includes(q.source));
  // sources=a,b: on any of these sites (the download job editor's "Works from these sites")
  if (q.sources) { const want = new Set(String(q.sources).split(',').filter(Boolean)); if (want.size) items = items.filter(it => (it._allSources || it.sources.map(s => s.sourceId)).some(id => want.has(id))); }
  if (q.inLibrary === 'yes') items = items.filter(it => it.inLibrary); else if (q.inLibrary === 'no') items = items.filter(it => !it.inLibrary);
  if (q.genre) { const k = terms.keyOf(terms.canonical(q.genre)); items = items.filter(it => it.genres.some(g => terms.keyOf(g) === k)); }
  if (q.merged === 'yes') items = items.filter(it => it.groupId);
  if (q.lacks) items = items.filter(it => !(it._allSources || it.sources.map(s => s.sourceId)).includes(q.lacks));
  if (q.type) items = items.filter(it => String(it.type || '').toLowerCase() === String(q.type).toLowerCase());
  if (q.status) items = items.filter(it => (it.status || 'unknown') === q.status);
  if (q.sites) { const n = Number(q.sites) || 1; items = items.filter(it => { const c = (it._allSources || it.sources).length; return n >= 3 ? c >= 3 : c === n; }); }
  if (q.updated) {
    const ms = { day: 86400000, week: 7 * 86400000, month: 31 * 86400000 }[q.updated];
    if (ms) { const since = new Date(Date.now() - ms).toISOString(); items = items.filter(it => it.updatedAt && it.updatedAt >= since); }
  }
  const keysOf = v => String(v || '').split(',').map(x => x.trim()).filter(Boolean).map(x => terms.keyOf(terms.canonical(x)));
  const want = keysOf(q.with), avoid = keysOf(q.without);
  if (want.length || avoid.length) items = items.filter(it => { const have = new Set(it.genres.map(g => terms.keyOf(g))); return want.every(k => have.has(k)) && !avoid.some(k => have.has(k)); });
  if (q.author) { const a = searchable(q.author); items = items.filter(it => it.authors.some(x => searchable(x).includes(a))); }
  if (q.chapters === 'yes') items = items.filter(it => it.chapters > 0); else if (q.chapters === 'no') items = items.filter(it => !it.chapters);
  return items;
}
function sortItems(items, sort) {
  const sorters = {
    title: (a, b) => store.collator.compare(a.title, b.title),
    updated: (a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')),
    chapters: (a, b) => b.chapters - a.chapters,
    sites: (a, b) => (b._allSources || b.sources).length - (a._allSources || a.sources).length || store.collator.compare(a.title, b.title)
  };
  return items.slice().sort(sorters[sort] || sorters.title);
}
// Every work in each order asked for, kept while the works and what the library has are the same (sorting tens of
// thousands of titles is most of a list's time; filtering a sorted list keeps its order)
let sortedMemo = { items: null, lib: null, by: new Map() };
function sortedItems(sort) {
  const items = catalogItems();
  if (sortedMemo.items !== items || sortedMemo.lib !== itemsMemo.lib) sortedMemo = { items, lib: itemsMemo.lib, by: new Map() };
  const k = sort || 'title';
  if (!sortedMemo.by.has(k)) sortedMemo.by.set(k, sortItems(items, sort));
  return sortedMemo.by.get(k);
}
function list(q) {
  const items = filtered(q, sortedItems(q.sort));
  // (up to 1000: "Load more" reading a changed list again as far as it was shown)
  const offset = Math.max(0, Number(q.offset) || 0), limit = Math.min(1000, Math.max(1, Number(q.limit) || 60));
  return { total: items.length, offset, items: items.slice(offset, offset + limit).map(publicItem) };
}
const publicItem = it => { const o = Object.assign({}, it); delete o._parts; delete o._part; delete o._members; delete o._group; delete o._view; delete o._text; delete o._loose; delete o._titles; delete o._allTitles; delete o._allSources; return o; };
const countBy = (items, fn) => { const m = new Map(); for (const it of items) { const v = fn(it); if (v) m.set(v, (m.get(v) || 0) + 1); } return [...m].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count); };
// The filtered list as a file: CSV (one link column per source) or JSON (everything, with each source's latest chapter)
function exportList(q, format) {
  const items = sortItems(filtered(q), q.sort).slice(0, 50000);
  const srcs = Object.values(db.catalogSources);
  if (format === 'json') return JSON.stringify({ exportedAt: new Date().toISOString(), total: items.length, works: items.map(it => {
    const o = publicItem(it); delete o.coverKey; delete o.cover; return o;
  }) }, null, 1);
  const head = ['title', 'alternative titles', 'type', 'status', 'year', 'authors', 'genres', 'chapters', 'latest chapter', 'updated', 'in library', 'sites'].concat(srcs.map(x => x.name));
  const rows = items.map(it => [it.title, it.altTitles.join(' | '), it.type || '', it.status || '', it.year || '', it.authors.join(' | '), it.genres.join(' | '), it.chapters, it.lastChapter || '', it.updatedAt || '',
    it.inLibrary ? it.inLibrary.title || 'yes' : '', it.sources.length].concat(srcs.map(x => (it.sources.find(y => y.sourceId === x.id) || {}).url || '')));
  return csv([head].concat(rows));
}
const csv = rows => '\ufeff' + rows.map(r => r.map(v => { const t = String(v == null ? '' : v); return /[",\r\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; }).join(',')).join('\r\n') + '\r\n';
// One work's combined chapter list as a file: CSV (one link column per source) or JSON
function exportChapters(key, format) {
  const d = detail(key);
  if (format === 'json') return JSON.stringify({ title: d.title, key: d.key, sources: d.sources.map(x => ({ name: x.name, url: x.url, chapters: x.chapterList.length })), chapters: d.allChapters }, null, 1);
  const names = d.sources.map(x => x.name);
  return csv([['number', 'title', 'date', 'premium'].concat(names)].concat(d.allChapters.slice().reverse().map(c => [c.n == null ? '' : c.n, c.t || '', c.d || '', c.pr ? 'yes' : '']
    .concat(names.map(n => ((c.links || []).find(l => l.name === n) || {}).u || '')))));
}
function facets() {
  const items = catalogItems();
  const genres = new Map();
  for (const it of items) for (const g of it.genres) genres.set(g, (genres.get(g) || 0) + 1);
  return {
    total: items.length, inLibrary: items.filter(it => it.inLibrary).length,
    sources: Object.values(db.catalogSources).map(s => ({ id: s.id, name: s.name, works: sourceWorks(s.id).length })),
    genres: [...genres].map(([name, count]) => ({ name, count })).sort((a, b) => store.collator.compare(a.name, b.name)).slice(0, 200),
    types: countBy(items, it => it.type), statuses: countBy(items, it => it.status || 'unknown')
  };
}
// One work in full: every source's metadata and chapters; for a work the library has, which chapters it lacks
// The catalog's works for the Search cache's catalog index: every title of every site and version, and authors
function searchDocs() {
  return catalogItems().map(it => ({ id: it.key, title: it.title, sort: it.title,
    text: (it._allTitles || [it.title].concat(it._titles || it.altTitles)).concat(it.authors).join('\n') }));
}
// The catalog entry (one version of a work; merged sites once) a key is: its own key or one of its sites' entries
function itemByKey(key) { catalogItems(); return itemsMemo.byKey.get(String(key || '')) || null; }
// The work as the list shows it (its main version) for a work's or source's key; null when not listed
function listedItem(key) {
  const items = catalogItems();
  const u = itemsMemo.byKey.get(String(key || ''));
  if (!u) return null;
  const it = items.find(x => x === u || (x.versions || []).some(v => v.key === u.key));
  return it ? publicItem(it) : null;
}
function detail(key) {
  catalogItems();
  const it = itemsMemo.byKey.get(key);
  if (!it) throw err(404, 'notFound');
  // (a work whose versions' sites are spread over several entries: this version's sites)
  const view = it._view || it;
  const sources = view.sources.map(s => {
    const w = workByKey(s.key) || {};
    const ch = chaptersOf(s.key);
    // (names cleaned again as shown: chapters crawled before the cleaning rules improved get them too)
    const chapters = (ch.chapters || []).map(c => { const std = chapterTitle(c.raw || c.t, c.n); return Object.assign({}, c, { t: std.name, n: std.n != null ? std.n : c.n }); })
      .sort((a, b) => (parseFloat(b.n) || 0) - (parseFloat(a.n) || 0));
    return Object.assign({}, s, { title: w.title, altTitles: w.altTitles || [], summary: w.summary || '', authors: w.authors || [], genres: w.genres || [], status: w.status || 'unknown',
      error: w.error || null, detailAt: w.detailAt || null, chapterList: chapters, partial: Boolean(ch.partial) });
  });
  let missing = null;
  if (it.inLibrary && db.series[it.inLibrary.seriesId]) {
    const have = new Set(store.booksOf(it.inLibrary.seriesId).map(b => String(parseFloat(store.bookMeta(b).number))).filter(x => x !== 'NaN'));
    const nums = new Map();
    // (a chapter premium on one site and free on another: the free one)
    for (const s of sources) for (const c of s.chapterList) { const n = parseFloat(c.n); if (Number.isFinite(n) && !have.has(String(n)) && (!nums.has(String(n)) || (nums.get(String(n)).pr && !c.pr))) nums.set(String(n), { n: c.n, t: c.t, u: c.u, source: s.name, pr: Boolean(c.pr) }); }
    missing = { have: have.size, chapters: [...nums.values()].sort((a, b) => parseFloat(a.n) - parseFloat(b.n)) };
  }
  return Object.assign(publicItem(it), { chapters: view.chapters, lastChapter: view.lastChapter, sources, missing, allChapters: unifiedChapters(sources) });
}
// Every chapter on any of the work's sources, once per number (or name, without one), with each source's link:
// [{ n, t, d, pr (premium on every source that has it), links: [{ name, sourceId, u, pr }] }], newest first
const GENERIC_CH_TITLE = { test: s => require('../naming').isLabel(s) }; // ("Oneshot", "New"… a site's label)
function unifiedChapters(sources) {
  const byN = new Map();
  for (const s of sources) for (const c of s.chapterList) {
    const num = parseFloat(c.n);
    const k = Number.isFinite(num) ? 'n' + num : 't' + String(c.t || c.id).toLowerCase();
    let e = byN.get(k);
    if (!e) byN.set(k, (e = { n: c.n != null ? String(Number.isFinite(num) ? num : c.n) : null, t: c.t || '', d: c.d || '', pr: true, links: [], sort: Number.isFinite(num) ? num : -1 }));
    // (a real name over a site's label: "Oneshot", "New" on one site, the chapter's name on another)
    if (c.t && (!e.t || (GENERIC_CH_TITLE.test(e.t) && !GENERIC_CH_TITLE.test(c.t)))) e.t = c.t;
    if (c.d && (!e.d || c.d < e.d)) e.d = c.d;
    if (!c.pr) e.pr = false;
    if (!e.links.some(l => l.sourceId === s.sourceId && l.u === c.u)) e.links.push({ name: s.name, sourceId: s.sourceId, u: c.u || null, pr: Boolean(c.pr), l: c.l || null });
  }
  return [...byN.values()].sort((a, b) => b.sort - a.sort).map(e => { delete e.sort; return e; });
}

/* ---------------- merging the same work found on several sites ---------------- */
// chapters: 'yes' leaves out the works without chapters (a suggestion needs two that have some), 'no' shows only
// the suggestions with a work without chapters
// (a site whose chapters aren't read, MangaDex or one with chapters turned off: its works' chapters say nothing,
// they count as having them)
const chaptersRead = w => { const s = db.catalogSources[w.sourceId]; return Boolean(s && s.type !== 'mangadex' && s.includeChapters !== false); };
const hasChapters = w => !chaptersRead(w) || (w.chapterCount || 0) > 0;
// How sure it is that two works are the same one, 1–99 (%): the strongest tie between them (the same site entry;
// the same main title; one's main title among the other's titles; titles in common; titles a letter or two apart),
// then raised by an author in common or the same year, and lowered by different authors, kinds or years
// Covers that look the same: the fingerprints a crawl worked out (imagehash.js) at most COVER_NEAR bits apart.
// Found through 6 bands of their bits (two fingerprints up to 5 bits apart always share one band exactly; most up
// to 8 do), only works of the same version. Not matches: a fingerprint 3+ works of one site share (that site's
// "no cover" picture), and a cover like more than 10 others (a generic picture)
const COVER_NEAR = 8;
const BANDS = [0, 11, 22, 33, 44, 54, 64];
let coverMemo = { ver: null, near: new Map() };
const pop32 = n => { n -= (n >>> 1) & 0x55555555; n = (n & 0x33333333) + ((n >>> 2) & 0x33333333); return (((n + (n >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24; };
function coverMatches(works) {
  // (worked out again only when the works themselves changed: a source's file read again, sources added or removed)
  const ver = worksVersion() + ':' + works.length;
  if (coverMemo.ver === ver) return coverMemo.near;
  const fresh = works.filter(w => w.coverHash && w.coverHashOf === w.cover && /^[0-9a-f]{16}$/.test(w.coverHash));
  const perSite = new Map();
  for (const w of fresh) { const k = w.sourceId + ' ' + w.coverHash; perSite.set(k, (perSite.get(k) || 0) + 1); }
  const usable = fresh.filter(w => perSite.get(w.sourceId + ' ' + w.coverHash) < 3);
  const buckets = new Map();
  // (each fingerprint as two numbers once, by index: comparing two is then a couple of bit counts)
  const hi = new Uint32Array(usable.length), lo = new Uint32Array(usable.length);
  usable.forEach((w, n) => {
    const h = hi[n] = parseInt(w.coverHash.slice(0, 8), 16) >>> 0, l = lo[n] = parseInt(w.coverHash.slice(8), 16) >>> 0;
    const b = h.toString(2).padStart(32, '0') + l.toString(2).padStart(32, '0');
    const ed = editionKey(w.editions);
    for (let i = 0; i < 6; i++) { const k = i + ':' + ed + ':' + b.slice(BANDS[i], BANDS[i + 1]); let list = buckets.get(k); if (!list) buckets.set(k, list = []); list.push(n); }
  });
  const near = new Map();
  const link = (a, b) => { if (!near.has(a.key)) near.set(a.key, new Set()); near.get(a.key).add(b.key); };
  for (const list of buckets.values()) {
    if (list.length < 2 || list.length > 400) continue;
    for (let i = 0; i < list.length; i++) {
      const x = list[i], ah = hi[x], al = lo[x];
      for (let j = i + 1; j < list.length; j++) {
        const y = list[j];
        if (pop32((ah ^ hi[y]) >>> 0) + pop32((al ^ lo[y]) >>> 0) <= COVER_NEAR && usable[x].key !== usable[y].key) { link(usable[x], usable[y]); link(usable[y], usable[x]); }
      }
    }
  }
  for (const [k, set] of near) if (set.size > 10) { near.delete(k); for (const o of set) { const s = near.get(o); if (s) s.delete(k); } }
  for (const [k, set] of near) if (!set.size) near.delete(k);
  coverMemo = { ver, near };
  return near;
}
const coverNear = (a, b) => { const s = coverMemo.near.get(a.key); return Boolean(s && s.has(b.key)); };
// What a site's work is compared by (each title's keys, its name key, site ids, people): worked out once per work
// read, not again for every pair it's in
const pairKeys = new WeakMap();
function pairKeysOf(w) {
  let k = pairKeys.get(w);
  if (!k) {
    const titles = [w.title].concat(w.altTitles || []).map(t => [t, names.matchKeys(t).filter(x => x.length > 2)]);
    k = { titles, main: new Set(titles[0][1]), alt: new Set(titles.slice(1).flatMap(t => t[1])), name: names.nameKey(w.title), ids: siteIds(w),
      people: new Set((w.authors || []).map(personKey).filter(Boolean)) };
    pairKeys.set(w, k);
  }
  return k;
}
function pairCertainty(a, b) {
  const ka = pairKeysOf(a), kb = pairKeysOf(b);
  if (ka.ids.some(id => kb.ids.includes(id))) return 99;
  const some = (set, other) => { for (const k of set) if (other.has(k)) return true; return false; };
  let s = some(ka.main, kb.main) ? 80 : some(ka.main, kb.alt) || some(kb.main, ka.alt) ? 72 : some(ka.alt, kb.alt) ? 60
    : names.nearNames(ka.name, kb.name) ? 55 : 35;
  // (the same cover: as strong as a title in common; with a title tie too, stronger)
  if (coverNear(a, b)) s = Math.max(s, 70) + (s >= 55 ? 10 : 0);
  if (ka.people.size && kb.people.size) s += some(kb.people, ka.people) ? 15 : -15;
  if (a.type && b.type && a.type !== b.type) s -= 25;
  if (a.year && b.year) s += Math.abs(a.year - b.year) <= 1 ? 5 : -15;
  return Math.max(1, Math.min(98, s));
}
// A suggestion's certainty: its weakest work (the best tie each work has to another one, the lowest of those)
function groupCertainty(members) {
  return Math.min(...members.map((m, i) => Math.max(...members.map((o, j) => (i === j ? 0 : pairCertainty(m, o))))));
}
const SIZE_FILTER = { '2': n => n === 2, '3': n => n === 3, '4': n => n >= 4 };
// certainty: the lowest certainty shown (%); works: '2', '3' or '4' (4 or more) works in the suggestion
// The works that may be the same, worked out from the works alone (titles, links, near names, covers): kept until
// the works change (worksVersion), so merging, dismissing or filtering only does the quick part below.
// → { ver, groups: [{ root, all: [works], why }], sure: Map(members' keys → certainty) }
let suggestMemo = { ver: null };
function suggestionGroups() {
  const works = allWorks();
  const ver = worksVersion() + ':' + works.length;
  if (suggestMemo.ver === ver) return suggestMemo;
  const parent = new Map(works.map(w => [w.key, w.key]));
  const find = k => { while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); } return k; };
  const why = new Map();
  const keys = new Map();
  const add = (reason, key, wkey, detail) => { const k = reason + '\0' + key; if (!keys.has(k)) keys.set(k, { keys: [], detail }); const e = keys.get(k); if (!e.keys.includes(wkey)) e.keys.push(wkey); };
  for (const w of works) {
    const pk = pairKeysOf(w), ed = editionKey(w.editions);
    for (const id of pk.ids) add('link', id, w.key, { url: w.url });
    for (const [t, ks] of pk.titles) for (const n of ks) add('title', n + '|' + ed, w.key, { title: t });
  }
  // Near-identical main titles (a typo or a letter apart), compared within buckets of the same start or end
  const near = new Map();
  for (const w of works) {
    const k = pairKeysOf(w).name;
    if (k.length < 10) continue;
    for (const b of ['^' + k.slice(0, 5), '$' + k.slice(-5)]) { if (!near.has(b)) near.set(b, []); near.get(b).push([k, w]); }
  }
  for (const list of near.values()) {
    if (list.length < 2 || list.length > 400) continue;
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const [ka, a] = list[i], [kb, b] = list[j];
      if (a.key === b.key || editionKey(a.editions) !== editionKey(b.editions) || !names.nearNames(ka, kb)) continue;
      add('similar', [ka, kb].sort().join('~'), a.key, { title: a.title, other: b.title }); add('similar', [ka, kb].sort().join('~'), b.key, { title: a.title, other: b.title });
    }
  }
  // Covers that look the same (fingerprints from the crawls)
  const workOf = new Map(works.map(w => [w.key, w]));
  for (const [k, set] of coverMatches(works)) for (const o of set) {
    if (k > o) continue;
    const a = workOf.get(k), b = workOf.get(o);
    add('cover', k + '~' + o, k, { title: a.title, other: b.title }); add('cover', k + '~' + o, o, { title: a.title, other: b.title });
  }
  for (const [k, e] of keys) {
    if (e.keys.length < 2 || e.keys.length > 12) continue;
    const reason = k.split('\0')[0];
    for (let i = 1; i < e.keys.length; i++) {
      const ra = find(e.keys[0]), rb = find(e.keys[i]);
      if (ra !== rb) parent.set(rb, ra);
      const r = find(e.keys[0]);
      const rank = x => ({ link: 0, title: 1, cover: 2, similar: 3 })[x];
      if (!why.has(r) || rank(reason) < rank(why.get(r).reason)) why.set(r, { reason, detail: e.detail });
    }
  }
  const byRoot = new Map();
  for (const w of works) { const r = find(w.key); if (!byRoot.has(r)) byRoot.set(r, []); byRoot.get(r).push(w); }
  const groups = [];
  for (const [root, all] of byRoot) if (all.length > 1) groups.push({ root, all, why: why.get(root) || { reason: 'title', detail: {} } });
  suggestMemo = { ver, groups, sure: new Map() };
  return suggestMemo;
}
function mergeSuggestions({ limit = 200, source = null, chapters = null, certainty = null, works: size = null, raw = false } = {}) {
  const base = suggestionGroups();
  const minSure = Math.max(0, Math.min(99, parseInt(certainty, 10) || 0));
  const dismissed = new Set(db.catalogMerges.dismissed || []);
  const apart = apartSet();
  const grouped = new Set(Object.values(db.catalogMerges.groups).flatMap(g => g.keys));
  // (a group's certainty: worked out once per set of works)
  const sureOf = members => { const k = members.map(m => m.key).join(','); if (!base.sure.has(k)) base.sure.set(k, groupCertainty(members)); return base.sure.get(k); };
  const out = [];
  for (const { all, why } of base.groups) {
    if (chapters === 'no' && all.every(hasChapters)) continue;
    const members = chapters === 'yes' ? all.filter(hasChapters) : all;
    // Only works not merged yet, from at least two different entries
    const open = members.filter(m => !grouped.has(m.key));
    if (members.length < 2 || open.length < 1 || members.every(m => grouped.has(m.key))) continue;
    // (the key of the whole suggestion, works hidden by the chapters filter included: "not the same" is for all)
    const key = all.map(m => m.key).sort().join(',');
    if (dismissed.has(key)) continue;
    if (source && !members.some(m => m.sourceId === source)) continue;
    // Works an administrator separated aren't suggested together again
    if (members.every((m, i) => members.every((o, j) => i === j || apart.has(pairKey(m.key, o.key)) || (grouped.has(m.key) && grouped.has(o.key))))) continue;
    if (size && SIZE_FILTER[size] && !SIZE_FILTER[size](members.length)) continue;
    const sure = sureOf(members);
    if (minSure && sure < minSure) continue;
    out.push({ key, certainty: sure, members, why });
  }
  // (most certain first; only the ones shown get their library match and summaries)
  out.sort((a, b) => b.certainty - a.certainty || store.collator.compare(a.members[0].title || '', b.members[0].title || ''));
  if (raw) return out; // (all of them, as found: { key, certainty, members, why })
  const cmp = db.catalogMerges.compared || {};
  const shown = out.slice(0, limit).map(({ key, certainty: sure, members, why }) => {
    const lib = members.map(libraryMatch).find(Boolean);
    // (chapters compared between its works: chapter compare's results)
    const compared = [];
    for (let i = 0; i < members.length; i++) for (let j = i + 1; j < members.length; j++) {
      const c = cmp[pairKey(members[i].key, members[j].key)];
      if (c) compared.push(Object.assign({ a: members[i].key, b: members[j].key }, c));
    }
    return Object.assign({ key, certainty: sure, compared, comparable: members.filter(comparable).length >= 2, primary: members.slice().sort((a, b) => (b.chapterCount || 0) - (a.chapterCount || 0))[0].key,
      inLibrary: lib ? { seriesId: lib.seriesId, title: db.series[lib.seriesId] ? store.seriesMeta(db.series[lib.seriesId]).title : '' } : null,
      works: members.map(m => Object.assign(workSummary(m), { merged: grouped.has(m.key) })) }, why);
  });
  return { total: out.length, works: out.reduce((n, g) => n + g.members.length, 0), groups: shown };
}
// Works an administrator separated ("a|b", keys sorted): never merged again automatically
const pairKey = (a, b) => (a < b ? a + '|' + b : b + '|' + a);
function apartSet() { return new Set(db.catalogMerges.apart || []); }
function keepApart(keys) {
  const s = apartSet();
  for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) s.add(pairKey(keys[i], keys[j]));
  db.catalogMerges.apart = [...s].slice(-20000);
}
// title: the title the administrator saw for the work chosen as the main one (kept as the merged work's title)
function merge(keys, primary, { auto = null, title = null } = {}) {
  keys = [...new Set((keys || []).filter(k => typeof k === 'string'))];
  const all = new Set(allWorks().map(w => w.key));
  if (keys.length < 2 || keys.some(k => !all.has(k))) throw err(400, 'invalid');
  // Joining a work that's already in a group: the groups become one
  const groups = db.catalogMerges.groups;
  const touched = Object.entries(groups).filter(([, g]) => g.keys.some(k => keys.includes(k)));
  const merged = new Set(keys.concat(touched.flatMap(([, g]) => g.keys)));
  for (const [gid] of touched) delete groups[gid];
  const id = 'm' + crypto.randomBytes(5).toString('hex');
  groups[id] = { keys: [...merged], primary: merged.has(primary) ? primary : keys[0], at: new Date().toISOString() };
  if (auto) groups[id].auto = auto; // { reason, detail }: merged without asking
  const shown = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  if (shown && !auto) groups[id].title = shown;
  // Merged by hand: works that were separated before may be merged again
  if (!auto && db.catalogMerges.apart) { const ks = [...merged]; db.catalogMerges.apart = db.catalogMerges.apart.filter(p => { const [a, b] = p.split('|'); return !(ks.includes(a) && ks.includes(b)); }); }
  saveCatalog();
  catalogVersion++;
  return { groupId: id, keys: groups[id].keys };
}
// Several merges made out of one suggestion (it grouped two works or more that are different): each group merged,
// and the groups kept apart from each other (never suggested or merged automatically together again)
function mergePlan(merges) {
  const plan = (Array.isArray(merges) ? merges : []).slice(0, 50).map(x => ({ keys: [...new Set(((x && x.keys) || []).filter(k => typeof k === 'string'))], primary: x && x.primary, title: x && x.title }));
  const all = new Set(allWorks().map(w => w.key)), seen = new Set();
  if (!plan.length) throw err(400, 'invalid');
  for (const x of plan) {
    if (x.keys.length < 2 || x.keys.some(k => !all.has(k) || seen.has(k))) throw err(400, 'invalid'); // (a work in one merge only)
    x.keys.forEach(k => seen.add(k));
  }
  const groups = plan.map(x => merge(x.keys, x.keys.includes(x.primary) ? x.primary : x.keys[0], { title: x.keys.includes(x.primary) ? x.title : null }));
  if (plan.length > 1) {
    const s = apartSet();
    for (let i = 0; i < plan.length; i++) for (let j = i + 1; j < plan.length; j++) for (const a of plan[i].keys) for (const b of plan[j].keys) s.add(pairKey(a, b));
    db.catalogMerges.apart = [...s].slice(-20000);
    saveCatalog();
    catalogVersion++;
  }
  return { groups };
}
// Separating a whole group, or taking one work out of it ("split"); either way they stay apart from then on
function unmerge(groupId) {
  const g = db.catalogMerges.groups[groupId];
  if (!g) throw err(404, 'notFound');
  keepApart(g.keys);
  delete db.catalogMerges.groups[groupId];
  saveCatalog();
  catalogVersion++;
}
function splitOff(groupId, key) {
  const g = db.catalogMerges.groups[groupId];
  if (!g || !g.keys.includes(key)) throw err(404, 'notFound');
  const rest = g.keys.filter(k => k !== key);
  const s = apartSet();
  for (const k of rest) s.add(pairKey(key, k));
  db.catalogMerges.apart = [...s].slice(-20000);
  if (rest.length < 2) delete db.catalogMerges.groups[groupId];
  else { g.keys = rest; if (g.primary === key) { g.primary = rest[0]; delete g.title; } } // (its title went with it)
  saveCatalog();
  catalogVersion++;
  return { groupId: rest.length < 2 ? null : groupId, keys: rest };
}

// Merging without asking, only when it's certain the works are the same:
//   - the same MangaDex id, or
//   - the same main title AND an author or another title in common (and not of different kinds: a novel and
//     its manga share a title and an author), or
//   - the same main title and version on the same site (one site's copies of a work), unless their authors or
//     years differ, or
//   - the same main title and version and the same cover (fingerprints a crawl worked out: coverMatches).
// Works separated by an administrator stay apart; titles shared by more than 6 works are too common to tell.
const personKey = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean).sort().join(' ');
function sameWork(a, b) {
  if (a.type && b.type && a.type !== b.type) return null;
  const authorsA = new Set((a.authors || []).map(personKey).filter(Boolean));
  const author = (b.authors || []).map(personKey).find(k => k && authorsA.has(k));
  if (author) return { reason: 'titleAuthor', detail: { title: a.title, author: (b.authors || []).find(x => personKey(x) === author) } };
  // The same work listed twice by one site (MangaNato has copies at different points: one up to chapter 10, one
  // up to 15): the same main title and version on the same site, without different authors or years
  const key = names.nameKey(a.title);
  if (a.sourceId === b.sourceId && key && key === names.nameKey(b.title) && editionKey(a.editions) === editionKey(b.editions) &&
    !(authorsA.size && (b.authors || []).some(x => personKey(x))) && !(a.year && b.year && Math.abs(a.year - b.year) > 1))
    return { reason: 'sameSite', detail: { title: a.title, source: (db.catalogSources[a.sourceId] || {}).name || a.sourceId } };
  // The same main title and version, and the same cover
  if (coverNear(a, b)) return { reason: 'titleCover', detail: { title: a.title } };
  const mainA = new Set(names.matchKeys(a.title));
  const altA = new Set((a.altTitles || []).flatMap(names.matchKeys).filter(k => k.length > 2 && !mainA.has(k)));
  const alt = (b.altTitles || []).find(t => names.matchKeys(t).some(k => altA.has(k)));
  if (alt) return { reason: 'titleAlt', detail: { title: a.title, alt } };
  return null;
}
// (a task: Processes → Tasks, with the works merged in its log)
function autoMerge() {
  const works = allWorks();
  if (works.length < 2) return 0;
  const task = tasks.start({ kind: 'merge', title: 'Automatic merge of catalog works (certain matches)' });
  try {
    const r = autoMergeOf(works, task);
    task.end('done', `${works.length} works looked at; ${r} merge(s)`);
    return r;
  } catch (e) { task.log('failed:', e.message); task.end('failed', e.message); throw e; }
}
function autoMergeOf(works, task) {
  coverMatches(works); // (for sameWork: covers that look the same)
  const groups = db.catalogMerges.groups;
  const groupOf = new Map();
  for (const [gid, g] of Object.entries(groups)) for (const k of g.keys) groupOf.set(k, gid);
  const apart = apartSet();
  const dismissed = new Set(db.catalogMerges.dismissed || []);
  const membersOf = w => (groupOf.has(w.key) ? groups[groupOf.get(w.key)].keys : [w.key]);
  const byLink = new Map(), byTitle = new Map();
  const push = (m, k, w) => { if (!m.has(k)) m.set(k, []); m.get(k).push(w); };
  for (const w of works) {
    for (const id of siteIds(w)) push(byLink, id, w);
    for (const t of names.matchKeys(w.title)) if (t.length > 2) push(byTitle, t + '|' + editionKey(w.editions), w);
  }
  const pairs = [], seenPair = new Set();
  for (const list of byLink.values()) if (list.length >= 2 && list.length <= 6) for (let i = 1; i < list.length; i++) pairs.push([list[0], list[i], { reason: 'link', detail: { title: list[0].title } }]);
  for (const list of byTitle.values()) {
    if (list.length < 2 || list.length > 6) continue;
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const pk = pairKey(list[i].key, list[j].key); if (list[i].key === list[j].key || seenPair.has(pk)) continue; seenPair.add(pk);
      const why = sameWork(list[i], list[j]); if (why) pairs.push([list[i], list[j], why]);
    }
  }
  let merged = 0;
  for (const [a, b, why] of pairs) {
    if (groupOf.has(a.key) && groupOf.get(a.key) === groupOf.get(b.key)) continue;
    const A = membersOf(a), B = membersOf(b);
    if (A.some(x => B.some(y => apart.has(pairKey(x, y))))) continue;
    if ([...dismissed].some(d => d.includes(a.key) && d.includes(b.key))) continue; // ("not the same" on a suggestion)
    const keys = [...new Set(A.concat(B))];
    const primary = groupOf.has(a.key) ? groups[groupOf.get(a.key)].primary : groupOf.has(b.key) ? groups[groupOf.get(b.key)].primary
      : (b.chapterCount || 0) > (a.chapterCount || 0) ? b.key : a.key;
    const r = merge(keys, primary, { auto: why });
    for (const k of r.keys) groupOf.set(k, r.groupId);
    merged++;
    task.log(`merged "${a.title}": ${r.keys.map(k => (db.catalogSources[(workByKey(k) || {}).sourceId] || {}).name || k).join(', ')} (${why.reason})`);
  }
  if (merged) console.log(`[catalog] ${merged} work(s) merged automatically (certain matches)`);
  return merged;
}
// Merged works (automatically or by hand), for the Merge tab: { groups: [{ id, auto, at, primary, works }] }
// chapters: 'yes' leaves out the groups where no work has chapters, 'no' shows only the groups with a work without
function mergedGroups({ source, chapters = null } = {}) {
  const byKey = new Map(allWorks().map(w => [w.key, w]));
  const out = [];
  for (const [id, g] of Object.entries(db.catalogMerges.groups)) {
    const members = g.keys.map(k => byKey.get(k)).filter(Boolean);
    if (members.length < 2 || (source && !members.some(m => m.sourceId === source))) continue;
    if ((chapters === 'yes' && !members.some(hasChapters)) || (chapters === 'no' && members.every(hasChapters))) continue;
    out.push({ id, auto: g.auto || null, at: g.at || null, primary: g.primary, works: members.map(workSummary) });
  }
  out.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  return { total: out.length, groups: out.slice(0, 300) };
}
// What the Merge tab shows of a work to compare it: its cover, title, other titles, authors, source, chapters
const workSummary = m => ({ key: m.key, title: m.title, altTitles: (m.altTitles || []).slice(0, 4), authors: (m.authors || []).slice(0, 3), type: m.type || null, year: m.year || null,
  source: (db.catalogSources[m.sourceId] || {}).name || m.sourceId, sourceId: m.sourceId, url: m.url, chapters: m.chapterCount || 0, chaptersRead: chaptersRead(m), lastChapter: m.lastChapter || null, cover: Boolean(m.cover) });
// Manual corrections that aren't merges: works kept apart (separated or split off) and suggestions marked "not the
// same" — each can be undone (then they may be suggested, or merged automatically, again)
function corrections() {
  const byKey = new Map(allWorks().map(w => [w.key, w]));
  const sum = k => (byKey.has(k) ? workSummary(byKey.get(k)) : { key: k, title: k, source: (db.catalogSources[k.split(':')[0]] || {}).name || '', gone: true });
  const apart = (db.catalogMerges.apart || []).slice(-500).reverse().map(p => ({ pair: p, works: p.split('|').map(sum) })).filter(x => x.works.some(w => !w.gone));
  const dismissed = (db.catalogMerges.dismissed || []).slice(-500).reverse().map(k => ({ key: k, works: String(k).split(',').map(sum) })).filter(x => x.works.some(w => !w.gone));
  return { apart, dismissed };
}
function undoApart(pair) {
  const before = (db.catalogMerges.apart || []).length;
  db.catalogMerges.apart = (db.catalogMerges.apart || []).filter(p => p !== pair);
  if (db.catalogMerges.apart.length === before) throw err(404, 'notFound');
  saveCatalog(); catalogVersion++;
}
function undoDismiss(key) {
  const before = (db.catalogMerges.dismissed || []).length;
  db.catalogMerges.dismissed = (db.catalogMerges.dismissed || []).filter(k => k !== key);
  if (db.catalogMerges.dismissed.length === before) throw err(404, 'notFound');
  saveCatalog(); catalogVersion++;
}
function dismiss(key) {
  db.catalogMerges.dismissed = [...new Set((db.catalogMerges.dismissed || []).concat(String(key)))].slice(-5000);
  saveCatalog();
}

/* ---------------- comparing a chapter (merge suggestions) ---------------- */
// Asked from the Merge tab, for one suggestion or several: the works whose chapters are read (not MangaDex, not a
// site with chapters turned off) and that have chapters are each compared with the one with the most chapters, on
// one chapter both have (chaptercompare.js: its middle pages, so a site's own cover or end page doesn't count).
// The ones found the same are merged with it (automatically, "same pages in chapter N"); "different" and "unsure"
// are only shown. One suggestion at a time, through the sites' own pace and Access settings; each pair's result
// is remembered (db.catalogMerges.compared) and shown on the suggestion.
// While any is waiting or being compared, it's a task (Processes → Tasks, kind "compare"): its progress, a log
// line per pair compared and per merge, and Stop (the ones waiting are dropped; the pair being compared isn't kept).
const chapterCompare = require('./chaptercompare');
const { createFetcher } = require('./fetcher');
const cmpQueue = [];
const cmpJobs = new Map(); // suggestion key → { state: 'queued'|'running'|'done', merged, results, note, at }
let cmpRunning = null;
const cmpFetchers = new Map();
let cmpTask = null, cmpRun = null, cmpStopping = false;
const comparable = w => chaptersRead(w) && (w.chapterCount || 0) > 0;
const comparedOf = () => (db.catalogMerges.compared || (db.catalogMerges.compared = {}));
const stoppedErr = () => Object.assign(new Error('Stopped'), { code: 'stopped' });
// The suggestions a "compare them all" takes (the Merge tab's filters, every page): two works or more that have
// chapters, and two of those (works merged together count as one) never compared with each other
function uncomparedSuggestions(filters = {}) {
  const cmp = db.catalogMerges.compared || {};
  const unitOf = {};
  for (const [id, g] of Object.entries(db.catalogMerges.groups || {})) for (const k of g.keys || []) unitOf[k] = 'g:' + id;
  return mergeSuggestions(Object.assign({}, filters, { limit: 0, raw: true })).filter(({ members }) => {
    const units = new Map();
    for (const w of members.filter(comparable)) { const u = unitOf[w.key] || w.key; units.set(u, (units.get(u) || []).concat(w.key)); }
    const us = [...units.values()];
    for (let i = 0; i < us.length; i++) for (let j = i + 1; j < us.length; j++) {
      if (!us[i].some(a => us[j].some(b => cmp[pairKey(a, b)]))) return true;
    }
    return false;
  }).map(g => g.key);
}
function compareSuggestions(keys, { all = false, filters = {} } = {}) {
  const list = all ? uncomparedSuggestions(filters) : [...new Set((Array.isArray(keys) ? keys : [keys]).filter(k => typeof k === 'string' && k))].slice(0, 200);
  const added = [];
  for (const key of list) {
    const members = key.split(',').map(k => workByKey(k)).filter(Boolean);
    if (members.length < 2) continue;
    if (cmpRunning === key || cmpQueue.includes(key)) continue;
    cmpQueue.push(key); cmpJobs.set(key, { state: 'queued', at: new Date().toISOString() }); added.push(key);
  }
  // (the last 300 asked for are kept to be shown; the waiting ones always)
  for (const k of [...cmpJobs.keys()]) { if (cmpJobs.size <= 300) break; if (k !== cmpRunning && !cmpQueue.includes(k)) cmpJobs.delete(k); }
  if (added.length) {
    if (!cmpTask) {
      cmpRun = { done: 0, total: 0, pairs: 0, same: 0, different: 0, unsure: 0, merged: 0, current: '' };
      cmpTask = tasks.start({ kind: 'compare', title: 'Comparing a chapter of merge suggestions', cancel: stopCompare,
        progress: () => ({ done: cmpRun.done, total: cmpRun.total, percent: Math.floor(cmpRun.done / Math.max(1, cmpRun.total) * 100), detail: cmpRun.current || null }) });
    }
    cmpRun.total += added.length;
    cmpTask.log(`${added.length} suggestion(s) to compare${all ? ' (all the ones not compared yet)' : ''}: ${added.map(k => suggestionTitle(k)).slice(0, 20).join('; ')}${added.length > 20 ? '; …' : ''}`);
  }
  pumpCompare();
  return { queued: added.length, waiting: cmpQueue.length, running: cmpRunning, taskId: cmpTask ? cmpTask.id : null };
}
const suggestionTitle = key => { const w = workByKey(String(key).split(',')[0]); return w ? `"${w.title}"` : key; };
function compareStatus() {
  return { running: cmpRunning, waiting: cmpQueue.length, jobs: Object.fromEntries(cmpJobs), taskId: cmpTask ? cmpTask.id : null };
}
// Stop (from the task): the waiting ones dropped (back to not compared), the one being compared ends at its next request
function stopCompare() {
  if (!cmpTask) return false;
  cmpStopping = true;
  for (const k of cmpQueue.splice(0)) cmpJobs.delete(k);
  for (const f of cmpFetchers.values()) f.stop();
  if (!cmpRunning) endCompareTask();
  return true;
}
function endCompareTask() {
  if (!cmpTask) return;
  const r = cmpRun;
  cmpTask.end(cmpStopping ? 'stopped' : 'done', `${r.done} of ${r.total} suggestion(s) compared (${r.pairs} pair(s): ${r.same} the same, ${r.different} different, ${r.unsure} not sure); ${r.merged} work(s) merged`);
  cmpTask = null; cmpRun = null; cmpStopping = false;
}
const cmpGet = id => {
  if (!cmpFetchers.has(id)) {
    const s = db.catalogSources[id] || {};
    const adapter = ADAPTERS[s.type] || { defaults: {} };
    // (as a download does: the source's pause and parallel requests)
    cmpFetchers.set(id, createFetcher({ gapMs: Math.max(250, Number(s.gapMs) || adapter.defaults.gapMs || 1000), parallel: Math.max(1, Math.min(4, Number(s.concurrency) || 2)), allowLocal: ALLOW_LOCAL,
      access: Object.assign({ mode: 'auto', home: s.siteUrl || s.baseUrl || '' }, s.access || {}) }));
  }
  return cmpFetchers.get(id).get;
};
function pumpCompare() {
  if (cmpRunning || !cmpQueue.length) return;
  const key = cmpQueue.shift();
  cmpRunning = key;
  cmpJobs.set(key, { state: 'running', at: new Date().toISOString() });
  if (cmpRun) cmpRun.current = suggestionTitle(key);
  compareOne(key).then(r => {
    cmpJobs.set(key, Object.assign({ state: 'done', at: new Date().toISOString() }, r));
    if (cmpRun) { cmpRun.done++; cmpRun.merged += r.merged ? r.merged.length : 0; }
  }, e => {
    // (stopped: back to not compared)
    if (e.code === 'stopped') { cmpJobs.delete(key); return; }
    console.error('[catalog] comparing a chapter:', e.message);
    if (cmpTask) cmpTask.log(`${suggestionTitle(key)}: failed: ${e.message}`);
    cmpJobs.set(key, { state: 'done', note: 'failed', error: e.message, results: [], at: new Date().toISOString() });
    if (cmpRun) cmpRun.done++;
  }).finally(() => {
    cmpRunning = null;
    if (cmpRun) cmpRun.current = '';
    if (cmpQueue.length && !cmpStopping) return pumpCompare();
    for (const f of cmpFetchers.values()) f.stop();
    cmpFetchers.clear();
    endCompareTask();
  });
}
async function compareOne(key) {
  const members = key.split(',').map(k => workByKey(k)).filter(Boolean);
  const cands = members.filter(comparable);
  const log = (...a) => { if (cmpTask) cmpTask.log(...a); };
  if (cands.length < 2) { log(`${suggestionTitle(key)}: fewer than two of its works have chapters to compare`); return { results: [], note: 'noChapters' }; }
  const srcOf = w => Object.assign({ id: w.sourceId }, db.catalogSources[w.sourceId]);
  const results = [], clusters = [];
  // The one with the most chapters compared with each of the others; the ones not the same as it, among themselves
  // the same way (a suggestion of three where one is another work still merges the other two); 10 pairs at most
  let rest = cands.slice().sort((a, b) => (b.chapterCount || 0) - (a.chapterCount || 0)), pairs = 0;
  while (rest.length >= 2 && pairs < 10) {
    const ref = rest[0], same = [ref], left = [];
    for (const m of rest.slice(1)) {
      if (pairs >= 10) { left.push(m); continue; }
      pairs++;
      if (cmpStopping) throw stoppedErr();
      const r = await chapterCompare.compareWorks({ chaptersA: chaptersOf(ref.key).chapters, chaptersB: chaptersOf(m.key).chapters, sourceA: srcOf(ref), sourceB: srcOf(m), getFor: cmpGet, allowLocal: ALLOW_LOCAL });
      // (stopped while comparing: its requests failed, so what it found isn't kept)
      if (cmpStopping) throw stoppedErr();
      results.push(Object.assign({ a: ref.key, b: m.key }, r));
      comparedOf()[pairKey(ref.key, m.key)] = { r: r.result, n: r.n != null ? r.n : null, matched: r.matched || 0, of: r.of || 0, note: r.note || null, at: new Date().toISOString() };
      if (cmpRun) { cmpRun.pairs++; cmpRun[r.result === 'same' ? 'same' : r.result === 'different' ? 'different' : 'unsure']++; }
      const line = `"${ref.title}" (${srcOf(ref).name}) and "${m.title}" (${srcOf(m).name}): ${r.result === 'same' ? 'the same' : r.result === 'different' ? 'different' : 'not sure'}` +
        (r.n != null ? `, chapter ${r.n}: ${r.matched} of ${r.of} pages found${r.shift ? ` (shifted by ${r.shift})` : ''}` : '') + (r.note ? ` (${r.note})` : '');
      console.log('[catalog] chapter compared: ' + line);
      log(line);
      if (r.result === 'same') same.push(m); else left.push(m);
    }
    if (same.length >= 2) clusters.push({ keys: same.map(w => w.key), n: results.find(r => r.a === ref.key && r.result === 'same').n, title: ref.title });
    rest = left;
  }
  // (at most 5000 pairs remembered)
  const c = comparedOf(), ks = Object.keys(c);
  if (ks.length > 5000) for (const k of ks.sort((x, y) => String(c[x].at).localeCompare(String(c[y].at))).slice(0, ks.length - 5000)) delete c[k];
  // The ones found the same: merged (not works an administrator separated: those stay apart)
  const apart = apartSet();
  const merged = [];
  for (const c of clusters) {
    const keys = c.keys.filter((k, i) => i === 0 || !apart.has(pairKey(c.keys[0], k)));
    if (keys.length < 2) continue;
    const g = Object.values(db.catalogMerges.groups).find(x => x.keys.some(k => keys.includes(k)));
    if (g && keys.every(k => g.keys.includes(k))) { log(`"${c.title}": the same ones are merged already`); continue; }
    const done = merge(keys, g ? g.primary : keys[0], { auto: { reason: 'chapter', detail: { title: c.title, chapter: c.n } } }).keys;
    merged.push(...done);
    log(`merged: "${c.title}" on ${keys.map(k => (db.catalogSources[(workByKey(k) || {}).sourceId] || {}).name || k).join(', ')} (same pages in chapter ${c.n})`);
  }  if (!merged.length) { saveCatalog(); catalogVersion++; }
  return { results, merged: merged.length ? [...new Set(merged)] : null };
}

/* ---------------- covers: the catalog thumbnails cache ---------------- */
const thumbs = cacheService('catthumbs', { label: 'Catalog thumbnails' });
const thumbCfg = () => { const c = require('../../config').get(); return { memMb: c.catalogThumbMemMb, diskMb: c.catalogThumbDiskMb, perMin: c.catalogThumbsPerMin }; };
// The page a work's cover is shown on (its own page; the referer image servers expect from a browser)
const coverReferer = w => (w && w.url) || (db.catalogSources[w && w.sourceId] || {}).baseUrl || '';
// A work's cover; when its site won't give it, the cover of another work merged with it (the same work elsewhere)
async function cover(key) {
  const w = workByKey(key);
  if (!w) throw err(404, 'noCover');
  const tries = [w].concat(mergedWith(key).map(workByKey).filter(o => o && o.key !== w.key));
  let last = err(404, 'noCover');
  for (const x of tries) {
    if (!x.cover) continue;
    try { return await cachedImage(x.cover, coverReferer(x), { keep: true }); } catch (e) { last = e; }
  }
  throw last;
}
// Where a work's cover comes from (download jobs save it into the work's folder: the run fetches it itself, politely,
// unless it's kept on disk already): [{ url, referer, sourceId }] — its own site's first, then the sites merged with it
function coverSources(key) {
  const w = workByKey(String(key || ''));
  if (!w) return [];
  return [w].concat(mergedWith(w.key).map(workByKey).filter(o => o && o.key !== w.key))
    .filter(x => x.cover && publicUrl(x.cover, ALLOW_LOCAL)).map(x => ({ url: x.cover, referer: coverReferer(x), sourceId: x.sourceId }));
}
const mergedWith = key => { const g = Object.values(db.catalogMerges.groups || {}).find(x => (x.keys || []).includes(key)); return g ? g.keys.slice() : []; };
// A source's icon: the site's own (found by Detect, else its /favicon.ico)
async function sourceIcon(id) {
  const s = db.catalogSources[id];
  if (!s) throw err(404, 'notFound');
  const site = s.type === 'mangadex' ? 'https://mangadex.org' : new URL(s.baseUrl).origin;
  if (!s.iconUrl) {
    // Not known yet: the icon the site's home page declares (often not at /favicon.ico), remembered
    s.iconUrl = await declaredIcon(s.type === 'webtoons' ? site + '/en/' : site + '/').catch(() => null) || site + '/favicon.ico';
    saveCatalog();
  }
  return cachedImage(s.iconUrl, site);
}
async function declaredIcon(page) {
  let url = page;
  for (let hop = 0; hop < 4; hop++) {
    if (!publicUrl(url, ALLOW_LOCAL)) return null;
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html' }, redirect: 'manual', signal: AbortSignal.timeout(10000) });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { url = new URL(res.headers.get('location'), url).href; continue; }
    if (!res.ok) return null;
    const html = (await res.text()).slice(0, 200000);
    const m = /<link[^>]+rel=["'](?:shortcut )?icon["'][^>]*>/i.exec(html) || /<link[^>]+rel=["']apple-touch-icon["'][^>]*>/i.exec(html);
    const href = m && /href=["']([^"']+)["']/i.exec(m[0]);
    return href ? new URL(href[1].replace(/&amp;/g, '&'), url).href : null;
  }
  return null;
}
// Covers and icons come from the catalog thumbnails cache (a process of its own: memory, then disk, then the site).
// keep: a work's cover, saved for good (data/catalog-covers/: not fetched again, kept through clean crawls; deleted
// with its source)
async function cachedImage(imageUrl, referer, { keep = false } = {}) {
  if (!publicUrl(imageUrl, ALLOW_LOCAL)) throw err(404, 'noCover');
  const r = await thumbs.call('image', { url: imageUrl, referer: referer || '', keep, cfg: thumbCfg() });
  return { buf: r.buf, type: r.type, etag: r.etag };
}
// Covers of these sources' works fetched ahead by the thumbnails cache (the ones it doesn't have; at the pace set
// in Server settings, one at a time per site; nothing when that's 0)
function warmCovers(ids) {
  const cfg = thumbCfg();
  if (!(cfg.perMin > 0)) return 0;
  const items = [];
  for (const id of ids) {
    const s = db.catalogSources[id];
    if (!s || s.enabled === false) continue;
    let list; try { list = sourceWorks(id); } catch { continue; }
    for (const w of list) if (w.cover && publicUrl(w.cover, ALLOW_LOCAL)) items.push({ url: w.cover, referer: coverReferer(Object.assign({ sourceId: id }, w)), keep: true });
  }
  if (items.length) thumbs.call('warm', { items, cfg }).catch(e => console.error('[catalog] reading covers ahead:', e.message));
  return items.length;
}
// (Stop on its task: the covers still waiting dropped)
function stopWarmCovers() { if (thumbs.info().pid) thumbs.call('stopWarm').catch(() => {}); }

function info() {
  const crawls = runningCrawls().map(id => Object.assign({ name: db.catalogSources[id].name }, sourceJob(id)));
  return { pid: proc.pid, helper: proc.pid ? { pid: proc.pid, startedAt: proc.startedAt || null, stats: proc.stats || null, busy: proc.pending.size > 0 } : null, crawls, running: crawls[0] || null, queued: queue.length, maxCrawls: maxCrawls(), concurrency: Number(require('../../config').get().catalogConcurrency) || 3, sources: Object.keys(db.catalogSources).length };
}
function types() { return TYPES.map(t => ({ type: t, label: ADAPTERS[t].label, defaults: ADAPTERS[t].defaults })); }

// More crawls allowed at once: start the waiting ones now
require('../../config').onChange(changed => {
  if (changed.includes('catalogCrawls')) pumpCrawls();
  // (the thumbnails cache's sizes and pace: told now if it's open; reading ahead switched on: started)
  if (changed.some(k => /^catalogThumb/.test(k)) && thumbs.info().pid) thumbs.call('configure', { cfg: thumbCfg() }).catch(() => {});
  if (changed.includes('catalogThumbsPerMin') && thumbCfg().perMin > 0) warmCovers(Object.keys(db.catalogSources));
  if (changed.includes('catalogThumbsPerMin') && !(thumbCfg().perMin > 0) && thumbs.info().pid) thumbs.call('stopWarm').catch(() => {});
});

module.exports = { corrections, undoApart, undoDismiss, templates, findTemplate, siteTemplates, saveSiteTemplate, removeSiteTemplate, exportSiteTemplate, clearCatalog, exportList, exportChapters, titleCleanup, setTitleCleanup, setEdition,siteFiles, readSiteFile, previewPage, listSources, createSource, updateSource, removeSource, crawl, stopCrawl, testSource, detectSource, sourceIcon, startSchedule, checkSchedule,
  list, facets, detail, dataVersion, warmCovers, stopWarmCovers, items: catalogItems, itemByKey, listedItem,searchDocs, mergeSuggestions, merge, mergePlan, unmerge, splitOff, autoMerge, mergedGroups, dismiss, compareSuggestions, compareStatus, cover, coverSources, info, types, jobs, libraryMatch, entriesMatchedTo, libraryMatches, setLibraryMatch, clearLibraryMatch, worksForSeries, metadataOf, metadataSearch, unmatchLibrary, unmatchedOf, pumpCrawls, changed };
