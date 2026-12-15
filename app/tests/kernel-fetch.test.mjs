// Downloading the kernel's wheels (scripts/kernel-fetch.mjs): a network blip or a busy server is tried again, a
// missing file or wrong bytes are not (#42). A fake network; no waiting.
import { createHash } from "node:crypto";
import { test } from "node:test";
import { download } from "../scripts/kernel-fetch.mjs";
import { check } from "./common.mjs";

const bytes = Buffer.from("wheel");
const hash = createHash("sha256").update(bytes).digest("hex");
/** A fetch that gives these answers in turn: an HTTP status, or an Error (a network failure). */
const network = (...answers) => {
  const calls = [];
  const get = async (url) => {
    calls.push(url);
    const a = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (a instanceof Error) throw a;
    return { ok: a === 200, status: a, arrayBuffer: async () => bytes };
  };
  return { get, calls };
};
const waits = [];
const opts = (n) => ({ name: "x.whl", hash, get: n.get, wait: async (ms) => { waits.push(ms); } });
const blip = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });

test("a network error or a busy server: tried again, with a growing pause", async () => {
  waits.length = 0;
  let n = network(blip(), 503, 200);
  check((await download("u", opts(n))).equals(bytes) && n.calls.length === 3, "the third attempt gets it", n.calls.length);
  check(waits.join() === "1000,3000", "after 1 s, then 3 s", waits);
  n = network(429, 200);
  check((await download("u", opts(n))).equals(bytes), "429 (too many requests) too");
});

test("gives up after three attempts, saying which wheel and why", async () => {
  const n = network(blip());
  const e = await download("u", opts(n)).then(() => null, (x) => x);
  check(e?.message === "kernel: x.whl: UND_ERR_CONNECT_TIMEOUT after 3 attempts" && n.calls.length === 3, "the wheel, the cause, the attempts", e?.message);
});

test("a missing file or wrong bytes: no second attempt", async () => {
  let n = network(404);
  let e = await download("u", opts(n)).then(() => null, (x) => x);
  check(e?.message === "kernel: x.whl: HTTP 404" && n.calls.length === 1, "404 at once", e?.message);
  n = network(200);
  e = await download("u", { ...opts(n), hash: "0".repeat(64) }).then(() => null, (x) => x);
  check(/sha256 doesn't match/.test(e?.message) && n.calls.length === 1, "a wrong sha256 at once", e?.message);
});
