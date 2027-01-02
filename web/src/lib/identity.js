// Who made a model, and how it looks. One rule for every chart:
//   colour  = the lab;
//   shade   = the model: the lab's strongest line has the full colour, and weaker lines and older versions are deeper;
//   shape   = the line (Opus, Sonnet, Haiku), the same for each version and each effort.
// A model's look comes from the whole catalogue, not from what a chart plots, so it is the same everywhere. Plans are
// lighter tints of the lab's colour (planTint), so a plan never has the colour of a model. Pure: no DOM.

// The bundle names some labs in two ways. The model's own name decides first.
const LABS = [
  ["Anthropic", /^claude|^(opus|sonnet|haiku|fable)\b|anthropic/],
  ["OpenAI", /^gpt|^o[134]\b|^codex|openai/],
  ["Google", /^gemini|^gemma|^google/],
  ["xAI", /^grok|^xai|spacex/],
  ["Meta", /^muse|^llama|^meta\b/],
  ["DeepSeek", /^deepseek/],
  ["Alibaba", /^qwen|^qwq|^alibaba/],
  ["Moonshot AI", /^kimi|^moonshot/],
  ["Mistral", /^mistral|^ministral|^magistral|^devstral|^codestral/],
  ["Z.ai", /^glm|^z[. ]?ai|^zhipu/],
];
const TOKENS = {
  Anthropic: "--lab-anthropic", OpenAI: "--lab-openai", Google: "--lab-google", xAI: "--lab-xai", Meta: "--lab-meta",
  DeepSeek: "--lab-deepseek", Alibaba: "--lab-alibaba", "Moonshot AI": "--lab-moonshot", Mistral: "--lab-mistral", "Z.ai": "--lab-zai",
};
// Four shapes that are easy to tell apart at 8 px. A lab's fifth line and later are circles too.
export const LINE_SHAPES = ["circle", "diamond", "rect", "triangle"];

/** The model's name: an agent is a tool with a model in it, and the model decides the look. */
const nameOf = (model) => String(typeof model === "string" ? model : model?.model || model?.label || model?.id || "");
const plain = (name) => name.toLowerCase().replace(/\([^)]*\)/g, " ").replace(/-20\d{6}\b/g, "").replace(/(\d)-(?=\d)/g, "$1.")
  .replace(/[-_\s]+/g, " ").trim().replace(/ (non reasoning|xhigh|high|medium|low|minimal|max)$/, "");

/** The lab of a model, as an entity, a display name or a slug. An unknown lab keeps the bundle's name for it. */
export function labOf(model) {
  const own = plain(nameOf(model)), family = typeof model === "string" || model?.agent ? "" : String(model?.family ?? "");
  for (const text of [own, family.toLowerCase()]) for (const [lab, pattern] of LABS) if (text && pattern.test(text)) return lab;
  return family || "Other";
}
export const hasColour = (lab) => lab in TOKENS;
export const labColour = (lab) => (TOKENS[lab] ? `var(${TOKENS[lab]})` : "var(--lab-other)");

/** "Claude Opus 5.6 (high)" and "claude-opus-5-6-high" -> { line: "claude opus", version: 5.6 }. */
export function lineOf(model) {
  const text = plain(nameOf(model)).replace(/\b(beta|preview)\b/g, " ");
  const version = /\d+(?:\.\d+)?/.exec(text);
  return { line: text.replace(/\d+(?:\.\d+)*/g, " ").replace(/\s+/g, " ").trim(), version: version ? Number(version[0]) : 0 };
}

let lines = new Map(); // lab -> [{ line, versions (newest first) }], strongest line first

/** Learn every lab's lines and versions from the bundle. Strength is the best Intelligence Index score of the line. */
export function setCatalogue(bundle) {
  const score = new Map();
  for (const item of bundle.observations) if (item.metric_id === "aa-intelligence") score.set(item.entity_id, item.score);
  const labs = new Map();
  for (const entity of bundle.entities.model) {
    const lab = labOf(entity), { line, version } = lineOf(entity);
    const table = labs.get(lab) ?? labs.set(lab, new Map()).get(lab);
    const row = table.get(line) ?? table.set(line, { line, best: -1, versions: new Set() }).get(line);
    row.best = Math.max(row.best, score.get(entity.id) ?? -1);
    row.versions.add(version);
  }
  lines = new Map([...labs].map(([lab, table]) => [lab, [...table.values()]
    .sort((a, b) => b.best - a.best || Math.max(...b.versions) - Math.max(...a.versions) || a.line.localeCompare(b.line))
    .map((row) => ({ line: row.line, versions: [...row.versions].sort((a, b) => b - a) }))]));
}

const LINE_DEPTH = [0, 0.3, 0.44, 0.55], DEEPEST = 0.62;

/** A model's look: its lab, the lab's colour, how deep its shade is (0 is the full colour) and its shape. */
export function modelLook(model) {
  const lab = labOf(model), { line, version } = lineOf(model), known = lines.get(lab) ?? [];
  const at = known.findIndex((row) => row.line === line);
  const rank = at < 0 ? LINE_SHAPES.length : at;
  const age = at < 0 ? 0 : known[at].versions.filter((v) => v > version).length;
  return { lab, colour: labColour(lab), depth: !hasColour(lab) ? 0 : Math.min(DEEPEST, (LINE_DEPTH[rank] ?? 0.58) + 0.2 * age), shape: LINE_SHAPES[rank] ?? "circle" };
}

// A provider's plans, cheapest first. The place in this list is fixed, so a plan keeps its tint whoever reports it.
const PLANS = { claude: ["claude pro", "claude max 5x", "claude max 20x"], codex: ["chatgpt go", "chatgpt plus", "chatgpt pro"] };
export const PROVIDER_LAB = { claude: "Anthropic", codex: "OpenAI" };
/** How light a plan's tint is, 0 to 1: the largest plan has the full colour, and a smaller plan is lighter. */
export function planTint(provider, name) {
  const at = (PLANS[provider] ?? []).indexOf(String(name).split(" · ")[0].trim().toLowerCase());
  return at < 0 ? 0.15 : [0.56, 0.3, 0][at];
}
