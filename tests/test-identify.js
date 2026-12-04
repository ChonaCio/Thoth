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

  // ---- a wrong identification replaced ----
  // "Moon" was matched with the wrong work on AniList and Kitsu (searched by its folder name); the right work is
  // "Right Title". Identify with the right AniList entry: Kitsu is searched again with the right work's titles, not
  // sent back to its old entry by the old match's address, and nothing of the wrong work stays
  const ENTRY = { anilist: { wrong: '100', right: '200' }, kitsu: { wrong: '300', right: '400' } };
  const URL_OF = { anilist: id => 'https://anilist.co/manga/' + id, kitsu: id => 'https://kitsu.io/manga/' + id };
  const searched = [];
  for (const site of ['anilist', 'kitsu']) {
    BY_ID[site].search = async q => { searched.push(site + ':' + q); return /right/i.test(q) ? [{ id: ENTRY[site].right, title: 'Right Title' }] : [{ id: ENTRY[site].wrong, title: 'Moon' }]; };
    BY_ID[site].fetch = async id => { const right = id === ENTRY[site].right; return { id, url: URL_OF[site](id), title: right ? 'Right Title' : 'Moon', altTitles: right ? ['Right Alt'] : ['Wrong Alt'], summary: right ? 'The right one.' : 'The wrong one.' }; };
  }
  store.db.series.S2 = { id: 'S2', libraryId: 'L1', relPath: 'Moon', name: 'Moon', meta: {}, overrides: {}, created: lib.created, updated: lib.created };
  await meta.refreshSeries('S2');
  const ids = () => (store.db.series.S2.provider.matches || []).map(m => m.provider + ':' + m.id).sort().join();
  const wrongFirst = ids();
  // (without replacing — "keep the other sites' matches" — Kitsu stays on its old entry, through its address)
  await meta.identify('S2', [{ provider: 'anilist', id: '200' }], { replace: false });
  const kept = ids();
  searched.length = 0;
  const done = await meta.identify('S2', [{ provider: 'anilist', id: '200' }]);
  const sm = store.seriesMeta(store.db.series.S2);
  ok(wrongFirst === 'anilist:100,kitsu:300' && kept === 'anilist:200,kitsu:300' && ids() === 'anilist:200,kitsu:400' && searched.some(q => /^kitsu:Right Title$/.test(q)) &&
    !sm.altTitles.includes('Wrong Alt') && sm.summary === 'The right one.' && done.links.every(l => /\/(200|400)$/.test(l.url)),
    `a wrong identification is replaced: the other sites are searched again with the picked work's title, the old entries, links and titles are gone (${wrongFirst} → ${ids()}; kept without replacing: ${kept}; Kitsu searched as ${searched.filter(q => q.startsWith('kitsu')).join(', ')})`);

  // ---- the background lookups ask only the library's enabled sites, and don't go through the folder sources'
  // folders again for every work ----
  const local = require(path.join(APP, 'library', 'metadata', 'local.js'));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'thoth-ident-src-'));
  fs.writeFileSync(path.join(folder, 'Sun.json'), JSON.stringify({ title: 'Sun', summary: 'From the folder.' }));
  store.db.metadataSources = store.db.metadataSources || {};
  store.db.metadataSources['folder-t1'] = { id: 'folder-t1', name: 'Folder', folder, match: 'name', created: lib.created };
  const asked = new Set();
  for (const p of PROVIDERS) {
    p.search = async q => { asked.add(p.id); return [{ id: 'x', title: q }]; };
    p.fetch = async id => { asked.add(p.id); return { id, title: 'Sun', url: 'https://example.invalid/' + p.id + '/' + id }; };
  }
  lib.metadata = { cover: 'never', providers: [{ id: 'folder-t1', enabled: true }].concat(PROVIDERS.map(p => ({ id: p.id, enabled: p.id === 'anilist' }))) };
  store.db.series.S3 = { id: 'S3', libraryId: 'L1', relPath: 'Sun', name: 'Sun', meta: {}, overrides: {}, created: lib.created, updated: lib.created,
    provider: { locked: [{ provider: 'kitsu', id: 'old' }] } }; // (picked on Kitsu by hand once; Kitsu is off now)
  await meta.applyLocal('L1'); // (as after a scan: the folder's index in memory)
  let walks = 0;
  const build = local.buildIndex;
  local.buildIndex = (...a) => { walks++; return build(...a); };
  const batchDone = () => new Promise(r => { const i = setInterval(() => { const x = meta.info(); if (!x.current.length && !x.queue) { clearInterval(i); r(); } }, 25); });
  for (const id of ['S1', 'S2']) store.db.series[id].hidden = true; // (only S3 in this batch)
  meta.enqueueLibrary('L1', 'all');
  await wait(50);
  await batchDone();
  local.buildIndex = build;
  const p3 = store.db.series.S3.provider;
  const batch = tasks.list().recent.find(x => x.title === 'Metadata lookups');
  const line = (tasks.get(batch.id, { lines: 50 }).lines || []).find(l => /"Sun": matched/.test(l)) || '';
  ok([...asked].join() === 'anilist' && p3.matches.map(m => m.provider).join() === 'anilist' && walks === 0 && store.db.series.S3.local && store.db.series.S3.local.merged.summary === 'From the folder.',
    `the background lookups ask only the enabled sites (asked: ${[...asked].join(', ')}), not one turned off where an entry was picked by hand once; the folder source's index in memory is used, its folder not read again (${walks} time(s))`);
  ok(/sites asked AniList [\d.]+ s; folder sources [\d.]+ s; covers [\d.]+ s\)/.test(line), `the batch's log says where each work's time went (${line.replace(/^.*?"Sun"/, '"Sun"')})`);

  console.log(`\nALL ${passed} IDENTIFY CHECKS PASSED`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
