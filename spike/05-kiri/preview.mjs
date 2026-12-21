// A layer preview from G-code alone (so it works for any slicer): the extruding moves per layer, by feature
// (Kiri marks them "; feature <name>"), drawn in an isometric view on a 2D canvas up to a chosen layer. The spike's
// stand-in for CAAD's real preview, which would draw the same segments in the 3D view.

/** The G-code's layers: [{ segs: [[x0, y0, x1, y1, z, feature]] }] (each move keeps its own z: the end code lifts the nozzle). */
export function parseLayers(gcode) {
  const layers = [];
  let x = 0, y = 0, z = 0, feature = "", layer = null;
  for (const line of gcode.split("\n")) {
    if (line.startsWith(";; LAYER ")) { layer = { segs: [] }; layers.push(layer); continue; }
    if (line.startsWith("; feature ")) { feature = line.slice(10).trim(); continue; }
    if (!layer || !(line.startsWith("G1 ") || line.startsWith("G0 "))) continue;
    let nx = x, ny = y, e = 0;
    for (const w of line.split(";")[0].split(" ")) {
      const v = parseFloat(w.slice(1));
      if (w[0] === "X") nx = v; else if (w[0] === "Y") ny = v; else if (w[0] === "Z") z = v; else if (w[0] === "E") e = v;
    }
    if (e > 0 && (nx !== x || ny !== y)) layer.segs.push([x, y, nx, ny, z, feature]);
    x = nx; y = ny;
  }
  return layers;
}

const COLOURS = { shells: "#e0702a", "sparse infill": "#3a7bd5", "solid fill": "#2fa36b" };

/** Draws layers 0..upto (inclusive; the top one brighter) into the canvas. */
export function draw(canvas, layers, upto = layers.length - 1) {
  const ctx = canvas.getContext("2d");
  const { width: W, height: H } = canvas;
  ctx.fillStyle = "#f4f5f7"; ctx.fillRect(0, 0, W, H);
  const c = Math.cos(Math.PI / 6), s = Math.sin(Math.PI / 6);
  const iso = (px, py, pz) => [(px - py) * c, (px + py) * s - pz];
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const L of layers) for (const g of L.segs) for (const [px, py] of [[g[0], g[1]], [g[2], g[3]]]) {
    const [u, v] = iso(px, py, g[4]); x0 = Math.min(x0, u); x1 = Math.max(x1, u); y0 = Math.min(y0, v); y1 = Math.max(y1, v);
  }
  const k = 0.9 * Math.min(W / (x1 - x0), H / (y1 - y0));
  const at = (px, py, pz) => { const [u, v] = iso(px, py, pz); return [W / 2 + (u - (x0 + x1) / 2) * k, H / 2 + (v - (y0 + y1) / 2) * k]; };
  ctx.lineWidth = Math.max(0.5, 0.45 * k * 0.7);
  for (let i = 0; i <= upto && i < layers.length; i++) {
    const L = layers[i];
    ctx.globalAlpha = i === upto ? 1 : 0.55;
    for (const g of L.segs) {
      ctx.strokeStyle = COLOURS[g[5]] ?? "#888";
      ctx.beginPath(); ctx.moveTo(...at(g[0], g[1], g[4])); ctx.lineTo(...at(g[2], g[3], g[4])); ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
}
