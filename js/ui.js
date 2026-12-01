/**
 * @file Board UI and game controller.
 *
 * Owns the game state and everything on screen: the board and pieces,
 * mouse/touch input, the promotion chooser, reviewing earlier positions
 * from the move list, the side panel (moves, evaluation graph,
 * evaluation, controls), the FEN and PGN dialogs and saving the game
 * between visits.
 *
 * Talks to:
 *   - core.js (`ChessCore`) for the rules,
 *   - pgn.js (`ChessPgn`) to read and write whole games,
 *   - engine.js (`createEngineWorker`) for the computer's moves, and
 *   - thinking.js (`ThinkingView`) to draw the engine's lines on the board.
 *
 * ## Flow of a turn
 *   player move -> commitMove() -> afterPositionChange() -> maybeStartEngine()
 *   engine messages -> queue -> pumpThinking() replays them at the chosen
 *   speed -> 'bestmove' -> playEngineMove() -> commitMove() -> ...
 *
 * Everything is inside an IIFE so nothing leaks into the global scope,
 * apart from the `window.chess` console helpers at the end.
 */
(() => {
  'use strict';

  const C = ChessCore();
  const PGN = ChessPgn(C);
  const { Position, WHITE, BLACK, KNIGHT, BISHOP, ROOK, QUEEN, START_FEN, F_CAPTURE,
          PIECE_LETTERS, FILE_CHARS, WHITE_WINS, BLACK_WINS, DRAW,
          SQUARES, colourOf, typeOf, opponent, sideIndex, fileOf, rankOf,
          moveFrom, moveTo, movePromo, moveFlags } = C;

  // ===================================================================
  // Configuration
  // ===================================================================

  /**
   * Difficulty levels, passed to the engine as `opts`. The lower levels
   * search shallowly and add evaluation noise so they make human-looking
   * mistakes; the higher ones are limited only by time (ms).
   */
  const LEVELS = [
    { name: '1 · Beginner', opts: { depth: 1, noise: 220 } },
    { name: '2 · Novice',   opts: { depth: 2, noise: 110 } },
    { name: '3 · Casual',   opts: { depth: 3, noise: 50, time: 800 } },
    { name: '4 · Club',     opts: { depth: 4, noise: 20, time: 1000 } },
    { name: '5 · Strong',   opts: { depth: 6, time: 1500 } },
    { name: '6 · Expert',   opts: { time: 2500 } },
    { name: '7 · Master',   opts: { time: 5000 } },
    { name: '8 · Maximum',  opts: { time: 10000 } },
  ];
  const DEFAULT_LEVEL = 3;

  /** Thinking replay speeds, in lines per second (the slider picks an index). */
  const SPEEDS = [2, 4, 8, 15, 30, 60, 120, 240];
  const DEFAULT_SPEED = 4;

  const ANIM_MS = 260;          // piece slide time; keep in sync with --anim in style.css
  const MIN_ENGINE_MS = 450;    // the computer never replies faster than this
  const DRAG_THRESHOLD_PX = 4;  // pointer travel before a press becomes a drag
  const RESULT_TOAST_MS = 4000; // how long the game-over banner stays up
  /** Background analysis for the evaluation graph: per position, no noise. */
  const ANALYSIS_OPTS = { time: 400, depth: 14 };
  /** The graph's viewBox (see index.html), and the fewest moves it spans. */
  const GRAPH_W = 300, GRAPH_H = 60, GRAPH_MIN_PLIES = 20;
  /**
   * Move grades, by how much a move lowered the mover's winning chances
   * (the eval bar's 0..1 share). The same scale as Lichess: its 0.1 / 0.2
   * / 0.3 on a -1..1 scale.
   */
  const GRADES = [
    { min: 0.15, mark: '??', name: 'Blunder',    nag: 4 },
    { min: 0.10, mark: '?',  name: 'Mistake',    nag: 2 },
    { min: 0.05, mark: '?!', name: 'Inaccuracy', nag: 6 },
  ];
  /** Engine lines kept per move (computer's thinking, analysis lines). */
  const NOTE_PLIES = 10;
  /** Promotion chooser order, top to bottom. */
  const PROMOTION_CHOICES = [QUEEN, ROOK, BISHOP, KNIGHT];

  // ===================================================================
  // Persistence (localStorage)
  // ===================================================================

  const STORAGE_KEYS = {
    fen: 'chess.fen',              // start position of the current game
    moves: 'chess.moves',          // JSON array of UCI moves since then
    player: 'chess.player',        // the colour the human plays
    level: 'chess.level',          // index into LEVELS
    thinking: 'chess.thinking',    // '1' / '0': show the thinking lines
    thinkSpeed: 'chess.thinkSpeed', // index into SPEEDS
    review: 'chess.review',        // JSON {evals, notes}: what the engines said about the saved game
  };

  /**
   * localStorage wrapper that never throws. Storage can be disabled, full,
   * or blocked on file:// pages, and none of that should break the game.
   */
  const store = {
    get(key) {
      try { return localStorage.getItem(key); } catch (_) { return null; }
    },
    set(key, value) {
      try { localStorage.setItem(key, String(value)); } catch (_) { /* not saved; that's fine */ }
    },
  };

  // ===================================================================
  // DOM references
  // ===================================================================

  const $ = id => document.getElementById(id);
  const dom = {
    board: $('board'),
    panel: document.querySelector('.panel'),
    squares: $('squares'),
    pieces: $('pieces'),
    overlay: $('overlay'),
    promo: $('promo'),
    result: $('result'),
    reviewTag: $('review-tag'),
    status: $('status'),
    moves: $('moves'),
    movesWrap: $('moves-wrap'),
    moveNav: $('move-nav'),
    navFirst: $('nav-first'),
    navPrev: $('nav-prev'),
    navNext: $('nav-next'),
    navLast: $('nav-last'),
    level: $('level'),
    side: $('side'),
    topBar: $('top-bar'),
    bottomBar: $('bottom-bar'),
    // evaluation panel
    evalVal: $('eval-val'),
    evalMeta: $('eval-meta'),
    pv: $('pv'),
    graph: $('graph'),
    graphArea: $('graph-area'),
    graphLine: $('graph-line'),
    graphCursor: $('graph-cursor'),
    graphHover: $('graph-hover'),
    graphReadout: $('graph-readout'),
    evalBar: $('eval-bar'),
    evalFill: $('eval-fill'),
    evalLabel: $('eval-label'),
    // thinking controls
    thinkingControls: document.querySelector('.thinking-controls'),
    showThinking: $('show-thinking'),
    thinkSpeed: $('think-speed'),
    thinkSpeedLabel: $('think-speed-label'),
    thinkCount: $('think-count'),
    skip: $('skip'),
    // FEN dialog
    fenDialog: $('fen-dialog'),
    fenForm: $('fen-form'),
    fenInput: $('fen-input'),
    fenMsg: $('fen-msg'),
    fenSide: $('fen-side'),
    fenLoad: $('fen-load'),
    fenCopy: $('fen-copy'),
    // PGN dialog
    pgnDialog: $('pgn-dialog'),
    pgnForm: $('pgn-form'),
    pgnInput: $('pgn-input'),
    pgnMsg: $('pgn-msg'),
    pgnSide: $('pgn-side'),
    pgnLoad: $('pgn-load'),
    pgnCopy: $('pgn-copy'),
  };

  // ===================================================================
  // State
  // ===================================================================

  /**
   * The game. `pos` always holds the current position, with every move in
   * `history` made on it, so takebacks are just `pos.unmake()`.
   */
  const state = {
    startFen: START_FEN,  // where this game began (the initial position, or a loaded FEN)
    pos: new Position(),
    /**
     * The moves played. Computer moves also carry `think`: the computer's
     * own search that chose them. A human move can carry `judge`: the
     * computer's verdict on it, from the search for its reply (see
     * judgeLastMove()). Both are saved with the game.
     * @type {{move: number, san: string, uci: string, think?: Think, judge?: Judge}[]}
     */
    history: [],
    legal: [],            // legal moves in `pos`, cached
    player: WHITE,        // the human's colour
    orientation: WHITE,   // the colour at the bottom of the board
    level: DEFAULT_LEVEL,
    selected: -1,         // selected square, or -1
    over: null,           // `pos.status()` result once the game has ended
    engineBusy: false,    // a search is running or being replayed
    engineStart: 0,       // performance.now() when it started
    searchId: 0,          // increments per search; stale messages are ignored
    searchNoisy: false,   // the running search adds noise (lower levels): its scores aren't trusted for grading
    /** @type {Worker | null} */
    worker: null,
    info: null,           // latest 'info' from the engine, plus side and ply
    promo: null,          // {from, to} while the promotion chooser is open
    view: null,           // while reviewing: how many moves the shown position has; null = live game
    viewPos: null,        // the position being reviewed (null when live)
    /**
     * While stepping through an engine line from a move note: it branches
     * off the game after `base` moves (`view` = base), and `idx` of its
     * moves are shown. null otherwise.
     * @type {{key: string, base: number, moves: number[], sans: string[], idx: number} | null}
     */
    line: null,
  };

  /** Piece <img> elements by square. Replaced wholesale by syncPieces(). */
  let pieceEls = new Map();
  /** Square <div> elements by square. */
  const squareEls = new Map();
  /** Per-element timers that clear the `moving` class after a slide. */
  const movingTimers = new WeakMap();
  /** The drag in progress, or null. */
  let drag = null;
  /** Square highlighted as the drop target, or -1. */
  let hoverSq = -1;
  let resultTimer = 0;

  /**
   * Thinking replay. Engine messages are queued and replayed at the chosen
   * speed. The computer's move is only played once the queue is empty.
   */
  const think = {
    enabled: true,
    speed: DEFAULT_SPEED,  // index into SPEEDS
    queue: [],
    timer: 0,              // pending replay timeout
    skipping: false,       // flush the rest of the queue instantly
    view: new ThinkingView(dom.overlay, sq => displayXY(sq)),
  };

  /**
   * Evaluation graph. A second engine worker scores every position of the
   * game, one at a time, while the main engine is idle (so it never slows
   * the computer's play).
   */
  const graph = {
    /**
     * Per ply (0 = start position), once scored, from White's point of
     * view: {share, text}, plus `best` (UCI) and `san` (the engine's line
     * from there) when the analysis worker scored it. Saved with the game.
     * @type {Analysis[]}
     */
    evals: [],
    /** @type {Worker | null} */
    worker: null,
    job: null,      // {id, ply, key, side}: the position being scored
    jobId: 0,
    hover: -1,      // ply under the pointer, or -1
    pressed: false, // pointer held down on the graph (scrubbing)
  };

  /**
   * @typedef {{share: number, text: string, best?: string, san?: string[]}} Analysis
   * @typedef {{share: number, text: string, depth: number, nodes: number, time: number,
   *            pv: string[], san: string[], noisy: boolean}} Think
   *   the computer's last completed depth: score (White's view) and line, starting with its move
   * @typedef {{before: {share: number, text: string}, after: {share: number, text: string},
   *            expected: string, expectedSan: string, san: string[], depth: number}} Judge
   *   scores before (what the computer expected) and after the move, White's view;
   *   `san` is the computer's line in reply
   */

  /** Move list: which moves have their note row open (history indexes). */
  const notes = {
    open: new Set(),
    renderedLen: -1,
    /** The engine lines in the open notes, by key ("<move>:think" etc.): {base, sans}. Rebuilt each render. */
    lines: new Map(),
  };

  /** Evaluation bar contents. */
  const bar = { white: 0.5, text: '0.0', isResult: false };

  // ===================================================================
  // Small helpers
  // ===================================================================

  /** Piece -> image code used in /pieces, e.g. "wN", "bQ". */
  const pieceCode = piece => (colourOf(piece) === BLACK ? 'b' : 'w') + PIECE_LETTERS[typeOf(piece)];
  const pieceSrc = code => `pieces/${code}.svg`;
  const colourName = colour => colour === WHITE ? 'White' : 'Black';

  /** The side to move in the game's start position. */
  function startSide() {
    return state.startFen.split(' ')[1] === 'b' ? BLACK : WHITE;
  }

  /**
   * Absolute ply of the start position, counted from the first move of a
   * normal game. Comes from the FEN's move number and side to move. Used to
   * number moves when a game starts from a loaded position.
   */
  function startPly() {
    const fields = state.startFen.split(' ');
    return ((parseInt(fields[5], 10) || 1) - 1) * 2 + (fields[1] === 'b' ? 1 : 0);
  }

  /** True while the board shows an earlier position from the move list. */
  const reviewing = () => state.view !== null;
  /** True while the board shows a position from an engine line (a kind of reviewing). */
  const inLine = () => state.line !== null;
  /** The position on the board: the reviewed one, or the live game. */
  const shownPos = () => reviewing() ? state.viewPos : state.pos;
  /** How many moves of `history` the board is showing. */
  const shownPly = () => reviewing() ? state.view : state.history.length;

  /** Move `i` of the history as text, e.g. "12. Nf3" or "12… Nf6". */
  function moveLabel(i) {
    const ply = startPly() + i, num = (ply >> 1) + 1;
    return `${num}${ply % 2 ? '…' : '.'} ${state.history[i].san}`;
  }

  // ===================================================================
  // Board geometry
  // ===================================================================

  /** 0x88 square -> on-screen [column, row], 0..7 from the top left. */
  function displayXY(sq) {
    const f = fileOf(sq), r = rankOf(sq);
    return state.orientation === WHITE ? [f, 7 - r] : [7 - f, r];
  }

  /** On-screen [column, row] -> 0x88 square. */
  function sqFromXY(x, y) {
    return state.orientation === WHITE ? (7 - y) * 16 + x : y * 16 + (7 - x);
  }

  /** CSS transform that puts a piece on `sq` (each piece is one square in size). */
  function transformFor(sq) {
    const [x, y] = displayXY(sq);
    return `translate(${x * 100}%, ${y * 100}%)`;
  }

  /** Square under a viewport point, or -1 if it's off the board. */
  function sqAtPoint(clientX, clientY) {
    const rect = dom.board.getBoundingClientRect();
    const x = Math.floor((clientX - rect.left) / rect.width * 8);
    const y = Math.floor((clientY - rect.top) / rect.height * 8);
    if (x < 0 || x > 7 || y < 0 || y > 7) return -1;
    return sqFromXY(x, y);
  }

  // ===================================================================
  // Squares and highlights
  // ===================================================================

  /** (Re)create the 64 square elements for the current orientation. */
  function buildSquares() {
    dom.squares.textContent = '';
    squareEls.clear();
    for (const sq of SQUARES) {
      const [x, y] = displayXY(sq);
      const el = document.createElement('div');
      el.className = 'sq' + ((rankOf(sq) + fileOf(sq)) % 2 === 0 ? ' dark' : '');
      el.style.left = x * 12.5 + '%';
      el.style.top = y * 12.5 + '%';
      // Coordinates along the left and bottom edges.
      if (x === 0) el.append(coordLabel('rank', rankOf(sq) + 1));
      if (y === 7) el.append(coordLabel('file', FILE_CHARS[fileOf(sq)]));
      dom.squares.append(el);
      squareEls.set(sq, el);
    }
  }

  function coordLabel(cls, text) {
    const span = document.createElement('span');
    span.className = 'coord ' + cls;
    span.textContent = text;
    return span;
  }

  /** Mark the last move, the selection and its targets, and a king in check. */
  function renderHighlights() {
    for (const el of squareEls.values()) el.classList.remove('last', 'selected', 'target', 'capture', 'check');

    const line = state.line;
    const last = line && line.idx ? line.moves[line.idx - 1]
                                  : (state.history[shownPly() - 1] || {}).move;
    if (last) {
      squareEls.get(moveFrom(last)).classList.add('last');
      squareEls.get(moveTo(last)).classList.add('last');
    }
    if (state.selected >= 0) {
      squareEls.get(state.selected).classList.add('selected');
      for (const m of state.legal) {
        if (moveFrom(m) !== state.selected) continue;
        const el = squareEls.get(moveTo(m));
        el.classList.add('target');
        if (moveFlags(m) & F_CAPTURE) el.classList.add('capture');
      }
    }
    const pos = shownPos();
    if (pos.inCheck()) {
      squareEls.get(pos.kings[sideIndex(pos.turn)]).classList.add('check');
    }
    dom.board.classList.toggle('can-move', playerCanMove());
    dom.board.classList.toggle('reviewing', reviewing());
    dom.panel.classList.toggle('reviewing', reviewing());  // hides the live-only sections
    dom.board.classList.toggle('in-line', inLine());
    dom.reviewTag.classList.toggle('in-line', inLine());
    dom.reviewTag.hidden = !reviewing();
    if (line) {
      const where = line.idx ? lineMoveLabel(line.idx - 1) : 'start of line';
      dom.reviewTag.textContent = `Engine line: ${where} (${line.idx}/${line.moves.length}) · back to game ›`;
    } else if (reviewing()) {
      const where = state.view === 0 ? 'start position' : moveLabel(state.view - 1);
      dom.reviewTag.textContent = `Viewing ${where} · back to game ›`;
    }
  }

  /** Highlight the square a dragged piece is over (-1 for none). */
  function setHover(sq) {
    if (sq === hoverSq) return;
    if (hoverSq >= 0) squareEls.get(hoverSq).classList.remove('hover');
    hoverSq = sq;
    if (sq >= 0) squareEls.get(sq).classList.add('hover');
  }

  // ===================================================================
  // Pieces
  // ===================================================================

  /** Put a piece element on `sq`, sliding there if `animate`, or jumping. */
  function setPos(el, sq, animate) {
    el.classList.remove('dragging');
    const transform = transformFor(sq);
    if (!animate) {
      el.classList.add('no-anim');
      el.style.transform = transform;
      void el.offsetWidth;  // force a reflow so the jump is applied before transitions return
      el.classList.remove('no-anim');
    } else if (el.style.transform !== transform) {
      el.classList.add('moving');  // keeps it above other pieces while it slides
      el.style.transform = transform;
      clearTimeout(movingTimers.get(el));
      movingTimers.set(el, setTimeout(() => el.classList.remove('moving'), ANIM_MS + 30));
    }
  }

  function createPiece(code, sq, fadeIn) {
    const el = document.createElement('img');
    el.className = 'piece';
    el.src = pieceSrc(code);
    el.alt = '';
    el.draggable = false;  // we do our own dragging
    el.dataset.code = code;
    el.style.transform = transformFor(sq);
    if (fadeIn) el.classList.add('fading', 'no-anim');
    dom.pieces.append(el);
    if (fadeIn) {
      void el.offsetWidth;  // commit the faded state, then transition to visible
      el.classList.remove('no-anim', 'fading');
    }
    return el;
  }

  /** Remove a piece element. Animated: fade it out once the capturer has nearly arrived. */
  function removePiece(el, animate) {
    if (!animate) { el.remove(); return; }
    setTimeout(() => el.classList.add('fading'), ANIM_MS * 0.45);
    setTimeout(() => el.remove(), ANIM_MS * 0.45 + 220);
  }

  /**
   * Make the piece elements match the board shown (see shownPos()).
   *
   * Elements are reused rather than rebuilt, so any change (a move, a
   * takeback, a flip) animates. Matching goes in this order:
   *   1. `hint` ({from, to}, the move just played): that element slides,
   *      and anything on the target square is captured;
   *   2. elements already on a square with the right piece stay;
   *   3. every other square takes the nearest unused element of the same
   *      piece, or a new element fades in;
   *   4. leftover elements fade out.
   * A promoted pawn arrives as its old self and swaps image as it lands.
   */
  function syncPieces(hint, animate = true) {
    const b = shownPos().board;
    const unused = new Map(pieceEls);  // square -> element not yet placed
    const next = new Map();
    const placements = [];             // [element, square, code]

    // 1. The move just played.
    if (hint && unused.has(hint.from) && b[hint.to]) {
      const el = unused.get(hint.from);
      unused.delete(hint.from);
      const victim = unused.get(hint.to);
      if (victim) { unused.delete(hint.to); removePiece(victim, animate); }
      next.set(hint.to, el);
      placements.push([el, hint.to, pieceCode(b[hint.to])]);
    }

    // 2. Pieces that haven't moved.
    const needed = [];
    for (const sq of SQUARES) {
      const piece = b[sq];
      if (!piece || next.has(sq)) continue;
      const code = pieceCode(piece), el = unused.get(sq);
      if (el && el.dataset.code === code) {
        next.set(sq, el);
        unused.delete(sq);
        placements.push([el, sq, code]);
      } else needed.push(sq);
    }

    // 3. Fill the rest from the nearest matching spare element.
    for (const sq of needed) {
      const code = pieceCode(b[sq]);
      let bestSq = -1, bestDist = Infinity;
      for (const [from, el] of unused) {
        if (el.dataset.code !== code) continue;
        const dist = Math.abs(fileOf(from) - fileOf(sq)) + Math.abs(rankOf(from) - rankOf(sq));
        if (dist < bestDist) { bestDist = dist; bestSq = from; }
      }
      if (bestSq >= 0) {
        const el = unused.get(bestSq);
        unused.delete(bestSq);
        next.set(sq, el);
        placements.push([el, sq, code]);
      } else {
        next.set(sq, createPiece(code, sq, animate));
      }
    }

    // 4. Anything left over has gone.
    for (const el of unused.values()) removePiece(el, animate);

    for (const [el, sq, code] of placements) {
      if (el.dataset.code !== code) {  // promotion: swap the image as it lands
        el.dataset.code = code;
        setTimeout(() => { el.src = pieceSrc(code); }, animate ? ANIM_MS * 0.7 : 0);
      }
      setPos(el, sq, animate);
    }
    pieceEls = next;
  }

  // ===================================================================
  // Pointer input (click-click or drag)
  // ===================================================================

  function playerCanMove() {
    return !state.over && !state.engineBusy && !state.promo && !reviewing() && state.pos.turn === state.player;
  }

  function select(sq) {
    state.selected = sq;
    renderHighlights();
  }

  function hasMovesFrom(sq) {
    return state.legal.some(m => moveFrom(m) === sq);
  }

  /** Press on one of our pieces: select it and get ready to drag. Elsewhere: try a move to that square. */
  function onPointerDown(e) {
    if (e.button !== 0 || !playerCanMove()) return;
    const sq = sqAtPoint(e.clientX, e.clientY);
    if (sq < 0) return;
    const piece = state.pos.board[sq];

    if (piece && colourOf(piece) === state.pos.turn) {
      e.preventDefault();
      const wasSelected = state.selected === sq;
      select(sq);
      if (!hasMovesFrom(sq)) return;
      drag = { sq, el: pieceEls.get(sq), x0: e.clientX, y0: e.clientY, moved: false, wasSelected, id: e.pointerId };
      dom.board.setPointerCapture(e.pointerId);
    } else if (state.selected >= 0) {
      // Second click of a click-click move.
      if (!tryUserMove(state.selected, sq, false)) select(-1);
    }
  }

  /** Once the pointer has moved past the threshold, the piece follows it. */
  function onPointerMove(e) {
    if (!drag || e.pointerId !== drag.id) return;
    if (!drag.moved) {
      if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < DRAG_THRESHOLD_PX) return;
      drag.moved = true;
      drag.el.classList.add('dragging');
      dom.board.classList.add('dragging');
    }
    const rect = dom.board.getBoundingClientRect(), size = rect.width / 8;
    drag.el.style.transform =
      `translate(${e.clientX - rect.left - size / 2}px, ${e.clientY - rect.top - size / 2}px) scale(1.08)`;
    const over = sqAtPoint(e.clientX, e.clientY);
    setHover(over >= 0 && over !== drag.sq ? over : -1);
  }

  /** Drop the piece: play the move if legal, otherwise slide it back. */
  function endDrag(e, cancelled) {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    dom.board.classList.remove('dragging');
    setHover(-1);
    if (!d.moved) {
      if (d.wasSelected) select(-1);  // a second click on the same piece deselects it
      return;
    }
    const to = cancelled ? -1 : sqAtPoint(e.clientX, e.clientY);
    if (to >= 0 && to !== d.sq && tryUserMove(d.sq, to, true)) return;
    setPos(d.el, d.sq, true);  // slide back home
    if (to !== d.sq) select(-1);
  }

  /**
   * Play from -> to if it's legal. Several matches means a promotion, so
   * the chooser opens.
   * @param {boolean} dragged  the piece is already on the target square
   * @returns {boolean} whether the input was accepted
   */
  function tryUserMove(from, to, dragged) {
    const candidates = state.legal.filter(m => moveFrom(m) === from && moveTo(m) === to);
    if (!candidates.length) return false;
    if (candidates.length > 1) { showPromotion(from, to, candidates, dragged); return true; }
    commitMove(candidates[0], !dragged);
    return true;
  }

  // ===================================================================
  // Promotion chooser
  // ===================================================================

  /** The pawn moves to the promotion square and a column of choices opens from it. */
  function showPromotion(from, to, candidates, dragged) {
    setPos(pieceEls.get(from), to, !dragged);
    state.promo = { from, to };
    state.selected = -1;
    renderHighlights();

    const [x, y] = displayXY(to);
    const dir = y === 0 ? 1 : -1;  // grow down from the top edge, or up from the bottom
    const colour = state.pos.turn === WHITE ? 'w' : 'b';
    dom.promo.textContent = '';
    PROMOTION_CHOICES.forEach((type, i) => {
      const move = candidates.find(m => movePromo(m) === type);
      const btn = document.createElement('button');
      btn.style.left = x * 12.5 + '%';
      btn.style.top = (y + i * dir) * 12.5 + '%';
      const img = document.createElement('img');
      img.src = pieceSrc(colour + PIECE_LETTERS[type]);
      img.alt = PIECE_LETTERS[type];
      btn.append(img);
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        hidePromotion();
        commitMove(move, true);
      });
      dom.promo.append(btn);
    });
    dom.promo.hidden = false;
  }

  function hidePromotion() {
    dom.promo.hidden = true;
    dom.promo.textContent = '';
    state.promo = null;
  }

  /** A click on the backdrop (not a button) cancels, and the pawn slides back. */
  function onPromotionBackdropClick(e) {
    if (e.target !== dom.promo) return;
    hidePromotion();
    syncPieces(null, true);
    renderHighlights();
  }

  // ===================================================================
  // Game flow
  // ===================================================================

  /**
   * Play a legal move (from either side) and update everything.
   * @param {object} [extra]  more fields for its history entry, e.g. `think`
   */
  function commitMove(m, animate, extra) {
    const pos = state.pos;
    const san = pos.san(m, state.legal);  // SAN must be worked out before the move is made
    pos.make(m);
    state.history.push({ move: m, san, uci: pos.uci(m), ...extra });
    state.selected = -1;
    afterPositionChange({ from: moveFrom(m), to: moveTo(m) }, animate);
  }

  // ===================================================================
  // Reviewing earlier positions
  // ===================================================================

  /**
   * Show the position after the first `ply` moves of the game (0 = the
   * start position). Showing the latest move returns to the live game.
   * While reviewing, the board can't be played on; the game itself carries
   * on underneath (the computer can still reply).
   */
  function showPly(ply) {
    const len = state.history.length;
    ply = Math.max(0, Math.min(len, ply));
    const prev = shownPly();
    const leavingLine = inLine();
    state.line = null;
    if (ply === prev && !leavingLine) return;
    if (state.promo) hidePromotion();
    state.selected = -1;
    if (ply === len) {
      exitReview();
    } else {
      state.view = ply;
      state.viewPos = positionAt(ply);
    }
    // One step forward slides the moving piece; anything else just matches up.
    const step = ply === prev + 1 && !leavingLine ? state.history[prev].move : 0;
    syncPieces(step ? { from: moveFrom(step), to: moveTo(step) } : null, true);
    renderHighlights();
    renderMoves();
    updateStatus();
  }

  /** A fresh Position after the first `ply` moves of the game. */
  function positionAt(ply) {
    const pos = new Position(state.startFen);
    for (let i = 0; i < ply; i++) pos.make(state.history[i].move);
    return pos;
  }

  /** Go back to showing the live game (no redraw). */
  function exitReview() {
    state.view = null;
    state.viewPos = null;
    state.line = null;
  }

  // ===================================================================
  // Stepping through engine lines
  // ===================================================================

  /**
   * Show an engine line from a move note (see notes.lines) on the board,
   * with its first `idx` moves played. The line is copied, so it stays
   * put while the notes update. Its SAN is matched against the legal
   * moves; it came from our own engine, so it should all match, but it
   * stops at anything that doesn't.
   */
  function enterLine(key, idx) {
    const src = notes.lines.get(key);
    if (!src) return;
    const pos = positionAt(src.base), moves = [];
    for (const san of src.sans) {
      const legal = pos.legalMoves();
      const m = legal.find(mv => pos.san(mv, legal) === san);
      if (!m) break;
      moves.push(m);
      pos.make(m);
    }
    if (!moves.length) return;
    if (state.promo) hidePromotion();
    state.selected = -1;
    // Within the same line, a click is a step (and slides one move); else redraw.
    const same = state.line && state.line.key === key && state.line.base === src.base;
    const from = same ? state.line.idx : -1;
    state.view = src.base;
    state.line = { key, base: src.base, moves, sans: src.sans.slice(0, moves.length), idx: Math.max(from, 0) };
    showLineMove(Math.max(1, Math.min(idx, moves.length)), from);
  }

  /** Show move `idx` of the current line (0 = where it branches off). */
  function showLineMove(idx, from = state.line.idx) {
    const line = state.line;
    idx = Math.max(0, Math.min(line.moves.length, idx));
    if (idx === from) return;
    line.idx = idx;
    const pos = positionAt(line.base);
    for (let k = 0; k < idx; k++) pos.make(line.moves[k]);
    state.viewPos = pos;
    // One step forward slides the moving piece; anything else just matches up.
    const step = idx === from + 1 ? line.moves[from] : 0;
    syncPieces(step ? { from: moveFrom(step), to: moveTo(step) } : null, true);
    renderHighlights();
    renderMoves();
    updateStatus();
  }

  /** Move `k` of the current line as text, e.g. "13. Bg5". */
  function lineMoveLabel(k) {
    const line = state.line, ply = startPly() + line.base + k, num = (ply >> 1) + 1;
    return `${num}${ply % 2 ? '…' : '.'} ${line.sans[k]}`;
  }

  /**
   * Move-list navigation, from the buttons and keys. In a line, back and
   * forward step through it, "first" goes to where it branches off, and
   * "leave" returns to that move of the game; otherwise they step through
   * the game. "last" always returns to the live game.
   * @param {'first' | 'prev' | 'next' | 'last' | 'leave'} where
   */
  function navigate(where) {
    const line = state.line;
    if (where === 'last') showPly(state.history.length);
    else if (line && where === 'leave') showPly(line.base);
    else if (line) showLineMove(where === 'first' ? 0 : line.idx + (where === 'next' ? 1 : -1));
    else if (where === 'first') showPly(0);
    else if (where === 'prev' || where === 'next') showPly(shownPly() + (where === 'next' ? 1 : -1));
  }

  /**
   * Run after anything changes the position: work out the new legal moves
   * and game status, redraw, save, and start the engine if it is its turn.
   * @param {{from: number, to: number} | null} hint  the move just played, for syncPieces
   */
  function afterPositionChange(hint, animate) {
    state.legal = state.pos.legalMoves();
    const status = state.pos.status(state.legal);
    state.over = status.over ? status : null;
    syncPieces(reviewing() ? null : hint, animate);  // a reviewed board stays put
    renderHighlights();
    renderMoves();
    updateStatus();
    updatePlayerBars();
    saveGame();
    updateEvalBarForState();
    if (state.over) showResult(); else hideResult();
    maybeStartEngine();
    pumpAnalysis();  // after the engine: analysis waits while it is busy
  }

  /**
   * Start a new game from `fen`, or from the initial position, optionally
   * with `moves` (UCI) already played (a loaded PGN), and `evals` for them
   * (the PGN's `[%eval]` comments, see readPgn), which save analysing them.
   */
  function newGame(fen, moves = [], evals = []) {
    cancelEngine();
    hidePromotion();
    exitReview();
    state.startFen = typeof fen === 'string' ? fen : START_FEN;
    state.pos = new Position(state.startFen);
    state.history = [];
    graph.evals = [];
    notes.open.clear();
    replayMoves(moves);
    state.history.forEach((h, i) => {
      const score = parsePgnEval(evals[i]);
      if (score) graph.evals[i + 1] = { share: scoreToBar(score, WHITE)[0], text: formatScore(score, WHITE) };
    });
    state.selected = -1;
    state.info = null;
    renderInfo();
    afterPositionChange(null, true);
  }

  /** Take back to just before the player's latest move (and the computer's reply). */
  function takeBack() {
    if (state.promo) hidePromotion();
    cancelEngine();
    exitReview();
    const history = state.history;
    // Find the player's latest move. Moves alternate colours from startSide().
    const first = startSide();
    let i = history.length - 1;
    while (i >= 0 && (i % 2 === 0 ? first : opponent(first)) !== state.player) i--;
    if (i < 0) { afterPositionChange(null, true); return; }  // nothing of ours to take back

    while (history.length > i) { state.pos.unmake(); history.pop(); }
    graph.evals.length = Math.min(graph.evals.length, history.length + 1);
    for (const j of notes.open) if (j >= history.length) notes.open.delete(j);
    state.selected = -1;
    state.info = null;
    renderInfo();
    afterPositionChange(null, true);
  }

  /** Set which colour the human plays; the board turns so it is at the bottom. */
  function applyPlayer(colour) {
    state.player = colour;
    state.orientation = colour;
    store.set(STORAGE_KEYS.player, colour);
    renderSideButtons();
    buildSquares();
  }

  /** The White / Black buttons: switch sides mid-game. */
  function setPlayer(colour) {
    if (state.player === colour) return;
    cancelEngine();
    applyPlayer(colour);
    syncPieces(null, true);
    renderEvalBar();
    renderHighlights();
    updateStatus();
    updatePlayerBars();
    maybeStartEngine();  // it may now be the computer's turn
    pumpAnalysis();
  }

  /** Start a new game from a FEN (plus any moves from a PGN), with the human playing `side`. */
  function loadPosition(fen, side, moves = [], evals = []) {
    cancelEngine();
    applyPlayer(side);
    newGame(fen, moves, evals);
  }

  /**
   * Play UCI `moves` onto the current game, without animation or engine.
   * Stops at the first one that isn't legal.
   */
  function replayMoves(moves) {
    for (const uci of moves) {
      const m = state.pos.moveFromUci(uci);
      if (!m) break;
      const san = state.pos.san(m);
      state.pos.make(m);
      state.history.push({ move: m, san, uci });
    }
  }

  /** Turn the board round (display only; who plays which colour doesn't change). */
  function flipBoard() {
    state.orientation = opponent(state.orientation);
    buildSquares();
    syncPieces(null, true);
    think.view.redraw();
    renderEvalBar();
    renderGraph();
    renderHighlights();
    updatePlayerBars();
    if (state.promo) { hidePromotion(); syncPieces(null, true); }
  }

  // ===================================================================
  // Engine
  // ===================================================================

  function ensureWorker() {
    if (!state.worker) {
      state.worker = createEngineWorker();
      state.worker.onmessage = onEngineMessage;
    }
    return state.worker;
  }

  /** If it's the computer's turn, start a search. */
  function maybeStartEngine() {
    if (state.over || state.engineBusy || state.pos.turn === state.player) return;
    state.engineBusy = true;
    state.engineStart = performance.now();
    const id = ++state.searchId;
    state.searchNoisy = !!LEVELS[state.level].opts.noise;
    // Send the start position plus the moves so the engine can see repetitions.
    ensureWorker().postMessage({
      cmd: 'go', id, fen: state.startFen,
      moves: state.history.map(h => h.uci),
      opts: { ...LEVELS[state.level].opts, lines: think.enabled },
    });
    resetThinking();
    updateStatus();
    renderHighlights();
  }

  /**
   * Abandon any search. Bumping `searchId` makes late messages stale. A
   * running search can't be stopped by message (it is synchronous), so the
   * worker is terminated and a fresh one is made next time.
   */
  function cancelEngine() {
    state.searchId++;
    resetThinking();
    if (state.engineBusy && state.worker) {
      state.worker.terminate();
      state.worker = null;
    }
    state.engineBusy = false;
  }

  function onEngineMessage(e) {
    const msg = e.data;
    if (msg.id !== state.searchId) return;  // from a cancelled search
    think.queue.push(msg);
    pumpThinking();
  }

  /**
   * Play the engine's move, but never sooner than MIN_ENGINE_MS after the
   * search started, so instant replies don't feel abrupt.
   */
  function playEngineMove(msg) {
    const id = msg.id;
    const wait = Math.max(0, MIN_ENGINE_MS - (performance.now() - state.engineStart));
    setTimeout(() => {
      if (id !== state.searchId) return;  // cancelled while we waited
      state.engineBusy = false;
      think.view.clear(true);
      updateThinkCount();
      updateSkipButton();
      const m = msg.move && state.pos.moveFromUci(msg.move, state.legal);
      if (m) commitMove(m, true, { think: thinkRecord(id) }); else updateStatus();
    }, wait);
  }

  /** The search's last completed depth, to keep with the move it chose. */
  function thinkRecord(id) {
    const info = state.info;
    if (!info || info.id !== id || !info.score) return undefined;
    const [share] = scoreToBar(info.score, info.side);
    return {
      share, text: formatScore(info.score, info.side),
      depth: info.depth, nodes: info.nodes, time: info.time,
      pv: info.pv.slice(0, NOTE_PLIES), san: info.san.slice(0, NOTE_PLIES),
      noisy: state.searchNoisy,
    };
  }

  /**
   * Judge the human's last move with the computer's search for its reply.
   * Its previous search (kept on the move before) ended with a score and a
   * line that included the reply it expected; this search scores the
   * position the human actually made. Called on each depth, so the verdict
   * firms up as the search deepens. Only when neither search had noise
   * (at the lower levels the scores are too rough to grade with; the
   * background analysis grades those moves instead).
   */
  function judgeLastMove(info) {
    const j = state.history.length - 1;
    const prev = j > 0 && state.history[j - 1].think;
    if (state.searchNoisy || !prev || prev.noisy || prev.pv.length < 2 || !info.score ||
        prev.pv[0] !== state.history[j - 1].uci) return;
    const [share] = scoreToBar(info.score, info.side);
    state.history[j].judge = {
      before: { share: prev.share, text: prev.text },
      after: { share, text: formatScore(info.score, info.side) },
      expected: prev.pv[1], expectedSan: prev.san[1],
      san: info.san.slice(0, NOTE_PLIES), depth: info.depth,
    };
    renderMoves();
    saveReview();
  }

  // ===================================================================
  // Thinking replay
  // ===================================================================

  /**
   * Work through queued engine messages. 'info' and 'bestmove' are handled
   * at once. Each 'line' is drawn, then the replay waits one interval
   * (1 / speed) before the next, unless we're skipping. So 'bestmove' is
   * only reached once every line before it has been shown.
   */
  function pumpThinking() {
    if (think.timer) return;  // a wait is in progress; it will call back
    while (think.queue.length) {
      const msg = think.queue.shift();
      if (msg.type === 'info') {
        state.info = { ...msg, side: state.pos.turn, ply: startPly() + state.history.length };
        renderInfo();
        judgeLastMove(state.info);
        if (think.enabled) think.view.setPv(msg.pv);
      } else if (msg.type === 'line') {
        if (!think.enabled) continue;
        const instant = think.skipping;
        const interval = 1000 / SPEEDS[think.speed];
        think.view.addLine(msg.moves, instant ? 0 : Math.min(interval * 0.85, 900));
        updateThinkCount();
        if (!instant) {
          think.timer = setTimeout(() => { think.timer = 0; pumpThinking(); }, interval);
          return;
        }
      } else if (msg.type === 'bestmove') {
        playEngineMove(msg);
      }
    }
    updateSkipButton();
  }

  /** Clear the queue and the drawn lines (at the start or cancel of a search). */
  function resetThinking() {
    clearTimeout(think.timer);
    think.timer = 0;
    think.queue.length = 0;
    think.skipping = false;
    think.view.clear(false);
    updateThinkCount();
    updateSkipButton();
  }

  /** Skip: show the rest of the lines at once and play the move as soon as it's ready. */
  function skipThinking() {
    if (!state.engineBusy) return;
    think.skipping = true;
    clearTimeout(think.timer);
    think.timer = 0;
    pumpThinking();
  }

  function setThinkingEnabled(on) {
    think.enabled = on;
    dom.showThinking.checked = on;
    dom.thinkingControls.classList.toggle('thinking-off', !on);
    dom.panel.classList.toggle('thinking-off', !on);  // hides the engine readout and the graph
    store.set(STORAGE_KEYS.thinking, on ? '1' : '0');
    if (!on) {
      think.view.clear(true);
      skipThinking();  // don't keep the move waiting behind lines nobody sees
      updateThinkCount();
    } else {
      pumpAnalysis();  // catch the graph up on what was missed
    }
    updateSkipButton();
  }

  function setThinkSpeed(index) {
    think.speed = index;
    dom.thinkSpeed.value = index;
    dom.thinkSpeedLabel.textContent = SPEEDS[index] + ' / sec';
    store.set(STORAGE_KEYS.thinkSpeed, index);
  }

  function updateThinkCount() {
    const n = think.view.count;
    dom.thinkCount.textContent = n ? n + (n === 1 ? ' line' : ' lines') : '';
  }

  function updateSkipButton() {
    dom.skip.disabled = !(state.engineBusy && think.enabled && !think.skipping);
  }

  // ===================================================================
  // Side panel: move list
  // ===================================================================

  /** Create an element with a class and text. */
  function makeEl(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  /** The colour that played move `j` of the history. */
  const moverOf = j => j % 2 ? opponent(startSide()) : startSide();

  /**
   * What the engines make of move `j`, or null if nothing yet. Uses the
   * computer's live verdict (`judge`) if there is one, otherwise the
   * background analysis of the positions before and after it.
   * @returns {{source: 'search' | 'analysis', before: {share: number, text: string},
   *            after: {share: number, text: string}, best?: string, bestSan?: string,
   *            san?: string[], depth?: number, isBest: boolean, drop: number,
   *            grade: typeof GRADES[number] | undefined} | null}
   */
  function moveReview(j) {
    const h = state.history[j];
    let r;
    if (h.judge) {
      const jd = h.judge;
      r = { source: 'search', before: jd.before, after: jd.after, best: jd.expected,
            bestSan: jd.expectedSan, san: jd.san, depth: jd.depth };
    } else {
      const a = graph.evals[j], b = graph.evals[j + 1];
      if (!a || !b) return null;
      r = { source: 'analysis', before: a, after: b, best: a.best, bestSan: a.san && a.san[0], san: b.san };
    }
    // Winning chances are White's share; turn them round for Black.
    const mine = share => moverOf(j) === WHITE ? share : 1 - share;
    r.isBest = r.best === h.uci;
    r.drop = mine(r.before.share) - mine(r.after.share);
    r.grade = r.isBest ? undefined : GRADES.find(g => r.drop >= g.min);
    return r;
  }

  /** SAN moves -> "12… Nf6 13. Bg5 h6", the first being played at absolute `ply`. */
  function formatLine(sans, ply) {
    return sans.map((san, k) => {
      const num = (ply >> 1) + 1, p = ply++;
      return p % 2 === 0 ? `${num}. ${san}` : k === 0 ? `${num}… ${san}` : san;
    }).join(' ');
  }

  /** A node count -> "850k", "1.2M". */
  const formatNodes = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : Math.round(n / 1000) + 'k';

  /** The eval shown beside move `j`: the analysis, or failing that the computer's own score. */
  function moveEvalText(j) {
    const h = state.history[j], ev = graph.evals[j + 1];
    return ev ? ev.text : h.judge ? h.judge.after.text : h.think ? h.think.text : '';
  }

  /** One move cell: SAN, any grade mark, and the eval chip that opens the note. */
  function moveCell(j, shown) {
    const h = state.history[j], td = makeEl('td');
    td.dataset.ply = j + 1;
    if (j === shown - 1) td.classList.add('current');
    const r = moveReview(j);
    const wrap = makeEl('span', 'mv');
    wrap.append(makeEl('span', 'san', h.san));
    if (r && r.grade) {
      const mark = makeEl('span', 'mark grade-' + r.grade.nag, r.grade.mark);
      mark.title = r.grade.name;
      wrap.append(mark);
    } else if (r && r.isBest) {
      const mark = makeEl('span', 'mark best', '✓');
      mark.title = r.source === 'search' ? 'The move the computer expected' : "The engine's top choice";
      wrap.append(mark);
    }
    const text = moveEvalText(j);
    if (text || h.think || r) {
      const chip = makeEl('button', 'chip' + (h.think ? ' think' : '') + (notes.open.has(j) ? ' open' : ''), text);
      chip.type = 'button';
      chip.dataset.note = j;
      chip.title = h.think ? "Show the computer's thinking" : 'Show what the engine thought of this move';
      wrap.append(chip);
    }
    td.append(wrap);
    return td;
  }

  /** The note row under a move: the computer's thinking for it, and the engines' verdict on it. */
  /**
   * An engine line's moves as clickable spans ("12… Nf6", "13. Bg5", ...),
   * registered in notes.lines under `key`. The move on the board, if this
   * line is being viewed, is marked `on`.
   */
  function lineMoves(sans, base, key) {
    notes.lines.set(key, { base, sans });
    const viewing = state.line && state.line.key === key ? state.line.idx : 0;
    const frag = document.createDocumentFragment();
    sans.forEach((san, k) => {
      const ply = startPly() + base + k, num = (ply >> 1) + 1;
      const text = ply % 2 === 0 ? `${num}. ${san}` : k === 0 ? `${num}… ${san}` : san;
      const span = makeEl('span', 'lm' + (viewing === k + 1 ? ' on' : ''), text);
      span.dataset.line = key;
      span.dataset.k = k + 1;
      if (k) frag.append(' ');
      frag.append(span);
    });
    return frag;
  }

  function noteRow(j) {
    const h = state.history[j], r = moveReview(j);
    const box = makeEl('div', 'note');
    const para = (...parts) => {
      const p = makeEl('p');
      p.append(...parts);
      box.append(p);
      return p;
    };
    // An engine line: its score, then its moves, each clickable to see it
    // on the board. `base` is the history index it starts from.
    const line = (text, sans, base, key) => {
      const span = makeEl('span', 'line');
      if (text) span.append(makeEl('b', '', text), ' ');
      span.append(lineMoves(sans, base, key));
      return span;
    };

    box.append(makeEl('div', 'note-head', moveLabel(j)));
    if (h.think) {
      const t = h.think;
      para(makeEl('span', 'label', "Computer's thinking"),
           ` · depth ${t.depth} · ${formatNodes(t.nodes)} nodes · ${(t.time / 1000).toFixed(1)}s`);
      para(line(t.text, t.san, j, j + ':think'));
    }
    if (r) {
      const live = r.source === 'search';
      const pct = share => Math.round((moverOf(j) === WHITE ? share : 1 - share) * 100) + '%';
      if (r.grade) {
        para(makeEl('span', 'mark grade-' + r.grade.nag, r.grade.mark + ' ' + r.grade.name),
             ` · ${colourName(moverOf(j))}'s chances ${pct(r.before.share)} → ${pct(r.after.share)}`);
      } else if (r.isBest) {
        para(makeEl('span', 'mark best', live ? '✓ The move the computer expected' : "✓ The engine's top choice"));
      }
      if (r.bestSan && !r.isBest) {
        para(live ? 'The computer expected ' : 'The engine preferred ',
             line('', [r.bestSan], j, j + ':best'), ` (${r.before.text}).`);
      }
      if (r.san && r.san.length) {
        para(makeEl('span', 'label', live ? 'Its reply' : 'Then'), ' ', line(r.after.text, r.san, j + 1, j + ':after'));
      } else if (!h.think) {
        para('Eval after it: ', makeEl('b', '', r.after.text));
      }
      box.append(makeEl('div', 'note-src', live
        ? `From the computer's search for its reply (depth ${r.depth}).`
        : 'From the background analysis.'));
    } else if (!h.think) {
      box.append(makeEl('div', 'note-src', 'Not analysed yet.'));
    }

    const row = makeEl('tr', 'note-row');
    row.dataset.note = j;
    const td = makeEl('td');
    td.colSpan = 3;
    td.append(box);
    row.append(td);
    return row;
  }

  /**
   * Rebuild the move table, plus a result row once the game is over. Each
   * move cell carries `data-ply` (moves played up to and including it), so
   * clicking it shows that position. A move's eval chip opens a note row
   * under its line.
   */
  function renderMoves() {
    const scroll = dom.movesWrap.scrollTop;
    dom.moves.textContent = '';
    notes.lines.clear();
    const history = state.history, base = startPly(), shown = shownPly();
    for (let i = 0; i < history.length;) {
      const ply = base + i;
      const row = makeEl('tr');
      row.append(makeEl('td', '', (ply >> 1) + 1 + '.'));
      // Cells hold history indexes: -1 = empty, -2 = "…" (a game starting
      // with Black to move opens with "N. … move").
      const cells = ply % 2 ? [-2, i++] : [i++, i < history.length ? i++ : -1];
      for (const j of cells) {
        row.append(j >= 0 ? moveCell(j, shown) : j === -2 ? makeEl('td', 'ellipsis', '…') : makeEl('td'));
      }
      dom.moves.append(row);
      for (const j of cells) if (j >= 0 && notes.open.has(j)) dom.moves.append(noteRow(j));
    }
    if (state.over) {
      const row = document.createElement('tr');
      row.className = 'result-row';
      const td = document.createElement('td');
      td.colSpan = 3;
      td.textContent = `${state.over.result} · ${state.over.reason}`;
      row.append(td);
      dom.moves.append(row);
    }
    // Follow the game as moves arrive, and the reviewed move; otherwise
    // (a note opening, an eval arriving) stay where the reader is.
    // In a line, keep its current move in sight instead.
    const current = dom.moves.querySelector(inLine() ? '.lm.on' : '.current');
    if (history.length !== notes.renderedLen && !reviewing()) dom.movesWrap.scrollTop = dom.movesWrap.scrollHeight;
    else dom.movesWrap.scrollTop = scroll;
    if (reviewing() && current) current.scrollIntoView({ block: 'nearest' });
    notes.renderedLen = history.length;
    const line = state.line;
    dom.navFirst.disabled = dom.navPrev.disabled = line ? line.idx === 0 : shown === 0;
    dom.navNext.disabled = line ? line.idx === line.moves.length : !reviewing();
    dom.navLast.disabled = !reviewing();
    dom.moveNav.classList.toggle('reviewing', reviewing());
    renderGraph();
  }

  /** A click on a move in the table shows the position after it; one on its eval chip opens its note. */
  function onMovesClick(e) {
    if (drag) return;
    const lm = e.target.closest('.lm');
    if (lm) { enterLine(lm.dataset.line, +lm.dataset.k); return; }
    const chip = e.target.closest('.chip');
    if (chip) {
      const j = +chip.dataset.note;
      if (!notes.open.delete(j)) notes.open.add(j);
      renderMoves();
      const note = dom.moves.querySelector(`.note-row[data-note="${j}"]`);
      if (note) note.scrollIntoView({ block: 'nearest' });
      return;
    }
    const td = e.target.closest('td[data-ply]');
    if (td) showPly(+td.dataset.ply);
  }

  // ===================================================================
  // Side panel: evaluation
  // ===================================================================

  /**
   * Engine score -> text from White's point of view, e.g. "+0.35", "#3",
   * "#-2".
   * @param {{cp: number} | {mate: number}} score  side-to-move point of view
   * @param {number} side  the side to move when it was given
   */
  function formatScore(score, side) {
    if (!score) return '';
    const flip = side === WHITE ? 1 : -1;
    if (score.mate !== undefined) {
      const m = score.mate * flip;
      return (m > 0 ? '#' : '#-') + Math.abs(m);
    }
    const pawns = score.cp * flip / 100;
    return (pawns > 0 ? '+' : '') + pawns.toFixed(2);
  }

  /** Score (side-to-move point of view) -> [White's share of the bar 0..1, label]. */
  function scoreToBar(score, side) {
    const flip = side === WHITE ? 1 : -1;
    if (score.mate !== undefined) {
      const m = score.mate * flip;
      return [m > 0 ? 1 : 0, 'M' + Math.abs(m)];
    }
    const cp = score.cp * flip;
    // Win-probability curve: sensitive near equality, flattening out when
    // one side is winning. Clamped so the losing side never disappears.
    const share = 1 / (1 + Math.exp(-0.00368208 * cp));
    return [Math.min(0.97, Math.max(0.03, share)), (Math.abs(cp) / 100).toFixed(1)];
  }

  function setEvalBar(white, text, isResult = false) {
    Object.assign(bar, { white, text, isResult });
    renderEvalBar();
  }

  function renderEvalBar() {
    const flipped = state.orientation === BLACK;
    dom.evalBar.classList.toggle('flipped', flipped);
    dom.evalFill.style.height = (bar.white * 100).toFixed(1) + '%';
    // The label sits at the end of whichever side is ahead.
    const whiteAhead = bar.white >= 0.5;
    dom.evalLabel.className = 'eval-label ' + (whiteAhead !== flipped ? 'near' : 'far') +
                              (whiteAhead ? ' on-white' : ' on-black');
    dom.evalLabel.textContent = bar.text;
  }

  /** Show the result on the bar when the game ends; reset it for a fresh game or after a result. */
  function updateEvalBarForState() {
    if (state.over) {
      const r = state.over.result;
      setEvalBar(r === WHITE_WINS ? 1 : r === BLACK_WINS ? 0 : 0.5, r === DRAW ? '½' : r, true);
    } else if (bar.isResult || !state.history.length) {
      setEvalBar(0.5, '0.0');
    }
  }

  /** Engine readout: score, search stats and the principal variation in move-numbered SAN. */
  function renderInfo() {
    const info = state.info;
    if (!info) {
      dom.evalVal.textContent = '—';
      dom.evalMeta.textContent = '';
      dom.pv.textContent = '';
      return;
    }
    dom.evalVal.textContent = formatScore(info.score, info.side);
    setEvalBar(...scoreToBar(info.score, info.side));

    dom.evalMeta.textContent = `depth ${info.depth} · ${formatNodes(info.nodes)} nodes · ${(info.time / 1000).toFixed(1)}s`;
    dom.pv.textContent = formatLine(info.san, info.ply);
    dom.pv.title = dom.pv.textContent;  // full line on hover when it is truncated
  }

  // ===================================================================
  // Side panel: evaluation graph
  // ===================================================================

  function ensureAnalysisWorker() {
    if (!graph.worker) {
      graph.worker = createEngineWorker();
      graph.worker.onmessage = onAnalysisMessage;
    }
    return graph.worker;
  }

  /** The game up to `ply`, as a string: tells whether a result still applies. */
  function gameKey(ply) {
    return state.startFen + '|' + state.history.slice(0, ply).map(h => h.uci).join(' ');
  }

  /**
   * Score the first position that has no score yet. Finished positions
   * (mate, draws) are scored on the spot; others go to the analysis
   * worker. Does nothing while a job is running, the main engine is busy
   * or the graph is hidden (Show thinking off); each result, position
   * change and re-enabling calls back here.
   */
  function pumpAnalysis() {
    if (graph.job || state.engineBusy || !think.enabled) return;
    for (let ply = 0; ply <= state.history.length; ply++) {
      if (graph.evals[ply]) continue;
      const pos = positionAt(ply);
      const status = pos.status();
      if (status.over) {
        const r = status.result;
        graph.evals[ply] = r === DRAW ? { share: 0.5, text: '½' }
                                      : { share: r === WHITE_WINS ? 1 : 0, text: r };
        renderMoves();
        continue;
      }
      const id = ++graph.jobId;
      graph.job = { id, ply, key: gameKey(ply), side: pos.turn };
      ensureAnalysisWorker().postMessage({
        cmd: 'go', id, fen: state.startFen,
        moves: state.history.slice(0, ply).map(h => h.uci),
        opts: ANALYSIS_OPTS,
      });
      return;
    }
  }

  /**
   * Store a finished score, with the engine's best move and line, unless
   * the game has changed since it was asked for.
   */
  function onAnalysisMessage(e) {
    const msg = e.data, job = graph.job;
    if (!job || msg.id !== job.id) return;
    if (msg.type === 'info') { job.san = msg.san; return; }  // the latest line; kept for the result
    if (msg.type !== 'bestmove') return;
    graph.job = null;
    if (msg.score && job.key === gameKey(job.ply)) {
      const [share] = scoreToBar(msg.score, job.side);
      graph.evals[job.ply] = { share, text: formatScore(msg.score, job.side),
                               best: msg.move, san: (job.san || []).slice(0, NOTE_PLIES) };
      renderMoves();  // the evals and grades beside the moves, and the graph
      saveReview();
    }
    pumpAnalysis();
  }

  /**
   * Redraw the graph: White's share as a light area (from the bottom, or
   * from the top when the board is flipped, like the evaluation bar), a
   * cursor at the position on the board, and a hover line.
   */
  function renderGraph() {
    const len = state.history.length, span = Math.max(len, GRAPH_MIN_PLIES);
    const flipped = state.orientation === BLACK;
    const x = ply => (ply / span * GRAPH_W).toFixed(2);
    const y = share => ((flipped ? share : 1 - share) * GRAPH_H).toFixed(2);

    const pts = [];
    for (let ply = 0; ply <= len; ply++) {
      const ev = graph.evals[ply];
      if (ev) pts.push(`${x(ply)},${y(ev.share)}`);
    }
    const edge = flipped ? 0 : GRAPH_H;
    if (pts.length) {
      dom.graphLine.setAttribute('d', 'M' + pts.join(' L'));
      const first = pts[0].split(',')[0], last = pts[pts.length - 1].split(',')[0];
      dom.graphArea.setAttribute('d', `M${first},${edge} L${pts.join(' L')} L${last},${edge} Z`);
    } else {
      dom.graphLine.removeAttribute('d');
      dom.graphArea.removeAttribute('d');
    }

    const shown = shownPly();
    dom.graphCursor.setAttribute('x1', x(shown));
    dom.graphCursor.setAttribute('x2', x(shown));
    dom.graphCursor.classList.toggle('reviewing', reviewing());
    dom.graphCursor.classList.toggle('in-line', inLine());
    const hover = graph.hover >= 0 && graph.hover <= len ? graph.hover : -1;
    dom.graphHover.style.display = hover >= 0 && hover !== shown ? '' : 'none';
    if (hover >= 0) {
      dom.graphHover.setAttribute('x1', x(hover));
      dom.graphHover.setAttribute('x2', x(hover));
    }

    // Readout: the hovered position, or the one on the board.
    const ply = hover >= 0 ? hover : shown;
    const ev = graph.evals[ply];
    const where = ply === 0 ? 'Start' : moveLabel(ply - 1);
    dom.graphReadout.textContent = `${where}  ${ev ? ev.text : '…'}`;
  }

  /** The ply nearest a pointer position on the graph. */
  function graphPlyAt(e) {
    const rect = dom.graph.getBoundingClientRect();
    const span = Math.max(state.history.length, GRAPH_MIN_PLIES);
    const ply = Math.round((e.clientX - rect.left) / rect.width * span);
    return Math.max(0, Math.min(state.history.length, ply));
  }

  /** Click or drag along the graph to view those positions. */
  function bindGraphEvents() {
    dom.graph.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || drag) return;
      graph.pressed = true;
      dom.graph.setPointerCapture(e.pointerId);
      showPly(graphPlyAt(e));
    });
    dom.graph.addEventListener('pointermove', (e) => {
      graph.hover = graphPlyAt(e);
      if (graph.pressed) showPly(graph.hover);
      renderGraph();
    });
    const release = () => { graph.pressed = false; };
    dom.graph.addEventListener('pointerup', release);
    dom.graph.addEventListener('pointercancel', release);
    dom.graph.addEventListener('pointerleave', () => { graph.hover = -1; renderGraph(); });
  }

  // ===================================================================
  // Side panel: status, players, result
  // ===================================================================

  function updateStatus() {
    dom.status.classList.remove('thinking');
    if (inLine()) {
      const busy = state.engineBusy ? ' · computer thinking' : '';
      dom.status.textContent = `Engine line${busy} — ← → to step, Esc to leave`;
    } else if (reviewing()) {
      const where = state.view === 0 ? 'the start position' : moveLabel(state.view - 1);
      const busy = state.engineBusy ? ' · computer thinking' : '';
      dom.status.textContent = `Viewing ${where}${busy} — End to return`;
    } else if (state.over) {
      const { result, reason } = state.over;
      if (result === WHITE_WINS || result === BLACK_WINS) {
        const winner = result === WHITE_WINS ? WHITE : BLACK;
        const outcome = winner === state.player ? 'you win!' : 'computer wins';
        dom.status.textContent = `${reason[0].toUpperCase() + reason.slice(1)} — ${outcome}`;
      } else {
        dom.status.textContent = `Draw by ${reason}`;
      }
    } else if (state.engineBusy) {
      dom.status.textContent = 'Computer is thinking';
      dom.status.classList.add('thinking');
    } else {
      dom.status.textContent = state.pos.inCheck() ? 'Your move — check!' : 'Your move';
    }
  }

  /** The name bars above and below the board; the side to move is highlighted. */
  function updatePlayerBars() {
    const fill = (el, colour) => {
      el.querySelector('.dot').className = 'dot ' + (colour === WHITE ? 'white' : 'black');
      el.querySelector('.name').textContent =
        colour === state.player ? 'You' : `Computer (level ${state.level + 1})`;
      el.classList.toggle('active', !state.over && state.pos.turn === colour);
    };
    fill(dom.bottomBar, state.orientation);
    fill(dom.topBar, opponent(state.orientation));
  }

  /** The White / Black side buttons: mark the human's colour. */
  function renderSideButtons() {
    for (const btn of dom.side.children) btn.classList.toggle('on', +btn.dataset.side === state.player);
  }

  /** Game-over banner over the board; it goes away by itself or on click. */
  function showResult() {
    const { result, reason } = state.over;
    let headline = 'Draw';
    if (result !== DRAW) {
      const winner = result === WHITE_WINS ? WHITE : BLACK;
      headline = winner === state.player ? 'You win' : 'Computer wins';
    }
    const strong = document.createElement('b');
    strong.textContent = headline;
    dom.result.replaceChildren(strong, `${result} · ${reason}`);
    dom.result.hidden = false;
    clearTimeout(resultTimer);
    resultTimer = setTimeout(hideResult, RESULT_TOAST_MS);
  }

  function hideResult() {
    dom.result.hidden = true;
  }

  // ===================================================================
  // Saving and restoring
  // ===================================================================

  /**
   * The game is saved as its start FEN plus the UCI moves since, and
   * beside them what the engines said about it, so a reload needn't
   * analyse it all again.
   */
  function saveGame() {
    store.set(STORAGE_KEYS.fen, state.startFen);
    store.set(STORAGE_KEYS.moves, JSON.stringify(state.history.map(h => h.uci)));
    saveReview();
  }

  /** Save the analysis and each move's thinking and verdict (see restoreReview). */
  function saveReview() {
    store.set(STORAGE_KEYS.review, JSON.stringify({
      evals: graph.evals,  // holes become null
      notes: state.history.map(h => h.think || h.judge ? { think: h.think, judge: h.judge } : null),
    }));
  }

  /**
   * Put the saved analysis back on the restored game. Only what fits the
   * moves that replayed is kept; anything malformed is dropped.
   */
  function restoreReview() {
    let saved = null;
    try { saved = JSON.parse(store.get(STORAGE_KEYS.review) || 'null'); } catch (_) { /* corrupt: re-analyse */ }
    if (!saved || typeof saved !== 'object') return;
    const scored = v => !!v && typeof v.share === 'number' && typeof v.text === 'string';
    const len = state.history.length;
    if (Array.isArray(saved.evals)) {
      saved.evals.slice(0, len + 1).forEach((ev, ply) => { if (scored(ev)) graph.evals[ply] = ev; });
    }
    if (Array.isArray(saved.notes)) {
      saved.notes.slice(0, len).forEach((note, j) => {
        if (!note) return;
        const t = note.think, jd = note.judge;
        if (scored(t) && Array.isArray(t.pv) && Array.isArray(t.san)) state.history[j].think = t;
        if (jd && scored(jd.before) && scored(jd.after) && Array.isArray(jd.san)) state.history[j].judge = jd;
      });
    }
  }

  /** Restore settings and the saved game. Bad data is ignored. */
  function loadSaved() {
    const player = store.get(STORAGE_KEYS.player);
    if (player !== null) state.player = state.orientation = +player === BLACK ? BLACK : WHITE;

    const level = store.get(STORAGE_KEYS.level);
    if (level !== null && LEVELS[+level]) state.level = +level;

    const saved = C.validateFen(store.get(STORAGE_KEYS.fen) || START_FEN);
    state.startFen = saved.ok ? saved.fen : START_FEN;
    state.pos = new Position(state.startFen);
    let moves = [];
    try { moves = JSON.parse(store.get(STORAGE_KEYS.moves) || '[]'); } catch (_) { /* corrupt: start fresh */ }
    if (!Array.isArray(moves)) moves = [];
    replayMoves(moves);  // up to the first move that no longer makes sense
    restoreReview();

    const speed = store.get(STORAGE_KEYS.thinkSpeed);
    setThinkSpeed(speed !== null && SPEEDS[+speed] ? +speed : DEFAULT_SPEED);
    setThinkingEnabled(store.get(STORAGE_KEYS.thinking) !== '0');
  }

  // ===================================================================
  // FEN dialog
  // ===================================================================

  /** Open the dialog showing `text`, or the current position's FEN. */
  function openFenDialog(text) {
    dom.fenInput.value = text !== undefined ? text : state.pos.fen();
    validateFenInput();
    if (!dom.fenDialog.open) dom.fenDialog.showModal();
    dom.fenInput.focus();
    dom.fenInput.select();
  }

  /** Validate the text box as the user types; show the result and any warnings. */
  function validateFenInput() {
    const r = C.validateFen(dom.fenInput.value);
    dom.fenMsg.textContent = '';
    dom.fenMsg.className = 'dialog-msg ' + (r.ok ? 'ok' : 'error');
    dom.fenInput.classList.toggle('invalid', !r.ok);
    dom.fenLoad.disabled = !r.ok;
    if (!r.ok) { dom.fenMsg.textContent = r.error; return r; }

    const status = new Position(r.fen).status();
    dom.fenMsg.textContent = status.over
      ? `Valid, but the game is already over (${status.reason}).`
      : `Valid position, ${colourName(r.turn)} to move.`;
    for (const warning of r.warnings) {
      const span = document.createElement('span');
      span.className = 'warn';
      span.textContent = '⚠ ' + warning;
      dom.fenMsg.append(span);
    }
    return r;
  }

  function onFenSubmit(e) {
    e.preventDefault();
    const r = validateFenInput();
    if (!r.ok) return;
    // "turn" means: play the side to move in the pasted position.
    const side = dom.fenSide.value === 'turn' ? r.turn : +dom.fenSide.value;
    dom.fenDialog.close();
    loadPosition(r.fen, side);
  }

  /** Copy a dialog's text box to the clipboard; the button confirms for a moment. */
  async function copyText(input, button) {
    input.select();
    try {
      await navigator.clipboard.writeText(input.value.trim());
    } catch (_) {
      document.execCommand('copy');  // older browsers, or no clipboard permission on file://
    }
    button.textContent = 'Copied ✓';
    setTimeout(() => { button.textContent = 'Copy'; }, 1200);
  }

  // ===================================================================
  // PGN dialog
  // ===================================================================

  /** The current game as PGN. */
  function currentPgn() {
    const computer = `Computer (level ${state.level + 1})`;
    return PGN.writePgn({
      headers: {
        Event: 'Casual game',
        Site: '?',
        Date: PGN.pgnDate(new Date()),
        Round: '-',
        White: state.player === WHITE ? 'You' : computer,
        Black: state.player === BLACK ? 'You' : computer,
      },
      startFen: state.startFen,
      sans: state.history.map(h => h.san),
      notes: state.history.map((h, j) => {
        const r = moveReview(j), text = moveEvalText(j);
        return {
          nag: r && r.grade ? r.grade.nag : undefined,
          // "+0.35" -> "0.35"; results ("1-0", "½") aren't evaluations.
          eval: /^[-+]?\d|^#/.test(text) ? text.replace('+', '') : undefined,
        };
      }),
      result: state.over ? state.over.result : '*',
    });
  }

  /** A PGN `[%eval]` value ("0.35", "#-2"; White's view) -> an engine score, or null. */
  function parsePgnEval(text) {
    if (!text) return null;
    if (text[0] === '#') {
      const mate = parseInt(text.slice(1), 10);
      return mate ? { mate } : null;
    }
    const pawns = parseFloat(text);
    return Number.isFinite(pawns) ? { cp: Math.round(pawns * 100) } : null;
  }

  /** Open the dialog showing `text`, or the current game. */
  function openPgnDialog(text) {
    dom.pgnInput.value = text !== undefined ? text : currentPgn();
    validatePgnInput();
    if (!dom.pgnDialog.open) dom.pgnDialog.showModal();
    dom.pgnInput.focus();
    dom.pgnInput.setSelectionRange(0, 0);
    dom.pgnInput.scrollTop = 0;
  }

  /**
   * Parse the text box as the user types and say what loading it would
   * give. On success the result also carries `endTurn`, the side to move
   * after the last move.
   */
  function validatePgnInput() {
    const r = PGN.readPgn(dom.pgnInput.value);
    dom.pgnMsg.textContent = '';
    dom.pgnMsg.className = 'dialog-msg ' + (r.ok ? 'ok' : 'error');
    dom.pgnInput.classList.toggle('invalid', !r.ok);
    dom.pgnLoad.disabled = !r.ok;
    if (!r.ok) { dom.pgnMsg.textContent = r.error; return r; }

    // Play it through to describe where it ends, e.g. "ends with 10... Nbd7".
    const pos = new Position(r.startFen);
    let lastMove = 'no moves';
    r.moves.forEach((uci, i) => {
      const m = pos.moveFromUci(uci);
      if (i === r.moves.length - 1) {
        lastMove = `ends with ${pos.fullmove}${pos.turn === WHITE ? '.' : '...'} ${pos.san(m)}`;
      }
      pos.make(m);
    });
    r.endTurn = pos.turn;
    const status = pos.status();
    let ending = `${colourName(pos.turn)} to move`;
    if (status.over) ending = `game over (${status.reason})`;
    else if (r.result && r.result !== '*') ending = `recorded result ${r.result}; ${ending}`;
    dom.pgnMsg.textContent = `Valid game: ${lastMove}, ${ending}.`;

    for (const warning of r.warnings) {
      const span = document.createElement('span');
      span.className = 'warn';
      span.textContent = '⚠ ' + warning;
      dom.pgnMsg.append(span);
    }
    return r;
  }

  function onPgnSubmit(e) {
    e.preventDefault();
    const r = validatePgnInput();
    if (!r.ok) return;
    // "turn" means: play the side to move at the end of the game.
    const side = dom.pgnSide.value === 'turn' ? r.endTurn : +dom.pgnSide.value;
    dom.pgnDialog.close();
    loadPosition(r.startFen, side, r.moves, r.evals);
  }

  /** Save the dialog's PGN as a .pgn file (works from file:// too). */
  function downloadPgn() {
    const text = dom.pgnInput.value.trim() + '\n';
    const url = URL.createObjectURL(new Blob([text], { type: 'application/x-chess-pgn' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `chess-${PGN.pgnDate(new Date()).replace(/\./g, '-')}.pgn`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ===================================================================
  // Keyboard and clipboard shortcuts
  // ===================================================================

  /**
   * F flip · ← → step through the game · Home / End first / latest
   * position · Backspace take back · Esc deselect · S skip thinking.
   * In an engine line (see navigate()): ← → step through it, Home goes to
   * where it branches off, Esc back to that move of the game, End to the
   * live game.
   */
  function onKeyDown(e) {
    if (dom.fenDialog.open || dom.pgnDialog.open || e.target.closest('select, input, textarea')) return;
    if (e.ctrlKey || e.metaKey || e.altKey || drag) return;
    const key = (e.key || '').toLowerCase();  // autofill can send keydown with no key
    const nav = { ArrowLeft: 'prev', ArrowRight: 'next', Home: 'first', End: 'last' }[e.key];
    if (nav) { e.preventDefault(); navigate(nav); }
    else if (e.key === 'Backspace') { e.preventDefault(); takeBack(); }
    else if (key === 'f') flipBoard();
    else if (e.key === 'Escape') { if (inLine()) navigate('leave'); else select(-1); }
    else if (key === 's') skipThinking();
  }

  /**
   * Pasting anywhere on the page: a PGN (header tags, or a numbered move
   * list) opens the PGN dialog with it; a FEN (seven slashes) opens the
   * FEN dialog. PGN is checked first because its FEN tag has slashes too.
   */
  function onPaste(e) {
    if (e.target.closest('input, textarea, select')) return;
    const text = (e.clipboardData || window.clipboardData).getData('text').trim();
    if (/^\[\s*\w+\s+"/.test(text) || /^1\.\s*[a-hNBRQKO0]/.test(text)) {
      e.preventDefault();
      openPgnDialog(text);
    } else if ((text.match(/\//g) || []).length === 7) {
      e.preventDefault();
      openFenDialog(text);
    }
  }

  // ===================================================================
  // Start-up
  // ===================================================================

  function populateLevels() {
    LEVELS.forEach((level, i) => {
      const option = document.createElement('option');
      option.value = i;
      option.textContent = level.name;
      dom.level.append(option);
    });
  }

  function bindEvents() {
    // Board
    dom.board.addEventListener('pointerdown', onPointerDown);
    dom.board.addEventListener('pointermove', onPointerMove);
    dom.board.addEventListener('pointerup', e => endDrag(e, false));
    dom.board.addEventListener('pointercancel', e => endDrag(e, true));
    dom.board.addEventListener('contextmenu', e => e.preventDefault());
    dom.promo.addEventListener('pointerdown', e => e.stopPropagation());  // keep the board out of it
    dom.promo.addEventListener('click', onPromotionBackdropClick);
    dom.result.addEventListener('click', hideResult);
    dom.reviewTag.addEventListener('pointerdown', e => e.stopPropagation());  // keep the board out of it
    dom.reviewTag.addEventListener('click', () => showPly(state.history.length));

    // Controls
    dom.level.addEventListener('change', () => {
      state.level = +dom.level.value;
      store.set(STORAGE_KEYS.level, state.level);
      updatePlayerBars();
    });
    dom.side.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (btn) setPlayer(+btn.dataset.side);
    });
    $('new-game').addEventListener('click', () => newGame());
    $('undo').addEventListener('click', takeBack);
    $('flip').addEventListener('click', flipBoard);
    dom.skip.addEventListener('click', skipThinking);
    dom.showThinking.addEventListener('change', e => setThinkingEnabled(e.target.checked));
    dom.thinkSpeed.addEventListener('input', e => setThinkSpeed(+e.target.value));

    // Move list, graph and review
    dom.moves.addEventListener('click', onMovesClick);
    bindGraphEvents();
    dom.navFirst.addEventListener('click', () => navigate('first'));
    dom.navPrev.addEventListener('click', () => navigate('prev'));
    dom.navNext.addEventListener('click', () => navigate('next'));
    dom.navLast.addEventListener('click', () => navigate('last'));

    // FEN dialog
    $('fen-open').addEventListener('click', () => openFenDialog());
    dom.fenInput.addEventListener('input', validateFenInput);
    dom.fenInput.addEventListener('keydown', (e) => {
      // Enter loads; Shift+Enter is left alone.
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); dom.fenForm.requestSubmit(); }
    });
    dom.fenForm.addEventListener('submit', onFenSubmit);
    $('fen-cancel').addEventListener('click', () => dom.fenDialog.close());
    $('fen-startpos').addEventListener('click', () => {
      dom.fenInput.value = START_FEN;
      validateFenInput();
      dom.fenInput.focus();
    });
    dom.fenCopy.addEventListener('click', () => copyText(dom.fenInput, dom.fenCopy));
    dom.fenDialog.addEventListener('click', (e) => {
      if (e.target === dom.fenDialog) dom.fenDialog.close();  // click on the backdrop
    });

    // PGN dialog
    $('pgn-open').addEventListener('click', () => openPgnDialog());
    dom.pgnInput.addEventListener('input', validatePgnInput);
    dom.pgnForm.addEventListener('submit', onPgnSubmit);
    $('pgn-cancel').addEventListener('click', () => dom.pgnDialog.close());
    dom.pgnCopy.addEventListener('click', () => copyText(dom.pgnInput, dom.pgnCopy));
    $('pgn-download').addEventListener('click', downloadPgn);
    dom.pgnDialog.addEventListener('click', (e) => {
      if (e.target === dom.pgnDialog) dom.pgnDialog.close();  // click on the backdrop
    });

    // Page-wide
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('paste', onPaste);
  }

  /** Load every piece image up front so promotions and new pieces never flash. */
  function preloadPieceImages() {
    for (const colour of 'wb') for (const letter of PIECE_LETTERS.trim()) new Image().src = pieceSrc(colour + letter);
  }

  function init() {
    populateLevels();
    bindEvents();
    preloadPieceImages();
    loadSaved();
    dom.level.value = state.level;
    renderSideButtons();
    buildSquares();
    renderInfo();
    afterPositionChange(null, false);
  }

  init();

  // Console helpers, for experimenting: chess.state, chess.loadFen('<fen>'),
  // chess.pgn(), chess.loadPgn('<pgn>').
  window.chess = {
    state, C, PGN, LEVELS, think, graph,
    /** The current game as PGN text. */
    pgn: currentPgn,
    /** Load a PGN game; you play the side to move at its end. Throws if it can't be read. */
    loadPgn(text) {
      const r = PGN.readPgn(text);
      if (!r.ok) throw new Error(r.error);
      const pos = new Position(r.startFen);
      for (const uci of r.moves) pos.make(pos.moveFromUci(uci));
      loadPosition(r.startFen, pos.turn, r.moves, r.evals);
    },
    /** Start a new game from `fen`. Throws if it's not valid. */
    loadFen(fen) {
      const r = C.validateFen(fen);
      if (!r.ok) throw new Error(r.error);
      newGame(r.fen);
    },
  };
})();
