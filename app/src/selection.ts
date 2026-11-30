// Selection panel: what is selected (type, size, position) and verified build123d selectors for it.
import type { SelectInfo, SelectedItem } from "./kernel";
import { num } from "./sketch-code";

/** Selected regions of sketches (from the view): their sketch, and a point inside each in its coordinates. */
export type SelectedRegion = { sketch: string; at: [number, number] };

const fmt = (v: unknown) => Array.isArray(v) ? `(${v.map((n) => +Number(n).toFixed(3)).join(", ")})` : String(v);
const PROPS: [string, string, string?][] = [
  ["area", "Area", "mm²"], ["length", "Length", "mm"], ["radius", "Radius", "mm"], ["center", "Center"],
  ["normal", "Normal"], ["axis", "Axis"], ["direction", "Direction"], ["start", "Start"], ["end", "End"],
];

export function renderSelection(el: HTMLElement, infos: SelectInfo[], regions: SelectedRegion[] = []) {
  const items = infos.flatMap((i) => i.items);
  el.hidden = !items.length && !regions.length;
  if (el.hidden) return;
  el.replaceChildren();
  // Regions are written as regions(sk1, (x, y), ...): the code Extrude and Revolve use for them.
  const sketches = [...new Set(regions.map((r) => r.sketch))];
  const regionCode = sketches.map((sk) => `regions(${sk}, ${regions.filter((r) => r.sketch === sk).map((r) => `(${num(r.at[0])}, ${num(r.at[1])})`).join(", ")})`);
  const regionTitle = regions.length ? `${regions.length === 1 ? "Region" : `${regions.length} regions`} of ${sketches.join(", ")}` : "";

  // A chip: what is selected and its best selector; its size, position and the other selectors behind "details".
  const head = document.createElement("div");
  head.className = "head";
  const title = document.createElement("div");
  title.className = "title";
  const parts = !items.length ? "" : items.length === 1 ? `${cap(items[0].kind)} · ${items[0].type.toLowerCase()}` : summary(items);
  title.textContent = [regionTitle, parts].filter(Boolean).join(" + ");
  head.append(title);
  el.append(head);
  const alts = document.createElement("div");
  alts.className = "alts";
  alts.hidden = true;

  if (items.length === 1) {
    const props = document.createElement("div");
    props.className = "props";
    for (const [key, label, unit] of PROPS) {
      if (items[0][key] === undefined) continue;
      const pair = document.createElement("span");
      pair.append(Object.assign(span(label), { className: "k" }), Object.assign(span(fmt(items[0][key]) + (unit ? ` ${unit}` : "")), { className: "v" }));
      props.append(pair);
    }
    alts.append(props);
  }

  let altCount = 0;
  for (const code of regionCode) head.append(selectorRow(code, null)); // shown first, in the chip
  for (const info of infos) {
    for (const [i, s] of info.selectors.entries()) {
      const row = selectorRow(s.expr, s.fragile ? "position-based" : i === 0 ? "best" : null);
      if (i === 0 && !head.querySelector(".sel")) head.append(row);
      else { alts.append(row); altCount++; }
    }
  }
  if (alts.childElementCount) {
    const label = `details${altCount ? ` · ${altCount} more selector${altCount > 1 ? "s" : ""}` : ""}`;
    const more = Object.assign(document.createElement("button"), { className: "more", textContent: label });
    more.onclick = () => { alts.hidden = !alts.hidden; more.textContent = alts.hidden ? label : "less"; };
    el.append(more, alts);
  }
}

/** A row with code to copy (a selector, or a sketch's regions) and an optional tag. */
function selectorRow(expr: string, label: string | null): HTMLElement {
  const row = document.createElement("div");
  row.className = "sel";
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

const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
const span = (t: string) => Object.assign(document.createElement("span"), { textContent: t });
const tag = (t: string) => Object.assign(document.createElement("span"), { className: "tag", textContent: t });
function summary(items: SelectedItem[]) {
  const n = (k: string) => items.filter((i) => i.kind === k).length;
  return [n("face") && `${n("face")} face${n("face") > 1 ? "s" : ""}`, n("edge") && `${n("edge")} edge${n("edge") > 1 ? "s" : ""}`]
    .filter(Boolean).join(" + ");
}
