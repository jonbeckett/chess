/*
 * Chess rules core: board representation, move generation, make/unmake,
 * hashing, SAN/UCI/FEN and game-end detection.
 *
 * Wrapped in a factory so the exact same source can run on the main thread
 * and inside the engine's Web Worker (the worker is built from this
 * function's source text, which also lets the page run from file://).
 *
 * Board: 0x88 layout, square = rank * 16 + file (a1 = 0, h8 = 119).
 * Piece: colour | type, colour WHITE = 0 / BLACK = 8, type 1..6.
 * Move:  from | to << 7 | promoType << 14 | flags << 17
 */
function ChessCore() {
  'use strict';

  const WHITE = 0, BLACK = 8;
  const PAWN = 1, KNIGHT = 2, BISHOP = 3, ROOK = 4, QUEEN = 5, KING = 6;
  const F_CAPTURE = 1, F_EP = 2, F_CASTLE = 4, F_DOUBLE = 8, F_PROMO = 16;

  const KNIGHT_OFFS = [33, 31, 18, 14, -33, -31, -18, -14];
  const KING_OFFS = [1, -1, 16, -16, 15, 17, -15, -17];
  const BISHOP_DIRS = [15, 17, -15, -17];
  const ROOK_DIRS = [1, -1, 16, -16];
  const PIECE_CHARS = ' pnbrqk';
  const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

  // ---- Zobrist keys (two 32-bit halves, seeded so every thread agrees) ----
  let seed = 0x2545F491;
  function rnd() {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    return seed | 0;
  }
  const zPL = new Int32Array(16 * 128), zPH = new Int32Array(16 * 128);
  for (let i = 0; i < zPL.length; i++) { zPL[i] = rnd(); zPH[i] = rnd(); }
  const zCL = new Int32Array(16), zCH = new Int32Array(16);
  for (let i = 0; i < 16; i++) { zCL[i] = rnd(); zCH[i] = rnd(); }
  const zEL = new Int32Array(8), zEH = new Int32Array(8);
  for (let i = 0; i < 8; i++) { zEL[i] = rnd(); zEH[i] = rnd(); }
  const zSL = rnd(), zSH = rnd();

  // Castling rights: 1 = white O-O, 2 = white O-O-O, 4 = black O-O, 8 = black O-O-O
  const castleMask = new Uint8Array(128).fill(15);
  castleMask[4] = 15 & ~3; castleMask[0] = 15 & ~2; castleMask[7] = 15 & ~1;
  castleMask[116] = 15 & ~12; castleMask[112] = 15 & ~8; castleMask[119] = 15 & ~4;

  const fileOf = sq => sq & 7;
  const rankOf = sq => sq >> 4;
  const sqName = sq => 'abcdefgh'[sq & 7] + ((sq >> 4) + 1);
  const parseSq = s => (s.charCodeAt(1) - 49) * 16 + (s.charCodeAt(0) - 97);
  const moveFrom = m => m & 127;
  const moveTo = m => (m >> 7) & 127;
  const movePromo = m => (m >> 14) & 7;
  const moveFlags = m => m >>> 17;

  class Position {
    constructor(fen) {
      this.board = new Int8Array(128);
      this.kings = [0, 0];
      this.stack = [];
      this.load(fen || START_FEN);
    }

    load(fen) {
      const parts = fen.trim().split(/\s+/);
      const b = this.board;
      b.fill(0);
      let r = 7, f = 0;
      for (const ch of parts[0]) {
        if (ch === '/') { r--; f = 0; }
        else if (ch >= '1' && ch <= '8') f += +ch;
        else {
          const lower = ch.toLowerCase();
          const type = PIECE_CHARS.indexOf(lower);
          const colour = ch === lower ? BLACK : WHITE;
          const sq = r * 16 + f;
          b[sq] = colour | type;
          if (type === KING) this.kings[colour >> 3] = sq;
          f++;
        }
      }
      this.turn = parts[1] === 'b' ? BLACK : WHITE;
      const c = parts[2] || '-';
      this.castling = (c.includes('K') ? 1 : 0) | (c.includes('Q') ? 2 : 0) |
                      (c.includes('k') ? 4 : 0) | (c.includes('q') ? 8 : 0);
      this.ep = parts[3] && parts[3] !== '-' ? parseSq(parts[3]) : -1;
      this.halfmove = parseInt(parts[4], 10) || 0;
      this.fullmove = parseInt(parts[5], 10) || 1;
      this.stack = [];
      this.computeHash();
    }

    computeHash() {
      let lo = 0, hi = 0;
      for (let sq = 0; sq < 128; sq++) {
        if (sq & 0x88) { sq += 7; continue; }
        const p = this.board[sq];
        if (p) { lo ^= zPL[p * 128 + sq]; hi ^= zPH[p * 128 + sq]; }
      }
      lo ^= zCL[this.castling]; hi ^= zCH[this.castling];
      if (this.ep >= 0) { lo ^= zEL[this.ep & 7]; hi ^= zEH[this.ep & 7]; }
      if (this.turn === BLACK) { lo ^= zSL; hi ^= zSH; }
      this.lo = lo; this.hi = hi;
    }

    fen() {
      let s = '';
      for (let r = 7; r >= 0; r--) {
        let empty = 0;
        for (let f = 0; f < 8; f++) {
          const p = this.board[r * 16 + f];
          if (!p) { empty++; continue; }
          if (empty) { s += empty; empty = 0; }
          const ch = PIECE_CHARS[p & 7];
          s += (p & 8) ? ch : ch.toUpperCase();
        }
        if (empty) s += empty;
        if (r) s += '/';
      }
      let c = '';
      if (this.castling & 1) c += 'K';
      if (this.castling & 2) c += 'Q';
      if (this.castling & 4) c += 'k';
      if (this.castling & 8) c += 'q';
      return `${s} ${this.turn === WHITE ? 'w' : 'b'} ${c || '-'} ${this.ep >= 0 ? sqName(this.ep) : '-'} ${this.halfmove} ${this.fullmove}`;
    }

    /** Is `sq` attacked by any piece of colour `by`? */
    attacked(sq, by) {
      const b = this.board;
      if (by === WHITE) {
        if (b[sq - 15] === (WHITE | PAWN) || b[sq - 17] === (WHITE | PAWN)) return true;
      } else {
        if (b[sq + 15] === (BLACK | PAWN) || b[sq + 17] === (BLACK | PAWN)) return true;
      }
      const kn = by | KNIGHT, kg = by | KING;
      for (let i = 0; i < 8; i++) {
        let t = sq + KNIGHT_OFFS[i];
        if (!(t & 0x88) && b[t] === kn) return true;
        t = sq + KING_OFFS[i];
        if (!(t & 0x88) && b[t] === kg) return true;
      }
      const bi = by | BISHOP, ro = by | ROOK, qu = by | QUEEN;
      for (let i = 0; i < 4; i++) {
        let d = BISHOP_DIRS[i], t = sq + d;
        while (!(t & 0x88)) {
          const p = b[t];
          if (p) { if (p === bi || p === qu) return true; break; }
          t += d;
        }
        d = ROOK_DIRS[i]; t = sq + d;
        while (!(t & 0x88)) {
          const p = b[t];
          if (p) { if (p === ro || p === qu) return true; break; }
          t += d;
        }
      }
      return false;
    }

    inCheck() {
      return this.attacked(this.kings[this.turn >> 3], this.turn ^ 8);
    }

    /** Pseudo-legal moves pushed onto `out`. capturesOnly also keeps promotions. */
    gen(out, capturesOnly) {
      const b = this.board, us = this.turn, them = us ^ 8;
      for (let sq = 0; sq < 128; sq++) {
        if (sq & 0x88) { sq += 7; continue; }
        const p = b[sq];
        if (!p || (p & 8) !== us) continue;
        const t = p & 7;

        if (t === PAWN) {
          const fwd = us === WHITE ? 16 : -16;
          const r = sq >> 4;
          const startRank = us === WHITE ? 1 : 6;
          const preRank = us === WHITE ? 6 : 1;
          const to = sq + fwd;
          if (!b[to] && (!capturesOnly || r === preRank)) {
            if (r === preRank) {
              for (let pt = QUEEN; pt >= KNIGHT; pt--) out.push(sq | to << 7 | pt << 14 | F_PROMO << 17);
            } else {
              out.push(sq | to << 7);
              if (r === startRank && !b[to + fwd]) out.push(sq | (to + fwd) << 7 | F_DOUBLE << 17);
            }
          }
          for (let k = -1; k <= 1; k += 2) {
            const c = to + k;
            if (c & 0x88) continue;
            const cp = b[c];
            if (cp && (cp & 8) === them) {
              if (r === preRank) {
                for (let pt = QUEEN; pt >= KNIGHT; pt--) out.push(sq | c << 7 | pt << 14 | (F_PROMO | F_CAPTURE) << 17);
              } else out.push(sq | c << 7 | F_CAPTURE << 17);
            } else if (c === this.ep) {
              out.push(sq | c << 7 | (F_CAPTURE | F_EP) << 17);
            }
          }
        } else if (t === KNIGHT || t === KING) {
          const offs = t === KNIGHT ? KNIGHT_OFFS : KING_OFFS;
          for (let i = 0; i < 8; i++) {
            const to = sq + offs[i];
            if (to & 0x88) continue;
            const cp = b[to];
            if (!cp) { if (!capturesOnly) out.push(sq | to << 7); }
            else if ((cp & 8) === them) out.push(sq | to << 7 | F_CAPTURE << 17);
          }
          if (t === KING && !capturesOnly) this.genCastles(out, sq);
        } else {
          const dirs = t === BISHOP ? BISHOP_DIRS : t === ROOK ? ROOK_DIRS : KING_OFFS;
          for (let i = 0; i < dirs.length; i++) {
            const d = dirs[i];
            let to = sq + d;
            while (!(to & 0x88)) {
              const cp = b[to];
              if (!cp) { if (!capturesOnly) out.push(sq | to << 7); }
              else { if ((cp & 8) === them) out.push(sq | to << 7 | F_CAPTURE << 17); break; }
              to += d;
            }
          }
        }
      }
      return out;
    }

    genCastles(out, ksq) {
      const b = this.board, us = this.turn, them = us ^ 8;
      const base = us === WHITE ? 0 : 112;
      if (ksq !== base + 4) return;
      const kBit = us === WHITE ? 1 : 4, qBit = us === WHITE ? 2 : 8;
      const rook = us | ROOK;
      if ((this.castling & kBit) && !b[base + 5] && !b[base + 6] && b[base + 7] === rook &&
          !this.attacked(base + 4, them) && !this.attacked(base + 5, them) && !this.attacked(base + 6, them)) {
        out.push(ksq | (base + 6) << 7 | F_CASTLE << 17);
      }
      if ((this.castling & qBit) && !b[base + 3] && !b[base + 2] && !b[base + 1] && b[base] === rook &&
          !this.attacked(base + 4, them) && !this.attacked(base + 3, them) && !this.attacked(base + 2, them)) {
        out.push(ksq | (base + 2) << 7 | F_CASTLE << 17);
      }
    }

    make(m) {
      const b = this.board;
      const from = m & 127, to = (m >> 7) & 127, flags = m >>> 17;
      const us = this.turn, them = us ^ 8;
      const piece = b[from];
      let capSq = to, captured = b[to];
      if (flags & F_EP) { capSq = us === WHITE ? to - 16 : to + 16; captured = b[capSq]; }

      this.stack.push({ m, captured, castling: this.castling, ep: this.ep,
                        half: this.halfmove, lo: this.lo, hi: this.hi });
      let lo = this.lo, hi = this.hi;

      if (captured) {
        lo ^= zPL[captured * 128 + capSq]; hi ^= zPH[captured * 128 + capSq];
        b[capSq] = 0;
      }
      lo ^= zPL[piece * 128 + from]; hi ^= zPH[piece * 128 + from];
      b[from] = 0;
      const placed = (flags & F_PROMO) ? (us | ((m >> 14) & 7)) : piece;
      b[to] = placed;
      lo ^= zPL[placed * 128 + to]; hi ^= zPH[placed * 128 + to];

      if (flags & F_CASTLE) {
        let rf, rt;
        if (to > from) { rf = from + 3; rt = from + 1; } else { rf = from - 4; rt = from - 1; }
        const rook = b[rf];
        b[rf] = 0; b[rt] = rook;
        lo ^= zPL[rook * 128 + rf] ^ zPL[rook * 128 + rt];
        hi ^= zPH[rook * 128 + rf] ^ zPH[rook * 128 + rt];
      }
      if ((piece & 7) === KING) this.kings[us >> 3] = to;

      lo ^= zCL[this.castling]; hi ^= zCH[this.castling];
      this.castling &= castleMask[from] & castleMask[to];
      lo ^= zCL[this.castling]; hi ^= zCH[this.castling];

      if (this.ep >= 0) { lo ^= zEL[this.ep & 7]; hi ^= zEH[this.ep & 7]; }
      this.ep = -1;
      if (flags & F_DOUBLE) {
        // Only record an e.p. square when a capture is actually possible,
        // so that repetition detection compares like with like.
        const ep = them | PAWN;
        if (b[to - 1] === ep || b[to + 1] === ep) {
          this.ep = (from + to) >> 1;
          lo ^= zEL[this.ep & 7]; hi ^= zEH[this.ep & 7];
        }
      }

      this.halfmove = ((piece & 7) === PAWN || captured) ? 0 : this.halfmove + 1;
      if (us === BLACK) this.fullmove++;
      this.turn = them;
      this.lo = lo ^ zSL; this.hi = hi ^ zSH;
    }

    unmake() {
      const u = this.stack.pop();
      const b = this.board, m = u.m;
      const from = m & 127, to = (m >> 7) & 127, flags = m >>> 17;
      this.turn ^= 8;
      const us = this.turn;
      if (us === BLACK) this.fullmove--;
      const piece = (flags & F_PROMO) ? (us | PAWN) : b[to];
      b[from] = piece;
      if (flags & F_EP) {
        b[to] = 0;
        b[us === WHITE ? to - 16 : to + 16] = u.captured;
      } else b[to] = u.captured;
      if (flags & F_CASTLE) {
        let rf, rt;
        if (to > from) { rf = from + 3; rt = from + 1; } else { rf = from - 4; rt = from - 1; }
        b[rf] = b[rt]; b[rt] = 0;
      }
      if ((piece & 7) === KING) this.kings[us >> 3] = from;
      this.castling = u.castling; this.ep = u.ep; this.halfmove = u.half;
      this.lo = u.lo; this.hi = u.hi;
    }

    makeNull() {
      this.stack.push({ m: 0, captured: 0, castling: this.castling, ep: this.ep,
                        half: this.halfmove, lo: this.lo, hi: this.hi });
      if (this.ep >= 0) { this.lo ^= zEL[this.ep & 7]; this.hi ^= zEH[this.ep & 7]; }
      this.ep = -1;
      this.halfmove = 0; // no repetitions across a null move
      this.turn ^= 8;
      this.lo ^= zSL; this.hi ^= zSH;
    }

    unmakeNull() {
      const u = this.stack.pop();
      this.turn ^= 8;
      this.ep = u.ep; this.halfmove = u.half; this.lo = u.lo; this.hi = u.hi;
    }

    /** Number of earlier occurrences of the current position (same side to move). */
    repetitions(stopAtFirst) {
      let n = 0;
      const s = this.stack, len = s.length;
      for (let k = 2; k <= this.halfmove && k <= len; k += 2) {
        const u = s[len - k];
        if (u.lo === this.lo && u.hi === this.hi) {
          n++;
          if (stopAtFirst) return n;
        }
      }
      return n;
    }

    legalMoves() {
      const list = this.gen([], false), out = [];
      const us = this.turn;
      for (const m of list) {
        this.make(m);
        if (!this.attacked(this.kings[us >> 3], us ^ 8)) out.push(m);
        this.unmake();
      }
      return out;
    }

    san(m, legal) {
      legal = legal || this.legalMoves();
      const b = this.board;
      const from = m & 127, to = (m >> 7) & 127, flags = m >>> 17;
      const piece = b[from], t = piece & 7;
      let s;
      if (flags & F_CASTLE) s = to > from ? 'O-O' : 'O-O-O';
      else if (t === PAWN) {
        s = (flags & F_CAPTURE) ? 'abcdefgh'[from & 7] + 'x' : '';
        s += sqName(to);
        if (flags & F_PROMO) s += '=' + ' PNBRQK'[(m >> 14) & 7];
      } else {
        s = ' PNBRQK'[t];
        let ambig = false, sameFile = false, sameRank = false;
        for (const o of legal) {
          const of = o & 127;
          if (o === m || ((o >> 7) & 127) !== to || b[of] !== piece) continue;
          ambig = true;
          if ((of & 7) === (from & 7)) sameFile = true;
          if ((of >> 4) === (from >> 4)) sameRank = true;
        }
        if (ambig) {
          if (!sameFile) s += 'abcdefgh'[from & 7];
          else if (!sameRank) s += (from >> 4) + 1;
          else s += sqName(from);
        }
        if (flags & F_CAPTURE) s += 'x';
        s += sqName(to);
      }
      this.make(m);
      if (this.inCheck()) s += this.legalMoves().length ? '+' : '#';
      this.unmake();
      return s;
    }

    uci(m) {
      const pr = (m >> 14) & 7;
      return sqName(m & 127) + sqName((m >> 7) & 127) + (pr ? PIECE_CHARS[pr] : '');
    }

    moveFromUci(str, legal) {
      legal = legal || this.legalMoves();
      for (const m of legal) if (this.uci(m) === str) return m;
      return 0;
    }

    insufficientMaterial() {
      let minors = 0, bishopColours = 0, bishops = 0;
      for (let sq = 0; sq < 128; sq++) {
        if (sq & 0x88) { sq += 7; continue; }
        const t = this.board[sq] & 7;
        if (!t || t === KING) continue;
        if (t === PAWN || t === ROOK || t === QUEEN) return false;
        minors++;
        if (t === BISHOP) { bishops++; bishopColours |= 1 << (((sq >> 4) + (sq & 7)) & 1); }
      }
      if (minors <= 1) return true;
      return bishops === minors && bishopColours !== 3;
    }

    status(legal) {
      legal = legal || this.legalMoves();
      if (!legal.length) {
        if (this.inCheck()) return { over: true, result: this.turn === WHITE ? '0-1' : '1-0', reason: 'checkmate' };
        return { over: true, result: '½-½', reason: 'stalemate' };
      }
      if (this.halfmove >= 100) return { over: true, result: '½-½', reason: 'fifty-move rule' };
      if (this.repetitions() >= 2) return { over: true, result: '½-½', reason: 'threefold repetition' };
      if (this.insufficientMaterial()) return { over: true, result: '½-½', reason: 'insufficient material' };
      return { over: false };
    }
  }

  /**
   * Check a FEN string for structural and positional legality.
   * Returns { ok: true, fen, turn, warnings } with a normalised FEN, or
   * { ok: false, error }. Missing trailing fields get defaults; castling
   * rights and the e.p. square are trimmed to what the position allows.
   */
  function validateFen(input) {
    const fail = error => ({ ok: false, error });
    const parts = String(input || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return fail('Paste or type a FEN string.');
    if (parts.length > 6) return fail('Too many fields: a FEN has at most 6.');
    const [place, side = 'w', castle = parts.length < 3 ? 'KQkq' : '-', ep = '-', half = '0', full = '1'] = parts;

    const ranks = place.split('/');
    if (ranks.length !== 8) return fail(`Expected 8 ranks separated by "/", found ${ranks.length}.`);
    for (let k = 0; k < 8; k++) {
      let n = 0;
      for (const ch of ranks[k]) {
        if (ch >= '1' && ch <= '8') n += +ch;
        else if ('pnbrqkPNBRQK'.includes(ch)) n++;
        else return fail(`Unexpected character "${ch}" in rank ${8 - k}.`);
      }
      if (n !== 8) return fail(`Rank ${8 - k} describes ${n} squares; it needs exactly 8.`);
    }
    if (side !== 'w' && side !== 'b') return fail('Side to move must be "w" or "b".');
    if (castle !== '-' && !/^K?Q?k?q?$/.test(castle)) return fail('Castling must be "-" or a combination of K, Q, k, q (in that order).');
    if (!/^(-|[a-h][1-8])$/.test(ep)) return fail('En passant must be "-" or a square such as e3.');
    if (!/^\d+$/.test(half)) return fail('Half-move clock must be a whole number.');
    if (!/^\d+$/.test(full) || +full < 1) return fail('Full-move number must be 1 or more.');

    const pos = new Position(`${place} ${side} ${castle} - ${half} ${full}`);
    const b = pos.board;
    const kings = [0, 0], pawns = [0, 0], men = [0, 0];
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) { sq += 7; continue; }
      const p = b[sq];
      if (!p) continue;
      const c = p >> 3, t = p & 7;
      men[c]++;
      if (t === KING) kings[c]++;
      if (t === PAWN) {
        pawns[c]++;
        const r = sq >> 4;
        if (r === 0 || r === 7) return fail(`Pawn on ${sqName(sq)}: pawns can't stand on the first or last rank.`);
      }
    }
    if (kings[0] !== 1 || kings[1] !== 1) {
      return fail(`Each side needs exactly one king (White has ${kings[0]}, Black has ${kings[1]}).`);
    }
    for (const c of [0, 1]) {
      const name = c ? 'Black' : 'White';
      if (pawns[c] > 8) return fail(`${name} has ${pawns[c]} pawns (maximum 8).`);
      if (men[c] > 16) return fail(`${name} has ${men[c]} pieces (maximum 16).`);
    }
    const us = pos.turn, them = us ^ 8;
    if (pos.attacked(pos.kings[them >> 3], us)) {
      return fail(`${them === WHITE ? 'White' : 'Black'} is in check, so it can't be ${us === WHITE ? 'White' : 'Black'}'s turn.`);
    }

    const warnings = [];
    let c = pos.castling;
    if (b[4] !== (WHITE | KING)) c &= ~3;
    if (b[7] !== (WHITE | ROOK)) c &= ~1;
    if (b[0] !== (WHITE | ROOK)) c &= ~2;
    if (b[116] !== (BLACK | KING)) c &= ~12;
    if (b[119] !== (BLACK | ROOK)) c &= ~4;
    if (b[112] !== (BLACK | ROOK)) c &= ~8;
    // (When the castling field was omitted we assumed KQkq; trimming that is silent.)
    if (c !== pos.castling && parts.length >= 3) {
      warnings.push('Castling rights trimmed to match the kings and rooks on the board.');
    }
    pos.castling = c;

    if (ep !== '-') {
      const sq = parseSq(ep);
      const pawnSq = us === WHITE ? sq - 16 : sq + 16, fromSq = us === WHITE ? sq + 16 : sq - 16;
      const rankOk = (sq >> 4) === (us === WHITE ? 5 : 2);
      const mine = us | PAWN;
      if (rankOk && !b[sq] && !b[fromSq] && b[pawnSq] === (them | PAWN) &&
          (b[pawnSq - 1] === mine || b[pawnSq + 1] === mine)) {
        pos.ep = sq;
      } else if (!rankOk || b[pawnSq] !== (them | PAWN) || b[sq] || b[fromSq]) {
        warnings.push(`En passant square ${ep} isn't possible here and was ignored.`);
      }
    }
    pos.computeHash();
    return { ok: true, fen: pos.fen(), turn: pos.turn, warnings };
  }

  return {
    validateFen,
    WHITE, BLACK, PAWN, KNIGHT, BISHOP, ROOK, QUEEN, KING,
    F_CAPTURE, F_EP, F_CASTLE, F_DOUBLE, F_PROMO,
    START_FEN, PIECE_CHARS, Position,
    fileOf, rankOf, sqName, parseSq, moveFrom, moveTo, movePromo, moveFlags,
  };
}

if (typeof module !== 'undefined') module.exports = ChessCore;
