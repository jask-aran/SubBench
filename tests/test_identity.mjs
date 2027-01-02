import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { labOf, lineOf, labColour, modelLook, planTint, setCatalogue } from "../web/src/lib/identity.js";

const bundle = JSON.parse(readFileSync(new URL("../web/public/data/frontier.json", import.meta.url), "utf8"));

test("a lab is one lab, whatever the bundle calls it", () => {
  assert.equal(labOf({ label: "Grok 5 (max)", family: "SpaceX" }), "xAI");
  assert.equal(labOf({ label: "Grok 5 Beta (max)", family: "xAI" }), "xAI");
  assert.equal(labOf({ label: "Kimi K3.1 Pro", family: "Kimi" }), labOf({ label: "Kimi K2", family: "Moonshot AI" }));
  assert.equal(labOf({ label: "Claude Code - GPT-6 Luna (Max)", model: "GPT-6 Luna (Max)", agent: "Claude Code", family: "Claude Code" }), "OpenAI");
  assert.equal(labOf({ label: "Beam 1.0", family: "Reflection" }), "Reflection");
  assert.equal(labColour("Reflection"), "var(--lab-other)");
});

test("a display name, a slug and an effort level are the same model", () => {
  for (const name of ["Claude Opus 5.6 (high)", "claude-opus-5-6-high", "claude-opus-5-6", "Claude Opus 5.6"]) assert.deepEqual(lineOf(name), { line: "claude opus", version: 5.6 });
  assert.deepEqual(lineOf("claude-haiku-4-5-20251001"), { line: "claude haiku", version: 4.5 });
  assert.equal(lineOf("gemini-4-neon").line, lineOf("Gemini 4 Neon (xhigh)").line);
});

test("a line keeps its shape, and an older version is deeper", () => {
  setCatalogue(bundle);
  const now = modelLook("Claude Opus 5.6"), before = modelLook("claude-opus-5-5"), sonnet = modelLook("Claude Sonnet 5.6");
  assert.equal(now.depth, 0);
  assert.equal(now.shape, before.shape);
  assert.ok(before.depth > now.depth);
  assert.equal(now.colour, sonnet.colour);
  assert.notEqual(now.shape, sonnet.shape);
  assert.deepEqual(modelLook("claude-opus-5-6-high"), now);
});

test("no two labs share a colour", () => {
  const named = [...new Set(bundle.entities.model.map(labOf))].map(labColour).filter((c) => c !== "var(--lab-other)");
  assert.equal(new Set(named).size, named.length);
});

test("a smaller plan is lighter", () => {
  assert.ok(planTint("claude", "Claude Pro") > planTint("claude", "Claude Max 5X") && planTint("claude", "Claude Max 5X") > planTint("claude", "Claude Max 20X"));
});
