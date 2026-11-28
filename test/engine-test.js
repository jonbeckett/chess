// Run: node test/engine-test.js — runs the worker code in a VM sandbox on test positions.
const fs = require('fs'), vm = require('vm'), path = require('path');
const src = fs.readFileSync(path.join(__dirname, '../js/core.js'), 'utf8') + '\n' +
            fs.readFileSync(path.join(__dirname, '../js/engine.js'), 'utf8') + '\nEngineMain();';
const out = [];
const ctx = { postMessage: m => out.push(m), Date, Math, console, module: undefined };
vm.createContext(ctx);
vm.runInContext(src.replace(/if \(typeof module[^\n]*\n/g, ''), ctx);

function go(fen, opts) {
  out.length = 0;
  ctx.onmessage({ data: { cmd: 'go', id: 1, fen, moves: [], opts } });
  const infos = out.filter(m => m.type === 'info');
  const last = infos[infos.length - 1], best = out.find(m => m.type === 'bestmove');
  return { best: best.move, score: best.score, depth: last.depth, nodes: last.nodes, time: last.time, pv: last.san.join(' ') };
}
{ // line-stream stats per level
  const fen='r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';
  for (const [name, o] of [['L3',{depth:3,noise:50,time:800}],['L5',{depth:6,time:1500}],['L6',{time:2500}],['L8',{time:10000}]]) {
    out.length=0; ctx.onmessage({ data: { cmd: 'go', id: 1, fen, moves: [], opts: {...o, lines:true} } });
    const lines=out.filter(m=>m.type==='line');
    const avg=(lines.reduce((a,l)=>a+l.moves.length,0)/lines.length).toFixed(1);
    console.log(name, 'lines', lines.length, 'avg len', avg, 'depth', out.filter(m=>m.type==='info').pop().depth, 'e.g.', lines.slice(-3).map(l=>l.moves.join(' ')).join(' | '));
  }
}
const tests = [
  ['Start position', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', null],
  ['Mate in 1 (Qxf7#)', 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4', 'h5f7'],
  ['Mate in 2 (back rank)', '6k1/5ppp/8/8/8/8/1Q3PPP/1R4K1 w - - 0 1', null],
  ['Win queen with fork (Nc7+)', 'r3k2r/ppp2ppp/2n5/1N1q4/8/8/PPP2PPP/R2QK2R w KQkq - 0 1', 'b5c7'],
  ['Black to move, take hanging rook', '4k3/8/8/8/8/8/3r4/R3K3 b - - 0 1', null],
  ['KQ vs K mate', '8/8/8/4k3/8/8/8/4K2Q w - - 0 1', null],
];
for (const [name, fen, expect] of tests) {
  const r = go(fen, { time: 2000 });
  const ok = expect ? (r.best === expect ? 'PASS' : 'FAIL') : '    ';
  console.log(`${ok} ${name}: best=${r.best} score=${JSON.stringify(r.score)} depth=${r.depth} nodes=${r.nodes} ${r.time}ms knps=${(r.nodes / Math.max(1, r.time)).toFixed(0)}\n      pv: ${r.pv}`);
}
