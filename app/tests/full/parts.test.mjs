// Several parts in one file in the page (docs/08, phase 2 step 1): each part in its own colour, the timeline across
// part blocks, rolling back across them, and selecting a part's faces with that part's selectors.
import { after } from "node:test";
import { check } from "../common.mjs";
import { openApp, steps } from "../ui/env.mjs";

const app = await openApp("parts");
after(() => app.close());
const { page } = app;
const step = steps(app);

const PATH = "caad-examples/parts/box.py";
const design = `from build123d import *

width = 60
depth = 40

with BuildPart() as box:
    Box(width, depth, 25, align=(Align.CENTER, Align.CENTER, Align.MIN))

    offset(amount=-2, openings=box.faces().sort_by(Axis.Z)[-1])

with BuildPart() as lid:
    with BuildSketch(box.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk1:
        Rectangle(width, depth)

    extrude(sk1.sketch, amount=2)

with box:
    Cylinder(4, 2, align=(Align.CENTER, Align.CENTER, Align.MIN), mode=Mode.SUBTRACT)
`;
const result = () => page.evaluate(() => {
  const r = window.caad.state.result;
  return { ok: r.ok, upto: r.upto, parts: r.mesh?.parts?.map((p) => p.name) ?? [], features: r.timeline.features.map((f) => f.part) };
});

step("a design with a box and a lid: both parts, each in its own colour", async () => {
  await page.evaluate(async ([path, src]) => { await window.caad.state.workspace.write(path, src); await window.caad.refresh(); await window.caad.openPart(path); }, [PATH, design]);
  await page.waitForFunction((p) => window.caad.state.path === p && window.caad.state.result?.timeline?.parts?.length === 2 && !window.caad.kernel.buildInflight, { timeout: 60_000 }, PATH);
  const r = await result();
  check(r.ok && r.parts.join() === "box,lid", "both parts are built and shown", r);
  check(r.features.join() === "box,box,lid,lid,box", "each feature knows its part", r.features);
  const colours = await page.evaluate(() => {
    const v = window.caad.viewer, [box, lid] = v.data.parts;
    const c = v.faces.geometry.getAttribute("color");
    const at = (f) => { const vtx = v.faceVertices[f][0]; return [c.getX(vtx), c.getY(vtx), c.getZ(vtx)].map((x) => x.toFixed(3)).join(); };
    return { box: at(box.faces[0]), lid: at(lid.faces[0]) };
  });
  check(colours.box !== colours.lid, "the box and the lid have different colours", colours);
});

step("rolling back across part blocks: the lid only once its extrude is reached", async () => {
  const rollTo = async (i) => { await page.evaluate((x) => { window.caad.state.upto = x; window.caad.rebuild(); }, i); await page.waitForFunction((x) => window.caad.state.result?.upto === x && !window.caad.kernel.buildInflight, { timeout: 30_000 }, i); return result(); };
  check((await rollTo(2)).parts.join() === "box", "at the lid's sketch: only the box");
  check((await rollTo(3)).parts.join() === "box,lid", "at the lid's extrude: both");
  await page.evaluate(() => { window.caad.state.upto = null; window.caad.rebuild(); });
  await page.waitForFunction(() => window.caad.state.result?.upto === 4 && !window.caad.kernel.buildInflight, { timeout: 30_000 });
});

step("selecting a lid face: the chip's selector starts from the lid", async () => {
  const index = await page.evaluate(async () => (await window.caad.kernel.resolve("face", "lid.faces().sort_by(Axis.Z)[-1]")).value[0]);
  await page.evaluate((i) => window.caad.viewer.onSelect([{ kind: "face", index: i }]), index);
  await page.waitForFunction(() => /lid\.faces\(\)/.test(document.querySelector("#selection")?.textContent ?? ""), { timeout: 10_000 });
  check(true, "the selector names the lid");
  await app.shot("parts-design.png");
});
