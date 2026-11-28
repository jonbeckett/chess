// Run: node test/perft.js  — validates move generation against known perft counts.
const C = require('../js/core.js')();

function perft(pos, depth) {
  if (depth === 0) return 1;
  const us = pos.turn, list = pos.gen([], false);
  let n = 0;
  for (const m of list) {
    const lo = pos.lo, hi = pos.hi;
    pos.make(m);
    if (!pos.attacked(pos.kings[us >> 3], us ^ 8)) {
      if (depth <= 2) { // hash consistency check near the leaves
        const a = pos.lo, b = pos.hi; pos.computeHash();
        if (a !== pos.lo || b !== pos.hi) throw new Error('hash mismatch after ' + pos.uci(m) + ' in ' + pos.fen());
      }
      n += perft(pos, depth - 1);
    }
    pos.unmake();
    if (pos.lo !== lo || pos.hi !== hi) throw new Error('unmake hash mismatch');
  }
  return n;
}

const cases = [
  [C.START_FEN, 4, 197281],
  ['r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1', 3, 97862],
  ['8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1', 5, 674624],
  ['r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1', 4, 422333],
  ['rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8', 3, 62379],
];
let ok = true;
for (const [fen, d, expected] of cases) {
  const pos = new C.Position(fen);
  const t = Date.now();
  const got = perft(pos, d);
  const pass = got === expected;
  ok = ok && pass;
  console.log(`${pass ? 'PASS' : 'FAIL'} depth ${d}: ${got} (expected ${expected}) ${Date.now() - t}ms  ${fen}`);
}
// SAN sanity
const p = new C.Position('r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1');
console.log(p.legalMoves().map(m => p.san(m)).sort().join(' '));
process.exit(ok ? 0 : 1);
