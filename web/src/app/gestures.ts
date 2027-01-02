/*
 * The pointer on a chart. Neither ECharts nor echarts-gl is used for this: ECharts zooms a log axis as if it were linear
 * and in fixed jumps, and echarts-gl turns a box by the last move in each frame only, so it lags behind the hand.
 *
 * Both kinds of chart answer alike. The wheel, or a pinch, zooms at the pointer. A drag moves what is under it: a flat
 * chart slides, a 3D one turns (and slides with Shift or the right button). A double click goes back to the start.
 */

/** What part of each axis is in view, as fractions of the full axis. */
export type View = { x: [number, number]; y: [number, number] };
export const FULL: View = { x: [0, 1], y: [0, 1] };
export const isFull = (v: View) => v.x[1] - v.x[0] > 0.999 && v.y[1] - v.y[0] > 0.999;

type Point = { x: number; y: number };
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Eases a list of numbers to their target, a frame at a time. */
function easing(read: () => number[], write: (v: number[]) => void, near: number) {
  let target: number[] | null = null, frame = 0, last = 0;
  const step = (now: number) => {
    const at = read(), share = 1 - Math.exp(-Math.min(now - last, 50) / 55);
    last = now;
    const next = at.map((v, i) => v + (target![i] - v) * share);
    const done = next.every((v, i) => Math.abs(v - target![i]) < near);
    write(done ? target! : next);
    if (done) { target = null; frame = 0; } else frame = requestAnimationFrame(step);
  };
  return {
    to(v: number[]) { target = v; if (!frame) { last = performance.now(); frame = requestAnimationFrame(step); } },
    /** Where it is going, or where it is. */
    goal: () => target ?? read(),
    stop() { cancelAnimationFrame(frame); frame = 0; target = null; },
  };
}

/** Wheel, pinch, drag, click and double click on an element, told apart. */
function gestures(element: HTMLElement, on: {
  /** Whether a wheel turn this way would change the chart. If not, the page has it. */
  zooms: (factor: number) => boolean;
  zoom: (factor: number, at: Point, direct: boolean) => void;
  drag: (dx: number, dy: number, slide: boolean) => void;
  canDrag: () => boolean;
  start?: () => void;
  move?: (at: Point) => void;
  leave?: () => void;
  click?: (at: Point) => void;
  reset: () => void;
}) {
  const off = new AbortController(), listen = { signal: off.signal, capture: true };
  const at = (e: { clientX: number; clientY: number }) => { const b = element.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; };
  const down = new Map<number, Point>();
  let from: Point | null = null, dragging = false, slide = false, spread = 0, scrolled = 0;

  element.addEventListener("wheel", (e) => {
    e.stopPropagation();
    const turn = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
    if (!turn) return;
    const factor = Math.exp(clamp(turn, -200, 200) * (e.ctrlKey ? 0.01 : 0.002)); // a pinch on a trackpad comes as a wheel with Ctrl
    // A page that is being scrolled keeps scrolling when the chart comes under the pointer.
    const page = element.closest(".sb-scroll"), now = performance.now();
    const scrolling = !e.ctrlKey && (now - scrolled < 250 || (turn < 0 && !on.zooms(2) && (page?.scrollTop ?? 0) > 0));
    if (scrolling || !on.zooms(factor)) { scrolled = now; if (e.ctrlKey) e.preventDefault(); return; }
    e.preventDefault();
    on.zoom(factor, at(e), false);
  }, { ...listen, passive: false });

  element.addEventListener("pointerdown", (e) => {
    down.set(e.pointerId, at(e));
    dragging = false;
    from = at(e);
    slide = e.shiftKey || e.button === 2 || e.button === 1;
    if (down.size === 2) { const [p, q] = [...down.values()]; spread = Math.hypot(p.x - q.x, p.y - q.y); }
  }, listen);
  element.addEventListener("pointermove", (e) => {
    const now = at(e), before = down.get(e.pointerId);
    if (!before) { on.move?.(now); return; }
    down.set(e.pointerId, now);
    if (down.size === 2) {
      const [p, q] = [...down.values()], next = Math.hypot(p.x - q.x, p.y - q.y);
      if (spread > 0 && next > 0) on.zoom(spread / next, { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 }, true);
      spread = next;
      dragging = true;
      e.stopPropagation();
      return;
    }
    if (!dragging) {
      if (!from || Math.hypot(now.x - from.x, now.y - from.y) < 4 || !on.canDrag()) return;
      dragging = true;
      element.setPointerCapture(e.pointerId);
      element.dataset.dragging = "";
      on.start?.();
      on.drag(now.x - from.x, now.y - from.y, slide);
    } else on.drag(now.x - before.x, now.y - before.y, slide);
    e.stopPropagation();
  }, listen);
  const up = (e: PointerEvent) => {
    if (!down.delete(e.pointerId)) return;
    if (!dragging && e.type === "pointerup" && e.button === 0 && from) {
      const now = at(e);
      if (Math.hypot(now.x - from.x, now.y - from.y) < 4) on.click?.(now);
    }
    if (!down.size) { from = null; delete element.dataset.dragging; }
  };
  element.addEventListener("pointerup", up, listen);
  element.addEventListener("pointercancel", up, listen);
  element.addEventListener("pointerleave", () => { if (!down.size) on.leave?.(); }, { signal: off.signal });
  element.addEventListener("dblclick", () => on.reset(), listen);
  element.addEventListener("contextmenu", (e) => { if (dragging) e.preventDefault(); }, listen);
  return () => off.abort();
}

/** A flat chart: `along` are the axes that zoom. The chart is drawn again for each view, so its ticks and names follow. */
export function flatGestures(chart: any, element: HTMLElement, o: {
  along: () => "xy" | "x" | null;
  view: () => View; setView: (v: View) => void;
  pick: (data: any) => void;
}) {
  const list = (v: View) => [...v.x, ...v.y];
  const ease = easing(() => list(o.view()), (v) => o.setView({ x: [v[0], v[1]], y: [v[2], v[3]] }), 0.0005);
  const plot = () => chart.getModel()?.getComponent("grid")?.coordinateSystem?.getRect();
  const fit = ([lo, hi]: number[]): [number, number] => {
    const size = Math.min(1, hi - lo), from = clamp(lo, 0, 1 - size);
    return [from, from + size];
  };
  const go = (v: View, direct: boolean) => { if (direct) { ease.stop(); o.setView(v); } else ease.to(list(v)); };

  // ---- pointing: the nearest point is the one meant, so a small mark is as easy to point at as a large one
  type Hit = Point & { seriesIndex: number; dataIndex: number; data: any };
  let hits: Hit[] | null = null, held: Hit | null = null;
  const all = () => hits ??= (chart.getOption()?.series ?? []).flatMap((s: any, seriesIndex: number) => (s.data ?? []).flatMap((data: any, dataIndex: number) => {
    if (!data?.hover) return [];
    const [x, y] = chart.convertToPixel({ gridIndex: 0 }, data.value), r = plot();
    return x >= r.x - 2 && x <= r.x + r.width + 2 && y >= r.y - 2 && y <= r.y + r.height + 2 ? [{ x, y, seriesIndex, dataIndex, data }] : [];
  }));
  const nearest = (at: Point, reach: number) => all().reduce((best: { hit: Hit | null; far: number }, hit: Hit) => {
    const far = Math.hypot(hit.x - at.x, hit.y - at.y);
    return far < best.far ? { hit, far } : best;
  }, { hit: null, far: reach }).hit;
  const hold = (hit: Hit | null) => {
    if (hit?.seriesIndex === held?.seriesIndex && hit?.dataIndex === held?.dataIndex) return;
    if (held) chart.dispatchAction({ type: "downplay", seriesIndex: held.seriesIndex });
    held = hit;
    element.style.cursor = hit ? "pointer" : "";
    if (!hit) return chart.dispatchAction({ type: "hideTip" });
    chart.dispatchAction({ type: "highlight", seriesIndex: hit.seriesIndex, dataIndex: hit.dataIndex });
    chart.dispatchAction({ type: "showTip", seriesIndex: hit.seriesIndex, dataIndex: hit.dataIndex });
  };

  const stop = gestures(element, {
    zooms: (factor) => !!o.along() && (factor < 1 || !isFull(o.view())),
    zoom: (factor, at, direct) => {
      const r = plot(), along = o.along();
      if (!r || !along) return;
      hold(null);
      const [x0, x1, y0, y1] = ease.goal();
      const scale = ([lo, hi]: number[], share: number) => {
        const size = clamp((hi - lo) * factor, 0.04, 1), held = lo + (hi - lo) * share;
        return fit([held - size * share, held + size * (1 - share)]);
      };
      go({ x: scale([x0, x1], clamp((at.x - r.x) / r.width, 0, 1)), y: along === "xy" ? scale([y0, y1], clamp(1 - (at.y - r.y) / r.height, 0, 1)) : [0, 1] }, direct);
    },
    canDrag: () => !!o.along() && !isFull(o.view()),
    start: () => hold(null),
    drag: (dx, dy) => {
      const r = plot(), { x, y } = o.view();
      const mx = dx / r.width * (x[1] - x[0]), my = dy / r.height * (y[1] - y[0]);
      go({ x: fit([x[0] - mx, x[1] - mx]), y: fit([y[0] + my, y[1] + my]) }, true);
    },
    move: (at) => { if (plot()) hold(nearest(at, 30)); },
    leave: () => hold(null),
    click: (at) => { const hit = plot() ? nearest(at, 30) : null; if (hit) { hold(hit); o.pick(hit.data); } },
    reset: () => go(FULL, false),
  });
  return { stop, redrawn: () => { hits = held = null; }, reset: () => go(FULL, false) };
}

type Camera = { alpha: number; beta: number; size: number; center: [number, number, number] };

/** A 3D chart: the camera is set here, and echarts-gl only draws what it sees. */
export function boxGestures(chart: any, element: HTMLElement) {
  let rules: any = null, now: Camera | null = null;
  const control = () => chart._componentsViews?.find((view: any) => view._control)?._control;
  const list = (c: Camera) => [c.alpha, c.beta, c.size, ...c.center];
  const show = (v: number[]) => {
    now = { alpha: v[0], beta: v[1], size: v[2], center: [v[3], v[4], v[5]] };
    const c = control();
    if (!c) return;
    c.setCenter(now.center); c.setOrthographicSize(now.size); c.setAlpha(now.alpha); c.setBeta(now.beta);
  };
  const ease = easing(() => list(now!), show, 0.01);
  const start = (): Camera => ({ alpha: rules.alpha, beta: rules.beta, size: rules.maxOrthographicSize, center: rules.center });
  // Which way is right and up on the screen, in the box's own directions.
  const sides = () => { const m = control().getCamera().worldTransform; return { right: m.x.toArray() as number[], up: m.y.toArray() as number[] }; };
  // The further in, the further the middle may be from the middle of the box: at the full size it is back in place.
  const near = (center: number[], size: number) => {
    const home = rules.center as number[], away = center.map((v, i) => v - home[i]), far = Math.hypot(...away), most = (rules.maxOrthographicSize - size) * 0.7;
    return far > most ? home.map((v, i) => v + away[i] * most / far) : center;
  };

  const stop = gestures(element, {
    zooms: (factor) => !!now && (factor < 1 || now.size < rules.maxOrthographicSize - 0.5),
    zoom: (factor, at, direct) => {
      if (!now) return;
      const goal = ease.goal(), size = clamp(goal[2] * factor, rules.minOrthographicSize, rules.maxOrthographicSize);
      const { right, up } = sides(), { width, height } = element.getBoundingClientRect();
      const moved = (goal[2] - size) / height, dx = (at.x - width / 2) * moved, dy = (height / 2 - at.y) * moved;
      const next = [goal[0], goal[1], size, ...near([3, 4, 5].map((k, i) => goal[k] + right[i] * dx + up[i] * dy), size)];
      if (direct) { ease.stop(); show(next); } else ease.to(next);
    },
    canDrag: () => !!now,
    start: () => { ease.stop(); chart.dispatchAction({ type: "hideTip" }); },
    drag: (dx, dy, slide) => {
      if (slide) {
        const { right, up } = sides(), scale = now!.size / element.clientHeight;
        show([now!.alpha, now!.beta, now!.size, ...near(now!.center.map((v, i) => v - right[i] * dx * scale + up[i] * dy * scale), now!.size)]);
      } else show([clamp(now!.alpha + dy * 0.3, rules.minAlpha, rules.maxAlpha), clamp(now!.beta + dx * 0.3, rules.minBeta, rules.maxBeta), now!.size, ...now!.center]);
    },
    reset: () => { if (now) ease.to(list(start())); },
  });
  return {
    stop,
    /** Puts the camera into an option before it is drawn: where the reader left it, or at the start for another corner. */
    keep(option: any) {
      const next = option.grid3D.viewControl, same = now && rules?.minBeta === next.minBeta;
      const zoom = same ? now!.size / rules.maxOrthographicSize : 1;
      ease.stop();
      rules = { ...next };
      now = same ? { ...now!, size: next.maxOrthographicSize * zoom } : start();
      Object.assign(next, { alpha: now.alpha, beta: now.beta, orthographicSize: now.size, center: now.center });
    },
    forget() { ease.stop(); now = rules = null; },
    snap(view: { alpha: number; beta: number }) { if (rules) ease.to(list({ ...start(), ...view })); },
  };
}
