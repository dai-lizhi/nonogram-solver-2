# Nonogram solver — make.fun bounty `nonogram-solver-01-run-20261202`

Entry for "Build the best nonogram solver, 2 December 2026" ($150, 50 paid places,
deadline 2026-12-04 12:00 UTC / 20:00 CST). One program, `main.ts` at the repo root,
answers all 10 instances of a set in one run. Plain JavaScript in a `.ts` file
(Node 22 strips types natively; the file uses no TypeScript syntax).

## I/O format (from the official kit, `generator/subject/generate.mjs` + `program/scorer/checker/check.mjs`)

- Input: `MAKEFUN_INPUT_DIR` (default `/input`), one directory per instance
  (`i001`…`i010`), each holding `puzzle.txt`:
  - line 1: `<width> <height>`
  - next `height` lines: block lengths of each row, top to bottom, space-separated;
    an empty clue is `0`
  - next `width` lines: block lengths of each column, left to right, same form
- Output: `MAKEFUN_OUTPUT_DIR` (default `/output`), `<id>/solution.txt` per instance:
  `height` lines, each exactly `width` characters, `#` filled / `.` empty, trailing
  newline. Any grid satisfying every row and column clue scores 1000 for that
  instance; anything else scores 0. No time term.

## Algorithm

1. **Exact line solving** by forward/backward DP over each line's blocks
   (every placement consistent with the known cells; cells forced in all
   placements are fixed). Propagation runs to a fixed point over dirty
   rows/columns only. DP scratch tables are reused across calls (with the
   unwritten entries explicitly zeroed — a stale-byte bug here once made the
   solver under-fix lines, caught by differential testing against the kit's
   `nonogram.mjs`).
2. **Full probing at the root**: every unknown cell is tried both ways with
   propagation on a copy; a value that contradicts is ruled out, cells both
   trials agree on are fixed; rounds repeat to a fixed point, and stop early
   when a round fixes almost nothing (probing is useless on some 60–70
   puzzles). This is what solves the 40–50 tier: on practice i005 it takes
   the grid from 1874 unknown cells to 26.
3. **Search**: when propagation stalls, pick the line with the fewest
   consistent placements (counted by a capped DP, cap 4096; only near-minimal
   lines are counted). If that count is small (≤ 2000), branch over the
   line's placements, most likely first (scored by per-cell filled fractions
   from the counting DP); otherwise branch on the single cell whose filled
   fraction is closest to 1/2. Before branching, the chosen line is probed
   (each unknown cell tried both ways).
4. **Deterministic work budget, never the clock**: the whole run is capped at
   700,000 work units (line solves + placement enumerations + probe trials),
   at most 200,000 per puzzle, with unspent work rolling to later puzzles.
   No `Date`, no randomness, no environment input — two runs write the same
   bytes (verified: `diff -r` over two full practice runs is empty, and the
   kit's `grade-local` reproduced byte for byte).

## Test locally

```sh
# practice set (from the kit, downloaded via https://make.fun/c/nonogram-solver-01-run-20261202/kit)
mkdir -p out
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts

# official local grading (needs the kit unpacked; --driver process runs on this machine)
cd <kit>
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

## Results (practice set, kit checker + `grade-local`)

| instance | size | result | cumulative work |
|---|---|---|---|
| i001 | 22×17 | 1000 | 134 |
| i002 | 23×20 | 1000 | 932 |
| i003 | 30×24 | 1000 | 1,202 |
| i004 | 26×21 | 1000 | 1,505 |
| i005 | 44×43 | 1000 | 89,552 |
| i006 | 49×40 | 1000 | 97,955 |
| i007 | 61×66 | 0 | 297,957 |
| i008 | 60×67 | 0 | 497,958 |
| i009 | 65×69 | 0 | 697,959 |
| i010 | 65×68 | 0 | 700,002 |

- **Score: 600,000** (6 of 10 solved), 10/10 answered, `passed: 1`.
- Slowest `grade-local` execution: **15.0 s of the 60 s wall** (25%, inside the
  advised third). Repo size: **23,893 bytes** (limit 1 MiB).
- A second, freshly generated 10-puzzle set (same generator rules: random
  planted grid, kept only if line solving alone cannot finish it) also scored
  **600,000** (6/10), so the result is not practice-set luck.

## Limitation (honest)

The four 60–70 puzzles are not solved. At density ~0.5 their lines leave
almost everything unknown after propagation (e.g. i007: 4024 of 4026 cells),
so a single guessed cell barely propagates and the search tree is enormous.
The kit's own reference search with probing also fails all four (1,000,000
work each, ~37 s apiece); giving i008 the whole 1.4M-work budget alone for
85 s still scored 0. A different engine (e.g. a SAT/CP encoding or a
row-placement local search) would be needed for that tier; this entry wins
its points on the six smaller instances, which is still far above the house
baseline (line-guess 1.0.0: line solving + at most 100 shallow guesses, which
solves none of these filtered puzzles by line solving alone).

## Next step to submit (do not do this from this workspace alone)

1. The user creates a **public GitHub repo they own** and pushes this directory
   (`main.ts` + `README.md`) to it, in a single commit; note the full
   40-character commit SHA.
2. From inside the unpacked kit, build the transcript bundle of the sessions
   that built this entry:
   `node cli/makefun.mjs bundle --help` (redact personal details with
   `--redact`, never code or reasoning).
3. Submit at make.fun with the repo URL, the commit SHA, and the bundle
   (or loose transcript files). The most recent submission before
   2026-12-04 12:00 UTC is the final entry; at most 10 submissions per UTC
   day, 20 total.
4. No GitHub repo was created and nothing was submitted by the agent that
   built this — that step needs the user's own GitHub account.
