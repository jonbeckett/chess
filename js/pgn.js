/**
 * @file PGN (Portable Game Notation) import and export.
 *
 * PGN is the standard text format for chess games: a block of
 * `[Tag "value"]` headers, then the moves in SAN with move numbers,
 * ending with the result:
 *
 *     [Event "Casual game"]
 *     [White "You"]
 *     [Black "Computer (level 4)"]
 *     [Result "1-0"]
 *
 *     1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Qxf7# 1-0
 *
 * Reading is deliberately forgiving, because PGN from other programs and
 * websites varies:
 *   - comments `{...}` and `; ...`, variations `(...)`, NAGs `$1` and
 *     annotations `!?` are skipped, except that an engine evaluation in a
 *     comment, `{[%eval 0.35]}` or `{[%eval #-3]}` (as Lichess writes
 *     them), is kept for the move it follows;
 *   - SAN is matched by its parts (piece, target square, any
 *     disambiguation, promotion), so a missing "x", an unneeded
 *     disambiguation, a missing "=" in a promotion and "0-0" for castling
 *     are all accepted;
 *   - a bare move list with no headers is fine;
 *   - only the first game of a multi-game file is read.
 *
 * A `[FEN "..."]` header sets the start position (games from a set-up
 * position).
 *
 * The page only uses this file (the engine worker doesn't), so unlike
 * core.js it is free to depend on anything.
 */

/**
 * @param {ReturnType<typeof ChessCore>} C  a ChessCore instance
 */
function ChessPgn(C) {
  'use strict';

  const { Position, START_FEN, PAWN, F_CASTLE, PIECE_LETTERS, DRAW, WHITE,
          typeOf, moveFrom, moveTo, movePromo, moveFlags, fileOf, rankOf, parseSq } = C;

  /** Game termination markers allowed at the end of the movetext. */
  const RESULTS = ['1-0', '0-1', '1/2-1/2', '*'];
  /** The seven tags every exported PGN starts with, in this order. */
  const SEVEN_TAG_ROSTER = ['Event', 'Site', 'Date', 'Round', 'White', 'Black', 'Result'];
  /** Export wraps movetext lines at this width (the PGN standard's limit is 255; 80 is usual). */
  const LINE_WIDTH = 80;

  // ===================================================================
  // Reading
  // ===================================================================

  /**
   * Split PGN text into its header tags and the movetext that follows.
   * @returns {{headers: Object<string, string>, movetext: string, moreGames: boolean}}
   */
  function splitHeaders(text) {
    const headers = {};
    const tag = /^\s*\[\s*(\w+)\s+"((?:[^"\\]|\\.)*)"\s*\]/;
    let rest = text, m;
    while ((m = tag.exec(rest))) {
      headers[m[1]] = m[2].replace(/\\(["\\])/g, '$1');
      rest = rest.slice(m[0].length);
    }
    // A header line after the moves starts the next game: ignore it and everything after.
    const next = rest.search(/\n\s*\[\s*\w+\s+"/);
    const moreGames = next >= 0;
    return { headers, movetext: moreGames ? rest.slice(0, next) : rest, moreGames };
  }

  /**
   * Break movetext into tokens (moves, move numbers, results), dropping
   * variations and escape lines. A brace comment in the main line comes
   * through as one token starting with "{"; other comments are dropped.
   * @returns {string[]}
   */
  function tokenize(movetext) {
    const tokens = [];
    let token = '', depth = 0;  // depth > 0: inside a (variation)
    const flush = () => { if (token) { if (!depth) tokens.push(token); token = ''; } };

    for (let i = 0; i < movetext.length; i++) {
      const ch = movetext[i];
      if (ch === '{') {                      // {comment}: up to the closing brace
        flush();
        const end = movetext.indexOf('}', i + 1);
        const stop = end < 0 ? movetext.length : end;
        if (!depth) tokens.push(movetext.slice(i, stop));
        i = stop;
      } else if (ch === ';' ||               // ; comment to end of line
                 (ch === '%' && (i === 0 || movetext[i - 1] === '\n'))) {  // % escape line
        flush();
        const end = movetext.indexOf('\n', i + 1);
        i = end < 0 ? movetext.length : end;
      } else if (ch === '(') {
        flush(); depth++;
      } else if (ch === ')') {
        flush(); if (depth) depth--;
      } else if (/\s/.test(ch)) {
        flush();
      } else {
        token += ch;
      }
    }
    flush();
    return tokens;
  }

  /** The move number as PGN writes it before the side to move's move: "12." or "12...". */
  function moveLabel(pos) {
    return pos.fullmove + (pos.turn === WHITE ? '.' : '...');
  }

  /**
   * Find the legal move a SAN token means.
   * @returns {{move: number} | {error: string} | {move: number, warning: string}}
   */
  function matchSan(pos, legal, san) {
    const clean = san.replace(/[+#!?]+$/, '').replace(/e\.p\.$/, '');

    // Castling, written with letter O or digit 0.
    const castle = /^([O0])-\1(-\1)?$/.exec(clean);
    if (castle) {
      const long = !!castle[2];
      const move = legal.find(m => (moveFlags(m) & F_CASTLE) && (moveTo(m) < moveFrom(m)) === long);
      return move ? { move } : { error: `${long ? 'O-O-O' : 'O-O'} isn't legal here` };
    }

    // Piece moves and pawn moves: [piece][from file][from rank][x][to square][=promotion]
    const parts = /^([NBRQK])?([a-h])?([1-8])?[x:]?([a-h][1-8])(?:=?\(?([NBRQnbrq])\)?)?$/.exec(clean);
    if (!parts) return { error: 'not a move' };
    const [, pieceLetter, fromFile, fromRank, toName, promoLetter] = parts;
    const type = pieceLetter ? PIECE_LETTERS.indexOf(pieceLetter) : PAWN;
    const to = parseSq(toName);
    const promo = promoLetter ? PIECE_LETTERS.indexOf(promoLetter.toUpperCase()) : 0;

    let candidates = legal.filter(m =>
      moveTo(m) === to &&
      typeOf(pos.board[moveFrom(m)]) === type &&
      (!fromFile || fileOf(moveFrom(m)) === fromFile.charCodeAt(0) - 97) &&
      (!fromRank || rankOf(moveFrom(m)) === +fromRank - 1) &&
      (!promo || movePromo(m) === promo));

    // A promotion with no piece given: assume a queen, but say so.
    let warning;
    if (!promo && candidates.length > 1 && candidates.every(m => movePromo(m))) {
      candidates = candidates.filter(m => movePromo(m) === C.QUEEN);
      warning = `${moveLabel(pos)} ${san} doesn't say what to promote to; a queen was assumed.`;
    }
    if (!candidates.length) return { error: "isn't legal here" };
    if (candidates.length > 1) return { error: 'is ambiguous (more than one piece can make it)' };
    return warning ? { move: candidates[0], warning } : { move: candidates[0] };
  }

  /**
   * Parse a PGN game (or just a list of moves).
   *
   * @param {string} text
   * @returns {{ok: true, startFen: string, moves: string[], evals: (string | undefined)[],
   *            headers: Object<string, string>, result: string | null, warnings: string[]}
   *         | {ok: false, error: string}}
   *   `moves` are in UCI, ready to replay from `startFen`. `evals[i]` is the
   *   `[%eval ...]` given after move i, if there was one, from White's point
   *   of view: "0.35", "-1.2", "#3", "#-2". `result` is the termination
   *   marker if the movetext had one ('1-0', '0-1', '1/2-1/2', '*').
   */
  function readPgn(text) {
    const fail = error => ({ ok: false, error });
    text = String(text || '').replace(/^\uFEFF/, '');  // drop a byte-order mark
    if (!text.trim()) return fail('Paste or type a PGN game.');

    const { headers, movetext, moreGames } = splitHeaders(text);
    const warnings = [];
    if (moreGames) warnings.push('This text holds more than one game; only the first was read.');

    // Start position: the FEN tag if there is one.
    let startFen = START_FEN;
    if (headers.FEN) {
      const r = C.validateFen(headers.FEN);
      if (!r.ok) return fail(`The FEN tag isn't a valid position: ${r.error}`);
      startFen = r.fen;
      warnings.push(...r.warnings);
    }

    const pos = new Position(startFen);
    const moves = [], evals = [];
    let result = null;
    for (const raw of tokenize(movetext)) {
      if (result !== null) break;  // anything after the result isn't part of this game
      if (raw[0] === '{') {        // comment: keep an engine evaluation for the move before it
        const ev = /\[%eval\s+(#?[-+]?\d+(?:\.\d+)?)/.exec(raw);
        if (ev && moves.length) evals[moves.length - 1] = ev[1].replace('+', '');
        continue;
      }
      if (raw === '½-½') { result = '1/2-1/2'; continue; }
      if (RESULTS.includes(raw)) { result = raw; continue; }
      if (/^\$\d+$/.test(raw)) continue;            // NAG, e.g. $1
      if (/^[!?]+$/.test(raw)) continue;            // annotation written apart from its move
      if (raw === 'e.p.') continue;
      const token = raw.replace(/^\d+[.…]+/, '');  // "12." or "12...e5" -> "" or "e5" (but not "0-0")
      if (!token) continue;
      if (token === '--' || token === 'Z0') return fail(`${moveLabel(pos)} ${token}: null moves aren't supported.`);

      const legal = pos.legalMoves();
      const found = matchSan(pos, legal, token);
      if (found.error) return fail(`${moveLabel(pos)} ${token}: ${found.error}.`);
      if (found.warning) warnings.push(found.warning);
      moves.push(pos.uci(found.move));
      pos.make(found.move);
    }

    if (!moves.length && !headers.FEN && !Object.keys(headers).length) {
      return fail('No moves found. A PGN game looks like: 1. e4 e5 2. Nf3 Nc6');
    }
    return { ok: true, startFen, moves, evals, headers, result, warnings };
  }

  // ===================================================================
  // Writing
  // ===================================================================

  /** A game result as core.js reports it ('1-0', '0-1', '½-½') -> PGN ('1/2-1/2'). */
  function pgnResult(result) {
    if (result === DRAW) return '1/2-1/2';
    return RESULTS.includes(result) ? result : '*';
  }

  /** A Date -> PGN's date format, "YYYY.MM.DD". */
  function pgnDate(date) {
    const pad = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}.${pad(date.getMonth() + 1)}.${pad(date.getDate())}`;
  }

  const quote = value => '"' + String(value).replace(/[\\"]/g, '\\$&') + '"';

  /**
   * Write a game as PGN.
   *
   * @param {object} game
   * @param {Object<string, string>} [game.headers]  tags; missing roster tags get "?"
   * @param {string} game.startFen  where the game began
   * @param {string[]} game.sans    the moves in SAN
   * @param {({nag?: number, eval?: string} | undefined)[]} [game.notes]  per move:
   *   a NAG (2 = ?, 4 = ??, 6 = ?!) and/or an engine evaluation from White's
   *   point of view ("0.35", "#-2"), written after it as `$2 {[%eval 0.35]}`
   * @param {string} [game.result]  '1-0', '0-1', '½-½' or '1/2-1/2'; anything else is '*' (unfinished)
   * @returns {string}
   */
  function writePgn({ headers = {}, startFen, sans, notes = [], result }) {
    const res = pgnResult(result);
    const tags = { ...headers, Result: res };

    // Header block: the roster first, then any extras, then the set-up position.
    const lines = SEVEN_TAG_ROSTER.map(name => `[${name} ${quote(tags[name] !== undefined ? tags[name] : '?')}]`);
    for (const [name, value] of Object.entries(tags)) {
      if (!SEVEN_TAG_ROSTER.includes(name) && name !== 'SetUp' && name !== 'FEN') lines.push(`[${name} ${quote(value)}]`);
    }
    if (startFen !== START_FEN) lines.push('[SetUp "1"]', `[FEN ${quote(startFen)}]`);

    // Movetext: numbers before White's moves, and "N..." before Black's
    // when it moves first or follows a comment.
    const start = new Position(startFen);
    let moveNo = start.fullmove, whiteToMove = start.turn === WHITE;
    const tokens = [];
    sans.forEach((san, i) => {
      const prev = notes[i - 1];
      if (whiteToMove) tokens.push(`${moveNo}. ${san}`);
      else tokens.push(i === 0 || (prev && prev.eval) ? `${moveNo}... ${san}` : san);
      const note = notes[i];
      if (note && note.nag) tokens.push('$' + note.nag);
      if (note && note.eval) tokens.push(`{[%eval ${note.eval}]}`);
      if (!whiteToMove) moveNo++;
      whiteToMove = !whiteToMove;
    });
    tokens.push(res);

    // Wrap without splitting a "12. e4" pair.
    const wrapped = [];
    let line = '';
    for (const t of tokens) {
      if (line && line.length + 1 + t.length > LINE_WIDTH) { wrapped.push(line); line = t; }
      else line = line ? line + ' ' + t : t;
    }
    wrapped.push(line);

    return lines.join('\n') + '\n\n' + wrapped.join('\n') + '\n';
  }

  return { readPgn, writePgn, pgnDate, pgnResult };
}

// Node (tests) loads this file with require(); browsers ignore this line.
if (typeof module !== 'undefined') module.exports = ChessPgn;
