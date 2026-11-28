/**
 * @file FEN validation cases for `validateFen` in core.js.
 *
 * Run: `node test/fen-test.js`
 */
const C = require('../js/core.js')();

// [input, should it be accepted?, expected normalised FEN (optional)]
const CASES = [
  // Accepted
  ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', true, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'],
  ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR', true, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'],  // fields default
  ['  r3k2r/8/8/8/8/8/8/4K3 b kq - 5 30 ', true, 'r3k2r/8/8/8/8/8/8/4K3 b kq - 5 30'],                                    // whitespace
  ['4k3/8/8/8/8/8/8/4K3 w KQkq - 0 1', true, '4k3/8/8/8/8/8/8/4K3 w - - 0 1'],                                          // castling trimmed
  ['rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3', true, 'rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3'],  // e.p. kept
  ['rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1', true, 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'],      // e.p. with no capturer dropped
  ['4k3/8/8/8/8/8/8/R3K3 w - - 0 1', true],
  // Rejected
  ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBN w KQkq - 0 1', false],   // a rank with 7 squares
  ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP w KQkq - 0 1', false],           // 7 ranks
  ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQXBNR w KQkq - 0 1', false],  // bad piece letter
  ['8/8/8/8/8/8/8/K7 w - - 0 1', false],                                // no black king
  ['4k3/8/8/8/8/8/8/4K2P w - - 0 1', false],                            // pawn on the back rank
  ['4k3/8/8/8/8/8/8/4R1K1 w - - 0 1', false],                           // Black in check with White to move
  ['4k3/8/8/8/8/8/8/4K3 x - - 0 1', false],                             // bad side to move
  ['4k3/8/8/8/8/8/8/4K3 w - - 0 0', false],                             // move number 0
  ['', false],
];

let allPassed = true;
for (const [fen, shouldAccept, expectedFen] of CASES) {
  const r = C.validateFen(fen);
  const pass = r.ok === shouldAccept && (!expectedFen || r.fen === expectedFen);
  allPassed = allPassed && pass;
  const detail = r.ok
    ? r.fen + (r.warnings.length ? '  ⚠ ' + r.warnings.join(' ') : '')
    : '✗ ' + r.error;
  console.log(pass ? 'PASS' : 'FAIL', JSON.stringify(fen).padEnd(70), detail);
}
process.exit(allPassed ? 0 : 1);
