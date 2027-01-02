/*
 * Names in a 3D chart. echarts-gl draws a label at its point and nowhere else, so names near each other overlap. Here
 * each name is flat text over the scene: the point is projected to the screen, and the name takes the first place
 * beside it that is free, further out with a thin line to its point when there is no room close by. It runs again each
 * time the camera moves. The text is in the chart's own canvas, so a shared image has it too.
 */

export type Name3D = { at: [number, number, number]; text: string; colour: string; halo: string; font: string };

/** An edge of the box that carries an axis: its ticks and its title, as flat text outside the box. */
export type Edge3D = {
  title: string; from: number[]; to: number[];
  /** A point on the far side of the box from this edge: the text goes the other way. */
  inner: number[];
  ticks: Array<{ at: number[]; text: string }>;
  /** The upright axis stands at whichever of these corners is further left on the screen, with its title above it. */
  up?: boolean; corners?: number[][];
  colour: string; ink: string; halo: string; font: string; titleFont: string;
};

const HEIGHT = 18, CLOSE = 14;
// Where a name may go, as the direction from its point and the distance: near it first, then further out.
const PLACES: Array<[number, number, number]> = [
  [1, 0, CLOSE], [-1, 0, CLOSE], [0, -1, CLOSE + 4], [0, 1, CLOSE + 4],
  ...[34, 56, 80].flatMap((far) => [[0.8, -0.6], [-0.8, -0.6], [0.8, 0.6], [-0.8, 0.6], [0, -1], [0, 1]].map(([x, y]) => [x, y, far] as [number, number, number])),
];

const times = (m: ArrayLike<number>, v: number[]) => [0, 1, 2, 3].map((row) => m[row] * v[0] + m[row + 4] * v[1] + m[row + 8] * v[2] + m[row + 12] * v[3]);

export function names3D(chart: any, echarts: any) {
  let drawn: any[] = [];
  const last = new Map<string, number>(); // the place each name had, so it does not jump while the box turns
  const clear = () => { for (const element of drawn) chart.getZr().remove(element); drawn = []; };
  const place = (names: Name3D[], edges: Edge3D[] = []) => {
    clear();
    const box = chart.getModel()?.getComponent("grid3D")?.coordinateSystem;
    if (!box?.viewGL || !(names.length || edges.length)) return;
    const { camera, viewport } = box.viewGL;
    camera.update(true);
    const project = (at: number[]) => {
      const clip = times(camera.projectionMatrix.array, times(camera.viewMatrix.array, [...box.dataToPoint(at), 1]));
      return clip[3] <= 0 ? null : { x: (clip[0] / clip[3] + 1) / 2 * viewport.width, y: (1 - clip[1] / clip[3]) / 2 * viewport.height };
    };
    const points = names.flatMap((name) => { const at = project(name.at); return at ? [{ name, ...at }] : []; });
    const top = chart.getHeight() - viewport.y - viewport.height;
    const taken = points.map(({ x, y }) => [x - 8, y - 8, x + 8, y + 8]); // no name covers a named point
    // The axes, before the names: a name then keeps off them.
    const text = (value: string, x: number, y: number, side: number, style: { font: string; fill: string; stroke: string }, must = false) => {
      const width = echarts.format.getTextRect(value, style.font).width;
      const left = Math.max(2, Math.min(viewport.width - width - 2, side > 0.35 ? x : side < -0.35 ? x - width : x - width / 2));
      const b = [left, y - HEIGHT / 2, left + width, y + HEIGHT / 2];
      if (!must && taken.slice(points.length).some((t) => b[0] < t[2] + 6 && b[2] > t[0] - 6 && b[1] < t[3] && b[3] > t[1])) return;
      taken.push(b);
      drawn.push(new echarts.graphic.Text({ silent: true, zlevel: 10, z: 1, style: { text: value, x: left, y: top + y, verticalAlign: "middle", lineWidth: 4, ...style } }));
    };
    for (const edge of edges) {
      const style = { font: edge.font, fill: edge.colour, stroke: edge.halo }, titled = { font: edge.titleFont, fill: edge.ink, stroke: edge.halo };
      const onCorner = (at: number[], corner?: number[]) => (corner ? [corner[0], corner[1], at[2]] : at);
      const corner = edge.corners?.slice().sort((a, b) => (project(onCorner(edge.from, a))?.x ?? 0) - (project(onCorner(edge.from, b))?.x ?? 0))[0];
      const from = project(onCorner(edge.from, corner)), to = project(onCorner(edge.to, corner)), inner = project(edge.inner);
      // An axis that points at the reader has no length on the screen, so its ticks would lie on each other.
      if (!from || !to || !inner || Math.hypot(to.x - from.x, to.y - from.y) < 70) continue;
      if (edge.up) {
        text(edge.title, to.x, to.y - 20, 0, titled, true);
        for (const t of edge.ticks) { const q = project(onCorner(t.at, corner)); if (q) text(t.text, q.x - 12, q.y, -1, style); }
        continue;
      }
      // Square to the edge on the screen, away from the box.
      const length = Math.hypot(to.x - from.x, to.y - from.y);
      let [dx, dy] = [(to.y - from.y) / length, -(to.x - from.x) / length];
      if (dx * (inner.x - from.x) + dy * (inner.y - from.y) > 0) [dx, dy] = [-dx, -dy];
      if (Math.abs(inner.y - from.y) < 4 && Math.abs(dy) > 0.9) [dx, dy] = [0, 1]; // the floor seen from its side
      for (const t of edge.ticks) { const q = project(t.at); if (q) text(t.text, q.x + dx * 14, q.y + dy * 16, dx, style); }
      text(edge.title, (from.x + to.x) / 2 + dx * 62, (from.y + to.y) / 2 + dy * 48, dx, titled, true);
    }
    points.forEach(({ name, x, y }, self) => {
      const width = echarts.format.getTextRect(name.text, name.font).width;
      const boxAt = ([dx, dy, far]: [number, number, number]) => {
        const cx = x + dx * far, cy = y + dy * far;
        const left = dx > 0 ? cx : dx < 0 ? cx - width : cx - width / 2;
        return [left, cy - HEIGHT / 2, left + width, cy + HEIGHT / 2];
      };
      const free = (b: number[]) => b[0] > 2 && b[2] < viewport.width - 2 && b[1] > 2 && b[3] < viewport.height - 2
        && !taken.some((t, i) => i !== self && b[0] < t[2] + 2 && b[2] > t[0] - 2 && b[1] < t[3] && b[3] > t[1]);
      const before = last.get(name.text);
      const at = before !== undefined && free(boxAt(PLACES[before])) ? before : PLACES.findIndex((p) => free(boxAt(p)));
      if (at < 0) return last.delete(name.text);
      last.set(name.text, at);
      const b = boxAt(PLACES[at]);
      taken.push(b);
      if (PLACES[at][2] > CLOSE + 4) {
        const ex = Math.max(b[0], Math.min(x, b[2])), ey = y < b[1] ? b[1] : y > b[3] ? b[3] : y;
        drawn.push(new echarts.graphic.Line({ silent: true, zlevel: 10, z: 1, shape: { x1: x, y1: top + y, x2: ex, y2: top + ey }, style: { stroke: name.colour, lineWidth: 1, opacity: 0.6 } }));
      }
      drawn.push(new echarts.graphic.Text({ silent: true, zlevel: 10, z: 2, style: { text: name.text, x: b[0], y: top + b[1] + HEIGHT / 2, verticalAlign: "middle",
        font: name.font, fill: name.colour, stroke: name.halo, lineWidth: 4 } }));
    });
    for (const element of drawn) chart.getZr().add(element);
  };
  return { place, clear };
}
