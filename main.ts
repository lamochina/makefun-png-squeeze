// png-squeeze entry: rewrite each screenshot of the set as the smallest lossless PNG we can.
//
// For every instance: decode the stored RGBA screenshot, screen the lossless forms it can be
// written in (palette, grey, tRNS-keyed, RGB, RGBA) under several row-filter choices with a fast
// zlib pass, then spend the real effort where it pays: the best one or two screened candidates
// are re-deflated with the entry's own optimal-parse deflater (deflate.mjs) and the smallest
// finished PNG wins. Every candidate is verified to decode back to the exact screenshot before
// it may be written; the verified fallbacks end at zlib's stream and, last, the input itself,
// so every instance is always answered in the stated format. All choices depend only on the
// input bytes and their sizes, never on the clock, so two executions write identical files.

import { deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng, ihdrOf, pngOf } from './png.mjs';
import { chunkBytes, filtered, formsOf } from './forms.mjs';
import { deflateOptimal } from './deflate.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/** The finished PNG of a form whose IDAT holds the zlib stream `idat`. */
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** Whether `png` decodes to exactly the RGBA image `rgba` of the given size. */
function verifies(png, width, height, rgba) {
  try {
    const back = decodePng(png);
    if (back.width !== width || back.height !== height) return false;
    const a = back.rgba;
    if (a.length !== rgba.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== rgba[i]) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * The deflater effort for a filtered stream of `size` bytes: the bucket size and scan
 * parameters of deflate.mjs, the optimal-parse iterations, the block-split targets, how
 * many screened candidates earn a deep deflate, and how close the runner-up's screened
 * size must be (as a fraction of the winner's) to earn one too. Effort leans toward small
 * streams: a byte saved is worth the same score everywhere (the scoring is scale-free),
 * while the time a stream takes grows with its size. All thresholds read sizes only.
 */
function effortFor(size) {
  const base = { chain: 64, firstK: 6, stale: 24, coveredSteps: 48, coveredFirstK: 3 };
  if (size <= 1_200_000) return { ...base, iterations: 3, targets: [512 << 10, 256 << 10], deep: 2, gap: 0.03 };
  if (size <= 3_000_000) return { ...base, iterations: 2, targets: [512 << 10], deep: 2, gap: 0.02 };
  return { ...base, iterations: 1, targets: [512 << 10], deep: 1, gap: 0 };
}

function squeeze(id, inputBytes) {
  const { width, height, rgba } = decodePng(inputBytes);
  // Screen every (form, filter choice) with zlib at level 6; estimate the finished file size.
  // On the largest channel forms the fixed-Sub screening pass is dropped: the adaptive
  // choices cover per-row Sub where it pays, and the pass costs real time at 3.7 MB a row set.
  const screened = [];
  for (const form of formsOf(rgba)) {
    const overhead = 8 + 25 + 12 + chunkBytes(form); // signature, IHDR chunk, IEND chunk, PLTE/tRNS
    const rawLength = (width * form.bpp + 1) * height;
    const choices = rawLength > 3_000_000 && form.bpp >= 3
      ? form.choices.filter((c) => c !== 2)
      : form.choices;
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const stream = deflateSync(data, { level: 6, memLevel: 8 });
      screened.push({ form, data, size: stream.length + overhead, stream });
    }
  }
  screened.sort((a, b) => a.size - b.size);
  const best = screened[0];
  const effort = effortFor(best.data.length);
  // The deep candidates: the screen winner, plus the runner-up when its screened size is
  // close enough that the deep deflater might reverse the ranking.
  const deep = [best];
  if (effort.deep > 1 && screened.length > 1 && screened[1].size <= best.size * (1 + effort.gap)) {
    deep.push(screened[1]);
  }
  // Free the screened data that earned no deep deflate before the heavy passes run.
  for (const entry of screened) {
    if (!deep.includes(entry)) {
      entry.data = null;
      if (entry !== best) entry.stream = null;
    }
  }
  // Candidates: the optimal-parse deflater's streams of the deep candidates; the screen
  // winner's own streams (level 9 for small data, its level-6 stream always) as insurance.
  // Smallest verified PNG wins.
  const candidates = [];
  for (const cand of deep) {
    try {
      candidates.push(pngOfForm(width, height, cand.form, deflateOptimal(cand.data, effort)));
    } catch {
      // A deflater failure must not cost the instance: the screened streams below remain.
    }
  }
  if (best.data.length <= 1_200_000) {
    candidates.push(pngOfForm(width, height, best.form, new Uint8Array(deflateSync(best.data, { level: 9, memLevel: 9 }))));
  }
  candidates.push(pngOfForm(width, height, best.form, new Uint8Array(best.stream)));
  candidates.sort((a, b) => a.length - b.length);
  for (const png of candidates) {
    if (verifies(png, width, height, rgba)) return png;
  }
  // Unreachable in practice (the screened candidates verify), but never leave an instance
  // unanswered: the input is itself a PNG of the screenshot in the stated format.
  return inputBytes;
}

for (const id of readdirSync(I).sort()) {
  const input = new Uint8Array(readFileSync(join(I, id, 'image.png')));
  const out = squeeze(id, input);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
