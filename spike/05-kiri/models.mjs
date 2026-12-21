// STLs of CAAD's examples, one per part, exported by CAAD's own kernel (booted in Node as the kernel tests boot it),
// into models/: what the slicer is fed in the spike. Usage: node models.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { call, py, read } from "../../app/tests/kernel/env.mjs";

const out = new URL("models/", import.meta.url);
mkdirSync(out, { recursive: true });
py.FS.mkdirTree("/project");
py.FS.writeFile("/project/params.py", read("examples/caad-examples/params.py"));
py.runPython("import sys; sys.path.insert(0, '/project')");
for (const design of ["bracket", "plate", "pump_body", "snap_box"]) {
  const r = call("export_part", read(`examples/caad-examples/designs/${design}.py`), `${design}.py`, "stl");
  for (const f of r.files) {
    const name = f.part && f.part !== design ? `${design}-${f.part}` : design;
    writeFileSync(new URL(`${name}.stl`, out), Buffer.from(f.data));
    console.log(`${name}.stl`, f.data.length, "bytes");
  }
}
