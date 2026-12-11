// node tests/test-catalog.js <app dir> — External catalog against fake sites served here (no network):
// a Madara-theme site, a site read with custom selectors and a site behind bot protection. Crawling (robots.txt,
// chapter lists, updates), the crawler process, the catalog (search, filters, "in library", missing chapters),
// merging the same work across sources (suggestions), covers, and the HTML/robots helpers.
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs'), path = require('path'), os = require('os'), assert = require('assert');
const APP = path.resolve(process.argv[2]);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'thoth-cat-'));
const DATA = path.join(TMP, 'data'), MEDIA = path.join(TMP, 'media');
const { makeZip, png } = (() => { const src = fs.readFileSync(path.join(__dirname, 'make-comics.js'), 'utf8').replace(/const root = [\s\S]*$/, 'module.exports = { png, makeZip };'); const mod = { exports: {} }; new Function('module', 'require', '__dirname', src)(mod, require, __dirname); return mod.exports; })();
const book = f => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, makeZip([['p.png', png(10, 15, [90, 60, 30], 1)]])); };
// The library already has "Blue Moon" chapters 1 and 2
book(path.join(MEDIA, 'Blue Moon', 'Chapter 1.cbz')); book(path.join(MEDIA, 'Blue Moon', 'Chapter 2.cbz'));
book(path.join(MEDIA, 'Quiet Harbor', 'Chapter 1.cbz')); // (a library work no catalog work matches: Library matches)

/* ---------------- the fake sites ---------------- */
const SITE_PORT = 3998, SITE = `http://127.0.0.1:${SITE_PORT}`;
const hits = [];
let extraChapter = false;
const madaraWorks = {
  'blue-moon': { title: 'Blue Moon', alt: 'Luna Azul, 青い月', genres: ['Fantasy', 'Sci Fi'], chapters: [1, 2, 3, 4], ajax: false },
  'red-sun': { title: 'Red Sun', alt: '', genres: ['Action'], chapters: [1, 2], ajax: true },
  'green-field': { title: 'Green Field', alt: '', genres: ['Drama'], chapters: [1], ajax: false },
  'yellow-star': { title: 'Yellow Star', alt: '', genres: ['Comedy'], chapters: [1, 2], ajax: false, extra: true } // only in /wp-sitemap.xml, once extraSitemap is on
};
let extraSitemap = false, sitemapChange = false; // sitemapChange: the works sitemap lists a new chapter of Blue Moon
// Slow work pages (to see several read at once): requests in flight, and when each work page was asked for
let slowWorks = false, inFlight = 0, maxInFlight = 0; const workHits = [];
const listed = () => Object.keys(madaraWorks).filter(s => !madaraWorks[s].extra);
const madaraItem = slug => `<div class="page-item-detail"><div class="item-thumb"><a href="${SITE}/madara/manga/${slug}/"><img data-src="${SITE}/img/${slug}.png" src="x.gif"></a></div><div class="post-title"><h3><a href="${SITE}/madara/manga/${slug}/">${madaraWorks[slug].title}</a></h3></div></div>`;
function madaraWork(slug) {
  const w = madaraWorks[slug];
  const chs = w.chapters.concat(extraChapter && slug === 'blue-moon' ? [5] : []);
  // (Green Field's chapters are named the messy way: the number twice and the views inside the link)
  const name = n => (slug === 'green-field' ? `Ch. 00${n} - Ch. ${n} <i>1.2k views</i>` : `Chapter ${n}`);
  const list = `<ul class="main version-chap">${chs.slice().reverse().map(n => `<li class="wp-manga-chapter"><a href="${SITE}/madara/manga/${slug}/chapter-${n}/">${name(n)}</a><span class="chapter-release-date"><i>Jan ${n}, 2025</i></span>${slug === 'blue-moon' && n === 4 ? '<i class="fas fa-lock"></i>' : ''}</li>`).join('')}</ul>`; // (Blue Moon's chapter 4: locked)
  return `<html><head><meta property="og:title" content="${w.title}"></head><body><div class="post-title"><h1>${w.title}</h1></div>
    <div class="summary_image"><img data-src="${SITE}/img/${slug}.png"></div>
    <div class="post-content_item"><div class="summary-heading"><h5>Alternative</h5></div><div class="summary-content">${w.alt}</div></div>
    <div class="post-content_item"><div class="summary-heading"><h5>Author(s)</h5></div><div class="summary-content"><div class="author-content"><a href="#">Ana Author</a></div></div></div>
    <div class="genres-content">${w.genres.map(g => `<a href="#">${g}</a>`).join(', ')}</div>
    <div class="post-status"><div class="post-content_item"><div class="summary-heading"><h5>Status</h5></div><div class="summary-content">OnGoing</div></div></div>
    <div class="summary__content"><p>About ${w.title}.</p></div>
    <div id="manga-chapters-holder" data-id="${slug}">${w.ajax ? '' : list}</div></body></html>`;
}
let m0, imgHits = 0, coverHits = 0, pgHits = 0, ogFixed = false;
const ogHits = [];
// A chapter page: a gray picture of blocks chosen by `seed` (the same seed at another size is the same picture)
function pagePng(seed, w, h) {
  let s = [...String(seed)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
  const rnd = () => { s = (s * 1103515245 + 12345) >>> 0; return s / 4294967296; };
  const cols = 6, rows = 9, cells = Array.from({ length: cols * rows }, () => Math.floor(rnd() * 256));
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw[y * (w + 1) + 1 + x] = cells[Math.floor(y * rows / h) * cols + Math.floor(x * cols / w)];
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(require('zlib').crc32(td) >>> 0); return Buffer.concat([len, td, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', require('zlib').deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
// Chapter compare: "Moon Gate" on three sites. B has the same chapters as A, at another size, with a cover page
// first and an end page last of its own, and its chapter 1 is gone (404); C is another work under the same title
const PG_PAGES = {
  a: n => Array.from({ length: 8 }, (_, i) => `ch${n}-p${i}`),
  b: n => ['b-cover'].concat(Array.from({ length: 8 }, (_, i) => `ch${n}-p${i}`), ['b-end']),
  c: n => Array.from({ length: 8 }, (_, i) => `other${n}-p${i}`)
};
const site = http.createServer((req, res) => {
  const u = new URL(req.url, SITE);
  hits.push(req.method + ' ' + u.pathname + u.search);
  const send = (status, body, type = 'text/html') => { res.writeHead(status, { 'Content-Type': type }); res.end(body); };
  if (u.pathname === '/robots.txt') return send(200, `User-agent: *\nDisallow: /custom/private/\nSitemap: ${SITE}/sitemap_index.xml\n`, 'text/plain');
  // Sitemaps: an index → the works sitemap (works and their chapters), and one that lists tags (skipped)
  if (u.pathname === '/sitemap_index.xml') return send(200, `<?xml version="1.0"?><sitemapindex><sitemap><loc>${SITE}/manga-sitemap.xml</loc></sitemap><sitemap><loc>${SITE}/tag-sitemap.xml</loc></sitemap></sitemapindex>`, 'application/xml');
  if (u.pathname === '/manga-sitemap.xml') return send(200, `<?xml version="1.0"?><urlset>${listed().map(s => `<url><loc>${SITE}/madara/manga/${s}/</loc><lastmod>2025-01-0${s.length % 9 + 1}</lastmod></url>` + madaraWorks[s].chapters.concat(sitemapChange && s === 'blue-moon' ? [9] : []).map(n => `<url><loc>${SITE}/madara/manga/${s}/chapter-${n}/</loc></url>`).join('')).join('')}</urlset>`, 'application/xml');
  // A sitemap robots.txt doesn't name (found by looking in the usual places)
  if (u.pathname === '/wp-sitemap.xml' && extraSitemap) return send(200, `<?xml version="1.0"?><urlset><url><loc>${SITE}/madara/manga/yellow-star/</loc></url></urlset>`, 'application/xml');
  if (u.pathname === '/tag-sitemap.xml') return send(200, `<urlset><url><loc>${SITE}/tag/action/</loc></url></urlset>`, 'application/xml');
  if (u.pathname === '/') return send(200, `<html><head><title>Fake Scans - Read manga</title><meta property="og:site_name" content="Fake Scans"><link rel="icon" href="/favicon.png"></head><body class="wp-manga-template">${madaraItem('blue-moon')}</body></html>`);
  if (u.pathname === '/favicon.png') return send(200, png(16, 16, [10, 200, 10], 4), 'image/png');
  // A slow copy of the list (the crawl lasts long enough to restart the server meanwhile); its works are the Madara ones
  if (u.pathname.startsWith('/slow/')) { setTimeout(() => send(200, u.pathname === '/slow/manga/' ? `<div>${listed().map(madaraItem).join('')}</div>` : '<div></div>'), 400); return; }
  // Covers: the same picture on two sites (JPEG here, a bigger PNG there) under different titles, and another one
  if ((m0 = /^\/cv\/([\w.-]+\.(jpg|png))$/.exec(u.pathname))) { coverHits++; return send(200, fs.readFileSync(path.join(__dirname, 'fixtures', 'covers', m0[1])), m0[2] === 'png' ? 'image/png' : 'image/jpeg'); }
  if (u.pathname === '/cv/list-a') return send(200, '<div class="v"><a href="/cv/w/night">Night Road</a><img src="/cv/star-240.jpg"></div><div class="v"><a href="/cv/w/tree">Lone Tree</a><img src="/cv/other-240.jpg"></div>');
  if (u.pathname === '/cv/list-b') return send(200, '<div class="v"><a href="/cv/w/hoshi">Hoshi no Michi</a><img src="/cv/star-300.png"></div>');
  if ((m0 = /^\/cv\/w\/(\w+)$/.exec(u.pathname))) return send(200, `<h1>${{ night: 'Night Road', tree: 'Lone Tree', hoshi: 'Hoshi no Michi' }[m0[1]] || '?'}</h1>`);
  if ((m0 = /^\/pg\/list-([abc])$/.exec(u.pathname))) return send(200, `<div class="v"><a href="/pg/w/${m0[1]}">Moon Gate</a></div>`);
  if ((m0 = /^\/pg\/w\/([abc])$/.exec(u.pathname))) return send(200, `<h1>Moon Gate</h1><ul>${[2, 1].map(n => `<li class="c"><a href="/pg/w/${m0[1]}/${n}">Chapter ${n}</a></li>`).join('')}</ul>`);
  if ((m0 = /^\/pg\/w\/([abc])\/(\d)$/.exec(u.pathname))) {
    if (m0[1] === 'b' && m0[2] === '1') return send(404, 'gone');
    return send(200, `<div class="reading-content">${PG_PAGES[m0[1]](m0[2]).map((p, i) => `<img src="/pg/i/${m0[1]}/${m0[2]}/${i}.png">`).join('')}</div>`);
  }
  if ((m0 = /^\/pg\/i\/([abc])\/(\d)\/(\d+)\.png$/.exec(u.pathname))) {
    pgHits++;
    const seed = PG_PAGES[m0[1]](m0[2])[Number(m0[3])];
    return seed ? send(200, m0[1] === 'b' ? pagePng(seed, 150, 225) : pagePng(seed, 200, 300), 'image/png') : send(404, 'no');
  }
  // A site whose title selector catches the status label ("On going") on some works' pages
  if (u.pathname === '/og/list') return send(200, '<div class="v"><a href="/og/w/sun-gate">Sun Gate</a></div><div class="v"><a href="/og/w/star-path-48213">On going</a></div>');
  if (u.pathname === '/og/w/sun-gate') { ogHits.push(u.pathname); return send(200, '<h1>Sun Gate</h1>'); }
  if (u.pathname === '/og/w/star-path-48213') { ogHits.push(u.pathname); return send(200, `<span class="st">${ogFixed ? 'Star Path Ragnarok' : 'On going'}</span><h1>Star Path</h1>`); }
  if (u.pathname.startsWith('/img/')) imgHits++;
  if (u.pathname.startsWith('/img/')) return send(200, png(20, 30, [200, 20, 20], 3), 'image/png');
  // Madara: two list pages, then the last page repeats (as such sites do)
  if (u.pathname === '/madara/manga/' && u.searchParams.get('m_orderby')) return send(200, `<div class="c-page">${madaraItem('blue-moon')}${madaraItem('red-sun')}</div>`);
  if (/^\/madara\/manga\/page\/\d+\/$/.test(u.pathname)) return send(200, `<div class="c-page">${madaraItem('green-field')}</div>`);
  let m;
  if ((m = /^\/madara\/manga\/([\w-]+)\/ajax\/chapters\/$/.exec(u.pathname)) && req.method === 'POST') {
    const w = madaraWorks[m[1]];
    return send(200, `<ul>${w.chapters.map(n => `<li class="wp-manga-chapter"><a href="${SITE}/madara/manga/${m[1]}/chapter-${n}/">Chapter ${n}</a></li>`).join('')}</ul>`);
  }
  if ((m = /^\/madara\/manga\/([\w-]+)\/$/.exec(u.pathname)) && madaraWorks[m[1]]) {
    if (!slowWorks) return send(200, madaraWork(m[1]));
    workHits.push(Date.now()); inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    setTimeout(() => { inFlight--; send(200, madaraWork(m[1])); }, 200); return; // (faster than the pause)
  }
  // Custom site: one list page; one work's page is not allowed by robots.txt
  if (u.pathname === '/custom/list') {
    if (u.searchParams.get('p') !== '1') return send(200, '<div class="list"></div>');
    return send(200, `<div class="list"><div class="item"><a href="/custom/w/blue-moon">Blue Moon</a></div><div class="item"><a href="/custom/private/secret">Secret</a></div></div>`);
  }
  if (u.pathname === '/custom/w/blue-moon') return send(200, `<meta property="og:image" content="/img/custom-blue-moon.png"><h1 class="t">Blue Moon</h1><div class="genres"><span>Fantasy</span><span>Science Fiction</span></div><ol class="chs"><li><a href="/custom/w/blue-moon/6">Ep. 6</a></li><li><a href="/custom/w/blue-moon/5">Ep. 5</a></li></ol>`);
  // Chapters behind a tab that loads them; genres in a tab that's only hidden
  if (u.pathname === '/tabs/list') return send(200, '<div class="w"><a href="/tabs/work">Tabbed Work</a></div>');
  if (u.pathname === '/tabs-sitemap.xml') return send(200, `<?xml version="1.0"?><urlset><url><loc>${SITE}/tabs/work</loc><lastmod>2025-01-01</lastmod></url></urlset>`, 'application/xml');
  if (u.pathname === '/tabs/work') return send(200, '<h1 class="t">Tabbed Work</h1><nav><button class="info-tab">Info</button><button class="ch-tab" data-url="/tabs/work/chapters">Chapters</button></nav><div class="info" style="display:none"><span class="g">Mystery</span></div><div id="tab-body"></div>');
  if (u.pathname === '/tabs/work/chapters') return send(200, '<ul><li class="c"><a href="/tabs/c2">Chapter 2</a></li><li class="c"><a href="/tabs/c1">Chapter 1</a></li></ul>');
  // Titles with noise and version markers: one work in three versions
  const VER = { a: 'Night Sky (Official) - engsub', b: 'Night Sky [AI ANIMATION]', c: 'Night Sky (Raw) Uncensored - Version Site', d: 'Night Sky (Official Colored)' };
  if (u.pathname === '/ver/list') return send(200, Object.keys(VER).map(k => `<div class="v"><a href="/ver/w/${k}">${VER[k]}</a></div>`).join(''));
  // One site listing the same work twice, at different points (up to chapter 2, up to chapter 3)
  if (u.pathname === '/copy/list') return send(200, '<div class="v"><a href="/copy/w/a">Star Road</a></div><div class="v"><a href="/copy/w/b">Star Road</a></div>');
  if ((m0 = /^\/copy\/w\/([ab])$/.exec(u.pathname))) return send(200, '<h1>Star Road</h1><ul>' + [1, 2, 3].slice(0, m0[1] === 'a' ? 2 : 3).map(n => `<li class="c"><a href="/copy/w/${m0[1]}/${n}">Chapter ${n}</a></li>`).join('') + '</ul>');
  if ((m0 = /^\/ver\/w\/(\w)$/.exec(u.pathname)) && VER[m0[1]]) return send(200, `<h1>${VER[m0[1]]}</h1><ul><li class="c"><a href="/ver/w/${m0[1]}/1">Chapter 1</a></li></ul>`);
  // A chapter list that loads more as it's scrolled: 2 in the page, the rest from a JSON API with a cursor
  if (u.pathname === '/scroll/list') return send(200, '<div class="w"><a href="/scroll/series/blade">Blade</a></div>');
  if (u.pathname === '/scroll/series/blade') return send(200, '<h1>Blade</h1><div class="cl-scroll"><ul><li class="c"><a href="/scroll/series/blade/chapter-6">Chapter 6</a></li><li class="c"><a href="/scroll/series/blade/chapter-5">Chapter 5</a></li></ul></div>');
  if (u.pathname === '/api/scroll/blade/chapters') {
    const all = [6, 5, 4, 3, 2, 1], at = u.searchParams.get('cursor') ? all.indexOf(Number(Buffer.from(u.searchParams.get('cursor'), 'base64').toString())) : 0;
    const part = all.slice(at, at + 2);
    const next = all[at + 2] ? Buffer.from(String(all[at + 2])).toString('base64') : null;
    return send(200, JSON.stringify({ data: part.map(n => ({ number: n, title: 'Chapter ' + n, isLocked: n === 6, createdAt: '2025-01-0' + n + 'T00:00:00Z' })), nextCursor: next }), 'application/json');
  }
  // Sitemaps: an index with a works sitemap and a chapters sitemap (all 6 chapters; the page shows 2)
  if (u.pathname === '/scroll-sitemap.xml') return send(200, `<?xml version="1.0"?><sitemapindex><sitemap><loc>${SITE}/scroll-works-sitemap.xml</loc></sitemap><sitemap><loc>${SITE}/scroll-chapter-sitemap.xml</loc></sitemap></sitemapindex>`, 'application/xml');
  if (u.pathname === '/scroll-works-sitemap.xml') return send(200, `<?xml version="1.0"?><urlset><url><loc>${SITE}/scroll/series/blade</loc></url></urlset>`, 'application/xml');
  if (u.pathname === '/scroll-chapter-sitemap.xml') return send(200, `<?xml version="1.0"?><urlset>${[1, 2, 3, 4, 5, 6].map(n => `<url><loc>${SITE}/scroll/series/blade/chapter-${n}</loc><lastmod>2025-02-0${n}</lastmod></url>`).join('')}</urlset>`, 'application/xml');
  // A site that tags its titles ("[Moon Exclusive]"): the same Blue Moon as on the Madara site, same author
  if (u.pathname === '/tag/list') return send(200, '<div class="w"><a href="/tag/blue">Blue Moon [Moon Exclusive]</a></div>');
  if (u.pathname === '/tag/blue') return send(200, '<h1>Blue Moon [Moon Exclusive]</h1><div class="author"><a>Ana Author</a></div><ul><li class="c"><a href="/tag/blue/7">Chapter 7</a></li></ul>');
  // A site behind bot protection
  if (u.pathname.startsWith('/guarded')) return send(403, '<html><title>Just a moment...</title><div id="cf-chl-widget"></div></html>');
  send(404, 'not found');
});

/* ---------------- Thoth ---------------- */
const PORT = 3997, BASE = `http://127.0.0.1:${PORT}`;
let srv, passed = 0, cookie, log = '';
async function stopServer() {
  // The server and its child (not the independent crawls). On Windows killing it is abrupt: changes of the
  // last moments (saved every 300 ms) would be lost, so wait a little first, as a real restart would.
  await wait(1000);
  let child = null;
  try { child = (await call('GET', '/api/processes')).data.server.pid; } catch {}
  await new Promise(r => { srv.removeAllListeners('exit'); srv.on('exit', r); srv.kill(); });
  if (child && child !== srv.pid) await until(async () => { try { process.kill(child, 0); return false; } catch { return true; } }, 30000);
  log = '';
}
function start() {
  return new Promise((resolve, reject) => {
    srv = spawn(process.execPath, ['server.js'], { cwd: APP, env: { ...process.env, PORT, HOST: '127.0.0.1', THOTH_DATA_DIR: DATA, THOTH_CATALOG_ALLOW_LOCAL: '1', THOTH_WORKER_IDLE_MS: '1500', THOTH_NO_WARM: '1' } });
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
async function until(fn, ms = 30000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await wait(100); } throw new Error('timeout waiting'); }
const crawled = async id => until(async () => { const s = (await call('GET', '/api/catalog/sources')).data.sources.find(x => x.id === id); return s && !s.job && (s.lastCrawlAt || s.lastError) && s; }, 60000);

(async () => {
  // ---- helpers (in process) ----
  const { parse } = require(path.join(APP, 'library', 'catalog', 'html.js'));
  const d = parse('<ul class="a b"><li><a href="/x" title="T">One &amp; Two</a></li><li class="z"><a href=/y>Three</a></li></ul><p>x<p>y');
  ok(d.select('ul.a > li a').length === 2 && d.first('li.z a').attr('href') === '/y' && d.first('a[title=T]').text() === 'One & Two' && d.select('p').length === 2,
    'HTML reader: selectors (classes, child, attributes), entities, unclosed tags');
  const { parseRobots, robotsAllows } = require(path.join(APP, 'library', 'catalog', 'fetcher.js'));
  const rules = parseRobots('User-agent: *\nDisallow: /*/search\nDisallow: /*/*/*/list?title_no=*&page=1\nAllow: /wp-admin/admin-ajax.php\nDisallow: /wp-admin/');
  const can = p => robotsAllows(rules, 'https://s.example' + p);
  ok(can('/en/genres') && !can('/en/search?q=a') && can('/en/a/b/list?title_no=1') && !can('/en/a/b/list?title_no=1&page=1') && can('/en/a/b/list?title_no=1&page=2') && can('/wp-admin/admin-ajax.php') && !can('/wp-admin/x'),
    'robots.txt: wildcards, prefixes, the longest rule wins');
  {
    const { createFetcher } = require(path.join(APP, 'library', 'catalog', 'fetcher.js'));
    let delay = null, now = 0, most = 0; const starts = [];
    const srv2 = http.createServer((req, res) => {
      if (req.url === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(delay == null ? 'User-agent: *\nDisallow:' : `User-agent: *\nCrawl-delay: ${delay}`); }
      starts.push(Date.now()); now++; most = Math.max(most, now);
      setTimeout(() => { now--; res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<p>ok</p>'); }, 400); // (faster than the 600 ms pause)
    });
    await new Promise(r => srv2.listen(3982, '127.0.0.1', r));
    const f1 = createFetcher({ gapMs: 600, parallel: 4, allowLocal: true });
    const t0 = Date.now();
    await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(i => f1.get(`http://127.0.0.1:3982/p${i}`)));
    const took = Date.now() - t0;
    ok(most >= 3 && most <= 4 && took < 2600 && f1.stats.active === 0 && f1.stats.waiting === 0, `fetcher: up to 4 requests to a site at once, each lane pausing between its requests (${most} at once; 8 pages in ${took} ms; one at a time, one per pause, would take ≥ 4600 ms)`);
    delay = 0.4; now = 0; most = 0; starts.length = 0;
    const f2 = createFetcher({ gapMs: 200, parallel: 4, allowLocal: true });
    await Promise.all([1, 2, 3].map(i => f2.get(`http://127.0.0.1:3982/q${i}`)));
    const apart = starts.slice(1).map((t, i) => t - starts[i]);
    ok(most === 1 && apart.every(g => g >= 380) && f2.limits().crawlDelay === 0.4, `robots.txt Crawl-delay: one request at a time, that far apart (${apart.join(', ')} ms)`);
    srv2.close();
  }

  await new Promise(r => site.listen(SITE_PORT, '127.0.0.1', r));
  await start();
  cookie = (await call('POST', '/api/setup', { username: 'admin', password: 'adminpass1' })).cookie;
  const L = (await call('POST', '/api/libraries', { name: 'Comics', root: MEDIA, metadata: { autoFetch: false } })).data.library.id;
  await until(async () => { const l = (await call('GET', '/api/libraries')).data.libraries[0]; return !l.scanning && l.lastScan; });
  await call('POST', '/api/users', { username: 'bob', password: 'bobpass12' });
  const bob = (await call('POST', '/api/login', { username: 'bob', password: 'bobpass12' }, null)).cookie;

  // ---- sources ----
  ok((await call('POST', '/api/catalog/sources', { name: 'Bad', type: 'madara', baseUrl: 'ftp://x' })).status === 400, 'a source needs a web address');
  ok((await call('POST', '/api/catalog/sources', { name: 'X', type: 'madara', baseUrl: SITE + '/madara' }, bob)).status === 403, 'only admins add sources');
  const madara = (await call('POST', '/api/catalog/sources', { name: 'Madara site', type: 'madara', baseUrl: SITE + '/madara', languages: 'en', gapMs: 200 })).data.source;
  const custom = (await call('POST', '/api/catalog/sources', { name: 'Custom site', type: 'custom', baseUrl: SITE, gapMs: 200,
    selectors: { listUrl: '/custom/list?p={page}', item: '.list .item', workTitle: 'h1.t', genres: '.genres span', chapter: 'ol.chs li', chapterLink: 'a@href' } })).data.source;
  const guarded = (await call('POST', '/api/catalog/sources', { name: 'Guarded', type: 'madara', baseUrl: SITE + '/guarded', gapMs: 200 })).data.source;
  const test = (await call('POST', '/api/catalog/sources/test', madara)).data.test;
  ok(test.firstPageCount === 2 && test.work && test.work.title === 'Blue Moon' && test.work.chapterCount === 4, `“Test” shows what the settings find (${test.firstPageCount} works, first: ${test.work && test.work.title}, ${test.work && test.work.chapterCount} chapters)`);
  ok(test.listed.length === 2 && test.listed.every(w => w.url && w.title), 'the list’s works come back to choose from');
  // The works chosen (from the list, or an address typed), each read on its own; one on another site is refused
  const chosen = (await call('POST', '/api/catalog/sources/test', Object.assign({}, madara, { workUrls: [test.listed[1].url, SITE + '/madara/manga/green-field/', 'https://example.org/manga/x/'], listed: test.listed }))).data.test;
  const byUrl = u => chosen.tested.find(x => x.url === u) || {};
  ok(chosen.tested.length === 3 && !chosen.listed.length && byUrl(test.listed[1].url).title === test.listed[1].title && byUrl(test.listed[1].url).chapterCount > 0 &&
    byUrl(SITE + '/madara/manga/green-field/').title === 'Green Field' && byUrl(SITE + '/madara/manga/green-field/').chapterCount === 1 && Array.isArray(byUrl(SITE + '/madara/manga/green-field/').missing) &&
    /not on this source/.test(byUrl('https://example.org/manga/x/').error || ''),
    `Test of chosen works: each read with what's missing (${chosen.tested.map(x => (x.title || x.url) + ':' + (x.error ? 'error' : x.chapterCount + ' ch, missing ' + x.missing.join('/'))).join('; ')})`);

  // ---- crawling ----
  await call('POST', `/api/catalog/sources/${madara.id}/crawl`, { mode: 'full' });
  const running = await until(async () => { const p = (await call('GET', '/api/processes')).data; return p.catalog.crawls.length && p.catalog.crawls[0].pid && p; });
  ok(running.catalog.crawls[0].pid !== running.server.pid, `each crawl is its own process (pid ${running.catalog.crawls[0].pid})`);
  const crawlRow = await until(async () => ((await call('GET', '/api/processes')).data.all || []).find(r => r.kind === 'crawl' && r.rss), 10000).catch(() => null);
  ok(crawlRow && crawlRow.name === 'Madara site' && crawlRow.pid === running.catalog.crawls[0].pid, `the crawl in the list of every process, with its memory (${JSON.stringify(crawlRow)})`);
  let s1 = await crawled(madara.id);
  ok(s1.works === 3 && s1.lastStats.listed === 3 && s1.lastStats.errors === 0 && s1.lastStats.chapters === 7, `Madara site: every list page read, 3 works, 7 chapters (${JSON.stringify(s1.lastStats)})`);
  ok(hits.includes('GET /robots.txt') && hits.some(h => h.startsWith('POST /madara/manga/red-sun/ajax/chapters/')), 'robots.txt read first; chapters loaded the theme’s other way when the page has none');
  const greenKey = (await call('GET', '/api/catalog?q=green')).data.items[0].key;
  const greenCh = (await call('GET', `/api/catalog/work?key=${encodeURIComponent(greenKey)}`)).data.work.sources[0].chapterList[0];
  ok(greenCh.t === 'Chapter 1' && greenCh.n === '1' && /views/.test(greenCh.raw || ''), `chapter names standardized like the renamer's ("${greenCh.raw}" → "${greenCh.t}")`);
  const blueSrc = (await call('GET', `/api/catalog/work?key=${encodeURIComponent((await call('GET', '/api/catalog?q=blue')).data.items.find(i => i.sources[0].sourceId === madara.id).key)}`)).data.work.sources[0];
  ok(blueSrc.chapterList.find(c => c.n === '4').pr === true && blueSrc.chapterList.filter(c => c.pr).length === 1 && blueSrc.premium === 1 && s1.lastStats.premium === 1, 'a locked (premium) chapter is marked as not available now');
  // The crawl as a task, with its own log file
  const crawlTask = await until(async () => (await call('GET', '/api/tasks')).data.recent.find(x => x.kind === 'crawl' && x.title.includes('Madara site')));
  ok(crawlTask.status === 'done' && /listed/.test(crawlTask.summary), `the crawl is listed as a task (${crawlTask.title}: ${crawlTask.summary})`);
  const logs = (await call('GET', '/api/logs?kind=crawl')).data.logs;
  const logText = (await call('GET', `/api/logs/${crawlTask.log}`)).data.lines.join('\n');
  ok(logs.some(l => l.name === crawlTask.log) && /work\(s\) listed/.test(logText) && /works read/.test(logText), 'its log file is on the Logs page, written by the crawler (works listed, works read)');
  const dl = await fetch(`${BASE}/api/logs/${crawlTask.log}?download=1`, { headers: { Cookie: cookie } });
  ok(dl.status === 200 && /attachment/.test(dl.headers.get('content-disposition') || '') && (await dl.text()).startsWith('# Crawl of'), 'a log can be downloaded');
  ok((await call('GET', '/api/logs/..%2Fconfig.json')).status === 404 && (await call('GET', '/api/logs', null, bob)).status === 403, 'only log files can be read, and only by administrators');
  // ---- site files (robots.txt, sitemaps) and pages for the wizard's picker ----
  const sf = (await call('GET', `/api/catalog/sources/${madara.id}/files`)).data;
  ok(sf.robots === SITE + '/robots.txt', 'a source’s site files: its robots.txt address');
  const rb = (await call('GET', `/api/catalog/sources/${madara.id}/file?url=${encodeURIComponent(SITE + '/robots.txt')}`)).data.file;
  ok(rb.found && /Disallow: \/custom\/private\//.test(rb.text) && rb.sitemaps.some(x => x.loc === SITE + '/sitemap_index.xml') && rb.hash, 'robots.txt read now: its text and the sitemaps it names');
  const smx = (await call('GET', `/api/catalog/sources/${madara.id}/file?url=${encodeURIComponent(SITE + '/sitemap_index.xml')}`)).data.file;
  const smw = (await call('GET', `/api/catalog/sources/${madara.id}/file?url=${encodeURIComponent(SITE + '/manga-sitemap.xml')}`)).data.file;
  ok(smx.sitemaps.length === 2 && smw.urlCount >= 10 && smw.urls[0].loc.startsWith(SITE + '/madara/manga/'), `a sitemap read now: the sitemaps it lists (${smx.sitemaps.length}) and its addresses (${smw.urlCount})`);
  ok((await call('GET', `/api/catalog/sources/${madara.id}/file?url=${encodeURIComponent('https://example.org/sitemap.xml')}`)).status === 400 && (await call('GET', `/api/catalog/sources/${madara.id}/files`, null, bob)).status === 403,
    'only the source’s own site, and only for administrators');
  const live = (await call('GET', `/api/catalog/preview?url=${encodeURIComponent(SITE + '/madara/manga/blue-moon/')}`)).data.page;
  ok(live && /Blue Moon/.test(live.source) && !live.html && live.url === SITE + '/madara/manga/blue-moon/', 'a page for the picker: as the site sends it (the wizard shows it with its images and styles)');
  const pv = (await call('GET', `/api/catalog/preview?url=${encodeURIComponent(SITE + '/madara/manga/blue-moon/')}&inert=1`)).data.page;
  ok(pv && /Blue Moon/.test(pv.html) && !/<script/i.test(pv.html) && /Content-Security-Policy/.test(pv.html) && /data-src="http:\/\/127\.0\.0\.1:3998\/img\/blue-moon\.png"/.test(pv.html) && !/ src="http:/.test(pv.html),
    'a page for the picker is made inert: no scripts, nothing the browser would load from the site (images become placeholders)');
  ok((await call('GET', `/api/catalog/preview?url=${encodeURIComponent('ftp://x')}`)).status === 400, 'the preview takes only web addresses');
  // ---- clicks to make before collecting ----
  // (fullChapters off: here only the clicks may bring the chapters; the automatic completion would find the tab's
  // address by itself, see test-crawl-rules)
  const tabbed = { name: 'Tabbed', type: 'custom', baseUrl: SITE, includeChapters: true, fullChapters: false, selectors: { listUrl: '/tabs/list', item: 'div.w', workTitle: 'h1.t', genres: 'span.g', chapter: 'li.c' } };
  const noClick = (await call('POST', '/api/catalog/sources/test', tabbed)).data.test;
  const withClick = (await call('POST', '/api/catalog/sources/test', Object.assign({}, tabbed, { actions: { work: [{ selector: 'button.info-tab', mode: 'add' }], chapters: [{ selector: 'button.ch-tab', mode: 'add' }] } }))).data.test;
  ok(noClick.work.chapterCount === 0 && withClick.work.chapterCount === 2 && withClick.work.genres.join() === 'Mystery',
    `a click before collecting: the chapters behind a tab are read (${noClick.work.chapterCount} → ${withClick.work.chapterCount}); a tab that only hides content needs nothing loaded`);
  const pvClick = (await call('GET', `/api/catalog/preview?url=${encodeURIComponent(SITE + '/tabs/work')}&actions=${encodeURIComponent(JSON.stringify([{ selector: 'button.info-tab', mode: 'add' }, { selector: 'button.ch-tab', mode: 'open' }, { selector: '#nope', mode: 'add' }]))}`)).data.page;
  ok(pvClick.actions.map(a => a.result).join() === 'inPage,opened,notFound' && pvClick.url === SITE + '/tabs/work/chapters' && /Chapter 2/.test(pvClick.source),
    `the wizard's preview makes the clicks the same way and says what each did (${pvClick.actions.map(a => a.result).join(', ')})`);
  const saved = (await call('POST', '/api/catalog/sources', Object.assign({}, tabbed, { actions: { chapters: [{ selector: 'button.ch-tab', mode: 'sideways' }, { selector: '' }] } }))).data.source;
  ok(saved.actions.chapters.length === 1 && saved.actions.chapters[0].mode === 'add' && !saved.actions.work, 'a source keeps its clicks (cleaned: empty ones dropped, unknown modes made "add")');
  await call('DELETE', `/api/catalog/sources/${saved.id}`);
  // The clicks in real crawls, also when they're added after a first crawl and the next one is an update
  const tsrc = (await call('POST', '/api/catalog/sources', Object.assign({}, tabbed, { listing: 'sitemap', sitemaps: [SITE + '/tabs-sitemap.xml'], workPattern: '/tabs/*/' }))).data.source;
  await call('POST', `/api/catalog/sources/${tsrc.id}/crawl`, { mode: 'full' });
  let tc = await crawled(tsrc.id);
  const chOf = async () => (await call('GET', `/api/catalog/work?key=${encodeURIComponent((await call('GET', `/api/catalog?source=${tsrc.id}`)).data.items[0].key)}`)).data.work.sources[0].chapterList.length;
  const ch0 = await chOf();
  ok(tc.works === 1 && ch0 === 0, `without the click, a crawl finds no chapters on that site (${tc.works} work(s), ${ch0} chapter(s))`);
  await call('PATCH', `/api/catalog/sources/${tsrc.id}`, { actions: { chapters: [{ selector: 'button.ch-tab', mode: 'add' }] } });
  await call('POST', `/api/catalog/sources/${tsrc.id}/crawl`, { mode: 'update' });
  tc = await crawled(tsrc.id);
  ok(await chOf() === 2 && tc.lastStats.read === 1, `after adding the click, the next update reads the work again with it (${await chOf()} chapters; its sitemap hadn't changed)`);
  await call('DELETE', `/api/catalog/sources/${tsrc.id}`);
  // ---- scrolling to load more: the requests the page makes, followed from the first page on ----
  const scrolled = { name: 'Scroller', type: 'custom', baseUrl: SITE, includeChapters: true, selectors: { listUrl: '/scroll/list', item: 'div.w', workTitle: 'h1', chapter: 'li.c' },
    actions: { chapters: [{ kind: 'scroll', selector: 'div.cl-scroll', loads: [SITE + '/api/scroll/blade/chapters?limit=2&sort=desc&cursor=' + Buffer.from('4').toString('base64')] }] } };
  const noScroll = (await call('POST', '/api/catalog/sources/test', Object.assign({}, scrolled, { actions: {} }))).data.test;
  const withScroll = (await call('POST', '/api/catalog/sources/test', scrolled)).data.test;
  ok(noScroll.work.chapterCount === 2 && withScroll.work.chapterCount === 6 && withScroll.work.firstChapters.some(c => String(c.n) === '4'),
    `scrolling a list to load more: the page's requests are followed from the first page (${noScroll.work.chapterCount} → ${withScroll.work.chapterCount} chapters)`);
  const ss = (await call('POST', '/api/catalog/sources', scrolled)).data.source;
  ok(ss.actions.chapters[0].kind === 'scroll' && ss.actions.chapters[0].loads.length === 1, 'a source keeps its scrolls (and the request they make)');
  await call('POST', `/api/catalog/sources/${ss.id}/crawl`, { mode: 'full' });
  await crawled(ss.id);
  const blade = (await call('GET', `/api/catalog/work?key=${encodeURIComponent((await call('GET', `/api/catalog?source=${ss.id}`)).data.items[0].key)}`)).data.work.sources[0].chapterList;
  ok(blade.length === 6 && blade.find(c => c.n === '6').pr === true && blade.find(c => c.n === '1').u === SITE + '/scroll/series/blade/chapter-1',
    'a crawl reads them too: chapters from the answers, linked like the page’s own links, locked ones marked');
  await call('DELETE', `/api/catalog/sources/${ss.id}`);
  // ---- chapter sitemaps: every chapter, also the ones the page doesn't show ----
  const smsrc = (await call('POST', '/api/catalog/sources', { name: 'Chapter sitemaps', type: 'custom', baseUrl: SITE, includeChapters: true, listing: 'sitemap', sitemaps: [SITE + '/scroll-sitemap.xml'], workPattern: '/scroll/series/*', selectors: { workTitle: 'h1', chapter: 'li.c' } })).data.source;
  await call('POST', `/api/catalog/sources/${smsrc.id}/crawl`, { mode: 'full' });
  const smDone = await crawled(smsrc.id);
  const smCh = (await call('GET', `/api/catalog/work?key=${encodeURIComponent((await call('GET', `/api/catalog?source=${smsrc.id}`)).data.items[0].key)}`)).data.work.sources[0].chapterList;
  ok(smCh.length === 6 && smCh.find(c => c.n === '1').t === 'Chapter 1' && smCh.find(c => c.n === '1').d === '2025-02-01' && smDone.lastStats.sitemaps.chapters === 6,
    `the chapters sitemap gives every chapter, also those the work's page doesn't show (page 2 → ${smCh.length}; ${smDone.lastStats.sitemaps.chapters} chapter addresses)`);
  await call('DELETE', `/api/catalog/sources/${smsrc.id}`);
  // ---- text an administrator says isn't part of titles ----
  const tagged = (await call('POST', '/api/catalog/sources', { name: 'Tagged', type: 'custom', baseUrl: SITE, includeChapters: true, selectors: { listUrl: '/tag/list', item: 'div.w', workTitle: 'h1', authors: '.author a', chapter: 'li.c' } })).data.source;
  await call('POST', `/api/catalog/sources/${tagged.id}/crawl`, { mode: 'full' });
  await crawled(tagged.id);
  await new Promise(r => setTimeout(r, 2500)); // (the server notices the end and merges what's certain)
  const taggedKey = (await call('GET', `/api/catalog?source=${tagged.id}`)).data.items[0];
  ok(/Moon Exclusive/.test(taggedKey.title) && taggedKey.sources.length === 1 && (await call('GET', '/api/catalog/title-cleanup')).data.remove.length === 0, 'a site\'s tag in a title keeps the work apart from the same work elsewhere');
  ok((await call('PUT', '/api/catalog/title-cleanup', { remove: ['x'] }, bob)).status === 403, 'only administrators set it');
  const cleaned = (await call('PUT', '/api/catalog/title-cleanup', { remove: ['[moon exclusive]', '', ' '] })).data;
  const blueNow = (await call('GET', `/api/catalog?source=${tagged.id}`)).data.items[0];
  ok(cleaned.remove.length === 1 && cleaned.affected === 1 && cleaned.merged >= 1 && blueNow.title === 'Blue Moon' && blueNow.sources.some(x => x.sourceId === madara.id),
    `text listed as not part of titles is removed (any case), and the work is merged with the same one elsewhere (${cleaned.affected} title changed, ${cleaned.merged} merged)`);
  await call('PUT', '/api/catalog/title-cleanup', { remove: [] });
  await call('DELETE', `/api/catalog/sources/${tagged.id}`);
  // ---- titles: noise taken out, versions recognized and grouped like a library's ----
  const vsrc = (await call('POST', '/api/catalog/sources', { name: 'Version Site', type: 'custom', baseUrl: SITE, includeChapters: true, selectors: { listUrl: '/ver/list', item: 'div.v', workTitle: 'h1', chapter: 'li.c' } })).data.source;
  await call('POST', `/api/catalog/sources/${vsrc.id}/crawl`, { mode: 'full' });
  await crawled(vsrc.id);
  const vlist = (await call('GET', `/api/catalog?source=${vsrc.id}`)).data;
  const night = vlist.items[0];
  ok(vlist.total === 1 && night.title === 'Night Sky' && night.versions.length === 4 && night.versions.map(v => v.edition).join() === 'base,colored,animated,raw+uncensored',
    `one work in four versions, titles without their noise, "(Official Colored)" too ("${night.title}": ${night.versions.map(v => v.edition).join(', ')})`);
  const anim = (await call('GET', `/api/catalog/work?key=${encodeURIComponent(night.versions[2].key)}`)).data.work;
  ok(anim.title === 'Night Sky' && anim.editions.join() === 'animated' && anim.versions.length === 4 && anim.sources[0].chapterList.length === 1, 'a version’s page: its own chapters, the work’s versions as tabs');
  // A version set by hand (found Colored by its title, it's really Uncensored), and back to the title's
  const colKey = night.versions[1].key;
  ok((await call('PUT', '/api/catalog/work/edition', { key: colKey, editions: ['uncensored'] }, bob)).status === 403 &&
    (await call('PUT', '/api/catalog/work/edition', { key: colKey, editions: ['sepia'] })).status === 400, 'only administrators set a version, and only a known one');
  const setEd = (await call('PUT', '/api/catalog/work/edition', { key: colKey, editions: ['uncensored'] })).data;
  const setWork = (await call('GET', `/api/catalog/work?key=${encodeURIComponent(setEd.key)}`)).data.work;
  const backEd = (await call('PUT', '/api/catalog/work/edition', { key: colKey, editions: 'auto' })).data;
  ok(setEd.edition === 'uncensored' && setWork.editionSet && setWork.titleEdition === 'colored' && setWork.versions.map(v => v.edition).join() === 'base,uncensored,animated,raw+uncensored' &&
    backEd.edition === 'colored' && !backEd.editionSet, `a version set by hand replaces the title's, and goes back to it (${setEd.edition} → ${backEd.edition})`);
  // Merged by hand although the titles say different versions: one work (the main one's version), as before
  const vm = (await call('POST', '/api/catalog/merge', { keys: [night.versions[0].key, colKey], primary: night.versions[0].key })).data;
  const vmWork = (await call('GET', `/api/catalog/work?key=${encodeURIComponent('g:' + vm.groupId)}`)).data.work;
  ok(vmWork && vmWork.sources.length === 2 && vmWork.edition === 'base' && vmWork.versions.length === 3 && vm.item && vm.item.sources.length === 2,
    `works merged by hand stay one work even when their titles say different versions (${vmWork ? vmWork.sources.length : 0} sites, ${vmWork ? vmWork.versions.map(v => v.edition).join(',') : ''})`);
  await call('DELETE', `/api/catalog/merge/${vm.groupId}`);
  // A merged work with one site set Colored, and "Night Sky (Official Colored)" listed as its colored version too:
  // one Colored tab with both colored sites
  {
    const animKey = night.versions[2].key;
    const m = (await call('POST', '/api/catalog/merge', { keys: [night.versions[0].key, animKey], primary: night.versions[0].key })).data;
    await call('PUT', '/api/catalog/work/edition', { key: m.item.key, editions: ['colored'], source: animKey });
    const w = (await call('GET', `/api/catalog/work?key=${encodeURIComponent(m.item.key)}`)).data.work;
    const cols = w.versions.filter(v => v.edition === 'colored');
    const col = cols.length === 1 ? (await call('GET', `/api/catalog/work?key=${encodeURIComponent(cols[0].key)}`)).data.work : null;
    ok(cols.length === 1 && cols[0].sources.length === 2 && col && col.sources.length === 2 && col.edition === 'colored' && col.title === w.title && col.coverKey === w.coverKey &&
      (await call('GET', `/api/catalog?source=${vsrc.id}`)).data.total === 1,
      `one tab per version: the merged work's colored site and the colored work together (${w.versions.map(v => v.edition + ':' + v.sources.length).join(', ')})`);
    await call('PUT', '/api/catalog/work/edition', { key: m.item.key, editions: 'auto', source: animKey });
    await call('DELETE', `/api/catalog/merge/${m.groupId}`);
  }
  await call('DELETE', `/api/catalog/sources/${vsrc.id}`);
  // A site with two copies of one work (same title and version): one work with every chapter of both
  {
    const csrc = (await call('POST', '/api/catalog/sources', { name: 'Copies Site', type: 'custom', baseUrl: SITE, includeChapters: true, selectors: { listUrl: '/copy/list', item: 'div.v', workTitle: 'h1', chapter: 'li.c' } })).data.source;
    await call('POST', `/api/catalog/sources/${csrc.id}/crawl`, { mode: 'full' });
    await crawled(csrc.id);
    await call('POST', '/api/catalog/merge/auto'); // (as after every crawl; not waiting for the server to notice it ended)
    const cl = (await call('GET', `/api/catalog?source=${csrc.id}`)).data;
    const cw = cl.items[0] && (await call('GET', `/api/catalog/work?key=${encodeURIComponent(cl.items[0].key)}`)).data.work;
    const groups = (await call('GET', `/api/catalog/merged?source=${csrc.id}`)).data;
    ok(cl.total === 1 && cw && cw.sources.length === 2 && cw.allChapters.length === 3 && cw.groupId,
      `one site's copies of a work are merged automatically (${cl.total} work(s), ${cw ? cw.sources.length : 0} copies, ${cw ? cw.allChapters.length : 0} chapters; ${JSON.stringify((groups && groups.groups && groups.groups[0] || {}).auto || null)})`);
    // (the automatic merge is a task, with what it merged in its log)
    const mt = ((await call('GET', '/api/tasks')).data.recent || []).filter(x => x.kind === 'merge');
    const mlog = mt.length ? (await call('GET', `/api/tasks/${mt[0].id}`)).data.task.lines : [];
    ok(mt.length && mt[0].status === 'done' && /merge\(s\)/.test(mt[0].summary) && mt.some(x => !/; 0 merge/.test(x.summary)),
      `the automatic merge is a task (${mt.length} run(s); last: ${mt[0] && mt[0].summary}; ${mlog.slice(-2).join(' | ')})`);
    await call('DELETE', `/api/catalog/sources/${csrc.id}`);
  }
  // Chapter compare: one chapter all three have that opens on every site (chapter 1 is gone on B: chapter 2), its
  // middle pages compared; B's own cover and end pages and smaller pages don't matter: A and B are merged, C stays
  {
    const ps = [];
    for (const k of ['a', 'b', 'c']) ps.push((await call('POST', '/api/catalog/sources', { name: 'Pages ' + k.toUpperCase(), type: 'custom', baseUrl: SITE, includeChapters: true, gapMs: 200, concurrency: 3, selectors: { listUrl: `/pg/list-${k}`, item: 'div.v', workTitle: 'h1', chapter: 'li.c' } })).data.source);
    for (const s of ps) { await call('POST', `/api/catalog/sources/${s.id}/crawl`, { mode: 'full' }); await crawled(s.id); }
    const sugg = (await call('GET', '/api/catalog/merge-suggestions')).data.groups.find(g => g.works.some(w => w.title === 'Moon Gate'));
    const before = pgHits;
    // ("Compare chapters": every suggestion not compared yet, as a task in Processes → Tasks)
    const q = sugg && (await call('POST', '/api/catalog/merge-suggestions/compare', { all: true })).data;
    const running = q && q.taskId && (await call('GET', '/api/tasks')).data.running.find(x => x.id === q.taskId);
    let job = null;
    await until(async () => { job = (await call('GET', '/api/catalog/merge-suggestions/compare')).data.jobs[sugg.key]; return job && job.state === 'done'; }, 60000);
    let task = null;
    await until(async () => { task = (await call('GET', `/api/tasks/${q.taskId}`)).data.task; return task && task.status !== 'running'; }, 10000);
    const again = (await call('POST', '/api/catalog/merge-suggestions/compare', { all: true })).data;
    ok(running && running.kind === 'compare' && running.canStop && task && task.status === 'done' && /1 of 1 suggestion/.test(task.summary) && /2 work\(s\) merged/.test(task.summary) &&
      task.lines.some(l => /Moon Gate.*the same, chapter 2/.test(l)) && task.lines.some(l => /^.{19} merged: "Moon Gate"/.test(l)) && again && again.queued === 0 && !again.taskId,
      `chapter compare is a task with its progress and a log line per pair and merge; compared ones aren't taken again (${task ? task.status + ': ' + task.summary : 'no task'}; again ${JSON.stringify(again)})`);
    const keyOf = id => sugg.works.find(w => w.sourceId === id).key;
    const pair = (x, y) => job.results.find(r => [r.a, r.b].sort().join() === [keyOf(x), keyOf(y)].sort().join());
    const ab = job && pair(ps[0].id, ps[1].id), ac = job && (pair(ps[0].id, ps[2].id) || pair(ps[1].id, ps[2].id));
    ok(sugg && sugg.works.length === 3 && sugg.comparable && q && q.queued === 1 && job && ab && ab.result === 'same' && ab.n === 2 && ac && ac.result === 'different' &&
      job.merged && job.merged.sort().join() === [keyOf(ps[0].id), keyOf(ps[1].id)].sort().join(),
      `chapter compare: the same pages (a site's own cover and end page, other sizes) → merged; another work's → "different" (${job ? JSON.stringify(job.results.map(r => [r.result, r.n, r.matched + '/' + r.of, r.shift, r.note])) : 'not done'})`);
    // Only some of the chapter's pages were fetched, and the merge says why; the suggestion left shows the results
    const fetched = pgHits - before;
    const merged = (await call('GET', `/api/catalog/merged?source=${ps[0].id}`)).data.groups[0];
    const left = (await call('GET', '/api/catalog/merge-suggestions')).data.groups.find(g => g.works.some(w => w.title === 'Moon Gate'));
    ok(fetched > 0 && fetched <= 3 * 18 && merged && merged.auto && merged.auto.reason === 'chapter' && merged.auto.detail.chapter === 2 &&
      left && left.compared.some(c => c.r === 'different') && left.compared.some(c => c.r === 'same'),
      `only the chapter's middle pages are fetched (${fetched} page images for 3 pairs); the merge is "same pages in chapter 2"; the suggestion still shows the other work's result`);
    // Stop: the task ends "stopped", the one being compared isn't kept, the waiting ones go back to not compared
    {
      const sk = left.key;
      const q2 = (await call('POST', '/api/catalog/merge-suggestions/compare', { keys: [sk] })).data;
      const st = q2 && q2.taskId && (await call('POST', `/api/tasks/${q2.taskId}/stop`)).data;
      let t2 = null;
      await until(async () => { t2 = (await call('GET', `/api/tasks/${q2.taskId}`)).data.task; return t2 && t2.status !== 'running'; }, 20000);
      const j2 = (await call('GET', '/api/catalog/merge-suggestions/compare')).data;
      ok(q2 && q2.queued === 1 && st && t2 && t2.status === 'stopped' && !j2.running && !j2.taskId && !(j2.jobs[sk] && j2.jobs[sk].state !== 'done'),
        `chapter compare stops from its task (${t2 ? t2.status + ': ' + t2.summary : 'no task'}; ${JSON.stringify(j2.jobs[sk] || null)})`);
    }
    for (const s of ps) await call('DELETE', `/api/catalog/sources/${s.id}`);
  }
  // A status label read as a work's title ("On going"): never kept as its name; works stored that way are shown with
  // another title at once, and "Fix wrong titles" reads only their pages again
  {
    const T = require(path.join(APP, 'library', 'titles.js'));
    ok(T.isNotTitle('On going') && T.isNotTitle(' ONGOING ') && T.isNotTitle('Completed') && T.isNotTitle('[New]') && T.isNotTitle('') && !T.isNotTitle('Solo Leveling') && !T.isNotTitle('The End of the World') &&
      T.titleFromUrl('https://x.test/manga/solo-leveling-ragnarok/') === 'Solo Leveling Ragnarok' && T.titleFromUrl('https://x.test/series/star-path-0f3a9c21') === 'Star Path' && T.titleFromUrl('https://x.test/title/12345') === '',
      'labels aren’t titles ("On going", "Completed", "[New]"); a title from a work’s address');
    const og = (await call('POST', '/api/catalog/sources', { name: 'Status Site', type: 'custom', baseUrl: SITE, selectors: { listUrl: '/og/list', item: 'div.v', workTitle: '.st' } })).data.source;
    await call('POST', `/api/catalog/sources/${og.id}/crawl`, { mode: 'full' });
    await crawled(og.id);
    const titles = async () => (await call('GET', `/api/catalog?source=${og.id}&limit=50`)).data.items.map(i => i.title).sort().join('|');
    const first = await titles();
    ok(first === 'Star Path|Sun Gate', `a crawl that reads "On going" as a title takes another (its address): ${first}`);
    // (stored that way by an older crawl)
    const cstore = require(path.join(APP, 'library', 'catalog', 'store.js'));
    const odir = path.join(DATA, 'catalog', og.id), data = cstore.readWorks(odir);
    for (const w of Object.values(data.works)) if (/star-path/.test(w.sid)) w.title = 'On going';
    cstore.writeWorks(odir, data);
    const shown = await titles();
    const src1 = (await call('GET', '/api/catalog/sources')).data.sources.find(x => x.id === og.id);
    ok(shown === 'Star Path|Sun Gate' && src1.badTitles === 1, `stored as "On going": shown with a title from its address at once, no crawl (${shown}; ${src1.badTitles} to fix)`);
    ogFixed = true; ogHits.length = 0;
    const fx = await call('POST', `/api/catalog/sources/${og.id}/crawl`, { mode: 'titles' });
    const fixed = await until(async () => { const s = (await call('GET', '/api/catalog/sources')).data.sources.find(x => x.id === og.id); return s && !s.job && s.badTitles === 0 && s; }, 30000).catch(() => null);
    const after = await titles();
    ok(fx.status === 202 && fixed && after === 'Star Path Ragnarok|Sun Gate' && ogHits.join() === '/og/w/star-path-48213' && fixed.lastCrawlAt === src1.lastCrawlAt,
      `"Fix wrong titles" reads only those works' pages again (${ogHits.join(', ')}) and they get their real name (${after}); not counted as a crawl of the site`);
    ok((await call('POST', `/api/catalog/sources/${og.id}/crawl`, { mode: 'titles' })).status === 409, 'nothing left to fix: refused');
    await call('DELETE', `/api/catalog/sources/${og.id}`);
  }
  // Covers: fingerprints read from JPEG and PNG without any library (the same picture at other sizes and formats
  // is a few bits away; another picture far; a blank one or something unreadable has none)
  {
    const ih = require('../library/catalog/imagehash');
    const fx = n => fs.readFileSync(path.join(__dirname, 'fixtures', 'covers', n));
    const [a, lo, p, x] = ['star-240.jpg', 'star-180-low.jpg', 'star-300.png', 'other-240.jpg'].map(n => ih.hash(fx(n)));
    ok(a && lo && p && x && ih.distance(a, lo) <= 8 && ih.distance(a, p) <= 8 && ih.distance(a, x) > 20 && ih.distance(p, x) > 20 &&
      ih._fromGray({ w: 40, h: 60, px: new Float64Array(2400).fill(128) }) === null && ih.hash(Buffer.from('not an image at all, not at all')) === null &&
      ih.hash(fx('star-240.jpg').subarray(0, 600)) === null && ih.hash(fx('star-240.jpg').subarray(0, 7000)) === null,
      `cover fingerprints: the same picture close (JPEG/smaller JPEG ${ih.distance(a, lo)}, JPEG/PNG ${ih.distance(a, p)} bits), another far (${ih.distance(a, x)}); blank, garbage, cut off: none`);
  }
  // A crawl saves every work's cover (browsing never fetches it from the site) with its fingerprint; works with
  // the same cover under different titles on two sites are suggested together
  {
    const before = coverHits;
    const sa = (await call('POST', '/api/catalog/sources', { name: 'Covers A', type: 'custom', baseUrl: SITE, includeChapters: false, selectors: { listUrl: '/cv/list-a', item: 'div.v', workTitle: 'h1' } })).data.source;
    const sb = (await call('POST', '/api/catalog/sources', { name: 'Covers B', type: 'custom', baseUrl: SITE, includeChapters: false, selectors: { listUrl: '/cv/list-b', item: 'div.v', workTitle: 'h1' } })).data.source;
    for (const s of [sa, sb]) { await call('POST', `/api/catalog/sources/${s.id}/crawl`, { mode: 'full' }); await crawled(s.id); }
    const kept = ['star-240.jpg', 'other-240.jpg', 'star-300.png'].every(n => fs.existsSync(path.join(DATA, 'catalog-covers', require('crypto').createHash('sha1').update(`${SITE}/cv/${n}`).digest('hex'))));
    const fetchedByCrawl = coverHits - before;
    const night = (await call('GET', `/api/catalog?source=${sa.id}&q=night`)).data.items[0];
    const img = night && await fetch(`${BASE}/api/catalog/cover?key=${encodeURIComponent(night.key)}`, { headers: { Cookie: cookie } });
    ok(kept && fetchedByCrawl === 3 && img && img.status === 200 && coverHits - before === 3, `a crawl saves every work's cover (${fetchedByCrawl} fetched while crawling); the catalog shows it without asking the site again`);
    const sugg = (await call('GET', '/api/catalog/merge-suggestions')).data.groups.find(g => g.works.some(w => w.title === 'Night Road'));
    ok(sugg && sugg.reason === 'cover' && sugg.works.map(w => w.title).sort().join() === 'Hoshi no Michi,Night Road' && sugg.certainty >= 60,
      `the same cover on two sites, titles in common or not: suggested together (${sugg ? sugg.reason + ', ' + sugg.certainty + '%: ' + sugg.works.map(w => w.title).join(' + ') : 'none'}); another cover isn't`);
    // A crawl again: covers already saved aren't fetched again
    const again = coverHits;
    await call('POST', `/api/catalog/sources/${sa.id}/crawl`, { mode: 'full' }); await crawled(sa.id);
    ok(coverHits === again, 'crawled again: covers already saved and fingerprinted aren\'t fetched again');
    for (const s of [sa, sb]) await call('DELETE', `/api/catalog/sources/${s.id}`);
  }
  // Several works at once (the source's setting) with as many requests to the site in progress, even when its
  // pages answer faster than the pause (each lane pauses between its own requests; starts staggered)
  await call('PATCH', `/api/catalog/sources/${madara.id}`, { concurrency: 3 });
  slowWorks = true;
  await call('POST', `/api/catalog/sources/${madara.id}/crawl`, { mode: 'full' });
  s1 = await crawled(madara.id);
  slowWorks = false;
  const gaps = workHits.slice(1).map((t, i) => t - workHits[i]);
  ok(s1.lastStats.maxActiveRequests >= 2, `the crawl says how many requests it had in progress at once (up to ${s1.lastStats.maxActiveRequests})`);
  ok(s1.works === 3 && s1.lastStats.errors === 0 && s1.lastStats.concurrency === 3 && maxInFlight >= 2 && maxInFlight <= 3 && gaps.every(g => g >= 100),
    `several requests to the site in progress at once although its pages answer faster than the pause (${maxInFlight} in flight, at most ${s1.lastStats.concurrency}; starts ${gaps.join(', ')} ms apart)`);
  await call('POST', `/api/catalog/sources/${custom.id}/crawl`, { mode: 'full' });
  const s2 = await crawled(custom.id);
  ok(s2.works === 2 && s2.lastStats.errors === 1 && !hits.some(h => h.includes('/custom/private/')), 'custom selectors: works found; a page robots.txt forbids is never fetched (counted as an error)');
  await call('POST', `/api/catalog/sources/${guarded.id}/crawl`, { mode: 'full' });
  const s3 = await crawled(guarded.id);
  ok(/blocked/.test(s3.lastError || '') && s3.works === 0, 'a site behind bot protection is reported as blocked (not worked around)');
  const crawlPid = running.catalog.crawls[0].pid;
  await until(async () => { try { process.kill(crawlPid, 0); return false; } catch { return true; } }, 15000);
  ok(!(await call('GET', '/api/processes')).data.catalog.crawls.length, 'a finished crawl’s process is gone');

  // ---- detecting a source's settings from robots.txt and sitemaps ----
  const found = (await call('POST', '/api/catalog/sources/detect', { url: SITE + '/anything' })).data.detect;
  ok(found.settings.type === 'madara' && found.settings.name === 'Fake Scans' && found.settings.listing === 'sitemap' && found.settings.sitemaps[0] === SITE + '/sitemap_index.xml',
    `Detect: the theme, the site’s name and the sitemaps robots.txt names (${found.settings.type}, ${found.settings.name})`);
  ok(found.settings.workPattern === '/madara/*/*/' && found.settings.chapterPattern === '/madara/*/*/*/' && found.found.works === 3 && found.found.sampleWork && found.found.sampleWork.chapterLinks >= 1 && /favicon\.png$/.test(found.settings.iconUrl),
    `…the address patterns of works and chapters from the sitemaps (${found.settings.workPattern}, ${found.settings.chapterPattern}), a sample work and the site’s icon`);
  const viaSitemap = (await call('POST', '/api/catalog/sources', Object.assign({}, found.settings, { name: 'Via sitemaps', gapMs: 200 }))).data.source;
  hits.length = 0;
  await call('POST', `/api/catalog/sources/${viaSitemap.id}/crawl`, { mode: 'full' });
  const sv = await crawled(viaSitemap.id);
  ok(sv.works === 3 && sv.lastStats.chapters === 7 && hits.includes('GET /manga-sitemap.xml') && !hits.includes('GET /tag-sitemap.xml') && !hits.some(h => h.includes('m_orderby')),
    'a source set up by Detect lists its works from the sitemaps (the tags sitemap skipped, no list pages)');
  // The same works on two sources, with the same title and author: merged without asking
  // (the server notices a finished crawl within 2 seconds, then merges)
  const merged = await until(async () => { const gs = (await call('GET', '/api/catalog/merged')).data.groups; return gs.filter(gr => gr.auto).length >= 3 && gs; }, 15000).catch(async () => (await call('GET', '/api/catalog/merged')).data.groups);
  const autoBlue = merged.find(gr => gr.auto && gr.works.some(w => w.title === 'Blue Moon' && w.sourceId === madara.id) && gr.works.some(w => w.sourceId === viaSitemap.id));
  ok(autoBlue && autoBlue.auto.reason === 'titleAuthor' && merged.filter(gr => gr.auto).length === 3, `certain matches merged automatically (${merged.filter(gr => gr.auto).length} groups; Blue Moon: ${autoBlue && autoBlue.auto.reason})`);
  const viaKey = autoBlue.works.find(w => w.sourceId === viaSitemap.id).key;
  const split = (await call('POST', `/api/catalog/merge/${autoBlue.id}/split`, { key: viaKey })).data;
  ok(split.groupId === null && (await call('POST', '/api/catalog/merge/auto')).data.merged === 0 && !(await call('GET', '/api/catalog/merged')).data.groups.some(gr => gr.works.some(w => w.key === viaKey)),
    'a merged work can be split off, and isn’t merged automatically again');
  ok((await call('GET', `/api/catalog/merged?source=${custom.id}`)).data.groups.length === 0 && (await call('GET', `/api/catalog/merged?source=${madara.id}`)).data.groups.length === 2, 'merged works can be filtered by source');
  const icon = await fetch(`${BASE}/api/catalog/sources/${viaSitemap.id}/icon`, { headers: { Cookie: cookie } });
  ok(icon.status === 200 && icon.headers.get('content-type') === 'image/png', 'the source’s icon is the site’s own (served through the server)');
  await call('DELETE', `/api/catalog/sources/${viaSitemap.id}`);

  // ---- a source from just its name and address: everything detected, again at every crawl ----
  const autoSrc = (await call('POST', '/api/catalog/sources', { name: 'Just a name', baseUrl: SITE + '/' })).data.source;
  ok(autoSrc.autoDetect === true && autoSrc.type === 'madara' && autoSrc.listing === 'sitemap' && autoSrc.workPattern === '/madara/*/*/' && autoSrc.sitemaps.includes(SITE + '/sitemap_index.xml') && autoSrc.detected && autoSrc.detected.found.sitemaps.length >= 1,
    `only a name and an address: the rest detected (${autoSrc.type}, ${autoSrc.sitemaps.length} sitemap(s), works at ${autoSrc.workPattern})`);
  extraSitemap = true; // the site adds a sitemap robots.txt doesn't name
  await call('POST', `/api/catalog/sources/${autoSrc.id}/crawl`, { mode: 'full' });
  const autoDone = await crawled(autoSrc.id);
  const autoNow = (await call('GET', '/api/catalog/sources')).data.sources.find(x => x.id === autoSrc.id);
  ok(autoDone.works === 4 && autoNow.sitemaps.includes(SITE + '/wp-sitemap.xml'), `the crawl looked for every sitemap again: the new one was found and read (${autoDone.works} works; sitemaps: ${autoNow.sitemaps.map(s => s.replace(SITE, '')).join(', ')})`);
  // What the crawl read, for the Site files tab: the robots.txt and every sitemap with what happened to it
  const rec = (await call('GET', `/api/catalog/sources/${autoSrc.id}/files`)).data;
  const rRobots = rec.robotsFiles.find(r => r.origin === SITE);
  const rIndex = rec.sitemaps.find(x => x.url === SITE + '/sitemap_index.xml'), rWorks = rec.sitemaps.find(x => x.kind === 'works' && x.found > 0);
  ok(rRobots && rRobots.status === 'found' && rRobots.http === 200 && rRobots.rules > 0 && /Disallow/.test(rRobots.body) && rRobots.sitemaps.includes(SITE + '/sitemap_index.xml'),
    'site files: the robots.txt the crawl read (HTTP, rules, the sitemaps it names, its text)');
  ok(rIndex && rIndex.kind === 'index' && rIndex.status === 'read' && rIndex.items === 2 && rIndex.hash && rIndex.readAt && rWorks && rWorks.parent && rWorks.http === 200 && rWorks.bytes > 0 && rec.summary.read >= 3 && rec.method.kind === 'sitemap',
    `site files: every sitemap with its kind, status, HTTP, entries, works found, parent, hash (${rec.summary.read} read, ${rec.summary.works} works)`);
  // Updates read only what changed in the sitemaps (their content hashes are kept)
  await call('POST', `/api/catalog/sources/${autoSrc.id}/crawl`, { mode: 'update' });
  const same = await crawled(autoSrc.id);
  ok(same.lastStats.read === 0 && same.lastStats.sitemaps && same.lastStats.sitemaps.unchanged >= 1, `an update with no sitemap changes reads no work (${JSON.stringify(same.lastStats.sitemaps)})`);
  sitemapChange = true; hits.length = 0;
  await call('POST', `/api/catalog/sources/${autoSrc.id}/crawl`, { mode: 'update' });
  const changed = await crawled(autoSrc.id);
  ok(changed.lastStats.read === 1 && hits.includes('GET /madara/manga/blue-moon/') && !hits.includes('GET /madara/manga/red-sun/'), `a changed sitemap: only the work whose entries changed is read (${changed.lastStats.read} read)`);
  sitemapChange = false;
  // Picks added to an automatic source (what detection can't find) are kept, also through the next crawl's detection
  await call('PATCH', `/api/catalog/sources/${autoSrc.id}`, { selectors: { summary: '.summary__content p' }, actions: { work: [{ selector: 'button.more', mode: 'add' }] } });
  await call('POST', `/api/catalog/sources/${autoSrc.id}/crawl`, { mode: 'update' });
  await crawled(autoSrc.id);
  const kept = (await call('GET', '/api/catalog/sources')).data.sources.find(x => x.id === autoSrc.id);
  ok(kept.autoDetect === true && kept.selectors.summary === '.summary__content p' && kept.actions.work[0].selector === 'button.more' && kept.workPattern === '/madara/*/*/',
    'an automatic source keeps the settings picked by hand (work page fields, clicks) next to what detection finds');
  ok((await call('PATCH', `/api/catalog/sources/${autoSrc.id}`, { autoDetect: false })).data.source.autoDetect === false, 'automatic settings can be turned off (then set by hand)');
  extraSitemap = false;
  await call('DELETE', `/api/catalog/sources/${autoSrc.id}`);

  // ---- a crawl keeps going while the server restarts ----
  const slow = (await call('POST', '/api/catalog/sources', { name: 'Slow', type: 'madara', baseUrl: SITE + '/slow', listing: 'pages', gapMs: 600 })).data.source;
  await call('POST', `/api/catalog/sources/${slow.id}/crawl`, { mode: 'full' });
  const sp = await until(async () => { const s = (await call('GET', '/api/catalog/sources')).data.sources.find(x => x.id === slow.id); return s.job && s.job.pid && s; });
  ok((await call('DELETE', `/api/catalog/sources/${slow.id}`)).status === 409, 'a source being crawled can’t be removed (stop it first)');
  await stopServer();
  ok((() => { try { process.kill(sp.job.pid, 0); return true; } catch { return false; } })(), `the server stopped; the crawl process (pid ${sp.job.pid}) is still running`);
  await start();
  const afterRestart = await until(async () => { const s = (await call('GET', '/api/catalog/sources')).data.sources.find(x => x.id === slow.id); return s && !s.job && s.lastCrawlAt && s; }, 60000);
  ok(afterRestart.works === 3 && afterRestart.lastStats.read === 3 && !afterRestart.lastError, 'after the restart the server sees the crawl it didn’t start finish completely');
  await call('DELETE', `/api/catalog/sources/${slow.id}`);

  // ---- the catalog ----
  ok((await call('GET', '/api/catalog', null, bob)).status === 403 && (await call('GET', '/api/catalog/facets', null, bob)).status === 403, 'only administrators see the catalog');
  let cat = (await call('GET', '/api/catalog?limit=50')).data;
  ok(cat.total === 5 && cat.items.some(it => it.title === 'Blue Moon') && cat.items.find(it => it.title === 'Secret').chapters === 0, `the catalog lists every work found (a work whose page robots.txt forbids is listed, without details) (${cat.total} works: ${cat.items.map(i => i.title).join(', ')})`);
  const blue = cat.items.find(it => it.title === 'Blue Moon' && it.sources[0].sourceId === madara.id);
  ok(blue.inLibrary && blue.inLibrary.title === 'Blue Moon' && cat.items.filter(it => it.inLibrary).length === 2, 'works the library already has are marked (by title, on every source)');
  {
    // The library work's page links to the catalog works matched with it (administrators only)
    const sid = blue.inLibrary.seriesId;
    const inCat = await call('GET', `/api/catalog/in-library?series=${sid}`);
    const keys = cat.items.filter(it => it.inLibrary && it.inLibrary.seriesId === sid).map(it => it.key).sort().join();
    ok(inCat.status === 200 && inCat.data.works.length >= 1 && inCat.data.works.map(w => w.key).sort().join() === keys && inCat.data.works.every(w => w.title === 'Blue Moon' && w.sources.length && w.by) &&
      (await call('GET', `/api/catalog/in-library?series=${sid}`, null, bob)).status === 403 && (await call('GET', '/api/catalog/in-library?series=nope')).status === 404,
      `a library work lists the catalog works matched with it, for its page's links (${inCat.data.works.map(w => w.title + ' · ' + w.sources.join('+') + ' · by ' + w.by).join('; ')}); not for other users`);
    // "Not this work": a wrong match removed (only that catalog work), and put back with Undo
    const un = await call('POST', '/api/catalog/in-library/unmatch', { series: sid, key: blue.key });
    const after = (await call('GET', '/api/catalog?limit=50')).data.items;
    const inCat2 = (await call('GET', `/api/catalog/in-library?series=${sid}`)).data;
    const blueNow = after.find(it => it.key === blue.key);
    ok(un.status === 200 && un.data.unmatched.length === 1 && !blueNow.inLibrary && after.filter(it => it.inLibrary).length === 1 && !inCat2.works.some(w => w.key === blue.key) &&
      inCat2.unmatched.length === 1 && inCat2.unmatched[0].title === 'Blue Moon' && inCat2.unmatched[0].seriesId === sid && !(await call('GET', `/api/catalog/work?key=${encodeURIComponent(blue.key)}`)).data.work.inLibrary &&
      (await call('POST', '/api/catalog/in-library/unmatch', { series: sid, key: blue.key }, bob)).status === 403,
      `"Not this work": that catalog work isn't matched with the library work any more (the other site's still is); the library work lists it as not matched (${inCat2.unmatched.map(u => u.title + ' · ' + u.source).join(', ')})`);
    await call('POST', '/api/catalog/in-library/unmatch', { series: sid, key: inCat2.unmatched[0].key, undo: true });
    const back = (await call('GET', '/api/catalog?limit=50')).data.items;
    ok(back.find(it => it.key === blue.key).inLibrary && back.filter(it => it.inLibrary).length === 2 && !(await call('GET', `/api/catalog/in-library?series=${sid}`)).data.unmatched.length,
      '…and Undo matches them again');
    // ---- Catalog → Library matches: every match in one place; matched, changed and removed by hand ----
    const M = async (qs, who) => call('GET', '/api/catalog/matches?' + qs, null, who);
    const m0 = (await M('view=matched')).data, lib0 = (await M('view=library')).data;
    const harbor = lib0.items.find(s => s.title === 'Quiet Harbor');
    ok((await M('view=matched', bob)).status === 403 && (await call('POST', '/api/catalog/matches', { key: blue.key, series: sid }, bob)).status === 403 &&
      m0.total === 2 && m0.items.every(r => r.series.id === sid && r.by === 'title' && r.sites.length === 1) && m0.counts.title === 2 && m0.counts.manual === 0 &&
      harbor && !lib0.items.some(s => s.id === sid) && lib0.counts.library === 1 && (await M('view=matched&by=link')).data.total === 0 && (await M('view=matched&q=nothing+like+it')).data.total === 0,
      `Library matches: the matched pairs (how each was found), the library works without one; administrators only (${m0.items.map(r => r.title + ' · ' + r.sites.join() + ' · ' + r.by).join('; ')})`);
    // Filtered by number of matches: the library work has 2 catalog works matched with it; each catalog work has 1
    const libTwo = (await M('view=matched&side=library&count=2%2B')).data, libOne = (await M('view=matched&side=library&count=1')).data;
    const catOne = (await M('view=matched&side=catalog&count=1')).data, catTwo = (await M('view=matched&side=catalog&count=2')).data;
    ok(m0.items.every(r => r.libMatches === 2 && r.catMatches === 1) && libTwo.total === 2 && libOne.total === 0 && catOne.total === 2 && catTwo.total === 0 &&
      m0.counts.several.library === 2 && m0.counts.several.catalog === 0 && (await M('view=matched&count=bogus')).data.total === 2,
      `filtered by number of matches, either way: library work with 2+ → ${libTwo.total}, with 1 → ${libOne.total}; catalog work with 1 → ${catOne.total}, with 2 → ${catTwo.total}`);
    const other = cat.items.find(it => !it.inLibrary && it.title !== 'Secret');
    const set1 = await call('POST', '/api/catalog/matches', { key: other.key, series: harbor.id });
    const otherNow = (await call('GET', `/api/catalog/work?key=${encodeURIComponent(other.key)}`)).data.work;
    const m1 = (await M('view=matched&by=manual')).data;
    ok(set1.status === 200 && otherNow.inLibrary && otherNow.inLibrary.seriesId === harbor.id && otherNow.inLibrary.by === 'manual' && m1.total === 1 && m1.items[0].series.title === 'Quiet Harbor' &&
      !(await M('view=library')).data.items.some(s => s.id === harbor.id) && (await call('POST', '/api/catalog/matches', { key: 'nope', series: harbor.id })).status === 404 &&
      (await call('POST', '/api/catalog/matches', { key: other.key, series: 'nope' })).status === 404,
      `matched by hand: “${other.title}” ↔ Quiet Harbor (shown as by hand; the work leaves the unmatched list)`);
    // Changed: a match by hand wins over one by title; removing it gives the title match back, and keeps that pair apart
    await call('POST', '/api/catalog/matches', { key: blue.key, series: harbor.id });
    const blueHand = (await call('GET', `/api/catalog/work?key=${encodeURIComponent(blue.key)}`)).data.work.inLibrary;
    const rm = await call('POST', '/api/catalog/matches/remove', { key: blue.key, series: harbor.id });
    const blueBack = (await call('GET', `/api/catalog/work?key=${encodeURIComponent(blue.key)}`)).data.work.inLibrary;
    const rej = (await M('view=rejected')).data;
    ok(blueHand && blueHand.seriesId === harbor.id && blueHand.by === 'manual' && rm.status === 200 && blueBack && blueBack.seriesId === sid && blueBack.by === 'title' &&
      rej.total === 1 && rej.items[0].series.id === harbor.id && rej.items[0].title === 'Blue Moon',
      `changed by hand (wins over the title match: ${blueHand && blueHand.by}); removed: back to the title match (${blueBack && blueBack.by}), the removed pair listed as “Not this work”`);
    // (put back as it was for what follows)
    await call('POST', '/api/catalog/in-library/unmatch', { series: harbor.id, key: rej.items[0].key, undo: true });
    await call('POST', '/api/catalog/matches/remove', { key: other.key, series: harbor.id });
    await call('POST', '/api/catalog/in-library/unmatch', { series: harbor.id, key: other.key, undo: true });
    const end = (await M('view=matched')).data;
    ok(end.total === 2 && end.counts.manual === 0 && end.counts.rejected === 0 && !(await call('GET', `/api/catalog/work?key=${encodeURIComponent(other.key)}`)).data.work.inLibrary,
      'a match removed and its “Not this work” undone: as before');
    // The external catalog as a metadata site (off by default): the library work gets the matched catalog work's
    // metadata — no title search, no other site asked (all others turned off here)
    const provs = (await call('GET', '/api/metadata/providers')).data.providers;
    const before = (await call('GET', '/api/libraries')).data.libraries.find(l => l.id === L).metadata;
    ok(provs.some(p => p.id === 'catalog' && p.catalog && !p.defaultOn) && !before.providers.find(p => p.id === 'catalog').enabled, 'the external catalog is a metadata site, off unless turned on');
    await call('PATCH', `/api/libraries/${L}`, { metadata: { providers: provs.map(p => ({ id: p.id, enabled: p.id === 'catalog' })) } });
    const rf = await call('POST', `/api/series/${sid}/metadata/refresh`, {});
    const sv = rf.data && rf.data.series, md = (sv && sv.metadata) || {};
    const mt = (md.matches || [])[0] || {};
    const firstMatch = (await call('GET', `/api/catalog/in-library?series=${sid}`)).data.works[0];
    ok(rf.status === 200 && (md.matches || []).length === 1 && mt.provider === 'catalog' && mt.id === firstMatch.key && /^http/.test(mt.url) && md.sources.genres === 'catalog' &&
      (sv.genres || []).join('|') === 'Fantasy|Sci-Fi' && (!blue.cover || (md.cover && md.coverProvider === 'catalog')),
      `with it on, a library work takes the matched catalog work's metadata (${mt.provider}: ${mt.title}; genres ${(sv.genres || []).join(', ')}; cover from it: ${md.cover})`);
    await call('PATCH', `/api/libraries/${L}`, { metadata: before });
  }
  ok(blue.genres.join('|') === 'Fantasy|Sci-Fi' && blue.chapters === 4 && blue.lastChapter === '4', 'metadata read (genres with one name each, chapters, last chapter)');
  ok((await call('GET', '/api/catalog?inLibrary=no')).data.items.every(it => !it.inLibrary) && (await call('GET', `/api/catalog?source=${custom.id}`)).data.total === 2 && (await call('GET', '/api/catalog?q=luna')).data.items[0].title === 'Blue Moon',
    'filters: not in library, by source, search (alternative titles too)');
  {
    const withCh = (await call('GET', '/api/catalog?chapters=yes&limit=50')).data, noCh = (await call('GET', '/api/catalog?chapters=no&limit=50')).data;
    ok(withCh.total + noCh.total === cat.total && withCh.items.every(it => it.chapters > 0) && noCh.items.every(it => !it.chapters) && noCh.items.some(it => it.title === 'Secret'),
      `filter: works with chapters (${withCh.total}) or without (${noCh.total})`);
  }
  let det = (await call('GET', `/api/catalog/work?key=${encodeURIComponent(blue.key)}`)).data.work;
  ok(det.sources[0].chapterList.length === 4 && det.sources[0].chapterList[0].u.endsWith('/chapter-4/') && det.missing.have === 2 && det.missing.chapters.map(c => c.n).join() === '3,4',
    'a work’s page: chapter list with links; the chapters the library lacks (3, 4)');
  const cover = await fetch(`${BASE}/api/catalog/cover?key=${encodeURIComponent(blue.key)}`, { headers: { Cookie: cookie } });
  // (kept on disk just after it's answered: a cover the list's thumbnails had cached is moved there)
  const keptCover = await until(async () => { try { return fs.readdirSync(path.join(DATA, 'catalog-covers')).length >= 1; } catch { return false; } }, 5000).catch(() => false);
  ok(cover.status === 200 && cover.headers.get('content-type') === 'image/png' && keptCover, `covers come through the server (kept in data/catalog-covers/), never straight from the site to the browser (${cover.status} ${cover.headers.get('content-type')}; kept: ${keptCover})`);
  {
    const imgBefore = imgHits;
    const again = await fetch(`${BASE}/api/catalog/cover?key=${encodeURIComponent(blue.key)}`, { headers: { Cookie: cookie } });
    ok(again.status === 200 && again.headers.get('etag') === cover.headers.get('etag') && imgHits === imgBefore, 'a cover asked again comes from the thumbnails cache, not the site');
    // Ready answers: the same list again is answered from the catalog works cache; not for other users
    const raw = (u, c = cookie) => fetch(BASE + u, { headers: { Cookie: c } });
    const l1 = await raw('/api/catalog?sort=title&limit=50'), b1 = await l1.text();
    const l2 = await raw('/api/catalog?limit=50&sort=title'), b2 = await l2.text();
    ok(l2.headers.get('x-thoth-cache') === 'hit' && b1 === b2 && (await raw('/api/catalog?sort=title&limit=50', bob)).status === 403,
      `the catalog list asked again comes from the catalog works cache (${l1.headers.get('x-thoth-cache')} → ${l2.headers.get('x-thoth-cache')}); other users still can't see it`);
    const w1 = await raw(`/api/catalog/work?key=${encodeURIComponent(blue.key)}`); await w1.text();
    const w2 = await raw(`/api/catalog/work?key=${encodeURIComponent(blue.key)}`);
    ok(w2.headers.get('x-thoth-cache') === 'hit' && JSON.parse(await w2.text()).work.title === 'Blue Moon', 'a work page too');
    // The Merge tab's lists too, until something changes (a dismissed suggestion is gone at once)
    const s1 = await raw('/api/catalog/merge-suggestions'); const sg = JSON.parse(await s1.text());
    const s2 = await raw('/api/catalog/merge-suggestions'); await s2.text();
    const m2 = await raw('/api/catalog/merged'); await m2.text(); const m3 = await raw('/api/catalog/merged');
    ok(s2.headers.get('x-thoth-cache') === 'hit' && m3.headers.get('x-thoth-cache') === 'hit' && (await raw('/api/catalog/merge-suggestions', bob)).status === 403,
      `merge suggestions and saved merges asked again come from the cache (${s1.headers.get('x-thoth-cache')} → ${s2.headers.get('x-thoth-cache')})`);
    if (sg.groups.length) {
      await call('POST', '/api/catalog/merge-suggestions/dismiss', { key: sg.groups[0].key });
      const s3 = await raw('/api/catalog/merge-suggestions');
      ok(!JSON.parse(await s3.text()).groups.some(x => x.key === sg.groups[0].key), 'a suggestion marked "not the same" is gone at once (not an old cached answer)');
      await call('DELETE', `/api/catalog/corrections/dismissed?key=${encodeURIComponent(sg.groups[0].key)}`);
    }
    // The app's own files: compressed, with an ETag; asked again unchanged → 304 without the file
    const js1 = await new Promise(r => require('http').get(`${BASE}/js/library.js`, { headers: { 'accept-encoding': 'gzip' } }, res => { let n = 0; res.on('data', d => { n += d.length; }); res.on('end', () => r({ res, n })); }));
    const js2 = await fetch(`${BASE}/js/library.js`, { headers: { 'if-none-match': js1.res.headers.etag } });
    const size = fs.statSync(path.join(__dirname, '..', 'js', 'library.js')).size;
    ok(js1.res.statusCode === 200 && js1.res.headers['content-encoding'] === 'gzip' && js1.n < size / 2 && js1.res.headers.etag && js2.status === 304,
      `app files: gzip (${js1.n} of ${size} bytes), unchanged ones answered 304`);
    const pr = (await call('GET', '/api/processes')).data;
    const kinds = (pr.caches || []).map(c => c.kind);
    ok(kinds.includes('catworks') && kinds.includes('catthumbs') && pr.caches.find(c => c.kind === 'catthumbs').requests >= 2, 'both catalog caches are on the Processes page');
  }

  // ---- merging the same work found on two sites ----
  const sug = (await call('GET', '/api/catalog/merge-suggestions')).data;
  const g = sug.groups.find(x => x.works.some(w => w.title === 'Blue Moon'));
  ok(g && g.works.length === 2 && g.reason === 'title' && g.inLibrary, 'suggested: “Blue Moon” on both sites (and the library has it)');
  ok(g.works.every(w => 'cover' in w && 'authors' in w) && (await call('GET', `/api/catalog/merge-suggestions?source=${custom.id}`)).data.groups.some(x => x.key === g.key) && !(await call('GET', `/api/catalog/merge-suggestions?source=${guarded.id}`)).data.groups.length,
    'suggestions carry what helps to compare (cover, authors) and can be filtered by source');
  {
    const allCh = g.works.every(w => w.chapters > 0);
    const sYes = (await call('GET', '/api/catalog/merge-suggestions?chapters=yes')).data.groups, sNo = (await call('GET', '/api/catalog/merge-suggestions?chapters=no')).data.groups;
    ok(sYes.every(x => x.works.every(w => w.chapters > 0)) && sNo.every(x => x.works.some(w => !w.chapters)) && sYes.some(x => x.key === g.key) === allCh && sNo.some(x => x.key === g.key) === !allCh,
      `merge suggestions filtered by chapters (with: ${sYes.length}, with a work without: ${sNo.length})`);
    // A site whose chapters aren't read (MangaDex, or chapters turned off): its works' chapters don't count
    const off = g.works.find(w => w.sourceId === custom.id);
    await call('PATCH', `/api/catalog/sources/${custom.id}`, { includeChapters: false });
    const offYes = (await call('GET', '/api/catalog/merge-suggestions?chapters=yes')).data.groups.find(x => x.key === g.key);
    const offNo = (await call('GET', '/api/catalog/merge-suggestions?chapters=no')).data.groups.find(x => x.key === g.key);
    await call('PATCH', `/api/catalog/sources/${custom.id}`, { includeChapters: true });
    ok(off && offYes && offYes.works.length === g.works.length && offYes.works.find(w => w.key === off.key).chaptersRead === false && !offNo && g.works.find(w => w.key === off.key).chaptersRead === true,
      'a site whose chapters aren\'t read: its works count as having chapters when comparing (kept with "with chapters", not "without")');
  }
  {
    // Certainty (1–99, most certain first), the works counted, and the filters by certainty and by number of works
    ok(sug.groups.every(x => x.certainty >= 1 && x.certainty <= 99) && sug.groups.every((x, i) => !i || sug.groups[i - 1].certainty >= x.certainty) && g.certainty >= 80,
      `every suggestion has a certainty, most certain first (“Blue Moon”: ${g.certainty}%)`);
    ok(sug.works === sug.groups.reduce((n, x) => n + x.works.length, 0), `the suggestions' works are counted (${sug.total} suggestions, ${sug.works} works)`);
    const hi = (await call('GET', `/api/catalog/merge-suggestions?certainty=${g.certainty + 1}`)).data, lo = (await call('GET', `/api/catalog/merge-suggestions?certainty=${g.certainty}`)).data;
    ok(!hi.groups.some(x => x.key === g.key) && lo.groups.some(x => x.key === g.key) && hi.groups.every(x => x.certainty > g.certainty), 'filtered by certainty (that much or more)');
    const two = (await call('GET', '/api/catalog/merge-suggestions?works=2')).data, four = (await call('GET', '/api/catalog/merge-suggestions?works=4')).data;
    ok(two.groups.every(x => x.works.length === 2) && two.groups.some(x => x.key === g.key) && four.groups.every(x => x.works.length >= 4) && !four.groups.some(x => x.key === g.key), 'filtered by the number of works');
  }
  const mg = (await call('POST', '/api/catalog/merge', { keys: g.works.map(w => w.key), primary: blue.key })).data;
  cat = (await call('GET', '/api/catalog?q=blue%20moon')).data;
  ok(cat.total === 1 && cat.items[0].sources.length === 2 && cat.items[0].chapters === 4, 'merged: one catalog entry with both sources');
  ok(mg.item && mg.item.key === cat.items[0].key && mg.item.sources.length === 2 && mg.item.title === cat.items[0].title && !('_text' in mg.item),
    'the merge answers with the merged work as the list shows it (the page puts it in place without reloading)');
  det = (await call('GET', `/api/catalog/work?key=${encodeURIComponent(cat.items[0].key)}`)).data.work;
  ok(det.sources.length === 2 && det.missing.chapters.map(c => c.n).join() === '3,4,5,6', 'its chapters come from both sites (missing: 3–6)');
  ok(det.allChapters.length === 6 && det.allChapters[0].n === '6' && det.allChapters.every(c => c.links.length === 1 && c.links[0].u) && det.allChapters.find(c => c.n === '4').links[0].name === 'Madara site',
    `one chapter list for every source, each with its source's link (${det.allChapters.map(c => c.n + ':' + c.links.map(l => l.name).join('+')).join(' ')})`);
  ok(!(await call('GET', '/api/catalog/merge-suggestions')).data.groups.some(x => x.key === g.key), 'a merged group is no longer suggested');
  // One site's entry of the merged work is really the colored version: the work stays merged, a tab per version
  const otherSrc = det.sources.find(s => s.key !== det.primaryKey);
  ok((await call('PUT', '/api/catalog/work/edition', { key: det.key, editions: ['colored'], source: 'nope:1' })).status === 400, 'only a site of the work');
  const oneEd = (await call('PUT', '/api/catalog/work/edition', { key: det.key, editions: ['colored'], source: otherSrc.key })).data;
  const mainNow = (await call('GET', `/api/catalog/work?key=${encodeURIComponent(det.key)}`)).data.work;
  const colKeyV = mainNow.versions.find(v => v.edition === 'colored').key;
  const colNow = (await call('GET', `/api/catalog/work?key=${encodeURIComponent(colKeyV)}`)).data.work;
  const blueList = (await call('GET', '/api/catalog?q=blue%20moon')).data;
  ok(oneEd.edition === 'colored' && oneEd.key === det.key && mainNow.edition === 'base' && mainNow.sources.length === 1 && mainNow.sources[0].key !== otherSrc.key &&
    colNow.sources.length === 1 && colNow.sources[0].key === otherSrc.key && colNow.groupId === mg.groupId && colNow.edition === 'colored' &&
    mainNow.versions.map(v => v.edition).join() === 'base,colored' && mainNow.versions[0].key === det.key && mainNow.versions[0].sources.length === 1 &&
    blueList.total === 1 && blueList.items[0].sources.length === 2 && !('_parts' in blueList.items[0]) && !('_members' in blueList.items[0]),
    `one site's entry set Colored: still one merged work with both sites, a tab per version with its own sites (${mainNow.versions.map(v => v.edition + ':' + v.sources.join('+')).join(', ')})`);
  ok(['title', 'coverKey', 'summary', 'status', 'type'].every(f => colNow[f] === mainNow[f]) && colNow.genres.join() === mainNow.genres.join() && colNow.authors.join() === mainNow.authors.join(),
    'every version shows the work\'s metadata (title, cover, genres and tags, summary…)');
  // Merged again by hand: still one work with both sites (and a version tab each)
  const again = (await call('POST', '/api/catalog/merge', { keys: det.sources.map(s => s.key), primary: det.primaryKey })).data;
  ok(again.item && again.item.sources.length === 2 && (await call('GET', '/api/catalog?q=blue%20moon')).data.total === 1, 'merging it again keeps both sites in one work');
  mg.groupId = again.groupId;
  await call('PUT', '/api/catalog/work/edition', { key: again.item.key, editions: 'auto', source: otherSrc.key });
  const backWork = (await call('GET', `/api/catalog/work?key=${encodeURIComponent(again.item.key)}`)).data.work;
  ok(backWork.sources.length === 2 && backWork.versions.length === 1, 'back to the title\'s version: one version again');
  await call('DELETE', `/api/catalog/merge/${mg.groupId}`);
  ok((await call('GET', '/api/catalog?q=blue%20moon')).data.total === 2, 'separating them again');
  // The title of the work chosen as the main one is the merged work's (whichever reads more like English)
  {
    const singles = (await call('GET', '/api/catalog?limit=200')).data.items.filter(it => !it.groupId && it.sources.length === 1);
    const a = singles[0], b = singles.find(it => it.title !== a.title);
    const keys = [a.sources[0].key, b.sources[0].key];
    const m1 = (await call('POST', '/api/catalog/merge', { keys, primary: b.sources[0].key })).data;
    const m2 = (await call('POST', '/api/catalog/merge', { keys, primary: a.sources[0].key, title: 'Shown As Chosen' })).data;
    ok(m1.item.title === b.title && m2.item.title === 'Shown As Chosen' && (await call('GET', `/api/catalog/work?key=${encodeURIComponent(m2.item.key)}`)).data.work.title === 'Shown As Chosen',
      `merged by hand: the chosen work's title ("${m1.item.title}" for "${b.title}"; then the title shown when it was chosen)`);
    await call('DELETE', `/api/catalog/merge/${m2.groupId}`);
    await call('DELETE', `/api/catalog/corrections/apart?pair=${encodeURIComponent([...keys].sort().join('|'))}`);
  }
  let corr = (await call('GET', '/api/catalog/corrections')).data;
  const pair = corr.apart.find(x => x.works.some(w => w.title === 'Blue Moon'));
  ok(pair && pair.works.length === 2, 'manual corrections: the separated works are listed as kept apart');
  await call('DELETE', `/api/catalog/corrections/apart?pair=${encodeURIComponent(pair.pair)}`);
  corr = (await call('GET', '/api/catalog/corrections')).data;
  ok(!corr.apart.some(x => x.pair === pair.pair) && (await call('GET', '/api/catalog/merge-suggestions')).data.groups.some(x => x.works.some(w => w.title === 'Blue Moon')), 'undo: they can be suggested again');
  {
    // Several merges out of one suggestion: each group merged, the groups kept apart (then everything undone)
    const all = (await call('GET', '/api/catalog?limit=50')).data.items.flatMap(it => it.sources.map(s => ({ key: s.key, title: it.title, src: s.sourceId })));
    const k = (title, src) => all.find(x => x.title === title && x.src === src).key;
    const before = new Set((await call('GET', '/api/catalog/corrections')).data.apart.map(x => x.pair));
    ok((await call('POST', '/api/catalog/merge-plan', { merges: [{ keys: [k('Blue Moon', madara.id), k('Blue Moon', custom.id)] }, { keys: [k('Blue Moon', madara.id), k('Red Sun', madara.id)] }] })).status === 400, 'a plan can’t use a work in two merges');
    const plan = (await call('POST', '/api/catalog/merge-plan', { merges: [{ keys: [k('Blue Moon', madara.id), k('Blue Moon', custom.id)], primary: k('Blue Moon', madara.id) }, { keys: [k('Red Sun', madara.id), k('Green Field', madara.id)] }] })).data;
    const after = (await call('GET', '/api/catalog/corrections')).data.apart.map(x => x.pair).filter(p => !before.has(p));
    ok(plan.groups.length === 2 && plan.groups.every(x => x.keys.length === 2) && after.length === 4, `two merges from one plan, and the groups kept apart from each other (${after.length} pairs)`);
    for (const gr of plan.groups) await call('DELETE', `/api/catalog/merge/${gr.groupId}`);
    for (const p of (await call('GET', '/api/catalog/corrections')).data.apart.map(x => x.pair).filter(x => !before.has(x))) await call('DELETE', `/api/catalog/corrections/apart?pair=${encodeURIComponent(p)}`);
  }

  // ---- more filters, exports ----
  const tot = (await call('GET', '/api/catalog')).data.total;
  ok((await call('GET', '/api/catalog?sites=1')).data.total === tot && (await call('GET', '/api/catalog?sites=2')).data.total === 0, 'filter: how many sites have it');
  ok((await call('GET', `/api/catalog?lacks=${custom.id}`)).data.items.every(it => !it.sources.some(x => x.sourceId === custom.id)), 'filter: works a site lacks');
  const withF = (await call('GET', '/api/catalog?with=Fantasy')).data, withoutF = (await call('GET', '/api/catalog?without=fantasy')).data;
  ok(withF.items.some(it => it.key === blue.key) && !withoutF.items.some(it => it.key === blue.key) && withF.total + withoutF.total === tot, 'advanced: genres it must have / must not have (any spelling)');
  ok((await call('GET', '/api/catalog?sort=sites')).data.total === tot && (await call('GET', '/api/catalog/facets')).data.statuses.length > 0, 'sort by sites; facets list statuses');
  const csvRes = await fetch(`${BASE}/api/catalog/export.csv?q=blue`, { headers: { Cookie: cookie } });
  const csvText = await csvRes.text();
  ok(csvRes.status === 200 && /attachment/.test(csvRes.headers.get('content-disposition')) && /^\ufeff?title,/.test(csvText) && csvText.split('\r\n').filter(Boolean).length === 3 && csvText.includes('Blue Moon'), 'export: the filtered list as CSV (a link column per site)');
  const jsonRes = await (await fetch(`${BASE}/api/catalog/export.json?q=blue`, { headers: { Cookie: cookie } })).json();
  ok(jsonRes.total === 2 && jsonRes.works.every(w => w.title && Array.isArray(w.sources)), 'export: the filtered list as JSON');
  const chCsv = await (await fetch(`${BASE}/api/catalog/work/chapters.csv?key=${encodeURIComponent(blue.key)}`, { headers: { Cookie: cookie } })).text();
  ok(/^\ufeff?number,title,date,premium,/.test(chCsv) && chCsv.split('\r\n').filter(Boolean).length === 5, 'export: a work’s chapter list as CSV');

  // ---- blacklist (per source; any spelling) ----
  const madaraId = blue.key.split(':')[0];
  await call('PATCH', `/api/catalog/sources/${madaraId}`, { blacklist: { genres: ['Science Fiction'] } });
  cat = (await call('GET', '/api/catalog?q=blue%20moon')).data;
  const srcRow = (await call('GET', '/api/catalog/sources')).data.sources.find(x => x.id === madaraId);
  ok(cat.total === 1 && !cat.items.some(it => it.key === blue.key) && srcRow.hidden >= 1 && srcRow.blacklist.genres[0] === 'Science Fiction', 'a source’s blacklist leaves its works with that genre out (Sci-Fi = Science Fiction); the other site’s stays');
  await call('PATCH', `/api/catalog/sources/${madaraId}`, { blacklist: { genres: [] } });
  ok((await call('GET', '/api/catalog?q=blue%20moon')).data.total === 2 && !(await call('GET', '/api/catalog/sources')).data.sources.find(x => x.id === madaraId).blacklist, 'an empty blacklist brings them back');
  await call('PATCH', `/api/catalog/sources/${madaraId}`, { schedule: 'hours', scheduleHours: 6, enabled: false });
  const hs = (await call('GET', '/api/catalog/sources')).data.sources.find(x => x.id === madaraId);
  ok(hs.schedule === 'hours' && hs.scheduleHours === 6 && hs.enabled === false, 'schedule every N hours; a source can be paused');
  await call('PATCH', `/api/catalog/sources/${madaraId}`, { schedule: 'manual', enabled: true });
  await call('PATCH', `/api/catalog/sources/${madaraId}`, { access: { mode: 'auto', cookies: 'session=secret1; age=ok', headers: 'X-Api-Key: secret2' } });
  let av = (await call('GET', '/api/catalog/sources')).data.sources.find(x => x.id === madaraId).access;
  const raw = JSON.stringify((await call('GET', '/api/catalog/sources')).data);
  ok(av.cookieNames.join() === 'session,age' && av.headerNames.join() === 'X-Api-Key' && !raw.includes('secret1') && !raw.includes('secret2'), 'access cookies and headers are write-only: only their names come back');
  await call('PATCH', `/api/catalog/sources/${madaraId}`, { access: { mode: 'auto', cookies: '', headers: '' } });
  ok((await call('GET', '/api/catalog/sources')).data.sources.find(x => x.id === madaraId).access.cookieNames.length === 2, 'saving without new values keeps them');
  await call('PATCH', `/api/catalog/sources/${madaraId}`, { access: { mode: 'auto', removeCookies: true, removeHeaders: true } });
  av = (await call('GET', '/api/catalog/sources')).data.sources.find(x => x.id === madaraId).access;
  ok(!av.cookieNames.length && !av.headerNames.length, 'and they can be removed');

  // ---- updating ----
  extraChapter = true;
  hits.length = 0;
  await call('POST', `/api/catalog/sources/${madara.id}/crawl`, { mode: 'update' });
  s1 = await crawled(madara.id);
  det = (await call('GET', `/api/catalog/work?key=${encodeURIComponent(blue.key)}`)).data.work;
  ok(det.sources[0].chapterList.length === 5 && det.sources[0].chapterList[0].n === '5' && hits.some(h => h.includes('m_orderby=latest')), 'an update reads the recently updated works first and adds the new chapter');

  // ---- removing a source ----
  let coverDebug = '';
  const keptN = () => fs.readdirSync(path.join(DATA, 'catalog-covers')).filter(n => !n.endsWith('.type')).length;
  {
    const cw = (await call('GET', `/api/catalog?source=${custom.id}&limit=50`)).data.items.find(it => it.cover);
    if (cw) await fetch(`${BASE}/api/catalog/cover?key=${encodeURIComponent(cw.sources[0].key)}`, { headers: { Cookie: cookie } }).then(r => r.arrayBuffer());
    // (and another source's: it must stay)
    const mw = (await call('GET', `/api/catalog?source=${madara.id}&limit=50`)).data.items.find(it => it.cover && it.sources.every(s => s.sourceId === madara.id));
    if (mw) await fetch(`${BASE}/api/catalog/cover?key=${encodeURIComponent(mw.sources[0].key)}`, { headers: { Cookie: cookie } }).then(r => { coverDebug = `${mw.title} ${r.status} ${r.headers.get('content-type')} ${JSON.stringify(mw.cover)} ${mw.sources[0].key}`; return r.arrayBuffer(); });
    else coverDebug = 'no madara-only work with a cover: ' + JSON.stringify((await call('GET', `/api/catalog?source=${madara.id}&limit=50`)).data.items.map(it => [it.title, Boolean(it.cover), it.sources.map(s => s.sourceId === madara.id)]));
    await new Promise(r => setTimeout(r, 300)); // (kept on disk just after it's answered)
  }
  const keptBefore = keptN();
  const keptNames = () => { const h = u => require('crypto').createHash('sha1').update(u).digest('hex'); const k = { [h(`${SITE}/img/blue-moon.png`)]: 'madara-blue', [h(`${SITE}/img/custom-blue-moon.png`)]: 'custom-blue' };
    return fs.readdirSync(path.join(DATA, 'catalog-covers')).filter(n => !n.endsWith('.type')).map(n => k[n] || n.slice(0, 6)).join(','); };
  coverDebug += '; before: ' + keptNames();
  await call('DELETE', `/api/catalog/sources/${custom.id}`);
  await new Promise(r => setTimeout(r, 300));
  ok((await call('GET', '/api/catalog')).data.total === 3 && !fs.existsSync(path.join(DATA, 'catalog', custom.id)), 'removing a source removes its works');
  ok(keptN() < keptBefore && keptN() >= 1, `and its kept covers (${keptBefore} → ${keptN()}); other sources' covers stay` + (keptN() >= 1 ? '' : ` (${coverDebug}; after: ${keptNames()})`));

  // ---- clean crawl of one source: its crawled data removed, a full crawl started; manual merges kept or not ----
  ok((await call('POST', '/api/catalog/clear', { confirm: 'CLEAR', sources: 'all' })).status === 400 && (await call('POST', '/api/catalog/clear', { confirm: 'CLEAR', sources: ['nope'] })).status === 404,
    'a clean crawl names existing sources');
  const two = (await call('GET', '/api/catalog')).data.items.filter(i => i.key.startsWith(madaraId + ':')).slice(0, 2).map(i => i.key);
  await call('POST', '/api/catalog/merge', { keys: two, primary: two[0] });
  const mergedTotal = (await call('GET', '/api/catalog')).data.total, groupsN = (await call('GET', '/api/catalog/merged')).data.groups.length;
  hits.length = 0;
  let cc = (await call('POST', '/api/catalog/clear', { confirm: 'CLEAR', sources: [madaraId], keepMerges: true, crawl: true })).data;
  ok(cc.sources === 1 && cc.crawls === 1 && cc.removed === 3 && (await call('GET', '/api/catalog')).data.total === 0, 'a clean crawl of one source removes its works and starts its crawl', JSON.stringify(cc));
  await crawled(madaraId);
  ok((await call('GET', '/api/catalog')).data.total === mergedTotal && (await call('GET', '/api/catalog/merged')).data.groups.length === groupsN && hits.some(h => h.includes('/madara')),
    'it crawls the site again from scratch; the kept manual merge applies again');
  cc = (await call('POST', '/api/catalog/clear', { confirm: 'CLEAR', sources: [madaraId], crawl: true })).data;
  await crawled(madaraId);
  ok((await call('GET', '/api/catalog/merged')).data.groups.length === groupsN - 1 && (await call('GET', '/api/catalog')).data.total === mergedTotal + 1,
    'without keeping them, that source\'s manual merges go');

  // ---- clearing the crawled catalog ----
  ok((await call('POST', '/api/catalog/clear', {})).status === 400, 'clearing needs CLEAR typed');
  const nSources = (await call('GET', '/api/catalog/sources')).data.sources.length;
  const cl = (await call('POST', '/api/catalog/clear', { confirm: 'CLEAR' })).data;
  ok(cl.removed === 3 && (await call('GET', '/api/catalog')).data.total === 0 && (await call('GET', '/api/catalog/sources')).data.sources.length === nSources && !fs.existsSync(path.join(DATA, 'cache', 'catalog-covers')),
    'clearing removes every crawled work and cached image; the sources stay');
  ok(keptN() >= 1, 'the works\' kept covers stay (a clean crawl brings the works back with the same covers: not fetched again)');

  // ---- site templates: complete settings for a site, added in one step (no detection: nothing is fetched) ----
  const tpls = (await call('GET', '/api/catalog/site-templates')).data.templates;
  const want = ['qimanga', 'vortexscans', 'manganato', 'manta', 'webtoons', 'mangadex', 'mangapill', 'mangakatana', 'engine-madara', 'engine-mangareader', 'engine-nato'];
  ok(want.every(id => tpls.some(x => x.id === id && x.builtIn)) && (await call('GET', '/api/catalog/site-templates', null, bob)).status === 403, `built-in site templates listed for admins (${tpls.length})`);
  const madeFrom = [];
  for (const x of tpls.filter(y => y.builtIn && !y.needsUrl)) {
    const r = await call('POST', '/api/catalog/sources', { template: x.id });
    if (r.status === 201 && r.data.source.template === x.id && r.data.source.autoDetect === false) madeFrom.push(r.data.source.id);
    else console.log('   template', x.id, r.status, JSON.stringify(r.data).slice(0, 200));
  }
  ok(madeFrom.length === tpls.filter(y => y.builtIn && !y.needsUrl).length, `every built-in site template makes a valid source (${madeFrom.length})`);
  const auto = (await call('POST', '/api/catalog/sources', { baseUrl: 'https://www.qimanga.com/series/x' })).data.source;
  ok(auto.template === 'qimanga' && auto.listing === 'sitemap' && auto.workPattern === '/series/*' && auto.selectors.chapterPremium === '.cl-price' && auto.name === 'Qi Manga',
    'a new source on a template\'s site gets that template (not detection)');
  ok((await call('POST', '/api/catalog/sources', { template: 'engine-madara' })).status === 400, 'an engine template needs the site\'s address');
  const eng = (await call('POST', '/api/catalog/sources', { template: 'engine-nato', baseUrl: SITE + '/nato/', name: 'Nato clone', languages: 'es' })).data.source;
  ok(eng.baseUrl === SITE && eng.selectors.workTitle === '.manga-info-text h1' && eng.languages === 'es' && eng.name === 'Nato clone' && !(eng.sitemaps || []).length,
    'an engine template on a given site: its settings, the site\'s address, the person\'s choices over the template\'s');
  // Saving a source as a template: how it reads its site, never its access cookies or headers
  await call('PATCH', `/api/catalog/sources/${madaraId}`, { access: { cookies: 'secret=1', headers: 'X-Key: k' } });
  const mine = (await call('POST', '/api/catalog/site-templates', { sourceId: madaraId, name: 'My Madara', description: 'mine' })).data.template;
  const file = (await call('GET', `/api/catalog/site-templates/${mine.id}`)).data.template;
  ok(mine.group === 'mine' && !mine.builtIn && mine.hosts[0] === '127.0.0.1' && mine.settings.type === 'madara' && !mine.settings.access && !JSON.stringify(file).includes('secret') && file.thothTemplate === 1,
    'a source saved as a template (and exported) without its cookies or headers');
  const imported = await call('POST', '/api/catalog/site-templates', Object.assign({}, file, { name: 'Imported', settings: Object.assign({}, file.settings, { access: { cookies: 'x=2' } }) }));
  ok(imported.status === 201 && imported.data.template.id !== mine.id && !imported.data.template.settings.access, 'a template file imported (cookies in it ignored)');
  ok((await call('POST', '/api/catalog/site-templates', { name: 'Bad', settings: { type: 'nope' } })).status === 400 && (await call('POST', '/api/catalog/site-templates', { name: 'x' })).status === 400, 'invalid template files refused');
  const viaMine = (await call('POST', '/api/catalog/sources', { baseUrl: SITE + '/anything' })).data.source;
  ok(viaMine.template === imported.data.template.id && viaMine.type === 'madara', 'the administrator\'s own template (the newest) is used for its site');
  ok((await call('DELETE', '/api/catalog/site-templates/qimanga')).status === 400 && (await call('DELETE', `/api/catalog/site-templates/${mine.id}`)).status === 200 &&
    !(await call('GET', '/api/catalog/site-templates')).data.templates.some(x => x.id === mine.id), 'own templates can be removed, built-in ones can\'t');
  for (const id of madeFrom.concat([auto.id, eng.id, viaMine.id])) await call('DELETE', `/api/catalog/sources/${id}`);

  console.log(`\nALL ${passed} CATALOG CHECKS PASSED`);
  srv.kill(); site.close();
  process.exit(0);
})().catch(e => { console.error('\nFAILED:', e.message, '\n' + log.slice(-3000)); try { srv.kill(); } catch {} site.close(); process.exit(1); });
