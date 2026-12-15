// The layout and workflow of docs/09 and docs/10 end to end: the start page, commands with keys and tooltips, the
// shortcut sheet, context menus, standard views, parameters, undo and redo, deleting with Undo, the agent's marks,
// the preview colour, the code pane's toggle; and never a native popup.
import { after } from "node:test";
import { check } from "../common.mjs";
import { openApp, sleep, steps } from "../ui/env.mjs";

const app = await openApp("layout", { start: "page", code: false });
after(() => app.close());
const { page } = app;
const step = steps(app);

const gen = () => page.evaluate(() => window.caad.state.result?.gen ?? 0);
const waitBuild = (g) => page.waitForFunction((x) => (window.caad.state.result?.gen ?? 0) > x && !window.caad.state.result.preview && !window.caad.kernel.buildInflight, { timeout: 60_000 }, g);
const volume = () => page.evaluate(() => window.caad.state.result?.summary?.volume ?? null);
const code = () => page.evaluate(() => window.caad.editor.text);
const menuLabels = () => page.$$eval(".menu button.it .l", (b) => b.map((x) => x.textContent));
const clickMenu = async (label) => { await page.waitForSelector(".menu button.it", { timeout: 10_000 }); return clickMenuNow(label); };
const clickMenuNow = (label) => page.evaluate((l) => [...document.querySelectorAll(".menu button.it")].find((b) => b.querySelector(".l").textContent === l).click(), label);
/** Right-click the empty view (its left edge) and choose a standard view. */
const clickMenuNowAfterRightClick = async (label) => { const [x, y] = await canvasAt(0.04, 0.5); await page.mouse.click(x, y, { button: "right" }); await clickMenu(label); };
const canvasAt = async (fx, fy) => { const b = await (await page.$("#view canvas")).boundingBox(); return [b.x + b.width * fx, b.y + b.height * fy]; };
/** Wait for a camera move to end. */
const still = () => page.waitForFunction(() => !window.caad.viewer.moving, { timeout: 15_000 });
const camDir = () => page.evaluate(() => { const v = window.caad.viewer; const c = v.camera.position.clone().sub(v.controls.target).normalize(); return [c.x, c.y, c.z].map((n) => +n.toFixed(2)); });

step("the first visit shows the start page; Explore the examples opens them", async () => {
  await page.waitForSelector("#start:not([hidden]) .choice", { timeout: 30_000 });
  const text = await page.$eval("#start", (s) => s.textContent);
  check(/Welcome to CAAD/.test(text) && /Open a folder/.test(text) && /Explore the examples/.test(text), "the start page offers a folder and the examples", text);
  check(await page.evaluate(() => getComputedStyle(document.getElementById("rail")).display === "none" && document.body.classList.contains("no-workspace")), "no rail while nothing is open");
  await page.click("#start [data-examples]");
  await app.built();
  check(await page.evaluate(() => document.getElementById("start").hidden && window.caad.state.path === "caad-examples/designs/bracket.py"), "the examples open on their first part");
  check(await page.evaluate(() => localStorage.getItem("caad.last")) === "examples", "and next time CAAD opens them directly");
});

step("commands: the toolbar names each command and its key; ? shows all keys; Esc closes it", async () => {
  const tip = await page.$eval('#commands [data-command="extrude"]', (b) => b.title);
  check(/^Extrude · E\n/.test(tip), "the tooltip names the command and its key", tip);
  await page.mouse.click(...(await canvasAt(0.95, 0.95))); // focus the page, not a field
  await page.keyboard.type("?");
  await page.waitForSelector(".sheet", { timeout: 5000 });
  const sheet = await page.$eval(".sheet", (s) => s.textContent);
  check(/Sketch\s*S/.test(sheet) && /Dimension\s*D/.test(sheet) && /Fit\s*F/.test(sheet) && /Undo\s*Ctrl\+Z/.test(sheet), "the sheet lists the keys by mode", sheet.slice(0, 300));
  await page.keyboard.press("Escape");
  check(!(await page.$(".sheet")), "Esc closes it");
});

step("right-click a flat face: the menu offers what fits it; Sketch on face starts a sketch there", async () => {
  const [x, y] = await canvasAt(0.42, 0.75);
  await page.mouse.move(x, y);
  await page.mouse.click(x, y, { button: "right" });
  await page.waitForSelector(".menu", { timeout: 5000 });
  const items = await menuLabels();
  check(items.join() === "Sketch on face,Extrude face,Plane from face,View normal to,Copy selector,Note here…,Draw…,Export STEP,Export STL,Rename,Colour…,Hide", "face commands, a note, then its part's", items);
  const headers = await page.$$eval(".menu .h", (hs) => hs.map((h) => h.textContent));
  check(headers.join() === "Face · plane,bracket · part", "the menu says what is under the mouse, and its part", headers);
  await page.waitForFunction(() => window.caad.state.selection.length === 1, { timeout: 10_000 });
  await clickMenu("Sketch on face");
  await page.waitForFunction(() => window.caad.sketcher.active, { timeout: 60_000 });
  check(await page.evaluate(() => window.caad.commands.currentMode() === "sketch" && !!document.querySelector('#commands [data-tool="line"]')), "sketch mode: the toolbar has the sketch tools");
  check(/Sketch/.test(await page.$eval("#sketch-panel", (p) => p.textContent)) && !(await page.$eval("#sketch-status", (s) => s.hidden)), "the sketch's panel is docked, its status in the view");
  await page.click("#sketch-panel .cancel");
  await page.waitForFunction(() => !window.caad.sketcher.active && window.caad.commands.currentMode() === "part", { timeout: 30_000 });
});

step("the context menu opens when the right button comes up, never after a right drag (a pan)", async () => {
  const [x, y] = await canvasAt(0.04, 0.5);
  await page.mouse.move(x, y);
  await page.mouse.down({ button: "right" });
  await sleep(300);
  check(!(await page.$(".menu")), "no menu while the button is down (Chrome on Linux sends contextmenu then)");
  await page.mouse.move(x + 40, y + 30, { steps: 5 });
  await page.mouse.up({ button: "right" });
  await sleep(300);
  check(!(await page.$(".menu")), "no menu after a right drag");
  await page.mouse.click(x, y, { button: "right" });
  await page.waitForSelector(".menu", { timeout: 5000 });
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector(".menu"), { timeout: 5000 });
});

step("right-click the empty view: standard views; the view cube turns with the camera", async () => {
  const [x, y] = await canvasAt(0.04, 0.5);
  await page.mouse.click(x, y, { button: "right" });
  await page.waitForSelector(".menu", { timeout: 5000 });
  check((await menuLabels()).join() === "Fit,Isometric,Front,Top,Right,Draw…,Keyboard shortcuts", "view commands, and Draw… (notes)", await menuLabels());
  await clickMenu("Top");
  await still(); // the camera moves for 250 ms (longer when the machine is busy): check where it ends, not on the way
  check((await camDir())[2] === 1, "Top: looking straight down", await camDir());
  await page.keyboard.press("f"); // fit keeps the direction
  await still();
  check((await camDir())[2] === 1, "F fits, from the same side", await camDir());
  // The view cube: a click on its middle (the Top face, seen from above) keeps looking down; its edge turns the view.
  const cube = await (await page.$("#viewcube canvas")).boundingBox();
  await page.mouse.click(cube.x + cube.width / 2, cube.y + cube.height * 0.74);
  await still();
  const d = await camDir();
  check(d[2] < 0.99 && d[2] > 0.3, "a click on the cube's front edge turns the view towards it", d);
});

step("a left drag tumbles the view (Onshape-like): about the point under the pointer, and over the top", async () => {
  await clickMenuNowAfterRightClick("Isometric");
  await still();
  // A point of the part under the pointer: the drag turns about it, so it stays under the pointer.
  const [x, y] = await canvasAt(0.45, 0.55);
  const hit = await page.evaluate(([cx, cy]) => { const v = window.caad.viewer; const h = v.raycast({ clientX: cx, clientY: cy }, [v.faces])[0]; return h && h.point.toArray(); }, [x, y]);
  check(!!hit, "the drag starts on the part");
  const onScreen = () => page.evaluate((p) => { const v = window.caad.viewer; const s = v.toScreen(new v.camera.position.constructor(...p)); const r = v.canvas.getBoundingClientRect(); return [r.left + s.x, r.top + s.y]; }, hit);
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(x + 12 * i, y + 30 * i);
  const [sx, sy] = await onScreen();
  check(Math.hypot(sx - x, sy - y) < 2, "the point the drag started on stays under the pointer: the pivot", { start: [x, y], now: [sx, sy] });
  const up = await page.evaluate(() => window.caad.viewer.camera.up.toArray());
  await page.mouse.up();
  check(up[2] < 0, "a long drag down rolls the view over the top (no fixed up, unlike a turntable)", up);
  check(await page.evaluate(() => window.caad.state.selection.length === 0), "a drag selects nothing");
});

step("parameters: a value in the panel changes that line of the code; Ctrl+Z and Ctrl+Y", async () => {
  await page.click("#tab-timeline");
  const v0 = await volume();
  const g = await gen();
  await page.click("#param-thickness", { count: 3 });
  await page.keyboard.type("12");
  await page.keyboard.press("Enter");
  await waitBuild(g);
  check((await code()).includes("thickness = 12") && (await volume()) > v0, "thickness = 12, a thicker part");
  check(/Undo: thickness = 12/.test(await page.$eval("#undo", (b) => b.title)), "Undo names the change", await page.$eval("#undo", (b) => b.title));
  await page.mouse.click(...(await canvasAt(0.95, 0.95)));
  let g2 = await gen();
  await page.keyboard.down("Control"); await page.keyboard.press("z"); await page.keyboard.up("Control");
  await waitBuild(g2);
  check((await code()).includes("thickness = 8") && Math.abs((await volume()) - v0) < 1e-6, "Ctrl+Z: back to 8");
  g2 = await gen();
  await page.keyboard.down("Control"); await page.keyboard.press("y"); await page.keyboard.up("Control");
  await waitBuild(g2);
  check((await code()).includes("thickness = 12"), "Ctrl+Y: 12 again");
  check(/Redid: thickness = 12/.test(await app.message()), "the message says what was redone", await app.message());
});

step("deleting a feature happens at once, with Undo in the message", async () => {
  const before = await code();
  const g = await gen();
  await (await page.$$("#timeline .feature .del")).at(-1).evaluate((b) => b.click());
  await waitBuild(g);
  check(!(await code()).includes("fillet(") && /deleted/.test(await app.message()), "the fillet is gone, the message offers Undo", await app.message());
  const g2 = await gen();
  await page.evaluate(() => [...document.querySelectorAll("#messages button")].find((b) => b.textContent === "Undo").click());
  await waitBuild(g2);
  check((await code()) === before, "Undo brings it back");
});

step("the agent's change is marked in the timeline until you change the file", async () => {
  const g = await gen();
  const r = await page.evaluate(() => window.caad.agents.handlers.edit_part({ path: "caad-examples/designs/bracket.py", old_text: "radius=5)", new_text: "radius=4)" }));
  check(r.content[0].text.includes("built OK"), "the agent's edit builds", r.content[0].text);
  await waitBuild(g).catch(() => {});
  const marked = await page.$$eval("#timeline .feature", (rows) => rows.filter((li) => li.querySelector(".mark-agent")).map((li) => li.querySelector(".label").textContent));
  check(marked.length === 1 && /Fillet/.test(marked[0]), "the fillet the agent changed has the violet mark", marked);
  check(/Agent edit/.test(await page.$eval("#undo", (b) => b.title)), "and its change is in the history", await page.$eval("#undo", (b) => b.title));
  const g2 = await gen();
  await page.click("#param-hole_d", { count: 3 });
  await page.keyboard.type("11");
  await page.keyboard.press("Enter");
  await waitBuild(g2);
  check((await page.$$("#timeline .mark-agent")).length === 0, "your own change clears the marks");
});

step("a feature's dialog colours only what its preview changes", async () => {
  await page.evaluate(() => { const f = window.caad.state.result.timeline.features.find((x) => x.kind === "fillet"); window.caad.editFeature(f); });
  await page.waitForSelector("#feature-panel:not([hidden]) .row", { timeout: 30_000 });
  await page.waitForFunction(() => window.caad.state.result?.preview, { timeout: 30_000 });
  await sleep(300);
  const [fresh, faces] = await page.evaluate(() => [window.caad.viewer.fresh.size, window.caad.state.result.mesh.faces.length]);
  check(fresh >= 1 && fresh <= 4 && faces > 10, "the fillet's faces in the preview colour, not the whole part", { fresh, faces });
  check(await page.evaluate(() => document.body.classList.contains("docked") && getComputedStyle(document.getElementById("feature-panel")).display !== "none"), "the dialog is docked");
  await page.keyboard.press("Escape");
  await page.waitForSelector("#feature-panel[hidden]", { timeout: 10_000 });
  check(await page.evaluate(() => window.caad.viewer.fresh.size === 0), "closed: no preview colour left");
});

step("the code pane is closed at first: a Code tab at the view's edge opens it, its chevron folds it; Ctrl+J toggles", async () => {
  const hidden = () => page.evaluate(() => document.body.classList.contains("code-hidden"));
  const tab = () => page.$eval("#toggle-code", (b) => getComputedStyle(b).display !== "none" && b.textContent.trim());
  check((await hidden()) && (await tab()) === "Code", "closed by default; the view's edge shows a Code tab", await tab());
  await page.click("#toggle-code");
  check(!(await hidden()) && (await tab()) === false, "the tab opens the code, and goes");
  await page.click("#close-code");
  check((await hidden()) && (await tab()) === "Code", "the pane's chevron folds it away again");
  await page.mouse.click(...(await canvasAt(0.95, 0.95)));
  await page.keyboard.down("Control"); await page.keyboard.press("j"); await page.keyboard.up("Control");
  check(await page.evaluate(() => !document.body.classList.contains("code-hidden") && getComputedStyle(document.getElementById("code")).display !== "none"), "Ctrl+J shows it");
  await app.shot("layout-1.png");
});

step("a second press closes a menu its button opened; the code's line count follows typing; the only project folds", async () => {
  for (const [button, menu] of [["#settings", ".settings-menu"], ["#crumb", ".parts-menu"]]) {
    await page.click(button);
    await page.waitForSelector(menu, { timeout: 5000 });
    await page.click(button);
    await sleep(200);
    check((await page.$$(menu)).length === 0, `${button}: pressed again, its menu closes (and doesn't reopen)`);
    await page.click(button);
    await page.waitForSelector(menu, { timeout: 5000 });
    await page.keyboard.press("Escape");
    // Opened and closed at once (before its click-outside listener would start): the next press still opens it.
    await page.evaluate((b) => { document.querySelector(b).click(); document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); }, button);
    await page.click(button);
    const opened = await page.waitForSelector(menu, { timeout: 3000 }).then(() => true, () => false);
    check(opened, `${button}: a menu closed at once leaves nothing behind that eats the next press`);
    await page.keyboard.press("Escape");
  }
  const lines = () => page.$eval("#code-lines", (e) => e.textContent);
  const n = await page.evaluate(() => window.caad.editor.view.state.doc.lines);
  check((await lines()) === `${n} lines`, "the count shows the code's lines", await lines());
  const g = await gen();
  await page.evaluate(() => { const v = window.caad.editor.view; v.dispatch({ changes: { from: v.state.doc.length, insert: "\n# one more\n" } }); });
  check((await lines()) === `${n + 2} lines`, "typing two lines: the count follows at once", await lines());
  await waitBuild(g);
  const g2 = await gen();
  await page.evaluate(() => window.caad.undo());
  await waitBuild(g2);
  check((await lines()) === `${n} lines`, "and after Undo replaces the text", await lines());
  await page.click("#tab-files");
  const parts = () => page.$$eval("#parts li.file", (l) => l.length);
  const shown = await parts();
  await page.click("#parts li.project");
  check(shown > 0 && (await parts()) === 0, "a click on the project folds it, though it is the only one and holds the open part", { shown, after: await parts() });
  await page.click("#parts li.project");
  check((await parts()) === shown, "and a second click opens it again");
  await page.click("#tab-timeline");
});

step("code and timeline: F2 renames a feature and its uses; the cursor in the code marks its row; Delete on a row", async () => {
  const row = (i) => `#timeline li.feature[data-index="${i}"]`;
  const startRename = async () => {
    await page.focus(row(0)); // the base sketch (a focused row, not a click: a click rolls back)
    await page.keyboard.press("F2");
    await page.waitForSelector(`${row(0)}.editing .edit input`, { timeout: 5000 });
    await page.$eval(`${row(0)} .edit input`, (i) => i.select());
  };
  await startRename();
  await page.keyboard.type("wall");
  check(await page.$eval(`${row(0)} + .hint`, (h) => h.classList.contains("bad") && /another feature/.test(h.textContent)), "another feature's name is refused while typing");
  const g0 = await gen();
  await page.evaluate(() => { window.caad.rebuild(); });
  await waitBuild(g0);
  check(await page.$eval(`${row(0)} .edit input`, (i) => i === document.activeElement && i.value === "wall"), "a build coming in while the name is typed keeps the field and what was typed");
  await page.keyboard.press("Escape");
  check((await page.$$(`${row(0)}.editing`)).length === 0 && (await code()).includes("as base:"), "Esc cancels: nothing changes");
  const before = await code();
  let g = await gen();
  await startRename();
  await page.keyboard.type("plate");
  await page.keyboard.press("Enter");
  await waitBuild(g);
  check((await code()).includes("with BuildSketch() as plate:") && !(await code()).includes("as base:"), "renamed in the code", (await code()).split("\n").find((l) => l.includes("BuildSketch()")));
  check((await page.$eval(`${row(0)} .n`, (n) => n.textContent)) === "plate" && /Renamed base to plate/.test(await app.message()), "the timeline shows the new name; the message offers Undo", await app.message());
  check(await page.evaluate((r) => document.activeElement === document.querySelector(r), row(0)), "the row keeps the keyboard focus through the rebuild");
  g = await gen();
  await page.evaluate(() => [...document.querySelectorAll("#messages button")].find((b) => b.textContent === "Undo").click());
  await waitBuild(g);
  check((await code()) === before, "Undo renames it back");

  // The cursor in the code marks its feature's row; leaving the code clears the mark.
  const fillet = await page.evaluate(() => window.caad.state.result.timeline.features.find((f) => f.kind === "fillet"));
  const cursorTo = (line) => page.evaluate((l) => { const v = window.caad.editor.view; v.focus(); v.dispatch({ selection: { anchor: v.state.doc.line(l).from } }); }, line);
  await cursorTo(fillet.line);
  check(JSON.stringify(await page.$$eval("#timeline li.at-cursor", (l) => l.map((x) => x.dataset.index))) === JSON.stringify([String(fillet.index)]), "the cursor on the fillet's line marks the fillet's row");
  await cursorTo(1);
  check((await page.$$("#timeline li.at-cursor")).length === 0, "on a line that isn't a feature (the docstring): no row");
  await cursorTo(fillet.line);
  await page.focus(row(fillet.index));
  const cleared = await page.waitForFunction(() => !document.querySelector("#timeline li.at-cursor"), { timeout: 5000 }).then(() => true, () => false); // CodeMirror reports the blur a moment later
  check(cleared, "leaving the code clears the mark");

  // Delete on a focused row deletes its feature, like the row's bin.
  g = await gen();
  await page.keyboard.press("Delete");
  await waitBuild(g);
  check(!(await code()).includes("fillet(") && /deleted/.test(await app.message()), "Delete on the fillet's row deletes it", await app.message());
  g = await gen();
  await page.evaluate(() => [...document.querySelectorAll("#messages button")].find((b) => b.textContent === "Undo").click());
  await waitBuild(g);
  check((await code()) === before, "and Undo brings it back");
});

step("in Brave without its File System Access flag, the start page says how to turn it on", async () => {
  const brave = await app.browser.newPage(); // as Brave is by default: navigator.brave, and no showDirectoryPicker
  await brave.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, "brave", { value: { isBrave: async () => true } });
    delete window.showDirectoryPicker;
    try { localStorage.removeItem("caad.last"); } catch { /* a fresh visit */ }
  });
  await brave.goto(app.url);
  await brave.waitForSelector("#start:not([hidden]) [data-pick]", { timeout: 30_000 });
  const pick = await brave.$eval("[data-pick]", (b) => ({ disabled: b.disabled, text: b.textContent }));
  check(pick.disabled && /brave:\/\/flags\/#file-system-access-api/.test(pick.text), "Open a folder is off and says where Brave turns it on", pick.text);
  await brave.close();
});

step("undo: the code's own undo never reaches another file; undoing a deletion rolls back to where it was", async () => {
  const read = (p) => page.evaluate((x) => window.caad.state.workspace.read(x), p);
  const ctrl = async (k) => { await page.keyboard.down("Control"); await page.keyboard.press(k); await page.keyboard.up("Control"); };
  let g = await gen();
  await page.evaluate(() => window.caad.openPart("caad-examples/designs/plate.py"));
  await waitBuild(g);
  const plate = await read("caad-examples/designs/plate.py");
  await page.evaluate(() => window.caad.editor.view.focus());
  await ctrl("z"); // in the code: there is nothing typed to undo here
  await sleep(1500); // a save after typing would come by now
  check((await code()) === plate && (await read("caad-examples/designs/plate.py")) === plate,
    "Ctrl+Z in the code after opening another part leaves it alone (it brought back the previous part's text and saved it here)");
  g = await gen();
  await page.evaluate(() => window.caad.openPart("caad-examples/designs/bracket.py"));
  await waitBuild(g);
  // Rolled back to the hole (feature 5); delete feature 2: the rollback follows; Undo puts both back.
  g = await gen();
  await page.evaluate(() => { window.caad.state.upto = 4; window.caad.rebuild(); });
  await waitBuild(g);
  const before = await code();
  g = await gen();
  await page.evaluate(() => [...document.querySelectorAll("#timeline .feature .del")][1].click());
  await waitBuild(g);
  check(await page.evaluate(() => window.caad.state.upto === 3), "deleting an earlier feature moves the rollback with it");
  g = await gen();
  await page.click("#view canvas", { offset: { x: 5, y: 5 } }); // the keys go to the page, not the code
  await ctrl("z");
  await waitBuild(g);
  check((await code()) === before && (await page.evaluate(() => window.caad.state.upto)) === 4, "Undo: the feature is back, rolled back to the hole again", await page.evaluate(() => window.caad.state.upto));
  g = await gen();
  await page.evaluate(() => { window.caad.state.upto = null; window.caad.rebuild(); });
  await waitBuild(g);
});

step("no native popups anywhere", () => {
  check(app.nativeDialogs.length === 0, "no alert, confirm or prompt", app.nativeDialogs);
});
