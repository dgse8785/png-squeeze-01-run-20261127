# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/dgse8785/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/dgse8785/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# Squeeze screenshots into the smallest PNG

This is my entry for the make.fun competition
**png-squeeze-01-run-20261127**, "Squeeze screenshots into the smallest PNG, 27 November 2026".
The bounty page is here:
https://make.fun/bounty/png-squeeze-01-run-20261127

## What it does

`main.ts` (Node 22, built-ins only) reads each 1280×720 RGBA screenshot from
`/input/<id>/image.png` and writes the exact same pixels back as a much
smaller PNG to `/output/<id>/image.png`. It is fully lossless — every
pixel's red, green, blue and alpha, including the colour of fully
transparent pixels, decodes exactly as in the input.

How it squeezes:

- **Colour analysis** — counts distinct RGBA combinations, detects grey
  images, opaque images and a single fully-transparent key colour.
- **Colour-type reduction** — palette (type 3, transparent entries first
  so tRNS stays short, ordered by count and by luminance) when there are
  at most 256 colours; grey (0) or grey+alpha (4) for grey images; RGB (2,
  with a tRNS key when possible) for opaque colour images; RGBA (6) only
  when nothing smaller holds the image.
- **Adaptive filtering** — every row tries all five PNG filters and is
  chosen by minimum signed-absolute-sum or by minimum byte entropy;
  fixed Paeth and Up candidates compete too.
- **Deflate search** — candidates are screened with zlib level 6, then the
  best two are re-deflated at level 9 under the default and filtered
  strategies at memLevel 8 and 9, and the smallest file wins.

The output uses only IHDR, PLTE (type 3 only), tRNS, a single IDAT zlib
stream and IEND, bit depth 8, no interlace — exactly what the contest
checker reads. The program is deterministic (no clock, no randomness):
two runs write byte-identical files. On the kit's practice set it writes
568,445 bytes in total against the house baseline fixed-paeth's 708,151
(0.80×), beating the baseline on all 8 images, in about 16 seconds for
the whole set — well inside the 60-second wall.

## Running it

```sh
node main.ts
```

By default that reads `/input` and writes `/output`. To run it locally
on the kit's practice set:

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## License

MIT — see the `LICENSE` file.
