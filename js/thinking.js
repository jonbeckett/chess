/*
 * ThinkingView: draws the engine's considered variations as ghosted arrows on
 * the board overlay <svg> (viewBox 0 0 8 8, one unit per square).
 *
 * Each variation is a <g class="ghost-line"> of segments. A segment that
 * retraces a route already on the board (same pair of squares, either
 * direction) takes the next free "slot" and is bent further out: slots go
 * 0 (straight), +1, -1, +2, -2 ... so repeated routes fan out to both sides.
 */
class ThinkingView {
  constructor(svg, toXY) {
    this.svg = svg;
    this.toXY = toXY;               // square -> [x, y] display column / row
    this.maxLines = 160;            // oldest lines are retired beyond this
    this.lines = [];                // { moves: [{from,to}], segSlots: [[key,slot]], el }
    this.slots = new Map();         // route key -> array of used flags
    this.pv = null;

    const NS = ThinkingView.NS;
    svg.textContent = '';
    const defs = document.createElementNS(NS, 'defs');
    for (const name of ['us', 'them', 'pv']) {
      const m = document.createElementNS(NS, 'marker');
      m.setAttribute('id', 'arrow-' + name);
      m.setAttribute('viewBox', '0 0 10 10');
      m.setAttribute('refX', '5');
      m.setAttribute('refY', '5');
      m.setAttribute('markerWidth', name === 'pv' ? '3' : '3.4');
      m.setAttribute('markerHeight', name === 'pv' ? '3' : '3.4');
      m.setAttribute('orient', 'auto-start-reverse');
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', 'M0,0 L10,5 L0,10 z');
      p.setAttribute('class', 'head-' + name);
      m.append(p);
      defs.append(m);
    }
    this.ghostLayer = document.createElementNS(NS, 'g');
    this.pvLayer = document.createElementNS(NS, 'g');
    svg.append(defs, this.ghostLayer, this.pvLayer);
  }

  static parse(uci) {
    const sq = s => (s.charCodeAt(1) - 49) * 16 + (s.charCodeAt(0) - 97);
    return { from: sq(uci.slice(0, 2)), to: sq(uci.slice(2, 4)) };
  }

  get count() { return this.lines.length; }

  // ------------------------------------------------------------ slots --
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
  static slotOffset(slot) {
    if (!slot) return 0;
    const mag = Math.min(Math.ceil(slot / 2) * 0.11, 1.3);
    return slot % 2 ? mag : -mag;
  }

  // ---------------------------------------------------------- drawing --
  /** Quadratic path from square to square, bowed sideways by `offset` squares. */
  segmentPath(from, to, offset, shortenEnd) {
    const [ax, ay] = this.toXY(from), [bx, by] = this.toXY(to);
    const x0 = ax + 0.5, y0 = ay + 0.5;
    let x1 = bx + 0.5, y1 = by + 0.5;
    // Bend direction is fixed per square pair, so A->B and B->A share a fan.
    const [px, py] = from < to ? [x1 - x0, y1 - y0] : [x0 - x1, y0 - y1];
    const len = Math.hypot(px, py) || 1;
    const nx = -py / len, ny = px / len;
    // A quadratic's apex sits halfway to its control point, hence * 2.
    const cx = (x0 + x1) / 2 + nx * offset * 2, cy = (y0 + y1) / 2 + ny * offset * 2;
    if (shortenEnd) { // stop short of the centre so the arrowhead lands on it
      const tx = x1 - cx, ty = y1 - cy, tl = Math.hypot(tx, ty) || 1;
      x1 -= tx / tl * shortenEnd; y1 -= ty / tl * shortenEnd;
    }
    const f = v => v.toFixed(3);
    return `M${f(x0)} ${f(y0)} Q${f(cx)} ${f(cy)} ${f(x1)} ${f(y1)}`;
  }

  /**
   * Add a variation. `moves` are UCI strings, first move by the thinking side.
   * `drawMs` is how long the line takes to draw itself (0 = instantly).
   */
  addLine(ucis, drawMs, maxPlies = 6) {
    const NS = ThinkingView.NS;
    const moves = ucis.slice(0, maxPlies).map(ThinkingView.parse);
    const line = { moves, segSlots: [], el: document.createElementNS(NS, 'g') };
    line.el.setAttribute('class', 'ghost-line' + (drawMs ? ' fresh' : ''));
    moves.forEach((mv, i) => {
      const key = Math.min(mv.from, mv.to) + '-' + Math.max(mv.from, mv.to);
      line.segSlots.push([key, this.allocSlot(key)]);
    });
    this.renderLine(line, drawMs);
    this.ghostLayer.append(line.el);
    this.lines.push(line);

    if (drawMs) {
      const total = drawMs + 250;
      setTimeout(() => line.el.classList.remove('fresh'), total);
    }
    while (this.lines.length > this.maxLines) this.retire(this.lines.shift());
  }

  renderLine(line, drawMs) {
    const NS = ThinkingView.NS;
    line.el.textContent = '';
    const n = line.moves.length;
    const segMs = drawMs ? drawMs / n : 0;
    line.moves.forEach((mv, i) => {
      const side = i % 2 ? 'them' : 'us';
      const g = document.createElementNS(NS, 'g');
      g.setAttribute('opacity', (1 - i * 0.13).toFixed(2));
      const p = document.createElementNS(NS, 'path');
      const offset = ThinkingView.slotOffset(line.segSlots[i][1]);
      p.setAttribute('d', this.segmentPath(mv.from, mv.to, offset, 0.2));
      p.setAttribute('class', 'seg seg-' + side);
      if (segMs) {
        p.setAttribute('pathLength', '1');
        p.style.strokeDasharray = '1 1';
        p.style.strokeDashoffset = '1';
        p.style.transition = `stroke-dashoffset ${segMs.toFixed(0)}ms linear ${(i * segMs).toFixed(0)}ms`;
        setTimeout(() => p.setAttribute('marker-end', `url(#arrow-${side})`), (i + 1) * segMs);
        requestAnimationFrame(() => requestAnimationFrame(() => { p.style.strokeDashoffset = '0'; }));
      } else {
        p.setAttribute('marker-end', `url(#arrow-${side})`);
      }
      g.append(p);
      line.el.append(g);
    });
  }

  retire(line) {
    for (const [key, slot] of line.segSlots) this.freeSlot(key, slot);
    line.el.classList.add('gone');
    setTimeout(() => line.el.remove(), 600);
  }

  /** Current best line, drawn boldly on top. */
  setPv(ucis, maxPlies = 6) {
    this.pv = ucis ? ucis.slice(0, maxPlies) : null;
    this.renderPv();
  }

  renderPv() {
    const NS = ThinkingView.NS;
    this.pvLayer.textContent = '';
    if (!this.pv) return;
    this.pv.map(ThinkingView.parse).forEach((mv, i) => {
      const g = document.createElementNS(NS, 'g');
      g.setAttribute('opacity', Math.max(0.25, 0.9 - i * 0.14).toFixed(2));
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', this.segmentPath(mv.from, mv.to, 0, 0.28));
      p.setAttribute('class', 'seg seg-pv');
      p.setAttribute('marker-end', 'url(#arrow-pv)');
      g.append(p);
      this.pvLayer.append(g);
    });
  }

  /** Rebuild everything instantly (e.g. after the board is flipped). */
  redraw() {
    for (const line of this.lines) this.renderLine(line, 0);
    this.renderPv();
  }

  clear(fade) {
    const old = [this.ghostLayer, this.pvLayer].flatMap(l => [...l.children]);
    this.lines = [];
    this.slots.clear();
    this.pv = null;
    if (!fade) { old.forEach(e => e.remove()); return; }
    old.forEach(e => e.classList.add('gone'));
    setTimeout(() => old.forEach(e => e.remove()), 600);
  }
}
ThinkingView.NS = 'http://www.w3.org/2000/svg';
