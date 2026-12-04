// Network shares as library folders: Windows shared folders and Samba (SMB/CIFS), NFS, and NAS shares.
//
// What can be typed as a library's folder:
//   \\NAS\Comics\Manga     //NAS/Comics/Manga     smb://NAS/Comics/Manga     nfs://NAS/volume1/comics
//
// Windows server: SMB (and NFS, with Windows' NFS client) paths are used directly as \\host\share\… paths. A share
// that asks to sign in gets a user name and password (kept on the server in data/shares.json — never sent to the
// browser, never logged, not in backups); Thoth signs in with `net use` (the password goes in on its standard
// input, not on a command line) when the share refuses it: before scans, at startup and when the library is saved.
//
// Linux / macOS server: a share has to be mounted by the system (it takes root, which Thoth doesn't have); an
// smb:// or nfs:// address is looked up among the mounted shares and used through its mount point. Not mounted:
// the answer says how to mount it (an /etc/fstab line).
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');
const store = require('./db');

const WIN = process.platform === 'win32';
const SHARES_FILE = path.join(store.DATA_DIR, 'shares.json');
const NETWORK_FS = new Set(['cifs', 'smb3', 'smbfs', 'smb', 'nfs', 'nfs4', 'afpfs', 'fuse.sshfs', 'sshfs', 'davfs', 'fuse.davfs2', 'webdav', '9p', 'fuse.rclone']);
const REACH_MS = Number(process.env.THOTH_SHARE_TIMEOUT_MS) || 15000;
const err = (status, code, message, extra) => Object.assign(new Error(message), { status, code }, extra || {});

/* ---------------- addresses ---------------- */
// → { proto: 'smb'|'nfs', host, share, sub: [folders], user } or null (not a network address)
function parse(input) {
  const s = String(input || '').trim();
  let m;
  if ((m = /^\\\\([^\\/]+)[\\/]+([^\\/]+)[\\/]*(.*)$/.exec(s))) return { proto: 'smb', host: m[1], share: m[2], sub: split(m[3]), user: null };
  // (//host/share: a network address on Windows; elsewhere only when it isn't a folder of this computer)
  if ((m = /^\/\/([^/]+)\/+([^/]+)\/*(.*)$/.exec(s)) && (WIN || !exists(s))) return { proto: 'smb', host: m[1], share: m[2], sub: split(m[3]), user: null };
  if ((m = /^(smb|cifs|nfs):\/\/(?:([^@/]+)@)?([^/:@]+)(?::\d+)?\/+([^/?#]+)\/*([^?#]*)$/i.exec(s))) {
    const dec = x => { try { return decodeURIComponent(x); } catch { return x; } };
    return { proto: m[1].toLowerCase() === 'nfs' ? 'nfs' : 'smb', host: m[3], share: dec(m[4]), sub: split(m[5]).map(dec), user: m[2] ? dec(m[2].split(':')[0]) : null };
  }
  return null;
}
const split = rest => String(rest || '').split(/[\\/]+/).filter(Boolean);
const exists = p => { try { fs.statSync(p); return true; } catch { return false; } };
// (a host name or address: letters, digits, dots, dashes, colons for IPv6; a share name: no path or control characters)
const okHost = h => /^[\w.\-:[\]]{1,253}$/.test(h);
const okShare = s => s && !/[\x00-\x1f"<>|*?]/.test(s) && s.length <= 255;
const uncOf = (host, share) => `\\\\${host}\\${share}`;
const keyOf = (host, share) => `${host}\\${share}`.toLowerCase();

/* ---------------- shares mounted on Linux / macOS ---------------- */
// → [{ source, mountpoint, type, host, share (smb: the share; nfs: the export path) }]
let mountsMemo = { at: 0, list: [] };
async function mounts() {
  if (WIN) return [];
  if (Date.now() - mountsMemo.at < 5000) return mountsMemo.list;
  let list = [];
  const unesc = x => x.replace(/\\(\d{3})/g, (m, o) => String.fromCharCode(parseInt(o, 8)));
  try {
    // Linux: device mountpoint type options …
    const text = await fs.promises.readFile('/proc/mounts', 'utf8');
    list = text.split('\n').map(l => l.split(' ')).filter(p => p.length >= 3 && NETWORK_FS.has(p[2])).map(p => ({ source: unesc(p[0]), mountpoint: unesc(p[1]), type: p[2] }));
  } catch {
    // macOS (and other BSDs): `mount` prints "//user@host/share on /Volumes/share (smbfs, …)"
    const out = await new Promise(r => execFile('mount', [], { timeout: 5000 }, (e, so) => r(e ? '' : so)));
    list = out.split('\n').map(l => /^(.+?) on (.+?) \(([\w.]+)/.exec(l)).filter(m => m && NETWORK_FS.has(m[3])).map(m => ({ source: m[1], mountpoint: m[2], type: m[3] }));
  }
  for (const x of list) {
    let m;
    if ((m = /^\/\/(?:[^@/]+@)?([^/]+)\/(.+)$/.exec(x.source))) { x.host = m[1]; x.share = m[2].replace(/\/+$/, ''); }
    else if ((m = /^\[?([^\]:]+)\]?:(\/.*)$/.exec(x.source))) { x.host = m[1]; x.share = m[2].replace(/\/+$/, '') || '/'; }
  }
  mountsMemo = { at: Date.now(), list };
  return list;
}
// The mount a folder is on, when it's a network one (longest mount point that contains it)
async function mountOf(p) {
  const abs = path.resolve(p);
  return (await mounts()).filter(m => abs === m.mountpoint || abs.startsWith(m.mountpoint.replace(/\/$/, '') + '/')).sort((a, b) => b.mountpoint.length - a.mountpoint.length)[0] || null;
}
// How to mount a share that isn't (Linux): an /etc/fstab line and the commands
function mountHelp(a) {
  const name = String(a.share).replace(/[^\w.-]+/g, '_') || 'share';
  const dir = `/mnt/thoth/${name}`;
  let user = 'thoth';
  try { user = os.userInfo().username; } catch { /* default */ }
  if (a.proto === 'nfs') {
    const exp = '/' + [a.share].concat(a.sub).join('/');
    return { folder: dir, fstab: `${a.host}:${exp}  ${dir}  nfs  ro,nofail,_netdev  0  0`, commands: [`sudo mkdir -p ${dir}`, `echo '${a.host}:${exp}  ${dir}  nfs  ro,nofail,_netdev  0  0' | sudo tee -a /etc/fstab`, `sudo mount ${dir}`] };
  }
  const cred = `/etc/thoth/${name}.cred`;
  const line = `//${a.host}/${a.share}  ${dir}  cifs  credentials=${cred},uid=${user},gid=${user},iocharset=utf8,nofail,_netdev  0  0`;
  return { folder: dir + (a.sub.length ? '/' + a.sub.join('/') : ''), fstab: line, credentialsFile: cred,
    commands: [`sudo apt install cifs-utils`, `sudo mkdir -p ${dir} /etc/thoth`, `printf 'username=YOUR_USER\\npassword=YOUR_PASSWORD\\n' | sudo tee ${cred} && sudo chmod 600 ${cred}`, `echo '${line}' | sudo tee -a /etc/fstab`, `sudo mount ${dir}`] };
}

/* ---------------- sign-in (Windows) ---------------- */
function readLogins() { try { return JSON.parse(fs.readFileSync(SHARES_FILE, 'utf8')) || {}; } catch { return {}; } }
function writeLogins(all) {
  fs.mkdirSync(path.dirname(SHARES_FILE), { recursive: true });
  const tmp = SHARES_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
  fs.renameSync(tmp, SHARES_FILE);
}
// login: { user, password } (an empty password keeps the saved one; user '' forgets the share's sign-in)
function saveLogin(host, share, login) {
  const all = readLogins(), k = keyOf(host, share);
  const user = String(login.user || '').trim();
  if (!user) { if (all[k]) { delete all[k]; writeLogins(all); } return; }
  if (user.length > 200 || /[\x00-\x1f"]/.test(user)) throw err(400, 'invalid', 'Invalid user name');
  const password = login.password != null && login.password !== '' ? String(login.password) : (all[k] && all[k].user === user ? all[k].password : '');
  if (password.length > 256 || /[\r\n]/.test(password)) throw err(400, 'invalid', 'Invalid password');
  all[k] = { user, password, savedAt: new Date().toISOString() };
  writeLogins(all);
}
function loginOf(host, share) { const x = readLogins()[keyOf(host, share)]; return x ? { user: x.user, hasPassword: Boolean(x.password) } : null; }
// `net use \\host\share /user:USER *`: the password typed into its standard input. → null, or an error code
function netUse(host, share, user, password) {
  return new Promise(resolve => {
    let out = '', done = false;
    const p = spawn('net.exe', ['use', uncOf(host, share), `/user:${user}`, '*', '/persistent:no'], { windowsHide: true });
    const finish = code => { if (done) return; done = true; clearTimeout(timer); resolve(code); };
    const timer = setTimeout(() => { try { p.kill(); } catch { /* gone */ } finish('shareUnreachable'); }, 30000);
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    p.on('error', () => finish('shareSignInFailed'));
    p.on('close', code => {
      if (code === 0) return finish(null);
      const n = Number((/System error (\d+)/i.exec(out) || [])[1]);
      // 86/1326: wrong user or password; 53/67/64/1231: not found or unreachable; 1219: signed in already as
      // someone else (another connection to that server); 5: no access
      finish(n === 86 || n === 1326 || n === 1909 ? 'shareBadLogin' : n === 1219 ? 'shareOtherLogin' : n === 5 ? 'shareNoAccess' : [53, 67, 64, 1231, 1232].includes(n) ? 'shareUnreachable' : 'shareSignInFailed');
    });
    p.stdin.on('error', () => { /* it may not ask */ });
    p.stdin.end(String(password) + '\r\n');
  });
}

/* ---------------- reaching a folder ---------------- */
// stat with a time limit (an unreachable server can keep it waiting for a minute)
function statLimited(p, ms = REACH_MS) {
  let timer;
  return Promise.race([fs.promises.stat(p), new Promise((_, rej) => { timer = setTimeout(() => rej(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })), ms); })]).finally(() => clearTimeout(timer));
}
const deniedCode = e => e && ['EACCES', 'EPERM', 'UNKNOWN'].includes(e.code) || /logon failure|password|1326|access is denied/i.test(e && e.message || '');
const unreachableCode = e => e && ['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ECONNREFUSED', 'EIO'].includes(e.code) || /network (path|name) (was )?not found|bad network/i.test(e && e.message || '');
// The library folder as the server uses it, from what was typed. → { path, net: { proto, host, share, unc?, mount? } | null }
async function resolve(input) {
  const a = parse(input);
  if (!a) {
    const abs = path.resolve(String(input || '').trim());
    const m = await mountOf(abs);
    return { path: abs, net: m ? { proto: /nfs/.test(m.type) ? 'nfs' : 'smb', host: m.host || null, share: m.share || null, mount: m.mountpoint } : WIN && /^\\\\/.test(abs) ? Object.assign({ unc: true }, parse(abs)) : null };
  }
  if (!okHost(a.host) || !okShare(a.share) || a.sub.some(x => x === '..')) throw err(400, 'folderNotFound', 'Not a valid network address');
  if (WIN) return { path: [uncOf(a.host, a.share)].concat(a.sub).join('\\'), net: { proto: a.proto, host: a.host, share: a.share, unc: true }, user: a.user };
  // Linux / macOS: the mount of that share (SMB: //host/share; NFS: host:/export containing the path)
  const list = await mounts();
  const want = a.host.toLowerCase();
  let hit = null, rest = [];
  for (const m of list) {
    if (!m.host || m.host.toLowerCase() !== want) continue;
    if (/nfs/.test(m.type)) {
      const exp = m.share.split('/').filter(Boolean), asked = [a.share].concat(a.sub);
      if (exp.every((x, i) => asked[i] === x) && (!hit || exp.length > hit.depth)) { hit = Object.assign({ depth: exp.length }, m); rest = asked.slice(exp.length); }
    } else if (a.proto === 'smb') {
      const parts = m.share.split('/');
      if (parts[0].toLowerCase() === a.share.toLowerCase() && parts.slice(1).every((x, i) => a.sub[i] === x)) { hit = Object.assign({ depth: parts.length }, m); rest = a.sub.slice(parts.length - 1); }
    }
  }
  if (!hit) throw err(400, 'shareNotMounted', `${a.proto === 'nfs' ? 'NFS' : 'SMB'} share ${a.host}/${a.share} isn't mounted on the server`, { help: mountHelp(a) });
  return { path: path.join(hit.mountpoint, ...rest), net: { proto: a.proto, host: a.host, share: a.share, mount: hit.mountpoint } };
}
// Reachable now? On Windows, a share that refuses Thoth is signed in to with its saved user name and password.
// → the folder's stat; throws folderNotFound / folderNoAccess / shareUnreachable / shareBadLogin / shareNeedsLogin…
async function reach(p) {
  const a = WIN ? parse(p) : null;
  try { return await statLimited(p); } catch (e) {
    if (a && (deniedCode(e) || e.code === 'ENOENT')) {
      const login = readLogins()[keyOf(a.host, a.share)];
      if (login && login.user) {
        const bad = await netUse(a.host, a.share, login.user, login.password || '');
        if (bad && bad !== 'shareOtherLogin') throw err(400, bad, 'Signing in to the share failed');
        try { return await statLimited(p); } catch (e2) { throw classify(e2, a); }
      }
      if (deniedCode(e)) throw err(400, 'shareNeedsLogin', 'The share asks to sign in');
    }
    throw classify(e, a);
  }
}
function classify(e, a) {
  if (e && e.status) return e;
  if (unreachableCode(e)) return err(400, 'shareUnreachable', 'The server of that share didn’t answer');
  if (deniedCode(e)) return err(400, a ? 'shareNeedsLogin' : 'folderNoAccess', 'No access');
  return err(400, 'folderNotFound', 'Folder not found');
}
// At startup and before scans: the Windows shares with a saved sign-in, signed in to (quietly)
async function connectLibraries() {
  if (!WIN) return;
  for (const lib of Object.values(store.db.libraries)) {
    const a = parse(lib.root);
    if (a && readLogins()[keyOf(a.host, a.share)]) await reach(lib.root).catch(e => console.error(`[library] "${lib.name}": share ${a.host}\\${a.share}: ${e.code || e.message}`));
  }
}

// For the library's settings (administrators): what kind of folder it is and its sign-in (never the password)
function view(root) {
  const a = parse(root);
  if (a) return { network: true, proto: a.proto, host: a.host, share: a.share, signIn: WIN, login: WIN ? loginOf(a.host, a.share) : null };
  const m = mountsMemo.list.find(x => path.resolve(root) === x.mountpoint || path.resolve(root).startsWith(x.mountpoint.replace(/\/$/, '') + '/'));
  return m ? { network: true, proto: /nfs/.test(m.type) ? 'nfs' : 'smb', host: m.host || null, share: m.share || null, mount: m.mountpoint, signIn: false, login: null } : null;
}
// For the folder browser: can this server sign in to shares, and the network shares it has (Linux/macOS: mounted;
// Windows: the shares of the libraries and those with a saved sign-in)
async function overview() {
  if (WIN) {
    const seen = new Map();
    for (const lib of Object.values(store.db.libraries)) { const a = parse(lib.root); if (a) seen.set(keyOf(a.host, a.share), { name: `${a.host}\\${a.share}`, path: uncOf(a.host, a.share) }); }
    for (const k of Object.keys(readLogins())) { const [h, s] = k.split('\\'); if (!seen.has(k)) seen.set(k, { name: `${h}\\${s}`, path: uncOf(h, s) }); }
    return { signIn: true, platform: 'win32', shares: [...seen.values()] };
  }
  return { signIn: false, platform: process.platform, shares: (await mounts()).map(m => ({ name: m.source, path: m.mountpoint, type: m.type })) };
}
// A share no library uses any more: its saved sign-in is forgotten
function forgetUnused() {
  const all = readLogins();
  const used = new Set(Object.values(store.db.libraries).map(l => parse(l.root)).filter(Boolean).map(a => keyOf(a.host, a.share)));
  let changed = false;
  for (const k of Object.keys(all)) if (!used.has(k)) { delete all[k]; changed = true; }
  if (changed) writeLogins(all);
}

module.exports = { parse, resolve, reach, saveLogin, loginOf, view, overview, connectLibraries, forgetUnused, mounts, mountHelp, statLimited, SHARES_FILE };
