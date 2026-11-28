/**
 * @file Engine smoke test: tactics, speed and the 'line' stream.
 *
 * Run: `node test/engine-test.js`
 *
 * Loads core.js + engine.js into a VM sandbox that stands in for the Web
 * Worker: `postMessage` is captured and `onmessage` is called directly.
 * The results print for reading; only positions with a single known best
 * move are marked PASS / FAIL.
 */
const fs = require('fs'), vm = require('vm'), path = require('path');

// ---- Load the worker code into a sandbox ----
const read = file => fs.readFileSync(path.join(__dirname, '..', 'js', file), 'utf8');
// Drop the Node `module.exports` lines; inside the "worker" there is no module.
const stripExports = src => src.replace(/if \(typeof module[^\n]*\n/g, '');
const workerSrc = stripExports(read('core.js')) + '\n' + stripExports(read('engine.js')) + '\nEngineMain();';

const messages = [];
const sandbox = { postMessage: m => messages.push(m), Date, Math, console };
vm.createContext(sandbox);
vm.runInContext(workerSrc, sandbox);

/** Run one search and return every message it posted. */
function search(fen, opts) {
  messages.length = 0;
  sandbox.onmessage({ data: { cmd: 'go', id: 1, fen, moves: [], opts } });
  return messages.slice();
}

// ---- 'line' stream: how many lines each level produces ----
{
  const fen = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';
  const levels = [
    ['L3', { depth: 3, noise: 50, time: 800 }],
    ['L5', { depth: 6, time: 1500 }],
    ['L6', { time: 2500 }],
    ['L8', { time: 10000 }],
  ];
  for (const [name, opts] of levels) {
    const out = search(fen, { ...opts, lines: true });
    const lines = out.filter(m => m.type === 'line');
    const avgLen = (lines.reduce((sum, l) => sum + l.moves.length, 0) / lines.length).toFixed(1);
    const depth = out.filter(m => m.type === 'info').pop().depth;
    const examples = lines.slice(-3).map(l => l.moves.join(' ')).join(' | ');
    console.log(name, 'lines', lines.length, 'avg len', avgLen, 'depth', depth, 'e.g.', examples);
  }
}

// ---- Tactics and speed ----
// [name, FEN, expected best move in UCI, or null to just report]
const POSITIONS = [
  ['Start position', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', null],
  ['Mate in 1 (Qxf7#)', 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4', 'h5f7'],
  ['Mate in 2 (back rank)', '6k1/5ppp/8/8/8/8/1Q3PPP/1R4K1 w - - 0 1', null],
  ['Win queen with fork (Nc7+)', 'r3k2r/ppp2ppp/2n5/1N1q4/8/8/PPP2PPP/R2QK2R w KQkq - 0 1', 'b5c7'],
  ['Black to move, take hanging rook', '4k3/8/8/8/8/8/3r4/R3K3 b - - 0 1', null],
  ['KQ vs K mate', '8/8/8/4k3/8/8/8/4K2Q w - - 0 1', null],
];

for (const [name, fen, expected] of POSITIONS) {
  const out = search(fen, { time: 2000 });
  const info = out.filter(m => m.type === 'info').pop();
  const best = out.find(m => m.type === 'bestmove');
  const verdict = expected ? (best.move === expected ? 'PASS' : 'FAIL') : '    ';
  const knps = (info.nodes / Math.max(1, info.time)).toFixed(0);
  console.log(`${verdict} ${name}: best=${best.move} score=${JSON.stringify(best.score)} depth=${info.depth} ` +
              `nodes=${info.nodes} ${info.time}ms knps=${knps}\n      pv: ${info.san.join(' ')}`);
}
