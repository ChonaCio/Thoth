'use strict';
// Are two catalog works the same work? One chapter both have, compared page by page: its page images on each
// site, fingerprinted (imagehash.js) and lined up. Sites add pages of their own — a cover or a credits page first,
// an "end"/"join us" page last — so the pages compared are the chapter's middle ones, and they're lined up with
// the other site's at any shift: a site with one more page first only moves them all by one.
//   compareWorks({ a, b, chaptersA, chaptersB, sourceA, sourceB, getFor }) → result (below)
//   result: { result: 'same' | 'different' | 'unsure', n (the chapter compared), matched, of, shift, note }
// "same": most of the pages compared (at least 2, and 60%) found at the same shift on the other site. "different":
// none found, with enough pages fingerprinted on both and a similar number of pages. Anything else is "unsure"
// (WebP/AVIF pages can only be matched byte for byte; a webtoon cut into strips differently doesn't line up).
// Only one chapter that opens on both sites is compared ("one working chapter"); a chapter that's locked, gone or
// unreadable on either site is skipped for the next one in common (3 at most). Nothing is unlocked or worked around.
const crypto = require('crypto');
const imagehash = require('./imagehash');
const { publicUrl, refererFor } = require('./fetcher');
const { chapterImages } = require('../downloads/pages');
const images = require('../downloads/images');

const SAMPLE = 6; // pages of the first site's copy compared (its middle ones)
const SLACK = 3; // pages either way the other site's copy may be shifted by (its own first/last pages)
const PAGE_NEAR = 10; // fingerprints at most this many bits apart: the same page
const TRIES = 3; // chapters tried at most, until one opens on both sites

// A page's fingerprint: its bytes (the same file on both sites), its picture (another size or quality), its shape
function pageSig(buf, type) {
  const c = images.checkPage(buf, type);
  if (!c.ok) return { ok: false, reason: c.reason };
  return { ok: true, sha: crypto.createHash('sha1').update(buf).digest('hex'), ph: imagehash.hash(buf), ar: c.width / c.height, bytes: buf.length };
}
const samePage = (x, y) => {
  if (!x || !y) return false;
  if (x.sha === y.sha) return true;
  if (!x.ph || !y.ph) return false;
  // (a page cropped or padded a little keeps its shape; a double page or a strip cut elsewhere doesn't)
  if (Math.abs(Math.log(x.ar / y.ar)) > 0.12) return false;
  return imagehash.distance(x.ph, y.ph) <= PAGE_NEAR;
};

// Which pages to compare: the first copy's middle SAMPLE pages, and on the other copy the pages where those would
// be, SLACK (plus the difference in page count) either way
function windows(nA, nB) {
  const take = Math.min(SAMPLE, nA);
  const a0 = Math.max(0, Math.floor((nA - take) / 2));
  const slack = SLACK + Math.min(6, Math.abs(nA - nB));
  const center = Math.round(a0 * nB / nA);
  const b0 = Math.max(0, center - slack), b1 = Math.min(nB, center + take + slack);
  return { a: range(a0, a0 + take), b: range(b0, b1) };
}
const range = (x, y) => Array.from({ length: Math.max(0, y - x) }, (_, i) => x + i);

// The pages compared lined up: for each shift (the other copy's page number minus this one's), how many of this
// copy's pages are found there → { matched, shift, hashedA, hashedB }
function lineUp(pagesA, pagesB) {
  const byShift = new Map();
  for (const [i, x] of pagesA) for (const [j, y] of pagesB) {
    if (!samePage(x, y)) continue;
    const s = j - i;
    if (!byShift.has(s)) byShift.set(s, new Set());
    byShift.get(s).add(i);
  }
  let best = { matched: 0, shift: null };
  for (const [s, set] of byShift) if (set.size > best.matched || (set.size === best.matched && best.shift != null && Math.abs(s) < Math.abs(best.shift))) best = { matched: set.size, shift: s };
  const hashed = list => list.filter(([, p]) => p && p.ph).length;
  return Object.assign(best, { hashedA: hashed(pagesA), hashedB: hashed(pagesB) });
}
function verdict(line, nA, nB, of) {
  if (of >= 2 && line.matched >= Math.max(2, Math.ceil(of * 0.6))) return 'same';
  const close = Math.abs(nA - nB) <= Math.max(2, Math.round(Math.max(nA, nB) * 0.25));
  if (line.matched === 0 && line.hashedA >= Math.min(3, of) && line.hashedB >= 3 && close) return 'different';
  return 'unsure';
}

// The chapters both works have (by number), not locked on either, in order (chapter 1 and on first; a prologue
// or a "chapter 0" last: sites often have their own)
function chaptersInCommon(listA, listB) {
  const num = c => { const x = parseFloat(c && c.n); return Number.isFinite(x) ? x : null; };
  const open = list => { const m = new Map(); for (const c of list || []) { const x = num(c); if (x != null && c.u && !c.pr && !m.has(x)) m.set(x, c); } return m; };
  const A = open(listA), B = open(listB);
  return [...A.keys()].filter(x => B.has(x)).sort((x, y) => (x < 1) - (y < 1) || x - y).map(x => ({ n: x, a: A.get(x), b: B.get(x) }));
}

// One site's copy of a chapter: its page list, then the pages asked for, fingerprinted
async function copyOf(chapter, source, get, allowLocal) {
  if (!publicUrl(chapter.u, allowLocal)) return { ok: false, note: 'not a public address' };
  let r;
  try { r = await chapterImages({ link: { u: chapter.u, sourceId: source.id }, source, get }); } catch (e) { return { ok: false, note: e.message }; }
  if (r.locked) return { ok: false, note: 'locked: ' + r.locked };
  if (!r.images || !r.images.length) return { ok: false, note: r.missing || r.error || 'no pages' };
  return { ok: true, images: r.images, referer: r.referer || chapter.u };
}
// (asked all at once: the fetcher keeps to the site's pace and parallel requests)
async function sigs(copy, idx, get, allowLocal) {
  let stop = null;
  const out = await Promise.all(idx.map(async i => {
    const url = copy.images[i];
    if (!publicUrl(url, allowLocal) || stop) return [i, null];
    try {
      const r = await get(url, { accept: 'image/jpeg,image/png;q=0.9,image/*;q=0.5', headers: { Referer: refererFor(copy.referer, url) || copy.referer }, noAlternate: true });
      const s = pageSig(r.buf, r.type);
      return [i, s.ok ? s : null];
    } catch (e) {
      if (e.code === 'blocked' || e.code === 'robots') stop = e;
      return [i, null];
    }
  }));
  if (stop) throw stop;
  return out;
}

async function compareWorks({ chaptersA, chaptersB, sourceA, sourceB, getFor, allowLocal = false }) {
  const common = chaptersInCommon(chaptersA, chaptersB);
  if (!common.length) return { result: 'unsure', note: 'noCommonChapter' };
  const notes = [];
  for (const ch of common.slice(0, TRIES)) {
    let ca, cb;
    try {
      ca = await copyOf(ch.a, sourceA, getFor(sourceA.id), allowLocal);
      if (!ca.ok) { notes.push(`${ch.n} (${sourceA.name}): ${ca.note}`); continue; }
      cb = await copyOf(ch.b, sourceB, getFor(sourceB.id), allowLocal);
      if (!cb.ok) { notes.push(`${ch.n} (${sourceB.name}): ${cb.note}`); continue; }
    } catch (e) { notes.push(`${ch.n}: ${e.message}`); continue; }
    const nA = ca.images.length, nB = cb.images.length;
    if (Math.min(nA, nB) < 2) { notes.push(`${ch.n}: too few pages`); continue; }
    const w = windows(nA, nB);
    let pa, pb;
    try {
      pa = await sigs(ca, w.a, getFor(sourceA.id), allowLocal);
      if (pa.filter(([, p]) => p).length < Math.min(2, w.a.length)) { notes.push(`${ch.n} (${sourceA.name}): pages not readable`); continue; }
      pb = await sigs(cb, w.b, getFor(sourceB.id), allowLocal);
      if (pb.filter(([, p]) => p).length < 2) { notes.push(`${ch.n} (${sourceB.name}): pages not readable`); continue; }
    } catch (e) { notes.push(`${ch.n}: ${e.message}`); continue; }
    const of = pa.filter(([, p]) => p).length;
    const line = lineUp(pa, pb);
    // (this chapter opened on both sites: it's the one compared, whatever it says)
    return { result: verdict(line, nA, nB, of), n: ch.n, matched: line.matched, of, shift: line.shift, pages: [nA, nB], note: null };
  }
  return { result: 'unsure', note: notes.slice(0, 3).join(' · ') || 'noWorkingChapter' };
}

module.exports = { compareWorks, chaptersInCommon, windows, lineUp, verdict, pageSig, samePage, PAGE_NEAR };
