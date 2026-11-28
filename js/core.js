/**
 * @file Chess rules core.
 *
 * Board representation, move generation, make/unmake, Zobrist hashing,
 * notation (SAN / UCI / FEN) and game-end detection.
 *
 * Everything lives inside the {@link ChessCore} factory so the exact same
 * source can run in two places:
 *   - on the page, where `ui.js` calls `ChessCore()` directly, and
 *   - inside the engine's Web Worker, which is built from this function's
 *     source text (see `createEngineWorker` in engine.js). That is also what
 *     lets the page run from `file://`, where separate worker files are blocked.
 * For that reason this file must not depend on anything outside the factory.
 *
 * ## Board: 0x88
 * The board is a 128-entry array: square = rank * 16 + file, so a1 = 0,
 * h1 = 7, a8 = 112, h8 = 119. Only the left half of each 16-wide row is
 * real. Any index with a bit of 0x88 set is off the board, which makes
 * "did this step walk off the edge?" a single AND, with no bounds tables.
 *
 * ## Pieces
 * A piece is `colour | type`: colour is WHITE (0) or BLACK (8), type is
 * PAWN (1) to KING (6). An empty square is 0.
 *
 * ## Moves
 * A move is a single integer, so move lists are plain number arrays:
 *
 *     bits  0-6   from square
 *     bits  7-13  to square
 *     bits 14-16  promotion piece type (0 if none)
 *     bits 17+    flags (F_CAPTURE, F_EP, F_CASTLE, F_DOUBLE, F_PROMO)
 */
function ChessCore() {
  'use strict';

  // ===================================================================
  // Constants
  // ===================================================================

  /* ---- Colours and piece types ---- */
  const WHITE = 0, BLACK = 8;
  const PAWN = 1, KNIGHT = 2, BISHOP = 3, ROOK = 4, QUEEN = 5, KING = 6;
  const COLOUR_MASK = 8;  // piece & COLOUR_MASK -> WHITE or BLACK
  const TYPE_MASK = 7;    // piece & TYPE_MASK   -> PAWN..KING

  /* ---- Move flags (stored from bit 17 of a move) ---- */
  const F_CAPTURE = 1;  // captures something (including en passant)
  const F_EP = 2;       // en passant capture
  const F_CASTLE = 4;   // castling (the move is the king's move)
  const F_DOUBLE = 8;   // pawn double step
  const F_PROMO = 16;   // promotion (piece type in bits 14-16)

  /* ---- Castling rights bits ---- */
  const CASTLE_WK = 1;  // White O-O
  const CASTLE_WQ = 2;  // White O-O-O
  const CASTLE_BK = 4;  // Black O-O
  const CASTLE_BQ = 8;  // Black O-O-O
  const CASTLE_ALL = 15;

  /* ---- Named squares (0x88 indices) ---- */
  const A1 = 0, E1 = 4, H1 = 7, A8 = 112, E8 = 116, H8 = 119;

  /* ---- Movement offsets on the 0x88 board ---- */
  const KNIGHT_OFFSETS = [33, 31, 18, 14, -33, -31, -18, -14];
  const KING_OFFSETS = [1, -1, 16, -16, 15, 17, -15, -17];
  const BISHOP_DIRS = [15, 17, -15, -17];
  const ROOK_DIRS = [1, -1, 16, -16];
  const QUEEN_DIRS = KING_OFFSETS;  // all eight directions, same order

  /* ---- Notation ---- */
  const PIECE_CHARS = ' pnbrqk';    // FEN / UCI letters, indexed by type
  const PIECE_LETTERS = ' PNBRQK';  // SAN letters, indexed by type
  const FILE_CHARS = 'abcdefgh';
  const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

  /* ---- Game results ---- */
  const WHITE_WINS = '1-0', BLACK_WINS = '0-1', DRAW = '½-½';

  /** The 64 real squares in ascending order (a1, b1, ... h8). */
  const SQUARES = [];
  for (let sq = 0; sq < 128; sq++) if (!(sq & 0x88)) SQUARES.push(sq);

  // ===================================================================
  // Small helpers
  // ===================================================================

  /** True if `sq` is a real square (not in the 0x88 off-board half). */
  const onBoard = sq => !(sq & 0x88);
  const fileOf = sq => sq & 7;
  const rankOf = sq => sq >> 4;
  /** Square index -> name, e.g. 0 -> "a1". */
  const sqName = sq => FILE_CHARS[sq & 7] + ((sq >> 4) + 1);
  /** Square name -> index, e.g. "e4" -> 52. Assumes a valid name. */
  const parseSq = s => (s.charCodeAt(1) - 49) * 16 + (s.charCodeAt(0) - 97);

  const colourOf = piece => piece & COLOUR_MASK;
  const typeOf = piece => piece & TYPE_MASK;
  const opponent = colour => colour ^ COLOUR_MASK;
  /** WHITE -> 0, BLACK -> 1. Used to index per-side arrays such as `kings`. */
  const sideIndex = colour => colour >> 3;

  /** Pack a move. See the file header for the bit layout. */
  const encodeMove = (from, to, promo = 0, flags = 0) =>
    from | to << 7 | promo << 14 | flags << 17;
  const moveFrom = m => m & 127;
  const moveTo = m => (m >> 7) & 127;
  const movePromo = m => (m >> 14) & 7;
  const moveFlags = m => m >>> 17;

  /**
   * Where the rook starts and ends when the king castles from `kingFrom` to
   * `kingTo`. Works for both colours because the back ranks look the same.
   * @returns {[number, number]} [rookFrom, rookTo]
   */
  function castlingRookSquares(kingFrom, kingTo) {
    return kingTo > kingFrom
      ? [kingFrom + 3, kingFrom + 1]   // king side: h-file rook to f-file
      : [kingFrom - 4, kingFrom - 1];  // queen side: a-file rook to d-file
  }

  // ===================================================================
  // Zobrist hashing
  // ===================================================================
  //
  // A position's hash is the XOR of one random key per (piece, square),
  // plus keys for castling rights, en passant file and side to move. It
  // can be updated cheaply as a move is made. JavaScript has no fast 64-bit
  // integers, so each key is two 32-bit halves: `lo` picks the
  // transposition-table slot and `hi` is stored to check for a match.
  //
  // The generator is a fixed-seed xorshift. The page and the worker each
  // build their own tables, so they have to produce the same keys.

  let seed = 0x2545F491;
  function nextRandom() {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    return seed | 0;
  }

  // Indexed [piece * 128 + square].
  const Z_PIECE_LO = new Int32Array(16 * 128), Z_PIECE_HI = new Int32Array(16 * 128);
  for (let i = 0; i < Z_PIECE_LO.length; i++) { Z_PIECE_LO[i] = nextRandom(); Z_PIECE_HI[i] = nextRandom(); }
  // Indexed by the 4-bit castling-rights value.
  const Z_CASTLE_LO = new Int32Array(16), Z_CASTLE_HI = new Int32Array(16);
  for (let i = 0; i < 16; i++) { Z_CASTLE_LO[i] = nextRandom(); Z_CASTLE_HI[i] = nextRandom(); }
  // Indexed by the en passant file.
  const Z_EP_LO = new Int32Array(8), Z_EP_HI = new Int32Array(8);
  for (let i = 0; i < 8; i++) { Z_EP_LO[i] = nextRandom(); Z_EP_HI[i] = nextRandom(); }
  // XORed in when Black is to move.
  const Z_BLACK_LO = nextRandom(), Z_BLACK_HI = nextRandom();

  /**
   * Castling rights left after a move touches a square:
   * `rights &= CASTLE_KEEP[from] & CASTLE_KEEP[to]`. Moving a king or rook
   * off its home square, or capturing a rook on its home square, clears the
   * matching rights.
   */
  const CASTLE_KEEP = new Uint8Array(128).fill(CASTLE_ALL);
  CASTLE_KEEP[E1] = CASTLE_ALL & ~(CASTLE_WK | CASTLE_WQ);
  CASTLE_KEEP[A1] = CASTLE_ALL & ~CASTLE_WQ;
  CASTLE_KEEP[H1] = CASTLE_ALL & ~CASTLE_WK;
  CASTLE_KEEP[E8] = CASTLE_ALL & ~(CASTLE_BK | CASTLE_BQ);
  CASTLE_KEEP[A8] = CASTLE_ALL & ~CASTLE_BQ;
  CASTLE_KEEP[H8] = CASTLE_ALL & ~CASTLE_BK;

  // ===================================================================
  // Position
  // ===================================================================

  /**
   * What `make()` saves so `unmake()` can restore the position exactly.
   * @typedef {object} UndoRecord
   * @property {number} m         the move (0 for a null move)
   * @property {number} captured  piece captured, or 0
   * @property {number} castling  castling rights before the move
   * @property {number} ep        en passant square before the move (-1 if none)
   * @property {number} half      half-move clock before the move
   * @property {number} lo        hash (low half) before the move
   * @property {number} hi        hash (high half) before the move
   */

  /**
   * A mutable chess position with make/unmake history.
   *
   * Moves are applied in place and undone from `stack`. The search makes
   * and unmakes millions of moves this way without allocating positions.
   */
  class Position {
    /** @param {string} [fen] starting position (defaults to the initial position) */
    constructor(fen) {
      /** @type {Int8Array} piece on each 0x88 square (0 = empty) */
      this.board = new Int8Array(128);
      /** King square for each side, indexed by `sideIndex(colour)`. */
      this.kings = [0, 0];
      /** @type {UndoRecord[]} one entry per move made since `load()` */
      this.stack = [];
      this.load(fen || START_FEN);
    }

    // ---------------------------------------------------------------
    // FEN in / out
    // ---------------------------------------------------------------

    /**
     * Replace the position with the one described by `fen` and clear the
     * history. This does no validation: check untrusted input with
     * {@link validateFen} first.
     */
    load(fen) {
      const parts = fen.trim().split(/\s+/);
      const board = this.board;
      board.fill(0);

      // Field 1: piece placement, rank 8 first, files a-h.
      let rank = 7, file = 0;
      for (const ch of parts[0]) {
        if (ch === '/') { rank--; file = 0; }
        else if (ch >= '1' && ch <= '8') file += +ch;
        else {
          const lower = ch.toLowerCase();
          const type = PIECE_CHARS.indexOf(lower);
          const colour = ch === lower ? BLACK : WHITE;
          const sq = rank * 16 + file;
          board[sq] = colour | type;
          if (type === KING) this.kings[sideIndex(colour)] = sq;
          file++;
        }
      }

      // Fields 2-6: side to move, castling, en passant, clocks.
      this.turn = parts[1] === 'b' ? BLACK : WHITE;
      const c = parts[2] || '-';
      /** Castling rights, a mask of CASTLE_* bits. */
      this.castling = (c.includes('K') ? CASTLE_WK : 0) | (c.includes('Q') ? CASTLE_WQ : 0) |
                      (c.includes('k') ? CASTLE_BK : 0) | (c.includes('q') ? CASTLE_BQ : 0);
      /** En passant target square, or -1. */
      this.ep = parts[3] && parts[3] !== '-' ? parseSq(parts[3]) : -1;
      /** Half-moves since the last capture or pawn move (fifty-move rule). */
      this.halfmove = parseInt(parts[4], 10) || 0;
      this.fullmove = parseInt(parts[5], 10) || 1;
      this.stack = [];
      this.computeHash();
    }

    /** Recompute the Zobrist hash (`lo`, `hi`) from scratch. */
    computeHash() {
      let lo = 0, hi = 0;
      for (const sq of SQUARES) {
        const piece = this.board[sq];
        if (piece) { lo ^= Z_PIECE_LO[piece * 128 + sq]; hi ^= Z_PIECE_HI[piece * 128 + sq]; }
      }
      lo ^= Z_CASTLE_LO[this.castling]; hi ^= Z_CASTLE_HI[this.castling];
      if (this.ep >= 0) { lo ^= Z_EP_LO[fileOf(this.ep)]; hi ^= Z_EP_HI[fileOf(this.ep)]; }
      if (this.turn === BLACK) { lo ^= Z_BLACK_LO; hi ^= Z_BLACK_HI; }
      /** Hash, low 32 bits (selects the transposition-table slot). */
      this.lo = lo;
      /** Hash, high 32 bits (stored in the table to confirm a match). */
      this.hi = hi;
    }

    /** @returns {string} the position as a full six-field FEN */
    fen() {
      let placement = '';
      for (let rank = 7; rank >= 0; rank--) {
        let empty = 0;
        for (let file = 0; file < 8; file++) {
          const piece = this.board[rank * 16 + file];
          if (!piece) { empty++; continue; }
          if (empty) { placement += empty; empty = 0; }
          const ch = PIECE_CHARS[typeOf(piece)];
          placement += colourOf(piece) === BLACK ? ch : ch.toUpperCase();
        }
        if (empty) placement += empty;
        if (rank) placement += '/';
      }
      let castling = '';
      if (this.castling & CASTLE_WK) castling += 'K';
      if (this.castling & CASTLE_WQ) castling += 'Q';
      if (this.castling & CASTLE_BK) castling += 'k';
      if (this.castling & CASTLE_BQ) castling += 'q';
      const side = this.turn === WHITE ? 'w' : 'b';
      const ep = this.ep >= 0 ? sqName(this.ep) : '-';
      return `${placement} ${side} ${castling || '-'} ${ep} ${this.halfmove} ${this.fullmove}`;
    }

    // ---------------------------------------------------------------
    // Attacks and check
    // ---------------------------------------------------------------

    /**
     * Is `sq` attacked by any piece of colour `by`? This works backwards
     * from `sq`: it looks for an enemy pawn, knight or king one step away,
     * then walks each slider ray to the first piece it hits.
     */
    attacked(sq, by) {
      const b = this.board;

      // Pawns attack diagonally forwards, so look one rank "behind" sq.
      if (by === WHITE) {
        if (b[sq - 15] === (WHITE | PAWN) || b[sq - 17] === (WHITE | PAWN)) return true;
      } else {
        if (b[sq + 15] === (BLACK | PAWN) || b[sq + 17] === (BLACK | PAWN)) return true;
      }

      // Knights and kings (both have 8 offsets, so one loop covers both).
      const knight = by | KNIGHT, king = by | KING;
      for (let i = 0; i < 8; i++) {
        let t = sq + KNIGHT_OFFSETS[i];
        if (onBoard(t) && b[t] === knight) return true;
        t = sq + KING_OFFSETS[i];
        if (onBoard(t) && b[t] === king) return true;
      }

      // Sliders: the first piece on each ray decides it.
      const bishop = by | BISHOP, rook = by | ROOK, queen = by | QUEEN;
      for (let i = 0; i < 4; i++) {
        let d = BISHOP_DIRS[i], t = sq + d;
        while (onBoard(t)) {
          const p = b[t];
          if (p) { if (p === bishop || p === queen) return true; break; }
          t += d;
        }
        d = ROOK_DIRS[i]; t = sq + d;
        while (onBoard(t)) {
          const p = b[t];
          if (p) { if (p === rook || p === queen) return true; break; }
          t += d;
        }
      }
      return false;
    }

    /** Is the side to move in check? */
    inCheck() {
      return this.attacked(this.kings[sideIndex(this.turn)], opponent(this.turn));
    }

    /**
     * Call right after `make()`: did that move leave the mover's own king in
     * check (so the move was illegal)? Pseudo-legal generation followed by
     * this test is how legality is checked throughout.
     */
    movedIntoCheck() {
      const mover = opponent(this.turn);
      return this.attacked(this.kings[sideIndex(mover)], this.turn);
    }

    // ---------------------------------------------------------------
    // Move generation
    // ---------------------------------------------------------------

    /**
     * Push the pseudo-legal moves for the side to move onto `out`. These
     * follow piece movement but may leave the king in check, so filter with
     * `movedIntoCheck()` or use `legalMoves()`.
     *
     * The order moves are generated in matters: the engine's move ordering
     * breaks ties by it.
     *
     * @param {number[]} out  array to append to (lets the search reuse arrays)
     * @param {boolean} [capturesOnly]  only captures and promotions, for
     *   quiescence search
     * @returns {number[]} `out`
     */
    gen(out, capturesOnly) {
      const b = this.board, us = this.turn, them = opponent(us);
      for (const sq of SQUARES) {
        const piece = b[sq];
        if (!piece || colourOf(piece) !== us) continue;
        const type = typeOf(piece);

        if (type === PAWN) this.genPawn(out, sq, capturesOnly);
        else if (type === KNIGHT || type === KING) {
          // Leapers: one step in each of eight directions.
          const offsets = type === KNIGHT ? KNIGHT_OFFSETS : KING_OFFSETS;
          for (let i = 0; i < 8; i++) {
            const to = sq + offsets[i];
            if (!onBoard(to)) continue;
            const target = b[to];
            if (!target) { if (!capturesOnly) out.push(encodeMove(sq, to)); }
            else if (colourOf(target) === them) out.push(encodeMove(sq, to, 0, F_CAPTURE));
          }
          if (type === KING && !capturesOnly) this.genCastles(out, sq);
        } else {
          // Sliders: walk each ray until a piece or the edge.
          const dirs = type === BISHOP ? BISHOP_DIRS : type === ROOK ? ROOK_DIRS : QUEEN_DIRS;
          for (let i = 0; i < dirs.length; i++) {
            const d = dirs[i];
            for (let to = sq + d; onBoard(to); to += d) {
              const target = b[to];
              if (!target) { if (!capturesOnly) out.push(encodeMove(sq, to)); continue; }
              if (colourOf(target) === them) out.push(encodeMove(sq, to, 0, F_CAPTURE));
              break;
            }
          }
        }
      }
      return out;
    }

    /** Pawn moves from `sq`: pushes, double steps, captures, en passant, promotions. */
    genPawn(out, sq, capturesOnly) {
      const b = this.board, us = this.turn, them = opponent(us);
      const forward = us === WHITE ? 16 : -16;
      const rank = rankOf(sq);
      const startRank = us === WHITE ? 1 : 6;     // may double-step from here
      const promoFromRank = us === WHITE ? 6 : 1; // next step promotes

      // Pushes. Promotions count as "captures" for quiescence.
      const to = sq + forward;
      if (!b[to] && (!capturesOnly || rank === promoFromRank)) {
        if (rank === promoFromRank) {
          for (let pt = QUEEN; pt >= KNIGHT; pt--) out.push(encodeMove(sq, to, pt, F_PROMO));
        } else {
          out.push(encodeMove(sq, to));
          if (rank === startRank && !b[to + forward]) out.push(encodeMove(sq, to + forward, 0, F_DOUBLE));
        }
      }

      // Diagonal captures (left, then right), including en passant.
      for (let side = -1; side <= 1; side += 2) {
        const target = to + side;
        if (!onBoard(target)) continue;
        const victim = b[target];
        if (victim && colourOf(victim) === them) {
          if (rank === promoFromRank) {
            for (let pt = QUEEN; pt >= KNIGHT; pt--) out.push(encodeMove(sq, target, pt, F_PROMO | F_CAPTURE));
          } else out.push(encodeMove(sq, target, 0, F_CAPTURE));
        } else if (target === this.ep) {
          out.push(encodeMove(sq, target, 0, F_CAPTURE | F_EP));
        }
      }
    }

    /**
     * Castling moves for the king on `kingSq`. Requires the right, empty
     * squares between king and rook, the rook at home, and that the king is
     * not in check and does not pass through or land on an attacked square.
     */
    genCastles(out, kingSq) {
      const b = this.board, us = this.turn, them = opponent(us);
      const home = us === WHITE ? A1 : A8;  // a-file square of our back rank
      if (kingSq !== home + 4) return;      // king not on its e-file home square
      const kingSide = us === WHITE ? CASTLE_WK : CASTLE_BK;
      const queenSide = us === WHITE ? CASTLE_WQ : CASTLE_BQ;
      const rook = us | ROOK;

      if ((this.castling & kingSide) && !b[home + 5] && !b[home + 6] && b[home + 7] === rook &&
          !this.attacked(home + 4, them) && !this.attacked(home + 5, them) && !this.attacked(home + 6, them)) {
        out.push(encodeMove(kingSq, home + 6, 0, F_CASTLE));
      }
      if ((this.castling & queenSide) && !b[home + 3] && !b[home + 2] && !b[home + 1] && b[home] === rook &&
          !this.attacked(home + 4, them) && !this.attacked(home + 3, them) && !this.attacked(home + 2, them)) {
        out.push(encodeMove(kingSq, home + 2, 0, F_CASTLE));
      }
    }

    /** @returns {number[]} all legal moves for the side to move */
    legalMoves() {
      const out = [];
      for (const m of this.gen([], false)) {
        this.make(m);
        if (!this.movedIntoCheck()) out.push(m);
        this.unmake();
      }
      return out;
    }

    /** Is `m` legal here? Safe for moves from anywhere, e.g. a hash table. */
    isLegal(m) {
      if (!this.gen([], false).includes(m)) return false;
      this.make(m);
      const ok = !this.movedIntoCheck();
      this.unmake();
      return ok;
    }

    // ---------------------------------------------------------------
    // Make / unmake
    // ---------------------------------------------------------------

    /**
     * Play `m`, which must be pseudo-legal for this position. The hash is
     * updated incrementally; the old state is pushed onto `stack`.
     */
    make(m) {
      const b = this.board;
      const from = moveFrom(m), to = moveTo(m), flags = moveFlags(m);
      const us = this.turn, them = opponent(us);
      const piece = b[from];

      // En passant captures the pawn beside us, not on the target square.
      let capSq = to, captured = b[to];
      if (flags & F_EP) { capSq = us === WHITE ? to - 16 : to + 16; captured = b[capSq]; }

      this.stack.push({ m, captured, castling: this.castling, ep: this.ep,
                        half: this.halfmove, lo: this.lo, hi: this.hi });
      let lo = this.lo, hi = this.hi;

      // Move the piece (promoting if needed), removing any victim.
      if (captured) {
        lo ^= Z_PIECE_LO[captured * 128 + capSq]; hi ^= Z_PIECE_HI[captured * 128 + capSq];
        b[capSq] = 0;
      }
      lo ^= Z_PIECE_LO[piece * 128 + from]; hi ^= Z_PIECE_HI[piece * 128 + from];
      b[from] = 0;
      const placed = (flags & F_PROMO) ? (us | movePromo(m)) : piece;
      b[to] = placed;
      lo ^= Z_PIECE_LO[placed * 128 + to]; hi ^= Z_PIECE_HI[placed * 128 + to];

      // Castling also moves the rook.
      if (flags & F_CASTLE) {
        const [rookFrom, rookTo] = castlingRookSquares(from, to);
        const rook = b[rookFrom];
        b[rookFrom] = 0; b[rookTo] = rook;
        lo ^= Z_PIECE_LO[rook * 128 + rookFrom] ^ Z_PIECE_LO[rook * 128 + rookTo];
        hi ^= Z_PIECE_HI[rook * 128 + rookFrom] ^ Z_PIECE_HI[rook * 128 + rookTo];
      }
      if (typeOf(piece) === KING) this.kings[sideIndex(us)] = to;

      // Castling rights: swap the old rights key for the new one.
      lo ^= Z_CASTLE_LO[this.castling]; hi ^= Z_CASTLE_HI[this.castling];
      this.castling &= CASTLE_KEEP[from] & CASTLE_KEEP[to];
      lo ^= Z_CASTLE_LO[this.castling]; hi ^= Z_CASTLE_HI[this.castling];

      // En passant square: clear the old one; set a new one after a double step.
      if (this.ep >= 0) { lo ^= Z_EP_LO[fileOf(this.ep)]; hi ^= Z_EP_HI[fileOf(this.ep)]; }
      this.ep = -1;
      if (flags & F_DOUBLE) {
        // Only record it when an enemy pawn could actually capture. Otherwise
        // two identical positions would hash differently, and repetitions
        // would be missed.
        const enemyPawn = them | PAWN;
        if (b[to - 1] === enemyPawn || b[to + 1] === enemyPawn) {
          this.ep = (from + to) >> 1;  // the square the pawn skipped over
          lo ^= Z_EP_LO[fileOf(this.ep)]; hi ^= Z_EP_HI[fileOf(this.ep)];
        }
      }

      this.halfmove = (typeOf(piece) === PAWN || captured) ? 0 : this.halfmove + 1;
      if (us === BLACK) this.fullmove++;
      this.turn = them;
      this.lo = lo ^ Z_BLACK_LO; this.hi = hi ^ Z_BLACK_HI;
    }

    /** Undo the most recent `make()`. */
    unmake() {
      const undo = this.stack.pop();
      const b = this.board, m = undo.m;
      const from = moveFrom(m), to = moveTo(m), flags = moveFlags(m);
      this.turn = opponent(this.turn);
      const us = this.turn;
      if (us === BLACK) this.fullmove--;

      // Put the mover back (a promoted piece turns back into a pawn).
      const piece = (flags & F_PROMO) ? (us | PAWN) : b[to];
      b[from] = piece;
      if (flags & F_EP) {
        b[to] = 0;
        b[us === WHITE ? to - 16 : to + 16] = undo.captured;
      } else b[to] = undo.captured;

      if (flags & F_CASTLE) {
        const [rookFrom, rookTo] = castlingRookSquares(from, to);
        b[rookFrom] = b[rookTo]; b[rookTo] = 0;
      }
      if (typeOf(piece) === KING) this.kings[sideIndex(us)] = from;

      this.castling = undo.castling; this.ep = undo.ep; this.halfmove = undo.half;
      this.lo = undo.lo; this.hi = undo.hi;
    }

    /**
     * Pass the turn without moving (a "null move"), for the search's
     * null-move pruning. Must not be used while in check.
     */
    makeNull() {
      this.stack.push({ m: 0, captured: 0, castling: this.castling, ep: this.ep,
                        half: this.halfmove, lo: this.lo, hi: this.hi });
      if (this.ep >= 0) { this.lo ^= Z_EP_LO[fileOf(this.ep)]; this.hi ^= Z_EP_HI[fileOf(this.ep)]; }
      this.ep = -1;
      this.halfmove = 0;  // stops repetition checks looking back across the null move
      this.turn = opponent(this.turn);
      this.lo ^= Z_BLACK_LO; this.hi ^= Z_BLACK_HI;
    }

    /** Undo `makeNull()`. */
    unmakeNull() {
      const undo = this.stack.pop();
      this.turn = opponent(this.turn);
      this.ep = undo.ep; this.halfmove = undo.half; this.lo = undo.lo; this.hi = undo.hi;
    }

    // ---------------------------------------------------------------
    // Draws and game status
    // ---------------------------------------------------------------

    /**
     * How many earlier positions in the history match the current one?
     * Only positions with the same side to move (every second entry) since
     * the last irreversible move (the half-move clock) can match.
     *
     * @param {boolean} [stopAtFirst]  return as soon as one is found (the
     *   search treats any repetition as a draw)
     */
    repetitions(stopAtFirst) {
      let count = 0;
      const stack = this.stack, len = stack.length;
      for (let back = 2; back <= this.halfmove && back <= len; back += 2) {
        const undo = stack[len - back];
        if (undo.lo === this.lo && undo.hi === this.hi) {
          count++;
          if (stopAtFirst) return count;
        }
      }
      return count;
    }

    /**
     * Is mate impossible for both sides? True for K v K, K+minor v K, and
     * positions where every minor piece is a bishop on the same colour of
     * square.
     */
    insufficientMaterial() {
      let minors = 0, bishops = 0;
      let bishopSquareColours = 0;  // bit 0: a dark-square bishop, bit 1: a light-square one
      for (const sq of SQUARES) {
        const type = typeOf(this.board[sq]);
        if (!type || type === KING) continue;
        if (type === PAWN || type === ROOK || type === QUEEN) return false;
        minors++;
        if (type === BISHOP) {
          bishops++;
          bishopSquareColours |= 1 << ((rankOf(sq) + fileOf(sq)) & 1);
        }
      }
      if (minors <= 1) return true;
      return bishops === minors && bishopSquareColours !== 3;
    }

    /**
     * Has the game ended, and how?
     * @param {number[]} [legal]  this position's legal moves, if already known
     * @returns {{over: false} | {over: true, result: string, reason: string}}
     */
    status(legal) {
      legal = legal || this.legalMoves();
      if (!legal.length) {
        if (this.inCheck()) {
          return { over: true, result: this.turn === WHITE ? BLACK_WINS : WHITE_WINS, reason: 'checkmate' };
        }
        return { over: true, result: DRAW, reason: 'stalemate' };
      }
      if (this.halfmove >= 100) return { over: true, result: DRAW, reason: 'fifty-move rule' };
      if (this.repetitions() >= 2) return { over: true, result: DRAW, reason: 'threefold repetition' };
      if (this.insufficientMaterial()) return { over: true, result: DRAW, reason: 'insufficient material' };
      return { over: false };
    }

    // ---------------------------------------------------------------
    // Notation
    // ---------------------------------------------------------------

    /**
     * Standard Algebraic Notation for `m`, e.g. "Nbd7", "exd6", "O-O", "Qh7#".
     * @param {number} m  a legal move in this position
     * @param {number[]} [legal]  this position's legal moves, if already
     *   known (used to work out disambiguation)
     */
    san(m, legal) {
      legal = legal || this.legalMoves();
      const b = this.board;
      const from = moveFrom(m), to = moveTo(m), flags = moveFlags(m);
      const piece = b[from], type = typeOf(piece);
      let s;

      if (flags & F_CASTLE) {
        s = to > from ? 'O-O' : 'O-O-O';
      } else if (type === PAWN) {
        s = (flags & F_CAPTURE) ? FILE_CHARS[fileOf(from)] + 'x' : '';
        s += sqName(to);
        if (flags & F_PROMO) s += '=' + PIECE_LETTERS[movePromo(m)];
      } else {
        s = PIECE_LETTERS[type];
        // If another identical piece can reach the same square, add the
        // file, or the rank, or both (whichever is enough to tell them apart).
        let ambiguous = false, sameFile = false, sameRank = false;
        for (const other of legal) {
          const otherFrom = moveFrom(other);
          if (other === m || moveTo(other) !== to || b[otherFrom] !== piece) continue;
          ambiguous = true;
          if (fileOf(otherFrom) === fileOf(from)) sameFile = true;
          if (rankOf(otherFrom) === rankOf(from)) sameRank = true;
        }
        if (ambiguous) {
          if (!sameFile) s += FILE_CHARS[fileOf(from)];
          else if (!sameRank) s += rankOf(from) + 1;
          else s += sqName(from);
        }
        if (flags & F_CAPTURE) s += 'x';
        s += sqName(to);
      }

      // Check / mate suffix.
      this.make(m);
      if (this.inCheck()) s += this.legalMoves().length ? '+' : '#';
      this.unmake();
      return s;
    }

    /** UCI long algebraic notation for `m`, e.g. "e2e4", "e7e8q". */
    uci(m) {
      const promo = movePromo(m);
      return sqName(moveFrom(m)) + sqName(moveTo(m)) + (promo ? PIECE_CHARS[promo] : '');
    }

    /**
     * Find the legal move written as `str` in UCI notation.
     * @returns {number} the move, or 0 if none matches
     */
    moveFromUci(str, legal) {
      legal = legal || this.legalMoves();
      for (const m of legal) if (this.uci(m) === str) return m;
      return 0;
    }
  }

  // ===================================================================
  // FEN validation
  // ===================================================================

  /**
   * Check a FEN string (for example one pasted by a user) for structural
   * and positional legality.
   *
   * Missing trailing fields get defaults (castling defaults to KQkq when it
   * is missing too). Castling rights and the en passant square are trimmed
   * to what the position allows, with a warning where that changes
   * something the user typed.
   *
   * @param {string} input
   * @returns {{ok: true, fen: string, turn: number, warnings: string[]}
   *         | {ok: false, error: string}}
   *   On success, `fen` is the normalised six-field FEN.
   */
  function validateFen(input) {
    const fail = error => ({ ok: false, error });
    const parts = String(input || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return fail('Paste or type a FEN string.');
    if (parts.length > 6) return fail('Too many fields: a FEN has at most 6.');
    const [place, side = 'w', castle = parts.length < 3 ? 'KQkq' : '-', ep = '-', half = '0', full = '1'] = parts;

    // ---- Syntax of each field ----
    const ranks = place.split('/');
    if (ranks.length !== 8) return fail(`Expected 8 ranks separated by "/", found ${ranks.length}.`);
    for (let k = 0; k < 8; k++) {
      let width = 0;
      for (const ch of ranks[k]) {
        if (ch >= '1' && ch <= '8') width += +ch;
        else if ('pnbrqkPNBRQK'.includes(ch)) width++;
        else return fail(`Unexpected character "${ch}" in rank ${8 - k}.`);
      }
      if (width !== 8) return fail(`Rank ${8 - k} describes ${width} squares; it needs exactly 8.`);
    }
    if (side !== 'w' && side !== 'b') return fail('Side to move must be "w" or "b".');
    if (castle !== '-' && !/^K?Q?k?q?$/.test(castle)) return fail('Castling must be "-" or a combination of K, Q, k, q (in that order).');
    if (!/^(-|[a-h][1-8])$/.test(ep)) return fail('En passant must be "-" or a square such as e3.');
    if (!/^\d+$/.test(half)) return fail('Half-move clock must be a whole number.');
    if (!/^\d+$/.test(full) || +full < 1) return fail('Full-move number must be 1 or more.');

    // ---- Is the position possible? ----
    // Load it without the e.p. square; that is checked separately below.
    const pos = new Position(`${place} ${side} ${castle} - ${half} ${full}`);
    const b = pos.board;
    const kings = [0, 0], pawns = [0, 0], men = [0, 0];  // per side: [White, Black]
    for (const sq of SQUARES) {
      const piece = b[sq];
      if (!piece) continue;
      const s = sideIndex(colourOf(piece)), type = typeOf(piece);
      men[s]++;
      if (type === KING) kings[s]++;
      if (type === PAWN) {
        pawns[s]++;
        const rank = rankOf(sq);
        if (rank === 0 || rank === 7) return fail(`Pawn on ${sqName(sq)}: pawns can't stand on the first or last rank.`);
      }
    }
    if (kings[0] !== 1 || kings[1] !== 1) {
      return fail(`Each side needs exactly one king (White has ${kings[0]}, Black has ${kings[1]}).`);
    }
    for (const s of [0, 1]) {
      const name = s ? 'Black' : 'White';
      if (pawns[s] > 8) return fail(`${name} has ${pawns[s]} pawns (maximum 8).`);
      if (men[s] > 16) return fail(`${name} has ${men[s]} pieces (maximum 16).`);
    }
    const us = pos.turn, them = opponent(us);
    if (pos.attacked(pos.kings[sideIndex(them)], us)) {
      return fail(`${them === WHITE ? 'White' : 'Black'} is in check, so it can't be ${us === WHITE ? 'White' : 'Black'}'s turn.`);
    }

    // ---- Trim castling rights to the kings and rooks actually at home ----
    const warnings = [];
    let rights = pos.castling;
    if (b[E1] !== (WHITE | KING)) rights &= ~(CASTLE_WK | CASTLE_WQ);
    if (b[H1] !== (WHITE | ROOK)) rights &= ~CASTLE_WK;
    if (b[A1] !== (WHITE | ROOK)) rights &= ~CASTLE_WQ;
    if (b[E8] !== (BLACK | KING)) rights &= ~(CASTLE_BK | CASTLE_BQ);
    if (b[H8] !== (BLACK | ROOK)) rights &= ~CASTLE_BK;
    if (b[A8] !== (BLACK | ROOK)) rights &= ~CASTLE_BQ;
    // If the castling field was left out we assumed KQkq, so trim that silently.
    if (rights !== pos.castling && parts.length >= 3) {
      warnings.push('Castling rights trimmed to match the kings and rooks on the board.');
    }
    pos.castling = rights;

    // ---- En passant: keep it only if a capture is really possible ----
    // A valid e.p. square follows an enemy double step: it is empty, so is
    // the pawn's start square, and the pawn stands just beyond. Like make(),
    // we only keep it if one of our pawns can capture. A square that fits
    // the double step but has no capturer is dropped silently; anything
    // else is reported.
    if (ep !== '-') {
      const sq = parseSq(ep);
      const pawnSq = us === WHITE ? sq - 16 : sq + 16;   // where the enemy pawn now stands
      const fromSq = us === WHITE ? sq + 16 : sq - 16;   // where it started
      const rankOk = rankOf(sq) === (us === WHITE ? 5 : 2);
      const ourPawn = us | PAWN;
      if (rankOk && !b[sq] && !b[fromSq] && b[pawnSq] === (them | PAWN) &&
          (b[pawnSq - 1] === ourPawn || b[pawnSq + 1] === ourPawn)) {
        pos.ep = sq;
      } else if (!rankOk || b[pawnSq] !== (them | PAWN) || b[sq] || b[fromSq]) {
        warnings.push(`En passant square ${ep} isn't possible here and was ignored.`);
      }
    }
    pos.computeHash();
    return { ok: true, fen: pos.fen(), turn: pos.turn, warnings };
  }

  // ===================================================================
  // Public interface
  // ===================================================================

  return {
    Position, validateFen,
    // pieces and colours
    WHITE, BLACK, PAWN, KNIGHT, BISHOP, ROOK, QUEEN, KING,
    colourOf, typeOf, opponent, sideIndex,
    // moves
    F_CAPTURE, F_EP, F_CASTLE, F_DOUBLE, F_PROMO,
    encodeMove, moveFrom, moveTo, movePromo, moveFlags,
    // squares
    SQUARES, onBoard, fileOf, rankOf, sqName, parseSq,
    // notation and results
    START_FEN, PIECE_CHARS, PIECE_LETTERS, FILE_CHARS, WHITE_WINS, BLACK_WINS, DRAW,
  };
}

// Node (tests) loads this file with require(); browsers ignore this line.
if (typeof module !== 'undefined') module.exports = ChessCore;
