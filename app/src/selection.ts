// The selection's chip: what is selected, its measurements first and most visible (area, length, radius, the
// distance and angle between two), then where it is; the build123d selectors (code to copy) behind "Code".
import type { Measures, SelectInfo, SelectedItem } from "./kernel";
import { num } from "./sketch-code";

/** Selected regions of sketches (from the view): their sketch, and a point inside each in its coordinates. */
export type SelectedRegion = { sketch: string; at: [number, number] };

const n = (v: unknown) => Number(v).toLocaleString(undefined, { maximumFractionDigits: 3 });
const vec = (v: unknown) => Array.isArray(v) ? `(${v.map((x) => +Number(x).toFixed(3)).join(", ")})` : String(v);

/** The measurement that matters most for one face or edge: what you'd ask "how big is it?" about. */
function headline(it: SelectedItem): string[] {
  const out: string[] = [];
  if (it.radius !== undefined) out.push(it.kind === "edge" && it.type === "CIRCLE" ? `Ø ${n(2 * Number(it.radius))} mm` : `R ${n(it.radius)} mm`);
  if (it.area !== undefined) out.push(`${n(it.area)} mm²`);
  if (it.length !== undefined) out.push(it.type === "CIRCLE" ? `length ${n(it.length)} mm` : `${n(it.length)} mm`);
  return out;
}

/** Where it is, secondary: centre, normal, axis, direction, ends. */
const PLACES: [string, string][] = [["center", "center"], ["normal", "normal"], ["axis", "axis"], ["direction", "direction"], ["start", "from"], ["end", "to"]];

/** `parts`: the design has several parts, so say which part the selection is on (docs/08). */
export function renderSelection(el: HTMLElement, infos: SelectInfo[], regions: SelectedRegion[] = [], measures?: Measures, parts = false) {
  const items = infos.flatMap((i) => i.items);
  el.hidden = !items.length && !regions.length;
  if (el.hidden) return;
  el.replaceChildren();
  // Regions are written as regions(sk1, (x, y), ...): the code Extrude and Revolve use for them.
  const sketches = [...new Set(regions.map((r) => r.sketch))];
  const regionCode = sketches.map((sk) => `regions(${sk}, ${regions.filter((r) => r.sketch === sk).map((r) => `(${num(r.at[0])}, ${num(r.at[1])})`).join(", ")})`);
  const regionTitle = regions.length ? `${regions.length === 1 ? "Region" : `${regions.length} regions`} of ${sketches.join(", ")}` : "";

  // What is selected
  const title = div("title");
  const what = !items.length ? "" : items.length === 1 ? `${cap(items[0].kind)} · ${items[0].type.toLowerCase()}` : summary(items);
  const owners = [...new Set(items.map((i) => i.part).filter(Boolean))] as string[];
  const on = parts && owners.length ? (owners.length === 1 ? `${owners[0]} · ` : `${owners.join(" + ")} · `) : "";
  title.textContent = [regionTitle, what && on + what].filter(Boolean).join(" + ");

  // Its measurements, first and largest
  const big: string[] = [];
  if (items.length === 1) big.push(...headline(items[0]));
  if (measures?.distance !== undefined) big.push(`${n(measures.distance)} mm apart`);
  if (measures?.angle !== undefined) big.push(`${n(measures.angle)}°`);
  if (measures?.total_area !== undefined) big.push(`${n(measures.total_area)} mm² in all`);
  if (measures?.total_length !== undefined) big.push(`${n(measures.total_length)} mm in all`);
  const head = div("head");
  head.append(title);
  if (big.length) head.append(Object.assign(div("measure"), { textContent: big.join(" · ") }));
  el.append(head);

  // Where it is (one item)
  if (items.length === 1) {
    const where = div("props");
    for (const [key, label] of PLACES) {
      if (items[0][key] === undefined) continue;
      const pair = document.createElement("span");
      pair.append(Object.assign(span(label), { className: "k" }), Object.assign(span(vec(items[0][key])), { className: "v" }));
      where.append(pair);
    }
    if (where.childElementCount) el.append(where);
  }

  // The code to copy: selectors (the best first) and regions(...), behind "Code"
  const code = div("code");
  code.hidden = true;
  for (const c of regionCode) code.append(selectorRow(c, null));
  for (const info of infos) for (const [i, s] of info.selectors.entries()) code.append(selectorRow(s.expr, s.fragile ? "position-based" : i === 0 ? "best" : null));
  if (code.childElementCount) {
    const label = `Code · ${code.childElementCount}`;
    const more = Object.assign(document.createElement("button"), { className: "more", textContent: `${label} ▸`, title: "The build123d code that selects this, to copy" });
    more.onclick = () => { code.hidden = !code.hidden; more.textContent = `${label} ${code.hidden ? "▸" : "▾"}`; };
    el.append(more, code);
  }
}

/** A row with code to copy (a selector, or a sketch's regions) and an optional tag. */
function selectorRow(expr: string, label: string | null): HTMLElement {
  const row = div("sel");
  const code = document.createElement("code");
  code.textContent = expr;
  code.title = expr;
  const copy = document.createElement("button");
  copy.textContent = "Copy";
  copy.onclick = () => navigator.clipboard.writeText(expr).then(() => { copy.textContent = "Copied"; });
  row.append(code);
  if (label) row.append(tag(label));
  row.append(copy);
  return row;
}

const div = (cls: string) => Object.assign(document.createElement("div"), { className: cls });
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
const span = (t: string) => Object.assign(document.createElement("span"), { textContent: t });
const tag = (t: string) => Object.assign(document.createElement("span"), { className: "tag", textContent: t });
function summary(items: SelectedItem[]) {
  const c = (k: string) => items.filter((i) => i.kind === k).length;
  return [c("face") && `${c("face")} face${c("face") > 1 ? "s" : ""}`, c("edge") && `${c("edge")} edge${c("edge") > 1 ? "s" : ""}`]
    .filter(Boolean).join(" + ");
}
