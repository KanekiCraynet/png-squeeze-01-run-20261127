// png-squeeze-01 entry: lossless PNG recompressor (Node 22, built-ins only).
//
// Reads /input/<id>/image.png (1280x720 RGBA stored PNG), writes the same pixels
// losslessly as /output/<id>/image.png in as few bytes as possible.
//
// Strategy (all deterministic, no clock / env / randomness):
//   1. Decode the PNG generically (colour types 0,2,3,4,6, bit depth 8) to RGBA.
//   2. Analyse: opaque? grey (R==G==B)? at most 256 distinct RGBA colours?
//      single fully-transparent value with everything else opaque (tRNS key)?
//   3. Pick the smallest representation, screened by zlib level 6:
//        - <=256 colours : palette (colour type 3), transparent entries first,
//          then by count desc, and by luminance; tRNS trimmed of trailing opaque.
//        - grey          : type 0, or type 4 (grey+alpha) when alpha varies,
//          or type 0 + tRNS key when a single transparent value exists.
//          Palette is also screened when a grey image has <=256 colours.
//        - otherwise     : RGB (type 2) when opaque, RGBA (type 6) otherwise,
//          or type 2 + tRNS key when a single transparent value exists.
//      Fully transparent pixels keep their exact RGB values (no premultiply,
//      no colour dropping): every candidate above is exactly lossless.
//   4. Filter each row adaptively: all five PNG filters are scored by the sum
//      of |signed byte| (PNG spec 12.8 heuristic) and the best per row wins.
//   5. Deflate the winner at level 9, trying several filterings (adaptive
//      min-|signed| and min-sum-of-squares, fixed Paeth, fixed Sub) and
//      strategies (default, Z_FILTERED, memLevel 9), keeping the smallest
//      file. Only IHDR / PLTE / tRNS / IDAT / IEND chunks are written, bit
//      depth 8, no interlace, one zlib stream - exactly what the checker reads.
//
// Usage (as the grader runs it): node main.ts
//   MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override /input and /output.
//   Local practice run:
//     mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts

import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC / chunks

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out.set(type, 4);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdr(width, height, colorType) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colorType;
  d[10] = 0; // compression
  d[11] = 0; // filter method
  d[12] = 0; // no interlace
  return chunk([73, 72, 68, 82], d); // IHDR
}

function concat(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// ---------------------------------------------------------------- PNG decode

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(left, above, upLeft) {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left), pb = Math.abs(p - above), pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return upLeft;
}

function decodePng(bytes) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('bad PNG signature');
  let pos = 8;
  let width = 0, height = 0, colorType = 0, bitDepth = 0;
  let plte = null, trns = null;
  const idat = [];
  while (pos + 8 <= bytes.length) {
    const len = (bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      bitDepth = data[8]; colorType = data[9];
      if (bitDepth !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  const ch = CHANNELS[colorType];
  if (!ch) throw new Error('unsupported colour type ' + colorType);
  const raw = inflateSync(Buffer.concat(idat.map((d) => Buffer.from(d))));
  const stride = width * ch;
  const rgba = new Uint8Array(width * height * 4);
  // Unfilter pass with a previous-sample-row buffer.
  const prevRow = new Uint8Array(stride);
  let q = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[q++];
    const row = raw.subarray(q, q + stride);
    q += stride;
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0;
      const b = y === 0 ? 0 : prevRow[x];
      const c = x >= ch && y !== 0 ? prevRow[x - ch] : 0;
      let v = row[x];
      if (filter === 1) v = (v + a) & 255;
      else if (filter === 2) v = (v + b) & 255;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 255;
      cur[x] = v;
    }
    prevRow.set(cur);
    const dst = y * width * 4;
    for (let x = 0; x < width; x++) {
      const o = dst + x * 4, s0 = x * ch;
      if (colorType === 6) {
        rgba[o] = cur[s0]; rgba[o + 1] = cur[s0 + 1]; rgba[o + 2] = cur[s0 + 2]; rgba[o + 3] = cur[s0 + 3];
      } else if (colorType === 2) {
        rgba[o] = cur[s0]; rgba[o + 1] = cur[s0 + 1]; rgba[o + 2] = cur[s0 + 2]; rgba[o + 3] = 255;
      } else if (colorType === 0) {
        rgba[o] = rgba[o + 1] = rgba[o + 2] = cur[s0]; rgba[o + 3] = 255;
      } else if (colorType === 4) {
        rgba[o] = rgba[o + 1] = rgba[o + 2] = cur[s0]; rgba[o + 3] = cur[s0 + 1];
      } else if (colorType === 3) {
        const i = cur[s0] * 3;
        rgba[o] = plte[i]; rgba[o + 1] = plte[i + 1]; rgba[o + 2] = plte[i + 2];
        rgba[o + 3] = trns && cur[s0] < trns.length ? trns[cur[s0]] : 255;
      }
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- analysis

function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map(); // rgba word (little-endian bytes r,g,b,a) -> count
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const w = words[i];
      const k = counts.get(w);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(w, 1);
      } else counts.set(w, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count], idx) => ({
      r: word & 255, g: (word >>> 8) & 255, b: (word >>> 16) & 255, a: (word >>> 24) & 255,
      count, first: idx,
    }));
  }
  return { opaque, grey, colours };
}

// Single fully-transparent value (grey sample or RGB triple) when every
// non-opaque pixel is alpha 0 with that value and no opaque pixel shares it.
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

// ---------------------------------------------------------------- candidates

// A candidate: { colorType, bpp, rows (samples, no filter bytes), plte, trns }
function candidatePalette(rgba, width, height, colours, byLuminance) {
  const ordered = colours.slice();
  // Transparent entries first (short tRNS), then by count desc or luminance.
  ordered.sort((x, y) => {
    const tx = x.a < 255 ? 0 : 1, ty = y.a < 255 ? 0 : 1;
    if (tx !== ty) return tx - ty;
    if (byLuminance) {
      const lx = 0.299 * x.r + 0.587 * x.g + 0.114 * x.b;
      const ly = 0.299 * y.r + 0.587 * y.g + 0.114 * y.b;
      if (lx !== ly) return lx - ly;
    } else if (x.count !== y.count) {
      return y.count - x.count;
    }
    return x.first - y.first;
  });
  const indexOf = new Map();
  ordered.forEach((c, i) => indexOf.set(((c.r) | (c.g << 8) | (c.b << 16) | (c.a << 24)) >>> 0, i));
  const rows = new Uint8Array(width * height);
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, width * height);
  for (let i = 0; i < words.length; i++) rows[i] = indexOf.get(words[i]);
  const plte = new Uint8Array(ordered.length * 3);
  const alphas = new Uint8Array(ordered.length);
  ordered.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b; alphas[i] = c.a;
  });
  let trnsLen = alphas.length;
  while (trnsLen > 0 && alphas[trnsLen - 1] === 255) trnsLen--;
  const trns = trnsLen > 0 ? alphas.subarray(0, trnsLen) : null;
  return { colorType: 3, bpp: 1, rows, plte, trns };
}

function candidatePlain(rgba, width, height, colorType, trnsKey) {
  const ch = CHANNELS[colorType];
  const rows = new Uint8Array(width * height * ch);
  for (let i = 0, d = 0, o = 0; i < width * height; i++, d += 4) {
    if (colorType === 0) { rows[o++] = rgba[d]; }
    else if (colorType === 4) { rows[o++] = rgba[d]; rows[o++] = rgba[d + 3]; }
    else if (colorType === 2) { rows[o++] = rgba[d]; rows[o++] = rgba[d + 1]; rows[o++] = rgba[d + 2]; }
    else { rows[o++] = rgba[d]; rows[o++] = rgba[d + 1]; rows[o++] = rgba[d + 2]; rows[o++] = rgba[d + 3]; }
  }
  let trns = null;
  if (trnsKey !== null && trnsKey !== undefined) {
    if (colorType === 0) { trns = new Uint8Array([0, trnsKey & 255]); }
    else if (colorType === 2) {
      trns = new Uint8Array(6);
      trns[1] = (trnsKey >>> 16) & 255; trns[3] = (trnsKey >>> 8) & 255; trns[5] = trnsKey & 255;
    }
  }
  return { colorType, bpp: ch, rows, plte: null, trns };
}

// ---------------------------------------------------------------- filtering

function filterRowInto(row, prev, bpp, out, filter) {
  // out: length row.length + 1; out[0] = filter byte.
  out[0] = filter;
  const n = row.length;
  if (filter === 0) { out.set(row, 1); return; }
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = x >= bpp && prev ? prev[x - bpp] : 0;
    let p;
    if (filter === 1) p = a;
    else if (filter === 2) p = b;
    else if (filter === 3) p = (a + b) >> 1;
    else p = paeth(a, b, c);
    out[x + 1] = (row[x] - p) & 255;
  }
}

function signedSum(buf, start, end) {
  let s = 0;
  for (let i = start; i < end; i++) {
    const v = buf[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Adaptive filtering for the whole image. `mode` picks the per-row cost:
// 'abs' = sum of |signed byte| (PNG spec 12.8), 'sq' = sum of squares,
// 'ent' = sum of -log2 P(byte) from `cost` (an entropy table built from a
// first pass; a better deflate-cost model than min-sum on smooth data).
// Returns filtered bytes.
function filterAdaptive(rows, width, height, bpp, mode, cost) {
  const stride = width * bpp;
  const out = new Uint8Array((stride + 1) * height);
  const bufs = [];
  for (let f = 0; f < 5; f++) bufs.push(new Uint8Array(stride + 1));
  let prev = null;
  for (let y = 0; y < height; y++) {
    const row = rows.subarray(y * stride, (y + 1) * stride);
    let best = 0, bestSum = Infinity;
    for (let f = 0; f < 5; f++) {
      filterRowInto(row, prev, bpp, bufs[f], f);
      let s;
      if (mode === 'sq') {
        s = 0;
        for (let i = 1; i <= stride; i++) {
          const v = bufs[f][i];
          const sv = v < 128 ? v : v - 256;
          s += sv * sv;
        }
      } else if (mode === 'ent') {
        s = 0;
        for (let i = 1; i <= stride; i++) s += cost[bufs[f][i]];
      } else {
        s = signedSum(bufs[f], 1, stride + 1);
      }
      if (s < bestSum) { bestSum = s; best = f; }
    }
    out.set(bufs[best], y * (stride + 1));
    prev = row;
  }
  return out;
}

// Entropy cost table (x1024, integer) from the filtered bytes of a first pass.
function entropyCost(filtered, stride) {
  const hist = new Float64Array(256);
  let total = 0;
  for (let i = 0; i < filtered.length; i++) {
    if (i % (stride + 1) === 0) continue; // skip filter bytes
    hist[filtered[i]]++;
    total++;
  }
  const cost = new Int32Array(256);
  for (let b = 0; b < 256; b++) {
    cost[b] = Math.round(-Math.log2((hist[b] + 1) / (total + 256)) * 1024);
  }
  return cost;
}

// Fixed filter for a whole group of rows, chosen by actually deflating the
// group (level 6) under each of the five filters and keeping the smallest.
// A middle ground between the per-row min-sum heuristic and per-row brute
// force: the choice is by real deflate size, at 5 small deflates per group.
function filterGrouped(rows, width, height, bpp, groupRows) {
  const stride = width * bpp;
  const out = new Uint8Array((stride + 1) * height);
  const buf = new Uint8Array(stride + 1);
  const groupBuf = new Uint8Array((stride + 1) * groupRows);
  let prev = null;
  for (let g0 = 0; g0 < height; g0 += groupRows) {
    const g1 = Math.min(height, g0 + groupRows);
    const rowsInGroup = g1 - g0;
    let bestF = 0, bestSize = Infinity;
    for (let f = 0; f < 5; f++) {
      let p = prev;
      for (let y = g0; y < g1; y++) {
        filterRowInto(rows.subarray(y * stride, (y + 1) * stride), p, bpp, buf, f);
        groupBuf.set(buf, (y - g0) * (stride + 1));
        p = rows.subarray(y * stride, (y + 1) * stride);
      }
      const size = deflateSync(groupBuf.subarray(0, rowsInGroup * (stride + 1)), { level: 6 }).length;
      if (size < bestSize) { bestSize = size; bestF = f; }
    }
    let p = prev;
    for (let y = g0; y < g1; y++) {
      const row = rows.subarray(y * stride, (y + 1) * stride);
      filterRowInto(row, p, bpp, buf, bestF);
      out.set(buf, y * (stride + 1));
      p = row;
    }
    prev = rows.subarray((g1 - 1) * stride, g1 * stride);
  }
  return out;
}

function filterFixed(rows, width, height, bpp, filter) {
  const stride = width * bpp;
  const out = new Uint8Array((stride + 1) * height);
  const buf = new Uint8Array(stride + 1);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const row = rows.subarray(y * stride, (y + 1) * stride);
    filterRowInto(row, prev, bpp, buf, filter);
    out.set(buf, y * (stride + 1));
    prev = row;
  }
  return out;
}

// ---------------------------------------------------------------- encode

function assemble(width, height, cand, compressed) {
  const parts = [
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), // PNG signature
    ihdr(width, height, cand.colorType),
  ];
  if (cand.plte) parts.push(chunk([80, 76, 84, 69], cand.plte)); // PLTE
  if (cand.trns) parts.push(chunk([116, 82, 78, 83], cand.trns)); // tRNS
  parts.push(chunk([73, 68, 65, 84], new Uint8Array(compressed))); // IDAT
  parts.push(chunk([73, 69, 78, 68], new Uint8Array(0))); // IEND
  return concat(parts);
}

function overhead(cand) {
  // Signature (8) + IHDR (25) + IEND (12) + PLTE/tRNS chunks if present.
  return 8 + 25 + 12 + (cand.plte ? 12 + cand.plte.length : 0) + (cand.trns ? 12 + cand.trns.length : 0);
}

function compressOne(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const key = opaque ? null : transparentKey(rgba, grey);
  const cands = [];
  if (colours) {
    cands.push(candidatePalette(rgba, width, height, colours, false));
    cands.push(candidatePalette(rgba, width, height, colours, true));
    if (grey) cands.push(opaque ? candidatePlain(rgba, width, height, 0)
      : (key !== null ? candidatePlain(rgba, width, height, 0, key)
        : candidatePlain(rgba, width, height, 4)));
  } else if (grey) {
    if (opaque) cands.push(candidatePlain(rgba, width, height, 0));
    else if (key !== null) {
      cands.push(candidatePlain(rgba, width, height, 0, key));
      cands.push(candidatePlain(rgba, width, height, 4));
    } else cands.push(candidatePlain(rgba, width, height, 4));
  } else if (opaque) {
    cands.push(candidatePlain(rgba, width, height, 2));
  } else if (key !== null) {
    cands.push(candidatePlain(rgba, width, height, 2, key));
    cands.push(candidatePlain(rgba, width, height, 6));
  } else {
    cands.push(candidatePlain(rgba, width, height, 6));
  }

  // Screen candidates at zlib level 6 with adaptive filtering; keep the
  // best two (level 6 can misrank what level 9 prefers).
  const ranked = [];
  for (const cand of cands) {
    const filtered = filterAdaptive(cand.rows, width, height, cand.bpp, 'abs');
    const comp = deflateSync(filtered, { level: 6 });
    ranked.push({ cand, filtered, size: comp.length + overhead(cand) });
  }
  ranked.sort((a, b) => a.size - b.size);
  const Z = constants;

  // Final: level 9 on the best candidate with several filterings and
  // strategies, plus a reduced set on the runner-up; keep the smallest
  // complete file. (The whole set stays far inside the 60 s wall.)
  let bestFile = null;
  const consider = (file) => {
    if (!bestFile || file.length < bestFile.length) bestFile = file;
  };
  const finals = (entry, full) => {
    const { cand, filtered } = entry;
    const stride = width * cand.bpp;
    const cost = entropyCost(filtered, stride);
    const tries = [
      [filtered, { level: 9 }],
      [filtered, { level: 9, strategy: Z.Z_FILTERED }],
      [filtered, { level: 9, memLevel: 9 }],
    ];
    if (full) {
      tries.push(
        [filterAdaptive(cand.rows, width, height, cand.bpp, 'sq'), { level: 9 }],
        [filterAdaptive(cand.rows, width, height, cand.bpp, 'ent', cost), { level: 9 }],
        [filterFixed(cand.rows, width, height, cand.bpp, 4), { level: 9 }],
        [filterFixed(cand.rows, width, height, cand.bpp, 1), { level: 9 }],
        [filterFixed(cand.rows, width, height, cand.bpp, 2), { level: 9 }],
        [filterFixed(cand.rows, width, height, cand.bpp, 0), { level: 9 }],
        [filterGrouped(cand.rows, width, height, cand.bpp, 8), { level: 9 }],
        [filtered, { level: 9, strategy: Z.Z_HUFFMAN_ONLY }],
      );
    }
    for (const [data, opts] of tries) consider(assemble(width, height, cand, deflateSync(data, opts)));
  };
  finals(ranked[0], true);
  if (ranked.length > 1) finals(ranked[1], false);
  return bestFile;
}

// ---------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), compressOne(image.rgba, image.width, image.height));
}
