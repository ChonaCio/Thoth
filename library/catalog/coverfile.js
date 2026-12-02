'use strict';
// Kept work covers on disk: data/catalog-covers/<sha1 of the cover's address> (+ ".type": its media type). Shared by
// the crawl (which saves every work's cover while it reads the site) and the catalog thumbnails cache (which serves
// them, and saves the ones it fetches): a cover saved by either is never fetched from the site again.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.resolve(process.env.THOTH_DATA_DIR || path.join(__dirname, '..', '..', 'data'));
const KEEP_DIR = path.join(DATA_DIR, 'catalog-covers');
const MAX_IMAGE = 5 * 1024 * 1024;
const nameOf = url => crypto.createHash('sha1').update(String(url || '')).digest('hex');

// What an image's first bytes say it is (some image servers send "application/octet-stream" or no type at all)
function sniff(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.slice(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buf.slice(4, 8).toString('latin1') === 'ftyp' && /^(avif|avis)$/.test(buf.slice(8, 12).toString('latin1'))) return 'image/avif';
  if (buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0) return 'image/x-icon';
  return null;
}
async function read(url) {
  const name = nameOf(url);
  const buf = await fs.promises.readFile(path.join(KEEP_DIR, name)).catch(() => null);
  if (!buf) return null;
  // (no ".type" yet — being saved by another process — or lost: what its first bytes say)
  const type = await fs.promises.readFile(path.join(KEEP_DIR, name + '.type'), 'utf8').catch(() => '');
  return { buf, type: type.trim() || sniff(buf) || 'image/jpeg' };
}
async function save(url, buf, type) {
  const name = nameOf(url);
  await fs.promises.mkdir(KEEP_DIR, { recursive: true });
  // (its type first: a reader that finds the image finds its type too)
  await fs.promises.writeFile(path.join(KEEP_DIR, name + '.type'), type);
  await fs.promises.writeFile(path.join(KEEP_DIR, name), buf);
}
module.exports = { KEEP_DIR, MAX_IMAGE, nameOf, sniff, read, save };
