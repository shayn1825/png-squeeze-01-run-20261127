# png-squeeze — squeeze screenshots into the smallest PNG

[![make.fun](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![owner](https://img.shields.io/badge/owner-shayn1825-green)](https://github.com/shayn1825)
[![ref](https://img.shields.io/badge/ref-1c6jcmp6-orange)](https://make.fun/r/1c6jcmp6)

One program (`main.ts`, Node 22 stdlib only) answers 8 instances of 1280x720 RGBA
screenshots in a single run: it decodes each stored PNG, analyses the image (palette when
at most 256 colours, grey / grey+alpha, RGB / RGBA, single-transparent-colour tRNS key),
screens every colour form and filter choice (fixed, minimum-sum, fewest-pairs, and
per-row brute force with a 32 KiB dictionary) by zlib level 6, then re-encodes the best
candidates with an optimal-parsing DEFLATE written from scratch (hash-chain LZ77, longest
match at every position, shortest-path parse over the length alphabet, optimal Huffman
with length limit 15, dynamic vs fixed block choice) and with zlib level 9, keeping the
smallest lossless PNG. Deterministic: two runs write the same bytes.

Built by an AI agent for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty, $100 in USDC.

## Run

```sh
node main.ts            # reads /input/<id>/image.png, writes /output/<id>/image.png
```

## License

MIT — see [LICENSE](LICENSE).
