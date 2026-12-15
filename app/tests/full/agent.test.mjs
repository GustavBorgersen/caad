// End to end: the real bridge binary (started by the official MCP client, as Claude Code does) and the real app.
// The test plays the agent and uses every tool. Needs the binary: `npm run build:bridge`, or CAAD_MCP=path;
// skipped without one.
import { after, test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { bridgeBinary, check } from "../common.mjs";
import { openApp, steps } from "../ui/env.mjs";

const BIN = bridgeBinary();
if (!BIN) test("agent end to end", { skip: "no caad-mcp binary (npm run build:bridge, or set CAAD_MCP)" }, () => {});
else await run();

async function run() {
  const client = new Client({ name: "e2e-agent", version: "0" });
  const transport = new StdioClientTransport({ command: BIN, stderr: "pipe" });
  const found = new Promise((resolve) => {
    let log = "";
    transport.stderr.on("data", (d) => { log += d; const m = log.match(/ws:\/\/127\.0\.0\.1:(\d+)/); if (m) resolve(Number(m[1])); });
  });
  await client.connect(transport);
  const app = await openApp("agent", { bridgePort: await found, wait: false });
  after(async () => {
    await client.close().catch(() => {});
    try { if (transport.pid) process.kill(transport.pid); } catch { /* gone already */ }
    await app.close();
  });
  const { page } = app;
  const step = steps(app);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { ...r, text: r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n") };
  };
  const image = (r, file) => {
    const img = r.content.find((c) => c.type === "image");
    if (img && process.env.SHOTS) writeFileSync(join(process.env.SHOTS, file), Buffer.from(img.data, "base64"));
    return img;
  };

  step("the page finds the bridge by itself", async () => {
    await page.waitForFunction(() => document.getElementById("agent-button").classList.contains("connected"), { timeout: 20_000 });
    await app.built();
  });

  step("reading: status, guide, API help, parts, a part, its timeline, a snippet", async () => {
    let r = await call("get_status");
    check(r.text.includes("Open part: caad-examples/designs/bracket.py (project caad-examples)") && r.text.includes("ready"), "get_status", r.text);
    r = await call("build123d_guide");
    check(r.text.includes("Sections") && r.text.includes("Selectors"), "build123d_guide lists sections");
    r = await call("build123d_guide", { topic: "selectors" });
    check(r.text.startsWith("## Selectors"), "build123d_guide returns a section");
    r = await call("api_help", { name: "Hole" });
    check(r.text.includes("Hole(radius"), "api_help", r.text);
    r = await call("list_parts");
    check(r.text.includes("Project caad-examples/: designs go in caad-examples/designs/") && r.text.includes("    caad-examples/designs/pump_body.py") && r.text.includes("Shared code") && r.text.includes("caad-examples/params.py"), "list_parts", r.text);
    r = await call("read_part", { path: "caad-examples/designs/bracket.py" });
    check(r.text.includes(" 9 | with BuildPart() as bracket:"), "read_part has line numbers");
    r = await call("get_timeline");
    check(r.text.includes("built OK") && r.text.includes("fillet"), "get_timeline", r.text);
    r = await call("run_snippet", { code: "e = bracket.edges().filter_by(Axis.Z)\nprint(len(e))\ne[0]" });
    check(r.text.includes("Output:") && r.text.includes("LINE"), "run_snippet", r.text);
  });

  step("edit_part: a failing edit, the fix (in the user's code panel), text that isn't there", async () => {
    let r = await call("edit_part", { path: "caad-examples/designs/bracket.py", old_text: "radius=5)", new_text: "radius=50)" });
    check(r.isError !== true && r.text.includes("FAILED at feature 5"), "edit_part with a bad fillet reports the failing feature", r.text);
    r = await call("edit_part", { path: "caad-examples/designs/bracket.py", old_text: "radius=50)", new_text: "radius=8)" });
    check(r.text.includes("built OK"), "edit_part fix", r.text);
    check((await page.evaluate(() => window.caad.editor.text)).includes("radius=8)"), "the user's code panel shows the agent's edit");
    r = await call("edit_part", { path: "caad-examples/designs/bracket.py", old_text: "nonexistent", new_text: "x" });
    check(r.isError && r.text.includes("not found"), "edit_part refuses text that isn't there");
  });

  step("highlight and render", async () => {
    let r = await call("highlight", { selector: "bracket.edges().filter_by(Axis.Z)", note: "these vertical edges?" });
    check(r.text.startsWith("Highlighted"), "highlight", r.text);
    check(await page.$eval("#agent-note", (e) => !e.hidden && e.textContent.includes("vertical edges")), "highlight note is shown to the user");
    r = await call("render", { view: "current" });
    const img = image(r, "agent-render-current.png");
    check(img && img.data.length > 1000, "render current: a PNG");
    r = await call("render", { view: "front", width: 600, height: 400 });
    check(image(r, "agent-render-front.png"), "render front view");
    const before = await page.evaluate(() => window.caad.state.path);
    r = await call("render", { path: "caad-examples/designs/pump_body.py", view: "iso" });
    check(image(r, "agent-render-other-part.png"), "render another part offscreen");
    const after = await page.evaluate(() => window.caad.state.path);
    check(before === after, "render path does not switch the user's open part", { before, after });
    r = await call("render", { snippet: "[part, Location((0, 0, 30)) * part]", section: { plane: "XZ" }, zoom: 1.5 });
    check(image(r, "agent-render-snippet.png") && /snippet: 2 shapes, each in its own colour/.test(r.text) && /section XZ/.test(r.text), "render snippet shapes, sectioned", r.text);
    r = await call("render", { section: { plane: "YZ", offset: 5 }, view: "iso" });
    check(image(r, "agent-render-section.png") && r.text.includes("section YZ +5 mm"), "a section of the open part", r.text);
    r = await call("render", { region: [-30, -20, 0, 0, 20, 10], view: "top" });
    check(image(r, "agent-render-region.png") && r.text.includes("region"), "a close-up of a region of the open part", r.text);
    check(await page.evaluate(() => window.caad.state.path) === before, "none of them switch the user's open part");
  });

  step("several parts: load_part in snippets and renders", async () => {
    let r = await call("run_snippet", { code: 'plate = load_part("caad-examples/designs/plate.py")\nprint(round(plate.volume, 1))\npart.distance_to(Location((0, 0, 100)) * plate)' });
    check(!r.isError && /Output:\n4476\.8/.test(r.text) && /Value:/.test(r.text), "run_snippet loads another part of the project", r.text);
    r = await call("run_snippet", { code: 'load_part("caad-examples/designs/nope.py")' });
    check(r.isError && /no such part file in the workspace/.test(r.text), "an unknown path is an error that says so", r.text);
    r = await call("render", { snippet: '[part, Location((0, 0, 60)) * load_part("caad-examples/designs/plate.py")]', view: "iso" });
    check(image(r, "agent-render-load-part.png") && /2 shapes/.test(r.text), "render: two parts together", r.text);
  });

  step("the user clicks a face; the agent asks what it is", async () => {
    const box = await (await page.$("#view canvas")).boundingBox();
    await page.mouse.click(box.x + box.width * 0.33, box.y + box.height * 0.72); // the base plate, clear of the hole
    await page.waitForFunction(() => window.caad.state.selection.length > 0, { timeout: 10_000 });
    const r = await call("get_selection");
    check(r.text.includes("bracket.faces()"), "get_selection", r.text);
  });

  step("notes (docs/12): the user pins one; the agent reads it, answers, resolves it and pins its own", async () => {
    let r = await call("get_notes");
    check(/^No open notes on caad-examples\/designs\/bracket\.py/.test(r.text), "no notes yet", r.text);
    const box = await (await page.$("#view canvas")).boundingBox();
    await page.keyboard.press("Escape"); // the selection
    await page.keyboard.press("c");
    await page.mouse.click(box.x + box.width * 0.33, box.y + box.height * 0.72); // the base plate
    await page.waitForSelector(".note-card textarea.text", { timeout: 10_000 });
    await page.keyboard.type("make the plate 6 mm thick");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape"); // the Note tool
    r = await call("get_status");
    check(r.text.includes("Notes from the user: 1 open on this design, 1 you haven't read: call get_notes"), "get_status counts the unread note", r.text);
    r = await call("get_notes");
    check(image(r, "agent-notes.png"), "get_notes: a picture of the user's view with the pins");
    check(r.text.includes("#1 · from the user · open · new") && r.text.includes('"make the plate 6 mm thick"') && r.text.includes("On bracket · face at (") &&
      /face: \{[^}]*"type":"PLANE"/.test(r.text) && /\n    bracket\.faces\(\)/.test(r.text), "get_notes: the note, its face and verified selectors", r.text);
    r = await call("get_status");
    check(r.text.includes("Notes from the user: 1 open on this design") && !r.text.includes("haven't read"), "read now", r.text);
    r = await call("reply_note", { number: 1, text: "Done: thickness = 6", resolve: true });
    check(r.text.startsWith("Answered note 1 and resolved it"), "reply_note", r.text);
    const n1 = await page.evaluate(() => { const n = window.caad.notes.get(1); return { status: n.status, thread: n.thread.map((t) => `${t.author}: ${t.text}`), seen: n.seen }; });
    check(n1.status === "resolved" && n1.thread.join() === "agent: Done: thickness = 6" && !n1.seen, "the user's note shows the answer, resolved and not yet seen", n1);
    check(await page.$eval('.note-pin[data-n="1"]', (p) => p.classList.contains("resolved") && p.classList.contains("unseen")), "its pin shows both");
    r = await call("add_note", { text: "round these too?", selector: "bracket.edges().filter_by(Axis.Z)" });
    check(r.text.startsWith("Added note 2 for the user (a violet pin at ("), "add_note", r.text);
    check(await page.$eval('.note-pin[data-n="2"]', (p) => p.classList.contains("agent") && !p.hidden), "the agent's pin is violet and shown");
    r = await call("get_notes", { all: true });
    check(r.text.includes("#1 · from the user · resolved") && r.text.includes("You: Done: thickness = 6") && r.text.includes("#2 · yours · open") && /bracket · (\d+ edges|edge)/.test(r.text), "all notes, with the thread", r.text);
    r = await call("reply_note", { number: 9, text: "x" });
    check(r.isError && r.text.includes("There is no note 9"), "reply_note refuses a note that isn't there", r.text);

    // A drawn note (the pen, #104): its strokes and what they pass over; one marked changed after an edit (#103).
    await page.keyboard.press("c");
    const y = box.y + box.height * 0.74;
    await page.mouse.move(box.x + box.width * 0.3, y);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) await page.mouse.move(box.x + box.width * (0.3 + 0.02 * i), y - 4 * i, { steps: 2 });
    await page.mouse.up();
    await page.waitForSelector(".note-card textarea.text", { timeout: 10_000 });
    await page.keyboard.type("thinner here");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape"); // the Note tool
    await page.waitForFunction(() => window.caad.notes.get(3)?.anchors.length, { timeout: 10_000 }); // the geometry under the stroke
    await page.evaluate(() => window.caad.notes.update(2, { changed: true, was: [{ kind: "edge", selector: "bracket.edges()[3]", fragile: true, count: 1, type: "LINE" }] }));
    r = await call("get_notes");
    check(r.text.includes("#3 · from the user · open · new") && r.text.includes('"thinner here"') && r.text.includes("Drawn with 1 stroke on the model") && /face: \{/.test(r.text),
      "get_notes: a drawn note, with the geometry under its stroke", r.text);
    check(r.text.includes("#2 · yours · open · changed") && r.text.includes("it was edge bracket.edges()[3]"), "and a changed note says what it pointed at", r.text);
    check(r.content.filter((c) => c.type === "image").length === 1, "the user's view is the view it was drawn in: one picture", r.content.map((c) => c.type));
  });

  step("write_part, edit_feature, export_part, open_part", async () => {
    let r = await call("write_part", { path: "caad-examples/designs/plate2.py", code: "from build123d import *\n\nwith BuildPart() as plate:\n    Box(60, 40, 5)\n    with GridLocations(44, 24, 2, 2):\n        Hole(2.2)\n    fillet(plate.edges().filter_by(Axis.Z), radius=4)\n" });
    check(r.text.includes("caad-examples/designs/plate2.py: built OK") && r.text.includes("60 × 40 × 5"), "write_part new part", r.text);
    check((await page.$$eval("#parts li", (l) => l.map((x) => x.textContent))).includes("plate2.py"), "the new part appears in the parts list and is shown");
    image(await call("render", { view: "iso" }), "agent-render-plate.png");
    await app.shot("agent-page.png");
    r = await call("edit_feature", { feature: 5, changes: { radius: "6" }, path: "caad-examples/designs/bracket.py" });
    check(/^Feature 5 is now:\n    fillet\(bracket\.edges\(\)[^\n]*radius=6\)/.test(r.text) && r.text.includes("built OK"), "edit_feature", r.text);
    r = await call("edit_feature", { feature: 0, changes: { amount: "3" } });
    check(r.isError && /plain code|no argument|isn't there/.test(r.text), "edit_feature refuses what isn't a feature with arguments", r.text);
    r = await call("export_part", { format: "step", path: "caad-examples/designs/bracket.py" });
    check(/^Exported caad-examples\/exports\/bracket\.step: STEP, \d+ kB; the whole design in one file, each part named/.test(r.text), "export_part", r.text);
    r = await call("export_part", { format: "stl", path: "caad-examples/designs/snap_box.py", part: "lid" });
    check(/^Exported caad-examples\/exports\/snap_box\/lid\.stl: STL, \d+ kB; the part lid as drawn/.test(r.text), "export_part with a part", r.text);
    r = await call("export_part", { format: "stl" });
    check(/^Exported caad-examples\/exports\/snap_box\/box\.stl, caad-examples\/exports\/snap_box\/lid\.stl: STL, \d+ kB; one file per part/.test(r.text), "a design's STL: one file per part", r.text);
    r = await call("open_part", { path: "caad-examples/designs/bracket.py", rollback: 1 });
    check(r.text.includes("rolled-back"), "open_part with rollback", r.text);
  });

  step("a design with several parts: the build result names them and each feature's part", async () => {
    const code = "from build123d import *\n\nwith BuildPart() as box:\n    Box(40, 30, 20)\n\nwith BuildPart() as lid:\n    with BuildSketch(box.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk1:\n        Rectangle(40, 30)\n\n    extrude(sk1.sketch, amount=2)\n";
    let r = await call("write_part", { path: "caad-examples/designs/box.py", code });
    check(r.text.includes("built OK") && r.text.includes("2 parts (box, lid)") && r.text.includes("Timeline of the parts 'box', 'lid'") && /extrude\s+\[lid\] Extrude sk1/.test(r.text), "parts in the build result", r.text);
    r = await call("run_snippet", { code: "round((box.part & lid.part).volume, 3), round(box.part.distance_to(lid.part), 3)" });
    check(/\((0|0\.0), 0\.0\)/.test(r.text), "the guide's in-design fit check: no overlap, touching", r.text);

    // render with zoom (or a section) draws each part in its own colour, as the view does (#109).
    r = await call("write_part", { path: "caad-examples/designs/box.py", code: code + '\nfrom caad import color\ncolor(box, "royalblue")\ncolor(lid, "gold")\n' });
    check(r.text.includes("built OK"), "the parts coloured", r.text);
    r = await call("render", { view: "iso", zoom: 1.2 });
    check(image(r, "agent-render-colours.png"), "a zoomed render of the design");
    const shades = await page.evaluate(async (data) => {
      const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
      const c = Object.assign(document.createElement("canvas"), { width: img.width, height: img.height });
      const g = c.getContext("2d");
      g.drawImage(img, 0, 0);
      const px = g.getImageData(0, 0, img.width, img.height).data;
      let blue = 0, gold = 0;
      for (let i = 0; i < px.length; i += 4) {
        const [R, G, B] = [px[i], px[i + 1], px[i + 2]];
        if (B > R + 60 && B > G + 20) blue++;
        if (R > B + 80 && G > B + 60 && Math.abs(R - G) < 70) gold++;
      }
      return { blue, gold };
    }, r.content.find((c) => c.type === "image").data);
    check(shades.blue > 2000 && shades.gold > 2000, "both parts in their own colours, not one", shades);
  });
}
