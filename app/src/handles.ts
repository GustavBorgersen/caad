// The handles that move a part the ways its mate leaves free (docs/08, Dragging). They are fixed to the model, not to
// the camera, and share one look: a line or arc over the way the part can go, with a mark where a range stops it (thin
// where nothing does), a shaded area from 0 to where the part is, and a round grip just outside the part, its value
// next to it. Only the grip moves the part: a drag anywhere else turns the view.
import * as THREE from "three";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";
import { token } from "./theme";
import type { Viewer } from "./viewer";

type Range = [number, number] | null;
export type HandleSpec = {
  /** The part that moves: the grip sits just outside it. */
  part: string;
  /** The values the handle changes, as they are now. */
  values: number[];
  /** Shown when the pointer rests on a grip. */
  title: string;
  drag: (values: number[]) => void;
  /** Released after a drag (perhaps back where it started). */
  end: (values: number[]) => void;
};

const svg = (d: string) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;
const TWO_WAYS = svg("M4 12h16M8 8l-4 4 4 4M16 8l4 4-4 4");
const FOUR_WAYS = svg("M3 12h18M12 3v18M6 9l-3 3 3 3M18 9l3 3-3 3M9 6l3-3 3 3M9 18l3 3 3-3");
const rad = THREE.MathUtils.degToRad;
const clamp = (v: number, r: Range) => (r ? Math.min(Math.max(v, r[0]), r[1]) : v);
const atEnd = (v: number, r: Range) => (r && v >= r[1] ? " · max" : r && v <= r[0] ? " · min" : "");

type Drawn = THREE.Mesh | LineSegments2;
/** Where a grip is, the direction its arrows point (null: every way) and its label. */
type Spot = { at: THREE.Vector3; along: THREE.Vector3 | null; text: string };

export abstract class Handle {
  protected at: number[]; // the values shown
  protected dragging = false;
  private group = new THREE.Group();
  private moving: Drawn[] = []; // drawn again when the values change
  private el = document.createElement("div"); // clips the grips to the view
  private grips: { button: HTMLButtonElement; label: HTMLSpanElement }[] = [];
  private stop: () => void = () => {};

  constructor(protected viewer: Viewer, protected spec: HandleSpec) { this.at = [...spec.values]; }

  /** What stays while dragging. */
  protected abstract drawFixed(): void;
  /** What follows the values. */
  protected abstract drawMoving(): Drawn[];
  protected abstract spot(grip: number): Spot;
  /** A grip is pressed: the values for where the pointer goes next (null: can't tell from here). */
  protected abstract press(grip: number, ev: PointerEvent): (ev: PointerEvent) => number[] | null;

  /** Called by each handle's constructor, when it is ready to draw. */
  protected start(icons: string[]) {
    this.el.className = "handle";
    icons.forEach((icon, i) => {
      const button = document.createElement("button"), label = document.createElement("span");
      button.className = "grip";
      button.title = this.spec.title;
      button.setAttribute("aria-label", this.spec.title);
      button.tabIndex = -1; // dragged with the pointer; the values are typed in the mate's dialog
      button.innerHTML = icon;
      label.className = "label";
      this.el.append(label, button);
      this.grips.push({ button, label });
      this.bind(button, i);
    });
    this.viewer.canvas.after(this.el);
    this.viewer.overlays.add(this.group);
    this.stop = this.viewer.onView(() => this.place());
    this.drawFixed();
    this.show(this.at);
  }

  dispose() {
    this.stop();
    this.el.remove();
    this.viewer.overlays.remove(this.group);
    this.clear(this.group.children as Drawn[]);
    this.viewer.render();
  }

  private clear(objects: Drawn[]) {
    for (const o of [...objects]) { this.group.remove(o); o.geometry.dispose(); (o.material as THREE.Material).dispose(); }
  }

  private show(values: number[]) {
    this.at = values;
    this.clear(this.moving);
    this.moving = this.drawMoving();
    this.place();
    this.viewer.render();
  }

  /** Put the grips where they are on the screen, their arrows along the way they go. */
  private place() {
    this.grips.forEach(({ button, label }, i) => {
      const { at, along, text } = this.spot(i);
      const p = this.viewer.toScreen(at);
      let turn = 0;
      if (along) {
        const step = along.clone().setLength(20 * this.viewer.pixelSize(at));
        const a = this.viewer.toScreen(at.clone().sub(step)), b = this.viewer.toScreen(at.clone().add(step));
        turn = Math.atan2(b.y - a.y, b.x - a.x);
      }
      button.style.transform = `translate(${p.x}px, ${p.y}px) translate(-50%, -50%) rotate(${turn}rad)`;
      label.style.transform = `translate(${p.x + 22}px, ${p.y}px) translate(0, -50%)`;
      label.textContent = text;
    });
  }

  /** A line through points (world): solid where it is in front, faint where a part hides it. */
  protected line(points: THREE.Vector3[], width: number): Drawn[] {
    const pos = points.slice(1).flatMap((p, i) => [...points[i].toArray(), ...p.toArray()]);
    return [true, false].map((depthTest) => {
      const material = this.viewer.lineMaterial({ color: token("--accent"), linewidth: width, depthTest, transparent: true, opacity: depthTest ? 1 : 0.3, depthWrite: false });
      const line = new LineSegments2(new LineSegmentsGeometry().setPositions(pos), material);
      line.renderOrder = depthTest ? 11 : 10;
      this.group.add(line);
      return line;
    });
  }

  /** A shaded area: a fan from the first point over the others. */
  protected area(points: THREE.Vector3[]): Drawn[] {
    const fan = points.slice(2).flatMap((p, i) => [points[0], points[i + 1], p]);
    const material = new THREE.MeshBasicMaterial({ color: token("--accent"), transparent: true, opacity: 0.18, side: THREE.DoubleSide, depthTest: false, depthWrite: false });
    const mesh = new THREE.Mesh(new THREE.BufferGeometry().setFromPoints(fan), material);
    mesh.renderOrder = 9;
    this.group.add(mesh);
    return [mesh];
  }

  private bind(button: HTMLButtonElement, grip: number) {
    let move: ((ev: PointerEvent) => number[] | null) | null = null;
    button.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault(); // the focus stays in an open dialog
      move = this.press(grip, ev);
      button.setPointerCapture(ev.pointerId);
      button.classList.add("dragging");
    });
    button.addEventListener("pointermove", (ev) => {
      const v = move?.(ev);
      if (!v || v.every((x, i) => x === this.at[i])) return;
      this.dragging = true;
      this.show(v);
      this.spec.drag(v);
    });
    const release = (cancelled: boolean) => {
      if (!move) return;
      move = null;
      button.classList.remove("dragging");
      const moved = this.dragging;
      this.dragging = false;
      this.show(cancelled ? [...this.spec.values] : this.at);
      if (moved) this.spec.end(this.at);
    };
    button.addEventListener("pointerup", () => release(false));
    button.addEventListener("pointercancel", () => release(true));
    button.addEventListener("wheel", (ev) => { // zooming with the pointer on the grip
      ev.preventDefault();
      this.viewer.canvas.dispatchEvent(new WheelEvent("wheel", ev));
    }, { passive: false });
  }
}

/** Turns a part about the Z of `frame` (world): a Revolute mate. `sign` -1: a growing angle turns it about -Z. */
export class TurnHandle extends Handle {
  private radius: number;
  private from: number; // the direction of the part's middle about Z, in radians, at the angle it starts with
  private box: THREE.Box3;
  private z: number; // where along the axis the arc is

  constructor(viewer: Viewer, spec: HandleSpec, private frame: THREE.Matrix4, private sign: number, private range: Range) {
    super(viewer, spec);
    const { box, radius } = viewer.partIn(spec.part, frame);
    const c = box.getCenter(new THREE.Vector3());
    this.box = box;
    this.radius = radius * 1.12 || 10;
    this.from = Math.hypot(c.x, c.y) > 1e-3 * radius ? Math.atan2(c.y, c.x) : 0; // its middle on the axis: any way
    this.z = c.z;
    this.start([TWO_WAYS]);
  }

  /** The point of the arc at an angle of the mate (`k`: that much of the radius). */
  private point(value: number, k = 1) {
    const a = this.from + rad(this.sign * (value - this.spec.values[0]));
    return new THREE.Vector3(k * this.radius * Math.cos(a), k * this.radius * Math.sin(a), this.z).applyMatrix4(this.frame);
  }

  private onAxis(z: number) { return new THREE.Vector3(0, 0, z).applyMatrix4(this.frame); }

  private arc(from: number, to: number) {
    const n = Math.max(2, Math.ceil(Math.abs(to - from) / 3));
    return Array.from({ length: n + 1 }, (_, i) => this.point(from + ((to - from) * i) / n));
  }

  protected drawFixed() {
    const { min, max } = this.box, over = 0.15 * (max.z - min.z);
    this.line([this.onAxis(min.z - over), this.onAxis(max.z + over)], 2); // the axis
    const r = this.range && this.range[1] - this.range[0] < 360 ? this.range : null;
    this.line(r ? this.arc(...r) : this.arc(0, 360), r ? 2.5 : 1);
    for (const end of r ?? []) this.line([this.point(end, 0.94), this.point(end, 1.06)], 3);
  }

  protected drawMoving() {
    const [v] = this.at;
    return [...this.line([this.onAxis(this.z), this.point(v)], 1.5), ...this.area([this.onAxis(this.z), ...this.arc(v - (v % 360), v)])];
  }

  protected spot(): Spot {
    const [v] = this.at;
    return { at: this.point(v), along: this.point(v + 1).sub(this.point(v - 1)), text: `${+v.toFixed(1)}°${atEnd(v, this.range)}` };
  }

  protected press(_: number, down: PointerEvent) {
    const p = this.viewer.toScreen(this.point(this.at[0]));
    return (ev: PointerEvent) => [this.nearest(p.x + ev.clientX - down.clientX, p.y + ev.clientY - down.clientY)];
  }

  /** The angle whose point of the arc is nearest a place on the screen, searched from the angle shown: the grip
   * follows the pointer round the arc from every side, also when the arc is seen nearly edge-on. Whole degrees, or
   * where the range stops it. */
  private nearest(x: number, y: number): number {
    const off = (v: number) => { const p = this.viewer.toScreen(this.point(v)); return Math.hypot(p.x - x, p.y - y); };
    let best = this.at[0], d = off(best);
    for (const step of [10, 1]) {
      for (let n = 0; n < 60; n++) {
        const [v, e] = [best - step, best + step].map((c) => clamp(c, this.range)).map((c) => [c, off(c)]).sort((p, q) => p[1] - q[1])[0];
        if (e >= d - 1e-6) break;
        best = v; d = e;
      }
    }
    if (best === this.at[0]) return best; // not a whole degree yet: a typed 22.5 stays
    best = clamp(Math.round(best), this.range);
    return this.range || Math.abs(best) <= 360 ? best : best % 360;
  }
}

/** A direction a part slides in (world, unit length, the way its value grows), by the value with the same index. */
export type Way = { dir: THREE.Vector3; range: Range; name?: string };

/**
 * Slides a part: along one way (a Slider mate), in a plane with one grip for both its ways (a Planar mate; `out` is
 * the side of the part the grip is on), or along three ways with a grip each (a part without a mate).
 */
export class SlideHandle extends Handle {
  private anchors: THREE.Vector3[]; // each grip at the values it starts with
  private size: number; // the part's, for the lengths of lines

  constructor(viewer: Viewer, spec: HandleSpec, private ways: Way[], private out?: THREE.Vector3) {
    super(viewer, spec);
    const { box } = viewer.partIn(spec.part, new THREE.Matrix4());
    const middle = box.getCenter(new THREE.Vector3());
    this.size = box.getSize(new THREE.Vector3()).length() || 10;
    const outside = (dir: THREE.Vector3, gap: number) => {
      const z = dir.clone().normalize();
      const x = new THREE.Vector3(...(Math.abs(z.x) < 0.9 ? [1, 0, 0] : [0, 1, 0]) as [number, number, number]).cross(z).normalize();
      const frame = new THREE.Matrix4().makeBasis(x, z.clone().cross(x), z).setPosition(middle);
      return middle.clone().addScaledVector(z, viewer.partIn(spec.part, frame).box.max.z + gap * this.size);
    };
    this.anchors = out ? [outside(out, 0)] : ways.map((w) => outside(w.dir, 0.12));
    this.start(out ? [FOUR_WAYS] : ways.map(() => TWO_WAYS));
  }

  /** Where a grip is at some values. */
  private point(grip: number, values: number[]) {
    const p = this.anchors[grip].clone();
    this.ways.forEach((w, i) => p.addScaledVector(w.dir, values[i] - this.spec.values[i]));
    return p;
  }

  /** The values now, with way `i` at `v`. */
  private with(i: number, v: number) { return this.at.map((x, k) => (k === i ? v : x)); }

  protected drawFixed() {
    const [x, y] = this.ways.map((w) => w.range);
    if (this.out && x && y) { // the area the grip can go over
      const corners = [[x[0], y[0]], [x[1], y[0]], [x[1], y[1]], [x[0], y[1]], [x[0], y[0]]];
      this.line(corners.map((c) => this.point(0, c)), 2.5);
    }
  }

  protected drawMoving() {
    const out: Drawn[] = [];
    const boxed = this.out && this.ways.every((w) => w.range);
    this.ways.forEach((w, i) => {
      const grip = this.out ? 0 : i;
      const here = this.point(grip, this.at);
      const r = w.range;
      if (r) {
        const ends = r.map((v) => this.point(grip, this.with(i, v)));
        out.push(...this.line(ends, boxed ? 1 : 2.5));
        const across = this.out ? this.ways[1 - i].dir : this.across(w.dir);
        if (!boxed) for (const e of ends) out.push(...this.line([-1, 1].map((k) => e.clone().addScaledVector(across, 0.04 * k * this.size)), 3));
      } else {
        const back = this.ways.length === 3 ? 0.4 : 0.8; // three ways: mostly outwards, so they don't cross in the part
        out.push(...this.line([here.clone().addScaledVector(w.dir, -back * this.size), here.clone().addScaledVector(w.dir, 0.4 * this.size)], 1));
      }
      if (!this.out && Math.abs(this.at[i]) > 1e-9) { // from 0 to here: a band along the line
        const zero = this.point(grip, this.with(i, 0)), side = this.across(w.dir).multiplyScalar(0.025 * this.size);
        out.push(...this.area([zero.clone().add(side), here.clone().add(side), here.clone().sub(side), zero.clone().sub(side)]));
      }
    });
    if (this.out) { // from 0, 0 to here
      const [x, y] = this.at;
      out.push(...this.area([[0, 0], [x, 0], [x, y], [0, y]].map((c) => this.point(0, c))));
    }
    return out;
  }

  private across(dir: THREE.Vector3) {
    return new THREE.Vector3(...(Math.abs(dir.z) < 0.9 ? [0, 0, 1] : [1, 0, 0]) as [number, number, number]).cross(dir).normalize();
  }

  protected spot(grip: number): Spot {
    const at = this.point(grip, this.at);
    const mm = (v: number) => `${+v.toFixed(2)}`;
    if (this.out) return { at, along: null, text: this.ways.map((w, i) => `${w.name} ${mm(this.at[i])}${atEnd(this.at[i], w.range).replace(" ·", "")}`).join(" · ") };
    const w = this.ways[grip], v = this.at[grip];
    return { at, along: w.dir, text: w.name && !v ? w.name : `${w.name ? `${w.name} ` : ""}${mm(v)} mm${atEnd(v, w.range)}` };
  }

  protected press(grip: number, down: PointerEvent) {
    const from = [...this.at], anchor = this.point(grip, from);
    const moves = this.out ? [0, 1] : [grip];
    const first = this.pointed(down, anchor, moves);
    const px = 2 * this.viewer.pixelSize(anchor);
    const step = [0.01, 0.1, 0.5, 1, 5, 10, 50].find((s) => s >= px) ?? 100; // round values, finer when zoomed in
    return (ev: PointerEvent) => {
      const now = this.pointed(ev, anchor, moves);
      if (!first || !now) return null;
      const v = [...from];
      moves.forEach((i, k) => {
        const d = now[k] - first[k];
        if (Math.abs(d) >= step / 2) v[i] = clamp(+(Math.round((from[i] + d) / step) * step).toFixed(2), this.ways[i].range);
      });
      return v;
    };
  }

  /** How far along the ways `moves` from `anchor` the pointer is; null when the view looks straight along the way. */
  private pointed(ev: PointerEvent, anchor: THREE.Vector3, moves: number[]): number[] | null {
    const ray = this.viewer.ray(ev);
    const along = (dir: THREE.Vector3) => { // the point of a line through the anchor nearest the pointer's ray
      const w = anchor.clone().sub(ray.origin), b = dir.dot(ray.direction), s = 1 - b * b;
      return s < 0.01 ? null : (b * ray.direction.dot(w) - dir.dot(w)) / s;
    };
    const dirs = moves.map((i) => this.ways[i].dir);
    if (dirs.length === 1) { const t = along(dirs[0]); return t === null ? null : [t]; }
    const n = dirs[0].clone().cross(dirs[1]);
    let q: THREE.Vector3 | null;
    if (Math.abs(n.dot(ray.direction)) > 0.15) q = ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(n, anchor), new THREE.Vector3());
    else { // the plane seen edge-on: only sideways
      const u = n.clone().cross(ray.direction).normalize(), t = along(u);
      q = t === null ? null : anchor.clone().addScaledVector(u, t);
    }
    return q && dirs.map((d) => q.clone().sub(anchor).dot(d));
  }
}
