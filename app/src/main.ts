import "./style.css";
import { Agents, localAccess } from "./agent";
import { setupAgentDialog } from "./agent-dialog";
import { command, currentMode, mountToolbar, refresh as refreshCommands, register, run, setMode, tooltip, type Command } from "./commands";
import { Editor } from "./editor";
import { FeatureDialog } from "./feature-dialog";
import { FilesPanel, PY_NAME } from "./files";
import { SlideHandle, TurnHandle, type Handle } from "./handles";
import { History } from "./history";
import { icon } from "./icons";
import { PALETTE, partToken } from "./colors";
import { Kernel, type Assembly, type BuildResult, type ExportResult, type Feature, type ImportChoices, type ImportSource, type Kind, type Mate, type SelectInfo } from "./kernel";
import { canOpenFolders, canReopen, examples, forgetFolder, indexWorkspace, openFolder, projectFile, projectOf, recentFolders, rememberFolder, reopen,
  solidParts, STEP, type Recent, type ScannedFile, type Workspace, type WorkspaceIndex } from "./project";
import { RegionPicker } from "./regions";
import { renderSelection } from "./selection";
import { newPartSource, num } from "./sketch-code";
import { folderProblem } from "./browser";
import { VERSION } from "./version";
import { Sketcher, TOOLS } from "./sketcher";
import { onThemeChange, setTheme, themeChoice, type ThemeChoice } from "./theme";
import { focusedFeature, focusedPart, markCursor, renderParts, renderTimeline, type AddKind } from "./timeline";
import { Notes, notesKey } from "./notes";
import { makeTools } from "./tools";
import { ask, esc, inlineName, lastMessage, menu, message, mountMessages, popover, shortcutSheet, type MenuItem, type MenuSection } from "./ui";
import { ViewCube } from "./viewcube";
import { isIdentity, matrix4, rowMajor, Viewer, type Pick } from "./viewer";
import * as THREE from "three";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const POLL_MS = 1000;
const SAVE_DELAY_MS = 500;

setTheme();
mountMessages($("messages"));
const kernel = new Kernel();
const viewer = new Viewer($("view"));
new ViewCube($("viewcube"), viewer);
const notes = new Notes(viewer, kernel, $("view"), $("notes-panel"), (text) => say(text)); // notes for the agent (docs/12)
notes.onChange = () => refreshCommands(); // the Note tool's active state in the toolbar
const editor = new Editor($("editor"));
const history = new History();

const state = {
  workspace: null as Workspace | null,
  files: [] as ScannedFile[], // the workspace's last scan
  index: { projects: [], loose: [] } as WorkspaceIndex,
  watched: new Map<string, number>(), // the open project's other .py files: their last-modified times
  path: null as string | null,
  upto: null as number | null,
  modified: 0, // last-modified time of the open file as we last saw or wrote it
  saved: "", // the open file's text as last saved (typing is recorded in the history from here)
  result: null as BuildResult | null,
  fitNext: true,
  // The current selection, as the best selector per kind: re-resolved after every rebuild.
  selection: [] as SelectInfo[],
  failed: new Set<string>(), // parts whose last build this session failed
  agent: new Map<string, Set<string>>(), // per file: the text of the features the agent changed, until you change the file
  active: null as number | null, // the feature being edited (dialog or sketch)
  editing: null as number | null, // the same for one in the saved file: the parts show where they were when it was made (docs/08)
  cursorFeature: null as number | null, // the feature the cursor in the code is in
  cursorLine: null as number | null, // the line it is on, while the code has the focus
  timelineStale: false, // a build came in while a row's name was being typed: redraw the timeline after it
  hidden: new Map<string, Set<string>>(), // per file: the parts hidden in the view (view state for this session, not code)
};
const hiddenParts = () => (state.path ? state.hidden.get(state.path) : undefined) ?? new Set<string>();

/** A hint, a result or an error: CAAD's own message at the bottom of the view (no popups). */
const say = (text: string, error = false) => message(text, { error });

// --- Status ---------------------------------------------------------------------------------------------------

kernel.onStatus = (text) => { $("overlay").textContent = text; $("overlay").hidden = false; };
kernel.onReady = (s) => {
  $("overlay").hidden = true;
  $("status").title = `CAD kernel ready in ${s.toFixed(0)} s`;
  // No rebuild here: opening a part always builds it, and a build sent before the kernel is ready waits in the
  // worker and runs once it is. Rebuilding here built the part twice at start-up (#3).
};

const fmt = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: n < 10 ? 2 : n < 100 ? 1 : 0 });

/** The status line: the file, whether it built, its volume and size; the timings in its tooltip. */
function statusLine(r: BuildResult | null, ms?: number) {
  const el = $("status");
  if (!state.path) { el.innerHTML = ""; el.dataset.state = ""; return; }
  const file = esc(state.path.split("/").pop()!);
  if (!r) { el.innerHTML = `<b>${file}</b>`; el.dataset.state = ""; return; }
  const bb = r.summary?.bbox;
  const size = bb ? `${fmt(bb[3] - bb[0])} × ${fmt(bb[4] - bb[1])} × ${fmt(bb[5] - bb[2])} mm` : "";
  const parts = [`<span><b>${file}</b> · ${r.ok ? "built" : '<span class="bad">failed</span>'}</span>`];
  if (r.summary?.volume) parts.push(`<span>${fmt(r.summary.volume)} mm³</span>`);
  if (size) parts.push(`<span>${size}</span>`);
  if (r.upto != null && r.upto < (r.timeline?.features.length ?? 0) - 1) parts.push(`<span>rolled back to feature ${r.upto + 1}</span>`);
  el.innerHTML = parts.join("");
  el.dataset.state = r.ok ? "built" : "failed";
  el.title = `${r.ok ? "Built" : "Failed"}${ms !== undefined ? ` in ${ms} ms` : ""} (Python ${r.times.build} s, mesh ${r.times.mesh} s)`;
}

// --- Building ---------------------------------------------------------------------------------------------------

let treeParts: string | null = ""; // the open design's parts as the Files tree last showed them
/** The open design's parts as listed (docs/08): those with a feature that makes a solid, from its last build, else its text. */
const openParts = () => state.result?.timeline ? state.result.timeline.parts.filter((p) => p.name && p.solid).map((p) => p.name!) : solidParts(editor.text);

async function rebuild(): Promise<BuildResult | null> {
  if (!state.path) return null;
  if (!state.path.endsWith(".py")) { showNotPart(); return null; }
  const t = performance.now();
  let r: BuildResult | null;
  try { r = await kernel.build(editor.text, state.path, state.upto, state.editing); }
  catch (e) { say("Kernel error: " + (e as Error).message, true); return null; }
  if (!r) return null; // replaced by a newer build
  state.result = r;
  viewer.setMesh(r.mesh, state.fitNext && !!r.mesh, false, r.assembly?.placements);
  void notes.show(state.workspace ? notesKey(state.workspace.name, state.path) : null);
  viewer.setPartColors(r.colors);
  viewer.setSketches(r.sketches, state.fitNext && !r.mesh); // a part with only sketches: frame those
  viewer.setPlanes(r.planes);
  if (r.mesh || r.sketches.length) state.fitNext = false;
  restoreSelection(r.gen);
  // Notes check their geometry against the whole model, built without errors (not a rollback or an edit's preview).
  if (r.ok && state.upto === null && state.editing === null && !featureDialog.open && !sketcher.active) void notes.recheck(r.gen);
  const wasFailed = state.failed.has(state.path);
  if (r.ok) state.failed.delete(state.path); else if (r.timeline?.part) state.failed.add(state.path);
  const parts = openParts().join(" ");
  if (wasFailed !== state.failed.has(state.path) || parts !== treeParts) files.render(); // the tree shows the design's parts
  treeParts = parts;
  showTimeline();
  showParams(r);
  editor.markError(r.error?.line ?? null);
  const err = $("error");
  err.hidden = !r.error;
  err.textContent = r.error ? `Line ${r.error.line ?? "?"}: ${r.error.message}` : "";
  statusLine(r, Math.round(performance.now() - t));
  refreshCommands();
  updateHandle();
  return r;
}

/** A file that isn't Python (pyproject.toml): its text in the code pane, nothing to build. */
function showNotPart() {
  state.result = null;
  void notes.show(null);
  viewer.setMesh(null, false);
  viewer.setSketches([], false);
  viewer.setPlanes([]);
  $("timeline").innerHTML = `<li class="timeline-empty">${esc(state.path!.split("/").pop()!)} isn't a part: edit it in the code.</li>`;
  $("params").replaceChildren();
  editor.markError(null);
  $("error").hidden = true;
  const el = $("status");
  el.innerHTML = `<span><b>${esc(state.path!.split("/").pop()!)}</b> · project file</span>`;
  el.dataset.state = "built";
  refreshCommands();
}

function featureText(src: string, f: Feature): string {
  return src.split("\n").slice(f.line - 1, f.end).filter((l) => l.trim()).join("\n");
}

/** The timeline, with the agent's marks and the feature being edited. */
function showTimeline() {
  // Not while a row's name is being typed: redrawing would take the field away. Renaming redraws when it ends.
  if ($("timeline").querySelector("li.editing") || $("part-list").querySelector("li.editing")) { state.timelineStale = true; return; }
  state.timelineStale = false;
  const r = state.result;
  viewer.setHiddenParts(hiddenParts());
  renderParts($("part-list"), r, hiddenParts(), {
    hover: (p) => viewer.hoverPart(p),
    toggle: (p) => togglePart(p),
    rename: (p) => renamePart(p),
    menu: (p, at) => partMenu(p, at),
    color: (p, swatch) => colorPicker(p, swatch),
  });
  const feats = r?.timeline?.features ?? [];
  const marked = state.path ? state.agent.get(state.path) : undefined;
  const agent = new Set(marked ? feats.filter((f) => marked.has(featureText(editor.text, f))).map((f) => f.index) : []);
  editor.markAgent(feats.filter((f) => agent.has(f.index)).map((f) => [f.line, f.end]));
  renderTimeline($("timeline"), r, {
    rollback: (upto) => { if (!featureDialog.open && !sketcher.active) { state.upto = upto; rebuild(); } },
    hover: (f) => { // the code and the view: the faces it made, or a mate's two parts
      editor.markFeature(f ? [f.line, f.end] : null, !!f);
      viewer.hoverFeature(f ? f.index : null, f?.kind === "mate" && f.mate ? [f.mate.a, f.mate.b].filter((p): p is string => !!p) : []);
    },
    edit: (f) => editFeature(f),
    remove: (f) => removeFeature(f),
    menu: (f, at) => timelineMenu(f, at),
  }, { agent, active: state.active, cursor: (state.cursorFeature = featureAtLine(state.cursorLine)) }); // lines move as the code changes
}

/** The part's parameters at the foot of the timeline: edit a value, and that line of the code changes. */
function showParams(r: BuildResult) {
  const el = $("params");
  const own = r.params ?? [], shared = r.shared ?? [];
  if (!own.length && !shared.length) { el.replaceChildren(); return; }
  if (el.contains(document.activeElement)) return; // don't replace the field being typed in
  const self = state.path ? inProject(state.path) : "";
  const id = (name: string, module?: string) => `param-${module ? `${module.replace(/\W/g, "_")}-` : ""}${name}`; // own: param-<name>
  // A value is a field to type in; a derived one (its expression uses other parameters) shows its formula: changing
  // the parameters it comes from changes it (#34). A click on the formula shows its line in the code.
  const row = (p: { name: string; expr: string; value: number; line: number; derived?: boolean }, where: string, attrs: string, module?: string) => p.derived
    ? `<div class="param derived" title="${esc(p.name)} = ${esc(p.expr)}: follows from other parameters (${where}line ${p.line})"><label>${esc(p.name)}</label>` +
      `<button class="formula" data-line="${p.line}" ${attrs}>${esc(p.expr)}</button><span class="val">= ${fmt(p.value)}</span></div>`
    : `<div class="param" title="${esc(p.name)} = ${esc(p.expr)} (${where}line ${p.line})"><label for="${esc(id(p.name, module))}">${esc(p.name)}</label>` +
      `<input id="${esc(id(p.name, module))}" data-param="${esc(p.name)}" ${attrs} value="${esc(p.expr)}" spellcheck="false">` +
      `${String(p.value) !== p.expr.trim() ? `<span class="val">= ${fmt(p.value)}</span>` : ""}</div>`;
  el.innerHTML = (own.length ? `<div class="section-label">Parameters</div>` + own.map((p) => row(p, "", "")).join("") : "") +
    shared.map((m) => {
      const others = [...new Set(m.params.flatMap((p) => p.used_by))].filter((u) => u !== self).map((u) => designName(u));
      return `<div class="section-label" title="Shared parameters: set in ${esc(m.path)}, changing one changes every design that uses it">From ${esc(m.path)}` +
        `${others.length ? ` <span class="used">· also in ${esc(others.join(", "))}</span>` : ""}</div>` +
        m.params.map((p) => row(p, `${m.path}, `, `data-module="${esc(m.path)}"`, m.path)).join("");
    }).join("");
  for (const btn of el.querySelectorAll<HTMLButtonElement>("button.formula")) {
    btn.onclick = () => { if (!btn.dataset.module) { showCode(true); editor.markFeature([Number(btn.dataset.line), Number(btn.dataset.line)], true); } };
    if (btn.dataset.module) btn.disabled = true; // a shared formula: edit it in its module
  }
  for (const input of el.querySelectorAll<HTMLInputElement>("input[data-param]")) {
    const before = input.value;
    const commit = async () => {
      const expr = input.value.trim();
      if (!expr || expr === before || !state.path) return;
      const name = input.dataset.param!, module = input.dataset.module;
      try {
        if (module) await setSharedParam(module, name, expr);
        else await applyCode(state.path, await kernel.patchParam(editor.text, name, expr), `${name} = ${expr}`);
        input.classList.remove("bad");
      } catch (e) { input.classList.add("bad"); say((e as Error).message.replace(/^\w*Error: /, ""), true); }
    };
    input.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); input.blur(); } else if (e.key === "Escape") { input.value = before; input.blur(); } };
    input.onchange = commit;
  }
}

/**
 * Set a shared parameter in its module (`params.py`: the module's file in the open design's project, #34): only that
 * expression changes, the module's own history records it, the project's files go to the kernel and the design
 * rebuilds. Every design that imports it changes too; the message says which, with Undo.
 */
async function setSharedParam(module: string, name: string, expr: string) {
  const ws = state.workspace, open = state.path;
  if (!ws || !open) return;
  const root = projectOf(state.index, open)?.root;
  const path = root ? `${root}/${module}` : module;
  const before = await ws.read(path);
  const after = await kernel.patchParam(before, name, expr);
  history.record(path, before, after, `${name} = ${expr}`);
  await ws.write(path, after);
  await syncProject(open);
  const r = await rebuild();
  const users = (r?.shared ?? []).find((m) => m.path === module)?.params.find((p) => p.name === name)?.used_by ?? [];
  const others = users.filter((u) => u !== inProject(open)).map((u) => designName(u));
  message(`${name} = ${expr} in ${module}${others.length ? ` · also changes ${others.join(", ")}` : ""}`, { action: "Undo", run: async () => {
    await ws.write(path, before);
    history.record(path, after, before, `Undo ${name} = ${expr}`);
    if (state.path) { await syncProject(state.path); await rebuild(); }
  } });
}

// --- Selection ---------------------------------------------------------------------------------------------------

async function describeSelection(picks: { kind: Kind | "region"; index: number }[]) {
  const gen = state.result?.gen;
  const infos: SelectInfo[] = []; // faces and edges, from the kernel; sketch regions come from the view
  let measures: Awaited<ReturnType<Kernel["measure"]>> | undefined;
  try {
    for (const kind of ["face", "edge"] as Kind[]) {
      const idx = picks.filter((p) => p.kind === kind).map((p) => p.index);
      if (idx.length) infos.push(await kernel.select(kind, idx));
    }
    const parts = picks.filter((p): p is { kind: Kind; index: number } => p.kind !== "region");
    measures = parts.length > 1 ? await kernel.measure(parts) : undefined;
  } catch (e) { // e.g. a preview build replaced the model between the calls: a newer selection follows
    if (gen === state.result?.gen) console.warn("Describing the selection failed:", e);
    return;
  }
  if (gen !== state.result?.gen || infos.some((i) => i.gen !== gen) || (measures && measures.gen !== gen)) return; // the model changed meanwhile
  state.selection = infos;
  renderSelection($("selection"), infos, viewer.selectedRegions, measures, (state.result?.timeline?.parts?.length ?? 0) > 1);
  refreshCommands();
  updateHandle();
}

function clearSelection() {
  viewer.setSelection([]);
  state.selection = [];
  renderSelection($("selection"), []);
  refreshCommands();
  updateHandle();
}

viewer.onSelect = (picks: Pick[]) => {
  $("agent-note").hidden = true; // a click replaces the agent's highlight
  if (!picks.length) { clearSelection(); return; }
  describeSelection(picks);
};

/** After a rebuild, find the selected geometry again through its selectors. */
async function restoreSelection(gen: number) {
  const keep = state.selection.filter((i) => i.selectors.length);
  if (!keep.length) { state.selection = []; renderSelection($("selection"), [], viewer.selectedRegions); return; } // regions stay (the view finds them again)
  const picks: { kind: Kind; index: number }[] = [];
  for (const info of keep) {
    const kind = info.items[0].kind;
    const r = await kernel.resolve(kind, info.selectors[0].expr);
    if (r.gen !== gen) return; // another rebuild already happened
    picks.push(...r.value.map((index) => ({ kind, index })));
  }
  viewer.setSelection(picks, true);
  if (picks.length) describeSelection(picks);
  else { state.selection = []; renderSelection($("selection"), [], viewer.selectedRegions); }
}

/** Best selector for the selection, when everything selected is of this kind. */
function selected(kind: Kind): string | null {
  const [info, ...more] = state.selection;
  return info && !more.length && info.items[0]?.kind === kind ? info.selectors[0]?.expr ?? null : null;
}
const selectedFlatFace = () => {
  const items = state.selection.flatMap((i) => i.items);
  return items.length === 1 && items[0].kind === "face" && items[0].type === "PLANE" ? state.selection[0].selectors[0]?.expr ?? null : null;
};
/** The selector of the one selected edge or face (a side of a mate). */
const selectedOne = () => {
  const items = state.selection.flatMap((i) => i.items);
  return items.length === 1 ? state.selection[0].selectors[0]?.expr ?? null : null;
};

// --- Workspace and projects (docs/07-project-structure.md) ---------------------------------------------------------

/** Open a workspace: the remembered choice for the next start-up, its first design opened. */
async function setWorkspace(ws: Workspace, handle?: FileSystemDirectoryHandle) {
  state.workspace = ws;
  state.path = null;
  history.clear();
  state.agent.clear();
  state.failed.clear();
  document.body.classList.remove("no-workspace");
  $("start").hidden = true;
  try { localStorage.setItem("caad.last", ws.writable ? "folder" : "examples"); } catch { /* private window */ }
  await refreshBrowser();
  if (handle) rememberFolder(handle, state.index.projects.length);
  renderWorkspaceBox();
  const first = state.index.projects.flatMap((p) => p.files).find((f) => f.kind === "design") ?? state.index.loose[0];
  if (first) await openPart(first.path);
  else { crumb(); statusLine(null); showTimeline(); setTab("files"); }
}

function renderWorkspaceBox() {
  const ws = state.workspace;
  const n = state.index.projects.length;
  $("workspace").innerHTML = ws ? `${icon(ws.writable ? "folder" : "lock")}<span class="ws-text"><b>${esc(ws.name)}</b><small>${ws.writable ? "workspace" : "bundled"} · ${n} project${n === 1 ? "" : "s"}</small></span>${icon("swap", "sw")}` : "";
  $("files-foot").innerHTML = ws ? (ws.writable ? `${icon("check")}Saved to disk as you work` : `${icon("lock")}Examples: edits stay in this page`) : "";
}

/** Scan the workspace: its projects and their files by kind. */
async function refreshBrowser() {
  const ws = state.workspace;
  state.files = ws ? await ws.scan() : [];
  state.index = indexWorkspace(state.files, ws?.name ?? "");
  files.render();
  renderWorkspaceBox();
}

/** The project and part in the top bar. */
function crumb() {
  const ws = state.workspace, path = state.path;
  const project = path ? projectOf(state.index, path) : undefined;
  $("crumb").innerHTML = ws ? `${icon("folder")}<b>${esc(project?.name ?? ws.name)}</b>${path ? `<span>/</span><span>${esc(path.split("/").pop()!)}</span>` : ""}${icon("down")}`
    : `${icon("folder")}<span>No folder open</span>`;
}

const files = new FilesPanel($("parts"), {
  workspace: () => state.workspace,
  index: () => state.index,
  paths: () => state.files.map((f) => f.path),
  path: () => state.path,
  failed: () => state.failed,
  agentChanged: () => new Set([...state.agent].filter(([, v]) => v.size).map(([k]) => k)),
  open: (path) => { if (path !== state.path) openPart(path); },
  download: (path) => download(path),
  create: async (path, text) => { await applyCode(path, text, "New file"); },
  refresh: () => refreshBrowser(),
  moved: (from, to) => onMoved(from, to),
  newProject: () => newProjectDialog(),
  makeProject: (folder) => makeProject(folder),
  async recents() {
    const list = await recentFolders();
    return Promise.all(list.map(async (r) => ({ ...r, ready: await canReopen(r.handle) })));
  },
  switchTo: (c) => switchWorkspace(c),
  forget: (name) => forgetFolder(name),
  exportPart: async (path, format, part) => { if (path !== state.path) await openPart(path); runExport(format, part); },
  newDesignSource: newPartSource,
  // The open design's parts come from its build; until that's there (just opened: the editor may still hold the
  // file before), the parts its text had when the workspace was scanned.
  parts: (path, scanned) => path === state.path && state.result?.timeline ? openParts() : scanned,
  colors: (path, scanned) => path === state.path && state.result?.timeline ? state.result.colors : scanned,
  async renamePart(path, part, row) {
    if (path !== state.path) await openPart(path);
    const li = row();
    if (li) renamePart(part, li);
  },
  insertTarget: (path) => insertTarget(path),
  insert: (path, part) => insertFrom(path, part),
  importStep: (root) => importStep(root),
  hoverPart: (path, part) => viewer.hoverPart(path === state.path ? part : null),
});

/** A file or folder was renamed (`to`) or deleted (null): the open file, its history and its marks follow it. */
async function onMoved(from: string, to: string | null) {
  history.move(from, to);
  if (to && state.workspace) await notes.move(state.workspace.name, from, to);
  const follow = (p: string) => p === from ? to : p.startsWith(from + "/") ? (to ? to + p.slice(from.length) : null) : p;
  for (const set of [state.failed]) for (const p of [...set]) { const q = follow(p); set.delete(p); if (q) set.add(q); }
  for (const [p, v] of [...state.agent]) { const q = follow(p); state.agent.delete(p); if (q) state.agent.set(q, v); }
  if (state.path && follow(state.path) !== state.path) {
    const q = follow(state.path);
    if (q) { state.path = q; crumb(); $("file-name").textContent = q; await refreshBrowser(); await syncProject(q); rebuild(); } // its module name changed
    else { state.path = null; await refreshBrowser(); const next = state.index.projects.flatMap((p) => p.files).find((f) => f.kind === "design"); if (next) await openPart(next.path); else closePart(); }
  }
}

function closePart() {
  state.path = null;
  void notes.show(null);
  state.result = null;
  editor.setText("");
  viewer.setMesh(null, false);
  viewer.setSketches([], false);
  viewer.setPlanes([]);
  crumb();
  statusLine(null);
  showTimeline();
  $("params").replaceChildren();
  files.render();
  refreshCommands();
}

async function switchWorkspace(c: { recent?: Recent; examples?: true; pick?: true }) {
  try {
    if (c.examples) await setWorkspace(examples());
    else if (c.recent) {
      const ws = await reopen(c.recent.handle);
      if (ws) await setWorkspace(ws, c.recent.handle);
      else say(`The browser didn't allow CAAD to use ${c.recent.name}.`, true);
    } else if (c.pick) {
      const problem = folderProblem();
      if (problem) { say(problem, true); return; }
      const { workspace, handle } = await openFolder();
      await setWorkspace(workspace, handle);
    }
  } catch (e) { if ((e as Error).name !== "AbortError") say(String((e as Error).message ?? e), true); }
}

/** The open part's project's .py files go into the kernel, so parts can import shared code and other designs, and its imports/ STEP files (docs/08, Import). */
async function syncProject(path: string) {
  const ws = state.workspace;
  const project = projectOf(state.index, path);
  const files: Record<string, string | Uint8Array> = {};
  state.watched = new Map();
  if (ws && project) {
    for (const f of state.files) {
      if (project.root && !f.path.startsWith(project.root + "/")) continue;
      const rel = project.root ? f.path.slice(project.root.length + 1) : f.path;
      const step = STEP.test(f.path) && rel.startsWith("imports/");
      if (!f.path.endsWith(".py") && !step) continue;
      try {
        files[rel] = step ? new Uint8Array(await (await ws.blob(f.path)).arrayBuffer()) : await ws.read(f.path);
        if (f.path !== path) state.watched.set(f.path, await ws.modified(f.path));
      } catch { /* removed since the scan */ }
    }
  }
  await kernel.setProject(files);
}

/**
 * Export the open design (all its features) as STEP or STL into its project's exports/ (docs/08, Export), where the
 * Files tree lists it: a part alone into exports/<design>/<part>.<format>; the whole design as one assembly STEP,
 * exports/<design>.step, or one STL per part in exports/<design>/. A design in no project exports next to it.
 */
async function exportPart(format: "step" | "stl", part?: string): Promise<{ paths: string[]; bytes: number; summary: ExportResult["summary"]; skipped: string[] }> {
  const ws = state.workspace, path = state.path;
  if (!ws || !path) throw new Error("No design is open.");
  if (!(await kernel.whenReady(100_000))) throw new Error("The CAD kernel is still loading.");
  const r = await kernel.exportPart(editor.text, path, format, part);
  const design = path.split("/").pop()!.replace(/\.py$/, "");
  const project = projectOf(state.index, path);
  const root = project ? project.root : path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  const base = `${root ? `${root}/` : ""}exports/`;
  const paths: string[] = [];
  for (const f of r.files) {
    const out = !part && format === "step" ? `${base}${design}.step` : `${base}${design}/${f.part ?? design}.${format}`;
    await ws.writeBytes(out, f.data);
    paths.push(out);
  }
  await refreshBrowser();
  return { paths, bytes: r.files.reduce((n, f) => n + f.data.length, 0), summary: r.summary, skipped: r.skipped };
}

/** "Exported …": where the files went, and the parts left out. */
function exportMessage(r: { paths: string[]; bytes: number; skipped: string[] }, format: "step" | "stl") {
  const kb = `${Math.ceil(r.bytes / 1000)} kB`;
  const dir = r.paths[0].slice(0, r.paths[0].lastIndexOf("/") + 1);
  const what = r.paths.length === 1 ? `${r.paths[0]} (${kb})`
    : `${r.paths.length} ${format.toUpperCase()} files into ${dir}: ${r.paths.map((p) => p.slice(dir.length)).join(", ")} (${kb})`;
  const left = r.skipped.length ? ` · ${r.skipped.join(", ")} ${r.skipped.length === 1 ? "has" : "have"} no solid, not exported` : "";
  const here = state.workspace?.writable ? "" : " · the examples keep it in this page: click it under Exports to download";
  return `Exported ${what}${left}${here}`;
}

async function runExport(format: "step" | "stl", part?: string) {
  say(`Exporting ${part ? `${part} as ` : ""}${format.toUpperCase()}…`);
  try { message(exportMessage(await exportPart(format, part), format)); }
  catch (e) { say((e as Error).message.replace(/^\w*Error: /, ""), true); }
}

function saveAs(blob: Blob, name: string) {
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

async function download(path: string) {
  if (state.workspace) saveAs(await state.workspace.blob(path), path.split("/").pop()!);
}

async function openPart(path: string, rollback: number | null = null): Promise<BuildResult | null> {
  if (!state.workspace) return null;
  if (sketcher.active) sketcher.cancel();
  if (featureDialog.open) featureDialog.cancel();
  if (notes.toolActive) notes.stopTool();
  flushTyping();
  state.path = path;
  state.upto = rollback;
  state.fitNext = true;
  state.selection = [];
  state.result = null;
  renderSelection($("selection"), []);
  files.render();
  treeParts = null; // the tree shows the scanned parts now: the first build redraws it with the built ones
  crumb();
  $("file-name").textContent = path;
  const text = await state.workspace.read(path);
  editor.setText(text);
  state.saved = text;
  state.modified = await state.workspace.modified(path);
  if (!path.endsWith(".py")) { showCode(true); showNotPart(); return null; }
  statusLine(null);
  await syncProject(path);
  return rebuild();
}

/**
 * New source for a file (from a dialog, the sketch editor, the agent, a new part): save it, record it in the history
 * (`label` names the change for Undo), show it and rebuild. The agent's changes are marked in the timeline.
 */
async function applyCode(path: string, code: string, label = "Edit", agent = false, uptoBefore: number | null = state.upto): Promise<BuildResult | null> {
  if (!state.workspace) return null;
  const isNew = !state.files.some((f) => f.path === path);
  const before = path === state.path ? editor.text : isNew ? null : await state.workspace.read(path).catch(() => null);
  if (before !== null) history.record(path, before, code, label, path === state.path ? uptoBefore : undefined);
  // The agent's marks: the features whose text this change made. Your own change of the file clears them.
  if (agent && before !== null) {
    const old = new Set(analyzeTexts(before));
    const fresh = analyzeTexts(code).filter((t) => !old.has(t));
    state.agent.set(path, new Set([...(state.agent.get(path) ?? []), ...fresh]));
  } else if (agent) state.agent.set(path, new Set(analyzeTexts(code)));
  else state.agent.delete(path);
  await state.workspace.write(path, code);
  if (isNew) await refreshBrowser();
  else if (agent) files.render();
  if (path !== state.path) return openPart(path);
  clearTimeout(saveTimer); // this version replaces any unsaved typing
  saveTimer = 0;
  editor.setText(code);
  state.saved = code;
  state.modified = await state.workspace.modified(path);
  refreshUndo();
  return rebuild();
}

/** Feature statements' texts, roughly (top-level statements of the part's block): to see what the agent changed. */
function analyzeTexts(src: string): string[] {
  const lines = src.split("\n");
  const start = lines.findIndex((l) => /^with\s+BuildPart\s*\(/.test(l));
  if (start < 0) return [];
  const out: string[] = [];
  let cur: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (/^\S/.test(l)) break;
    if (/^ {4}\S/.test(l) && cur.length && !/^\s*[)\]}]/.test(l)) { out.push(cur.join("\n")); cur = []; }
    if (l.trim()) cur.push(l);
  }
  if (cur.length) out.push(cur.join("\n"));
  return out;
}

/** New project: a docked dialog with the name, the first design and what it will write. */
function newProjectDialog() {
  const ws = state.workspace;
  if (!ws) return;
  if (state.index.projects.some((p) => p.root === "")) { say("This folder is itself a project: open its parent folder to add projects next to it.", true); return; }
  const el = $("project-panel");
  const taken = new Set(state.files.map((f) => f.path.split("/")[0]));
  let name = "my-project";
  for (let i = 2; taken.has(name); i++) name = `my-project-${i}`;
  el.innerHTML = `<header class="dlg-head">${icon("folder")}<b>New project</b><span class="sub">in ${esc(ws.name)}/</span></header>
    <label class="field-label" for="np-name">Name</label><div class="dlg-body"><input type="text" id="np-name" spellcheck="false" value="${esc(name)}"></div>
    <div class="field-msg" id="np-name-msg"></div>
    <label class="field-label" for="np-part">First design</label><div class="dlg-body"><input type="text" id="np-part" spellcheck="false" value="design"></div>
    <div class="field-msg" id="np-part-msg"></div>
    <label class="check-row"><input type="checkbox" id="np-params" checked>Shared parameters (params.py)</label>
    <span class="field-label">Creates</span><div class="preview-tree" id="np-preview"></div>
    <p class="dlg-body muted">A project is a folder with a pyproject.toml; its designs can import params.py.</p>
    <div class="spacer"></div>
    <footer class="dlg-foot"><button class="btn cancel">Cancel <kbd>Esc</kbd></button><button class="btn primary">Create <kbd>↵</kbd></button></footer>`;
  el.hidden = false;
  setTab("files");
  const [nameIn, partIn, params] = [$<HTMLInputElement>("np-name"), $<HTMLInputElement>("np-part"), $<HTMLInputElement>("np-params")];
  const check = () => {
    const n = nameIn.value.trim(), p = partIn.value.trim();
    const nm = !n ? "Type a name." : !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(n) ? "Letters, digits, - and _." : taken.has(n) ? `${n}/ already exists.` : null;
    const pm = !p ? "Type a name." : !/^[A-Za-z_][A-Za-z0-9_]*$/.test(p) ? "A Python name: letters, digits and _ (no -, not starting with a digit)." : null;
    $("np-name-msg").textContent = nm ?? "";
    $("np-name-msg").className = `field-msg${nm ? " bad" : ""}`;
    $("np-part-msg").textContent = pm ?? "";
    $("np-part-msg").className = `field-msg${pm ? " bad" : ""}`;
    $("np-preview").innerHTML = `<b>${esc(n || "…")}/</b>\n ├ <span class="new">pyproject.toml</span>${params.checked ? '\n ├ <span class="new">params.py</span>' : ""}\n └ designs/\n    └ <span class="new">${esc(p || "…")}.py</span>`;
    el.querySelector<HTMLButtonElement>(".primary")!.disabled = !!(nm || pm);
    return !(nm || pm);
  };
  const close = () => { el.hidden = true; el.replaceChildren(); };
  const create = async () => {
    if (!check()) return;
    const n = nameIn.value.trim(), p = partIn.value.trim();
    close();
    await ws.write(`${n}/pyproject.toml`, projectFile(n));
    if (params.checked) await ws.write(`${n}/params.py`, `"""Parameters shared by the designs of ${n}: \`from params import *\` in a design."""\n`);
    await ws.write(`${n}/designs/${p}.py`, newPartSource(p));
    await refreshBrowser();
    await openPart(`${n}/designs/${p}.py`);
    message(`Created project ${n}: press S to sketch`, { action: "Undo", run: async () => { await ws.remove(n); await onMoved(n, null); await refreshBrowser(); } });
  };
  nameIn.oninput = partIn.oninput = params.onchange = check;
  el.onkeydown = (e) => { if (e.key === "Escape") close(); else if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") { e.preventDefault(); create(); } };
  el.querySelector<HTMLButtonElement>(".cancel")!.onclick = close;
  el.querySelector<HTMLButtonElement>(".primary")!.onclick = create;
  check();
  nameIn.focus();
  nameIn.select();
}

/** Make a folder of loose build123d files a project: only adds the project file (or its [tool.caad] table). */
async function makeProject(folder: string) {
  const ws = state.workspace;
  if (!ws) return;
  const path = folder ? `${folder}/pyproject.toml` : "pyproject.toml";
  const existing = state.files.find((f) => f.path === path);
  const name = (folder.split("/").pop() || ws.name).replace(/[^A-Za-z0-9_-]/g, "-");
  await ws.write(path, existing ? `${(existing.text ?? "").trimEnd()}\n\n[tool.caad]\nformat = 1\n` : projectFile(name));
  await refreshBrowser();
  say(`${folder || ws.name} is a CAAD project now (${path}).`);
}

// --- Editing features (docs/05-feature-model.md) ---------------------------------------------------------------------

// Where the rollback bar goes when the dialog closes (a new feature moves it one down).
let editReturn: { ok: number | null; cancel: number | null } = { ok: null, cancel: null };

const featureDialog = new FeatureDialog($("feature-panel"), {
  kernel,
  source: () => editor.text,
  async preview(src, upto) {
    if (!featureDialog.open) return null; // never replace the rebuild of the saved code
    const r = await kernel.build(src, state.path!, upto, upto); // the parts as they were when it was made (docs/08)
    if (!r || !featureDialog.open) return null; // replaced by a newer build, or the dialog closed meanwhile
    state.result = { ...r, preview: true }; // what the view shows, so picking edges for the dialog works
    viewer.setMesh(r.mesh, false, true, r.assembly?.placements);
    viewer.setPartColors(r.colors);
    viewer.setSketches(r.sketches, false);
    viewer.setPlanes(r.planes);
    updateHandle(); // a mate's
    statusLine(r);
    $("status").insertAdjacentHTML("afterbegin", "<span>Previewing</span>");
    return r.error?.message ?? null;
  },
  async apply(src, kind, removed) {
    endEditing();
    const ok = editReturn.ok, path = state.path;
    const upto = ok === null ? null : ok - removed.filter((i) => i <= ok).length;
    // A part dragged into place before it was mated: its place() row does nothing any more (docs/08).
    const tidy = kind === "mate" ? await kernel.dropUnusedPlaces(src).catch(() => null) : null;
    const gone = tidy?.removed ?? [];
    state.upto = upto === null ? null : upto - gone.filter((r) => r.index <= upto).length;
    if (path) await applyCode(path, tidy?.src ?? src, editLabel);
    if (gone.length) message(`${editLabel}; removed the place() row of ${gone.map((r) => r.part).join(", ")}: the mate says where it is now`, { action: "Undo", run: () => undo() });
  },
  cancel() {
    endEditing();
    state.upto = editReturn.cancel;
    rebuild();
  },
  selection: (kind) => (kind === "any" ? selectedOne() : selected(kind)),
  regions(r, toggle) {
    if (regionPicker) { regionPicker.dispose(); if (viewer.tool === regionPicker) viewer.tool = null; }
    regionPicker = r ? new RegionPicker(viewer, r.regions, toggle, viewer.placement(state.result?.timeline?.features.find((f) => f.kind === "sketch" && f.name === r.name)?.on)) : null;
    if (regionPicker) viewer.tool = regionPicker;
  },
});
let regionPicker: RegionPicker | null = null;
let editLabel = "Edit";

function endEditing() {
  document.body.classList.remove("editing-feature");
  viewer.setPreviewBase(null);
  state.active = state.editing = null;
  updateHandle();
  refreshCommands();
}

/** Double-click in the timeline: roll back to just before the feature and open its dialog. */
async function editFeature(f: Feature) {
  if (featureDialog.open || sketcher.active || !state.path) return;
  if (f.kind === "sketch") {
    if (!(await kernel.whenReady(1000))) { say("The CAD kernel is still loading."); return; }
    let src = editor.text;
    if (!f.constrained) { // a plain build123d sketch: convert it (unsaved: Cancel leaves the code as it was)
      const ok = await ask($("ask-panel"), { title: "Convert the sketch?", icon: "sketch", ok: "Convert",
        text: `"${f.label}" is a plain build123d sketch. Convert it to a constrained sketch to edit it here?\n\nIts sizes and positions become dimensions (expressions are kept). It's only saved when you press Finish.` });
      if (!ok) return;
      try { src = await kernel.sketchConvert(src, f.index); }
      catch (e) { say((e as Error).message, true); return; }
    }
    await openSketch(src, f.index, f.name ?? "the sketch", { ok: state.upto, cancel: state.upto }, `${f.name ?? "Sketch"} edited`);
    if (!f.constrained && sketcher.active) say("Converted to a constrained sketch: Finish saves it, Cancel leaves the code as it was.");
    return;
  }
  if (f.tier === "code") {
    showCode(true);
    editor.markFeature([f.line, f.end], true);
    say("This feature is code: edit it in the code panel.");
    return;
  }
  if (!(await kernel.whenReady(1000))) { say("The CAD kernel is still loading."); return; }
  editReturn = { ok: state.upto, cancel: state.upto };
  editLabel = `${f.name ?? f.label} edited`;
  await openDialog(editor.text, f.index);
}

/** Roll back to just before feature `index` of `src` and open its dialog (`src` unsaved: a new feature). */
async function openDialog(src: string, index: number, preset?: Record<string, string>) {
  state.upto = index - 1;
  state.active = index;
  state.editing = src === editor.text ? index : null;
  document.body.classList.add("editing-feature");
  setTab("timeline");
  const r = await rebuild(); // the features before it are the same in the saved file
  viewer.setPreviewBase(r?.mesh ?? null);
  let detail;
  try { detail = r ? await kernel.readFeature(src, index) : null; }
  catch (e) { say(`Can't edit this feature: ${(e as Error).message}`, true); }
  if (!detail?.fields) {
    endEditing();
    state.upto = editReturn.cancel;
    rebuild();
    return;
  }
  featureDialog.show(detail, src === editor.text ? undefined : src, preset);
  refreshCommands();
}

/**
 * A new feature at the rollback bar, in its dialog. An extrude uses the faces selected in the view, else the latest
 * sketch before the bar (preferring one nothing uses yet); fillets and chamfers the selected edges, in their part;
 * a mirror is about the selected flat face, in its part (docs/08).
 */
async function addFeature(kind: AddKind) {
  if (featureDialog.open || sketcher.active || !state.path) return;
  const feats = state.result?.timeline?.features ?? [];
  const last = feats.length - 1;
  const after = state.upto != null && state.upto < last ? state.upto : null;
  let params: Record<string, string>;
  const faces = kind === "extrude" ? selected("face") : null;
  const regions = kind === "extrude" || kind === "revolve" ? viewer.selectedRegions : [];
  if (regions.length) { // the regions selected in the view (docs/06: regions(sk1, ...))
    const sketch = regions[0].sketch;
    if (regions.some((r) => r.sketch !== sketch)) { say("Select regions of one sketch, then extrude or revolve them.", true); return; }
    const expr = `regions(${sketch}, ${regions.map((r) => `(${num(r.at[0])}, ${num(r.at[1])})`).join(", ")})`;
    params = kind === "extrude" ? { to_extrude: expr, amount: "10" } : { profiles: expr };
  } else if (faces) {
    params = { to_extrude: faces, amount: "10" };
  } else if (kind === "extrude" || kind === "revolve") {
    const sketches = feats.filter((f) => f.kind === "sketch" && f.name && !f.implicit && f.index <= (after ?? last));
    const unused = sketches.filter((s) => !feats.some((f) => f.index > s.index && f.index <= (after ?? last) && f.refs.includes(s.name!)));
    const sketch = (unused.length ? unused : sketches).at(-1);
    if (!sketch) { say(kind === "extrude" ? "Select faces of the part, or draw a sketch first (S), then extrude it." : "Draw a sketch first (S), then revolve it."); return; }
    params = kind === "extrude" ? { to_extrude: `${sketch.name}.sketch`, amount: "10" } : { profiles: `${sketch.name}.sketch` };
  } else if (kind === "hole") { // at the points of the latest sketch with points (preferring one nothing uses yet)
    const withPoints = feats.filter((f) => f.kind === "sketch" && f.name && f.points && f.index <= (after ?? last));
    const unused = withPoints.filter((s) => !feats.some((f) => f.index > s.index && f.index <= (after ?? last) && f.refs.includes(s.name!)));
    const sketch = (unused.length ? unused : withPoints).at(-1);
    if (!sketch) { say("Draw the hole positions as points in a sketch first (S, then P), then Hole."); return; }
    params = { kind: "Hole", locations: `*points(${sketch.name})`, radius: "2.5" };
    const face = state.selection.flatMap((i) => i.items).find((i) => i.kind === "face"); // drills the selected face's part
    if (typeof face?.part === "string") params.part = face.part;
  } else if (kind === "mirror") { // about the selected flat face (its part by default), else YZ
    const face = selectedFlatFace();
    params = { about: face ? `Plane(${face})` : "Plane.YZ" };
  } else if (kind === "plane") { // offset from the selected flat face, else from XY
    const face = selectedFlatFace();
    params = { base: face ? `Plane(${face})` : "Plane.XY", offset: "10" };
  } else {
    const edges = selected("edge");
    if (!edges) { say(`Select the edges to ${kind} in the view first (Shift+click for more).`); return; }
    params = { objects: edges, [kind === "fillet" ? "radius" : "length"]: "1" };
  }
  if (!(await kernel.whenReady(1000))) { say("The CAD kernel is still loading."); return; }
  let ins;
  try { ins = await kernel.insertFeature(editor.text, after, kind, params); }
  catch (e) { say((e as Error).message, true); return; }
  editReturn = { ok: after === null ? null : after + 1, cancel: state.upto };
  editLabel = `${kind[0].toUpperCase()}${kind.slice(1)} added`;
  // A sketch on XY, XZ or YZ whose part has moved: added to it, the material would be away from the sketch (docs/08).
  const sketch = /^(\w+)\.sketch$|^regions\((\w+)/.exec(params.to_extrude ?? params.profiles ?? "");
  const drawn = sketch && feats.find((f) => f.kind === "sketch" && f.name === (sketch[1] ?? sketch[2]));
  const at = drawn && !drawn.on && drawn.part ? state.result?.assembly?.placements[drawn.part] : null;
  await openDialog(ins.src, ins.index, at && !isIdentity(at) ? { part: "<new>" } : undefined);
}

/** Delete a feature at once (unless a later one uses it), with Undo in the message. */
async function removeFeature(f: Feature) {
  if (featureDialog.open || sketcher.active || !state.path) return;
  let src;
  try { src = await kernel.deleteFeature(editor.text, f.index); }
  catch (e) { say((e as Error).message.replace(/^\w*Error: /, ""), true); return; }
  const uptoBefore = state.upto; // undoing the deletion rolls back to where it was
  // Mate and place rows of a part left without a solid go with it, all or none (docs/08): the bar moves up by those before it.
  const rows = (state.result?.timeline?.features ?? []).filter((g) => g.mate && g.index !== f.index && f.part && [g.mate.a, g.mate.b].includes(f.part));
  const kept = new RegExp(`^(${[...rows.flatMap((g) => g.name ?? []), `place\\(${f.part}`, "fastened", "revolute", "slider", "planar"].join("|")})\\b`, "m").test(src);
  const went = kept ? [] : rows;
  if (state.upto != null) state.upto -= [f, ...went].filter((g) => g.index <= uptoBefore!).length;
  const label = f.name ?? f.label;
  const before = state.result?.timeline;
  const r = await applyCode(state.path, src, `${label} deleted`, false, uptoBefore);
  // A part left with nothing, or only sketches or planes that other parts use, is removed, those moved to their first use (docs/08).
  const gone = (before?.parts ?? []).filter((p) => p.name && r?.timeline && !r.timeline.parts.some((q) => q.name === p.name));
  const moved = (before?.features ?? []).filter((g) => g.name && gone.some((p) => p.name === g.part))
    .flatMap((g) => r?.timeline?.features.filter((h) => h.name === g.name).map((h) => `${g.name} moved to ${h.part}`) ?? []);
  const mates = went.length ? `, with ${went.map((g) => g.name ?? g.label).join(", ")}` : "";
  message(`${label} deleted${mates}${gone.length ? `; ${gone.map((p) => p.name).join(", ")}${moved.length ? ` had no solid left and is gone; ${moved.join(", ")}` : " had nothing left and is gone"}` : ""}`,
    { action: "Undo", run: () => undo() });
}

/** Rename a feature in its row: the name in the code and every later use of it (docs/09), with Undo in the message. */
async function renameFeature(f: Feature) {
  if (featureDialog.open || sketcher.active || !state.path || !f.name) return;
  const li = $("timeline").querySelector<HTMLElement>(`li.feature[data-index="${f.index}"]`);
  if (!li || li.classList.contains("editing")) return;
  const others = new Set((state.result?.timeline?.features ?? []).filter((g) => g.index !== f.index && g.name).map((g) => g.name!));
  const name = await inlineName(li, {
    value: f.name,
    check: (n) => !n ? "Type a name." : !PY_NAME.test(n) ? "Names are Python names: letters, digits and _, not starting with a digit." : others.has(n) ? `${n} is another feature's name.` : null,
    hint: (n) => n === f.name ? "Enter keeps the name" : `Enter renames ${f.name} and its uses to ${n}`,
  });
  if (li.isConnected) li.focus({ preventScroll: true }); // back from the name field, so the keys work on the row again
  if (state.timelineStale) showTimeline();
  if (!name || name === f.name || !state.path) return;
  let src;
  try { src = await kernel.renameFeature(editor.text, f.index, name, f.name); }
  catch (e) { say((e as Error).message.replace(/^\w*Error: /, ""), true); return; }
  await applyCode(state.path, src, `Renamed ${f.name} to ${name}`);
  message(`Renamed ${f.name} to ${name}`, { action: "Undo", run: () => undo() });
}

/** Hide or show a part in the view (docs/08): view state, kept for this file during the session. */
function togglePart(part: string, show?: boolean) {
  if (!state.path) return;
  const hidden = new Set(hiddenParts());
  if (show ?? hidden.has(part)) hidden.delete(part); else hidden.add(part);
  state.hidden.set(state.path, hidden);
  showTimeline();
}

/** Rename a part in its row (the parts list's, or `row` in the Files tree): its block and every use of it in the design (docs/08), with Undo in the message. */
async function renamePart(part: string, row?: HTMLElement) {
  if (featureDialog.open || sketcher.active || !state.path) return;
  const li = row ?? $("part-list").querySelector<HTMLElement>(`li.part[data-part="${CSS.escape(part)}"]`);
  if (!li || li.classList.contains("editing")) return;
  const taken = new Set([...(state.result?.timeline?.parts ?? []).map((p) => p.name), ...(state.result?.timeline?.features ?? []).map((f) => f.name)]
    .filter((n): n is string => !!n && n !== part));
  const name = await inlineName(li, {
    value: part,
    check: (n) => !n ? "Type a name." : !PY_NAME.test(n) ? "Names are Python names: letters, digits and _, not starting with a digit." : taken.has(n) ? `${n} is already a name in this design.` : null,
    hint: (n) => n === part ? "Enter keeps the name" : `Enter renames the part ${part} and its uses to ${n}`,
  });
  if (li.isConnected) li.focus({ preventScroll: true });
  if (state.timelineStale) showTimeline();
  if (!name || name === part || !state.path) return;
  let src;
  try { src = await kernel.renamePart(editor.text, part, name); }
  catch (e) { say((e as Error).message.replace(/^\w*Error: /, ""), true); return; }
  const hidden = state.hidden.get(state.path);
  if (hidden?.delete(part)) hidden.add(name); // a hidden part stays hidden under its new name
  const others = await renameImports(part, name);
  await applyCode(state.path, src, `Renamed ${part} to ${name}`);
  const also = others.length ? ` · also where ${others.map((o) => designName(o.path)).join(", ")} ${others.length === 1 ? "imports" : "import"} it` : "";
  message(`Renamed ${part} to ${name}${also}`, { action: "Undo", run: async () => {
    for (const o of others) await state.workspace?.write(o.path, o.before);
    if (others.length && state.path) await syncProject(state.path);
    await undo();
  } });
}

// --- Insert part (docs/08, Import) ------------------------------------------------------------------------------

/** A file's path in its project (the kernel's paths), and a design's module name. */
const inProject = (path: string) => { const root = projectOf(state.index, path)?.root; return root ? path.slice(root.length + 1) : path; };
const moduleOf = (path: string) => inProject(path).replace(/\.py$/, "").replace(/\//g, ".");
const designName = (path: string) => path.split("/").pop()!.replace(/\.py$/, "");

/** The open design's name, when a part of the design at `path` or the STEP file at `path` can be inserted into it: in its project, not itself. */
function insertTarget(path: string): string | null {
  const open = state.path;
  if (!open || path === open || !hasPart()) return null;
  const project = projectOf(state.index, open);
  if (!project || projectOf(state.index, path)?.root !== project.root) return null;
  return designName(open);
}

/** The Insert part list: the project's other designs' parts (those that import this design greyed out, with why), the STEP files in imports/, and one from your computer. */
async function insertCommand(anchor?: HTMLElement) {
  if (!hasPart() || !state.path) return;
  if (!projectOf(state.index, state.path)) { say("Insert part works in a project: make this folder a project first (the Files tab).", true); return; }
  if (!(await kernel.whenReady(1000))) { say("The CAD kernel is still loading."); return; }
  let c: ImportChoices;
  try { c = await kernel.importChoices(editor.text, inProject(state.path)); }
  catch (e) { say((e as Error).message, true); return; }
  const at = anchor ?? { x: innerWidth / 2, y: 70 };
  const parts: MenuItem[] = c.designs.flatMap((d) => d.parts.map((p): MenuItem => ({ label: p, icon: "part", disabled: !!d.loop,
    meta: d.loop ? `${d.name}: ${d.loop}` : d.name, run: () => insertSource({ module: d.module, part: p }, `${p} from ${d.name}`) })));
  menu(at, [
    { header: "Parts of other designs · linked", items: parts.length ? parts : [{ label: "No other designs in this project", disabled: true, run: () => {} }] },
    { header: "STEP files in imports/", items: [
      ...c.steps.map((s): MenuItem => ({ label: s.slice("imports/".length), icon: "fileBox", run: () => insertStep(s, at) })),
      { label: "From your computer…", icon: "folderOpen", meta: "copied into imports/", run: () => pickStep(at) },
    ] },
  ], { className: "insert-menu" });
}

/** Insert from the Files tree: a part of another design (refused when that design imports this one), or a STEP file. */
async function insertFrom(path: string, part?: string) {
  if (!state.path || !insertTarget(path)) return;
  if (!(await kernel.whenReady(1000))) { say("The CAD kernel is still loading."); return; }
  if (!part) { insertStep(inProject(path), { x: innerWidth / 2, y: 70 }); return; }
  let c: ImportChoices;
  try { c = await kernel.importChoices(editor.text, inProject(state.path)); }
  catch (e) { say((e as Error).message, true); return; }
  const d = c.designs.find((x) => x.module === moduleOf(path));
  if (d?.loop) { say(`${part} can't be inserted into ${designName(state.path)}: ${d.name} ${d.loop.replace(/^it /, "")}, so this design would import itself.`, true); return; }
  insertSource({ module: moduleOf(path), part }, `${part} from ${designName(path)}`);
}

/** A STEP file of imports/ (its path in the project): an assembly asks for one part, or one part per body. */
async function insertStep(file: string, at: { x: number; y: number } | HTMLElement) {
  let bodies: (string | number)[];
  try { bodies = await kernel.stepBodies(file); }
  catch (e) { say(`Couldn't read ${file}: ${(e as Error).message}`, true); return; }
  const name = file.split("/").pop()!;
  if (bodies.length < 2) { insertSource({ step: file }, name); return; }
  const list = bodies.map((b) => typeof b === "number" ? `body ${b}` : b).join(", ");
  menu(at, [{ header: `${name} has ${bodies.length} bodies`, items: [
    { label: "One part", icon: "part", meta: "the whole file", run: () => insertSource({ step: file }, name) },
    { label: "One part per body", icon: "part", meta: list, run: () => insertSource({ step: file, bodies }, `${bodies.length} bodies of ${name}`) },
  ] }]);
}

/** A STEP file from your computer, copied into the imports/ of the project at `root` (it stays self-contained and versioned), asking before replacing one: its workspace path, or null. */
function importStepFile(root: string): Promise<string | null> {
  const ws = state.workspace;
  if (!ws) return Promise.resolve(null);
  return new Promise((done) => {
    const input = Object.assign(document.createElement("input"), { type: "file", accept: ".step,.stp" });
    input.oncancel = () => done(null);
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) { done(null); return; }
      const name = file.name.replace(/[^\w.-]+/g, "_");
      if (!STEP.test(name)) { say(`${file.name} isn't a STEP file (.step or .stp).`, true); done(null); return; }
      const to = `${root ? `${root}/` : ""}imports/${name}`;
      if (await ws.exists(to)) {
        const ok = await ask($("ask-panel"), { title: `Replace imports/${name}?`, icon: "import", ok: "Replace",
          text: `The project already has imports/${name}. Replacing it updates every design that uses it.` });
        if (!ok) { done(null); return; }
      }
      await ws.writeBytes(to, new Uint8Array(await file.arrayBuffer()));
      await refreshBrowser();
      if (state.path) await syncProject(state.path);
      done(to);
    };
    input.click();
  });
}

/** Insert part's *From your computer…*: copied into imports/, then inserted. */
async function pickStep(at: { x: number; y: number } | HTMLElement) {
  const project = state.path ? projectOf(state.index, state.path) : undefined;
  if (!project) return;
  const to = await importStepFile(project.root);
  if (to) insertStep(inProject(to), at);
}

/** The Files tree's *Import STEP file…*: into the project's imports/ only; the message offers to insert it into the open design. */
async function importStep(root: string) {
  const to = await importStepFile(root);
  if (!to) return;
  const into = insertTarget(to);
  message(`Imported ${to.split("/").pop()} into ${root ? `${root}/` : ""}imports/${into ? ": a design can insert it now" : ""}`,
    into ? { action: `Insert into ${into}`, run: () => insertFrom(to) } : undefined);
}

/** Add the import at the rollback bar, as new parts (docs/08): the bar moves past them, Undo in the message. */
async function insertSource(source: ImportSource, what: string) {
  if (!state.path || featureDialog.open || sketcher.active) return;
  const last = (state.result?.timeline?.features ?? []).length - 1;
  const after = state.upto != null && state.upto < last ? state.upto : null;
  let r;
  try { r = await kernel.insertImport(editor.text, after, source); }
  catch (e) { say((e as Error).message.replace(/^\w*Error: /, ""), true); return; }
  const uptoBefore = state.upto;
  if (after !== null) state.upto = after + r.names.length;
  await applyCode(state.path, r.src, `Inserted ${what}`, false, uptoBefore);
  const linked = "module" in source ? ` · linked: changes to ${source.module.split(".").pop()} show here` : "";
  message(`Inserted ${what} as ${r.names.join(", ")}${linked}`, { action: "Undo", run: () => undo() });
}

/** After renaming a part: the project's other designs that import it follow (docs/08, Names). Returns what they were, for Undo. */
async function renameImports(part: string, name: string): Promise<{ path: string; before: string }[]> {
  const ws = state.workspace, path = state.path;
  const project = path ? projectOf(state.index, path) : undefined;
  if (!ws || !path || !project) return [];
  const out: { path: string; before: string }[] = [];
  for (const f of project.files) {
    if (f.kind !== "design" || f.path === path) continue;
    const before = await ws.read(f.path).catch(() => null);
    if (before === null || !before.includes(part)) continue;
    let after: string;
    try { after = await kernel.renameImports(before, moduleOf(path), part, name); } catch { continue; }
    if (after !== before) { await ws.write(f.path, after); out.push({ path: f.path, before }); }
  }
  if (out.length) await syncProject(path);
  return out;
}

/** A part's colour (docs/08, Colours): the palette, your own, or back to the palette's in order; a color() row. */
function colorPicker(part: string, anchor: HTMLElement) {
  if (!state.path || featureDialog.open || sketcher.active) return;
  const own = state.result?.colors?.[part] ?? null;
  const el = document.createElement("div");
  el.innerHTML = `<div class="h">${esc(part)} · colour</div><div class="grid">${PALETTE.map((name, i) =>
    `<button data-color="${name}" title="${name}" aria-label="${name}" aria-pressed="${own?.toLowerCase() === name}" style="--swatch:var(${partToken(i)})"></button>`).join("")}</div>` +
    `<div class="more"><button data-color="">Automatic</button><label title="Any colour">Custom…<input type="color" value="${/^#[0-9a-f]{6}$/i.test(own ?? "") ? own : "#888888"}"></label></div>`;
  const { close } = popover(anchor, el, "colors");
  const set = async (value: string | null) => {
    close();
    if (!state.path || value === own) return;
    try { await applyCode(state.path, await kernel.setColor(editor.text, part, value), `${part}: ${value ?? "automatic colour"}`); }
    catch (e) { say((e as Error).message.replace(/^\w*Error: /, ""), true); }
  };
  for (const b of el.querySelectorAll<HTMLButtonElement>("button[data-color]")) b.onclick = () => set(b.dataset.color || null);
  el.querySelector<HTMLInputElement>("input[type=color]")!.onchange = (e) => set((e.target as HTMLInputElement).value);
  el.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
}

function partMenu(part: string, at: { x: number; y: number }) {
  menu(at, [{ header: `${part} · part`, items: partMenuItems(part) }, { items: [
    { label: "Show all parts", icon: "eye", disabled: !hiddenParts().size, run: () => { if (state.path) state.hidden.delete(state.path); showTimeline(); } },
  ] }]);
}

/** What a part's menus offer (the parts list, the view): export it alone, rename, hide or show it. */
function partMenuItems(part: string): MenuItem[] {
  const hidden = hiddenParts();
  return [
    { label: "Export STEP", icon: "download", meta: "this part", run: () => runExport("step", part) },
    { label: "Export STL", icon: "download", meta: "this part", run: () => runExport("stl", part) },
    "-",
    { label: "Rename", icon: "rename", key: "f2", run: () => renamePart(part) },
    { label: "Colour…", icon: "palette", run: () => { setTab("timeline"); const s = $("part-list").querySelector<HTMLElement>(`li.part[data-part="${CSS.escape(part)}"] .swatch`); if (s) colorPicker(part, s); } },
    { label: hidden.has(part) ? "Show" : "Hide", icon: hidden.has(part) ? "eye" : "eyeOff", run: () => togglePart(part) },
  ];
}

/** The feature the cursor in the code is in, marked in the timeline (docs/09: code and timeline map one to one). */
function cursorAt(line: number | null) {
  state.cursorLine = line;
  const index = featureAtLine(line);
  if (index === state.cursorFeature) return;
  state.cursorFeature = index;
  markCursor($("timeline"), index);
}
const featureAtLine = (line: number | null) => line == null ? null : (state.result?.timeline?.features ?? []).find((x) => x.line <= line && line <= x.end)?.index ?? null;

/** The timeline row with the keyboard focus, and its feature when it has a name (F2). */
const focusedRow = () => focusedFeature($("timeline"));
const focusedNamed = () => { const i = focusedRow(); const f = i === null ? undefined : state.result?.timeline?.features[i]; return f?.name ? f : undefined; };

function timelineMenu(f: Feature, at: { x: number; y: number }) {
  const last = (state.result?.timeline?.features.length ?? 0) - 1;
  menu(at, [{ header: f.name ? `${f.name} · ${f.kind}` : f.label, items: [
    f.tier === "code" ? { label: "Show code", icon: "code", run: () => editFeature(f) } : { label: "Edit", icon: "rename", key: "enter", run: () => editFeature(f) },
    { label: "Roll back to here", icon: "history", run: () => { state.upto = f.index === last ? null : f.index; rebuild(); } },
    { label: "Show code", icon: "code", run: () => { showCode(true); editor.markFeature([f.line, f.end], true); } },
    { label: "Rename", icon: "rename", key: "f2", disabled: !f.name, run: () => renameFeature(f) },
    "-",
    { label: "Delete", icon: "trash", danger: true, run: () => removeFeature(f) },
  ] }]);
}

// --- Undo and redo (docs/09) -------------------------------------------------------------------------------------

async function undo() { await step("undo"); }
async function redo() { await step("redo"); }
async function step(dir: "undo" | "redo") {
  if (sketcher.active) { // in the sketch editor: its own steps (each line, constraint, dimension, drag)
    const label = dir === "undo" ? sketcher.undo() : sketcher.redo();
    if (label) say(`${dir === "undo" ? "Undid" : "Redid"}: ${label}`);
    refreshUndo();
    return;
  }
  const path = state.path;
  if (!path || !state.workspace || featureDialog.open) return;
  flushTyping();
  const s = dir === "undo" ? history.undo(path, editor.text, state.upto) : history.redo(path, editor.text, state.upto);
  if (!s) return;
  if (s.upto !== undefined) state.upto = s.upto;
  await state.workspace.write(path, s.text);
  editor.setText(s.text);
  state.saved = s.text;
  state.modified = await state.workspace.modified(path);
  state.agent.delete(path);
  refreshUndo();
  await rebuild();
  say(`${dir === "undo" ? "Undid" : "Redid"}: ${s.label}`);
}

function refreshUndo() {
  const p = sketcher.active ? sketcher.peek() : history.peek(state.path);
  const [u, r] = [$<HTMLButtonElement>("undo"), $<HTMLButtonElement>("redo")];
  u.disabled = !p.undo;
  r.disabled = !p.redo;
  u.title = p.undo ? `Undo: ${p.undo} · Ctrl+Z` : "Nothing to undo · Ctrl+Z";
  r.title = p.redo ? `Redo: ${p.redo} · Ctrl+Y` : "Nothing to redo · Ctrl+Y";
}

// --- Agent ---------------------------------------------------------------------------------------------------------

const agents = new Agents(makeTools({
  kernel, viewer, notes,
  workspace: () => state.workspace,
  index: () => state.index,
  exportPart,
  source: () => editor.text,
  path: () => state.path,
  result: () => state.result,
  selection: () => state.selection,
  openPart,
  applyCode: (path, code) => applyCode(path, code, "Agent edit", true),
  note: (text) => {
    const el = $("agent-note");
    el.hidden = !text;
    el.innerHTML = text ? `${icon("agent")}<span></span>` : "";
    if (text) el.querySelector("span")!.textContent = text;
  },
}));
agents.onCall = (name) => { $("agent-button").title = `Agent: ${name.replace(/_/g, " ")}…`; };
// Look for bridges right away only if that doesn't make the browser ask; otherwise the agent dialog starts it.
localAccess().then((a) => { if (a === "granted" || a === "none") agents.start(); });
setupAgentDialog($<HTMLDialogElement>("agent-dialog"), $<HTMLButtonElement>("agent-button"), agents);
notes.agentConnected = () => agents.connected.length > 0; // the notes list says whether the agent can read them
const agentChange = agents.onChange;
agents.onChange = (links) => { agentChange(links); notes.refresh(); };

// Typing: saved after a pause, one step in the history per pause.
let saveTimer = 0; // non-zero while an edit is waiting to be saved
async function saveTyping() {
  saveTimer = 0;
  if (!state.workspace || !state.path) return;
  const text = editor.text;
  if (text === state.saved) return;
  history.record(state.path, state.saved, text, "Typing in the code");
  state.saved = text;
  state.agent.delete(state.path);
  await state.workspace.write(state.path, text);
  state.modified = await state.workspace.modified(state.path);
  refreshUndo();
  rebuild();
}
function flushTyping() { if (saveTimer) { clearTimeout(saveTimer); saveTyping(); } }
editor.onCursor = (line) => cursorAt(line);
editor.onLines = (n) => { $("code-lines").textContent = `${n} line${n === 1 ? "" : "s"}`; }; // follows typing and every change
editor.onChange = () => {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(saveTyping, SAVE_DELAY_MS);
};

// Edits from outside (Claude Code, another editor) show up within a second; so do edits to the project's
// shared code, which rebuild the open part.
setInterval(async () => {
  const { workspace: ws, path } = state;
  if (!ws || !path || saveTimer || sketcher.active || featureDialog.open) return;
  try {
    let changed = false;
    for (const [p, t] of state.watched) if ((await ws.modified(p)) !== t) changed = true;
    if (changed) { await syncProject(path); rebuild(); }
    const m = await ws.modified(path);
    if (m === state.modified) return;
    state.modified = m;
    const text = await ws.read(path);
    if (text !== editor.text) {
      history.record(path, editor.text, text, "Changed outside CAAD");
      editor.setText(text);
      state.saved = text;
      refreshUndo();
      rebuild();
    }
  } catch { /* file renamed or deleted: keep what we have */ }
}, POLL_MS);

// --- Sketching ---------------------------------------------------------------------------------------------------------

let sketchLabel = "Sketch added";
const sketcher = new Sketcher(viewer, $("sketch-panel"), {
  kernel, status: (t) => say(t),
  async done(src) {
    closeSketch();
    state.upto = sketchReturn.ok;
    if (state.path) await applyCode(state.path, src, sketchLabel);
  },
  cancel() {
    closeSketch();
    state.upto = sketchReturn.cancel;
    rebuild();
  },
  changed: () => { refreshCommands(); sketchStatus(); refreshUndo(); },
});

function sketchStatus() {
  const el = $("sketch-status");
  el.hidden = !sketcher.active;
  if (!sketcher.active) return;
  const s = sketcher.status;
  el.innerHTML = `<b>${esc(s.name)}</b><span>on ${esc(s.where)}</span><span class="dof${s.tone === "ok" ? " ok" : s.tone === "bad" ? " bad" : ""}">${esc(s.state)}</span>`;
}

/** Sketch: on the selected flat face, else choose a plane (the standard ones, then the part's plane features). */
function sketchCommand(anchor?: HTMLElement) {
  if (sketcher.active) return;
  const r = state.result;
  if (!state.path || !r?.timeline?.part) { say("Open a part first, or create one with New."); return; }
  const face = selectedFlatFace();
  if (face) { startSketch(face, "the selected face"); return; }
  const planes = (r.timeline.features ?? []).filter((f) => f.kind === "plane" && f.name && f.status === "ok");
  const sections: MenuSection[] = [
    { header: "Sketch on", items: [
      { label: "Top (XY)", icon: "plane", run: () => startSketch("Plane.XY", "Top (XY)") },
      { label: "Front (XZ)", icon: "plane", run: () => startSketch("Plane.XZ", "Front (XZ)") },
      { label: "Right (YZ)", icon: "plane", run: () => startSketch("Plane.YZ", "Right (YZ)") },
    ] },
  ];
  if (planes.length) sections.push({ header: "Planes of the part", items: planes.map((f) => ({ label: f.name!, meta: f.label.replace(/^\w+\s*=\s*/, ""), icon: "plane" as const, run: () => startSketch(f.name!, f.name!) })) });
  sections.push({ items: [{ label: "Or select a flat face first, then S", disabled: true, run: () => {} }] });
  menu(anchor ?? { x: innerWidth / 2 - 110, y: 70 }, sections, { className: "plane-menu" });
}

/** A new sketch: an empty constrained sketch at the rollback bar, opened in the editor; saved only on Finish. */
async function startSketch(planeExpr: string, label: string) {
  if (sketcher.active || featureDialog.open || !state.path) return;
  if (!(await kernel.whenReady(1000))) { say("The CAD kernel is still loading."); return; }
  const upto = state.upto;
  const last = (state.result?.timeline?.features.length ?? 0) - 1;
  const after = upto != null && upto < last ? upto : null;
  let sk;
  try { sk = await kernel.insertFeature(editor.text, after, "sketch", { plane: planeExpr, body: ["with Constrained() as c:", "    pass"] }); }
  catch (e) { say(`Couldn't start the sketch: ${(e as Error).message}`, true); return; }
  await openSketch(sk.src, sk.index, label, { ok: after === null ? null : after + 1, cancel: upto }, "Sketch added");
}

// Where the rollback bar goes when the sketch editor closes.
let sketchReturn: { ok: number | null; cancel: number | null } = { ok: null, cancel: null };

/** Roll back to just before sketch `index` of `src` (unsaved for a new sketch) and edit it. */
async function openSketch(src: string, index: number, label: string, ret: typeof sketchReturn, historyLabel: string) {
  sketchReturn = ret;
  sketchLabel = historyLabel;
  state.upto = index - 1;
  state.editing = historyLabel === "Sketch added" ? null : index;
  clearSelection();
  await rebuild(); // the part before the sketch (the features before it are the same in the saved file)
  let model, plane;
  try {
    model = await kernel.sketchOpen(src, index);
    plane = await kernel.sketchPlane(model.plane ?? "Plane.XY");
    if (plane.error) throw new Error(plane.error);
  } catch (e) {
    say((e as Error).message, true);
    state.upto = ret.cancel;
    state.editing = null;
    rebuild();
    return;
  }
  const bb = state.result?.summary?.bbox;
  const size = bb ? Math.max(40, Math.hypot(bb[3] - bb[0], bb[4] - bb[1], bb[5] - bb[2])) : 100;
  document.body.classList.add("sketching");
  state.active = index;
  setTab("timeline");
  setMode("sketch");
  sketcher.open(viewer.placedPlane(plane, model.on), label, size, { src, index, model }); // where its part is now (docs/08)
  showTimeline();
}

function closeSketch() {
  document.body.classList.remove("sketching");
  state.active = state.editing = null;
  setMode("part");
  sketchStatus();
}

// --- Mates (docs/08): the M command, and dragging parts in the ways their mates leave free -------------------------

/** A new mate at the rollback bar, in its dialog: between the two selected edges or faces (one on each part; two
 * circular edges make it a Fastened, other axes, straight edges or cylinders, a Revolute, two flat faces a Planar), else the first and last parts. */
async function addMate() {
  if (featureDialog.open || sketcher.active || !state.path) return;
  const t = state.result?.timeline;
  const parts = (t?.parts ?? []).filter((p) => p.name && p.solid).map((p) => p.name!);
  if (parts.length < 2) { say("A mate joins two parts: make or insert a second part first."); return; }
  const picks = viewer.selection.filter((p) => p.kind !== "region");
  if (!(await kernel.whenReady(1000))) { say("The CAD kernel is still loading."); return; }
  let params: Record<string, string>;
  if (picks.length === 2) {
    const [p, q] = [...picks].sort((x, y) => parts.indexOf(viewer.partOf(x) ?? "") - parts.indexOf(viewer.partOf(y) ?? ""));
    if (viewer.partOf(p) === viewer.partOf(q)) { say("Select an edge or face on each of two parts (Shift+click), then Mate.", true); return; }
    const sel = [];
    for (const pick of [p, q]) {
      const info = await kernel.select(pick.kind as Kind, [pick.index]);
      if (!info.selectors[0]) { say("That edge or face has no selector to refer to it by.", true); return; }
      sel.push(info.selectors[0].expr);
    }
    const axis = (x: Pick) => (x.kind === "edge" ? ["LINE", "CIRCLE"] : ["CYLINDER"]).includes(x.type);
    const flat = (x: Pick) => x.kind === "face" && x.type === "PLANE";
    const circle = (x: Pick) => x.kind === "edge" && x.type === "CIRCLE"; // a screw in its hole: centre on centre
    params = { type: circle(p) && circle(q) ? "fastened" : axis(p) && axis(q) ? "revolute" : flat(p) && flat(q) ? "planar" : "fastened", a: sel[0], b: sel[1] };
    // a positive value moves the part away: the lid opens
    if (await kernel.mateReverse(params.type, params.a, params.b).catch(() => null)) params.reverse = "True";
  } else if (picks.length) {
    say("Select an edge or face on each of the two parts (Shift+click), then Mate; with nothing selected it fastens the last part to the first.");
    return;
  } else params = { type: "fastened", a: parts[0], b: parts.at(-1)! };
  const feats = t?.features ?? [];
  const after = state.upto != null && state.upto < feats.length - 1 ? state.upto : null;
  let ins;
  try { ins = await kernel.insertMate(editor.text, after, params); }
  catch (e) { say((e as Error).message.replace(/^\w*Error: /, ""), true); return; }
  editReturn = { ok: after === null ? null : after + 1, cancel: state.upto };
  editLabel = "Mate added";
  await openDialog(ins.src, ins.index);
}

/** The parts that move with `top`: it and those its mates place, all the way down. */
const movesWith = (asm: Assembly, top: string) => Object.keys(asm.placements).filter((p) => {
  for (let q: string | undefined = p; q; q = asm.by[q]?.parent) if (q === top) return true;
  return false;
});

/**
 * Dragging the selected part (docs/08, Dragging): up through Fastened mates to the first mate that leaves it free (a
 * Revolute turns, a Slider slides, with the parts it places), else its group's root, moved freely unless it is fixed.
 */
function dragTarget(asm: Assembly, part: string): { mate: Mate; child: string } | { root: string } | null {
  let p = part;
  for (let n = 0; asm.by[p] && n < 100; n++) {
    const { mate, parent } = asm.by[p];
    if (asm.mates[mate].kind !== "fastened") return { mate: asm.mates[mate], child: p };
    p = parent;
  }
  return asm.fixed.includes(p) ? null : { root: p };
}

let dragging = false;
let handle: Handle | null = null;

/**
 * The handle in the view (handles.ts): for the selected part, the ways its first free mate (or no mate) leaves it, the
 * release writing the new values; with a mate's dialog open, for that mate, the release filling in its fields. None
 * while sketching, in other dialogs or rolled back.
 */
function updateHandle() {
  if (dragging) return;
  handle?.dispose();
  handle = null;
  const asm = state.result?.assembly;
  if (!asm || !state.path || sketcher.active) return;
  if (featureDialog.open) {
    const i = asm.mates.findIndex((m) => m.feature === featureDialog.mate);
    const child = Object.keys(asm.by).find((p) => asm.by[p].mate === i);
    if (!state.result?.preview || i < 0 || !child) return;
    handle = mateHandle(asm, asm.mates[i], child, (values) => {
      dragging = false;
      // a value that was a parameter or an expression is replaced in the field, in sight: Cancel keeps it (#63)
      const replaced = Object.keys(values).map((k) => [k, featureDialog.expr(k)]).filter(([, e]) => e != null && !/^-?[\d.]+$/.test(e));
      featureDialog.set(Object.fromEntries(Object.entries(values).map(([k, v]) => [k, num(v)])));
      if (replaced.length) featureDialog.note(`Replaced ${replaced.map(([k, e]) => `${k} = ${e}`).join(", ")} with a number; Cancel keeps it.`);
    });
    return;
  }
  const owners = new Set(state.selection.flatMap((i) => i.items).map((i) => i.part));
  const part = owners.size === 1 ? [...owners][0] : null;
  const feats = state.result?.timeline?.features ?? [];
  if (typeof part !== "string" || state.active !== null || state.result?.preview
    || (state.upto != null && state.upto < feats.length - 1) || Object.keys(asm.placements).length < 2) return;
  const target = dragTarget(asm, part);
  if (!target) return;
  const write = async (src: Promise<string>, label: string | (() => string)) => {
    let out;
    try { out = await src; }
    catch (e) { dragging = false; say((e as Error).message.replace(/^\w*Error: /, ""), true); viewer.setPlacements(asm.placements); updateHandle(); return; }
    await applyCode(state.path!, out, typeof label === "string" ? label : label());
    dragging = false;
    updateHandle();
  };
  if ("root" in target) { handle = freeHandle(asm, target.root, (m) => write(kernel.placePart(editor.text, target.root, m), `${target.root} moved`)); return; }
  const { mate, child } = target;
  handle = mateHandle(asm, mate, child, (values) => {
    if (!Object.keys(values).length) { dragging = false; viewer.setPlacements(asm.placements); return; }
    // a mate whose value is a parameter changes the parameter (#63)
    const unit = mate.kind === "revolute" ? "°" : " mm";
    let label = "";
    const src = kernel.dragMate(editor.text, mate.feature, Object.fromEntries(Object.entries(values).map(([k, v]) => [k, num(v)])))
      .then((r) => {
        label = [...new Map(r.changed).entries()].map(([name, v]) => `${name}: ${v}${unit}`).join(", ");
        if (r.changed.some(([name]) => name !== feats[mate.feature]?.name)) say(`${label}: the parameter changed, and every mate using it`);
        return r.src;
      });
    write(src, () => label);
  });
}

/** Show `top` and the parts that move with it moved by `by` (world) from where the mates put them. */
function showMoved(asm: Assembly, top: string, by: THREE.Matrix4) {
  dragging = true;
  viewer.setPlacements({ ...asm.placements, ...Object.fromEntries(movesWith(asm, top).map((p) => [p, rowMajor(by.clone().multiply(matrix4(asm.placements[p])))])) });
}

/** The handle for a mate that places `child`; `end` gets the values that changed, by their names in the code. */
function mateHandle(asm: Assembly, mate: Mate, child: string, end: (values: Record<string, number>) => void): Handle | null {
  if (mate.kind === "fastened") return null;
  const sign = mate.b === child ? 1 : -1; // the values move the mate's second part; here the first one may be the one that moves
  const frame = matrix4(asm.placements[child]).multiply(matrix4(sign > 0 ? mate.b_frame : mate.a_frame));
  const a = matrix4(asm.placements[mate.a]).multiply(matrix4(mate.a_frame)); // its axes: the ways the values count
  const [x, y, z] = [0, 1, 2].map((i) => new THREE.Vector3().setFromMatrixColumn(a, i).multiplyScalar(sign));
  const name = state.result?.timeline?.features[mate.feature]?.name ?? mate.kind;
  const spec = (keys: string[], values: number[], verb: string, by: (d: number[]) => THREE.Matrix4) => ({
    part: child, values, title: `Drag to ${verb} ${child} (${name})`,
    drag: (v: number[]) => showMoved(asm, child, by(v.map((n, i) => n - values[i]))),
    end: (v: number[]) => end(Object.fromEntries(keys.map((k, i) => [k, v[i]] as const).filter(([, n], i) => Math.abs(n - values[i]) > 1e-9))),
  });
  const slide = (...dirs: THREE.Vector3[]) => (d: number[]) => new THREE.Matrix4().setPosition(dirs.reduce((p, dir, i) => p.addScaledVector(dir, d[i]), new THREE.Vector3()));
  if (mate.kind === "revolute") {
    const turn = ([d]: number[]) => frame.clone().multiply(new THREE.Matrix4().makeRotationZ(THREE.MathUtils.degToRad(sign * d))).multiply(frame.clone().invert());
    return new TurnHandle(viewer, spec(["angle"], [mate.value], "turn", turn), frame, sign, mate.range);
  }
  if (mate.kind === "slider") return new SlideHandle(viewer, spec(["position"], [mate.value], "slide", slide(z)), [{ dir: z, range: mate.range }]);
  y.multiplyScalar(mate.y_sign ?? 1);
  return new SlideHandle(viewer, spec(["x", "y"], [mate.x ?? 0, mate.y ?? 0], "slide", slide(x, y)),
    [{ dir: x, range: mate.x_range ?? null, name: "x" }, { dir: y, range: mate.y_range ?? null, name: "y" }], z);
}

/** The handle for a part no mate places: along X, Y and Z; `end` gets its new placement. */
function freeHandle(asm: Assembly, root: string, end: (placement: number[]) => void): Handle {
  const by = (v: number[]) => new THREE.Matrix4().makeTranslation(v[0], v[1], v[2]);
  return new SlideHandle(viewer, {
    part: root, values: [0, 0, 0], title: `Drag to move ${root}`,
    drag: (v) => showMoved(asm, root, by(v)),
    end: (v) => {
      if (Math.hypot(...v) < 1e-9) { dragging = false; viewer.setPlacements(asm.placements); return; }
      end(rowMajor(by(v).multiply(matrix4(asm.placements[root]))));
    },
  }, ["X", "Y", "Z"].map((name, i) => ({ name, range: null, dir: new THREE.Vector3().setComponent(i, 1) })));
}

onThemeChange(() => updateHandle()); // the handle's lines in the new colours

// --- Commands, keys and menus (docs/09) -----------------------------------------------------------------------------

const hasPart = () => !!state.path && !!state.result?.timeline?.part && !featureDialog.open && !sketcher.active;
const PART: [AddKind | "sketch", string, string | undefined, string][] = [
  ["sketch", "Sketch", "s", "Sketch on the selected flat face, or on a plane"],
  ["extrude", "Extrude", "e", "Extrude or cut the selected regions of a sketch or faces of the part, else the latest sketch"],
  ["revolve", "Revolve", "r", "Revolve the selected regions of a sketch, else the latest sketch"],
  ["hole", "Hole", "h", "Holes at the points of the latest sketch with points, in the selected face's part"],
  ["fillet", "Fillet", undefined, "Round the selected edges"],
  ["chamfer", "Chamfer", undefined, "Bevel the selected edges"],
  ["plane", "Plane", "p", "A plane to sketch or mirror on: from the selected flat face, else from XY"],
  ["mirror", "Mirror", undefined, "Mirror a part so far, about the selected flat face or a plane"],
];
register(...PART.map(([kind, label, key, title]): Command => ({
  id: kind, label, key, title, mode: "part", toolbar: "main", icon: kind, enabled: hasPart,
  run: (anchor) => (kind === "sketch" ? sketchCommand(anchor) : addFeature(kind)),
})));
register({
  id: "mate", label: "Mate", icon: "mate", key: "m", mode: "part", toolbar: "main",
  title: "Join two parts: select an edge or face on each (two edges make a hinge, two circles a screw in its hole, two flat faces slide on each other), else fastens the last part to the first",
  enabled: hasPart, run: () => addMate(),
});
register({
  id: "note", label: "Note", icon: "note", key: "c", mode: "part", toolbar: "more",
  title: "Notes for the agent: click the part to pin a note there, then tell the agent to read your notes",
  enabled: () => notes.toolActive || (hasPart() && !viewer.tool), active: () => notes.toolActive,
  run: () => { if (notes.toolActive) notes.stopTool(); else notes.startTool(); },
});
register({
  id: "insert", label: "Insert part", icon: "import", key: "i", mode: "part", toolbar: "more",
  title: "A part of another design (linked) or a STEP file, as a part of its own, at the rollback bar",
  enabled: hasPart, run: (anchor) => insertCommand(anchor),
});
register({
  id: "export", label: "Export", icon: "download", mode: "part", toolbar: "more", title: "STEP or STL, into the project's exports/",
  enabled: hasPart,
  run: (anchor) => menu(anchor ?? { x: innerWidth / 2, y: 70 }, [{ header: "Export the design", items: [
    { label: "STEP", meta: "one assembly, the parts named", icon: "download", run: () => runExport("step") },
    { label: "STL", meta: "one file per part, for printing", icon: "download", run: () => runExport("stl") },
  ] }]),
});
register(...TOOLS.map(([tool, label, ic, key, title]): Command => ({
  id: `tool-${tool}`, label, icon: ic, key, title, mode: "sketch", toolbar: tool === "dimension" || tool === "trim" || tool === "use" ? "more" : "main",
  active: () => sketcher.active && sketcher.currentTool === tool, run: () => sketcher.setTool(tool),
})));
register(
  { id: "construction", label: "Construct", icon: "construction", key: "q", mode: "sketch", toolbar: "more", title: "Construction on/off: for the selection, else for what you draw next",
    active: () => sketcher.active && sketcher.construction, run: () => sketcher.toggleConstruction() },
  { id: "finish", label: "Finish", icon: "check", mode: "sketch", toolbar: "primary", title: "Close the sketch and save it (Enter)", enabled: () => sketcher.canFinish, run: () => sketcher.finish() },
  { id: "undo", label: "Undo", key: "ctrl+z", enabled: () => !featureDialog.open && !!(sketcher.active ? sketcher.peek() : history.peek(state.path)).undo, run: () => undo() },
  { id: "redo", label: "Redo", key: "ctrl+y", enabled: () => !featureDialog.open && !!(sketcher.active ? sketcher.peek() : history.peek(state.path)).redo, run: () => redo() },
  { id: "redo-alt", label: "Redo", key: "ctrl+shift+z", alias: true, enabled: () => !featureDialog.open && !!(sketcher.active ? sketcher.peek() : history.peek(state.path)).redo, run: () => redo() },
  { id: "fit", label: "Fit", icon: "fit", key: "f", run: () => { const bb = viewer.bbox; if (bb) viewer.fit(bb, { keep: true, animate: true }); } },
  { id: "normal", label: "View normal to", icon: "target", key: "n", title: "Look straight at the selected flat face, or the sketch", run: () => viewNormal() },
  { id: "shortcuts", label: "Keyboard shortcuts", icon: "keyboard", key: "?", run: () => shortcutSheet() },
  { id: "code", label: "Show or hide the code", icon: "code", key: "ctrl+j", run: () => showCode(document.body.classList.contains("code-hidden")) },
  { id: "escape", label: "Back out: cancel the dialog, clear the selection", key: "escape", mode: "part",
    run: () => { if (notes.toolActive) notes.stopTool(); else if (featureDialog.open) featureDialog.cancel(); else if (!$("project-panel").hidden) { $("project-panel").hidden = true; } else if (notes.listOpen) notes.closeList(); else clearSelection(); } },
  { id: "rename", label: "Rename the file, part or feature", key: "f2", mode: "part", enabled: () => !!files.focused() || !!focusedNamed() || !!focusedPart($("part-list")), run: () => {
    const p = focusedPart($("part-list"));
    if (p) { renamePart(p); return; }
    const f = focusedNamed();
    if (f) { renameFeature(f); return; }
    const r = files.focused();
    if (r) files.rename(r);
  } },
  { id: "delete", label: "Delete the file or feature", key: "delete", mode: "part", enabled: () => !!files.focused() || focusedRow() !== null, run: () => {
    const i = focusedRow();
    const f = i === null ? undefined : state.result?.timeline?.features[i];
    if (f) { removeFeature(f); return; }
    const r = files.focused();
    if (r?.dataset.part) return; // a part goes with its features, in the timeline
    if (r?.dataset.path && r.dataset.kind !== "config") files.remove(r.dataset.path);
    else if (r?.dataset.project) files.remove(r.dataset.project);
  } },
);
mountToolbar($("commands"));

function viewNormal() {
  const items = state.selection.flatMap((i) => i.items);
  const picks = viewer.selection.filter((p) => p.kind === "face");
  if (sketcher.active) sketcher.viewNormal(); // sketching: straight at the sketch
  else if (items.length === 1 && items[0].type === "PLANE" && picks.length === 1) viewer.viewNormalToFace(picks[0].index);
  else say("Select a flat face first, then N.");
}

// Right-click in the view: the commands that fit what is under the pointer.
viewer.onContext = (pick, ev) => {
  const at = { x: ev.clientX, y: ev.clientY };
  if (sketcher.active) { // what fits the sketch geometry under the pointer, and always the view
    menu(at, [...sketcher.menuSections(ev), { header: "View", items: [
      { label: "View normal to", icon: "target", key: "n", run: () => run("normal") },
      { label: "Fit", icon: "fit", key: "f", run: () => run("fit") },
    ] }]);
    return;
  }
  if (featureDialog.open) return;
  if (!pick) {
    const dir = (x: number, y: number, z: number) => () => viewer.viewFrom(new THREE.Vector3(x, y, z));
    menu(at, [{ header: "View", items: [
      { label: "Fit", icon: "fit", key: "f", run: () => run("fit") },
      { label: "Isometric", icon: "cube", run: dir(1, -1.2, 0.9) }, { label: "Front", icon: "cube", run: dir(0, -1, 0) },
      { label: "Top", icon: "cube", run: dir(0, 0, 1) }, { label: "Right", icon: "cube", run: dir(1, 0, 0) },
    ] }, { items: [
      ...(notes.open && hasPart() ? [{ label: "Draw…", icon: "pen" as const, key: "c", run: () => void notes.startTool() }] : []),
      { label: "Keyboard shortcuts", icon: "keyboard", key: "?", run: () => shortcutSheet() },
    ] }]);
    return;
  }
  const later = (f: () => void) => () => setTimeout(f, 50); // after the selection is described
  if (pick.kind === "region") { // a sketch's region: select it (unless it already is), then extrude or revolve
    if (!viewer.selection.some((p) => p.kind === "region" && p.index === pick.index)) { viewer.selectPicks([pick]); describeSelection([pick]); }
    const n = viewer.selectedRegions.length;
    menu(at, [{ header: n > 1 ? `${n} regions of ${pick.sketch}` : `Region of ${pick.sketch}`, items: [
      { label: "Extrude", icon: "extrude", key: "e", run: later(() => run("extrude")) },
      { label: "Revolve", icon: "revolve", key: "r", run: later(() => run("revolve")) },
    ] }]);
    return;
  }
  // Right-click selects what is under the pointer (unless it already is), then offers what fits it.
  const part = pick as Pick & { kind: Kind }; // a face or an edge (regions were handled above)
  if (!viewer.selection.some((p) => p.kind === part.kind && p.index === part.index)) {
    viewer.setSelection([part]);
    describeSelection([part]);
  }
  const flat = part.kind === "face" && part.type === "PLANE";
  const copy = { label: "Copy selector", icon: "copy" as const, run: async () => {
    const info = await kernel.select(part.kind, [part.index]);
    const expr = info.selectors[0]?.expr;
    if (expr) { await navigator.clipboard?.writeText(expr).catch(() => {}); say(`Copied ${expr}`); }
  } };
  const header = `${pick.kind === "face" ? "Face" : "Edge"} · ${pick.type.toLowerCase()}`;
  const owner = viewer.partOf(part);
  const partSection: MenuSection[] = owner ? [{ header: `${owner} · part`, items: partMenuItems(owner) }] : [];
  const several = viewer.selection.length > 1 && viewer.selection.some((p) => p.kind === part.kind && p.index === part.index);
  const noteSection: MenuSection = { items: notes.open ? [
    { label: "Note here…", icon: "note", run: () => void notes.addAt(part) },
    ...(several ? [{ label: "Note on selection…", icon: "note" as const, meta: `${viewer.selection.length} items`, run: () => void notes.addAt(part, state.selection) }] : []),
    { label: "Draw…", icon: "pen", key: "c", run: () => void notes.startTool() },
  ] : [] };
  menu(at, [{ header, items: pick.kind === "face" ? [
    { label: "Sketch on face", icon: "sketch", key: "s", disabled: !flat || !hasPart(), run: later(() => run("sketch")) },
    { label: "Extrude face", icon: "extrude", key: "e", disabled: !hasPart(), run: later(() => run("extrude")) },
    { label: "Plane from face", icon: "plane", key: "p", disabled: !flat || !hasPart(), run: later(() => run("plane")) },
    "-",
    { label: "View normal to", icon: "target", key: "n", disabled: !flat, run: () => viewer.viewNormalToFace(pick.index) },
    copy,
  ] : [
    { label: "Fillet", icon: "fillet", disabled: !hasPart(), run: later(() => run("fillet")) },
    { label: "Chamfer", icon: "chamfer", disabled: !hasPart(), run: later(() => run("chamfer")) },
    "-",
    copy,
  ] }, noteSection, ...partSection]);
};

// --- The top bar, the rail and the dock ---------------------------------------------------------------------------------

const remember = (key: string, value?: string): string | null => {
  try { if (value !== undefined) localStorage.setItem(key, value); return localStorage.getItem(key); } catch { return value ?? null; }
};

function setTab(tab: "files" | "timeline") {
  for (const b of document.querySelectorAll<HTMLButtonElement>(".rtabs button")) b.setAttribute("aria-selected", String(b.dataset.tab === tab));
  $("files-tab").hidden = tab !== "files";
  $("timeline-tab").hidden = tab !== "timeline";
  remember("caad.tab", tab);
}
$("tab-files").innerHTML = `${icon("folder")}Files`;
$("tab-timeline").innerHTML = `${icon("history")}Timeline`;
for (const b of document.querySelectorAll<HTMLButtonElement>(".rtabs button")) b.onclick = () => setTab(b.dataset.tab as "files" | "timeline");
setTab(remember("caad.tab") === "files" ? "files" : "timeline");
/** The top bar's project and design: a menu of the workspace's designs (the open project's first) to switch to. */
$("crumb").onclick = () => {
  const showFiles = () => { if (document.body.classList.contains("rail-hidden")) showRail(true); setTab("files"); };
  if (!state.workspace) { showFiles(); return; }
  const open = state.path ? projectOf(state.index, state.path) : undefined;
  const projects = [...state.index.projects].sort((a, b) => (b === open ? 1 : 0) - (a === open ? 1 : 0));
  const partItems = (files: { path: string; kind: string }[]): MenuItem[] => files.filter((f) => f.kind === "design").map((f) => ({
    label: f.path.split("/").pop()!.replace(/\.py$/, ""), icon: "part", meta: f.path === state.path ? "open" : undefined,
    run: () => { if (f.path !== state.path) openPart(f.path); },
  }));
  const sections: MenuSection[] = projects.map((p) => ({ header: p.name, items: partItems(p.files) })).filter((x) => x.items.length);
  if (state.index.loose.some((f) => f.kind === "design")) sections.push({ header: "Not in a project", items: partItems(state.index.loose) });
  sections.push({ items: [{ label: "All files", icon: "folder", run: showFiles }] });
  menu($("crumb"), sections, { className: "parts-menu" });
};
$("workspace").onclick = () => files.switcher($("workspace"));
$("new-menu").innerHTML = `${icon("plus")}New`;
$("new-menu").onclick = () => files.newMenu($("new-menu"));

function showRail(on: boolean) { document.body.classList.toggle("rail-hidden", !on); remember("caad.railHidden", on ? "0" : "1"); }
$("collapse-left").innerHTML = icon("chevron");
$("collapse-left").style.transform = "rotate(180deg)";
$("collapse-left").onclick = () => showRail(false);
$("toggle-left").innerHTML = icon("chevron");
$("toggle-left").onclick = () => showRail(true);
showRail(remember("caad.railHidden") !== "1");

function showCode(on: boolean) {
  document.body.classList.toggle("code-hidden", !on);
  remember("caad.code", on ? "1" : "0");
  if (on) editor.view.requestMeasure();
}
// Like the rail's: the pane's chevron folds it away to the right; folded, a tab at the view's right edge brings it back.
$("toggle-code").innerHTML = `${icon("chevron")}<span>Code</span>`;
$("toggle-code").onclick = () => showCode(true);
$("close-code").innerHTML = icon("chevron");
$("close-code").onclick = () => showCode(false);
showCode(remember("caad.code") === "1"); // closed by default (docs/09)
{ // the code pane's width: drag its left edge; remembered
  const w = Number(remember("caad.codeWidth"));
  if (w) document.documentElement.style.setProperty("--code-w", `${w}px`);
  const handle = document.querySelector<HTMLElement>("#code .resize")!;
  handle.onpointerdown = (e) => {
    handle.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => document.documentElement.style.setProperty("--code-w", `${Math.max(260, Math.min(innerWidth * 0.6, innerWidth - ev.clientX))}px`);
    const up = () => { handle.removeEventListener("pointermove", move); remember("caad.codeWidth", String(parseInt(getComputedStyle(document.documentElement).getPropertyValue("--code-w")))); };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up, { once: true });
  };
}

$("undo").innerHTML = icon("undo");
$("redo").innerHTML = icon("redo");
$("undo").onclick = () => undo();
$("redo").onclick = () => redo();
refreshUndo();

$("settings").innerHTML = icon("settings");
document.querySelector<HTMLElement>(".brand")!.title = `CAAD ${VERSION.label}${VERSION.date ? ` (${VERSION.date})` : ""}`;
$("settings").onclick = () => {
  const choice = themeChoice();
  const el = document.createElement("div");
  el.innerHTML = `<div class="h">Theme</div><div class="seg">${(["system", "light", "dark"] as ThemeChoice[]).map((c) =>
    `<button data-theme-choice="${c}" aria-pressed="${c === choice}">${icon(c === "system" ? "monitor" : c === "light" ? "sun" : "moon")}${c[0].toUpperCase() + c.slice(1)}</button>`).join("")}</div>
    <hr><button class="it" data-sheet>${icon("keyboard")}<span class="l">Keyboard shortcuts</span><kbd>?</kbd></button>
    <hr><div class="version" title="The version of CAAD running: the pull request it came in with, and its commit">CAAD ${esc(VERSION.label)}${VERSION.date ? ` · ${esc(VERSION.date)}` : ""}</div>`;
  const { el: pop, close } = popover($("settings"), el, "settings-menu");
  pop.style.left = `${Math.min(parseFloat(pop.style.left), innerWidth - pop.offsetWidth - 8)}px`;
  pop.querySelectorAll<HTMLButtonElement>("[data-theme-choice]").forEach((b) => {
    b.onclick = () => { setTheme(b.dataset.themeChoice as ThemeChoice); pop.querySelectorAll("[data-theme-choice]").forEach((x) => x.setAttribute("aria-pressed", String(x === b))); };
  });
  pop.querySelector<HTMLButtonElement>("[data-sheet]")!.onclick = () => { close(); shortcutSheet(); };
};

// A dialog in the dock replaces the code while it is open (docs/10).
const docked = () => {
  const dialog = ["feature-panel", "sketch-panel", "ask-panel", "project-panel"].some((id) => !$(id).hidden);
  if (dialog && notes.listOpen) notes.closeList(); // a dialog takes the dock from the notes list
  document.body.classList.toggle("docked", dialog || notes.listOpen);
};
new MutationObserver(docked).observe($("dock"), { subtree: true, attributes: true, attributeFilter: ["hidden"] });

// --- Start-up: the last workspace, the examples, or the start page ---------------------------------------------------------

async function showStart() {
  document.body.classList.add("no-workspace");
  crumb();
  const recents = (await recentFolders()).slice(0, 4);
  const el = $("start");
  el.innerHTML = `<div class="drop"></div><div class="welcome"><h1>Welcome to CAAD</h1><p>Parts are build123d code in a folder on your computer. Pick where to work:</p>
    <div class="choices"><button class="choice primary" data-pick${canOpenFolders() ? "" : " disabled"}>${icon("folderOpen")}<b>Open a folder</b><span>${canOpenFolders()
      ? "A folder with CAAD projects, a single project, or any folder to start one in. You can also drop a folder here." : esc(folderProblem() ?? "")}</span></button>
    <button class="choice" data-examples>${icon("lock")}<b>Explore the examples</b><span>Bundled parts to look at and change. Edits stay in the page.</span></button></div>
    ${recents.length ? `<div class="recent"><div class="h">Recent</div>${recents.map((r, i) => `<button data-recent="${i}">${icon("folder")}<b>${esc(r.name)}</b>${r.projects ? `<small>${r.projects} project${r.projects === 1 ? "" : "s"}</small>` : ""}<span class="go">Reconnect</span></button>`).join("")}</div>` : ""}</div>`;
  el.hidden = false;
  el.querySelector<HTMLButtonElement>("[data-pick]")!.onclick = () => switchWorkspace({ pick: true });
  el.querySelector<HTMLButtonElement>("[data-examples]")!.onclick = () => switchWorkspace({ examples: true });
  el.querySelectorAll<HTMLButtonElement>("[data-recent]").forEach((b) => { b.onclick = () => switchWorkspace({ recent: recents[Number(b.dataset.recent)] }); });
  showTimeline();
  refreshCommands();
}

// Drop a folder on the page to open it.
$("view").addEventListener("dragover", (e) => { if (e.dataTransfer?.types.includes("Files")) { e.preventDefault(); $("start").classList.add("dragging"); } });
$("view").addEventListener("dragleave", () => $("start").classList.remove("dragging"));
$("view").addEventListener("drop", async (e) => {
  $("start").classList.remove("dragging");
  const item = [...(e.dataTransfer?.items ?? [])].find((i) => i.kind === "file");
  if (!item || !("getAsFileSystemHandle" in item)) return;
  e.preventDefault();
  const handle = await (item as DataTransferItem & { getAsFileSystemHandle(): Promise<FileSystemHandle | null> }).getAsFileSystemHandle();
  if (handle?.kind !== "directory") { say("Drop a folder to open it as a workspace.", true); return; }
  const dir = handle as FileSystemDirectoryHandle;
  if ((await dir.requestPermission({ mode: "readwrite" })) !== "granted") return;
  const ws = await reopen(dir);
  if (ws) setWorkspace(ws, dir);
});

async function startUp() {
  const last = remember("caad.last");
  if (last === "examples") return setWorkspace(examples());
  if (last === "folder") {
    const [r] = await recentFolders();
    if (r && (await canReopen(r.handle))) { const ws = await reopen(r.handle); if (ws) return setWorkspace(ws, r.handle); }
  }
  showStart();
}
crumb();
startUp();

// For tests and debugging in the console.
Object.assign(window, { caad: { editor, viewer, kernel, state, rebuild, openPart, applyCode, agents, sketcher, notes, startSketch, editFeature, featureDialog,
  version: VERSION, regionPicker: () => regionPicker, files, history, refresh: refreshBrowser, undo, redo, commands: { run, command, currentMode, tooltip }, lastMessage, setWorkspace, examples, setTab } });
