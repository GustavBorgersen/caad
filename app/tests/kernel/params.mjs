// The parameters panel (docs/10-visual-system.md): run() lists the part's number parameters, patch_param changes one
// parameter's expression and nothing else.
import { describe, test } from "node:test";
import { call, check, tryCall } from "./env.mjs";

const src = `from build123d import *
from params import *  # not a parameter

width = 60
depth = width / 2   # half of it
name = "bracket"
flag = True
height = (
    10
)

with BuildPart() as part:
    Box(width, depth, height)
    inner = 3
`;

describe("parameters", () => {
  test("run lists the number parameters before the part, with expressions and values", () => {
    const r = call("run", src.replace("from params import *  # not a parameter\n", ""), "part.py");
    const got = r.params.map((p) => `${p.name}=${p.expr}:${p.value}@${p.line}`).join(" ");
    check(got === "width=60:60@3 depth=width / 2:30@4 height=10:10@7", "numbers only (not strings or bools), none from inside the part", got);
  });

  test("patch_param changes the expression only: comments, other lines and brackets stay", () => {
    const plain = src.replace("from params import *  # not a parameter\n", "");
    const a = call("patch_param", plain, "depth", "width / 3");
    check(a === plain.replace("depth = width / 2   # half of it", "depth = width / 3   # half of it"), "the comment stays", a);
    const b = call("patch_param", plain, "height", "12");
    check(b === plain.replace("height = (\n    10\n)", "height = (\n    12\n)"), "the brackets around a value stay", b);
    check(call("run", b, "part.py").summary.volume === 60 * 30 * 12, "and builds with it");
  });

  test("patch_param refuses what isn't one expression or isn't a parameter", () => {
    const plain = src.replace("from params import *  # not a parameter\n", "");
    for (const [name, expr] of [["width", "6 +"], ["width", "a = 3"], ["inner", "4"], ["nothing", "1"]]) {
      const e = tryCall("patch_param", plain, name, expr);
      check(!!e.error, `refused: ${name} = ${expr}`, e);
    }
  });
});

describe("the parameters panel: derived values and shared parameters (#34)", () => {
  const params = "wall = 2\nbox_w = 60\ninner_w = box_w - 2 * wall  # derived\nlabel = 'x'\n";
  const design = "from build123d import *\nfrom params import wall, box_w as width, inner_w\n\nlip = 3\ntop = lip + wall\nhalf = 10 / 2\n\nwith BuildPart() as box:\n    Box(width, inner_w, top)\n";
  const other = "from build123d import *\nfrom params import *\n\nwith BuildPart() as lid:\n    Box(box_w, 10, wall)\n";
  test("own parameters: derived when the expression uses another parameter, also an imported one", () => {
    call("set_project", { "params.py": params, "designs/box.py": design, "designs/lid.py": other });
    const r = call("run", design, "p/designs/box.py");
    check(r.ok, "builds", r.error);
    const own = Object.fromEntries(r.params.map((p) => [p.name, p.derived]));
    check(own.lip === false && own.top === true && own.half === false, "lip a value, top from lip and wall, 10 / 2 still a value", own);
  });
  test("shared: the module's parameters the design imports, with alias, value, derived, and who uses them", () => {
    const r = call("run", design, "p/designs/box.py");
    check(r.shared.length === 1 && r.shared[0].module === "params" && r.shared[0].path === "params.py", "one module", r.shared);
    const ps = Object.fromEntries(r.shared[0].params.map((p) => [p.name, p]));
    check(Object.keys(ps).join() === "wall,box_w,inner_w", "the imported numbers, in the module's order (not label: a string)", Object.keys(ps));
    check(ps.box_w.as === "width" && ps.box_w.value === 60 && ps.box_w.expr === "60" && ps.box_w.line === 2, "an alias, its value and line", ps.box_w);
    check(ps.inner_w.derived && !ps.wall.derived, "inner_w follows from box_w and wall", ps);
    check(ps.wall.used_by.join() === "designs/box.py,designs/lid.py" && ps.inner_w.used_by.join() === "designs/box.py,designs/lid.py", "used by: by name or by `*`", [ps.wall.used_by, ps.inner_w.used_by]);
  });
  test("a design imported for its parts isn't a parameter module; patch_param edits the module's text", () => {
    call("set_project", { "params.py": params, "designs/box.py": design });
    const uses = "from build123d import *\nfrom designs.box import box\nfrom params import wall\n\nwith BuildPart() as tray:\n    Box(10, 10, wall)\n";
    check(call("run", uses, "p/designs/tray.py").shared.map((m) => m.module).join() === "params", "only params, not designs.box");
    check(call("patch_param", params, "wall", "3") === params.replace("wall = 2", "wall = 3"), "the module's line changes, the rest stays");
  });
});
