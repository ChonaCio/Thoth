'use strict';
// Pictures' fingerprints, for finding the same work on several sites by its cover (and the same chapter by its
// pages: chaptercompare.js): a 64-bit "perceptual hash" of the picture in gray (its broad shapes: the lowest 8×8
// frequencies of it shrunk to 32×32). The same picture saved at another size or quality gives the same bits, or a
// few different; different pictures differ in ~half.
//   hash(buf) → 16 hex characters, or null (a format it can't read, or a blank picture: a placeholder)
//   distance(a, b) → how many bits differ (0–64)
// Read without any library: JPEG (baseline and progressive; only each 8×8 block's average is decoded, which is
// all a 32×32 fingerprint needs) and PNG. Other formats (WebP, AVIF, GIF) → null. Files are untrusted: sizes are
// checked and anything malformed gives null, never an exception.
const zlib = require('zlib');

const MAX_PIXELS = 40e6;

function hash(buf) {
  let img = null;
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
    if (buf[0] === 0xff && buf[1] === 0xd8) img = jpegGray(buf);
    else if (buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) img = pngGray(buf);
  } catch { img = null; }
  if (!img || img.w < 3 || img.h < 3) return null;
  return phash(img);
}

// The picture shrunk to w×h (each cell the average of the pixels it covers)
function shrink(img, W, H) {
  const out = new Float64Array(W * H);
  for (let y = 0; y < H; y++) {
    const y0 = Math.floor(y * img.h / H), y1 = Math.max(y0 + 1, Math.floor((y + 1) * img.h / H));
    for (let x = 0; x < W; x++) {
      const x0 = Math.floor(x * img.w / W), x1 = Math.max(x0 + 1, Math.floor((x + 1) * img.w / W));
      let s = 0, n = 0;
      for (let yy = y0; yy < y1 && yy < img.h; yy++) for (let xx = x0; xx < x1 && xx < img.w; xx++) { s += img.px[yy * img.w + xx]; n++; }
      out[y * W + x] = n ? s / n : 0;
    }
  }
  return out;
}
// The picture's broad shapes: shrunk to 32×32, its lowest 8×8 frequencies (a DCT), each bit "above the median"
const N = 32;
const COS = Array.from({ length: 8 }, (_, u) => Array.from({ length: N }, (_, x) => Math.cos((2 * x + 1) * u * Math.PI / (2 * N))));
function phash(img) {
  const g = shrink(img, N, N);
  let mean = 0; for (const v of g) mean += v; mean /= g.length;
  let dev = 0; for (const v of g) dev += (v - mean) * (v - mean);
  if (Math.sqrt(dev / g.length) < 2) return null; // (one flat color: a placeholder, nothing to compare)
  const rows = new Float64Array(8 * N); // rows[u][y]: each row's frequency u
  for (let u = 0; u < 8; u++) for (let y = 0; y < N; y++) { let s = 0; for (let x = 0; x < N; x++) s += g[y * N + x] * COS[u][x]; rows[u * N + y] = s; }
  const coef = new Float64Array(64);
  for (let v = 0; v < 8; v++) for (let u = 0; u < 8; u++) { let s = 0; for (let y = 0; y < N; y++) s += rows[u * N + y] * COS[v][y]; coef[v * 8 + u] = s; }
  const median = Array.from(coef.subarray(1)).sort((a, b) => a - b)[31];
  let hi = 0, lo = 0;
  for (let i = 0; i < 64; i++) { const bit = coef[i] > median ? 1 : 0; if (i < 32) hi = (hi << 1) | bit; else lo = (lo << 1) | bit; }
  return (hi >>> 0).toString(16).padStart(8, '0') + (lo >>> 0).toString(16).padStart(8, '0');
}
const pop = n => { n -= (n >>> 1) & 0x55555555; n = (n & 0x33333333) + ((n >>> 2) & 0x33333333); return (((n + (n >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24; };
function distance(a, b) {
  if (!a || !b || a.length !== 16 || b.length !== 16) return 64;
  return pop((parseInt(a.slice(0, 8), 16) ^ parseInt(b.slice(0, 8), 16)) >>> 0) + pop((parseInt(a.slice(8), 16) ^ parseInt(b.slice(8), 16)) >>> 0);
}

/* ---------------- JPEG: each block's average (its DC coefficient) of the first (luma) component ---------------- */
function buildHuffman(counts, values) {
  const maxcode = new Int32Array(17).fill(-1), valptr = new Int32Array(17), mincode = new Int32Array(17);
  let code = 0, k = 0;
  for (let l = 1; l <= 16; l++) {
    valptr[l] = k; mincode[l] = code;
    code += counts[l - 1]; k += counts[l - 1];
    maxcode[l] = counts[l - 1] ? code - 1 : -1;
    code <<= 1;
  }
  return { maxcode, valptr, mincode, values };
}
function jpegGray(buf) {
  const qt = [], dcT = [], acT = [];
  let frame = null, ri = 0, pos = 2;
  while (pos + 4 <= buf.length) {
    if (buf[pos] !== 0xff) { pos++; continue; }
    const m = buf[pos + 1];
    if (m === 0xff) { pos++; continue; } // (fill bytes)
    pos += 2;
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) continue;
    if (m === 0xd9) break;
    if (pos + 2 > buf.length) return null;
    const len = buf.readUInt16BE(pos);
    if (len < 2 || pos + len > buf.length) return null;
    const seg = buf.subarray(pos + 2, pos + len);
    if (m === 0xdb) {
      for (let i = 0; i < seg.length;) {
        const pq = seg[i] >> 4, tq = seg[i] & 15; i++;
        qt[tq] = pq ? seg.readUInt16BE(i) : seg[i]; // (only the first entry: the average's)
        i += pq ? 128 : 64;
      }
    } else if (m === 0xc4) {
      for (let i = 0; i + 17 <= seg.length;) {
        const tc = seg[i] >> 4, th = seg[i] & 15;
        const counts = Array.from(seg.subarray(i + 1, i + 17));
        const n = counts.reduce((a, b) => a + b, 0);
        if (i + 17 + n > seg.length) return null;
        (tc === 0 ? dcT : acT)[th] = buildHuffman(counts, seg.subarray(i + 17, i + 17 + n));
        i += 17 + n;
      }
    } else if (m === 0xc0 || m === 0xc1 || m === 0xc2) {
      if (seg[0] !== 8) return null; // (12-bit samples: not covers)
      const H = seg.readUInt16BE(1), W = seg.readUInt16BE(3), n = seg[5];
      if (!W || !H || W * H > MAX_PIXELS || !n || 6 + n * 3 > seg.length) return null;
      const comps = [];
      for (let i = 0; i < n; i++) comps.push({ id: seg[6 + i * 3], h: seg[7 + i * 3] >> 4 || 1, v: seg[7 + i * 3] & 15 || 1, tq: seg[8 + i * 3] });
      const hmax = Math.max(...comps.map(c => c.h)), vmax = Math.max(...comps.map(c => c.v));
      const mcusX = Math.ceil(W / (8 * hmax)), mcusY = Math.ceil(H / (8 * vmax));
      for (const c of comps) {
        c.bpl = Math.ceil(Math.ceil(W * c.h / hmax) / 8); c.bpc = Math.ceil(Math.ceil(H * c.v / vmax) / 8);
        c.bw = mcusX * c.h; c.bh = mcusY * c.v;
      }
      comps[0].dc = new Int32Array(comps[0].bw * comps[0].bh);
      frame = { W, H, progressive: m === 0xc2, comps, mcusX, mcusY };
    } else if ((m >= 0xc3 && m <= 0xcf) && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return null; // (lossless or arithmetic coding)
    } else if (m === 0xdd) {
      ri = seg.readUInt16BE(0);
    } else if (m === 0xda) {
      if (!frame) return null;
      const ns = seg[0];
      const scan = [];
      for (let i = 0; i < ns; i++) {
        const c = frame.comps.find(x => x.id === seg[1 + i * 2]);
        if (!c) return null;
        scan.push(Object.assign(c, { td: seg[2 + i * 2] >> 4, ta: seg[2 + i * 2] & 15 }));
      }
      const ss = seg[1 + ns * 2], se = seg[2 + ns * 2], ah = seg[3 + ns * 2] >> 4, al = seg[3 + ns * 2] & 15;
      const start = pos + len;
      const wanted = scan.includes(frame.comps[0]) && ss === 0 && (!frame.progressive || ah === 0);
      if (wanted) {
        if (!decodeScan(buf, start, frame, scan, { dcT, acT, ri, progressive: frame.progressive, al, se })) return null;
        const y = frame.comps[0], q = qt[y.tq] || 1;
        const px = new Float64Array(y.bpl * y.bpc);
        for (let r = 0; r < y.bpc; r++) for (let c = 0; c < y.bpl; c++) px[r * y.bpl + c] = Math.max(0, Math.min(255, y.dc[r * y.bw + c] * q / 8 + 128));
        return { w: y.bpl, h: y.bpc, px };
      }
      // (another scan: skipped to its end)
      pos = start;
      while (pos + 1 < buf.length && !(buf[pos] === 0xff && buf[pos + 1] !== 0 && !(buf[pos + 1] >= 0xd0 && buf[pos + 1] <= 0xd7))) pos++;
      continue;
    }
    pos += len;
  }
  return null;
}
function decodeScan(buf, start, frame, scan, { dcT, acT, ri, progressive, al, se }) {
  let p = start, bitBuf = 0, bitCnt = 0, marker = false;
  const bit = () => {
    if (!bitCnt) {
      // (the data ended, or a marker came, before the blocks did: a file cut off or damaged)
      if (marker || p >= buf.length) throw new Error('short');
      let b = buf[p];
      if (b === 0xff) { const n = buf[p + 1]; if (n === 0) p += 2; else { marker = true; throw new Error('short'); } } else p++;
      bitBuf = b; bitCnt = 8;
    }
    bitCnt--;
    return (bitBuf >> bitCnt) & 1;
  };
  const receive = s => { let v = 0; for (let i = 0; i < s; i++) v = (v << 1) | bit(); return v; };
  const extend = (v, s) => (s && v < (1 << (s - 1)) ? v - (1 << s) + 1 : v);
  const decode = t => {
    if (!t) throw new Error('table');
    let code = 0;
    for (let l = 1; l <= 16; l++) {
      code = (code << 1) | bit();
      if (code <= t.maxcode[l]) return t.values[t.valptr[l] + code - t.mincode[l]];
    }
    throw new Error('code');
  };
  const y = frame.comps[0];
  const block = (c, row, col) => {
    const s = decode(dcT[c.td]);
    c.pred += s ? extend(receive(s), s) : 0;
    if (c === y && row < c.bh && col < c.bw) y.dc[row * c.bw + col] = progressive ? c.pred << al : c.pred;
    if (progressive) return;
    for (let k = 1; k <= se;) { // (the rest of the block: read past)
      const rs = decode(acT[c.ta]), r = rs >> 4, sz = rs & 15;
      if (!sz) { if (r < 15) break; k += 16; continue; }
      k += r; receive(sz); k++;
    }
  };
  const restart = () => {
    bitCnt = 0; marker = false;
    while (p + 1 < buf.length && !(buf[p] === 0xff && buf[p + 1] >= 0xd0 && buf[p + 1] <= 0xd7)) p++;
    p += 2;
    for (const c of scan) c.pred = 0;
  };
  for (const c of scan) c.pred = 0;
  try {
    if (scan.length === 1) {
      const c = scan[0], total = c.bpl * c.bpc;
      for (let n = 0; n < total; n++) {
        if (ri && n && n % ri === 0) restart();
        block(c, Math.floor(n / c.bpl), n % c.bpl);
      }
    } else {
      const total = frame.mcusX * frame.mcusY;
      for (let n = 0; n < total; n++) {
        if (ri && n && n % ri === 0) restart();
        const mr = Math.floor(n / frame.mcusX), mc = n % frame.mcusX;
        for (const c of scan) for (let v = 0; v < c.v; v++) for (let h = 0; h < c.h; h++) block(c, mr * c.v + v, mc * c.h + h);
      }
    }
  } catch { return false; }
  return true;
}

/* ---------------- PNG ---------------- */
function pngGray(buf) {
  let p = 8, w = 0, h = 0, depth = 0, ct = 0, interlace = 0, plte = null;
  const idat = [];
  while (p + 8 <= buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('latin1', p + 4, p + 8);
    if (p + 12 + len > buf.length) break;
    const d = buf.subarray(p + 8, p + 8 + len);
    p += 12 + len;
    if (type === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); depth = d[8]; ct = d[9]; interlace = d[12]; }
    else if (type === 'PLTE') plte = d;
    else if (type === 'IDAT') idat.push(d);
    else if (type === 'IEND') break;
  }
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
  if (!w || !h || !ch || interlace || w * h > MAX_PIXELS || ![1, 2, 4, 8, 16].includes(depth) || (ct === 3 && !plte)) return null;
  const stride = Math.ceil(w * ch * depth / 8), bpp = Math.max(1, (ch * depth) >> 3);
  const raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * h + 1024 });
  if (raw.length < (stride + 1) * h) return null;
  const img = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], line = y * (stride + 1) + 1, cur = y * stride, prev = cur - stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? img[cur + i - bpp] : 0, b = y ? img[prev + i] : 0, c = y && i >= bpp ? img[prev + i - bpp] : 0;
      let v = raw[line + i];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      img[cur + i] = v & 255;
    }
  }
  const px = new Float64Array(w * h);
  const step = depth === 16 ? 2 : 1, max = (1 << depth) - 1;
  const lum = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;
  for (let y = 0; y < h; y++) {
    const row = y * stride;
    for (let x = 0; x < w; x++) {
      let g, a = 255;
      if (depth < 8) {
        const bitPos = x * depth, v = (img[row + (bitPos >> 3)] >> (8 - depth - (bitPos & 7))) & max;
        g = ct === 3 ? lum(plte[v * 3], plte[v * 3 + 1], plte[v * 3 + 2]) : v * 255 / max;
      } else {
        const o = row + x * ch * step, at = k => img[o + k * step];
        if (ct === 0) g = at(0);
        else if (ct === 2) g = lum(at(0), at(1), at(2));
        else if (ct === 3) { const v = at(0); g = lum(plte[v * 3] || 0, plte[v * 3 + 1] || 0, plte[v * 3 + 2] || 0); }
        else if (ct === 4) { g = at(0); a = at(1); }
        else { g = lum(at(0), at(1), at(2)); a = at(3); }
      }
      px[y * w + x] = (g * a + 255 * (255 - a)) / 255; // (transparent parts as on a white page)
    }
  }
  return { w, h, px };
}

module.exports = { hash, distance, _gray: buf => (buf[0] === 0xff ? jpegGray(buf) : pngGray(buf)), _fromGray: phash };
