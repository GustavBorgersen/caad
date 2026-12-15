// 3D view: one mesh for all faces and one line set for all edges, with per-face/per-edge picking
// and colouring. Z is up, as in build123d.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";
import type { Mesh, PlaneOutline, SketchOutline } from "./kernel";
import { onThemeChange, reduceMotion, token } from "./theme";
import { PALETTE, partToken } from "./colors";

export type SketchPlane = { origin: number[]; x: number[]; y: number[]; z: number[] };
export type RenderView = "current" | "iso" | "front" | "back" | "top" | "bottom" | "left" | "right";
export type RenderOptions = { view?: RenderView; width?: number; height?: number; zoom?: number; region?: [number, number, number, number, number, number]; colors?: THREE.Color[] };
const VIEW_DIRS: Record<Exclude<RenderView, "current">, [number, number, number]> = {
  iso: [1, -1.2, 0.9], front: [0, -1, 0], back: [0, 1, 0], top: [0, 0, 1], bottom: [0, 0, -1], left: [-1, 0, 0], right: [1, 0, 0],
};

/** Takes over the pointer while sketching (the camera still orbits with drag, unless the tool takes it). */
export interface PointerTool {
  move(ev: PointerEvent): void;
  click(ev: PointerEvent): void;
  /** Pressed: return true to take this drag (dragging sketch geometry); the camera stays until release. */
  down?(ev: PointerEvent): boolean;
  drag?(ev: PointerEvent): void;
  /** Released after a taken drag (also when it didn't move: the tool decides whether that was a click). */
  up?(ev: PointerEvent): void;
}

/** A face or edge of the part, or a region of a sketch no feature uses yet (`sketch`, and `at`: a point inside it in
 * the sketch's own coordinates, for regions(sk1, ...)). */
/** A numbered pin to draw into a rendered picture (notes, docs/12): where it is shown, the strokes drawn with it (as
 * shown); `shown` is set by the render. */
export type PinMark = { at: THREE.Vector3; label: string; agent: boolean; resolved: boolean; strokes?: THREE.Vector3[][]; shown?: boolean };
/** A note's strokes in the view (as shown): lines on the model that it hides where they go behind it. */
export type NoteStrokes = { strokes: THREE.Vector3[][]; agent: boolean; faded: boolean };
/** A camera: where it is, what it looks at and which way is up (a note's view, docs/12). */
export type CamView = { position: [number, number, number]; target: [number, number, number]; up: [number, number, number] };

export type Pick = { kind: "face" | "edge" | "region"; index: number; type: string; point: [number, number, number]; sketch?: string; at?: [number, number] };

/** A 4×4 row-major matrix as three's. */
export const matrix4 = (m: number[]) => new THREE.Matrix4().set(...(m as [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number]));
/** A three matrix as 16 numbers, row-major. */
export const rowMajor = (m: THREE.Matrix4) => m.clone().transpose().toArray();
/** A placement that moves nothing. */
export const isIdentity = (m: number[]) => m.every((v, i) => Math.abs(v - (i % 5 === 0 ? 1 : 0)) < 1e-9);

/** The mesh with each part moved by its placement (a copy; the same mesh when nothing moves). */
function placeMesh(mesh: Mesh, placements: Record<string, number[]>): Mesh {
  const moved = (mesh.parts ?? []).filter((p) => p.name && placements[p.name] && !isIdentity(placements[p.name]));
  if (!moved.length) return mesh;
  const positions = mesh.positions.slice();
  const edges = mesh.edges.slice();
  const apply = (m: number[], src: Float32Array, dst: Float32Array, from: number, to: number) => {
    for (let v = from; v < to; v++) {
      const x = src[3 * v], y = src[3 * v + 1], z = src[3 * v + 2];
      dst[3 * v] = m[0] * x + m[1] * y + m[2] * z + m[3];
      dst[3 * v + 1] = m[4] * x + m[5] * y + m[6] * z + m[7];
      dst[3 * v + 2] = m[8] * x + m[9] * y + m[10] * z + m[11];
    }
  };
  for (const p of moved) {
    const m = placements[p.name!];
    let lo = Infinity, hi = -1; // a part's vertices come one after the other
    for (let f = p.faces[0]; f < p.faces[0] + p.faces[1]; f++) {
      const [start, count] = mesh.faces[f];
      for (let i = start; i < start + count; i++) { lo = Math.min(lo, mesh.indices[i]); hi = Math.max(hi, mesh.indices[i]); }
    }
    if (hi >= 0) apply(m, mesh.positions, positions, lo, hi + 1);
    for (let e = p.edges[0]; e < p.edges[0] + p.edges[1]; e++) {
      const src = mesh.edges[e].points, dst = new Float32Array(src.length);
      apply(m, src, dst, 0, src.length / 3);
      edges[e] = { ...mesh.edges[e], points: dst };
    }
  }
  const box = new THREE.Box3();
  const grow = (a: Float32Array) => { for (let i = 0; i + 2 < a.length; i += 3) box.expandByPoint(new THREE.Vector3(a[i], a[i + 1], a[i + 2])); };
  grow(positions);
  for (const e of edges) grow(e.points);
  const bbox = box.isEmpty() ? mesh.bbox : [box.min.x, box.min.y, box.min.z, box.max.x, box.max.y, box.max.z];
  return { ...mesh, positions, edges, bbox };
}

// Colours come from the theme's tokens (docs/10-visual-system.md), read again when the theme changes.
const mix = (a: number, b: number, t: number) => new THREE.Color(a).lerp(new THREE.Color(b), t);
function palette() {
  return {
    face: mix(token("--part-hi"), token("--part-lo"), 0.12),
    // A design's parts, in order, from the palette (colors.ts, docs/08 Colours).
    parts: PALETTE.map((_, i) => mix(token(partToken(i)), token("--part-lo"), 0.12)),
    faceHover: new THREE.Color(token("--hov-hi")),
    faceSelected: new THREE.Color(token("--sel-hi")),
    facePreview: new THREE.Color(token("--pre-hi")),
    faceAgent: mix(token("--agent"), token("--part-hi"), 0.55),
    faceFaded: mix(token("--part-hi"), token("--panel"), 0.55),
    edge: new THREE.Color(token("--edge")),
    edgeFaded: new THREE.Color(token("--cons")),
    edgeHover: new THREE.Color(token("--hov-lo")),
    edgeSelected: new THREE.Color(token("--accent")),
    edgePreview: new THREE.Color(token("--pre-lo")),
    edgeAgent: new THREE.Color(token("--agent")),
    sketch: token("--sk"), // outlines of sketches no feature uses yet
    plane: token("--plane"), // plane features
    axisX: token("--axis-x"), axisY: token("--axis-y"), // a plane's own X and Y, as in the sketch editor
    background: token("--view-bottom"),
  };
}
let COLORS = palette();
const EDGE_PICK_PX = 6;
const MARKED_EDGE_PX = 3; // selected/hovered/highlighted edges are drawn this wide (WebGL lines are always 1 px)

export class Viewer {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(35, 1, 0.1, 10000);
  private controls: OrbitControls;
  private raycaster = new THREE.Raycaster();
  private sun = new THREE.DirectionalLight(0xffffff, 1.6);
  private faces: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial> | null = null;
  private edges: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial> | null = null;
  private data: Mesh | null = null; // as shown: each part where its placement puts it
  private drawn: Mesh | null = null; // as the kernel tessellated it: each part where it was drawn
  private placements: Record<string, number[]> = {};
  /** Handles drawn in the view that aren't part of the model: left out of renders. */
  readonly overlays = new THREE.Group();
  private noteLines = new THREE.Group(); // notes' strokes (docs/12)
  private lastNoteStrokes: NoteStrokes[] = [];
  private faceOfTriangle = new Uint32Array(0);
  private faceVertices: [number, number][] = []; // [first vertex, last vertex] per face
  private facePart = new Uint8Array(0); // each face's part, in the order of mesh.parts
  private edgePart = new Uint8Array(0); // each edge's part
  private hiddenNames = new Set<string>(); // parts not drawn (and not picked), by name: kept across rebuilds
  private hiddenParts = new Set<number>(); // the same, by their place in mesh.parts (worked out in applyHidden)
  hoveredPart: number | null = null; // a part whose row in the parts list is hovered
  private hoveredFeature: { index: number; parts: number[] } | null = null; // a timeline row's: the faces it made, or a mate's parts
  private partColors: Record<string, string> = {}; // the parts' own colours (color() rows)
  private edgeOfSegment = new Uint32Array(0);
  private edgeVertices: [number, number][] = [];
  // Wide lines for highlighted (agent), hovered and selected edges: one object and material per colour, as
  // LineMaterial's vertexColors draws stray lines on some GPUs (Intel HD 4400 with Mesa, in Chrome on Linux).
  private marked: LineSegments2[] = [];
  private markedMaterials: LineMaterial[] = [];
  /** The view's size in CSS pixels, shared by every wide line (LineMaterial) here and in the sketch editor. */
  readonly lineResolution = new THREE.Vector2(1, 1);
  /** A wide line's material, in pixels, sized with the view. */
  lineMaterial(params: ConstructorParameters<typeof LineMaterial>[0]): LineMaterial {
    const m = new LineMaterial(params);
    m.uniforms.resolution.value = this.lineResolution;
    return m;
  }
  private hovered: Pick | null = null;
  private agent: Pick[] = [];
  private noted: Pick[] = []; // a note's geometry, while its pin is hovered (docs/12): drawn as hovered
  private faded = false;
  private fresh = new Set<number>(); // faces a dialog's preview adds or changes (drawn in the preview colour)
  private previewBase: Set<string> | null = null; // the faces before the edited feature, as keys (see faceKey)
  selection: Pick[] = [];
  onSelect: (selection: Pick[]) => void = () => {};
  /** Right-click without dragging (a drag pans): what is under the pointer, for the context menu. */
  onContext: (pick: Pick | null, ev: MouseEvent) => void = () => {};
  tool: PointerTool | null = null;
  onCameraChange: () => void = () => {};
  /** Called on every camera change, besides onCameraChange (the view cube). */
  private viewListeners = new Set<() => void>();
  /** Called when the model changes or parts move or hide (notes' pins follow). */
  private sceneListeners = new Set<() => void>();

  constructor(private el: HTMLElement) {
    this.markedMaterials = [0, 1, 2, 3].map(() => this.lineMaterial({ linewidth: MARKED_EDGE_PX, depthTest: true }));
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true }); // transparent: the view's gradient shows through
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.renderer.setClearColor(0x000000, 0);
    el.prepend(this.renderer.domElement);
    this.camera.up.set(0, 0, 1);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    // OrbitControls pans (right drag) and zooms (wheel); turning is our own (tumble, below), as in Onshape.
    this.controls.enableRotate = false;
    this.controls.addEventListener("change", () => { this.onCameraChange(); for (const f of this.viewListeners) f(); this.render(); });
    onThemeChange(() => this.retheme());
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8090a0, 1.6));
    const sun = this.sun;
    sun.position.set(1, -1, 2);
    this.camera.add(sun); // light follows the camera, so every side is readable
    this.scene.add(this.camera, this.overlays, this.noteLines);
    new ResizeObserver(() => this.resize()).observe(el);
    this.bindPointer();
    this.resize();
  }

  /** Show a new mesh. `fit` re-frames the camera (new part); otherwise the view stays put (rebuild). `placements`:
   * where mates put the parts (docs/08), each part's faces and edges moved by its matrix; picks keep their indices. */
  setMesh(drawn: Mesh | null, fit: boolean, preview = false, placements: Record<string, number[]> = {}) {
    for (const obj of [this.faces, this.edges]) if (obj) { this.scene.remove(obj); obj.geometry.dispose(); obj.material.dispose(); }
    this.clearMarkedEdges();
    this.faces = this.edges = null;
    this.drawn = drawn;
    this.placements = placements;
    const mesh = drawn && placeMesh(drawn, placements);
    this.data = mesh;
    this.hovered = null;
    this.selection = [];
    this.agent = []; // the page restores the selection after a rebuild (see setSelection)
    this.noted = [];
    if (!mesh) { this.render(); for (const f of this.sceneListeners) f(); return; }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(mesh.positions, 3));
    geo.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
    geo.computeVertexNormals(); // vertices are per face, so normals are smooth within a face only
    geo.setAttribute("color", new THREE.BufferAttribute(new Float32Array(mesh.positions.length), 3));
    this.faceOfTriangle = new Uint32Array(mesh.indices.length / 3);
    this.faceVertices = mesh.faces.map(([start, count], f) => {
      let lo = Infinity, hi = -1;
      for (let i = start; i < start + count; i++) { lo = Math.min(lo, mesh.indices[i]); hi = Math.max(hi, mesh.indices[i]); }
      this.faceOfTriangle.fill(f, start / 3, (start + count) / 3);
      return [lo, hi];
    });
    this.facePart = new Uint8Array(mesh.faces.length);
    this.edgePart = new Uint8Array(mesh.edges.length);
    (mesh.parts ?? []).forEach((p, i) => { this.facePart.fill(i, p.faces[0], p.faces[0] + p.faces[1]); this.edgePart.fill(i, p.edges[0], p.edges[0] + p.edges[1]); });
    this.faces = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.6, metalness: 0, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1, // edges draw on top of faces
    }));
    // A preview: the faces that weren't there before the edited feature are drawn in the preview colour.
    this.fresh = new Set();
    if (preview && this.previewBase) drawn!.faces.forEach((_, f) => { if (!this.previewBase!.has(faceKey(drawn!, f))) this.fresh.add(f); });

    const segs: number[] = [], edgeOfSeg: number[] = [];
    this.edgeVertices = mesh.edges.map((e, i) => {
      const first = segs.length / 3;
      for (let k = 0; k + 5 < e.points.length; k += 3) {
        segs.push(...e.points.subarray(k, k + 6));
        edgeOfSeg.push(i);
      }
      return [first, segs.length / 3 - 1];
    });
    const lgeo = new THREE.BufferGeometry();
    lgeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(segs), 3));
    lgeo.setAttribute("color", new THREE.BufferAttribute(new Float32Array(segs.length), 3));
    this.edgeOfSegment = new Uint32Array(edgeOfSeg);
    this.edges = new THREE.LineSegments(lgeo, new THREE.LineBasicMaterial({ vertexColors: true }));
    this.applyHidden();

    this.scene.add(this.faces, this.edges);
    this.applyFade();
    this.recolor();
    if (fit) this.fit(mesh.bbox);
    this.render();
    for (const f of this.sceneListeners) f();
  }

  /** Where a part is shown relative to where it was drawn; null when it hasn't moved (or there is no part). */
  placement(part: string | null | undefined): THREE.Matrix4 | null {
    const m = part ? this.placements[part] : null;
    return m && !isIdentity(m) ? matrix4(m) : null;
  }

  /** Points as drawn (x y z…) where the part they are on is shown. */
  private placed<T extends number[] | Float32Array>(points: T, on: string | null | undefined): T {
    const m = this.placement(on);
    if (!m) return points;
    const out = points.slice() as T, v = new THREE.Vector3();
    for (let i = 0; i + 2 < out.length; i += 3) v.fromArray(points, i).applyMatrix4(m).toArray(out, i);
    return out;
  }

  /** A sketch plane on part `on`, as drawn, where the part is shown. */
  placedPlane(plane: SketchPlane, on: string | null | undefined): SketchPlane {
    const m = this.placement(on);
    if (!m) return plane;
    const turn = (d: number[]) => new THREE.Vector3(...d).transformDirection(m).toArray();
    return { origin: this.placed(plane.origin, on), x: turn(plane.x), y: turn(plane.y), z: turn(plane.z) };
  }

  /** Move the parts (while dragging): the same faces and edges, each part where `placements` puts it, and the
   * sketches and planes on them. */
  setPlacements(placements: Record<string, number[]>) {
    this.placements = placements;
    if (this.lastSketches.some((s) => s.on)) this.setSketches(this.lastSketches, false);
    if (this.lastPlanes?.some((p) => p.on)) this.setPlanes(this.lastPlanes);
    if (!this.drawn || !this.faces || !this.edges) return;
    const mesh = placeMesh(this.drawn, placements);
    this.data = mesh;
    this.faces.geometry.setAttribute("position", new THREE.BufferAttribute(mesh.positions, 3));
    this.faces.geometry.computeVertexNormals();
    this.faces.geometry.computeBoundingSphere();
    const segs = this.edges.geometry.getAttribute("position") as THREE.BufferAttribute;
    mesh.edges.forEach((e, i) => {
      let v = this.edgeVertices[i][0];
      for (let k = 0; k + 5 < e.points.length; k += 3, v += 2) {
        segs.setXYZ(v, e.points[k], e.points[k + 1], e.points[k + 2]);
        segs.setXYZ(v + 1, e.points[k + 3], e.points[k + 4], e.points[k + 5]);
      }
    });
    segs.needsUpdate = true;
    this.edges.geometry.computeBoundingSphere();
    this.updateMarkedEdges();
    this.render();
    for (const f of this.sceneListeners) f();
  }

  /** A part where it is shown, in the coordinates of `frame` (world): its box, and how far out from Z it reaches. */
  partIn(name: string, frame: THREE.Matrix4): { box: THREE.Box3; radius: number } {
    const d = this.data, p = d?.parts?.[this.partNames.indexOf(name)];
    const inverse = frame.clone().invert(), box = new THREE.Box3(), v = new THREE.Vector3();
    let radius = 0;
    if (d && p) for (let f = p.faces[0]; f < p.faces[0] + p.faces[1]; f++) {
      const [lo, hi] = this.faceVertices[f];
      for (let k = lo; k <= hi; k++) {
        box.expandByPoint(v.fromArray(d.positions, 3 * k).applyMatrix4(inverse));
        radius = Math.max(radius, Math.hypot(v.x, v.y));
      }
    }
    return { box: box.isEmpty() ? new THREE.Box3(new THREE.Vector3(), new THREE.Vector3()) : box, radius };
  }

  /** The ray from the camera through the pointer. */
  ray(ev: PointerEvent): THREE.Ray {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.camera.updateMatrixWorld();
    this.raycaster.setFromCamera(new THREE.Vector2(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1), this.camera);
    return this.raycaster.ray.clone();
  }

  /** A dialog opened on the shown part: its later previews colour what they add or change. Null: no preview. */
  setPreviewBase(mesh: Mesh | null) {
    this.previewBase = mesh ? new Set(mesh.faces.map((_, f) => faceKey(mesh, f))) : null;
    if (!mesh && this.fresh.size) { this.fresh.clear(); this.recolor(); this.render(); }
  }

  /** Set the selection from face/edge indices (e.g. restored after a rebuild) without firing onSelect. */
  /** Select faces and edges of the part; `keepRegions`: the selected sketch regions stay selected too. */
  setSelection(items: { kind: "face" | "edge"; index: number }[], keepRegions = false) {
    const d = this.data;
    const regions = keepRegions ? this.selection.filter((p) => p.kind === "region") : [];
    this.selection = [...(d ? items
      .filter((i) => i.index < (i.kind === "face" ? d.faces.length : d.edges.length))
      .map((i): Pick => ({ ...i, type: i.kind === "face" ? d.face_types[i.index] : d.edges[i.index].type, point: [0, 0, 0] })) : []), ...regions];
    this.recolor();
    this.render();
  }

  /** Select exactly these picks (faces, edges or sketch regions). */
  selectPicks(picks: Pick[]) {
    this.selection = picks;
    this.recolor();
    this.render();
  }

  /** For tests: where region `i` of the sketches is on the page (the middle of its first triangle, client coordinates). */
  regionScreen(i: number): { x: number; y: number } | null {
    const t = this.regionFills[i]?.geometry.getAttribute("position");
    if (!t) return null;
    const p = this.toScreen(new THREE.Vector3((t.getX(0) + t.getX(1) + t.getX(2)) / 3, (t.getY(0) + t.getY(1) + t.getY(2)) / 3, (t.getZ(0) + t.getZ(1) + t.getZ(2)) / 3));
    const r = this.canvas.getBoundingClientRect();
    return { x: r.left + p.x, y: r.top + p.y };
  }

  /** The selected regions of sketches, in the order they were picked. */
  get selectedRegions(): { sketch: string; at: [number, number] }[] {
    return this.selection.filter((p) => p.kind === "region").map((p) => ({ sketch: p.sketch!, at: p.at! }));
  }

  /** Highlight geometry on behalf of the agent (shown in blue until the user clicks). */
  highlight(picks: Pick[]) { this.agent = picks; this.recolor(); this.render(); }

  /** Mark a note's geometry as hovered while its pin is (docs/12); [] clears it. */
  markNote(picks: Pick[]) {
    if (!picks.length && !this.noted.length) return;
    this.noted = picks;
    this.recolor();
    this.render();
  }

  private sketchLines: LineSegments2 | null = null;
  /** The regions of the sketches no feature uses yet: a faint fill each, to pick (select, then extrude). */
  private regionFills: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>[] = [];
  private planes: THREE.Group | null = null;
  private sketchPoints: THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial> | null = null;

  /** Outlines of the sketches no feature uses yet. `fit` frames them (a part without a solid yet). */
  private lastSketches: SketchOutline[] = [];
  private lastPlanes: PlaneOutline[] | undefined;

  setSketches(sketches: SketchOutline[], fit: boolean) {
    this.lastSketches = sketches;
    for (const obj of [this.sketchLines, this.sketchPoints, ...this.regionFills]) {
      if (!obj) continue;
      this.scene.remove(obj);
      obj.geometry.dispose();
      obj.material.dispose();
    }
    this.sketchLines = this.sketchPoints = null;
    this.regionFills = [];
    for (const s of sketches) for (const r of s.regions ?? []) {
      const fill = new THREE.Mesh(new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(this.placed(r.triangles, s.on), 3)),
        new THREE.MeshBasicMaterial({ transparent: true, side: THREE.DoubleSide, depthTest: false, depthWrite: false }));
      fill.renderOrder = 2; // on top of the part (a sketch often lies on it), under the sketch's lines
      fill.userData = { sketch: s.name, at: r.at, index: this.regionFills.length };
      this.regionFills.push(fill);
      this.scene.add(fill);
    }
    // The selected regions after a rebuild: the same sketch's region at the same point, else no longer selected.
    const near = (a: [number, number], b: [number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6;
    this.selection = this.selection.flatMap((p) => {
      if (p.kind !== "region") return [p];
      const f = this.regionFills.find((x) => x.userData.sketch === p.sketch && near(x.userData.at, p.at!));
      return f ? [{ ...p, index: f.userData.index }] : [];
    });
    if (this.hovered?.kind === "region") this.hovered = null;
    this.paintRegions();
    const dots = sketches.flatMap((s) => this.placed(s.points ?? [], s.on));
    if (dots.length) { // drawn points (where holes can go)
      const geo = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(dots, 3));
      this.sketchPoints = new THREE.Points(geo, new THREE.PointsMaterial({ color: COLORS.sketch, size: 7, sizeAttenuation: false, depthTest: false }));
      this.sketchPoints.renderOrder = 3;
      this.scene.add(this.sketchPoints);
    }
    const segs: number[] = [];
    for (const s of sketches) for (const e of s.edges) {
      const points = this.placed(e.points, s.on);
      for (let k = 0; k + 5 < points.length; k += 3) segs.push(...points.subarray(k, k + 6));
    }
    if (segs.length) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(segs), 3));
      // Drawn on top of the part (a sketch often lies on or inside it), 2 px wide like in the sketch editor.
      this.sketchLines = new LineSegments2(new LineSegmentsGeometry().setPositions(segs), this.lineMaterial({ color: COLORS.sketch, linewidth: 2, depthTest: false, transparent: true }));
      this.sketchLines.renderOrder = 3;
      this.scene.add(this.sketchLines);
      if (fit) {
        geo.computeBoundingBox();
        const { min, max } = geo.boundingBox!;
        this.fit([min.x, min.y, min.z, max.x, max.y, max.z]);
      }
    }
    if (fit && !segs.length && dots.length) {
      this.sketchPoints!.geometry.computeBoundingBox();
      const { min, max } = this.sketchPoints!.geometry.boundingBox!;
      this.fit([min.x, min.y, min.z, max.x, max.y, max.z]);
    }
    this.render();
  }

  /** Plane features: a translucent square with an outline each, drawn on top like sketches. */
  setPlanes(planes: PlaneOutline[] | undefined) {
    this.lastPlanes = planes;
    if (this.planes) {
      this.scene.remove(this.planes);
      this.planes.traverse((o) => {
        if (o instanceof THREE.Mesh || o instanceof THREE.LineSegments) { o.geometry.dispose(); o.material.dispose(); }
        if (o instanceof THREE.Sprite) { o.material.map?.dispose(); o.material.dispose(); }
      });
      this.planes = null;
    }
    if (planes?.length) {
      const tris: number[] = [], segs: number[] = [], axes = { X: [] as number[], Y: [] as number[] }, labels: THREE.Sprite[] = [];
      for (const { corners, on } of planes) {
        const c = this.placed(corners, on);
        const p = (i: number) => c.slice(3 * i, 3 * i + 3);
        tris.push(...p(0), ...p(1), ...p(2), ...p(0), ...p(2), ...p(3));
        for (let i = 0; i < 4; i++) segs.push(...p(i), ...p((i + 1) % 4));
        // Its X and Y from the middle: arrows, labelled (corners go -x-y, +x-y, +x+y, -x+y).
        const [c0, c1, , c3] = [0, 1, 2, 3].map((i) => new THREE.Vector3(...p(i)));
        const [hx, hy] = [c1.clone().sub(c0).multiplyScalar(0.5), c3.clone().sub(c0).multiplyScalar(0.5)];
        const mid = c0.clone().add(hx).add(hy);
        for (const [axis, d, n] of [["X", hx, hy], ["Y", hy, hx]] as const) {
          const tip = mid.clone().addScaledVector(d, 0.5), back = tip.clone().addScaledVector(d, -0.08);
          axes[axis].push(...mid.toArray(), ...tip.toArray());
          for (const side of [1, -1]) axes[axis].push(...tip.toArray(), ...back.clone().addScaledVector(n, 0.035 * side).toArray());
          labels.push(axisLabel(axis, axis === "X" ? COLORS.axisX : COLORS.axisY, tip.clone().addScaledVector(d, 0.12), hx.length() * 0.14));
        }
      }
      const fill = new THREE.Mesh(new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(tris, 3)),
        new THREE.MeshBasicMaterial({ color: COLORS.plane, transparent: true, opacity: 0.12, side: THREE.DoubleSide, depthWrite: false }));
      const outline = new THREE.LineSegments(new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(segs, 3)),
        new THREE.LineBasicMaterial({ color: COLORS.plane, transparent: true, opacity: 0.7 }));
      const arrows = (["X", "Y"] as const).map((a) => new THREE.LineSegments(new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(axes[a], 3)),
        new THREE.LineBasicMaterial({ color: a === "X" ? COLORS.axisX : COLORS.axisY })));
      fill.renderOrder = outline.renderOrder = 2;
      for (const o of [...arrows, ...labels]) o.renderOrder = 3;
      this.planes = new THREE.Group().add(fill, outline, ...arrows, ...labels);
      this.scene.add(this.planes);
    }
    this.render();
  }

  /** Frame a box from the standard direction (a new part), or keeping the current direction (`keep`). */
  fit(bbox: number[], opts: { keep?: boolean; animate?: boolean } = {}) {
    const [x0, y0, z0, x1, y1, z1] = bbox;
    const center = new THREE.Vector3((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
    const radius = Math.max(1, Math.hypot(x1 - x0, y1 - y0, z1 - z0) / 2);
    const vfov = THREE.MathUtils.degToRad(this.camera.fov);
    const hfov = 2 * Math.atan(Math.tan(vfov / 2) * this.camera.aspect);
    const dist = (radius / Math.sin(Math.min(vfov, hfov) / 2)) * 1.05; // fits the narrower direction
    const dir = opts.keep ? this.camera.position.clone().sub(this.controls.target).normalize() : new THREE.Vector3(1, -1.2, 0.9).normalize();
    this.moveCamera(center, dir, opts.keep ? this.camera.up.clone() : new THREE.Vector3(0, 0, 1), dist, opts.animate ?? false);
  }

  /** The bounding box of what is shown (the part, else its sketches). */
  get bbox(): number[] | null {
    if (this.data) return this.data.bbox;
    const g = this.sketchLines?.geometry ?? this.sketchPoints?.geometry;
    if (!g) return null;
    g.computeBoundingBox();
    const { min, max } = g.boundingBox!;
    return [min.x, min.y, min.z, max.x, max.y, max.z];
  }

  private anim = 0;
  private animEnd = 0; // ends a move on time if animation frames stall (a busy or hidden page)
  /** Is the camera moving (an animated `moveCamera`)? */
  moving = false;

  /** Put the camera at `dist` from `center` along `dir` with `up`; animated (250 ms) unless reduce motion is on. */
  moveCamera(center: THREE.Vector3, dir: THREE.Vector3, up: THREE.Vector3, dist: number, animate = true) {
    cancelAnimationFrame(this.anim);
    clearTimeout(this.animEnd);
    const end = { pos: center.clone().addScaledVector(dir.clone().normalize(), dist), target: center.clone(), up: up.clone().normalize() };
    const finish = () => {
      cancelAnimationFrame(this.anim);
      clearTimeout(this.animEnd);
      this.moving = false;
      this.camera.position.copy(end.pos);
      this.camera.up.copy(end.up);
      this.camera.near = dist / 100;
      this.camera.far = dist * 100;
      this.camera.updateProjectionMatrix();
      this.controls.target.copy(end.target);
      this.controls.update();
    };
    if (!animate || reduceMotion()) { finish(); return; }
    const start = { target: this.controls.target.clone(), up: this.camera.up.clone(), off: this.camera.position.clone().sub(this.controls.target) };
    const endOff = end.pos.clone().sub(end.target);
    const [r0, r1] = [start.off.length(), endOff.length()];
    const q = new THREE.Quaternion().setFromUnitVectors(start.off.clone().normalize(), endOff.clone().normalize());
    this.moving = true;
    const t0 = performance.now(), ms = 250;
    const step = (now: number) => {
      const t = Math.min(1, (now - t0) / ms), e = 1 - (1 - t) ** 3; // ease out
      const off = start.off.clone().normalize().applyQuaternion(new THREE.Quaternion().slerp(q, e)).multiplyScalar(r0 + (r1 - r0) * e);
      this.controls.target.lerpVectors(start.target, end.target, e);
      this.camera.position.copy(this.controls.target).add(off);
      this.camera.up.lerpVectors(start.up, end.up, e).normalize();
      this.camera.near = Math.min(r0, r1) / 100;
      this.camera.far = Math.max(r0, r1) * 100;
      this.camera.updateProjectionMatrix();
      this.controls.update();
      if (t < 1) this.anim = requestAnimationFrame(step); else finish();
    };
    this.anim = requestAnimationFrame(step);
    this.animEnd = window.setTimeout(finish, ms + 150);
  }

  /** Look from a direction (the view cube, standard views), keeping what is shown framed. */
  viewFrom(dir: THREE.Vector3, up?: THREE.Vector3) {
    const bb = this.bbox;
    const target = this.controls.target.clone();
    let dist = this.camera.position.distanceTo(target);
    if (bb) {
      const [x0, y0, z0, x1, y1, z1] = bb;
      target.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
      const radius = Math.max(1, Math.hypot(x1 - x0, y1 - y0, z1 - z0) / 2);
      const vfov = THREE.MathUtils.degToRad(this.camera.fov);
      const hfov = 2 * Math.atan(Math.tan(vfov / 2) * this.camera.aspect);
      dist = (radius / Math.sin(Math.min(vfov, hfov) / 2)) * 1.05;
    }
    const d = dir.clone().normalize();
    const u = up ?? (Math.abs(d.z) > 0.99 ? new THREE.Vector3(0, d.z > 0 ? 1 : -1, 0).multiplyScalar(d.z > 0 ? 1 : -1) : new THREE.Vector3(0, 0, 1));
    this.moveCamera(target, d, u, dist);
  }

  /** Look straight at a face of the part (its outward normal towards the viewer). */
  viewNormalToFace(index: number) {
    const d = this.data;
    if (!d) return;
    const [start, count] = d.faces[index];
    const n = new THREE.Vector3(), c = new THREE.Vector3(), [a, b, e] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    let area = 0;
    for (let i = start; i < start + count; i += 3) {
      a.fromArray(d.positions, 3 * d.indices[i]); b.fromArray(d.positions, 3 * d.indices[i + 1]); e.fromArray(d.positions, 3 * d.indices[i + 2]);
      const t = b.clone().sub(a).cross(e.clone().sub(a));
      n.add(t);
      area += t.length();
      c.addScaledVector(a.clone().add(b).add(e), t.length() / 3);
    }
    if (n.lengthSq() < 1e-12) return;
    n.normalize();
    const up = Math.abs(n.z) > 0.99 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
    this.moveCamera(this.controls.target.clone().lerp(c.divideScalar(area || 1), 1), n, up, this.camera.position.distanceTo(this.controls.target));
  }

  /** The camera's direction and up, for the view cube. */
  get orientation(): { quaternion: THREE.Quaternion } { return { quaternion: this.camera.quaternion }; }
  onView(f: () => void): () => void { this.viewListeners.add(f); return () => { this.viewListeners.delete(f); }; }
  /** Call `f` when the model is replaced, or its parts move or are hidden; returns a function that stops it. */
  onScene(f: () => void): () => void { this.sceneListeners.add(f); return () => { this.sceneListeners.delete(f); }; }

  /** Whether the model hides a point from `cam` (the view's camera by default): a face nearer along the ray to it. */
  occluded(at: THREE.Vector3, cam: THREE.Camera = this.camera): boolean {
    if (!this.faces) return false;
    cam.updateMatrixWorld();
    const from = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld);
    const dir = at.clone().sub(from), dist = dir.length();
    if (dist < 1e-9) return false;
    const ray = new THREE.Raycaster(from, dir.normalize(), 0, dist);
    const hit = ray.intersectObject(this.faces)[0];
    return !!hit && hit.distance < dist - Math.max(1e-3, dist * 1e-3);
  }

  /** The camera as it is now. */
  cameraView(): CamView {
    const a = (v: THREE.Vector3): [number, number, number] => [v.x, v.y, v.z];
    return { position: a(this.camera.position), target: a(this.controls.target), up: a(this.camera.up) };
  }

  /** Turn to a camera (a note's view), animated. */
  setCameraView(v: CamView) {
    const pos = new THREE.Vector3(...v.position), target = new THREE.Vector3(...v.target);
    this.moveCamera(target, pos.clone().sub(target), new THREE.Vector3(...v.up), pos.distanceTo(target));
  }

  /** Turn the view's centre to a point, from the same direction and distance (a note's pin). */
  focus(at: THREE.Vector3) {
    const off = this.camera.position.clone().sub(this.controls.target);
    this.moveCamera(at.clone(), off, this.camera.up.clone(), off.length());
  }

  /**
   * What a face or edge is, as it was drawn (mates don't change it): its type and size and where it is, rounded, so
   * a rebuild that keeps it gives the same key (a note checks that its geometry is still there, docs/12).
   */
  fingerprint(kind: "face" | "edge", index: number): string {
    const d = this.drawn;
    if (!d) return "";
    if (kind === "face") return index < d.faces.length ? faceKey(d, index) : "";
    const e = d.edges[index];
    if (!e) return "";
    let length = 0, cx = 0, cy = 0, cz = 0;
    const p = e.points;
    for (let k = 0; k + 5 < p.length; k += 3) {
      const l = Math.hypot(p[k + 3] - p[k], p[k + 4] - p[k + 1], p[k + 5] - p[k + 2]);
      length += l;
      cx += l * (p[k] + p[k + 3]) / 2; cy += l * (p[k + 1] + p[k + 4]) / 2; cz += l * (p[k + 2] + p[k + 5]) / 2;
    }
    const r = (v: number) => (Math.round(v / 0.05) * 0.05).toFixed(2);
    return length ? `${e.type}:${r(length)}:${r(cx / length)},${r(cy / length)},${r(cz / length)}` : `${e.type}:${r(p[0])},${r(p[1])},${r(p[2])}`;
  }

  /**
   * The face or edge nearest to a point (as shown) among `which` (indices), or among a part's (its name; null: all),
   * with the nearest point on it; null when there are none (the part isn't in the model).
   */
  closest(at: THREE.Vector3, kind: "face" | "edge", which: string | null | number[]): { index: number; point: THREE.Vector3; distance: number } | null {
    const d = this.data;
    if (!d) return null;
    const p = which === null || Array.isArray(which) ? -1 : this.partNames.indexOf(which);
    if (typeof which === "string" && p < 0) return null;
    const only = Array.isArray(which) ? new Set(which) : null;
    const use = (i: number) => (only ? only.has(i) : p < 0 || (kind === "face" ? this.facePart : this.edgePart)[i] === p);
    let best: { index: number; point: THREE.Vector3; distance: number } | null = null;
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), q = new THREE.Vector3();
    const consider = (index: number) => {
      const l = q.distanceTo(at);
      if (!best || l < best.distance) best = { index, point: q.clone(), distance: l };
    };
    if (kind === "face") {
      const tri = new THREE.Triangle();
      d.faces.forEach(([start, count], f) => {
        if (!use(f)) return;
        for (let i = start; i < start + count; i += 3) {
          tri.set(a.fromArray(d.positions, 3 * d.indices[i]), b.fromArray(d.positions, 3 * d.indices[i + 1]), c.fromArray(d.positions, 3 * d.indices[i + 2]));
          tri.closestPointToPoint(at, q);
          consider(f);
        }
      });
    } else {
      const seg = new THREE.Line3();
      d.edges.forEach((e, i) => {
        if (!use(i)) return;
        const pts = e.points;
        for (let k = 0; k + 5 < pts.length; k += 3) {
          seg.set(a.fromArray(pts, k), b.fromArray(pts, k + 3)).closestPointToPoint(at, true, q);
          consider(i);
        }
      });
    }
    return best;
  }

  /** Show notes' strokes on the model (docs/12): depth-tested, so the part hides what is behind it. */
  setNoteStrokes(notes: NoteStrokes[]) {
    this.lastNoteStrokes = notes;
    this.disposeGroup(this.noteLines);
    for (const o of this.strokeLines(notes)) this.noteLines.add(o);
    this.render();
  }

  /** Lines for strokes: a wide halo, then the ink over it (the faces are drawn pushed back, so lines on them win). */
  private strokeLines(notes: NoteStrokes[]): THREE.Object3D[] {
    const out: THREE.Object3D[] = [];
    const [ink, agent, halo] = ["--note", "--agent", "--note-halo"].map((t) => new THREE.Color(token(t)));
    for (const n of notes) {
      const pos: number[] = [];
      for (const s of n.strokes) for (let i = 1; i < s.length; i++) pos.push(s[i - 1].x, s[i - 1].y, s[i - 1].z, s[i].x, s[i].y, s[i].z);
      if (!pos.length) continue;
      // The halo writes no depth, so the ink over it is never cut by it (only the part hides either).
      ([[halo, 6, 4, false], [n.agent ? agent : ink, 3, 5, true]] as const).forEach(([color, linewidth, order, depthWrite]) => {
        const line = new LineSegments2(new LineSegmentsGeometry().setPositions(pos),
          this.lineMaterial({ color: color.getHex(), linewidth, transparent: n.faded, opacity: n.faded ? 0.45 : 1, depthTest: true, depthWrite }));
        line.renderOrder = order;
        out.push(line);
      });
    }
    return out;
  }

  private disposeGroup(g: THREE.Group) {
    for (const o of [...g.children]) {
      g.remove(o);
      if (o instanceof LineSegments2) { o.geometry.dispose(); o.material.dispose(); }
    }
  }

  /** Whether a part is hidden in the view (the parts list's eye). */
  isHidden(part: string | null | undefined): boolean { return !!part && this.hiddenNames.has(part); }

  /** Repaint with the theme's colours. */
  private retheme() {
    COLORS = palette();
    this.applyFade();
    this.recolor();
    this.setSketches(this.lastSketches, false);
    this.setPlanes(this.lastPlanes);
    this.setNoteStrokes(this.lastNoteStrokes);
    this.offscreen?.setClearColor(COLORS.background);
    this.render();
  }

  private offscreen: THREE.WebGLRenderer | null = null;
  private offscreenRenderer(): THREE.WebGLRenderer {
    if (!this.offscreen) {
      this.offscreen = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
      this.offscreen.setClearColor(COLORS.background);
    }
    return this.offscreen;
  }

  /**
   * PNG (base64, no data: prefix) for the agent. "current" is the user's camera; named views frame the
   * whole part from that side. The user's view is not changed.
   */
  renderImage(view: RenderView | CamView = "current", width = 800, height = 600, pins: PinMark[] = []): string {
    const offscreen = this.offscreenRenderer();
    offscreen.setSize(width, height, false);
    const cam = this.camera.clone();
    cam.aspect = width / height;
    const dirs = VIEW_DIRS;
    if (typeof view === "object") { // a camera of its own: a note's, as the user drew it
      const target = new THREE.Vector3(...view.target);
      cam.position.set(...view.position);
      cam.up.set(...view.up);
      const dist = Math.max(1e-3, cam.position.distanceTo(target));
      cam.near = dist / 100;
      cam.far = dist * 100;
      cam.lookAt(target);
    } else if (view !== "current" && this.data && dirs[view]) {
      const [x0, y0, z0, x1, y1, z1] = this.data.bbox;
      const center = new THREE.Vector3((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
      const radius = Math.max(1, Math.hypot(x1 - x0, y1 - y0, z1 - z0) / 2);
      const vfov = THREE.MathUtils.degToRad(cam.fov);
      const hfov = 2 * Math.atan(Math.tan(vfov / 2) * cam.aspect);
      const dist = (radius / Math.sin(Math.min(vfov, hfov) / 2)) * 1.05;
      cam.up.set(0, 0, 1);
      if (view === "top" || view === "bottom") cam.up.set(0, 1, 0);
      cam.position.copy(center).add(new THREE.Vector3(...dirs[view]).normalize().multiplyScalar(dist));
      cam.near = dist / 100;
      cam.far = dist * 100;
      cam.lookAt(center);
    }
    cam.clear(); // the clone copied the light; use the real one instead, so it follows this camera
    cam.add(this.sun);
    this.scene.add(cam);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();
    const res = this.lineResolution.clone();
    this.lineResolution.set(width, height);
    this.overlays.visible = false; // the drag handles aren't part of the model
    // The pictured notes' strokes (not those shown in the view): on the model, hidden behind it as in the view.
    const pictured = new THREE.Group();
    for (const o of this.strokeLines(pins.filter((p) => p.strokes?.length).map((p) => ({ strokes: p.strokes!, agent: p.agent, faded: p.resolved })))) pictured.add(o);
    this.noteLines.visible = false;
    this.scene.add(pictured);
    offscreen.render(this.scene, cam);
    this.scene.remove(pictured);
    this.disposeGroup(pictured);
    this.noteLines.visible = true;
    this.overlays.visible = true;
    this.lineResolution.copy(res);
    this.scene.remove(cam);
    this.camera.add(this.sun);
    if (pins.length) return this.drawPins(offscreen.domElement, cam, pins);
    return offscreen.domElement.toDataURL("image/png").split(",")[1];
  }

  /**
   * A rendered picture with numbered pins drawn over it (notes, docs/12): each at its point, faded where the model
   * hides it. Sets each pin's `shown` (in the picture or not).
   */
  private drawPins(picture: HTMLCanvasElement, cam: THREE.PerspectiveCamera, pins: PinMark[]): string {
    const w = picture.width, h = picture.height;
    const canvas = Object.assign(document.createElement("canvas"), { width: w, height: h });
    const g = canvas.getContext("2d")!;
    g.drawImage(picture, 0, 0);
    const style = getComputedStyle(document.documentElement);
    const ink = style.getPropertyValue("--note").trim() || "#1b2028", halo = style.getPropertyValue("--note-halo").trim() || "#ffffff";
    const agent = style.getPropertyValue("--agent").trim() || "#7c3aed";
    const r = 13; // a badge's radius: big enough to read in an 800 px picture
    g.font = `600 ${r + 2}px system-ui, sans-serif`;
    g.textAlign = "center";
    g.textBaseline = "middle";
    const screen = (v: THREE.Vector3) => { const p = v.clone().project(cam); return { x: ((p.x + 1) / 2) * w, y: ((1 - p.y) / 2) * h, z: p.z }; };
    for (const pin of pins) {
      const { x, y, z } = screen(pin.at);
      pin.shown = z < 1 && x >= 0 && x <= w && y >= 0 && y <= h;
      if (!pin.shown) continue;
      g.globalAlpha = this.occluded(pin.at, cam) || pin.resolved ? 0.45 : 1;
      const cx = x + 1.6 * r, cy = y - 1.6 * r; // the badge up and to the right, a leader to the point
      g.lineWidth = 4; g.strokeStyle = halo;
      g.beginPath(); g.moveTo(x, y); g.lineTo(cx, cy); g.stroke();
      g.lineWidth = 2; g.strokeStyle = pin.agent ? agent : ink;
      g.beginPath(); g.moveTo(x, y); g.lineTo(cx, cy); g.stroke();
      g.beginPath(); g.arc(x, y, 3, 0, Math.PI * 2); g.fillStyle = pin.agent ? agent : ink; g.fill();
      g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2);
      g.fillStyle = pin.agent ? agent : ink; g.fill();
      g.lineWidth = 2; g.strokeStyle = halo; g.stroke();
      g.fillStyle = halo;
      g.fillText(pin.label, cx, cy + 1);
    }
    g.globalAlpha = 1;
    return canvas.toDataURL("image/png").split(",")[1];
  }

  /** Which side of a section to keep for a view: the one whose cut faces the camera. */
  sectionKeep(plane: "XY" | "XZ" | "YZ", view: RenderView): "below" | "above" {
    const d = view === "current" ? this.camera.position.clone().sub(this.controls.target) : new THREE.Vector3(...VIEW_DIRS[view]);
    const along = plane === "XY" ? d.z : plane === "XZ" ? d.y : d.x;
    return along >= 0 ? "below" : "above";
  }

  /**
   * Offscreen PNG of one or more meshes (each in its own colour; a section's cut faces darker), without changing
   * the user's scene, camera or open part.
   */
  renderMeshes(meshes: Mesh[], { view = "current", width = 800, height = 600, zoom = 1, region, colors }: RenderOptions = {}): string {
    if (!meshes.length) return this.renderImage(view, width, height);
    const offscreen = this.offscreenRenderer();
    offscreen.setSize(width, height, false);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(COLORS.background);
    const hemi = new THREE.HemisphereLight(0xffffff, 0x8090a0, 1.6);
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(1, -1, 2);
    const cam = this.camera.clone();
    cam.aspect = width / height;
    cam.clear();
    cam.add(sun);
    scene.add(hemi, cam);
    // Each shape its own colour, as a design's parts: orange, mediumseagreen, hotpink, gold, lightslategray, … (the agent is told this order).
    const partColors = COLORS.parts;
    const made: Array<{ geo: THREE.BufferGeometry; mat: THREE.Material }> = [];
    meshes.forEach((mesh, i) => {
      const faceGeo = new THREE.BufferGeometry();
      faceGeo.setAttribute("position", new THREE.BufferAttribute(mesh.positions, 3));
      faceGeo.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
      faceGeo.computeVertexNormals();
      const k = mesh.shape ?? i; // the shape it is of: a section leaves some out
      const color = colors?.[k] ?? partColors[k % partColors.length];
      const faceMat = new THREE.MeshStandardMaterial({ color, roughness: 0.6, metalness: 0, side: THREE.DoubleSide });
      // A section's cut faces: a flat fill (unlit, as CAD programs draw sections), close to the text colour so it stands out from shaded faces.
      const cutMat = new THREE.MeshBasicMaterial({ color: color.clone().lerp(new THREE.Color(token("--text")), 0.85), side: THREE.DoubleSide });
      const cut = new Set(mesh.cut ?? []);
      mesh.faces.forEach(([start, count], f) => faceGeo.addGroup(start, count, cut.has(f) ? 1 : 0));
      scene.add(new THREE.Mesh(faceGeo, [faceMat, cutMat]));
      made.push({ geo: faceGeo, mat: faceMat }, { geo: faceGeo, mat: cutMat });
      const segs: number[] = [];
      for (const e of mesh.edges) for (let k = 0; k + 5 < e.points.length; k += 3) segs.push(...e.points.subarray(k, k + 6));
      if (segs.length) {
        const edgeGeo = new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(new Float32Array(segs), 3));
        const edgeMat = new THREE.LineBasicMaterial({ color: COLORS.edge });
        scene.add(new THREE.LineSegments(edgeGeo, edgeMat));
        made.push({ geo: edgeGeo, mat: edgeMat });
      }
    });
    const box = region ?? this.meshesBbox(meshes);
    this.frameCamera(cam, box, view, Math.max(0.1, zoom));
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();
    offscreen.render(scene, cam);
    const png = offscreen.domElement.toDataURL("image/png").split(",")[1];
    for (const { geo, mat } of made) { geo.dispose(); mat.dispose(); }
    scene.remove(cam);
    this.camera.add(this.sun);
    return png;
  }

  private meshesBbox(meshes: Mesh[]): [number, number, number, number, number, number] {
    const out: [number, number, number, number, number, number] = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (const mesh of meshes) {
      const [x0, y0, z0, x1, y1, z1] = mesh.bbox;
      out[0] = Math.min(out[0], x0); out[1] = Math.min(out[1], y0); out[2] = Math.min(out[2], z0);
      out[3] = Math.max(out[3], x1); out[4] = Math.max(out[4], y1); out[5] = Math.max(out[5], z1);
    }
    return out;
  }

  private frameCamera(cam: THREE.PerspectiveCamera, box: [number, number, number, number, number, number], view: RenderView, zoom: number) {
    const [x0, y0, z0, x1, y1, z1] = box;
    const center = new THREE.Vector3((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
    const radius = Math.max(1, Math.hypot(x1 - x0, y1 - y0, z1 - z0) / 2);
    const vfov = THREE.MathUtils.degToRad(cam.fov);
    const hfov = 2 * Math.atan(Math.tan(vfov / 2) * cam.aspect);
    const dist = (radius / Math.sin(Math.min(vfov, hfov) / 2)) * 1.05 / zoom;
    const dirs = VIEW_DIRS;
    if (view === "current") {
      const dir = this.camera.position.clone().sub(this.controls.target).normalize();
      cam.up.copy(this.camera.up);
      cam.position.copy(center).add(dir.multiplyScalar(dist));
    } else {
      cam.up.set(0, 0, 1);
      if (view === "top" || view === "bottom") cam.up.set(0, 1, 0);
      cam.position.copy(center).add(new THREE.Vector3(...dirs[view]).normalize().multiplyScalar(dist));
    }
    cam.near = Math.max(0.001, dist / 100);
    cam.far = Math.max(1, dist * 100);
    cam.lookAt(center);
  }

  render() { this.renderer.render(this.scene, this.camera); }

  add(obj: THREE.Object3D) { this.scene.add(obj); this.render(); }
  remove(obj: THREE.Object3D) { this.scene.remove(obj); this.render(); }

  /** Where the pointer's ray meets a plane (world coordinates), or null. */
  hitPlane(ev: PointerEvent, plane: SketchPlane): THREE.Vector3 | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    const n = new THREE.Vector3(...plane.z);
    const p = new THREE.Plane().setFromNormalAndCoplanarPoint(n, new THREE.Vector3(...plane.origin));
    return this.raycaster.ray.intersectPlane(p, new THREE.Vector3());
  }

  /** What the pointer's ray hits among `objects`, nearest first. */
  raycast(ev: PointerEvent, objects: THREE.Object3D[]): THREE.Intersection[] {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    return this.raycaster.intersectObjects(objects, false);
  }

  get canvas(): HTMLCanvasElement { return this.renderer.domElement; }

  /** Where a point in the scene is on the canvas, in CSS pixels from its top left. */
  toScreen(at: THREE.Vector3): { x: number; y: number } {
    this.camera.updateMatrixWorld(); // also right after a camera move, before the next render
    const p = at.clone().project(this.camera);
    const el = this.renderer.domElement;
    return { x: ((p.x + 1) / 2) * el.clientWidth, y: ((1 - p.y) / 2) * el.clientHeight };
  }

  /** World size of one screen pixel at a point. */
  pixelSize(at: THREE.Vector3): number {
    const h = this.renderer.domElement.clientHeight || 1;
    return (2 * this.camera.position.distanceTo(at) * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2))) / h;
  }

  /** Look straight at a sketch plane (its normal towards the viewer, its Y axis up). */
  /** Turn to look straight at a plane (the sketch's), its Y up; the zoom stays and the centre moves onto the plane. */
  viewNormalToPlane(plane: SketchPlane) {
    const o = new THREE.Vector3(...plane.origin), z = new THREE.Vector3(...plane.z);
    const target = this.controls.target.clone();
    target.addScaledVector(z, -target.clone().sub(o).dot(z)); // the view's centre, onto the plane
    this.moveCamera(target, z, new THREE.Vector3(...plane.y), this.camera.position.distanceTo(this.controls.target));
  }

  lookAtPlane(plane: SketchPlane, size: number) {
    const o = new THREE.Vector3(...plane.origin);
    const dist = (size / 2 / Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2))) * 1.4;
    this.camera.up.set(...(plane.y as [number, number, number]));
    this.camera.position.copy(o).add(new THREE.Vector3(...plane.z).multiplyScalar(dist));
    this.camera.near = dist / 100;
    this.camera.far = dist * 100;
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(o);
    this.controls.update();
  }

  /** Back to Z-up orbiting after sketching. */
  resetUp() { this.camera.up.set(0, 0, 1); this.controls.update(); this.render(); }

  /** Sketch mode: the part fades back (lighter and see-through, its edges in the construction colour). */
  setFacesFaded(faded: boolean) {
    this.faded = faded;
    this.applyFade();
    this.recolor();
    this.render();
  }

  /** The parts' colours as the view draws them, in the order of the mesh (their own color() rows, else the palette's). */
  get partColorList(): THREE.Color[] { return this.partNames.map((_, i) => this.partColor(i)); }

  /** The parts' names, in the order of the mesh (their colours' order too). */
  get partNames(): (string | null)[] { return (this.data?.parts ?? []).map((p) => p.name); }

  /** The part a picked face or edge belongs to (null for a sketch's region, or a file without named parts). */
  partOf(pick: Pick): string | null {
    if (pick.kind === "region") return null;
    const i = (pick.kind === "face" ? this.facePart : this.edgePart)[pick.index];
    return i === undefined ? null : this.partNames[i] ?? null;
  }

  /** Draw only the parts not named here (hidden parts aren't picked either). Kept across rebuilds by the page. */
  setHiddenParts(names: Set<string>) {
    this.hiddenNames = new Set(names);
    this.applyHidden();
    this.recolor();
    this.render();
    for (const f of this.sceneListeners) f();
  }

  /** The parts' own colours, from the code's color() rows: a palette name or any CSS colour. */
  setPartColors(colors: Record<string, string> | undefined) {
    if (JSON.stringify(colors ?? {}) === JSON.stringify(this.partColors)) return;
    this.partColors = colors ?? {};
    this.recolor();
    this.render();
  }

  /** The colour of the i-th part's faces. */
  private partColor(i: number): THREE.Color {
    const own = this.partColors[this.partNames[i] ?? ""];
    if (!own) return COLORS.parts[i % COLORS.parts.length];
    const k = PALETTE.indexOf(own.toLowerCase());
    if (k >= 0) return COLORS.parts[k];
    const c = new THREE.Color();
    try { c.setStyle(own); } catch { return COLORS.parts[i % COLORS.parts.length]; }
    return mix(c.getHex(), token("--part-lo"), 0.12);
  }

  /** Mark what a timeline row made (its faces; a mate's parts), or nothing. */
  hoverFeature(index: number | null, parts: string[] = []) {
    const next = index === null ? null : { index, parts: parts.map((p) => this.partNames.indexOf(p)).filter((i) => i >= 0) };
    if (JSON.stringify(next) === JSON.stringify(this.hoveredFeature)) return;
    this.hoveredFeature = next;
    this.recolor();
    this.render();
  }

  /** Mark a whole part (hovering its row in the parts list), or none. */
  hoverPart(name: string | null) {
    const i = name === null ? -1 : this.partNames.indexOf(name);
    this.hoveredPart = i < 0 ? null : i;
    this.recolor();
    this.render();
  }

  /** The index buffers of faces and edges without the hidden parts: they aren't drawn, and rays don't hit them. */
  private applyHidden() {
    if (!this.faces || !this.edges || !this.data) return;
    this.hiddenParts = new Set(this.partNames.flatMap((n, i) => (n !== null && this.hiddenNames.has(n) ? [i] : [])));
    const mesh = this.data, fIdx: number[] = [], fOf: number[] = [], eIdx: number[] = [], eOf: number[] = [];
    mesh.faces.forEach(([start, count], f) => {
      if (this.hiddenParts.has(this.facePart[f])) return;
      for (let i = start; i < start + count; i++) fIdx.push(mesh.indices[i]);
      for (let t = 0; t < count / 3; t++) fOf.push(f);
    });
    this.edgeVertices.forEach(([first, last], e) => {
      if (this.hiddenParts.has(this.edgePart[e])) return;
      for (let v = first; v < last; v += 2) { eIdx.push(v, v + 1); eOf.push(e); }
    });
    this.faces.geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(fIdx), 1));
    this.edges.geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(eIdx), 1));
    this.faceOfTriangle = new Uint32Array(fOf);
    this.edgeOfSegment = new Uint32Array(eOf);
  }

  private applyFade() {
    if (!this.faces) return;
    this.faces.material.transparent = this.faded;
    this.faces.material.opacity = this.faded ? 0.5 : 1;
    this.faces.material.depthWrite = !this.faded;
    this.faces.material.needsUpdate = true;
  }

  private resize() {
    const { clientWidth: w, clientHeight: h } = this.el;
    if (!w || !h) return;
    this.renderer.setSize(w, h);
    this.lineResolution.set(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    for (const f of this.viewListeners) f();
    this.render();
  }

  private pick(ev: PointerEvent): Pick | null {
    return this.pickAt(ev, false);
  }

  /** The part's edge under the cursor (for the sketch editor's Use tool): faces don't hide edges here. */
  pickEdge(ev: PointerEvent): Pick | null {
    return this.pickAt(ev, true);
  }

  /** Show `p` as hovered (the sketch editor's Use tool, which has the pointer). */
  hoverPick(p: Pick | null) {
    if (p?.kind === this.hovered?.kind && p?.index === this.hovered?.index) return;
    this.hovered = p;
    this.recolor();
    this.render();
  }

  /** The part's face or edge under the pointer, not a sketch's region (for the Note tool, docs/12). */
  pickModel(ev: PointerEvent): Pick | null {
    return this.pickAt(ev, false, true);
  }

  private pickAt(ev: PointerEvent, edgesOnly: boolean, noRegions = false): Pick | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    // A sketch's regions come first: they are drawn over the part, and a sketch on a face is there to be extruded.
    const region = edgesOnly || noRegions ? undefined : this.raycaster.intersectObjects(this.regionFills, false)[0];
    if (region) {
      const u = region.object.userData;
      return { kind: "region", index: u.index, type: "region", sketch: u.sketch, at: u.at, point: [region.point.x, region.point.y, region.point.z] };
    }
    if (!this.faces || !this.edges || !this.data) return null;
    const faceHit = edgesOnly ? undefined : this.raycaster.intersectObject(this.faces)[0];
    // Edge pick tolerance: a few pixels, converted to world units at the target distance.
    const dist = faceHit?.distance ?? this.camera.position.distanceTo(this.controls.target);
    const pxWorld = (2 * dist * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2))) / rect.height;
    this.raycaster.params.Line = { threshold: EDGE_PICK_PX * pxWorld };
    const edgeHit = this.raycaster.intersectObject(this.edges)[0];
    const p = (v: THREE.Vector3): [number, number, number] => [v.x, v.y, v.z];
    // Prefer the edge when it's near the cursor and not hidden behind the face under it.
    if (edgeHit && edgeHit.index !== undefined && (!faceHit || edgeHit.distance <= faceHit.distance + EDGE_PICK_PX * pxWorld * 2)) {
      const index = this.edgeOfSegment[edgeHit.index / 2];
      return { kind: "edge", index, type: this.data.edges[index].type, point: p(edgeHit.point) };
    }
    if (faceHit && faceHit.faceIndex != null) {
      const index = this.faceOfTriangle[faceHit.faceIndex];
      return { kind: "face", index, type: this.data.face_types[index], point: p(faceHit.point) };
    }
    return null;
  }

  /** Where a left drag turns the view about: the part (or a sketch region) under the pointer, else the view's centre. */
  private pivotAt(ev: { clientX: number; clientY: number }): THREE.Vector3 {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.raycaster.setFromCamera(new THREE.Vector2(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1), this.camera);
    const hit = this.raycaster.intersectObjects([...(this.faces ? [this.faces] : []), ...this.regionFills], false)[0];
    return hit ? hit.point.clone() : this.controls.target.clone();
  }

  /**
   * Tumble (Onshape-like): turn the camera about `pivot`, freely (no fixed up, so it rolls over the top), by a
   * pointer move of (dx, dy) pixels: sideways about the screen's vertical axis, up and down about its horizontal one.
   */
  tumble(pivot: THREE.Vector3, dx: number, dy: number) {
    const h = this.renderer.domElement.clientHeight || 1;
    const k = (2 * Math.PI) / h; // a drag across the view's height turns a full circle, like OrbitControls did
    const up = this.camera.up.clone().normalize();
    const back = this.camera.position.clone().sub(this.controls.target).normalize(); // from the target to the camera
    const right = up.clone().cross(back).normalize();
    const screenUp = back.clone().cross(right).normalize();
    const q = new THREE.Quaternion().setFromAxisAngle(screenUp, -dx * k).multiply(new THREE.Quaternion().setFromAxisAngle(right, -dy * k));
    for (const p of [this.camera.position, this.controls.target]) p.sub(pivot).applyQuaternion(q).add(pivot);
    this.camera.up.copy(screenUp.applyQuaternion(q));
    this.camera.lookAt(this.controls.target);
    this.controls.update(); // tells the view cube, the sketch editor and the renderer ("change")
  }

  private bindPointer() {
    const canvas = this.renderer.domElement;
    let turning: { pivot: THREE.Vector3 | null; x: number; y: number; x0: number; y0: number } | null = null; // a left drag: tumbling
    let down: { x: number; y: number } | null = null;
    let taken = false; // the tool took this drag
    canvas.addEventListener("pointermove", (ev) => {
      if (taken) { this.tool?.drag?.(ev); return; }
      if (turning && ev.buttons & 1) { // past a few pixels a left press is a drag: tumble about what was under it
        if (!turning.pivot) {
          if (Math.hypot(ev.clientX - turning.x, ev.clientY - turning.y) <= 4) return;
          turning.pivot = this.pivotAt({ clientX: turning.x0, clientY: turning.y0 }); // under the press
          canvas.setPointerCapture(ev.pointerId);
        }
        this.tumble(turning.pivot, ev.clientX - turning.x, ev.clientY - turning.y);
        turning.x = ev.clientX; turning.y = ev.clientY;
        return;
      }
      if (ev.buttons) return;
      if (this.tool) { this.tool.move(ev); return; }
      const hit = this.pick(ev);
      if (hit?.kind !== this.hovered?.kind || hit?.index !== this.hovered?.index) {
        this.hovered = hit;
        canvas.style.cursor = hit ? "pointer" : "";
        this.recolor();
        this.render();
      }
    });
    // The context menu opens when the right button comes up without having moved (a right drag pans). Not on the
    // browser's contextmenu event: on Linux it comes when the button goes down, before we know it isn't a drag.
    let right: { x: number; y: number } | null = null;
    const context = (ev: MouseEvent) => this.onContext(this.tool ? null : this.pick(ev as PointerEvent), ev);
    canvas.addEventListener("contextmenu", (ev) => ev.preventDefault()); // never the browser's own menu
    canvas.addEventListener("pointerdown", (ev) => {
      if (ev.button === 2) right = { x: ev.clientX, y: ev.clientY };
      down = { x: ev.clientX, y: ev.clientY };
      if (ev.button === 0 && this.tool?.down?.(ev)) {
        taken = true;
        this.controls.enabled = false;
        canvas.setPointerCapture(ev.pointerId);
      } else if (ev.button === 0) turning = { pivot: null, x: ev.clientX, y: ev.clientY, x0: ev.clientX, y0: ev.clientY };
    }, { capture: true }); // before OrbitControls, so a taken drag doesn't orbit
    canvas.addEventListener("pointerup", (ev) => {
      if (ev.button === 2 && right) {
        const click = Math.hypot(ev.clientX - right.x, ev.clientY - right.y) <= 4;
        right = null;
        if (click) context(ev);
        return;
      }
      if (ev.button === 0) turning = null;
      if (taken) {
        taken = false;
        this.controls.enabled = true;
        this.tool?.up?.(ev);
        return;
      }
      if (!down || Math.hypot(ev.clientX - down.x, ev.clientY - down.y) > 4 || ev.button !== 0) return; // a drag, not a click
      if (this.tool) { this.tool.click(ev); return; }
      const hit = this.pick(ev);
      const same = (a: Pick) => hit && a.kind === hit.kind && a.index === hit.index;
      if (!hit) this.selection = [];
      else if (ev.shiftKey || ev.ctrlKey || ev.metaKey) {
        this.selection = this.selection.some(same) ? this.selection.filter((a) => !same(a)) : [...this.selection, hit];
      } else this.selection = this.selection.length === 1 && same(this.selection[0]) ? [] : [hit];
      this.agent = [];
      this.recolor();
      this.render();
      this.onSelect(this.selection);
    });
  }

  /** The regions' fills: faint, hovered or selected (the same colours as faces). */
  private paintRegions() {
    for (const f of this.regionFills) {
      const i = f.userData.index;
      const state = this.selection.some((p) => p.kind === "region" && p.index === i) ? "selected" : this.hovered?.kind === "region" && this.hovered.index === i ? "hover" : "";
      f.material.color.copy(state === "selected" ? COLORS.faceSelected : state === "hover" ? COLORS.faceHover : new THREE.Color(COLORS.sketch));
      f.material.opacity = state === "selected" ? 0.55 : state === "hover" ? 0.45 : 0.06;
    }
  }

  private recolor() {
    this.paintRegions();
    if (!this.faces || !this.edges) return;
    const fc = this.faces.geometry.getAttribute("color") as THREE.BufferAttribute;
    const ec = this.edges.geometry.getAttribute("color") as THREE.BufferAttribute;
    const paint = (attr: THREE.BufferAttribute, [lo, hi]: [number, number], c: THREE.Color) => {
      for (let v = lo; v <= hi; v++) attr.setXYZ(v, c.r, c.g, c.b);
    };
    const parts = this.partNames.map((_, i) => this.partColor(i));
    this.faceVertices.forEach((r, f) => paint(fc, r, this.faded ? COLORS.faceFaded : this.fresh.has(f) ? COLORS.facePreview : parts[this.facePart[f]] ?? COLORS.parts[0]));
    this.edgeVertices.forEach((r) => paint(ec, r, this.faded ? COLORS.edgeFaded : COLORS.edge));
    const mark = (p: Pick, face: THREE.Color, edge: THREE.Color) =>
      p.kind === "face" ? paint(fc, this.faceVertices[p.index], face) : p.kind === "edge" ? paint(ec, this.edgeVertices[p.index], edge) : undefined;
    for (const p of this.agent) mark(p, COLORS.faceAgent, COLORS.edgeAgent);
    if (this.hoveredPart !== null) this.faceVertices.forEach((r, f) => { if (this.facePart[f] === this.hoveredPart) paint(fc, r, COLORS.faceHover); });
    const hf = this.hoveredFeature, owners = this.data?.owners;
    if (hf) this.faceVertices.forEach((r, f) => { if (owners?.[f] === hf.index || hf.parts.includes(this.facePart[f])) paint(fc, r, COLORS.faceHover); });
    if (this.hovered) mark(this.hovered, COLORS.faceHover, COLORS.edgeHover);
    for (const p of this.noted) mark(p, COLORS.faceHover, COLORS.edgeHover);
    for (const p of this.selection) mark(p, COLORS.faceSelected, COLORS.edgeSelected);
    fc.needsUpdate = ec.needsUpdate = true;
    this.updateMarkedEdges();
  }

  private clearMarkedEdges() {
    for (const m of this.marked) { this.scene.remove(m); m.geometry.dispose(); }
    this.marked = [];
  }

  /** Wide lines for marked edges, later marks (selection) drawn over earlier ones (agent). */
  private updateMarkedEdges() {
    this.clearMarkedEdges();
    if (!this.data) return;
    const groups: [Pick[], THREE.Color][] = [
      [this.agent, COLORS.edgeAgent],
      [this.hovered ? [this.hovered] : [], COLORS.edgeHover],
      [this.noted, COLORS.edgeHover],
      [this.selection, COLORS.edgeSelected],
    ];
    groups.forEach(([picks, color], i) => {
      const pos: number[] = [];
      for (const p of picks) {
        if (p.kind !== "edge" || this.hiddenParts.has(this.edgePart[p.index])) continue;
        const pts = this.data!.edges[p.index].points;
        for (let k = 0; k + 5 < pts.length; k += 3) pos.push(...pts.subarray(k, k + 6));
      }
      if (!pos.length) return;
      const material = this.markedMaterials[i];
      material.color.copy(color);
      const line = new LineSegments2(new LineSegmentsGeometry().setPositions(pos), material);
      line.renderOrder = 1 + i;
      this.marked.push(line);
      this.scene.add(line);
    });
  }
}

/**
 * A face as a key that survives rebuilds when the face's surface stays: a flat face by its plane (so one that only
 * grew or shrank, next to a new fillet, still matches), others by their centre and area.
 */
function faceKey(mesh: Mesh, f: number): string {
  const [start, count] = mesh.faces[f];
  const p = mesh.positions, ix = mesh.indices;
  let area = 0, cx = 0, cy = 0, cz = 0, nx = 0, ny = 0, nz = 0;
  for (let i = start; i < start + count; i += 3) {
    const [a, b, c] = [3 * ix[i], 3 * ix[i + 1], 3 * ix[i + 2]];
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    const [wx, wy, wz] = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    const t = Math.hypot(wx, wy, wz) / 2;
    area += t;
    nx += wx; ny += wy; nz += wz;
    cx += t * (p[a] + p[b] + p[c]) / 3; cy += t * (p[a + 1] + p[b + 1] + p[c + 1]) / 3; cz += t * (p[a + 2] + p[b + 2] + p[c + 2]) / 3;
  }
  if (!area) return `${mesh.face_types[f]}:${f}`;
  const r = (v: number, step: number) => (Math.round(v / step) * step).toFixed(2);
  [cx, cy, cz] = [cx / area, cy / area, cz / area];
  if (mesh.face_types[f] === "PLANE") {
    const l = Math.hypot(nx, ny, nz) || 1;
    [nx, ny, nz] = [nx / l, ny / l, nz / l];
    return `P:${r(nx, 0.01)},${r(ny, 0.01)},${r(nz, 0.01)}:${r(nx * cx + ny * cy + nz * cz, 0.01)}`;
  }
  return `${mesh.face_types[f]}:${r(area, 0.05)}:${r(cx, 0.05)},${r(cy, 0.05)},${r(cz, 0.05)}`;
}

/** A letter in the view, `size` across, always facing the camera. */
function axisLabel(text: string, color: number, at: THREE.Vector3, size: number): THREE.Sprite {
  const canvas = Object.assign(document.createElement("canvas"), { width: 64, height: 64 });
  const g = canvas.getContext("2d")!;
  g.font = "600 48px system-ui, sans-serif";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillStyle = `#${color.toString(16).padStart(6, "0")}`;
  g.fillText(text, 32, 34);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(canvas), transparent: true, depthWrite: false }));
  sprite.position.copy(at);
  sprite.scale.setScalar(size);
  return sprite;
}
