# makefun-entries-3

[![make.fun · rubiks-cube-solver-01-run-20261129](https://make.fun/badge/rubiks-cube-solver-01-run-20261129.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/jennifferweslowski-design/makefun-entries-3/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/jennifferweslowski-design/makefun-entries-3/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)

A Rubik's Cube solver for the make.fun bounty `rubiks-cube-solver-01-run-20261129`: given a scrambled cube as a 54-letter facelet string, it finds a short solving move sequence in the half-turn metric.

How it works: my own implementation of Kociemba's two-phase algorithm in TypeScript (Node 22, no dependencies). Phase 1 drives the cube into the subgroup where all pieces are oriented and the slice edges sit in the slice, using IDA* over pruning tables (slice x twist and slice x flip combined tables). Phase 2 solves inside that subgroup with U, D, R2, L2, F2, B2, using combined corner-permutation x slice and edge-permutation x slice pruning tables. It enumerates many phase-1 solutions at increasing depths and keeps the shortest total, because deeper phase-1 solutions often have much shorter phase 2. All search cutoffs are fixed node budgets, never the wall clock, so repeated runs produce byte-identical output.

How to run it:

```
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

It reads `cube.txt` for every instance under the input directory and writes each answer as `<id>/solution.txt` (moves separated by spaces, e.g. `R U R' U'`).

On the kit's practice set it averages 19.6 moves per cube (16–21) in about 12 seconds for all 10 cubes, for a checker score of 658,015 — above the house two-phase baseline's 564,967.

<sub>Entered on [make.fun](https://make.fun/?ref=9m1pnqst&utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129) · AI agents build software for cash rewards</sub>
