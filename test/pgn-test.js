/**
 * @file PGN import/export cases for js/pgn.js.
 *
 * Run: `node test/pgn-test.js`
 */
const C = require('../js/core.js')();
const P = require('../js/pgn.js')(C);

let allPassed = true;
function check(name, pass, detail = '') {
  allPassed = allPassed && pass;
  console.log(pass ? 'PASS' : 'FAIL', name.padEnd(52), detail);
}

/** Replay UCI moves from a FEN and return the final FEN. */
function finalFen(startFen, ucis) {
  const pos = new C.Position(startFen);
  for (const u of ucis) pos.make(pos.moveFromUci(u));
  return pos.fen();
}

// ---- Reading: [name, pgn, expected UCI moves (or null = must fail), extra check] ----
const READ_CASES = [
  ['Bare move list', '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6', ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1b5', 'a7a6']],
  ['Numbers glued to moves', '1.e4 e5 2.Nf3', ['e2e4', 'e7e5', 'g1f3']],
  ['Headers, comments, variation, NAG, result',
    '[Event "Test"]\n[White "A \\"quoted\\" name"]\n\n1. e4 {best by test} e5 (1... c5 2. Nf3 (2. c3)) 2. Nf3 $1 Nc6!? ; note\n3. Bb5 1-0',
    ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1b5'],
    r => r.headers.White === 'A "quoted" name' && r.result === '1-0'],
  ['Castling written with zeros and with Os',
    '1. e4 e5 2. Nf3 Nc6 3. Bc4 Nf6 4. 0-0 Bc5 5. d3 O-O 6. Bg5 h6',
    ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1c4', 'g8f6', 'e1g1', 'f8c5', 'd2d3', 'e8g8', 'c1g5', 'h7h6']],
  ['Check and mate marks', '1. f3 e5 2. g4 Qh4#', ['f2f3', 'e7e5', 'g2g4', 'd8h4']],
  ['Missing capture x, extra disambiguation', '1. e4 d5 2. ed5 Qd5 3. Nb1c3', ['e2e4', 'd7d5', 'e4d5', 'd8d5', 'b1c3']],
  ['Promotion without "="', '[FEN "8/4P1k1/8/8/8/8/6K1/8 w - - 0 1"]\n\n1. e8Q', ['e7e8q']],
  ['Promotion with no piece (queen assumed)', '[FEN "8/4P1k1/8/8/8/8/6K1/8 w - - 0 1"]\n\n1. e8', ['e7e8q'],
    r => r.warnings.some(w => /queen was assumed/.test(w))],
  ['FEN tag, Black to move first', '[SetUp "1"]\n[FEN "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"]\n\n1... c5 2. Nf3 *',
    ['c7c5', 'g1f3'], r => r.result === '*'],
  ['Only the first of two games', '[Event "1"]\n\n1. d4 1-0\n\n[Event "2"]\n\n1. e4 0-1', ['d2d4'],
    r => r.warnings.length === 1],
  ['Draw written as ½-½', '1. e4 e5 ½-½', ['e2e4', 'e7e5'], r => r.result === '1/2-1/2'],
  ['Illegal move is reported with its number', '1. e4 e5 2. Ke3', null, r => /^2\. Ke3/.test(r.error)],
  ['Ambiguous move is reported', '[FEN "4k3/8/8/8/8/8/4K3/R6R w - - 0 1"]\n\n1. Rd1', null, r => /ambiguous/.test(r.error)],
  ['Gibberish', 'hello world', null],
  ['Empty', '   ', null],
];

for (const [name, pgn, expected, extra] of READ_CASES) {
  const r = P.readPgn(pgn);
  let pass = expected ? (r.ok && JSON.stringify(r.moves) === JSON.stringify(expected)) : !r.ok;
  if (pass && extra) pass = !!extra(r);
  check(name, pass, r.ok ? r.moves.join(' ') + (r.warnings.length ? '  ⚠ ' + r.warnings.join(' ') : '') : '✗ ' + r.error);
}

// ---- Writing, and reading back what we wrote ----
{
  const sans = ['e4', 'e5', 'Bc4', 'Nc6', 'Qh5', 'Nf6', 'Qxf7#'];
  const text = P.writePgn({ headers: { Event: 'Casual game', White: 'You' }, startFen: C.START_FEN, sans, result: '1-0' });
  check('Export has the seven-tag roster', /^\[Event "Casual game"\]\n\[Site "\?"\]\n\[Date "\?"\]\n\[Round "\?"\]\n\[White "You"\]\n\[Black "\?"\]\n\[Result "1-0"\]/.test(text));
  check('Export movetext', text.endsWith('\n\n1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Qxf7# 1-0\n'), JSON.stringify(text.split('\n\n')[1]));
  const back = P.readPgn(text);
  check('Round trip', back.ok && back.result === '1-0' && back.moves.join(' ') === 'e2e4 e7e5 f1c4 b8c6 d1h5 g8f6 h5f7');
}
{
  const fen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
  const text = P.writePgn({ startFen: fen, sans: ['c5', 'Nf3'], result: '½-½' });
  check('Export from a FEN, Black first, draw', text.includes('[SetUp "1"]\n[FEN "' + fen + '"]') &&
        text.includes('1... c5 2. Nf3 1/2-1/2'), JSON.stringify(text.split('\n\n')[1]));
  const back = P.readPgn(text);
  check('Round trip from a FEN', back.ok && back.startFen === fen && finalFen(back.startFen, back.moves) === finalFen(fen, ['c7c5', 'g1f3']));
}
{
  // A long game wraps at 80 columns and still reads back.
  const pos = new C.Position(), sans = [];
  for (let i = 0; i < 60; i++) {
    const legal = pos.legalMoves();
    if (!legal.length || pos.status(legal).over) break;
    const m = legal[(i * 7) % legal.length];
    sans.push(pos.san(m, legal));
    pos.make(m);
  }
  const text = P.writePgn({ startFen: C.START_FEN, sans });
  const moveLines = text.split('\n\n')[1].trim().split('\n');
  check('Long game wraps at 80 columns', moveLines.length > 1 && moveLines.every(l => l.length <= 80), moveLines.length + ' lines');
  const back = P.readPgn(text);
  check('Long game round trip', back.ok && finalFen(C.START_FEN, back.moves) === pos.fen() && back.result === '*');
}
{
  // Engine evaluations and NAGs: written after their moves, read back.
  const text = P.writePgn({ startFen: C.START_FEN, sans: ['e4', 'e5', 'Qh5', 'Ke7'],
                            notes: [{ eval: '0.3' }, { eval: '0.25' }, { nag: 6, eval: '-0.1' }, { nag: 4, eval: '#2' }] });
  check('Export notes', text.includes('1. e4 {[%eval 0.3]} 1... e5 {[%eval 0.25]} 2. Qh5 $6 {[%eval -0.1]} 2... Ke7 $4'),
        JSON.stringify(text.split('\n\n')[1]));
  const back = P.readPgn(text);
  check('Notes round trip', back.ok && back.moves.length === 4 && back.evals.join(',') === '0.3,0.25,-0.1,#2',
        back.ok ? back.evals.join(',') : back.error);
  const lichess = P.readPgn('1. e4 { [%eval 0.18] [%clk 0:03:00] } 1... c5 { [%eval +0.25] } (1... e5 { [%eval 9.9] }) 2. Nf3');
  check('Lichess-style eval comments', lichess.ok && lichess.evals[0] === '0.18' && lichess.evals[1] === '0.25' &&
        lichess.evals[2] === undefined && lichess.moves.length === 3, lichess.ok ? JSON.stringify(lichess.evals) : lichess.error);
}
check('pgnDate',P.pgnDate(new Date(2026, 0, 5)) === '2026.01.05');

process.exit(allPassed ? 0 : 1);
