// Offscreen render helpers in caad_kernel.py: rendering another part or snippet shapes must not replace the open part.
import { describe, test } from "node:test";
import { call, check, example } from "./env.mjs";

describe("offscreen render helpers", () => {
  test("render_part builds another file without replacing the open part", () => {
    call("run", example("bracket.py"), "bracket.py");
    const before = call("snippet", "part.volume");
    const other = call("render_part", example("pump_body.py"), "pump_body.py", undefined, {});
    check(other.ok && !!other.mesh && other.summary?.type === "Part", "other part rendered", other.error);
    const after = call("snippet", "part.volume");
    check(before.value === after.value, "the open part stayed the same", { before: before.value, after: after.value });
  });

  test("render_snippet tessellates one or several shapes", () => {
    call("run", example("bracket.py"), "bracket.py");
    const one = call("render_snippet", "part");
    check(one.meshes.length === 1 && one.summaries.length === 1 && one.meshes[0].faces.length > 0, "one shape", one);
    const many = call("render_snippet", "[part, Location((0, 0, 40)) * part]");
    check(many.meshes.length === 2 && many.summaries.length === 2, "many shapes", many);
  });
});
