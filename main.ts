// Nonogram solver for make.fun "Build the best nonogram solver" (nonogram-solver-01-run-20261202).
// Plain JavaScript in a .ts file (Node 22 strips types; this file uses no TS syntax at all).
// Deterministic: no clock, no randomness, no environment input. Work is budgeted by a
// counter (line solves + placement enumerations), never by wall time, so two runs write
// the same bytes. Reads MAKEFUN_INPUT_DIR (default /input), writes MAKEFUN_OUTPUT_DIR
// (default /output): for each <id>/puzzle.txt writes <id>/solution.txt with '#' / '.'.
//
// Algorithm
//  1. Exact line solving by forward/backward DP (per line: every placement of the blocks
//     consistent with the known cells; cells forced in all placements are fixed).
//     Propagation runs to a fixed point over dirty rows/columns only.
//  2. When propagation stalls, pick the line (row or column) with the fewest consistent
//     placements (counted by a capped DP, cap 4096). If that count is small, branch over
//     its placements, most-likely first (scored by per-cell filled fractions from the
//     counting DP). Otherwise branch on the single cell of that line whose filled
//     fraction is closest to 1/2.
//  3. Before branching, probe the chosen line: each unknown cell is tried both ways with
//     propagation; a value that contradicts is ruled out, cells both trials agree on are
//     fixed. This is the probing step, but restricted to one line per node (the kit's
//     probe tries every unknown cell of the whole grid, which is far too slow at 60-70).
//  4. Depth-first search with a global work budget shared across the set; unsolved
//     puzzles fall back to their (validly formatted) partial grid with unknowns as '.'.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;
// Work budget for the whole run (line solves + placement enumerations + probe trials).
// A line solve is ~15 us here, so this is roughly 20 s of CPU on this machine;
// the grader's sandbox is slower, so the per-puzzle caps below keep the total
// well inside the 60 s wall. Budgeted by work, never by the clock, so two runs
// write the same bytes.
const TOTAL_WORK_BUDGET = 800000;
// No single puzzle may take more than this share of the run: the four large
// puzzles are all hard, and one of them must not starve the other three.
const PER_PUZZLE_WORK_CAP = 300000;

let work = 0;
let workLimit = TOTAL_WORK_BUDGET;
function bump(n) { work += n; return work <= workLimit; }

// ---------- puzzle parsing ----------
function readPuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(' ').map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(' ').map(Number));
  return {
    width, height,
    rows: lines.slice(1, 1 + height).map(clue),
    cols: lines.slice(1 + height, 1 + height + width).map(clue),
  };
}

// ---------- line solver (DP, reusable scratch) ----------
class LineSolver {
  constructor(maxLen) {
    this.maxLen = maxLen;
    this.emptyBefore = new Int32Array(maxLen + 1);
    this.filledBefore = new Int32Array(maxLen + 1);
    this.fwd = new Uint8Array(80 * (maxLen + 1)); // k <= ~40 blocks, guard below
    this.bwd = new Uint8Array(80 * (maxLen + 2));
    this.canEmpty = new Uint8Array(maxLen);
    this.fillMark = new Int32Array(maxLen + 1);
    this.fwdC = new Float64Array(80 * (maxLen + 1));
    this.bwdC = new Float64Array(80 * (maxLen + 2));
  }

  // Solve one line exactly. `line`/`out` are Int8Array views of length L.
  // Returns false on contradiction; otherwise out holds forced cells (UNKNOWN where free).
  solveLine(line, clue, out) {
    const L = line.length;
    const k = clue.length;
    const W1 = L + 1;
    // Scratch DP tables are reused across calls. Two entries are never written by
    // the loops but are read: fwd[j][0] (j>=1) and bwd[j][L] (j<k); a fresh table
    // has them 0, so zero just those (a full fill would cost more than the DP).
    for (let j = 1; j <= k; j++) this.fwd[j * W1] = 0;
    for (let j = 0; j < k; j++) this.bwd[j * (L + 2) + L] = 0;
    const eb = this.emptyBefore, fb = this.filledBefore;
    eb[0] = 0; fb[0] = 0;
    for (let i = 0; i < L; i++) {
      eb[i + 1] = eb[i] + (line[i] === EMPTY ? 1 : 0);
      fb[i + 1] = fb[i] + (line[i] === FILLED ? 1 : 0);
    }
    const noEmpty = (a, b) => eb[b] - eb[a] === 0;
    const noFilled = (a, b) => fb[b] - fb[a] === 0;
    const fwd = this.fwd;
    for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1];
      const base = j * W1, prev = (j - 1) * W1;
      for (let i = 1; i <= L; i++) {
        let ok = fwd[base + i - 1] === 1 && line[i - 1] !== FILLED;
        const s = i - len;
        if (!ok && s >= 0 && noEmpty(s, i)) {
          if (j === 1) ok = fwd[s] === 1;
          else ok = s >= 1 && line[s - 1] !== FILLED && fwd[prev + s - 1] === 1;
        }
        fwd[base + i] = ok ? 1 : 0;
      }
    }
    if (fwd[k * W1 + L] !== 1) return false;
    const W2 = L + 2;
    const bwd = this.bwd;
    for (let i = 0; i <= L; i++) bwd[k * W2 + i] = noFilled(i, L) ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      const len = clue[j];
      const base = j * W2, next = (j + 1) * W2;
      for (let i = L - 1; i >= 0; i--) {
        let ok = line[i] !== FILLED && bwd[base + i + 1] === 1;
        const e = i + len;
        if (!ok && e <= L && noEmpty(i, e)) {
          if (j === k - 1) ok = bwd[k * W2 + e] === 1;
          else ok = e < L && line[e] !== FILLED && bwd[next + e + 1] === 1;
        }
        bwd[base + i] = ok ? 1 : 0;
      }
    }
    const canEmpty = this.canEmpty;
    for (let c = 0; c < L; c++) {
      canEmpty[c] = 0;
      if (line[c] === FILLED) continue;
      for (let j = 0; j <= k; j++) {
        if (fwd[j * W1 + c] === 1 && bwd[j * W2 + c + 1] === 1) { canEmpty[c] = 1; break; }
      }
    }
    const fillMark = this.fillMark;
    for (let c = 0; c <= L; c++) fillMark[c] = 0;
    for (let j = 0; j < k; j++) {
      const len = clue[j];
      for (let s = 0; s + len <= L; s++) {
        if (!noEmpty(s, s + len)) continue;
        const left = j === 0 ? fwd[s] === 1 : s >= 1 && line[s - 1] !== FILLED && fwd[j * W1 + s - 1] === 1;
        if (!left) continue;
        const e = s + len;
        const right = j === k - 1 ? bwd[k * W2 + e] === 1 : e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
        if (!right) continue;
        fillMark[s]++; fillMark[e]--;
      }
    }
    let run = 0;
    for (let c = 0; c < L; c++) {
      run += fillMark[c];
      const f = run > 0;
      const e = canEmpty[c] === 1;
      if (!f && !e) return false;
      out[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
    }
    return true;
  }

  // Count placements of `line` vs `clue`, capped at `cap`. Also fills `frac` with the
  // fraction of placements in which each cell is filled (0/1 where forced). Returns count.
  countLine(line, clue, cap, frac) {
    const L = line.length;
    const k = clue.length;
    const W1 = L + 1;
    for (let j = 1; j <= k; j++) this.fwdC[j * W1] = 0;
    for (let j = 0; j < k; j++) this.bwdC[j * (L + 2) + L] = 0;
    const eb = this.emptyBefore, fb = this.filledBefore;
    eb[0] = 0; fb[0] = 0;
    for (let i = 0; i < L; i++) {
      eb[i + 1] = eb[i] + (line[i] === EMPTY ? 1 : 0);
      fb[i + 1] = fb[i] + (line[i] === FILLED ? 1 : 0);
    }
    const noEmpty = (a, b) => eb[b] - eb[a] === 0;
    const noFilled = (a, b) => fb[b] - fb[a] === 0;
    const fc = this.fwdC;
    const capV = cap + 1;
    for (let i = 0; i <= L; i++) fc[i] = noFilled(0, i) ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1];
      const base = j * W1, prev = (j - 1) * W1;
      for (let i = 1; i <= L; i++) {
        let v = 0;
        if (fc[base + i - 1] > 0 && line[i - 1] !== FILLED) v += fc[base + i - 1];
        const s = i - len;
        if (s >= 0 && noEmpty(s, i)) {
          if (j === 1) v += fc[s];
          else if (s >= 1 && line[s - 1] !== FILLED) v += fc[prev + s - 1];
        }
        fc[base + i] = v > capV ? capV : v;
      }
    }
    const total = fc[k * W1 + L];
    if (total === 0) { for (let c = 0; c < L; c++) frac[c] = 0; return 0; }
    if (frac) {
      const W2 = L + 2;
      const bc = this.bwdC;
      for (let i = 0; i <= L; i++) bc[k * W2 + i] = noFilled(i, L) ? 1 : 0;
      for (let j = k - 1; j >= 0; j--) {
        const len = clue[j];
        const base = j * W2, next = (j + 1) * W2;
        for (let i = L - 1; i >= 0; i--) {
          let v = 0;
          if (line[i] !== FILLED && bc[base + i + 1] > 0) v += bc[base + i + 1];
          const e = i + len;
          if (e <= L && noEmpty(i, e)) {
            if (j === k - 1) v += bc[k * W2 + e];
            else if (e < L && line[e] !== FILLED) v += bc[next + e + 1];
          }
          bc[base + i] = v > capV ? capV : v;
        }
      }
      // filledWays[c] = sum over blocks j covering c of fwd[j][s] * bwd[j+1][e]
      for (let c = 0; c < L; c++) {
        let fw = 0;
        for (let j = 0; j < k; j++) {
          const len = clue[j];
          const sMin = Math.max(0, c - len + 1), sMax = Math.min(c, L - len);
          for (let s = sMin; s <= sMax; s++) {
            if (!noEmpty(s, s + len)) continue;
            const e = s + len;
            const left = j === 0 ? fc[s] : s >= 1 && line[s - 1] !== FILLED ? fc[j * W1 + s - 1] : 0;
            if (!left) continue;
            const right = j === k - 1 ? bc[k * W2 + e] : e < L && line[e] !== FILLED ? bc[(j + 1) * W2 + e + 1] : 0;
            if (!right) continue;
            fw += left * right;
            if (fw > capV * total) break;
          }
        }
        frac[c] = total >= capV ? 0.5 : Math.min(1, fw / total);
        if (line[c] === FILLED) frac[c] = 1;
        if (line[c] === EMPTY) frac[c] = 0;
      }
    }
    return total;
  }
}

// ---------- grid propagation ----------
class Solver {
  constructor(puzzle) {
    this.p = puzzle;
    this.W = puzzle.width; this.H = puzzle.height;
    this.ls = new LineSolver(Math.max(this.W, this.H));
    this.rowBuf = new Int8Array(this.W);
    this.rowOut = new Int8Array(this.W);
    this.colBuf = new Int8Array(this.H);
    this.colOut = new Int8Array(this.H);
    this.frac = new Float64Array(Math.max(this.W, this.H));
    // Changed-cell tracking for propagate(): every cell propagate() sets is
    // recorded here (deduped by stamp), so probing's agreement scan only
    // visits cells a trial actually touched instead of the whole grid.
    this.changed = new Int32Array(this.W * this.H);
    this.changedLen = 0;
    this.stamp = new Int32Array(this.W * this.H);
    this.stampToken = 0;
  }

  markChanged(i) {
    if (this.stamp[i] !== this.stampToken) { this.stamp[i] = this.stampToken; this.changed[this.changedLen++] = i; }
  }

  // Propagate to a fixed point on `grid` (in place). Returns 'solved' | 'stuck' | 'contradiction'.
  propagate(grid, dirtyRows, dirtyCols) {
    const { width: W, height: H, rows, cols } = this.p;
    this.changedLen = 0;
    this.stampToken++;
    const rowDirty = dirtyRows || new Uint8Array(H).fill(1);
    const colDirty = dirtyCols || new Uint8Array(W).fill(1);
    for (let more = true; more;) {
      more = false;
      for (let y = 0; y < H; y++) {
        if (!rowDirty[y]) continue;
        rowDirty[y] = 0;
        let unk = 0;
        for (let x = 0; x < W; x++) { this.rowBuf[x] = grid[y * W + x]; if (this.rowBuf[x] === UNKNOWN) unk++; }
        if (unk === 0) continue;
        if (!bump(1)) return 'overbudget';
        if (!this.ls.solveLine(this.rowBuf, rows[y], this.rowOut)) return 'contradiction';
        for (let x = 0; x < W; x++) {
          if (this.rowOut[x] !== this.rowBuf[x]) { grid[y * W + x] = this.rowOut[x]; this.markChanged(y * W + x); colDirty[x] = 1; more = true; }
        }
      }
      for (let x = 0; x < W; x++) {
        if (!colDirty[x]) continue;
        colDirty[x] = 0;
        let unk = 0;
        for (let y = 0; y < H; y++) { this.colBuf[y] = grid[y * W + x]; if (this.colBuf[y] === UNKNOWN) unk++; }
        if (unk === 0) continue;
        if (!bump(1)) return 'overbudget';
        if (!this.ls.solveLine(this.colBuf, cols[x], this.colOut)) return 'contradiction';
        for (let y = 0; y < H; y++) {
          if (this.colOut[y] !== this.colBuf[y]) { grid[y * W + x] = this.colOut[y]; this.markChanged(y * W + x); rowDirty[y] = 1; more = true; }
        }
      }
    }
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
    return 'solved';
  }

  // Pick the line with the fewest consistent placements. Only lines with (near)
  // the fewest unknown cells are counted, so this costs a few DP runs, not one
  // per line. Returns {isRow, idx, count, frac} or null.
  bestLine(grid) {
    const { width: W, height: H, rows, cols } = this.p;
    let minUnk = Infinity;
    const unkRow = new Int32Array(H), unkCol = new Int32Array(W);
    for (let y = 0; y < H; y++) {
      let n = 0;
      for (let x = 0; x < W; x++) if (grid[y * W + x] === UNKNOWN) n++;
      unkRow[y] = n; if (n > 0 && n < minUnk) minUnk = n;
    }
    for (let x = 0; x < W; x++) {
      let n = 0;
      for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) n++;
      unkCol[x] = n; if (n > 0 && n < minUnk) minUnk = n;
    }
    if (minUnk === Infinity) return null;
    let best = null;
    const consider = (isRow, idx, line, clue) => {
      const frac = new Float64Array(line.length);
      const count = this.ls.countLine(line, clue, 4096, frac);
      bump(1);
      if (count === 0) { best = { isRow, idx, count: 0, frac, unk: minUnk }; return; }
      if (!best || count < best.count) best = { isRow, idx, count, frac, unk: minUnk };
    };
    for (let y = 0; y < H; y++) {
      if (unkRow[y] === 0 || unkRow[y] > minUnk + 2) continue;
      for (let x = 0; x < W; x++) this.rowBuf[x] = grid[y * W + x];
      consider(true, y, this.rowBuf.subarray(0, W), rows[y]);
      if (best && best.count === 0) return best;
    }
    for (let x = 0; x < W; x++) {
      if (unkCol[x] === 0 || unkCol[x] > minUnk + 2) continue;
      for (let y = 0; y < H; y++) this.colBuf[y] = grid[y * W + x];
      consider(false, x, this.colBuf.subarray(0, H), cols[x]);
      if (best && best.count === 0) return best;
    }
    return best;
  }

  // Enumerate placements of `line` vs `clue` (cap `maxN`). Each placement is an Int8Array.
  enumerate(line, clue, maxN) {
    const L = line.length, k = clue.length;
    const out = [];
    const cur = new Int8Array(L);
    const rec = (j, pos) => {
      if (out.length >= maxN) return;
      if (j === k) {
        for (let i = pos; i < L; i++) if (line[i] === FILLED) return;
        for (let i = 0; i < L; i++) cur[i] = line[i] === FILLED ? FILLED : (cur[i] === FILLED ? FILLED : EMPTY);
        // rebuild: cells not covered by a block are empty unless already filled (checked)
        out.push(cur.slice());
        return;
      }
      const len = clue[j];
      // minimum space needed for remaining blocks after this one
      let rem = 0;
      for (let t = j + 1; t < k; t++) rem += clue[t] + 1;
      for (let s = pos; s + len + rem <= L; s++) {
        let ok = true;
        for (let i = pos; i < s; i++) if (line[i] === FILLED) { ok = false; break; }
        if (!ok) break; // a filled cell before s can never be skipped
        for (let i = s; i < s + len; i++) if (line[i] === EMPTY) { ok = false; break; }
        if (!ok) continue;
        if (s > 0 && line[s - 1] === FILLED) continue;
        if (s + len < L && line[s + len] === FILLED) continue;
        const saved = cur.slice();
        for (let i = pos; i < s; i++) cur[i] = EMPTY;
        for (let i = s; i < s + len; i++) cur[i] = FILLED;
        rec(j + 1, s + len + 1);
        cur.set(saved);
        if (out.length >= maxN) return;
      }
    };
    // pre-fill cur with line's known empties so untouched cells read right
    for (let i = 0; i < L; i++) cur[i] = line[i];
    rec(0, 0);
    return out;
  }

  // Probe the chosen line: try each unknown cell both ways (propagation on a copy).
  // Returns {status, changed} where status is propagate's status after applying deductions.
  probeLine(grid, bl) {
    const { width: W, height: H } = this.p;
    const cells = [];
    if (bl.isRow) {
      for (let x = 0; x < W; x++) if (grid[bl.idx * W + x] === UNKNOWN) cells.push(bl.idx * W + x);
    } else {
      for (let y = 0; y < H; y++) if (grid[y * W + bl.idx] === UNKNOWN) cells.push(y * W + bl.idx);
    }
    let changed = false;
    for (const cell of cells) {
      if (grid[cell] !== UNKNOWN) continue;
      if (!bump(2)) return { status: 'stuck', changed };
      const trials = [];
      for (const v of [FILLED, EMPTY]) {
        const g = grid.slice();
        g[cell] = v;
        const dr = new Uint8Array(H), dc = new Uint8Array(W);
        dr[(cell / W) | 0] = 1; dc[cell % W] = 1;
        const st = this.propagate(g, dr, dc);
        trials.push({ g, st, ch: this.changed.slice(0, this.changedLen) });
      }
      const [a, b] = trials;
      if (a.st === 'overbudget' || b.st === 'overbudget') return { status: 'overbudget', changed };
      if (a.st === 'solved') { grid.set(a.g); return { status: 'solved', changed: true }; }
      if (b.st === 'solved') { grid.set(b.g); return { status: 'solved', changed: true }; }
      if (a.st === 'contradiction' && b.st === 'contradiction') return { status: 'contradiction', changed };
      if (a.st === 'contradiction') { grid.set(b.g); changed = true; }
      else if (b.st === 'contradiction') { grid.set(a.g); changed = true; }
      else {
        // Agreement scan over the union of cells the two trials touched
        // (plus the trial cell itself): only those can be newly fixed in both.
        const seen = new Uint8Array(grid.length);
        for (const c of a.ch) seen[c] = 1;
        for (const c of b.ch) seen[c] = 1;
        seen[cell] = 1;
        for (const c of a.ch) if (grid[c] === UNKNOWN && a.g[c] !== UNKNOWN && a.g[c] === b.g[c]) { grid[c] = a.g[c]; changed = true; }
        for (const c of b.ch) if (grid[c] === UNKNOWN && a.g[c] !== UNKNOWN && a.g[c] === b.g[c]) { grid[c] = a.g[c]; changed = true; }
        if (grid[cell] === UNKNOWN && a.g[cell] !== UNKNOWN && a.g[cell] === b.g[cell]) { grid[cell] = a.g[cell]; changed = true; }
      }
    }
    if (changed) {
      const st = this.propagate(grid);
      return { status: st, changed: true };
    }
    return { status: 'stuck', changed: false };
  }

  // Full probing: try every unknown cell both ways (propagation on a copy).
  // A value that contradicts is ruled out; cells both trials agree on are fixed.
  // Strong, but O(unknowns) trials, so only used at the root, looping to a
  // fixed point: each pass can cascade into the next. A pass that fixes almost
  // nothing stops it early (probing is useless on some large puzzles).
  probeAll(grid) {
    const { width: W, height: H } = this.p;
    for (let round = 0; round < 12; round++) {
      let unkBefore = 0;
      for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) unkBefore++;
      let changed = false;
      for (let cell = 0; cell < grid.length; cell++) {
        if (grid[cell] !== UNKNOWN) continue;
        if (work > workLimit) return 'stuck';
        bump(2);
        const outs = [];
        for (const v of [FILLED, EMPTY]) {
          const g = grid.slice();
          g[cell] = v;
          const dr = new Uint8Array(H), dc = new Uint8Array(W);
          dr[(cell / W) | 0] = 1; dc[cell % W] = 1;
          const st = this.propagate(g, dr, dc);
          outs.push({ g, st, ch: this.changed.slice(0, this.changedLen) });
        }
        const [a, b] = outs;
        if (a.st === 'overbudget' || b.st === 'overbudget') return 'overbudget';
        if (a.st === 'solved') { grid.set(a.g); return 'solved'; }
        if (b.st === 'solved') { grid.set(b.g); return 'solved'; }
        if (a.st === 'contradiction' && b.st === 'contradiction') return 'contradiction';
        if (a.st === 'contradiction') { grid.set(b.g); changed = true; }
        else if (b.st === 'contradiction') { grid.set(a.g); changed = true; }
        else {
          for (let i = 0; i < grid.length; i++) {
            if (grid[i] === UNKNOWN && a.g[i] !== UNKNOWN && a.g[i] === b.g[i]) { grid[i] = a.g[i]; changed = true; }
          }
        }
      }
      if (!changed) break;
      const st = this.propagate(grid);
      if (st !== 'stuck') return st;
      let unkAfter = 0;
      for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) unkAfter++;
      if (unkBefore - unkAfter < 4 && unkAfter > 100) break; // probing is not paying off
    }
    return 'stuck';
  }

  // Depth-first search. Returns a solved grid or null.
  search(grid, depth) {
    depth = depth || 0;
    const st = this.propagate(grid);
    if (st === 'solved') return grid;
    if (st === 'contradiction' || st === 'overbudget' || work > workLimit) return null;
    if (depth === 0) {
      const pr = this.probeAll(grid);
      if (pr === 'solved') return grid;
      if (pr === 'contradiction' || pr === 'overbudget' || work > workLimit) return null;
      const st2 = this.propagate(grid);
      if (st2 === 'solved') return grid;
      if (st2 === 'contradiction' || st2 === 'overbudget') return null;
      // Root probing is the only thing that cracks the big puzzles (it fixed
      // 4024 -> 37 unknowns on one fresh 66x61); when it leaves >1000
      // unknowns, the DFS below burns its budget with no progress (273 nodes,
      // 0 cells fixed on practice i007), so skip it and save the wall time.
      let unk = 0;
      for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) unk++;
      if (unk > 1000) return null;
    }
    // Full probing at the node (pbnsolve-style): with <1000 unknowns left,
    // probing every cell often cascades where probing one line cannot. The
    // changed-cell tracking keeps each trial cheap.
    {
      const pr = this.probeAll(grid);
      if (pr === 'solved') return grid;
      if (pr === 'contradiction' || pr === 'overbudget' || work > workLimit) return null;
      const st2 = this.propagate(grid);
      if (st2 === 'solved') return grid;
      if (st2 === 'contradiction' || st2 === 'overbudget') return null;
    }
    const bl = this.bestLine(grid);
    if (!bl) return null;
    if (bl.count === 0) return null;
    const bl2 = this.bestLine(grid);
    if (!bl2 || bl2.count === 0) return null;
    const { width: W, height: H } = this.p;
    if (bl2.count <= 2000) {
      // Branch over placements of the line, most likely first.
      const line = bl2.isRow
        ? grid.slice(bl2.idx * W, (bl2.idx + 1) * W)
        : Int8Array.from({ length: H }, (_, y) => grid[y * W + bl2.idx]);
      const clue = bl2.isRow ? this.p.rows[bl2.idx] : this.p.cols[bl2.idx];
      const placements = this.enumerate(line, clue, 2000);
      bump(placements.length);
      const scored = placements.map((pl, i) => {
        let s = 0;
        for (let c = 0; c < pl.length; c++) {
          const f = bl2.frac[c];
          s += pl[c] === FILLED ? Math.log(Math.max(f, 0.01)) : Math.log(Math.max(1 - f, 0.01));
        }
        return { pl, s, i };
      });
      scored.sort((a, b) => b.s - a.s || a.i - b.i);
      for (const { pl } of scored) {
        if (work > workLimit) return null;
        const g = grid.slice();
        if (bl2.isRow) for (let x = 0; x < W; x++) g[bl2.idx * W + x] = pl[x];
        else for (let y = 0; y < H; y++) g[y * W + bl2.idx] = pl[y];
        const r = this.search(g, depth + 1);
        if (r) return r;
      }
      return null;
    }
    // Fallback: branch on the single cell whose filled fraction is closest to 1/2.
    let cell = -1, bestDist = 2, bestFrac = 0.5;
    const cells = [];
    if (bl2.isRow) for (let x = 0; x < W; x++) if (grid[bl2.idx * W + x] === UNKNOWN) cells.push([bl2.idx * W + x, bl2.frac[x]]);
    else for (let y = 0; y < H; y++) if (grid[y * W + bl2.idx] === UNKNOWN) cells.push([y * W + bl2.idx, bl2.frac[y]]);
    for (const [c, f] of cells) {
      const d = Math.abs(f - 0.5);
      if (d < bestDist) { bestDist = d; cell = c; bestFrac = f; }
    }
    if (cell < 0) return null;
    for (const v of bestFrac >= 0.5 ? [FILLED, EMPTY] : [EMPTY, FILLED]) {
      if (work > workLimit) return null;
      const g = grid.slice();
      g[cell] = v;
      const r = this.search(g, depth + 1);
      if (r) return r;
    }
    return null;
  }

  solve(limit) {
    workLimit = limit;
    const grid = new Int8Array(this.W * this.H);
    const solved = this.search(grid);
    return solved || grid; // unsolved: partial grid, unknowns written as '.' by caller
  }
}

function gridText(puzzle, grid) {
  const rows = [];
  for (let y = 0; y < puzzle.height; y++) {
    let s = '';
    for (let x = 0; x < puzzle.width; x++) s += grid[y * puzzle.width + x] === FILLED ? '#' : '.';
    rows.push(s);
  }
  return rows.join('\n') + '\n';
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const ids = readdirSync(I).sort();
for (let n = 0; n < ids.length; n++) {
  const id = ids[n];
  const puzzle = readPuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
  // This puzzle may spend up to 2.5x the average of the work still left, so an
  // easy puzzle cannot starve the later (larger) ones, and unspent work rolls on.
  const limit = Math.min(
    TOTAL_WORK_BUDGET,
    work + Math.min(PER_PUZZLE_WORK_CAP, Math.floor((TOTAL_WORK_BUDGET - work) / (ids.length - n) * 2.5)),
  );
  const solver = new Solver(puzzle);
  const grid = solver.solve(limit);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), gridText(puzzle, grid));
}
