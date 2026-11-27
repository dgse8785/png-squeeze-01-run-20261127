// png-squeeze: lossless PNG recompressor for 1280x720 RGBA screenshots.
// Reads stored RGBA PNGs from /input/<id>/image.png, writes the same pixels
// as a much smaller PNG to /output/<id>/image.png.
// Strategy (all deterministic, no clock, no randomness):
//  - analyse colours: palette (<=256 RGBA combos), grey, opaque, tRNS key
//  - colour-type reduction: 3 palette / 0 grey / 4 grey+alpha / 2 RGB / 6 RGBA
//  - per-row adaptive filtering: all 5 PNG filters tried per row, chosen by
//    minimum signed-absolute-sum (minsum) or by minimum byte entropy
//  - fixed Paeth / Up candidates as well
//  - screen every candidate with zlib level 6, then re-deflate the best two
//    with level 9 under several strategies / memLevels and keep the smallest
// Only Node built-ins. Output chunks: IHDR, PLTE?, tRNS?, IDAT, IEND only.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------- PNG basics ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// ---------- Decode input (colour type 6, but unfilter generically for bpp=4) ----------
function decodeRgba(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, width = 0, height = 0, colourType = -1;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8); height = view.getUint32(at + 12);
      colourType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    at += 12 + len;
  }
  if (colourType !== 6) throw new Error('expected colour type 6 input, got ' + colourType);
  const bpp = 4, stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1, o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0, b = y > 0 ? samples[p + i] : 0, c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      samples[o + i] = raw[src + i] + paeth(a, b, c);
    }
  }
  return { rgba: samples, width, height };
}

// ---------- Filtering ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev ? prev[i] : 0);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev ? prev[i] : 0)) >> 1);
  else for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0, b = prev ? prev[i] : 0, c = prev && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
const LOG2 = new Float64Array(4097);
for (let i = 1; i < LOG2.length; i++) LOG2[i] = Math.log2(i);
function entropyCost(row, counts) {
  counts.fill(0);
  for (let i = 0; i < row.length; i++) counts[row[i]]++;
  // sum c * (log2(total) - log2(c))  == total*log2(total) - sum c*log2(c)
  let s = row.length * LOG2[row.length];
  for (let i = 0; i < 256; i++) { const c = counts[i]; if (c) s -= c * LOG2[c]; }
  return s;
}
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  if (typeof choice === 'number') {
    for (let y = 0; y < height; y++) {
      const at = y * (stride + 1);
      raw[at] = choice;
      filterRow(choice, samples.subarray(y * stride, (y + 1) * stride), y ? samples.subarray((y - 1) * stride, y * stride) : null, bpp, raw.subarray(at + 1, at + 1 + stride));
    }
    return raw;
  }
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const counts = new Int32Array(256);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y ? samples.subarray((y - 1) * stride, y * stride) : null;
    let best = Infinity, type = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      const cost = choice === 'entropy' ? entropyCost(trials[t], counts) : signedSum(trials[t]);
      if (cost < best) { best = cost; type = t; }
    }
    const at = y * (stride + 1);
    raw[at] = type;
    raw.set(trials[type], at + 1);
  }
  return raw;
}

// ---------- Analysis & forms ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const key = ((rgba[d] * 256 + rgba[d + 1]) * 256 + rgba[d + 2]) * 256 + rgba[d + 3];
      const k = counts.get(key);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(key, 1); }
      else counts.set(key, k + 1);
    }
  }
  const colours = many ? null : [...counts.entries()].map(([key, count]) => {
    const a = key % 256, b = Math.floor(key / 256) % 256, g = Math.floor(key / 65536) % 256, r = Math.floor(key / 16777216);
    return { rgba: [r, g, b, a], key, count };
  });
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v; else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
  const index = new Map(entries.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = ((rgba[d] * 256 + rgba[d + 1]) * 256 + rgba[d + 2]) * 256 + rgba[d + 3];
    indices[i] = index.get(key);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push({ ...paletteForm(rgba, colours, 'count'), filters: [0, 'minsum'] });
    forms.push({ ...paletteForm(rgba, colours, 'luminance'), filters: [0, 'minsum', 'entropy'] });
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [4, 2, 'minsum', 'entropy'] });
  return forms;
}

// ---------- Compress one image ----------
function compress(rgba, width, height) {
  const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
  const scored = []; // {form, raw, zlibLen}
  for (const form of formsOf(rgba)) {
    const chunkBytes = (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
    for (const choice of form.filters) {
      const raw = filtered(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(raw, SCREEN);
      scored.push({ form, raw, total: z.length + chunkBytes, chunkBytes });
    }
  }
  scored.sort((a, b) => a.total - b.total);
  const top = scored.slice(0, 2);
  let best = null;
  const configs = [
    { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  ];
  for (const cand of top) {
    for (const cfg of configs) {
      const z = deflateSync(cand.raw, cfg);
      const total = z.length + cand.chunkBytes;
      if (!best || total < best.total) best = { form: cand.form, zlib: new Uint8Array(z), total };
    }
    // also keep the level-6 screening stream as a candidate via re-deflate at 6/default
    const z6 = deflateSync(cand.raw, SCREEN);
    const total6 = z6.length + cand.chunkBytes;
    if (!best || total6 < best.total) best = { form: cand.form, zlib: new Uint8Array(z6), total: total6 };
  }
  const form = best.form;
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte) chunks.push(['PLTE', form.plte]);
  if (form.trns) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', best.zlib]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- Main ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodeRgba(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), compress(rgba, width, height));
}
