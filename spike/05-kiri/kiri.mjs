// A small client for Kiri:Moto's slicing worker (dist/kiri-work.js), with none of Kiri's app on the page: what CAAD
// would own. The worker takes messages {seq, task, time, data} and answers {seq, task, done, data} (grid-apps:
// src/kiri/run/worker.js, src/kiri/app/workers.js). Meshes are flat triangle lists (x, y, z per corner), in mm.

const DEFAULTS = await (await fetch(new URL("./dist/kiri-defaults.json", import.meta.url))).json();

export class Slicer {
  /** threads: let the worker spread work over its pool of helper workers (kiri-pool.js). */
  constructor({ threads = true } = {}) {
    this.worker = new Worker(new URL("./dist/kiri-work.js", import.meta.url), { type: "module" });
    this.seq = 1;
    this.running = new Map();
    this.errors = [];
    this.worker.onmessage = ({ data: msg }) => {
      const on = this.running.get(msg.seq);
      if (!on) return;
      if (msg.done !== false) this.running.delete(msg.seq);
      on(msg.data ?? {}, msg.done !== false);
    };
    this.worker.onerror = (e) => { this.errors.push(e.message); e.preventDefault(); };
    if (threads) this.call("pool_start", { url: new URL("./dist/kiri-pool.js", import.meta.url).href });
  }

  /** Send a task; `on(data)` gets the worker's progress messages; resolves with its last message. */
  call(task, data, on = () => {}) {
    return new Promise((resolve, reject) => {
      const seq = this.seq++;
      this.running.set(seq, (d, done) => {
        if (d?.error) { reject(new Error(`kiri ${task}: ${d.error}`)); return; }
        if (done) resolve(d); else on(d);
      });
      this.worker.postMessage({ seq, task, time: Date.now(), data });
    });
  }

  /**
   * Slice models on one plate: [{ vertices: Float32Array, x?, y? }] (x, y: the model's centre on the plate, from the
   * bed's centre; each model is put down with its lowest point on the bed) with a printer and process settings
   * (Kiri's FDM keys; what's left out keeps Kiri's defaults). Resolves with { gcode, time (s), filament (mm), layers,
   * timings (ms) }; `progress(stage, fraction)` follows it.
   */
  async slice(models, { device = {}, process = {} } = {}, progress = () => {}) {
    const t0 = performance.now();
    const timings = {};
    const lap = (k) => (timings[k] = Math.round(performance.now() - t0));
    const ids = models.map((_, i) => `m${i}`);
    const settings = {
      mode: "FDM", controller: {}, render: false, filter: { FDM: "internal" },
      device: { ...DEFAULTS.device, ...device }, process: { ...DEFAULTS.process, ...process },
      widget: Object.fromEntries(ids.map((id) => [id, {}])), time: Date.now(),
    };
    await this.call("clear", {});
    for (const [i, m] of models.entries()) {
      const { vertices, box } = grounded(m.vertices);
      await this.call("sync", {
        id: ids[i], group: ids[i], vertices, meta: {}, anno: {},
        track: { box, pos: { x: m.x ?? 0, y: m.y ?? 0, z: 0 }, scale: { x: 1, y: 1, z: 1 }, rot: { x: 0, y: 0, z: 0 },
          top: box.d, mirror: false, indexed: false, indexRad: 0 },
      });
    }
    lap("sync");
    await this.call("slicePre", { settings });
    for (const id of ids) await this.call("slice", { id, settings }, (d) => d.update && progress("slice", d.update));
    await this.call("slicePost", { settings });
    lap("slice");
    let layers = 0;
    await this.call("prepare", { settings }, (d) => { if (d.layer) layers++; if (d.progress) progress("prepare", d.progress); });
    lap("prepare");
    const lines = [];
    const done = await this.call("export", { settings }, (d) => d.line !== undefined && lines.push(d.line));
    lap("export");
    const out = done.output ?? {};
    return { gcode: lines.join("\n"), time: out.time, filament: out.distance, layers, timings };
  }

  terminate() { this.worker.terminate(); }
}

/** The mesh moved so its footprint is centred on (0, 0) and its lowest point is at z = 0, and its size. */
function grounded(v) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < v.length; i += 3) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], v[i + k]); hi[k] = Math.max(hi[k], v[i + k]); }
  const shift = [-(lo[0] + hi[0]) / 2, -(lo[1] + hi[1]) / 2, -lo[2]];
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] + shift[i % 3];
  return { vertices: out, box: { w: hi[0] - lo[0], h: hi[1] - lo[1], d: hi[2] - lo[2] } };
}

/** A binary STL's triangles, as a flat Float32Array (the spike's input; CAAD has the view's meshes). */
export function stlTriangles(buf) {
  const dv = new DataView(buf);
  const n = dv.getUint32(80, true);
  const v = new Float32Array(n * 9);
  for (let t = 0; t < n; t++) for (let k = 0; k < 9; k++) v[t * 9 + k] = dv.getFloat32(84 + t * 50 + 12 + k * 4, true);
  return v;
}
