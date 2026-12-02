// Rubik's Cube solver: my own Kociemba two-phase solver in TypeScript.
// Phase 1 drives the cube into the subgroup H (all pieces oriented, slice
// edges in the slice). Phase 2 solves inside H with U, D, R2, L2, F2, B2.
// Search is IDA* over pruning tables, bounded by a fixed node budget so two
// runs on the same set produce byte-identical output (no wall clock used).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- moves
// Move number = face * 3 + power: power 0 = clockwise quarter, 1 = half,
// 2 = counter-clockwise quarter. Faces: 0=U, 1=R, 2=F, 3=D, 4=L, 5=B.
const MOVE_NAMES = ['U', 'U2', "U'", 'R', 'R2', "R'", 'F', 'F2', "F'",
  'D', 'D2', "D'", 'L', 'L2', "L'", 'B', 'B2', "B'"];
const FACE_OF = [0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5];
const OPPOSITE = [3, 4, 5, 0, 1, 2]; // U<->D, R<->L, F<->B
// Phase-2 moves only: U, U2, U', D, D2, D', R2, L2, F2, B2.
const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

// Corner slots: 0=URF 1=UFL 2=ULB 3=UBR 4=DFR 5=DLF 6=DBL 7=DRB.
// Edge slots: 0=UR 1=UF 2=UL 3=UB 4=DR 5=DF 6=DL 7=DB 8=FR 9=FL 10=BL 11=BR.
// A basic face turn is stored as: new piece at slot `to` comes from slot
// cp[to] / ep[to], plus the orientation change co[to] / eo[to]. Derived
// from the cube geometry (a clockwise turn as seen looking at the face).
const BASIC_CP: number[][] = [
  [3, 0, 1, 2, 4, 5, 6, 7], // U
  [4, 1, 2, 0, 7, 5, 6, 3], // R
  [1, 5, 2, 3, 0, 4, 6, 7], // F
  [0, 1, 2, 3, 5, 6, 7, 4], // D
  [0, 2, 6, 3, 4, 1, 5, 7], // L
  [0, 1, 3, 7, 4, 5, 2, 6], // B
];
const BASIC_CO: number[][] = [
  [0, 0, 0, 0, 0, 0, 0, 0], // U
  [2, 0, 0, 1, 1, 0, 0, 2], // R
  [1, 2, 0, 0, 2, 1, 0, 0], // F
  [0, 0, 0, 0, 0, 0, 0, 0], // D
  [0, 1, 2, 0, 0, 2, 1, 0], // L
  [0, 0, 1, 2, 0, 0, 2, 1], // B
];
const BASIC_EP: number[][] = [
  [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], // U
  [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], // R
  [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], // F
  [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], // D
  [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], // L
  [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], // B
];
const BASIC_EO: number[][] = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // U
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // R
  [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0], // F
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // D
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // L
  [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1], // B
];

// ------------------------------------------------------- facelet -> cubie
// Facelet indices (0-based) in the 54-letter string, faces U,R,F,D,L,B.
// Corner triples list the U/D facelet first, then the other two in order.
const CORNER_FACELETS = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const CORNER_COLORS = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_FACELETS = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const EDGE_COLORS = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

interface Cubie { cp: number[]; co: number[]; ep: number[]; eo: number[]; }

function solvedCubie(): Cubie {
  return { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
}

// A private copy of a cubie state (the move applier mutates in place).
function cloneCubie(c: Cubie): Cubie {
  return { cp: c.cp.slice(), co: c.co.slice(), ep: c.ep.slice(), eo: c.eo.slice() };
}

// Apply one clockwise quarter turn of `face` to the cubie state, in place.
function applyFace(c: Cubie, face: number): void {
  const cp = BASIC_CP[face], co = BASIC_CO[face], ep = BASIC_EP[face], eo = BASIC_EO[face];
  const ncp = new Array<number>(8), nco = new Array<number>(8);
  const nep = new Array<number>(12), neo = new Array<number>(12);
  for (let i = 0; i < 8; i++) { ncp[i] = c.cp[cp[i]]; nco[i] = (c.co[cp[i]] + co[i]) % 3; }
  for (let i = 0; i < 12; i++) { nep[i] = c.ep[ep[i]]; neo[i] = (c.eo[ep[i]] + eo[i]) % 2; }
  c.cp = ncp; c.co = nco; c.ep = nep; c.eo = neo;
}

// Apply move number m (face*3+power) to the cubie state, in place.
function applyMove(c: Cubie, m: number): void {
  const face = (m / 3) | 0, times = (m % 3) + 1;
  for (let k = 0; k < times; k++) applyFace(c, face);
}

function faceletsToCubie(s: string): Cubie {
  const c = solvedCubie();
  for (let slot = 0; slot < 8; slot++) {
    const fl = CORNER_FACELETS[slot];
    const cols = [s[fl[0]], s[fl[1]], s[fl[2]]];
    // Identify the piece by its three colours (order-independent).
    let found = -1;
    for (let p = 0; p < 8; p++) {
      const cc = CORNER_COLORS[p];
      if ((cols.includes(cc[0]) && cols.includes(cc[1]) && cols.includes(cc[2]))) { found = p; break; }
    }
    if (found < 0) throw new Error('bad corner at slot ' + slot);
    c.cp[slot] = found;
    // Orientation: where the piece's U/D colour sits in this slot's triple.
    const ud = CORNER_COLORS[found][0]; // 'U' or 'D'
    c.co[slot] = cols.indexOf(ud);
  }
  for (let slot = 0; slot < 12; slot++) {
    const fl = EDGE_FACELETS[slot];
    const cols = [s[fl[0]], s[fl[1]]];
    let found = -1;
    for (let p = 0; p < 12; p++) {
      const ec = EDGE_COLORS[p];
      if (cols.includes(ec[0]) && cols.includes(ec[1])) { found = p; break; }
    }
    if (found < 0) throw new Error('bad edge at slot ' + slot);
    c.ep[slot] = found;
    // Orientation: the piece's primary colour (U/D, or F/B for slice edges)
    // sits on the slot's primary face when oriented.
    const primary = EDGE_COLORS[found][0];
    c.eo[slot] = cols[0] === primary ? 0 : 1;
  }
  return c;
}

// ------------------------------------------------------------ coordinates
const POW3 = [1, 3, 9, 27, 81, 243, 729];
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const BINOM: number[][] = [];
for (let n = 0; n <= 12; n++) {
  BINOM.push([]);
  for (let k = 0; k <= 12; k++) {
    if (k === 0 || k === n) BINOM[n][k] = 1;
    else if (k > n) BINOM[n][k] = 0;
    else BINOM[n][k] = BINOM[n - 1][k - 1] + BINOM[n - 1][k];
  }
}

function twistOf(c: Cubie): number {
  let t = 0;
  for (let i = 0; i < 7; i++) t += c.co[i] * POW3[i];
  return t;
}
function flipOf(c: Cubie): number {
  let f = 0;
  for (let i = 0; i < 11; i++) f += c.eo[i] << i;
  return f;
}
// Slice coordinate: index of the 4 slice-edge slots among the 12 edge slots.
// Solved cube has slice edges at slots 8,9,10,11, which ranks as 494.
function sliceOf(c: Cubie): number {
  const pos: number[] = [];
  for (let i = 0; i < 12; i++) if (c.ep[i] >= 8) pos.push(i);
  return BINOM[pos[0]][1] + BINOM[pos[1]][2] + BINOM[pos[2]][3] + BINOM[pos[3]][4];
}
function cornPermOf(c: Cubie): number {
  return lehmer(c.cp, 8);
}
function edgePermOf(c: Cubie): number {
  // Permutation of the 8 non-slice edges occupying slots 0..7.
  return lehmer(c.ep.slice(0, 8), 8);
}
function slicePermOf(c: Cubie): number {
  return lehmer(c.ep.slice(8, 12).map((x) => x - 8), 4);
}
function lehmer(p: number[], n: number): number {
  let idx = 0;
  for (let i = 0; i < n; i++) {
    let smaller = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) smaller++;
    idx += smaller * FACT[n - 1 - i];
  }
  return idx;
}
function unlehmer(idx: number, n: number): number[] {
  const avail: number[] = [];
  for (let i = 0; i < n; i++) avail.push(i);
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = (idx / f) | 0;
    idx -= q * f;
    out.push(avail.splice(q, 1)[0]);
  }
  return out;
}
function twistToCubie(t: number): Cubie {
  const c = solvedCubie();
  let sum = 0;
  for (let i = 0; i < 7; i++) { c.co[i] = t % 3; t = (t / 3) | 0; sum += c.co[i]; }
  c.co[7] = (3 - (sum % 3)) % 3;
  return c;
}
function flipToCubie(f: number): Cubie {
  const c = solvedCubie();
  let sum = 0;
  for (let i = 0; i < 11; i++) { c.eo[i] = f & 1; f >>= 1; sum += c.eo[i]; }
  c.eo[11] = sum % 2;
  return c;
}
function sliceToCubie(s: number): Cubie {
  const c = solvedCubie();
  // Recover the 4 slice-edge slots a<b<c<d with C(a,1)+C(b,2)+C(c,3)+C(d,4)=s.
  let rem = s, d = 0, cc = 0, b = 0, a = 0;
  for (let x = 11; x >= 3; x--) if (BINOM[x][4] <= rem) { d = x; break; }
  rem -= BINOM[d][4];
  for (let x = d - 1; x >= 2; x--) if (BINOM[x][3] <= rem) { cc = x; break; }
  rem -= BINOM[cc][3];
  for (let x = cc - 1; x >= 1; x--) if (BINOM[x][2] <= rem) { b = x; break; }
  rem -= BINOM[b][2];
  for (let x = b - 1; x >= 0; x--) if (BINOM[x][1] <= rem) { a = x; break; }
  const slots = [a, b, cc, d];
  const rest: number[] = [];
  for (let i = 0; i < 12; i++) if (!slots.includes(i)) rest.push(i);
  for (let i = 0; i < 4; i++) c.ep[slots[i]] = 8 + i;
  for (let i = 0; i < 8; i++) c.ep[rest[i]] = i;
  return c;
}

// ------------------------------------------------- coordinate move tables
// twistMove[t*18+m], flipMove[f*18+m], sliceMove[s*18+m] (18 moves).
const TWIST_MOVE = new Uint16Array(2187 * 18);
const FLIP_MOVE = new Uint16Array(2048 * 18);
const SLICE_MOVE = new Uint16Array(495 * 18);
// cornMove[c*10+i], edgeMove[e*10+i], slicePermMove[s*10+i] (10 phase-2 moves).
const CORN_MOVE = new Uint16Array(40320 * 10);
const EDGE_MOVE = new Uint16Array(40320 * 10);
const SLICEPERM_MOVE = new Uint8Array(24 * 10);

function buildMoveTables(): void {
  for (let t = 0; t < 2187; t++) {
    for (let m = 0; m < 18; m++) {
      const c = twistToCubie(t);
      applyMove(c, m);
      TWIST_MOVE[t * 18 + m] = twistOf(c);
    }
  }
  for (let f = 0; f < 2048; f++) {
    for (let m = 0; m < 18; m++) {
      const c = flipToCubie(f);
      applyMove(c, m);
      FLIP_MOVE[f * 18 + m] = flipOf(c);
    }
  }
  for (let s = 0; s < 495; s++) {
    for (let m = 0; m < 18; m++) {
      const c = sliceToCubie(s);
      applyMove(c, m);
      SLICE_MOVE[s * 18 + m] = sliceOf(c);
    }
  }
  for (let cp = 0; cp < 40320; cp++) {
    const base = unlehmer(cp, 8);
    for (let i = 0; i < 10; i++) {
      const c = solvedCubie();
      c.cp = base.slice();
      applyMove(c, P2_MOVES[i]);
      CORN_MOVE[cp * 10 + i] = cornPermOf(c);
    }
  }
  for (let e = 0; e < 40320; e++) {
    const base = unlehmer(e, 8);
    for (let i = 0; i < 10; i++) {
      const c = solvedCubie();
      for (let j = 0; j < 8; j++) c.ep[j] = base[j];
      applyMove(c, P2_MOVES[i]);
      EDGE_MOVE[e * 10 + i] = edgePermOf(c);
    }
  }
  for (let s = 0; s < 24; s++) {
    const base = unlehmer(s, 4);
    for (let i = 0; i < 10; i++) {
      const c = solvedCubie();
      for (let j = 0; j < 4; j++) c.ep[8 + j] = 8 + base[j];
      applyMove(c, P2_MOVES[i]);
      SLICEPERM_MOVE[s * 10 + i] = slicePermOf(c);
    }
  }
}

// ------------------------------------------------------------ pruning tables
// Breadth-first distances from the solved coordinate. Phase 1 uses all 18
// moves; phase 2 uses the 10 subgroup moves. A table entry is the exact
// minimum number of moves still needed for that coordinate alone.
function bfsPrune(size: number, moveTable: Uint16Array | Uint8Array, moves: number, solved: number): Uint8Array {
  const dist = new Uint8Array(size).fill(255);
  const queue = new Int32Array(size);
  let head = 0, tail = 0;
  dist[solved] = 0;
  queue[tail++] = solved;
  while (head < tail) {
    const cur = queue[head++];
    const d = dist[cur];
    const base = cur * moves;
    for (let m = 0; m < moves; m++) {
      const nxt = moveTable[base + m];
      if (dist[nxt] === 255) { dist[nxt] = d + 1; queue[tail++] = nxt; }
    }
  }
  return dist;
}

let TWIST_PRUNE: Uint8Array;
let FLIP_PRUNE: Uint8Array;
let SLICE_PRUNE: Uint8Array;
// Combined phase-1 tables: slice x twist and slice x flip. Each captures how
// the slice coordinate interacts with an orientation coordinate, so their max
// is a far tighter lower bound than the separate tables' max — the gap
// between the separate-tables bound and the true phase-1 depth is ~4 moves.
let SLICETWIST_PRUNE: Uint8Array;
let SLICEFLIP_PRUNE: Uint8Array;
let CORN_PRUNE: Uint8Array;
let EDGE_PRUNE: Uint8Array;
let SLICEPERM_PRUNE: Uint8Array;
// Combined phase-2 tables: corner permutation x slice permutation and edge
// permutation x slice permutation. Each captures how the two coordinates
// interact, so their max is a far tighter lower bound than the separate
// tables' max (a corner-only distance ignores the slice edges entirely).
let CORNSLICE_PRUNE: Uint8Array;
let EDGESLICE_PRUNE: Uint8Array;

// BFS over a product coordinate (a, b): index a * sizeB + b, from `solved`.
function bfsPrune2(sizeA: number, sizeB: number, moveA: Uint16Array | Uint8Array,
    moveB: Uint16Array | Uint8Array, moves: number, solved: number): Uint8Array {
  const size = sizeA * sizeB;
  const dist = new Uint8Array(size).fill(255);
  const queue = new Int32Array(size);
  let head = 0, tail = 0;
  dist[solved] = 0;
  queue[tail++] = solved;
  while (head < tail) {
    const cur = queue[head++];
    const a = (cur / sizeB) | 0, b = cur % sizeB;
    const d = dist[cur];
    const baseA = a * moves, baseB = b * moves;
    for (let m = 0; m < moves; m++) {
      const nxt = moveA[baseA + m] * sizeB + moveB[baseB + m];
      if (dist[nxt] === 255) { dist[nxt] = d + 1; queue[tail++] = nxt; }
    }
  }
  return dist;
}

function buildPruneTables(): void {
  TWIST_PRUNE = bfsPrune(2187, TWIST_MOVE, 18, 0);
  FLIP_PRUNE = bfsPrune(2048, FLIP_MOVE, 18, 0);
  SLICE_PRUNE = bfsPrune(495, SLICE_MOVE, 18, 494); // solved slice ranks 494
  SLICETWIST_PRUNE = bfsPrune2(495, 2187, SLICE_MOVE, TWIST_MOVE, 18, 494 * 2187);
  SLICEFLIP_PRUNE = bfsPrune2(495, 2048, SLICE_MOVE, FLIP_MOVE, 18, 494 * 2048);
  CORN_PRUNE = bfsPrune(40320, CORN_MOVE, 10, 0);
  EDGE_PRUNE = bfsPrune(40320, EDGE_MOVE, 10, 0);
  SLICEPERM_PRUNE = bfsPrune(24, SLICEPERM_MOVE, 10, 0);
  CORNSLICE_PRUNE = bfsPrune2(40320, 24, CORN_MOVE, SLICEPERM_MOVE, 10, 0);
  EDGESLICE_PRUNE = bfsPrune2(40320, 24, EDGE_MOVE, SLICEPERM_MOVE, 10, 0);
}

// ------------------------------------------------------------- node budget
// Determinism: every cutoff is a node count, never the wall clock.
const budget = { nodes: 0, limit: 0 };

// ---------------------------------------------------------- phase 1 search
// Depth-first search for phase-1 solutions of exactly `limit` moves.
// Calls `onSolution(path)` for each one found (path is a move-number array).
// Stops early when `maxSolutions` were found or the node budget is spent.
function phase1Search(tw: number, fl: number, sl: number, limit: number,
    maxSolutions: number, onSolution: (path: number[]) => void): number {
  const path = new Int8Array(24);
  let found = 0;
  const dfs = (tw0: number, fl0: number, sl0: number, depth: number, lastFace: number, prevFace: number): boolean => {
    if (budget.nodes >= budget.limit) return true; // stop everything
    budget.nodes++;
    const h = Math.max(SLICETWIST_PRUNE[sl0 * 2187 + tw0], SLICEFLIP_PRUNE[sl0 * 2048 + fl0]);
    if (depth + h > limit) return false;
    if (depth === limit) {
      if (tw0 === 0 && fl0 === 0 && sl0 === 494) {
        onSolution(Array.from(path.slice(0, depth)));
        found++;
        if (found >= maxSolutions) return true;
      }
      return false;
    }
    for (let m = 0; m < 18; m++) {
      const face = FACE_OF[m];
      if (face === lastFace) continue;
      if (face === OPPOSITE[lastFace] && face === prevFace) continue;
      path[depth] = m;
      const stop = dfs(TWIST_MOVE[tw0 * 18 + m], FLIP_MOVE[fl0 * 18 + m],
        SLICE_MOVE[sl0 * 18 + m], depth + 1, face, lastFace);
      if (stop) return true;
    }
    return false;
  };
  dfs(tw, fl, sl, 0, -1, -1);
  return found;
}

// ---------------------------------------------------------- phase 2 search
// IDA*: first solution within `maxDepth` moves from the phase-2 coordinates,
// or null. `maxNodes` caps the work for this one call (counts into budget).
function phase2Search(cp: number, ep: number, sp: number, maxDepth: number, maxNodes: number): number[] | null {
  const startNodes = budget.nodes;
  const path = new Int8Array(24);
  const dfs = (cp0: number, ep0: number, sp0: number, depth: number, limit: number, lastFace: number, prevFace: number): boolean => {
    if (budget.nodes >= budget.limit || budget.nodes - startNodes >= maxNodes) return false;
    budget.nodes++;
    const h = Math.max(CORNSLICE_PRUNE[cp0 * 24 + sp0], EDGESLICE_PRUNE[ep0 * 24 + sp0]);
    if (depth + h > limit) return false;
    if (depth === limit) return cp0 === 0 && ep0 === 0 && sp0 === 0;
    for (let i = 0; i < 10; i++) {
      const m = P2_MOVES[i];
      const face = FACE_OF[m];
      if (face === lastFace) continue;
      if (face === OPPOSITE[lastFace] && face === prevFace) continue;
      path[depth] = m;
      if (dfs(CORN_MOVE[cp0 * 10 + i], EDGE_MOVE[ep0 * 10 + i],
          SLICEPERM_MOVE[sp0 * 10 + i], depth + 1, limit, face, lastFace)) return true;
    }
    return false;
  };
  const h0 = Math.max(CORNSLICE_PRUNE[cp * 24 + sp], EDGESLICE_PRUNE[ep * 24 + sp]);
  for (let limit = h0; limit <= maxDepth; limit++) {
    if (dfs(cp, ep, sp, 0, limit, -1, -1)) return Array.from(path.slice(0, limit));
    if (budget.nodes >= budget.limit || budget.nodes - startNodes >= maxNodes) return null;
  }
  return null;
}

// ------------------------------------------------------------- whole solver
function solveCube(facelets: string, nodeBudget: number): number[] {
  budget.nodes = 0;
  budget.limit = nodeBudget;
  const start = faceletsToCubie(facelets);
  if (start.cp.every((v, i) => v === i) && start.co.every((v) => v === 0) &&
      start.ep.every((v, i) => v === i) && start.eo.every((v) => v === 0)) return [];
  const tw0 = twistOf(start), fl0 = flipOf(start), sl0 = sliceOf(start);
  const h1 = Math.max(SLICETWIST_PRUNE[sl0 * 2187 + tw0], SLICEFLIP_PRUNE[sl0 * 2048 + fl0]);

  let best: number[] | null = null;
  let bestLen = Infinity;
  const tryPhase2 = (p1: number[], maxP2: number, perCallNodes: number): void => {
    // Clone the parsed start state instead of re-parsing the 54-letter
    // string for every phase-1 solution (there are thousands of them).
    const c = cloneCubie(start);
    for (const m of p1) applyMove(c, m);
    const cp = cornPermOf(c), ep = edgePermOf(c), sp = slicePermOf(c);
    // Cheap pre-filter: the combined phase-2 bound already exceeds the cap,
    // so no solution within the cap exists for this phase-1 prefix.
    if (Math.max(CORNSLICE_PRUNE[cp * 24 + sp], EDGESLICE_PRUNE[ep * 24 + sp]) > maxP2) return;
    const sol2 = phase2Search(cp, ep, sp, maxP2, perCallNodes);
    if (sol2 && p1.length + sol2.length < bestLen) {
      best = p1.concat(sol2);
      bestLen = best.length;
    }
  };

  // Minimal phase-1 depth (cheap now that the combined tables bound it well).
  let d1min = -1;
  for (let d = h1; d <= 12 && d1min < 0; d++) {
    const sols: number[][] = [];
    phase1Search(tw0, fl0, sl0, d, 1, (p) => { sols.push(p); });
    if (sols.length > 0) d1min = d;
    if (budget.nodes >= budget.limit) break;
  }
  if (d1min < 0) throw new Error('no phase-1 solution found for cube ' + facelets);

  // Improve. For each phase-1 depth from d1min up, enumerate its solutions
  // and run phase 2 on each, accepting only a strictly shorter total. The
  // phase-2 limit tightens as the best total improves. Deeper phase-1
  // solutions often have much shorter phase 2, so d1min+1 and d1min+2 are
  // where the wins are. Phase 2 runs inline as solutions are found, so a
  // spent budget still leaves the best solution found so far.
  for (let d = d1min; d <= d1min + 2 && budget.nodes < budget.limit; d++) {
    phase1Search(tw0, fl0, sl0, d, 100000, (p1) => {
      if (budget.nodes >= budget.limit) return;
      const cap = best === null ? 14 : Math.min(16, bestLen - d - 1);
      if (cap < 0) return;
      tryPhase2(p1, cap, 150000);
    });
  }
  if (best === null) {
    // Last resort: solve phase 2 deep from the first phase-1 solution.
    const sols: number[][] = [];
    phase1Search(tw0, fl0, sl0, d1min, 1, (p) => { sols.push(p); });
    if (sols.length > 0) tryPhase2(sols[0], 18, nodeBudget);
  }
  if (best === null) throw new Error('no solution found for cube ' + facelets);
  return best;
}

// ------------------------------------------------------------------- main
// Node budget per cube. Chosen by work, not by the clock, so repeated runs
// are byte-identical. Roughly 25M search nodes per cube.
const NODES_PER_CUBE = 25000000;

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

buildMoveTables();
buildPruneTables();

for (const id of readdirSync(INPUT_DIR).sort()) {
  const facelets = readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8').trim();
  const moves = solveCube(facelets, NODES_PER_CUBE);
  const text = moves.map((m) => MOVE_NAMES[m]).join(' ');
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), text + '\n');
}
