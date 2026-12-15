// The agent's tools, answered by the page. Definitions (names, schemas) are in ../../bridge/tools.json.
import { text, type ToolHandler, type ToolResult } from "./agent";
import type { BuildResult, Feature, Kernel, Region, RenderSection, SelectInfo, SnippetParts } from "./kernel";
import { describeAnchor, type Note, type Notes } from "./notes";
import { projectOf, solidParts, type ProjectFile, type Workspace, type WorkspaceIndex } from "./project";
import type { Pick, RenderView, Viewer } from "./viewer";
import { VERSION, versionedUrl } from "./version";

export interface App {
  kernel: Kernel;
  viewer: Viewer;
  /** The open design's notes for the agent (docs/12). */
  notes: Notes;
  workspace(): Workspace | null;
  index(): WorkspaceIndex; // its projects and their files by kind
  path(): string | null;
  result(): BuildResult | null;
  selection(): SelectInfo[];
  openPart(path: string, rollback?: number | null): Promise<BuildResult | null>;
  /** Save new source for a part, show it and rebuild. */
  applyCode(path: string, code: string): Promise<BuildResult | null>;
  note(message: string | null): void;
  /** Export the open design, or one of its parts, as STEP or STL into its project's exports/ (docs/08, Export). */
  exportPart(format: "step" | "stl", part?: string): Promise<{ paths: string[]; bytes: number; summary: NonNullable<BuildResult["summary"]>; skipped: string[] }>;
  /** The open part's source as the user sees it. */
  source(): string;
}

const KERNEL_WAIT_MS = 100_000;
const fmt = (n: number) => +n.toFixed(2);

export function describeBuild(path: string, r: BuildResult | null): string {
  if (!r) return `${path}: superseded by a newer build — call get_timeline.`;
  const lines: string[] = [];
  if (r.ok) lines.push(`${path}: built OK in ${r.times.build} s.`);
  else if (r.error?.feature != null) {
    lines.push(`${path}: FAILED at feature ${r.error.feature} (line ${r.error.line}): ${r.error.message}`);
    lines.push("The view shows the part as it was before that feature.");
  } else lines.push(`${path}: FAILED${r.error?.line ? ` at line ${r.error.line}` : ""}: ${r.error?.message}`);
  const s = r.summary;
  if (s) {
    const [x0, y0, z0, x1, y1, z1] = s.bbox;
    const parts = r.mesh?.parts ?? [];
    const what = parts.length > 1 ? `${parts.length} parts (${parts.map((p) => p.name).join(", ")})` : s.type;
    lines.push(`${what}: ${s.volume != null ? `volume ${fmt(s.volume)} mm³, ` : ""}${s.faces} faces, ${s.edges} edges; ` +
      `size ${fmt(x1 - x0)} × ${fmt(y1 - y0)} × ${fmt(z1 - z0)} mm (X ${fmt(x0)}…${fmt(x1)}, Y ${fmt(y0)}…${fmt(y1)}, Z ${fmt(z0)}…${fmt(z1)})`);
  }
  const feats = r.timeline?.features ?? [];
  if (feats.length) {
    const many = (r.timeline?.parts.length ?? 0) > 1;
    lines.push(many ? `Timeline of the parts ${r.timeline!.parts.map((p) => `'${p.name}'${p.empty ? " (no solid yet)" : ""}`).join(", ")} (each feature's part in brackets):`
      : `Timeline${r.timeline?.part ? ` of '${r.timeline.part}'` : ""}:`);
    for (const f of feats) {
      const notes = [f.name && `as ${f.name}`, f.refs.length && `uses ${f.refs.join(", ")}`,
        f.pending?.length && `uses pending sketch ${f.pending.join(", ")}`, f.sketch && sketchStatus(f.sketch)].filter(Boolean).join("; ");
      lines.push(`  ${f.index}  L${f.line}${f.end > f.line ? `-${f.end}` : ""}  ${f.status.padEnd(11)} ${f.kind.padEnd(9)} ${many ? `[${f.part}] ` : ""}${f.label}${notes ? `  (${notes})` : ""}`);
    }
  }
  return lines.join("\n");
}

/** A constrained sketch's state, for the timeline and the agent. */
export function sketchStatus(s: NonNullable<Feature["sketch"]>): string {
  const dof = s.dof === undefined ? "" : s.dof === 0 ? "fully constrained" : `${s.dof} degree${s.dof === 1 ? "" : "s"} of freedom left`;
  return [dof, s.message].filter(Boolean).join(". ");
}

export function makeTools(app: App): Record<string, ToolHandler> {
  const needProject = () => {
    const p = app.workspace();
    if (!p) throw new Error("No folder is open in CAAD. Ask the user to open a folder (or the examples).");
    return p;
  };
  const needKernel = async () => {
    if (!(await app.kernel.whenReady(KERNEL_WAIT_MS))) throw new Error("The CAD kernel is still loading in the browser. Try again in a moment.");
  };
  const needPart = () => {
    if (!app.path() || !app.result()) throw new Error("No part is open. Use open_part, or ask the user to pick one.");
  };
  let guide: string | null = null;
  const projectFiles = async (path: string): Promise<Record<string, string> | null> => {
    const ws = app.workspace();
    if (!ws) return null;
    const project = projectOf(app.index(), path);
    if (!project) return null;
    const files: Record<string, string> = {};
    for (const f of app.index().projects.flatMap((p) => p.files)) {
      if (!f.path.endsWith(".py") || (project.root && !f.path.startsWith(project.root + "/"))) continue;
      try {
        files[project.root ? f.path.slice(project.root.length + 1) : f.path] = await ws.read(f.path);
      } catch { /* removed since scan */ }
    }
    return files;
  };
  /** The part files a snippet loads with load_part("<workspace path>"): read here, built by the kernel. */
  const snippetParts = async (code: string): Promise<SnippetParts> => {
    const parts: SnippetParts = {};
    const ws = app.workspace();
    if (!ws) return parts;
    const index = app.index();
    const known = new Set([...index.projects.flatMap((p) => p.files), ...index.loose].map((f) => f.path));
    for (const [, path] of code.matchAll(/load_part\(\s*(?:r|f)?["']([^"'\n]+)["']/g)) {
      if (parts[path] || !known.has(path)) continue; // unknown: the kernel says so, listing the files it has
      try { parts[path] = { src: await ws.read(path), files: (await projectFiles(path)) ?? {} }; } catch { /* the kernel says it's missing */ }
    }
    return parts;
  };

  const notesStatus = () => {
    if (!app.notes.open) return "none (no design open)";
    const { open, unread } = app.notes.counts();
    return open ? `${open} open on this design${unread ? `, ${unread} you haven't read: call get_notes` : ""}` : "none open";
  };
  const needNotes = () => {
    needPart();
    if (!app.notes.open) throw new Error("No design is open.");
  };
  /** A note for the agent: who, status, text, what it points at with fresh verified selectors, its thread. */
  const describeNote = async (note: Note, inPicture: boolean | undefined): Promise<string[]> => {
    const where = note.point ? `(${note.point.map(fmt).join(", ")})` : "";
    const moved = note.part && app.viewer.placement(note.part) ? " (as drawn; its mates show the part moved)" : "";
    const out = [
      `#${note.n} · ${note.author === "agent" ? "yours" : "from the user"} · ${note.status}${note.author === "user" && !note.read ? " · new" : ""}` +
        `${note.changed ? " · changed" : ""}${note.gone ? " · its part is gone" : ""}` +
        `${inPicture === false ? " · not in the picture" : ""}${app.viewer.isHidden(note.part) ? " · its part is hidden" : ""}`,
      note.text ? `  "${note.text}"` : `  (no text: the user ${note.strokes?.length ? "drew this" : "points here"})`,
      `  On ${describeAnchor(note)}${where ? ` at ${where}` : ""}${moved}`,
    ];
    if (note.strokes?.length) out.push(`  Drawn with ${note.strokes.length} stroke${note.strokes.length > 1 ? "s" : ""} on the model (in the picture${note.view ? "; a picture of the view it was drawn in follows when that differs" : ""}); the geometry below is what the strokes pass over or enclose. The point is where the last stroke ends.`);
    if (note.changed) out.push(`  The geometry it pointed at changed in an edit${note.was?.length ? ` (it was ${note.was.map((a) => `${a.kind} ${a.selector}`).join(", ")})` : ""}: it is on the nearest ${note.anchors[0]?.kind ?? "geometry"} to its point now.`);
    if (note.gone) out.push(`  Its part ${note.part} isn't in the design any more.`);
    for (const a of note.anchors) {
      let indices: number[] = [];
      try { indices = (await app.kernel.resolve(a.kind, a.selector)).value; } catch { /* the model changed meanwhile */ }
      if (!indices.length) { out.push(`  Its ${a.kind} selector ${a.selector} picks nothing in the model now (the model changed); the point is where it was.`); continue; }
      const info = await app.kernel.select(a.kind, indices);
      for (const it of info.items) { const { kind, index, ...props } = it; void index; out.push(`  ${kind}: ${JSON.stringify(props)}`); }
      out.push(`  Selectors (verified against the model; best first${info.selectors.some((x) => x.fragile) ? "; 'position-based' may pick other geometry after edits" : ""}):`);
      for (const x of info.selectors) out.push(`    ${x.expr}${x.fragile ? "   # position-based" : ""}`);
    }
    for (const r of note.thread) out.push(`  ${r.author === "agent" ? "You" : "User"}: ${r.text}`);
    return out;
  };

  return {
    async get_status() {
      const p = app.workspace();
      const index = app.index();
      const path = app.path();
      const project = path ? projectOf(index, path) : undefined;
      return text([
        `CAAD page: ${location.origin} (version ${VERSION.label})`,
        `Workspace: ${p ? `${p.name}${p.writable ? "" : " (examples: read-only, edits stay in the browser)"}, ${index.projects.length} project(s)` : "none open"}`,
        `Open part: ${path ?? "none"}${project ? ` (project ${project.root || "at the workspace root"})` : path ? " (in no project)" : ""}`,
        `CAD kernel: ${app.kernel.ready ? "ready" : "loading (takes about a minute after the page opens)"}`,
        `Selection: ${app.selection().flatMap((s) => s.items).length} item(s)`,
        `Notes from the user: ${notesStatus()}`,
      ].join("\n"));
    },

    async build123d_guide({ topic }: { topic?: string }) {
      guide ??= await (await fetch(versionedUrl("agent/guide.md"))).text();
      const sections = guide.split(/\n(?=## )/);
      const toc = sections.slice(1).map((s) => "- " + s.split("\n")[0].slice(3)).join("\n");
      if (!topic) return text(`${sections[0].trim()}\n\nSections (call again with topic, or 'all'):\n${toc}`);
      if (topic.toLowerCase() === "all") return text(guide);
      const hit = sections.find((s) => s.split("\n")[0].toLowerCase().includes(topic.toLowerCase()));
      return hit ? text(hit) : text(`No section '${topic}'. Sections:\n${toc}`, true);
    },

    async api_help({ name }: { name: string }) {
      await needKernel();
      return text((await app.kernel.apiHelp(name)).value);
    },

    async run_snippet({ code }: { code: string }) {
      await needKernel();
      const r = await app.kernel.snippet(code, await snippetParts(code));
      const parts = [];
      if (r.output) parts.push(`Output:\n${r.output}`);
      if (r.value != null) parts.push(`Value:\n${typeof r.value === "string" ? r.value : JSON.stringify(r.value, null, 1)}`);
      if (r.error) parts.push(`Error: ${r.error}`);
      return text(parts.join("\n\n") || "(no output)", !!r.error);
    },

    async list_parts() {
      needProject();
      const { projects, loose } = app.index();
      const kinds = { design: "Designs (files with one or more parts)", shared: "Shared code (importable by the project's designs)", import: "Imports (STEP files a design can insert)", export: "Exports", print: "Print" } as const;
      const line = (f: ProjectFile) => {
        const parts = f.kind !== "design" ? [] : f.path === app.path() ? solidParts(app.source()) : f.parts ?? [];
        return `${f.path}${parts.length ? `  (${parts.length === 1 ? "part" : "parts"}: ${parts.join(", ")})` : ""}`;
      };
      const lines: string[] = [];
      for (const p of projects) {
        lines.push(`Project ${p.root || "(the workspace folder)"}${p.root ? "/" : ""}: designs go in ${p.root ? `${p.root}/` : ""}designs/`);
        for (const [kind, label] of Object.entries(kinds)) {
          const files = p.files.filter((f) => f.kind === kind);
          if (files.length) lines.push(`  ${label}:`, ...files.map((f) => `    ${line(f)}`));
        }
      }
      if (loose.length) lines.push("In no project:", ...loose.map((f) => `  ${line(f)}`));
      return text(lines.length ? lines.join("\n") : "No CAAD projects or build123d files here yet. Ask the user to create a project (New project), or create one with write_part.");
    },

    async edit_feature({ feature, changes, path }: { feature: number; changes: Record<string, string | null>; path?: string }) {
      needProject();
      await needKernel();
      if (path && path !== app.path()) await app.openPart(path);
      needPart();
      const feats = app.result()!.timeline?.features ?? [];
      const f = feats[feature];
      if (!f) throw new Error(`There is no feature ${feature}; get_timeline lists them (0 = the first).`);
      if (f.tier === "code") throw new Error(`Feature ${feature} (${f.label}) is plain code, not a feature with arguments: use edit_part.`);
      const src = await app.kernel.placeOnto(await app.kernel.patchFeature(app.source(), feature, f.kind, changes), feature, app.source());
      const r = await app.applyCode(app.path()!, src);
      const g = r?.timeline?.features[feature] ?? f; // its lines now (changing its part moves it)
      const line = src.split("\n").slice(g.line - 1, g.end).join("\n");
      return text(`Feature ${feature} is now:\n${line}\n\n${describeBuild(app.path()!, r)}`, !!r && !r.ok);
    },

    async export_part({ format, path, part }: { format: "step" | "stl"; path?: string; part?: string }) {
      needProject();
      await needKernel();
      if (path && path !== app.path()) await app.openPart(path);
      needPart();
      const r = await app.exportPart(format, part);
      const [x0, y0, z0, x1, y1, z1] = r.summary.bbox;
      const what = part ? `the part ${part} as drawn` : format === "step" ? "the whole design in one file, each part named" : "one file per part";
      const left = r.skipped.length ? `\nLeft out (no solid): ${r.skipped.join(", ")}.` : "";
      return text(`Exported ${r.paths.join(", ")}: ${format.toUpperCase()}, ${Math.ceil(r.bytes / 1000)} kB; ${what} (all features), ` +
        `${fmt(x1 - x0)} × ${fmt(y1 - y0)} × ${fmt(z1 - z0)} mm.${left}`);
    },

    async read_part({ path }: { path: string }) {
      const src = await needProject().read(path);
      const width = String(src.split("\n").length).length;
      return text(src.split("\n").map((l, i) => `${String(i + 1).padStart(width)} | ${l}`).join("\n"));
    },

    async write_part({ path, code }: { path: string; code: string }) {
      needProject();
      if (!path.endsWith(".py")) throw new Error("Part files are Python files: the path must end in .py");
      await needKernel();
      return text(describeBuild(path, await app.applyCode(path, code)));
    },

    async edit_part({ path, old_text, new_text }: { path: string; old_text: string; new_text: string }) {
      const src = await needProject().read(path);
      const count = src.split(old_text).length - 1;
      if (count !== 1) throw new Error(count ? `old_text occurs ${count} times in ${path}; include more context so it is unique.` : `old_text was not found in ${path}. Use read_part to see the current code.`);
      await needKernel();
      return text(describeBuild(path, await app.applyCode(path, src.replace(old_text, () => new_text))));
    },

    async open_part({ path, rollback }: { path: string; rollback?: number }) {
      needProject();
      await needKernel();
      return text(describeBuild(path, await app.openPart(path, rollback ?? null)));
    },

    async get_timeline() {
      needPart();
      return text(describeBuild(app.path()!, app.result()));
    },

    async get_selection() {
      needPart();
      const infos = app.selection();
      if (!infos.length) return text("Nothing is selected. Ask the user to click faces or edges in the view (Shift-click for more).");
      const out = [`In ${app.path()}:`];
      for (const info of infos) {
        for (const it of info.items) {
          const { kind, index, ...props } = it;
          void index;
          out.push(`- ${kind}: ${JSON.stringify(props)}`);
        }
        out.push(`  Selectors (verified against the model; best first${info.selectors.some((s) => s.fragile) ? "; 'position-based' may pick other geometry after edits" : ""}):`);
        for (const s of info.selectors) out.push(`    ${s.expr}${s.fragile ? "   # position-based" : ""}`);
      }
      return text(out.join("\n"));
    },

    async highlight({ selector, note }: { selector: string; note?: string }) {
      needPart();
      if (!selector.trim()) { app.viewer.highlight([]); app.note(null); return text("Highlight cleared."); }
      await needKernel();
      const r = await app.kernel.highlightIndices(selector);
      if (r.error) throw new Error(r.error);
      const picks: Pick[] = [
        ...(r.faces ?? []).map((index) => ({ kind: "face" as const, index, type: "", point: [0, 0, 0] as [number, number, number] })),
        ...(r.edges ?? []).map((index) => ({ kind: "edge" as const, index, type: "", point: [0, 0, 0] as [number, number, number] })),
      ];
      app.viewer.highlight(picks);
      app.note(note ?? null);
      const n = (k: number, w: string) => (k ? `${k} ${w}${k > 1 ? "s" : ""}` : "");
      const what = [n(r.faces?.length ?? 0, "face"), n(r.edges?.length ?? 0, "edge")].filter(Boolean).join(" and ");
      return text(what ? `Highlighted ${what} in blue for the user.` : "The selector matched nothing in the shown part.", !what);
    },

    async get_notes({ all = false }: { all?: boolean } = {}): Promise<ToolResult> {
      needNotes();
      await needKernel();
      const notes = app.notes.all.filter((x) => all || x.status === "open");
      const { open } = app.notes.counts();
      const resolved = app.notes.all.length - open;
      if (!notes.length) return text(`No ${all ? "" : "open "}notes on ${app.path()}${!all && resolved ? ` (${resolved} resolved: all=true lists them)` : ""}. The user adds them with the Note tool (C) or by right-clicking the part.`);
      const marks = app.notes.pinMarks(notes);
      const picture = app.viewer.renderImage("current", 800, 600, marks);
      const shown = new Map(marks.map((m) => [m.n, m.shown]));
      // Drawn notes: also the view each was drawn in, when it differs from the user's now (at most three).
      const now = app.viewer.cameraView();
      const dir = (v: { position: number[]; target: number[] }) => { const d = v.position.map((x, i) => x - v.target[i]); const l = Math.hypot(...d) || 1; return d.map((x) => x / l); };
      const extra: { n: number; data: string }[] = [];
      for (const note of notes) {
        const view = note.strokes?.length ? app.notes.shownView(note) : null;
        if (!view || extra.length >= 3) continue;
        const [a, b] = [dir(view), dir(now)];
        if (shown.get(note.n) && a[0] * b[0] + a[1] * b[1] + a[2] * b[2] > Math.cos(Math.PI / 12)) continue; // much the same view
        extra.push({ n: note.n, data: app.viewer.renderImage(view, 800, 600, marks.filter((m) => m.n === note.n)) });
      }
      const out = [`Notes on ${app.path()}: ${open} open${resolved ? `, ${resolved} resolved` : ""}. The user sees each as a numbered pin (drawn notes also as strokes); the first picture is their view with the pins.`,
        "Points are in the code's coordinates. Answer with reply_note (resolve=true when done); ask with add_note.", ""];
      for (const note of notes) out.push(...(await describeNote(note, shown.get(note.n))), "");
      app.notes.markRead(notes.map((x) => x.n));
      return { content: [{ type: "image", data: picture, mimeType: "image/png" },
        ...extra.flatMap((x) => [{ type: "text" as const, text: `Note ${x.n} in the view the user drew it in:` }, { type: "image" as const, data: x.data, mimeType: "image/png" }]),
        { type: "text", text: out.join("\n").trimEnd() }] };
    },

    async reply_note({ number, text: answer, resolve = false }: { number: number; text: string; resolve?: boolean }) {
      needNotes();
      if (!app.notes.get(number)) throw new Error(`There is no note ${number} on ${app.path()}. get_notes lists them.`);
      if (!answer?.trim() && !resolve) throw new Error("Give a text, or resolve=true.");
      app.notes.reply(number, "agent", answer ?? "", resolve);
      return text(`${answer?.trim() ? "Answered" : "Resolved"} note ${number}${answer?.trim() && resolve ? " and resolved it" : ""}: the user sees it on the note's pin.`);
    },

    async add_note({ text: words, selector, point }: { text: string; selector?: string; point?: [number, number, number] }) {
      needNotes();
      if (!words?.trim()) throw new Error("A note needs a text.");
      if (!selector && !point) throw new Error("Give a selector (the geometry the note is about), a point, or both.");
      await needKernel();
      let anchors: Note["anchors"] = [], part: string | null = null, at = point ?? null;
      if (selector) {
        const r = await app.kernel.highlightIndices(selector);
        if (r.error) throw new Error(r.error);
        const infos = [];
        if (r.faces?.length) infos.push(await app.kernel.select("face", r.faces));
        if (r.edges?.length) infos.push(await app.kernel.select("edge", r.edges));
        if (!infos.length) throw new Error("The selector picks nothing in the shown model.");
        anchors = app.notes.anchorsFrom(infos);
        const first = infos[0].items[0];
        part = typeof first.part === "string" ? first.part : null;
        if (!at) {
          const v = (k: string) => first[k] as [number, number, number] | undefined;
          const [s, e] = [v("start"), v("end")];
          at = first.kind === "face" ? v("center") ?? null : first.type === "LINE" && s && e ? [(s[0] + e[0]) / 2, (s[1] + e[1]) / 2, (s[2] + e[2]) / 2] : s ?? null;
        }
      }
      const note = app.notes.create({ author: "agent", text: words.trim(), part, point: at, anchors });
      return text(`Added note ${note.n} for the user (a violet pin${at ? ` at (${at.map(fmt).join(", ")})` : ""}${part ? ` on ${part}` : ""}). Their answers show in get_notes.`);
    },

    async render(args: { view?: RenderView; width?: number; height?: number; path?: string; snippet?: string; section?: RenderSection; region?: Region; zoom?: number }): Promise<ToolResult> {
      const { view = "current", width = 800, height = 600, path, snippet, region, zoom = 1 } = args;
      const w = Math.min(Math.max(width, 64), 2000), h = Math.min(Math.max(height, 64), 2000);
      if (path && snippet) throw new Error("Use either path or snippet, not both.");
      // A section keeps the half whose cut faces the camera.
      const section = args.section && { ...args.section, keep: app.viewer.sectionKeep(args.section.plane, view) };
      const opts = { view, width: w, height: h, region, zoom };
      const what = [section && `section ${section.plane}${section.offset ? ` ${section.offset > 0 ? "+" : ""}${section.offset} mm` : ""}, cut faces as a flat fill`, region && "region", zoom !== 1 && `zoom ${zoom}`].filter(Boolean).join(", ");
      const shot = (data: string, label: string, note = "") => ({ content: [
        { type: "image" as const, data, mimeType: "image/png" },
        { type: "text" as const, text: `${label}, view: ${view}${what ? ` (${what})` : ""}${note}` },
      ] });
      if (path) {
        await needKernel();
        const ws = needProject();
        const src = await ws.read(path);
        const r = await app.kernel.renderPart(src, path, (await projectFiles(path)) ?? {}, section, region);
        if (!r.ok || !r.meshes.length) throw new Error(`${path}: ${r.error?.message ?? (section ? "nothing on the kept side of the section" : "it did not build")}`);
        return shot(app.viewer.renderMeshes(r.meshes, opts), path, " — offscreen; the user's view is unchanged");
      }
      if (snippet || section || region || zoom !== 1) {
        await needKernel();
        if (!snippet) needPart();
        const code = snippet ?? "_caad_parts"; // the open design: each part on its own, in its colour in the view
        const r = await app.kernel.renderSnippet(code, await snippetParts(code), section, region);
        if (!r.meshes.length) throw new Error(section ? "Nothing is left on the kept side of the section: change its offset." : "The snippet returned no non-empty shapes to render.");
        const label = snippet ? `snippet: ${r.meshes.length} shape${r.meshes.length === 1 ? "" : "s"}${r.meshes.length > 1 ? ", each in its own colour, in order: orange, mediumseagreen, hotpink, gold, lightslategray, coral, yellowgreen, tan, indianred, silver" : ""}` : app.path()!;
        const colors = snippet ? undefined : app.viewer.partColorList;
        return shot(app.viewer.renderMeshes(r.meshes, { ...opts, colors }), label, (r.output ? `\nSnippet output:\n${r.output}` : ""));
      }
      needPart();
      return { content: [
        { type: "image", data: app.viewer.renderImage(view, w, h), mimeType: "image/png" },
        { type: "text", text: `${app.path()}, view: ${view}${app.result()?.upto != null && app.result()!.upto! < (app.result()!.timeline?.features.length ?? 0) - 1 ? ` (rolled back to feature ${app.result()!.upto})` : ""}` },
      ] };
    },
  };
}
