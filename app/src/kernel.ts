// Client for the kernel worker. Builds: only the latest pending one is kept, so when edits come in
// faster than rebuilds, intermediate states are skipped. Calls (selection queries) run in order.
// Every answer carries `gen`, the number of builds done, so answers about an older model can be ignored.

import { SITE_ROOT } from "./site";

/** A part of the design (docs/08): `solid` once a feature can make a solid (it is listed), `empty` when it has none at the bar yet. */
export type TimelinePart = { name: string | null; line: number; solid?: boolean; empty?: boolean };

export type Mesh = {
  positions: Float32Array;
  indices: Uint32Array;
  faces: [number, number][]; // [first index, index count] per face
  face_types: string[];
  edges: { points: Float32Array; type: string }[];
  bbox: number[];
  owners?: number[]; // per face: the feature that made it (-1: none known), for hovering a timeline row
  /** Each part's name and its [first, count] of faces and edges: parts' faces and edges are numbered part after part (docs/08). */
  parts?: { name: string | null; faces: [number, number]; edges: [number, number] }[];
  /** Faces on a section's cut (offscreen renders only), drawn in their own shade. */
  cut?: number[];
  /** Offscreen renders: the shape it is of, in the list rendered (a section leaves out shapes with nothing kept). */
  shape?: number;
};

export type Feature = {
  index: number; line: number; end: number; label: string; kind: string;
  status: "ok" | "error" | "skipped" | "rolled-back";
  /** type: tailored dialog; call: generic dialog from the signature; code: edited as text (docs/05). */
  tier: "type" | "call" | "code";
  name: string | null; // `with BuildSketch() as name`
  refs: string[]; // names of earlier features it uses
  part: string | null; // the part whose block holds it (docs/08)
  mate?: { type: string; a: string | null; b: string | null }; // a mate or place row: the parts it names (docs/08)
  on?: string | null; // a sketch or plane: the part whose face it is on (none for XY, XZ, YZ)
  implicit?: boolean; // a sketch that adds its faces to the pending ones
  constrained?: boolean; // a constrained sketch (opens in the sketch editor; plain ones are converted first)
  points?: number; // a constrained sketch's drawn points: where points(sketch) puts holes
  pending?: string[]; // the pending sketches an extrude without a sketch uses
  sketch?: { dof?: number; message?: string }; // a constrained sketch: degrees of freedom left (none without a solver)
};

/** A dialog field with the argument's expression (Python's None arrives as undefined) and its value. */
export type FeatureField = {
  name: string; label: string;
  type: "number" | "choice" | "bool" | "sketch" | "edges" | "faces" | "plane" | "expr" | "flip" | "name"; // name: a Python name, not an expression (a new part's)
  of?: string; template?: string; // flip: the expression is template with {} = field `of`'s expression; pick: {} = the selection
  pick?: "face" | "any"; // a choice that can also take the face (any: one edge or face) selected in the view (through template)
  inward?: Record<string, string[]>; // flip, when field `of` holds the part's faces: on while these fields have one of these expressions
  auto?: string[]; // a mate's reverse: suggested (mateReverse) when these fields change, until the user sets it
  options?: { expr?: string; label: string }[];
  show_if?: Record<string, string | string[] | null>; // a list: one of them
  hide_if?: Record<string, string | string[] | null>; // hidden (and not written) while these fields have these expressions
  prefill?: string; // set when the field is shown without an expression (a new part's name: partN)
  extra?: boolean; // not one of the feature type's own fields
  placeholder?: string; // shown when empty ("through all" for a hole's depth)
  note?: string; // a checkbox's explanation, shown under the fields while it is ticked
  pseudo?: boolean; // not a call argument (a hole's type and position, an extrude's part)
  required: boolean;
  default?: string;
  expr?: string;
  value?: string;
  error?: string;
};

export type FeatureDetail = {
  index: number; kind: string; tier: Feature["tier"]; label: string; name?: string; pending: string[];
  sketches: string[]; // named sketches before this feature, for a sketch field
  call?: string; fields?: FeatureField[]; gen: number;
};

export type Value = { value?: string; error?: string };
/** A part of another design of the project, or a STEP file in its imports/ (whole, or some of its bodies). */
export type ImportSource = { module: string; part: string } | { step: string; bodies?: (string | number)[] };
export type ImportChoices = {
  designs: { path: string; module: string; name: string; parts: string[]; loop?: string }[];
  steps: string[];
};

/** A constrained sketch as the sketch editor sees it (caad_kernel.py: _sketch_model; Python's None arrives as undefined). */
export type SketchEntity = {
  id: string; kind: "point" | "line" | "circle" | "arc";
  ref?: string; // how code refers to it ("rect1.corners[0]"); none: it can't be constrained from the editor
  stmt?: number; // the block statement that made it
  construction: boolean;
  reference?: boolean; // part geometry brought in with c.project: fixed
  hidden?: boolean; // a helper of an operation (a fillet's or pattern's spokes): not drawn
  x?: number; y?: number; fixed?: boolean; // point
  p1?: string; p2?: string; // line: point ids
  c?: string; r?: number; s?: string; e?: string; // circle, arc: centre (and ends) as point ids, radius
};
export type SketchConstraint = {
  id: string; type: string; // PlaneGCS type
  method?: string; // the caad call (c.length…); none: built into a shape
  stmt?: number; text: string; builtin: boolean; involves: string[];
  dim?: { expr: string; value: number }; // a dimension: its expression and value (degrees for angles)
};
export type SketchModel = {
  entities: SketchEntity[]; constraints: SketchConstraint[];
  primitives: Record<string, unknown>[]; // PlaneGCS primitives, for solving while dragging
  dof?: number; conflicting: string[]; problem?: string; error?: { line?: number; message: string };
  c: string; statements: SketchStatement[];
  plane?: string; name?: string; // from sketchOpen
  on?: string | null; // from sketchOpen: the part whose face it is on
  params?: { name: string; value: number }[]; // from sketchOpen: the part's numeric parameters
};
/** A statement of the sketch's block; `call`: a c.<method>(...) call's arguments as code. */
export type SketchStatement = {
  line: number; end: number; text: string;
  call?: { method: string; args: string[]; kwargs: Record<string, string> };
};
export type SketchAction =
  | { op: "add"; kind: "point" | "line" | "polyline" | "circle" | "arc" | "rectangle" | "polygon" | "project"; args: unknown[]; close?: boolean; construction?: boolean }
  | { op: "add"; kind: "fillet" | "mirror" | "linear_pattern" | "circular_pattern"; args: (string | number | string[])[]; angle?: string | number }
  | { op: "arg"; stmt: number; arg: number | string; expr: string }
  | { op: "trim"; entity: string; at: [number, number] }
  | { op: "constrain"; kind: string; refs: string[]; value?: string | number }
  | { op: "dimension"; constraint: string; expr: string }
  | { op: "move"; points: Record<string, [number, number]>; circles?: Record<string, number> }
  | { op: "delete"; entities: string[]; constraints: string[] };

/** A sketch no feature uses yet, as drawn; the view shows it where the part it is `on` is now (docs/08). */
export type SketchOutline = { name: string; index: number; on?: string | null; edges: { points: Float32Array }[]; points: number[] /* drawn points, x y z… */;
  /** Its regions, to select in the view (`at`: a point inside, in the sketch's own coordinates, for regions()). */
  regions?: { at: [number, number]; triangles: number[]; lines: number[] }[] };
/** A region of a sketch, to pick in the view: `at` is a point inside it in the sketch's coordinates (for regions()). */
export type SketchRegion = { at: [number, number]; selected: boolean; triangles: number[] /* x y z per corner */; lines: number[] /* segments */ };
export type SketchRegions = { name: string | null; regions: SketchRegion[] };
/** A plane feature as a square: 4 corners, x y z… As drawn, `on` as for a sketch. */
export type PlaneOutline = { name: string; index: number; on?: string | null; corners: number[] };

export type BuildResult = {
  ok: boolean;
  timeline: { part: string | null; parts: TimelinePart[]; block_line: number | null; features: Feature[] } | null;
  upto: number | null;
  error: { feature: number | null; line: number | null; message: string } | null;
  mesh: Mesh | null;
  /** Named sketches no feature uses yet (up to the rollback bar): drawn as outlines. */
  /** The parts' colours from the code's color() rows (docs/08, Colours). */
  colors?: Record<string, string>;
  sketches: SketchOutline[];
  /** Plane features no feature uses yet (up to the rollback bar). */
  planes: PlaneOutline[];
  summary: { type: string; faces: number; edges: number; bbox: number[]; volume?: number } | null;
  /** The part's number parameters (top-level assignments before its block): the parameters panel. */
  /** The design's own parameters; `derived`: its expression uses other parameters (its value follows from them). */
  params?: { name: string; expr: string; value: number; line: number; derived?: boolean }[];
  /** Parameters the design imports from its project's modules (#34), by module; `path` is the module's file in the project. */
  shared?: { module: string; path: string; params: { name: string; as: string; expr: string; value: number; line: number; derived: boolean; used_by: string[] }[] }[];
  times: { build: number; mesh: number };
  gen: number;
  preview?: boolean; // set by the page: built from unsaved source for the feature dialog
  /** Where the mates and place() rows put the parts (docs/08); none without them. */
  assembly?: Assembly | null;
};

/** A 4×4 transform, row-major. */
export type Matrix = number[];
export type Mate = {
  feature: number; kind: "fastened" | "revolute" | "slider" | "planar"; a: string; b: string;
  a_frame: Matrix; b_frame: Matrix; // each part's frame in its own (as-drawn) coordinates
  value: number; range: [number, number] | null;
  x?: number; y?: number; y_sign?: number; x_range?: [number, number] | null; y_range?: [number, number] | null; // planar: along a_frame's X and Y (times y_sign)
};
export type Assembly = {
  placements: Record<string, Matrix>;
  mates: Mate[];
  by: Record<string, { mate: number; parent: string }>; // the mate (index in mates) that places a part
  fixed: string[];
  places: Record<string, number>; // a part's place() row (feature index)
};

export type Kind = "face" | "edge";

/** export_part: the files (a part's name, or none for a design's assembly STEP), their size and what was left out. */
export type ExportResult = { files: { part?: string | null; data: Uint8Array }[]; summary: NonNullable<BuildResult["summary"]>; skipped: string[] };
/** What measure() gives for a selection of two or more (the angle only between flat faces or straight edges). */
export type Measures = { distance?: number; angle?: number; total_area?: number; total_length?: number };
/** A section for an offscreen render: the plane through the middle of the region (or the shapes) plus `offset`, keeping one side. */
export type RenderSection = { plane: "XY" | "XZ" | "YZ"; offset?: number; keep?: "below" | "above" };
export type Region = [number, number, number, number, number, number];
/** Part files a snippet's load_part may build: workspace path → its source and its project's .py files. */
export type SnippetParts = Record<string, { src: string; files: Record<string, string> }>;
export type RenderPartResult = {
  ok: boolean;
  timeline: { part: string | null; parts: TimelinePart[]; block_line: number | null; features: Feature[] } | null;
  upto: number | null;
  error: { feature: number | null; line: number | null; message: string } | null;
  meshes: Mesh[];
  summary: { type: string; faces: number; edges: number; bbox: number[]; volume?: number } | null;
  times: { build: number; mesh: number };
  gen: number;
};
export type RenderSnippetResult = {
  output: string;
  meshes: Mesh[];
  summaries: Array<{ type: string; faces: number; edges: number; bbox: number[]; volume?: number }>;
  gen: number;
};
export type SelectedItem = { kind: Kind; index: number; type: string; [prop: string]: unknown };
export type Selector = { expr: string; fragile: boolean };
export type SelectInfo = { items: SelectedItem[]; selectors: Selector[]; gen: number };

type Waiter = { resolve: (r: any) => void; reject: (e: Error) => void };
type PendingBuild = Waiter & { src: string; filename: string; upto: number | null; editing: number | null };

export class Kernel {
  private worker = new Worker(new URL("./kernel.worker.ts", import.meta.url), { type: "module", name: SITE_ROOT }); // see site.ts
  private nextId = 1;
  private waiting = new Map<number, Waiter>();
  private buildInflight = false;
  private pendingBuild: PendingBuild | null = null;
  ready = false;
  onStatus: (text: string) => void = () => {};
  onReady: (seconds: number) => void = () => {};
  onLog: (text: string) => void = (t) => console.log("[python]", t);

  constructor() {
    this.worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === "status") this.onStatus(m.text);
      else if (m.type === "log") this.onLog(m.text);
      else if (m.type === "failed") this.onStatus("Kernel failed to start: " + m.text);
      else if (m.type === "ready") { this.ready = true; this.onReady(m.seconds); }
      else if (m.type === "result") {
        const w = this.waiting.get(m.id);
        this.waiting.delete(m.id);
        if (m.error) w?.reject(new Error(m.error));
        else w?.resolve(m.result && typeof m.result === "object" && !Array.isArray(m.result) ? { ...m.result, gen: m.gen } : { value: m.result, gen: m.gen });
      }
    };
    this.worker.onerror = (e) => this.onStatus("Kernel error: " + (e.message || "worker failed to start"));
  }

  /** Build a part (up to feature `upto`). Resolves null if a newer request replaced this one. */
  build(src: string, filename: string, upto: number | null = null, editing: number | null = null): Promise<BuildResult | null> {
    return new Promise((resolve, reject) => {
      this.pendingBuild?.resolve(null);
      this.pendingBuild = { src, filename, upto, editing, resolve, reject };
      if (!this.buildInflight) this.sendBuild();
    });
  }

  /** Measurements between selected faces and edges: the distance and angle of two, the total area or length of several. */
  measure(picks: { kind: Kind; index: number }[]): Promise<Measures & { gen: number }> {
    return this.call("measure", [picks]);
  }

  /** Describe selected faces or edges of the current model, with verified selectors. */
  select(kind: Kind, indices: number[]): Promise<SelectInfo> {
    return this.call("select", [kind, indices]);
  }

  /** Indices a selector picks in the current model (to keep a selection across rebuilds). */
  resolve(kind: Kind, expr: string): Promise<{ value: number[]; gen: number }> {
    return this.call("resolve", [kind, expr]);
  }

  /** Run code against a copy of the open part's namespace (for the agent). */
  snippet(code: string, parts: SnippetParts = {}): Promise<{ output: string; value: unknown; error: string | null; gen: number }> {
    return this.call("snippet", [code, parts]);
  }

  /** Build and tessellate a part for offscreen rendering, without changing the open part. */
  renderPart(src: string, filename: string, files: Record<string, string>, section?: RenderSection, region?: Region): Promise<RenderPartResult> {
    return this.call("render_part", [src, filename, undefined, files, section, region]);
  }

  /** Tessellate shapes returned by a snippet's last expression (Shape or list of Shapes), sectioned when asked. */
  renderSnippet(code: string, parts: SnippetParts = {}, section?: RenderSection, region?: Region): Promise<RenderSnippetResult> {
    return this.call("render_snippet", [code, parts, section, region]);
  }

  /** Signature and docs of a build123d name, from the page's own build123d. */
  apiHelp(name: string): Promise<{ value: string; gen: number }> {
    return this.call("api_help", [name]);
  }

  /** Face and edge indices a selector picks (or an error). */
  highlightIndices(expr: string): Promise<{ faces?: number[]; edges?: number[]; error?: string; gen: number }> {
    return this.call("highlight_indices", [expr]);
  }

  /** The plane a sketch on a Plane expression or flat-face selector uses. */
  sketchPlane(expr: string): Promise<{ origin: number[]; x: number[]; y: number[]; z: number[]; error?: string; gen: number }> {
    return this.call("sketch_plane", [expr]);
  }

  /** A feature's parameters as expressions, with values in the latest run (roll back to before it first). */
  readFeature(src: string, index: number): Promise<FeatureDetail> {
    return this.call("read_feature", [src, index]);
  }

  /** Source with a feature's arguments changed ({name: expression, or null to remove}); rejects with the reason. */
  async patchFeature(src: string, index: number, kind: string, changes: Record<string, string | null>): Promise<string> {
    return (await this.call<{ value: string }>("patch_feature", [src, index, kind, changes])).value;
  }

  /**
   * Source with a new feature in canonical form after feature `after` (null: at the end, -1: first).
   * A sketch takes {plane, body} and gets the next free name skN; other kinds take the call's arguments.
   */
  insertFeature(src: string, after: number | null, kind: string, params: Record<string, unknown>): Promise<{ src: string; index: number; name?: string }> {
    return this.call("insert_feature", [src, after, kind, params]);
  }

  /** Source with a feature's name and every later use of it changed; rejects (with the reason) when the name isn't free. */
  /** Rename a part: its block, `with <part>:` and every use in the design (docs/08). */
  async renamePart(src: string, old: string, name: string): Promise<string> {
    return (await this.call<{ value: string }>("rename_part", [src, old, name])).value;
  }

  async renameFeature(src: string, index: number, name: string, old: string): Promise<string> {
    return (await this.call<{ value: string }>("rename_feature", [src, index, name, old])).value;
  }

  /** Source without a feature; rejects (with the reason) while a later feature uses it. */
  async deleteFeature(src: string, index: number): Promise<string> {
    return (await this.call<{ value: string }>("delete_feature", [src, index])).value;
  }

  /** Start editing a constrained sketch (feature `index`): its model, plane and name. Rejects if it can't be edited. */
  /** Set a parameter's expression: only that expression changes in the source. */
  async patchParam(src: string, name: string, expr: string): Promise<string> {
    return (await this.call<{ value: string }>("patch_param", [src, name, expr])).value;
  }

  sketchOpen(src: string, index: number): Promise<SketchModel> {
    return this.call("sketch_open", [src, index]);
  }

  /** Apply sketch editor actions as code edits: the new source, the sketch's model, and the names adds made. */
  sketchAction(src: string, index: number, actions: SketchAction[]): Promise<{ src: string; model: SketchModel; made: string[] }> {
    return this.call("sketch_action", [src, index, actions]);
  }

  /** Source with plain sketch `index` written as a constrained sketch (checked to give the same regions); rejects with the reason. */
  async sketchConvert(src: string, index: number): Promise<string> {
    return (await this.call<{ value: string }>("sketch_convert", [src, index])).value;
  }

  /**
   * The open part's project: {path in the project: content}, the text of its .py files (importable from its parts) and
   * the bytes of its imports/ STEP files. Designs run in the project's folder, so `import_step("imports/x.step")` works.
   */
  setProject(files: Record<string, string | Uint8Array>): Promise<unknown> {
    return this.call("set_project", [files]);
  }

  /** What *Insert part* offers the design at `path` (its path in the project): the other designs' parts, each design with why it can't be inserted (an import loop), and the STEP files in imports/ (docs/08). */
  importChoices(src: string, path: string): Promise<ImportChoices> {
    return this.call("import_choices", [src, path]);
  }

  /** A STEP file's bodies (its path in the project), each by its label or number: [] when it is one body. */
  async stepBodies(path: string): Promise<(string | number)[]> {
    return (await this.call<{ value: (string | number)[] }>("step_bodies", [path])).value;
  }

  /** Source with an imported part (or one per STEP body) in new blocks after feature `after` (null: at the end, -1: first); `names` are the new parts. */
  insertImport(src: string, after: number | null, source: ImportSource): Promise<{ src: string; index: number; names: string[] }> {
    return this.call("insert_import", [src, after, source]);
  }

  /** Another design's source after part `old` of design `module` was renamed to `name`: its import of the part follows. */
  async renameImports(src: string, module: string, old: string, name: string): Promise<string> {
    return (await this.call<{ value: string }>("rename_imports", [src, module, old, name])).value;
  }

  /** Source with a mate row after feature `after` (null: at the end): {type, a, b, angle|position…} as expressions (docs/08). */
  insertMate(src: string, after: number | null, params: Record<string, string>): Promise<{ src: string; index: number; name: string }> {
    return this.call("insert_mate", [src, after, params]);
  }

  /** Should a mate between expressions `a` and `b` get reverse=True, so that a positive value moves the second part
   * away from the first? Null: can't tell. */
  async mateReverse(type: string, a: string, b: string): Promise<boolean | null> {
    return (await this.call<{ value: boolean | null }>("mate_reverse", [type, a, b])).value ?? null;
  }

  /** Source where an extrude, revolve or hole of a sketch on another part that has moved is brought there (onto(), docs/08);
   * `was`: the source before a change (null: a new feature). */
  async placeOnto(src: string, index: number, was: string | null): Promise<string> {
    return (await this.call<{ value: string }>("place_onto", [src, index, was])).value;
  }

  /** An edge of `part` as code for a sketch on part `on`, where the view shows it. */
  async ontoExpr(expr: string, part: string | null, on: string | null): Promise<string> {
    return (await this.call<{ value: string }>("onto_expr", [expr, part ?? "", on ?? ""])).value;
  }

  /** Source with a part's color() row set to `value` (null: none, the palette's colour). */
  async setColor(src: string, part: string, value: string | null): Promise<string> {
    return (await this.call<{ value: string }>("set_color", [src, part, value ?? ""])).value;
  }

  /** Source after dragging a mate's grip ({argument: number as code}): the mate's numbers, or the design's parameter
   * that is its value; `changed`: [name, value] of what was written. Rejects with what to do instead (#63). */
  dragMate(src: string, index: number, values: Record<string, string>): Promise<{ src: string; changed: [string, string][] }> {
    return this.call("drag_mate", [src, index, values]);
  }

  /** Source where the mate in row `index` has replaced a Fastened mate between the same parts; its row now, and the rows that went. */
  replaceFastened(src: string, index: number): Promise<{ src: string; index: number; removed: number[] }> {
    return this.call("replace_fastened", [src, index]);
  }

  /** Source without the place() rows that a drag wrote and that mates now make useless, and which went. */
  dropUnusedPlaces(src: string): Promise<{ src: string; removed: { index: number; part: string }[] }> {
    return this.call("drop_unused_places", [src]);
  }

  /** Source with part `part` placed at `matrix` (16 numbers, row-major): its place() row patched or added. */
  async placePart(src: string, part: string, matrix: number[]): Promise<string> {
    return (await this.call<{ value: string }>("place_part", [src, part, matrix])).value;
  }

  /**
   * A design built from `src`, all its features (the view's model stays as it is), as STEP or STL files (docs/08):
   * with `part` that part alone; without, STEP is one assembly (one file) and STL one file per part. `skipped` names
   * parts with no solid, left out. Rejects if it doesn't build.
   */
  exportPart(src: string, filename: string, format: "step" | "stl", part?: string): Promise<ExportResult> {
    return this.call("export_part", [src, filename, format, part]); // undefined becomes None (null would be JsNull)
  }

  /** The regions of the sketch a sketch field's expression uses (sk1.sketch or regions(sk1, ...)), in the latest build. */
  sketchRegions(expr: string): Promise<SketchRegions> {
    return this.call("sketch_regions", [expr]);
  }

  /** Values of edited expressions, in the model the last readFeature saw. */
  featureValues(exprs: Record<string, string>): Promise<Record<string, Value>> {
    return this.call("feature_values", [exprs]);
  }

  /** Resolves when the kernel has loaded. */
  whenReady(timeoutMs: number): Promise<boolean> {
    if (this.ready) return Promise.resolve(true);
    return new Promise((resolve) => {
      const start = Date.now();
      const t = setInterval(() => {
        if (this.ready || Date.now() - start > timeoutMs) { clearInterval(t); resolve(this.ready); }
      }, 250);
    });
  }

  private call<T>(fn: string, args: unknown[]): Promise<T> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.waiting.set(id, { resolve, reject });
      this.worker.postMessage({ id, type: "call", fn, args });
    });
  }

  private sendBuild() {
    const p = this.pendingBuild;
    if (!p) return;
    this.pendingBuild = null;
    this.buildInflight = true;
    const id = this.nextId++;
    const done = () => { this.buildInflight = false; this.sendBuild(); };
    this.waiting.set(id, { resolve: (r) => { done(); p.resolve(r); }, reject: (e) => { done(); p.reject(e); } });
    this.worker.postMessage({ id, type: "run", src: p.src, filename: p.filename, upto: p.upto, editing: p.editing });
  }
}
