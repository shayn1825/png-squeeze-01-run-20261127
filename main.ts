// png-squeeze-01-run-20261127: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
// One program, one run over 8 instances, deterministic, Node 22 stdlib only.
// Method: decode the stored PNG; analyse (palette / grey / alpha / tRNS key); screen every
// colour form and filter choice by zlib level 6; re-encode the best candidates with an
// optimal-parsing DEFLATE (hash-chain LZ77 + shortest-path parse + optimal Huffman, zopfli-style)
// and with zlib level 9; keep the smallest PNG.
//
// WALL-CLOCK BUDGET (fix for the rejected submission, round 1 run_completes TIMEOUT):
// the grader runs `node /bot/main.ts` with no network, 1 CPU, 512 MB, 60 s wall. The v1
// entry took 41.6 s on the practice set locally and timed out on the (larger) dev set.
// This version degrades deterministically by data size (short chains, no per-row deflate
// screening, length-base candidates only) AND enforces a hard internal wall-clock budget:
// the optimal encoder gets a per-image slice and aborts to plain zlib level 9 when the
// budget burns, so the program always finishes well under 60 s on any input size.
// Clock reads only gate the emergency fallback; on any machine fast enough the fast path
// is taken for every image, so outputs stay byte-identical across runs.
import { inflateSync, deflateSync, constants } from 'node:zlib';

// ---------- wall-clock budget ----------
const START_MS = Date.now();
// Grader wall is 60 s; stay comfortably inside it even on a slower / larger dev set.
const TOTAL_BUDGET_MS = 48000;
// Per-image slice for the optimal DEFLATE phase (screening + zlib level 9 are fast C).
const OPT_SLICE_MS = 5000;
class BudgetExceeded extends Error {}
function checkBudget(deadline) {
  if (Date.now() > deadline) throw new BudgetExceeded('wall budget exhausted');
}
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------- CRC32 / Adler32 ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------- PNG decode (8-bit, non-interlaced, colour types 0/2/3/4/6) ----------
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function decodePng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71)
    throw new Error('not a PNG');
  let pos = 8, width = 0, height = 0, bitDepth = 0, colourType = 0, interlace = 0;
  let plte = null, trns = null;
  const idat = [];
  while (pos + 8 <= bytes.length) {
    const len = (bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      bitDepth = data[8]; colourType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported PNG');
  const raw = inflateSync(Buffer.concat(idat.map((d) => Buffer.from(d))));
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  const rgba = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? out[x - ch] : 0;
      const b = prev[x];
      const c = x >= ch ? prev[x - ch] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 0xff;
      else if (f === 2) v = (v + b) & 0xff;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
      }
      out[x] = v;
    }
    const d0 = y * width * 4;
    if (colourType === 6) rgba.set(out, d0);
    else if (colourType === 2) {
      for (let x = 0; x < width; x++) {
        rgba[d0 + x * 4] = out[x * 3]; rgba[d0 + x * 4 + 1] = out[x * 3 + 1];
        rgba[d0 + x * 4 + 2] = out[x * 3 + 2]; rgba[d0 + x * 4 + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        const g = out[x];
        rgba[d0 + x * 4] = g; rgba[d0 + x * 4 + 1] = g; rgba[d0 + x * 4 + 2] = g; rgba[d0 + x * 4 + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0; x < width; x++) {
        const g = out[x * 2];
        rgba[d0 + x * 4] = g; rgba[d0 + x * 4 + 1] = g; rgba[d0 + x * 4 + 2] = g; rgba[d0 + x * 4 + 3] = out[x * 2 + 1];
      }
    } else {
      for (let x = 0; x < width; x++) {
        const i = out[x];
        rgba[d0 + x * 4] = plte[i * 3]; rgba[d0 + x * 4 + 1] = plte[i * 3 + 1];
        rgba[d0 + x * 4 + 2] = plte[i * 3 + 2];
        rgba[d0 + x * 4 + 3] = trns && i < trns.length ? trns[i] : 255;
      }
    }
    prev = out;
  }
  return { width, height, rgba };
}

// ---------- PNG write ----------
function pngOf(chunks) {
  let total = 8;
  for (const [, d] of chunks) total += 12 + d.length;
  const out = new Uint8Array(total);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let p = 8;
  const dv = new DataView(out.buffer);
  for (const [t, d] of chunks) {
    dv.setUint32(p, d.length);
    out[p + 4] = t.charCodeAt(0); out[p + 5] = t.charCodeAt(1);
    out[p + 6] = t.charCodeAt(2); out[p + 7] = t.charCodeAt(3);
    out.set(d, p + 8);
    dv.setUint32(p + 8 + d.length, crc32(out, p + 4, p + 8 + d.length));
    p += 12 + d.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width); dv.setUint32(4, height);
  d[8] = 8; d[9] = colourType; d[10] = 0; d[11] = 0; d[12] = 0;
  return d;
}
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------- PNG filters ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    let v = cur[x];
    if (type === 1) v -= a;
    else if (type === 2) v -= b;
    else if (type === 3) v -= (a + b) >> 1;
    else if (type === 4) v -= paeth(a, b, c);
    out[x] = v & 0xff;
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : v - 256;
  }
  return Math.abs(s);
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// ---------- image analysis / colour forms ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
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
    if (key === -1) key = v;
    else if (key !== v) return null;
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
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, order });
    }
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, order: 'channels' });
  return forms;
}

// ---------- per-row filter selection ----------
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const L9 = { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY };
// NOTE: 'brute' (one deflateSync per row per filter type, ~3600 zlib calls per image)
// was the v1 bottleneck and is dropped: 'minsum'/'pairs' screen nearly as well for free.
// Fixed filters 1-3 never won a screen in v1, so only 0 and Paeth are screened.
const FILTERS_PAL = [0];
const FILTERS_PAL_LUM = [0, 'minsum'];
const FILTERS_CH = [0, 4, 'minsum', 'pairs'];

// ---------- optimal-parsing DEFLATE (zopfli-style, written from scratch) ----------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function lenSym(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distSym(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}
class BitWriter {
  constructor() { this.bytes = []; this.bitBuf = 0; this.bitCnt = 0; }
  writeBits(value, count) {
    this.bitBuf |= value << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  writeBit(b) { this.writeBits(b, 1); }
  toBytes() {
    if (this.bitCnt > 0) { this.bytes.push(this.bitBuf & 0xff); this.bitBuf = 0; this.bitCnt = 0; }
    return new Uint8Array(this.bytes);
  }
}
function treeLengths(freqs) {
  const n = freqs.length;
  const active = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) active.push(i);
  const lens = new Int32Array(n);
  if (active.length === 0) return lens;
  if (active.length === 1) { lens[active[0]] = 1; return lens; }
  const freq = freqs.slice();
  const left = new Int32Array(2 * n);
  const right = new Int32Array(2 * n);
  const heap = active.slice();
  const cmp = (a, b) => freq[a] - freq[b] || a - b;
  const down = (i) => {
    for (;;) {
      const l = 2 * i + 1, r = l + 1;
      let m = i;
      if (l < heap.length && cmp(heap[l], heap[m]) < 0) m = l;
      if (r < heap.length && cmp(heap[r], heap[m]) < 0) m = r;
      if (m === i) break;
      const t = heap[i]; heap[i] = heap[m]; heap[m] = t; i = m;
    }
  };
  for (let i = (heap.length >> 1) - 1; i >= 0; i--) down(i);
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) { heap[0] = last; down(0); }
    return top;
  };
  const push = (v) => {
    heap.push(v);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (cmp(heap[i], heap[p]) < 0) { const t = heap[i]; heap[i] = heap[p]; heap[p] = t; i = p; } else break;
    }
  };
  let next = n;
  while (heap.length > 1) {
    const a = pop(), b = pop();
    left[next] = a; right[next] = b;
    freq[next] = freq[a] + freq[b];
    push(next);
    next++;
  }
  const root = heap[0];
  const stack = [[root, 0]];
  while (stack.length) {
    const [node, depth] = stack.pop();
    if (node < n) lens[node] = depth;
    else { stack.push([left[node], depth + 1]); stack.push([right[node], depth + 1]); }
  }
  return lens;
}
function huffmanLengths(freqs, maxLen = 15) {
  let scale = 0;
  for (;;) {
    const f = new Array(freqs.length);
    for (let i = 0; i < freqs.length; i++) f[i] = freqs[i] === 0 ? 0 : 1 + (freqs[i] >> scale);
    const lens = treeLengths(f);
    let mx = 0;
    for (let i = 0; i < lens.length; i++) if (lens[i] > mx) mx = lens[i];
    if (mx <= maxLen || scale > 20) return lens;
    scale++;
  }
}
function reverseBits(v, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (v & 1); v >>>= 1; }
  return r;
}
function canonicalCodes(lens) {
  const n = lens.length;
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) if (lens[i] > 0) blCount[lens[i]]++;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let b = 1; b <= 15; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const len = lens[i];
    if (len === 0) continue;
    codes[i] = reverseBits(nextCode[len]++, len);
  }
  return codes;
}
const FIXED_LIT_LENS = (() => {
  const l = new Int32Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
})();
const FIXED_DIST_LENS = (() => { const l = new Int32Array(30); l.fill(5); return l; })();

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const WINDOW = 32768;
function hash3(d, p) {
  const h = (d[p] << 16) ^ (d[p + 1] << 8) ^ d[p + 2];
  return (Math.imul(h, 0x9e3779b1) >>> (32 - HASH_BITS)) & HASH_MASK;
}
// Longest match at every position in [start, end). Aborts (BudgetExceeded) past `deadline`.
function allMatches(d, start, end, chainLimit, deadline = Infinity) {
  const n = end - start;
  const mLen = new Int32Array(n);
  const mDist = new Int32Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(end);
  for (let p = Math.max(0, start - WINDOW); p < start; p++) {
    if (p + 2 < end) { const h = hash3(d, p); prev[p] = head[h]; head[h] = p; }
  }
  for (let pos = start; pos < end; pos++) {
    if ((pos & 32767) === 0) checkBudget(deadline);
    const maxLen = Math.min(258, end - pos);
    if (maxLen >= 3) {
      const h = hash3(d, pos);
      let cur = head[h], bestLen = 0, bestDist = 0, tries = chainLimit;
      const limit = pos > WINDOW ? pos - WINDOW : 0;
      while (cur >= limit && tries-- > 0) {
        const dist = pos - cur;
        if (dist === 0) break;
        if (d[cur + bestLen] === d[pos + bestLen]) {
          let len = 0;
          while (len < maxLen && d[cur + len] === d[pos + len]) len++;
          if (len > bestLen) {
            bestLen = len; bestDist = dist;
            if (len >= maxLen) break;
            if (len >= 64 && tries < 4) break;
          }
        }
        cur = prev[cur];
      }
      if (bestLen >= 3) { mLen[pos - start] = bestLen; mDist[pos - start] = bestDist; }
    }
    if (pos + 2 < end) { const h = hash3(d, pos); prev[pos] = head[h]; head[h] = pos; }
  }
  return { mLen, mDist };
}
// Shortest-path parse over the match/literal graph with a bit-cost model.
// Aborts (BudgetExceeded) past `deadline`.
function dpParse(d, start, end, mLen, mDist, litCost, distCost, allLengths, deadline = Infinity) {
  const n = end - start;
  const INF = 1e18;
  const cost = new Float64Array(n + 1).fill(INF);
  const prevPos = new Int32Array(n + 1);
  const prevLen = new Int32Array(n + 1);
  const prevDist = new Int32Array(n + 1);
  cost[0] = 0;
  const lenCost = new Float64Array(259);
  for (let len = 3; len <= 258; len++) {
    const ls = lenSym(len);
    lenCost[len] = litCost[257 + ls] + LEN_EXTRA[ls];
  }
  for (let i = 0; i < n; i++) {
    if ((i & 65535) === 0) checkBudget(deadline);
    const c0 = cost[i];
    if (c0 === INF) continue;
    const lc = c0 + litCost[d[start + i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; prevPos[i + 1] = i; prevLen[i + 1] = 0; }
    const ml = mLen[i];
    if (ml >= 3) {
      const dist = mDist[i];
      const ds = distSym(dist);
      const dc = distCost[ds] + DIST_EXTRA[ds];
      if (allLengths) {
        for (let len = 3; len <= ml; len++) {
          const c = c0 + lenCost[len] + dc;
          if (c < cost[i + len]) { cost[i + len] = c; prevPos[i + len] = i; prevLen[i + len] = len; prevDist[i + len] = dist; }
        }
      } else {
        for (let s = 0; s < 29; s++) {
          const len = LEN_BASE[s];
          if (len > ml) break;
          const c = c0 + lenCost[len] + dc;
          if (c < cost[i + len]) { cost[i + len] = c; prevPos[i + len] = i; prevLen[i + len] = len; prevDist[i + len] = dist; }
        }
        const c = c0 + lenCost[ml] + dc;
        if (c < cost[i + ml]) { cost[i + ml] = c; prevPos[i + ml] = i; prevLen[i + ml] = ml; prevDist[i + ml] = dist; }
      }
    }
  }
  const choice = new Int32Array(n);
  const choiceDist = new Int32Array(n);
  let p = n;
  while (p > 0) {
    const from = prevPos[p];
    const len = prevLen[p];
    if (len === 0) choice[from] = 0;
    else { choice[from] = len; choiceDist[from] = prevDist[p]; }
    p = from;
  }
  return { choice, choiceDist };
}
function countFreqs(d, start, end, choice, choiceDist) {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  const n = end - start;
  for (let i = 0; i < n;) {
    const len = choice[i];
    if (len === 0) { litFreq[d[start + i]]++; i++; }
    else {
      litFreq[257 + lenSym(len)]++;
      distFreq[distSym(choiceDist[i])]++;
      i += len;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}
const costFromLens = (lens) => {
  const c = new Float64Array(lens.length);
  for (let i = 0; i < lens.length; i++) c[i] = lens[i] === 0 ? 1e9 : lens[i];
  return c;
};
function writeDynamicBlock(w, d, start, end, choice, choiceDist, litLens, distLens) {
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  let hlit = 29;
  while (hlit > 0 && litLens[256 + hlit] === 0) hlit--;
  let hdist = 29;
  while (hdist > 0 && distLens[hdist] === 0) hdist--;
  const all = new Int32Array(hlit + 257 + hdist + 1);
  for (let i = 0; i < 257 + hlit; i++) all[i] = litLens[i];
  for (let i = 0; i < hdist + 1; i++) all[257 + hlit + i] = distLens[i];
  const clFreq = new Float64Array(19);
  const tokens = [];
  let i = 0;
  const total = all.length;
  while (i < total) {
    const v = all[i];
    let run = 1;
    while (i + run < total && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); tokens.push([18, take - 11, 7]); clFreq[18]++; r -= take; }
      if (r >= 3) { tokens.push([17, r - 3, 3]); clFreq[17]++; r = 0; }
      while (r > 0) { tokens.push([0, 0, 0]); clFreq[0]++; r--; }
    } else {
      tokens.push([v, 0, 0]); clFreq[v]++;
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); tokens.push([16, take - 3, 2]); clFreq[16]++; r -= take; }
      while (r > 0) { tokens.push([v, 0, 0]); clFreq[v]++; r--; }
    }
    i += run;
  }
  const clLens = huffmanLengths(clFreq, 7);
  let distinct = 0, onlySym = -1;
  for (let s = 0; s < 19; s++) if (clFreq[s] > 0) { distinct++; onlySym = s; }
  if (distinct === 1) { clLens.fill(0); clLens[onlySym] = 1; }
  const clCodes = canonicalCodes(clLens);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.writeBits(hlit, 5);
  w.writeBits(hdist, 5);
  w.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.writeBits(clLens[CL_ORDER[k]], 3);
  for (const [sym, extra, eb] of tokens) {
    w.writeBits(clCodes[sym], clLens[sym]);
    if (eb > 0) w.writeBits(extra, eb);
  }
  const n = end - start;
  for (let p = 0; p < n;) {
    const len = choice[p];
    if (len === 0) {
      const b = d[start + p];
      w.writeBits(litCodes[b], litLens[b]);
      p++;
    } else {
      const ls = lenSym(len);
      w.writeBits(litCodes[257 + ls], litLens[257 + ls]);
      if (LEN_EXTRA[ls]) w.writeBits(len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSym(choiceDist[p]);
      w.writeBits(distCodes[ds], distLens[ds]);
      if (DIST_EXTRA[ds]) w.writeBits(choiceDist[p] - DIST_BASE[ds], DIST_EXTRA[ds]);
      p += len;
    }
  }
  w.writeBits(litCodes[256], litLens[256]);
}
function writeFixedBlock(w, d, start, end, choice, choiceDist) {
  const litCodes = canonicalCodes(FIXED_LIT_LENS);
  const distCodes = canonicalCodes(FIXED_DIST_LENS);
  const n = end - start;
  for (let p = 0; p < n;) {
    const len = choice[p];
    if (len === 0) {
      const b = d[start + p];
      w.writeBits(litCodes[b], FIXED_LIT_LENS[b]);
      p++;
    } else {
      const ls = lenSym(len);
      w.writeBits(litCodes[257 + ls], FIXED_LIT_LENS[257 + ls]);
      if (LEN_EXTRA[ls]) w.writeBits(len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSym(choiceDist[p]);
      w.writeBits(distCodes[ds], FIXED_DIST_LENS[ds]);
      if (DIST_EXTRA[ds]) w.writeBits(choiceDist[p] - DIST_BASE[ds], DIST_EXTRA[ds]);
      p += len;
    }
  }
  w.writeBits(litCodes[256], FIXED_LIT_LENS[256]);
}
// One zlib stream for `data` (single dynamic/fixed block). Deterministic.
// Each block is written once and the smaller byte string is reused (v1 wrote the
// winning block twice). Throws BudgetExceeded past `deadline`.
function zlibOptimal(data, { chainLimit, iterations, allLengths, deadline = Infinity }) {
  const n = data.length;
  const { mLen, mDist } = allMatches(data, 0, n, chainLimit, deadline);
  let litLens = FIXED_LIT_LENS, distLens = FIXED_DIST_LENS;
  let parse = null;
  for (let it = 0; it <= iterations; it++) {
    parse = dpParse(data, 0, n, mLen, mDist, costFromLens(litLens), costFromLens(distLens), allLengths, deadline);
    const { litFreq, distFreq } = countFreqs(data, 0, n, parse.choice, parse.choiceDist);
    litLens = huffmanLengths(litFreq, 15);
    distLens = huffmanLengths(distFreq, 15);
  }
  const wD = new BitWriter();
  wD.writeBit(1); wD.writeBits(2, 2);
  writeDynamicBlock(wD, data, 0, n, parse.choice, parse.choiceDist, litLens, distLens);
  const dyn = wD.toBytes();
  const wF = new BitWriter();
  wF.writeBit(1); wF.writeBits(1, 2);
  writeFixedBlock(wF, data, 0, n, parse.choice, parse.choiceDist);
  const fix = wF.toBytes();
  const payload = dyn.length <= fix.length ? dyn : fix;
  const out = new Uint8Array(2 + payload.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(payload, 2);
  new DataView(out.buffer).setUint32(2 + payload.length, adler32(data));
  return out;
}

// ---------- main: one run over the whole set ----------
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

function compressImage(rgba, width, height) {
  const forms = formsOf(rgba);
  // Emergency screening cut: if the wall is already mostly burned, screen only the
  // cheapest filter per form so the remaining images still finish in time.
  const late = Date.now() - START_MS > TOTAL_BUDGET_MS - 15000;
  let best = null;
  for (const form of forms) {
    let filters = form.colourType === 3 ? (form.order === 'count' ? FILTERS_PAL : FILTERS_PAL_LUM) : FILTERS_CH;
    if (late) filters = [0];
    for (const choice of filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(data, SCREEN);
      const bytes = z.length + chunkBytes(form) + 45;
      if (best === null || bytes < best.bytes) best = { form, data, bytes };
    }
  }
  // Final encode of the screened winner: optimal DEFLATE (work scaled to the data size
  // so the whole set stays inside the wall) and zlib level 9; keep the smaller PNG.
  // v1 used chain 512 / 2 iterations / all lengths and timed out on the dev set; v2
  // uses chain 128 (64 for large data) / 1 iteration / length-base candidates only.
  // If the per-image slice or the total budget burns, fall back to plain zlib level 9.
  const z9 = deflateSync(best.data, L9);
  let idat = z9;
  if (Date.now() - START_MS < TOTAL_BUDGET_MS - 5000) {
    const small = best.data.length <= 1000000;
    const deadline = Math.min(START_MS + TOTAL_BUDGET_MS - 2000, Date.now() + OPT_SLICE_MS);
    try {
      const opt = zlibOptimal(best.data, small
        ? { chainLimit: 128, iterations: 1, allLengths: false, deadline }
        : { chainLimit: 64, iterations: 1, allLengths: false, deadline });
      if (opt.length <= z9.length) idat = opt;
    } catch (e) {
      if (!(e instanceof BudgetExceeded)) throw e;
      // Budget burned mid-encode: keep the zlib level 9 result, move on.
    }
  }
  return pngOfForm(width, height, best.form, idat);
}

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  if (image.width !== 1280 || image.height !== 720) throw new Error(`${id}: unexpected size ${image.width}x${image.height}`);
  const out = compressImage(image.rgba, image.width, image.height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
