// Run: node test/fen-test.js — FEN validation cases.
const C = require('../js/core.js')();
const cases = [
  // [input, expect ok?, expected normalised FEN (optional)]
  ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', true, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'],
  ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR', true, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'],
  ['  r3k2r/8/8/8/8/8/8/4K3 b kq - 5 30 ', true, 'r3k2r/8/8/8/8/8/8/4K3 b kq - 5 30'],
  ['4k3/8/8/8/8/8/8/4K3 w KQkq - 0 1', true, '4k3/8/8/8/8/8/8/4K3 w - - 0 1'],
  ['rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3', true, 'rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3'],
  ['rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1', true, 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'],
  ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBN w KQkq - 0 1', false],
  ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP w KQkq - 0 1', false],
  ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQXBNR w KQkq - 0 1', false],
  ['8/8/8/8/8/8/8/K7 w - - 0 1', false],
  ['4k3/8/8/8/8/8/8/4K2P w - - 0 1', false],
  ['4k3/8/8/8/8/8/8/R3K3 w - - 0 1', true],
  ['4k3/8/8/8/8/8/8/4R1K1 w - - 0 1', false], // black in check, white to move
  ['4k3/8/8/8/8/8/8/4K3 x - - 0 1', false],
  ['4k3/8/8/8/8/8/8/4K3 w - - 0 0', false],
  ['', false],
];
let ok = true;
for (const [fen, expOk, expFen] of cases) {
  const r = C.validateFen(fen);
  const pass = r.ok === expOk && (!expFen || r.fen === expFen);
  ok = ok && pass;
  console.log(pass ? 'PASS' : 'FAIL', JSON.stringify(fen).padEnd(70), r.ok ? r.fen + (r.warnings.length ? '  ⚠ ' + r.warnings.join(' ') : '') : '✗ ' + r.error);
}
process.exit(ok ? 0 : 1);
