// Bundles Kiri:Moto's slicing worker from a grid-apps checkout into dist/, with the options of Kiri's own build
// (bin/esbuild.config.mjs), minified: the worker (slices; our page talks to it, kiri.mjs) and the pool worker (its
// helpers). No Kiri UI or app code: Kiri's Engine class would bring its whole app onto the page. Also:
// - the WebAssembly the worker loads, with Kiri's fixed /wasm/ paths made relative to the worker's own URL, so the
//   site can live in a subfolder;
// - dist/kiri-defaults.json: Kiri's default FDM printer and process settings, which a client must send in full;
// - dist/prusa-mk3s.json: Kiri's profile of the printer the spike slices for.
// Usage: node build.mjs <grid-apps checkout> [--dev]   (after npm install and the webpack steps there: docs/02, Spike 5)
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const src = process.argv[2];
if (!src) throw new Error("usage: node build.mjs <grid-apps checkout> [--dev]");
const dev = process.argv.includes("--dev");
const out = join(dirname(fileURLToPath(import.meta.url)), "dist");
const { build } = createRequire(join(src, "package.json"))("esbuild");

// The worker runs at dist/kiri-work.js, its WebAssembly is in dist/wasm/.
const PATCHES = {
  "src/geo/wasm.js": [["fetch('/wasm/kiri-geo.wasm')", "fetch(new URL('./wasm/kiri-geo.wasm', import.meta.url))"]],
  "src/geo/csg.js": [['return "../wasm/manifold.wasm"', 'return new URL("./wasm/manifold.wasm", import.meta.url).href']],
  "src/kiri/mode/sla/work/init-work.js": [["fetch('/wasm/kiri-sla.wasm')", "fetch(new URL('./wasm/kiri-sla.wasm', import.meta.url))"]],
};
const patch = {
  name: "caad-paths",
  setup(b) {
    b.onLoad({ filter: /\.js$/ }, (args) => {
      const rel = args.path.slice(src.replace(/\/$/, "").length + 1);
      if (!PATCHES[rel]) return undefined;
      let code = readFileSync(args.path, "utf8");
      for (const [a, z] of PATCHES[rel]) {
        if (!code.includes(a)) throw new Error(`${rel}: '${a}' not found: Kiri changed, update the patch`);
        code = code.replace(a, z);
      }
      return { contents: code, loader: "js" };
    });
  },
};
// Kiri's printer list, which its own build writes to src/pack/kiri-devs.js: here made from src/kiri/dev/ in memory.
const devices = {
  name: "kiri-devs",
  setup(b) {
    b.onResolve({ filter: /pack\/kiri-devs\.js$/ }, () => ({ path: "kiri-devs", namespace: "kiri-devs" }));
    b.onLoad({ filter: /.*/, namespace: "kiri-devs" }, () => {
      const root = join(src, "src/kiri/dev");
      const devs = Object.fromEntries(readdirSync(root).map((type) => [type, Object.fromEntries(readdirSync(join(root, type))
        .map((f) => [f.replace(/\.json$/, ""), JSON.parse(readFileSync(join(root, type, f), "utf8"))]))]));
      return { contents: `export const devices = ${JSON.stringify(devs)};`, loader: "js" };
    });
  },
};
const opts = {
  bundle: true, format: "esm", platform: "browser", target: "es2022", minify: !dev, sourcemap: false,
  define: { "process.env.NODE_ENV": '"production"' }, plugins: [patch, devices],
  external: ["module", "node:module", "./constants", "./voronoi_structures", "./voronoi_ctypes", "../thirdparty/jsbn",
    "./collections", "./voronoi_predicates", "./voronoi_builder", "./point_data", "./segment_data", "./cppgen",
    "./voronoi_diagram", "./voronoi"],
  logOverride: { "duplicate-class-member": "silent", "duplicate-object-key": "silent", "direct-eval": "silent" },
  logLevel: "warning",
};
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "wasm"), { recursive: true });
for (const [entry, file] of [["src/kiri/run/worker.js", "kiri-work.js"], ["src/kiri/run/minion.js", "kiri-pool.js"]]) {
  await build({ ...opts, entryPoints: [join(src, entry)], outfile: join(out, file) });
}
cpSync(join(src, "src/wasm/kiri-geo.wasm"), join(out, "wasm/kiri-geo.wasm"));
cpSync(join(src, "src/wasm/kiri-sla.wasm"), join(out, "wasm/kiri-sla.wasm"));
cpSync(join(src, "node_modules/manifold-3d/manifold.wasm"), join(out, "wasm/manifold.wasm"));
cpSync(join(src, "src/kiri/dev/fdm/Prusa.i3.MK3S+.json"), join(out, "prusa-mk3s.json")); // the spike's printer

// Kiri's defaults, as data.
const tmp = join(out, ".defaults.mjs");
await build({
  ...opts, minify: false, plugins: [], outfile: tmp,
  stdin: { resolveDir: src, contents: 'import "./src/add/class.js"; export { conf } from "./src/kiri/app/conf/defaults.js";' },
});
globalThis.self ??= globalThis; // Kiri's polyfills attach to self
const { conf } = await import(pathToFileURL(tmp).href);
rmSync(tmp);
writeFileSync(join(out, "kiri-defaults.json"), JSON.stringify({ device: conf.defaults.fdm.d, process: conf.defaults.fdm.p }, null, 1));

const version = JSON.parse(readFileSync(join(src, "package.json"), "utf8")).version;
for (const f of ["kiri-work.js", "kiri-pool.js", "wasm/kiri-geo.wasm", "wasm/manifold.wasm", "kiri-defaults.json"])
  console.log(f.padEnd(20), (statSync(join(out, f)).size / 1e6).toFixed(2), "MB");
console.log(`Kiri:Moto ${version}`);
