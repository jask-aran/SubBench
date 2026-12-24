import { alpha, fontOf, mix, token } from "./tokens";

/*
 * One visual grammar for chart annotations: a model family keeps its hue, stronger models in
 * that family keep more vibrancy, and labels are quiet card chips edged in the mark's colour.
 */

/** A family hue lowered toward muted ink for models below the strongest in their family. */
export function vibrantColor(colour: string, vibrancy = 1): string {
  const v = Number.isFinite(vibrancy) ? Math.max(0, Math.min(1, vibrancy)) : 1;
  return mix(token(colour), token("--muted-foreground"), 0.5 * (1 - v));
}

/** ECharts label style for a model or plan annotation. */
export function labelStyle(colour: string, opts: { fontSize?: number; fontWeight?: number; fontFamily?: string; distance?: number } = {}) {
  return {
    color: colour,
    backgroundColor: alpha(token("--card"), 0.9),
    borderColor: alpha(colour, 0.45),
    borderWidth: 1,
    borderRadius: 4,
    padding: [2, 5],
    fontFamily: opts.fontFamily ?? fontOf("--font-sans"),
    fontSize: opts.fontSize ?? 11,
    fontWeight: opts.fontWeight ?? 600,
    ...(opts.distance !== undefined ? { distance: opts.distance } : {}),
  };
}

/** Plotly annotation style for a line-end annotation. */
export function plotlyLabelStyle(colour: string, fontSize = 11) {
  return {
    bgcolor: alpha(token("--card"), 0.9),
    bordercolor: alpha(colour, 0.45),
    borderwidth: 1,
    borderpad: 3,
    font: { family: fontOf("--font-sans"), size: fontSize, color: colour },
  };
}
