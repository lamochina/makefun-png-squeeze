// A zopfli-style deflater written for this entry: hash-chain match finding with a per-position Pareto
// frontier of (length, distance) options, an optimal (shortest-path) parse driven by symbol costs iterated
// from the parse's own statistics, length-limited optimal Huffman codes (boundary package-merge), exact
// dynamic-header accounting, and block-split selection by exact encoded size. Deterministic: the output
// depends only on the input bytes. Falls back to nothing: correctness is checked by round-trip in testing,
// and main.ts keeps zlib's stream as a competing candidate.

// ---- deflate constants -------------------------------------------------

export const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
export const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
export const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097,
  6145, 8193, 12289, 16385, 24577,
];
export const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];

/** Length value 3..258 -> symbol index into LEN_BASE (0-based; symbol = index + 257). */
const LEN_SYM = (() => {
  const t = new Int16Array(259);
  for (let s = 0; s < 29; s++) {
    const lo = LEN_BASE[s];
    const hi = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
    for (let l = lo; l <= hi; l++) t[l] = s;
  }
  return t;
})();
/** Distance 1..32768 -> symbol 0..29. */
const DIST_SYM = (() => {
  const t = new Int16Array(32769);
  for (let s = 0; s < 30; s++) {
    const lo = DIST_BASE[s];
    const hi = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
    for (let d = lo; d <= hi; d++) t[d] = s;
  }
  return t;
})();

export const lengthSymbol = (len) => LEN_SYM[len] + 257;
export const lengthExtra = (len) => LEN_EXTRA[LEN_SYM[len]];
export const lengthExtraValue = (len) => len - LEN_BASE[LEN_SYM[len]];
export const distSymbol = (dist) => DIST_SYM[dist];
export const distExtra = (dist) => DIST_EXTRA[DIST_SYM[dist]];
export const distExtraValue = (dist) => dist - DIST_BASE[DIST_SYM[dist]];

// ---- Adler-32 ------------------------------------------------------------

export function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---- length-limited optimal code lengths (boundary package-merge) ---------

/**
 * Given symbol counts (array of non-negative integers), return code lengths (same length array, 0 for
 * unused symbols) minimising total cost subject to every length <= maxbits and the Kraft sum being 1
 * (when at least two symbols are used). Port of the boundary package-merge algorithm.
 */
export function optimalCodeLengths(counts, maxbits) {
  const n = counts.length;
  const lengths = new Int32Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (counts[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  used.sort((a, b) => counts[a] - counts[b] || a - b);
  const m = used.length;
  // Items: { w: weight, sym: symbol index or -1 for a package, a, b: child items }.
  const leaves = used.map((s) => ({ w: counts[s], sym: s, a: null, b: null }));
  let prev = leaves;
  for (let round = 1; round < maxbits; round++) {
    // Package consecutive pairs of prev.
    const packages = [];
    for (let i = 0; i + 1 < prev.length; i += 2) {
      packages.push({ w: prev[i].w + prev[i + 1].w, sym: -1, a: prev[i], b: prev[i + 1] });
    }
    // Merge packages with the leaf list, both sorted by weight; a leaf wins a tie.
    const merged = [];
    let li = 0;
    let pi = 0;
    while (li < leaves.length || pi < packages.length) {
      if (pi >= packages.length || (li < leaves.length && leaves[li].w <= packages[pi].w)) merged.push(leaves[li++]);
      else merged.push(packages[pi++]);
    }
    // Only the lightest 2m-2 items can be selected; keep a small margin.
    prev = merged.length > 2 * m ? merged.slice(0, 2 * m) : merged;
  }
  // Take the lightest 2m-2 items of the last list; a symbol's length is how often it appears in their contents.
  const take = Math.min(prev.length, 2 * m - 2);
  const stack = [];
  for (let i = 0; i < take; i++) stack.push(prev[i]);
  while (stack.length > 0) {
    const item = stack.pop();
    if (item.sym >= 0) lengths[item.sym]++;
    else {
      stack.push(item.a);
      stack.push(item.b);
    }
  }
  return lengths;
}

// ---- canonical codes -------------------------------------------------------

/** Assign canonical Huffman codes for the given lengths; returns { codes, revs } (revs bit-reversed). */
export function canonicalCodes(lengths) {
  const maxbits = 16;
  const blCount = new Int32Array(maxbits + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxbits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxbits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  const revs = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const len = lengths[i];
    if (len === 0) continue;
    const c = nextCode[len]++;
    codes[i] = c;
    let r = 0;
    for (let b = 0; b < len; b++) r = (r << 1) | ((c >> b) & 1);
    revs[i] = r;
  }
  return { codes, revs };
}

// ---- match finding -----------------------------------------------------------

const HASH_BITS = 16;
const HASH_SIZE = 1 << HASH_BITS;

/**
 * Bucket key of the 4 bytes at pos. A 4-byte key means every candidate in a bucket truly
 * matches for at least 4 bytes: in textured data a 3-byte key fills buckets with false
 * candidates that each cost a scan to reject, while here the walk ends at the bucket's end.
 * (Matches of length exactly 3 are not found by the walk; the parse loses little.)
 */
function hash4(data, pos) {
  const v = (data[pos] << 24) ^ (data[pos + 1] << 16) ^ (data[pos + 2] << 8) ^ data[pos + 3];
  return (Math.imul(v, 0x9e3779b1) >>> (32 - HASH_BITS)) & (HASH_SIZE - 1);
}

/**
 * Match finder over `data`. Computes, per position, a Pareto frontier of match options:
 * pairs (len, dist) with len ascending as dist ascends (a nearer option is never longer than a farther
 * one), stored in flat pools. Also offers a plain longest-match lookup for the lazy parse.
 */
/** The little-endian word of `bytes` at byte offset `at`, read through a Uint32Array view. */
function readWord(words, at) {
  const i = at >> 2;
  const shift = (at & 3) * 8;
  if (shift === 0) return words[i];
  return ((words[i] >>> shift) | (words[i + 1] << (32 - shift))) >>> 0;
}

/**
 * Match length of data[cand..] against data[pos..] when the first `from` bytes are already
 * known to match (a propagated option): only the extension past `from` is scanned. The
 * returned length is exact, capped at `cap`. Compares a word at a time through the Uint32
 * view (two shifted reads per word for unaligned offsets).
 */
function matchLengthFrom(data, words, cand, pos, from, cap) {
  let l = from;
  while (l + 4 <= cap) {
    const x = readWord(words, cand + l) ^ readWord(words, pos + l);
    if (x !== 0) {
      // The lowest set bit of x locates the first differing byte.
      const tz = 31 - Math.clz32(x & -x);
      l += tz >> 3;
      return l < cap ? l : cap;
    }
    l += 4;
  }
  while (l < cap && data[cand + l] === data[pos + l]) l++;
  return l;
}

export class MatchFinder {
  constructor(data, chainLimit, firstK = 6, staleLimit = 24, coveredSteps = 64, coveredFirstK = 3) {
    this.data = data;
    this.n = data.length;
    this.firstK = firstK;
    this.staleLimit = staleLimit;
    this.coveredSteps = coveredSteps;
    this.coveredFirstK = coveredFirstK;
    // A word view of the data (with one spare word) for fast match scanning.
    const buf = new ArrayBuffer((data.length + 8) & ~3);
    new Uint8Array(buf).set(data);
    this.words = new Uint32Array(buf);
    // Match candidates live in per-hash buckets holding the K most recent positions with
    // that hash, in one flat array: walking a bucket reads contiguous memory, where a
    // linked chain chases pointers across the whole input. chainLimit is the bucket size,
    // rounded up to a power of two so ring indexing can use a mask.
    let bucketSize = 1;
    while (bucketSize < chainLimit) bucketSize <<= 1;
    this.bucketSize = bucketSize;
    chainLimit = bucketSize;
    this.buckets = new Int32Array(HASH_SIZE * chainLimit).fill(-1);
    this.bucketHead = new Uint16Array(HASH_SIZE);
    // Frontier storage: per position a slice of the pool.
    this.fStart = new Int32Array(this.n + 1);
    this.poolLen = new Uint16Array(this.n * 2 + 1024);
    this.poolDist = new Uint16Array(this.n * 2 + 1024);
    this.poolSize = 0;
    this.built = false;
  }

  /** Raw match length of data[cand..] against data[pos..], capped. */
  matchLength(cand, pos, cap) {
    return matchLengthFrom(this.data, this.words, cand, pos, 0, cap);
  }

  /** matchLengthFrom as a method, for the propagation step. */
  matchLengthFrom(cand, pos, from, cap) {
    return matchLengthFrom(this.data, this.words, cand, pos, from, cap);
  }

  /**
   * Build the frontier for every position in one forward pass. The previous position's whole
   * frontier propagates: an option (len, dist) there is a match of len - 1 at the same distance
   * here, guaranteed byte for byte, so only its extension past len - 1 needs scanning. The hash
   * chain walk then only has to find what propagation missed.
   */
  buildFrontiers() {
    const { data, n } = this;
    const words = this.words;
    const buckets = this.buckets;
    const bucketHead = this.bucketHead;
    const K = this.bucketSize;
    let poolLen = this.poolLen;
    let poolDist = this.poolDist;
    let poolSize = 0;
    // The previous position's pruned frontier, carried forward.
    const prevLen = new Uint16Array(24);
    const prevDist = new Uint16Array(24);
    let prevCount = 0;
    // Scratch space for one position's candidate options before Pareto pruning.
    const optLen = new Uint16Array(24);
    const optDist = new Uint16Array(24);
    for (let pos = 0; pos < n; pos++) {
      this.fStart[pos] = poolSize;
      const maxLen = Math.min(258, n - pos);
      if (maxLen < 3) {
        prevCount = 0;
        continue;
      }
      let bestLen = 0;
      let bestDist = 0;
      let optCount = 0;
      // Propagate the previous frontier: each option shortened by one, re-extended exactly.
      for (let k = 0; k < prevCount; k++) {
        const dist = prevDist[k];
        const from = prevLen[k] - 1;
        if (from < 3 || dist > pos) continue;
        const l = matchLengthFrom(data, words, pos - dist, pos, from, maxLen);
        if (l >= 3 && optCount < 24) {
          optLen[optCount] = l;
          optDist[optCount] = dist;
          optCount++;
          if (l > bestLen) {
            bestLen = l;
            bestDist = dist;
          }
        }
      }
      const covered = optCount > 0;
      const canHash = pos + 4 <= n;
      // Walk the hash bucket, nearest first. The first few candidates are measured too:
      // a nearer match of the same length as a farther one is cheaper to encode, and the
      // optimal parse needs it among its options. Later candidates must beat the best
      // length. Scans are capped just past the best length known: a recorded length is
      // always a true match length, and a match cut at the cap is continued exactly by
      // the next position's hint, so the cap costs almost nothing.
      const h = canHash ? hash4(data, pos) : 0;
      const bucketBase = h * K;
      const headIdx = canHash ? bucketHead[h] : 0;
      // At a covered position (propagation brought an option) the walk mainly hunts for a
      // cheaper distance nearby, on a smaller budget. Elsewhere the full budget applies,
      // with a stale cutoff: once a decent match is found, a long run of candidates that
      // do not beat it ends the walk.
      let steps = covered ? Math.min(K, this.coveredSteps) : K;
      const firstK = covered ? this.coveredFirstK : this.firstK;
      let examined = 0;
      let stale = 0;
      let bj = 0;
      const mask = K - 1; // K is a power of two (the caller passes 32 or 64).
      while (canHash && steps > 0 && bj < K) {
        // Adaptive budget: once a good match is in hand, only a few more candidates can
        // plausibly help (a slightly longer match, or the same length nearer). Repetitive
        // data fills every bucket, and grinding through all of it is the main cost here.
        if (examined > firstK) {
          if (bestLen >= 64 && examined > firstK + 8) break;
          if (bestLen >= 24 && examined > firstK + 20) break;
          if (bestLen >= 12 && examined > firstK + 40) break;
        }
        const cand = buckets[bucketBase + ((headIdx - 1 - bj) & mask)];
        bj++;
        if (cand < 0) continue;
        const dist = pos - cand;
        if (dist > 32768) break;
        steps--;
        examined++;
        let improved = false;
        if (examined === 1) {
          // The nearest candidate gets a full scan: every bucket candidate is guaranteed
          // to match for at least 4 bytes (the bucket key), so this always yields an
          // option. Later candidates arrive at greater distances, so only a strictly
          // longer match can join the frontier — the record-breaking branch below, whose
          // one-byte pre-check makes most of them cost almost nothing.
          const l = matchLengthFrom(data, words, cand, pos, 0, maxLen);
          if (l >= 3 && optCount < 24) {
            optLen[optCount] = l;
            optDist[optCount] = dist;
            optCount++;
          }
          if (l > bestLen) {
            bestLen = l;
            bestDist = dist;
            improved = true;
            if (l >= maxLen) break;
          }
        } else if (bestLen < maxLen && data[cand + bestLen] === data[pos + bestLen]) {
          const l = matchLengthFrom(data, words, cand, pos, 0, maxLen);
          if (l > bestLen) {
            if (optCount < 24) {
              optLen[optCount] = l;
              optDist[optCount] = dist;
              optCount++;
            }
            bestLen = l;
            bestDist = dist;
            improved = true;
            if (l >= maxLen) break;
            // A very good match shortens the remaining search, as in zlib.
            if (l >= 32) steps = Math.min(steps, 16);
            else if (l >= 16) steps = Math.min(steps, 48);
          }
        }
        if (improved) stale = 0;
        else if (++stale > this.staleLimit && bestLen >= 12) break;
      }
      // Prune the candidates to the Pareto frontier (distance ascending, lengths strictly
      // increasing), append it to the pool, and carry it forward for propagation.
      prevCount = 0;
      if (optCount > 0) {
        // Insertion sort by distance (the walk already yields ascending distances; the
        // hint, recorded first, may sit out of order).
        for (let i = 1; i < optCount; i++) {
          const l = optLen[i];
          const d = optDist[i];
          let j = i - 1;
          while (j >= 0 && optDist[j] > d) {
            optLen[j + 1] = optLen[j];
            optDist[j + 1] = optDist[j];
            j--;
          }
          optLen[j + 1] = l;
          optDist[j + 1] = d;
        }
        let kept = 0;
        for (let i = 0; i < optCount; i++) {
          if (optLen[i] > kept) {
            kept = optLen[i];
            if (poolSize >= poolLen.length) {
              const nl = new Uint16Array(poolLen.length * 2);
              nl.set(poolLen);
              poolLen = nl;
              const nd = new Uint16Array(poolDist.length * 2);
              nd.set(poolDist);
              poolDist = nd;
            }
            poolLen[poolSize] = optLen[i];
            poolDist[poolSize] = optDist[i];
            poolSize++;
            prevLen[prevCount] = optLen[i];
            prevDist[prevCount] = optDist[i];
            prevCount++;
          }
        }
      }
      // Insert this position into its hash bucket (ring: the oldest entry is overwritten).
      if (canHash) {
        buckets[bucketBase + headIdx] = pos;
        bucketHead[h] = (headIdx + 1) & mask;
      }
    }
    this.fStart[n] = poolSize;
    this.poolLen = poolLen;
    this.poolDist = poolDist;
    this.poolSize = poolSize;
    this.built = true;
  }

  /** The longest match at pos from its frontier, or null. */
  longestAt(pos) {
    const s = this.fStart[pos];
    const e = this.fStart[pos + 1];
    if (e <= s) return null;
    let best = s;
    for (let k = s + 1; k < e; k++) if (this.poolLen[k] > this.poolLen[best]) best = k;
    return { len: this.poolLen[best], dist: this.poolDist[best] };
  }
}

// ---- token streams -------------------------------------------------------------
// A token stream is three parallel arrays: lens (0 = literal, else match length 3..258),
// aux (the literal byte, or the match distance), and pos (the input offset the token starts at).

export function makeTokens(capacity) {
  return {
    lens: new Uint16Array(capacity),
    aux: new Uint16Array(capacity),
    count: 0,
  };
}

function pushToken(tokens, len, aux) {
  if (tokens.count >= tokens.lens.length) {
    const nl = new Uint16Array(tokens.lens.length * 2);
    nl.set(tokens.lens);
    tokens.lens = nl;
    const na = new Uint16Array(tokens.aux.length * 2);
    na.set(tokens.aux);
    tokens.aux = na;
  }
  tokens.lens[tokens.count] = len;
  tokens.aux[tokens.count] = aux;
  tokens.count++;
}

/** Lazy (zlib-style) parse: at each position, take its match unless the next position's is longer. */
export function lazyParse(data, finder) {
  const n = data.length;
  const tokens = makeTokens(Math.max(1024, n >> 2));
  const at = (p) => (p <= n - 3 ? finder.longestAt(p) : null);
  let pos = 0;
  let m = at(0);
  while (pos < n) {
    if (m !== null && m.len >= 3) {
      const next = at(pos + 1);
      if (next === null || next.len <= m.len) {
        pushToken(tokens, m.len, m.dist);
        pos += m.len;
        m = at(pos);
        continue;
      }
      // The next position starts a longer match: spend this byte as a literal.
      pushToken(tokens, 0, data[pos]);
      pos += 1;
      m = next;
      continue;
    }
    pushToken(tokens, 0, data[pos]);
    pos += 1;
    m = at(pos);
  }
  return tokens;
}

/** Symbol frequencies of a token stream: [litFreq (288), distFreq (32)]. */
export function tokenFreqs(tokens) {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(32);
  for (let i = 0; i < tokens.count; i++) {
    const len = tokens.lens[i];
    if (len === 0) litFreq[tokens.aux[i]]++;
    else {
      litFreq[lengthSymbol(len)]++;
      distFreq[distSymbol(tokens.aux[i])]++;
    }
  }
  litFreq[256] += 1; // the end-of-block symbol, once per block (approximation for one block)
  return [litFreq, distFreq];
}

/** Bit costs per symbol from frequencies: -log2 of the smoothed probability. */
export function costsFromFreqs(freq, size) {
  let total = 0;
  let maxCost = 0;
  const costs = new Float64Array(size);
  for (let i = 0; i < size; i++) total += freq[i];
  if (total === 0) {
    costs.fill(1);
    return costs;
  }
  for (let i = 0; i < size; i++) {
    if (freq[i] > 0) {
      costs[i] = Math.log2(total / freq[i]);
      if (costs[i] > maxCost) maxCost = costs[i];
    }
  }
  const zeroCost = Math.min(30, maxCost + 4);
  for (let i = 0; i < size; i++) if (freq[i] === 0) costs[i] = zeroCost;
  return costs;
}

/**
 * Optimal parse: shortest path over positions with the given symbol costs, using the finder's
 * frontiers. Returns a token stream.
 */
export function optimalParse(data, finder, litCosts, distCosts) {
  const n = data.length;
  const costs = new Float64Array(n + 1);
  const choiceLen = new Uint16Array(n);
  const choiceDist = new Uint16Array(n);
  // Precompute per-length and per-distance option costs on the fly from the symbol costs.
  costs[n] = litCosts[256];
  const { poolLen, poolDist, fStart } = finder;
  for (let pos = n - 1; pos >= 0; pos--) {
    // Literal.
    let best = litCosts[data[pos]] + costs[pos + 1];
    let bestLen = 0;
    let bestDist = 0;
    const s = fStart[pos];
    const e = fStart[pos + 1];
    const maxLen = Math.min(258, n - pos);
    for (let k = s; k < e; k++) {
      const dist = poolDist[k];
      const dc = distCosts[distSymbol(dist)] + distExtra(dist);
      const topLen = Math.min(poolLen[k], maxLen);
      // Every length 3..topLen is available at this distance, but lengths sharing a length
      // symbol share its symbol cost, so the probes that can win are: the longest length,
      // the largest length of each length symbol in range, a stride of lengths inside the
      // longest symbol's range, and length 3. (Interior lengths of the other symbols are
      // dominated unless the tail-cost surface is jagged; the positions inside the match
      // offer their own options, which covers most of that.)
      let prevSym = -1;
      for (let len = topLen; len >= 3; len--) {
        const sym = LEN_SYM[len];
        if (len !== topLen && sym === prevSym && len > 3 && (topLen - len) % 12 !== 0) continue;
        prevSym = sym;
        const c = litCosts[sym + 257] + LEN_EXTRA[sym] + dc + costs[pos + len];
        if (c < best) {
          best = c;
          bestLen = len;
          bestDist = dist;
        }
        if (len === 3) break;
      }
    }
    costs[pos] = best;
    choiceLen[pos] = bestLen;
    choiceDist[pos] = bestDist;
  }
  const tokens = makeTokens(Math.max(1024, n >> 2));
  let pos = 0;
  while (pos < n) {
    const len = choiceLen[pos];
    if (len === 0) {
      pushToken(tokens, 0, data[pos]);
      pos += 1;
    } else {
      pushToken(tokens, len, choiceDist[pos]);
      pos += len;
    }
  }
  return tokens;
}

// ---- dynamic header planning -------------------------------------------------

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** RLE-encode a lengths array (values 0..15) into CL symbols: [{sym, extra, extraBits}]. */
export function rleLengths(lengths) {
  const out = [];
  const total = lengths.length;
  let i = 0;
  while (i < total) {
    const v = lengths[i];
    if (v === 0) {
      let run = 0;
      while (i + run < total && lengths[i + run] === 0) run++;
      i += run;
      while (run >= 11) {
        const take = Math.min(run, 138);
        out.push({ sym: 18, extra: take - 11, extraBits: 7 });
        run -= take;
      }
      if (run >= 3) {
        out.push({ sym: 17, extra: run - 3, extraBits: 3 });
        run = 0;
      }
      while (run > 0) {
        out.push({ sym: 0, extra: 0, extraBits: 0 });
        run--;
      }
    } else {
      out.push({ sym: v, extra: 0, extraBits: 0 });
      i++;
      let run = 0;
      while (i + run < total && lengths[i + run] === v) run++;
      i += run;
      while (run >= 3) {
        const take = Math.min(run, 6);
        out.push({ sym: 16, extra: take - 3, extraBits: 2 });
        run -= take;
      }
      while (run > 0) {
        out.push({ sym: v, extra: 0, extraBits: 0 });
        run--;
      }
    }
  }
  return out;
}

/**
 * Plan a dynamic Huffman header for the given lit/dist code lengths: trims HLIT/HDIST, RLEs the
 * lengths, computes the code-length code, and reports the exact header size in bits (excluding the
 * 3 block-header bits) plus everything the encoder needs.
 */
export function dynamicHeaderPlan(litLengths, distLengths) {
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const all = new Int32Array(hlit + hdist);
  all.set(litLengths.subarray(0, hlit), 0);
  all.set(distLengths.subarray(0, hdist), hlit);
  const rle = rleLengths(all);
  const clFreq = new Float64Array(19);
  let extraBitsTotal = 0;
  for (const t of rle) {
    clFreq[t.sym]++;
    extraBitsTotal += t.extraBits;
  }
  const clLengths = optimalCodeLengths(clFreq, 7);
  // Inflate rejects an incomplete code-length code: if fewer than two CL symbols have a length,
  // give an unused symbol length 1 as well (it is never emitted; it only completes the code).
  {
    let usedCount = 0;
    let usedSym = -1;
    for (let i = 0; i < 19; i++) if (clLengths[i] > 0) { usedCount++; usedSym = i; }
    if (usedCount < 2) {
      clLengths[usedSym === 18 ? 0 : 18] = 1;
      if (usedSym >= 0) clLengths[usedSym] = 1;
    }
  }
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 5 + 5 + 4 + hclen * 3 + extraBitsTotal;
  for (const t of rle) bits += clLengths[t.sym];
  return { hlit, hdist, hclen, rle, clLengths, bits };
}

// ---- exact size evaluation -----------------------------------------------------

/** Frequencies of the tokens in [startTok, endTok). */
function rangeFreqs(tokens, startTok, endTok) {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(32);
  for (let i = startTok; i < endTok; i++) {
    const len = tokens.lens[i];
    if (len === 0) litFreq[tokens.aux[i]]++;
    else {
      litFreq[lengthSymbol(len)]++;
      distFreq[distSymbol(tokens.aux[i])]++;
    }
  }
  litFreq[256] += 1;
  return [litFreq, distFreq];
}

const FIXED_LIT = (() => {
  const a = new Int32Array(288);
  for (let i = 0; i < 288; i++) a[i] = i <= 143 ? 8 : i <= 255 ? 9 : i <= 279 ? 7 : 8;
  return a;
})();
const FIXED_DIST = new Int32Array(32).fill(5);

/** Exact bit cost of one block over the token range, choosing dynamic or fixed tables. */
export function blockCost(tokens, startTok, endTok) {
  const [litFreq, distFreq] = rangeFreqs(tokens, startTok, endTok);
  // Dynamic.
  const litLengths = optimalCodeLengths(litFreq, 15);
  const distLengths = optimalCodeLengths(distFreq, 15);
  // Inflate rejects an incomplete distance code: with fewer than two used distance symbols,
  // give an unused symbol length 1 too (never emitted; it only completes the code).
  {
    let usedCount = 0;
    let usedSym = -1;
    for (let i = 0; i < 30; i++) if (distLengths[i] > 0) { usedCount++; usedSym = i; }
    if (usedCount === 0) {
      distLengths[0] = 1;
      distLengths[1] = 1;
    } else if (usedCount === 1) {
      distLengths[usedSym] = 1;
      distLengths[usedSym === 0 ? 1 : 0] = 1;
    }
  }
  const plan = dynamicHeaderPlan(litLengths, distLengths);
  let dynBits = 3 + plan.bits;
  for (let i = startTok; i < endTok; i++) {
    const len = tokens.lens[i];
    if (len === 0) dynBits += litLengths[tokens.aux[i]];
    else {
      dynBits += litLengths[lengthSymbol(len)] + lengthExtra(len);
      dynBits += distLengths[distSymbol(tokens.aux[i])] + distExtra(tokens.aux[i]);
    }
  }
  dynBits += litLengths[256];
  // Fixed.
  let fixBits = 3;
  for (let i = startTok; i < endTok; i++) {
    const len = tokens.lens[i];
    if (len === 0) fixBits += FIXED_LIT[tokens.aux[i]];
    else {
      fixBits += FIXED_LIT[lengthSymbol(len)] + lengthExtra(len);
      fixBits += FIXED_DIST[distSymbol(tokens.aux[i])] + distExtra(tokens.aux[i]);
    }
  }
  fixBits += FIXED_LIT[256];
  if (dynBits <= fixBits) return { bits: dynBits, mode: 'dynamic', litLengths, distLengths, plan };
  return { bits: fixBits, mode: 'fixed', litLengths: FIXED_LIT, distLengths: FIXED_DIST, plan: null };
}

/**
 * Choose the best partition of the token stream into blocks whose input-byte spans are near the
 * given target sizes (plus the single-block option), by exact bit cost. Token input offsets are
 * recomputed from the token stream.
 */
export function bestPartition(tokens, dataLength, targets) {
  // Token start offsets.
  const starts = new Int32Array(tokens.count + 1);
  let p = 0;
  for (let i = 0; i < tokens.count; i++) {
    starts[i] = p;
    p += tokens.lens[i] === 0 ? 1 : tokens.lens[i];
  }
  starts[tokens.count] = p;
  let best = null;
  const options = [Infinity, ...targets];
  for (const target of options) {
    const ranges = [];
    let tokStart = 0;
    let byteMark = target;
    for (let i = 0; i < tokens.count; i++) {
      if (starts[i] >= byteMark && i > tokStart) {
        ranges.push([tokStart, i]);
        tokStart = i;
        byteMark = starts[i] + target;
      }
    }
    ranges.push([tokStart, tokens.count]);
    let total = 0;
    const blocks = [];
    for (const [s, e] of ranges) {
      const c = blockCost(tokens, s, e);
      blocks.push({ s, e, ...c });
      total += c.bits;
    }
    // The final stream is padded to a byte boundary once, at the very end.
    if (best === null || total < best.total) best = { total, blocks };
  }
  return best;
}

// ---- encoding ------------------------------------------------------------------

class BitWriter {
  constructor() {
    this.bytes = [];
    this.buf = 0;
    this.cnt = 0;
  }
  bits(value, length) {
    this.buf |= value << this.cnt;
    this.cnt += length;
    while (this.cnt >= 8) {
      this.bytes.push(this.buf & 0xff);
      this.buf >>>= 8;
      this.cnt -= 8;
    }
  }
  finish() {
    if (this.cnt > 0) {
      this.bytes.push(this.buf & 0xff);
      this.buf = 0;
      this.cnt = 0;
    }
    return Uint8Array.from(this.bytes);
  }
}

function writeBlock(w, tokens, block, isFinal) {
  const { s, e, mode, litLengths, distLengths, plan } = block;
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  w.bits(isFinal ? 1 : 0, 1);
  w.bits(mode === 'dynamic' ? 2 : 1, 2);
  if (mode === 'dynamic') {
    w.bits(plan.hlit - 257, 5);
    w.bits(plan.hdist - 1, 5);
    w.bits(plan.hclen - 4, 4);
    const clCodes = canonicalCodes(plan.clLengths);
    for (let i = 0; i < plan.hclen; i++) w.bits(plan.clLengths[CL_ORDER[i]], 3);
    for (const t of plan.rle) {
      w.bits(clCodes.revs[t.sym], plan.clLengths[t.sym]);
      if (t.extraBits > 0) w.bits(t.extra, t.extraBits);
    }
  }
  for (let i = s; i < e; i++) {
    const len = tokens.lens[i];
    if (len === 0) {
      const b = tokens.aux[i];
      w.bits(litCodes.revs[b], litLengths[b]);
    } else {
      const ls = lengthSymbol(len);
      w.bits(litCodes.revs[ls], litLengths[ls]);
      if (lengthExtra(len) > 0) w.bits(lengthExtraValue(len), lengthExtra(len));
      const ds = distSymbol(tokens.aux[i]);
      w.bits(distCodes.revs[ds], distLengths[ds]);
      if (distExtra(tokens.aux[i]) > 0) w.bits(distExtraValue(tokens.aux[i]), distExtra(tokens.aux[i]));
    }
  }
  w.bits(litCodes.revs[256], litLengths[256]);
}

/** Encode a planned partition into a complete zlib stream. */
export function encodeZlib(data, tokens, partition) {
  const w = new BitWriter();
  const blocks = partition.blocks;
  for (let i = 0; i < blocks.length; i++) writeBlock(w, tokens, blocks[i], i === blocks.length - 1);
  const body = w.finish();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  const adler = adler32(data);
  out[out.length - 4] = (adler >>> 24) & 0xff;
  out[out.length - 3] = (adler >>> 16) & 0xff;
  out[out.length - 2] = (adler >>> 8) & 0xff;
  out[out.length - 1] = adler & 0xff;
  return out;
}

// ---- the top-level compressor ----------------------------------------------------

/**
 * Compress `data` into a zlib stream with the optimal parser. `effort` scales the work:
 * iterations of cost refinement and the match-search chain limit, chosen by the caller from the
 * data size alone (never the clock), so runs are deterministic.
 */
export function deflateOptimal(data, effort) {
  const n = data.length;
  if (n === 0) {
    // A valid zlib stream of nothing: header, one final fixed block holding only the end symbol.
    return Uint8Array.of(0x78, 0xda, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01);
  }
  const finder = new MatchFinder(
    data,
    effort.chain,
    effort.firstK ?? 6,
    effort.stale ?? 24,
    effort.coveredSteps ?? 64,
    effort.coveredFirstK ?? 3,
  );
  finder.buildFrontiers();
  // Initial parse (lazy) -> statistics -> costs.
  let tokens = lazyParse(data, finder);
  let bestEval = null;
  let bestTokens = tokens;
  const evaluate = (tk) => {
    const part = bestPartition(tk, n, effort.targets);
    return { part, bits: part.total };
  };
  bestEval = evaluate(tokens);
  for (let iter = 0; iter < effort.iterations; iter++) {
    const [litFreq, distFreq] = tokenFreqs(tokens);
    const litCosts = costsFromFreqs(litFreq, 288);
    const distCosts = costsFromFreqs(distFreq, 32);
    const next = optimalParse(data, finder, litCosts, distCosts);
    const ev = evaluate(next);
    if (ev.bits < bestEval.bits) {
      bestEval = ev;
      bestTokens = next;
    }
    tokens = next;
  }
  return encodeZlib(data, bestTokens, bestEval.part);
}
