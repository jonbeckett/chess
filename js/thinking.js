/**
 * @file ThinkingView: draws the engine's candidate lines on the board.
 *
 * The overlay is an <svg> with `viewBox="0 0 8 8"`, one unit per square,
 * laid over the board. Two layers:
 *
 *   - ghost layer: every variation the engine has reported this search, as
 *     faint arrows (the thinking side's moves blue, replies red), and
 *   - PV layer: the current best line, drawn boldly on top in green.
 *
 * ## Fanning out repeated routes
 * Many lines share moves, e.g. a dozen variations all starting Nf3. To keep
 * them visible, each route (a pair of squares, either direction) has
 * numbered "slots". A new segment takes the lowest free slot, and slot n
 * is bent sideways by an amount that grows with n, alternating sides:
 * 0 (straight), +1, -1, +2, -2... When a line is retired, its slots are
 * freed for reuse.
 *
 * The view only draws. ui.js decides when lines arrive and how fast.
 */
class ThinkingView {
  static NS = 'http://www.w3.org/2000/svg';

  /** Lines kept on the board at once; the oldest are retired beyond this. */
  static MAX_LINES = 160;
  /** Plies drawn per line by default. */
  static DEFAULT_PLIES = 6;
  /** Delay before a faded line is removed: a little longer than the 0.5s `.gone` fade in style.css. */
  static FADE_MS = 600;
  /** Extra time after drawing before a line loses its "fresh" highlight. */
  static FRESH_HOLD_MS = 250;
  /** Sideways bend per slot step, in squares, and the most it will bend. */
  static BEND_STEP = 0.11;
  static BEND_MAX = 1.3;
  /** How far each arrow stops short of the target centre, so the head lands on it. */
  static GHOST_SHORTEN = 0.2;
  static PV_SHORTEN = 0.28;

  /**
   * @param {SVGSVGElement} svg  the overlay element (its contents are replaced)
   * @param {(sq: number) => [number, number]} toXY  maps a 0x88 square to
   *   its display [column, row]. It is a callback so it follows board flips.
   */
  constructor(svg, toXY) {
    this.svg = svg;
    this.toXY = toXY;
    /**
     * Lines on the board, oldest first.
     * @type {{moves: {from: number, to: number}[], segSlots: [string, number][], el: SVGGElement}[]}
     */
    this.lines = [];
    /** @type {Map<string, boolean[]>} route key -> which slots are taken */
    this.slots = new Map();
    /** @type {string[] | null} current best line (UCI) */
    this.pv = null;

    svg.textContent = '';
    this.ghostLayer = this.createEl('g');
    this.pvLayer = this.createEl('g');
    svg.append(this.createArrowheads(), this.ghostLayer, this.pvLayer);
  }

  /** Number of variations currently drawn. */
  get count() { return this.lines.length; }

  // ------------------------------------------------------------------
  // SVG helpers
  // ------------------------------------------------------------------

  /** Create an SVG element with the given attributes. */
  createEl(tag, attrs = {}) {
    const el = document.createElementNS(ThinkingView.NS, tag);
    for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
    return el;
  }

  /** <defs> with one arrowhead marker per style: #arrow-us, #arrow-them, #arrow-pv. */
  createArrowheads() {
    const defs = this.createEl('defs');
    for (const name of ['us', 'them', 'pv']) {
      const size = name === 'pv' ? '3' : '3.4';
      const marker = this.createEl('marker', {
        id: 'arrow-' + name, viewBox: '0 0 10 10', refX: '5', refY: '5',
        markerWidth: size, markerHeight: size, orient: 'auto-start-reverse',
      });
      marker.append(this.createEl('path', { d: 'M0,0 L10,5 L0,10 z', class: 'head-' + name }));
      defs.append(marker);
    }
    return defs;
  }

  /** "e2e4" -> { from, to } as 0x88 squares. The promotion letter is ignored. */
  static parse(uci) {
    const sq = s => (s.charCodeAt(1) - 49) * 16 + (s.charCodeAt(0) - 97);
    return { from: sq(uci.slice(0, 2)), to: sq(uci.slice(2, 4)) };
  }

  /** Route key: the same for A->B and B->A. */
  static routeKey({ from, to }) {
    return Math.min(from, to) + '-' + Math.max(from, to);
  }

  // ------------------------------------------------------------------
  // Slots
  // ------------------------------------------------------------------

  /** Take the lowest free slot on route `key`. */
  allocSlot(key) {
    let used = this.slots.get(key);
    if (!used) this.slots.set(key, used = []);
    let i = 0;
    while (used[i]) i++;
    used[i] = true;
    return i;
  }

  freeSlot(key, i) {
    const used = this.slots.get(key);
    if (used) used[i] = false;
  }

  /** Slot number -> sideways bend in squares: 0, +s, -s, +2s, -2s... (capped). */
  static slotOffset(slot) {
    if (!slot) return 0;
    const mag = Math.min(Math.ceil(slot / 2) * ThinkingView.BEND_STEP, ThinkingView.BEND_MAX);
    return slot % 2 ? mag : -mag;
  }

  // ------------------------------------------------------------------
  // Geometry
  // ------------------------------------------------------------------

  /**
   * SVG path data for a quadratic curve from the centre of `from` to the
   * centre of `to`, bowed sideways by `offset` squares at its midpoint.
   *
   * @param {number} shortenEnd  stop this far (in squares) before the end
   *   centre, so the arrowhead's tip lands on it rather than past it
   */
  segmentPath(from, to, offset, shortenEnd) {
    const [ax, ay] = this.toXY(from), [bx, by] = this.toXY(to);
    const x0 = ax + 0.5, y0 = ay + 0.5;
    let x1 = bx + 0.5, y1 = by + 0.5;

    // Unit normal to the route. It is worked out from the lower-numbered
    // square, so A->B and B->A bend to the same side for the same slot
    // and share one fan.
    const [px, py] = from < to ? [x1 - x0, y1 - y0] : [x0 - x1, y0 - y1];
    const len = Math.hypot(px, py) || 1;
    const nx = -py / len, ny = px / len;

    // A quadratic's apex sits halfway to its control point, hence * 2.
    const cx = (x0 + x1) / 2 + nx * offset * 2;
    const cy = (y0 + y1) / 2 + ny * offset * 2;

    if (shortenEnd) {
      // Step back along the curve's final direction (control point -> end).
      const tx = x1 - cx, ty = y1 - cy, tl = Math.hypot(tx, ty) || 1;
      x1 -= tx / tl * shortenEnd;
      y1 -= ty / tl * shortenEnd;
    }
    const f = v => v.toFixed(3);
    return `M${f(x0)} ${f(y0)} Q${f(cx)} ${f(cy)} ${f(x1)} ${f(y1)}`;
  }

  // ------------------------------------------------------------------
  // Ghost lines
  // ------------------------------------------------------------------

  /**
   * Add a variation.
   * @param {string[]} ucis  moves in UCI; the first is the thinking side's
   * @param {number} drawMs  time for the line to draw itself in, segment by
   *   segment (0 = appear at once)
   * @param {number} [maxPlies]  draw at most this many moves of it
   */
  addLine(ucis, drawMs, maxPlies = ThinkingView.DEFAULT_PLIES) {
    const moves = ucis.slice(0, maxPlies).map(ThinkingView.parse);
    const line = {
      moves,
      segSlots: moves.map(mv => {
        const key = ThinkingView.routeKey(mv);
        return [key, this.allocSlot(key)];
      }),
      el: this.createEl('g', { class: 'ghost-line' + (drawMs ? ' fresh' : '') }),
    };
    this.renderLine(line, drawMs);
    this.ghostLayer.append(line.el);
    this.lines.push(line);

    if (drawMs) {
      setTimeout(() => line.el.classList.remove('fresh'), drawMs + ThinkingView.FRESH_HOLD_MS);
    }
    while (this.lines.length > ThinkingView.MAX_LINES) this.retire(this.lines.shift());
  }

  /**
   * (Re)build a line's segments. Each ply is fainter than the last. When
   * animated, each segment's stroke is "drawn" with a dash-offset
   * transition, one after another, and its arrowhead appears when the
   * segment is complete.
   */
  renderLine(line, drawMs) {
    line.el.textContent = '';
    const segMs = drawMs ? drawMs / line.moves.length : 0;

    line.moves.forEach((mv, i) => {
      const side = i % 2 ? 'them' : 'us';
      const group = this.createEl('g', { opacity: (1 - i * 0.13).toFixed(2) });
      const offset = ThinkingView.slotOffset(line.segSlots[i][1]);
      const path = this.createEl('path', {
        d: this.segmentPath(mv.from, mv.to, offset, ThinkingView.GHOST_SHORTEN),
        class: 'seg seg-' + side,
      });
      const arrowhead = `url(#arrow-${side})`;

      if (segMs) {
        // pathLength=1 lets the dash pattern work in fractions of the path.
        path.setAttribute('pathLength', '1');
        path.style.strokeDasharray = '1 1';
        path.style.strokeDashoffset = '1';  // hidden
        path.style.transition = `stroke-dashoffset ${segMs.toFixed(0)}ms linear ${(i * segMs).toFixed(0)}ms`;
        setTimeout(() => path.setAttribute('marker-end', arrowhead), (i + 1) * segMs);
        // Two frames: let the hidden state render before starting the transition.
        requestAnimationFrame(() => requestAnimationFrame(() => { path.style.strokeDashoffset = '0'; }));
      } else {
        path.setAttribute('marker-end', arrowhead);
      }
      group.append(path);
      line.el.append(group);
    });
  }

  /** Free a line's slots and fade it out. */
  retire(line) {
    for (const [key, slot] of line.segSlots) this.freeSlot(key, slot);
    line.el.classList.add('gone');
    setTimeout(() => line.el.remove(), ThinkingView.FADE_MS);
  }

  // ------------------------------------------------------------------
  // Principal variation
  // ------------------------------------------------------------------

  /**
   * Show `ucis` as the current best line, replacing the previous one.
   * @param {string[] | null} ucis  null removes it
   */
  setPv(ucis, maxPlies = ThinkingView.DEFAULT_PLIES) {
    this.pv = ucis ? ucis.slice(0, maxPlies) : null;
    this.renderPv();
  }

  renderPv() {
    this.pvLayer.textContent = '';
    if (!this.pv) return;
    this.pv.map(ThinkingView.parse).forEach((mv, i) => {
      const group = this.createEl('g', { opacity: Math.max(0.25, 0.9 - i * 0.14).toFixed(2) });
      group.append(this.createEl('path', {
        d: this.segmentPath(mv.from, mv.to, 0, ThinkingView.PV_SHORTEN),
        class: 'seg seg-pv',
        'marker-end': 'url(#arrow-pv)',
      }));
      this.pvLayer.append(group);
    });
  }

  // ------------------------------------------------------------------
  // Whole view
  // ------------------------------------------------------------------

  /** Rebuild everything instantly, e.g. after the board is flipped. */
  redraw() {
    for (const line of this.lines) this.renderLine(line, 0);
    this.renderPv();
  }

  /**
   * Remove all lines and the PV.
   * @param {boolean} [fade]  fade out (true) or vanish immediately
   */
  clear(fade) {
    const old = [this.ghostLayer, this.pvLayer].flatMap(layer => [...layer.children]);
    this.lines = [];
    this.slots.clear();
    this.pv = null;
    if (!fade) { old.forEach(el => el.remove()); return; }
    old.forEach(el => el.classList.add('gone'));
    setTimeout(() => old.forEach(el => el.remove()), ThinkingView.FADE_MS);
  }
}
