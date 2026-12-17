// node tests/test-downloads.js <app dir> — Downloads against fake sites served here (no network): two sites with
// the same work, merged in the catalog. A job downloads the chapters the library lacks as CBZ files (pages in
// order, ComicInfo.xml): each from the first site in the job's order with a whole copy (a broken copy — an error
// page instead of an image, a cut-off image — is replaced by the other site's), a premium chapter from a site
// where it's free, and one premium everywhere waits ("locked", nothing requested). Also: the image checks and
// CBZ writer in process, "best quality", the chapters view, retry, the job's own process and its task.
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs'), path = require('path'), os = require('os'), assert = require('assert');
const APP = path.resolve(process.argv[2]);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'thoth-dl-'));
const DATA = path.join(TMP, 'data'), MEDIA = path.join(TMP, 'media');
const { makeZip, png } = (() => { const src = fs.readFileSync(path.join(__dirname, 'make-comics.js'), 'utf8').replace(/const root = [\s\S]*$/, 'module.exports = { png, makeZip };'); const mod = { exports: {} }; new Function('module', 'require', '__dirname', src)(mod, require, __dirname); return mod.exports; })();
// The library already has "Moon Walk" chapter 1
fs.mkdirSync(path.join(MEDIA, 'Moon Walk'), { recursive: true });
fs.writeFileSync(path.join(MEDIA, 'Moon Walk', 'Chapter 1.cbz'), makeZip([['p.png', png(120, 160, [90, 60, 30], 1)]]));

/* ---------------- the fake sites ---------------- */
const SITE_PORT = 3994, SITE = `http://127.0.0.1:${SITE_PORT}`;
const hits = [];
let outage = false;
// Slow Sea's images: how many are being answered at once (most seen), and the ones held back (Cancel now)
const slow = { now: 0, max: 0, hold: false, held: [] };
// Site A: Moon Walk 1–4 (2: an error page instead of page 2; 3 and 4: premium), Star Road 1 (narrow pages)
// Site B: Moon Walk 1–3, Star Road 1 (wide pages); its images on another "host" path that wants the browser's referer
const WORKS = {
  a: { 'moon-walk': { title: 'Moon Walk', chapters: [1, 2, 3, 4], premium: [3, 4] }, 'star-road': { title: 'Star Road', chapters: [1], premium: [] },
    'sky-ship': { title: 'Sky Ship', chapters: [1, 2], premium: [] }, // (its images fail while `outage` is on)
    'slow-sea': { title: 'Slow Sea', chapters: [1, 2], premium: [], pages: 6 } }, // (6 pages, each image answered after 1.2 s; held while `hold` is on)
  b: { 'moon-walk': { title: 'Moon Walk', chapters: [1, 2, 3], premium: [] }, 'star-road': { title: 'Star Road', chapters: [1], premium: [] } },
  // Site C (crawled for one check, then removed): another work that lists "Moon Walk" among its other titles
  c: { 'sun-walk': { title: 'Sun Walk', alt: 'Moon Walk; Walk of the Sun', chapters: [1], premium: [] } }
};
const COVER_PNG = png(100, 150, [240, 200, 10], 77);
const site = http.createServer((req, res) => {
  const u = new URL(req.url, SITE);
  hits.push(u.pathname);
  const send = (status, body, type = 'text/html') => { res.writeHead(status, { 'Content-Type': type }); res.end(body); };
  if (u.pathname === '/robots.txt') return send(200, 'User-agent: *\nDisallow: /private/\n', 'text/plain');
  let m;
  if ((m = /^\/(a|b|c)\/list$/.exec(u.pathname))) return send(200, Object.keys(WORKS[m[1]]).map(s => `<div class="w"><a href="/${m[1]}/w/${s}">${WORKS[m[1]][s].title}</a></div>`).join(''));
  if ((m = /^\/(a|b|c)\/w\/([\w-]+)$/.exec(u.pathname)) && WORKS[m[1]][m[2]]) {
    const w = WORKS[m[1]][m[2]];
    return send(200, `${w.cover ? `<meta property="og:image" content="${SITE}/${m[1]}/cover/${m[2]}.png">` : ''}<h1>${w.title}</h1>${w.alt ? `<p class="alt">Alternative: ${w.alt}</p>` : ''}<div class="au"><a>Ana Author</a></div><ul>${w.chapters.slice().reverse().map(n => `<li class="c"><a href="/${m[1]}/w/${m[2]}/${n}">Chapter ${n}</a>${w.premium.includes(n) ? '<span class="coin">50</span>' : ''}</li>`).join('')}</ul>`);
  }
  // Chapter pages: three page images in a reader area (lazy-loaded: data-src)
  if ((m = /^\/(a|b)\/w\/([\w-]+)\/(\d+)$/.exec(u.pathname))) {
    const [, s, slug, n] = m;
    const imgs = Array.from({ length: (WORKS[s][slug] || {}).pages || 3 }, (_, i) => i + 1).map(p => s === 'a' ? `/a/img/${slug}/${n}/${p}.png` : `/cdn/${slug}/${n}/${p}.png`);
    return send(200, `<div class="reading-content">${imgs.map(x => `<img src="/loading.gif" data-src="${x}">`).join('')}</div>`);
  }
  if ((m = /^\/(a|b)\/cover\/([\w-]+)\.png$/.exec(u.pathname))) return send(200, COVER_PNG, 'image/png');
  if ((m = /^\/a\/img\/([\w-]+)\/(\d+)\/(\d)\.png$/.exec(u.pathname))) {
    if (m[1] === 'moon-walk' && m[2] === '2' && m[3] === '2') return send(200, '<html>Image not found</html>'); // (served as HTML)
    if (m[1] === 'sky-ship' && outage) return send(404, 'gone for now'); // (a 5xx would be waited out at length)
    if (m[1] === 'slow-sea') {
      slow.now++; slow.max = Math.max(slow.max, slow.now);
      const body = png(120, 170, [30, 20 * Number(m[3]), 150], Number(m[2]) * 10 + Number(m[3]));
      if (slow.hold) return slow.held.push(() => { slow.now--; send(404, 'gone'); });
      // (slow enough for several to overlap: the fetcher starts requests to a site at least 150 ms apart)
      return setTimeout(() => { slow.now--; send(200, body, 'image/png'); }, 1200);
    }
    return send(200, png(120, 170, [200, 20 * Number(m[3]), 20], Number(m[2]) * 10 + Number(m[3])), 'image/png');
  }
  if ((m = /^\/cdn\/([\w-]+)\/(\d+)\/(\d)\.png$/.exec(u.pathname))) {
    if (req.headers.referer !== `${SITE}/b/w/${m[1]}/${m[2]}`) return send(403, 'no referer');
    return send(200, png(200, 280, [20, 20 * Number(m[3]), 200], Number(m[2]) * 10 + Number(m[3])), 'application/octet-stream');
  }
  send(404, 'not found');
});

/* ---------------- Thoth ---------------- */
const PORT = 3993, BASE = `http://127.0.0.1:${PORT}`;
let srv, passed = 0, cookie, log = '';
function start() {
  return new Promise((resolve, reject) => {
    srv = spawn(process.execPath, ['server.js'], { cwd: APP, env: { ...process.env, PORT, HOST: '127.0.0.1', THOTH_DATA_DIR: DATA, THOTH_CATALOG_ALLOW_LOCAL: '1', THOTH_WORKER_IDLE_MS: '1500', THOTH_NO_WARM: '1', THOTH_CATALOG_WARM_DELAY_MS: '600000' } });
    srv.stdout.on('data', d => { log += d; if (log.includes('Libraries:')) resolve(); }); srv.stderr.on('data', d => { log += d; });
    srv.on('exit', c => reject(new Error('exit ' + c + log)));
  });
}
const call = async (m, u, b, c = cookie) => {
  const r = await fetch(BASE + u, { method: m, headers: Object.assign({ 'Content-Type': 'application/json' }, c ? { Cookie: c } : {}), body: m === 'GET' ? undefined : JSON.stringify(b || {}) });
  const sc = r.headers.get('set-cookie');
  return { status: r.status, data: await r.json().catch(() => null), cookie: sc ? sc.split(';')[0] : null };
};
const ok = (c, m) => { assert(c, m); passed++; console.log('  ✓', m); };
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 30000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await wait(150); } throw new Error('timeout waiting'); }
const crawled = async id => until(async () => { const s = (await call('GET', '/api/catalog/sources')).data.sources.find(x => x.id === id); return s && !s.job && (s.lastCrawlAt || s.lastError) && s; }, 60000);
const finished = async id => until(async () => { const j = (await call('GET', `/api/downloads/jobs/${id}`)).data.job; return !j.run && j.lastRunAt && j; }, 90000);

(async () => {
  // ---- in process: image checks, the CBZ writer, file names, schedules ----
  const images = require(path.join(APP, 'library', 'downloads', 'images.js'));
  const p = png(300, 400, [1, 2, 3], 7);
  const c1 = images.checkPage(p, 'image/png');
  ok(c1.ok && c1.width === 300 && c1.height === 400 && c1.ext === 'png', 'a page image: its kind and size read from its header (no image library)');
  ok(!images.checkPage(Buffer.from('<html>Not found</html>'), 'text/html').ok && !images.checkPage(p.slice(0, p.length - 20), 'image/png').ok && !images.checkPage(png(10, 10, [1, 1, 1], 1), 'image/png').ok,
    'refused: a page instead of an image, a cut-off image, a tiny placeholder');
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xc0, 0, 17, 8, 0x02, 0x58, 0x03, 0x20, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]), Buffer.alloc(200), Buffer.from([0xff, 0xd9])]);
  const cj = images.checkPage(jpeg, 'image/jpeg');
  ok(cj.ok && cj.width === 800 && cj.height === 600, `a JPEG's size from its frame header (${cj.width}×${cj.height})`);
  const { writeCbz } = require(path.join(APP, 'library', 'downloads', 'cbz.js'));
  const cbz = path.join(TMP, 'out', 'Chapter 1.cbz');
  writeCbz(cbz, [{ buf: p, ext: 'png' }, { buf: png(300, 400, [9, 9, 9], 2), ext: 'png' }], { series: 'X & Y', number: '1', title: 'Start' });
  const { listEntries, readEntry } = require(path.join(APP, 'library', 'zip.js'));
  const zipped = listEntries ? await listEntries(cbz) : null;
  ok(zipped && zipped.map(e => e.name).join() === '001.png,002.png,ComicInfo.xml', 'CBZ: pages 001, 002… in order and a ComicInfo.xml (read back by Thoth\'s own ZIP reader)');
  const info = (await readEntry(cbz, zipped.find(e => e.name === 'ComicInfo.xml'))).toString();
  ok(/<Series>X &amp; Y<\/Series>/.test(info) && /<PageCount>2<\/PageCount>/.test(info), 'ComicInfo.xml: series (escaped), page count');
  const dl = require(path.join(APP, 'library', 'downloads', 'index.js'));
  ok(dl.chapterFileName({ n: '12', t: 'Chapter 12' }) === 'Chapter 12.cbz' && dl.chapterFileName({ n: '3.5', t: 'The: End?' }) === 'Chapter 3.5 - The End.cbz', 'file names the library way ("Chapter 12.cbz", "Chapter 3.5 - The End.cbz")');
  {
    const names = [['5', 'Oneshot'], ['5', 'One-Shot'], ['5', '(One shot)'], ['5', 'Chapter 5 - Oneshot'], ['6', 'NEW'], ['7', 'Chapter 7: The Gate'], ['8', 'Ch. 8'], ['9', 'Read Online'], [null, 'Oneshot']]
      .map(([n, t]) => dl.chapterFileName({ n, t }));
    ok(names.join('|') === 'Chapter 5.cbz|Chapter 5.cbz|Chapter 5.cbz|Chapter 5.cbz|Chapter 6.cbz|Chapter 7 - The Gate.cbz|Chapter 8.cbz|Chapter 9.cbz|Oneshot.cbz',
      `a site's label ("Oneshot", "New", "Read online") isn't a numbered chapter's name (${names.join(', ')})`);
  }
  // Split chapters: 5 whole on A, 5.1 and 5.2 on B → only one of the two downloaded, the whole one first; 7.5 on A
  // (which has 7 too) is an extra chapter, downloaded as usual
  {
    const L = (...ids) => ids.map(id => ({ sourceId: id.replace('*', ''), u: 'x', pr: id.endsWith('*') }));
    const ch = (n, links, state = null, inLibrary = false) => ({ n, links, state, inLibrary });
    const S = list => { dl.splitChapters(list); return list.map(c => dl.statusOf(c) + (c.covered ? ':' + c.covered.by : '')).join(' '); };
    const fresh = S([ch('5', L('A')), ch('5.1', L('B')), ch('5.2', L('B')), ch('7', L('A', 'B')), ch('7.5', L('A'))]);
    const partsDone = S([ch('5', L('A')), ch('5.1', L('B'), { status: 'done' }), ch('5.2', L('B'))]);
    const wholeDone = S([ch('5', L('A'), null, true), ch('5.1', L('B')), ch('5.2', L('B'))]);
    const premium = S([ch('5', L('A*')), ch('5.1', L('B')), ch('5.2', L('B'))]);
    const failed = S([ch('5', L('A'), { status: 'failed' }), ch('5.1', L('B')), ch('5.2', L('B'))]);
    ok(fresh === 'pending covered:whole covered:whole pending pending' && partsDone === 'covered:parts done pending' && wholeDone === 'done covered:whole covered:whole' &&
      premium === 'covered:parts pending pending' && failed === 'covered:parts pending pending',
      `split chapters: the whole one over its parts; parts when some were downloaded already, or the whole one is premium or failed; parts skipped when the whole one is in the library; an extra 7.5 stays (${[fresh, partsDone, wholeDone, premium, failed].join(' | ')})`);
  }
  const at = new Date(2026, 0, 5, 10, 0).getTime(); // (a Monday)
  const nx = dl.nextRun(dl.cleanSchedule({ type: 'weekly', time: '03:00', days: [3] }), at);
  ok(new Date(nx).getDay() === 3 && new Date(nx).getHours() === 3 && dl.nextRun(dl.cleanSchedule({ type: 'manual' })) === null, 'schedules: the next run on the chosen day and time; manual never');

  // ---- a server, a library, two sources crawled and merged ----
  await new Promise(r => site.listen(SITE_PORT, '127.0.0.1', r));
  await start();
  cookie = (await call('POST', '/api/setup', { username: 'admin', password: 'adminpass1' })).cookie;
  const L = (await call('POST', '/api/libraries', { name: 'Comics', root: MEDIA, metadata: { autoFetch: false } })).data.library.id;
  await until(async () => { const l = (await call('GET', '/api/libraries')).data.libraries[0]; return !l.scanning && l.lastScan; });
  const sel = { item: '.w', workTitle: 'h1', authors: '.au a', chapter: 'ul li.c', chapterLink: 'a@href' };
  const A = (await call('POST', '/api/catalog/sources', { name: 'Site A', type: 'custom', baseUrl: SITE + '/a', gapMs: 100, includeChapters: true, selectors: Object.assign({ listUrl: '/a/list' }, sel) })).data.source;
  const B = (await call('POST', '/api/catalog/sources', { name: 'Site B', type: 'custom', baseUrl: SITE + '/b', gapMs: 100, includeChapters: true, selectors: Object.assign({ listUrl: '/b/list' }, sel) })).data.source;
  await call('POST', `/api/catalog/sources/${A.id}/crawl`, { mode: 'full' }); await crawled(A.id);
  await call('POST', `/api/catalog/sources/${B.id}/crawl`, { mode: 'full' }); await crawled(B.id);
  let moon = (await call('GET', '/api/catalog?q=moon%20walk')).data.items;
  if (moon.length > 1) await call('POST', '/api/catalog/merge', { keys: moon.map(i => i.sources[0].key), primary: moon.find(i => i.sources[0].sourceId === A.id).sources[0].key });
  moon = (await call('GET', '/api/catalog?q=moon%20walk')).data.items;
  ok(moon.length === 1 && moon[0].sources.length === 2, 'the same work on both sites is one catalog entry');

  // ---- a job ----
  ok((await call('POST', '/api/downloads/jobs', { name: 'X', libraryId: L, sourceOrder: [] })).status === 400, 'a job needs a site to download from');
  const job = (await call('POST', '/api/downloads/jobs', { name: 'Moon', libraryId: L, sourceOrder: [A.id, B.id], works: [moon[0].key], schedule: { type: 'daily', time: '04:00' } })).data.job;
  ok(job.worksCount === 1 && job.nextRunAt && job.works[0].chapters === 4 && job.works[0].done === 1, `a job with the work: 4 chapters, 1 already in the library (${JSON.stringify(job.works[0])})`);
  ok((await call('GET', `/api/downloads/for-work?key=${encodeURIComponent(moon[0].sources[1].key)}`)).data.jobs[0].id === job.id, 'a catalog work knows the jobs it is in (by any of its sites)');
  hits.length = 0;
  const r1 = (await call('POST', `/api/downloads/jobs/${job.id}/run`, {})).data;
  ok(r1.status === 'running' || r1.status === 'queued', 'run now');
  const pr = await until(async () => { const x = (await call('GET', '/api/processes')).data; return x.downloads.running && x; }, 10000).catch(() => null);
  // (in the list of every process too, with its memory once it has reported it)
  const dlRow = await until(async () => { const x = (await call('GET', '/api/processes')).data; return (x.all || []).find(r => r.kind === 'download' && r.rss); }, 10000).catch(() => null);
  const done1 = await finished(job.id);
  const folder = path.join(MEDIA, 'Moon Walk');
  const files = fs.readdirSync(folder).sort();
  ok(files.join() === 'Chapter 1.cbz,Chapter 2.cbz,Chapter 3.cbz', `chapters 2 and 3 saved into the work's folder in the library (${files.join(', ')}); chapter 1 was there already`);
  ok(!hits.some(h => /\/a\/w\/moon-walk\/(3|4)$/.test(h)) && !hits.some(h => /^\/a\/w\/moon-walk\/1$/.test(h)), 'premium chapters and chapters the library has: never requested');
  const ch = (await call('GET', `/api/downloads/jobs/${job.id}/work?key=${encodeURIComponent(moon[0].key)}`)).data.work.versions[0].chapters;
  const byN = n => ch.find(c => String(c.n) === String(n));
  ok(byN(2).status === 'done' && byN(2).source === 'Site B' && byN(3).source === 'Site B' && byN(1).inLibrary, `chapter 2: site A's copy is broken (an error page for an image), so site B's; chapter 3: premium on A, free on B (${byN(2).source}, ${byN(3).source})`);
  ok(byN(4).status === 'locked' && done1.counts.done === 2 && done1.counts.locked === 1, `chapter 4: premium on the only site that has it → waits (locked) (${JSON.stringify(done1.counts)})`);
  const z2 = await listEntries(path.join(folder, 'Chapter 2.cbz'));
  ok(z2.map(e => e.name).join() === '001.png,002.png,003.png,ComicInfo.xml', 'a downloaded chapter: its 3 pages in order and ComicInfo.xml');
  ok(pr && pr.downloads.running === 1, 'the run is its own process (shown on the Processes page)');
  ok(dlRow && dlRow.name === job.name && dlRow.pid && dlRow.pid !== pr.server.pid && dlRow.rss > 0 && dlRow.cpuMs != null && pr.all.some(r => r.kind === 'server' && r.pid === pr.server.pid && r.rss > 0),
    `every process in one list: the server and the download run, with memory and CPU (${JSON.stringify(dlRow)})`);
  const tasksNow = (await call('GET', '/api/tasks')).data;
  const tk = tasksNow && (tasksNow.recent || []).find(x => x.kind === 'download');
  ok(tk && tk.status === 'done' && /2 downloaded/.test(tk.summary), `a task with its log (${tk && tk.summary})`);
  // The log: the error that made it change site (with the image's address), the change, and why a site was skipped
  const tlines = tk ? (await call('GET', `/api/tasks/${tk.id}?lines=300`)).data.task.lines : [];
  const ln = re => tlines.find(l => re.test(l));
  ok(ln(/ch\. 2: Site A failed: page \d+ of \d+: .+\(http[^)]+\); changing to Site B/) && ln(/ch\. 2: 3 pages from Site B .* after: Site A: page/) &&
    ln(/ch\. 3: skipping Site A \(premium there\); trying Site B/) && ln(/ch\. 4: locked/),
    `the log says why it changed site and what went wrong:\n    ${tlines.filter(l => /ch\. [234]/.test(l)).join('\n    ')}`);
  await until(async () => (await call('GET', '/api/catalog?q=moon%20walk')).data.items[0], 5000);
  let seen = null;
  const lib = await until(async () => { const s = (await call('GET', `/api/series?library=${L}&q=moon`)).data; seen = s; const x = s && (s.items || []).find(y => /Moon Walk/.test(y.title || y.workTitle || '')); return x && x.booksCount === 3 && x; }, 20000).catch(() => null);
  ok(lib, 'the library is scanned afterwards: the work has 3 chapters' + (lib ? '' : ' — ' + JSON.stringify(seen && seen.items && seen.items.map(i => [i.title, i.booksCount]))));
  // The library work downloaded into is that catalog work, both sites' entries; another work that only shares one of
  // its other titles ("Moon Walk" among Sun Walk's) isn't taken for it
  const moonId = lib && (lib.id || lib.seriesId);
  const tiedNow = await until(async () => { const x = (await call('GET', `/api/catalog/in-library?series=${moonId}`)).data; return x && x.works.length && x.works.every(w => w.by === 'manual') && x; }, 15000).catch(() => null);
  ok(tiedNow && tiedNow.works.length === 1 && tiedNow.works[0].key === moon[0].key, `after the download the library work is matched with its catalog work as by hand (${JSON.stringify(tiedNow && tiedNow.works.map(w => [w.title, w.by]))})`);
  {
    const C = (await call('POST', '/api/catalog/sources', { name: 'Site C', type: 'custom', baseUrl: SITE + '/c', gapMs: 100, includeChapters: true, selectors: Object.assign({ listUrl: '/c/list' }, sel) })).data.source;
    await call('POST', `/api/catalog/sources/${C.id}/crawl`, { mode: 'full' }); await crawled(C.id);
    const sun = (await call('GET', '/api/catalog?q=sun%20walk')).data.items[0];
    const withC = (await call('GET', `/api/catalog/in-library?series=${moonId}`)).data;
    ok(sun && sun.altTitles.includes('Moon Walk') && !sun.inLibrary && withC.works.length === 1, `a work sharing only another title isn't matched with the downloaded work (${JSON.stringify(sun && sun.inLibrary)}; ${withC.works.map(w => w.title).join(', ')})`);
    await call('DELETE', `/api/catalog/sources/${C.id}`);
  }

  // ---- again: nothing new; retry ----
  hits.length = 0;
  await call('POST', `/api/downloads/jobs/${job.id}/run`, {});
  const done2 = await until(async () => { const j = (await call('GET', `/api/downloads/jobs/${job.id}`)).data.job; return !j.run && j.lastRunAt !== done1.lastRunAt && j; });
  ok(/nothing new/.test(done2.lastStatus) && !hits.some(h => /\/(img|cdn)\//.test(h)), `a second run: nothing new to download, no image requested (${done2.lastStatus})`);
  ok((await call('POST', `/api/downloads/jobs/${job.id}/retry`, { key: moon[0].key })).data.retried === 0 && (await call('POST', `/api/downloads/jobs/${job.id}/retry`, { key: moon[0].key, locked: true })).data.retried === 1,
    'retry: only failed chapters unless locked ones are asked for too; the locked chapter is tried again on the next run');

  // ---- best quality ----
  const star = (await call('GET', '/api/catalog?q=star%20road')).data.items;
  if (star.length > 1) await call('POST', '/api/catalog/merge', { keys: star.map(i => i.sources[0].key), primary: star.find(i => i.sources[0].sourceId === A.id).sources[0].key });
  const starKey = (await call('GET', '/api/catalog?q=star%20road')).data.items[0].key;
  const q = (await call('POST', '/api/downloads/jobs', { name: 'Best', libraryId: L, mode: 'quality', sourceOrder: [A.id, B.id], works: [starKey] })).data.job;
  await call('POST', `/api/downloads/jobs/${q.id}/run`, {});
  await finished(q.id);
  const sch = (await call('GET', `/api/downloads/jobs/${q.id}/work?key=${encodeURIComponent(starKey)}`)).data.work.versions[0].chapters[0];
  ok(sch.status === 'done' && sch.source === 'Site B' && sch.width === 200, `best quality: the wider copy (site B, 200 px) over the first site in the order (${sch.source}, ${sch.width}px)`);
  const qt = ((await call('GET', '/api/tasks')).data.recent || []).find(x => x.kind === 'download' && /"Best"/.test(x.title));
  const ql = qt ? (await call('GET', `/api/tasks/${qt.id}?lines=100`)).data.task.lines : [];
  ok(ql.some(l => /best quality: Site A \d+px, Site B 200px → Site B, then Site A \(widest first\)/.test(l)), `best quality: the widths compared and the choice, in the log (${ql.filter(l => /best quality/.test(l)).join(' | ')})`);

  // ---- what's on disk already isn't downloaded again (another job put it there) ----
  hits.length = 0;
  const other = (await call('POST', '/api/downloads/jobs', { name: 'Other', libraryId: L, sourceOrder: [B.id], works: [starKey] })).data.job;
  const otherCh = (await call('GET', `/api/downloads/jobs/${other.id}/work?key=${encodeURIComponent(starKey)}`)).data.work.versions[0].chapters[0];
  ok(otherCh.status === 'done', `a chapter whose file is in the folder already counts as there for another job (${otherCh.status})`);
  await call('POST', `/api/downloads/jobs/${other.id}/run`, {});
  const od = await finished(other.id);
  ok(/nothing new/.test(od.lastStatus) && !hits.some(h => /\/cdn\//.test(h)), `…so its run downloads nothing (${od.lastStatus})`);

  // ---- the catalog knows the jobs; works of several sites listed ----
  const marked = (await call('GET', '/api/catalog?q=star%20road')).data.items[0];
  ok(marked.inJobs && marked.inJobs.map(j => j.name).sort().join() === 'Best,Other', `catalog works carry the jobs they are in (${marked.inJobs && marked.inJobs.map(j => j.name).join(', ')})`);
  const both = (await call('GET', `/api/catalog?sources=${A.id},${B.id}&limit=50`)).data, onlyB = (await call('GET', `/api/catalog?sources=${B.id}&limit=50`)).data;
  ok(both.total === 4 && onlyB.total === 2 && onlyB.items.every(it => it.sources.some(s => s.sourceId === B.id)), 'the works of several sites at once (sources=a,b)');
  const onlyTwo = (await call('GET', `/api/catalog?only=${encodeURIComponent(moon[0].sources[1].key + ',' + starKey + ',nope:1')}&limit=50`)).data;
  ok(onlyTwo.total === 2 && onlyTwo.items.map(it => it.key).sort().join() === [moon[0].key, starKey].sort().join(), 'only=k1,k2: just these works (a site’s entry key finds its work; unknown keys are ignored)');
  // (planning happens in the run's own process: its phase is reported)
  const prog = JSON.parse(fs.readFileSync(path.join(DATA, 'downloads', other.id, 'progress.json'), 'utf8'));
  ok(prog.phase === 'downloading' && prog.total === 0 && prog.status === 'done', 'the run worked out what to download in its own process (nothing, here)');

  // ---- failed chapters retried: one chapter, then the job's others, each in a run of just them, started at once ----
  {
    const skyKey = (await call('GET', '/api/catalog?q=sky%20ship')).data.items[0].key;
    outage = true;
    const fj = (await call('POST', '/api/downloads/jobs', { name: 'Flaky', libraryId: L, sourceOrder: [A.id], works: [skyKey], schedule: { type: 'manual' } })).data.job;
    await call('POST', `/api/downloads/jobs/${fj.id}/run`, {});
    const f1 = await finished(fj.id);
    const chs = async () => (await call('GET', `/api/downloads/jobs/${fj.id}/work?key=${encodeURIComponent(skyKey)}`)).data.work.versions[0].chapters;
    let list = await chs();
    ok(f1.counts.failed === 2 && list.every(c => c.status === 'failed' && c.key), `the site is down: both chapters failed (${JSON.stringify(f1.counts)})`);
    // (a failed chapter normally waits a day before it's tried again: a run now leaves it)
    outage = false; hits.length = 0;
    const one = list.find(c => String(c.n) === '1');
    const r1 = (await call('POST', `/api/downloads/jobs/${fj.id}/retry`, { chapter: one.key, run: true })).data;
    const f2 = await until(async () => { const j = (await call('GET', `/api/downloads/jobs/${fj.id}`)).data.job; return !j.run && j.lastRunAt !== f1.lastRunAt && j; }, 90000);
    list = await chs();
    ok(r1.retried === 1 && (r1.run === 'running' || r1.run === 'queued') && list.find(c => String(c.n) === '1').status === 'done' && list.find(c => String(c.n) === '2').status === 'failed' &&
      hits.some(h => /sky-ship\/1\//.test(h)) && !hits.some(h => /sky-ship\/2/.test(h)),
      `one failed chapter retried: a run of just it starts at once; the other stays failed, not asked for (${list.map(c => c.n + ':' + c.status).join(', ')})`);
    const r2 = (await call('POST', `/api/downloads/jobs/${fj.id}/retry`, { run: true })).data;
    const f3 = await until(async () => { const j = (await call('GET', `/api/downloads/jobs/${fj.id}`)).data.job; return !j.run && j.lastRunAt !== f2.lastRunAt && j; }, 90000);
    const rt = ((await call('GET', '/api/tasks')).data.recent || []).find(x => x.kind === 'download' && /Retry of 1 failed chapter\(s\): "Flaky"/.test(x.title));
    ok(r2.retried === 1 && f3.counts.failed === 0 && f3.counts.done === 2 && fs.readdirSync(path.join(MEDIA, 'Sky Ship')).length === 2 && rt,
      `the job's failed chapters retried: both downloaded now (${JSON.stringify(f3.counts)}); the run is a task of its own ("${rt && rt.title}")`);
    ok((await call('POST', `/api/downloads/jobs/${fj.id}/retry`, { run: true })).data.retried === 0, 'nothing failed: nothing retried, no run started');
    await call('DELETE', `/api/downloads/jobs/${fj.id}`);
  }

  // ---- page images at once per chapter; Cancel now drops the chapters being downloaded ----
  {
    const seaKey = (await call('GET', '/api/catalog?q=slow%20sea')).data.items[0].key;
    const pj = (await call('POST', '/api/downloads/jobs', { name: 'Pages', libraryId: L, sourceOrder: [A.id], works: [seaKey], concurrency: 1, pageConcurrency: 6, maxChapter: 1, schedule: { type: 'manual' } })).data.job;
    ok(pj.pageConcurrency === 6 && (await call('GET', '/api/downloads/jobs')).data.jobs.find(j => j.id === pj.id).pageConcurrency === 6, 'a job keeps its page images at once per chapter (6)');
    slow.max = 0;
    await call('POST', `/api/downloads/jobs/${pj.id}/run`, {});
    const p1 = await finished(pj.id);
    const pt = ((await call('GET', '/api/tasks')).data.recent || []).find(x => x.kind === 'download' && /"Pages"/.test(x.title));
    const pl = pt ? ((await call('GET', `/api/tasks/${pt.id}?lines=50`)).data.task.lines || []).find(l => /download run of/.test(l)) : '';
    // (the site's own setting is 2 at once: with the job's 6, more of one chapter's pages are asked for together)
    ok(p1.counts.done === 1 && slow.max > 2 && slow.max <= 6 && fs.existsSync(path.join(MEDIA, 'Slow Sea', 'Chapter 1.cbz')) && /6 page\(s\) at once each/.test(pl),
      `one chapter's 6 pages fetched up to ${slow.max} at once (the site's own setting: 2) (${pl})`);
    await call('DELETE', `/api/downloads/jobs/${pj.id}`);

    slow.hold = true; slow.held.length = 0;
    const cj = (await call('POST', '/api/downloads/jobs', { name: 'Cancel', libraryId: L, sourceOrder: [A.id], works: [seaKey], pageConcurrency: 6, minChapter: 2, schedule: { type: 'manual' } })).data.job;
    await call('POST', `/api/downloads/jobs/${cj.id}/run`, {});
    await until(async () => slow.held.length >= 3, 30000);
    const t0 = Date.now();
    const st = (await call('POST', `/api/downloads/jobs/${cj.id}/stop`, { force: true })).data;
    const running = (await call('GET', `/api/downloads/jobs/${cj.id}`)).data.job.run;
    const c1 = await until(async () => { const j = (await call('GET', `/api/downloads/jobs/${cj.id}`)).data.job; return !j.run && j.lastRunAt && j; }, 15000);
    const took = Date.now() - t0;
    const chs = (await call('GET', `/api/downloads/jobs/${cj.id}/work?key=${encodeURIComponent(seaKey)}`)).data.work.versions[0].chapters;
    const files = fs.readdirSync(path.join(MEDIA, 'Slow Sea'));
    const ct = ((await call('GET', '/api/tasks')).data.recent || []).find(x => x.kind === 'download' && /"Cancel"/.test(x.title));
    ok(st.stopped && running && running.cancelling && took < 8000 && chs.find(c => String(c.n) === '2').status === 'pending' && files.join() === 'Chapter 1.cbz' &&
      /cancelled: 1 chapter\(s\) being downloaded dropped/.test(c1.lastStatus) && ct && ct.status === 'stopped',
      `Cancel now: the run ends at once (${took} ms; its requests still unanswered), the chapter being downloaded is dropped — no file, not marked failed (${files.join(', ')}; "${c1.lastStatus}")`);
    slow.hold = false; slow.held.splice(0).forEach(f => f());
    await call('DELETE', `/api/downloads/jobs/${cj.id}`);
  }

  // ---- Check chapters: every chapter matched again with the library; what's missing ----
  {
    const moonS = (await call('GET', '/api/series?limit=50')).data.items.find(s => s.title === 'Moon Walk');
    fs.renameSync(path.join(folder, 'Chapter 2.cbz'), path.join(folder, 'Moon Walk c002.cbz')); // (renamed by hand)
    fs.rmSync(path.join(folder, 'Chapter 3.cbz')); // (deleted)
    await call('POST', `/api/libraries/${L}/scan`, {});
    await until(async () => (await call('GET', `/api/series/${moonS.id}`)).data.books.length === 2, 30000);
    const rc = await call('POST', `/api/downloads/jobs/${job.id}/recheck`, {});
    const row = rc.data && rc.data.works[0];
    ok(rc.status === 200 && row && row.relinked.join() === '2' && row.gone.join() === '3' && row.missing.join() === '3' && row.locked.join() === '4' && !row.gaps.length &&
      rc.data.checked.chapters === 4 && rc.data.relinked === 1 && rc.data.gone === 1,
      `Check chapters: a downloaded chapter renamed by hand is found again (2), one deleted is missing and downloaded again next run (3), the locked one listed (4) (${JSON.stringify(row)})`);
    const ch2 = (await call('GET', `/api/downloads/jobs/${job.id}/work?key=${encodeURIComponent(moon[0].key)}`)).data.work.versions[0].chapters;
    ok(ch2.find(c => c.n === '3' || c.n === 3).status === 'pending' && ch2.find(c => String(c.n) === '2').status === 'done', 'its chapters as the check left them: 3 waiting to be downloaded, 2 still downloaded');
    ok((await call('POST', `/api/downloads/jobs/nope/recheck`, {})).status === 404, 'Check chapters of a job that doesn’t exist: 404');
    fs.renameSync(path.join(folder, 'Moon Walk c002.cbz'), path.join(folder, 'Chapter 2.cbz')); // (as before for what follows)
  }

  // ---- a duplicate work merged into another (File management → Merge): the jobs still know what the library has ----
  {
    const skyKey = (await call('GET', '/api/catalog?q=sky%20ship')).data.items[0].key;
    const sky = path.join(MEDIA, 'Sky Ship'), copyDir = path.join(MEDIA, 'Sky Copy'), airDir = path.join(MEDIA, 'Airship');
    fs.mkdirSync(copyDir); fs.mkdirSync(airDir);
    for (const f of fs.readdirSync(sky)) fs.renameSync(path.join(sky, f), path.join(copyDir, f)); // (the downloads' folder, under another name)
    fs.rmdirSync(sky);
    fs.copyFileSync(path.join(copyDir, 'Chapter 1.cbz'), path.join(airDir, 'Chapter 1.cbz'));     // (the work it duplicates: chapter 1 only)
    await call('POST', `/api/libraries/${L}/scan`, {});
    const copyW = await until(async () => (await call('GET', '/api/files/works?q=sky%20copy')).data.works.find(w => w.books === 2), 30000);
    const airW = await until(async () => (await call('GET', '/api/files/works?q=airship')).data.works.find(w => w.books === 1), 30000);
    await call('POST', '/api/catalog/matches', { key: skyKey, series: copyW.id }); // (matched by hand with the duplicate)
    const mj = (await call('POST', '/api/downloads/jobs', { name: 'Merged', libraryId: L, sourceOrder: [A.id], works: [skyKey], schedule: { type: 'manual' } })).data.job;
    const view = async () => (await call('GET', `/api/downloads/jobs/${mj.id}/work?key=${encodeURIComponent(skyKey)}`)).data.work.versions[0].chapters;
    ok((await view()).every(c => c.status === 'done'), 'before: the job finds both chapters in the duplicate work');
    const mg = (await call('POST', '/api/files/merge?wait=1', { target: airW.id, sources: [copyW.id], deleteSources: true })).data;
    ok(mg.status === 'done' && mg.moved === 1 && mg.skipped === 1 && !fs.existsSync(copyDir) && fs.readdirSync(airDir).filter(f => /\.cbz$/.test(f)).length === 2, 'merged: the duplicate’s missing chapter moved, its folder deleted');
    const it = (await call('GET', '/api/catalog?q=sky%20ship')).data.items[0];
    ok(it.inLibrary && it.inLibrary.seriesId === airW.id, `the catalog work is matched with the kept work now (${JSON.stringify(it.inLibrary)})`);
    const after = await view();
    const rc = (await call('POST', `/api/downloads/jobs/${mj.id}/recheck`, {})).data;
    ok(after.every(c => c.status === 'done') && rc.missing === 0 && !rc.works.length, `after the merge the job still has every chapter (${after.map(c => c.n + ':' + c.status).join(', ')}); Check chapters finds nothing missing`);
    hits.length = 0;
    await call('POST', `/api/downloads/jobs/${mj.id}/run`, {});
    const md = await finished(mj.id);
    ok(/nothing new/.test(md.lastStatus) && !fs.existsSync(sky) && !fs.existsSync(copyDir), `…and its run downloads nothing again, into no other folder (${md.lastStatus})`);
    await call('DELETE', `/api/downloads/jobs/${mj.id}`);
  }

  // ---- a work matched by title only, merged into a work with another name (that has its own catalog match): its
  // download job keeps downloading into the kept work. Then deleting the kept work: with its files, downloaded again;
  // taken out of its jobs, not ----
  {
    WORKS.a['deep-lake'] = { title: 'Deep Lake', chapters: [1, 2, 3], premium: [] };
    WORKS.a['abyss-lake'] = { title: 'Abyss Lake', chapters: [1], premium: [] };
    const deepDir = path.join(MEDIA, 'Deep Lake'), abyssDir = path.join(MEDIA, 'Abyss Lake');
    fs.mkdirSync(deepDir); fs.mkdirSync(abyssDir);
    fs.writeFileSync(path.join(deepDir, 'Chapter 1.cbz'), makeZip([['p.png', png(120, 160, [9, 9, 90], 31)]]));
    fs.writeFileSync(path.join(abyssDir, 'Chapter 1.cbz'), makeZip([['p.png', png(120, 160, [9, 9, 91], 32)]]));
    await call('POST', `/api/libraries/${L}/scan`, {});
    await call('POST', `/api/catalog/sources/${A.id}/crawl`, { mode: 'full' }); await crawled(A.id);
    const deepW = await until(async () => (await call('GET', '/api/files/works?q=deep%20lake')).data.works[0], 30000);
    const abyssW = await until(async () => (await call('GET', '/api/files/works?q=abyss%20lake')).data.works[0], 30000);
    const deepKey = (await until(async () => (await call('GET', '/api/catalog?q=deep%20lake')).data.items[0])).key;
    const abyssKey = (await until(async () => (await call('GET', '/api/catalog?q=abyss%20lake')).data.items[0])).key;
    await call('POST', '/api/catalog/matches', { key: abyssKey, series: abyssW.id }); // (the kept work: tied to its own catalog work)
    const deepIt = await until(async () => { const i = (await call('GET', '/api/catalog?q=deep%20lake')).data.items[0]; return i && i.inLibrary && i; });
    ok(deepIt.inLibrary.seriesId === deepW.id && deepIt.inLibrary.by === 'title', `before: "Deep Lake" is matched with its library work by title (${JSON.stringify(deepIt.inLibrary)})`);
    const mg = (await call('POST', '/api/files/merge?wait=1', { target: abyssW.id, sources: [deepW.id], deleteSources: true })).data;
    ok(mg.status === 'done' && !fs.existsSync(deepDir), 'merged into "Abyss Lake": the other folder deleted');
    const now = (await call('GET', '/api/catalog?q=deep%20lake')).data.items[0];
    ok(now.inLibrary && now.inLibrary.seriesId === abyssW.id, `the title match is kept: "Deep Lake" is matched with the kept work, whose title is another (${JSON.stringify(now.inLibrary)})`);
    const lj = (await call('POST', '/api/downloads/jobs', { name: 'Lake', libraryId: L, sourceOrder: [A.id], works: [deepKey], schedule: { type: 'manual' } })).data.job;
    await call('POST', `/api/downloads/jobs/${lj.id}/run`, {});
    const l1 = await finished(lj.id);
    const lsAbyss = () => fs.readdirSync(abyssDir).filter(f => f.endsWith('.cbz')).sort().join();
    ok(lsAbyss() === 'Chapter 1.cbz,Chapter 2.cbz,Chapter 3.cbz' && !fs.existsSync(deepDir), `new chapters downloaded into the kept work, no new "Deep Lake" work made (${lsAbyss()}; ${l1.lastStatus})`);

    // Deleting it: the jobs that keep it up to date are listed
    await until(async () => (await call('GET', `/api/series/${abyssW.id}`)).data.books.length === 3, 30000);
    const jobsOf = (await call('GET', `/api/series/${abyssW.id}/download-jobs`)).data;
    ok(jobsOf.version.some(j => j.jobId === lj.id && j.key === deepKey) && jobsOf.work.some(j => j.jobId === lj.id), `the delete dialog knows the job that keeps the work up to date (${jobsOf.version.map(j => j.name).join(', ')})`);
    const abyssTitle = (await call('GET', `/api/series/${abyssW.id}`)).data.series.title;
    const del1 = (await call('POST', `/api/series/${abyssW.id}/delete`, { mode: 'files', scope: 'version', confirm: abyssTitle })).data;
    ok(del1.deletedBooks === 3 && del1.redownload === 2 && !del1.unfollowed.length && (await call('GET', `/api/downloads/jobs/${lj.id}`)).data.job.worksCount === 1,
      `deleted with its files: the job forgets the 2 chapters it had downloaded, and keeps the work (${JSON.stringify({ books: del1.deletedBooks, redownload: del1.redownload })})`);
    await call('POST', `/api/downloads/jobs/${lj.id}/run`, {});
    const l2 = await finished(lj.id);
    const lsDeep = () => fs.existsSync(deepDir) ? fs.readdirSync(deepDir).filter(f => f.endsWith('.cbz')).sort().join() : '(none)';
    ok(lsDeep() === 'Chapter 1.cbz,Chapter 2.cbz,Chapter 3.cbz', `…so its next run downloads it again, whole (${lsDeep()}; ${l2.lastStatus})`);
    const deep2 = await until(async () => (await call('GET', '/api/files/works?q=deep%20lake')).data.works.find(w => w.books === 3), 30000);
    const deepTitle = (await call('GET', `/api/series/${deep2.id}`)).data.series.title;
    const del2 = (await call('POST', `/api/series/${deep2.id}/delete`, { mode: 'files', scope: 'version', confirm: deepTitle, unfollow: true })).data;
    ok(del2.deletedBooks === 3 && del2.unfollowed.length === 1 && del2.unfollowed[0].jobId === lj.id && (await call('GET', `/api/downloads/jobs/${lj.id}`)).data.job.worksCount === 0,
      `deleted and taken out of the job that kept it up to date (${JSON.stringify(del2.unfollowed)})`);
    ok((await call('POST', `/api/series/${deep2.id}/delete`, { mode: 'files', confirm: 'nope', unfollow: true })).status >= 400, 'a wrong title: nothing deleted, nothing taken out');
    await call('DELETE', `/api/downloads/jobs/${lj.id}`);
  }

  // ---- editing, removing ----
  const ed = (await call('PATCH', `/api/downloads/jobs/${job.id}`, { name: 'Moon (edited)', versions: ['base', 'colored'], minChapter: 2 })).data.job;
  ok(ed.name === 'Moon (edited)' && ed.versions.join() === 'base,colored' && ed.minChapter === 2 && ed.worksCount === 1, 'a job edited (name, versions, chapter range)');
  ok(ed.combined === 'any', 'versions of several types at once: downloaded when any of their types is ticked, unless set otherwise');
  const ed2 = (await call('PATCH', `/api/downloads/jobs/${job.id}`, { combined: 'all' })).data.job;
  const ed3 = (await call('PATCH', `/api/downloads/jobs/${job.id}`, { combined: 'bogus' })).data.job;
  ok(ed2.combined === 'all' && ed2.versions.join() === 'base,colored' && ed3.combined === 'any', 'the rule for versions of several types can be changed (an unknown value means "any")');
  await call('DELETE', `/api/downloads/jobs/${job.id}/work?key=${encodeURIComponent(moon[0].key)}`);
  ok((await call('GET', `/api/downloads/jobs/${job.id}`)).data.job.worksCount === 0, 'a work taken out of a job (its files stay)');
  ok(fs.existsSync(path.join(folder, 'Chapter 2.cbz')), '…its files are still in the library');
  ok((await call('DELETE', `/api/downloads/jobs/${job.id}`)).status === 200 && (await call('GET', `/api/downloads/jobs/${job.id}`)).status === 404, 'a job deleted');
  // ---- a site's entry set Colored by hand: that version downloaded into its own folder; covers saved ----
  WORKS.a['twin-star'] = { title: 'Twin Star', chapters: [1, 2], premium: [], cover: true };
  WORKS.b['twin-star'] = { title: 'Twin Star', chapters: [1, 2], premium: [], cover: true };
  fs.mkdirSync(path.join(MEDIA, 'Twin Star'), { recursive: true });
  fs.writeFileSync(path.join(MEDIA, 'Twin Star', 'Chapter 1.cbz'), makeZip([['p.png', png(120, 160, [9, 60, 30], 3)]]));
  await call('POST', `/api/libraries/${L}/scan`, {});
  await call('POST', `/api/catalog/sources/${A.id}/crawl`, { mode: 'full' }); await crawled(A.id);
  await call('POST', `/api/catalog/sources/${B.id}/crawl`, { mode: 'full' }); await crawled(B.id);
  let twin = (await call('GET', '/api/catalog?q=twin%20star')).data.items;
  const twinA = twin.flatMap(i => i.sources).find(s => s.sourceId === A.id).key, twinB = twin.flatMap(i => i.sources).find(s => s.sourceId === B.id).key;
  if (twin.length > 1 || twin[0].sources.length < 2) await call('POST', '/api/catalog/merge', { keys: [twinA, twinB], primary: twinA });
  const setEd = await call('PUT', '/api/catalog/work/edition', { key: twinA, source: twinB, editions: ['colored'] });
  twin = (await call('GET', '/api/catalog?q=twin%20star')).data.items;
  const twinItem = twin.find(i => (i.versions || []).length);
  ok(setEd.status === 200 && twinItem && twinItem.versions.map(v => v.edition).join() === 'base,colored', `Site B's entry set Colored by hand: the work has a Regular and a Colored version (${twinItem ? twinItem.versions.map(v => v.edition + ':' + v.sources.join('/')).join(', ') : JSON.stringify(setEd.data)})`);
  const tj = (await call('POST', '/api/downloads/jobs', { name: 'Twin', libraryId: L, sourceOrder: [A.id, B.id], works: [twinItem.key], versions: ['base', 'colored'], schedule: { type: 'manual' } })).data.job;
  ok(tj.saveCover === true, 'a job saves the works’ covers into their folders unless told not to');
  hits.length = 0;
  await call('POST', `/api/downloads/jobs/${tj.id}/run`, {});
  const tdone = await finished(tj.id);
  const regDir = path.join(MEDIA, 'Twin Star'), colDir = path.join(MEDIA, 'Twin Star (Colored)');
  const regFiles = fs.readdirSync(regDir).sort(), colFiles = fs.existsSync(colDir) ? fs.readdirSync(colDir).sort() : [];
  ok(regFiles.filter(f => f.endsWith('.cbz')).join() === 'Chapter 1.cbz,Chapter 2.cbz' && colFiles.filter(f => f.endsWith('.cbz')).join() === 'Chapter 1.cbz,Chapter 2.cbz',
    `the Regular chapters from Site A into "Twin Star", the Colored ones from Site B into "Twin Star (Colored)" (${regFiles.join(', ')} | ${colFiles.join(', ')}; ${tdone.lastStatus})`);
  ok(hits.includes('/b/w/twin-star/1') && !hits.includes('/a/w/twin-star/1'), 'the Colored chapter 1 came from Site B (the Regular one was in the library already)');
  ok(regFiles.includes('cover.png') && colFiles.includes('cover.png') && fs.readFileSync(path.join(colDir, 'cover.png')).equals(COVER_PNG), 'the work’s cover saved into each folder as cover.png');
  const twinSeries = await until(async () => { const r = (await call('GET', '/api/series?limit=50')).data.items.find(s => s.title === 'Twin Star'); return r && r.coverSource === 'folder' && r; }, 20000);
  ok(twinSeries, 'the library scan afterwards uses it as the work’s folder cover');
  fs.writeFileSync(path.join(colDir, 'cover.png'), png(10, 10, [1, 1, 1], 5)); // (one of its own now: kept)
  const mine = fs.readFileSync(path.join(colDir, 'cover.png'));
  await call('POST', `/api/downloads/jobs/${tj.id}/run`, { full: true }); await until(async () => { const j = (await call('GET', `/api/downloads/jobs/${tj.id}`)).data.job; return !j.run && j.lastRunAt !== tdone.lastRunAt && j; }, 90000);
  ok(fs.readFileSync(path.join(colDir, 'cover.png')).equals(mine), 'a folder that has a cover keeps it');

  // ---- Save missing covers: no chapter downloaded, a cover into every folder without one ----
  fs.rmSync(path.join(colDir, 'cover.png'));
  hits.length = 0;
  const tPrev = (await call('GET', `/api/downloads/jobs/${tj.id}`)).data.job.lastRunAt;
  await call('POST', `/api/downloads/jobs/${tj.id}/run`, { covers: true });
  const tCov = await until(async () => { const j = (await call('GET', `/api/downloads/jobs/${tj.id}`)).data.job; return !j.run && j.lastRunAt !== tPrev && j; }, 90000);
  ok(fs.existsSync(path.join(colDir, 'cover.png')) && fs.readFileSync(path.join(colDir, 'cover.png')).equals(COVER_PNG) && fs.readFileSync(path.join(regDir, 'cover.png')).equals(COVER_PNG),
    `Save missing covers: the folder without one gets the site's cover, the other keeps its own (${tCov.lastStatus})`);
  ok(/^1 of 1 missing cover/.test(tCov.lastStatus) && !hits.some(h => /\/w\//.test(h)), `…and no chapter is downloaded (${tCov.lastStatus}; ${hits.join(' ')})`);

  // ---- the matched library work's metadata and cover (matchedMeta) ----
  const twinReg = (await call('GET', '/api/series?limit=50')).data.items.find(s => s.title === 'Twin Star' && (s.edition || 'base') === 'base');
  await call('PATCH', `/api/series/${twinReg.id}`, { summary: 'Two stars, one story.', authors: 'Lib Writer', genres: 'Drama', publisher: 'Lib Press', year: '2019' });
  const MY_COVER = png(40, 60, [250, 120, 10], 9);
  const up = await call('POST', `/api/series/${twinReg.id}/cover`, { upload: 'data:image/png;base64,' + MY_COVER.toString('base64') });
  fs.rmSync(path.join(regDir, 'Chapter 2.cbz')); fs.rmSync(path.join(regDir, 'cover.png')); fs.rmSync(path.join(colDir, 'cover.png'));
  await call('POST', `/api/libraries/${L}/scan`, {});
  await until(async () => (await call('GET', `/api/series/${twinReg.id}`)).data.books.length === 1, 30000);
  const mj = (await call('POST', '/api/downloads/jobs', { name: 'Twin meta', libraryId: L, sourceOrder: [A.id, B.id], works: [twinItem.key], versions: ['base', 'colored'], matchedMeta: true, schedule: { type: 'manual' } })).data.job;
  ok(up.status === 200 && mj.matchedMeta === true && tj.matchedMeta === false, 'a job can use the matched library work’s metadata (off unless asked)');
  await call('POST', `/api/downloads/jobs/${mj.id}/run`, {});
  const mdone = await finished(mj.id);
  const z = await listEntries(path.join(regDir, 'Chapter 2.cbz')).catch(() => null);
  const mInfo = z ? (await readEntry(path.join(regDir, 'Chapter 2.cbz'), z.find(e => e.name === 'ComicInfo.xml'))).toString() : '';
  ok(/<Summary>Two stars, one story\.<\/Summary>/.test(mInfo) && /<Writer>Lib Writer<\/Writer>/.test(mInfo) && /<Genre>Drama<\/Genre>/.test(mInfo) && /<Publisher>Lib Press<\/Publisher>/.test(mInfo) && /<Year>2019<\/Year>/.test(mInfo) && !/Ana Author/.test(mInfo),
    `the chapter's ComicInfo has the library work's summary, authors, genres, publisher and year, not the site's (${mdone.lastStatus}; ${mInfo.replace(/\s+/g, ' ').slice(0, 400)})`);
  ok(fs.readFileSync(path.join(regDir, 'cover.png')).equals(MY_COVER) && fs.readFileSync(path.join(colDir, 'cover.png')).equals(MY_COVER),
    'the library work’s own cover saved into its folder and its Colored version’s, not the site’s');

  await call('POST', '/api/users', { username: 'bob', password: 'bobpass12' });
  const bob = (await call('POST', '/api/login', { username: 'bob', password: 'bobpass12' }, null)).cookie;
  ok((await call('GET', '/api/downloads/jobs', null, bob)).status === 403, 'only administrators see and run downloads');

  console.log(`\nALL ${passed} DOWNLOAD CHECKS PASSED`);
  srv.kill(); site.close();
  setTimeout(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} process.exit(0); }, 500);
})().catch(e => { console.error('FAILED:', e.message); console.error(log.slice(-3000)); try { srv.kill(); } catch {} site.close(); process.exit(1); });
