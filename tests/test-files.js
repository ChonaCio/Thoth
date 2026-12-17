// node tests/test-files.js <app dir> — File management: deleting one of two files competing for a name,
// merging works (suggestions from metadata, moving files, progress following), and works in the cache
// (cached answers, covers read ahead). Offline.
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), os = require('os'), assert = require('assert');
const APP = path.resolve(process.argv[2]);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'thoth-files-'));
const DATA = path.join(TMP, 'data'), A = path.join(TMP, 'lib-a'), B = path.join(TMP, 'lib-b');
const { makeZip, png } = (() => { const src = fs.readFileSync(path.join(__dirname, 'make-comics.js'), 'utf8').replace(/const root = [\s\S]*$/, 'module.exports = { png, makeZip };'); const mod = { exports: {} }; new Function('module', 'require', '__dirname', src)(mod, require, __dirname); return mod.exports; })();
let n = 0;
const book = (f, pages = 1) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, makeZip(Array.from({ length: pages }, (_, i) => [`p${i}.png`, png(10, 15, [n * 30 % 255, 50, 90], n++)]))); };
// Library A: duplicates by name, and "Saga"
book(path.join(A, 'Dup', 'chapter-1.cbz'), 3); book(path.join(A, 'Dup', 'Chapter 1.cbz'), 1);   // keep the bigger one
book(path.join(A, 'Dup', 'chapter-2.cbz'), 1); book(path.join(A, 'Dup', 'Chapter 2.cbz'), 2);   // delete this one
book(path.join(A, 'Dup2', 'ch-3.cbz')); book(path.join(A, 'Dup2', 'Chapter 3.cbz'));
book(path.join(A, 'Dup2', 'ch-4.cbz')); book(path.join(A, 'Dup2', 'Chapter 4.cbz'));
book(path.join(A, 'Saga', 'Chapter 1.cbz')); book(path.join(A, 'Saga', 'Chapter 2.cbz'));
book(path.join(A, 'Saga (Colored)', 'Chapter 1.cbz'));                                            // a version: never suggested
// Library B: the same "Saga" again (one name clashes), and something else
book(path.join(B, 'Saga', 'Chapter 2.cbz')); book(path.join(B, 'Saga', 'Chapter 3.cbz')); book(path.join(B, 'Saga', 'Chapter 4.cbz'));
book(path.join(B, 'Other', 'Chapter 1.cbz'));

const PORT = 3996, BASE = `http://127.0.0.1:${PORT}`;
let srv, passed = 0, cookie, log = '';
function start() {
  return new Promise((resolve, reject) => {
    srv = spawn(process.execPath, ['server.js'], { cwd: APP, env: { ...process.env, PORT, HOST: '127.0.0.1', THOTH_DATA_DIR: DATA } });
    srv.stdout.on('data', d => { log += d; if (log.includes('Libraries:')) resolve(); }); srv.stderr.on('data', d => { log += d; });
    srv.on('exit', c => reject(new Error('exit ' + c + log)));
  });
}
const call = async (m, u, b, c = cookie) => {
  const r = await fetch(BASE + u, { method: m, headers: Object.assign({ 'Content-Type': 'application/json' }, c ? { Cookie: c } : {}), body: m === 'GET' ? undefined : JSON.stringify(b || {}) });
  const sc = r.headers.get('set-cookie');
  return { status: r.status, data: await r.json().catch(() => null), cookie: sc ? sc.split(';')[0] : null, cache: r.headers.get('x-thoth-cache') };
};
const ok = (c, m) => { assert(c, m); passed++; console.log('  ✓', m); };
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 30000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await wait(100); } throw new Error('timeout waiting'); }
const job = async id => until(async () => { const j = (await call('GET', `/api/files/jobs/${id}`)).data.job; return (j.status === 'done' || j.status === 'failed') && j; }, 60000);
const scanned = async id => until(async () => { const l = (await call('GET', '/api/libraries')).data.libraries.find(x => x.id === id); return !l.scanning && l.lastScan && l; }, 60000);

(async () => {
  await start();
  cookie = (await call('POST', '/api/setup', { username: 'admin', password: 'adminpass1' })).cookie;
  const LA = (await call('POST', '/api/libraries', { name: 'A', root: A, metadata: { autoFetch: false } })).data.library.id;
  const LB = (await call('POST', '/api/libraries', { name: 'B', root: B, metadata: { autoFetch: false } })).data.library.id;
  await scanned(LA); await scanned(LB);

  // ---- works in the cache ----
  const r1 = await call('GET', '/api/series?limit=50'), r2 = await call('GET', '/api/series?limit=50');
  ok(r1.cache === 'miss' && r2.cache === 'hit' && JSON.stringify(r1.data) === JSON.stringify(r2.data), 'a works list is answered from the cache the second time (same answer)');
  const saga = r1.data.items.find(s => s.title === 'Saga' && s.libraryId === LA);
  const sagaPage = await call('GET', `/api/series/${saga.id}`);
  const b1 = sagaPage.data.books[0];
  await call('PUT', `/api/books/${b1.id}/progress`, { page: 1, completed: true });
  const r3 = await call('GET', '/api/series?limit=50');
  ok(r3.cache === 'miss' && r3.data.items.find(s => s.id === saga.id).booksRead === 1, 'reading progress changes it: rebuilt, with the new progress');
  await call('PATCH', `/api/series/${saga.id}`, { summary: 'Edited' });
  const r4 = await call('GET', `/api/series/${saga.id}`);
  ok(r4.cache === 'miss' && r4.data.series.summary === 'Edited', 'an edit changes it: the work page shows the edit');
  await call('POST', '/api/users', { username: 'bob', password: 'bobpass12', libraries: [LB] });
  const bob = (await call('POST', '/api/login', { username: 'bob', password: 'bobpass12' }, null)).cookie;
  const rb = await call('GET', '/api/series?limit=50', null, bob);
  ok(rb.data.items.every(s => s.libraryId === LB), 'cached answers are per user (another user sees only their libraries)');
  // Covers of every work are read ahead into the cover cache after the scans
  const coversOf = p => (p.caches.find(c => c.kind === 'covers') || {}).stats || {};
  const procs = await until(async () => { const p = (await call('GET', '/api/processes')).data; const w = coversOf(p).warm; return w && w.finishedAt && !w.running && p; }, 30000);
  const thumbs = fs.readdirSync(path.join(DATA, 'cache', 'thumbs'));
  ok(coversOf(procs).warm.total === 6 && thumbs.length >= 6, `covers of every work read ahead by the Covers cache (${thumbs.length} on disk, ${coversOf(procs).warm.total} works)`);
  const works = await until(async () => { const c = (await call('GET', '/api/processes')).data.caches.find(x => x.kind === 'works'); return c && c.stats && c.stats.hits >= 1 && c; }, 10000);
  ok(works.pid && works.pid !== procs.server.pid && works.pid !== (procs.caches.find(c => c.kind === 'covers') || {}).pid, `the Works cache is its own process (pid ${works.pid}, ${works.stats.hits} answered)`);

  // ---- Search cache: titles, and genres/tags/people looked up (its own process) ----
  const found = (await call('GET', '/api/search?q=saga')).data.series;
  ok(found.length >= 2 && found.every(s => /saga/i.test(s.title)), `search finds works by title (${found.map(s => s.title).join(', ')})`);
  const tagTerms = (await call('GET', '/api/search/terms?field=genre&q=')).data.terms;
  ok(Array.isArray(tagTerms), 'genres/categories can be looked up');
  const bobFound = (await call('GET', '/api/search?q=saga', null, bob)).data.series;
  ok(bobFound.every(s => s.libraryId === LB), 'search answers only show what that user may see');
  const search = await until(async () => { const c = (await call('GET', '/api/processes')).data.caches.find(x => x.kind === 'search'); return c && c.pid && c.stats && c.stats.docs && c; }, 10000);
  ok(search.pid !== works.pid && search.stats.docs === 5, `the Search cache is its own process (pid ${search.pid}, ${search.stats.docs} works indexed: the Colored folder is a version of Saga)`);

  // ---- deleting files whose new name is taken ----
  let pv = (await call('GET', `/api/rename/preview?library=${LA}`)).data;
  const by = name => pv.items.find(x => x.fromName === name);
  ok(pv.exists === 4 && by('chapter-1.cbz').status === 'exists' && by('chapter-1.cbz').other.fileName === 'Chapter 1.cbz' && by('chapter-1.cbz').pageCount === 3 && by('chapter-1.cbz').other.pageCount === 1,
    'a proposal whose name is taken says which file has it, with both files’ pages and sizes');
  const keepId = by('chapter-1.cbz').bookId;
  await call('PUT', `/api/books/${keepId}/progress`, { page: 2 });
  let j = await job((await call('POST', '/api/files/delete', { items: [{ bookId: keepId, replace: true }, { bookId: by('chapter-2.cbz').bookId }] })).data.job.id);
  let dup = fs.readdirSync(path.join(A, 'Dup')).sort();
  ok(j.deleted === 2 && j.renamed === 1 && dup.join('|') === 'Chapter 1.cbz|Chapter 2.cbz', `“keep this one” deleted the other and renamed it; “delete this file” deleted it (${dup.join(', ')})`);
  const dupWork = (await call('GET', '/api/series?q=dup&limit=10')).data.items.find(s => s.title === 'Dup');
  const dupBooks = (await call('GET', `/api/series/${dupWork.id}`)).data.books;
  ok(dupBooks.length === 2 && dupBooks.find(b => b.fileName === 'Chapter 1.cbz').pageCount === 3 && dupBooks.find(b => b.fileName === 'Chapter 1.cbz').progress.page === 2, 'the kept file is the bigger one, its progress followed it');
  await scanned(LA);
  pv = (await call('GET', `/api/rename/preview?library=${LA}`)).data;
  ok(pv.exists === 2, 'the other pairs are still offered');
  j = await job((await call('POST', '/api/files/delete', { allExists: true, library: LA, keep: 'existing' })).data.job.id);
  ok(j.deleted === 2 && fs.readdirSync(path.join(A, 'Dup2')).sort().join('|') === 'Chapter 3.cbz|Chapter 4.cbz', 'all at once (keep the existing ones): the duplicates are gone');
  ok((await call('POST', '/api/files/delete', { items: [{ bookId: keepId }] }, bob)).status === 403, 'only admins delete files');

  // ---- merging works ----
  await scanned(LA);
  let sg = (await call('GET', '/api/files/merge-suggestions')).data;
  const group = sg.groups.find(g => g.works.some(w => w.path === 'Saga'));
  ok(group && group.reason === 'title' && group.works.length === 2 && group.works.every(w => w.title === 'Saga' && w.edition === 'base'), 'two “Saga” works (in two libraries) are suggested; the Colored version is not');
  const target = group.works.find(w => w.libraryId === LA), source = group.works.find(w => w.libraryId === LB);
  ok(group.target === source.id || group.target === target.id, 'a folder work is suggested to keep');
  const srcBooks = (await call('GET', `/api/series/${source.id}`)).data.books;
  await call('PUT', `/api/books/${srcBooks.find(b => b.fileName === 'Chapter 3.cbz').id}/progress`, { page: 1, completed: true });
  ok((await call('POST', '/api/files/merge', { target: (await call('GET', '/api/series?q=saga&limit=10')).data.items.find(s => s.oneshot) ? 'x' : target.id, sources: [] })).status === 400, 'a merge needs works to move');
  j = await job((await call('POST', '/api/files/merge', { target: target.id, sources: [source.id] })).data.job.id);
  const sagaA = fs.readdirSync(path.join(A, 'Saga')).sort();
  ok(j.moved === 2 && j.skipped === 1 && !j.failed.length && j.repeats[0] === 'Saga/Chapter 2.cbz' && sagaA.join('|') === 'Chapter 1.cbz|Chapter 2.cbz|Chapter 3.cbz|Chapter 4.cbz',
    `only the missing chapters moved into the kept work’s folder; the repeat stayed (${sagaA.join(', ')})`);
  const left = await call('GET', `/api/series/${source.id}`);
  ok(left.status === 200 && left.data.books.length === 1 && fs.existsSync(path.join(B, 'Saga', 'Chapter 2.cbz')), 'without “delete”, the other work keeps its repeat');
  const merged = (await call('GET', `/api/series/${target.id}`)).data.books;
  ok(merged.length === 4 && merged.find(b => b.fileName === 'Chapter 3.cbz').progress.completed, 'the kept work has the moved chapters, with their reading progress');
  await scanned(LA); await scanned(LB);
  const ls = (await call('GET', '/api/libraries')).data.libraries.find(l => l.id === LA).lastScan;
  ok(ls.reason === 'files' && ls.read === 0 && ls.books === 9, 'the quick scan afterwards finds nothing to read again (ids already follow the files)');

  // A source whose files all moved disappears with its folder
  book(path.join(B, 'Saga 2', 'Chapter 9.cbz'));
  await call('POST', `/api/libraries/${LB}/scan`, {});
  await until(async () => (await call('GET', '/api/files/works?q=saga%202')).data.works.length === 1);
  const s2 = (await call('GET', '/api/files/works?q=saga%202')).data.works[0];
  j = await job((await call('POST', '/api/files/merge', { target: target.id, sources: [s2.id] })).data.job.id);
  ok(j.moved === 1 && !fs.existsSync(path.join(B, 'Saga 2')) && (await call('GET', `/api/series/${s2.id}`)).status === 404, 'a work whose files all moved is gone, and so is its empty folder');

  // Repeats by chapter (not by name), and deleting the other folder when done
  book(path.join(B, 'Saga Again', 'chapter-001.cbz'));                 // = Chapter 1 (a repeat by number)
  book(path.join(B, 'Saga Again', 'Chapter 5 - The End.cbz'));         // missing: moves
  fs.writeFileSync(path.join(B, 'Saga Again', 'cover.jpg'), 'not a book');
  await call('POST', `/api/libraries/${LB}/scan`, {});
  const again = await until(async () => (await call('GET', '/api/files/works?q=saga%20again')).data.works[0]);
  const keptBefore = (await call('GET', `/api/series/${target.id}`)).data.books.length;
  j = await job((await call('POST', '/api/files/merge', { target: target.id, sources: [again.id, source.id], deleteSources: true })).data.job.id);
  ok(j.moved === 1 && j.skipped === 2 && fs.existsSync(path.join(A, 'Saga', 'Chapter 5 - The End.cbz')) && !fs.existsSync(path.join(A, 'Saga', 'chapter-001.cbz')),
    '“chapter-001” is the kept work’s Chapter 1 (same number): a repeat; the missing chapter moved');
  ok(!fs.existsSync(path.join(B, 'Saga Again')) && !fs.existsSync(path.join(B, 'Saga')) && j.foldersDeleted.length === 2 && j.deleted === 2,
    `with “delete the other folders”, they’re gone with the repeats and other files in them (${j.foldersDeleted.join(', ')})`);
  ok((await call('GET', `/api/series/${again.id}`)).status === 404 && (await call('GET', `/api/series/${source.id}`)).status === 404
    && (await call('GET', `/api/series/${target.id}`)).data.books.length === keptBefore + 1, 'the other works are gone; the kept one gained the missing chapter');

  // ---- the list of files behind the disk (a scan that trusted an unchanged folder date) ----
  const D = path.join(A, 'Stale');
  book(path.join(D, 'chapter-1.cbz')); book(path.join(D, 'chapter-2.cbz'));
  await call('POST', `/api/libraries/${LA}/scan`, {});
  await until(async () => (await call('GET', `/api/rename/preview?library=${LA}`)).data.items.some(x => x.from === 'Stale/chapter-1.cbz'));
  // Renamed behind Thoth's back on a disk that doesn't update the folder's date: the saved scan index still
  // matches the folder's date, so a quick scan reuses the old listing
  await until(async () => !(await call('GET', '/api/libraries')).data.libraries.find(x => x.id === LA).scanning);
  fs.renameSync(path.join(D, 'chapter-1.cbz'), path.join(D, 'Chapter 1.cbz'));
  const idxFile = path.join(DATA, 'scan-index', `${LA}.json`);
  const idx = JSON.parse(fs.readFileSync(idxFile, 'utf8'));
  idx.dirs.Stale.mtimeMs = fs.statSync(D).mtimeMs;
  fs.writeFileSync(idxFile, JSON.stringify(idx));
  const lastAt = (await call('GET', '/api/libraries')).data.libraries.find(l => l.id === LA).lastScan.at;
  await call('POST', `/api/libraries/${LA}/scan`, { mode: 'quick' });
  await until(async () => { const l = (await call('GET', '/api/libraries')).data.libraries.find(x => x.id === LA); return !l.scanning && l.lastScan.at !== lastAt; });
  const stalePv = (await call('GET', `/api/rename/preview?library=${LA}`)).data;
  ok(!stalePv.items.some(x => x.from === 'Stale/chapter-1.cbz') && stalePv.stale.count === 1 && stalePv.items.some(x => x.from === 'Stale/chapter-2.cbz'),
    'a file already renamed on disk isn’t proposed again (the list was behind); the others still are');
  const fixed = await until(async () => { const l = (await call('GET', '/api/libraries')).data.libraries.find(x => x.id === LA); return !l.scanning && l.lastScan.scanMode === 'changes' && l; });
  const staleWork = (await call('GET', '/api/files/works?q=stale')).data.works[0];
  const staleBooks = (await call('GET', `/api/series/${staleWork.id}`)).data.books.map(b => b.fileName).sort();
  ok(fixed.lastScan.reason === 'files' && staleBooks.join('|') === 'Chapter 1.cbz|chapter-2.cbz', `…and a full check of the files brought the list up to date (${staleBooks.join(', ')})`);
  j = await job((await call('POST', '/api/rename/apply', { all: true, library: LA })).data.job.id);
  ok(j.renamed >= 1 && !j.failed.length && fs.readdirSync(D).sort().join('|') === 'Chapter 1.cbz|Chapter 2.cbz', 'renaming then works normally');
  const after = await until(async () => { const l = (await call('GET', '/api/libraries')).data.libraries.find(x => x.id === LA); return !l.scanning && l.lastScan.reason === 'rename' && l; });
  ok(after.lastScan.scanMode === 'changes', 'after renaming, every file is checked (not a quick scan that could trust a stale folder date)');

  // Not the same: dismissed suggestions don't come back
  book(path.join(B, 'Dup', 'Chapter 7.cbz'));
  await call('POST', `/api/libraries/${LB}/scan`, {});
  const dg = await until(async () => (await call('GET', '/api/files/merge-suggestions')).data.groups.find(g => g.works.some(w => w.path === 'Dup' && w.libraryId === LB)));
  await call('POST', '/api/files/merge-suggestions/dismiss', { key: dg.key });
  ok(!(await call('GET', '/api/files/merge-suggestions')).data.groups.some(g => g.key === dg.key), '“not the same” hides that suggestion');

  // Merging keeps the other work's titles (as alternative titles), and the English title wins
  book(path.join(A, 'Shingeki no Kyojin', 'Chapter 1.cbz')); book(path.join(B, 'Attack on Titan', 'Chapter 2.cbz'));
  await call('POST', `/api/libraries/${LA}/scan`, {}); await call('POST', `/api/libraries/${LB}/scan`, {});
  const snk = await until(async () => (await call('GET', '/api/files/works?q=shingeki')).data.works[0]);
  const aot = await until(async () => (await call('GET', '/api/files/works?q=attack')).data.works[0]);
  await call('PATCH', `/api/series/${aot.id}`, { altTitles: ['AoT', 'Shingeki no Kyojin'] });
  j = await job((await call('POST', '/api/files/merge', { target: snk.id, sources: [aot.id] })).data.job.id);
  const titled = (await call('GET', `/api/series/${snk.id}`)).data.series;
  ok(j.moved === 1 && titled.title === 'Attack on Titan' && titled.altTitles.includes('Shingeki no Kyojin') && titled.altTitles.includes('AoT') && titled.altTitles.filter(x => x === 'Shingeki no Kyojin').length === 1,
    `merging: the other work's titles become alternative titles, and the English title is kept as the title (${titled.title}; ${titled.altTitles.join(', ')})`);

  // One suggestion that's really two works (two sites each): two merges from it, kept apart afterwards
  book(path.join(A, 'Echo', 'Chapter 1.cbz')); book(path.join(B, 'Echo', 'Chapter 2.cbz'));
  book(path.join(A, 'Echo Two', 'Chapter 1.cbz')); book(path.join(B, 'Echo Two', 'Chapter 3.cbz'));
  await call('POST', `/api/libraries/${LA}/scan`, {}); await call('POST', `/api/libraries/${LB}/scan`, {});
  const echoes = await until(async () => { const w = (await call('GET', '/api/files/works?q=echo')).data.works; return w.length === 4 && w; });
  for (const w of echoes.filter(x => /Two/.test(x.path))) await call('PATCH', `/api/series/${w.id}`, { altTitles: ['Echo'] });
  const eg = await until(async () => (await call('GET', '/api/files/merge-suggestions')).data.groups.find(g => g.works.filter(w => /Echo/.test(w.path)).length === 4));
  ok(eg, 'four works suggested as one (two of them share a title with the other two)');
  const ew = (lib, p) => echoes.find(w => w.libraryId === lib && w.path === p).id;
  ok((await call('POST', '/api/files/merge-plan', { merges: [{ target: ew(LA, 'Echo'), sources: [ew(LB, 'Echo')] }, { target: ew(LA, 'Echo'), sources: [ew(LB, 'Echo Two')] }] })).status === 400, 'a plan can’t use a work in two merges');
  const pl = (await call('POST', '/api/files/merge-plan?wait=1', { merges: [{ target: ew(LA, 'Echo'), sources: [ew(LB, 'Echo')] }, { target: ew(LA, 'Echo Two'), sources: [ew(LB, 'Echo Two')] }], apart: true })).data;
  ok(pl.jobs.length === 2 && pl.jobs.every(x => x.status === 'done' && x.moved === 1) && fs.readdirSync(path.join(A, 'Echo')).length === 2 && fs.readdirSync(path.join(A, 'Echo Two')).length === 2,
    'split into two merges: each pair merged into its own kept work');
  await wait(500);
  ok(!(await call('GET', '/api/files/merge-suggestions')).data.groups.some(g => g.works.some(w => w.id === ew(LA, 'Echo')) && g.works.some(w => w.id === ew(LA, 'Echo Two'))),
    'the two merged works are kept apart: not suggested together again');

  // Versions share the work's title and metadata; only their chapters differ
  book(path.join(A, 'Berserk', 'Chapter 1.cbz')); book(path.join(A, 'Berserk', 'Chapter 2.cbz')); book(path.join(A, 'Berserk (Colored)', 'Chapter 1.cbz'));
  await call('POST', `/api/libraries/${LA}/scan`, {});
  const colored = await until(async () => (await call('GET', '/api/files/works?q=berserk')).data.works.find(w => /Colored/.test(w.path)));
  const regular = (await call('GET', '/api/files/works?q=berserk')).data.works.find(w => w.path === 'Berserk');
  await call('PATCH', `/api/series/${regular.id}`, { summary: 'Shared summary', genres: ['Dark Fantasy'] });
  const cv = (await call('GET', `/api/series/${colored.id}`)).data;
  ok(cv.work && cv.work.id === regular.id && cv.work.summary === 'Shared summary' && cv.series.edition === 'colored' && cv.books.length === 1 && cv.editions.length === 2,
    'a version shows the work’s shared title and metadata (the Regular version’s), with its own chapters');

  // Merging works with versions: each version's chapters go to the kept work's folder of the same version
  book(path.join(A, 'Kingdom', 'Chapter 1.cbz')); book(path.join(A, 'Kingdom', 'Chapter 2.cbz')); book(path.join(A, 'Kingdom (Raw)', 'Chapter 1.cbz'));
  book(path.join(B, 'Realm', 'Chapter 1.cbz')); book(path.join(B, 'Realm', 'Chapter 2.cbz')); book(path.join(B, 'Realm', 'Chapter 3.cbz'));
  book(path.join(B, 'Realm (Colored)', 'Chapter 1.cbz')); book(path.join(B, 'Realm (Colored)', 'Chapter 2.cbz'));
  fs.writeFileSync(path.join(B, 'Realm (Colored)', 'cover.png'), png(20, 30, [10, 200, 10], 77));
  book(path.join(B, 'Realm (Raw)', 'Chapter 2.cbz'));
  await call('POST', `/api/libraries/${LA}/scan`, {}); await call('POST', `/api/libraries/${LB}/scan`, {});
  const kw = await until(async () => { const w = (await call('GET', '/api/files/works?q=kingdom')).data.works; return w.length === 2 && w; });
  const rw = await until(async () => { const w = (await call('GET', '/api/files/works?q=realm')).data.works; return w.length === 3 && w; });
  const kingdom = kw.find(w => w.path === 'Kingdom'), kingdomRaw = kw.find(w => w.path === 'Kingdom (Raw)'), realm = rw.find(w => w.path === 'Realm');
  // (a version of the kept work picked with it is left as it is: never mixed into the Regular folder)
  let vj = (await call('POST', '/api/files/merge?wait=1', { target: kingdom.id, sources: [kingdomRaw.id] })).data;
  ok(vj.status === 'done' && vj.moved === 0 && vj.skipped === 0 && fs.existsSync(path.join(A, 'Kingdom (Raw)', 'Chapter 1.cbz')) && fs.readdirSync(path.join(A, 'Kingdom')).length === 2,
    'a version of the kept work merged into it: left in its own folder (no chapter taken for a repeat of the Regular one’s)');
  vj = (await call('POST', '/api/files/merge?wait=1', { target: kingdom.id, sources: [realm.id], deleteSources: true })).data;
  const lsA = d => fs.existsSync(path.join(A, d)) ? fs.readdirSync(path.join(A, d)).sort().join('|') : '(none)';
  ok(vj.status === 'done' && !vj.failed.length && lsA('Kingdom') === 'Chapter 1.cbz|Chapter 2.cbz|Chapter 3.cbz' && lsA('Kingdom (Raw)') === 'Chapter 1.cbz|Chapter 2.cbz' &&
    lsA('Kingdom (Colored)') === 'Chapter 1.cbz|Chapter 2.cbz|cover.png',
    `the whole work merged: Regular → Kingdom (${lsA('Kingdom')}), Raw → Kingdom (Raw) (${lsA('Kingdom (Raw)')}), Colored → a new Kingdom (Colored) folder with its cover (${lsA('Kingdom (Colored)')})`);
  ok(vj.moved === 4 && vj.skipped === 2 && vj.versions.length === 2 && !fs.existsSync(path.join(B, 'Realm')) && !fs.existsSync(path.join(B, 'Realm (Colored)')) && !fs.existsSync(path.join(B, 'Realm (Raw)')),
    `its versions’ chapters were kept, not taken for repeats; the other folders deleted (${vj.versions.map(v => v.from + ' → ' + v.to).join(', ')})`);
  const kc = (await call('GET', '/api/files/works?q=kingdom')).data.works.find(w => w.path === 'Kingdom (Colored)');
  const kcv = kc && (await call('GET', `/api/series/${kc.id}`)).data;
  ok(kcv && kcv.series.edition === 'colored' && kcv.work && kcv.work.id === kingdom.id && kcv.books.length === 2 && kcv.editions.length === 3, 'the new Colored folder is a version of the kept work (Regular, Colored, Raw)');
  // A version named without brackets ("Harbor Colored", "Harbor Raw": works of their own for the library) merged in
  // with "delete the other folders": added as that version, not taken for repeats of the Regular chapters and deleted
  book(path.join(A, 'Pier', 'Chapter 1.cbz')); book(path.join(A, 'Pier', 'Chapter 2.cbz'));
  book(path.join(B, 'Harbor Colored', 'Chapter 1.cbz')); book(path.join(B, 'Harbor Colored', 'Chapter 2.cbz'));
  book(path.join(B, 'Harbor Raw', 'Chapter 1.cbz'));
  await call('POST', `/api/libraries/${LA}/scan`, {}); await call('POST', `/api/libraries/${LB}/scan`, {});
  const pier = await until(async () => (await call('GET', '/api/files/works?q=pier')).data.works.find(w => w.path === 'Pier'));
  const hw = await until(async () => { const w = (await call('GET', '/api/files/works?q=harbor')).data.works; return w.length === 2 && w; });
  vj = (await call('POST', '/api/files/merge?wait=1', { target: pier.id, sources: hw.map(w => w.id), deleteSources: true })).data;
  ok(vj.status === 'done' && !vj.failed.length && vj.moved === 3 && vj.skipped === 0 && lsA('Pier') === 'Chapter 1.cbz|Chapter 2.cbz' &&
    lsA('Pier (Colored)') === 'Chapter 1.cbz|Chapter 2.cbz' && lsA('Pier (Raw)') === 'Chapter 1.cbz' && !fs.existsSync(path.join(B, 'Harbor Colored')) && !fs.existsSync(path.join(B, 'Harbor Raw')),
    `"Harbor Colored" and "Harbor Raw" merged as new versions (Pier (Colored): ${lsA('Pier (Colored)')}; Pier (Raw): ${lsA('Pier (Raw)')}), their chapters kept, the old folders deleted`);
  const pc = (await call('GET', '/api/files/works?q=pier')).data.works.find(w => w.path === 'Pier (Colored)');
  const pcv = pc && (await call('GET', `/api/series/${pc.id}`)).data;
  ok(pcv && pcv.series.edition === 'colored' && pcv.work && pcv.work.id === pier.id && pcv.editions.length === 3, 'the new folders are versions of the kept work (Regular, Colored, Raw)');

  // ---- a work folder's own cover image (cover.png…) when the work has no metadata cover ----
  book(path.join(A, 'Covered', 'Chapter 1.cbz'));
  const coverBytes = png(20, 30, [200, 10, 10], 999);
  fs.writeFileSync(path.join(A, 'Covered', 'cover.png'), coverBytes);
  await call('POST', `/api/libraries/${LA}/scan`, {});
  const covered = await until(async () => (await call('GET', '/api/files/works?q=covered')).data.works[0]);
  const cs = (await call('GET', `/api/series/${covered.id}`)).data.series;
  const thumb = await fetch(`${BASE}/api/series/${covered.id}/thumbnail`, { headers: { Cookie: cookie } });
  const tb = Buffer.from(await thumb.arrayBuffer());
  ok(cs.coverSource === 'folder' && thumb.status === 200 && /png/.test(thumb.headers.get('content-type')) && tb.equals(coverBytes), 'a work with no metadata cover uses the cover.png in its folder');
  ok((await call('GET', `/api/series/${regular.id}`)).data.series.coverSource === 'file', 'a work without one still uses its first page');
  fs.unlinkSync(path.join(A, 'Covered', 'cover.png'));
  fs.writeFileSync(path.join(A, 'Covered', 'Cover.WEBP'), coverBytes); // (any case and image type; the folder's date changes)
  await call('POST', `/api/libraries/${LA}/scan`, {});
  await until(async () => { const s = (await call('GET', `/api/series/${covered.id}`)).data.series; return s.coverSource === 'folder' && s.coverV !== cs.coverV; });
  ok(true, 'a changed cover file (Cover.WEBP) is picked up by the next scan');
  // The Edit dialog's cover picker offers it, and it can be chosen (or the first page instead)
  const picks = (await call('GET', `/api/series/${covered.id}/covers`)).data;
  const fc = picks.candidates.find(c => c.kind === 'folder');
  ok(fc && fc.id === 'folder' && fc.name === 'Cover.WEBP' && picks.current === 'auto', 'the cover picker offers the folder’s image (Cover.WEBP)');
  const prev = await fetch(`${BASE}/api/series/${covered.id}/cover-candidate?id=folder`, { headers: { Cookie: cookie } });
  ok(prev.status === 200 && Buffer.from(await prev.arrayBuffer()).equals(coverBytes), 'its preview is the folder’s image');
  const asFile = (await call('POST', `/api/series/${covered.id}/cover`, { choice: 'file' })).data.series;
  ok(asFile.coverSource === 'file', 'choosing the first page uses it instead');
  const asFolder = (await call('POST', `/api/series/${covered.id}/cover`, { choice: 'folder' })).data.series;
  ok(asFolder.coverSource === 'folder' && (await call('GET', `/api/series/${covered.id}/covers`)).data.current === 'folder', 'choosing the folder’s image brings it back (and the picker says so)');
  ok((await call('POST', `/api/series/${regular.id}/cover`, { choice: 'folder' })).status === 400, 'a work without a folder image can’t choose one');

  // ---- File management → Work folders: folders named the downloads' way ----
  book(path.join(A, 'lone_wolf [Colored]', 'Chapter 1.cbz')); book(path.join(A, 'Lone_Wolf', 'Chapter 1.cbz'));
  await call('POST', `/api/libraries/${LA}/scan`, {});
  await until(async () => (await call('GET', '/api/files/works?q=wolf')).data.works.length === 2);
  const other = (await call('GET', '/api/files/works?q=other')).data.works.find(w => w.libraryId === LB);
  await call('PATCH', `/api/series/${other.id}`, { title: 'Another: Story?' });                 // a title with characters a folder can't have
  const dupW = (await call('GET', '/api/files/works?q=dup')).data.works.find(w => w.path === 'Dup');
  if (dupW) await call('PATCH', `/api/series/${dupW.id}`, { title: 'DUP' });                      // capital letters only: not listed
  const otherBook = (await call('GET', `/api/series/${other.id}`)).data.books[0];
  await call('PUT', `/api/books/${otherBook.id}/progress`, { page: 1, completed: true });
  const coll = (await call('POST', '/api/collections', { name: 'Shelf', seriesIds: [other.id] })).data.collection;
  const rlist = (await call('POST', '/api/readlists', { name: 'Queue', bookIds: [otherBook.id] })).data.readlist;
  const fp = (await call('GET', '/api/files/folders')).data;
  const prop = from => fp.items.find(x => x.from === from);
  ok(prop('lone_wolf [Colored]') && prop('lone_wolf [Colored]').toName === 'lone_wolf (Colored)' && prop('Other') && prop('Other').toName === 'Another Story',
    `proposals: "lone_wolf [Colored]" → "${(prop('lone_wolf [Colored]') || {}).toName}", "Other" → "${(prop('Other') || {}).toName}"`);
  ok(!prop('Dup') && !prop('Lone_Wolf') && !prop('Saga'), 'folders whose names would stay the same or only change capital letters aren’t listed');
  ok((await call('GET', `/api/files/folders?library=${LA}`)).data.items.every(x => x.libraryId === LA), 'proposals for one library');
  const fj = (await call('POST', '/api/files/folders?wait=1', { items: [{ seriesId: other.id, toName: 'Another Story' }, { seriesId: prop('lone_wolf [Colored]').seriesId, toName: 'lone_wolf (Colored)' }] })).data;
  ok(fj.status === 'done' && fj.renamed === 2 && fs.existsSync(path.join(B, 'Another Story', 'Chapter 1.cbz')) && !fs.existsSync(path.join(B, 'Other')) && fs.existsSync(path.join(A, 'lone_wolf (Colored)')),
    'the folders are renamed on disk');
  const moved = (await call('GET', '/api/files/works?q=another')).data.works.find(w => w.path === 'Another Story');
  ok(moved && moved.id !== other.id && !(await call('GET', `/api/series/${other.id}`)).data.series, 'the work moved to the new folder (a new id, the old one gone)');
  const mv = (await call('GET', `/api/series/${moved.id}`)).data;
  ok(mv.series.title === 'Another: Story?' && mv.books.length === 1 && mv.books[0].progress && mv.books[0].progress.completed, 'its edits and reading progress came along');
  ok((await call('GET', `/api/collections/${coll.id}`)).data.collection.series.some(s => s.id === moved.id), 'its collection has it under the new id');
  ok((await call('GET', `/api/readlists/${rlist.id}`)).data.readlist.books.some(b => b.id === mv.books[0].id), 'its read list has its chapter under the new id');
  await scanned(LB); await wait(300);
  ok((await call('GET', '/api/files/works?q=another')).data.works.length === 1, 'a scan afterwards finds the same work, not a new one');
  ok(!(await call('GET', '/api/files/folders')).data.items.some(x => x.seriesId === moved.id), 'it isn’t proposed again');

  // ---- one-shots combined into one work (each a chapter, numbered in the order picked) ----
  const C = path.join(TMP, 'lib-c');
  for (const name of ['Spring Tale', 'Autumn Leaves', 'Winter Night']) book(path.join(C, name + '.cbz'));
  book(path.join(C, 'Taken', 'Chapter 1.cbz'));
  const LC = (await call('POST', '/api/libraries', { name: 'C', root: C, metadata: { autoFetch: false } })).data.library.id;
  await scanned(LC);
  const cw = [];
  for (const q of ['Spring', 'Autumn', 'Winter', 'Taken']) cw.push(...(await call('GET', `/api/files/works?q=${q}`)).data.works.filter(w => w.libraryId === LC));
  const one = title => cw.find(w => w.title === title);
  ok(['Spring Tale', 'Autumn Leaves', 'Winter Night'].every(x => one(x) && one(x).oneshot) && one('Taken') && !one('Taken').oneshot, 'files in a library’s folder are one-shots');
  const order = [one('Winter Night').id, one('Spring Tale').id, one('Autumn Leaves').id];
  const winterBook = (await call('GET', `/api/series/${order[0]}`)).data.books[0];
  await call('PUT', `/api/books/${winterBook.id}/progress`, { page: 1, completed: true });
  const shelf = (await call('POST', '/api/collections', { name: 'Seasons shelf', seriesIds: [order[1]] })).data.collection;
  ok((await call('POST', '/api/files/combine', { library: LC, name: 'Seasons', order: [order[0]] })).status === 400 &&
    (await call('POST', '/api/files/combine', { library: LC, name: 'Seasons', order: [order[0], one('Taken').id] })).status === 400 &&
    (await call('POST', '/api/files/combine', { library: LC, name: 'Taken', order })).status === 409 &&
    (await call('POST', '/api/files/combine', { library: LC, name: '', order })).status === 400 &&
    (await call('POST', '/api/files/combine', { library: LC, name: 'Seasons', order }, bob)).status === 403,
    'combining needs two one-shots or more of one library, a folder name not taken, an administrator');
  const cj = (await call('POST', '/api/files/combine?wait=1', { library: LC, name: 'Seasons', title: 'The Seasons', order })).data;
  ok(cj.status === 'done' && cj.moved === 3 && cj.combined && cj.combined.folder === 'Seasons' && fs.readdirSync(path.join(C, 'Seasons')).length === 3 &&
    !fs.existsSync(path.join(C, 'Spring Tale.cbz')), `the files moved into the new folder (${fs.readdirSync(path.join(C, 'Seasons')).join(', ')})`);
  const sw = (await call('GET', `/api/series/${cj.combined.seriesId}`)).data;
  const chap = sw.books.slice().sort((a, b) => a.numberSort - b.numberSort);
  ok(sw.series.title === 'The Seasons' && !sw.series.oneshot && chap.map(b => b.number).join() === '1,2,3' && chap.map(b => b.title).join('|') === 'Winter Night|Spring Tale|Autumn Leaves',
    `one work, each one-shot a chapter numbered in the order picked (${chap.map(b => b.number + ' ' + b.title).join('; ')})`);
  ok(chap[0].progress && chap[0].progress.completed && !(await call('GET', `/api/series/${order[1]}`)).data.series &&
    (await call('GET', `/api/collections/${shelf.id}`)).data.collection.series.some(s => s.id === cj.combined.seriesId),
    'reading progress came along; the one-shots are gone; a collection that had one has the new work');
  await call('POST', `/api/libraries/${LC}/scan`, {}); await scanned(LC); await wait(300);
  const sw2 = (await call('GET', `/api/series/${cj.combined.seriesId}`)).data;
  ok(sw2.series && sw2.books.length === 3 && sw2.books.slice().sort((a, b) => a.numberSort - b.numberSort).map(b => b.title).join('|') === 'Winter Night|Spring Tale|Autumn Leaves' &&
    !(await call('GET', '/api/files/works?q=Spring')).data.works.some(w => w.libraryId === LC && w.oneshot), 'a scan afterwards finds the same work and chapter order, no one-shots again');

  console.log(`\nALL ${passed} FILE MANAGEMENT CHECKS PASSED`);
  srv.kill();
  process.exit(0);
})().catch(e => { console.error('\nFAILED:', e.message, '\n' + log.slice(-2500)); try { srv.kill(); } catch {} process.exit(1); });
