// node tests/test-netshare.js <app dir> — Network shares as libraries (library/netshare.js): addresses typed as a
// library folder (\\NAS\Comics, //NAS/Comics, smb://, nfs://), how to mount one on Linux, a share's sign-in kept on
// the server only, and a scan that keeps what's under a folder it couldn't read. On Windows also for real, through
// this computer's own administrative share (\\localhost\C$: SMB to itself, nothing leaves the computer): a library
// added as smb://localhost/C$/… is scanned through the network path; a share that isn't there is refused.
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), os = require('os'), assert = require('assert');
const APP = path.resolve(process.argv[2]);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'thoth-net-'));
const DATA = path.join(TMP, 'data'), MEDIA = path.join(TMP, 'media');
process.env.THOTH_DATA_DIR = DATA;
const WIN = process.platform === 'win32';
const { makeZip, png } = (() => { const src = fs.readFileSync(path.join(__dirname, 'make-comics.js'), 'utf8').replace(/const root = [\s\S]*$/, 'module.exports = { png, makeZip };'); const mod = { exports: {} }; new Function('module', 'require', '__dirname', src)(mod, require, __dirname); return mod.exports; })();
for (const w of ['Moon Walk', 'Star Road']) {
  fs.mkdirSync(path.join(MEDIA, w), { recursive: true });
  for (const n of [1, 2]) fs.writeFileSync(path.join(MEDIA, w, `Chapter ${n}.cbz`), makeZip([['p.png', png(120, 160, [90, 60, 30], n)]]));
}
let passed = 0;
const ok = (c, m) => { assert(c, m); passed++; console.log('  ✓', m); };
const net = require(path.join(APP, 'library', 'netshare.js'));
const core = require(path.join(APP, 'library', 'scan-core.js'));

const PORT = 3981, BASE = `http://127.0.0.1:${PORT}`;
let srv, cookie, log = '';
function start() {
  return new Promise((resolve, reject) => {
    srv = spawn(process.execPath, ['server.js'], { cwd: APP, env: { ...process.env, PORT, HOST: '127.0.0.1', THOTH_DATA_DIR: DATA, THOTH_NO_WARM: '1', THOTH_CATALOG_WARM_DELAY_MS: '600000', THOTH_SHARE_TIMEOUT_MS: '8000' } });
    srv.stdout.on('data', d => { log += d; if (log.includes('Libraries:')) resolve(); }); srv.stderr.on('data', d => { log += d; });
    srv.on('exit', c => reject(new Error('exit ' + c + log)));
  });
}
const call = async (m, u, b) => {
  const r = await fetch(BASE + u, { method: m, headers: Object.assign({ 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}), body: m === 'GET' ? undefined : JSON.stringify(b || {}) });
  const sc = r.headers.get('set-cookie');
  return { status: r.status, data: await r.json().catch(() => null), cookie: sc ? sc.split(';')[0] : null };
};
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 30000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await wait(150); } throw new Error('timeout waiting'); }

(async () => {
  // ---- addresses ----
  const P = s => { const a = net.parse(s); return a ? [a.proto, a.host, a.share, a.sub.join('/'), a.user || ''].join('|') : null; };
  ok(P('\\\\NAS\\Comics\\Manga') === 'smb|NAS|Comics|Manga|' && P('smb://me@nas.local/Comics/Manga%20One') === 'smb|nas.local|Comics|Manga One|me' &&
    P('cifs://192.168.1.5/media') === 'smb|192.168.1.5|media||' && P('nfs://nas/volume1/comics') === 'nfs|nas|volume1|comics|' &&
    P(path.join(MEDIA, 'Moon Walk')) === null && P('C:\\Comics') === null && P('/srv/comics') === null,
    'network addresses: \\\\NAS\\share, smb://user@host/share (escapes decoded), cifs://, nfs://; local folders are not');
  ok(P(WIN ? '//NAS/Comics' : '//NAS/Comics') === 'smb|NAS|Comics||', '//host/share is a network address (unless it is a folder of this computer)');
  const hs = net.mountHelp({ proto: 'smb', host: 'nas', share: 'Comics', sub: ['Manga'] }), hn = net.mountHelp({ proto: 'nfs', host: 'nas', share: 'volume1', sub: ['comics'] });
  ok(/^\/\/nas\/Comics\s+\/mnt\/thoth\/Comics\s+cifs\s+credentials=\/etc\/thoth\/Comics\.cred,/.test(hs.fstab) && hs.folder === '/mnt/thoth/Comics/Manga' && !/password=[^Y]/.test(hs.commands.join('\n')) &&
    /^nas:\/volume1\/comics\s+\/mnt\/thoth\/volume1\s+nfs\s+ro,nofail,_netdev/.test(hn.fstab),
    `how to mount a share on Linux: an /etc/fstab line (SMB with a credentials file, no password in it; NFS read-only) (${hs.fstab})`);
  let bad = null;
  try { await net.resolve('smb://bad host/x'); } catch (e) { bad = e.code; }
  ok(bad === 'folderNotFound', 'a malformed address is refused');
  if (!WIN) {
    let e1 = null;
    try { await net.resolve('smb://thoth-test-nas/NoSuchShare/Manga'); } catch (e) { e1 = e; }
    ok(e1 && e1.code === 'shareNotMounted' && e1.help && /thoth-test-nas\/NoSuchShare/.test(e1.help.fstab), 'Linux/macOS: a share that isn’t mounted → how to mount it');
  }

  // ---- a folder that can't be read this time: reported, not taken for gone ----
  {
    const orig = fs.promises.readdir;
    fs.promises.readdir = async (p, o) => { if (/Star Road$/.test(p)) throw Object.assign(new Error('i/o error'), { code: 'EIO' }); return orig.call(fs.promises, p, o); };
    const l = await core.listFiles(MEDIA);
    fs.promises.readdir = orig;
    const gone = await core.listFiles(path.join(TMP, 'media-none')).catch(e => e.code);
    ok(l.unreadDirs.join() === 'Star Road' && l.files.length === 2 && !l.index.dirs['Star Road'] && gone === 'ENOENT',
      `a folder that couldn't be read (EIO) is reported apart (${l.unreadDirs.join()}), not kept in the index; a folder that's gone isn't`);
  }

  // ---- the server ----
  await start();
  cookie = (await call('POST', '/api/setup', { username: 'admin', password: 'adminpass1' })).cookie;
  const ov = (await call('GET', '/api/fs/network')).data;
  ok(ov && ov.signIn === WIN && Array.isArray(ov.shares), `the server says whether it signs in to shares itself (${ov.platform}: ${ov.signIn})`);

  if (WIN) {
    // The temp folder through this computer's own C$ share, as an smb:// address
    const drive = MEDIA.slice(0, 1).toUpperCase();
    const unc = `\\\\localhost\\${drive}$\\${MEDIA.slice(3)}`;
    const smb = `smb://localhost/${drive}$/${MEDIA.slice(3).split(path.sep).join('/')}`;
    const reachable = fs.existsSync(unc);
    if (!reachable) console.log('  (skipped: \\\\localhost\\' + drive + '$ is not reachable here)');
    else {
      const add = await call('POST', '/api/libraries', { name: 'NAS', root: smb, metadata: { autoFetch: false } });
      ok(add.status === 201 && add.data.library.root.toLowerCase() === unc.toLowerCase() && add.data.library.share && add.data.library.share.network && add.data.library.share.host === 'localhost',
        `a library added as ${smb}: the server uses ${add.data && add.data.library.root}`);
      const L = add.data.library.id;
      const lib = await until(async () => { const x = (await call('GET', '/api/libraries')).data.libraries.find(l => l.id === L); return x && !x.scanning && x.lastScan && x; });
      ok(lib.seriesCount === 2 && lib.booksCount === 4 && !lib.scanError, `…scanned through the network path: 2 works, 4 books (${lib.seriesCount}, ${lib.booksCount})`);
      const fsr = (await call('GET', '/api/fs?path=' + encodeURIComponent(smb))).data;
      ok(fsr && fsr.dirs.map(d => d.name).sort().join() === 'Moon Walk,Star Road', 'the folder browser opens a network address too');
      // A sign-in kept on the server only: the browser gets the user name, never the password
      const pa = await call('PATCH', `/api/libraries/${L}`, { root: smb, shareLogin: { user: 'reader', password: 'not-a-real-password' } });
      const saved = JSON.parse(fs.readFileSync(path.join(DATA, 'shares.json'), 'utf8'));
      const view = JSON.stringify((await call('GET', '/api/libraries')).data);
      const backup = JSON.stringify((await call('GET', '/api/backup')).data || '');
      ok(pa.status === 200 && saved['localhost\\' + drive.toLowerCase() + '$'] && saved['localhost\\' + drive.toLowerCase() + '$'].user === 'reader' && /"login":\{"user":"reader","hasPassword":true\}/.test(view) &&
        !view.includes('not-a-real-password') && !backup.includes('not-a-real-password') && !log.includes('not-a-real-password'),
        'a share’s sign-in: saved on the server; the browser sees the user name only; not in backups or the log');
      // (an empty password keeps the saved one; an empty user name forgets it)
      await call('PATCH', `/api/libraries/${L}`, { root: smb, shareLogin: { user: 'reader', password: '' } });
      const kept = JSON.parse(fs.readFileSync(path.join(DATA, 'shares.json'), 'utf8'))['localhost\\' + drive.toLowerCase() + '$'];
      await call('PATCH', `/api/libraries/${L}`, { root: smb, shareLogin: { user: '', password: '' } });
      const forgot = JSON.parse(fs.readFileSync(path.join(DATA, 'shares.json'), 'utf8'))['localhost\\' + drive.toLowerCase() + '$'];
      ok(kept && kept.password === 'not-a-real-password' && !forgot, 'an empty password keeps the saved one; an empty user name forgets the sign-in');
    }
    // Signing in with a saved login (net use, the password on its standard input): a share on this computer that
    // isn't there, so the sign-in is refused — and told apart, without waiting for a prompt
    net.saveLogin('127.0.0.1', 'thoth-no-such-share', { user: 'thoth-test-user', password: 'not-a-real-password' });
    const t0 = Date.now();
    const signIn = await net.reach('\\\\127.0.0.1\\thoth-no-such-share').then(() => 'reached', e => e.code);
    ok(/^(shareBadLogin|shareUnreachable|shareSignInFailed|folderNotFound)$/.test(signIn) && Date.now() - t0 < 30000, `a saved sign-in is tried when the share refuses Thoth (${signIn}, ${Date.now() - t0} ms)`);
    net.saveLogin('127.0.0.1', 'thoth-no-such-share', { user: '' });
    // A share that isn't there (on this computer: nothing asked on the network)
    const none = await call('POST', '/api/libraries', { name: 'X', root: '\\\\127.0.0.1\\thoth-no-such-share' });
    ok(none.status === 400 && /^(folderNotFound|shareUnreachable|shareNeedsLogin)$/.test(none.data.error), `a share that isn't there is refused (${none.data.error})`);
  } else {
    const nm = await call('POST', '/api/libraries', { name: 'X', root: 'smb://thoth-test-nas/Comics' });
    ok(nm.status === 400 && nm.data.error === 'shareNotMounted' && nm.data.help && /cifs/.test(nm.data.help.fstab), 'a share that isn’t mounted: refused, with how to mount it');
  }

  console.log(`\nALL ${passed} NETWORK SHARE CHECKS PASSED`);
  srv.kill();
  setTimeout(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} process.exit(0); }, 500);
})().catch(e => { console.error('FAILED:', e.message); console.error(log.slice(-3000)); try { srv.kill(); } catch {} process.exit(1); });
