// The agent's views of more than the open part, in caad_kernel.py: rendering another part or a snippet's shapes
// (sectioned when asked), and load_part in snippets. None of them may replace the open part or its project.
import { describe, test } from "node:test";
import { call, check, example, near, read, tryCall } from "./env.mjs";

const files = { "params.py": read("examples/caad-examples/params.py"), "designs/plate.py": example("plate.py"), "designs/bracket.py": example("bracket.py"), "designs/snap_box.py": example("snap_box.py") };
const parts = {
  "caad-examples/designs/plate.py": { src: example("plate.py"), files },
  "caad-examples/designs/bracket.py": { src: example("bracket.py"), files },
  "caad-examples/designs/snap_box.py": { src: example("snap_box.py"), files },
  // another project, with its own params.py: a plate 20 wide
  "other/designs/plate.py": { src: example("plate.py"), files: { "params.py": "wall = 2\nplate_w = 20\nplate_d = 10\n", "designs/plate.py": example("plate.py") } },
  "other/designs/broken.py": { src: "from build123d import *\n\nwith BuildPart() as b:\n    Box(1, 1, 1)\n    fillet(b.edges(), radius=5)\n", files: {} },
};
const openBracket = () => { call("set_project", files); call("run", example("bracket.py"), "caad-examples/designs/bracket.py"); };

describe("offscreen render helpers", () => {
  test("render_part builds another file without replacing the open part", () => {
    openBracket();
    const before = call("snippet", "part.volume");
    const other = call("render_part", example("pump_body.py"), "pump_body.py", undefined, {});
    check(other.ok && other.meshes.length === 1 && other.summary?.type === "Part", "other part rendered", other.error);
    const after = call("snippet", "part.volume");
    check(before.value === after.value, "the open part stayed the same", { before: before.value, after: after.value });
    check(call("snippet", "from params import plate_w\nplate_w").value === "50", "and its project's files are back");
  });

  test("render_snippet tessellates one or several shapes", () => {
    openBracket();
    const one = call("render_snippet", "part");
    check(one.meshes.length === 1 && one.summaries.length === 1 && one.meshes[0].faces.length > 0, "one shape", one.summaries);
    const many = call("render_snippet", "[part, Location((0, 0, 40)) * part]");
    check(many.meshes.length === 2 && many.summaries.length === 2, "many shapes", many.summaries);
  });

  test("sections cut the shapes: solid cut faces, the kept side as asked", () => {
    openBracket();
    const box = "Box(20, 10, 6, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Box(16, 6, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))"; // a 2 mm wall ring
    const below = call("render_snippet", box, {}, { plane: "XZ", keep: "below" });
    const [b] = below.meshes;
    check(near(b.bbox[1], -5) && near(b.bbox[4], 0), "keep below: y from -5 to the cut at 0", b.bbox);
    check(b.cut.length === 2 && b.cut.every((i) => b.face_types[i] === "PLANE"), "the two cut faces of the ring's walls are listed", b.cut);
    const above = call("render_snippet", box, {}, { plane: "XZ", keep: "above", offset: 2 }).meshes[0];
    check(near(above.bbox[1], 2) && near(above.bbox[4], 5), "keep above, 2 mm off the middle", above.bbox);
    const region = call("render_snippet", box, {}, { plane: "YZ", keep: "below" }, [0, -5, 0, 10, 5, 6]).meshes[0];
    check(near(region.bbox[3], 5), "the section goes through the middle of the region, when one is given", region.bbox);
    const other = call("render_part", example("plate.py"), "caad-examples/designs/plate.py", undefined, files, { plane: "XY", keep: "below" });
    check(other.ok && near(other.meshes[0].bbox[5], 1.5) && other.meshes[0].cut.length === 1, "render_part sections too", other.meshes[0]?.bbox);
    const kept = call("render_snippet", "[part, Location((0, 0, 500)) * part]", {}, { plane: "XY", offset: 200, keep: "above" }).meshes;
    check(kept.length === 1 && kept[0].shape === 1, "a shape wholly on the other side is left out; the mesh says which shape it is of (its colour)", kept.map((m) => m.shape));
  });

  test("the open design's parts each on their own (render with zoom or a section: each part in its colour, #109)", () => {
    call("set_project", files);
    call("run", example("snap_box.py"), "caad-examples/designs/snap_box.py");
    const r = call("render_snippet", "_caad_parts");
    check(r.meshes.length === 2 && r.meshes.map((m) => m.shape).join() === "0,1", "a mesh per part, in the view's order", r.summaries);
  });
});

describe("load_part in snippets", () => {
  test("another part of the workspace, by its workspace path, with its project's shared code", () => {
    openBracket();
    const plate = call("snippet", 'load_part("caad-examples/designs/plate.py").volume', parts);
    check(!plate.error && Math.abs(Number(plate.value) - 4476.8) < 1, "the plate of the open part's project", plate);
    const other = call("snippet", 'p = load_part("other/designs/plate.py")\np.bounding_box().size.X', parts);
    check(!other.error && Number(other.value) === 20, "a plate of another project, built with that project's params.py", other);
    check(call("snippet", "from params import plate_w\nplate_w").value === "50", "the open part's project is back afterwards");
    check(call("snippet", "len(bracket.edges().filter_by(Axis.Z))").value === "9", "and so are the open part's names");
  });

  test("checking a fit: placing, overlap and gap", () => {
    openBracket();
    const r = call("snippet", 'plate = load_part("caad-examples/designs/plate.py")\nlifted = Location((0, 0, 100)) * plate\n'
      + 'print(round((part & plate).volume, 1), round(part.distance_to(lifted), 3))', parts);
    check(!r.error && /^\d+(\.\d+)? \d+(\.\d+)?\n$/.test(r.output) && Number(r.output.split(" ")[0]) > 0, "an overlap volume and a gap", r);
    check(call("render_snippet", '[part, Location((0, 0, 60)) * load_part("caad-examples/designs/plate.py")]', parts).meshes.length === 2,
      "render_snippet can load parts too");
  });

  test("a part of a design by its name: the box example's lid, drawn closed on the box", () => {
    openBracket();
    const r = call("snippet", 'box = load_part("caad-examples/designs/snap_box.py")\nlid = load_part("caad-examples/designs/snap_box.py", "lid")\n'
      + 'print(round(box.volume), round(lid.volume), round((box & lid).volume, 3), round(box.distance_to(lid), 3), round(lid.bounding_box().min.Z, 1))', parts);
    check(!r.error, "both parts load", r.error);
    const [box, lid, overlap, gap, bottom] = r.output.trim().split(" ").map(Number);
    check(box > 20000 && lid > 5000 && box !== lid, "the first part without a name, the lid by name", r.output);
    check(overlap === 0 && gap === 0 && bottom === 24, "closed: the lid touches the box's rim without overlapping, its lip reaches 6 mm in", r.output);
    const missing = call("snippet", 'load_part("caad-examples/designs/snap_box.py", "cap")', parts);
    check(/has no part 'cap'.*its parts: box, lid/.test(missing.error), "an unknown part lists the design's parts", missing.error);
  });

  test("errors say what went wrong", () => {
    openBracket();
    const missing = call("snippet", 'load_part("nope/designs/x.py")', parts);
    check(/no such part file in the workspace/.test(missing.error) && /caad-examples\/designs\/plate\.py/.test(missing.error), "an unknown path lists the files read", missing.error);
    const broken = call("snippet", 'load_part("other/designs/broken.py")', parts);
    check(/load_part\('other\/designs\/broken\.py'\) failed: .*fillet.*\(line 5\)/i.test(broken.error), "a part that fails names its line", broken.error);
    check(call("snippet", "from params import plate_w\nplate_w").value === "50", "the project is back after a failure");
    check(tryCall("snippet", "1").value?.value === "1", "snippets without parts still work");
  });
});
