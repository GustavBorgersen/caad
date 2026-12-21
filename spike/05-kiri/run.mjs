// Spike 5 runner: serves this folder on 127.0.0.1, opens index.html in headless Chromium with every other host
// blocked (as a filtered work network would, offline), slices each STL in models/ and reports timings, the browser's
// memory, every request the page and its workers made, and errors. G-code goes to out/.
// Usage: node run.mjs [model[+model…] …]   (none: the suite; ONLY=regex for part of it; CHROME=/path, default /usr/bin/chromium)
import { execSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const puppeteer = createRequire(join(HERE, "../../app/package.json"))("puppeteer-core");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".gcode": "text/plain", ".wasm": "application/wasm", ".stl": "model/stl", ".json": "application/json" };

const requests = [];
const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const file = join(HERE, path);
  const ok = file.startsWith(HERE) && existsSync(file) && statSync(file).isFile();
  requests.push({ path, status: ok ? 200 : 404, bytes: ok ? statSync(file).size : 0 });
  if (!ok) { res.writeHead(404).end(); return; }
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME ?? "/usr/bin/chromium",
  args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
});
/** Resident memory of the browser and all its processes, MB. */
const rss = () => {
  const all = execSync("ps -e -o pid=,ppid=,rss=").toString().trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number));
  const tree = new Set([browser.process().pid]);
  for (let grew = true; grew;) { grew = false; for (const [p, pp] of all) if (tree.has(pp) && !tree.has(p)) { tree.add(p); grew = true; } }
  return Math.round(all.filter(([p]) => tree.has(p)).reduce((s, [, , r]) => s + r, 0) / 1024);
};
const page = await browser.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(`page: ${e.message}`));
page.on("console", (m) => { if (m.type() === "error") errors.push(`console: ${m.text()}`); });
page.on("requestfailed", (r) => errors.push(`request failed: ${r.url()} ${r.failure()?.errorText}`));
page.on("workercreated", (w) => w.on("console", (m) => { if (m.type() === "error") errors.push(`worker: ${m.text()}`); }));

const t0 = Date.now();
const base = rss();
await page.goto(`${origin}/index.html`);
await page.waitForFunction("window.kiriReady === true", { timeout: 20_000 }).catch((e) => {
  console.log(`page not ready: ${e.message}\n  ${errors.join("\n  ")}\n  requests: ${requests.map((q) => `${q.status} ${q.path}`).join(", ")}`);
  process.exit(1);
});
console.log(`page ready in ${Date.now() - t0} ms; browser ${base} MB before`);

const device = JSON.parse(readFileSync(join(HERE, "dist/prusa-mk3s.json"), "utf8"));
const models = process.argv.slice(2).length ? process.argv.slice(2) : readdirSync(join(HERE, "models")).map((f) => f.replace(/\.stl$/, ""));
mkdirSync(join(HERE, "out"), { recursive: true });
/** What the G-code says: layers, the extruded area on the bed (X/Y range of moves that extrude). */
const gstats = (g) => {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, x = 0, y = 0, z = 0, zmax = 0;
  let started = false, layers = 0;
  for (const line of g.split("\n")) {
    if (line.startsWith(";; LAYER ")) { started = true; layers++; }
    if (!started || !/^G[01] /.test(line)) continue;
    const v = (c) => { const m = line.match(new RegExp(` ${c}(-?[0-9.]+)`)); return m ? +m[1] : undefined; };
    x = v("X") ?? x; y = v("Y") ?? y; z = v("Z") ?? z;
    if ((v("E") ?? 0) > 0 && z > 0.01) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); zmax = Math.max(zmax, z); }
  }
  return `${layers} layers, X ${x0.toFixed(1)}..${x1.toFixed(1)} Y ${y0.toFixed(1)}..${y1.toFixed(1)} top ${zmax.toFixed(2)}`;
};
const SUITE = [
  // each example alone; the first one starts the worker (cold)
  ...readdirSync(join(HERE, "models")).map((f) => ({ models: [{ name: f.replace(/\.stl$/, "") }] })),
  // the helper pool: off, then on, each in a fresh worker
  { label: "pump_body, no pool, fresh", models: [{ name: "pump_body" }], threads: false, fresh: true },
  { label: "pump_body, pool, fresh", models: [{ name: "pump_body" }], threads: true, fresh: true, shots: [0.4, 1] },
  // settings reach the slicer: 0.3 mm layers, 30 % gyroid infill, 2 walls
  { label: "pump_body, 0.3 mm, gyroid 30 %", models: [{ name: "pump_body" }], process: { sliceHeight: 0.3, firstSliceHeight: 0.3, sliceFillSparse: 0.3, sliceFillType: "gyroid", sliceShells: 2 }, shots: [0.5] },
  // supports under the lid as drawn (closed on its box: its lip hangs down), and a brim (outputBrimCount: firstLayerBrim is for belt printers)
  { label: "snap_box-lid, supports + brim", models: [{ name: "snap_box-lid" }], process: { sliceSupportType: "automatic", outputBrimCount: 5, outputBrimOffset: 0 }, shots: [0.15, 1] },
  // three parts on one plate
  { label: "plate of three", models: [{ name: "bracket", x: -45, y: 30 }, { name: "snap_box-box", x: 40, y: 30 }, { name: "plate", x: 0, y: -60 }], shots: [1] },
];
const jobs = process.argv.slice(2).length
  ? process.argv.slice(2).map((a) => ({ models: a.split("+").map((name) => ({ name })) }))
  : SUITE.filter((j) => !process.env.ONLY || new RegExp(process.env.ONLY).test(j.label ?? ""));  // ONLY=regex: some of the suite
for (const job of jobs) {
  const label = job.label ?? job.models.map((m) => m.name).join("+");
  let peak = rss();
  const sampler = setInterval(() => { peak = Math.max(peak, rss()); }, 100);
  const { label: _, shots, ...args } = job;
  const r = await page.evaluate((a) => window.slice(a), { ...args, device }).catch((e) => ({ error: e.message }));
  clearInterval(sampler);
  if (r.error) { console.log(`${label}: ERROR ${r.error}`); continue; }
  const file = label.replace(/[^a-z0-9_-]+/gi, "_");
  writeFileSync(join(HERE, "out", `${file}.gcode`), r.gcode);
  console.log(`${label}: ${JSON.stringify(r.timings)} | ${(r.gcode.length / 1e3).toFixed(0)} kB | ${gstats(r.gcode)} | print ${(r.time / 60).toFixed(1)} min, filament ${(r.filament / 1000).toFixed(2)} m | page frame gap ${r.frameGap} ms | peak ${peak} MB${r.errors.length ? ` | worker errors ${r.errors.join("; ")}` : ""}`);
  const heaps = [];
  for (const w of page.workers()) {
    const h = await w.client.send("Runtime.getHeapUsage").catch(() => null);
    if (h) heaps.push(`${w.url().split("/").pop()} ${Math.round(h.usedSize / 1e6)}/${Math.round(h.totalSize / 1e6)} MB`);
  }
  if (heaps.length) console.log(`  worker heaps (used/total): ${heaps.join(", ")}`);
  for (const f of shots ?? []) {
    const ms = await page.evaluate((u) => window.preview(u), f);
    await (await page.$("#preview")).screenshot({ path: join(HERE, "out", `${file}-${Math.round(f * 100)}.png`) });
    console.log(`  preview at ${Math.round(f * 100)} % of the layers: ${ms} ms`);
  }
}
const other = requests.filter((q) => q.status !== 200);
console.log(`\nrequests: ${requests.length}, ${(requests.reduce((s, q) => s + q.bytes, 0) / 1e6).toFixed(2)} MB from ${origin}`);
for (const q of requests) console.log(`  ${q.status} ${q.path} ${(q.bytes / 1e3).toFixed(0)} kB`);
console.log(`errors: ${errors.length}`);
for (const e of [...new Set(errors)].slice(0, 30)) console.log(`  ${e}`);
await browser.close();
server.close();
