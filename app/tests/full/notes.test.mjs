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
