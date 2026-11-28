/*
 * Board UI and game controller.
 */
(() => {
  'use strict';

  const C = ChessCore();
  const { Position, WHITE, BLACK, START_FEN, F_CAPTURE } = C;

  const LEVELS = [
    { name: '1 · Beginner',  opts: { depth: 1, noise: 220 } },
    { name: '2 · Novice',    opts: { depth: 2, noise: 110 } },
    { name: '3 · Casual',    opts: { depth: 3, noise: 50, time: 800 } },
    { name: '4 · Club',      opts: { depth: 4, noise: 20, time: 1000 } },
    { name: '5 · Strong',    opts: { depth: 6, time: 1500 } },
    { name: '6 · Expert',    opts: { time: 2500 } },
    { name: '7 · Master',    opts: { time: 5000 } },
    { name: '8 · Maximum',   opts: { time: 10000 } },
  ];
  const SPEEDS = [2, 4, 8, 15, 30, 60, 120, 240]; // lines replayed per second
  const ANIM_MS = 260;        // keep in sync with --anim in CSS
  const MIN_ENGINE_MS = 450;  // the computer never replies faster than this

  const $ = id => document.getElementById(id);
  const boardEl = $('board'), squaresEl = $('squares'), piecesEl = $('pieces');
  const promoEl = $('promo'), resultEl = $('result');
  const statusEl = $('status'), movesEl = $('moves'), movesWrap = $('moves-wrap');
  const levelEl = $('level'), sideEl = $('side');
  const evalVal = $('eval-val'), evalMeta = $('eval-meta'), pvEl = $('pv');

  const state = {
    startFen: START_FEN,
    pos: new Position(),
    history: [],              // { move, san, uci }
    legal: [],
    player: WHITE,
    orientation: WHITE,
    level: 3,
    selected: -1,
    over: null,
    engineBusy: false,
    engineStart: 0,
    searchId: 0,
    worker: null,
    info: null,
    promo: null,
  };
  let pieceEls = new Map();   // square -> <img>
  const squareEls = new Map(); // square -> <div>
  let drag = null;

  // Thinking replay: engine messages are queued and replayed at the chosen
  // speed; the computer's move is only played once the queue has drained.
  const think = {
    enabled: true,
    speed: 4,
    queue: [],
    timer: 0,
    skipping: false,
    view: new ThinkingView($('overlay'), sq => displayXY(sq)),
  };

  // --------------------------------------------------------- geometry ---
  const pieceCode = p => (p & 8 ? 'b' : 'w') + ' PNBRQK'[p & 7];
  const pieceSrc = code => `pieces/${code}.svg`;

  function displayXY(sq) {
    const f = sq & 7, r = sq >> 4;
    return state.orientation === WHITE ? [f, 7 - r] : [7 - f, r];
  }
  function sqFromXY(x, y) {
    return state.orientation === WHITE ? (7 - y) * 16 + x : y * 16 + (7 - x);
  }
  function transformFor(sq) {
    const [x, y] = displayXY(sq);
    return `translate(${x * 100}%, ${y * 100}%)`;
  }
  function sqAtPoint(cx, cy) {
    const r = boardEl.getBoundingClientRect();
    const x = Math.floor((cx - r.left) / r.width * 8);
    const y = Math.floor((cy - r.top) / r.height * 8);
    if (x < 0 || x > 7 || y < 0 || y > 7) return -1;
    return sqFromXY(x, y);
  }

  // ---------------------------------------------------------- squares ---
  function buildSquares() {
    squaresEl.textContent = '';
    squareEls.clear();
    for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
      const sq = r * 16 + f;
      const [x, y] = displayXY(sq);
      const d = document.createElement('div');
      d.className = 'sq' + ((r + f) % 2 === 0 ? ' dark' : '');
      d.style.left = x * 12.5 + '%';
      d.style.top = y * 12.5 + '%';
      if (x === 0) d.append(coord('rank', r + 1));
      if (y === 7) d.append(coord('file', 'abcdefgh'[f]));
      squaresEl.append(d);
      squareEls.set(sq, d);
    }
  }
  function coord(cls, text) {
    const s = document.createElement('span');
    s.className = 'coord ' + cls;
    s.textContent = text;
    return s;
  }

  function renderHighlights() {
    for (const d of squareEls.values()) d.classList.remove('last', 'selected', 'target', 'capture', 'check');
    const last = state.history[state.history.length - 1];
    if (last) {
      squareEls.get(last.move & 127).classList.add('last');
      squareEls.get((last.move >> 7) & 127).classList.add('last');
    }
    if (state.selected >= 0) {
      squareEls.get(state.selected).classList.add('selected');
      for (const m of state.legal) {
        if ((m & 127) !== state.selected) continue;
        const d = squareEls.get((m >> 7) & 127);
        d.classList.add('target');
        if ((m >>> 17) & F_CAPTURE) d.classList.add('capture');
      }
    }
    if (state.pos.inCheck()) squareEls.get(state.pos.kings[state.pos.turn >> 3]).classList.add('check');
    boardEl.classList.toggle('can-move', playerCanMove());
  }

  let hoverSq = -1;
  function setHover(sq) {
    if (sq === hoverSq) return;
    if (hoverSq >= 0) squareEls.get(hoverSq).classList.remove('hover');
    hoverSq = sq;
    if (sq >= 0) squareEls.get(sq).classList.add('hover');
  }

  // ----------------------------------------------------------- pieces ---
  function setPos(el, sq, animate) {
    el.classList.remove('dragging');
    const t = transformFor(sq);
    if (!animate) {
      el.classList.add('no-anim');
      el.style.transform = t;
      void el.offsetWidth; // commit the jump before re-enabling transitions
      el.classList.remove('no-anim');
    } else if (el.style.transform !== t) {
      el.classList.add('moving');
      el.style.transform = t;
      clearTimeout(el._movingTimer);
      el._movingTimer = setTimeout(() => el.classList.remove('moving'), ANIM_MS + 30);
    }
  }

  function createPiece(code, sq, fadeIn) {
    const el = document.createElement('img');
    el.className = 'piece';
    el.src = pieceSrc(code);
    el.alt = '';
    el.draggable = false;
    el.dataset.code = code;
    el.style.transform = transformFor(sq);
    if (fadeIn) el.classList.add('fading', 'no-anim');
    piecesEl.append(el);
    if (fadeIn) {
      void el.offsetWidth;
      el.classList.remove('no-anim');
      el.classList.remove('fading');
    }
    return el;
  }

  function removePiece(el, animate) {
    if (!animate) { el.remove(); return; }
    setTimeout(() => el.classList.add('fading'), ANIM_MS * 0.45);
    setTimeout(() => el.remove(), ANIM_MS * 0.45 + 220);
  }

  /**
   * Bring the piece elements in line with the board, moving existing
   * elements where possible so every change animates. `hint` names the
   * primary move ({from, to}) so the right element is the one that slides.
   */
  function syncPieces(hint, animate = true) {
    const b = state.pos.board;
    const old = new Map(pieceEls);
    const next = new Map();
    const moved = [];

    if (hint && old.has(hint.from) && b[hint.to]) {
      const el = old.get(hint.from);
      old.delete(hint.from);
      const victim = old.get(hint.to);
      if (victim) { old.delete(hint.to); removePiece(victim, animate); }
      next.set(hint.to, el);
      moved.push([el, hint.to, pieceCode(b[hint.to])]);
    }

    const needed = [];
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) { sq += 7; continue; }
      const p = b[sq];
      if (!p || next.has(sq)) continue;
      const code = pieceCode(p), el = old.get(sq);
      if (el && el.dataset.code === code) {
        next.set(sq, el); old.delete(sq);
        moved.push([el, sq, code]);
      } else needed.push(sq);
    }

    for (const sq of needed) {
      const code = pieceCode(b[sq]);
      let bestKey = -1, bestD = 1e9;
      for (const [k, el] of old) {
        if (el.dataset.code !== code) continue;
        const d = Math.abs((k & 7) - (sq & 7)) + Math.abs((k >> 4) - (sq >> 4));
        if (d < bestD) { bestD = d; bestKey = k; }
      }
      if (bestKey >= 0) {
        const el = old.get(bestKey);
        old.delete(bestKey);
        next.set(sq, el);
        moved.push([el, sq, code]);
      } else {
        next.set(sq, createPiece(code, sq, animate));
      }
    }

    for (const el of old.values()) removePiece(el, animate);

    for (const [el, sq, code] of moved) {
      if (el.dataset.code !== code) { // promotion: swap the image as it lands
        el.dataset.code = code;
        setTimeout(() => { el.src = pieceSrc(code); }, animate ? ANIM_MS * 0.7 : 0);
      }
      setPos(el, sq, animate);
    }
    pieceEls = next;
  }

  // ------------------------------------------------------------ input ---
  function playerCanMove() {
    return !state.over && !state.engineBusy && !state.promo && state.pos.turn === state.player;
  }

  function select(sq) {
    state.selected = sq;
    renderHighlights();
  }

  function hasMovesFrom(sq) {
    return state.legal.some(m => (m & 127) === sq);
  }

  boardEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !playerCanMove()) return;
    const sq = sqAtPoint(e.clientX, e.clientY);
    if (sq < 0) return;
    const p = state.pos.board[sq];

    if (p && (p & 8) === state.pos.turn) {
      e.preventDefault();
      const wasSelected = state.selected === sq;
      select(sq);
      if (!hasMovesFrom(sq)) return;
      drag = { sq, el: pieceEls.get(sq), x0: e.clientX, y0: e.clientY, moved: false, wasSelected, id: e.pointerId };
      boardEl.setPointerCapture(e.pointerId);
    } else if (state.selected >= 0) {
      if (!tryUserMove(state.selected, sq, false)) select(-1);
    }
  });

  boardEl.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (!drag.moved) {
      if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 4) return;
      drag.moved = true;
      drag.el.classList.add('dragging');
      boardEl.classList.add('dragging');
    }
    const r = boardEl.getBoundingClientRect(), size = r.width / 8;
    drag.el.style.transform =
      `translate(${e.clientX - r.left - size / 2}px, ${e.clientY - r.top - size / 2}px) scale(1.08)`;
    const over = sqAtPoint(e.clientX, e.clientY);
    setHover(over >= 0 && over !== drag.sq ? over : -1);
  });

  function endDrag(e, cancelled) {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    boardEl.classList.remove('dragging');
    setHover(-1);
    if (!d.moved) {
      if (d.wasSelected) select(-1); // second click on the same piece deselects
      return;
    }
    const to = cancelled ? -1 : sqAtPoint(e.clientX, e.clientY);
    if (to >= 0 && to !== d.sq && tryUserMove(d.sq, to, true)) return;
    setPos(d.el, d.sq, true); // slide back home
    if (to !== d.sq) select(-1);
  }
  boardEl.addEventListener('pointerup', e => endDrag(e, false));
  boardEl.addEventListener('pointercancel', e => endDrag(e, true));
  boardEl.addEventListener('contextmenu', e => e.preventDefault());

  function tryUserMove(from, to, dragged) {
    const cands = state.legal.filter(m => (m & 127) === from && ((m >> 7) & 127) === to);
    if (!cands.length) return false;
    if (cands.length > 1) { showPromotion(from, to, cands, dragged); return true; }
    commitMove(cands[0], !dragged);
    return true;
  }

  // -------------------------------------------------------- promotion ---
  function showPromotion(from, to, cands, dragged) {
    const el = pieceEls.get(from);
    setPos(el, to, !dragged);
    state.promo = { from, to };
    state.selected = -1;
    renderHighlights();

    const [x, y] = displayXY(to);
    const dir = y === 0 ? 1 : -1;
    const colour = state.pos.turn === WHITE ? 'w' : 'b';
    promoEl.textContent = '';
    [5, 4, 3, 2].forEach((pt, i) => { // Q R B N
      const m = cands.find(c => ((c >> 14) & 7) === pt);
      const btn = document.createElement('button');
      btn.style.left = x * 12.5 + '%';
      btn.style.top = (y + i * dir) * 12.5 + '%';
      const img = document.createElement('img');
      img.src = pieceSrc(colour + ' PNBRQK'[pt]);
      img.alt = ' PNBRQK'[pt];
      btn.append(img);
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        hidePromotion();
        commitMove(m, true);
      });
      promoEl.append(btn);
    });
    promoEl.hidden = false;
  }
  function hidePromotion() {
    promoEl.hidden = true;
    promoEl.textContent = '';
    state.promo = null;
  }
  promoEl.addEventListener('pointerdown', (e) => e.stopPropagation());
  promoEl.addEventListener('click', (e) => {
    if (e.target !== promoEl) return;
    hidePromotion();          // cancelled: pawn slides back
    syncPieces(null, true);
    renderHighlights();
  });

  // ------------------------------------------------------------- game ---
  function commitMove(m, animate) {
    const pos = state.pos;
    const san = pos.san(m, state.legal);
    pos.make(m);
    state.history.push({ move: m, san, uci: pos.uci(m) });
    state.selected = -1;
    afterPositionChange({ from: m & 127, to: (m >> 7) & 127 }, animate);
  }

  function afterPositionChange(hint, animate) {
    state.legal = state.pos.legalMoves();
    const st = state.pos.status(state.legal);
    state.over = st.over ? st : null;
    syncPieces(hint, animate);
    renderHighlights();
    renderMoves();
    updateStatus();
    updateBars();
    saveGame();
    updateEvalBarForState();
    if (state.over) showResult(); else hideResult();
    maybeStartEngine();
  }

  function newGame(fen) {
    cancelEngine();
    hidePromotion();
    state.startFen = typeof fen === 'string' ? fen : START_FEN;
    state.pos = new Position(state.startFen);
    state.history = [];
    state.selected = -1;
    state.info = null;
    renderInfo();
    afterPositionChange(null, true);
  }

  function takeBack() {
    if (state.promo) { hidePromotion(); }
    cancelEngine();
    const h = state.history;
    // undo back to (and including) the player's most recent move
    let i = h.length - 1;
    const firstColour = state.startFen.split(' ')[1] === 'b' ? BLACK : WHITE;
    while (i >= 0 && (i % 2 === 0 ? firstColour : firstColour ^ 8) !== state.player) i--;
    if (i < 0) { afterPositionChange(null, true); return; }
    while (h.length > i) { state.pos.unmake(); h.pop(); }
    state.selected = -1;
    state.info = null;
    renderInfo();
    afterPositionChange(null, true);
  }

  function setPlayer(colour) {
    if (state.player === colour) return;
    cancelEngine();
    state.player = colour;
    state.orientation = colour;
    localStorage.setItem('chess.player', colour);
    for (const b of sideEl.children) b.classList.toggle('on', +b.dataset.side === colour);
    buildSquares();
    syncPieces(null, true);
    renderEvalBar();
    renderHighlights();
    updateStatus();
    updateBars();
    maybeStartEngine();
  }

  function flipBoard() {
    state.orientation ^= 8;
    buildSquares();
    syncPieces(null, true);
    think.view.redraw();
    renderEvalBar();
    renderHighlights();
    updateBars();
    if (state.promo) { hidePromotion(); syncPieces(null, true); }
  }

  // ----------------------------------------------------------- engine ---
  function ensureWorker() {
    if (!state.worker) {
      state.worker = createEngineWorker();
      state.worker.onmessage = onEngineMessage;
    }
    return state.worker;
  }

  function maybeStartEngine() {
    if (state.over || state.engineBusy || state.pos.turn === state.player) return;
    state.engineBusy = true;
    state.engineStart = performance.now();
    const id = ++state.searchId;
    ensureWorker().postMessage({
      cmd: 'go', id, fen: state.startFen,
      moves: state.history.map(h => h.uci),
      opts: { ...LEVELS[state.level].opts, lines: think.enabled },
    });
    resetThinking();
    updateStatus();
    renderHighlights();
  }

  function cancelEngine() {
    state.searchId++;
    resetThinking();
    if (state.engineBusy && state.worker) {
      state.worker.terminate(); // a synchronous search can't be interrupted by message
      state.worker = null;
    }
    state.engineBusy = false;
  }

  function onEngineMessage(e) {
    const msg = e.data;
    if (msg.id !== state.searchId) return;
    think.queue.push(msg);
    pumpThinking();
  }

  /** Replay queued engine events; lines are paced by the speed setting. */
  function pumpThinking() {
    if (think.timer) return;
    while (think.queue.length) {
      const ev = think.queue.shift();
      if (ev.type === 'info') {
        state.info = { ...ev, side: state.pos.turn, ply: startPly() + state.history.length };
        renderInfo();
        if (think.enabled) think.view.setPv(ev.pv);
      } else if (ev.type === 'line') {
        if (!think.enabled) continue;
        const instant = think.skipping;
        const interval = 1000 / SPEEDS[think.speed];
        think.view.addLine(ev.moves, instant ? 0 : Math.min(interval * 0.85, 900));
        updateThinkCount();
        if (!instant) {
          think.timer = setTimeout(() => { think.timer = 0; pumpThinking(); }, interval);
          return;
        }
      } else if (ev.type === 'bestmove') {
        playEngineMove(ev);
      }
    }
    updateSkip();
  }

  function playEngineMove(msg) {
    const id = msg.id;
    const wait = Math.max(0, MIN_ENGINE_MS - (performance.now() - state.engineStart));
    setTimeout(() => {
      if (id !== state.searchId) return;
      state.engineBusy = false;
      think.view.clear(true);
      updateThinkCount();
      updateSkip();
      const m = msg.move && state.pos.moveFromUci(msg.move, state.legal);
      if (m) commitMove(m, true); else updateStatus();
    }, wait);
  }

  function resetThinking() {
    clearTimeout(think.timer);
    think.timer = 0;
    think.queue.length = 0;
    think.skipping = false;
    think.view.clear(false);
    updateThinkCount();
    updateSkip();
  }

  function skipThinking() {
    if (!state.engineBusy) return;
    think.skipping = true;
    clearTimeout(think.timer);
    think.timer = 0;
    pumpThinking();
  }

  function updateThinkCount() {
    const n = think.view.count;
    $('think-count').textContent = n ? n + (n === 1 ? ' line' : ' lines') : '';
  }
  function updateSkip() {
    $('skip').disabled = !(state.engineBusy && think.enabled && !think.skipping);
  }
  function setThinkingEnabled(on) {
    think.enabled = on;
    $('show-thinking').checked = on;
    document.querySelector('.thinking-controls').classList.toggle('thinking-off', !on);
    localStorage.setItem('chess.thinking', on ? '1' : '0');
    if (!on) { think.view.clear(true); skipThinking(); updateThinkCount(); }
    updateSkip();
  }
  function setThinkSpeed(i) {
    think.speed = i;
    $('think-speed').value = i;
    $('think-speed-label').textContent = SPEEDS[i] + ' / sec';
    localStorage.setItem('chess.thinkSpeed', i);
  }

  // ------------------------------------------------------- side panel ---
  /** Absolute ply of the start position (from its FEN move number and side to move). */
  function startPly() {
    const p = state.startFen.split(' ');
    return ((parseInt(p[5], 10) || 1) - 1) * 2 + (p[1] === 'b' ? 1 : 0);
  }

  function renderMoves() {
    movesEl.textContent = '';
    const h = state.history, base = startPly();
    for (let i = 0; i < h.length;) {
      const ply = base + i;
      const tr = document.createElement('tr');
      const n = document.createElement('td');
      n.textContent = (ply >> 1) + 1 + '.';
      tr.append(n);
      // A game starting with Black to move opens with "N. … move".
      const cells = ply % 2 ? [-2, i++] : [i++, i < h.length ? i++ : -1];
      for (const j of cells) {
        const td = document.createElement('td');
        if (j === -2) { td.textContent = '…'; td.classList.add('ellipsis'); }
        else if (j >= 0) td.textContent = h[j].san;
        if (j === h.length - 1) td.classList.add('current');
        tr.append(td);
      }
      movesEl.append(tr);
    }
    if (state.over) {
      const tr = document.createElement('tr');
      tr.className = 'result-row';
      const td = document.createElement('td');
      td.colSpan = 3;
      td.textContent = `${state.over.result} · ${state.over.reason}`;
      tr.append(td);
      movesEl.append(tr);
    }
    movesWrap.scrollTop = movesWrap.scrollHeight;
  }

  function formatScore(score, side) {
    if (!score) return '';
    const flip = side === WHITE ? 1 : -1;
    if (score.mate !== undefined) {
      const m = score.mate * flip;
      return (m > 0 ? '#' : '#-') + Math.abs(m);
    }
    const v = score.cp * flip / 100;
    return (v > 0 ? '+' : '') + v.toFixed(2);
  }

  // ------------------------------------------------- evaluation bar ---
  const evalBarEl = $('eval-bar'), evalFillEl = $('eval-fill'), evalLabelEl = $('eval-label');
  const bar = { white: 0.5, text: '0.0', isResult: false };

  /** Score (side-to-move POV) -> [White's share of the bar 0..1, label]. */
  function scoreToBar(score, side) {
    const flip = side === WHITE ? 1 : -1;
    if (score.mate !== undefined) {
      const m = score.mate * flip;
      return [m > 0 ? 1 : 0, 'M' + Math.abs(m)];
    }
    const cp = score.cp * flip;
    // Win-probability style curve: sensitive near equality, saturating when winning.
    const w = 1 / (1 + Math.exp(-0.00368208 * cp));
    return [Math.min(0.97, Math.max(0.03, w)), (Math.abs(cp) / 100).toFixed(1)];
  }

  function setEvalBar(white, text, isResult = false) {
    Object.assign(bar, { white, text, isResult });
    renderEvalBar();
  }

  function renderEvalBar() {
    const flipped = state.orientation === BLACK;
    evalBarEl.classList.toggle('flipped', flipped);
    evalFillEl.style.height = (bar.white * 100).toFixed(1) + '%';
    // Label sits at the end of whichever side is ahead.
    const whiteAhead = bar.white >= 0.5;
    evalLabelEl.className = 'eval-label ' + (whiteAhead !== flipped ? 'near' : 'far') +
                            (whiteAhead ? ' on-white' : ' on-black');
    evalLabelEl.textContent = bar.text;
  }

  function updateEvalBarForState() {
    if (state.over) {
      const r = state.over.result;
      setEvalBar(r === '1-0' ? 1 : r === '0-1' ? 0 : 0.5, r === '½-½' ? '½' : r, true);
    } else if (bar.isResult || !state.history.length) {
      setEvalBar(0.5, '0.0');
    }
  }

  function renderInfo() {
    const i = state.info;
    if (!i) { evalVal.textContent = '—'; evalMeta.textContent = ''; pvEl.textContent = ''; return; }
    evalVal.textContent = formatScore(i.score, i.side);
    setEvalBar(...scoreToBar(i.score, i.side));
    const kn = i.nodes >= 1e6 ? (i.nodes / 1e6).toFixed(1) + 'M' : Math.round(i.nodes / 1000) + 'k';
    evalMeta.textContent = `depth ${i.depth} · ${kn} nodes · ${(i.time / 1000).toFixed(1)}s`;
    let ply = i.ply, out = [];
    i.san.forEach((s, k) => {
      const num = (ply >> 1) + 1;
      if (ply % 2 === 0) out.push(num + '. ' + s);
      else out.push(k === 0 ? num + '… ' + s : s);
      ply++;
    });
    pvEl.textContent = out.join(' ');
    pvEl.title = pvEl.textContent;
  }

  function updateStatus() {
    statusEl.classList.remove('thinking');
    if (state.over) {
      const { result, reason } = state.over;
      if (result === '1-0' || result === '0-1') {
        const winner = result === '1-0' ? WHITE : BLACK;
        statusEl.textContent = `${reason[0].toUpperCase() + reason.slice(1)} — ${winner === state.player ? 'you win!' : 'computer wins'}`;
      } else statusEl.textContent = `Draw by ${reason}`;
    } else if (state.engineBusy) {
      statusEl.textContent = 'Computer is thinking';
      statusEl.classList.add('thinking');
    } else {
      statusEl.textContent = state.pos.inCheck() ? 'Your move — check!' : 'Your move';
    }
  }

  function updateBars() {
    const set = (el, colour) => {
      el.querySelector('.dot').className = 'dot ' + (colour === WHITE ? 'white' : 'black');
      el.querySelector('.name').textContent = colour === state.player ? 'You' : `Computer (level ${state.level + 1})`;
      el.classList.toggle('active', !state.over && state.pos.turn === colour);
    };
    set($('bottom-bar'), state.orientation);
    set($('top-bar'), state.orientation ^ 8);
  }

  let resultTimer = 0;
  function showResult() {
    const { result, reason } = state.over;
    const decisive = result !== '½-½';
    const text = decisive ? ((result === '1-0' ? WHITE : BLACK) === state.player ? 'You win' : 'Computer wins') : 'Draw';
    resultEl.innerHTML = `<b>${text}</b>${result} · ${reason}`;
    resultEl.hidden = false;
    clearTimeout(resultTimer);
    resultTimer = setTimeout(hideResult, 4000);
  }
  function hideResult() { resultEl.hidden = true; }

  // ------------------------------------------------------ persistence ---
  function saveGame() {
    try {
      localStorage.setItem('chess.fen', state.startFen);
      localStorage.setItem('chess.moves', JSON.stringify(state.history.map(h => h.uci)));
    } catch (_) {}
  }
  function loadGame() {
    try {
      const p = localStorage.getItem('chess.player');
      if (p !== null) state.player = state.orientation = +p === BLACK ? BLACK : WHITE;
      const l = localStorage.getItem('chess.level');
      if (l !== null && LEVELS[+l]) state.level = +l;
      const saved = C.validateFen(localStorage.getItem('chess.fen') || START_FEN);
      state.startFen = saved.ok ? saved.fen : START_FEN;
      state.pos = new Position(state.startFen);
      const moves = JSON.parse(localStorage.getItem('chess.moves') || '[]');
      for (const u of moves) {
        const m = state.pos.moveFromUci(u);
        if (!m) break;
        const san = state.pos.san(m);
        state.pos.make(m);
        state.history.push({ move: m, san, uci: u });
      }
    } catch (_) { /* ignore corrupt storage */ }
  }

  // ------------------------------------------------------------- init ---
  LEVELS.forEach((l, i) => {
    const o = document.createElement('option');
    o.value = i; o.textContent = l.name;
    levelEl.append(o);
  });
  levelEl.addEventListener('change', () => {
    state.level = +levelEl.value;
    localStorage.setItem('chess.level', state.level);
    updateBars();
  });
  sideEl.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b) setPlayer(+b.dataset.side);
  });
  $('new-game').addEventListener('click', () => newGame());
  $('undo').addEventListener('click', takeBack);
  $('flip').addEventListener('click', flipBoard);
  $('skip').addEventListener('click', skipThinking);
  $('show-thinking').addEventListener('change', e => setThinkingEnabled(e.target.checked));
  $('think-speed').addEventListener('input', e => setThinkSpeed(+e.target.value));
  resultEl.addEventListener('click', hideResult);

  // ------------------------------------------------------- FEN import ---
  const fenDialog = $('fen-dialog'), fenInput = $('fen-input'), fenMsg = $('fen-msg');
  const fenSide = $('fen-side');

  function openFenDialog(text) {
    fenInput.value = text !== undefined ? text : state.pos.fen();
    validateFenInput();
    if (!fenDialog.open) fenDialog.showModal();
    fenInput.focus();
    fenInput.select();
  }

  function validateFenInput() {
    const r = C.validateFen(fenInput.value);
    fenMsg.textContent = '';
    fenMsg.className = 'fen-msg ' + (r.ok ? 'ok' : 'error');
    fenInput.classList.toggle('invalid', !r.ok);
    $('fen-load').disabled = !r.ok;
    if (!r.ok) { fenMsg.textContent = r.error; return r; }
    const p = new Position(r.fen);
    const st = p.status();
    const who = r.turn === WHITE ? 'White' : 'Black';
    fenMsg.textContent = st.over ? `Valid, but the game is already over (${st.reason}).`
                                 : `Valid position, ${who} to move.`;
    for (const w of r.warnings) {
      const s = document.createElement('span');
      s.className = 'warn';
      s.textContent = '⚠ ' + w;
      fenMsg.append(s);
    }
    return r;
  }

  function loadPosition(fen, side) {
    cancelEngine();
    state.player = side;
    state.orientation = side;
    localStorage.setItem('chess.player', side);
    for (const b of sideEl.children) b.classList.toggle('on', +b.dataset.side === side);
    buildSquares();
    newGame(fen);
  }

  fenInput.addEventListener('input', validateFenInput);
  fenInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('fen-form').requestSubmit(); }
  });
  $('fen-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const r = validateFenInput();
    if (!r.ok) return;
    const side = fenSide.value === 'turn' ? r.turn : +fenSide.value;
    fenDialog.close();
    loadPosition(r.fen, side);
  });
  $('fen-open').addEventListener('click', () => openFenDialog());
  $('fen-cancel').addEventListener('click', () => fenDialog.close());
  $('fen-startpos').addEventListener('click', () => { fenInput.value = START_FEN; validateFenInput(); fenInput.focus(); });
  $('fen-copy').addEventListener('click', async () => {
    fenInput.select();
    try { await navigator.clipboard.writeText(fenInput.value.trim()); }
    catch (_) { document.execCommand('copy'); }
    const btn = $('fen-copy');
    btn.textContent = 'Copied ✓';
    setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
  });
  fenDialog.addEventListener('click', (e) => { if (e.target === fenDialog) fenDialog.close(); }); // backdrop

  // Pasting a FEN anywhere on the page opens the dialog with it.
  document.addEventListener('paste', (e) => {
    if (e.target.closest('input, textarea, select')) return;
    const text = (e.clipboardData || window.clipboardData).getData('text').trim();
    if ((text.match(/\//g) || []).length === 7) { e.preventDefault(); openFenDialog(text); }
  });

  document.addEventListener('keydown', (e) => {
    if (fenDialog.open || e.target.closest('select, input, textarea')) return;
    if (e.key === 'f' || e.key === 'F') flipBoard();
    else if (e.key === 'ArrowLeft') takeBack();
    else if (e.key === 'Escape') { select(-1); }
    else if (e.key === 's' || e.key === 'S') skipThinking();
  });

  // Warm the image cache so promotions/new pieces never flash.
  for (const c of 'wb') for (const t of 'PNBRQK') new Image().src = pieceSrc(c + t);

  loadGame();
  {
    const sp = localStorage.getItem('chess.thinkSpeed');
    setThinkSpeed(sp !== null && SPEEDS[+sp] ? +sp : 4);
    setThinkingEnabled(localStorage.getItem('chess.thinking') !== '0');
  }
  levelEl.value = state.level;
  for (const b of sideEl.children) b.classList.toggle('on', +b.dataset.side === state.player);
  buildSquares();
  renderInfo();
  afterPositionChange(null, false);

  // Exposed for experimenting from the console (and for the thinking-lines work).
  window.chess = {
    state, C, LEVELS, think,
    loadFen(fen) {
      const r = C.validateFen(fen);
      if (!r.ok) throw new Error(r.error);
      newGame(r.fen);
    },
  };
})();
