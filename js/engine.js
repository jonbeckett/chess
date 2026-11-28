/**
 * @file Search engine.
 *
 * Runs inside a Web Worker so a long search never blocks the page. The
 * worker is built from source text, `ChessCore.toString() +
 * EngineMain.toString()` (see {@link createEngineWorker}). So, like core.js,
 * {@link EngineMain} must be self-contained apart from `ChessCore`.
 *
 * ## Protocol (postMessage)
 *
 * In:
 *
 *     { cmd: 'go', id, fen, moves: [uci, ...], opts }
 *
 *   `fen` + `moves` is the game so far (the moves are replayed so
 *   repetitions are detected). `opts`:
 *     depth  maximum depth in plies (default: as deep as time allows)
 *     time   time budget in ms (default 60 000)
 *     noise  +/- random centipawns added to evaluations (weakens play)
 *     lines  if true, also stream 'line' messages
 *
 * Out:
 *
 *     { type: 'info', id, depth, score, nodes, time, pv: [uci...], san: [san...] }
 *         after every completed depth
 *     { type: 'line', id, depth, moves: [uci...] }
 *         only with opts.lines: after each root move is searched, that move
 *         plus its expected continuation (read back from the transposition
 *         table). Each distinct line is sent once per search.
 *     { type: 'bestmove', id, move: uci | null, score }
 *         when the search ends
 *
 * Scores are from the side to move's point of view: `{ cp: n }` in
 * centipawns, or `{ mate: n }` for a forced mate in n moves (positive
 * means the side to move delivers it).
 *
 * ## Algorithm
 * Iterative deepening, principal variation search (alpha-beta with null
 * windows), a transposition table, quiescence search on captures, check
 * extensions, null-move pruning, late move reductions, mate-distance
 * pruning, and move ordering by TT move, MVV-LVA, killers and history.
 * Evaluation is tapered between middlegame and endgame piece-square tables,
 * plus a few pawn-structure and piece terms.
 */
function EngineMain() {
  'use strict';

  const C = ChessCore();
  const { Position, SQUARES, WHITE, BLACK, PAWN, KNIGHT, BISHOP, ROOK, QUEEN, KING,
          F_CAPTURE, F_PROMO, colourOf, typeOf, sideIndex,
          moveFrom, moveTo, movePromo, moveFlags } = C;

  // ===================================================================
  // Search limits and score scale
  // ===================================================================

  const INF = 32000;              // above any real score
  const MATE = 30000;             // score for "mate now"; mate in n plies = MATE - n
  const MATE_BOUND = MATE - 200;  // |score| above this is a mate score
  const MAX_PLY = 96;             // deepest ply the search will ever reach
  const NODE_CHECK_MASK = 2047;   // check the clock every 2048 nodes

  // ===================================================================
  // Evaluation
  // ===================================================================

  /* ---- Material and game phase ---- */
  const PIECE_VALUE = [0, 100, 320, 330, 500, 900, 0];  // indexed by piece type
  // Phase = sum of these over the pieces on the board, capped at 24 (the
  // starting total). 24 is pure middlegame, 0 is a bare endgame.
  const PHASE_WEIGHT = [0, 0, 1, 1, 2, 4, 0];
  const PHASE_MAX = 24;

  /* ---- Positional terms, in centipawns [middlegame, endgame] ---- */
  const ISOLATED_PAWN = [12, 15];  // penalty: no friendly pawn on either neighbouring file
  const DOUBLED_PAWN = [10, 20];   // penalty per extra pawn on a file
  const ROOK_OPEN_FILE = 20;       // no pawns on the file (endgame gets half)
  const ROOK_HALF_OPEN_FILE = 10;  // no friendly pawns on the file (endgame gets half)
  const BISHOP_PAIR = [30, 40];
  const TEMPO = 10;                // bonus for being the side to move
  /** Passed pawn bonus by relative rank (endgame value; middlegame gets half). */
  const PASSED_PAWN = [0, 5, 10, 20, 35, 60, 100, 0];

  /*
   * Piece-square tables, from Tomasz Michniewski's "Simplified Evaluation
   * Function". Written from White's point of view with rank 8 on the first
   * row (a8..h8), so they read like a board diagram.
   */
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
    // King, middlegame: stay castled behind the pawns.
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
  /** King, endgame: come to the centre. */
  const KING_ENDGAME_PST = [
     -50,-40,-30,-20,-20,-30,-40,-50,
     -30,-20,-10,  0,  0,-10,-20,-30,
     -30,-10, 20, 30, 30, 20,-10,-30,
     -30,-10, 30, 40, 40, 30,-10,-30,
     -30,-10, 30, 40, 40, 30,-10,-30,
     -30,-10, 20, 30, 30, 20,-10,-30,
     -30,-30,  0,  0,  0,  0,-30,-30,
     -50,-30,-30,-30,-30,-30,-30,-50];

  /*
   * Combined lookup tables, indexed [piece * 128 + 0x88 square]: material
   * plus piece-square value, positive for White and negative for Black.
   * The evaluation sums one entry per piece from each table and blends the
   * totals by game phase.
   */
  const MG_TABLE = new Int16Array(16 * 128), EG_TABLE = new Int16Array(16 * 128);
  for (let type = PAWN; type <= KING; type++) {
    for (let rank = 0; rank < 8; rank++) for (let file = 0; file < 8; file++) {
      const sq = rank * 16 + file;
      // PST row 0 is rank 8: White reads it flipped, Black reads it as is.
      const whiteIdx = (7 - rank) * 8 + file, blackIdx = rank * 8 + file;
      const mgWhite = PIECE_VALUE[type] + PST[type][whiteIdx];
      const mgBlack = PIECE_VALUE[type] + PST[type][blackIdx];
      let egWhite = mgWhite, egBlack = mgBlack;
      if (type === KING) {
        egWhite = KING_ENDGAME_PST[whiteIdx];
        egBlack = KING_ENDGAME_PST[blackIdx];
      }
      if (type === PAWN) {
        // In the endgame a pawn is simply worth more the further it has gone.
        egWhite = PIECE_VALUE[type] + 10 + rank * 6;
        egBlack = PIECE_VALUE[type] + 10 + (7 - rank) * 6;
      }
      MG_TABLE[(WHITE | type) * 128 + sq] = mgWhite;  EG_TABLE[(WHITE | type) * 128 + sq] = egWhite;
      MG_TABLE[(BLACK | type) * 128 + sq] = -mgBlack;  EG_TABLE[(BLACK | type) * 128 + sq] = -egBlack;
    }
  }

  /*
   * Scratch space for pawn-structure evaluation, reused on every call to
   * avoid allocating. Each is per side [White, Black] and indexed by
   * file + 1, so files -1 and 8 are always-empty padding and the
   * neighbouring files of any pawn can be read without bounds checks.
   * Ranks are relative: 0 is the side's own back rank.
   */
  const pawnCount = [new Int8Array(10), new Int8Array(10)];
  const pawnMinRank = [new Int8Array(10), new Int8Array(10)];  // least advanced (8 = none)
  const pawnSquares = [[], []];
  const rookSquares = [];  // flat pairs: piece, square, piece, square...

  /** Evaluation noise: +/- this many centipawns (0 = off). Set per search. */
  let noise = 0;
  let noiseSeed = 0;

  /**
   * Static evaluation of `pos`, in centipawns from the side to move's point
   * of view.
   */
  function evaluate(pos) {
    const b = pos.board;
    let mg = 0, eg = 0, phase = 0;
    let whiteBishops = 0, blackBishops = 0;
    for (let s = 0; s < 2; s++) {
      pawnCount[s].fill(0); pawnMinRank[s].fill(8);
      pawnSquares[s].length = 0;
    }
    rookSquares.length = 0;

    // Pass 1: material + piece-square values, and gather pawns and rooks.
    for (const sq of SQUARES) {
      const piece = b[sq];
      if (!piece) continue;
      const i = piece * 128 + sq;
      mg += MG_TABLE[i]; eg += EG_TABLE[i];
      const type = typeOf(piece), s = sideIndex(colourOf(piece));
      phase += PHASE_WEIGHT[type];
      if (type === PAWN) {
        const f = (sq & 7) + 1, relRank = s ? 7 - (sq >> 4) : (sq >> 4);
        pawnCount[s][f]++;
        if (relRank < pawnMinRank[s][f]) pawnMinRank[s][f] = relRank;
        pawnSquares[s].push(sq);
      } else if (type === BISHOP) {
        if (s) blackBishops++; else whiteBishops++;
      } else if (type === ROOK) {
        rookSquares.push(piece, sq);
      }
    }

    // Pass 2: pawn structure.
    for (let s = 0; s < 2; s++) {
      const sign = s ? -1 : 1, enemy = s ^ 1;
      const ours = pawnCount[s], theirs = pawnCount[enemy];
      for (const sq of pawnSquares[s]) {
        const f = (sq & 7) + 1, relRank = s ? 7 - (sq >> 4) : (sq >> 4);
        if (!ours[f - 1] && !ours[f + 1]) {
          mg -= sign * ISOLATED_PAWN[0]; eg -= sign * ISOLATED_PAWN[1];
        }
        // Passed: no enemy pawn ahead of us on this or a neighbouring file.
        // An enemy pawn at its relative rank r is at our relative rank 7 - r,
        // so their least advanced pawn on a file is the one closest to us.
        let passed = true;
        for (let df = -1; df <= 1 && passed; df++) {
          if (theirs[f + df] && 7 - pawnMinRank[enemy][f + df] > relRank) passed = false;
        }
        if (passed) { mg += sign * (PASSED_PAWN[relRank] >> 1); eg += sign * PASSED_PAWN[relRank]; }
      }
      for (let f = 1; f <= 8; f++) {
        if (ours[f] > 1) {
          mg -= sign * DOUBLED_PAWN[0] * (ours[f] - 1);
          eg -= sign * DOUBLED_PAWN[1] * (ours[f] - 1);
        }
      }
    }

    // Rooks on open and half-open files.
    for (let k = 0; k < rookSquares.length; k += 2) {
      const s = sideIndex(colourOf(rookSquares[k])), f = (rookSquares[k + 1] & 7) + 1;
      const sign = s ? -1 : 1;
      if (!pawnCount[s][f]) {
        const bonus = pawnCount[s ^ 1][f] ? ROOK_HALF_OPEN_FILE : ROOK_OPEN_FILE;
        mg += sign * bonus; eg += sign * (bonus >> 1);
      }
    }

    if (whiteBishops >= 2) { mg += BISHOP_PAIR[0]; eg += BISHOP_PAIR[1]; }
    if (blackBishops >= 2) { mg -= BISHOP_PAIR[0]; eg -= BISHOP_PAIR[1]; }

    // Blend middlegame and endgame scores by phase, then switch to the side
    // to move's point of view.
    if (phase > PHASE_MAX) phase = PHASE_MAX;
    let score = ((mg * phase + eg * (PHASE_MAX - phase)) / PHASE_MAX) | 0;
    if (pos.turn !== WHITE) score = -score;
    score += TEMPO;

    if (noise) score += evalNoise(pos);
    return score;
  }

  /**
   * Pseudo-random offset in [-noise, +noise] for the lower levels. It is a
   * hash of the position, not Math.random(), so a position gets the same
   * offset every time it is reached within a search. That keeps the search
   * consistent. `noiseSeed` changes per search so games still vary.
   */
  function evalNoise(pos) {
    let x = pos.lo ^ noiseSeed;
    x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
    x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
    x ^= x >>> 16;
    return ((x >>> 0) % (2 * noise + 1)) - noise;
  }

  // ===================================================================
  // Transposition table
  // ===================================================================
  //
  // One entry per slot, always replaced, stored as parallel typed arrays
  // (no objects means no garbage). The slot is picked by the hash's low
  // half; the high half is stored to confirm that an entry belongs to this
  // position.

  const TT_BITS = 20, TT_SIZE = 1 << TT_BITS, TT_MASK = TT_SIZE - 1;
  const ttKey = new Int32Array(TT_SIZE);    // position hash, high half
  const ttMove = new Int32Array(TT_SIZE);   // best move found (0 = none)
  const ttScore = new Int16Array(TT_SIZE);  // score, mate scores relative to this node
  const ttDepth = new Int8Array(TT_SIZE);   // depth the score was searched to
  const ttFlag = new Uint8Array(TT_SIZE);   // bound type; 0 = empty slot

  // Bound types: what the stored score means.
  const T_EXACT = 1;  // the true score
  const T_LOWER = 2;  // at least this (the search failed high)
  const T_UPPER = 3;  // at most this (the search failed low)

  /**
   * Mate scores count plies from the root, but a TT entry can be reached at
   * any ply. So they are stored relative to the node itself, and converted
   * back when read.
   */
  const scoreToTT = (s, ply) => s > MATE_BOUND ? s + ply : s < -MATE_BOUND ? s - ply : s;
  const scoreFromTT = (s, ply) => s > MATE_BOUND ? s - ply : s < -MATE_BOUND ? s + ply : s;

  /** @returns {boolean} does slot `idx` hold an entry for `pos`? */
  const ttHit = (idx, pos) => ttFlag[idx] !== 0 && ttKey[idx] === pos.hi;

  function ttStore(idx, pos, move, depth, score, flag, ply) {
    ttKey[idx] = pos.hi;
    ttMove[idx] = move;
    ttDepth[idx] = depth;
    ttScore[idx] = scoreToTT(score, ply);
    ttFlag[idx] = flag;
  }

  // ===================================================================
  // Search state
  // ===================================================================

  /** Two killer moves per ply: quiet moves that recently caused a cutoff there. */
  const killers = new Int32Array(MAX_PLY * 2);
  /** History heuristic, [piece * 128 + to]: how often a quiet move cut off, weighted by depth. */
  const history = new Int32Array(16 * 128);
  const HISTORY_MAX = 1 << 22;  // halve every entry when one passes this

  /*
   * Principal variation, triangular table: pvTable[ply][ply..pvLen[ply]-1]
   * is the best line found from that ply.
   */
  const pvTable = Array.from({ length: MAX_PLY + 1 }, () => new Int32Array(MAX_PLY + 1));
  const pvLen = new Int32Array(MAX_PLY + 1);

  // Move lists and their ordering scores, one pair per ply, reused.
  const moveLists = Array.from({ length: MAX_PLY + 1 }, () => []);
  const scoreLists = Array.from({ length: MAX_PLY + 1 }, () => new Int32Array(256));

  let nodes = 0;          // nodes visited this search
  let stopped = false;    // set when time runs out; every level then unwinds
  let deadline = 0;       // Date.now() value at which to stop

  // 'line' message streaming.
  const LINE_MAX_PLIES = 8;
  let emitLines = false;
  let searchId = 0;
  let rootDepth = 0;
  const seenLines = new Set();

  function checkTime() {
    if (Date.now() >= deadline) stopped = true;
  }

  /** Call once per node: counts it, and checks the clock every so often. */
  function countNode() {
    if ((++nodes & NODE_CHECK_MASK) === 0) checkTime();
  }

  /**
   * Does the side to move have anything besides king and pawns? Null-move
   * pruning is unsafe without (zugzwang is common in pawn endings).
   */
  function hasNonPawnMaterial(pos) {
    const b = pos.board, us = pos.turn;
    for (const sq of SQUARES) {
      const piece = b[sq];
      if (piece && colourOf(piece) === us) {
        const type = typeOf(piece);
        if (type !== PAWN && type !== KING) return true;
      }
    }
    return false;
  }

  /**
   * Root move `m` has just been searched: post it with its expected
   * continuation, which is followed through the TT's best moves.
   */
  function emitRootLine(pos, m) {
    const ucis = [pos.uci(m)];
    pos.make(m);
    let made = 1;
    while (ucis.length < LINE_MAX_PLIES && !pos.repetitions(true)) {
      const idx = pos.lo & TT_MASK;
      if (!ttHit(idx, pos)) break;
      const next = ttMove[idx];
      // The slot could hold a different position with the same hash, so check the move.
      if (!next || !pos.isLegal(next)) break;
      ucis.push(pos.uci(next));
      pos.make(next); made++;
    }
    while (made--) pos.unmake();

    const key = ucis.join(' ');
    if (seenLines.has(key)) return;
    seenLines.add(key);
    postMessage({ type: 'line', id: searchId, depth: rootDepth, moves: ucis });
  }

  // ===================================================================
  // Move ordering
  // ===================================================================
  //
  // Alpha-beta prunes most when the best move is searched first. Moves get
  // a sort key and are then picked best-first, which is cheaper than a full
  // sort because a cutoff often comes after only a few.

  const ORDER_TT_MOVE = 1 << 30;      // best move stored for this position
  const ORDER_CAPTURE = 1 << 24;      // + MVV-LVA: most valuable victim, least valuable attacker
  const ORDER_KILLER_1 = (1 << 23) + 1;
  const ORDER_KILLER_2 = 1 << 23;
  // Other quiet moves use their history score, which stays below the killers.

  /** Fill `scores[i]` with the ordering key for `list[i]`. */
  function scoreMoves(pos, list, scores, ttMoveHere, ply) {
    const b = pos.board;
    const killer1 = killers[ply * 2], killer2 = killers[ply * 2 + 1];
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (m === ttMoveHere) { scores[i] = ORDER_TT_MOVE; continue; }
      const flags = moveFlags(m);
      if (flags & (F_CAPTURE | F_PROMO)) {
        // An en passant target square is empty, so count the victim as a pawn.
        const victim = (flags & F_CAPTURE) ? (typeOf(b[moveTo(m)]) || PAWN) : 0;
        const attacker = typeOf(b[moveFrom(m)]);
        const promoBonus = (flags & F_PROMO) ? movePromo(m) * 64 : 0;
        scores[i] = ORDER_CAPTURE + victim * 16 - attacker + promoBonus;
      } else if (m === killer1) scores[i] = ORDER_KILLER_1;
      else if (m === killer2) scores[i] = ORDER_KILLER_2;
      else scores[i] = history[b[moveFrom(m)] * 128 + moveTo(m)];
    }
  }

  /**
   * Selection-sort step: swap the highest-scoring move from `start` onwards
   * into position `start` and return it. Ties keep generation order.
   */
  function pickNext(list, scores, start) {
    let best = start;
    for (let j = start + 1; j < list.length; j++) if (scores[j] > scores[best]) best = j;
    if (best !== start) {
      const m = list[start]; list[start] = list[best]; list[best] = m;
      const s = scores[start]; scores[start] = scores[best]; scores[best] = s;
    }
    return list[start];
  }

  /** Remember a quiet move that caused a beta cutoff (killers + history). */
  function recordQuietCutoff(m, movedPiece, depth, ply) {
    if (killers[ply * 2] !== m) {
      killers[ply * 2 + 1] = killers[ply * 2];
      killers[ply * 2] = m;
    }
    const h = movedPiece * 128 + moveTo(m);
    history[h] += depth * depth;
    if (history[h] > HISTORY_MAX) for (let j = 0; j < history.length; j++) history[j] >>= 1;
  }

  // ===================================================================
  // Search
  // ===================================================================

  /** Copy child line `ply + 1` behind move `m` to make the PV at `ply`. */
  function updatePv(ply, m) {
    const row = pvTable[ply], child = pvTable[ply + 1];
    row[ply] = m;
    const childLen = pvLen[ply + 1];
    for (let j = ply + 1; j < childLen; j++) row[j] = child[j];
    pvLen[ply] = childLen > ply + 1 ? childLen : ply + 1;
  }

  /**
   * Quiescence search: at the end of the main search, keep playing captures
   * (and promotions) until the position is quiet. This avoids misjudging a
   * position in the middle of an exchange (the "horizon effect").
   *
   * The side to move may also stop capturing ("stand pat") and take the
   * static evaluation.
   */
  function qsearch(pos, alpha, beta, ply) {
    countNode();
    if (stopped) return 0;
    pvLen[ply] = ply;

    const standPat = evaluate(pos);
    if (ply >= MAX_PLY) return standPat;
    if (standPat >= beta) return standPat;
    if (standPat > alpha) alpha = standPat;

    const list = moveLists[ply];
    list.length = 0;
    pos.gen(list, true);
    const scores = scoreLists[ply];
    scoreMoves(pos, list, scores, 0, ply);
    const b = pos.board;

    for (let i = 0; i < list.length; i++) {
      const m = pickNext(list, scores, i);
      // Delta pruning: skip a capture that can't lift us to alpha even
      // with a 200cp margin.
      if (!(moveFlags(m) & F_PROMO)) {
        const victim = typeOf(b[moveTo(m)]) || PAWN;
        if (standPat + PIECE_VALUE[victim] + 200 < alpha) continue;
      }
      pos.make(m);
      if (pos.movedIntoCheck()) { pos.unmake(); continue; }
      const score = -qsearch(pos, -beta, -alpha, ply + 1);
      pos.unmake();
      if (stopped) return 0;
      if (score > alpha) {
        alpha = score;
        if (score >= beta) return score;
        updatePv(ply, m);
      }
    }
    return alpha;
  }

  /**
   * Principal variation search (negamax alpha-beta).
   *
   * @param {Position} pos
   * @param {number} depth  remaining depth in plies
   * @param {number} alpha  score we already have (lower bound)
   * @param {number} beta   score the opponent already has (upper bound)
   * @param {number} ply    distance from the root
   * @param {boolean} allowNull  whether null-move pruning may be tried here
   *   (not twice in a row, and not at the root)
   * @returns {number} score from the side to move's point of view. A
   *   score <= alpha or >= beta is only a bound.
   */
  function search(pos, depth, alpha, beta, ply, allowNull) {
    countNode();
    if (stopped) return 0;
    pvLen[ply] = ply;
    const isPV = beta - alpha > 1;  // full window: we need an exact score here

    if (ply > 0) {
      // Draw by fifty-move rule or repetition. One repetition is enough:
      // if it pays to repeat once, it pays to repeat again.
      if (pos.halfmove >= 100 || pos.repetitions(true)) return 0;

      // Mate-distance pruning: no line from here can beat a mate already
      // found nearer the root.
      const matedHere = -MATE + ply, mateNext = MATE - ply - 1;
      if (matedHere > alpha) alpha = matedHere;
      if (mateNext < beta) beta = mateNext;
      if (alpha >= beta) return alpha;
    }
    if (ply >= MAX_PLY) return evaluate(pos);

    // Check extension: don't let a check push the real outcome past the horizon.
    const inCheck = pos.inCheck();
    if (inCheck) depth++;
    if (depth <= 0) return qsearch(pos, alpha, beta, ply);

    // ---- Transposition table probe ----
    const idx = pos.lo & TT_MASK;
    let ttMoveHere = 0;
    if (ttHit(idx, pos)) {
      ttMoveHere = ttMove[idx];
      // Off the PV, a deep enough entry can answer straight away.
      if (!isPV && ply > 0 && ttDepth[idx] >= depth) {
        const s = scoreFromTT(ttScore[idx], ply), flag = ttFlag[idx];
        if (flag === T_EXACT || (flag === T_LOWER && s >= beta) || (flag === T_UPPER && s <= alpha)) return s;
      }
    }

    // ---- Null-move pruning ----
    // If we pass the turn and a reduced search still beats beta, a real
    // move almost certainly would too, so cut off. Skipped in check, in
    // pawn endings (zugzwang) and when mate scores are in play.
    if (allowNull && !isPV && !inCheck && depth >= 3 && Math.abs(beta) < MATE_BOUND &&
        hasNonPawnMaterial(pos) && evaluate(pos) >= beta) {
      const reduction = 3 + (depth > 6 ? 1 : 0);
      pos.makeNull();
      const s = -search(pos, depth - reduction, -beta, -beta + 1, ply + 1, false);
      pos.unmakeNull();
      if (stopped) return 0;
      if (s >= beta) return beta;
    }

    // ---- Move loop ----
    const list = moveLists[ply];
    list.length = 0;
    pos.gen(list, false);
    const scores = scoreLists[ply];
    scoreMoves(pos, list, scores, ttMoveHere, ply);

    const b = pos.board;
    const origAlpha = alpha;
    let best = -INF, bestMove = 0, legal = 0;

    for (let i = 0; i < list.length; i++) {
      const m = pickNext(list, scores, i);
      const quiet = !(moveFlags(m) & (F_CAPTURE | F_PROMO));
      const movedPiece = b[moveFrom(m)];
      pos.make(m);
      if (pos.movedIntoCheck()) { pos.unmake(); continue; }
      legal++;

      let score;
      if (legal === 1) {
        // The first move (the expected best) gets a full-window search.
        score = -search(pos, depth - 1, -beta, -alpha, ply + 1, true);
      } else {
        // Late move reductions: quiet moves late in the ordering are
        // probably bad, so search them shallower first.
        let reduction = 0;
        if (depth >= 3 && legal > 3 && quiet && !inCheck && !pos.inCheck() &&
            m !== killers[ply * 2] && m !== killers[ply * 2 + 1]) {
          reduction = 1 + (legal > 8 && depth >= 5 ? 1 : 0) - (isPV ? 1 : 0);
          if (reduction < 0) reduction = 0;
        }
        // Null-window search just to prove the move is no better than alpha...
        score = -search(pos, depth - 1 - reduction, -alpha - 1, -alpha, ply + 1, true);
        // ...if a reduced search beats alpha, re-check at full depth...
        if (score > alpha && reduction > 0) score = -search(pos, depth - 1, -alpha - 1, -alpha, ply + 1, true);
        // ...and if it really does, get its exact score with the full window.
        if (score > alpha && score < beta) score = -search(pos, depth - 1, -beta, -alpha, ply + 1, true);
      }
      pos.unmake();
      if (stopped) return 0;
      if (ply === 0 && emitLines) emitRootLine(pos, m);

      if (score > best) {
        best = score;
        bestMove = m;
        if (score > alpha) {
          alpha = score;
          updatePv(ply, m);
          if (score >= beta) {  // beta cutoff: the opponent won't allow this line
            if (quiet) recordQuietCutoff(m, movedPiece, depth, ply);
            break;
          }
        }
      }
    }

    // No legal moves: checkmate (scored so nearer mates are preferred) or stalemate.
    if (!legal) return inCheck ? -MATE + ply : 0;

    const flag = best >= beta ? T_LOWER : best > origAlpha ? T_EXACT : T_UPPER;
    ttStore(idx, pos, bestMove, depth, best, flag, ply);
    return best;
  }

  // ===================================================================
  // Root: iterative deepening
  // ===================================================================

  /** Internal score -> protocol score ({cp} or {mate: moves}). */
  function reportScore(s) {
    if (s > MATE_BOUND) return { mate: Math.ceil((MATE - s) / 2) };
    if (s < -MATE_BOUND) return { mate: -Math.ceil((MATE + s) / 2) };
    return { cp: s };
  }

  /** Reset per-search state from the 'go' options. */
  function prepareSearch(opts, id, start) {
    deadline = start + (opts.time || 60000);
    nodes = 0;
    stopped = false;
    noise = opts.noise || 0;
    noiseSeed = (Math.random() * 0x7fffffff) | 0;
    emitLines = !!opts.lines;
    searchId = id;
    seenLines.clear();
    killers.fill(0);
    // Keep some history from the previous move, but let it fade.
    for (let j = 0; j < history.length; j++) history[j] >>= 3;
    // Noisy scores were made with a different seed, so they must not leak
    // into later searches through the table.
    if (noise) ttFlag.fill(0);
  }

  /** Walk the root PV, returning it in UCI and SAN. Leaves `pos` unchanged. */
  function rootPv(pos) {
    const pv = [], san = [];
    for (let j = 0; j < pvLen[0]; j++) {
      const m = pvTable[0][j];
      san.push(pos.san(m));
      pv.push(pos.uci(m));
      pos.make(m);
    }
    for (let j = 0; j < pv.length; j++) pos.unmake();
    return { pv, san };
  }

  /**
   * Search depth 1, 2, 3... until the depth limit or time runs out. Each
   * pass is quick because the previous one has filled the TT and history.
   * A pass cut short by the clock is thrown away.
   *
   * @returns {{bestMove: number, bestScore: number}}
   */
  function think(pos, opts, id) {
    const start = Date.now();
    const timeMs = opts.time || 60000;
    const maxDepth = Math.min(opts.depth || 64, MAX_PLY - 10);
    prepareSearch(opts, id, start);

    const legal = pos.legalMoves();
    let bestMove = legal[0] || 0, bestScore = 0;

    for (let depth = 1; depth <= maxDepth; depth++) {
      rootDepth = depth;
      const score = search(pos, depth, -INF, INF, 0, false);
      if (stopped) break;
      if (pvLen[0] > 0) bestMove = pvTable[0][0];
      bestScore = score;

      const { pv, san } = rootPv(pos);
      postMessage({ type: 'info', id, depth, score: reportScore(score), nodes,
                    time: Date.now() - start, pv, san });

      if (legal.length === 1) break;  // only move: no need to think
      if (Math.abs(score) > MATE_BOUND && MATE - Math.abs(score) <= depth) break;  // mate found within the horizon
      if (Date.now() - start > timeMs * 0.45) break;  // the next depth would not finish
    }
    return { bestMove, bestScore };
  }

  // ===================================================================
  // Worker entry point
  // ===================================================================

  onmessage = (e) => {
    const msg = e.data;
    if (msg.cmd !== 'go') return;

    // Rebuild the game so the search can see repetitions.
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

/**
 * Start a new engine worker. The script is assembled from the two
 * factories' source text into a Blob URL. A file URL would need
 * `new Worker('js/engine.js')`, which browsers refuse on file:// pages.
 *
 * A search can't be interrupted by a message (it runs synchronously), so
 * the page cancels one by terminating the worker and making a new one.
 *
 * @returns {Worker}
 */
function createEngineWorker() {
  const src = ChessCore.toString() + '\n' + EngineMain.toString() + '\nEngineMain();\n';
  const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
  const worker = new Worker(url);
  URL.revokeObjectURL(url);
  return worker;
}

// Node (tests) loads this file with require(); browsers ignore this line.
if (typeof module !== 'undefined') module.exports = EngineMain;
