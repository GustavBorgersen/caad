// Notes for the agent (docs/12-agent-notes.md): numbered pins and strokes on the model with text and a short thread,
// which the agent reads (get_notes), answers and resolves. Kept in the page per design (IndexedDB), never in the code.
import * as THREE from "three";
import { icon } from "./icons";
import type { Kernel, Kind, SelectInfo } from "./kernel";
import { esc, message } from "./ui";
import type { CamView, Pick, PinMark, PointerTool, Viewer } from "./viewer";

export type Author = "user" | "agent";
/** What a note points at: a selector for a set of faces or edges, verified when the note was made; `keys`: their
 * fingerprints then (Viewer.fingerprint), to tell after a rebuild whether it still picks the same geometry. */
export type Anchor = { kind: Kind; selector: string; fragile: boolean; count: number; type: string; keys?: string[] };
export type Reply = { author: Author; text: string; at: number };
export type Note = {
  n: number; // per design, never reused
  author: Author;
  text: string;
  status: "open" | "resolved";
  created: number;
  read: boolean; // the agent has read it as it is now (get_notes)
  seen: boolean; // the user has seen the agent's last answer
  part: string | null;
  point: [number, number, number] | null; // as drawn: the code's coordinates (the part may be shown moved)
  anchors: Anchor[];
  thread: Reply[];
  strokes?: number[][]; // the pen's strokes (x y z …), as drawn, like the point
  view?: CamView; // the camera the strokes were drawn with, as drawn
  changed?: boolean; // its geometry changed in a rebuild: anchored again to what is nearest its point (docs/12, After edits)
  was?: Anchor[]; // what it pointed at before it changed
  gone?: boolean; // its part isn't in the design any more
};
type Saved = { next: number; notes: Note[]; hidden?: boolean };

// --- Storage: one record per design, keyed by the workspace's name and the design's path ------------------------

const DB = "caad-notes", STORE = "designs";
const memory = new Map<string, Saved>(); // where IndexedDB isn't available (and a cache of what was loaded)

function idb<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const req = fn(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => { resolve(req.result); db.close(); };
      req.onerror = () => { reject(req.error); db.close(); };
    };
  });
}

async function load(key: string): Promise<Saved> {
  const known = memory.get(key);
  if (known) return known;
  const saved = await idb<Saved | undefined>("readonly", (s) => s.get(key)).catch(() => undefined);
  const data = saved ?? { next: 1, notes: [] };
  memory.set(key, data);
  return data;
}

async function store(key: string, data: Saved) {
  memory.set(key, data);
  await idb("readwrite", (s) => s.put(structuredClone(data), key)).catch(() => { /* private window: this session only */ });
}

/** The storage key of a design. */
export const notesKey = (workspace: string, path: string) => `${workspace}\n${path}`;

// --- The notes of the open design: pins, strokes, the note card and the list -------------------------------------

const ENTER_SAVES = "Enter saves · Shift+Enter a new line";
const STACK_PX = 26; // a badge's height and a gap: how far a pin's badge moves up over another at the same spot
const SAMPLE_PX = 3; // the pen: a stroke's points are at least this far apart on the screen
const CLOSED_PX = 24; // a stroke that ends this near its start is closed (a circle, a lasso): it takes what's inside
const INSIDE_SAMPLES = 400; // at most this many picks to find what a closed stroke has inside

type XY = { x: number; y: number };
/** A stroke being drawn: its points as shown and where they were on the screen. */
type Drawing = { points: THREE.Vector3[]; screen: XY[]; smooth: XY | null; plane: THREE.Plane | null };
/**
 * Strokes drawn one after another: one note (`n` once made), until a click, Enter or Esc ends it. Also a note drawn on
 * again (its card open with the Note tool on): `base`, what it pointed at before. `fresh`: the pen made the note, so
 * its pin moves to the last stroke's end. `seq`: the newest description of its geometry (older ones are dropped).
 */
type Series = { n: number | null; part: string | null; hits: Map<string, Pick>; last: THREE.Vector3 | null; strokes: THREE.Vector3[][];
  base: Anchor[]; fresh: boolean; seq: number };

const SVG = "http://www.w3.org/2000/svg";
const xyz = (v: THREE.Vector3): [number, number, number] => [v.x, v.y, v.z];

export class Notes {
  private key: string | null = null;
  private data: Saved = { next: 1, notes: [] };
  private layer: HTMLElement;
  private strokesSvg: SVGSVGElement;
  private chip: HTMLButtonElement;
  private card: { el: HTMLElement; n: number; close: (endSeries?: boolean) => void } | null = null;
  private picks = new Map<number, Pick[]>(); // each note's geometry in the shown model, found from its selectors
  private hoveredPin: number | null = null;
  private occlusion = 0;
  private drawing: Drawing | null = null;
  private series: Series | null = null;
  private pressed: XY | null = null;
  private checking = 0; // the newest recheck: an older one stops
  /** The Note tool: a click on the part places a pin there, a drag on it draws. */
  readonly tool: PointerTool;
  /** The notes changed (added, answered, resolved, read): the page refreshes what shows their counts. */
  onChange: () => void = () => {};
  /** Whether an agent is connected (the list and the chip say so). */
  agentConnected: () => boolean = () => false;

  constructor(private viewer: Viewer, private kernel: Kernel, view: HTMLElement, private panel: HTMLElement, private say: (text: string) => void) {
    this.layer = Object.assign(document.createElement("div"), { id: "notes" });
    this.strokesSvg = document.createElementNS(SVG, "svg");
    this.strokesSvg.classList.add("note-strokes");
    this.layer.append(this.strokesSvg);
    this.chip = Object.assign(document.createElement("button"), { id: "notes-chip", className: "icon-btn", hidden: true }); // under the code's tab
    this.chip.onclick = () => this.toggleList();
    view.append(this.layer, this.chip);
    viewer.onView(() => this.place());
    viewer.onScene(() => { this.picks.clear(); this.updateStrokes(); this.place(); });
    this.tool = {
      move: (ev) => this.viewer.hoverPick(this.viewer.pickModel(ev)),
      click: (ev) => { this.endSeries(); const p = this.viewer.pickModel(ev); if (p) void this.addAt(p); },
      down: (ev) => this.strokeDown(ev),
      drag: (ev) => this.strokeMove(ev),
      up: (ev) => this.strokeUp(ev),
    };
  }

  // --- The open design --------------------------------------------------------------------------------------

  /** Show the notes of a design (its key, notesKey), or none. */
  async show(key: string | null) {
    if (key === this.key) return;
    this.closeCard();
    this.endSeries();
    if (!key && this.listOpen) this.closeList(); // no design: no list
    this.key = key;
    const data = key ? await load(key) : { next: 1, notes: [] };
    if (key !== this.key) return; // another design was opened meanwhile
    this.data = data;
    this.picks.clear();
    this.render();
    this.onChange();
  }

  /** A design (or a folder of them) was renamed: its notes follow. Deleted designs keep theirs, for Undo. */
  async move(workspace: string, from: string, to: string) {
    const prefix = notesKey(workspace, from);
    const keys = await idb<IDBValidKey[]>("readonly", (s) => s.getAllKeys()).catch(() => [] as IDBValidKey[]);
    for (const k of new Set([...keys.map(String), ...memory.keys()])) {
      if (k !== prefix && !k.startsWith(prefix + "/")) continue;
      const next = notesKey(workspace, to) + k.slice(prefix.length);
      const data = await load(k);
      await store(next, data);
      memory.delete(k);
      await idb("readwrite", (s) => s.delete(k)).catch(() => {});
      if (this.key === k) this.key = next;
    }
  }

  // --- Reading and changing notes (the page and the agent's tools) ------------------------------------------

  get all(): Note[] { return this.data.notes; }
  get(n: number): Note | undefined { return this.data.notes.find((x) => x.n === n); }
  get open(): boolean { return this.key !== null; }
  counts(): { open: number; unread: number } {
    const open = this.data.notes.filter((x) => x.status === "open");
    return { open: open.length, unread: open.filter((x) => !x.read).length };
  }

  /** A new note; numbered next in the design. */
  create(fields: Pick_<Note, "author" | "text" | "part" | "point" | "anchors"> & Partial<Pick_<Note, "strokes" | "view">>): Note {
    if (!this.key) throw new Error("No design is open.");
    const note: Note = { ...fields, n: this.data.next++, status: "open", created: Date.now(), read: fields.author === "agent", seen: true, thread: [] };
    this.data.notes.push(note);
    this.changed();
    return note;
  }

  update(n: number, change: Partial<Note>) {
    const note = this.get(n);
    if (!note) throw new Error(`There is no note ${n}.`);
    Object.assign(note, change);
    this.changed();
    return note;
  }

  /** An answer on a note's thread; the agent's can resolve it. */
  reply(n: number, author: Author, text: string, resolve = false): Note {
    const note = this.get(n);
    if (!note) throw new Error(`There is no note ${n}.`);
    if (text.trim()) note.thread.push({ author, text: text.trim(), at: Date.now() });
    if (author === "agent") { note.seen = false; note.changed = false; } else note.read = false;
    if (resolve) note.status = "resolved";
    this.changed();
    return note;
  }

  markRead(ns: number[]) {
    let any = false;
    for (const n of ns) { const x = this.get(n); if (x && !x.read) { x.read = true; any = true; } }
    if (any) this.changed();
  }

  /** Resolve an open note, reopen a resolved one (the card, the list). */
  toggleResolved(n: number) {
    const note = this.get(n);
    if (note) this.update(n, { status: note.status === "resolved" ? "open" : "resolved", changed: false });
  }

  /** Delete a note at once, with Undo in the message (docs/09, goal 10). */
  remove(n: number) {
    const i = this.data.notes.findIndex((x) => x.n === n);
    if (i < 0) return;
    const [note] = this.data.notes.splice(i, 1);
    const key = this.key;
    if (this.card?.n === n) this.closeCard();
    if (this.series?.n === n) this.endSeries();
    this.changed();
    message(`Deleted note ${n}`, { action: "Undo", run: () => {
      if (this.key !== key) return;
      this.data.notes.splice(Math.min(i, this.data.notes.length), 0, note);
      this.changed();
    } });
  }

  /** Delete the resolved notes at once, with Undo. */
  clearResolved() {
    const gone = this.data.notes.filter((x) => x.status === "resolved");
    if (!gone.length) return;
    const key = this.key;
    this.data.notes = this.data.notes.filter((x) => x.status !== "resolved");
    if (this.card && !this.get(this.card.n)) this.closeCard();
    this.changed();
    message(`Deleted ${gone.length} resolved note${gone.length > 1 ? "s" : ""}`, { action: "Undo", run: () => {
      if (this.key !== key) return;
      this.data.notes = [...this.data.notes, ...gone].sort((a, b) => a.n - b.n);
      this.changed();
    } });
  }

  /** Whether the pins and strokes show in the view (hidden, they still reach the agent). */
  get shown(): boolean { return !this.data.hidden; }
  /** Whether a note shows in the view: all do, or with notes hidden the one being worked on (its card open, drawn on). */
  private visible(note: Note): boolean {
    return !note.gone && !this.viewer.isHidden(note.part) && (this.shown || note.n === this.card?.n || note.n === this.series?.n);
  }
  /** Which notes show changed (a card opened or closed with notes hidden): their pins and strokes again. */
  private refreshShown() { if (!this.shown) { this.updateStrokes(); this.place(); } }
  setShown(on: boolean) {
    if (this.shown === on) return;
    this.data.hidden = !on;
    if (!on) this.closeCard();
    this.changed();
  }

  /** Where a note's point is shown now (its part may have moved), or null. */
  shownPoint(note: Note): THREE.Vector3 | null {
    return note.point ? this.shownAt(note.part, note.point) : null;
  }

  /** A note's strokes where they are shown now. */
  shownStrokes(note: Note): THREE.Vector3[][] {
    return (note.strokes ?? []).map((s) => {
      const out: THREE.Vector3[] = [];
      for (let i = 0; i + 2 < s.length; i += 3) out.push(this.shownAt(note.part, [s[i], s[i + 1], s[i + 2]]));
      return out;
    });
  }

  /** A note's camera (the view its strokes were drawn in) where its part is shown now. */
  shownView(note: Note): CamView | null {
    const v = note.view;
    const m = this.viewer.placement(note.part);
    if (!v || !m) return v ?? null;
    return { position: xyz(new THREE.Vector3(...v.position).applyMatrix4(m)), target: xyz(new THREE.Vector3(...v.target).applyMatrix4(m)),
      up: xyz(new THREE.Vector3(...v.up).transformDirection(m)) };
  }

  private shownAt(part: string | null, p: [number, number, number]): THREE.Vector3 {
    const v = new THREE.Vector3(...p);
    const m = this.viewer.placement(part);
    return m ? v.applyMatrix4(m) : v;
  }

  /** A point as drawn on a part (stored so, it moves with the part): the inverse of shownAt. */
  private drawnAt(part: string | null, v: THREE.Vector3): [number, number, number] {
    const m = this.viewer.placement(part);
    return xyz(m ? v.clone().applyMatrix4(m.clone().invert()) : v);
  }

  /** The notes as pins (and strokes) for a rendered picture. */
  pinMarks(notes: Note[]): (PinMark & { n: number })[] {
    return notes.flatMap((x) => {
      const at = this.shownPoint(x);
      return at && !x.gone && !this.viewer.isHidden(x.part)
        ? [{ n: x.n, at, label: String(x.n), agent: x.author === "agent", resolved: x.status === "resolved", strokes: this.shownStrokes(x) }] : [];
    });
  }

  /** A note's geometry in the shown model, from its selectors (none when they pick nothing now). */
  async geometry(note: Note): Promise<Pick[]> {
    const known = this.picks.get(note.n);
    if (known) return known;
    const picks: Pick[] = [];
    for (const a of note.anchors) {
      try {
        const r = await this.kernel.resolve(a.kind, a.selector);
        for (const index of r.value) picks.push({ kind: a.kind, index, type: "", point: [0, 0, 0] });
      } catch { /* the model changed meanwhile, or the selector fails now */ }
    }
    this.picks.set(note.n, picks);
    return picks;
  }

  /** Anchors from described selections (kernel.select), with their geometry's fingerprints. */
  anchorsFrom(infos: SelectInfo[]): Anchor[] {
    const used = infos.filter((i) => i.items.length && i.selectors.length);
    return anchorsOf(used).map((a, i) => ({ ...a, keys: used[i].items.map((it) => this.viewer.fingerprint(it.kind, it.index)).sort() }));
  }

  // --- After edits (docs/12): each note's geometry checked after a rebuild ---------------------------------

  /**
   * The whole model was rebuilt without errors (generation `gen`): evaluate each note's selectors again.
   * - The same geometry (fingerprints): nothing changes.
   * - Geometry of the same kinds and number, near the note's point (a face that moved as a dimension changed): the
   *   note follows it, its pin onto it.
   * - Else (gone, or something else far away): the face or edge nearest the note's point on the same part, and the
   *   note is marked changed for you and the agent.
   * A note whose part is gone is marked so. Notes are never deleted or moved to another part here.
   */
  async recheck(gen: number) {
    const run = ++this.checking, key = this.key;
    if (!key) return;
    const stale = () => run !== this.checking || this.key !== key;
    const bb = this.viewer.bbox;
    const near = bb ? Math.max(1, 0.05 * Math.hypot(bb[3] - bb[0], bb[4] - bb[1], bb[5] - bb[2])) : 1;
    let any = false;
    for (const note of this.data.notes.slice()) {
      const gone = note.part !== null && !this.viewer.partNames.includes(note.part);
      if (!!note.gone !== gone) { note.gone = gone; any = true; }
      if (gone || !note.anchors.length) continue;
      const at = this.shownPoint(note);
      let lost = false, moved: THREE.Vector3 | null = null;
      const found: { a: Anchor; keys: string[] }[] = [];
      for (const a of note.anchors) {
        let indices: number[] = [];
        try {
          const r = await this.kernel.resolve(a.kind, a.selector);
          if (r.gen !== gen) return; // rebuilt again meanwhile: that build checks
          indices = r.value;
        } catch { /* the selector fails now */ }
        if (stale()) return;
        const keys = indices.map((i) => this.viewer.fingerprint(a.kind, i)).sort();
        if (!a.keys) { if (indices.length) found.push({ a, keys }); else lost = true; continue; } // made before fingerprints
        if (keys.join("|") === a.keys.join("|")) continue;
        if (!movedLittle(a.keys, keys, near)) { lost = true; continue; }
        found.push({ a, keys });
        const on: { point: THREE.Vector3 } | null = at && !moved && !note.strokes?.length ? this.viewer.closest(at, a.kind, indices) : null;
        if (on) moved = on.point; // a pin goes onto it; strokes stay as drawn
      }
      if (!lost) {
        for (const { a, keys } of found) a.keys = keys;
        if (moved) note.point = this.drawnAt(note.part, moved);
        if (found.length) any = true;
        continue;
      }
      const kind = note.anchors[0].kind;
      const nearest = at ? this.viewer.closest(at, kind, note.part) : null;
      let anchors: Anchor[] = [];
      if (nearest) {
        try {
          const info = await this.kernel.select(kind, [nearest.index]);
          if (info.gen !== gen) return;
          anchors = this.anchorsFrom([info]);
        } catch { /* nothing to anchor to: the note keeps its point */ }
      }
      if (stale()) return;
      note.was ??= note.anchors;
      if (anchors.length) note.anchors = anchors;
      note.changed = true;
      note.read = false; // the agent reads it again
      any = true;
    }
    if (any) { this.picks.clear(); this.changed(); }
  }

  // --- Making notes in the view ----------------------------------------------------------------------------

  get toolActive(): boolean { return this.viewer.tool === this.tool; }

  /** Start the Note tool (C): clicks on the part place pins, drags on it draw. False when another tool has the pointer. */
  startTool(): boolean {
    if (this.viewer.tool && this.viewer.tool !== this.tool) return false;
    this.viewer.tool = this.tool;
    this.viewer.canvas.parentElement?.classList.add("noting");
    this.say(`Click the part to pin a note, drag on it to draw · Esc or C to stop${this.shown ? "" : " · notes are hidden: the one you work on shows"}`);
    this.onChange();
    return true;
  }

  stopTool() {
    if (this.viewer.tool === this.tool) this.viewer.tool = null;
    this.endSeries();
    this.drawing = null;
    this.viewer.hoverPick(null);
    this.viewer.canvas.parentElement?.classList.remove("noting");
    this.place();
    this.onChange();
  }

  /** A pin at a picked point of a face or edge (the Note tool's click, Note here… in the context menu). */
  async addAt(pick: Pick, infos?: SelectInfo[]) {
    if (!this.key || pick.kind === "region") return;
    const part = this.viewer.partOf(pick);
    let described = infos;
    if (!described) {
      try { described = [await this.kernel.select(pick.kind, [pick.index])]; } catch { described = []; }
    }
    const note = this.create({ author: "user", text: "", part, point: this.drawnAt(part, new THREE.Vector3(...pick.point)), anchors: this.anchorsFrom(described) });
    this.openCard(note.n, true);
  }

  // --- The pen (docs/12): strokes on the model --------------------------------------------------------------

  /** A press with the Note tool: on the part it starts a stroke; off it too, from a note's second stroke on. */
  private strokeDown(ev: PointerEvent): boolean {
    if (!this.key) return false;
    if (!this.viewer.pickModel(ev) && !this.series?.last) return false; // a drag on the background turns the view
    this.pressed = { x: ev.clientX, y: ev.clientY };
    this.drawing = { points: [], screen: [], smooth: null, plane: null };
    this.sample(ev.clientX, ev.clientY);
    return true;
  }

  private strokeMove(ev: PointerEvent) {
    const d = this.drawing;
    if (!d) return;
    const to = { x: ev.clientX, y: ev.clientY }, from = d.smooth ?? to;
    const steps = Math.max(1, Math.floor(Math.hypot(to.x - from.x, to.y - from.y) / SAMPLE_PX)); // fast moves: every few pixels
    for (let i = 1; i <= steps; i++) this.sample(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
    this.placeStrokes();
  }

  /** One point of the stroke: where the ray under (x, y) hits the part, else on a plane facing the camera. */
  private sample(x: number, y: number) {
    const d = this.drawing!;
    // Smoothing: each sample moves half-way to the pointer (no shape recognition: what's drawn is what's meant).
    const s = d.smooth ? { x: d.smooth.x + (x - d.smooth.x) * 0.5, y: d.smooth.y + (y - d.smooth.y) * 0.5 } : { x, y };
    d.smooth = s;
    const prev = d.screen[d.screen.length - 1];
    if (prev && Math.hypot(s.x - prev.x, s.y - prev.y) < SAMPLE_PX) return;
    const ev = { clientX: s.x, clientY: s.y } as PointerEvent;
    const hit = this.viewer.pickModel(ev);
    const series = this.series ??= { n: null, part: null, hits: new Map(), last: null, strokes: [], base: [], fresh: true, seq: 0 };
    let at: THREE.Vector3 | null;
    if (hit && hit.kind !== "region") {
      at = new THREE.Vector3(...hit.point);
      series.hits.set(`${hit.kind}:${hit.index}`, hit);
      if (series.n === null && !series.strokes.length && !d.points.length) series.part = this.viewer.partOf(hit);
      series.last = at.clone();
      d.plane = null;
    } else {
      if (!series.last) return;
      if (!d.plane) { // a plane facing the camera through the last hit: an arrow's tail in the air
        const cam = this.viewer.cameraView();
        const back = new THREE.Vector3(...cam.position).sub(new THREE.Vector3(...cam.target)).normalize();
        d.plane = new THREE.Plane().setFromNormalAndCoplanarPoint(back, series.last);
      }
      at = this.viewer.ray(ev).intersectPlane(d.plane, new THREE.Vector3());
      if (!at) return;
    }
    d.points.push(at);
    d.screen.push(s);
  }

  /**
   * A stroke ends: the note shows at once (made, or drawn on again) with its card; the geometry under its strokes is
   * worked out after (verified selectors take the kernel a moment) and added when it comes.
   */
  private strokeUp(ev: PointerEvent) {
    const d = this.drawing, down = this.pressed;
    this.drawing = null;
    this.pressed = null;
    if (!d || !down) return;
    if (Math.hypot(ev.clientX - down.x, ev.clientY - down.y) <= 4 && d.points.length < 3) { this.placeStrokes(); this.tool.click(ev); return; } // a click: a pin
    const series = this.series;
    if (!series || d.points.length < 2 || !this.key) { this.placeStrokes(); return; }
    series.strokes.push(d.points);
    const part = series.part;
    const strokes = series.strokes.map((s) => s.flatMap((p) => this.drawnAt(part, p)));
    const fields: Partial<Note> = { strokes, read: false, ...(series.fresh ? { point: this.drawnAt(part, d.points[d.points.length - 1]) } : {}) };
    if (series.n !== null && this.get(series.n)) this.update(series.n, fields);
    else {
      const cam = this.viewer.cameraView(), m = this.viewer.placement(part);
      const up = new THREE.Vector3(...cam.up);
      if (m) up.transformDirection(m.clone().invert());
      const view: CamView = { position: this.drawnAt(part, new THREE.Vector3(...cam.position)), target: this.drawnAt(part, new THREE.Vector3(...cam.target)), up: xyz(up) };
      series.n = this.create({ author: "user", text: "", part, point: this.drawnAt(part, d.points[d.points.length - 1]), anchors: [], strokes, view }).n;
    }
    if (this.card?.n !== series.n) this.openCard(series.n, true);
    // What a closed stroke has inside is picked in the view it was drawn in: now, before the camera can move.
    if (isClosed(d.screen)) this.inside(d.screen, series.hits);
    void this.describeSeries(series);
  }

  /** The geometry under a series' strokes (and what its note pointed at before) as the note's anchors. */
  private async describeSeries(series: Series) {
    const seq = ++series.seq, key = this.key, n = series.n;
    const hits = new Map(series.hits);
    for (const a of series.base) {
      try { for (const index of (await this.kernel.resolve(a.kind, a.selector)).value) hits.set(`${a.kind}:${index}`, { kind: a.kind, index, type: "", point: [0, 0, 0] }); }
      catch { /* the model changed meanwhile */ }
    }
    const anchors = await this.describe(hits);
    if (seq !== series.seq || this.key !== key || n === null || !this.get(n)) return; // a newer stroke describes it
    this.picks.delete(n);
    this.update(n, { anchors });
  }

  /** Draw on a note again (its card's pen, or its card opened with the Note tool on): strokes join it. */
  drawOn(n: number) {
    const note = this.get(n);
    if (!note || note.author !== "user") return;
    if (!this.toolActive && !this.startTool()) return;
    if (this.series?.n === n) return;
    this.series = { n, part: note.part, hits: new Map(), last: this.shownPoint(note), strokes: this.shownStrokes(note), base: note.anchors.slice(), fresh: false, seq: 0 };
  }

  /** Erase a note's last stroke, with Undo; what it points at is worked out again from the strokes left. */
  eraseStroke(n: number) {
    const note = this.get(n);
    if (!note?.strokes?.length) return;
    const before = { strokes: note.strokes.slice(), anchors: note.anchors.slice() };
    const strokes = note.strokes.slice(0, -1);
    if (this.series?.n === n) this.series = null;
    this.update(n, { strokes, read: false });
    if (this.toolActive) this.drawOn(n);
    message(`Erased a stroke of note ${n}`, { action: "Undo", run: () => { if (this.get(n)) { if (this.series?.n === n) this.series = null; this.update(n, before); } } });
    // The geometry under the strokes left, picked where they are on the screen (only where a stroke lies on the part).
    const hits = new Map<string, Pick>();
    for (const stroke of this.shownStrokes({ ...note, strokes })) {
      const screen: XY[] = [];
      for (const p of stroke) {
        const s = this.viewer.toScreen(p), r = this.viewer.canvas.getBoundingClientRect();
        const at = { x: r.left + s.x, y: r.top + s.y };
        screen.push(at);
        const hit = this.viewer.pickModel({ clientX: at.x, clientY: at.y } as PointerEvent);
        if (hit && hit.kind !== "region" && new THREE.Vector3(...hit.point).distanceTo(p) < 8 * this.viewer.pixelSize(p)) hits.set(`${hit.kind}:${hit.index}`, hit);
      }
      if (isClosed(screen)) this.inside(screen, hits);
    }
    if (!strokes.length) { // no strokes left: a pin, on the face under its point
      const at = this.shownPoint(note), face = at && this.viewer.closest(at, "face", note.part);
      if (face) hits.set(`face:${face.index}`, { kind: "face", index: face.index, type: "", point: xyz(face.point) });
    }
    void this.describe(hits).then((anchors) => {
      const now = this.get(n);
      if (now && now.strokes?.length === strokes.length) { this.picks.delete(n); this.update(n, { anchors }); }
    });
  }

  /** A closed stroke: the faces and edges you could see inside it, picked on a grid over it. */
  private inside(poly: XY[], hits: Map<string, Pick>) {
    const xs = poly.map((p) => p.x), ys = poly.map((p) => p.y);
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const step = Math.max(SAMPLE_PX, Math.sqrt(((x1 - x0) * (y1 - y0)) / INSIDE_SAMPLES));
    for (let y = y0 + step / 2; y < y1; y += step) for (let x = x0 + step / 2; x < x1; x += step) {
      if (!insidePolygon(x, y, poly)) continue;
      const hit = this.viewer.pickModel({ clientX: x, clientY: y } as PointerEvent);
      if (hit && hit.kind !== "region") hits.set(`${hit.kind}:${hit.index}`, hit);
    }
  }

  /** The geometry under strokes as anchors: one verified selector per kind, as for a selection. */
  private async describe(hits: Map<string, Pick>): Promise<Anchor[]> {
    const infos: SelectInfo[] = [];
    for (const kind of ["face", "edge"] as const) {
      const indices = [...hits.values()].filter((p) => p.kind === kind).map((p) => p.index);
      if (!indices.length) continue;
      try { infos.push(await this.kernel.select(kind, indices)); } catch { /* the model changed meanwhile */ }
    }
    return this.anchorsFrom(infos);
  }

  /** Strokes in a row end here: the next stroke starts a new note. */
  private endSeries() {
    if (!this.series) return;
    this.series = null;
    this.refreshShown();
  }

  // --- Pins and strokes ------------------------------------------------------------------------------------

  private changed() {
    if (this.key) void store(this.key, this.data);
    this.render();
    this.onChange();
  }

  /** Draw the pins (their DOM), the chip and the list, then place them. */
  private render() {
    const keep = this.card;
    if (this.hoveredPin !== null) this.hoverPin(null); // its pin is replaced: no pointerleave will come
    this.layer.querySelectorAll(".note-pin").forEach((p) => p.remove());
    for (const note of this.data.notes) {
      if (!note.point) continue;
      const pin = document.createElement("button");
      pin.className = `note-pin${note.author === "agent" ? " agent" : ""}${note.status === "resolved" ? " resolved" : ""}${note.seen ? "" : " unseen"}${note.changed ? " changed" : ""}`;
      pin.dataset.n = String(note.n);
      pin.setAttribute("aria-label", `Note ${note.n}${note.text ? `: ${note.text}` : ""}`);
      pin.innerHTML = `<span class="leader"></span><span class="badge">${note.n}</span>${note.text ? `<span class="bubble">${esc(note.text)}</span>` : ""}`;
      pin.onpointerenter = () => this.hoverPin(note.n);
      pin.onpointerleave = () => this.hoverPin(null);
      pin.onclick = (e) => { e.stopPropagation(); this.openCard(note.n); };
      this.layer.insertBefore(pin, this.card?.el ?? null); // newer pins over older ones, the card over all
    }
    if (keep && !this.get(keep.n)) this.closeCard();
    else if (keep) this.fillCard(keep.el, this.get(keep.n)!, false);
    this.renderChip();
    this.renderList();
    this.updateStrokes();
    this.place();
  }

  /** The notes' strokes on the model, in the 3D view (it hides them behind the part, docs/12). */
  private updateStrokes() {
    this.viewer.setNoteStrokes(this.data.notes.filter((x) => x.strokes?.length && this.visible(x))
      .map((x) => ({ strokes: this.shownStrokes(x), agent: x.author === "agent", faded: x.status === "resolved" })));
  }

  /** Put the pins, the strokes (and the open card) where their points are on the screen now. */
  private place() {
    const badges: XY[] = []; // where badges are, so pins at one spot stack theirs up a column
    const pins = [...this.layer.querySelectorAll<HTMLElement>(".note-pin")].sort((a, b) => Number(a.dataset.n) - Number(b.dataset.n));
    for (const pin of pins) {
      const note = this.get(Number(pin.dataset.n));
      const at = note && this.shownPoint(note);
      const hidden = !at || !this.visible(note);
      pin.hidden = hidden;
      if (hidden) continue;
      const p = this.viewer.toScreen(at!);
      pin.style.transform = `translate(${p.x}px, ${p.y}px)`;
      let level = 0;
      while (badges.some((b) => Math.abs(b.x - p.x) < 26 && Math.abs(b.y - (p.y - level * STACK_PX)) < 24)) level++;
      badges.push({ x: p.x, y: p.y - level * STACK_PX });
      pin.style.setProperty("--stack", String(level));
    }
    this.placeStrokes();
    if (this.card) this.placeCard();
    // Which pins the model hides: raycasts, so not on every frame of an orbit; once the view has settled.
    clearTimeout(this.occlusion);
    this.occlusion = window.setTimeout(() => {
      for (const pin of this.layer.querySelectorAll<HTMLElement>(".note-pin")) {
        const note = this.get(Number(pin.dataset.n));
        const at = note && this.shownPoint(note);
        const behind = !!at && this.viewer.occluded(at);
        pin.classList.toggle("behind", behind);
      }
    }, 120);
  }

  /** The stroke being drawn, over the view (the notes' own are in the 3D view: updateStrokes). */
  private placeStrokes() {
    const pts = this.drawing?.points ?? [];
    const d = pts.map((p, i) => { const s = this.viewer.toScreen(p); return `${i ? "L" : "M"}${s.x.toFixed(1)} ${s.y.toFixed(1)}`; }).join("");
    this.strokesSvg.innerHTML = pts.length > 1 ? `<g class="user drawing"><path class="halo" d="${d}"/><path class="ink" d="${d}"/></g>` : "";
  }

  private async hoverPin(n: number | null) {
    this.hoveredPin = n;
    if (n === null) { this.viewer.markNote([]); return; }
    const note = this.get(n);
    if (!note) return;
    const picks = await this.geometry(note);
    if (this.hoveredPin === n) this.viewer.markNote(picks);
  }

  /** Turn the view to a note (the view its strokes were drawn in, else its point in the middle) and open it. */
  goTo(n: number) {
    const note = this.get(n);
    if (!note) return;
    const view = this.shownView(note), at = this.shownPoint(note);
    if (note.gone) return;
    if (view) this.viewer.setCameraView(view);
    else if (at) this.viewer.focus(at);
    this.openCard(n);
  }

  // --- The chip and the list -------------------------------------------------------------------------------

  get listOpen(): boolean { return !this.panel.hidden; }
  openList() { this.panel.hidden = false; this.renderList(); this.renderChip(); }
  closeList() { this.panel.hidden = true; this.hoverPin(null); this.renderChip(); }
  toggleList() { if (this.listOpen) this.closeList(); else this.openList(); }

  /** Refresh what shows the agent's connection (it connected or left). */
  refresh() { this.renderChip(); this.renderList(); }

  /** What the agent knows of the notes: whether one is connected, and whether it has read the open ones. */
  private agentLine(): { text: string; read: boolean } {
    const { open, unread } = this.counts();
    if (!this.agentConnected()) return { text: "No agent connected. Your notes wait here: tell the agent “see my notes” once one is.", read: false };
    if (!open) return { text: "Agent connected.", read: false };
    return unread ? { text: `Agent connected · ${unread} it hasn't read: tell it “see my notes”.`, read: false } : { text: "Agent connected · it has read them.", read: true };
  }

  /** The list's tab at the view's right edge, under the code's (it opens like the code pane): once there are notes. */
  private renderChip() {
    const { open } = this.counts();
    const agent = this.agentLine();
    this.chip.hidden = !this.key || !this.data.notes.length || this.listOpen;
    this.chip.classList.toggle("off", !this.shown);
    this.chip.classList.toggle("read", agent.read);
    this.chip.title = `Show the notes list · ${open} open${this.shown ? "" : " · hidden in the view"} · ${agent.text}`;
    this.chip.innerHTML = `${icon("chevron")}<span>Notes</span>${open ? `<b>${open}</b>` : ""}`;
  }

  private renderList() {
    if (this.panel.hidden) return;
    const notes = [...this.data.notes].sort((a, b) => Number(a.status === "resolved") - Number(b.status === "resolved") || a.n - b.n);
    const { open } = this.counts();
    const resolved = this.data.notes.length - open;
    const agent = this.agentLine();
    const who = (a: Author) => (a === "agent" ? "Agent" : "You");
    const row = (x: Note) => {
      const strokes = x.strokes?.length ? ` · ${x.strokes.length} stroke${x.strokes.length > 1 ? "s" : ""}` : "";
      const what = x.gone ? `${x.part} · its part is gone` : describeAnchor(x) + strokes;
      return `<li class="note-row${x.author === "agent" ? " agent" : ""}${x.status === "resolved" ? " resolved" : ""}" data-n="${x.n}" tabindex="0">` +
        `<span class="badge">${x.n}</span><div class="body">` +
        `<div class="text">${x.text ? esc(x.text) : `<span class="muted">No text: points here</span>`}</div>` +
        `<div class="what">${esc(what)}</div>` +
        (x.changed ? `<div class="changed">The ${x.was?.[0]?.kind ?? "geometry"} this pointed at changed: on the nearest ${x.anchors[0]?.kind ?? "one"} now</div>` : "") +
        (x.thread.length ? `<ol class="thread">${x.thread.map((r) => `<li class="${r.author}"><b>${who(r.author)}</b> ${esc(r.text)}</li>`).join("")}</ol>` : "") +
        `</div><div class="acts"><button class="icon-btn resolve" title="${x.status === "resolved" ? "Reopen" : "Resolve"}">${icon(x.status === "resolved" ? "undo" : "check")}</button>` +
        `<button class="icon-btn delete" title="Delete the note">${icon("trash")}</button></div></li>`;
    };
    this.panel.innerHTML =
      `<div class="panel-head"><button class="icon-btn close" title="Hide the notes (Esc)">${icon("chevron")}</button><span class="name">Notes</span>` +
      `<span class="lines">${open} open${resolved ? ` · ${resolved} resolved` : ""}</span></div>` +
      `<p class="agent-line${agent.read ? " read" : ""}">${agent.read ? icon("check") : ""}<span>${esc(agent.text)}</span></p>` +
      (notes.length ? `<ol class="note-rows">${notes.map(row).join("")}</ol>`
        : `<p class="empty">No notes on this design yet. Press <kbd>C</kbd>, then click the part to pin a note or drag on it to draw; or right-click a face or edge.</p>`) +
      `<div class="dlg-foot"><label class="show"><input type="checkbox"${this.shown ? " checked" : ""}> Show in the view</label>` +
      `<button class="btn clear"${resolved ? "" : " disabled"}>Clear resolved</button></div>`;
    this.panel.querySelector<HTMLButtonElement>(".close")!.onclick = () => this.closeList();
    this.panel.querySelector<HTMLInputElement>(".show input")!.onchange = (e) => this.setShown((e.target as HTMLInputElement).checked);
    this.panel.querySelector<HTMLButtonElement>(".clear")!.onclick = () => this.clearResolved();
    for (const li of this.panel.querySelectorAll<HTMLElement>(".note-row")) {
      const n = Number(li.dataset.n);
      li.onpointerenter = () => this.hoverPin(n);
      li.onpointerleave = () => this.hoverPin(null);
      li.onclick = (e) => { if (!(e.target as HTMLElement).closest("button")) this.goTo(n); };
      li.onkeydown = (e) => { if (e.key === "Enter" && e.target === li) this.goTo(n); };
      li.querySelector<HTMLButtonElement>(".resolve")!.onclick = () => this.toggleResolved(n);
      li.querySelector<HTMLButtonElement>(".delete")!.onclick = () => this.remove(n);
    }
  }

  // --- The note card ---------------------------------------------------------------------------------------

  /** Open a note's card beside its pin; `fresh`: just placed, so Esc keeps the pin without text. */
  openCard(n: number, fresh = false) {
    const note = this.get(n);
    if (!note || !note.point || note.gone) return;
    this.closeCard();
    const el = document.createElement("div");
    el.className = "note-card";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", `Note ${n}`);
    const outside = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      // A press on the view (the next stroke) keeps strokes in a row one note; anywhere else ends them.
      if (!el.contains(t) && !t.closest?.(".note-pin")) close(t !== this.viewer.canvas);
    };
    let closed = false;
    const close = (endSeries = true) => {
      if (closed) return;
      closed = true;
      this.commitText(el, n);
      document.removeEventListener("pointerdown", outside, true);
      el.remove();
      if (this.card?.el === el) this.card = null;
      if (endSeries) this.endSeries();
      this.refreshShown();
    };
    // Not the click that opened it. Closed before this runs (Enter typed at once: input comes before timers), it must
    // not listen at all: a leftover listener would close every later card on its first press (as in ui.ts's menus).
    setTimeout(() => { if (!closed) document.addEventListener("pointerdown", outside, true); });
    this.card = { el, n, close };
    this.layer.append(el);
    if (this.toolActive && note.author === "user") this.drawOn(n); // drawing now adds to this note
    this.refreshShown();
    if (!note.seen) { note.seen = true; this.changed(); }
    this.fillCard(el, note, fresh);
    this.placeCard();
    el.querySelector<HTMLTextAreaElement>("textarea")?.focus();
  }

  closeCard() { this.card?.close(); }

  /** The card's content: the note's text (yours, editable), its thread, a reply, Resolve and Delete. */
  private fillCard(el: HTMLElement, note: Note, fresh: boolean) {
    const mine = note.author === "user";
    const focused = document.activeElement instanceof HTMLTextAreaElement && el.contains(document.activeElement) ? document.activeElement.className : null;
    const editing = el.querySelector<HTMLTextAreaElement>("textarea.text")?.value;
    const replying = el.querySelector<HTMLTextAreaElement>("textarea.reply")?.value;
    const who = (a: Author) => (a === "agent" ? "Agent" : "You");
    const status = note.status === "resolved" ? "resolved" : note.changed ? "changed" : mine && note.read ? "read by the agent" : mine ? "open" : "from the agent";
    el.classList.toggle("agent", !mine);
    el.innerHTML =
      `<div class="hd"><span class="badge">${note.n}</span><span class="what">${esc(describeAnchor(note))}</span>` +
      `<span class="st">${status}</span><button class="icon-btn close" title="Close (Esc)">${icon("x")}</button></div>` +
      (note.changed ? `<p class="changed">What this pointed at changed in an edit: it is on the nearest ${note.anchors[0]?.kind ?? "face"} now.</p>` : "") +
      (mine ? `<textarea class="text" rows="2" placeholder="What should the agent know? (optional)" title="${ENTER_SAVES}"></textarea>`
        : `<p class="text">${esc(note.text)}</p>`) +
      (note.thread.length ? `<ol class="thread">${note.thread.map((r) => `<li class="${r.author}"><b>${who(r.author)}</b> ${esc(r.text)}</li>`).join("")}</ol>` : "") +
      (!mine || note.thread.length ? `<textarea class="reply" rows="1" placeholder="Reply…" title="${ENTER_SAVES}"></textarea>` : "") +
      `<div class="ft"><button class="btn resolve">${note.status === "resolved" ? "Reopen" : "Resolve"}</button><span class="tools">` +
      (mine ? `<button class="icon-btn draw${this.series?.n === note.n ? " on" : ""}" title="Draw on this note: drag on the part">${icon("pen")}</button>` : "") +
      (mine && note.strokes?.length ? `<button class="icon-btn erase" title="Erase the last stroke">${icon("eraser")}</button>` : "") +
      `<button class="icon-btn delete" title="Delete the note">${icon("trash")}</button></span></div>`;
    const text = el.querySelector<HTMLTextAreaElement>("textarea.text");
    if (text) text.value = editing ?? note.text;
    const reply = el.querySelector<HTMLTextAreaElement>("textarea.reply");
    if (reply && replying) reply.value = replying;
    if (focused) el.querySelector<HTMLTextAreaElement>(`textarea.${focused.split(" ")[0]}`)?.focus();
    el.querySelector<HTMLButtonElement>(".close")!.onclick = () => this.closeCard();
    el.querySelector<HTMLButtonElement>(".resolve")!.onclick = () => {
      this.commitText(el, note.n);
      this.toggleResolved(note.n);
      this.closeCard();
    };
    el.querySelector<HTMLButtonElement>(".delete")!.onclick = () => this.remove(note.n);
    const draw = el.querySelector<HTMLButtonElement>(".draw");
    if (draw) draw.onclick = () => { this.drawOn(note.n); draw.classList.add("on"); };
    const erase = el.querySelector<HTMLButtonElement>(".erase");
    if (erase) erase.onclick = () => this.eraseStroke(note.n);
    const keys = (area: HTMLTextAreaElement, enter: () => void) => {
      area.onkeydown = (e) => {
        if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); enter(); }
        else if (e.key === "Escape") {
          e.preventDefault(); e.stopPropagation();
          if (!fresh && area === text) area.value = note.text; // Esc on an edit: the text as it was
          this.closeCard();
        }
      };
    };
    if (text) keys(text, () => this.closeCard());
    if (reply) keys(reply, () => {
      const t = reply.value.trim();
      reply.value = "";
      if (t) { this.commitText(el, note.n); this.reply(note.n, "user", t); }
      el.querySelector<HTMLTextAreaElement>("textarea.reply")?.focus();
    });
  }

  /** Save the card's edited text, if it changed: the agent reads the note again. */
  private commitText(el: HTMLElement, n: number) {
    const area = el.querySelector<HTMLTextAreaElement>("textarea.text");
    const note = this.get(n);
    if (!area || !note) return;
    const t = area.value.trim();
    if (t !== note.text) this.update(n, { text: t, read: false, changed: false });
  }

  /** Beside the note's pin, inside the view. */
  private placeCard() {
    const card = this.card;
    const note = card && this.get(card.n);
    const at = note && this.shownPoint(note);
    if (!card || !at) return;
    const p = this.viewer.toScreen(at);
    const view = this.layer.getBoundingClientRect();
    const w = card.el.offsetWidth || 280, h = card.el.offsetHeight || 120;
    const x = p.x + 36 + w > view.width - 8 ? p.x - 36 - w : p.x + 36;
    card.el.style.left = `${Math.max(8, x)}px`;
    card.el.style.top = `${Math.max(8, Math.min(p.y - 28, view.height - h - 8))}px`;
  }
}

/** Pick<> under another name: this file's Pick is the view's. */
type Pick_<T, K extends keyof T> = { [P in K]: T[P] };

/**
 * Whether geometry (its fingerprints, Viewer.fingerprint) is the same as before, only a little moved or resized: as
 * many items, each of the same type, its plane (a flat face's) or its centre within `near` of one before.
 */
function movedLittle(before: string[], now: string[], near: number): boolean {
  if (before.length !== now.length) return false;
  const parse = (k: string) => {
    const s = k.split(":");
    const nums = (t: string) => t.split(",").map(Number);
    return s[0] === "P" ? { type: `P:${s[1]}`, at: [Number(s[2])] } : { type: s[0], at: nums(s[s.length - 1]) };
  };
  const left = now.map(parse);
  return before.map(parse).every((b) => {
    const i = left.findIndex((x) => x.type === b.type && x.at.length === b.at.length && Math.hypot(...x.at.map((v, j) => v - b.at[j])) <= near);
    if (i < 0) return false;
    left.splice(i, 1);
    return true;
  });
}

/** Whether a stroke (on the screen) closes on itself: a circle, a lasso. */
function isClosed(screen: XY[]): boolean {
  if (screen.length < 3) return false;
  const [first, last] = [screen[0], screen[screen.length - 1]];
  const length = screen.reduce((l, p, i) => (i ? l + Math.hypot(p.x - screen[i - 1].x, p.y - screen[i - 1].y) : 0), 0);
  return length > 3 * CLOSED_PX && Math.hypot(last.x - first.x, last.y - first.y) <= CLOSED_PX;
}

/** Whether (x, y) is inside a polygon (even-odd). */
function insidePolygon(x: number, y: number, poly: XY[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** Anchors from described selections (kernel.select): one per kind, with its best selector. */
export function anchorsOf(infos: SelectInfo[]): Anchor[] {
  return infos.filter((i) => i.items.length && i.selectors.length).map((i) => ({
    kind: i.items[0].kind, selector: i.selectors[0].expr, fragile: i.selectors[0].fragile, count: i.items.length,
    type: i.items.length === 1 ? i.items[0].type : "",
  }));
}

/** "lid · face", "box · 3 edges", "lid · face, edge", "lid · drawing": what a note points at. */
export function describeAnchor(note: Note): string {
  const what = note.anchors.map((a) => (a.count > 1 ? `${a.count} ${a.kind}s` : a.kind)).join(", ");
  return [note.part, what || (note.strokes?.length ? "drawing" : "point")].filter(Boolean).join(" · ");
}
