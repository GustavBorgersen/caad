// Which browser the page runs in, for messages that tell people what to do. CAAD needs a Chromium browser:
// Chrome, Edge or Brave. Brave turns the File System Access API (Open folder) off unless a flag turns it on.
import { canOpenFolders } from "./project";

/** Brave adds navigator.brave; Edge says so in its brands; else Chrome (or another Chromium browser). */
export function browserName(): "Brave" | "Edge" | "Chrome" {
  if ((navigator as unknown as { brave?: unknown }).brave) return "Brave";
  const brands: { brand: string }[] = (navigator as unknown as { userAgentData?: { brands: { brand: string }[] } }).userAgentData?.brands ?? [];
  if (brands.some((b) => /Edge/.test(b.brand)) || / Edg\//.test(navigator.userAgent)) return "Edge";
  return "Chrome";
}

/** Why Open folder can't work here and what to do, or null when it can. */
export function folderProblem(): string | null {
  if (canOpenFolders()) return null;
  if (!isSecureContext) return "Opening folders needs the page over https:// (or on localhost).";
  if (browserName() === "Brave") {
    return "Brave turns off opening folders (the File System Access API) by default. To turn it on, open brave://flags/#file-system-access-api, set it to Enabled, relaunch Brave and reload this page.";
  }
  return "Opening folders needs Chrome, Edge or Brave (the File System Access API).";
}
