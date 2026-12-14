# CAAD — notes for agents working on this repo

A browser CAD program for build123d (static site) plus a small agent bridge. Docs in `docs/` — start with `04-roadmap.md` (the goal and the themes in priority order); design decisions are in numbered design docs (`05-feature-model.md`, …). **What's next lives in GitHub, not in the docs**: a milestone per theme, a `tracking` issue per theme with its steps as sub-issues (`gh issue list --milestone "<theme>"`), ideas labelled `idea`. Don't log progress in the docs; pull requests say `Fixes #n`, and what turns up while working is filed as an issue. Write a design doc before building anything that changes how code maps to features, sketches, parts or files. UI work follows the design goals in `09-design-and-workflow.md`.

## Layout

| Path | What |
| :-- | :-- |
| `app/` | The web app (Vite + TypeScript, no UI framework). `src/main.ts` is the glue |
| `app/kernel-lock.json` | The kernel's wheels (URL + sha256) and Pyodide version. `scripts/kernel-fetch.mjs` (run by the Vite plugin) puts them and Pyodide's core into `app/public/kernel/` (git-ignored): the page loads nothing from CDNs or PyPI. `scripts/kernel-lock.mjs` re-resolves after a version change |
| `app/public/caad_kernel.py` | Python run inside Pyodide: timeline from code, rollback, errors per feature, tessellation, selectors, agent helpers |
| `app/public/caad.py` | The `caad` module part files import: constrained sketches (`Constrained`), solved by PlaneGCS (`app/src/gcs-solve.ts` in the page), and `points()` / `axis()` / `regions()` / `flip()` / `step_body()` / `onto()` / `color()` (a sketch's points as hole locations, a sketch line as a revolve axis, single regions of a sketch, a plane with its X or Y reversed, one body of an assembly STEP, a sketch on one part brought to another that has moved, a part's colour); must also build outside CAAD |
| `app/public/agent/guide.md` | The agent's guide, served through MCP (`build123d_guide`): how to work in CAAD, modelling guidelines, build123d, checking work, several parts. Every `python` example must build and every `python snippet` example must run (`tests/kernel/guide.mjs`) |
| `bridge/` | `caad-mcp`, the Go MCP bridge (stdio ↔ WebSocket on 127.0.0.1:7337+). `tools.json` and `instructions.md` are the agent's tool definitions and instructions; the page imports `tools.json` too |
| `examples/` | The bundled examples: a workspace with one project (`caad-examples/`: `pyproject.toml`, `params.py`, `designs/`; `snap_box.py` is a design with two parts) |
| `spike/` | Feasibility spikes (how the kernel was made to fit in the browser) |

## Commands

```bash
cd app && npm install
npm run dev -- --host 127.0.0.1   # http://127.0.0.1:5173 (Chrome, Edge or Brave); kernel takes ~30-60 s to load
npm run build                     # type-check + static build into app/dist
npm run build:bridge              # Go via mise (bridge/mise.toml): all OS binaries into app/public/bridge (git-ignored)
npm test                          # quick set, ~30 s: kernel tests in Node + UI smoke test (CHROME=/path, default /usr/bin/chromium)
npm run test:all                  # complete set, ~1.5 min: + every UI suite in tests/full/, agent and bridge (CI runs this)
npm run test:kernel               # kernel tests only, no browser
npm run test:bridge               # bridge protocol test
```

**Tests**: `node:test`, files in parallel (details in `app/README.md`). Kernel tests are in `app/tests/kernel/*.mjs`, sharing one kernel booted in Node as the page boots it (`tests/kernel/env.mjs`): test kernel changes there first, they take seconds. UI suites (`tests/ui-smoke.test.mjs`, `tests/full/*.test.mjs`) each start their own Vite server, browser and page (`openApp()` in `tests/ui/env.mjs`); `SHOTS=dir` saves screenshots. The agent and bridge tests are skipped without the bridge binary (`npm run build:bridge` or `CAAD_MCP=path`). `.github/workflows/test.yml` runs the complete set on pull requests and releases.

**Deployment**: `.github/workflows/deploy.yml` builds the bridge into `app/public/bridge`, runs the bridge test and deploys to Vercel (project `caad`, root directory `app`) with `vercel build` + `vercel deploy --prebuilt` — production on pushes to `main`, previews for pull requests. Vercel's own Git builds are off (`app/vercel.json`) since they can't build Go.

**Self-hosting**: `.github/workflows/release.yml` attaches `caad-<tag>.zip` (the whole built site plus `app/hosting/README.md` and an IIS `web.config`) to every published GitHub release, for company web servers (`app/hosting/README.md`).


## Conventions

- **Code is the source of truth.** Everything the GUI does must end up as readable build123d in the part file; never store model state elsewhere.
- **Part files** (designs, docs/08): parameters at the top, then one `with BuildPart() as <name>:` block per part (`with <name>:` adds to it later); each statement directly in a part block is one timeline feature, in file order. Kernel code finds them with `_part_blocks` / `_feature_nodes`, never by assuming one block.
- **Projects** (docs/07): the folder you open is a workspace; projects are folders with a `pyproject.toml` that has `[tool.caad]`; designs (files with one or more parts, docs/08) in `<project>/designs/`, the project's folder is the import root (shared code like `params.py`).
- **The page is the agent's toolbox**: new agent abilities are page-side tool handlers (`app/src/tools.ts`) plus an entry in `bridge/tools.json`. The bridge only relays.
- **Agent guidance goes in `app/public/agent/guide.md`** (served by the page, always current), not in `bridge/instructions.md`: that is built into the bridge users install and rarely update, so it stays short and stable. The agent must be able to learn everything about working in CAAD through MCP: a new tool or option gets its section or line in the guide, and its description in `bridge/tools.json`.
- Verify build123d assumptions in the real kernel (Node test or `run_snippet`) before relying on them; the page runs build123d 0.13 in Pyodide with some dependencies replaced by placeholders (see `kernel.worker.ts`).
- Don't commit binaries (`bridge/dist`, `app/public/bridge`, `app/public/kernel`) or `node_modules`.
- **UI** (docs/09, docs/10): colours only as tokens in `app/src/style.css` (the 3D view reads them via `theme.ts`); actions are commands in `app/src/commands.ts` (toolbar, keys, menus come from there); messages, menus and questions from `app/src/ui.ts`, never `prompt`/`confirm`/`alert` (the UI tests fail on native popups, and a UI test step fails when the page throws or leaves a rejected promise unhandled: catch kernel calls whose result can go stale).
- **No absolute paths**: the site may be hosted in a subfolder (`base: "./"`); build URLs of the site's files with `siteUrl()` from `app/src/site.ts`.
- **The page loads everything from its own origin** (work networks filter CDNs and PyPI); the smoke test fails on any request to another origin.
- **Versions** (`scripts/version.mjs`): each build knows its version (`#21 · 4caa828`, a release's tag, `PR #22` for previews), shown in the settings menu. Site files that keep their name between versions (`caad_kernel.py`, `caad.py`, `agent/guide.md`) are loaded with `versionedUrl()` from `src/version.ts`, and those the kernel runs are checked against the build's hashes (`CHECKED`): a new such file goes into both, so a cache can't mix versions.
