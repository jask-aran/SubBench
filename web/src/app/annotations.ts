import { mix, token } from "./tokens";
// @ts-ignore
import { modelLook, labColour, planTint, PROVIDER_LAB } from "../lib/identity.js";

/** A model's colour and shape, resolved for a chart. See `web/src/lib/identity.js` for the rule. */
export function lookOf(model: any): { lab: string; hue: string; colour: string; shape: string } {
  const look = modelLook(model);
  return { lab: look.lab, hue: look.colour, colour: mix(token(look.colour), token("--background"), look.depth), shape: look.shape };
}

/** A plan's colour: a tint of its lab's. A scoped limit ("Claude Max 5X · Fable") is a deeper tint of its plan. */
export function planColour(provider: string | null, name: string): string {
  const base = mix(token(labColour(PROVIDER_LAB[provider ?? ""])), token("--foreground"), planTint(provider, name));
  return name.includes(" · ") ? mix(base, token("--background"), 0.26) : base;
}

/** The public API price of a lab's models, beside its plans: a deep shade, which no plan has. */
export const apiColour = (provider: string) => mix(token(labColour(PROVIDER_LAB[provider])), token("--background"), 0.3);
