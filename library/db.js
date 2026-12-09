// Library database: libraries, series, books, collections, read lists and per-user reading progress.
// Stored as JSON in the data folder; writes are batched (debounced) and flushed on exit.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const terms = require('./metadata/terms'); // one name per genre/tag (no other dependencies)

const DATA_DIR = path.resolve(process.env.THOTH_DATA_DIR || path.join(__dirname, '..', 'data'));
const LIB_FILE = 'library.json';
const PROGRESS_FILE = 'progress.json';

function load(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw new Error(`Can't read ${path.join(DATA_DIR, file)}: ${e.message}`);
  }
}
function saveNow(file, data) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const target = path.join(DATA_DIR, file);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, target);
}

const db = Object.assign(
  // metadataSources: folder sources created by admins (library/metadata/local.js)
  { libraries: {}, series: {}, books: {}, collections: {}, readlists: {}, settings: {}, metadataSources: {} },
  load(LIB_FILE, {})
);
db.settings = Object.assign({ scanIntervalMinutes: 60 }, db.settings);
const progress = load(PROGRESS_FILE, {}); // { userKey: { bookId: { page, completed, updatedAt } } }

// Batch writes: the first change schedules a save 300 ms later and later changes ride along with it.
// (Not reset on every change, so a busy server can't postpone saving forever.)
const timers = {};
// THOTH_DB_READONLY=1: a helper process that only reads the data (a download run planning its chapters) never
// writes it — the server is the only writer
const READONLY = process.env.THOTH_DB_READONLY === '1';
function scheduleSave(which) {
  if (READONLY) return;
  if (!timers[which]) timers[which] = setTimeout(() => flush(which), 300);
}
function flush(which) {
  clearTimeout(timers[which]);
  delete timers[which];
  if (which === 'library') saveNow(LIB_FILE, db);
  else saveNow(PROGRESS_FILE, progress);
}
function flushAll() {
  if (READONLY) return;
  for (const w of Object.keys(timers)) { try { flush(w); } catch (e) { console.error('[library] save failed:', e.message); } }
}
process.on('exit', flushAll);

// Generation of the data: every save and reindex bumps it, so memoized values (seriesMeta, bookMeta, the
// user-independent part of seriesView) are worked out again after any change. With tens of thousands of
// works, listing them then costs a lookup per work instead of merging every source again.
// version: bumped by every change (lists and counts built from many works are rebuilt from the memoized parts).
// A change to one work can say so (saveLibrary({ series })): only that work's memoized values are redone.
let gen = 0, version = 0;
const seriesMemo = new WeakMap(), bookMemo = new WeakMap(), viewMemo = new WeakMap(), viewMemoAdmin = new WeakMap();
const seriesVersion = new WeakMap();
const touch = () => { gen++; version++; };
const saveLibrary = (scope) => {
  // { quiet: true }: saved without a new version (only something no view shows changed: a scan's report)
  if (scope && scope.quiet) return scheduleSave('library');
  if (scope && scope.series) for (const s of [].concat(scope.series)) seriesVersion.set(s, (seriesVersion.get(s) || 0) + 1);
  else gen++;
  version++;
  scheduleSave('library');
};
// memo(obj, deps) → cached value while the generation and the objects it was built from are the same
function memoGet(map, key, deps) {
  const c = map.get(key);
  if (!c || c.gen !== gen || c.deps.length !== deps.length) return undefined;
  for (let i = 0; i < deps.length; i++) if (c.deps[i] !== deps[i]) return undefined;
  return c.v;
}
function memoSet(map, key, deps, v) { map.set(key, { gen, deps, v }); return v; }
// A fingerprint of the data as it is now (the library, reading progress, settings and users): cached answers
// saved to disk (cache snapshots) are only taken back while it's the same — the generation counters above start
// again at 0 with every server start, so they can't tell.
function dataSig() {
  const h = crypto.createHash('sha1');
  h.update(JSON.stringify(db)); h.update('\0'); h.update(JSON.stringify(progress));
  for (const f of ['config.json', 'users.json']) { h.update('\0'); try { h.update(fs.readFileSync(path.join(DATA_DIR, f))); } catch { /* none yet */ } }
  return h.digest('hex');
}
// Reading progress has its own version (cached responses that show progress depend on it): one per user (what someone
// reads changes only their own pages: the others' cached answers stay), and one for all (renames moving everyone's)
let progressVer = 0;
const progressVers = new Map(); // user key → version
const saveProgress = (who) => { if (who) progressVers.set(who, (progressVers.get(who) || 0) + 1); else progressVer++; scheduleSave('progress'); };
const progressVersionOf = user => progressVer + '.' + (progressVers.get(user.username.toLowerCase()) || 0);
const userProgressVersions = () => Object.fromEntries(progressVers); // (user key → version)

/* ---------------- indexes ---------------- */
// Defined before the first reindex() below: sorting books with equal numbers falls back to comparing names
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
let booksBySeries = new Map();
function reindex() {
  gen++; version++;
  booksBySeries = new Map();
  for (const b of Object.values(db.books)) {
    if (!booksBySeries.has(b.seriesId)) booksBySeries.set(b.seriesId, []);
    booksBySeries.get(b.seriesId).push(b);
  }
  for (const list of booksBySeries.values()) list.sort(compareBooks);
}
reindex();

function compareBooks(a, b) {
  const na = bookMeta(a).numberSort, nb = bookMeta(b).numberSort;
  if (na !== nb) return na - nb;
  return collator.compare(a.fileName, b.fileName);
}

const newId = () => crypto.randomBytes(8).toString('hex');
const stableId = (...parts) => crypto.createHash('sha1').update(parts.join('\0')).digest('hex').slice(0, 16);

/* ---------------- versions of a work ----------------
 * "One Piece", "One Piece (Colored)", "One Piece [Raw]", "One Piece (Uncensored)", "One Piece (Animated)"
 * are versions of the work "One Piece": Regular (stored as 'base'), Colored, Raw, Uncensored, Animated.
 * Each version is its own series (own folder, books and progress); the browser shows them as one work
 * with a tab per version. Grouping uses the folder/file name, so it works even when ComicInfo.xml names
 * the versions differently, and across libraries.
 */
const EDITIONS = ['base', 'colored', 'raw', 'uncensored', 'animated'];
// "Work (Colored)" → { title: 'Work', edition: 'colored' }; no recognized suffix → edition null.
// The same markers as the external catalog (library/titles.js): "[AI ANIMATION]", "[AI CC]", "[MOTION]" → animated,
// "(Full Colored)" → colored, "(Uncen)" → uncensored; several ("(Raw) (Uncensored)") → the main one
// (animated > colored > uncensored > raw). Folder names keep everything else (only bracketed markers count here).
const { parseTitle } = require('./titles');
function splitEdition(name) {
  const p = parseTitle(name, { bare: false, noise: false });
  if (p.edition || p.title !== String(name || '').replace(/\s+/g, ' ').trim()) return { title: p.title, edition: p.edition || 'base' };
  return { title: String(name || ''), edition: null };
}

/* ---------------- metadata (scanned values + admin overrides) ---------------- */
// Precedence: admin edits > the files' own metadata (ComicInfo.xml) > online providers. Titles are never
// taken from providers (the library's names group versions and stay recognizable).
const BOOK_LAYOUTS = ['tiles', 'list'];
const DIRECTIONS = ['ltr', 'rtl', 'vertical'];
const SORTS = ['title', 'added', 'updated', 'rating'];
const BOOK_ORDERS = ['asc', 'desc'];
// A library's defaults for its works: { bookLayout: 'tiles'|'list', readingDirection: null (automatic)|'ltr'|'rtl'|'vertical' }
function libraryDefaults(lib) {
  const d = (lib && lib.defaults) || {};
  return {
    bookLayout: BOOK_LAYOUTS.includes(d.bookLayout) ? d.bookLayout : 'tiles',
    readingDirection: DIRECTIONS.includes(d.readingDirection) ? d.readingDirection : null,
    sort: SORTS.includes(d.sort) ? d.sort : 'title', // how the library page orders works by default
    bookOrder: BOOK_ORDERS.includes(d.bookOrder) ? d.bookOrder : 'asc' // chapters on a work page: first (asc) or last (desc) first
  };
}
// (a function declaration: bookMeta uses it during the first reindex(), before this line runs)
function filled(o) { return Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v != null && v !== '' && !(Array.isArray(v) && !v.length))); }
const seriesDeps = s => [s.provider, s.local, s.overrides, s.meta, s.name, s.libraryId, s.relPath, s.mergedTitles, seriesVersion.get(s)];
function seriesMeta(s) {
  const deps = seriesDeps(s);
  const hit = memoGet(seriesMemo, s, deps);
  return hit !== undefined ? hit : memoSet(seriesMemo, s, deps, computeSeriesMeta(s));
}
function computeSeriesMeta(s) {
  const online = filled(s.provider && s.provider.merged);
  delete online.title;
  // Folder sources (JSON files the admin keeps) beat the files' ComicInfo.xml and online sites. Their main
  // title is shown as the work's title (grouping of versions still uses the folder name).
  const local = filled(s.local && s.local.merged);
  const overrides = filled(s.overrides);
  const m = Object.assign({}, online, filled(s.meta), local, overrides);
  const defaults = libraryDefaults(db.libraries[s.libraryId]);
  // Reading mode: the work's own setting > the library's fixed default > detected (files, then online) > left to right
  const readingDirection = overrides.readingDirection || defaults.readingDirection || m.readingDirection || 'ltr';
  // Version: admin override, else a suffix on the folder/file name, else on the title, else Regular
  const fromTitle = splitEdition(m.title || s.name);
  const fromName = splitEdition(s.name);
  const edition = EDITIONS.includes(m.edition) ? m.edition : (fromName.edition || fromTitle.edition || 'base');
  const title = fromTitle.title || s.name;
  return {
    title,
    edition,
    // The work = the folder/file name without its version suffix ("One Piece (Colored)" → "one piece")
    workKey: (fromName.title || s.name).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim(),
    sortTitle: m.sortTitle || title,
    summary: m.summary || '',
    status: m.status || 'unknown', // ongoing | ended | hiatus | abandoned | unknown
    publisher: m.publisher || '',
    readingDirection, // ltr | rtl | vertical (continuous)
    // Detected reading mode (files/online), shown as "Automatic (…)" when editing
    detectedDirection: Object.assign({}, online, filled(s.meta), local).readingDirection || 'ltr',
    // How the work page lists chapters/books: the work's own setting > the library default
    bookLayout: BOOK_LAYOUTS.includes(overrides.bookLayout) ? overrides.bookLayout : defaults.bookLayout,
    // Chapter order on the work page: the work's own setting > the library default
    bookOrder: BOOK_ORDERS.includes(overrides.bookOrder) ? overrides.bookOrder : defaults.bookOrder,
    // Which cover to show: 'file' (first page), 'metadata' (downloaded) or null (library setting decides)
    coverChoice: ['file', 'metadata', 'folder'].includes(overrides.cover) ? overrides.cover : null,
    // Genres and tags: combined from every source (folder sources, files, online sites), one name each
    // ("Sci Fi" = "Science Fiction" = "Sci-Fi"); an administrator's list replaces them
    ...combinedTerms(overrides, [local, filled(s.meta), online]),
    ageRating: m.ageRating || null,
    type: m.type || null, // manga | manhwa | manhua | webcomic | comic | novel | book | other
    // Year and authors: the work's own, else from its books (ComicInfo puts them on each book)
    year: Number.isInteger(Number(m.year)) && m.year ? Number(m.year) : fromBooks(s).year,
    rating: m.rating != null && Number.isFinite(Number(m.rating)) ? Number(m.rating) : null, // 0–100
    authors: Array.isArray(m.authors) && m.authors.length ? m.authors : fromBooks(s).authors,
    // (plus the titles of works merged into this one: s.mergedTitles)
    altTitles: withMergedTitles(Array.isArray(m.altTitles) ? m.altTitles : [], s.mergedTitles, title),
    // Every title the work has anywhere, for searching (not shown): its folder's name, its files' ComicInfo series,
    // every folder source's and online site's title and other titles (also when an edit replaced the list shown),
    // the titles of works merged into it
    searchTitles: searchTitlesOf(s, title, m.altTitles),
    links: linksOf(s).map(l => l.url)
  };
}
function searchTitlesOf(s, title, shownAlt) {
  const out = [], seen = new Set();
  const add = t => { if (typeof t !== 'string') return; const k = titleKey(t); if (k && !seen.has(k)) { seen.add(k); out.push(t); } };
  const addAll = list => { if (Array.isArray(list)) list.forEach(add); };
  add(title); add(s.name); add(splitEdition(s.name).title);
  addAll(shownAlt);
  for (const src of [s.overrides, s.meta, s.local && s.local.merged, s.provider && s.provider.merged]) if (src) { add(src.title); add(src.series); addAll(src.altTitles); }
  for (const x of (s.provider && s.provider.matches) || []) add(x.title); // (each matched site's own main title)
  addAll(s.mergedTitles);
  return out;
}
// Other titles + the titles works merged into this one had, once each and never the main title
const titleKey = t => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function withMergedTitles(alt, merged, main) {
  if (!Array.isArray(merged) || !merged.length) return alt;
  const seen = new Set([titleKey(main)].concat(alt.map(titleKey)));
  const out = alt.slice();
  for (const t of merged) { const k = titleKey(t); if (k && !seen.has(k)) { seen.add(k); out.push(t); } }
  return out;
}
function combinedTerms(overrides, layers) {
  const pick = f => (Array.isArray(overrides[f]) && overrides[f].length ? [overrides[f]] : layers.map(l => l[f]));
  return terms.unifyGenresTags(pick('genres'), pick('tags'));
}
// A work's links (its pages on metadata sites and elsewhere): [{ url, from: 'edit'|'folder'|'online', site }]
// An administrator's list replaces the rest; otherwise the folder sources' JSON links, then the addresses of
// the online matches, without repeats. `site` = the metadata site the address belongs to (or null).
const { fromUrl } = require('./metadata/providers');
function linksOf(s) {
  const o = s.overrides || {};
  const out = [], seen = new Set();
  const add = (url, from) => {
    const k = String(url || '').replace(/\/+$/, '').toLowerCase();
    if (!k || seen.has(k)) return;
    seen.add(k);
    const x = fromUrl(url);
    out.push({ url, from, site: x ? x.provider : null });
  };
  if (Array.isArray(o.links) && o.links.length) { o.links.forEach(u => add(u, 'edit')); return out; }
  ((s.local && s.local.merged && s.local.merged.links) || []).forEach(u => add(u, 'folder'));
  ((s.provider && s.provider.links) || []).forEach(l => add(l.url, 'online'));
  return out;
}
// Where each shown value of a work comes from (for the Edit dialog): { field: { kind, name? } } with kind
// 'edit' (an administrator's), 'folder' (a folder source, name), 'files' (ComicInfo.xml), 'online' (a site
// id in name) or 'books' (taken from its books). Same precedence as seriesMeta.
const EDIT_FIELDS = ['title', 'sortTitle', 'summary', 'status', 'publisher', 'type', 'year', 'genres', 'tags', 'altTitles', 'authors', 'readingDirection', 'links'];
function fieldSources(s) {
  const has = v => v != null && v !== '' && !(Array.isArray(v) && !v.length);
  const o = s.overrides || {}, l = (s.local && s.local.merged) || {}, f = s.meta || {}, p = (s.provider && s.provider.merged) || {};
  const out = {};
  for (const k of EDIT_FIELDS) {
    if (has(o[k])) out[k] = { kind: 'edit' };
    else if (has(l[k])) out[k] = { kind: 'folder', name: ((db.metadataSources[(s.local.fields || {})[k]] || {}).name) || '' };
    else if (has(f[k])) out[k] = { kind: 'files' };
    else if (has(p[k]) && k !== 'title') out[k] = { kind: 'online', name: ((s.provider.sources || {})[k]) || '' };
    else if (k === 'links' && s.provider && (s.provider.links || []).length) out[k] = { kind: 'online', name: s.provider.links[0].provider };
    else if ((k === 'year' || k === 'authors') && has(fromBooks(s)[k])) out[k] = { kind: 'books' };
  }
  return out;
}
// The earliest release year and the authors (up to 12) of a work's books
function fromBooks(s) {
  let year = null;
  const authors = [], seen = new Set();
  for (const b of booksBySeries.get(s.id) || []) {
    const m = Object.assign({}, filled(b.meta), filled(b.local && b.local.merged), filled(b.overrides));
    const y = /^(\d{4})/.exec(m.releaseDate || '');
    if (y && (!year || Number(y[1]) < year)) year = Number(y[1]);
    for (const a of Array.isArray(m.authors) ? m.authors : []) {
      const k = a.name + '\0' + a.role;
      if (authors.length < 12 && !seen.has(k)) { seen.add(k); authors.push(a); }
    }
  }
  return { year, authors };
}
// Book precedence: admin edits > folder source JSON (e.g. 11.json for 11.cbz) > ComicInfo.xml
function bookMeta(b) {
  const deps = [b.meta, b.local, b.overrides, b.fileName, b.index];
  const hit = memoGet(bookMemo, b, deps);
  return hit !== undefined ? hit : memoSet(bookMemo, b, deps, computeBookMeta(b));
}
function computeBookMeta(b) {
  const m = Object.assign({}, filled(b.meta), filled(b.local && b.local.merged), filled(b.overrides));
  const number = m.number != null && m.number !== '' ? String(m.number) : String(b.index + 1);
  const parsed = parseFloat(number);
  return {
    title: m.title || b.fileName.replace(/\.[^.]+$/, ''),
    number,
    numberSort: Number.isFinite(parsed) ? parsed : b.index + 1,
    summary: m.summary || '',
    releaseDate: m.releaseDate || '',
    authors: Array.isArray(m.authors) ? m.authors : [],
    altTitles: Array.isArray(m.altTitles) ? m.altTitles : [],
    ...terms.unifyGenresTags([m.genres], [m.tags])
  };
}

/* ---------------- access & progress ---------------- */
const userKey = user => user.username.toLowerCase();
function canAccessLibrary(user, libraryId) {
  if (!db.libraries[libraryId]) return false;
  if (user.role === 'admin' || !Array.isArray(user.libraries)) return true;
  return user.libraries.includes(libraryId);
}
const accessibleLibraries = user => Object.values(db.libraries).filter(l => canAccessLibrary(user, l.id));

function progressOf(user, bookId) {
  const p = (progress[userKey(user)] || {})[bookId];
  return p || null;
}
function setProgress(user, book, page, completed) {
  const key = userKey(user);
  progress[key] = progress[key] || {};
  const count = book.pageCount || 0;
  const pg = Math.max(1, Math.min(Number(page) || 1, count || Number(page) || 1));
  const done = completed != null ? Boolean(completed) : count > 0 && pg >= count;
  progress[key][book.id] = { page: done && count ? count : pg, completed: done, updatedAt: new Date().toISOString() };
  saveProgress(key);
  return progress[key][book.id];
}
function clearProgress(user, bookId) {
  const p = progress[userKey(user)];
  if (p && p[bookId]) { delete p[bookId]; saveProgress(userKey(user)); }
}
function removeUser(username) {
  if (progress[username.toLowerCase()]) { delete progress[username.toLowerCase()]; saveProgress(username.toLowerCase()); }
}

/* ---------------- views sent to the browser ---------------- */
function bookView(b, user, { admin = false } = {}) {
  const m = bookMeta(b);
  const v = {
    id: b.id, seriesId: b.seriesId, libraryId: b.libraryId,
    title: m.title, number: m.number, summary: m.summary, releaseDate: m.releaseDate, authors: m.authors,
    altTitles: m.altTitles, genres: m.genres, tags: m.tags,
    fileName: b.fileName, format: b.format, size: b.size, pageCount: b.pageCount,
    created: b.created, modified: b.fileModified, v: Math.round(b.fileModified ? Date.parse(b.fileModified) / 1000 : 0),
    progress: progressOf(user, b.id), error: b.error || null,
    seriesTitle: db.series[b.seriesId] ? seriesMeta(db.series[b.seriesId]).title : '',
    edition: db.series[b.seriesId] ? seriesMeta(db.series[b.seriesId]).edition : 'base',
    oneshot: Boolean(db.series[b.seriesId] && db.series[b.seriesId].oneshot),
    overrides: b.overrides || {},
    // The folder source whose JSON describes this book, if any
    localSource: b.local ? { id: b.local.sourceId, name: (db.metadataSources[b.local.sourceId] || {}).name || b.local.sourceId } : null
  };
  if (admin) { v.path = b.relPath; if (b.local) v.localFile = b.local.file; }
  return v;
}
function seriesCounts(s, user) {
  const books = booksBySeries.get(s.id) || [];
  let read = 0, inProgress = 0, lastRead = null;
  for (const b of books) {
    const p = progressOf(user, b.id);
    if (!p) continue;
    if (p.completed) read++; else inProgress++;
    if (!lastRead || p.updatedAt > lastRead) lastRead = p.updatedAt;
  }
  return { booksCount: books.length, booksRead: read, booksInProgress: inProgress, booksUnread: books.length - read - inProgress, lastRead };
}
// A work as the browser sees it: the part that doesn't depend on the user is memoized (per admin/not),
// the reading counts are added for each user
// Versions of a work (Regular, Colored, Raw…) share one title and metadata: the version that owns them is the
// work's main version (Regular first, then Colored, Raw, Uncensored, Animated; the folder nearest the library root,
// then the oldest). Only one series of each version joins a work (like the works list groups them); hidden works
// own their own. Worked out again after any change.
let ownerMemo = { version: -1, map: null };
function workOwnerId(s) {
  if (ownerMemo.version !== version) {
    const groups = new Map();
    for (const x of Object.values(db.series)) {
      if (x.hidden) continue;
      const m = seriesMeta(x);
      if (!groups.has(m.workKey)) groups.set(m.workKey, []);
      groups.get(m.workKey).push({ x, m, depth: String(x.relPath || '').split(/[\\/]/).filter(Boolean).length });
    }
    const rank = e => { const i = EDITIONS.indexOf(e); return i === -1 ? 99 : i; };
    const map = new Map();
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      list.sort((a, b) => rank(a.m.edition) - rank(b.m.edition) || a.depth - b.depth || String(a.x.created).localeCompare(String(b.x.created)) || a.x.id.localeCompare(b.x.id));
      const taken = new Set();
      for (const e of list) { if (taken.has(e.m.edition)) continue; taken.add(e.m.edition); map.set(e.x.id, list[0].x.id); }
    }
    ownerMemo = { version, map };
  }
  return ownerMemo.map.get(s.id) || s.id;
}
function seriesView(s, user, { admin = false } = {}) {
  return Object.assign({}, seriesBaseView(s, admin), seriesCounts(s, user));
}
// The memoized, user-independent view (shared: read it, never change it)
function seriesBaseView(s, admin = false) {
  const deps = [s.provider, s.local, s.overrides, s.meta, s.name, s.libraryId, s.relPath, s.customCover, s.hidden, s.updated, s.created, s.mergedTitles, s.folderCover, seriesVersion.get(s)];
  const map = admin ? viewMemoAdmin : viewMemo;
  const base = memoGet(map, s, deps);
  return base !== undefined ? base : memoSet(map, s, deps, seriesBase(s, admin));
}
function seriesBase(s, admin) {
  const m = seriesMeta(s);
  const books = booksBySeries.get(s.id) || [];
  const cover = books.find(b => b.format === 'cbz' && b.pageCount) || books[0];
  const online = coverFromMetadata(s);
  const own = online ? null : folderCover(s);
  const v = Object.assign({
    id: s.id, libraryId: s.libraryId, libraryName: (db.libraries[s.libraryId] || {}).name || '', oneshot: Boolean(s.oneshot),
    title: m.title, edition: m.edition, workKey: m.workKey, sortTitle: m.sortTitle, summary: m.summary, status: m.status, publisher: m.publisher,
    depth: String(s.relPath || '').split(/[\\/]/).filter(Boolean).length, // folder depth in the library (tie-breaker when grouping versions)
    readingDirection: m.readingDirection, tags: m.tags, ageRating: m.ageRating,
    type: m.type, year: m.year, rating: m.rating, authors: m.authors, altTitles: m.altTitles, genres: m.genres,
    links: linksOf(s), // [{ url, from, site }]
    bookLayout: m.bookLayout, bookOrder: m.bookOrder, detectedDirection: m.detectedDirection, coverChoice: m.coverChoice,
    libraryDirection: libraryDefaults(db.libraries[s.libraryId]).readingDirection,
    created: s.created, updated: s.updated,
    coverBookId: cover ? cover.id : null, coverV: cover ? Math.round(Date.parse(cover.fileModified || 0) / 1000) : 0,
    coverFormat: cover ? cover.format : null,
    // Where /api/series/:id/thumbnail gets its image: 'metadata' (downloaded cover), 'folder' (the work folder's
    // cover.jpg…), 'file' (first page) or null
    coverSource: online ? 'metadata' : own ? 'folder' : cover && cover.format === 'cbz' && cover.pageCount ? 'file' : null,
    // Online metadata: where it came from (the cover image itself is served by /api/series/:id/thumbnail)
    metadata: s.provider ? {
      fetchedAt: s.provider.fetchedAt, checkedAt: s.provider.checkedAt || s.provider.fetchedAt, links: s.provider.links || [], sources: s.provider.sources || {},
      matched: (s.provider.matches || []).length > 0,
      // Matches chosen by hand (Identify), one per site: [{ provider, id }]
      locked: s.provider.locked ? [].concat(s.provider.locked) : null,
      // What it's matched with on each site (the Identify dialog shows them, to be replaced): [{ provider, id, title, url }]
      matches: admin ? (s.provider.matches || []).map(m => ({ provider: m.provider, id: m.id, title: m.title || '', url: m.url || '' })) : undefined,
      cover: Boolean(s.provider.coverFile), coverProvider: s.provider.coverFile ? s.provider.coverProvider || null : null, errors: admin ? s.provider.errors || [] : undefined
    } : null,
    // Folder sources that gave this work data ({ id, name } each), and whether one gave its cover
    // Logically deleted (hidden from everyone but administrators): { at, by }
    hidden: s.hidden ? { at: s.hidden.at, by: admin ? s.hidden.by : undefined } : null,
    localSources: s.local ? (s.local.sourceIds || []).map(id => ({ id, name: (db.metadataSources[id] || {}).name || id })) : [],
    localCover: Boolean(s.local && s.local.coverPath),
    customCover: s.customCover ? { from: s.customCover.from, at: s.customCover.at } : null,
    localFile: admin && s.local ? s.local.file || null : undefined,
    overrides: s.overrides || {}
  });
  if (admin) { v.path = s.relPath; v.fieldSources = fieldSources(s); }
  if (online) v.coverV = metadataCover(s).version;
  else if (own) v.coverV = own.version;
  return v;
}
// Use the downloaded cover? Per library: 'always', 'missing' (only when the files have no cover page) or 'never'
// The cover image a work's metadata offers: a folder source's image (e.g. "One Piece.jpg" next to its
// JSON) first, else the one downloaded from an online site. { file (absolute path), version } or null.
function metadataCover(s) {
  // A cover chosen or uploaded in the work's Edit dialog always wins
  if (s.customCover && s.customCover.file) return { file: path.join(DATA_DIR, 'covers', s.customCover.file), version: Math.round(Date.parse(s.customCover.at || 0) / 1000), source: 'custom' };
  if (s.local && s.local.coverPath) return { file: s.local.coverPath, version: s.local.coverVersion || 0, source: 'local' };
  if (s.provider && s.provider.coverFile) return { file: path.join(DATA_DIR, 'covers', s.provider.coverFile), version: Math.round(Date.parse(s.provider.fetchedAt || 0) / 1000), source: 'online' };
  return null;
}
// The work folder's own cover image (cover.jpg, cover.webp… found by the scan): used when the work's cover doesn't
// come from metadata, before its first page. { file (absolute path), version, source: 'folder' } or null
// (any: the image whatever the work's cover choice — the Edit dialog's cover picker)
function folderCover(s, { any = false } = {}) {
  const fc = s.folderCover, lib = db.libraries[s.libraryId];
  if (!fc || !fc.name || s.oneshot || !lib || s.relPath == null) return null;
  if (!any && (s.overrides || {}).cover === 'file') return null; // (the first page chosen in the Edit dialog)
  const root = path.resolve(lib.root), file = path.resolve(root, s.relPath, fc.name);
  if (!file.startsWith(root + path.sep)) return null;
  // (version: changes with the file's date, size or name — a cover.png swapped for a cover.webp in the same second)
  let h = 0;
  for (const ch of fc.name + '\0' + (fc.size || 0)) h = (h * 31 + ch.charCodeAt(0)) % 100003;
  return { file, version: Math.round(Date.parse(fc.modified || 0) / 1000) + h, source: 'folder' };
}
function coverFromMetadata(s) {
  if (!metadataCover(s)) return false;
  if (s.customCover && s.customCover.file) return true;
  const choice = (s.overrides || {}).cover; // the work's own choice wins
  if (choice === 'metadata') return true;
  if (choice === 'folder') return !folderCover(s); // (the folder's image chosen; the metadata cover only if it's gone)
  if (choice === 'file') return !(booksBySeries.get(s.id) || []).some(b => b.format === 'cbz' && b.pageCount);
  const mode = ((db.libraries[s.libraryId] || {}).metadata || {}).cover || 'missing';
  if (mode === 'never') return false;
  if (mode === 'always') return true;
  return !(booksBySeries.get(s.id) || []).some(b => b.format === 'cbz' && b.pageCount);
}

module.exports = {
  titleKey, workOwnerId,
  DATA_DIR, db, progress, saveLibrary, saveProgress, flushAll, reindex, dataSig, touch, generation: () => version, progressVersion: () => progressVer, progressVersionOf, userProgressVersions,
  // (moves only with saves of the whole library and reindexes — not when one work is saved: a metadata lookup,
  // an edit of one work — so what's built from everything else isn't built again for those)
  baseGeneration: () => gen,
  booksOf: seriesId => booksBySeries.get(seriesId) || [],
  newId, stableId, collator, seriesMeta, linksOf, bookMeta, compareBooks, EDITIONS, splitEdition,
  userKey, canAccessLibrary, accessibleLibraries, progressOf, setProgress, clearProgress, removeUser,
  bookView, seriesView, seriesBaseView, seriesCounts, coverFromMetadata, metadataCover, folderCover, libraryDefaults, BOOK_LAYOUTS, DIRECTIONS, SORTS, BOOK_ORDERS
};
