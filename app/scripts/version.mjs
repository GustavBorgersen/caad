// The version of CAAD a build is, so it's quick to see what is running (the settings menu, CAAD's tooltip, the
// agent's get_status): the pull request it was merged in, the commit, and a release's tag. Also the SHA-256 of the
// site's files that keep their name from version to version (caad_kernel.py, caad.py, the agent guide): the page
// loads them with the version in the URL and checks them, so a cache can't mix files of two versions.
//
//   main (after a merged pull request)   #21 · 4caa828
//   a release                            v0.4.0 · #21 · 4caa828
//   a pull request's preview             PR #22 · 9f3e1a0
//   anything else (local, a branch)      dev · 4caa828 (+ changes, when files differ from the commit)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const APP = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The files the page checks; their paths are relative to public/ (and to the built site). */
export const CHECKED = ["caad_kernel.py", "caad.py", "agent/guide.md"];

const git = (...args) => {
  try { return execFileSync("git", args, { cwd: APP, stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); } catch { return ""; }
};

/**
 * { label, sha, date, pr, tag, files }: `files` maps each checked file to its SHA-256 (hex) when `withFiles`
 * (a build); the dev server leaves it out, since the files change while it runs.
 */
export function versionInfo({ withFiles = false, env = process.env } = {}) {
  const sha = (env.GITHUB_SHA || git("rev-parse", "HEAD") || "unknown").slice(0, 7);
  const date = git("log", "-1", "--format=%cs");
  const ref = env.GITHUB_REF ?? "";
  const tag = ref.startsWith("refs/tags/") ? ref.slice("refs/tags/".length) : null;
  const preview = ref.match(/^refs\/pull\/(\d+)\//)?.[1] ?? null;
  // On main every change comes in as "Merge pull request #21 from …" (GitHub's merge commit).
  const merged = git("log", "-1", "--format=%s").match(/^Merge pull request #(\d+)/)?.[1] ?? null;
  const changed = !env.CI && git("status", "--porcelain", "--", ".") !== "";
  const pr = preview ?? merged;
  const label = tag ? [tag, merged && `#${merged}`, sha].filter(Boolean).join(" · ")
    : preview ? `PR #${preview} · ${sha}`
    : merged && !changed ? `#${merged} · ${sha}`
    : `dev · ${sha}${changed ? " + changes" : ""}`;
  const files = withFiles
    ? Object.fromEntries(CHECKED.map((f) => [f, createHash("sha256").update(readFileSync(join(APP, "public", f))).digest("hex")]))
    : null;
  return { label, sha, date, pr: pr ? Number(pr) : null, tag, files };
}
