// Several parts in one file (docs/08, phase 2 steps 1 and 3): part blocks and `with <part>:`, every feature's part,
// rollback across blocks, one mesh with each part's faces and edges, selection by part, the feature tools
// (insert, delete, rename, dialogs, holes, sketches, export) in any block, and moving an extrude or revolve to a part.
import { describe, test } from "node:test";
import { call, check, example, near, py, pyval, read, tryCall } from "./env.mjs";

const design = `from build123d import *
from caad import Constrained, points

width = 60
depth = 40
height = 25
wall = 2

with BuildPart() as box:
    Box(width, depth, height, align=(Align.CENTER, Align.CENTER, Align.MIN))

    offset(amount=-wall, openings=box.faces().sort_by(Axis.Z)[-1])

with BuildPart() as lid:
    with BuildSketch(box.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk1:
        with Constrained() as c:
            r = c.rectangle((-30, -20), (30, 20))
            c.coincident(r.center, c.origin)
            c.hdistance(r.corners[0], r.corners[1], width)
            c.vdistance(r.corners[1], r.corners[2], depth)
            p1 = c.point(20, 0)

    extrude(sk1.sketch, amount=wall)

    with Locations(*points(sk1)):
        Hole(radius=2)

with box:
    Cylinder(4, wall, align=(Align.CENTER, Align.CENTER, Align.MIN), mode=Mode.SUBTRACT)
`;
const height = 25, wall = 2;
const BOX = 60 * 40 * 25 - 56 * 36 * 23, LID = 60 * 40 * 2 - Math.PI * 4 * 2, FLOOR_HOLE = Math.PI * 16 * 2;
const run = (src, upto) => call("run", src, "design.py", upto);
const parts = (r) => (r.mesh?.parts ?? []).map((p) => p.name);

describe("several parts: the timeline", () => {
  test("part blocks and `with <part>:` in file order; each feature knows its part", () => {
    const t = call("analyze", design);
    check(t.part === "box" && t.parts.map((p) => p.name).join() === "box,lid", "the parts, in order", t.parts);
    check(t.features.map((f) => f.part).join() === "box,box,lid,lid,lid,box", "each feature's part, the box again at the end", t.features.map((f) => f.part));
    check(t.features.map((f) => f.kind).join() === "box,offset,sketch,extrude,hole,cylinder", "the features", t.features.map((f) => f.kind));
    check(t.features[3].refs.includes("sk1") && t.features[4].refs.includes("sk1"), "references across lines still found");
  });

  test("other top-level `with` blocks aren't parts; one part behaves as before", () => {
    const t = call("analyze", "from build123d import *\n\nwith BuildPart() as a:\n    Box(1, 1, 1)\n\nwith Locations((0, 0, 0)):\n    pass\n");
    check(t.parts.length === 1 && t.features.length === 1 && t.features[0].part === "a", "a Locations block at top level is not a part", t);
    const none = call("analyze", "x = 1\n");
    check(none.parts.length === 0 && none.features[0].label === "Custom code", "a file without a part is custom code", none);
  });

  test("pending sketches belong to their part's builder", () => {
    const src = "from build123d import *\n\nwith BuildPart() as a:\n    with BuildSketch():\n        Rectangle(10, 10)\n\nwith BuildPart() as b:\n    with BuildSketch():\n        Circle(3)\n\n    extrude(amount=2)\n";
    const f = call("analyze", src).features;
    check(f[2].pending.length === 1 && f[2].pending[0] === "sketch 1", "b's extrude takes b's sketch only", f[2].pending);
  });
});

describe("several parts: building", () => {
  test("one mesh, each part's faces and edges in a row; volumes add up", () => {
    const r = run(design);
    check(r.ok, "builds", r.error);
    check(parts(r).join() === "box,lid", "both parts", parts(r));
    const [b, l] = r.mesh.parts;
    check(b.faces[0] === 0 && l.faces[0] === b.faces[1] && l.faces[0] + l.faces[1] === r.mesh.faces.length, "faces part after part", r.mesh.parts);
    check(l.edges[0] === b.edges[1] && l.edges[0] + l.edges[1] === r.mesh.edges.length, "edges part after part");
    check(near(r.summary.volume, BOX - FLOOR_HOLE + LID, 0.01), "the volume is both parts'", r.summary.volume);
  });

  test("rolling back: later parts don't exist yet, earlier ones are whole", () => {
    check(parts(run(design, 1)).join() === "box" && near(run(design, 1).summary.volume, BOX, 0.01), "at the offset: only the box");
    check(parts(run(design, 2)).join() === "box", "at the lid's sketch: the lid has no solid yet");
    const atLid = run(design, 4);
    check(parts(atLid).join() === "box,lid" && near(atLid.summary.volume, BOX + LID, 0.01), "at the hole: the box without its floor hole, the lid", atLid.summary.volume);
    check(atLid.timeline.features[5].status === "rolled-back", "the box's last feature is rolled back");
  });

  test("an error in one part: the parts as they were, later features skipped", () => {
    const bad = design.replace("extrude(sk1.sketch, amount=wall)", "extrude(sk1.sketch, amount=wall)\n\n    fillet(lid.edges(), radius=50)");
    const r = run(bad);
    check(!r.ok && r.error.feature === 4 && r.timeline.features[4].part === "lid", "the error is at the lid's fillet", r.error);
    check(r.timeline.features.slice(5).every((f) => f.status === "skipped") && parts(r).join() === "box,lid", "later features skipped, both parts shown", parts(r));
  });
});

describe("several parts: selection", () => {
  test("selectors start from the part's builder; indices run part after part", () => {
    const r = run(design);
    const lidTop = call("resolve", "face", "lid.faces().sort_by(Axis.Z)[-1]");
    check(lidTop.length === 1 && lidTop[0] >= r.mesh.parts[1].faces[0], "a lid face's index is after the box's faces", lidTop);
    const s = call("select", "face", lidTop);
    check(s.items[0].part === "lid" && s.selectors[0].expr.startsWith("lid.faces()"), "selected: the lid's, with a lid selector", s);
    const boxBottom = call("resolve", "face", "box.faces().sort_by(Axis.Z)[0]");
    check(call("select", "face", boxBottom).selectors[0].expr.startsWith("box.faces()"), "and a box face, a box selector");
    const both = call("select", "face", [boxBottom[0], lidTop[0]]);
    check(/^\[box\.faces\(\).*, lid\.faces\(\).*\]$/.test(both.selectors[0].expr), "faces of both parts: a list of each one's selector", both.selectors);
    check(near(call("measure", [{ kind: "face", index: boxBottom[0] }, { kind: "face", index: lidTop[0] }]).distance, height + wall), "measured across parts");
    const h = call("highlight_indices", "lid.edges()");
    check(h.edges.length === r.mesh.parts[1].edges[1] && h.edges[0] === r.mesh.parts[1].edges[0], "highlight: the lid's edges", h.edges.length);
  });
});

describe("several parts: editing features in any block", () => {
  test("a new feature joins the part of the feature before it", () => {
    const afterLid = call("insert_feature", design, 4, "fillet", { objects: "lid.edges().group_by(Axis.Z)[-1]", radius: "0.5" });
    check(afterLid.index === 5 && /Hole\(radius=2\)\n\n    fillet\(lid\.edges\(\)\.group_by\(Axis\.Z\)\[-1\], radius=0\.5\)\n\nwith box:/.test(afterLid.src), "after the hole: in the lid's block, its own paragraph", afterLid.src.slice(-200));
    check(call("analyze", afterLid.src).features[5].part === "lid" && run(afterLid.src).ok, "it's the lid's and builds");
    const atEnd = call("insert_feature", design, null, "fillet", { objects: "box.edges().group_by(Axis.Z)[0]", radius: "1" });
    check(atEnd.index === 6 && atEnd.src.endsWith("mode=Mode.SUBTRACT)\n\n    fillet(box.edges().group_by(Axis.Z)[0], radius=1)\n"), "at the end: in the last block (the box again)", atEnd.src.slice(-120));
    const first = call("insert_feature", design, -1, "sketch", { plane: "Plane.XY", body: ["Circle(1)"] });
    check(first.index === 0 && /with BuildPart\(\) as box:\n    with BuildSketch\(Plane\.XY, mode=Mode\.PRIVATE\) as sk2:/.test(first.src)
      && call("analyze", first.src).features[0].part === "box", "first: at the top of the first part", first.src.slice(80, 260));
  });

  test("dialogs read and patch a feature in the lid's block", () => {
    const rf = call("read_feature", design, 3);
    check(rf.kind === "extrude" && rf.fields.find((f) => f.name === "amount").expr === "wall", "the lid's extrude reads", rf.fields.map((f) => f.name));
    const out = call("patch_feature", design, 3, "extrude", { amount: "3" });
    check(out.includes("    extrude(sk1.sketch, amount=3)\n") && run(out).ok, "and patches", out.slice(0, 0));
  });

  test("a hole started from the far side of its own part", () => {
    const out = call("patch_feature", design, 4, "hole", { far: "True" });
    check(out.includes("with Locations(*points(sk1, far=lid)):"), "far=lid, the hole's part, not the first part", out.split("\n").find((l) => l.includes("Locations")));
  });

  test("delete and rename in a later block", () => {
    const del = call("delete_feature", design, 5);
    check(!del.includes("pass") && (del.match(/^with box:/gm) ?? []).length === 0 && call("analyze", del).features.length === 5 && run(del).ok, "deleting the only feature of `with box:` removes the block", del.slice(-80));
    const ren = call("rename_feature", design, 2, "rim");
    check(ren.includes("as rim:") && ren.includes("extrude(rim.sketch") && ren.includes("points(rim)") && run(ren).ok, "renaming the lid's sketch renames its uses");
  });

  test("the sketch editor opens the lid's sketch on the box's rim", () => {
    run(design);
    const m = call("sketch_open", design, 2);
    check(!m.error && m.name === "sk1" && m.dof === 2, "opens: the rectangle fully constrained, the hole's point free (2)", { error: m.error, dof: m.dof });
    const plane = call("sketch_plane", "box.faces().sort_by(Axis.Z)[-1]");
    check(near(plane.origin[2], height), "on the rim, at the box's height", plane.origin);
  });
});

describe("several parts: export and renders", () => {
  test("a design's STEP is one assembly with labelled parts; its STL one file per part; a part alone by name", () => {
    run(design);
    const step = call("export_part", design, "design.py", "step");
    check(step.files.length === 1 && step.files[0].part == null && near(step.summary.volume, BOX - FLOOR_HOLE + LID, 0.01), "one STEP with both parts", step.summary);
    py.FS.writeFile("/tmp/design.step", step.files[0].data);
    const back = pyval(`from build123d import import_step\n_a = import_step("/tmp/design.step")\n[[c.label, round(c.volume, 1)] for c in _a.children]`);
    check(back.map(([l]) => l).join() === "box,lid" && near(back[0][1], BOX - FLOOR_HOLE, 0.1) && near(back[1][1], LID, 0.1), "read back: the children box and lid", back);
    const stl = call("export_part", design, "design.py", "stl");
    check(stl.files.map((f) => f.part).join() === "box,lid" && stl.files.every((f) => f.data.length > 1000) && stl.skipped.length === 0, "an STL per part", stl.files.map((f) => f.part));
    const lid = call("export_part", design, "design.py", "step", "lid");
    py.FS.writeFile("/tmp/lid.step", lid.files[0].data);
    check(lid.files.length === 1 && lid.files[0].part === "lid" && near(lid.summary.volume, LID, 0.01)
      && near(pyval(`import_step("/tmp/lid.step").volume`), LID, 0.1), "the lid alone, as drawn", lid.summary);
    check(/nope isn't a part of this design, so it can't be exported; the design's parts: box, lid/.test(tryCall("export_part", design, "design.py", "stl", "nope").error ?? ""), "an unknown part is refused");
    const sketchOnly = design + "\nwith BuildPart() as part3:\n    with BuildSketch():\n        Circle(3)\n";
    check(call("export_part", sketchOnly, "design.py", "stl").skipped.join() === "part3", "a part with no solid is left out, and named");
    check(/part3 has no solid yet/.test(tryCall("export_part", sketchOnly, "design.py", "step", "part3").error ?? ""), "and can't be exported alone");
    const r = call("render_part", design, "design.py", undefined, {});
    check(r.meshes.length === 2, "one mesh per part, each in its own colour", r.meshes.length);
  });
});

describe("several parts: renaming a part", () => {
  test("the block, `with <part>:` and every use in the design; nothing else", () => {
    const out = call("rename_part", design, "box", "base");
    check(out.includes("with BuildPart() as base:") && out.includes("openings=base.faces()") && out.includes("BuildSketch(base.faces()")
      && out.includes("\nwith base:\n") && !/\bbox\b/.test(out.replace(/Box\(/g, "")), "every box is base now", out);
    const r = run(out);
    check(r.ok && r.timeline.parts.map((p) => p.name).join() === "base,lid" && parts(r).join() === "base,lid", "and it builds, with the new name", r.error);
    check(call("rename_part", design, "lid", "lid") === design, "the same name changes nothing");
  });

  test("names that aren't free are refused", () => {
    const err = (old, name) => { try { call("rename_part", design, old, name); return ""; } catch (e) { return e.message; } };
    check(/already used/.test(err("box", "lid")) && /already used/.test(err("box", "width")), "another part's or a parameter's name");
    check(/isn't a Python name/.test(err("box", "my box")) && /build123d/.test(err("box", "Cone")), "not a name, a build123d name");
    check(/no part nope/.test(err("nope", "x")), "a part that isn't there");
    let again = "";
    try { call("rename_part", design + "\nbox = None\n", "box", "base"); } catch (e) { again = e.message; }
    check(/assigned again on line/.test(again), "a part name assigned again", again);
  });
});

describe("making parts: the Part field of extrude and revolve (docs/08, step 3)", () => {
  const one = `from build123d import *

with BuildPart() as box:
    Box(60, 40, 25, align=(Align.CENTER, Align.CENTER, Align.MIN))

    with BuildSketch(box.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk1:
        Rectangle(60, 40)

    fillet(box.edges().group_by(Axis.Z)[0], radius=1)
`;
  const added = call("insert_feature", one, 1, "extrude", { to_extrude: "sk1.sketch", amount: "10" });
  const err = (...a) => tryCall("patch_feature", ...a).error ?? "";

  test("the field: the part it's in, the parts made before it, New part with a free partN", () => {
    const rf = call("read_feature", added.src, added.index);
    const [part, name] = rf.fields;
    check(part.name === "part" && part.expr === "box" && part.options.map((o) => o.expr).join() === "box,<new>", "box or New part", part);
    check(name.name === "new_part" && name.type === "name" && name.prefill === "part1" && name.show_if.part === "<new>", "the name, prefilled", name);
    check(rf.fields.find((f) => f.name === "mode").hide_if.part === "<new>", "no Result for a new part");
    check(call("read_feature", design, 3).fields[0].options.map((o) => o.expr).join() === "box,lid,<new>", "the lid's extrude: both parts");
    check(!call("read_feature", design, 0).fields.some((f) => f.name === "part"), "other features have no Part field");
  });

  test("New part in the middle of a block: the block is split; the sketch goes along; drawn on the box, so fastened to it", () => {
    const out = call("patch_feature", added.src, added.index, "extrude", { part: "<new>", new_part: "lid", amount: "2" });
    check(out === `from build123d import *
from caad import fastened

with BuildPart() as box:
    Box(60, 40, 25, align=(Align.CENTER, Align.CENTER, Align.MIN))

with BuildPart() as lid:
    with BuildSketch(box.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk1:
        Rectangle(60, 40)

    extrude(sk1.sketch, amount=2)

lid_fastened = fastened(box, lid)

with box:
    fillet(box.edges().group_by(Axis.Z)[0], radius=1)
`, "a new block between the box's features, the box again after it", out);
    const r = run(out);
    check(r.ok && parts(r).join() === "box,lid" && r.timeline.features.map((f) => f.part ?? f.kind).join() === "box,lid,lid,mate,box", "builds: the same timeline plus the mate, two parts", r.error);
    const back = call("patch_feature", call("delete_feature", out, 3), 2, "extrude", { part: "box" });
    check(back.includes("with BuildPart() as lid:\n    with BuildSketch") && back.includes("\nwith box:\n    extrude(sk1.sketch, amount=2)\n\n    fillet("),
      "back to the box: into the box's next block; the sketch stays, so the lid keeps a feature", back);
  });

  test("at the end of the file; into the part's block just before", () => {
    const end = call("insert_feature", one, null, "extrude", { to_extrude: "box.faces().sort_by(Axis.Z)[-1]", amount: "2" });
    const out = call("patch_feature", end.src, end.index, "extrude", { new_part: "plate" });
    check(out.endsWith("radius=1)\n\nwith BuildPart() as plate:\n    extrude(box.faces().sort_by(Axis.Z)[-1], amount=2)\n") && run(out).ok,
      "a face of the box extruded as a new part (new_part alone is enough)", out.slice(-160));
    const first = call("patch_feature", design, 3, "extrude", { part: "box" });
    check(first.includes("as sk1:") && /with BuildPart\(\) as lid:\n    with BuildSketch[^]*?p1 = c\.point\(20, 0\)\n\nwith box:\n    extrude\(sk1\.sketch, amount=wall\)\n\nwith lid:\n    with Locations/.test(first),
      "the lid's extrude to the box: the lid split around it, its sketch stays (the hole uses it)", first);
    const r = run(first);
    check(!r.ok && r.error.feature === 4, "and builds up to the lid's hole, which has no lid left to drill", r.error);
    const prev = `from build123d import *\n\nwith BuildPart() as box:\n    Box(10, 10, 10)\n\nwith BuildPart() as lid:\n    # plate\n    extrude(box.faces().sort_by(Axis.Z)[-1], amount=2)\n\n    fillet(lid.edges(), radius=0.5)\n`;
    check(call("patch_feature", prev, 1, "extrude", { part: "box" }) === `from build123d import *\n\nwith BuildPart() as box:\n    Box(10, 10, 10)\n\n    # plate\n    extrude(box.faces().sort_by(Axis.Z)[-1], amount=2)\n\nwith BuildPart() as lid:\n    fillet(lid.edges(), radius=0.5)\n`,
      "the first feature of the lid: to the end of the box's block before it, with its comment");
  });

  test("a revolve; a part never left empty", () => {
    const shaft = `from build123d import *\n\nwith BuildPart() as shaft:\n    with BuildSketch(Plane.XZ, mode=Mode.PRIVATE) as sk1:\n        Rectangle(5, 20, align=Align.MIN)\n\n    revolve(sk1.sketch, axis=Axis.Z)\n`;
    const out = call("patch_feature", shaft, 1, "revolve", { new_part: "pin" });
    check(out.endsWith("Align.MIN)\n\nwith BuildPart() as pin:\n    revolve(sk1.sketch, axis=Axis.Z)\n") && run(out).ok, "the sketch stays: the shaft would be empty without it", out);
    check(/would leave lid without features/.test(err(`from build123d import *\n\nwith BuildPart() as box:\n    Box(1, 1, 1)\n\nwith BuildPart() as lid:\n    extrude(box.faces()[0], amount=1)\n`, 1, "extrude", { part: "box" })), "the only feature of a part");
  });

  test("refused: names that aren't free, no name, pending sketches, parts made later", () => {
    check(/already used/.test(err(added.src, 2, "extrude", { part: "<new>", new_part: "box" })) && /build123d/.test(err(added.src, 2, "extrude", { new_part: "Cone" })), "a used name, a build123d name");
    check(/Name the new part/.test(err(added.src, 2, "extrude", { part: "<new>" })), "New part without a name");
    const pending = "from build123d import *\n\nwith BuildPart() as a:\n    with BuildSketch():\n        Circle(3)\n\n    extrude(amount=2)\n";
    check(/pending sketches/.test(err(pending, 1, "extrude", { new_part: "b" })), "an extrude of pending sketches");
    const later = "from build123d import *\n\nwith BuildPart() as a:\n    Box(1, 1, 1)\n\n    extrude(a.faces()[0], amount=1)\n\nwith BuildPart() as b:\n    Box(2, 2, 2)\n";
    check(/made later/.test(err(later, 1, "extrude", { part: "b" })) && /no part nope/.test(err(later, 1, "extrude", { part: "nope" })), "a part made later, a part that isn't there");
  });
});

describe("fillet, chamfer, hole and mirror work on their own part, not the last one (docs/08)", () => {
  const two = `from build123d import *

with BuildPart() as base:
    Box(20, 20, 5)

with BuildPart() as lid:
    with Locations((40, 0, 0)):
        Box(20, 20, 5)
`;
  const vols = (src) => { check(run(src).ok, "builds", src); return pyval("' '.join(f'{v.part.volume:.0f}' for k, v in _current['ns'].items() if type(v).__name__ == 'BuildPart')"); };
  const tail = (src) => src.slice(two.length);

  test("a fillet or chamfer goes into its edges' part, also when its edges change; edges of two parts are refused", () => {
    const f = call("insert_feature", two, null, "fillet", { objects: "base.edges().filter_by(Axis.Z)", radius: "1" });
    check(tail(f.src) === "\nwith base:\n    fillet(base.edges().filter_by(Axis.Z), radius=1)\n" && vols(f.src) === "1996 2000", "base rounded, lid as it was", f.src);
    const moved = call("patch_feature", f.src, f.index, "fillet", { objects: "lid.edges().filter_by(Axis.Z)" });
    check(tail(moved) === "\n    fillet(lid.edges().filter_by(Axis.Z), radius=1)\n" && vols(moved) === "2000 1996", "lid's edges: back into the lid's block", moved);
    check(/select edges of one part/.test(tryCall("insert_feature", two, null, "chamfer", { objects: "[base.edges()[0], lid.edges()[0]]", length: "1" }).error), "edges of two parts");
  });

  test("a hole: a Part field of the parts made before it (no new part); by default the part its sketch is on", () => {
    const h = call("insert_feature", two, null, "hole", { locations: "(0, 0)", radius: "2", part: "base" });
    check(tail(h.src).startsWith("\nwith base:\n    with Locations((0, 0)):") && vols(h.src) === "1937 2000", "drills base", h.src);
    const field = call("read_feature", h.src, h.index).fields[0];
    check(field.name === "part" && field.expr === "base" && field.options.map((o) => o.expr).join() === "base,lid", "base or lid", field);
    check(/can't make a new part/.test(tryCall("patch_feature", h.src, h.index, "hole", { new_part: "x" }).error), "no new part");
    const sk = `from caad import Constrained\n${two}\n    with BuildSketch(base.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk1:\n        with Constrained() as c:\n            c.point(0, 0)\n`;
    const d = call("insert_feature", sk, null, "hole", { locations: "*points(sk1)", radius: "2" });
    check(/\nwith base:\n    with BuildSketch[^]*\n    with Locations\(\*points\(sk1\)\):\n        Hole\(radius=2\)\n$/.test(d.src) && vols(d.src) === "1937 2000",
      "a sketch on base's top in the lid's block: the hole drills base, its sketch goes along", d.src);
  });

  test("a mirror: about a face, in that face's part; Mirror another part; Into itself or a new part", () => {
    const m = call("insert_feature", two, null, "mirror", { about: "Plane(base.faces().sort_by(Axis.X)[-1])" });
    check(tail(m.src) === "\nwith base:\n    mirror(about=Plane(base.faces().sort_by(Axis.X)[-1]))\n" && vols(m.src) === "4000 2000", "base mirrored about its own face", m.src);
    const rf = call("read_feature", m.src, m.index);
    check(rf.label === "Mirror about a face of base" && rf.fields.map((f) => `${f.name}=${f.expr ?? ""}`).join() === "of=base,into=,new_part=,about=Plane(base.faces().sort_by(Axis.X)[-1]),mode=",
      "Mirror base, into itself; no objects field", rf.fields);
    check(rf.fields[2].prefill === "base_mirrored" && rf.fields[1].options.map((o) => o.label).join() === "Itself,New part", "a new part's name");
    const lid = call("patch_feature", m.src, m.index, "mirror", { of: "lid" });
    check(tail(lid) === "\n    mirror(about=Plane(base.faces().sort_by(Axis.X)[-1]))\n" && vols(lid) === "2000 4000", "lid about base's face: into the lid's block", lid);
    const copy = call("patch_feature", m.src, m.index, "mirror", { into: "<new>", new_part: "left" });
    check(tail(copy) === "\nwith BuildPart() as left:\n    mirror(base.part, about=Plane(base.faces().sort_by(Axis.X)[-1]))\n" && vols(copy) === "2000 2000 2000", "a mirrored copy as its own part", copy);
    check(call("read_feature", copy, m.index).label === "Mirror base about a face of base", "its label");
    check(/Name the new part/.test(tryCall("patch_feature", m.src, m.index, "mirror", { into: "<new>" }).error), "New part without a name");
  });
});

describe("a part without a solid: greyed in the list, removed on delete when other parts use what's left (docs/08)", () => {
  const shared = `from build123d import *

with BuildPart() as part1:
    # the base outline
    with BuildSketch(mode=Mode.PRIVATE) as sk1:
        Rectangle(20, 10)
    extrude(sk1.sketch, amount=5)

with BuildPart() as part2:
    extrude(sk1.sketch, amount=-5)

with part1:
    fillet(part1.edges(), 1)
`;

  test("deleting part1's last solid feature: its block goes, the sketch moves to part2 with its comment", () => {
    const kept = call("delete_feature", shared, 1);
    check(kept.includes("with BuildPart() as part1:") && /with part1:\n    fillet/.test(kept), "kept while part1's own fillet uses its name", kept);
    const out = call("delete_feature", call("delete_feature", shared, 3), 1);
    check(out === `from build123d import *

with BuildPart() as part2:
    # the base outline
    with BuildSketch(mode=Mode.PRIVATE) as sk1:
        Rectangle(20, 10)
    extrude(sk1.sketch, amount=-5)
`, "part1 and its emptied `with part1:` gone", out);
    const r = run(out);
    check(r.ok && r.timeline.parts.map((p) => p.name).join() === "part2" && near(r.summary.volume, 1000), "and it builds part2", r.timeline.parts);
  });

  test("kept: an unused sketch, or one only the part itself uses; greyed while it has no solid", () => {
    const unused = shared.replace("    extrude(sk1.sketch, amount=5)\n", "    extrude(sk1.sketch, amount=5)\n    with BuildSketch(mode=Mode.PRIVATE) as sk2:\n        Circle(3)\n");
    const out = call("delete_feature", call("delete_feature", unused, 4), 1);
    check(out.includes("with BuildPart() as part1:") && out.includes("as sk2:"), "an unused sketch keeps the part", out);
    const r = run(out);
    check(r.ok && r.timeline.parts[0].empty === true && !r.timeline.parts[1].empty && parts(r).join() === "part2", "part1 is empty: no mesh", r.timeline.parts);
    check(run(shared, 0).timeline.parts[0].empty === true && !run(shared, 1).timeline.parts[0].empty, "rolled back to its sketch: no solid yet");
  });

  test("a part is listed once a feature can make a solid: not with only pass, sketches or planes", () => {
    const solid = (src) => call("run", src, "design.py").timeline.parts.map((p) => `${p.name}:${p.solid}`).join();
    check(solid("from build123d import *\n\nwith BuildPart() as design1:\n    pass\n") === "design1:false", "a new design");
    check(solid(shared) === "part1:true,part2:true", "both extrude");
    check(solid("from build123d import *\n\nwith BuildPart() as a:\n    with BuildSketch() as sk1:\n        Circle(3)\n    pl1 = Plane.XY.offset(5)\n\nwith BuildPart() as b:\n    Box(1, 1, 1)\n") === "a:false,b:true", "sketch and plane only");
  });

  test("deleting the last feature of a part: the part goes; an emptied `with part:` goes; the only part keeps `pass`", () => {
    const two = `from build123d import *\n\nwith BuildPart() as part1:\n    Box(5, 5, 5)\n\nwith BuildPart() as part2:\n    with BuildSketch(mode=Mode.PRIVATE) as sk2:\n        Circle(3)\n\nwith part1:\n    fillet(part1.edges(), 1)\n`;
    check(call("delete_feature", two, 1) === `from build123d import *\n\nwith BuildPart() as part1:\n    Box(5, 5, 5)\n\nwith part1:\n    fillet(part1.edges(), 1)\n`, "part2 had only its sketch: gone");
    check(call("delete_feature", two, 2) === `from build123d import *\n\nwith BuildPart() as part1:\n    Box(5, 5, 5)\n\nwith BuildPart() as part2:\n    with BuildSketch(mode=Mode.PRIVATE) as sk2:\n        Circle(3)\n`, "the emptied `with part1:` goes, no pass");
    const used = two.replace("fillet(part1.edges(), 1)", "fillet(part2.edges(), 1)");
    check(call("delete_feature", used, 1).includes("with BuildPart() as part2:\n    pass\n"), "kept while its name is used");
    check(call("delete_feature", "from build123d import *\n\nwith BuildPart() as part:\n    Box(1, 1, 1)\n", 0).endsWith("with BuildPart() as part:\n    pass\n"), "the only part keeps pass");
  });
});

describe("importing parts of other designs and STEP files (docs/08, Import)", () => {
  py.runPython(`
from build123d import *
with BuildPart() as _a: Box(10, 10, 10)
with BuildPart() as _b: Cylinder(3, 20)
export_step(_a.part, "/tmp/one.step")
_x = _a.part; _x.label = "Housing"
_y = _b.part; _y.label = "shaft"
export_step(Compound(children=[_x, _y]), "/tmp/asm.step")
`);
  const project = () => {
    const files = { "params.py": read("examples/caad-examples/params.py"), "imports/asm.step": py.FS.readFile("/tmp/asm.step"), "imports/one.step": py.FS.readFile("/tmp/one.step") };
    for (const f of ["bracket.py", "plate.py", "snap_box.py"]) files[`designs/${f}`] = example(f);
    files["designs/stand.py"] = "from build123d import *\nfrom designs.plate import plate\n\nwith BuildPart() as stand:\n    insert(plate.part)\n";
    call("set_project", files);
    return files;
  };
  const imports = (r) => r.timeline.features.filter((f) => f.kind === "import").map((f) => f.label);

  test("the choices: the other designs and their parts, those that import this one with why; the STEP files", () => {
    const files = project();
    try {
      const c = call("import_choices", example("bracket.py"), "designs/bracket.py");
      check(!c.designs.some((d) => d.module === "designs.bracket"), "not the design itself", c.designs);
      const box = c.designs.find((d) => d.module === "designs.snap_box");
      check(box && box.parts.includes("lid") && !box.loop, "snap_box's parts", box);
      check(c.steps.join() === "imports/asm.step,imports/one.step", "the STEP files", c.steps);
      const stand = call("import_choices", files["designs/plate.py"], "designs/plate.py").designs.find((d) => d.name === "stand");
      check(/imports this design/.test(stand.loop ?? ""), "stand imports plate: a loop", stand);
    } finally { call("set_project", {}); }
  });

  test("a part of another design: a new block <part>1 at the bar, imported once; it builds linked", () => {
    project();
    try {
      let r = call("insert_import", example("bracket.py"), undefined, { module: "designs.snap_box", part: "lid" });
      check(r.names.join() === "lid1" && r.src.includes("from designs.snap_box import lid\n") && r.src.includes("with BuildPart() as lid1:\n    insert(lid.part)"), "lid1", r.src);
      r = call("insert_import", r.src, undefined, { module: "designs.snap_box", part: "lid" });
      check(r.names.join() === "lid2" && r.src.split("from designs.snap_box import lid").length === 2, "lid2, the import line once", r.src);
      const b = call("run", r.src, "designs/bracket.py");
      check(b.ok && b.timeline.parts.map((p) => p.name).join() === "bracket,lid1,lid2", "three parts", b.error ?? b.timeline.parts);
      check(imports(b).join() === "Import · lid from snap_box,Import · lid from snap_box", "timeline labels", imports(b));
      const clash = call("insert_import", "from build123d import *\n\nwith BuildPart() as lid:\n    Box(1, 1, 1)\n", undefined, { module: "designs.snap_box", part: "lid" });
      check(clash.src.includes("from designs.snap_box import lid as snap_box_lid") && clash.src.includes("insert(snap_box_lid.part)"), "a name clash: an alias", clash.src);
    } finally { call("set_project", {}); }
  });

  test("a STEP file: one part, or one per body (by label); in the middle the block is split", () => {
    project();
    try {
      check(JSON.stringify(call("step_bodies", "imports/asm.step")) === '["Housing","shaft"]' && call("step_bodies", "imports/one.step").length === 0, "the bodies");
      const src = example("bracket.py");
      const whole = call("insert_import", src, undefined, { step: "imports/one.step" });
      const w = call("run", whole.src, "designs/bracket.py");
      check(w.ok && whole.names.join() === "one1" && near(w.timeline.parts.length, 2) && imports(w).join() === "Import · one.step", "the whole file", w.error ?? imports(w));
      const r = call("insert_import", src, 0, { step: "imports/asm.step", bodies: ["Housing", "shaft"] });
      check(r.names.join() === "housing1,shaft1" && r.index === 1, "a part per body", r);
      const b = call("run", r.src, "designs/bracket.py");
      check(b.ok && b.timeline.parts.map((p) => p.name).join() === "bracket,housing1,shaft1" && /with bracket:/.test(r.src), "split around them", b.error ?? r.src);
      check(imports(b).join() === "Import · Housing from asm.step,Import · shaft from asm.step", "labels", imports(b));
      check(/step_body\("imports\/asm.step", "Housing"\)/.test(r.src), "step_body", r.src);
    } finally { call("set_project", {}); }
  });

  test("into an empty design: the import replaces its empty part; parts with only sketches aren't offered", () => {
    project();
    try {
      const empty = "from build123d import *\n\nwith BuildPart() as design1:\n    pass\n";
      const r = call("insert_import", empty, undefined, { step: "imports/one.step" });
      check(r.names.join() === "one1" && r.src === "from build123d import *\n\nwith BuildPart() as one1:\n    insert(import_step(\"imports/one.step\"))\n", "one1, no design1", r.src);
      call("set_project", { ...project(), "designs/sketchy.py": "from build123d import *\n\nwith BuildPart() as base:\n    with BuildSketch() as sk1:\n        Circle(5)\n" });
      const c = call("import_choices", empty, "designs/design1.py");
      check(!c.designs.some((d) => d.name === "sketchy"), "a design with only a sketch has no parts to insert", c.designs.map((d) => d.name));
    } finally { call("set_project", {}); }
  });

  test("deleting an import drops its import line; renaming follows into the importing design", () => {
    project();
    try {
      const r = call("insert_import", example("bracket.py"), undefined, { module: "designs.snap_box", part: "lid" });
      const out = call("delete_feature", r.src, r.index);
      check(!out.includes("designs.snap_box") && !out.includes("lid1"), "import and block gone", out);
      const renamed = call("rename_imports", r.src, "designs.snap_box", "lid", "cover");
      check(renamed.includes("from designs.snap_box import cover\n") && renamed.includes("insert(cover.part)"), "uses renamed", renamed);
      const taken = call("rename_imports", r.src.replace("import *\n", "import *\ncover = 1\n"), "designs.snap_box", "lid", "cover");
      check(taken.includes("from designs.snap_box import cover as lid") && taken.includes("insert(lid.part)"), "name taken: an alias", taken);
      const alias = "from designs.snap_box import lid as box_lid\n";
      check(call("rename_imports", alias, "designs.snap_box", "lid", "cover") === "from designs.snap_box import cover as box_lid\n", "an alias stays");
    } finally { call("set_project", {}); }
  });
});

// A sketch belongs to the part whose face it is on (docs/08, Sketches on parts that move, step a).
describe("the part a sketch is on", () => {
  const src = `from build123d import *
from caad import fastened

with BuildPart() as box:
    Box(40, 30, 20)

with BuildPart() as lid:
    with BuildSketch(box.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk1:
        Rectangle(40, 30)

    extrude(sk1.sketch, amount=3)

lid_fastened = fastened(box, lid)
`;
  const front = "box.faces().sort_by(Axis.Y)[0]";
  const add = (s, kind, params) => { const r = call("insert_feature", s, null, kind, params); return { ...r, f: call("run", r.src).timeline.features[r.index] }; };
  const partAt = (r, i) => call("run", r.src).timeline.features[i].part;

  test("a sketch on the box's face goes into the box, and so does its extrude", () => {
    const sk = add(src, "sketch", { plane: front, body: ["Circle(4)"] });
    check(sk.src.endsWith(`lid_fastened = fastened(box, lid)\n\nwith box:\n    with BuildSketch(${front}, mode=Mode.PRIVATE) as sk2:\n        Circle(4)\n`) && sk.f.on === "box", "the sketch", sk.src);
    const ex = add(sk.src, "extrude", { to_extrude: "sk2.sketch", amount: "5" });
    check(ex.f.part === "box" && ex.f.status === "ok", "the extrude", ex.src);
    check(call("read_feature", ex.src, ex.index).fields.find((f) => f.name === "part").expr === "box", "its dialog says box");
    const other = call("patch_feature", ex.src, ex.index, "extrude", { part: "lid" });
    check(partAt({ src: other }, ex.index) === "lid", "another part can still be chosen", other);
  });

  test("through a plane made from the face; a new part drawn there is fastened to it", () => {
    const pl = add(src, "plane", { base: `Plane(${front})`, offset: "5" });
    check(pl.f.part === "box" && pl.f.on === "box", "the plane", pl.src);
    const sk = add(pl.src, "sketch", { plane: "pl1", body: ["Circle(4)"] });
    check(sk.f.part === "box" && sk.f.on === "box", "a sketch on it", sk.src);
    const ex = add(sk.src, "extrude", { to_extrude: "sk2.sketch", amount: "5" });
    const made = call("patch_feature", ex.src, ex.index, "extrude", { part: "<new>", new_part: "knob" });
    check(made.includes("knob_fastened = fastened(box, knob)") && call("run", made).ok, "a new part from it", made);
  });

  test("a new part on a moved one is there from its first feature on, before its Fastened row", () => {
    const open = `${src.replace("import fastened", "import fastened, revolute").replace("lid_fastened = fastened(box, lid)", "lid_hinge = revolute(box.edges().group_by(Axis.Z)[-1].sort_by(Axis.Y)[-1], lid.edges().group_by(Axis.Z)[0].sort_by(Axis.Y)[-1], angle=60, reverse=True)")}
with BuildPart() as knob:
    with BuildSketch(lid.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk2:
        Circle(4)

    extrude(sk2.sketch, amount=5)

knob_fastened = fastened(lid, knob)
`;
    const at = (r, part) => r.assembly.placements[part].map((v) => v.toFixed(6)).join();
    const feats = run(open).timeline.features, extrude = feats.length - 2;
    const all = run(open), before = run(open, extrude);
    check(all.ok && at(all, "lid") !== at(all, "box") && at(all, "knob") === at(all, "lid"), "on the open lid", all.error);
    check(before.ok && at(before, "knob") === at(all, "lid"), "also before its row", before.assembly);
    const sk = run(open, extrude - 1).sketches[0];
    check(sk.name === "sk2" && sk.on === "lid", "the sketch says what it is on", sk);
    check(call("sketch_open", open.replace("        Circle(4)", "        with Constrained() as c:\n            pass").replace("import fastened", "import Constrained, fastened"), extrude - 1).on === "lid", "so does the editor's model");
    const placed = open.replace("\nknob_fastened", "\nplace(knob, Location((50, 0, 0)))\nknob_fastened").replace("import fastened", "import place, fastened");
    check(run(placed, extrude + 1).assembly.placements.knob[3] === 50, "a part that a place() row puts somewhere stays there until the mate");
  });

  test("a sketch on XY is on no part: it stays in the current one; a part's own faces extrude into it", () => {
    const sk = add(src, "sketch", { plane: "Plane.XY", body: ["Circle(4)"] });
    check(sk.f.part === "lid" && sk.f.on == null, "the sketch", sk.src);
    check(add(sk.src, "extrude", { to_extrude: "sk2.sketch", amount: "5" }).f.part === "lid", "its extrude");
    check(add(src, "extrude", { to_extrude: front, amount: "5" }).f.part === "box", "the box's face");
  });
});

// A sketch on one part extruded into another that has moved (docs/08, Sketches on parts that move, rule 3).
describe("onto: you get what you see, and it is part of that part from then on", () => {
  const design = (angle = 60) => `from build123d import *
from caad import revolute, Constrained

with BuildPart() as box:
    Box(40, 30, 20)

with BuildPart() as lid:
    with Locations((0, 0, 11)):
        Box(40, 30, 2)

lid_hinge = revolute(box.edges().filter_by(Axis.X).group_by(Axis.Z)[-1].sort_by(Axis.Y)[-1], lid.edges().filter_by(Axis.X).group_by(Axis.Z)[0].sort_by(Axis.Y)[-1], angle=${angle}, reverse=True)
`;
  const front = "box.faces().sort_by(Axis.Y)[0]";
  const sketch = (plane, body = "c.circle((5, 0), 3)", block = "box") => `\nwith ${block}:\n    with BuildSketch(${plane}, mode=Mode.PRIVATE) as sk1:\n        with Constrained() as c:\n            ${body}\n`;
  /** As the dialog does it: a new feature, its changes, then the parts brought together. */
  const add = (src, kind, params, changes) => {
    const ins = call("insert_feature", src, null, kind, params);
    return { index: ins.index, src: call("place_onto", call("patch_feature", ins.src, ins.index, kind, changes), ins.index) };
  };
  const close = (a, b) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 1e-5);
  /** The middle of the lid's material outside its plate, where the view shows it. */
  const shown = (src) => {
    const r = run(src);
    check(r.ok, "builds", r.error);
    const s = call("snippet", "r = lid.part - Pos(0, 0, 11) * Box(40, 30, 2)\nc = r.center(CenterOf.MASS)\nprint(c.X, c.Y, c.Z)");
    const [x, y, z] = (s.output ?? s.stdout ?? s).trim().split(/\s+/).map(Number), m = r.assembly.placements.lid;
    return { drawn: [x, y, z], at: [0, 4, 8].map((k) => m[k] * x + m[k + 1] * y + m[k + 2] * z + m[k + 3]) };
  };
  const to = (src, angle) => src.replace(/angle=\d+/, `angle=${angle}`);

  test("a circle on the box, extruded into the open lid: there, and it moves with the lid", () => {
    const base = design() + sketch(front);
    run(base);
    const ex = add(base, "extrude", { to_extrude: "sk1.sketch", amount: "5" }, { part: "lid" });
    check(ex.src.includes("extrude(onto(lid, sk1.sketch, on=box, at={lid_hinge: 60}), amount=5)") && /from caad import .*onto/.test(ex.src), "the code", ex.src);
    const at60 = shown(ex.src), at90 = shown(to(ex.src, 90));
    check(close(at60.at, [0, -17.5, 5]), "in front of the box's face, where it was drawn", at60);
    check(close(at90.drawn, at60.drawn) && !close(at90.at, at60.at), "at 90 it has swung along: the lid's shape is the same", at90);
    check(close(shown(to(ex.src, 60)).at, [0, -17.5, 5]), "back at 60 it is back");
    check(close(shown(ex.src.replace("Box(40, 30, 20)", "Box(40, 34, 20)")).at.slice(2), [5]) && shown(ex.src.replace("Box(40, 30, 20)", "Box(40, 34, 20)")).at[1] < -19, "a deeper box: it follows the face");
  });

  test("the dialog sees the plain sketch; editing keeps the remembered angle and shows the parts so", () => {
    const base = design() + sketch(front);
    const ex = add(base, "extrude", { to_extrude: "sk1.sketch", amount: "5" }, { part: "lid" });
    const later = to(ex.src, 90), f = call("read_feature", later, ex.index);
    check(f.fields.find((x) => x.name === "to_extrude").expr === "sk1.sketch" && f.label === "Extrude sk1, 5 mm", "the fields and label", f);
    const edit = (src, changes) => call("place_onto", call("patch_feature", src, ex.index, "extrude", changes), ex.index, src);
    check(edit(later, { amount: "8" }).includes("at={lid_hinge: 60}), amount=8)"), "another depth: still 60", edit(later, { amount: "8" }));
    check(edit(later, { dir: "-sk1.sketch.faces()[0].normal_at()" }).includes("dir=-onto(lid, sk1.sketch, on=box, at={lid_hinge: 60}).faces()"), "the other way: the direction comes along");
    const back = edit(later, { part: "box" });
    check(!back.includes("onto(lid") && run(back).ok, "back into the box: plain", back);
    check(edit(back, { part: "lid" }).includes("at={lid_hinge: 90}"), "into the lid again: as the lid is now");
    const angle = (editing) => call("run", later, "design.py", ex.index, editing).assembly.mates[0].value;
    check(angle(undefined) === 90 && angle(ex.index) === 60 && angle(ex.index - 1) === 60, "editing the feature or its sketch shows the lid at 60");
  });

  test("closed or as drawn: no onto(); a feature that was as drawn stays so", () => {
    const base = design(0) + sketch(front);
    const ex = add(base, "extrude", { to_extrude: "sk1.sketch", amount: "5" }, { part: "lid" });
    check(!ex.src.includes("onto("), "closed", ex.src);
    const open = to(ex.src, 60);
    check(!call("place_onto", call("patch_feature", open, ex.index, "extrude", { amount: "7" }), ex.index, open).includes("onto("), "edited with the lid open");
    const made = add(design() + sketch(front), "extrude", { to_extrude: "sk1.sketch", amount: "5" }, { part: "<new>", new_part: "knob" });
    check(!made.src.includes("onto(") && run(made.src).ok, "a new part", made.src);
  });

  test("holes, revolves, faces and a sketch on XY", () => {
    const holes = add(design() + sketch("box.faces().sort_by(Axis.Z)[-1]", "c.point(0, 13)"), "hole", { kind: "Hole", locations: "*points(sk1)", radius: "2" }, { part: "lid" });
    check(holes.src.includes("points(onto(lid, sk1, on=box, at={lid_hinge: 60})") && run(holes.src).ok, "a hole", holes.src);
    check(call("read_feature", holes.src, holes.index).fields.find((f) => f.name === "locations").expr === "*points(sk1)", "its dialog");
    const turned = add(design() + sketch("Plane.XZ", "c.circle((30, 0), 3)"), "revolve", { profiles: "sk1.sketch" }, { part: "lid" });
    check(turned.src.includes("axis=onto(lid, Axis.Z, on=box, at={lid_hinge: 60})"), "a revolve's axis comes along", turned.src);
    check(close(shown(turned.src).at, [0, 0, 0]), "a ring around the box, on no part's face: in space, where you see it", shown(turned.src));
    const face = add(design(), "extrude", { to_extrude: front, amount: "5" }, { part: "lid" });
    check(face.src.includes(`extrude(onto(lid, ${front}, on=box, at={lid_hinge: 60}), amount=5)`) && close(shown(face.src).at, [0, -17.5, 0]), "the box's face", face.src);
  });

  test("a planar mate remembers x and y; without mates it asks for one", () => {
    const planar = design().replace("import revolute", "import planar, revolute").replace(/lid_hinge = .*/, "lid_hinge = planar(box.faces().sort_by(Axis.Z)[-1], lid.faces().sort_by(Axis.Z)[0], x=12, y=-3)");
    const ex = add(planar + sketch(front), "extrude", { to_extrude: "sk1.sketch", amount: "5" }, { part: "lid" });
    check(ex.src.includes("at={lid_hinge: (12, -3)}") && close(shown(ex.src).at, [0, -17.5, 5]), "planar", shown(ex.src));
    const free = design().replace("import revolute", "import place, revolute").replace(/lid_hinge = .*/, "place(lid, Location((0, 0, 30)))") + sketch(front);
    let message = "";
    try { add(free, "extrude", { to_extrude: "sk1.sketch", amount: "5" }, { part: "lid" }); } catch (e) { message = String(e); }
    check(message.includes("mate them first"), "no mates", message);
  });

  test("Use: an edge of the open lid in a sketch on the box, where you see it", () => {
    run(design());
    const edge = "lid.edges().filter_by(Axis.X).group_by(Axis.Z)[-1].sort_by(Axis.Y)[0]";
    check(call("onto_expr", edge, "lid", "box") === `onto(box, ${edge}, on=lid, at={lid_hinge: 60})`, "on the box's face");
    check(call("onto_expr", edge, "lid", "") === `onto(box, ${edge}, on=lid, at={lid_hinge: 60})`, "on XY");
    check(call("onto_expr", front, "box", "box") === front, "its own edge");
    const src = design() + sketch(front, "pass");
    const index = run(src).timeline.features.findIndex((f) => f.kind === "sketch");
    call("sketch_open", src, index);
    const r = call("sketch_action", src, index, [{ op: "add", kind: "project", args: [call("onto_expr", edge, "lid", "box")] }]);
    check(!r.model.error && /from caad import .*onto/.test(r.src) && run(r.src).ok, "in the sketch", r.model.error ?? r.src);
    const line = call("snippet", "e = onto(box, " + edge + ", on=lid, at={lid_hinge: 60}).center()\nprint(e.Y, e.Z)");
    const [y, z] = (line.output ?? line.stdout ?? line).trim().split(/\s+/).map(Number), m = run(r.src).assembly.placements.lid;
    check(close([y, z], [m[5] * -15 + m[6] * 12 + m[7], m[9] * -15 + m[10] * 12 + m[11]]), "where the lid's edge is", [y, z]);
    check(r.model.entities.some((e) => e.reference), "a reference in the sketch", r.model.entities);
  });

  test("the mate it remembers can be renamed, not deleted, changed in type or reversed", () => {
    const ex = add(design() + sketch(front), "extrude", { to_extrude: "sk1.sketch", amount: "5" }, { part: "lid" });
    const i = run(ex.src).timeline.features.findIndex((f) => f.kind === "mate");
    const refused = (fn) => { try { fn(); return false; } catch { return true; } };
    check(call("rename_feature", ex.src, i, "hinge").includes("at={hinge: 60}"), "renamed");
    check(refused(() => call("delete_feature", ex.src, i)), "deleted");
    check(refused(() => call("patch_feature", ex.src, i, "mate", { type: "slider" })) && refused(() => call("patch_feature", ex.src, i, "mate", { reverse: null })), "type and reverse");
    check(call("patch_feature", ex.src, i, "mate", { angle: "20" }).includes("angle=20"), "its angle can");
  });
});

// Colours (docs/08, Colours) and which feature made each face (hovering a timeline row).
describe("colours and faces' features", () => {
  const src = `from build123d import *

with BuildPart() as box:
    Box(40, 30, 20)
    with Locations((0, 0, 10)):
        Cylinder(5, 10, align=(Align.CENTER, Align.CENTER, Align.MIN))
    fillet(box.edges().filter_by(Axis.Z).group_by(Axis.X)[0], 2)

with BuildPart() as lid:
    with Locations((0, 0, 25)):
        Box(40, 30, 2)
`;
  test("set_color writes, changes and removes a color() row; the run reads it, also rolled back", () => {
    const one = call("set_color", src, "box", "orange");
    check(/from caad import color/.test(one) && one.includes('        fillet(box.edges().filter_by(Axis.Z).group_by(Axis.X)[0], 2)\n\ncolor(box, "orange")\n\nwith BuildPart() as lid:'.slice(8)), "after the box's block", one);
    const r = run(one);
    check(r.ok && r.colors.box === "orange" && r.timeline.features.every((f) => f.kind !== "code"), "read, and no timeline row", r.colors);
    check(run(one, 0).colors.box === "orange", "also rolled back");
    const two = call("set_color", one, "box", "#e4572e");
    check(two.includes('color(box, "#e4572e")') && !two.includes("orange"), "changed", two);
    check(call("set_color", two, "box", null) === src.replace("from build123d import *\n", "from build123d import *\nfrom caad import color\n"), "removed", call("set_color", two, "box", null));
    let message = "";
    try { call("set_color", src, "box", "nope"); } catch (e) { message = String(e); }
    check(message.includes("no colour"), "an unknown name", message);
  });

  test("STEP export carries the colour", () => {
    const files = call("export_part", call("set_color", src, "lid", "orange"), "design.py", "step").files;
    check(new TextDecoder().decode(files[0].data).includes("COLOUR_RGB"), "a colour in the STEP file");
  });

  test("each face's feature: the box keeps its faces after the boss and the fillet, which own theirs", () => {
    const r = run(src), owners = r.mesh.owners, types = r.mesh.face_types;
    const count = (i, t) => owners.filter((o, k) => o === i && (!t || types[k] === t)).length;
    check(owners.length === r.mesh.faces.length, "one per face");
    check(count(0, "PLANE") === 6 && count(1) === 2 && count(2, "CYLINDER") === 2 && count(3) === 6, "box, boss, fillet, lid", owners);
  });
});

// Dragging a mate's grip keeps what its value is made of (#63).
describe("dragging a mate whose value is a parameter", () => {
  const design = (top, value, more = "") => `from build123d import *
from caad import revolute
${top}
with BuildPart() as box:
    Box(40, 30, 20)

with BuildPart() as lid:
    with Locations((0, 0, 11)):
        Box(40, 30, ${more || "2"})

lid_hinge = revolute(box.edges().filter_by(Axis.X).group_by(Axis.Z)[-1].sort_by(Axis.Y)[-1], lid.edges().filter_by(Axis.X).group_by(Axis.Z)[0].sort_by(Axis.Y)[-1], angle=${value}, reverse=True)
`;
  const index = (src) => run(src).timeline.features.findIndex((f) => f.kind === "mate");
  const drag = (src, to = "30") => call("drag_mate", src, index(src), { angle: to });
  const refused = (src) => { try { drag(src); return ""; } catch (e) { return String(e); } };

  test("a number is replaced; a parameter only mates use changes, with every mate using it", () => {
    const plain = drag(design("", "60"));
    check(plain.src.includes("angle=30,") && plain.changed.join() === "lid_hinge,30", "a number", plain);
    const p = drag(design("\nhinge_angle = 60  # open\n", "hinge_angle"));
    check(p.src.includes("hinge_angle = 30  # open") && p.src.includes("angle=hinge_angle,") && p.changed.join() === "hinge_angle,30" && run(p.src).ok, "the parameter", p.src);
    const two = design("\nhinge_angle = 60\n", "hinge_angle") + "\nwith BuildPart() as flap:\n    Box(5, 5, 5)\n\nflap_hinge = revolute(box.edges().filter_by(Axis.Y)[0], flap.edges().filter_by(Axis.Y)[0], angle=hinge_angle)\n";
    check(drag(two).src.includes("hinge_angle = 30"), "used by two mates: both follow");
  });

  test("refused, saying what to do: an expression, a parameter that also shapes a part, a derived or shared one", () => {
    check(refused(design("\nhinge_angle = 60\n", "hinge_angle / 2")).includes("hinge_angle / 2: change it in its dialog"), "an expression");
    check(refused(design("\nhinge_angle = 60\n", "hinge_angle", "hinge_angle / 30")).includes("also sets Box at (0, 0, 11)"), "it also shapes the lid", refused(design("\nhinge_angle = 60\n", "hinge_angle", "hinge_angle / 30")));
    check(refused(design("\nopen = 30\nhinge_angle = open * 2\n", "hinge_angle")).includes("hinge_angle = open * 2: change it in the parameters panel"), "derived");
    check(refused(design("\nfrom math import tau as hinge_angle\n", "hinge_angle")).includes("isn't set in this design"), "from a module");
  });
});

// Mates (docs/08, the MVP of step 8): rows between part blocks, the run's assembly, the dialog, inserting, dragging.
describe("mates", () => {
  const two = `from build123d import *

with BuildPart() as box:
    Box(40, 30, 20)

with BuildPart() as lid:
    with BuildSketch(box.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk1:
        Rectangle(40, 30)
    extrude(sk1.sketch, amount=3)
`;
  const hinge = { a: "box.edges().filter_by(Axis.X).group_by(Axis.Z)[-1].sort_by(Axis.Y)[-1]", b: "lid.edges().filter_by(Axis.X).group_by(Axis.Z)[0].sort_by(Axis.Y)[-1]" };
  const mated = call("insert_mate", two, null, { type: "revolute", ...hinge, angle: "90" });
  const m = (r, part) => r.assembly.placements[part];

  test("a mate is a timeline row with no part; the run places the moving part", () => {
    check(mated.index === 3 && mated.name === "lid_revolute" && mated.src.includes("from caad import revolute\n"), "appended, named, imported", mated);
    const r = call("run", mated.src);
    const f = r.timeline.features[3];
    check(r.ok && f.kind === "mate" && f.part == null && f.label.includes("Revolute box ↔ lid · 90°"), "the row", f);
    check(r.assembly.by.lid.parent === "box" && r.assembly.fixed.includes("box") && m(r, "box").join() === "1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1", "box fixed, lid placed by the mate", r.assembly);
    const p = m(r, "lid"), hingeY = 15, hingeZ = 10; // a point on the hinge stays put
    near(p[4] * hingeY + p[6] * hingeZ + p[7], hingeY, 1e-6, "the hinge line stays: y");
    near(p[8] * hingeY + p[10] * hingeZ + p[11], hingeZ, 1e-6, "the hinge line stays: z");
    near(Math.abs(p[5]), 0, 1e-6, "turned 90°");
    check(call("run", mated.src, "part.py", 2).assembly == null || !call("run", mated.src, "part.py", 2).assembly.mates.length, "rolled back before it: no mate");
  });

  test("the dialog: type, both selections, the value; switching type renames", () => {
    const d = call("read_feature", mated.src, 3);
    check(d.fields.map((f) => f.name).join() === "type,a,b,angle,position,x,y,offset,reverse,range,x_range,y_range,flip" && d.fields[3].expr === "90", "fields", d.fields);
    const s = call("patch_feature", mated.src, 3, "mate", { type: "slider", angle: null, position: "5" });
    check(s.includes("lid_slider = slider(") && s.includes("position=5)") && !s.includes("angle="), "a slider now", s);
    check(call("run", s).ok, "builds");
    const fast = call("patch_feature", mated.src, 3, "mate", { angle: "-45" });
    check(fast.includes("angle=-45") && call("run", fast).ok, "the angle", fast);
  });

  test("reverse counts the value the other way and moves nothing at 0; flip turns the part over and keeps the direction", () => {
    const lid = (more) => m(call("run", `from caad import revolute, slider\n${two}\n${more}\n`), "lid");
    const sides = `${hinge.a}, ${hinge.b}`;
    const same = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-9);
    const still = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    for (const [kind, value] of [["revolute", "angle"], ["slider", "position"]]) {
      check(same(lid(`h = ${kind}(${sides}, reverse=True)`), still), `${kind}: reversed, at 0 it stays as drawn`);
      check(same(lid(`h = ${kind}(${sides}, ${value}=30, reverse=True)`), lid(`h = ${kind}(${sides}, ${value}=-30)`)), `${kind}: reversed, 30 is -30`);
    }
    const front = (p) => p[9] * -15 + p[10] * 10 + p[11]; // z of the lid's lower front edge, at 10 when closed
    check(front(lid(`h = revolute(${sides}, angle=30, reverse=True)`)) > 20, "reversed, the lid opens upwards");
    const at0 = lid(`h = slider(${sides}, flip=True)`), at5 = lid(`h = slider(${sides}, position=5, flip=True)`);
    near(at0[10], -1, 1e-9, "flipped: upside down");
    near(at5[3] - at0[3], lid(`h = slider(${sides}, position=5)`)[3], 1e-9, "flipped, it still slides the same way");
  });

  test("fastened: two parts stay as drawn; picked geometry is brought together, centre to centre", () => {
    const src = `from build123d import *
from caad import fastened

with BuildPart() as plate:
    Box(40, 30, 5)
    with Locations((12, 8)):
        Hole(2)

with BuildPart() as screw:
    with Locations((50, 20, 60)):
        Cylinder(2, 10, align=(Align.CENTER, Align.CENTER, Align.MAX))
        Cylinder(4, 3, align=(Align.CENTER, Align.CENTER, Align.MIN))

`;
    const run = (mate) => call("run", `${src}${mate}\n`);
    const at = (r, [x, y, z]) => { const p = m(r, "screw"); return [0, 4, 8].map((i) => +(p[i] * x + p[i + 1] * y + p[i + 2] * z + p[i + 3]).toFixed(6) + 0).join(); };
    const under = [50, 20, 60], top = [50, 20, 63]; // the screw's head
    const hole = "plate.edges().filter_by(GeomType.CIRCLE).group_by(Axis.Z)[-1][0]";
    const neck = "screw.edges().filter_by(GeomType.CIRCLE).filter_by(lambda e: e.radius == 2).sort_by(Axis.Z)[-1]";
    check(at(run("f = fastened(plate, screw)"), under) === "50,20,60", "two parts: as drawn");
    const into = run(`f = fastened(${hole}, ${neck})`);
    check(at(into, under) === "12,8,2.5" && at(into, top) === "12,8,5.5", "circle on circle: the screw in its hole, upright", into.error);
    check(at(run(`f = fastened(${hole}, ${neck}, flip=True)`), top) === "12,8,-0.5", "flipped: from the other side");
    const faces = "plate.faces().sort_by(Axis.Z)[-1], screw.faces().sort_by(Axis.Z)[0]";
    check(at(run(`f = fastened(${faces})`), [50, 20, 50]) === "0,0,2.5", "face on face: in the middle of the plate, whatever holes it has");
    check(at(run(`f = fastened(${faces}, offset=1, angle=90)`), [51, 20, 50]) === "0,1,3.5", "a gap, and a turn");
    check(/need an edge or face/.test(run("f = fastened(plate, screw, offset=1)").error?.message) && /give two parts/.test(run(`f = fastened(plate, ${neck})`).error?.message), "errors say what to give");
    const shown = (code) => { // the fields a dialog shows, by its show_if and hide_if
      const fields = call("read_feature", `${src}${code}\n`, 3).fields, now = Object.fromEntries(fields.map((f) => [f.name, f.expr]));
      const is = (c) => Object.entries(c).every(([k, v]) => [v].flat().includes(now[k]));
      return fields.filter((f) => is(f.show_if ?? {}) && !(f.hide_if && is(f.hide_if))).map((f) => f.name).join();
    };
    check(shown("f = fastened(plate, screw)") === "type,a,b" && shown(`f = fastened(${faces})`) === "type,a,b,angle,offset,flip", "the dialog's fields", [shown("f = fastened(plate, screw)"), shown(`f = fastened(${faces})`)]);
  });

  test("revolute: circular edges and flat faces meet centre to centre, with a gap; straight edges and cylinders only line up", () => {
    const src = `from build123d import *
from caad import revolute

with BuildPart() as axle:
    Cylinder(3, 20)

with BuildPart() as wheel:
    with Locations((30, 5, 40)):
        Cylinder(8, 4)

`;
    const z = (p, i) => `${p}.faces().sort_by(Axis.Z)[${i}]`, rim = (p, i) => `${p}.edges().filter_by(GeomType.CIRCLE).sort_by(Axis.Z)[${i}]`;
    const side = (p) => `${p}.faces().filter_by(GeomType.CYLINDER)[0]`;
    const r = (args) => { const x = call("run", `${src}w = revolute(${args})\n`); check(x.ok, args, x.error); return m(x, "wheel"); };
    const middle = (args) => { const p = r(args); return [0, 4, 8].map((i) => +(p[i] * 30 + p[i + 1] * 5 + p[i + 2] * 40 + p[i + 3]).toFixed(6) + 0).join(); };
    check(middle(`${rim("axle", -1)}, ${rim("wheel", 0)}`) === "0,0,12", "rim on rim: the wheel on the axle's end");
    check(middle(`${z("axle", -1)}, ${z("wheel", 0)}, angle=30`) === "0,0,12", "face on face, turned: the same");
    check(middle(`${z("axle", -1)}, ${z("wheel", 0)}, offset=1`) === "0,0,13" && middle(`${z("axle", -1)}, ${z("wheel", 0)}, offset=1, reverse=True`) === "0,0,13", "a gap, the same way when the angle is reversed");
    check(middle(`${side("axle")}, ${side("wheel")}`) === "0,0,40", "cylinders: only the axes line up");
  });

  test("planar: the faces together and parallel, x and y along them, offset the gap; a slider needs a direction", () => {
    const block = `from build123d import *
from caad import planar, slider

with BuildPart() as box:
    Box(40, 30, 20)

with BuildPart() as block:
    with Locations((5, 4, 30)):
        Box(10, 10, 10)

`;
    const on = (axis, more = "") => call("run", `${block}m = planar(box.faces().sort_by(Axis.${axis})[-1], block.faces().sort_by(Axis.${axis})[0]${more})\n`);
    const moved = (r) => [3, 7, 11].map((i) => +m(r, "block")[i].toFixed(6)).join();
    check(moved(on("Z")) === "0,0,-15", "down onto the box, not sideways");
    check(moved(on("Z", ", x=3, y=2, offset=1")) === "3,2,-14", "x, y and a gap");
    check(moved(on("Y", ", x=3, y=2")) === "3,16,2", "on a side: y is up");
    check(/x 9 mm is outside its range 0 to 5/.test(on("Z", ", x=9, x_range=(0, 5)").error?.message), "its range");
    const r = on("Z", ", x=3");
    check(/Planar box ↔ block · 3, 0 mm/.test(r.timeline.features.at(-1).label) && r.assembly.mates[0].x === 3, "the row", r.timeline.features.at(-1));
    const bad = call("run", `${block}m = slider(box.faces().sort_by(Axis.Z)[-1], block.faces().sort_by(Axis.Z)[0])\n`);
    check(/Use planar/.test(bad.error?.message), "a slider of two flat faces says what to use", bad.error);
    const was = `${block}block_slider = slider(box.faces().sort_by(Axis.Z)[-1], block.faces().sort_by(Axis.Z)[0], position=4, reverse=True)\n`;
    const now = call("patch_feature", was, 2, "mate", { type: "planar", position: null, reverse: null });
    check(now.includes("block_planar = planar(") && !/position|reverse/.test(now.split("block_planar")[1]) && call("run", now).ok, "changed to a Planar in the dialog", now);
  });

  test("the suggested direction: a positive value moves the part away from the one it attaches to", () => {
    call("run", two);
    check(call("mate_reverse", "revolute", hinge.a, hinge.b) === true, "the rear edges: reversed, so the lid opens upwards");
    const front = (e) => e.replace("sort_by(Axis.Y)[-1]", "sort_by(Axis.Y)[0]");
    check(call("mate_reverse", "revolute", front(hinge.a), front(hinge.b)) === false, "the front edges: not");
    check(call("mate_reverse", "slider", "box.faces().sort_by(Axis.Z)[-1]", "lid.faces().sort_by(Axis.Z)[0]") === false, "a slide off the box's top: up");
    check(call("mate_reverse", "slider", "box.faces().sort_by(Axis.Z)[0]", "lid.faces().sort_by(Axis.Z)[-1]") != null, "a slide off its bottom: some direction");
    check(call("mate_reverse", "slider", hinge.a, hinge.b) == null, "along the edge: neither way is away");
    check(call("mate_reverse", "revolute", "box", "lid") == null && call("mate_reverse", "fastened", hinge.a, hinge.b) == null, "no geometry, or nothing to reverse");
  });

  test("imported parts are no parts of this design: its own first part is fixed, and assembly() has only its parts", () => {
    try {
      call("set_project", { "designs/gear.py": "from build123d import *\nwith BuildPart() as shaft:\n    Cylinder(3, 30)\n" });
      const src = `from build123d import *
from caad import revolute
from designs.gear import shaft

with BuildPart() as motor:
    Box(20, 20, 20)

with BuildPart() as shaft1:
    insert(shaft.part)

shaft1_revolute = revolute(motor.faces().sort_by(Axis.Z)[-1], shaft1.faces().filter_by(GeomType.CYLINDER)[0])
`;
      const r = call("run", src, "designs/motor.py");
      check(r.ok && r.assembly.fixed.join() === "motor" && r.assembly.by.shaft1.parent === "motor", "the motor is fixed", r.error ?? r.assembly);
      const s = call("snippet", "import caad\nprint([c.label for c in caad.assembly().children])");
      check(s.output.trim() === "['motor', 'shaft1']", "assembly(), also in a snippet", s);
    } finally { call("set_project", {}); }
  });

  test("deleting what makes a part solid deletes its mates too, unless something else uses the part", () => {
    const src = call("insert_mate", two, null, { type: "fastened", a: "box", b: "lid" }).src;
    const bare = call("delete_feature", src, 2);
    check(!bare.includes("fastened(") && bare.includes("as sk1:"), "the lid's extrude: its mate goes, its sketch stays", bare);
    check(!call("delete_feature", bare, 1).includes("lid"), "then the sketch: the lid is gone");
    const knob = `${src}
with BuildPart() as knob:
    with BuildSketch(lid.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk2:
        Circle(4)
    extrude(sk2.sketch, amount=6)
`;
    check(call("delete_feature", knob, 2).includes("fastened(box, lid)"), "a knob is drawn on the lid: the mate stays");
    const fillet = src.replace("amount=3)\n", "amount=3)\n    fillet(lid.edges().group_by(Axis.Z)[-1], radius=1)\n");
    check(call("delete_feature", fillet, 3).includes("fastened(box, lid)"), "the lid is still solid: the mate stays");
  });

  test("errors: a part made later, a loop, both sides on one part", () => {
    check(/made later/.test(tryCall("insert_mate", two, 0, { type: "fastened", a: "box", b: "lid" }).error), "lid isn't made yet");
    const loop = call("insert_mate", mated.src, null, { type: "fastened", a: "lid", b: "box" }).src;
    check(!call("run", loop).ok || call("run", loop).timeline.features.some((f) => f.error), "a loop is an error");
    check(/two parts/.test(tryCall("insert_mate", two, null, { type: "fastened", a: "box.faces()[0]", b: "box.faces()[1]" }).error), "one part");
    const same = mated.src.replace(hinge.b, "box.edges()[0]");
    const bad = call("run", same);
    check(bad.timeline.features.at(-1).status === "error" && /two parts/.test(bad.error?.message ?? ""), "written by hand: an error on the row", bad.error);
  });

  test("a new mate replaces the Fastened one between the same parts, and no other", () => {
    const src = `from caad import fastened\n${two}\nlid_fastened = fastened(box, lid)\n\nwith BuildPart() as knob:\n    Cylinder(3, 40)\n`;
    const added = call("insert_mate", src, null, { type: "revolute", ...hinge });
    check(added.index === 5 && added.src.includes("fastened(box, lid)"), "inserting keeps it: the dialog can still change the parts", added);
    const same = call("replace_fastened", added.src, added.index);
    check(!same.src.includes("fastened(box, lid)") && same.index === 4 && same.removed.join() === "3" && call("run", same.src).ok, "the same parts: replaced", same);
    const other = call("patch_feature", added.src, added.index, "mate", { type: "fastened", a: "box", b: "knob" });
    const kept = call("replace_fastened", other, added.index);
    check(kept.src === other && kept.index === 5 && call("run", kept.src).ok, "changed to other parts: the lid stays fastened", kept);
  });

  test("a mate makes a dragged part's place() row useless: it goes, unless it does something or holds more than a drag wrote", () => {
    const row = "place(lid, Location((1, 2, 3)))\n", mate = "lid_revolute = revolute(" + hinge.a + ", " + hinge.b + ", angle=20)\n";
    const src = (place, m = mate) => `from caad import place, revolute, fastened\n${two}\n${place}\n${m}`;
    const tidy = (s) => call("drop_unused_places", s);
    const t = tidy(src(row));
    check(!t.src.includes("place(lid") && t.removed[0].part === "lid" && t.removed[0].index === 3, "gone", t);
    check(m(call("run", t.src), "lid").join() === m(call("run", src(row)), "lid").join(), "nothing moved");
    const keeps = (s, why) => check(tidy(s).src === s && !tidy(s).removed.length, why, tidy(s));
    keeps(src(row, ""), "no mate: it places the lid");
    keeps(src("place(box, Location((1, 2, 3)))\n"), "the box is fixed: the row places it, and the lid with it");
    keeps(src("place(lid, Location((1, 2, 3)), fixed=True)\n"), "fixed there");
    keeps(src(`place(box, fixed=False)\n${row}`), "nothing is fixed: the lid's row places both");
    keeps(src("lid_x = 4\nplace(lid, Location((lid_x, 2, 3)))\n"), "a parameter in it");
    keeps(src("place(lid, Location((1, 2, 3)))  # open\n") , "a comment on it");
    keeps(src(`# beside the box\n${row}`), "a comment above it");
  });

  test("dragging a free part writes place(); again patches it; deleting a mate removes its row", () => {
    const p = call("place_part", two, "lid", [0, -1, 0, 10, 1, 0, 0, 0, 0, 0, 1, 5, 0, 0, 0, 1]);
    check(p.endsWith("place(lid, Location((10, 0, 5), (0, 0, 90)))\n"), "appended", p);
    const r = call("run", p);
    near(m(r, "lid")[3], 10, 1e-6, "moved");
    const again = call("place_part", p, "lid", [1, 0, 0, 1, 0, 1, 0, 2, 0, 0, 1, 3, 0, 0, 0, 1]);
    check(again.endsWith("place(lid, Location((1, 2, 3)))\n") && (again.match(/place\(/g) ?? []).length === 1, "patched", again);
    check(!call("delete_feature", mated.src, 3).includes("revolute("), "deleted");
  });
});
