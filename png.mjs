// PNG codec for png-squeeze: a decoder for the contest's stored RGBA screenshots (and, defensively, any
// 8-bit non-interlaced PNG of colour types 0, 2, 3, 4 or 6), the five PNG row filters, and a chunk writer
// whose CRCs the contest's checker accepts. Written for this entry; no dependencies beyond node:zlib.

import { inflateSync } from 'node:zlib';

export const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
export const CHANNELS = Object.freeze({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 });

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

/** CRC-32 (ISO 3309, PNG's) of bytes[start, end). */
export function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

/** A PNG file of `chunks`, each [type, data]: the signature, then each chunk with its length and CRC. */
export function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

/** The 13 bytes of an IHDR chunk's data for an 8-bit image of the given colour type. */
export function ihdrOf(width, height, colourType) {
  const out = new Uint8Array(13);
  const view = new DataView(out.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  out[8] = 8;
  out[9] = colourType;
  return out;
}

/** Paeth's predictor: the neighbour closest to left + above - upLeft. */
export function paeth(left, above, upLeft) {
  const p = left + above - upLeft;
  const pl = Math.abs(p - left);
  const pa = Math.abs(p - above);
  const pul = Math.abs(p - upLeft);
  if (pl <= pa && pl <= pul) return left;
  if (pa <= pul) return above;
  return upLeft;
}

/**
 * Filter one row: `cur` is the row's samples (stride bytes), `prev` the row above's samples or null.
 * Writes stride filtered bytes into `out` at `outPos`. bpp is the byte distance to the left neighbour.
 */
export function filterRow(type, cur, prev, bpp, out, outPos) {
  const stride = cur.length;
  if (type === 0) {
    out.set(cur, outPos);
    return;
  }
  if (type === 1) {
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? cur[x - bpp] : 0;
      out[outPos + x] = cur[x] - left;
    }
    return;
  }
  if (type === 2) {
    if (prev === null) {
      out.set(cur, outPos);
      return;
    }
    for (let x = 0; x < stride; x++) out[outPos + x] = cur[x] - prev[x];
    return;
  }
  if (type === 3) {
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? cur[x - bpp] : 0;
      const above = prev === null ? 0 : prev[x];
      out[outPos + x] = cur[x] - ((left + above) >> 1);
    }
    return;
  }
  // type 4, Paeth
  for (let x = 0; x < stride; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const above = prev === null ? 0 : prev[x];
    const upLeft = prev === null || x < bpp ? 0 : prev[x - bpp];
    out[outPos + x] = cur[x] - paeth(left, above, upLeft);
  }
}

/** The sum of a filtered row's bytes read as signed values' magnitudes (the PNG spec's minimum-sum heuristic). */
export function signedSum(row, start, end) {
  let sum = 0;
  for (let i = start; i < end; i++) {
    const b = row[i];
    sum += b < 128 ? b : 256 - b;
  }
  return sum;
}

/**
 * Decode a PNG the contest reads into { width, height, rgba } with rgba a Uint8Array of width*height*4.
 * Throws on anything outside the accepted format.
 */
export function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('bad signature');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let plte = null;
  let trns = null;
  const idat = [];
  let idatLen = 0;
  let sawIend = false;
  while (at < bytes.length) {
    const len = ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (crc32(bytes, at + 4, at + 8 + len) !== ((bytes[at + 8 + len] << 24) | (bytes[at + 9 + len] << 16) | (bytes[at + 10 + len] << 8) | bytes[at + 11 + len]) >>> 0) {
      throw new Error(`bad CRC in ${type}`);
    }
    if (type === 'IHDR') {
      width = ((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
      height = ((data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7]) >>> 0;
      if (data[8] !== 8) throw new Error('bit depth not 8');
      colourType = data[9];
      if (!(colourType in CHANNELS)) throw new Error('bad colour type');
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw new Error('bad IHDR methods');
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
      idatLen += len;
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    } else {
      throw new Error(`unexpected chunk ${type}`);
    }
    at += 12 + len;
  }
  if (!sawIend || colourType < 0) throw new Error('incomplete PNG');
  const joined = new Uint8Array(idatLen);
  let jp = 0;
  for (const part of idat) {
    joined.set(part, jp);
    jp += part.length;
  }
  const raw = inflateSync(joined);
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  if (raw.length !== height * (stride + 1)) throw new Error('inflated size mismatch');
  // Unfilter into samples.
  const samples = new Uint8Array(width * height * ch);
  for (let y = 0; y < height; y++) {
    const rowAt = y * (stride + 1);
    const outAt = y * stride;
    const type = raw[rowAt];
    const prevAt = outAt - stride;
    if (type === 0) {
      samples.set(raw.subarray(rowAt + 1, rowAt + 1 + stride), outAt);
    } else if (type === 1) {
      for (let x = 0; x < stride; x++) {
        const left = x >= ch ? samples[outAt + x - ch] : 0;
        samples[outAt + x] = raw[rowAt + 1 + x] + left;
      }
    } else if (type === 2) {
      for (let x = 0; x < stride; x++) {
        const above = y === 0 ? 0 : samples[prevAt + x];
        samples[outAt + x] = raw[rowAt + 1 + x] + above;
      }
    } else if (type === 3) {
      for (let x = 0; x < stride; x++) {
        const left = x >= ch ? samples[outAt + x - ch] : 0;
        const above = y === 0 ? 0 : samples[prevAt + x];
        samples[outAt + x] = raw[rowAt + 1 + x] + ((left + above) >> 1);
      }
    } else if (type === 4) {
      for (let x = 0; x < stride; x++) {
        const left = x >= ch ? samples[outAt + x - ch] : 0;
        const above = y === 0 ? 0 : samples[prevAt + x];
        const upLeft = y === 0 || x < ch ? 0 : samples[prevAt + x - ch];
        samples[outAt + x] = raw[rowAt + 1 + x] + paeth(left, above, upLeft);
      }
    } else {
      throw new Error('bad filter type');
    }
  }
  // Expand to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns !== null && trns.length === 6
      ? [trns[1], trns[3], trns[5]]
      : null;
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = key !== null && samples[s] === key[0] && samples[s + 1] === key[1] && samples[s + 2] === key[2] ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns !== null && trns.length === 2 ? trns[1] : -1;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // colour type 3, palette
    if (plte === null) throw new Error('palette image without PLTE');
    const entries = plte.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i];
      if (idx >= entries) throw new Error('palette index out of range');
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
}
