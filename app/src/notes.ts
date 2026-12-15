// Notes for the agent (docs/12-agent-notes.md): numbered pins on the model with text and a short thread, which the
// agent reads (get_notes), answers and resolves. Kept in the page per design (IndexedDB), never in the code.
import * as THREE from "three";
import { icon } from "./icons";
import type { Kernel, Kind, SelectInfo } from "./kernel";
import { esc, message } from "./ui";
import type { Pick, PinMark, PointerTool, Viewer } from "./viewer";

export type Author = "user" | "agent";
/** What a note points at: a selector for a set of faces or edges, verified when the note was made. */
export type Anchor = { kind: Kind; selector: string; fragile: boolean; count: number; type: string };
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
};
type Saved = { next: number; notes: Note[] };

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

// --- The notes of the open design, their pins and the note card --------------------------------------------------

const ENTER_SAVES = "Enter saves · Shift+Enter a new line";
const STACK_PX = 26; // a badge's height and a gap: how far a pin's badge moves up over another at the same spot

export class Notes {
  private key: string | null = null;
  private data: Saved = { next: 1, notes: [] };
  private layer: HTMLElement;
  private card: { el: HTMLElement; n: number; close: () => void } | null = null;
  private picks = new Map<number, Pick[]>(); // each note's geometry in the shown model, found from its selectors
  private hoveredPin: number | null = null;
  private occlusion = 0;
  /** The Note tool: a click on the part places a pin there. */
  readonly tool: PointerTool;
  /** The notes changed (added, answered, resolved, read): the page refreshes what shows their counts. */
  onChange: () => void = () => {};

  constructor(private viewer: Viewer, private kernel: Kernel, view: HTMLElement, private say: (text: string) => void) {
    this.layer = Object.assign(document.createElement("div"), { id: "notes" });
    view.append(this.layer);
    viewer.onView(() => this.place());
    viewer.onScene(() => { this.picks.clear(); this.place(); });
    this.tool = {
      move: (ev) => this.viewer.hoverPick(this.viewer.pickModel(ev)),
      click: (ev) => { const p = this.viewer.pickModel(ev); if (p) void this.addAt(p); },
    };
  }

  // --- The open design --------------------------------------------------------------------------------------

  /** Show the notes of a design (its key, notesKey), or none. */
  async show(key: string | null) {
    if (key === this.key) return;
    this.closeCard();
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
  create(fields: Pick_<Note, "author" | "text" | "part" | "point" | "anchors">): Note {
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
    if (author === "agent") note.seen = false; else note.read = false;
    if (resolve) note.status = "resolved";
    this.changed();
    return note;
  }

  markRead(ns: number[]) {
    let any = false;
    for (const n of ns) { const x = this.get(n); if (x && !x.read) { x.read = true; any = true; } }
    if (any) this.changed();
  }

  /** Delete a note at once, with Undo in the message (docs/09, goal 10). */
  remove(n: number) {
    const i = this.data.notes.findIndex((x) => x.n === n);
    if (i < 0) return;
    const [note] = this.data.notes.splice(i, 1);
    const key = this.key;
    if (this.card?.n === n) this.closeCard();
    this.changed();
    message(`Deleted note ${n}`, { action: "Undo", run: () => {
      if (this.key !== key) return;
      this.data.notes.splice(Math.min(i, this.data.notes.length), 0, note);
      this.changed();
    } });
  }

  /** Where a note's point is shown now (its part may have moved), or null. */
  shownPoint(note: Note): THREE.Vector3 | null {
    if (!note.point) return null;
    const v = new THREE.Vector3(...note.point);
    const m = this.viewer.placement(note.part);
    return m ? v.applyMatrix4(m) : v;
  }

  /** The notes as pins for a rendered picture. */
  pinMarks(notes: Note[]): (PinMark & { n: number })[] {
    return notes.flatMap((x) => {
      const at = this.shownPoint(x);
      return at && !this.viewer.isHidden(x.part) ? [{ n: x.n, at, label: String(x.n), agent: x.author === "agent", resolved: x.status === "resolved" }] : [];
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

  // --- Making notes in the view ----------------------------------------------------------------------------

  get toolActive(): boolean { return this.viewer.tool === this.tool; }

  /** Start the Note tool (C): clicks on the part place pins. False when another tool has the pointer (a sketch). */
  startTool(): boolean {
    if (this.viewer.tool && this.viewer.tool !== this.tool) return false;
    this.viewer.tool = this.tool;
    this.viewer.canvas.parentElement?.classList.add("noting");
    this.say("Click the part to place a note · Esc or C to stop");
    this.onChange();
    return true;
  }

  stopTool() {
    if (this.viewer.tool === this.tool) this.viewer.tool = null;
    this.viewer.hoverPick(null);
    this.viewer.canvas.parentElement?.classList.remove("noting");
    this.onChange();
  }

  /** A pin at a picked point of a face or edge (the Note tool's click, Note here… in the context menu). */
  async addAt(pick: Pick, infos?: SelectInfo[]) {
    if (!this.key || pick.kind === "region") return;
    const part = this.viewer.partOf(pick);
    const point = new THREE.Vector3(...pick.point);
    const m = this.viewer.placement(part);
    if (m) point.applyMatrix4(m.clone().invert()); // stored as drawn, so the pin moves with its part
    let described = infos;
    if (!described) {
      try { described = [await this.kernel.select(pick.kind, [pick.index])]; } catch { described = []; }
    }
    const note = this.create({ author: "user", text: "", part, point: [point.x, point.y, point.z], anchors: anchorsOf(described) });
    this.openCard(note.n, true);
  }

  // --- Pins ------------------------------------------------------------------------------------------------

  private changed() {
    if (this.key) void store(this.key, this.data);
    this.render();
    this.onChange();
  }

  /** Draw the pins (their DOM), then place them. */
  private render() {
    const keep = this.card;
    if (this.hoveredPin !== null) this.hoverPin(null); // its pin is replaced: no pointerleave will come
    this.layer.querySelectorAll(".note-pin").forEach((p) => p.remove());
    for (const note of this.data.notes) {
      if (!note.point) continue;
      const pin = document.createElement("button");
      pin.className = `note-pin${note.author === "agent" ? " agent" : ""}${note.status === "resolved" ? " resolved" : ""}${note.seen ? "" : " unseen"}`;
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
    this.place();
  }

  /** Put the pins (and the open card) where their points are on the screen now. */
  private place() {
    const badges: { x: number; y: number }[] = []; // where badges are, so pins at one spot stack theirs up a column
    const pins = [...this.layer.querySelectorAll<HTMLElement>(".note-pin")].sort((a, b) => Number(a.dataset.n) - Number(b.dataset.n));
    for (const pin of pins) {
      const note = this.get(Number(pin.dataset.n));
      const at = note && this.shownPoint(note);
      const hidden = !at || this.viewer.isHidden(note.part);
      pin.hidden = hidden;
      if (hidden) continue;
      const p = this.viewer.toScreen(at!);
      pin.style.transform = `translate(${p.x}px, ${p.y}px)`;
      let level = 0;
      while (badges.some((b) => Math.abs(b.x - p.x) < 26 && Math.abs(b.y - (p.y - level * STACK_PX)) < 24)) level++;
      badges.push({ x: p.x, y: p.y - level * STACK_PX });
      pin.style.setProperty("--stack", String(level));
    }
    if (this.card) this.placeCard();
    // Which pins the model hides: raycasts, so not on every frame of an orbit; once the view has settled.
    clearTimeout(this.occlusion);
    this.occlusion = window.setTimeout(() => {
      for (const pin of this.layer.querySelectorAll<HTMLElement>(".note-pin")) {
        const note = this.get(Number(pin.dataset.n));
        const at = note && this.shownPoint(note);
        pin.classList.toggle("behind", !!at && this.viewer.occluded(at));
      }
    }, 120);
  }

  private async hoverPin(n: number | null) {
    this.hoveredPin = n;
    if (n === null) { this.viewer.markNote([]); return; }
    const note = this.get(n);
    if (!note) return;
    const picks = await this.geometry(note);
    if (this.hoveredPin === n) this.viewer.markNote(picks);
  }

  // --- The note card ---------------------------------------------------------------------------------------

  /** Open a note's card beside its pin; `fresh`: just placed, so Esc keeps the pin without text. */
  openCard(n: number, fresh = false) {
    const note = this.get(n);
    if (!note) return;
    this.closeCard();
    const el = document.createElement("div");
    el.className = "note-card";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", `Note ${n}`);
    const outside = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (!el.contains(t) && !t.closest?.(".note-pin")) this.closeCard();
    };
    let closed = false;
    const close = () => {
      closed = true;
      this.commitText(el, n);
      document.removeEventListener("pointerdown", outside, true);
      el.remove();
      if (this.card?.el === el) this.card = null;
    };
    // Not the click that opened it. Closed before this runs (Enter typed at once: input comes before timers), it must
    // not listen at all: a leftover listener would close every later card on its first press (as in ui.ts's menus).
    setTimeout(() => { if (!closed) document.addEventListener("pointerdown", outside, true); });
    this.card = { el, n, close };
    this.layer.append(el);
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
    const status = note.status === "resolved" ? "resolved" : mine && note.read ? "read by the agent" : mine ? "open" : "from the agent";
    el.classList.toggle("agent", !mine);
    el.innerHTML =
      `<div class="hd"><span class="badge">${note.n}</span><span class="what">${esc(describeAnchor(note))}</span>` +
      `<span class="st">${status}</span><button class="icon-btn close" title="Close (Esc)">${icon("x")}</button></div>` +
      (mine ? `<textarea class="text" rows="2" placeholder="What should the agent know? (optional)" title="${ENTER_SAVES}"></textarea>`
        : `<p class="text">${esc(note.text)}</p>`) +
      (note.thread.length ? `<ol class="thread">${note.thread.map((r) => `<li class="${r.author}"><b>${who(r.author)}</b> ${esc(r.text)}</li>`).join("")}</ol>` : "") +
      (!mine || note.thread.length ? `<textarea class="reply" rows="1" placeholder="Reply…" title="${ENTER_SAVES}"></textarea>` : "") +
      `<div class="ft"><button class="btn resolve">${note.status === "resolved" ? "Reopen" : "Resolve"}</button>` +
      `<button class="icon-btn delete" title="Delete the note">${icon("trash")}</button></div>`;
    const text = el.querySelector<HTMLTextAreaElement>("textarea.text");
    if (text) text.value = editing ?? note.text;
    const reply = el.querySelector<HTMLTextAreaElement>("textarea.reply");
    if (reply && replying) reply.value = replying;
    if (focused) el.querySelector<HTMLTextAreaElement>(`textarea.${focused.split(" ")[0]}`)?.focus();
    el.querySelector<HTMLButtonElement>(".close")!.onclick = () => this.closeCard();
    el.querySelector<HTMLButtonElement>(".resolve")!.onclick = () => {
      this.commitText(el, note.n);
      this.update(note.n, { status: note.status === "resolved" ? "open" : "resolved" });
      this.closeCard();
    };
    el.querySelector<HTMLButtonElement>(".delete")!.onclick = () => this.remove(note.n);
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
    if (t !== note.text) this.update(n, { text: t, read: false });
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

/** Anchors from described selections (kernel.select): one per kind, with its best selector. */
export function anchorsOf(infos: SelectInfo[]): Anchor[] {
  return infos.filter((i) => i.items.length && i.selectors.length).map((i) => ({
    kind: i.items[0].kind, selector: i.selectors[0].expr, fragile: i.selectors[0].fragile, count: i.items.length,
    type: i.items.length === 1 ? i.items[0].type : "",
  }));
}

/** "lid · face", "box · 3 edges", "lid · face, edge": what a note points at. */
export function describeAnchor(note: Note): string {
  const what = note.anchors.map((a) => (a.count > 1 ? `${a.count} ${a.kind}s` : a.kind)).join(", ");
  return [note.part, what || "point"].filter(Boolean).join(" · ");
}
