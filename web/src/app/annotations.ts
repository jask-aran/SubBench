import { mix, token } from "./tokens";

/** A family hue lowered toward muted ink for models below the strongest in their family. */
export function vibrantColor(colour: string, vibrancy = 1): string {
  const v = Number.isFinite(vibrancy) ? Math.max(0, Math.min(1, vibrancy)) : 1;
  return mix(token(colour), token("--background"), 0.7 * (1 - v));
}
