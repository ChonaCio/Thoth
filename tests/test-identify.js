// node tests/test-identify.js <app dir> — Identify with several sites picked (offline: the metadata sites are
// replaced by stand-ins in this process). The sites are asked at the same time with a time limit each, so a slow
// or silent one doesn't hold the others up; Identify waits for a lookup of the same work already in progress (and
// its picks win over it); the task logs each site as it answers.
const path = require('path'), fs = require('fs'), os = require('os'), assert = require('assert');
const APP = path.resolve(process.argv[2]);
process.env.THOTH_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'thoth-ident-'));
process.env.THOTH_CANDIDATES_DELAY_MS = '600000';
process.env.THOTH_META_SITE_LIMIT_MS = '1000';
const store = require(path.join(APP, 'library', 'db.js'));
const meta = require(path.join(APP, 'library', 'metadata', 'index.js'));
const { PROVIDERS, BY_ID } = require(path.join(APP, 'library', 'metadata', 'providers.js'));
const tasks = require(path.join(APP, 'library', 'tasks.js'));
let passed = 0;
const ok = (c, m) => { assert(c, m); passed++; console.log('  ✓', m); };
const wait = ms => new Promise(r => setTimeout(r, ms));
const taskDone = async id => { for (let i = 0; i < 400; i++) { const t = tasks.get(id, { lines: 50 }); if (t.status !== 'running') return t; await wait(25); } return tasks.get(id, { lines: 50 }); };

// Stand-ins: no site finds anything but AniList and Kitsu (each taking 600 ms); MangaDex never answers at all
for (const p of PROVIDERS) { p.search = async () => []; p.fetch = async () => null; }
for (const id of ['anilist', 'kitsu']) {
  BY_ID[id].search = async () => { await wait(600); return [{ id: 'auto', title: 'Moon Walk' }]; };
  BY_ID[id].fetch = async x => { await wait(600); return { id: x, title: 'Moon Walk ' + x, url: 'https://example.invalid/' + id + '/' + x }; };
}
BY_ID.mangadex.fetch = () => new Promise(() => {});
const lib = { id: 'L1', name: 'Lib', root: process.env.THOTH_DATA_DIR, created: new Date().toISOString(), metadata: { cover: 'never' } };
store.db.libraries.L1 = lib;
store.db.series.S1 = { id: 'S1', libraryId: 'L1', relPath: 'Moon Walk', name: 'Moon Walk', meta: {}, overrides: {}, created: lib.created, updated: lib.created };

(async () => {
  // ---- several sites picked, one never answers: the others in parallel, that one left out at its limit ----
  let t0 = Date.now();
  let res = await meta.identify('S1', [{ provider: 'anilist', id: 'a1' }, { provider: 'kitsu', id: 'k1' }, { provider: 'mangadex', id: 'm1' }], { background: true });
  ok(res && res.task && Date.now() - t0 < 300, 'several sites: answered at once with a task (Processes → Tasks)');
  let t = await taskDone(res.task);
  const took = Date.now() - t0;
  let p = store.db.series.S1.provider;
  ok(t.status === 'done' && took < 5000 && p.matches.map(m => m.provider + ':' + m.id).sort().join() === 'anilist:a1,kitsu:k1' && p.locked.length === 3,
    `a site that never answers is left out at its time limit; the others were asked at the same time (${took} ms; ${p.matches.map(m => m.provider + ':' + m.id).join(', ')})`);
  ok(t.lines.some(l => /AniList: read entry a1/.test(l)) && t.lines.some(l => /MangaDex: no answer in 1 s/.test(l)) && /matched on/.test(t.summary),
    `the task logs each site as it answers (${t.lines.filter(l => /AniList|MangaDex/.test(l)).slice(-2).join(' | ')})`);

  // ---- Identify while an automatic lookup of the same work runs: it waits, and its picks win ----
  delete store.db.series.S1.provider;
  const auto = meta.refreshSeries('S1'); // (finds entry "auto" on both sites)
  await wait(100);
  t0 = Date.now();
  res = await meta.identify('S1', [{ provider: 'anilist', id: 'picked' }, { provider: 'kitsu', id: 'picked' }], { background: true });
  await auto;
  t = await taskDone(res.task);
  p = store.db.series.S1.provider;
  ok(t.status === 'done' && p.matches.every(m => m.id === 'picked') && p.locked.map(l => l.id).join() === 'picked,picked' && t.lines.some(l => /waiting for a lookup/.test(l)),
    `Identify during an automatic lookup of the work waits for it, then its picks are used (${p.matches.map(m => m.provider + ':' + m.id).join(', ')})`);

  // ---- one site picked: answered when done (not a task), the same way ----
  const one = await meta.identify('S1', [{ provider: 'kitsu', id: 'only' }]);
  ok(one && one.matches.some(m => m.provider === 'kitsu' && m.id === 'only') && one.locked.length === 1, 'one site picked: done before answering');

  console.log(`\nALL ${passed} IDENTIFY CHECKS PASSED`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
