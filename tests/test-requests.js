// node tests/test-requests.js <app dir> — Processes → Requests: every request by every user kept with its steps
// (what the server did for it, when, how long, its own time), totals per route with where their time goes, filters,
// secrets in addresses hidden, administrators only, pause and clear. Also the tracer itself, in process.
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), os = require('os'), assert = require('assert');
const APP = path.resolve(process.argv[2]);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'thoth-req-'));
const DATA = path.join(TMP, 'data'), MEDIA = path.join(TMP, 'media');
fs.mkdirSync(path.join(MEDIA, 'Moon Walk'), { recursive: true });

const PORT = 3992, BASE = `http://127.0.0.1:${PORT}`;
let srv, passed = 0, log = '';
const ok = (c, m) => { assert(c, m); passed++; console.log('  ✓', m); };
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 15000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await wait(100); } throw new Error('timeout waiting'); }
function start() {
  return new Promise((resolve, reject) => {
    srv = spawn(process.execPath, ['server.js'], { cwd: APP, env: { ...process.env, PORT, HOST: '127.0.0.1', THOTH_DATA_DIR: DATA, THOTH_NO_SUPERVISOR: '1', THOTH_NO_WARM: '1', THOTH_REQUEST_LOG_SIZE: '50' } });
    srv.stdout.on('data', d => { log += d; if (log.includes('Libraries:')) resolve(); }); srv.stderr.on('data', d => { log += d; });
    srv.on('exit', c => reject(new Error('exit ' + c + log)));
  });
}
const call = async (m, u, b, cookie) => {
  const r = await fetch(BASE + u, { method: m, headers: Object.assign({ 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}), body: m === 'GET' ? undefined : JSON.stringify(b || {}) });
  const sc = r.headers.get('set-cookie');
  return { status: r.status, data: await r.json().catch(() => null), cookie: sc ? sc.split(';')[0] : null };
};

(async () => {
  // ---- the tracer, in process ----
  const trace = require(path.join(APP, 'library', 'reqtrace.js'));
  ok(trace.patternOf('/api/series/4f9c2a1b77/books') === '/api/series/:id/books' && trace.patternOf('/api/books/12/pages/3') === '/api/books/:n/pages/:n' &&
    trace.patternOf('/api/catalog/sources') === '/api/catalog/sources' && trace.patternOf('/api/series/facets') === '/api/series/facets',
    'routes: ids and numbers in addresses become :id / :n (words stay)');
  ok(trace.cleanQuery('?q=moon&password=hunter2&apiKey=abc&key=g:1') === 'q=moon&password=•••&apiKey=•••&key=g:1', 'query values that may be secret are hidden (password, apiKey); others kept');
  {
    // A fake request and answer: steps nest, a repeated step is one entry with its count, an async step ends when it settles
    const { EventEmitter } = require('events');
    const res = Object.assign(new EventEmitter(), { statusCode: 200, writableFinished: false, writeHead() {}, write() {}, end() { this.writableFinished = true; this.emit('finish'); } });
    const req = { method: 'GET', url: '/api/thing/abc123def?x=1', socket: { remoteAddress: '127.0.0.1' } };
    const mod = { load: async n => { await wait(30); return mod.part(n); }, part: n => n * 2, Big: function () {} };
    trace.wrapModule(mod, 'demo');
    const rec = trace.begin(req, res);
    await trace.within(rec, async () => {
      await trace.step('outer', async () => { for (let i = 0; i < 50; i++) mod.part(i); await mod.load(1); });
      res.writeHead(200); res.end('{"ok":true}');
    });
    const d = trace.get(rec.id);
    const outer = d.root.steps.find(s => s.name === 'outer');
    const part = outer && outer.steps.find(s => s.name === 'demo.part');
    const load = outer && outer.steps.find(s => s.name === 'demo.load');
    ok(d && d.route === 'GET /api/thing/:id' && d.status === 200 && d.bytes === 11 && d.ms >= 30, `a request: its route, answer, size sent, time (${d && d.route}, ${d && d.ms} ms)`);
    ok(part && part.count === 50 && load && load.count === 1 && load.ms >= 25 && load.steps[0].name === 'demo.part' && outer.ms >= load.ms,
      `steps nest (outer → demo.load → demo.part); 50 calls of one step are one entry ×50; an async step lasts until it settles (${load && load.ms} ms)`);
    ok(mod.Big.name === 'Big' && !mod.Big.__wrapped && typeof mod.part === 'function' && mod.part(2) === 4, 'outside a request a wrapped function just runs; classes (capitalized) are left alone');
  }

  // ---- the server ----
  await start();
  const admin = (await call('POST', '/api/setup', { username: 'admin', password: 'adminpass1' })).cookie;
  await call('POST', '/api/libraries', { name: 'Comics', root: MEDIA, metadata: { autoFetch: false } }, admin);
  await call('POST', '/api/users', { username: 'reader', password: 'readerpass1' }, admin);
  const reader = (await call('POST', '/api/login', { username: 'reader', password: 'readerpass1' })).cookie;
  ok(reader, 'a second user signed in');
  await call('GET', '/api/series?q=moon', null, reader);
  await call('GET', '/api/series?q=moon&token=s3cret', null, reader);
  await call('GET', '/api/libraries', null, admin);
  await fetch(BASE + '/js/app.js');
  ok((await call('GET', '/api/requests', null, reader)).status === 403, 'only administrators see the requests');

  const all = (await until(async () => { const r = (await call('GET', '/api/requests', null, admin)).data; return r.items.some(i => i.kind === 'static') && r; })).items;
  ok(all.some(i => i.user === 'reader' && i.path === '/api/series') && all.some(i => i.user === 'admin' && i.path === '/api/libraries'), 'requests by every user, each with who made it');
  ok(!all.some(i => i.path.startsWith('/api/requests')), 'the page’s own requests aren’t listed');
  ok(all.some(i => i.query === 'q=moon&token=•••') && !JSON.stringify(all).includes('s3cret') && !JSON.stringify(all).includes('readerpass1'), 'secrets in addresses hidden; nothing of a body kept (the password sent to sign in isn’t there)');
  ok(all.some(i => i.kind === 'static' && i.route === 'GET static files' && i.status === 200), 'the app’s own files too (kind "static")');
  const login = all.find(i => i.path === '/api/login');
  ok(login && login.ms > 0 && login.ttfbMs != null && login.bytes > 0, `each with its time, time to first byte and size (${login && login.ms} ms, ${login && login.bytes} B)`);

  const onlyReader = (await call('GET', '/api/requests?user=reader', null, admin)).data;
  const slow = (await call('GET', '/api/requests?sort=slowest&kind=api', null, admin)).data;
  ok(onlyReader.items.length && onlyReader.items.every(i => i.user === 'reader') && slow.items.every((x, i, a) => !i || a[i - 1].ms >= x.ms) && slow.items.every(i => i.kind === 'api'),
    'filters: by user, by kind; slowest first');
  ok((await call('GET', '/api/requests?q=libraries', null, admin)).data.items.every(i => /libraries/.test(i.path + i.route)), 'find in addresses');

  // A request's steps
  const series = all.find(i => i.user === 'reader' && i.path === '/api/series');
  const det = (await call('GET', `/api/requests/${series.id}`, null, admin)).data.request;
  const names = []; (function walk(n) { names.push(n.name); (n.steps || []).forEach(walk); })(det.root);
  ok(names.includes('api.handle') && names.includes('encode answer (JSON)') && names.some(n => /^cache Works: /.test(n) || /^store\./.test(n)),
    `a request's steps: the route, the library functions and cache processes it used, encoding the answer (${names.join(', ')})`);
  const h = det.root.steps.find(s => s.name === 'api.handle');
  ok(h && h.start >= 0 && h.end >= h.start && h.selfMs <= h.ms && det.root.ms >= h.ms, 'each step: when it started and ended in the request, its time and own time');
  ok((await call('GET', '/api/requests/999999', null, admin)).status === 404, 'a request no longer kept: not found');

  // Totals per route
  const routes = (await call('GET', '/api/requests/routes', null, admin)).data.items;
  const sr = routes.find(r => r.route === 'GET /api/series');
  ok(sr && sr.count === 2 && sr.avgMs > 0 && sr.p95Ms >= sr.p50Ms && sr.maxMs >= sr.avgMs && sr.maxId && sr.steps.length && sr.steps.some(s => s.name === 'api.handle'),
    `per route: how many, average, median, 95%, slowest (with its request), and where its time goes (${sr && sr.steps.map(s => s.name + ' ' + s.share + '%').join(', ')})`);
  ok(routes.every((r, i, a) => !i || a[i - 1].totalMs >= r.totalMs), 'routes sorted by total time (what costs the server most first)');

  // The app's icon, at its own address and at /favicon.ico (browsers ask for it by themselves)
  const ico = await fetch(BASE + '/favicon.ico'), svg = await fetch(BASE + '/favicon.svg');
  ok(ico.status === 200 && /svg/.test(ico.headers.get('content-type')) && svg.status === 200, `the icon: /favicon.ico and /favicon.svg answered (${ico.status}, ${svg.status})`);

  // Grouped by page: a browser opening the app, then two pages; its covers and files (no page sent) go with the page shown
  {
    const UA = 'test-browser/1';
    const asBrowser = (u, view, page, cookie = reader) => fetch(BASE + u, { headers: Object.assign({ 'User-Agent': UA, Cookie: cookie }, view ? { 'X-Thoth-View': view, 'X-Thoth-Page': encodeURIComponent(page) } : {}) });
    await asBrowser('/');                                            // opening the app…
    await asBrowser('/css/styles.css');
    await asBrowser('/api/session', 'v1', '#home');                  // …its first page takes it over
    await asBrowser('/api/home', 'v1', '#home');
    await asBrowser('/favicon.ico');
    await asBrowser('/api/series', 'v2', '#library/all');            // another page
    await asBrowser('/api/series/nope/thumbnail');                    // an <img>: no page sent → the page shown
    await asBrowser('/api/requests', 'v3', '#requests', admin);      // (another browser: its own)
    const pages = (await call('GET', '/api/requests?group=1&user=reader', null, admin)).data;
    const home = pages.items.find(g => g.page === '#home'), lib = pages.items.find(g => g.page === '#library/all');
    ok(pages.grouped && home && lib && home.kind === 'load' && home.count === 5 && lib.count === 2 && home.user === 'reader',
      `requests grouped by the page that made them: opening the app + #home (5: /, styles, session, home, icon), #library/all (2: its list and a thumbnail) (${pages.items.map(g => g.page + ':' + g.count).join(', ')})`);
    ok(pages.items.indexOf(lib) < pages.items.indexOf(home) && lib.busyMs > 0 && lib.spanMs >= 0 && lib.slowest && lib.bytes > 0, 'pages newest first, each with the server busy for it, first to last, the slowest, the size');
    const pg = (await call('GET', `/api/requests/pages/${lib.id}`, null, admin)).data.page;
    ok(pg && pg.requests.map(r => r.path).join() === '/api/series,/api/series/nope/thumbnail' && pg.requests[1].start >= 0 && pg.requests.every(r => r.group === lib.id),
      `a page: its requests in order, each with when it began (${pg && pg.requests.map(r => r.path + '@' + r.start).join(', ')})`);
    const one = (await call('GET', `/api/requests/${pg.requests[1].id}`, null, admin)).data.request;
    ok(one.groupInfo && one.groupInfo.id === lib.id && one.groupInfo.page === '#library/all', 'a request knows the page it is part of');
    ok((await call('GET', '/api/requests/pages/999999', null, admin)).status === 404, 'a page no longer kept: not found');
  }

  // Kept: at most THOTH_REQUEST_LOG_SIZE (50)
  for (let i = 0; i < 60; i++) await call('GET', '/api/libraries', null, reader);
  const capped = (await call('GET', '/api/requests?limit=1000', null, admin)).data;
  ok(capped.stats.kept === 50 && capped.size === 50, `only the last ${capped.size} kept (${capped.stats.kept})`);
  ok(capped.stats.lag && capped.stats.lag.maxMs >= 0 && capped.stats.avgMs > 0, 'how blocked the server was (event loop), and the averages');

  // Pause, clear
  await call('POST', '/api/requests/recording', { on: false }, admin);
  await call('GET', '/api/libraries', null, reader);
  const paused = (await call('GET', '/api/requests?user=reader&limit=1', null, admin)).data;
  ok(!paused.recording && paused.items[0].id === capped.items.find(i => i.user === 'reader').id, 'paused: new requests aren’t kept');
  await call('POST', '/api/requests/recording', { on: true }, admin);
  await call('POST', '/api/requests/clear', {}, admin);
  const cleared = (await call('GET', '/api/requests', null, admin)).data, noRoutes = (await call('GET', '/api/requests/routes', null, admin)).data;
  ok(cleared.recording && cleared.stats.kept === 0 && noRoutes.items.length === 0, 'cleared: no requests, no totals; recording again');

  srv.kill();
  console.log(`\nALL ${passed} REQUEST CHECKS PASSED`);
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(0);
})().catch(e => { console.error('✗', e.message); console.error(log.slice(-3000)); if (srv) srv.kill(); process.exit(1); });
