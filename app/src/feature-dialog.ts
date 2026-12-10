// Feature dialog: edit a feature's arguments as expressions, with a live preview (docs/05-feature-model.md).
// The kernel reads the feature and patches only the changed arguments; this panel just shows fields.
import { featureIcon, icon } from "./icons";
import type { FeatureDetail, FeatureField, Kernel, SketchRegions } from "./kernel";

const PREVIEW_DELAY_MS = 250;

export type FeatureDialogHost = {
  kernel: Kernel;
  /** Current source of the open part. */
  source: () => string;
  /** Build `src` up to feature `upto` and show it without saving; the error message, if any. */
  preview: (src: string, upto: number) => Promise<string | null>;
  /** Save the new source and rebuild as usual (the rollback bar returns to where it was). `removed`: other rows that
   * went with the change (a mate replaces the Fastened one between its parts). */
  apply: (src: string, kind: string, removed: number[]) => Promise<void>;
  /** Closed without changes. */
  cancel: () => void;
  /** Best selector for the selected edges or faces, if that's what is selected ("any": one edge or face, for a mate). */
  selection: (kind: "edge" | "face" | "any") => string | null;
  /** Show the regions of the sketch field's sketch in the view to pick (null: none); a click calls `toggle`. */
  regions: (r: SketchRegions | null, toggle: (index: number) => void) => void;
};

/** A sketch field's expression that uses a sketch (sk1.sketch, regions(sk1, …)) rather than the part's faces. */
const isSketch = (expr: string | null) => expr === null || /^\w+\.sketch$|^regions\(/.test(expr.trim());

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** A typed name made into a Python name (docs/08: "Lid hinge" is lid_hinge): lower case, spaces become _, other
 * characters and leading digits are dropped. */
const pyName = (s: string) => s.toLowerCase().replace(/\s+/g, "_").replace(/[^a-z0-9_]/g, "").replace(/^\d+/, "");

/** Do the fields' expressions match `cond` ({field: expression}, None arriving as undefined)? */
const matches = (cond: Record<string, string | string[] | null>, exprs: Map<string, string | null>) =>
  Object.entries(cond).every(([k, v]) => (Array.isArray(v) ? v.includes(exprs.get(k) ?? "") : (exprs.get(k) ?? null) === (v ?? null)));

export class FeatureDialog {
  private detail: FeatureDetail | null = null;
  private created: { src: string; original: string } | null = null; // a new feature: its source, not saved yet
  private exprs = new Map<string, string | null>(); // current expression per field; null = not in the code
  private added = new Set<string>(); // optional fields the user chose to show
  private suggest = new Set<string>(); // fields with `auto` to suggest again: what they depend on changed
  private touched = new Set<string>(); // fields with `auto` the user set: no more suggestions
  private shownAt = 0; // the feature's index in the preview: a mate that replaces a row before it moves up
  private timer = 0;
  private seq = 0;

  constructor(private el: HTMLElement, private host: FeatureDialogHost) {
    el.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.cancel();
      else if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") this.ok();
    });
  }

  get open() { return this.detail !== null; }

  /** The mate being edited (its feature's index in the preview), or null. */
  get mate(): number | null { return this.detail?.kind === "mate" ? this.shownAt : null; }

  /** Fill in fields from outside the dialog (a mate's handle dragged in the view), as if typed. */
  /** A field's expression as the dialog has it now (null: none). */
  expr(name: string): string | null { return this.exprs.get(name) ?? null; }

  /** A note in the dialog's message line while it is open (a preview's error comes first). */
  note(text: string) { this.noteText = text; this.say(text); }
  private noteText = "";

  set(values: Record<string, string>) {
    if (!this.detail) return;
    for (const [name, expr] of Object.entries(values)) {
      this.assign(name, expr);
      const input = this.el.querySelector<HTMLInputElement>(`[data-field="${name}"] input`);
      if (input) input.value = expr;
    }
    this.schedule(0);
  }

  /** Open for a feature; `newSrc` when it's a new feature that exists only in that (unsaved) source, `preset` fields
   * to start with another choice than the code has. */
  show(detail: FeatureDetail, newSrc?: string, preset: Record<string, string> = {}) {
    this.detail = detail;
    this.created = newSrc ? { src: newSrc, original: this.host.source() } : null;
    this.exprs = new Map(detail.fields!.map((f) => [f.name, f.expr ?? null]));
    this.added.clear();
    this.suggest.clear();
    this.touched.clear();
    this.noteText = "";
    for (const [name, expr] of Object.entries(preset)) this.assign(name, expr);
    this.render();
    this.el.hidden = false;
    this.el.querySelector<HTMLInputElement>("input[type=text]")?.focus();
    this.schedule(0);
  }

  /** A flip field's expression for the current value of the field it flips, or null without one. */
  private flipped(f: FeatureField): string | null {
    const of = this.exprs.get(f.of!) ?? null;
    return of ? f.template!.replace("{}", of) : null;
  }

  private visible(f: FeatureField): boolean {
    const own = this.detail!.tier === "type" ? !f.extra : f.required;
    if (!own && this.exprs.get(f.name) == null && !this.added.has(f.name)) return false;
    return this.shown(f);
  }

  /** Not hidden by another field's value (show_if, hide_if): hidden fields aren't written. */
  private shown(f: FeatureField): boolean {
    return matches(f.show_if ?? {}, this.exprs) && !(f.hide_if && matches(f.hide_if, this.exprs));
  }

  private render() {
    const d = this.detail!;
    const fields = d.fields!;
    const hidden = fields.filter((f) => !this.visible(f) && !f.show_if && !f.hide_if);
    const name = d.tier === "type" ? d.kind[0].toUpperCase() + d.kind.slice(1) : `${d.call}()`;
    const title = this.created ? `New ${d.tier === "type" ? d.kind : name}` : name;
    this.el.innerHTML = `
      <div class="head">${icon(featureIcon(d.kind))}<b>${esc(title)}</b><span class="muted">feature ${d.index + 1}</span></div>
      <div class="fields">${fields.filter((f) => this.visible(f)).map((f) => this.row(f)).join("")}</div>
      ${hidden.length ? `<label class="add">Add argument <select><option value=""></option>${hidden.map((f) =>
        `<option value="${esc(f.name)}">${esc(f.label)}</option>`).join("")}</select></label>` : ""}
      ${fields.some((f) => f.type === "sketch" && this.visible(f) && isSketch(this.exprs.get(f.name) ?? null)) ? `<div class="note">Click regions of the sketch in the view to choose which to use, or select faces of the part and press Use selection.</div>` : ""}
      ${[...new Set(fields.filter((f) => f.note && this.visible(f) && this.exprs.get(f.name) === "True").map((f) => f.note!))].map((n) => `<div class="note">${esc(n)}</div>`).join("")}
      <div class="message" hidden></div>
      <div class="spacer"></div>
      <div class="actions"><button class="cancel">Cancel <kbd>Esc</kbd></button><button class="primary">OK <kbd>↵</kbd></button></div>`;

    this.el.querySelectorAll<HTMLElement>("[data-field]").forEach((row) => {
      const name = row.dataset.field!;
      const input = row.querySelector<HTMLInputElement | HTMLSelectElement>("input, select")!;
      const field = fields.find((f) => f.name === name)!;
      const read = () => input instanceof HTMLInputElement && input.type === "checkbox"
        ? (input.checked ? (field.type === "flip" ? this.flipped(field) : "True") : null)
        : (input.value.trim() || null);
      input.addEventListener(input instanceof HTMLSelectElement || input.type === "checkbox" ? "change" : "input", () => {
        if (field.type === "name" && input.value !== pyName(input.value)) { // refused while typing, keeping the caret
          const at = pyName(input.value.slice(0, (input as HTMLInputElement).selectionStart ?? input.value.length)).length;
          input.value = pyName(input.value);
          (input as HTMLInputElement).setSelectionRange(at, at);
        }
        this.assign(name, read());
        if (input instanceof HTMLSelectElement || input.type === "checkbox") { // may show or hide fields
          this.render();
          const named = fields.find((g) => g.type === "name" && g.show_if && name in g.show_if && this.shown(g));
          const box = named && this.el.querySelector<HTMLInputElement>(`[data-field="${named.name}"] input`);
          if (box) { box.focus(); box.select(); } // New part: type its name
        }
        this.schedule();
      });
      row.querySelector<HTMLButtonElement>(".use")?.addEventListener("click", () => {
        const kind = field.pick ?? (field.type === "faces" || field.type === "sketch" ? "face" : "edge");
        const sel = this.host.selection(kind);
        if (!sel) { this.say(`Select ${kind === "any" ? "one edge or face" : field.pick ? `a flat ${kind}` : `${kind}s`} in the view first.`, true); return; }
        const expr = field.pick && field.template ? field.template.replace("{}", sel) : sel;
        this.assign(name, expr);
        if (input instanceof HTMLSelectElement) this.render(); // the selection becomes an option
        else input.value = expr;
        this.schedule();
      });
    });
    this.el.querySelector<HTMLSelectElement>(".add select")?.addEventListener("change", (e) => {
      const name = (e.target as HTMLSelectElement).value;
      if (!name) return;
      this.added.add(name);
      this.render();
      this.el.querySelector<HTMLInputElement>(`[data-field="${name}"] input`)?.focus();
    });
    this.el.querySelector<HTMLButtonElement>(".cancel")!.onclick = () => this.cancel();
    this.el.querySelector<HTMLButtonElement>(".primary")!.onclick = () => this.ok();
  }

  /** Set a field's expression; a flip of it follows (another sketch: flip that one instead). With the part's faces,
   * whose normals point out of the part, a flip with `inward` is on for the results that go into the part. */
  private assign(name: string, expr: string | null) {
    const fields = this.detail!.fields!;
    const flips = fields.filter((g) => g.type === "flip" && g.of === name && this.exprs.get(g.name) != null && this.exprs.get(g.name) === this.flipped(g));
    this.exprs.set(name, expr);
    for (const g of fields) {
      if (!g.auto) continue;
      if (g.name === name) { this.touched.add(name); this.suggest.delete(name); }
      else if (g.auto.includes(name) && !this.touched.has(g.name)) this.suggest.add(g.name);
    }
    for (const g of flips) this.exprs.set(g.name, this.flipped(g));
    for (const g of fields) {
      if (g.type !== "flip" || !g.inward || isSketch(this.exprs.get(g.of!) ?? null) || (name !== g.of && !(name in g.inward))) continue;
      const inward = Object.entries(g.inward).some(([k, vs]) => vs.includes(this.exprs.get(k) ?? ""));
      this.exprs.set(g.name, inward ? this.flipped(g) : null);
    }
    for (const g of fields) if (g.prefill && this.exprs.get(g.name) == null && this.shown(g)) this.exprs.set(g.name, g.prefill);
  }

  /** A region clicked in the view: the sketch field becomes regions(sk1, ...) with that one added or removed. */
  private toggleRegion(field: string, r: SketchRegions, index: number) {
    if (!this.detail) return;
    const chosen = r.regions.filter((g, i) => (i === index ? !g.selected : g.selected));
    this.assign(field, `regions(${[r.name, ...chosen.map((g) => `(${g.at[0]}, ${g.at[1]})`)].join(", ")})`);
    this.render();
    this.schedule(0);
  }

  private row(f: FeatureField): string {
    const expr = this.exprs.get(f.name) ?? null;
    const changed = expr !== (f.expr ?? null);
    let input: string;
    const sketch = f.type === "sketch";
    if (sketch) { // the named sketches before this feature, or the pending ones
      const d = this.detail!;
      f = { ...f, type: "choice", options: [
        { label: d.pending.length ? `Pending: ${d.pending.join(", ")}` : "None" },
        ...d.sketches.map((n) => ({ expr: `${n}.sketch`, label: n })),
      ] };
      const some = expr?.match(/^regions\((\w+)/);
      if (some) {
        const n = (expr!.match(/\(\s*[-+\d.e]+\s*,\s*[-+\d.e]+\s*\)/g) ?? []).length;
        f.options!.push({ expr: expr!, label: `${some[1]}: ${n} region${n === 1 ? "" : "s"}` });
      } else if (!isSketch(expr)) f.options!.push({ expr: expr!, label: `Faces: ${expr}` });
    }
    if (f.type === "choice") {
      const opts = [...(f.options ?? [])];
      if (expr !== null && !opts.some((o) => (o.expr ?? null) === expr)) opts.push({ expr, label: expr });
      input = `<select>${opts.map((o) => `<option value="${esc(o.expr ?? "")}"${(o.expr ?? null) === expr ? " selected" : ""}>${esc(o.label)}</option>`).join("")}</select>`;
      if (f.pick || sketch) input += `<button class="use" title="Use the ${sketch ? "faces" : f.pick === "any" ? "edge or face" : f.pick} selected in the view">Use selection</button>`;
    } else if (f.type === "bool" && (expr === null || expr === "True" || expr === "False")) {
      input = `<input type="checkbox"${expr === "True" ? " checked" : ""}>`;
    } else if (f.type === "flip" && (expr === null || expr === this.flipped(f))) {
      input = `<input type="checkbox"${expr !== null ? " checked" : ""}${this.flipped(f) ? "" : ' disabled title="Choose a sketch first"'}>`;
    } else {
      const placeholder = f.placeholder ?? (f.required ? "required" : f.default ?? "");
      input = `<input type="text" spellcheck="false" value="${esc(expr ?? "")}" placeholder="${esc(placeholder)}">`;
      if (f.type === "edges" || f.type === "faces") input += `<button class="use" title="Use the ${f.type} selected in the view">Use selection</button>`;
    }
    const value = changed ? "" : f.error ? `<span class="value error" title="${esc(f.error)}">${esc(f.error)}</span>`
      : f.value !== undefined && !["bool", "choice", "flip"].includes(f.type) && f.value !== expr ? `<span class="value">= ${esc(f.value)}</span>` : "";
    return `<div class="row" data-field="${esc(f.name)}" data-type="${f.type}"><label title="${esc(f.name)}">${esc(f.label)}</label><span class="input">${input}</span>${value}</div>`;
  }

  /** Arguments that differ from the code: {name: expression, or null to remove}. */
  private changes(): Record<string, string | null> {
    const out: Record<string, string | null> = {};
    for (const f of this.detail!.fields!) {
      const now = this.shown(f) ? this.exprs.get(f.name) ?? null : null; // hidden by another field (depth for through all): not written
      if (now !== (f.expr ?? null)) out[f.name] = now;
    }
    return out;
  }

  /** Fill in the suggested fields (a mate's Reverse direction: a positive value moves the part away). */
  private async suggestions() {
    const d = this.detail;
    const now = () => (["type", "a", "b"] as const).map((k) => this.exprs.get(k) ?? "") as [string, string, string];
    while (this.suggest.size && this.detail === d) {
      const args = now();
      const reverse = await this.host.kernel.mateReverse(...args).catch(() => null);
      if (this.detail !== d) return;
      if (now().join("\n") !== args.join("\n")) continue; // changed meanwhile: ask again
      if (this.suggest.size) {
        for (const name of this.suggest) this.exprs.set(name, reverse ? "True" : null);
        this.suggest.clear();
        for (const f of d!.fields!) {
          const box = f.auto && this.el.querySelector<HTMLInputElement>(`[data-field="${f.name}"] input[type=checkbox]`);
          if (box) box.checked = this.exprs.get(f.name) === "True";
        }
      }
    }
  }

  private schedule(delay = PREVIEW_DELAY_MS) {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.preview(), delay);
  }

  /** The source with the changes, the feature's index in it and the other rows that went. */
  private async patched(d: FeatureDetail, changes: Record<string, string | null>) {
    // An edit patches the current source: if the file changed meanwhile, the kernel refuses unless the feature is still there.
    const src = await this.host.kernel.patchFeature(this.created?.src ?? this.host.source(), d.index, d.kind, changes);
    if (["extrude", "revolve", "hole"].includes(d.kind)) // a sketch on another part that has moved: the material goes where it is shown
      return { src: await this.host.kernel.placeOnto(src, d.index, this.created ? null : this.host.source()), index: d.index, removed: [] };
    return d.kind === "mate" ? this.host.kernel.replaceFastened(src, d.index) : { src, index: d.index, removed: [] };
  }

  /** Patch and build up to this feature without saving; show values of changed expressions. */
  private async preview() {
    const d = this.detail;
    if (!d) return;
    const seq = ++this.seq;
    if (this.suggest.size) {
      await this.suggestions();
      if (seq !== this.seq) return;
    }
    const changes = this.changes();
    let now;
    try { now = await this.patched(d, changes); }
    catch (e) { if (seq === this.seq) this.say((e as Error).message, true); return; }
    // Closed or changed meanwhile: a stale preview build would replace the rebuild that OK started.
    if (seq !== this.seq) return;
    this.shownAt = now.index;
    const error = await this.host.preview(now.src, now.index);
    if (seq !== this.seq || !this.detail) return;
    this.say(error ? `Preview: ${error}` : this.noteText, !!error);
    const sketch = d.fields!.find((f) => f.type === "sketch" && this.visible(f));
    const expr = sketch && isSketch(this.exprs.get(sketch.name) ?? null) ? this.exprs.get(sketch.name) : null;
    const regions = expr ? await this.host.kernel.sketchRegions(expr).catch(() => null) : null;
    if (seq !== this.seq || !this.detail) return;
    this.host.regions(regions?.regions.length ? regions : null, (i) => this.toggleRegion(sketch!.name, regions!, i));
    const edited = Object.fromEntries(Object.entries(changes).filter(([k, v]) => v !== null && !d.fields!.some((f) => f.name === k && f.type === "name"))) as Record<string, string>;
    const values = Object.keys(edited).length ? await this.host.kernel.featureValues(edited) : {};
    if (seq !== this.seq || !this.detail) return;
    this.el.querySelectorAll<HTMLElement>("[data-field]").forEach((row) => {
      const v = values[row.dataset.field!];
      if (!v || ["bool", "choice", "flip"].includes(row.dataset.type!)) return;
      row.querySelector(".value")?.remove();
      const span = document.createElement("span");
      span.className = `value${v.error ? " error" : ""}`;
      span.textContent = v.error ?? `= ${v.value}`;
      if (v.error) span.title = v.error;
      row.append(span);
    });
  }

  private say(text: string, error = false) {
    const m = this.el.querySelector<HTMLElement>(".message");
    if (!m) return;
    m.hidden = !text;
    m.textContent = text;
    m.classList.toggle("error", error);
  }

  private async ok() {
    const d = this.detail;
    if (!d) return;
    if (this.suggest.size) {
      await this.suggestions();
      if (this.detail !== d) return;
    }
    const changes = this.changes();
    if (this.created && this.host.source() !== this.created.original) {
      this.say("The file changed while this dialog was open, so nothing was added. Cancel and try again.", true);
      return;
    }
    if (!this.created && !Object.keys(changes).length) { this.cancel(); return; }
    let now;
    try { now = await this.patched(d, changes); }
    catch (e) { this.say((e as Error).message, true); return; }
    this.close();
    await this.host.apply(now.src, d.kind, now.removed);
  }

  cancel() {
    if (!this.detail) return;
    this.close();
    this.host.cancel();
  }

  private close() {
    this.host.regions(null, () => {});
    clearTimeout(this.timer);
    this.seq++;
    this.detail = null;
    this.created = null;
    this.el.hidden = true;
    this.el.replaceChildren();
  }
}
