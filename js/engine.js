/*
 * Search engine. Runs inside a Web Worker built from
 *   ChessCore.toString() + EngineMain.toString()
 * (see createEngineWorker below), so it never blocks the page.
 *
 * Protocol (postMessage):
 *   in : { cmd: 'go', id, fen, moves: [uci...], opts: { depth, time, noise } }
 *   out: { type: 'info', id, depth, score, nodes, time, pv: [uci...], san: [san...] }
 *        { type: 'line', id, depth, moves: [uci...] }   (only when opts.lines)
 *        { type: 'bestmove', id, move: uci, score }
 *   'line' messages stream every distinct variation the search looks at:
 *   after each root move is searched, its expected continuation is read
 *   back from the transposition table.
 *   score is centipawns from the side-to-move's point of view; mate scores
 *   are reported as { mate: n } (positive = side to move mates).
 */
function EngineMain() {
  'use strict';
  const C = ChessCore();
  const { Position, WHITE, PAWN, KNIGHT, BISHOP, ROOK, QUEEN, KING,
          F_CAPTURE, F_PROMO } = C;

  const INF = 32000, MATE = 30000, MAX_PLY = 96;

  // ---------------------------------------------------------------- eval --
  const VAL = [0, 100, 320, 330, 500, 900, 0];
  const PHASE_W = [0, 0, 1, 1, 2, 4, 0];

  // Piece-square tables (Michniewski "simplified evaluation"), a8..h8 first.
  const PST = {
    [PAWN]: [
       0,  0,  0,  0,  0,  0,  0,  0,
      50, 50, 50, 50, 50, 50, 50, 50,
      10, 10, 20, 30, 30, 20, 10, 10,
       5,  5, 10, 25, 25, 10,  5,  5,
       0,  0,  0, 20, 20,  0,  0,  0,
       5, -5,-10,  0,  0,-10, -5,  5,
       5, 10, 10,-20,-20, 10, 10,  5,
       0,  0,  0,  0,  0,  0,  0,  0],
    [KNIGHT]: [
     -50,-40,-30,-30,-30,-30,-40,-50,
     -40,-20,  0,  0,  0,  0,-20,-40,
     -30,  0, 10, 15, 15, 10,  0,-30,
     -30,  5, 15, 20, 20, 15,  5,-30,
     -30,  0, 15, 20, 20, 15,  0,-30,
     -30,  5, 10, 15, 15, 10,  5,-30,
     -40,-20,  0,  5,  5,  0,-20,-40,
     -50,-40,-30,-30,-30,-30,-40,-50],
    [BISHOP]: [
     -20,-10,-10,-10,-10,-10,-10,-20,
     -10,  0,  0,  0,  0,  0,  0,-10,
     -10,  0,  5, 10, 10,  5,  0,-10,
     -10,  5,  5, 10, 10,  5,  5,-10,
     -10,  0, 10, 10, 10, 10,  0,-10,
     -10, 10, 10, 10, 10, 10, 10,-10,
     -10,  5,  0,  0,  0,  0,  5,-10,
     -20,-10,-10,-10,-10,-10,-10,-20],
    [ROOK]: [
       0,  0,  0,  0,  0,  0,  0,  0,
       5, 10, 10, 10, 10, 10, 10,  5,
      -5,  0,  0,  0,  0,  0,  0, -5,
      -5,  0,  0,  0,  0,  0,  0, -5,
      -5,  0,  0,  0,  0,  0,  0, -5,
      -5,  0,  0,  0,  0,  0,  0, -5,
      -5,  0,  0,  0,  0,  0,  0, -5,
       0,  0,  0,  5,  5,  0,  0,  0],
    [QUEEN]: [
     -20,-10,-10, -5, -5,-10,-10,-20,
     -10,  0,  0,  0,  0,  0,  0,-10,
     -10,  0,  5,  5,  5,  5,  0,-10,
      -5,  0,  5,  5,  5,  5,  0, -5,
       0,  0,  5,  5,  5,  5,  0, -5,
     -10,  5,  5,  5,  5,  5,  0,-10,
     -10,  0,  5,  0,  0,  0,  0,-10,
     -20,-10,-10, -5, -5,-10,-10,-20],
    [KING]: [
     -30,-40,-40,-50,-50,-40,-40,-30,
     -30,-40,-40,-50,-50,-40,-40,-30,
     -30,-40,-40,-50,-50,-40,-40,-30,
     -30,-40,-40,-50,-50,-40,-40,-30,
     -20,-30,-30,-40,-40,-30,-30,-20,
     -10,-20,-20,-20,-20,-20,-20,-10,
      20, 20,  0,  0,  0,  0, 20, 20,
      20, 30, 10,  0,  0, 10, 30, 20],
  };
  const KING_EG = [
     -50,-40,-30,-20,-20,-30,-40,-50,
     -30,-20,-10,  0,  0,-10,-20,-30,
     -30,-10, 20, 30, 30, 20,-10,-30,
     -30,-10, 30, 40, 40, 30,-10,-30,
     -30,-10, 30, 40, 40, 30,-10,-30,
     -30,-10, 20, 30, 30, 20,-10,-30,
     -30,-30,  0,  0,  0,  0,-30,-30,
     -50,-30,-30,-30,-30,-30,-30,-50];
  const PASSED = [0, 5, 10, 20, 35, 60, 100, 0]; // by relative rank

  // MG / EG tables indexed [piece * 128 + sq], white-positive, material included.
  const MG = new Int16Array(16 * 128), EG = new Int16Array(16 * 128);
  for (let t = PAWN; t <= KING; t++) {
    for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
      const sq = r * 16 + f;
      const wi = (7 - r) * 8 + f, bi = r * 8 + f;
      const mgW = VAL[t] + PST[t][wi], mgB = VAL[t] + PST[t][bi];
      let egW = mgW, egB = mgB;
      if (t === KING) { egW = KING_EG[wi]; egB = KING_EG[bi]; }
      if (t === PAWN) { egW = VAL[t] + 10 + r * 6; egB = VAL[t] + 10 + (7 - r) * 6; }
      MG[(WHITE | t) * 128 + sq] = mgW;  EG[(WHITE | t) * 128 + sq] = egW;
      MG[(8 | t) * 128 + sq] = -mgB;     EG[(8 | t) * 128 + sq] = -egB;
    }
  }

  let noise = 0, noiseSeed = 0;
  const pawnFiles = [new Int8Array(10), new Int8Array(10)];   // counts, files shifted by 1
  const pawnMaxRank = [new Int8Array(10), new Int8Array(10)]; // most advanced (relative)
  const pawnMinRank = [new Int8Array(10), new Int8Array(10)]; // least advanced (relative)
  const pawnSqs = [[], []];

  function evaluate(pos) {
    const b = pos.board;
    let mg = 0, eg = 0, phase = 0;
    let wB = 0, bB = 0;
    const pf = pawnFiles, pmax = pawnMaxRank, pmin = pawnMinRank;
    pf[0].fill(0); pf[1].fill(0); pmax[0].fill(0); pmax[1].fill(0);
    pmin[0].fill(8); pmin[1].fill(8);
    pawnSqs[0].length = 0; pawnSqs[1].length = 0;
    const rooks = [];

    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) { sq += 7; continue; }
      const p = b[sq];
      if (!p) continue;
      const i = p * 128 + sq;
      mg += MG[i]; eg += EG[i];
      const t = p & 7, c = p >> 3;
      phase += PHASE_W[t];
      if (t === PAWN) {
        const f = (sq & 7) + 1, rr = c ? 7 - (sq >> 4) : (sq >> 4);
        pf[c][f]++;
        if (rr > pmax[c][f]) pmax[c][f] = rr;
        if (rr < pmin[c][f]) pmin[c][f] = rr;
        pawnSqs[c].push(sq);
      } else if (t === BISHOP) { if (c) bB++; else wB++; }
      else if (t === ROOK) rooks.push(p, sq);
    }

    // Pawn structure
    for (let c = 0; c < 2; c++) {
      const sign = c ? -1 : 1, o = c ^ 1;
      for (const sq of pawnSqs[c]) {
        const f = (sq & 7) + 1, rr = c ? 7 - (sq >> 4) : (sq >> 4);
        if (!pf[c][f - 1] && !pf[c][f + 1]) { mg -= sign * 12; eg -= sign * 15; }   // isolated
        // passed: no enemy pawn ahead on this or adjacent files
        // (enemy relative rank r' blocks us if 7 - r' > rr)
        let passed = true;
        for (let df = -1; df <= 1 && passed; df++) {
          if (pf[o][f + df] && 7 - pmin[o][f + df] > rr) passed = false;
        }
        if (passed) { mg += sign * (PASSED[rr] >> 1); eg += sign * PASSED[rr]; }
      }
      for (let f = 1; f <= 8; f++) if (pf[c][f] > 1) { mg -= sign * 10 * (pf[c][f] - 1); eg -= sign * 20 * (pf[c][f] - 1); }
    }
    // Rooks on open / half-open files
    for (let k = 0; k < rooks.length; k += 2) {
      const c = rooks[k] >> 3, f = (rooks[k + 1] & 7) + 1, sign = c ? -1 : 1;
      if (!pf[c][f]) { const v = pf[c ^ 1][f] ? 10 : 20; mg += sign * v; eg += sign * (v >> 1); }
    }
    if (wB >= 2) { mg += 30; eg += 40; }
    if (bB >= 2) { mg -= 30; eg -= 40; }

    if (phase > 24) phase = 24;
    let score = ((mg * phase + eg * (24 - phase)) / 24) | 0;
    if (pos.turn !== WHITE) score = -score;
    score += 10; // tempo

    if (noise) {
      let x = pos.lo ^ noiseSeed;
      x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
      x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
      x ^= x >>> 16;
      score += ((x >>> 0) % (2 * noise + 1)) - noise;
    }
    return score;
  }

  // -------------------------------------------------------------- search --
  const TT_BITS = 20, TT_SIZE = 1 << TT_BITS, TT_MASK = TT_SIZE - 1;
  const ttKey = new Int32Array(TT_SIZE), ttMove = new Int32Array(TT_SIZE);
  const ttScore = new Int16Array(TT_SIZE), ttDepth = new Int8Array(TT_SIZE);
  const ttFlag = new Uint8Array(TT_SIZE);
  const T_EXACT = 1, T_LOWER = 2, T_UPPER = 3;

  const killers = new Int32Array(MAX_PLY * 2);
  const history = new Int32Array(16 * 128);
  const pvTable = Array.from({ length: MAX_PLY + 1 }, () => new Int32Array(MAX_PLY + 1));
  const pvLen = new Int32Array(MAX_PLY + 1);
  const moveLists = Array.from({ length: MAX_PLY + 1 }, () => []);
  const scoreLists = Array.from({ length: MAX_PLY + 1 }, () => new Int32Array(256));

  let nodes = 0, stopped = false, deadline = 0;
  let emitLines = false, searchId = 0, rootDepth = 0;
  const seenLines = new Set();
  const LINE_MAX = 8;

  function isLegal(pos, m) {
    if (!pos.gen([], false).includes(m)) return false;
    const us = pos.turn;
    pos.make(m);
    const ok = !pos.attacked(pos.kings[us >> 3], us ^ 8);
    pos.unmake();
    return ok;
  }

  /** Root move `m` has just been searched: report it plus its expected continuation. */
  function emitRootLine(pos, m) {
    const ucis = [pos.uci(m)];
    pos.make(m);
    let made = 1;
    while (ucis.length < LINE_MAX && !pos.repetitions(true)) {
      const idx = pos.lo & TT_MASK;
      if (!ttFlag[idx] || ttKey[idx] !== pos.hi) break;
      const tm = ttMove[idx];
      if (!tm || !isLegal(pos, tm)) break;
      ucis.push(pos.uci(tm));
      pos.make(tm); made++;
    }
    while (made--) pos.unmake();
    const key = ucis.join(' ');
    if (seenLines.has(key)) return;
    seenLines.add(key);
    postMessage({ type: 'line', id: searchId, depth: rootDepth, moves: ucis });
  }

  const toTT = (s, ply) => s > MATE - 200 ? s + ply : s < -MATE + 200 ? s - ply : s;
  const fromTT = (s, ply) => s > MATE - 200 ? s - ply : s < -MATE + 200 ? s + ply : s;

  function checkTime() {
    if (Date.now() >= deadline) stopped = true;
  }

  function hasNonPawn(pos) {
    const b = pos.board, us = pos.turn;
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) { sq += 7; continue; }
      const p = b[sq];
      if (p && (p & 8) === us) { const t = p & 7; if (t !== PAWN && t !== KING) return true; }
    }
    return false;
  }

  function scoreMoves(pos, list, scores, ttm, ply) {
    const b = pos.board;
    const k1 = killers[ply * 2], k2 = killers[ply * 2 + 1];
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (m === ttm) { scores[i] = 1 << 30; continue; }
      const flags = m >>> 17;
      if (flags & (F_CAPTURE | F_PROMO)) {
        const victim = (flags & F_CAPTURE) ? (b[(m >> 7) & 127] & 7 || PAWN) : 0;
        const attacker = b[m & 127] & 7;
        scores[i] = (1 << 24) + victim * 16 - attacker + ((flags & F_PROMO) ? ((m >> 14) & 7) * 64 : 0);
      } else if (m === k1) scores[i] = (1 << 23) + 1;
      else if (m === k2) scores[i] = 1 << 23;
      else scores[i] = history[b[m & 127] * 128 + ((m >> 7) & 127)];
    }
  }

  function pickNext(list, scores, start) {
    let best = start;
    for (let j = start + 1; j < list.length; j++) if (scores[j] > scores[best]) best = j;
    if (best !== start) {
      const m = list[start]; list[start] = list[best]; list[best] = m;
      const s = scores[start]; scores[start] = scores[best]; scores[best] = s;
    }
    return list[start];
  }

  function qsearch(pos, alpha, beta, ply) {
    if ((++nodes & 2047) === 0) checkTime();
    if (stopped) return 0;
    pvLen[ply] = ply;
    const stand = evaluate(pos);
    if (ply >= MAX_PLY) return stand;
    if (stand >= beta) return stand;
    if (stand > alpha) alpha = stand;

    const list = moveLists[ply]; list.length = 0;
    pos.gen(list, true);
    const scores = scoreLists[ply];
    scoreMoves(pos, list, scores, 0, ply);
    const us = pos.turn, b = pos.board;

    for (let i = 0; i < list.length; i++) {
      const m = pickNext(list, scores, i);
      const flags = m >>> 17;
      if (!(flags & F_PROMO)) {
        const victim = b[(m >> 7) & 127] & 7 || PAWN;
        if (stand + VAL[victim] + 200 < alpha) continue; // delta pruning
      }
      pos.make(m);
      if (pos.attacked(pos.kings[us >> 3], us ^ 8)) { pos.unmake(); continue; }
      const s = -qsearch(pos, -beta, -alpha, ply + 1);
      pos.unmake();
      if (stopped) return 0;
      if (s > alpha) {
        alpha = s;
        if (s >= beta) return s;
        updatePv(ply, m);
      }
    }
    return alpha;
  }

  function updatePv(ply, m) {
    const row = pvTable[ply], next = pvTable[ply + 1];
    row[ply] = m;
    const n = pvLen[ply + 1];
    for (let j = ply + 1; j < n; j++) row[j] = next[j];
    pvLen[ply] = n > ply + 1 ? n : ply + 1;
  }

  function search(pos, depth, alpha, beta, ply, allowNull) {
    if ((++nodes & 2047) === 0) checkTime();
    if (stopped) return 0;
    pvLen[ply] = ply;
    const isPV = beta - alpha > 1;

    if (ply > 0) {
      if (pos.halfmove >= 100 || pos.repetitions(true)) return 0;
      // mate-distance pruning
      const ma = -MATE + ply, mb = MATE - ply - 1;
      if (ma > alpha) alpha = ma;
      if (mb < beta) beta = mb;
      if (alpha >= beta) return alpha;
    }
    if (ply >= MAX_PLY) return evaluate(pos);

    const inCheck = pos.inCheck();
    if (inCheck) depth++;
    if (depth <= 0) return qsearch(pos, alpha, beta, ply);

    // Transposition table probe
    const idx = pos.lo & TT_MASK;
    let ttm = 0;
    if (ttFlag[idx] && ttKey[idx] === pos.hi) {
      ttm = ttMove[idx];
      if (!isPV && ply > 0 && ttDepth[idx] >= depth) {
        const s = fromTT(ttScore[idx], ply), f = ttFlag[idx];
        if (f === T_EXACT || (f === T_LOWER && s >= beta) || (f === T_UPPER && s <= alpha)) return s;
      }
    }

    // Null-move pruning
    if (allowNull && !isPV && !inCheck && depth >= 3 && Math.abs(beta) < MATE - 200 &&
        hasNonPawn(pos) && evaluate(pos) >= beta) {
      pos.makeNull();
      const s = -search(pos, depth - 3 - (depth > 6 ? 1 : 0), -beta, -beta + 1, ply + 1, false);
      pos.unmakeNull();
      if (stopped) return 0;
      if (s >= beta) return beta;
    }

    const list = moveLists[ply]; list.length = 0;
    pos.gen(list, false);
    const scores = scoreLists[ply];
    scoreMoves(pos, list, scores, ttm, ply);

    const us = pos.turn, b = pos.board;
    const origAlpha = alpha;
    let best = -INF, bestMove = 0, legal = 0;

    for (let i = 0; i < list.length; i++) {
      const m = pickNext(list, scores, i);
      const quiet = !((m >>> 17) & (F_CAPTURE | F_PROMO));
      const moverPiece = b[m & 127];
      pos.make(m);
      if (pos.attacked(pos.kings[us >> 3], us ^ 8)) { pos.unmake(); continue; }
      legal++;
      let s;
      if (legal === 1) {
        s = -search(pos, depth - 1, -beta, -alpha, ply + 1, true);
      } else {
        let r = 0;
        if (depth >= 3 && legal > 3 && quiet && !inCheck && !pos.inCheck() &&
            m !== killers[ply * 2] && m !== killers[ply * 2 + 1]) {
          r = 1 + (legal > 8 && depth >= 5 ? 1 : 0) - (isPV ? 1 : 0);
          if (r < 0) r = 0;
        }
        s = -search(pos, depth - 1 - r, -alpha - 1, -alpha, ply + 1, true);
        if (s > alpha && r > 0) s = -search(pos, depth - 1, -alpha - 1, -alpha, ply + 1, true);
        if (s > alpha && s < beta) s = -search(pos, depth - 1, -beta, -alpha, ply + 1, true);
      }
      pos.unmake();
      if (stopped) return 0;
      if (ply === 0 && emitLines) emitRootLine(pos, m);

      if (s > best) {
        best = s; bestMove = m;
        if (s > alpha) {
          alpha = s;
          updatePv(ply, m);
          if (s >= beta) {
            if (quiet) {
              if (killers[ply * 2] !== m) { killers[ply * 2 + 1] = killers[ply * 2]; killers[ply * 2] = m; }
              const h = moverPiece * 128 + ((m >> 7) & 127);
              history[h] += depth * depth;
              if (history[h] > 1 << 22) for (let j = 0; j < history.length; j++) history[j] >>= 1;
            }
            break;
          }
        }
      }
    }

    if (!legal) return inCheck ? -MATE + ply : 0;

    // Always-replace TT store
    ttKey[idx] = pos.hi; ttMove[idx] = bestMove; ttDepth[idx] = depth;
    ttScore[idx] = toTT(best, ply);
    ttFlag[idx] = best >= beta ? T_LOWER : best > origAlpha ? T_EXACT : T_UPPER;
    return best;
  }

  function reportScore(s) {
    if (s > MATE - 200) return { mate: Math.ceil((MATE - s) / 2) };
    if (s < -MATE + 200) return { mate: -Math.ceil((MATE + s) / 2) };
    return { cp: s };
  }

  function think(pos, opts, id) {
    const start = Date.now();
    const maxDepth = Math.min(opts.depth || 64, MAX_PLY - 10);
    const timeMs = opts.time || 60000;
    deadline = start + timeMs;
    nodes = 0; stopped = false;
    noise = opts.noise || 0;
    emitLines = !!opts.lines; searchId = id; seenLines.clear();
    noiseSeed = (Math.random() * 0x7fffffff) | 0;
    killers.fill(0);
    for (let j = 0; j < history.length; j++) history[j] >>= 3;
    if (noise) ttFlag.fill(0); // noisy evals must not leak into later searches

    const legal = pos.legalMoves();
    let bestMove = legal[0] || 0, bestScore = 0;

    for (let depth = 1; depth <= maxDepth; depth++) {
      rootDepth = depth;
      const s = search(pos, depth, -INF, INF, 0, false);
      if (stopped) break;
      if (pvLen[0] > 0) bestMove = pvTable[0][0];
      bestScore = s;

      const pv = [], san = [];
      for (let j = 0; j < pvLen[0]; j++) {
        const m = pvTable[0][j];
        san.push(pos.san(m));
        pv.push(pos.uci(m));
        pos.make(m);
      }
      for (let j = 0; j < pv.length; j++) pos.unmake();

      postMessage({ type: 'info', id, depth, score: reportScore(s), nodes,
                    time: Date.now() - start, pv, san });

      if (legal.length === 1) break;
      if (Math.abs(s) > MATE - 200 && MATE - Math.abs(s) <= depth) break;
      if (Date.now() - start > timeMs * 0.45) break; // next depth would not finish
    }
    return { bestMove, bestScore };
  }

  onmessage = (e) => {
    const msg = e.data;
    if (msg.cmd !== 'go') return;
    const pos = new Position(msg.fen);
    for (const u of msg.moves || []) {
      const m = pos.moveFromUci(u);
      if (!m) break;
      pos.make(m);
    }
    const { bestMove, bestScore } = think(pos, msg.opts || {}, msg.id);
    postMessage({ type: 'bestmove', id: msg.id, move: bestMove ? pos.uci(bestMove) : null,
                  score: reportScore(bestScore) });
  };
}

/** Build the engine worker from source text so it also works from file://. */
function createEngineWorker() {
  const src = ChessCore.toString() + '\n' + EngineMain.toString() + '\nEngineMain();\n';
  const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
  const w = new Worker(url);
  URL.revokeObjectURL(url);
  return w;
}

if (typeof module !== 'undefined') module.exports = EngineMain;
