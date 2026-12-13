// A design's part colours (docs/08, Colours; docs/10): a palette of named colours, each tuned per theme as the tokens
// --part-1 … --part-10 in style.css. A part takes the palette's colours in order, unless the code gives it one with
// `color(lid, "orange")`: a palette name shows as its tuned token, any other CSS colour as it is.
export const PALETTE = ["orange", "mediumseagreen", "hotpink", "gold", "lightslategray", "coral", "yellowgreen", "tan", "indianred", "silver"];

/** The token of the palette's colour for the i-th part. */
export const partToken = (i: number) => `--part-${(i % PALETTE.length) + 1}`;

/** A part's colour as CSS: its color() row's, else the palette's for its place among the parts. */
export function partCss(colors: Record<string, string> | undefined, name: string | null, i: number): string {
  const own = name ? colors?.[name] : undefined;
  if (!own) return `var(${partToken(i)})`;
  const k = PALETTE.indexOf(own.toLowerCase());
  return k >= 0 ? `var(${partToken(k)})` : own;
}

/** The color() rows of a design's text, for designs that aren't open (the kernel reads the open one's). */
export function partColors(text: string): Record<string, string> {
  return Object.fromEntries([...text.matchAll(/^color\(\s*([A-Za-z_]\w*)\s*,\s*["']([^"']+)["']\s*\)/gm)].map((m) => [m[1], m[2]]));
}
