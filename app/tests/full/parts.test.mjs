// Several parts in one file in the page (docs/08, phase 2 step 1): each part in its own colour, the timeline across
// part blocks, rolling back across them, and selecting a part's faces with that part's selectors.
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { check } from "../common.mjs";
import { openApp, sleep, steps } from "../ui/env.mjs";

const app = await openApp("parts");
after(() => app.close());
const { page } = app;
const step = steps(app);

const PATH = "caad-examples/designs/box.py";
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

step("the parts list above the features: each part's colour and name; feature rows striped in their part's colour", async () => {
  const rows = await page.$$eval("#part-list li.part", (ls) => ls.map((l) => ({ name: l.dataset.part, swatch: getComputedStyle(l.querySelector(".swatch")).backgroundColor })));
  check(rows.map((r) => r.name).join() === "box,lid" && rows[0].swatch !== rows[1].swatch, "two rows, two colours", rows);
  const stripes = await page.$$eval("#timeline li.feature", (ls) => ls.map((l) => l.dataset.part));
  check(stripes.join() === "box,box,lid,lid,box", "each feature row knows its part (the stripe)", stripes);
});

step("hiding the lid: not drawn, not picked; the eye shows it again", async () => {
  const lidFaces = () => page.evaluate(() => { const v = window.caad.viewer, [, lid] = v.data.parts; return [...v.faceOfTriangle].filter((f) => f >= lid.faces[0]).length; });
  check(await lidFaces() > 0, "the lid's triangles are drawn");
  await page.click('#part-list li[data-part="lid"] .eye');
  await page.waitForFunction(() => document.querySelector('#part-list li[data-part="lid"]')?.classList.contains("hidden-part"), { timeout: 5000 });
  check(await lidFaces() === 0, "hidden: none of the lid's triangles are drawn (so none are picked)");
  await page.evaluate(() => { window.caad.state.upto = null; window.caad.rebuild(); });
  await page.waitForFunction(() => !window.caad.kernel.buildInflight, { timeout: 30_000 });
  check(await lidFaces() === 0, "and it stays hidden after a rebuild");
  await page.click('#part-list li[data-part="lid"] .eye');
  await page.waitForFunction(() => !document.querySelector('#part-list li[data-part="lid"]')?.classList.contains("hidden-part"), { timeout: 5000 });
  check(await lidFaces() > 0, "shown again");
});

step("hovering a part's row marks the whole part in the view", async () => {
  const colours = () => page.evaluate(() => {
    const v = window.caad.viewer, [box, lid] = v.data.parts, c = v.faces.geometry.getAttribute("color");
    const at = (f) => { const i = v.faceVertices[f][0]; return [c.getX(i), c.getY(i), c.getZ(i)].map((x) => x.toFixed(3)).join(); };
    return { lid: at(lid.faces[0]), lid2: at(lid.faces[0] + 1), box: at(box.faces[0]) };
  });
  await page.mouse.move(5, 5); // off the lid's row (the last step clicked its eye)
  await page.waitForFunction(() => window.caad.viewer.hoveredPart === null, { timeout: 5000 });
  const before = await colours();
  await page.hover('#part-list li[data-part="lid"]');
  const during = await colours();
  check(during.lid !== before.lid && during.lid === during.lid2 && during.box === before.box, "the lid's faces turn the hover colour, the box stays", { before, during });
  await page.mouse.move(5, 5);
  await page.waitForFunction((b) => { const v = window.caad.viewer, c = v.faces.geometry.getAttribute("color"), i = v.faceVertices[v.data.parts[1].faces[0]][0]; return [c.getX(i), c.getY(i), c.getZ(i)].map((x) => x.toFixed(3)).join() === b; }, { timeout: 5000 }, before.lid);
});

step("F2 on a part renames its block and every use; Undo renames it back", async () => {
  await page.focus('#part-list li[data-part="lid"]');
  await page.keyboard.press("F2");
  await page.waitForSelector("#part-list li.editing input", { timeout: 5000 });
  await page.keyboard.down("Control"); await page.keyboard.press("a"); await page.keyboard.up("Control");
  await page.keyboard.type("cap");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.caad.state.result?.timeline?.parts?.map((p) => p.name).join() === "box,cap" && !window.caad.kernel.buildInflight, { timeout: 30_000 });
  const code = await page.evaluate(() => window.caad.editor.text);
  check(code.includes("with BuildPart() as cap:") && !/\blid\b/.test(code), "the block is cap now", code);
  check(/Renamed lid to cap/.test(await app.message()), "the message says so, with Undo", await app.message());
  await page.evaluate(() => [...document.querySelectorAll("#messages button")].find((b) => b.textContent === "Undo").click());
  await page.waitForFunction(() => window.caad.state.result?.timeline?.parts?.map((p) => p.name).join() === "box,lid" && !window.caad.kernel.buildInflight, { timeout: 30_000 });
  check((await page.evaluate(() => window.caad.editor.text)).includes("with BuildPart() as lid:"), "Undo: lid again");
});

step("the selection chip names the part", async () => {
  const index = await page.evaluate(async () => (await window.caad.kernel.resolve("face", "lid.faces().sort_by(Axis.Z)[-1]")).value[0]);
  await page.evaluate((i) => { window.caad.viewer.setSelection([{ kind: "face", index: i }]); window.caad.viewer.onSelect(window.caad.viewer.selection); }, index);
  await page.waitForFunction(() => /^lid · Face · plane/.test(document.querySelector("#selection .title")?.textContent ?? ""), { timeout: 10_000 });
  check(true, "lid · Face · plane");
  await app.shot("parts-list.png");
});

step("export (step 5): a part from the parts list or the view, alone; the design as one STEP assembly or one STL per part", async () => {
  const clickItem = async (label, header) => {
    await page.waitForSelector(".menu button.it", { timeout: 10_000 });
    return page.evaluate(([l, h]) => {
      const menu = document.querySelector(".menu");
      const heads = [...menu.querySelectorAll(".h")].map((x) => x.textContent);
      let section = null;
      for (const el of menu.children) {
        if (el.classList.contains("h")) section = el.textContent;
        else if (el.matches("button.it") && el.querySelector(".l").textContent === l && (!h || section === h)) { el.click(); return heads; }
      }
      return heads;
    }, [label, header]);
  };
  const has = (p) => page.waitForFunction((x) => window.caad.state.files.some((f) => f.path === x), { timeout: 60_000 }, p);
  await page.click('#part-list li[data-part="lid"]', { button: "right" });
  await clickItem("Export STL");
  await has("caad-examples/exports/box/lid.stl");
  check(/^Exported caad-examples\/exports\/box\/lid\.stl \(\d+ kB\)/.test(await app.message()) && !/Download$/.test(await app.message()), "the parts list: the lid alone, the message says where", await app.message());

  // The view: right-click a face of the box, and its part's section offers the same.
  const face = await page.evaluate(async () => (await window.caad.kernel.resolve("face", "box.faces().sort_by(Axis.X)[0]")).value[0]);
  await page.evaluate((i) => window.caad.viewer.onContext({ kind: "face", index: i, type: "PLANE", point: [-30, 0, 10] }, new MouseEvent("contextmenu", { clientX: 500, clientY: 300 })), face);
  const heads = await clickItem("Export STEP", "box · part");
  check(heads.join() === "Face · plane,box · part", "the view's menu: the face, then its part", heads);
  await has("caad-examples/exports/box/box.step");
  const lidStl = await page.evaluate(async () => (await window.caad.state.workspace.blob("caad-examples/exports/box/lid.stl")).size);

  // The design: STL one per part (the top bar), STEP one assembly with the parts named (the Files tree).
  await page.click('#commands [data-command="export"]');
  await clickItem("STL");
  await page.waitForFunction(() => /Exported 2 STL files into caad-examples\/exports\/box\/: box\.stl, lid\.stl/.test(window.caad.lastMessage()), { timeout: 60_000 });
  await page.click("#tab-files");
  await page.click(`#parts li.file[data-path="${PATH}"]`, { button: "right" });
  await clickItem("Export STEP");
  await has("caad-examples/exports/box.step");
  const step = await page.evaluate(async () => {
    const ws = window.caad.state.workspace;
    return { text: await (await ws.blob("caad-examples/exports/box.step")).text(), lid: (await ws.blob("caad-examples/exports/box/lid.stl")).size };
  });
  check(step.text.startsWith("ISO-10303-21;") && /PRODUCT\('box'/.test(step.text) && /PRODUCT\('lid'/.test(step.text), "one STEP file, its parts named box and lid");
  check(step.lid === lidStl, "the lid's STL from the design is the same as the lid's own");
  await page.click("#tab-timeline");
});

step("making a part in the GUI: Extrude, Part New part, a typed name; the lid's own block (step 3)", async () => {
  const path = "caad-examples/designs/tray.py";
  const tray = `from build123d import *

with BuildPart() as tray:
    Box(60, 40, 20, align=(Align.CENTER, Align.CENTER, Align.MIN))

    with BuildSketch(tray.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk1:
        Rectangle(60, 40)
`;
  await page.evaluate(async ([p, src]) => { await window.caad.state.workspace.write(p, src); await window.caad.refresh(); await window.caad.openPart(p); }, [path, tray]);
  await page.waitForFunction((p) => window.caad.state.path === p && window.caad.state.result?.ok && !window.caad.kernel.buildInflight, { timeout: 60_000 }, path);
  await page.click('#commands [data-command="extrude"]');
  await page.waitForSelector('#feature-panel:not([hidden]) [data-field="part"] select', { timeout: 30_000 });
  const rows = () => page.$$eval("#feature-panel .row", (r) => r.map((x) => x.dataset.field));
  check(await page.$eval('#feature-panel [data-field="part"] select', (s) => s.value) === "tray" && (await rows()).includes("mode"), "the new extrude is the tray's, with a Result", await rows());
  await page.select('#feature-panel [data-field="part"] select', "<new>");
  const name = await page.waitForSelector('#feature-panel [data-field="new_part"] input', { timeout: 5000 });
  check(await name.evaluate((i) => i.value === "part1" && document.activeElement === i), "New part: a name field, prefilled part1 and focused");
  check(!(await rows()).includes("mode"), "no Result for a new part");
  await page.keyboard.type("Lid hinge!");
  check(await name.evaluate((i) => i.value) === "lid_hinge", "typed names are Python names", await name.evaluate((i) => i.value));
  await page.click("#feature-panel .primary");
  await page.waitForFunction(() => window.caad.state.result?.timeline?.parts?.map((p) => p.name).join() === "tray,lid_hinge" && !window.caad.state.result.preview && !window.caad.kernel.buildInflight, { timeout: 60_000 });
  const code = await page.evaluate(() => window.caad.editor.text);
  check(code.endsWith("Align.MIN))\n\nwith BuildPart() as lid_hinge:\n    with BuildSketch(tray.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk1:\n        Rectangle(60, 40)\n\n    extrude(sk1.sketch, amount=10)\n\nlid_hinge_fastened = fastened(tray, lid_hinge)\n")
    && code.includes("from caad import fastened\n"), "a new block with the sketch and the extrude; drawn on the tray, so fastened to it", code);
  const r = await result();
  check(r.ok && r.parts.join() === "tray,lid_hinge" && r.features.join() === "tray,lid_hinge,lid_hinge,", "two parts, built; the mate has no part", r);
  await app.shot("parts-new-part.png");
});

step("fillet and mirror on the first of two parts: in its block; mirror about its face into a new part", async () => {
  const path = "caad-examples/designs/pair.py";
  const pair = `from build123d import *

with BuildPart() as base:
    Box(20, 20, 5)

with BuildPart() as lid:
    with Locations((40, 0, 0)):
        Box(20, 20, 5)
`;
  const text = () => page.evaluate(() => window.caad.editor.text);
  const built = (n) => page.waitForFunction((x) => window.caad.state.result?.timeline?.features?.length === x && window.caad.state.result.ok && !window.caad.state.result.preview && !window.caad.kernel.buildInflight, { timeout: 60_000 }, n);
  const pick = async (kind, expr) => { // again until it holds: the selection before a rebuild is picked again after it
    for (let i = 0; i < 5; i++) {
      await page.evaluate(async ([k, e]) => {
        const r = await window.caad.kernel.highlightIndices(e);
        window.caad.viewer.onSelect((k === "edge" ? r.edges : r.faces).map((index) => ({ kind: k, index })));
      }, [kind, expr]);
      const held = await page.waitForFunction((x) => window.caad.state.selection.length === 1 && window.caad.state.selection[0].items[0]?.kind === x, { timeout: 5000 }, kind).then(() => true, () => false);
      if (held && (await new Promise((r) => setTimeout(r, 1000)).then(() => page.evaluate((x) => window.caad.state.selection[0]?.items[0]?.kind === x, kind)))) return;
    }
    throw new Error(`could not select ${expr}`);
  };
  await page.evaluate(async ([p, src]) => { await window.caad.state.workspace.write(p, src); await window.caad.refresh(); await window.caad.openPart(p); }, [path, pair]);
  await page.waitForFunction((p) => window.caad.state.path === p && window.caad.state.result?.ok && !window.caad.kernel.buildInflight, { timeout: 60_000 }, path);
  await pick("edge", "base.edges().filter_by(Axis.Z)");
  await page.click('#commands [data-command="fillet"]');
  await page.waitForSelector("#feature-panel:not([hidden]) .row", { timeout: 30_000 });
  await page.click("#feature-panel .primary");
  await built(3);
  check((await text()).endsWith("        Box(20, 20, 5)\n\nwith base:\n    fillet(base.edges().filter_by(Axis.Z), radius=1)\n"), "the fillet is base's: `with base:`", await text());
  await pick("face", "base.faces().sort_by(Axis.X)[0]");
  await page.click('#commands [data-command="mirror"]');
  await page.waitForSelector('#feature-panel:not([hidden]) [data-field="into"] select', { timeout: 30_000 });
  const fields = await page.$$eval("#feature-panel .row select", (s) => Object.fromEntries(s.map((x) => [x.closest(".row").dataset.field, x.value])));
  check(fields.of === "base" && fields.into === "" && /^Plane\(base\.faces\(\)/.test(fields.about), "Mirror base, into itself, about the selected face", fields);
  await page.select('#feature-panel [data-field="into"] select', "<new>");
  const name = await page.waitForSelector('#feature-panel [data-field="new_part"] input', { timeout: 5000 });
  check(await name.evaluate((i) => i.value) === "base_mirrored", "the new part's name: base_mirrored");
  await page.click("#feature-panel .primary");
  await page.waitForFunction(() => window.caad.state.result?.timeline?.parts?.length === 3 && !window.caad.state.result.preview && !window.caad.kernel.buildInflight, { timeout: 60_000 });
  check(/\nwith BuildPart\(\) as base_mirrored:\n    mirror\(base\.part, about=Plane\(base\.faces\(\)[^\n]*\)\)\n$/.test(await text()), "a mirrored copy of base as its own part", await text());
  const r = await result();
  check(r.ok && r.parts.join() === "base,lid,base_mirrored", "three parts", r);
});

step("a part without a solid: not listed; deleting the last solid of a part whose sketch another part uses removes it", async () => {
  const path = "caad-examples/designs/shared.py";
  const shared = `from build123d import *

with BuildPart() as part1:
    with BuildSketch(mode=Mode.PRIVATE) as sk1:
        Rectangle(20, 10)
    extrude(sk1.sketch, amount=5)

with BuildPart() as part2:
    extrude(sk1.sketch, amount=-5)
`;
  await page.evaluate(async ([p, src]) => { await window.caad.state.workspace.write(p, src); await window.caad.refresh(); await window.caad.openPart(p); }, [path, shared]);
  await page.waitForFunction((p) => window.caad.state.path === p && window.caad.state.result?.ok && !window.caad.kernel.buildInflight, { timeout: 60_000 }, path);
  await page.focus('#timeline li.feature[data-index="1"]');
  await page.keyboard.press("Delete");
  await page.waitForFunction(() => window.caad.state.result?.timeline?.parts?.map((p) => p.name).join() === "part2" && !window.caad.kernel.buildInflight, { timeout: 60_000 });
  const code = await page.evaluate(() => window.caad.editor.text);
  check(code === "from build123d import *\n\nwith BuildPart() as part2:\n    with BuildSketch(mode=Mode.PRIVATE) as sk1:\n        Rectangle(20, 10)\n    extrude(sk1.sketch, amount=-5)\n", "part1 gone, its sketch in part2", code);
  check(/part1 had no solid left and is gone; sk1 moved to part2/.test(await app.message()), "the message says so", await app.message());

  await page.evaluate(async (p) => { await window.caad.state.workspace.write(p, "from build123d import *\n\nwith BuildPart() as part1:\n    with BuildSketch(mode=Mode.PRIVATE) as sk1:\n        Rectangle(20, 10)\n\nwith BuildPart() as part2:\n    Box(5, 5, 5)\n"); await window.caad.openPart(p); }, path);
  await page.waitForFunction(() => window.caad.state.result?.timeline?.parts?.[0]?.empty && !window.caad.kernel.buildInflight, { timeout: 60_000 });
  const listed = await page.$$eval("#part-list li.part", (li) => li.map((x) => x.dataset.part));
  const tree = await page.$$eval(`#parts li.part-row[data-path="${path}"]`, (li) => li.map((x) => x.dataset.part));
  check(listed.join() === "part2" && tree.join() === "part2", "part1 has only a sketch: not a part in the list or the tree", { listed, tree });
  await page.focus('#timeline li.feature[data-index="0"]');
  await page.keyboard.press("Delete");
  await page.waitForFunction(() => window.caad.state.result?.timeline?.parts?.map((p) => p.name).join() === "part2" && !window.caad.kernel.buildInflight, { timeout: 60_000 });
  const left = await page.evaluate(() => window.caad.editor.text);
  check(left === "from build123d import *\n\nwith BuildPart() as part2:\n    Box(5, 5, 5)\n" && /part1 had nothing left and is gone/.test(await app.message()), "deleting its sketch removes part1, no pass", [left, await app.message()]);
  await app.shot("parts-no-solid.png");
});

step("Insert part (step 6): the box's lid, linked, as lid1; a STEP file from the computer into imports/; renaming the lid follows", async () => {
  const path = "caad-examples/designs/tray.py";
  const pick = async (label, meta) => {
    await page.waitForSelector(".menu button.it", { timeout: 30_000 });
    const items = await page.$$eval(".menu button.it", (b) => b.map((x) => ({ l: x.querySelector(".l").textContent, m: x.querySelector(".meta")?.textContent ?? "", off: x.disabled })));
    const i = items.findIndex((x) => x.l === label && (meta === undefined || x.m === meta));
    check(i >= 0, `the menu has ${label}`, items);
    await (await page.$$(".menu button.it"))[i].click(); // a real click: the file chooser needs one
    return items;
  };
  await page.evaluate(async (p) => { await window.caad.openPart(p); }, path);
  await page.waitForFunction((p) => window.caad.state.path === p && window.caad.state.result?.ok && !window.caad.kernel.buildInflight, { timeout: 60_000 }, path);
  await page.click('#commands [data-command="insert"]');
  const items = await pick("lid", "box");
  check(items.some((i) => i.l === "lid" && i.m === "box" && !i.off) && items.some((i) => i.l === "From your computer…"), "the box's parts and From your computer", items);
  await page.waitForFunction(() => window.caad.state.result?.timeline?.parts?.map((p) => p.name).join() === "tray,lid_hinge,lid1" && !window.caad.kernel.buildInflight, { timeout: 60_000 });
  let code = await page.evaluate(() => window.caad.editor.text);
  check(code.includes("from designs.box import lid\n") && code.endsWith("with BuildPart() as lid1:\n    insert(lid.part)\n"), "the import and a block", code);
  check(/^Inserted lid from box as lid1 · linked/.test(await app.message()), "the message", await app.message());
  check(await page.$$eval("#timeline li.feature", (li) => li.some((x) => /Import · lid from box/.test(x.textContent))), "the timeline's Import row");

  const stepText = await page.evaluate(async () => (await window.caad.state.workspace.blob("caad-examples/exports/box.step")).text());
  const file = join(tmpdir(), "caad-box.step");
  writeFileSync(file, stepText);
  await page.click('#commands [data-command="insert"]');
  const [chooser] = await Promise.all([page.waitForFileChooser({ timeout: 10_000 }), pick("From your computer…")]);
  await chooser.accept([file]);
  await page.waitForFunction(() => window.caad.state.files.some((f) => f.path === "caad-examples/imports/caad-box.step"), { timeout: 30_000 });
  const asked = await pick("One part per body");
  check(asked.map((i) => i.l).join() === "One part,One part per body" && asked[1].m === "box, lid", "an assembly: one part or one per body", asked);
  await page.waitForFunction(() => window.caad.state.result?.timeline?.parts?.length === 5 && !window.caad.kernel.buildInflight, { timeout: 60_000 });
  code = await page.evaluate(() => window.caad.editor.text);
  check(/insert\(step_body\("imports\/caad-box\.step", "box"\)\)/.test(code) && (await page.evaluate(() => window.caad.state.result.ok)), "its bodies as parts, built", code);

  await page.evaluate(async (p) => { await window.caad.openPart(p); }, PATH);
  await page.waitForFunction((p) => window.caad.state.path === p && window.caad.state.result?.ok && !window.caad.kernel.buildInflight, { timeout: 60_000 }, PATH);
  await page.focus('#part-list li[data-part="lid"]');
  await page.keyboard.press("F2");
  await page.waitForSelector("#part-list li.editing input", { timeout: 5000 });
  await page.keyboard.down("Control"); await page.keyboard.press("a"); await page.keyboard.up("Control");
  await page.keyboard.type("cap");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => /Renamed lid to cap/.test(window.caad.lastMessage()), { timeout: 30_000 });
  check(/also where tray imports it/.test(await app.message()), "the message names tray", await app.message());
  const tray = await page.evaluate((p) => window.caad.state.workspace.read(p), path);
  check(tray.includes("from designs.box import cap\n") && tray.includes("insert(cap.part)"), "tray imports cap now", tray);
  await app.shot("parts-insert.png");
});

step("an empty design: no part until one is made; an inserted STEP file is its part; Import STEP file… only copies into imports/", async () => {
  const path = "caad-examples/designs/empty.py";
  await page.evaluate(async (p) => { await window.caad.state.workspace.write(p, "from build123d import *\n\nwith BuildPart() as empty:\n    pass\n"); await window.caad.refresh(); await window.caad.openPart(p); }, path);
  await page.waitForFunction((p) => window.caad.state.path === p && window.caad.state.result?.ok && !window.caad.kernel.buildInflight, { timeout: 60_000 }, path);
  const shown = () => page.evaluate((p) => ({ list: [...document.querySelectorAll("#part-list li.part")].map((x) => x.dataset.part),
    hidden: document.getElementById("part-list").hidden, tree: [...document.querySelectorAll(`#parts li.part-row[data-path="${p}"]`)].map((x) => x.dataset.part) }), path);
  let s = await shown();
  check(s.hidden && !s.list.length && !s.tree.length, "a new design: no part in the list or the tree", s);

  await page.click('#commands [data-command="insert"]');
  await page.waitForSelector(".menu button.it", { timeout: 30_000 });
  await page.evaluate(() => [...document.querySelectorAll(".menu button.it")].find((x) => x.querySelector(".l").textContent === "caad-box.step").click());
  await page.waitForSelector(".menu button.it", { timeout: 30_000 });
  await page.evaluate(() => [...document.querySelectorAll(".menu button.it")].find((x) => x.querySelector(".l").textContent === "One part").click());
  await page.waitForFunction(() => window.caad.state.result?.timeline?.parts?.[0]?.name === "caad_box1" && !window.caad.kernel.buildInflight, { timeout: 60_000 });
  check(await page.evaluate(() => window.caad.editor.text) === 'from build123d import *\n\nwith BuildPart() as caad_box1:\n    insert(import_step("imports/caad-box.step"))\n', "the empty block became caad_box1");
  await page.waitForFunction((p) => document.querySelectorAll(`#parts li.part-row[data-path="${p}"]`).length === 1, { timeout: 10_000 }, path);
  s = await shown();
  check(!s.hidden && s.list.join() === "caad_box1" && s.tree.join() === "caad_box1", "one part: in the list and the tree", s);

  const file = join(tmpdir(), "caad-plain.step");
  writeFileSync(file, await page.evaluate(async () => (await window.caad.state.workspace.blob("caad-examples/exports/box.step")).text()));
  await page.click("#tab-files");
  await page.click('#parts li.project[data-project="caad-examples"]', { button: "right" });
  await page.waitForSelector(".menu button.it", { timeout: 10_000 });
  const items = await page.$$(".menu button.it");
  const labels = await Promise.all(items.map((b) => b.evaluate((x) => x.querySelector(".l").textContent)));
  const before = await page.evaluate(() => window.caad.editor.text);
  const [chooser] = await Promise.all([page.waitForFileChooser({ timeout: 10_000 }), items[labels.indexOf("Import STEP file…")].click()]);
  await chooser.accept([file]);
  await page.waitForFunction(() => window.caad.state.files.some((f) => f.path === "caad-examples/imports/caad-plain.step") && /^Imported caad-plain\.step into caad-examples\/imports\//.test(window.caad.lastMessage()), { timeout: 30_000 });
  check(await page.evaluate(() => window.caad.editor.text) === before, "the design is unchanged");
  check(/Insert into empty/.test(await app.message()), "the message offers to insert it", await app.message());
  await page.click("#tab-timeline");
});

const grip = (n = 0) => page.$$eval(".handle .grip", (all, n) => { const g = all[n]; const r = g.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }, n);

step("mates: M between an edge of each part makes a hinge; dragging the lid turns it, writing the angle (step 8)", async () => {
  const path = "caad-examples/designs/hinge.py";
  const src = `from build123d import *

with BuildPart() as box:
    Box(40, 30, 20)

with BuildPart() as lid:
    with BuildSketch(Plane.XY.offset(10)) as sk1:
        Rectangle(40, 30)
    extrude(sk1.sketch, amount=3)

lid_fastened = fastened(box, lid)
`.replace("import *\n", "import *\nfrom caad import fastened\n");
  const text = () => page.evaluate(() => window.caad.editor.text);
  await page.evaluate(async ([p, s]) => { await window.caad.state.workspace.write(p, s); await window.caad.refresh(); await window.caad.openPart(p); }, [path, src]);
  await page.waitForFunction((p) => window.caad.state.path === p && window.caad.state.result?.ok && !window.caad.kernel.buildInflight, { timeout: 60_000 }, path);
  await page.evaluate(async () => {
    const one = async (e) => (await window.caad.kernel.highlightIndices(e)).edges[0];
    const a = await one("box.edges().filter_by(Axis.X).group_by(Axis.Z)[-1].sort_by(Axis.Y)[-1]");
    const b = await one("lid.edges().filter_by(Axis.X).group_by(Axis.Z)[0].sort_by(Axis.Y)[-1]");
    window.caad.viewer.selectPicks([a, b].map((index) => ({ kind: "edge", index, type: "LINE", point: [0, 0, 0] })));
  });
  await page.click('#commands [data-command="mate"]');
  await page.waitForSelector('#feature-panel:not([hidden]) [data-field="type"] select', { timeout: 30_000 });
  check(await page.$eval('#feature-panel [data-field="type"] select', (s) => s.value) === "revolute", "two straight edges: a Revolute");
  const reversed = () => page.$eval('#feature-panel [data-field="reverse"] input', (b) => b.checked);
  check(await reversed(), "Reverse direction is set, so that a positive angle opens the lid");
  await page.select('#feature-panel [data-field="type"] select', "slider");
  await page.waitForFunction(() => !document.querySelector('#feature-panel [data-field="reverse"] input').checked, { timeout: 30_000 }); // along the edge: neither way is away
  await page.select('#feature-panel [data-field="type"] select', "revolute");
  await page.waitForFunction(() => document.querySelector('#feature-panel [data-field="reverse"] input').checked, { timeout: 30_000 });
  await page.type('#feature-panel [data-field="range"] input', "(0, 110)");
  await page.waitForFunction(() => !window.caad.kernel.buildInflight && document.querySelector(".handle .label")?.textContent === "0° · min", { timeout: 30_000 });
  await app.shot("parts-mate-dialog.png");
  const inDialog = await grip();
  await page.mouse.move(inDialog.x, inDialog.y);
  await page.mouse.down();
  await page.mouse.move(inDialog.x, inDialog.y - 60, { steps: 5 });
  await page.mouse.up();
  const typed = await page.$eval('#feature-panel [data-field="angle"] input', (i) => +i.value);
  check(typed > 0 && !(await text()).includes("revolute") && (await text()).includes("lid_fastened"), "the grip works in the dialog: it fills in the angle, nothing is written yet", typed);
  await page.$eval('#feature-panel [data-field="angle"] input', (i) => { i.value = ""; i.dispatchEvent(new Event("input")); });
  await page.click("#feature-panel .primary");
  await page.waitForFunction(() => window.caad.state.result?.timeline?.features?.length === 4 && !window.caad.state.result.preview && !window.caad.kernel.buildInflight, { timeout: 60_000 });
  check((await text()).includes("lid_revolute = revolute(box.edges()") && (await text()).includes("lid_revolute = revolute(") && !(await text()).includes("lid_fastened"), "the mate's row, in place of the Fastened one", await text());
  const row = await page.$eval('#timeline li.feature[data-index="3"]', (li) => li.textContent);
  check(/Revolute box ↔ lid/.test(row), "its timeline row", row);
  await page.evaluate(async () => { const f = (await window.caad.kernel.highlightIndices("lid.faces().sort_by(Axis.Z)[-1]")).faces[0]; window.caad.viewer.onSelect([{ kind: "face", index: f, type: "PLANE", point: [0, 0, 0] }]); });
  // The grip on the hinge's arc: turning the view leaves the arc where it is in the model; a drag turns the lid.
  await page.waitForSelector(".handle .grip", { timeout: 10_000 });
  await app.shot("parts-hinge-closed.png");
  const at = await grip();
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x, at.y + 60, { steps: 5 });
  check(await page.$eval(".handle .label", (l) => l.textContent) === "0° · min", "the range stops it at 0");
  for (let i = 1; i <= 60 && await page.$eval(".handle .label", (l) => parseFloat(l.textContent)) < 20; i++) await page.mouse.move(at.x, at.y - 4 * i);
  await app.shot("parts-hinge-dragging.png");
  const shown = await page.$eval(".handle .label", (l) => parseFloat(l.textContent));
  check(shown >= 20 && shown < 30, "dragging up opens the lid, the label shows the angle", shown);
  await page.mouse.up();
  await page.waitForFunction((v) => new RegExp(`angle=${v}\\b`).test(window.caad.editor.text) && !window.caad.kernel.buildInflight, { timeout: 30_000 }, shown);
  const lid = await page.evaluate(() => window.caad.state.result.assembly.placements.lid);
  check(Math.abs(lid[5] - Math.cos((shown * Math.PI) / 180)) < 1e-6 && lid[9] < 0, "the lid opened that far: its front went up", lid);
  await page.waitForSelector(".handle .grip", { timeout: 10_000 }); // the lid is still selected: drag on
  for (const [v, ...dir] of [["front", 0, -1, 0.01], ["right", 1, 0, 0.01], ["back", 1, 1.2, 0.9]]) {
    await page.evaluate((d) => { const { viewer } = window.caad; viewer.viewFrom(viewer.camera.position.clone().set(...d)); }, dir);
    await sleep(500); // the camera's move
    const g = await grip();
    await page.mouse.move(g.x, g.y);
    await page.mouse.down();
    await page.mouse.move(g.x, g.y - 15, { steps: 5 });
    const now = await page.$eval(".handle .label", (l) => parseFloat(l.textContent));
    await app.shot(`parts-hinge-${v}.png`);
    await page.mouse.move(g.x, g.y, { steps: 5 });
    const back = await page.$eval(".handle .label", (l) => parseFloat(l.textContent));
    await page.mouse.up();
    check(now > shown && Math.abs(back - shown) <= 1, `from the ${v}: up opens it further, back again closes it`, [shown, now, back]);
    await page.waitForFunction(() => !window.caad.kernel.buildInflight && document.querySelector(".handle .grip"), { timeout: 30_000 });
  }
  await app.shot("parts-mate.png");
  await page.focus('#timeline li.feature[data-index="2"]');
  await page.keyboard.press("Delete");
  await page.waitForFunction(() => !window.caad.editor.text.includes("lid_revolute") && !window.caad.kernel.buildInflight, { timeout: 30_000 });
  check(/deleted, with lid_revolute/.test(await app.message()), "deleting the lid's extrude takes its mate along, and says so", await app.message());
});

step("a hinge whose angle is a parameter (#63): the drag changes the parameter; one that also shapes the lid is kept, and the message says why", async () => {
  const path = "caad-examples/designs/hinge.py";
  const design = (thick) => `from build123d import *
from caad import revolute

hinge_angle = 0

with BuildPart() as box:
    Box(40, 30, 20)

with BuildPart() as lid:
    with Locations((0, 0, 11)):
        Box(40, 30, ${thick})

lid_hinge = revolute(box.edges().filter_by(Axis.X).group_by(Axis.Z)[-1].sort_by(Axis.Y)[-1], lid.edges().filter_by(Axis.X).group_by(Axis.Z)[0].sort_by(Axis.Y)[-1], angle=hinge_angle, range=(0, 110), reverse=True)
`;
  const text = () => page.evaluate(() => window.caad.editor.text);
  const dragOpen = async () => {
    await page.evaluate(async () => { const f = (await window.caad.kernel.highlightIndices("lid.faces().sort_by(Axis.Z)[-1]")).faces[0]; window.caad.viewer.onSelect([{ kind: "face", index: f, type: "PLANE", point: [0, 0, 0] }]); });
    await page.waitForSelector(".handle .grip", { timeout: 10_000 });
    const at = await grip();
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    for (let i = 1; i <= 60 && await page.$eval(".handle .label", (l) => parseFloat(l.textContent)) < 20; i++) await page.mouse.move(at.x, at.y - 4 * i);
    const shown = await page.$eval(".handle .label", (l) => parseFloat(l.textContent));
    await page.mouse.up();
    return shown;
  };
  for (const [thick, kept] of [["2", false], ["2 + hinge_angle / 100", true]]) {
    const src = design(thick);
    await page.evaluate(async ([p, s]) => { await window.caad.state.workspace.write(p, s); await window.caad.refresh(); await window.caad.openPart(p); }, [path, src]);
    await page.waitForFunction((p, s) => window.caad.state.path === p && window.caad.editor.text === s && window.caad.state.result?.ok && !window.caad.kernel.buildInflight, { timeout: 60_000 }, path, src);
    const shown = await dragOpen();
    if (!kept) {
      await page.waitForFunction((v) => window.caad.editor.text.includes(`hinge_angle = ${v}\n`) && !window.caad.kernel.buildInflight, { timeout: 30_000 }, shown);
      check((await text()).includes("angle=hinge_angle,") && (await app.message()).includes(`hinge_angle: ${shown}°`), "the parameter changed, the mate still uses it", await app.message());
    } else {
      await page.waitForFunction(() => /also sets/.test(document.querySelector("#message")?.textContent ?? "") || /also sets/.test(window.caad.lastMessage?.() ?? ""), { timeout: 30_000 }).catch(() => {});
      check(await text() === src && (await app.message()).includes("which also sets Box at (0, 0, 11)"), "kept: it shapes the lid", await app.message());
      await page.waitForFunction(() => window.caad.state.result.assembly.mates[0].value === 0, { timeout: 30_000 });
    }
  }
  await app.shot("parts-hinge-param.png");
});

step("mates: two flat faces make a Planar, dragged in the plane; a slider and a free part have the same grips", async () => {
  const path = "caad-examples/designs/slide.py";
  const src = `from build123d import *

with BuildPart() as base:
    Box(60, 40, 10)

with BuildPart() as block:
    with Locations((0, 0, 30)):
        Box(15, 10, 8)
`;
  const text = () => page.evaluate(() => window.caad.editor.text);
  const label = (n = 0) => page.$$eval(".handle .label", (all, n) => all[n].textContent, n);
  const settled = () => page.waitForFunction(() => !window.caad.kernel.buildInflight && document.querySelector(".handle .grip"), { timeout: 30_000 });
  const open = async (code) => {
    await page.evaluate(async ([p, s]) => { await window.caad.state.workspace.write(p, s); await window.caad.refresh(); await window.caad.openPart(p); }, [path, code]);
    await page.waitForFunction((p, s) => window.caad.state.path === p && window.caad.editor.text === s && window.caad.state.result?.ok && !window.caad.kernel.buildInflight, { timeout: 60_000 }, path, code);
  };
  const face = (e) => page.evaluate(async (e) => (await window.caad.kernel.highlightIndices(e)).faces[0], e);
  const pickBlock = async () => {
    const f = await face("block.faces().sort_by(Axis.Z)[-1]");
    await page.evaluate((index) => window.caad.viewer.onSelect([{ kind: "face", index, type: "PLANE", point: [0, 0, 0] }]), f);
    await settled();
  };
  const drag = async (n, dx, dy, shot) => {
    const g = await grip(n);
    await page.mouse.move(g.x, g.y);
    await page.mouse.down();
    await page.mouse.move(g.x + dx, g.y + dy, { steps: 6 });
    if (shot) await app.shot(shot);
    const t = await label(n);
    await page.mouse.up();
    return t;
  };

  await open(src);
  await pickBlock();
  check(await page.$$eval(".handle .grip", (g) => g.length) === 3 && await label(2) === "Z", "no mate: a grip each for X, Y and Z");
  await app.shot("parts-free.png");
  check(/^Z -/.test(await drag(2, 0, 40)), "Z down");
  await page.waitForFunction(() => /place\(block, Location\(\(0, 0, -/.test(window.caad.editor.text) && !window.caad.kernel.buildInflight, { timeout: 30_000 });

  await open(src.replace("import *\n", "import *\nfrom caad import place\n") + "\nplace(block, Location((0, 0, -3)))\n");
  const picks = [await face("base.faces().sort_by(Axis.Z)[-1]"), await face("block.faces().sort_by(Axis.Z)[0]")];
  await page.evaluate((p) => window.caad.viewer.selectPicks(p.map((index) => ({ kind: "face", index, type: "PLANE", point: [0, 0, 0] }))), picks);
  await page.click('#commands [data-command="mate"]');
  await page.waitForSelector('#feature-panel:not([hidden]) [data-field="type"] select', { timeout: 30_000 });
  check(await page.$eval('#feature-panel [data-field="type"] select', (s) => s.value) === "planar", "two flat faces: a Planar");
  check(!(await page.$('#feature-panel [data-field="reverse"]')) && !!(await page.$('#feature-panel [data-field="offset"]')), "its own fields");
  await settled();
  const t = await drag(0, 60, 20, "parts-planar-dialog.png");
  const [x, y] = await page.evaluate(() => ["x", "y"].map((k) => +document.querySelector(`#feature-panel [data-field="${k}"] input`).value));
  check(x !== 0 && y !== 0 && t === `x ${x} · y ${y}`, "one grip for both ways, into the dialog's X and Y", [t, x, y]);
  await page.type('#feature-panel [data-field="x_range"] input', "(-20, 20)");
  await page.type('#feature-panel [data-field="y_range"] input', "(-15, 15)");
  await page.click("#feature-panel .primary");
  await page.waitForFunction(() => window.caad.editor.text.includes("x_range=(-20, 20)") && !window.caad.state.result.preview && !window.caad.kernel.buildInflight, { timeout: 60_000 });
  check((await text()).includes("block_planar = planar(base.faces()"), "the mate's row", await text());
  check(!(await text()).includes("place(block") && /removed the place\(\) row of block/.test(await app.message()), "the block's place() row does nothing now: gone, and it says so", await app.message());
  const m = await page.evaluate(() => window.caad.state.result.assembly.placements.block);
  check(Math.abs(m[3] - x) < 1e-6 && Math.abs(m[7] - y) < 1e-6 && Math.abs(m[11] + 21) < 1e-6, "the block lies on the base, moved by x and y", m);
  await pickBlock();
  check(/x 20 max/.test(await drag(0, 500, 100, "parts-planar.png")), "the range stops it");
  await page.waitForFunction(() => /\bx=20\b/.test(window.caad.editor.text) && !window.caad.kernel.buildInflight, { timeout: 30_000 });

  await open(`${src}
block_slider = slider(base.edges().filter_by(Axis.X).group_by(Axis.Z)[-1].sort_by(Axis.Y)[0], block.edges().filter_by(Axis.X).group_by(Axis.Z)[0].sort_by(Axis.Y)[0], range=(-10, 30))
`.replace("import *\n", "import *\nfrom caad import slider\n"));
  await pickBlock();
  check(/^\d+(\.\d+)? mm/.test(await drag(0, 60, 20, "parts-slider.png")), "a slider: one grip, in mm");
  await page.waitForFunction(() => /position=\d/.test(window.caad.editor.text) && !window.caad.kernel.buildInflight, { timeout: 30_000 });
});

step("mates: two circular edges make a Fastened that puts a screw in its hole; the angle and offset are in its dialog (#62)", async () => {
  const path = "caad-examples/designs/screw.py";
  const src = `from build123d import *

with BuildPart() as plate:
    Box(40, 30, 5)
    with Locations((12, 8)):
        Hole(2)

with BuildPart() as screw:
    with Locations((35, 0, 25)):
        Cylinder(2, 10, align=(Align.CENTER, Align.CENTER, Align.MAX))
        Cylinder(4, 3, align=(Align.CENTER, Align.CENTER, Align.MIN))
`;
  await page.evaluate(async ([p, s]) => { await window.caad.state.workspace.write(p, s); await window.caad.refresh(); await window.caad.openPart(p); }, [path, src]);
  await page.waitForFunction((p) => window.caad.state.path === p && window.caad.state.result?.ok && !window.caad.kernel.buildInflight, { timeout: 60_000 }, path);
  await app.shot("parts-screw-before.png");
  await page.evaluate(async () => {
    const one = async (e) => (await window.caad.kernel.highlightIndices(e)).edges[0];
    const a = await one("plate.edges().filter_by(GeomType.CIRCLE).group_by(Axis.Z)[-1][0]");
    const b = await one("screw.edges().filter_by(GeomType.CIRCLE).filter_by(lambda e: e.radius == 2).sort_by(Axis.Z)[-1]");
    window.caad.viewer.selectPicks([a, b].map((index) => ({ kind: "edge", index, type: "CIRCLE", point: [0, 0, 0] })));
  });
  await page.click('#commands [data-command="mate"]');
  await page.waitForSelector('#feature-panel:not([hidden]) [data-field="offset"] input', { timeout: 30_000 });
  check(await page.$eval('#feature-panel [data-field="type"] select', (s) => s.value) === "fastened" && !!(await page.$('#feature-panel [data-field="angle"]')), "two circles: a Fastened, with its fields");
  await page.waitForFunction(() => window.caad.state.result?.preview && window.caad.state.result.assembly?.mates.length === 1, { timeout: 30_000 });
  await app.shot("parts-screw.png");
  const to = await page.evaluate(() => [3, 7, 11].map((i) => +window.caad.state.result.assembly.placements.screw[i].toFixed(6)).join());
  check(to === "-23,8,-22.5", "the preview has the screw in its hole", to);
  await page.click("#feature-panel .primary");
  await page.waitForFunction(() => window.caad.editor.text.includes("screw_fastened = fastened(plate.edges()") && window.caad.state.result?.ok && !window.caad.state.result.preview && !window.caad.kernel.buildInflight, { timeout: 60_000 });
});

step("a sketch belongs to the part it is on (#64): Extrude defaults to it; a sketch on XY whose part has moved to New part", async () => {
  const path = "caad-examples/designs/sketch_on.py";
  const src = `from build123d import *
from caad import revolute

with BuildPart() as box:
    Box(40, 30, 20)

with BuildPart() as lid:
    with Locations((0, 0, 11)):
        Box(40, 30, 2)

lid_hinge = revolute(box.edges().filter_by(Axis.X).group_by(Axis.Z)[-1].sort_by(Axis.Y)[-1], lid.edges().filter_by(Axis.X).group_by(Axis.Z)[0].sort_by(Axis.Y)[-1], angle=60, reverse=True)
`;
  for (const [plane, block, part] of [["box.faces().sort_by(Axis.Y)[0]", "box", "box"], ["Plane.XY", "lid", "<new>"]]) {
    const code = `${src}\nwith ${block}:\n    with BuildSketch(${plane}, mode=Mode.PRIVATE) as sk1:\n        Circle(4)\n`;
    await page.evaluate(async ([p, s]) => { await window.caad.state.workspace.write(p, s); await window.caad.refresh(); await window.caad.openPart(p); }, [path, code]);
    await page.waitForFunction((p, s) => window.caad.state.path === p && window.caad.editor.text === s && window.caad.state.result?.ok && !window.caad.kernel.buildInflight, { timeout: 60_000 }, path, code);
    await page.click('#commands [data-command="extrude"]');
    await page.waitForSelector('#feature-panel:not([hidden]) [data-field="part"] select', { timeout: 30_000 });
    const now = await page.$eval('#feature-panel [data-field="part"] select', (s) => s.value);
    check(now === part, `a sketch on ${plane}: ${part}`, now);
    if (part === "<new>") check(await page.$eval('#feature-panel [data-field="new_part"] input', (i) => i.value) === "part1", "with a name filled in");
    await page.waitForFunction(() => window.caad.state.result?.preview && !window.caad.kernel.buildInflight, { timeout: 30_000 });
    await app.shot(`parts-sketch-on-${block}.png`);
    await page.click("#feature-panel .cancel");
    await page.waitForFunction(() => !window.caad.state.result?.preview && !window.caad.kernel.buildInflight, { timeout: 30_000 });
  }
});

step("sketching on a moved part (#64): the editor, the sketch, its regions, planes and a new part are where the lid is", async () => {
  const path = "caad-examples/designs/sketch_on.py", top = "lid.faces().sort_by(Axis.Z)[-1]";
  const src = await page.evaluate((p) => window.caad.state.workspace.read(p), path).then((s) => s.slice(0, s.indexOf("\nwith lid:")));
  const open = async (code) => {
    await page.evaluate(async ([p, s]) => { await window.caad.state.workspace.write(p, s); await window.caad.refresh(); await window.caad.openPart(p); }, [path, code]);
    await page.waitForFunction((p, s) => window.caad.state.path === p && window.caad.editor.text === s && window.caad.state.result?.ok && !window.caad.kernel.buildInflight, { timeout: 60_000 }, path, code);
  };
  // A point of the lid as drawn, where the lid is shown, on the screen.
  const onLid = (at) => page.evaluate((v) => {
    const { viewer, state } = window.caad, m = state.result.assembly.placements.lid;
    const p = viewer.controls.target.clone().set(...[0, 4, 8].map((r) => m[r] * v[0] + m[r + 1] * v[1] + m[r + 2] * v[2] + m[r + 3]));
    const s = viewer.toScreen(p), r = viewer.canvas.getBoundingClientRect();
    return { x: r.left + s.x, y: r.top + s.y };
  }, at);
  await open(src);
  // S on the open lid's top: the view looks straight at it where it is.
  await page.evaluate(async (e) => { const i = (await window.caad.kernel.highlightIndices(e)).faces[0]; window.caad.viewer.selectPicks([{ kind: "face", index: i, type: "PLANE", point: [0, 0, 0] }]); window.caad.viewer.onSelect(window.caad.viewer.selection); }, top);
  await page.waitForFunction(() => window.caad.state.selection.length > 0, { timeout: 30_000 });
  await page.click('#commands [data-command="sketch"]');
  await page.waitForFunction(() => window.caad.sketcher.active, { timeout: 60_000 });
  const facing = await page.evaluate(() => {
    const { viewer, state } = window.caad, m = state.result.assembly.placements.lid;
    const d = viewer.camera.position.clone().sub(viewer.controls.target).normalize();
    return d.x * m[2] + d.y * m[6] + d.z * m[10];
  });
  check(facing > 0.999, "the view faces the lid's top", facing);
  // A rectangle drawn over the lid: the code is relative to the lid as drawn.
  for (const at of [[-8, -5, 12], [8, 5, 12]]) { const p = await onLid(at); await page.mouse.move(p.x, p.y); await page.mouse.click(p.x, p.y); }
  await page.waitForFunction(() => window.caad.sketcher.model.entities.length > 0, { timeout: 30_000 });
  await app.shot("parts-sketch-moved-editor.png");
  await page.evaluate(() => window.caad.sketcher.finish());
  await page.waitForFunction(() => !window.caad.sketcher.active && window.caad.editor.text.includes("as sk1:") && window.caad.state.result?.ok && window.caad.state.result.sketches.length === 1 && !window.caad.kernel.buildInflight, { timeout: 60_000 });
  const drawn = await page.evaluate(() => { const s = window.caad.state.result.sketches[0]; const pts = s.edges.flatMap((e) => [...e.points]); return { on: s.on, z: pts.filter((_, i) => i % 3 === 2), x: Math.max(...pts.filter((_, i) => i % 3 === 0)) }; });
  check(drawn.on === "lid" && drawn.z.every((z) => Math.abs(z - 12) < 1e-4) && Math.abs(drawn.x - 8) < 1, "drawn on the lid, where clicked", drawn);
  // Extrude: its regions to pick are on the open lid; into the lid, and as a new part, the material is there too.
  await page.evaluate(() => { const v = window.caad.viewer; v.fit(v.data.bbox); });
  await page.click('#commands [data-command="extrude"]');
  await page.waitForSelector('#feature-panel:not([hidden]) [data-field="part"] select', { timeout: 30_000 });
  check(await page.$eval('#feature-panel [data-field="part"] select', (s) => s.value) === "lid", "Extrude defaults to the lid");
  await page.waitForFunction(() => window.caad.state.result?.preview && window.caad.regionPicker() && !window.caad.kernel.buildInflight, { timeout: 30_000 });
  const off = await page.evaluate(() => { const g = window.caad.regionPicker().group, m = window.caad.state.result.assembly.placements.lid; g.updateMatrixWorld(true); const e = g.matrixWorld.clone().transpose().elements; return Math.max(...m.map((v, i) => Math.abs(v - e[i]))); });
  check(off < 1e-6, "the regions are on the lid", off);
  await app.shot("parts-sketch-moved-extrude.png");
  await page.select('#feature-panel [data-field="part"] select', "<new>");
  await page.waitForFunction(() => window.caad.state.result?.preview && window.caad.state.result.assembly?.placements.part1 && !window.caad.kernel.buildInflight, { timeout: 30_000 });
  const same = () => page.evaluate(() => { const p = window.caad.state.result.assembly.placements; return p.part1.join() === p.lid.join() && p.lid.join() !== p.box.join(); });
  check(await same(), "the new part's preview is on the open lid");
  await app.shot("parts-sketch-moved-new.png");
  await page.click("#feature-panel .primary");
  await page.waitForFunction(() => window.caad.editor.text.includes("part1_fastened = fastened(lid, part1)") && window.caad.state.result?.ok && !window.caad.state.result.preview && !window.caad.kernel.buildInflight, { timeout: 60_000 });
  check(await same(), "and so is the part");
  // A plane made from its face, too.
  await open(`${src}\nwith lid:\n    pl1 = Plane(${top}).offset(10)\n`);
  check(await page.evaluate(() => window.caad.state.result.planes[0].on) === "lid", "the plane is on the lid");
  await app.shot("parts-sketch-moved-plane.png");
});

step("a sketch on the box extruded into the open lid (#64): where it was drawn, part of the lid, and editing it shows the lid as it was", async () => {
  const path = "caad-examples/designs/sketch_on.py";
  const src = await page.evaluate((p) => window.caad.state.workspace.read(p), path).then((s) => s.slice(0, s.indexOf("\nwith lid:")));
  const open = async (code) => {
    await page.evaluate(async ([p, s]) => { await window.caad.state.workspace.write(p, s); await window.caad.refresh(); await window.caad.openPart(p); }, [path, code]);
    await page.waitForFunction((p, s) => window.caad.state.path === p && window.caad.editor.text === s && window.caad.state.result?.ok && !window.caad.kernel.buildInflight, { timeout: 60_000 }, path, code);
  };
  const angle = () => page.evaluate(() => window.caad.state.result.assembly.mates[0].value);
  const settled = (preview) => page.waitForFunction((p) => !!window.caad.state.result?.preview === p && window.caad.state.result?.ok && !window.caad.kernel.buildInflight, { timeout: 60_000 }, preview);
  const text = () => page.evaluate(() => window.caad.editor.text);
  await open(`${src}\nwith box:\n    with BuildSketch(box.faces().sort_by(Axis.Y)[0], mode=Mode.PRIVATE) as sk1:\n        with Constrained() as c:\n            circle1 = c.circle((0, 0), 4)\n`.replace("import revolute", "import revolute, Constrained"));
  await page.evaluate(() => { const v = window.caad.viewer; v.fit(v.data.bbox); });
  await page.click('#commands [data-command="extrude"]');
  await page.waitForSelector('#feature-panel:not([hidden]) [data-field="part"] select', { timeout: 30_000 });
  await settled(true);
  await page.select('#feature-panel [data-field="part"] select', "lid");
  await page.waitForFunction(() => window.caad.state.result?.preview && !window.caad.kernel.buildInflight && window.caad.state.result.mesh.parts.find((p) => p.name === "lid").faces[1] > 6, { timeout: 30_000 });
  const front = () => page.evaluate(() => window.caad.viewer.data.bbox[1]); // the box's front face is at -15, the cylinder 10 long
  check(Math.abs(await front() + 25) < 0.01, "the preview is on the box's face, where it was drawn", await front());
  await app.shot("parts-onto-preview.png");
  await page.click("#feature-panel .primary");
  await page.waitForFunction(() => window.caad.editor.text.includes("extrude(onto(lid, sk1.sketch, on=box, at={lid_hinge: 60}), amount=10)"), { timeout: 60_000 });
  await settled(false);
  await open((await text()).replace("angle=60", "angle=120"));
  await app.shot("parts-onto-moved.png");
  check(await angle() === 120 && Math.abs(await front() + 25) > 5, "the lid at 120: it has swung along", await front());
  const edit = async (kind) => {
    const i = await page.evaluate((k) => window.caad.state.result.timeline.features.findLast((f) => f.kind === k).index, kind);
    await (await page.$$("#timeline .feature"))[i].click({ count: 2 });
  };
  await edit("extrude");
  await page.waitForSelector('#feature-panel:not([hidden]) [data-field="part"] select', { timeout: 30_000 });
  await settled(true);
  check(await angle() === 60 && Math.abs(await front() + 25) < 0.01, "editing it shows the lid at 60", await angle());
  check(await page.$eval('#feature-panel [data-field="to_extrude"] select', (s) => s.selectedOptions[0].textContent) === "sk1", "its dialog shows the sketch");
  await page.click("#feature-panel .cancel");
  await page.waitForFunction(() => window.caad.state.result?.assembly?.mates[0].value === 120 && !window.caad.kernel.buildInflight, { timeout: 30_000 });
  await edit("sketch");
  await page.waitForFunction(() => window.caad.sketcher.active, { timeout: 60_000 });
  check(await angle() === 60, "editing its sketch shows the lid at 60 too", await angle());
  await page.evaluate(() => window.caad.sketcher.cancel());
  await page.waitForFunction(() => !window.caad.sketcher.active && window.caad.state.result?.assembly?.mates[0].value === 120 && !window.caad.kernel.buildInflight, { timeout: 30_000 });
});

step("a part's colour: its swatch offers the palette, writes color(); Automatic removes it; hovering a timeline row marks its faces", async () => {
  const path = "caad-examples/designs/colours.py";
  const src = `from build123d import *

with BuildPart() as box:
    Box(40, 30, 20)
    fillet(box.edges().filter_by(Axis.Z), 3)

with BuildPart() as lid:
    with Locations((0, 0, 11)):
        Box(40, 30, 2)
`;
  await page.evaluate(async ([p, s]) => { await window.caad.state.workspace.write(p, s); await window.caad.refresh(); await window.caad.openPart(p); }, [path, src]);
  await page.waitForFunction((p) => window.caad.state.path === p && window.caad.state.result?.ok && !window.caad.kernel.buildInflight, { timeout: 60_000 }, path);
  await page.click("#tab-timeline");
  const swatch = (part) => page.$eval(`#part-list li.part[data-part="${part}"] .swatch`, (s) => getComputedStyle(s).backgroundColor);
  const before = [await swatch("box"), await swatch("lid")];
  check(before[0] !== before[1], "two parts, two colours", before);
  await page.click('#part-list li.part[data-part="lid"] .swatch');
  await page.waitForSelector(".menu.colors .grid button", { timeout: 5000 });
  check(await page.$$eval(".menu.colors .grid button", (b) => b.length) === 10, "ten colours to choose from");
  await app.shot("parts-colours.png");
  await page.click('.menu.colors button[data-color="hotpink"]');
  await page.waitForFunction(() => window.caad.editor.text.includes('color(lid, "hotpink")') && window.caad.state.result?.colors?.lid === "hotpink" && !window.caad.kernel.buildInflight, { timeout: 30_000 });
  check(await swatch("lid") !== before[1] && (await page.evaluate(() => window.caad.state.result.timeline.features.length)) === 3, "the swatch follows; no timeline row", await swatch("lid"));
  await page.click('#part-list li.part[data-part="lid"] .swatch');
  await page.waitForSelector('.menu.colors button[data-color=""]', { timeout: 5000 });
  await page.click('.menu.colors button[data-color=""]');
  await page.waitForFunction(() => !window.caad.editor.text.includes("color(") && !window.caad.kernel.buildInflight, { timeout: 30_000 });
  check(await swatch("lid") === before[1], "Automatic: the palette's colour again");
  // Hovering the fillet's row marks its four rounded faces in the view.
  await page.hover('#timeline li.feature[data-index="1"]');
  await page.waitForFunction(() => window.caad.viewer.hoveredFeature?.index === 1, { timeout: 5000 });
  const marked = await page.evaluate(() => window.caad.viewer.data.owners.filter((o) => o === 1).length);
  check(marked === 4, "the fillet made four faces", marked);
  await app.shot("parts-hover-feature.png");
  await page.mouse.move(5, 845);
  await page.waitForFunction(() => window.caad.viewer.hoveredFeature === null, { timeout: 5000 });
});
