// Requests (Processes → Requests): every request made to the server, by any user, kept in memory — who, what, its
// answer, how long it took — and, for each, the steps it went through: a tree of what the server did for it (the
// API route, the library and catalog functions it called, the cache processes it asked, encoding the answer), with
// when each started, how long it took (its own time and its steps'), how many times it ran. Per route, totals:
// how often, how long (average, p95, slowest) and which steps took the time — what to look at to make it quicker.
//
// Steps come from trace.step(name, fn) (explicit, in the server) and from module functions wrapped with
// trace.wrapModule (each call made while answering a request is a step; calls outside a request cost one check).
// The same step repeated under one parent is one entry (×count, total, slowest), so a list of 5000 works is a few
// lines, not 5000. Nothing of a request's body is kept, and query values that may be secret are hidden.
//
// THOTH_REQUEST_LOG_SIZE: how many requests are kept (default 2000; 0 = none recorded).
const { AsyncLocalStorage } = require('async_hooks');
const { performance, monitorEventLoopDelay } = require('perf_hooks');

const als = new AsyncLocalStorage();
const SIZE = Math.max(0, Math.min(50000, Number(process.env.THOTH_REQUEST_LOG_SIZE ?? 2000) || 0));
const MAX_NODES = 400;           // steps kept per request (more are counted, not listed)
const ROUTE_SAMPLES = 300;       // durations kept per route (for its percentiles)
const MAX_ROUTES = 500;
const SECRET = /pass(word)?|token|secret|api_?key|auth|cookie|session|credential|otp/i;

let recording = SIZE > 0;
let seq = 0;
let since = new Date().toISOString();
let recent = [];                 // the last SIZE requests, oldest first
const routes = new Map();        // 'GET /api/series/:id' → totals
const active = new Set();        // requests being answered now
let userOf = () => null;         // (set by the server: the signed-in user of a request)
const LOOP_RES = 10;
const loop = monitorEventLoopDelay({ resolution: LOOP_RES });
loop.enable();

const now = () => performance.now();
const round = ms => Math.round(ms * 100) / 100;

// How blocked the server was while each request was open: a timer that should fire every 100 ms, late by how long
// the event loop was busy with something (this request's work or another's)
let lastTick = now();
setInterval(() => {
  // (under 16 ms is the system timer's own unevenness — Windows' clock ticks every 15.6 ms — not the server)
  const t = now(), lag = t - lastTick - 100;
  lastTick = t;
  if (lag >= 16) for (const rec of active) if (lag > rec.lagMs) rec.lagMs = lag;
}, 100).unref();

// "/api/series/4f9c2a1b/books" → "/api/series/:id/books": ids, numbers and long tokens become ":id"
function patternOf(pathname) {
  return pathname.split('/').map(seg => {
    if (!seg) return seg;
    if (/^\d+$/.test(seg)) return ':n';
    if (seg.length >= 6 && /\d/.test(seg) && /^[\w.:%~-]+$/.test(seg) && !/^[a-z]+(-[a-z]+)*$/i.test(seg)) return ':id';
    if (seg.length > 40) return ':id';
    return seg;
  }).join('/');
}
function cleanQuery(search) {
  const out = [];
  for (const [k, v] of new URLSearchParams(search)) out.push(`${k}=${SECRET.test(k) ? '•••' : String(v).slice(0, 200)}`);
  return out.join('&').slice(0, 1000);
}

function newNode(name, detail) { return { name, detail: detail || null, start: null, end: 0, ms: 0, max: 0, count: 0, errors: 0, kids: null }; }

/* ---------------- requests grouped by the page that made them ----------------
 * The app sends, with each of its requests, the page being looked at (X-Thoth-View: an id new each time the address
 * changes; X-Thoth-Page: the address). A browser's other requests — covers and thumbnails (<img>), the app's own
 * files, the icon — can't say it, so they join that browser's page being looked at (a browser: its address and
 * user agent). Loading the app (/) starts a group, which its first page takes over. Requests without a page from a
 * client that isn't the app (a script) form a group until they stop for 5 minutes. */
const groups = new Map();        // id → { id, at, t0, kind: 'load'|'page'|'other', viewId, page, user, recs: [] }
const clients = new Map();       // browser → { viewId, page, group, seen }
let gseq = 0;
const GROUP_IDLE_MS = 5 * 60 * 1000;
const MAX_GROUP_RECS = 3000;
function newGroup(rec, kind, viewId, page) {
  const g = { id: ++gseq, at: rec.at, t0: rec.t0, kind, viewId: viewId || null, page: page || null, user: null, recs: [], last: rec.t0 };
  groups.set(g.id, g);
  return g;
}
const VIEW_RE = /^[\w-]{1,40}$/;
function viewOf(req) {
  const h = req.headers || {};
  const id = String(h['x-thoth-view'] || '');
  if (!VIEW_RE.test(id)) return null;
  let page = '';
  try { page = decodeURIComponent(String(h['x-thoth-page'] || '')).slice(0, 300); } catch { /* not an address */ }
  return { id, page: page.replace(/[\u0000-\u001f]/g, '') || '#' };
}
function clientOf(req) {
  const key = (req.socket && req.socket.remoteAddress || '') + '|' + String((req.headers || {})['user-agent'] || '').slice(0, 300);
  let c = clients.get(key);
  if (!c) {
    if (clients.size > 500) { const old = Date.now() - 6 * 3600e3; for (const [k, x] of clients) if (x.seen < old || clients.size > 500) clients.delete(k); }
    c = { viewId: null, page: null, group: null, seen: 0 };
    clients.set(key, c);
  }
  c.seen = Date.now();
  return c;
}
// The page a request belongs to (noted even for requests that aren't kept: their page is the browser's page now)
function notePage(req, pathname) {
  const c = clientOf(req), v = viewOf(req);
  if (pathname === '/' || pathname === '/index.html') { c.viewId = null; c.page = null; c.group = { pending: 'load' }; return c; }
  if (v && v.id !== c.viewId) {
    const g = c.group;
    // (the app just loaded: its first page takes the loading over)
    if (g && g.kind === 'load' && !g.viewId && now() - g.t0 < 15000) { g.viewId = v.id; g.page = v.page; } else c.group = null;
    c.viewId = v.id; c.page = v.page;
  } else if (v && c.page === '#' && v.page !== '#') {
    // (the app's first page set without a page change: the start page becomes that address)
    c.page = v.page;
    if (c.group && !c.group.pending && c.group.viewId === v.id) c.group.page = v.page;
  }
  return c;
}
function groupFor(c, rec, hasView) {
  let g = c.group;
  if (g && g.pending) g = c.group = newGroup(rec, 'load', null, null);
  // (a script's requests: a new group after 5 minutes without one)
  if (g && !hasView && !c.viewId && rec.t0 - g.last > GROUP_IDLE_MS) g = null;
  if (!g) g = c.group = newGroup(rec, c.viewId ? 'page' : 'other', c.viewId, c.page);
  if (!groups.has(g.id)) groups.set(g.id, g); // (it had been forgotten while still the page shown)
  g.last = rec.t0;
  if (g.recs.length < MAX_GROUP_RECS) g.recs.push(rec); else g.more = (g.more || 0) + 1;
  rec.group = g.id;
  return g;
}
function leaveGroup(rec) {
  const g = groups.get(rec.group);
  if (!g) return;
  const i = g.recs[0] === rec ? 0 : g.recs.indexOf(rec);
  if (i !== -1) g.recs.splice(i, 1);
  if (!g.recs.length) groups.delete(g.id);
}

// A request starts: its record, and the context every step made while answering it is added to
function begin(req, res, { kind = 'api' } = {}) {
  const u = new URL(req.url, 'http://x');
  const c = notePage(req, u.pathname);
  if (!recording) return null;
  if (u.pathname.startsWith('/api/requests')) return null; // (this page's own requests would only be noise)
  const rec = {
    id: ++seq, at: new Date().toISOString(), t0: now(), method: req.method, path: u.pathname, query: cleanQuery(u.search),
    route: req.method + ' ' + (kind === 'static' ? 'static files' : patternOf(u.pathname)), kind,
    user: null, ip: req.socket && req.socket.remoteAddress || null, status: null, ms: null, ttfbMs: null, bytes: 0,
    inFlight: active.size, lagMs: 0, aborted: false, error: null, nodes: 1, dropped: 0, done: false,
    root: newNode('request')
  };
  rec.root.start = 0; rec.root.count = 1;
  try { rec.user = userOf(req); } catch { /* signed out */ }
  const g = groupFor(c, rec, Boolean(viewOf(req)));
  if (rec.user && !g.user) g.user = rec.user;
  active.add(rec);
  // What was sent: when it started (headers), how much
  const { writeHead, write, end } = res;
  const head = () => { if (rec.ttfbMs == null) rec.ttfbMs = now() - rec.t0; };
  const count = (chunk, enc) => { if (chunk) rec.bytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk), typeof enc === 'string' ? enc : 'utf8'); };
  res.writeHead = function (...a) { head(); return writeHead.apply(this, a); };
  res.write = function (chunk, enc, cb) { head(); count(chunk, enc); return write.call(this, chunk, enc, cb); };
  res.end = function (chunk, enc, cb) { head(); if (typeof chunk !== 'function') count(chunk, enc); return end.call(this, chunk, enc, cb); };
  res.on('finish', () => finish(rec, res.statusCode, false));
  res.on('close', () => finish(rec, res.statusCode, !res.writableFinished));
  return rec;
}
// Runs fn (the request's handling) inside the request's context
function within(rec, fn) { return rec ? als.run({ rec, node: rec.root }, fn) : fn(); }
function setUser(name) { const c = als.getStore(); if (c && name) c.rec.user = name; }
function setError(e) { const c = als.getStore(); if (c && e) c.rec.error = String(e.message || e).slice(0, 300); }

function finish(rec, status, aborted) {
  if (rec.done) return;
  rec.done = true;
  active.delete(rec);
  rec.ms = now() - rec.t0;
  rec.status = status;
  rec.aborted = aborted;
  rec.root.end = rec.ms; rec.root.ms = rec.ms; rec.root.max = rec.ms;
  if (!recording) { leaveGroup(rec); return; }
  recent.push(rec);
  while (recent.length > SIZE) leaveGroup(recent.shift());
  addToRoute(rec);
}

// A step of the request being answered (none: fn just runs). Returns what fn returns; a promise's step ends when it settles.
function step(name, fn, detail) {
  const ctx = als.getStore();
  if (!ctx || ctx.rec.done) return fn();
  const { rec, node: parent } = ctx;
  let node = parent.kids && parent.kids.get(name);
  if (!node) {
    if (rec.nodes >= MAX_NODES) { rec.dropped++; return fn(); }
    node = newNode(name, detail);
    if (!parent.kids) parent.kids = new Map();
    parent.kids.set(name, node);
    rec.nodes++;
  }
  const t = now();
  if (node.start == null) node.start = t - rec.t0;
  node.count++;
  const done = failed => {
    const e = now(), d = e - t;
    node.ms += d; if (d > node.max) node.max = d;
    if (e - rec.t0 > node.end) node.end = e - rec.t0;
    if (failed) node.errors++;
  };
  let r;
  try { r = als.run({ rec, node }, fn); } catch (e) { done(true); throw e; }
  if (r && typeof r.then === 'function') { r.then(() => done(false), () => done(true)); return r; }
  done(false);
  return r;
}

// Every function of a module's exports becomes a step "<prefix>.<name>" (its calls made while answering a request).
// skip: names left alone (tiny helpers called thousands of times, whose timing would cost more than they do).
function wrapModule(mod, prefix, { skip = [] } = {}) {
  if (!mod || mod.__traced) return mod;
  const skipSet = new Set(skip);
  for (const key of Object.keys(mod)) {
    const fn = mod[key];
    if (typeof fn !== 'function' || skipSet.has(key) || /^[A-Z]/.test(key)) continue;
    if (/^class\b/.test(Function.prototype.toString.call(fn)) || Object.keys(fn).length) continue; // (classes, functions with properties)
    const name = prefix + '.' + key;
    const wrapped = function (...args) { return als.getStore() ? step(name, () => fn.apply(this, args)) : fn.apply(this, args); };
    Object.defineProperty(wrapped, 'name', { value: fn.name || key });
    try { mod[key] = wrapped; } catch { /* read-only: left as it is */ }
  }
  Object.defineProperty(mod, '__traced', { value: true });
  return mod;
}

/* ---------------- totals per route ---------------- */
// Each step's own time (its time less its steps') added up by step name: where a route's time goes
function selfTimes(node, into) {
  let kids = 0;
  if (node.kids) for (const k of node.kids.values()) { kids += k.ms; selfTimes(k, into); }
  const own = Math.max(0, node.ms - kids);
  const x = into.get(node.name) || { ms: 0, count: 0 };
  x.ms += own; x.count += node.count;
  into.set(node.name, x);
}
function addToRoute(rec) {
  let r = routes.get(rec.route);
  if (!r) {
    if (routes.size >= MAX_ROUTES) return;
    r = { route: rec.route, kind: rec.kind, count: 0, errors: 0, clientErrors: 0, aborted: 0, totalMs: 0, maxMs: 0, maxId: null, bytes: 0, samples: [], steps: new Map(), last: null };
    routes.set(rec.route, r);
  }
  r.count++; r.totalMs += rec.ms; r.bytes += rec.bytes; r.last = rec.at;
  if (rec.ms > r.maxMs) { r.maxMs = rec.ms; r.maxId = rec.id; }
  if (rec.status >= 500) r.errors++; else if (rec.status >= 400) r.clientErrors++;
  if (rec.aborted) r.aborted++;
  r.samples.push(rec.ms); if (r.samples.length > ROUTE_SAMPLES) r.samples.shift();
  const own = new Map();
  selfTimes(rec.root, own);
  for (const [name, x] of own) {
    let s = r.steps.get(name);
    if (!s) { if (r.steps.size >= 100) continue; s = { ms: 0, count: 0 }; r.steps.set(name, s); }
    s.ms += x.ms; s.count += x.count;
  }
}
function pct(list, p) {
  if (!list.length) return null;
  const s = list.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

/* ---------------- what the page reads ---------------- */
function summaryOf(rec) {
  return {
    id: rec.id, at: rec.at, method: rec.method, path: rec.path, query: rec.query, route: rec.route, kind: rec.kind, user: rec.user,
    status: rec.status, ms: rec.ms == null ? round(now() - rec.t0) : round(rec.ms), ttfbMs: rec.ttfbMs == null ? null : round(rec.ttfbMs),
    bytes: rec.bytes, inFlight: rec.inFlight, lagMs: round(rec.lagMs), aborted: rec.aborted, error: rec.error, running: !rec.done, steps: rec.nodes - 1,
    group: rec.group || null
  };
}
const recMs = rec => (rec.done ? rec.ms : now() - rec.t0);
// A page's requests at a glance: how many, the server busy for it (the time any of them was being answered), from its
// first request to the end of its last, the slowest, what was sent, errors
function groupSummary(g) {
  const recs = g.recs;
  let start = Infinity, end = 0, bytes = 0, errors = 0, slow = null, busy = 0, at = -Infinity, running = false;
  const spans = recs.map(r => [r.t0, r.t0 + recMs(r)]).sort((a, b) => a[0] - b[0]);
  for (const [s, e] of spans) { if (s < start) start = s; if (e > end) end = e; if (e > at) { busy += e - Math.max(s, at); at = e; } }
  for (const r of recs) {
    bytes += r.bytes;
    if (r.status >= 400 || r.aborted || r.error) errors++;
    if (!r.done) running = true;
    if (!slow || recMs(r) > recMs(slow)) slow = r;
  }
  const first = recs[0];
  return {
    id: g.id, at: first ? first.at : g.at, kind: g.kind, page: g.page, user: g.user, count: recs.length, more: g.more || 0,
    first: first ? first.method + ' ' + first.path : null, spanMs: recs.length ? round(end - start) : 0, busyMs: round(busy), bytes, errors, running,
    slowest: slow ? { id: slow.id, ms: round(recMs(slow)), path: slow.path, method: slow.method } : null, startT: start
  };
}
// A page's requests, each with when it began after the page's first one
function getGroup(id) {
  const g = groups.get(Number(id));
  if (!g || !g.recs.length) return null;
  const s = groupSummary(g);
  const requests = g.recs.slice().sort((a, b) => a.t0 - b.t0).map(r => Object.assign(summaryOf(r), { start: round(r.t0 - s.startT) }));
  delete s.startT;
  return Object.assign(s, { requests });
}
function nodeView(n) {
  const kids = n.kids ? [...n.kids.values()].map(nodeView).sort((a, b) => a.start - b.start) : [];
  const kidMs = kids.reduce((s, k) => s + k.ms, 0);
  return {
    name: n.name, detail: n.detail, start: round(n.start || 0), end: round(n.end), ms: round(n.ms), selfMs: round(Math.max(0, n.ms - kidMs)),
    max: round(n.max), count: n.count, errors: n.errors, steps: kids
  };
}

// filters: q (path/route/user text), user, kind (api|static), status (2xx|3xx|4xx|5xx|error), min (ms), route,
// sort (recent|slowest), limit, before (id: older pages)
function list(f = {}) {
  const q = String(f.q || '').toLowerCase();
  const min = Number(f.min) || 0;
  const limit = Math.max(1, Math.min(1000, Number(f.limit) || 200));
  const before = Number(f.before) || 0;
  const statusOk = rec => {
    if (!f.status) return true;
    if (f.status === 'error') return rec.status >= 400 || rec.aborted || Boolean(rec.error);
    return String(rec.status || '')[0] === String(f.status)[0];
  };
  const all = [...active].concat(recent.slice().reverse());
  let rows = all.filter(rec => (!before || rec.id < before) && (!f.user || (f.user === '-' ? !rec.user : rec.user === f.user)) && (!f.kind || rec.kind === f.kind) &&
    (!f.route || rec.route === f.route) && statusOk(rec) && (rec.done ? rec.ms : now() - rec.t0) >= min &&
    (!q || (rec.path + ' ' + rec.route + ' ' + (rec.user || '') + ' ' + rec.query).toLowerCase().includes(q)));
  let matched = rows.length, items;
  if (f.group === '1') {
    // By page: the pages with a request that matches, by their latest request (the list is newest first), or the
    // server busiest for them first; offset = the pages already shown
    const seen = new Map();
    for (const rec of rows) if (rec.group && !seen.has(rec.group) && groups.has(rec.group)) seen.set(rec.group, groups.get(rec.group));
    const list = [...seen.values()].map(groupSummary);
    if (f.sort === 'slowest') list.sort((a, b) => b.busyMs - a.busyMs);
    matched = list.length;
    const offset = Math.max(0, Number(f.offset) || 0);
    items = list.slice(offset, offset + limit).map(s => { delete s.startT; return s; });
  } else {
    if (f.sort === 'slowest') rows = rows.slice().sort((a, b) => recMs(b) - recMs(a));
    const offset = Math.max(0, Number(f.offset) || 0);
    items = rows.slice(offset, offset + limit).map(summaryOf);
  }
  const times = recent.map(r => r.ms);
  // (the histogram counts from its own 10 ms timer: that much is the wait it asked for, not a delay)
  const lagOf = ns => { const ms = ns / 1e6 - LOOP_RES; return Number.isFinite(ms) ? Math.max(0, ms) : 0; };
  return {
    recording, size: SIZE, since, matched, grouped: f.group === '1', items,
    users: [...new Set(recent.map(r => r.user).concat([...active].map(r => r.user)).filter(Boolean))].sort(),
    stats: {
      kept: recent.length, inFlight: active.size,
      avgMs: times.length ? round(times.reduce((s, x) => s + x, 0) / times.length) : null, p95Ms: round(pct(times, 95) || 0), maxMs: round(times.length ? Math.max(...times) : 0),
      errors: recent.filter(r => r.status >= 500 || r.aborted).length,
      lag: { meanMs: round(lagOf(loop.mean)), p99Ms: round(lagOf(loop.percentile(99))), maxMs: round(lagOf(loop.max)) }
    }
  };
}
function get(id) {
  const rec = recent.find(r => r.id === Number(id)) || [...active].find(r => r.id === Number(id));
  if (!rec) return null;
  const g = rec.group && groups.get(rec.group);
  return Object.assign(summaryOf(rec), { ip: rec.ip, dropped: rec.dropped, root: nodeView(rec.root), groupInfo: g ? { id: g.id, kind: g.kind, page: g.page, count: g.recs.length } : null });
}
// The routes, with where their time went: sort total (what costs the server most) | avg | max | count | errors
function routeList({ sort = 'total', kind = '' } = {}) {
  const key = { total: r => r.totalMs, avg: r => r.totalMs / r.count, max: r => r.maxMs, count: r => r.count, errors: r => r.errors + r.clientErrors }[sort] || (r => r.totalMs);
  const items = [...routes.values()].filter(r => !kind || r.kind === kind).sort((a, b) => key(b) - key(a)).map(r => ({
    route: r.route, kind: r.kind, count: r.count, errors: r.errors, clientErrors: r.clientErrors, aborted: r.aborted,
    totalMs: round(r.totalMs), avgMs: round(r.totalMs / r.count), p50Ms: round(pct(r.samples, 50)), p95Ms: round(pct(r.samples, 95)), maxMs: round(r.maxMs), maxId: r.maxId,
    avgBytes: Math.round(r.bytes / r.count), last: r.last,
    // (the request itself = time not inside any step: the route's own code)
    steps: [...r.steps.entries()].map(([name, s]) => ({ name, ms: round(s.ms), count: s.count, share: r.totalMs ? Math.round((s.ms / r.totalMs) * 1000) / 10 : 0 }))
      .sort((a, b) => b.ms - a.ms).slice(0, 12)
  }));
  return { since, items };
}
function clear() {
  recent = []; routes.clear(); loop.reset(); since = new Date().toISOString();
  // (requests still being answered keep their page; the rest go)
  for (const g of [...groups.values()]) { g.recs = g.recs.filter(r => !r.done); if (!g.recs.length) groups.delete(g.id); }
}
function setRecording(on) { recording = Boolean(on) && SIZE > 0; return { recording }; }
function setUserResolver(fn) { userOf = fn; }

module.exports = { begin, within, step, wrapModule, setUser, setError, list, get, getGroup, routeList, clear, setRecording, setUserResolver, patternOf, cleanQuery, SIZE };
