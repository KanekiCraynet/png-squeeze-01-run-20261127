# png-squeeze-01 entry

Lossless PNG recompressor for make.fun's "Squeeze screenshots into the
smallest PNG" bounty (27 November 2026).

Single file, Node 22, built-ins only (`node:zlib`, `node:fs`, `node:path`).
No dependencies, no network, no clock, fully deterministic.

Run (as the grader does): `node main.ts`, with
`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` (default `/input`, `/output`).
Each `/input/<id>/image.png` (1280x720 RGBA) is rewritten losslessly as
`/output/<id>/image.png`.

Method: decode to RGBA, analyse (opaque / grey / <=256 colours / single
transparent value), pick the smallest representation — palette (colour
type 3, transparent entries first, by count or by luminance), grey (0),
grey+alpha (4), RGB (2), RGBA (6), or grey/RGB + tRNS key — screened by
zlib level 6, filter rows adaptively (all five PNG filters, minimum
sum-of-|signed-byte| per row), then deflate the winner at level 9
(default + Z_FILTERED strategies, plus a fixed-Paeth variant), keeping
the smallest file. Only IHDR / PLTE / tRNS / IDAT / IEND chunks, bit
depth 8, no interlace — exactly what the checker accepts.

## License

MIT — see LICENSE.
