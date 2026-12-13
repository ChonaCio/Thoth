// Test runner: node tests/run.js [quick|all|<suite> ...]
//   quick (default): offline suites, about a minute
//   all: also the slow or online ones (processes ≈ 3 min and ~1 GB of temporary files; metadata, providers
//        and updater talk to the real metadata sites / GitHub)
// Every suite runs the server from this checkout with its own temporary data folder; suites that change
// app files (updater, processes) work on a temporary copy. Nothing in data/ is touched.
const { spawnSync } = require('child_process');
const fs = require('fs'), path = require('path'), os = require('os');

const APP = path.resolve(__dirname, '..');
const SUITES = {
  i18n: { file: 'check-i18n.js', quick: true },        // every translation key exists in all languages
  auth: { file: 'test-auth.js', quick: true },         // first user, sign-in, sessions, roles, users API
  version: { file: 'test-version.js', quick: true },   // version from git / build info / installed update
  library: { file: 'test-library.js', quick: true },   // scanning, browsing, progress, collections, read lists
  versions: { file: 'test-versions.js', quick: true }, // "Work (Colored)" grouping, scan worker
  oneshots: { file: 'test-oneshots.js', quick: true }, // one-shot works
  supervisor: { file: 'test-supervisor.js', quick: true }, // built-in supervisor: restart, crash restart
  display: { file: 'test-display.js', quick: true },   // library/work defaults, filters & facets, scan progress
  folders: { file: 'test-folder-sources.js', quick: true }, // folder metadata sources (JSON files matched to books/works)
  scans: { file: 'test-scans.js', quick: true },       // quick/changes/full scans, saved scan index, default order
  works: { file: 'test-works.js', quick: true },       // chapter order, advanced search, hiding/deleting works
  covers: { file: 'test-covers.js', quick: true },     // Edit dialog data (value sources, new fields), cover picker
  rename: { file: 'test-rename.js', quick: true },     // batch renaming; metadata matching with alternative titles
  links: { file: 'test-links.js', quick: true },       // work links, JSON re-matching on updates, several matches, covers from links
  netshare: { file: 'test-netshare.js', quick: true }, // network shares as libraries: addresses, mount help, sign-in kept on the server, a real \\localhost\C$ library on Windows
  identify: { file: 'test-identify.js', quick: true }, // Identify with several sites: in parallel, time limits, a lookup already running (stand-in sites)
  terms: { file: 'test-terms.js', quick: true },       // one name per genre/tag, sources combined, people filters, sort by score
  files: { file: 'test-files.js', quick: true },       // file management: deleting duplicates, merging works, works cache, covers ahead
  filelocks: { file: 'test-file-locks.js', quick: true }, // file jobs: locked files, a disk that stops answering, job phases
  catalog: { file: 'test-catalog.js', quick: true },   // external catalog: crawling fake sites (several works at once), catalog, merges, covers
  backup: { file: 'test-backup.js', quick: true },      // server backup export/import; private/public collections and read lists, kept while a folder is away
  cachedisk: { file: 'test-cache-disk.js', quick: true }, // caches saved to disk and taken back after a restart (only while the data is the same)
  downloads: { file: 'test-downloads.js', quick: true }, // download jobs: chapters from fake sites into a library as CBZ, broken/premium copies, best quality
  render: { file: 'test-render.js', quick: true },
  crawlrules: { file: 'test-crawl-rules.js', quick: true }, // catalog rules: title keys, page charsets, robots.txt errors, 429 slow-down, metadata links     // pages built in a headless browser: the address guard; building (skipped without Chrome/Edge/Chromium)
  requests: { file: 'test-requests.js', quick: true },  // Processes → Requests: every request with its steps, totals per route, filters, secrets hidden
  concurrency: { file: 'test-concurrency.js', quick: true }, // big library and catalog: saves don't rebuild the catalog, matches still follow, many tabs at once stay quick
  processes: { file: 'test-processes.js' },           // scan pool, server settings, restarts (slow, big temp files)
  metadata: { file: 'test-metadata.js' },              // online metadata end to end (network)
  providers: { file: 'test-providers-live.js' },       // each metadata site answers (network)
  updater: { file: 'test-updater.js', copy: true }     // installing an update (downloads from GitHub)
};

const args = process.argv.slice(2);
// "quick" and "all" expand to their suites; names can be combined ("quick metadata")
const names = [...new Set((args.length ? args : ['quick']).flatMap(a =>
  a === 'quick' ? Object.keys(SUITES).filter(n => SUITES[n].quick) : a === 'all' ? Object.keys(SUITES) : [a]))];
for (const n of names) if (!SUITES[n]) { console.error(`Unknown suite "${n}". Suites: ${Object.keys(SUITES).join(', ')}`); process.exit(2); }

// A copy of the app without data, git, media or installed-update records
function appCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thoth-app-'));
  fs.cpSync(APP, dir, { recursive: true, filter: p => !/[\\/](\.git|\.updates|data|node_modules|media|\.claude|\.update-state\.json|\.build-info\.json)([\\/]|$)/.test(p.slice(APP.length)) });
  return dir;
}

const results = [];
for (const n of names) {
  const s = SUITES[n];
  const target = s.copy ? appCopy() : APP;
  console.log(`\n=== ${n} (${s.file}) ===`);
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [path.join(__dirname, s.file), target], { stdio: 'inherit' });
  results.push({ n, ok: r.status === 0, s: ((Date.now() - t0) / 1000).toFixed(0) });
}
console.log('\n' + results.map(r => `${r.ok ? 'PASS' : 'FAIL'}  ${r.n} (${r.s} s)`).join('\n'));
process.exit(results.every(r => r.ok) ? 0 : 1);
