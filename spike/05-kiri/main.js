// Spike 5: Kiri:Moto's slicing worker driven by our own client (kiri.mjs), no Kiri UI or app on the page.
// window.slice() and window.preview() are called by run.mjs.
import { Slicer, stlTriangles } from "./kiri.mjs";
import { draw, parseLayers } from "./preview.mjs";

const out = document.getElementById("out");
let slicer, last;

// The page's responsiveness while slicing: the longest gap between animation frames.
let frameGap = 0, prev = performance.now();
const tick = (t) => { frameGap = Math.max(frameGap, t - prev); prev = t; requestAnimationFrame(tick); };
requestAnimationFrame(tick);

/** Slice STLs from models/ on one plate: { models: [{ name, x?, y? }], device, process, threads, fresh }. */
window.slice = async ({ models, device, process = {}, threads = true, fresh = false }) => {
  if (!slicer || fresh) { slicer?.terminate(); slicer = new Slicer({ threads }); }
  const meshes = [];
  for (const m of models) {
    const stl = await (await fetch(new URL(`./models/${m.name}.stl`, import.meta.url))).arrayBuffer();
    meshes.push({ vertices: stlTriangles(stl), x: m.x, y: m.y });
  }
  frameGap = 0;
  const r = await slicer.slice(meshes, { device, process: { ...device.profiles?.[0], ...process } });
  last = r.gcode;
  out.textContent += `\n${models.map((m) => m.name).join(" + ")}: ${r.timings.export} ms`;
  return { ...r, errors: slicer.errors, frameGap: Math.round(frameGap) };
};

/** Draws the last G-code's layers up to `upto` (a fraction of the layers) in a canvas; ms taken. */
window.preview = (upto = 1) => {
  const t = performance.now();
  const layers = parseLayers(last);
  const canvas = document.getElementById("preview") ?? Object.assign(document.body.appendChild(document.createElement("canvas")), { id: "preview", width: 900, height: 700 });
  draw(canvas, layers, Math.round(upto * (layers.length - 1)));
  return Math.round(performance.now() - t);
};
out.textContent = "ready";
window.kiriReady = true;
