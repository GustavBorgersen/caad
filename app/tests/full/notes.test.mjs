// Notes for the agent in the page (docs/12, steps 1 and 2): the Note tool (C) pins a note where you click, the context
// menu's Note here… and Note on selection…, the card (text, Resolve, Delete with Undo), hovering a pin marks its
// geometry, and notes survive a reload with their numbers never reused. The agent's side is in agent.test.mjs.
import { after } from "node:test";
import { check } from "../common.mjs";
import { openApp, steps } from "../ui/env.mjs";

const app = await openApp("notes");
after(() => app.close());
const { page } = app;
const step = steps(app);

const canvasAt = async (fx, fy) => { const b = await (await page.$("#view canvas")).boundingBox(); return [b.x + b.width * fx, b.y + b.height * fy]; };
const notes = () => page.evaluate(() => window.caad.notes.all.map((n) => ({ n: n.n, text: n.text, status: n.status, author: n.author, part: n.part, point: n.point, anchors: n.anchors })));
const toolOn = () => page.evaluate(() => window.caad.notes.toolActive);
const menuLabels = () => page.$$eval(".menu button.it .l", (b) => b.map((x) => x.textContent));
const clickMenu = async (label) => {
  await page.waitForSelector(".menu button.it", { timeout: 10_000 });
  await page.evaluate((l) => [...document.querySelectorAll(".menu button.it")].find((b) => b.querySelector(".l").textContent === l).click(), label);
};
const writeCard = async (words) => {
  await page.waitForSelector(".note-card textarea.text", { timeout: 10_000 });
  await page.keyboard.type(words);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => !document.querySelector(".note-card"), { timeout: 5000 });
};
/** Click a note's pin; its card opens (checked by the number it shows). */
const openCard = async (n) => {
  await page.mouse.click(...(await badge(n)));
  await page.waitForFunction((x) => document.querySelector(".note-card .hd .badge")?.textContent === String(x), { timeout: 5000 }, n);
};
const badge = async (n) => {
  const b = await (await page.$(`.note-pin[data-n="${n}"] .badge`)).boundingBox();
  return [b.x + b.width / 2, b.y + b.height / 2];
};

step("C starts the Note tool; a click on the part pins a note there and opens its card", async () => {
  await page.mouse.click(...(await canvasAt(0.95, 0.95))); // focus the page, not a field
  await page.keyboard.press("c");
  check(await toolOn(), "C turns the Note tool on");
  check(await page.evaluate(() => window.caad.commands.command("note").active()), "the toolbar shows it on");
  const [x, y] = await canvasAt(0.33, 0.72); // the base plate, clear of the hole
  await page.mouse.click(x, y);
  await writeCard("check this plate: 6 mm"); // a "c" typed in the card doesn't stop the tool
  const [n1] = await notes();
  check(n1?.n === 1 && n1.text === "check this plate: 6 mm" && n1.author === "user" && n1.status === "open", "note 1 with its text", n1);
  check(n1.part === "bracket" && n1.point?.length === 3 && n1.anchors.length === 1 && n1.anchors[0].kind === "face" && /^bracket\.faces\(\)/.test(n1.anchors[0].selector), "on the bracket's face, with a verified selector", n1);
  check(await page.$eval('.note-pin[data-n="1"]', (p) => !p.hidden && /translate/.test(p.style.transform)), "its pin is shown");
  check(await page.evaluate(() => window.caad.viewer.selection.length === 0), "the tool places pins, it doesn't select");
  check(await toolOn(), "the tool stays on for the next note");
  await page.keyboard.press("Escape");
  check(!(await toolOn()), "Esc stops the tool");
  await app.shot("notes-pin.png");
});

step("hovering a pin marks its face; a click opens the card with the note", async () => {
  await page.mouse.move(...(await badge(1)));
  await page.waitForFunction(() => window.caad.viewer.noted.length === 1, { timeout: 10_000 });
  check(true, "the note's face is marked while its pin is hovered");
  await openCard(1);
  await app.shot("notes-card.png");
  check(await page.$eval(".note-card textarea.text", (t) => t.value) === "check this plate: 6 mm", "the card shows the note's text");
  check(/bracket · face/.test(await page.$eval(".note-card .what", (e) => e.textContent)), "and what it is on");
  await page.keyboard.press("Escape");
  await page.mouse.move(...(await canvasAt(0.95, 0.95)));
  await page.waitForFunction(() => !document.querySelector(".note-card") && window.caad.viewer.noted.length === 0, { timeout: 5000 });
});

step("right-click: Note here… pins at the point right-clicked; Note on selection… with several selected", async () => {
  const [x, y] = await canvasAt(0.62, 0.35);
  await page.mouse.click(x, y, { button: "right" });
  check((await menuLabels()).includes("Note here…"), "the face's menu offers Note here…", await menuLabels());
  await clickMenu("Note here…");
  await writeCard("here");
  let ns = await notes();
  check(ns.length === 2 && ns[1].n === 2 && ns[1].text === "here" && ns[1].anchors.length === 1, "note 2", ns[1]);
  check(ns[1].point.some((v, i) => Math.abs(v - ns[0].point[i]) > 1), "at another point than note 1", ns.map((n) => n.point));

  await page.mouse.click(...(await canvasAt(0.33, 0.72)));
  await page.keyboard.down("Shift");
  await page.mouse.click(x, y);
  await page.keyboard.up("Shift");
  await page.waitForFunction(() => window.caad.viewer.selection.length === 2 && window.caad.state.selection.flatMap((i) => i.items).length === 2, { timeout: 10_000 });
  await page.mouse.click(x, y, { button: "right" });
  check((await menuLabels()).includes("Note on selection…"), "with two selected: Note on selection…", await menuLabels());
  await clickMenu("Note on selection…");
  await writeCard("both of these");
  ns = await notes();
  const n3 = ns[2];
  const items = n3?.anchors.reduce((k, a) => k + a.count, 0);
  check(n3?.n === 3 && items === 2, "note 3 holds both faces", n3);
  check(/bracket · 2 faces|bracket · face, edge|bracket · 2 edges/.test(await page.evaluate(() => { const n = window.caad.notes.get(3); return `${n.part} · ${n.anchors.map((a) => (a.count > 1 ? `${a.count} ${a.kind}s` : a.kind)).join(", ")}`; })), "described by what it holds");
  await page.keyboard.press("Escape"); // the selection
});

step("the card: Resolve, Reopen, Delete with Undo", async () => {
  await openCard(2);
  await page.click(".note-card .resolve");
  check((await notes())[1].status === "resolved", "Resolve resolves it", await notes());
  check(await page.$eval('.note-pin[data-n="2"]', (p) => p.classList.contains("resolved")), "its pin shows it");
  await openCard(2);
  check(await page.$eval(".note-card .resolve", (b) => b.textContent) === "Reopen", "a resolved note's card offers Reopen");
  await page.click(".note-card .resolve");
  check((await notes())[1].status === "open", "Reopen opens it again");

  await openCard(3);
  await page.click(".note-card .delete");
  check((await notes()).map((n) => n.n).join() === "1,2", "Delete removes it at once");
  check(/Deleted note 3/.test(await app.message()), "the message says so, with Undo", await app.message());
  await page.click("#messages .message button");
  check((await notes()).map((n) => n.n).join() === "1,2,3", "Undo brings it back");
});

step("notes survive a reload; a deleted note's number isn't used again", async () => {
  await page.evaluate(() => window.caad.notes.remove(3));
  await page.waitForFunction(() => window.caad.notes.all.length === 2, { timeout: 5000 });
  await page.reload();
  await app.built();
  await page.waitForFunction(() => window.caad.notes.all.length === 2, { timeout: 10_000 });
  check((await notes()).map((n) => `${n.n}:${n.text}`).join() === "1:check this plate: 6 mm,2:here", "both notes are back", await notes());
  await page.waitForSelector('.note-pin[data-n="2"]', { timeout: 5000 });
  await page.keyboard.press("c");
  await page.mouse.click(...(await canvasAt(0.33, 0.72)));
  await writeCard("another");
  await page.keyboard.press("Escape");
  check((await notes()).at(-1).n === 4, "the next note is 4, not 3", await notes());
  await app.shot("notes-after-reload.png");
});

/** The view has its size after the dock changed (the canvas follows it on the next frame). */
const viewSettled = () => page.waitForFunction(() => Math.abs(window.caad.viewer.canvas.clientWidth - document.getElementById("view").clientWidth) < 2, { timeout: 5000 });

// --- The list and the chip (#103) ------------------------------------------------------------------------------

const rows = () => page.$$eval("#notes-panel .note-row", (r) => r.map((x) => x.dataset.n).join());

step("the Notes tab (under the code's) opens the list in the dock: rows, hover, a click turns to the note, Resolve, Clear resolved, hide", async () => {
  await page.waitForSelector("#notes-chip:not([hidden])", { timeout: 5000 });
  check(/Notes\s*3/.test(await page.$eval("#notes-chip", (c) => c.textContent)), "the tab counts the open notes", await page.$eval("#notes-chip", (c) => c.textContent));
  check(!(await page.evaluate(() => window.caad.commands.command("notes-list"))), "no toolbar button for it");
  await page.click("#notes-chip");
  await page.waitForSelector("#notes-panel:not([hidden]) .note-row", { timeout: 5000 });
  check(await page.evaluate(() => document.body.classList.contains("docked") && getComputedStyle(document.getElementById("code")).display === "none"), "the list takes the dock, as a dialog does");
  check(await page.$eval("#notes-chip", (c) => getComputedStyle(c).display === "none"), "its tab hides while it is open, as the code's does");
  check(await rows() === "1,2,4", "a row per note", await rows());
  check(/No agent connected/.test(await page.$eval("#notes-panel .agent-line", (e) => e.textContent)), "it says no agent is connected");
  await app.shot("notes-list.png");

  await page.hover('#notes-panel .note-row[data-n="1"] .text');
  await page.waitForFunction(() => window.caad.viewer.noted.length === 1, { timeout: 10_000 });
  check(true, "hovering a row marks its note's geometry");
  await page.click('#notes-panel .note-row[data-n="2"] .text');
  await page.waitForFunction(() => document.querySelector(".note-card .hd .badge")?.textContent === "2", { timeout: 5000 });
  check(true, "a click on a row opens the note in the view");
  await page.keyboard.press("Escape");

  await page.click('#notes-panel .note-row[data-n="2"] .resolve');
  check((await notes())[1].status === "resolved" && await rows() === "1,4,2", "Resolve in the row; resolved notes go last", await rows());
  check(/2 open/.test(await page.$eval("#notes-panel .panel-head", (c) => c.textContent)), "the list counts 2 open");
  await page.click("#notes-panel .clear");
  check((await notes()).map((n) => n.n).join() === "1,4", "Clear resolved deletes the resolved notes", await notes());
  check(/Deleted 1 resolved note/.test(await app.message()), "with Undo in the message", await app.message());
  await page.click("#messages .message button");
  check((await notes()).map((n) => n.n).join() === "1,2,4", "Undo brings them back");

  await page.click("#notes-panel .show input");
  check(await page.$eval('.note-pin[data-n="1"]', (p) => getComputedStyle(p).display === "none"), "Show in the view off hides the pins");
  check(await page.evaluate(() => window.caad.notes.all.length === 3), "the notes are still there (for the agent)");
  await page.mouse.click(...(await canvasAt(0.95, 0.95)));
  await page.keyboard.press("c");
  check(await toolOn() && await page.$eval('.note-pin[data-n="1"]', (p) => getComputedStyle(p).display === "none"), "the Note tool doesn't show them again");
  await page.keyboard.press("Escape");
  await page.click('#notes-panel .note-row[data-n="1"] .text');
  await page.waitForFunction(() => document.querySelector(".note-card .hd .badge")?.textContent === "1", { timeout: 5000 });
  check(await page.$eval('.note-pin[data-n="1"]', (p) => getComputedStyle(p).display !== "none") && await page.$eval('.note-pin[data-n="2"]', (p) => getComputedStyle(p).display === "none"),
    "a note opened from the list shows while its card is open, the others stay hidden");
  await page.keyboard.press("Escape");
  check(await page.$eval('.note-pin[data-n="1"]', (p) => getComputedStyle(p).display === "none"), "and hides again when it closes");
  check(await page.evaluate(() => !window.caad.notes.shown), "still hidden");
  await page.click("#notes-panel .show input");
  check(await page.$eval('.note-pin[data-n="1"]', (p) => getComputedStyle(p).display !== "none"), "and on shows them again");
  await page.click("#notes-panel .close");
  check(await page.evaluate(() => document.getElementById("notes-panel").hidden && !document.body.classList.contains("docked")), "the list closes; the code is back");
  check(await page.$eval("#notes-chip", (c) => getComputedStyle(c).display !== "none"), "and its tab");
  await viewSettled();
});

// --- The pen (#104) ------------------------------------------------------------------------------------------------

/** A point of the bracket (as drawn) on the page. */
const onPage = (p) => page.evaluate((q) => {
  const v = window.caad.notes.shownPoint({ point: q, part: "bracket" });
  const s = window.caad.viewer.toScreen(v), r = window.caad.viewer.canvas.getBoundingClientRect();
  return [r.left + s.x, r.top + s.y];
}, p);
const drag = async (pts) => {
  await page.mouse.move(...pts[0]);
  await page.mouse.down();
  for (const p of pts.slice(1)) await page.mouse.move(...p, { steps: 2 });
  await page.mouse.up();
};
const strokes = (n) => page.evaluate((x) => window.caad.notes.get(x)?.strokes?.length ?? 0, n);

step("the pen: a drag on the part draws a stroke on it; strokes in a row are one note, an arrow's tail can start off the part", async () => {
  await page.mouse.click(...(await canvasAt(0.95, 0.95)));
  await page.keyboard.press("f"); // the whole part in view (the list turned the view to a note)
  await page.waitForFunction(() => !window.caad.viewer.moving, { timeout: 5000 });
  await page.keyboard.press("c");
  check(await toolOn(), "the Note tool is on");
  const [a, b] = [await onPage([-20, -14, 8]), await onPage([10, -14, 8])]; // along the base plate, in front of the hole
  await drag(Array.from({ length: 12 }, (_, i) => [a[0] + ((b[0] - a[0]) * i) / 11, a[1] + ((b[1] - a[1]) * i) / 11]));
  await page.waitForFunction(() => window.caad.notes.all.some((n) => n.strokes?.length), { timeout: 2000 });
  check(await page.$('.note-card textarea.text') !== null, "the note and its card show at once");
  await page.waitForFunction(() => window.caad.notes.all.find((n) => n.strokes?.length)?.anchors.length, { timeout: 10_000 }); // the geometry under it comes after
  const n5 = await page.evaluate(() => window.caad.notes.all.find((n) => n.strokes?.length));
  check(n5.n === 5 && n5.part === "bracket" && n5.strokes[0].length >= 9 * 3, "note 5, a stroke of many points", { n: n5.n, points: n5.strokes[0].length / 3 });
  check(n5.strokes[0].every((v, i) => i % 3 !== 2 || Math.abs(v - 8) < 0.5), "lying on the plate's top (z = 8)", n5.strokes[0].filter((_, i) => i % 3 === 2));
  check(n5.anchors.some((x) => x.kind === "face"), "the face under it, as a selector", n5.anchors);
  check(n5.view && n5.view.position.length === 3, "and the view it was drawn in");
  check(await page.evaluate(() => window.caad.viewer.noteLines.children.length === 2), "the stroke is drawn on the model in the 3D view (a halo and the ink), which hides it behind the part");

  const tail = await canvasAt(0.5, 0.08); // off the part (above the wall): the arrow's tail, a second stroke of the same note
  await drag([tail, [(tail[0] + a[0]) / 2, (tail[1] + a[1]) / 2], a]);
  await page.waitForFunction(() => window.caad.notes.get(5)?.strokes?.length === 2, { timeout: 10_000 });
  check(await page.evaluate(() => window.caad.notes.all.length) === 4, "the second stroke joins note 5, no new note");
  await writeCard("this edge: round it");
  check((await notes()).find((n) => n.n === 5).text === "this edge: round it", "the text goes on the note");
  await app.shot("notes-pen.png");

  // Ended (Enter): the next stroke starts a new note. A closed stroke round the hole takes what's inside it.
  const c = await onPage([0, -6, 8]), e = await onPage([5, -6, 8]), f = await onPage([0, -1, 8]);
  const r = 1.7 * Math.max(Math.hypot(e[0] - c[0], e[1] - c[1]), Math.hypot(f[0] - c[0], f[1] - c[1]));
  await drag(Array.from({ length: 25 }, (_, i) => [c[0] + r * Math.cos((i / 24) * 2 * Math.PI), c[1] + 0.8 * r * Math.sin((i / 24) * 2 * Math.PI)]));
  await page.waitForFunction(() => window.caad.notes.get(6)?.strokes?.length === 1 && window.caad.notes.get(6).anchors.length, { timeout: 10_000 });
  const inside = await page.evaluate(async () => {
    const n = window.caad.notes.get(6), out = [];
    for (const a of n.anchors) for (const i of (await window.caad.kernel.resolve(a.kind, a.selector)).value) out.push(a.kind === "face" ? window.caad.viewer.data.face_types[i] : "edge");
    return out;
  });
  check(inside.includes("CYLINDER") && inside.includes("edge"), "a circle round the hole takes the hole's wall and edges", inside);
  await writeCard("the hole");

  // Drawing more on a note: its card open with the tool on, a drag adds a stroke; the eraser takes the last away.
  await openCard(5);
  const [p, q] = [await onPage([-24, 0, 8]), await onPage([-24, 10, 8])];
  await drag(Array.from({ length: 8 }, (_, i) => [p[0] + ((q[0] - p[0]) * i) / 7, p[1] + ((q[1] - p[1]) * i) / 7]));
  await page.waitForFunction(() => window.caad.notes.get(5)?.strokes?.length === 3, { timeout: 5000 });
  check(await page.evaluate(() => window.caad.notes.all.length) === 5, "a stroke on an open note's card joins that note", await page.evaluate(() => window.caad.notes.all.map((n) => n.n)));
  check(await page.$eval(".note-card .hd .badge", (b) => b.textContent) === "5", "its card stays open");
  await page.click(".note-card .erase");
  check(await strokes(5) === 2, "the eraser takes the last stroke away");
  check(/Erased a stroke of note 5/.test(await app.message()), "with Undo", await app.message());
  await page.click("#messages .message button");
  check(await strokes(5) === 3, "Undo brings it back");
  await openCard(5);
  await page.click(".note-card .erase");
  check(await strokes(5) === 2, "erased again");
  await page.keyboard.press("Escape"); // the card
  await page.keyboard.press("Escape");
  check(!(await toolOn()), "Esc stops the tool");
});

step("the context menu's Draw… starts the pen, on the part and on the empty view", async () => {
  await page.mouse.click(...(await canvasAt(0.62, 0.35)), { button: "right" });
  check((await menuLabels()).includes("Draw…"), "the face's menu offers Draw…", await menuLabels());
  await clickMenu("Draw…");
  check(await toolOn(), "it starts the Note tool");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape"); // the selection
  await page.mouse.click(...(await canvasAt(0.95, 0.95)), { button: "right" });
  check((await menuLabels()).includes("Draw…"), "the empty view's menu too", await menuLabels());
  await page.keyboard.press("Escape");
});

// --- After edits (#103) ---------------------------------------------------------------------------------------------

step("after an edit: notes follow geometry that moved; a note whose geometry is gone is on the nearest and marked changed", async () => {
  const before = await page.evaluate(() => window.caad.notes.all.map((n) => ({ n: n.n, point: n.point, changed: !!n.changed })));
  const hole = (await page.evaluate(() => window.caad.notes.get(6).anchors.map((a) => a.selector)));
  const src = await page.evaluate(() => window.caad.editor.text);
  const edited = src.replace("thickness = 8", "thickness = 10").replace(/\n\s*with Locations\(\(0, -6, thickness\)\):\n\s*Hole\(hole_d \/ 2\)\n/, "\n");
  check(edited !== src && !/Hole\(/.test(edited), "the edit: a thicker plate, no hole");
  await page.evaluate((code) => window.caad.applyCode(window.caad.state.path, code), edited);
  await page.waitForFunction(() => window.caad.notes.get(6)?.changed, { timeout: 30_000 });
  const after = await page.evaluate(() => window.caad.notes.all.map((n) => ({ n: n.n, point: n.point, changed: !!n.changed, was: n.was?.map((a) => a.selector) })));
  const n1 = [before, after].map((l) => l.find((x) => x.n === 1));
  check(!n1[1].changed, "note 1's face only moved: it isn't marked changed", n1);
  check(Math.abs(n1[0].point[2] - 8) > 0.5 || Math.abs(n1[1].point[2] - 10) < 0.01, "its pin follows the plate's top to z = 10", n1);
  check(!after.find((x) => x.n === 5).changed, "nor is note 5: the faces and edges its strokes pass over only moved", after.find((x) => x.n === 5));
  const n6 = after.find((x) => x.n === 6);
  check(n6.changed && n6.was?.join() === hole.join(), "note 6 (the hole) is marked changed, keeping what it pointed at", n6);
  check(await page.$eval('.note-pin[data-n="6"]', (p) => p.classList.contains("changed")), "its pin is dashed");
  await page.click("#notes-chip");
  await page.waitForSelector('#notes-panel .note-row[data-n="6"] .changed', { timeout: 5000 });
  check(/changed/.test(await page.$eval('#notes-panel .note-row[data-n="6"] .changed', (e) => e.textContent)), "the list says what changed");
  await app.shot("notes-changed.png");
  await page.click("#notes-panel .close");
  await viewSettled();
  check(await page.evaluate(() => window.caad.notes.all.map((n) => n.n).join()) === "1,2,4,5,6", "no note was deleted");
});
