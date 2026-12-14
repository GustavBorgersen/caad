# CAAD — Roadmap

**Date:** 2026-11-24; reshaped 2026-12-14: what's next and the backlog moved to GitHub
**Replaces:** [03 — MVP plan](03-mvp-plan.md) (completed)

## Goal

**A solid, Onshape-like base on top of build123d that we extend with CAD features as the need arises** — with the agent as a first-class user of the same model, and a path all the way from an idea to G-code.

Principles that carry over from the concept:

- **Code is the source of truth.** Everything the GUI does ends up as readable build123d in the repo; hand-written code stays allowed.
- **The page is the agent's toolbox.** Nothing to install besides the bridge.
- **Static site.** No server needed for the core.
- **Small solid core first**, then features.

## Where things are tracked

Each fact has one home, so the docs and GitHub don't drift apart:

| Question | Where |
| :-- | :-- |
| Why, the principles, the themes in priority order | This doc |
| How a feature works and why it was designed so | The numbered design docs: decisions, not progress |
| What's next, what's in the backlog, what's broken | [GitHub issues](https://github.com/GustavBorgersen/caad/issues): a **milestone** per theme, a **tracking issue** per theme with its steps as sub-issues |
| What has been built, and when | Merged pull requests, and the notes of each [release](https://github.com/GustavBorgersen/caad/releases) |

- **A theme** is a milestone with a tracking issue (label `tracking`) that names its design doc and scope. Its steps are sub-issues; each step is a complete pull request into `main` with the agent's side included (the guide, `bridge/tools.json`), as phase 2 did.
- **Labels**: the kind (`bug`, `enhancement`, `documentation`) and the area (`mates`, `sketch`, `slicing`, `agent`, `ui`, `infra`). Ideas that aren't planned yet carry `idea` and no milestone.
- **A design doc comes first** for anything that changes how code maps to features, sketches, parts or files (CLAUDE.md); its status line says *Draft*, *Agreed* or *Built* and links the tracking issue. Progress is not logged in it.
- **Modelling sessions** end with what they turned up filed as issues, into the milestone they belong to.
- **Pull requests** say `Fixes #n` for the issues they finish, so status updates itself.

## Themes, in priority order

| # | Theme | Milestone | Design doc |
| :-- | :-- | :-- | :-- |
| 1 | **Agent interaction** — notes on the model for the agent: pins on faces and edges, a pen, notes on timeline rows and code; the agent reads, answers and resolves them, and later gets them with your prompt | [Agent interaction](https://github.com/GustavBorgersen/caad/milestone/3), [#80](https://github.com/GustavBorgersen/caad/issues/80) | [12](12-agent-notes.md) |
| 2 | **Mates: the rest** — Cylindrical and Ball, fixing parts in the GUI, turning free parts, mates in exports; led by modelling real assemblies | [Mates: the rest](https://github.com/GustavBorgersen/caad/milestone/1), [#76](https://github.com/GustavBorgersen/caad/issues/76) | [08](08-parts-and-mates.md) |
| 3 | **Slicing** — print files and slice mode, profiles in the project, layer preview and G-code, the agent's `slice` tool; a browser slicer embedded (first candidate [Kiri:Moto](https://grid.space/kiri)) | [Slicing](https://github.com/GustavBorgersen/caad/milestone/2), [#79](https://github.com/GustavBorgersen/caad/issues/79) | [11](11-slicing.md) (stub: written in full first, [#77](https://github.com/GustavBorgersen/caad/issues/77)) |
| 4 | **Motion** — interference checks, exploded views, closed loops (four-bar linkages) with a solver | [Motion](https://github.com/GustavBorgersen/caad/milestone/4), [#84](https://github.com/GustavBorgersen/caad/issues/84) | To write |

Changing priorities means reordering this table. Bugs and small enhancements without a milestone are picked up between themes.

**The backlog of ideas** (send to printer, GitHub mode, sub-assemblies, `caad` on PyPI, faster start-up, Firefox and Safari, configurations, 2D drawings, sheet metal, bills of materials, …): [issues labelled `idea`](https://github.com/GustavBorgersen/caad/issues?q=is%3Aissue+is%3Aopen+label%3Aidea).

**Alongside everything**: every UI change is checked against the goals in [09](09-design-and-workflow.md); every feature comes with tests (kernel tests in `app/tests/kernel/`, a headless UI suite in `app/tests/full/`; see Tests in `app/README.md`).

## How we got here

The design docs refer to these phases; the details are in the merged pull requests.

- **Phase 1 — Solid core** (2026-11-24 to 11-27): the feature model (code read back as typed features with dialogs, surgical patching; [05](05-feature-model.md)), timeline editing, sketch and extrude as separate features, *Sketches v2* (constrained sketches solved by PlaneGCS, the sketch editor; [06](06-sketches.md)), *Project structure and project browser* ([07](07-project-structure.md)), export to STEP and STL, sketch planes and revolve axes, extruding the part's own faces, fast tests, the own repository with deployment and self-hosting releases. The agent connects through the bridge and gets its guide, API lookup, snippets, edits, selection, highlights and renders from the page.
- **Phase 1.5 — Layout, visuals and workflow** (2026-11-27 to 11-28; [09](09-design-and-workflow.md), [10](10-visual-system.md)): the design goals, the visual system (direction A, "Studio"), a command registry behind the toolbar, keys and menus, CAAD's own dialogs and messages, undo for every change, light and dark themes, the layout and view, code and timeline mapped one to one. Polish followed (2026-11-30, #19–#30).
- **Phase 2 — Parts and mates** (2026-12-01 to 12-10, #31–#69; [08](08-parts-and-mates.md)): a *design* holds several parts, each made, exported and imported on its own; the `designs/` folder; mates (Fastened, Revolute, Slider, Planar) place them, the mate dialog makes them and grips drag them, writing the values into the code; sketching on parts that have moved (`onto()`); part colours. It continues as the *Mates: the rest* theme.

## Design documents

| # | Document | Status |
| :-- | :-- | :-- |
| 05 | [Feature model and code round-trip](05-feature-model.md) | Built |
| 06 | [Sketches and constraints](06-sketches.md) | Built |
| 07 | [Project structure](07-project-structure.md) | Built (changed by 08) |
| 08 | [Parts and mates](08-parts-and-mates.md) | Built through step 8; the rest in [#76](https://github.com/GustavBorgersen/caad/issues/76) |
| 09 | [Design goals, layout and workflow](09-design-and-workflow.md) | Agreed and built |
| 10 | [Visual system](10-visual-system.md) | Agreed and built |
| 11 | [Slicing](11-slicing.md) | Draft (stub); [#77](https://github.com/GustavBorgersen/caad/issues/77) |
| 12 | [Notes for the agent](12-agent-notes.md) | Agreed; [#80](https://github.com/GustavBorgersen/caad/issues/80) |
