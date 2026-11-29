# PNG squeeze: a lossless screenshot compressor

An entry for make.fun's [Squeeze screenshots into the smallest PNG](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty.

`main.ts` reads each screenshot of a set from `/input/<id>/image.png` (1280×720, RGBA) and writes the
same image to `/output/<id>/image.png` as a PNG that decodes to exactly the same pixels — every red,
green, blue and alpha value, including the colours of fully transparent pixels — in as few bytes as
it can manage inside the set's 60-second wall.

## How it works

1. **Form screening** (`forms.mjs`): the image is analysed once (opaque? grey? at most 256 colours?
   a single fully transparent value?) and every lossless form that can hold it is generated:
   palette (colour type 3, entries ordered by count or by luminance, transparent entries first so
   tRNS stays short), grey (0), grey + alpha (4), a tRNS-keyed grey or RGB form, RGB (2) or RGBA (6).
   Each form is filtered several ways — fixed filters, the PNG minimum-sum heuristic, a
   fewest-distinct-byte-pairs heuristic — and screened with a fast zlib pass.
2. **Optimal-parse deflate** (`deflate.mjs`): the best one or two screened candidates are
   re-deflated with a zopfli-style compressor written for this entry: hash-bucket match finding
   with a per-position Pareto frontier of (length, distance) options propagated from the previous
   position, a shortest-path parse driven by symbol costs iterated from the parse's own
   statistics, length-limited optimal Huffman codes (boundary package-merge), exact
   dynamic-header accounting, and block splitting chosen by exact encoded size.
3. **Verification**: every candidate PNG is decoded and compared pixel for pixel against the
   screenshot before it may be written; the smallest verified one wins, with zlib's stream and
   finally the input itself as fallbacks, so every instance is always answered.

All decisions depend only on the input bytes and their sizes, never on the clock, so two runs of
the program write byte-identical outputs.

## Layout

- `main.ts` — the entrypoint the harness runs (`node /bot/main.ts`).
- `png.mjs` — the PNG decoder, row filters and chunk writer.
- `forms.mjs` — the lossless colour forms and their filtered streams.
- `deflate.mjs` — the optimal-parse deflater.

## Running locally

```
mkdir -p out
MAKEFUN_INPUT_DIR=<dir with i001..i008/image.png> MAKEFUN_OUTPUT_DIR=out node main.ts
```

Node 22 or later, no dependencies.
