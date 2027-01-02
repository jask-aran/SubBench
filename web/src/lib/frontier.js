// Benchmark-frontier logic over the bundle that scrapers/ builds (data/frontier.json). Pure: no DOM,
// so it is tested directly under Node.

export const RESOURCES = {
  cost: { label: "Cost per task", short: "cost", unit: "currency", log: true },
  time: { label: "Time per task", short: "time", unit: "duration", log: true },
  blend: { label: "Blended cost + time", short: "blend", unit: "blend", log: false },
  output_tokens: { label: "Output tokens", short: "output tokens", unit: "integer", log: true },
  input_tokens: { label: "Input tokens", short: "input tokens", unit: "integer", log: true },
  total_tokens: { label: "Total tokens", short: "tokens", unit: "integer", log: true },
  reasoning_tokens: { label: "Reasoning tokens", short: "reasoning", unit: "integer", log: true },
  steps: { label: "Agent steps", short: "steps", unit: "integer", log: false },
  weighted_cost: { label: "Weighted eval cost", short: "weighted cost", unit: "currency", log: true },
  ttft: { label: "Time to first token", short: "TTFT", unit: "duration", log: true },
  output_speed: { label: "Output speed", short: "speed", unit: "speed", log: true, higherIsBetter: true },
};

export const RESOURCE_ORDER = [
  "cost", "time", "blend", "output_tokens", "total_tokens", "input_tokens",
  "reasoning_tokens", "steps", "weighted_cost", "ttft",
];

export function indexBundle(bundle) {
  const metrics = new Map(bundle.metrics.map((metric) => [metric.id, metric]));
  const entities = {
    model: new Map(bundle.entities.model.map((entity) => [entity.id, entity])),
    agent: new Map(bundle.entities.agent.map((entity) => [entity.id, entity])),
  };
  const byMetric = new Map();
  for (const item of bundle.observations) {
    if (!byMetric.has(item.metric_id)) byMetric.set(item.metric_id, []);
    byMetric.get(item.metric_id).push(item);
  }
  return { bundle, metrics, entities, byMetric };
}

// Every observation of one metric, joined with its entity.
export function points(index, metricId) {
  const metric = index.metrics.get(metricId);
  if (!metric) return [];
  const table = index.entities[metric.entity_type];
  return (index.byMetric.get(metricId) || [])
    .map((observation) => ({ observation, entity: table.get(observation.entity_id) }))
    .filter((point) => point.entity && Number.isFinite(point.observation.score));
}

export function resourceCounts(list) {
  const counts = {};
  for (const { observation } of list) {
    for (const [key, value] of Object.entries(observation.resources || {})) {
      if (Number.isFinite(value)) counts[key] = (counts[key] || 0) + 1;
    }
  }
  if ((counts.cost || 0) >= 2 && (counts.time || 0) >= 2) counts.blend = Math.min(counts.cost, counts.time);
  return counts;
}

export function availableResources(list) {
  const counts = resourceCounts(list);
  return RESOURCE_ORDER.filter((key) => (counts[key] || 0) >= 2);
}

// Metrics that carry both cost and time on enough points to draw a surface.
export function surfaceMetrics(index, min = 6) {
  return [...index.metrics.values()].filter((metric) => {
    const list = points(index, metric.id);
    const both = list.filter(({ observation: o }) =>
      Number.isFinite(o.resources?.cost) && Number.isFinite(o.resources?.time)
      && o.resources.cost > 0 && o.resources.time > 0);
    return both.length >= min;
  });
}

export function blendNormalization(list) {
  const span = (key) => {
    const values = list.map(({ observation }) => observation.resources?.[key]).filter(Number.isFinite);
    return values.length ? [Math.min(...values), Math.max(...values)] : [0, 1];
  };
  return { cost: span("cost"), time: span("time") };
}

export function resourceValue(point, resource, { normalization, weight = 0.5 } = {}) {
  if (resource !== "blend") {
    const value = point.observation.resources?.[resource];
    return Number.isFinite(value) ? value : null;
  }
  const cost = point.observation.resources?.cost;
  const time = point.observation.resources?.time;
  if (!Number.isFinite(cost) || !Number.isFinite(time) || !normalization) return null;
  const [c0, c1] = normalization.cost;
  const [t0, t1] = normalization.time;
  const c = c1 === c0 ? 0.5 : (cost - c0) / (c1 - c0);
  const t = t1 === t0 ? 0.5 : (time - t0) / (t1 - t0);
  return weight * c + (1 - weight) * t;
}

// Non-dominated set for "less x, more score". Sorted by x ascending.
export function pareto2d(list, getX) {
  const sorted = list
    .map((point) => ({ point, x: getX(point) }))
    .filter((item) => Number.isFinite(item.x))
    .sort((a, b) => a.x - b.x || b.point.observation.score - a.point.observation.score);
  const frontier = [];
  let best = -Infinity;
  for (const { point } of sorted) {
    if (point.observation.score > best + 1e-12) {
      frontier.push(point);
      best = point.observation.score;
    }
  }
  return frontier;
}

// Non-dominated set for "less cost, less time, more score". A point is dominated when
// another is no worse on all three axes and strictly better on at least one.
export function pareto3d(list) {
  const items = list.filter(({ observation: o }) =>
    Number.isFinite(o.resources?.cost) && Number.isFinite(o.resources?.time));
  return items.filter((p) => {
    const a = p.observation;
    return !items.some((q) => {
      if (q === p) return false;
      const b = q.observation;
      const noWorse = b.resources.cost <= a.resources.cost
        && b.resources.time <= a.resources.time
        && b.score >= a.score;
      const better = b.resources.cost < a.resources.cost
        || b.resources.time < a.resources.time
        || b.score > a.score;
      return noWorse && better;
    });
  });
}

// The attainment surface: for a budget of cost c and time t, the best score any point
// reaches without exceeding either. It is a staircase by construction, and it is exactly
// what "the best model within budget" means. Returned on a log-spaced grid.
export function attainmentGrid(list, { steps = 36, costRange, timeRange } = {}) {
  const items = list.filter(({ observation: o }) => o.resources?.cost > 0 && o.resources?.time > 0);
  if (!items.length) return null;
  const costs = items.map(({ observation: o }) => o.resources.cost);
  const times = items.map(({ observation: o }) => o.resources.time);
  const [c0, c1] = costRange || [Math.min(...costs), Math.max(...costs)];
  const [t0, t1] = timeRange || [Math.min(...times), Math.max(...times)];
  const lc0 = Math.log10(c0), lc1 = Math.log10(c1);
  const lt0 = Math.log10(t0), lt1 = Math.log10(t1);
  const cAt = (i) => 10 ** (lc0 + (lc1 - lc0) * (i / steps));
  const tAt = (j) => 10 ** (lt0 + (lt1 - lt0) * (j / steps));
  const cells = [];
  for (let i = 0; i <= steps; i++) {
    const row = [];
    for (let j = 0; j <= steps; j++) {
      row.push(bestWithin(items, cAt(i), tAt(j)));
    }
    cells.push(row);
  }
  return { steps, cAt, tAt, cells, costRange: [c0, c1], timeRange: [t0, t1] };
}

export function bestWithin(list, costCap, timeCap) {
  let best = null;
  for (const point of list) {
    const o = point.observation;
    if (!(o.resources?.cost <= costCap * (1 + 1e-9) && o.resources?.time <= timeCap * (1 + 1e-9))) continue;
    if (!best || o.score > best.observation.score
        || (o.score === best.observation.score && o.resources.cost < best.observation.resources.cost)) {
      best = point;
    }
  }
  return best;
}

// The efficiency solver: the cheapest (or fastest) point that clears a share of the best
// visible score.
export function solve(list, { target = 0.9, getValue }) {
  if (!list.length) return null;
  const best = Math.max(...list.map(({ observation }) => observation.score));
  const threshold = best * target;
  return list
    .filter(({ observation }) => observation.score >= threshold)
    .map((point) => ({ point, value: getValue(point) }))
    .filter((item) => Number.isFinite(item.value))
    .sort((a, b) => a.value - b.value || b.point.observation.score - a.point.observation.score)[0]?.point ?? null;
}

// Usage logs name models the way the provider's API does ("gpt-5.6-sol",
// "claude-opus-5-20260724"); the benchmark bundle names them by slug ("gpt-5-6-sol").
export function normaliseModelName(name) {
  return String(name || "")
    .toLowerCase()
    .trim()
    .replace(/^(openai|anthropic)[/:]/, "")
    .replace(/[._\s]+/g, "-")
    .replace(/-(20\d{6}|\d{4}-\d{2}-\d{2})$/, "")
    .replace(/-latest$/, "")
    .replace(/-+/g, "-");
}

// The benchmark entity a usage model most likely corresponds to. An exact slug wins;
// otherwise the base slug's default configuration, then its highest reasoning tier.
export function matchModel(name, models) {
  const slug = normaliseModelName(name);
  if (!slug) return null;
  const byId = models instanceof Map ? models : new Map(models.map((m) => [m.id, m]));
  const normalisedIds = new Map();
  // The bundle lists Artificial Analysis entities first; they carry the most lenses, so
  // when two ids normalise alike ("gpt-5-6-sol", "gpt-5.6-sol") the first one wins.
  for (const id of byId.keys()) {
    const key = normaliseModelName(id);
    if (!normalisedIds.has(key)) normalisedIds.set(key, id);
  }
  if (normalisedIds.has(slug)) return byId.get(normalisedIds.get(slug));
  for (const suffix of ["-xhigh", "-high", "-medium"]) {
    const id = normalisedIds.get(slug + suffix);
    if (id) return byId.get(id);
  }
  // A dated or point-release name that only shares the family prefix.
  const stem = slug.replace(/-(xhigh|high|medium|low|max|thinking|reasoning)$/, "");
  return stem !== slug ? matchModel(stem, byId) : null;
}

// How many benchmark tasks one entitlement buys at API price. The subscription value is
// what the usage would have cost at public API prices; the task cost is what the
// benchmark measured one task to cost at the same prices. Their ratio is a throughput, not
// a promise: a real workload's tokens per task differ from the benchmark's.
export function tasksPerEntitlement(valueUsd, costPerTask) {
  if (!(valueUsd > 0) || !(costPerTask > 0)) return null;
  return valueUsd / costPerTask;
}

export function variantOf(entity, observation) {
  if (observation?.variant) return observation.variant;
  const match = /-(non-reasoning|xhigh|high|medium|low|max)$/.exec(entity.id);
  return match ? match[1] : "default";
}

export function baseKey(entity, observation) {
  if (entity.agent) return entity.agent;
  // Ids are not regular ("deepseek-v4-1-flash" is the max of "deepseek-v4-1-flash-1214-high"), and the names are.
  const named = /^(.+?)\s*\((?:max|xhigh|high|medium|low|minimal|non-reasoning|persistent)\)$/i.exec(entity.label ?? "");
  if (named) return named[1].toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const variant = observation?.variant;
  if (variant && !["default", "max"].includes(variant)) return entity.id.replace(new RegExp(`-${variant}$`), "");
  return entity.id.replace(/-(?:non-reasoning|xhigh|high|medium|low)$/, "");
}

// ---------------------------------------------------------------- free axes

// An axis is the chosen benchmark's score ("score"), one of its resources ("res:cost"), or another benchmark's score
// for the same model ("lens:<metric id>"). Any two make a chart; a third makes it 3D.
export const AXIS_RESOURCES = ["cost", "time", "output_tokens", "total_tokens", "input_tokens", "reasoning_tokens", "steps", "output_speed", "ttft"];

export function axisKind(axis) {
  if (!axis) return null;
  if (axis === "score") return "score";
  if (axis.startsWith("res:")) return "resource";
  if (axis.startsWith("lens:")) return "lens";
  return null;
}

// Scores and speed: more is better. Every other resource: less is better.
export function higherIsBetter(axis) {
  return axisKind(axis) !== "resource" || axis === "res:output_speed";
}

export function axisIsLog(axis) {
  return axisKind(axis) === "resource" && !!RESOURCES[axis.slice(4)]?.log;
}

// Scores of one metric by model and tier, for joining another benchmark onto the chosen one.
export function scoreLookup(index, metricId) {
  const byKey = new Map();
  const byEntity = new Map();
  for (const o of index.byMetric.get(metricId) || []) {
    byKey.set(o.entity_id + "|" + (o.variant || ""), o.score);
    if (!byEntity.has(o.entity_id) || !o.variant) byEntity.set(o.entity_id, o.score);
  }
  return { byKey, byEntity };
}

export function axisValue(axis, point, lookups = new Map()) {
  const kind = axisKind(axis);
  const o = point.observation;
  if (kind === "score") return Number.isFinite(o.score) ? o.score : null;
  if (kind === "resource") {
    const value = o.resources?.[axis.slice(4)];
    return Number.isFinite(value) ? value : null;
  }
  if (kind === "lens") {
    const table = lookups.get(axis.slice(5));
    if (!table) return null;
    const value = table.byKey.get(point.entity.id + "|" + (o.variant || "")) ?? table.byEntity.get(point.entity.id);
    return Number.isFinite(value) ? value : null;
  }
  return null;
}

// Non-dominated on any number of axes: no other item is at least as good on every axis and better on one.
export function paretoN(items, getters, higher) {
  const rows = items.map((item) => ({ item, v: getters.map((get) => get(item)) }));
  return rows.filter((a) => !rows.some((b) => {
    if (a === b) return false;
    let better = false;
    for (let k = 0; k < getters.length; k++) {
      const diff = higher[k] ? b.v[k] - a.v[k] : a.v[k] - b.v[k];
      if (diff < 0) return false;
      if (diff > 0) better = true;
    }
    return better;
  })).map((row) => row.item);
}

// The best score within a limit on each of two other measures, as a grid of steps. `points` are [a, b, score] in plotted
// units. `up` says that more is better on that axis, so its limit is a floor and not a ceiling. Each cell has the number
// of the winning point, or -1 where no point is within both limits.
export function terraces(points, { steps = 48, a: [a0, a1], b: [b0, b1], up = [false, false] }) {
  const cells = Array.from({ length: steps }, () => new Array(steps).fill(-1));
  const slot = (v, lo, hi) => Math.max(0, Math.min(steps - 1, Math.floor((v - lo) / (hi - lo) * steps)));
  const beats = (n, m) => m < 0 || points[n][2] > points[m][2];
  points.forEach((p, n) => {
    const i = slot(p[0], a0, a1), j = slot(p[1], b0, b1);
    if (beats(n, cells[i][j])) cells[i][j] = n;
  });
  // From the tightest limits to the loosest: a looser limit keeps what a tighter one had.
  const order = (loose) => Array.from({ length: steps }, (_, k) => loose ? steps - 1 - k : k);
  const [da, db] = up.map((u) => (u ? 1 : -1));
  for (const i of order(up[0])) for (const j of order(up[1])) {
    for (const m of [cells[i + da]?.[j], cells[i][j + db]]) if (m >= 0 && beats(m, cells[i][j])) cells[i][j] = m;
  }
  return cells;
}

// The areas of a terrace map that one group holds without a break, the largest first: { group, rows, size }.
export function regions(cells, groupOf) {
  const seen = cells.map((column) => column.map((n) => n < 0)), out = [];
  for (let i = 0; i < cells.length; i++) for (let j = 0; j < cells[i].length; j++) {
    if (seen[i][j]) continue;
    const group = groupOf(cells[i][j]), rows = new Set(), todo = [[i, j]];
    let size = 0;
    seen[i][j] = true;
    while (todo.length) {
      const [x, y] = todo.pop();
      rows.add(cells[x][y]); size++;
      for (const [u, v] of [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]])
        if (seen[u]?.[v] === false && groupOf(cells[u][v]) === group) { seen[u][v] = true; todo.push([u, v]); }
    }
    out.push({ group, rows: [...rows], size });
  }
  return out.sort((a, b) => b.size - a.size);
}

// Spearman's rank correlation: 1 or -1 when one measure puts the models in the same order as the other, or its reverse.
export function rankCorrelation(pairs) {
  const ranks = (k) => {
    const order = pairs.map((_, i) => i).sort((x, y) => pairs[x][k] - pairs[y][k]);
    const out = new Array(pairs.length);
    for (let i = 0; i < order.length;) {
      let end = i;
      while (end + 1 < order.length && pairs[order[end + 1]][k] === pairs[order[i]][k]) end++;
      for (let n = i; n <= end; n++) out[order[n]] = (i + end) / 2;
      i = end + 1;
    }
    return out;
  };
  const x = ranks(0), y = ranks(1), mean = (pairs.length - 1) / 2;
  let xy = 0, xx = 0, yy = 0;
  for (let i = 0; i < pairs.length; i++) { xy += (x[i] - mean) * (y[i] - mean); xx += (x[i] - mean) ** 2; yy += (y[i] - mean) ** 2; }
  return xx && yy ? xy / Math.sqrt(xx * yy) : 0;
}

// Who publishes a benchmark. Every benchmark of agents, and each group that starts with "AA", is Artificial Analysis's.
export function sourceOf(metric) {
  const word = String(metric?.group ?? "").split(" ")[0];
  return word === "AA" || metric?.entity_type === "agent" ? "Artificial Analysis" : word || "the benchmark's publisher";
}

// The day of a benchmark's results: its publisher's own date where it gives one, else the day they were collected.
export function sourceDate(metric, sources) {
  const source = { "Artificial Analysis": "aa", DeepSWE: "deepswe", FrontierCode: "frontiercode", CodeBench: "codebench" }[sourceOf(metric)];
  const found = sources?.[source];
  return found?.updated_at ?? found?.collected_at ?? null;
}
