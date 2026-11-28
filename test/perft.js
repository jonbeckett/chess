/**
 * @file Move-generator correctness check (perft).
 *
 * Run: `node test/perft.js`
 *
 * Perft counts every legal move sequence to a fixed depth and compares the
 * total with published values. Any bug in move generation, make/unmake,
 * castling, en passant or promotion shows up as a wrong count. The
 * positions come from the Chess Programming Wiki's perft results page and
 * cover those special cases.
 *
 * Along the way it also checks that the incremental Zobrist hash matches a
 * full recompute, and that unmake restores the hash exactly.
 */
const C = require('../js/core.js')();

/** Count the leaf nodes `depth` plies below `pos`. */
function perft(pos, depth) {
  if (depth === 0) return 1;
  let nodes = 0;
  for (const m of pos.gen([], false)) {
    const lo = pos.lo, hi = pos.hi;
    pos.make(m);
    if (!pos.movedIntoCheck()) {
      if (depth <= 2) checkHash(pos, m);  // near the leaves, where most positions are
      nodes += perft(pos, depth - 1);
    }
    pos.unmake();
    if (pos.lo !== lo || pos.hi !== hi) throw new Error('unmake did not restore the hash');
  }
  return nodes;
}

/** The incrementally updated hash must match one computed from scratch. */
function checkHash(pos, lastMove) {
  const lo = pos.lo, hi = pos.hi;
  pos.computeHash();
  if (lo !== pos.lo || hi !== pos.hi) {
    throw new Error(`hash mismatch after ${pos.uci(lastMove)} in ${pos.fen()}`);
  }
}

// [FEN, depth, expected leaf count]
const CASES = [
  [C.START_FEN, 4, 197281],
  ['r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1', 3, 97862],  // "Kiwipete"
  ['8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1', 5, 674624],                           // en passant edge cases
  ['r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1', 4, 422333],     // promotions, castling
  ['rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8', 3, 62379],
];

let allPassed = true;
for (const [fen, depth, expected] of CASES) {
  const start = Date.now();
  const got = perft(new C.Position(fen), depth);
  const pass = got === expected;
  allPassed = allPassed && pass;
  console.log(`${pass ? 'PASS' : 'FAIL'} depth ${depth}: ${got} (expected ${expected}) ${Date.now() - start}ms  ${fen}`);
}

// SAN output, to check by eye: Kiwipete has every kind of move.
const kiwipete = new C.Position(CASES[1][0]);
console.log(kiwipete.legalMoves().map(m => kiwipete.san(m)).sort().join(' '));

process.exit(allPassed ? 0 : 1);
