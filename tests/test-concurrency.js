// node tests/test-concurrency.js <app dir> — Many users and tabs at once on a big library and catalog: saving one
// work (an edit, a metadata lookup) or reading progress doesn't make the catalog be worked out again (its answers
// stay cached), the catalog still follows the library (a work renamed to a catalog title is matched, and unmatched
// when renamed back), and with several tabs opening work pages while saves go on, pages and the server stay quick.
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), os = require('os'), assert = require('assert'), crypto = require('crypto');
const APP = path.resolve(process.argv[2]);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'thoth-conc-'));
const DATA = path.join(TMP, 'data');
let passed = 0;
const ok = (c, m) => { assert(c, m); passed++; console.log('  ✓', m); };

/* ---------------- a big library and catalog, written straight to the data folder ---------------- */
// Library works "Lib Work <i>" (20 chapters each; the library's folder is missing, so no scan changes them); the
// catalog's works "Cat Work <n>" on 2 sites, every third one titled as a library work (matched by title)
const SERIES = 1500, PER = 8000;
const id = (...p) => crypto.createHash('sha1').update(p.join('\0')).digest('hex').slice(0, 16);
const shardOf = sid => crypto.createHash('sha1').update(String(sid)).digest('hex').slice(0, 2);
const LIB = 'lib0000000000001', now = new Date().toISOString();
const db = { libraries: { [LIB]: { id: LIB, name: 'Big', root: path.join(TMP, 'no-such-media'), created: now } }, series: {}, books: {}, collections: {}, readlists: {}, settings: { scanIntervalMinutes: 0 },
  metadataSources: {}, catalogSources: {}, catalogMerges: { groups: {} }, catalogSettings: {}, catalogTemplates: [], downloadJobs: {} };
const seriesIds = [], bookIds = [];
for (let i = 0; i < SERIES; i++) {
  const sid = id('s', i), name = 'Lib Work ' + i;
  seriesIds.push(sid);
  db.series[sid] = { id: sid, libraryId: LIB, relPath: name, name, oneshot: false, meta: {}, overrides: {}, created: now, updated: now };
  for (let c = 1; c <= 20; c++) {
    const bid = id('b', i, c); bookIds.push(bid);
    db.books[bid] = { id: bid, seriesId: sid, libraryId: LIB, relPath: `${name}/Chapter ${c}.cbz`, fileName: `Chapter ${c}.cbz`, format: 'cbz', overrides: {}, created: now, index: c - 1, pageCount: 20, meta: {}, size: 1000, fileModified: now, readVersion: 2 };
  }
}
const catTitle = n => (n % 3 === 0 && n / 3 < SERIES ? 'Lib Work ' + n / 3 : 'Cat Work ' + n);
for (let s = 0; s < 2; s++) {
  const src = 'src-conc' + s, dir = path.join(DATA, 'catalog', src);
  db.catalogSources[src] = { type: 'madara', name: 'Site ' + s, baseUrl: `https://site${s}.invalid`, schedule: 'manual', id: src, created: now, enabled: true };
  fs.mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  const works = {}, shards = {};
  for (let n = 0; n < PER; n++) {
    const sid = 'w' + n, chs = 5 + (n % 30);
    works[sid] = { sid, title: catTitle(n), url: `https://site${s}.invalid/manga/${sid}/`, altTitles: ['Other ' + n], authors: ['Author ' + (n % 300)], genres: ['Action', n % 2 ? 'Drama' : 'Comedy'],
      status: 'ongoing', summary: 'About it.', chapterCount: chs, lastChapter: String(chs), lastChapterAt: now, detailAt: now, addedAt: now };
    (shards[shardOf(sid)] = shards[shardOf(sid)] || {})[sid] = { chapters: Array.from({ length: chs }, (_, k) => ({ id: `${sid}-${k}`, n: String(k + 1), t: `Chapter ${k + 1}`, u: `https://site${s}.invalid/manga/${sid}/chapter-${k + 1}/` })), partial: false };
  }
  fs.writeFileSync(path.join(dir, 'works.json'), JSON.stringify({ version: 1, sourceId: src, updatedAt: now, works }));
  for (const [sh, d] of Object.entries(shards)) fs.writeFileSync(path.join(dir, 'chapters', sh + '.json'), JSON.stringify(d));
}
fs.writeFileSync(path.join(DATA, 'library.json'), JSON.stringify(db));

/* ---------------- the server ---------------- */
const PORT = 3982, BASE = `http://127.0.0.1:${PORT}`;
let srv, cookie, log = '';
function start() {
  return new Promise((resolve, reject) => {
    srv = spawn(process.execPath, ['server.js'], { cwd: APP, env: { ...process.env, PORT, HOST: '127.0.0.1', THOTH_NO_SUPERVISOR: '1', THOTH_DATA_DIR: DATA, THOTH_NO_WARM: '1',
      THOTH_CATALOG_WARM_DELAY_MS: '600000', THOTH_CATALOG_LISTS_DELAY_MS: '600000' } });
    srv.stdout.on('data', d => { log += d; if (log.includes('Libraries:')) resolve(); }); srv.stderr.on('data', d => { log += d; });
    srv.on('exit', c => reject(new Error('exit ' + c + log)));
  });
}
const call = async (m, u, b) => {
  const t0 = Date.now();
  const r = await fetch(BASE + u, { method: m, headers: Object.assign({ 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}), body: m === 'GET' ? undefined : JSON.stringify(b || {}) });
  const sc = r.headers.get('set-cookie');
  return { status: r.status, data: await r.json().catch(() => null), cookie: sc ? sc.split(';')[0] : null, cache: r.headers.get('x-thoth-cache'), ms: Date.now() - t0 };
};
const wait = ms => new Promise(r => setTimeout(r, ms));
const work = key => call('GET', '/api/catalog/work?key=' + encodeURIComponent(key));

(async () => {
  await start();
  cookie = (await call('POST', '/api/setup', { username: 'admin', password: 'adminpass1' })).cookie;
  ok(cookie, 'signed in');

  // ---- the catalog follows the library, without being worked out again for every save ----
  const first = await work('src-conc0:w3');
  ok(first.status === 200 && first.data.work.inLibrary && first.data.work.inLibrary.seriesId === seriesIds[1],
    `a catalog work with a library work's title is matched with it (first answer ${first.ms} ms)`);
  const other = await work('src-conc1:w4000');
  ok(other.status === 200 && !other.data.work.inLibrary && other.ms < 1500, `another work's page once the catalog is worked out: quick (${other.ms} ms)`);
  ok((await work('src-conc0:w3')).cache === 'hit', 'asked again: from the catalog cache');
  // Saving one work (as a metadata lookup or an edit does) and reading progress don't change what the catalog shows
  ok((await call('PATCH', '/api/series/' + seriesIds[7], { summary: 'A new summary.' })).status === 200, 'a work edited (summary)');
  ok((await call('PUT', '/api/books/' + bookIds[5] + '/progress', { page: 4 })).status === 200, 'reading progress saved');
  const after = await work('src-conc0:w3');
  ok(after.cache === 'hit', 'the catalog work’s page still comes from the cache: nothing it shows changed');
  // A library work renamed to a catalog work's title: matched at once; renamed back: not matched any more
  const target = 'src-conc0:w4001', title = 'Cat Work 4001';
  ok(!(await work(target)).data.work.inLibrary, `"${title}" isn't in the library`);
  await call('PATCH', '/api/series/' + seriesIds[10], { title });
  const matched = await work(target);
  ok(matched.cache !== 'hit' && matched.data.work.inLibrary && matched.data.work.inLibrary.seriesId === seriesIds[10] && matched.data.work.inLibrary.title === title,
    'a library work renamed to it: the catalog work is in the library now, with its new title');
  const links = await call('GET', '/api/catalog/in-library?series=' + seriesIds[10]);
  ok(links.data.works.some(w => w.key === matched.data.work.key), 'and the library work’s page links to it');
  await call('PATCH', '/api/series/' + seriesIds[10], { title: '' });
  ok(!(await work(target)).data.work.inLibrary, 'renamed back: not matched any more');
  ok((await work('src-conc0:w30')).data.work.inLibrary.seriesId === seriesIds[10], '(and its own catalog work, "Lib Work 10", is matched again)');

  // ---- caches: kept running, and someone reading doesn't drop everyone's answers ----
  ok((await call('POST', '/api/users', { username: 'reader', password: 'readerpass1', role: 'user' })).status < 300, 'a second user');
  const adminCookie = cookie;
  cookie = (await call('POST', '/api/login', { username: 'reader', password: 'readerpass1' })).cookie;
  const readerPage = () => call('GET', '/api/series/' + seriesIds[20]);
  cookie = adminCookie;
  const adminPage = () => call('GET', '/api/series/' + seriesIds[20]);
  await adminPage();
  ok((await adminPage()).cache === 'hit', 'a library work’s page asked again: from the Works cache');
  cookie = (await call('POST', '/api/login', { username: 'reader', password: 'readerpass1' })).cookie;
  await readerPage();
  ok((await call('PUT', '/api/books/' + bookIds[400] + '/progress', { page: 5 })).status === 200, 'the other user reads a chapter of it');
  const readerAfter = await readerPage();
  cookie = adminCookie;
  ok((await adminPage()).cache === 'hit' && readerAfter.cache !== 'hit' && readerAfter.data.books.some(b => b.progress && b.progress.page === 5),
    'their own page is built again with their progress; the administrator’s stays cached');
  const procs = (await call('GET', '/api/processes')).data;
  ok(procs.caches.length >= 4 && procs.caches.every(c => !c.idleCloseMs), `caches aren't closed when idle (${procs.caches.map(c => c.kind + ':' + c.idleCloseMs).join(', ')})`);

  // ---- "Load more" while works are merged: never the same work twice (js/store.js, as the page runs it) ----
  {
    const vm = require('vm');
    const w = (key, sources) => ({ key, title: key, sources: (sources || [key]).map(k => ({ key: k })), versions: [] });
    // 130 works; after the first page, w005 and w010 are merged into one work (g:1, listed where w005 was), so
    // every work after w010 moves up one place
    const names = Array.from({ length: 130 }, (_, i) => 'w' + String(i).padStart(3, '0'));
    let merged = false;
    const list = () => (merged ? names.filter(l => l !== 'w010').map(l => (l === 'w005' ? w('g:1', ['w005', 'w010']) : w(l))) : names.map(l => w(l)));
    const asked = [];
    const ctx = { window: {}, document: { addEventListener() {}, hidden: false }, localStorage: { getItem: () => null, setItem() {} }, setTimeout, clearTimeout, console, URLSearchParams,
      fetch: async u => {
        const q = new URL(u, 'http://x').searchParams, off = Number(q.get('offset')), lim = Number(q.get('limit'));
        asked.push(off + '/' + lim);
        const body = { items: list().slice(off, off + lim), total: list().length, ver: merged ? 'v2' : 'v1' };
        return { ok: true, status: 200, json: async () => body };
      } };
    vm.createContext(ctx); vm.runInContext(fs.readFileSync(path.join(APP, 'js', 'store.js'), 'utf8'), ctx);
    const S = ctx.window.Store;
    const first = await S.catalogPage({}, [], null);
    merged = true;
    const more = await S.catalogPage({}, first.items, first.ver);
    const keys = more.items.map(x => x.key);
    ok(first.items.length === 60 && keys.length === new Set(keys).size && keys.length === 120 && keys.includes('g:1') && !keys.includes('w005') && !keys.includes('w010') && keys.includes('w060') && asked.slice(-2).join() === '60/60,0/120',
      `Load more after a merge: the list read again as far as shown, no work twice, none skipped (${keys.length} works; requests ${asked.join(' ')})`);
    // The same work twice in what comes back (a merge between pages with the same version): one card, the merged one
    const joined = S.joinWorks([w('a'), w('b'), w('c')], [w('g:2', ['b', 'c']), w('d')]);
    ok(joined.map(x => x.key).join() === 'a,g:2,d', `works joined without repeats: a merged work takes its sites' places (${joined.map(x => x.key).join()})`);
  }

  // ---- many tabs at once while works and progress are being saved ----
  let stop = false; const lat = { work: [], series: [], links: [], probe: [] };
  const writer = (async () => { let i = 0; while (!stop) { await call('PATCH', '/api/series/' + seriesIds[(i++ * 13) % SERIES], { summary: 'Edit ' + i }); await wait(300); } })();
  const reader = (async () => { let i = 0; while (!stop) { await call('PUT', '/api/books/' + bookIds[(i++ * 31) % bookIds.length] + '/progress', { page: 1 + (i % 10) }); await wait(200); } })();
  const probe = (async () => { while (!stop) { lat.probe.push((await call('GET', '/api/me')).ms); await wait(150); } })();
  const tabs = Array.from({ length: 6 }, (_, t) => (async () => {
    for (let i = t * 101; !stop; i++) {
      const s = seriesIds[(i * 29) % SERIES];
      lat.work.push((await work(`src-conc${i % 2}:w${(i * 17) % PER}`)).ms);
      lat.series.push((await call('GET', '/api/series/' + s)).ms);
      lat.links.push((await call('GET', '/api/catalog/in-library?series=' + s)).ms);
      await wait(200);
    }
  })());
  await wait(8000); stop = true;
  await Promise.all([writer, reader, probe, ...tabs]);
  const max = a => Math.max(...a), p95 = a => a.slice().sort((x, y) => x - y)[Math.floor(a.length * 0.95)];
  const line = Object.entries(lat).map(([k, a]) => `${k} n=${a.length} p95=${p95(a)} max=${max(a)} ms`).join('; ');
  ok(lat.work.length >= 30 && max(lat.work) < 3000 && max(lat.series) < 3000 && max(lat.links) < 3000, `6 tabs opening work pages while works and progress are saved: every page under 3 s (${line})`);
  ok(max(lat.probe) < 2000, 'the server keeps answering other requests meanwhile (under 2 s)');

  console.log(`\nAll ${passed} concurrency checks passed`);
  srv.kill(); fs.rmSync(TMP, { recursive: true, force: true });
})().catch(e => { console.error('\nFAILED:', e.message, '\n', log.split('\n').slice(-20).join('\n')); try { srv.kill(); } catch {} process.exit(1); });
