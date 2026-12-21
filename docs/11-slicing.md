# CAAD — Slicing

**Date:** 2026-11-27 (the outline), 2026-12-21 (in full)
**Status:** Agreed (the decisions below, 2026-12-21). Tracked in the *Slicing* milestone ([#79](https://github.com/GustavBorgersen/caad/issues/79))
**Part of:** [04 — Roadmap](04-roadmap.md), the *Slicing* theme; builds on [07 — Project structure](07-project-structure.md) (workspaces, projects, `exports/`), [09 — Design goals](09-design-and-workflow.md) (modes of one layout, leave options out) and [spike 5](02-spike-results.md#spike-5--kirimotos-slicing-engine-under-caads-own-ui) (the slicer)

## Goal

From a part to a print without leaving CAAD: put parts on a plate, slice, and take G-code or a Bambu 3MF to the printer. It must feel like the rest of CAAD, not like a second program, and stay out of the way of people who don't print: nothing about printing shows until they use it.

## Not a timeline feature

A part's timeline is its modelling history: every row changes the geometry, maps to code (goal 9) and can be rolled back. A slice step would change nothing, have no code, and tie one part to one print, while the same part is printed in several ways (materials, printers) and one plate holds several parts. In the middle of the timeline it would even be wrong: later features change the part after it was sliced.

So **a plate is its own file**: which parts are on it, which way up and where, with which printer and material. Opening one enters **slice mode**, as opening a design enters part mode.

## The slicer: Kiri:Moto, as an engine

[Kiri:Moto](https://github.com/GridSpace/grid-apps) (grid.space, MIT) does the slicing ([spike 5](02-spike-results.md)): about 2 MB, from the site's own origin, in a worker so the page stays responsive. A small client of CAAD's own talks to Kiri's slicing worker; **none of Kiri's UI or app is on the page**. Everything the user sees is CAAD's.

- **How it reaches the page**: Kiri isn't on npm. A script builds its worker from a pinned grid-apps commit (spike 5's `build.mjs`); the result is published once per Kiri version (a CAAD release asset) and fetched and checked by its sha256 like the kernel's wheels (`kernel-lock.json`, `kernel-fetch.mjs`), into a git-ignored folder. Upgrading Kiri is: change the pinned commit, rebuild, publish, update the lock.
- **Its internals are not an API**: the worker's messages and setting names can change between versions. The version is pinned, and a test slices an example.
- **Kiri's printer profiles** (59 FDM printers, with their start and end G-code) are the starting points for CAAD's printers.

## The files

```
my-workspace/              the folder you open
├── printers/              printer profiles, shared by the workspace's projects
│   ├── ender-3-v2.toml
│   └── bambu-x1.toml
├── materials/             material profiles, shared the same way
│   ├── pla.toml
│   └── petg.toml
└── minibrewery/           a project
    ├── designs/
    ├── print/             its plates, created with the first plate
    │   └── snap-box.toml
    └── exports/           G-code and 3MF written by Export, beside STEP and STL
        └── snap-box.gcode
```

All three kinds are **TOML**: plain data, readable, editable by people and the agent, versioned with everything else. **Each holds only what differs** from what it builds on, so a file stays short and a change is a small diff. When the folder you open is itself a project, `printers/` and `materials/` land in it.

### Printers and materials

```toml
# printers/ender-3-v2.toml
name   = "Ender 3 V2"
base   = "Creality Ender 3"   # Kiri's profile this one starts from
output = "gcode"              # or "bambu-3mf"

[kiri]                        # anything that differs from the base, by Kiri's own names
outputTemp = 210
```

```toml
# materials/petg.toml
name        = "PETG"
nozzle_temp = 240
bed_temp    = 80
fan         = 50              # %
```

- **A printer** is a Kiri profile plus your changes: bed, nozzle, start and end G-code, firmware quirks. `output` says what Export writes.
- **A material** is the temperatures and the fan. CAAD ships a few to start from (PLA, PETG, ABS/ASA, TPU), added the same way as printers. Importing the standard formats of other slicers is for later (*Later*).
- **Adding one** copies nothing but the name of its base: *Add printer…* lists Kiri's printers and writes `printers/<name>.toml`; Kiri's fixes to the base still reach you.

### Plates

```toml
# minibrewery/print/snap-box.toml
printer      = "ender-3-v2"    # printers/ender-3-v2.toml
material     = "petg"          # materials/petg.toml
layer_height = 0.2
infill       = 15              # %
supports     = false

[[part]]
design = "designs/snap_box.py"
part   = "lid"
down   = "faces().sort_by(Axis.Z)[-1]"   # the face on the bed: its top
x      = -35                             # its centre on the bed, mm from the bed's centre
y      = 0

[[part]]
design = "designs/snap_box.py"
part   = "box"
x      = 35

[kiri]                          # any other Kiri setting, by Kiri's own name
sliceFillType = "gyroid"
```

- **A plate belongs to its project** (`print/`), and holds only that project's parts; printers and materials are the workspace's.
- **Parts are referenced, never copied**: a design and a part name (doc 08). The plate builds them from the code when it opens, so it always shows the parts as they are now.
- **The face on the bed is a selector**, like every reference to geometry in CAAD, so the part lands the right way up after edits. It is the only place print orientation lives: parts are drawn as they are used ([08](08-parts-and-mates.md)), never upside down for printing. Without `down`, a part lies as drawn.
- **Files go on a plate from the project's `imports/` and `exports/`, and from nowhere else** (2026-12-21): `file = "imports/bracket.stl"` (STL, STEP or 3MF). A plate never points outside the project's folders: a file from elsewhere is imported first, so the project holds everything its plates need. A file is read again when it changes on disk. The usual way is still a part of a design, which follows every edit; an exported file is a copy, which is the point when you want one fixed version on the plate.

### The basics, and everything else

The panel shows only what people change often, by CAAD's names; **everything else is in the file**, which opens in the code pane like a design, by Kiri's names in `[kiri]` (goal 7: leave options out).

| CAAD | Kiri | |
| :-- | :-- | :-- |
| `layer_height` | `sliceHeight`, `firstSliceHeight` | mm |
| `walls` | `sliceShells` | count |
| `infill` | `sliceFillSparse` | % (Kiri: 0–1) |
| `supports` | `sliceSupportType` | `true` → `"automatic"`, `false` → `"disabled"` |
| `brim` | `outputBrimCount`, `outputBrimOffset = 0` | lines; `0` is none |
| `nozzle_temp`, `bed_temp` | `outputTemp`, `outputBedTemp` | °C (materials) |
| `fan` | `outputFanSpeed` | % (Kiri: 0–255) |

CAAD's own names are short and mean one thing (Kiri's `firstLayerBrim`, for instance, is the brim of belt printers, not the usual one). **Settings stack**, each overriding the one before: Kiri's defaults, the printer's base profile, the printer file, the material, the plate's basics, the plate's `[kiri]`.

## Ways in

Printing is reached from a part, and shows nowhere else until it is used:

- **From a part**, or an imported or exported file: right-click it (in the view or the Files tree) → **Print** → *New plate…* or one of the project's plates. *New plate* asks for a name, the printer and the material (the last used; *Add printer…* and *Add material…* at the bottom of the lists, which is where the first printer gets added), writes `print/<name>.toml` and opens it in slice mode.
- **The Files tree**: a project's *Plates* group, and the workspace's *Printers* and *Materials*, appear once there is one. Opening a printer or material shows its file in the code pane.
- **Back from the part**: a quiet line under the last timeline row, *On plate snap-box*, links a part to its plates. It is not a timeline row.
- **Nothing else**: no toolbar button outside slice mode, no option when creating a project. `print/`, `printers/` and `materials/` are created by the first plate.

## Slice mode

One more mode of the same layout (doc 09): only the commands and the left rail's second tab change.

| Place | In slice mode |
| :-- | :-- |
| Top bar | Add part, Lay flat (pick the face on the bed), Slice, Export |
| Left rail | *Files* as always; the *Timeline* tab becomes *Plate*: its parts (missing or flagged ones marked), the printer and the material |
| Docked panel | The basics (table above) |
| Code pane | The plate's file |
| View | The printer's bed with the parts on it, moved with the same grip as parts and mates (one visual language); after slicing, the layers with a slider, and the print time and filament |

## When a part changes

- **The geometry is always current**: the plate builds its parts from the designs.
- **The slice is not**: it is made only by **Slice** (2026-12-21). After a change to a part, the printer, the material or the plate, the slice shows as *out of date* until you slice again.
- **The face on the bed no longer matches**: the part keeps the orientation it had and is flagged.
- **A part grows** into its neighbours or past the bed's edge: a warning on the plate.
- **A part is renamed or deleted**: it shows as *missing* on the plate, until it is removed or pointed at another part.

## Export

**Export writes to the project's `exports/`** (2026-12-21), beside STEP and STL: `exports/<plate>.gcode`, or `exports/<plate>.gcode.3mf` for a printer with `output = "bambu-3mf"`. They are copies of one slice, so they can be kept and versioned or not, as the user likes. Their header names the plate, printer, material and time.

- **Object labels**: each part's moves are labelled with its name, so printers that can cancel one object can do it by name.
- **Bambu 3MF** (2026-12-21): Bambu printers (X1, H2 at work) take G-code inside a 3MF with Bambu's metadata and their own object labels (`M624`/`M625`). Kiri's app does this; CAAD writes the small zip itself. It counts as done only after real test prints on an X1 and an H2: Kiri has profiles for the P1S and A1, and none for the H2.

## The agent

- **`slice`** takes a plate and slices it: the print time, filament, layers and warnings, and a picture of the plate or its layers; `export` writes the file like the Export command.
- **The files are text**: the agent writes and edits plates, printers and materials like part files, and `list_parts` lists them with the project's other files.
- **The guide** gets a section on plates: the files, the basics, `down` selectors, and that print orientation lives only in the plate.

"Make it printable" can then end in G-code in the project, with the same files and words as the person uses.

## Later

- **Import materials** from the standard formats of other slicers (OrcaSlicer and Bambu Studio filament profiles, PrusaSlicer, Cura) ([#121](https://github.com/GustavBorgersen/caad/issues/121)).
- **Arrange** (Kiri's automatic packing) and **copies** of one part (`count`).
- **Painted supports** (Kiri's manual supports, from areas painted on the model) and per-region settings.
- **Slicing while the plate is open**, after each change, instead of only on Slice.
- **Two nozzles and several materials** (the H2D).
- **Send to printer** ([#85](https://github.com/GustavBorgersen/caad/issues/85)).

## Decided

| Question | Decision |
| :-- | :-- |
| **The slicer** | Kiri:Moto as an engine in a worker, driven by CAAD's own client; none of its UI ([spike 5](02-spike-results.md)) |
| **The plate** | Its own TOML file in the project's `print/`; parts by reference (design and part), never copies; one project's parts only (2026-12-21) |
| **Files on a plate** | Only from the project's `imports/` and `exports/`: nothing outside the project's folders (2026-12-21) |
| **Printers and materials** | Files in the workspace (`printers/`, `materials/`), shared by its projects; a printer is a Kiri profile plus your changes (2026-12-21) |
| **Settings** | A few basics in the panel by CAAD's names; everything else in the file, by Kiri's names under `[kiri]`; each file holds only what differs (2026-12-21) |
| **For people who don't print** | Nothing shows until the first *Print* from a part; the folders are created by the first plate (2026-12-21) |
| **Updating** | Parts are always current; slicing only on Slice, the slice marked out of date after changes (2026-12-21) |
| **Export** | G-code and 3MF into the project's `exports/` (2026-12-21) |
| **Bambu** | 3MF with G-code, written by CAAD as Kiri does; verified on real X1 and H2 prints (2026-12-21) |
| **Orientation** | Only in the plate (`down`, a selector); parts are drawn as used |

## Build order

Each step a complete pull request into `main` with the agent's side, as in doc 08; the issues are sub-issues of [#79](https://github.com/GustavBorgersen/caad/issues/79).

| Step | What | Done when |
| :-- | :-- | :-- |
| **1** ([#115](https://github.com/GustavBorgersen/caad/issues/115)) | **The engine and the files**: Kiri in the build (pinned, fetched like the kernel), CAAD's client in a worker; plates, printers and materials (format, stacking, the shipped materials); a plate opens with its file in the code pane and its parts on the bed; Slice and Export (G-code); the Files tree's groups; the `slice` tool, `list_parts`, the guide | A plate written by hand or by the agent slices to `exports/<plate>.gcode` for the Ender 3 V2 |
| **2** ([#116](https://github.com/GustavBorgersen/caad/issues/116)) | **Slice mode**: *Print* from a part (new or existing plate), *Add printer…* and *Add material…*, the Plate tab, the basics panel, moving and turning parts on the bed, Lay flat | From a part to G-code with the mouse, no file editing |
| **3** ([#117](https://github.com/GustavBorgersen/caad/issues/117)) | **Layers and changes**: the layers with a slider and feature colours, print time and filament, *out of date*, flagged and missing parts, warnings | You can check a slice before printing, and see when it is stale |
| **4** ([#118](https://github.com/GustavBorgersen/caad/issues/118)) | **Bambu 3MF**: `output = "bambu-3mf"`, object labels, X1 and H2 printers | Test prints on an X1 and an H2 |
| **5** ([#119](https://github.com/GustavBorgersen/caad/issues/119)) | **Files on a plate**: STL, STEP and 3MF from `imports/` and `exports/`, *Print* on an imported or exported file | An imported STL prints beside a CAAD part |
| **6** ([#120](https://github.com/GustavBorgersen/caad/issues/120)) | **Arrange and copies** | Several copies of a part, packed on the bed |

Step 1 makes the whole path work end to end, for the agent and through the files, before the mode's UI; step 2 makes it a few clicks. Bambu comes after the preview because the test prints at work are easier to judge with it, but it can move up if the work printers matter first.
