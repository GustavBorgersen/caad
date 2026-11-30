// The version of CAAD running (scripts/version.mjs, set at build time), and the site's files that keep their
// name from version to version, loaded with the version in their URL and checked against it.
import { siteUrl } from "./site";

export type Version = { label: string; sha: string; date: string; pr: number | null; tag: string | null; files: Record<string, string> | null };
declare const __CAAD_VERSION__: Version;
export const VERSION: Version = __CAAD_VERSION__;

/** URL of a file of this version: with the version in the URL, so no cache serves another version's copy. */
export const versionedUrl = (path: string) => `${siteUrl(path)}?v=${VERSION.sha}`;

/**
 * Throws when a file's text isn't this version's (a cache or a half-updated server mixed versions). Only in a
 * built site: the dev server leaves the hashes out, since the files change while it runs.
 */
export async function checkVersion(path: string, text: string): Promise<void> {
  const want = VERSION.files?.[path];
  if (!want) return;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const got = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (got !== want) {
    throw new Error(`${path} is from another version of CAAD than this page (${VERSION.label}). Reload without the cache ` +
      "(Ctrl+Shift+R). If that doesn't help, the web server or a proxy is serving old files: see Caching in the hosting README.");
  }
}
