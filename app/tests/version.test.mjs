// The version a build shows (scripts/version.mjs): one label per kind of build, and the hashes of the files the
// page checks so a cache can't mix versions.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CHECKED, versionInfo } from "../scripts/version.mjs";
import { check } from "./common.mjs";

test("the version: one label per kind of build", () => {
  const at = (env) => versionInfo({ env: { CI: "1", GITHUB_SHA: "9f3e1a0c0ffee", ...env } });
  const pr = at({}).pr; // the pull request this checkout's last commit merged, if it is one
  check(/^[0-9a-f]{7}$/.test(at({}).sha) && at({}).sha === "9f3e1a0", "the commit, short", at({}).sha);
  check(at({ GITHUB_REF: "refs/pull/22/merge" }).label === "PR #22 · 9f3e1a0" && at({ GITHUB_REF: "refs/pull/22/merge" }).pr === 22, "a pull request's preview", at({ GITHUB_REF: "refs/pull/22/merge" }).label);
  const release = at({ GITHUB_REF: "refs/tags/v0.4.0" });
  check(release.tag === "v0.4.0" && release.label === ["v0.4.0", pr && `#${pr}`, "9f3e1a0"].filter(Boolean).join(" · "), "a release: its tag, the pull request, the commit", release.label);
  const main = at({ GITHUB_REF: "refs/heads/main" });
  check(main.label === (pr ? `#${pr} · 9f3e1a0` : "dev · 9f3e1a0"), "main after a merged pull request: #N · commit (else dev)", main.label);
});

test("the version: the checked files' hashes in a build, none for the dev server", () => {
  const built = versionInfo({ withFiles: true, env: { CI: "1" } });
  for (const f of CHECKED) {
    const want = createHash("sha256").update(readFileSync(new URL(`../public/${f}`, import.meta.url))).digest("hex");
    check(built.files[f] === want, `${f}: its SHA-256`, built.files[f]);
  }
  check(versionInfo({ env: { CI: "1" } }).files === null, "the dev server checks nothing (the files change while it runs)");
});
