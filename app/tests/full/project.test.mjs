// Workspaces and projects end to end (docs/07-project-structure.md, docs/08, docs/10 Files tab): the tree by project
// and kind, each design's parts under it, shared code a design imports (and edits to it), export, New project, new
// designs named in the tree, rename (imports follow), duplicate, delete with Undo, Make a project, the workspace switcher.
import { after } from "node:test";
import { check } from "../common.mjs";
import { openApp, sleep, steps } from "../ui/env.mjs";

const app = await openApp("project");
after(() => app.close());
const { page } = app;
const step = steps(app);

// The Files tree as "kind[ active]:name" per row (projects, groups, files, a design's parts as part-row).
const tree = () => page.$$eval("#parts li:not(.loose-li)", (l) => l.map((x) =>
  `${[...x.classList].filter((c) => !["file", "open", "dim"].includes(c)).join(" ")}:${x.querySelector(".tn")?.textContent ?? ""}`));
const menuItem = async (cls, label) => { await page.waitForSelector(`.menu${cls} button.it`, { timeout: 10_000 }); return menuItemNow(cls, label); };
const menuItemNow = (cls, label) => page.evaluate(([c, l]) => [...document.querySelectorAll(`.menu${c} button.it`)].find((b) => b.querySelector(".l").textContent === l).click(), [cls, label]);
/** Type a name into the tree's name field (it starts selected) and press Enter. */
const typeName = async (name) => {
  await page.waitForSelector("#parts .edit input", { timeout: 10_000 });
  await page.evaluate(() => document.querySelector("#parts .edit input").select());
  await page.keyboard.type(name);
  await page.keyboard.press("Enter");
};
const exists = (p) => page.evaluate((x) => window.caad.state.workspace.exists(x), p);
const path = () => page.evaluate(() => window.caad.state.path);
const width = () => page.evaluate(() => { const b = window.caad.state.result?.summary?.bbox; return b ? +(b[3] - b[0]).toFixed(3) : null; });
const gen = () => page.evaluate(() => window.caad.state.result?.gen ?? 0);
/** Do something, then wait for a new build of file `p`. */
const builds = async (p, action) => {
  const g = await gen();
  await action();
  await page.waitForFunction((x, g0) => window.caad.state.path === x && (window.caad.state.result?.gen ?? 0) > g0 && !window.caad.state.result.preview, { timeout: 60_000 }, p, g);
};
const clickFile = (p) => builds(p, () => page.click(`#parts li.file[data-path="${p}"]`));
await page.click("#tab-files");

step("the examples are a workspace with one project: files grouped by kind", async () => {
  const t = await tree();
  check(JSON.stringify(t) === JSON.stringify(["project:caad-examples", "group:Designs", "design active:bracket.py", "part-row:bracket", "design:plate.py",
    "design:pump_body.py", "design:snap_box.py", "group:Shared code", "shared:params.py", "config:pyproject.toml"]),
    "the browser shows the project and its files by kind, the open design's parts under it", t);
  const meta = await page.$eval('#parts li.design[data-path="caad-examples/designs/snap_box.py"] .meta', (m) => m.textContent);
  check(meta === "2 parts", "a folded design says how many parts it has", meta);
  check((await path()) === "caad-examples/designs/bracket.py", "the first design opens");
});

step("a design's parts in the tree: a click opens the design, hover marks the part, F2 renames it everywhere", async () => {
  const lid = '#parts li.part-row[data-path="caad-examples/designs/snap_box.py"][data-part="lid"]';
  // A design's arrow shows its parts, and folds them again; the open design's too.
  await page.click('#parts li.design[data-path="caad-examples/designs/snap_box.py"] .chev');
  check((await tree()).join().includes("design:snap_box.py,part-row:box,part-row:lid"), "unfolded", await tree());
  await page.click('#parts li.design[data-path="caad-examples/designs/bracket.py"] .chev');
  check(!(await tree()).includes("part-row:bracket") && await path() === "caad-examples/designs/bracket.py", "the open design folds too, and stays open", await tree());
  await page.focus('#parts li.design[data-path="caad-examples/designs/bracket.py"]');
  await page.keyboard.press("ArrowRight");
  check((await tree()).includes("part-row:bracket"), "→ unfolds it", await tree());
  await builds("caad-examples/designs/snap_box.py", () => page.click(lid));
  check(await page.evaluate(() => window.caad.state.result.timeline.parts.map((p) => p.name).join()) === "box,lid", "the snap-fit box opens: two parts");
  await page.hover(lid);
  await page.waitForFunction(() => window.caad.viewer.hoveredPart === 1, { timeout: 5000 });
  await app.shot("project-parts-in-tree.png");
  await page.mouse.move(5, 845);
  await page.waitForFunction(() => window.caad.viewer.hoveredPart === null, { timeout: 5000 });
  // Rename from another design: F2 on the lid's row opens the snap-fit box and renames the part in the tree.
  await clickFile("caad-examples/designs/plate.py");
  await page.focus(lid);
  await page.keyboard.press("F2");
  await page.waitForFunction(() => window.caad.state.path === "caad-examples/designs/snap_box.py", { timeout: 60_000 });
  await app.built();
  await page.waitForSelector("#parts li.part-row.editing input", { timeout: 10_000 });
  await builds("caad-examples/designs/snap_box.py", () => typeName("cover"));
  const src = await page.evaluate(() => window.caad.editor.text);
  check(/with BuildPart\(\) as cover:/.test(src) && !/as lid:/.test(src), "the part is renamed", src);
  check((await tree()).join().includes("design active:snap_box.py,part-row:box,part-row:cover"), "the tree follows", await tree());
  await page.evaluate(() => window.caad.undo());
  await page.waitForFunction(() => /as lid:/.test(window.caad.editor.text), { timeout: 10_000 });
  await app.built();
  check((await tree()).join().includes("part-row:box,part-row:lid"), "Undo: lid again", await tree());
  await page.focus(lid);
  await page.keyboard.press("Delete");
  await sleep(300);
  check(await exists("caad-examples/designs/snap_box.py"), "Delete on a part's row doesn't delete its design");
});

step("switching designs: the tree never shows the last design's parts under the new one", async () => {
  await builds("caad-examples/designs/snap_box.py", () => page.evaluate(() => window.caad.openPart("caad-examples/designs/snap_box.py")));
  // openPart redraws the tree before it has read the new file: look at it right then, in the same task.
  const rows = await page.evaluate(() => {
    window.caad.openPart("caad-examples/designs/bracket.py");
    const of = (p) => [...document.querySelectorAll(`#parts li.part-row[data-path="caad-examples/designs/${p}"]`)].map((l) => l.dataset.part).join();
    return { bracket: of("bracket.py"), snap_box: of("snap_box.py") };
  });
  check(rows.bracket === "bracket" && rows.snap_box === "box,lid", "at once: the bracket's own part under it, box and lid under the snap-fit box", rows);
  await app.built();
});

step("a design imports the project's shared parameters; an edit to params.py rebuilds it", async () => {
  await clickFile("caad-examples/designs/plate.py");
  const plate = await page.evaluate(() => ({ ok: window.caad.state.result.ok, error: window.caad.state.result.error }));
  check((await width()) === 50 && plate.ok, "plate.py builds with params.py (50 wide)", { width: await width(), ...plate });
  await page.evaluate(async () => {
    const ws = window.caad.state.workspace;
    await ws.write("caad-examples/params.py", (await ws.read("caad-examples/params.py")).replace("plate_w = 50", "plate_w = 70"));
  });
  await page.waitForFunction(() => { const b = window.caad.state.result?.summary?.bbox; return b && Math.abs(b[3] - b[0] - 70) < 1e-6; }, { timeout: 10_000 });
  check((await path()) === "caad-examples/designs/plate.py", "editing params.py from outside rebuilds the open plate: 70 wide");
  await clickFile("caad-examples/params.py");
  check(await page.evaluate(() => window.caad.editor.text.includes("plate_w = 70")), "shared code opens in the code panel");
  await app.shot("project-1-browser.png");
});

step("the Parameters panel: the shared parameters a design imports, set in params.py from there; Undo; derived values as formulas (#34)", async () => {
  await clickFile("caad-examples/designs/plate.py");
  await page.evaluate(() => window.caad.setTab("timeline")); // the parameters are at the timeline's foot
  await page.$eval("#param-params_py-plate_w", (i) => i.scrollIntoView());
  const labels = await page.$$eval("#params .section-label", (l) => l.map((x) => x.textContent));
  check(labels.some((t) => t.startsWith("From params.py")), "a section for params.py", labels);
  check(await page.$eval("#param-params_py-plate_w", (i) => i.value) === "70", "plate_w is there, as set in params.py");
  await page.click("#param-params_py-plate_w", { count: 3 });
  await page.keyboard.type("80");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => { const b = window.caad.state.result?.summary?.bbox; return b && Math.abs(b[3] - b[0] - 80) < 1e-6 && !window.caad.kernel.buildInflight; }, { timeout: 30_000 });
  check((await page.evaluate(() => window.caad.state.workspace.read("caad-examples/params.py"))).includes("plate_w = 80"), "params.py has plate_w = 80; the plate is 80 wide");
  check(/plate_w = 80 in params\.py/.test(await app.message()), "the message says where", await app.message());
  await page.evaluate(() => [...document.querySelectorAll("#messages button")].find((b) => b.textContent === "Undo").click());
  await page.waitForFunction(() => { const b = window.caad.state.result?.summary?.bbox; return b && Math.abs(b[3] - b[0] - 70) < 1e-6 && !window.caad.kernel.buildInflight; }, { timeout: 30_000 });
  check((await page.evaluate(() => window.caad.state.workspace.read("caad-examples/params.py"))).includes("plate_w = 70"), "Undo: 70 again in params.py and the plate");

  const design = "from build123d import *\nfrom params import wall\n\nlip = 3\ntop = lip + wall\n\nwith BuildPart() as cup:\n    Box(10, 10, top)\n";
  await builds("caad-examples/designs/cup.py", () => page.evaluate(async (src) => { await window.caad.state.workspace.write("caad-examples/designs/cup.py", src); await window.caad.refresh(); await window.caad.openPart("caad-examples/designs/cup.py"); }, design));
  check(!!(await page.$("#param-lip")) && !(await page.$("#param-top")), "lip is a field; top isn't");
  const formula = await page.$eval("#params .param.derived", (r) => ({ name: r.querySelector("label").textContent, formula: r.querySelector(".formula").textContent, value: r.querySelector(".val").textContent }));
  check(formula.name === "top" && formula.formula === "lip + wall" && formula.value === "= 6", "top shows its formula and value", formula);
  // the next steps open files from the tree, and count the designs: back to the plate, cup.py gone
  await page.click("#tab-files");
  await clickFile("caad-examples/designs/plate.py");
  await page.evaluate(async () => { await window.caad.state.workspace.remove("caad-examples/designs/cup.py"); await window.caad.refresh(); });
});

step("export: the design's STEP as exports/<design>.step, its STL per part in exports/<design>/, listed under Exports", async () => {
  await clickFile("caad-examples/designs/bracket.py");
  await page.evaluate(() => { window.caad.state.upto = 1; }); // rolled back: the export is still the whole design
  for (const [fmt, out] of [["step", "bracket.step"], ["stl", "bracket/bracket.stl"]]) {
    await page.click('#commands [data-command="export"]');
    await menuItem("", fmt.toUpperCase());
    await page.waitForFunction((f) => window.caad.state.files.some((x) => x.path === `caad-examples/exports/${f}`), { timeout: 60_000 }, out);
  }
  const exp = await page.evaluate(async () => {
    const ws = window.caad.state.workspace;
    const head = async (p) => new TextDecoder().decode((await (await ws.blob(p)).arrayBuffer()).slice(0, 24));
    return { step: await head("caad-examples/exports/bracket.step"), stl: await head("caad-examples/exports/bracket/bracket.stl"),
      size: (await ws.blob("caad-examples/exports/bracket.step")).size, status: window.caad.lastMessage() };
  });
  check(exp.step.startsWith("ISO-10303-21;") && exp.size > 10_000 && /^STL Exported/.test(exp.stl), "exported bracket.step and bracket/bracket.stl", exp);
  check(/^Exported caad-examples\/exports\/bracket\/bracket\.stl \(\d+ kB\) · the examples keep it in this page: click it under Exports to download$/.test(exp.status),
    "the message says where; no Download button", exp.status);
  check((await tree()).join().includes("group:Exports,export:bracket.step,export:bracket/bracket.stl"), "listed under Exports", await tree());
});

step("New project: a docked dialog; a folder with a pyproject.toml, params.py and designs/design.py; a new design goes into it", async () => {
  await page.click("#new-menu");
  await menuItem(".new-menu", "New project…");
  await page.waitForSelector("#project-panel:not([hidden]) #np-name", { timeout: 10_000 });
  await page.evaluate(() => document.getElementById("np-name").select());
  await page.keyboard.type("bad name");
  check(await page.$eval("#project-panel .primary", (b) => b.disabled) && /Letters, digits/.test(await page.$eval("#np-name-msg", (m) => m.textContent)), "a name with a space is refused in the dialog");
  await page.evaluate(() => document.getElementById("np-name").select());
  await page.keyboard.type("fermenter");
  check(/fermenter\/[\s\S]*pyproject\.toml[\s\S]*params\.py[\s\S]*designs\/[\s\S]*design\.py/.test(await page.$eval("#np-preview", (p) => p.textContent)), "the dialog lists what it will write");
  await builds("fermenter/designs/design.py", () => page.click("#project-panel .primary"));
  const files = await page.evaluate(() => window.caad.state.files.map((f) => f.path));
  check(files.includes("fermenter/pyproject.toml") && files.includes("fermenter/designs/design.py"), "New project wrote fermenter/pyproject.toml and fermenter/designs/design.py", files);
  check((await page.evaluate(() => window.caad.state.workspace.read("fermenter/pyproject.toml"))).includes('[tool.caad]\nformat = 1'), "its project file has [tool.caad]");
  check((await tree()).includes("project:fermenter"), "and the browser lists it");
  await page.click("#new-menu");
  await menuItem(".new-menu", "New design");
  await page.waitForSelector("#parts .edit input", { timeout: 10_000 });
  await page.evaluate(() => document.querySelector("#parts .edit input").select());
  await page.keyboard.type("2lid");
  check(/Python names/.test(await page.$eval("#parts .hint", (h) => h.textContent)), "a name starting with a digit is refused, saying why");
  await builds("fermenter/designs/lid.py", () => typeName("lid"));
  check((await tree()).join().includes("project:fermenter,group:Designs,design:design.py,design active:lid.py,group:Shared code"), "the new design goes into the open project's designs/; no part until a feature makes a solid", await tree());
});

step("the top bar's project and design: a menu of the designs, the open project's first; a click switches", async () => {
  await page.click("#crumb");
  await page.waitForSelector(".menu.parts-menu", { timeout: 5000 });
  const rows = await page.$$eval(".menu.parts-menu .h, .menu.parts-menu button.it", (l) => l.map((x) => x.classList.contains("h") ? `[${x.textContent}]` : x.querySelector(".l").textContent + (x.querySelector(".meta") ? `(${x.querySelector(".meta").textContent})` : "")));
  check(rows.join() === "[fermenter],design,lid(open),[caad-examples],bracket,plate,pump_body,snap_box,All files", "the open project's designs first, the open one marked, then the other project's, then All files", rows);
  await builds("caad-examples/designs/plate.py", () => page.evaluate(() => [...document.querySelectorAll(".menu.parts-menu button.it")].find((b) => b.querySelector(".l").textContent === "plate").click()));
  check(/plate\.py/.test(await page.$eval("#crumb", (c) => c.textContent)), "a click opens that design", await page.$eval("#crumb", (c) => c.textContent));
  await page.click("#crumb");
  await page.waitForSelector(".menu.parts-menu", { timeout: 5000 });
  await builds("fermenter/designs/lid.py", () => page.evaluate(() => [...document.querySelectorAll(".menu.parts-menu button.it")].find((b) => b.querySelector(".l").textContent === "lid").click()));
});

step("rename a design in the tree (F2): the file and the imports of it follow; Undo renames it back", async () => {
  await page.evaluate(() => window.caad.state.workspace.write("fermenter/designs/check.py", "from build123d import *\nfrom designs.lid import lid\n\nwith BuildPart() as check:\n    add(lid.part)\n"));
  await page.evaluate(() => window.caad.refresh());
  await page.focus('#parts li[data-path="fermenter/designs/lid.py"]');
  await page.keyboard.press("F2");
  await builds("fermenter/designs/cap.py", () => typeName("cap"));
  const after = await page.evaluate(() => window.caad.state.workspace.read("fermenter/designs/check.py"));
  check(!(await exists("fermenter/designs/lid.py")) && (await exists("fermenter/designs/cap.py")) && after.includes("from designs.cap import lid"),
    "lid.py is cap.py now, and the import of it follows", after);
  check(/Renamed to cap\.py · 1 import updated/.test(await app.message()), "the message says so", await app.message());
  await page.evaluate(() => [...document.querySelectorAll("#messages button")].find((b) => b.textContent === "Undo").click());
  // Undo moves the open file back, redraws the tree twice and rebuilds: wait for all of it, or the next step's
  // click can hit a tree row that is about to be replaced ("Node is detached from document", seen in CI on #13).
  await page.waitForFunction(() => window.caad.state.path === "fermenter/designs/lid.py" && /Renamed back to lid\.py/.test(window.caad.lastMessage()), { timeout: 10_000 });
  await app.built();
  check(await exists("fermenter/designs/lid.py") && (await page.evaluate(() => window.caad.state.workspace.read("fermenter/designs/check.py"))).includes("from designs.lid import lid"),
    "Undo: lid.py again, and its import");
});

step("duplicate and delete: at once, with Undo; a whole project too", async () => {
  await page.click('#parts li[data-path="fermenter/designs/design.py"]', { button: "right" });
  await menuItem("", "Duplicate");
  await typeName("design_copy");
  await page.waitForFunction(() => window.caad.state.files.some((f) => f.path === "fermenter/designs/design_copy.py"), { timeout: 10_000 });
  check((await page.evaluate(() => window.caad.state.workspace.read("fermenter/designs/design_copy.py"))) === (await page.evaluate(() => window.caad.state.workspace.read("fermenter/designs/design.py"))), "a copy, named in the tree");
  await page.focus('#parts li[data-path="fermenter/designs/design_copy.py"]');
  await page.keyboard.press("Delete");
  await page.waitForFunction(() => !window.caad.state.files.some((f) => f.path === "fermenter/designs/design_copy.py"), { timeout: 10_000 });
  check(/design_copy\.py deleted/.test(await app.message()), "deleted at once, the message offers Undo", await app.message());
  await page.evaluate(() => [...document.querySelectorAll("#messages button")].find((b) => b.textContent === "Undo").click());
  await page.waitForFunction(() => window.caad.state.files.some((f) => f.path === "fermenter/designs/design_copy.py"), { timeout: 10_000 });
  // A whole project: everything in it goes, and comes back.
  await page.evaluate(() => window.caad.state.workspace.write("scrap/pyproject.toml", "[tool.caad]\nformat = 1\n").then(() => window.caad.state.workspace.write("scrap/notes.md", "keep me")));
  await page.evaluate(() => window.caad.refresh());
  await page.evaluate(() => window.caad.files.remove("scrap"));
  await page.waitForFunction(() => !window.caad.state.index.projects.some((p) => p.root === "scrap"), { timeout: 10_000 });
  check(!(await exists("scrap/notes.md")) && /scrap \(2 files\) deleted/.test(await app.message()), "the project and every file in it are gone", await app.message());
  await page.evaluate(() => [...document.querySelectorAll("#messages button")].find((b) => b.textContent === "Undo").click());
  await page.waitForFunction(() => window.caad.state.index.projects.some((p) => p.root === "scrap"), { timeout: 10_000 });
  check((await page.evaluate(() => window.caad.state.workspace.read("scrap/notes.md"))) === "keep me", "Undo brings them all back");
  check(app.nativeDialogs.length === 0, "no native popups", app.nativeDialogs);
});

step("a build123d file in no project: listed under its folder; Make a project", async () => {
  await builds("loose/widget.py", () => page.evaluate(() => window.caad.applyCode("loose/widget.py", "from build123d import *\n\nwith BuildPart() as widget:\n    Box(5, 5, 5)\n")));
  check((await tree()).join().includes("project loose:loose/,design active:widget.py,part-row:widget") && /Make loose a project/.test(await page.$eval("#parts [data-make]", (b) => b.textContent)),
    "a loose part is listed under its folder, with Make a project", await tree());
  await page.click("#parts [data-make]");
  await page.waitForFunction(() => window.caad.state.index.projects.some((p) => p.root === "loose"), { timeout: 10_000 });
  check((await tree()).includes("project:loose") && (await page.evaluate(() => window.caad.state.files.some((f) => f.path === "loose/pyproject.toml"))), "Make a project added loose/pyproject.toml: it's a project now");
  await app.shot("project-2-projects.png");
});

step("the agent's list_parts shows where designs go, and each design's parts", async () => {
  const listing = await page.evaluate(() => window.caad.agents.handlers?.list_parts?.() ?? null);
  check(listing !== null, "list_parts is a page tool");
  check(listing.content[0].text.includes("Project fermenter/: designs go in fermenter/designs/"), "it names each project's designs folder", listing.content[0].text);
  check(listing.content[0].text.includes("caad-examples/designs/snap_box.py  (parts: box, lid)"), "and each design's parts", listing.content[0].text);
});

step("a folder with Windows line endings: CAAD works with \\n, the file keeps its \\r\\n", async () => {
  const crlf = "from build123d import *\r\n\r\nwith BuildPart() as box:\r\n    Box(10, 10, 10)\r\n    fillet(box.edges(), radius=1)\r\n";
  await page.evaluate(async (text) => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("crlf", { create: true });
    const w = await (await dir.getFileHandle("box.py", { create: true })).createWritable();
    await w.write(text);
    await w.close();
    window.showDirectoryPicker = async () => dir; // the folder the user would pick
  }, crlf);
  await page.click("#workspace");
  await page.waitForSelector(".switcher", { timeout: 10_000 }); // after the recent folders are read
  check(/Examples[\s\S]*Open folder/.test(await page.$eval(".switcher", (m) => m.textContent)), "the workspace switcher offers the examples and Open folder");
  await builds("box.py", () => page.click(".switcher [data-pick]"));
  check((await page.evaluate(() => window.caad.editor.text)) === crlf.replace(/\r\n/g, "\n"), "the code panel has the text with \\n");
  // The agent's edit_part with text over two lines: found only if the file's \r\n became \n.
  const r = await page.evaluate(() => window.caad.agents.handlers.edit_part({ path: "box.py",
    old_text: "    Box(10, 10, 10)\n    fillet(box.edges(), radius=1)", new_text: "    Box(10, 10, 20)\n    fillet(box.edges(), radius=1)" }));
  check(r.content[0].text.includes("built OK"), "edit_part across lines works", r.content[0].text);
  const disk = await page.evaluate(async () => (await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle("crlf")).getFileHandle("box.py")).getFile()).text());
  check(disk === crlf.replace("Box(10, 10, 10)", "Box(10, 10, 20)"), "written back with \\r\\n only", JSON.stringify(disk));
});
