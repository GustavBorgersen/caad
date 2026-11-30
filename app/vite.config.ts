import { defineConfig, type Plugin } from "vite";
// @ts-expect-error a plain .mjs script, also run on its own
import { fetchKernel } from "./scripts/kernel-fetch.mjs";
// @ts-expect-error a plain .mjs script
import { versionInfo } from "./scripts/version.mjs";

/** The kernel's Python runtime into public/kernel/ before the dev server or the build starts. */
const kernel = (): Plugin => ({ name: "caad-kernel", buildStart: () => fetchKernel() });

/** The version this build is (scripts/version.mjs) as __CAAD_VERSION__, in the page and the kernel worker. */
const version = (): Plugin => ({
  name: "caad-version",
  config: (_, { command }) => ({ define: { __CAAD_VERSION__: JSON.stringify(versionInfo({ withFiles: command === "build" })) } }),
});

export default defineConfig({
  plugins: [kernel(), version()],
  base: "./", // relative URLs: the release bundle can be hosted in any folder (src/site.ts)
  worker: { format: "es" },
  build: { target: "es2022" },
  server: {
    fs: { allow: [".."] }, // the bundled examples live in ../examples
    // The examples are also a project you can open and edit: changes there must not reload the
    // page (and restart the kernel). The bundled copy updates on the next manual reload.
    watch: { ignored: ["**/examples/**", "**/public/kernel/**"] },
  },
});
