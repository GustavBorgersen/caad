# CAAD — Parts and mates

**Date:** 2026-11-28
**Status:** Agreed in a discussion (the workflow first, then checked in the kernel); naming, the `designs/` folder, export and import added the same day; the build order split into pull-request-sized steps 2026-12-01 (see *Build order*); steps 1 (several parts in the kernel and the view) and 2 (parts in the Timeline tab) built 2026-12-01, 3 (making parts in the GUI), 4 (the designs folder and new examples) and 5 (export per part and per design) 2026-12-02, 6 (import) 2026-12-03, 7 (mate syntax) 2026-12-04, 8 (mates and dragging) 2026-12-07 and refined since: Fastened and Revolute bring picked geometry together 2026-12-08 (#62), *Sketches on parts that move* 2026-12-08 (#64), dragging a mate whose value is a parameter 2026-12-10 (#63)
**Part of:** [04 — Roadmap](04-roadmap.md), phase 2 ("Parts and mates"), which replaces the separate *part studio* and *assembly* phases; builds on [05 — Feature model](05-feature-model.md) and [09 — Design goals](09-design-and-workflow.md)

## Problem

Onshape and SolidWorks split the work into parts, part studios and assemblies. Each is its own kind of file with its own view, and tools behave differently in each: you model in one place, switch to another to mate and move, then switch back to change a part. That goes against goal 1 (one clear workflow) and goal 7 (one way to do each thing).

The workflow we want, without changing view:

1. Draw a part.
2. Draw a second part directly on the first, referencing it.
3. Add a mate between them, and move the second part in the directions the mate leaves free.
4. Keep going: draw a third part on the moved one, change the first part, and so on.

## The model

**There is one kind of file, a *design*: it holds one or more parts and the mates between them.** A design with one part is simply the smallest case. Designs live in the project's `designs/` folder (doc 07 called it `parts/`; the name no longer fits files with several parts). Nothing "becomes an assembly", there is no assembly object, and there is no mode switch. Parts, mates and moves are timeline rows in the same file, made with the same select → command → dialog → confirm loop (doc 09).

### Rules

1. **Moving never changes a part's shape.** Every part is built where it was drawn ("as drawn"). Mates and dragging only change *where* parts are, never their geometry. A part drawn on the lid keeps its shape when the lid opens.
2. **A part drawn on another part is attached to it.** CAAD writes a *Fastened* mate for you: a visible timeline row that you can delete or replace with another mate. "Drawn on" means its first sketch is on that part's face. A part that also uses other parts (sketched on the box, extruded up to the lid) is still attached only to the part its first sketch is on, and it keeps its as-drawn shape wherever the others move.
3. **Parts follow what they're attached to.** Mates form a tree. Moving a part moves every part attached to it, through any number of levels.
4. **Fixed or free.** By default the first part is fixed where it was drawn, and every other part without a mate is free. Any part can be released, and fixed again somewhere else. A fixed part can't be dragged.
5. **Dragging writes code.** On release, the new angle, position or placement goes into the code, as one undo step.

### The walk-through

| Step | You do | CAAD writes | You see |
| :-- | :-- | :-- | :-- |
| 1 | Sketch and extrude a box | `with BuildPart() as box:` … | The box; it is fixed |
| 2 | *New part* on the box's top face: sketch, extrude | `with BuildPart() as lid:` … then `lid_fastened = fastened(box, lid)` | A second part in its own colour, attached to the box |
| 3 | Select the box's rear edge and the lid's rear edge, <kbd>M</kbd>, choose *Revolute*, range 0–110°, name it `lid_hinge` | `lid_hinge = revolute(<box's edge>, <lid's edge>, range=(0, 110), reverse=True)` (replaces the Fastened mate) | The lid stays where it is: the edges already coincide |
| 4 | Drag the lid open | `angle=60` in `lid_hinge` | The lid swings about the hinge, live; written when you let go |
| 5 | Sketch a knob on the open lid's top face | `with BuildPart() as knob:` … then `knob_fastened = fastened(lid, knob)` | You sketch on the face where you see it |
| 6 | Drag the lid closed | `angle=0` in `lid_hinge` | The knob rides along on the lid, unchanged |
| 7 | Make the box taller | Its dimension changes | Lid and knob rebuild and land on the new top: their sketches reference the box's face, and the mates place them again |

### The code

The mate syntax was agreed in step 7 (2026-12-04, *Mate syntax* below).

```python
# designs/box.py
from build123d import *
from caad import fastened, revolute

with BuildPart() as box:
    Box(40, 30, 20)
    offset(amount=-2, openings=box.faces().sort_by(Axis.Z)[-1])

with BuildPart() as lid:
    with BuildSketch(box.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk1:
        Rectangle(40, 30)
    extrude(sk1.sketch, amount=3)

lid_hinge = revolute(box.edges().filter_by(Axis.X).group_by(Axis.Z)[-1].sort_by(Axis.Y)[-1],
                     lid.edges().filter_by(Axis.X).group_by(Axis.Z)[0].sort_by(Axis.Y)[-1],
                     angle=60, range=(0, 110), reverse=True)

with BuildPart() as knob:
    with BuildSketch(lid.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk2:
        Circle(4)
    extrude(sk2.sketch, amount=6)

knob_fastened = fastened(lid, knob)
```

- **Each part is a top-level `with BuildPart() as <name>:` block.** Its name is the part's name in the timeline, the parts list and exports.
- **Adding to an earlier part later in the file** re-enters its block: `with box:` followed by the new features (verified). The timeline stays in file order, so the features of different parts can interleave, as in an Onshape part studio.
- **A mate is one statement** (`lid_hinge = revolute(…)`), so it is one timeline row (doc 05: one statement, one feature). build123d's own joints need three statements per mate (a joint on each part, then `connect_to`), and `connect_to` moves the part immediately. That would make later features see the moved part, which breaks rule 1. caad's helpers record the mate instead.
- **Selectors are evaluated on the parts as drawn.** `lid.faces().sort_by(Axis.Z)[-1]` means the lid's top face as drawn, even while the lid is shown open. A face picked in the view maps to the same face of the part as drawn (placing is only a transform, so faces keep their identity).
- **A free part that has been moved** gets one `place(part, Location(…))` row. Later drags patch that same row instead of adding new ones. Releasing a part is `place(box, fixed=False)`; fixing it somewhere else is `place(box, Location(…), fixed=True)`. The defaults (first part fixed, others free, both where drawn) need no code.

### Names

**A part's name is its block's name**: `with BuildPart() as lid:` is the part `lid`. It is the one name used everywhere: the timeline, the parts list, the Files tree, mates, exports and imports in other designs (goal 9). Nothing else stores a name.

- **New parts are named when they are made.** *New part* in the Extrude or Revolve dialog has a name field, prefilled with the lowest free `partN`. Typing "Lid hinge" gives `lid_hinge`: names are Python names, so spaces become `_` and invalid characters are refused while you type.
- **Rename** (<kbd>F2</kbd>, or the context menu on a part in the parts list, the Files tree or the view) renames the block and every reference to it in the design (selectors, mates, `with lid:`). It also renames the `from designs.box import lid` lines in the project's other designs. This is doc 09's rename, applied to parts.
- **Names are unique within a design**, part and mate names together. Two designs can both have a `lid`.
- **The Files tree shows a design's parts under it**, so a part can be exported, inserted elsewhere or renamed from there.
- **A part's mates go with it** (decided 2026-12-07): a delete that leaves a part with nothing that makes a solid also deletes its mate and `place` rows, and the message names them. They stay when anything else uses the part (a sketch on its face).
- **A part is listed once it has a feature that makes a solid** (decided 2026-12-03, after testing step 6): a new design's empty block (`pass`), or a block with only sketches or planes, is no part yet in the parts list, the Files tree or *Insert part*. A listed part rolled back to before its first solid stays in the parts list, greyed out with "no solid". **A delete that leaves a part with nothing**, or with only named sketches and planes that other parts use, removes the part: its blocks go, and each of those moves to just before its first use. Undo brings it all back. Anything else left in the part, its name used elsewhere, or being the design's only part keeps it (an empty part block holds `pass`). An emptied `with box:` goes instead of holding `pass`.

### Mates

| Mate | Free | Values in the code | build123d's equivalent |
| :-- | :-- | :-- | :-- |
| **Fastened** | nothing | none for two parts (as drawn); `offset`, `angle` for picked geometry (brought together) | `RigidJoint` |
| **Revolute** | one turn | `angle`, `range` | `RevoluteJoint` |
| **Slider** | one direction | `position`, `range` | `LinearJoint` |
| **Planar** | two directions, along a face | `x`, `y`, `offset`, ranges | none |
| **Cylindrical** | a turn and a slide on one axis | `angle`, `position`, ranges | `CylindricalJoint` |
| **Ball** | three turns | `angles` | `BallJoint` |

Enough for now. Pin-in-slot can come later, when needed.

- **What you pick defines the mate's frame on each part:**
  - a straight edge, a circular edge or a cylindrical face gives an axis;
  - a flat face gives a frame at its centre, the second part's frame facing against the first's.
- **Picked geometry that already coincides gives no movement.** B's frame is oriented from A's: same direction along the axis, origin at the nearest point (or centre on centre, *Mate syntax*). So a part drawn in place stays in place when it is mated (verified: without this, the lid jumped). The dialog has the value fields, *Reverse direction* and *Flip part over* (*Mate syntax*, *Reverse and flip*).
- **Limits** are checked: a value outside its range is an error at the mate, like any feature error.
- **One parent per part.** Mates form a tree with the fixed parts as roots, and a mate works whichever way round the two parts are written. A mate that would close a loop (a part reached by two paths, as in a four-bar linkage) is an error at that mate: "closes a loop; not supported yet". Loops need a real solver, which is a later item.

### Mate syntax

Agreed in step 7 (2026-12-04).

```python
lid_hinge = revolute(box.edges().filter_by(Axis.X).group_by(Axis.Z)[-1].sort_by(Axis.Y)[-1],
                     lid.edges().filter_by(Axis.X).group_by(Axis.Z)[0].sort_by(Axis.Y)[-1],
                     angle=hinge_angle, range=(0, 110), reverse=True)
knob_fastened = fastened(lid, knob)
place(tray, Location((60, 0, 0), (0, 0, 90)))
```

- **A mate is a named top-level statement**, between or after the part blocks. It sits at the top level because it belongs to two parts, not to one part's block. It is a timeline row of its own (link icon, no part stripe) and the first kind of row outside a part block. The GUI writes a new mate at the rollback bar; when the bar is inside a part block, the block is split there (`with lid:` carries on after the mate), as a new part does.
- **The name is the mate's name everywhere**: the timeline row (`lid_hinge · Revolute box ↔ lid · 60°`), the agent, and phase 3's motion (`lid_hinge.angle`). The mate dialog prefills `<part>_<mate type>` for the part that moves (`lid_revolute`), editable, a Python name as for parts. <kbd>F2</kbd> renames it and its references.
- **Each mate argument is geometry, and the part comes from it.** `revolute(box.edges()…, lid.edges()…)`: the selector already names its part, so the part isn't written twice. The helper finds the part whose shape holds that edge or face (verified: `is_same` finds an edge among its own part's edges and not another part's, even for two copies of one inserted part in the same place). Geometry on no part, or both arguments on one part, is an error at the mate.
- **What geometry gives** (each verified in the kernel):
  - a straight edge: its line (`Axis(edge)`);
  - a circular edge: an axis through its centre along its normal;
  - a cylindrical face: its axis (`axis_of_rotation`);
  - a flat face: a frame at its centre, normal out of the part (`Plane(face)`), the second part's frame facing against the first's.
- **The first argument is the part the mate attaches to** (the box), the second the part that moves (the lid), as the dialog writes them. The tree still works either way round (*One parent per part*).
- **Fastened takes the parts themselves**: `fastened(lid, knob)` keeps them as drawn relative to each other, so it needs no geometry. It is what drawing on a part writes (rule 2).
- **Fastened with geometry brings it together** (added 2026-12-08, [#62](https://github.com/GustavBorgersen/caad/issues/62)): `fastened(<plate's hole edge>, <screw's edge>)`. An inserted part arrives wherever its own design drew it, and this puts it in its place. Nothing is left free, so the centres meet: two flat faces against each other, two circular edges on each other (the plane too), two axes on one line with their middles together. The other mates only move a part as far as they must, in the directions they don't leave free. `offset` is a gap along the normal or axis, `angle` a turn about it. The part is turned no more than needed, so `angle` is mostly for a motor whose connector should point the other way. <kbd>M</kbd> picks it for two circular edges.
- **A Revolute's centres meet too, when both picks have one** (2026-12-08, after testing: a cylinder turning on another's end needed a second mate to sit against it, and two parts can only have one). Circular edges and flat faces have a centre, so a wheel lands on its axle's end and `offset` leaves a gap. A straight edge or a cylinder has no place of its own along its axis: a hinge only lines up, and the lid stays where it was drawn along it.
- **A flat face's centre is the middle of its outline**, not its centroid, which a hole off the middle would move (verified: by 0.3 mm on a 40 × 30 plate with one 8 mm hole).
- **Values are keyword arguments**, each any Python expression (a parameter, `params.py`); a default is left out of the code:

  | Mate | Call |
  | :-- | :-- |
  | Fastened | `fastened(part, part)`; `fastened(a, b, offset=0, angle=0, flip=False)` for geometry |
  | Revolute | `revolute(a, b, angle=0, offset=0, range=None, reverse=False, flip=False)`: `angle` in degrees about the axis, `offset` in mm along it |
  | Slider | `slider(a, b, position=0, range=None, reverse=False, flip=False)`: `position` in mm along the axis |
  | Planar | `planar(a, b, x=0, y=0, offset=0, x_range=None, y_range=None, flip=False)`: mm along the faces, and the gap between them |
  | Cylindrical | `cylindrical(a, b, angle=0, position=0, angle_range=None, position_range=None, flip=False)` |
  | Ball | `ball(a, b, angles=(0, 0, 0), flip=False)`: degrees about the first frame's X, Y and Z |

  `range=(min, max)` limits a value, and no range means no limit.
- **Planar is what two flat faces make** (decided 2026-12-07, after testing): the faces lie on each other and stay parallel, the part slides any way along them, and `offset` sets a gap. Slider first took two flat faces too and moved the part in and out between them, as Onshape's does, which nobody expects from picking two faces; now it is an error that points to Planar, and Slider always means one direction, along an edge or a cylinder. Unlike Onshape's, our Planar doesn't turn the part about the faces' normal. `x` and `y` count from where the part was drawn, along the model's own directions (+X and +Y on a horizontal face, `y` up on a vertical one), not the face's edges: those would swap when a side gets longer than another.
- **Reverse and flip** are two settings (decided 2026-12-07; one `flip` for both turned a lid upside down when all you wanted was for it to open the other way):

  | In the code | In the dialog | What it does | At 0 |
  | :-- | :-- | :-- | :-- |
  | `reverse=True` | *Reverse direction* | The value counts the other way: the lid opens up instead of down into the box | Nothing moves |
  | `flip=True` | *Flip part over* | The moving part is turned over, end for end: a shaft put in from its other end. A positive value still goes the same way | The part is turned over |

- **A positive value moves the part away** from the part it attaches to: a lid opens, a drawer comes out. The dialog sets *Reverse direction* for that (on a new mate, and when its type or geometry changes) by comparing the middles of the two parts, until you set it yourself. It is written into the code, not decided on each build, so a later change of size never turns a mate around. When neither direction is away (a shaft in its hole), it is left off. How `cylindrical` (two values) and `ball` (three) take `reverse` is decided when they are built.
- **Free parts and fixing**: a moved free part gets one top-level `place(lid, Location((x, y, z), (rx, ry, rz)))` row, which later drags patch. `place(box, fixed=False)` releases a part and `place(box, Location(…), fixed=True)` fixes it elsewhere. A `place` row has no name: there is at most one per part. When a mate attaches the part to a fixed one, its row does nothing; OK in the mate's dialog removes it (2026-12-08), but only a row as a drag writes it: numbers only, no `fixed`, no comment.
- **Geometry is taken where the mate is written**: its selectors run at the mate's line, on the parts as drawn so far, like any feature's. Features added to a part after the mate don't move its frame.
- **Outside CAAD** the file builds as plain Python. The helpers record each mate in the `caad` module, with the design (module) it was written in, and return it. `caad.assembly()` places the parts along the mate tree and gives the design as a labelled `Compound`, so `export_step(assembly(), "box.step")` gives what CAAD's assembly STEP does. In CAAD the kernel reads the same records after the run.

### Placing after the run

The kernel runs the file as today. Every part is built as drawn and the caad helpers only record mates and placements. After the run, the kernel walks the mate tree from the roots: each part's placement is its parent's placement × A's frame × the motion (angle, position) × B's frame⁻¹.

- **Rolling back** to before a mate shows the parts it moves where they were drawn.
- **The order of mates in the file doesn't change any geometry**, only which mates exist at the rollback bar.
- **Changing a part** rebuilds the parts that reference it, then places everything again (step 7 of the walk-through).

### Dragging

- **What moves:** the part under the mouse moves by the nearest link up its branch of the mate tree that still has a free direction. For a free part, that link is its own placement. A part fastened to the lid drags the lid's hinge. If nothing up the branch can move (only Fastened mates up to a fixed part), a message says so.
- **Only the grip moves a part** (decided 2026-12-07): a drag anywhere else turns the view, also on a selected part.
- **The handles share one look** (2026-12-07, `handles.ts`; they replace three.js's gizmo, whose ring only drew the half facing the camera, so it jumped as the view turned and didn't say what it was for). They are fixed to the model: a line or arc over the way the part can go, with a mark where its range ends (thin without a range), a shaded area from 0 to where it is now, and a round grip with arrows just outside the part, the value next to it. A grip stops at the range and says so (`50° · max`), and isn't in the agent's renders.

  | Part | Handle | Steps |
  | :-- | :-- | :-- |
  | Revolute | The axis, an arc about it, a wedge, one grip | Whole degrees |
  | Slider | A line along its direction, one grip | Round mm, finer when zoomed in |
  | Planar | Both directions (a rectangle when both have a range), one four-way grip | The same |
  | No mate | A grip each for X, Y and Z | The same |

- **In the mate's dialog** the preview has the handle too: dragging it fills in the dialog's fields, written with OK like the rest.
- **No rebuild while dragging.** The kernel sends the mate tree to the view: per part, its parent, both frames, the mate type, ranges and current values. The view computes placements itself (the same formula) and moves the meshes of the dragged branch at 60 fps.
- **On release** the value is written into the mate or `place` row (rule 5), and the file rebuilds in the background as after any edit.
- **A value that is a parameter** (decided 2026-12-10, #63): `angle=hinge_angle` with `hinge_angle = 60` at the top. The drag writes the parameter, so every mate using it follows (two doors on one angle open together), and the message says `hinge_angle: 30°`. It is refused, the part going back and the message saying where to change it, when that would change more than where parts are: the parameter also shapes a part, it is computed from others (`hinge_angle = open * 2`), or it comes from a shared module such as `params.py` (other designs use it). An expression (`hinge_angle / 2`) is refused too: the drag can't tell what to change. The grip in the mate's dialog writes a number into the field, in sight; the dialog says what it replaced, and Cancel keeps it.

### The view and the panels

- **Each part has its own colour**, from a palette of ten (doc 10), in order. The selection and hover colours stay the same for all parts (goal 8).
- **Colours** (decided 2026-12-10): a click on a part's swatch in the parts list (or *Colour…* in its menu) offers the palette, *Automatic* and *Custom…*. The choice is code, a row after the part's block: `color(lid, "hotpink")` (a CSS colour name or `#rrggbb`). It is no timeline row (the swatch shows it), it carries into STEP exports, and `caad.color` works outside CAAD too. Palette names show in the theme's tuned colour.
- **The Files tree** shows the open design's parts under it, and folds the others to "2 parts" (2026-12-10): the arrow, or → and ←, shows or folds a design's parts, also the open one's, for the rest of the session.
- **Hovering a timeline row** marks what it made in the view, as it marks its lines in the code (2026-12-10): a feature's faces, a mate's two parts. A face belongs to the feature that made it; one that a later feature only trimmed (a box's side next to a fillet) stays its maker's.
- **The Timeline tab** lists the parts above the features, as the Files tree does, also a single one (changed 2026-12-03: a list from two parts left a design's only part unseen in the Timeline tab): colour, name, visibility (an eye), and later a pin for fixed. Hovering a part's row marks the whole part in the view; <kbd>F2</kbd>, a double-click or its menu renames it. Each feature row has a stripe in its part's colour; mate rows have a link icon and read `lid_hinge · Revolute box ↔ lid · 60°`.
- **Hiding a part** is view state, not code: hidden parts aren't drawn or picked, and stay hidden for that file while the page is open.
- **Sketching on a moved part:** see *Sketches on parts that move*.
- **New part, or add to a part.** *Extrude* (and *Revolve*) get a *Part* field: *New part*, or one of the file's parts. Along with *Add* / *Remove* / *Intersect*, this answers the roadmap's "new part or add to part":
  - *New part* writes a new block;
  - adding to an earlier part writes `with <part>:`;
  - a new part drawn on another part gets its Fastened mate (rule 2).
- **The other features work on one part** (added 2026-12-04: they used to land in the last part's block, at the rollback bar, so a fillet of an earlier part's edges silently did nothing and a mirror mirrored the last part). Each goes into its part's block (`with <part>:` at the bar, the block split when needed), as a moved extrude does:
  - *Fillet* and *Chamfer* go where their edges are: the part their selector names, also when the edges are changed in the dialog. Edges of two parts are refused (one fillet per part).
  - *Hole* gets a *Part* field (the parts made before it; no new part, it would have nothing to drill). A new hole drills the part of the face selected in the view, else the part its sketch is on (`BuildSketch(base.faces()…)`), else its sketch's block's; its sketch goes along when only the hole uses it.
  - *Mirror* has *Mirror* (a part), *Into* (*Itself*, or *New part* with a name, prefilled `<part>_mirrored`) and *About*: XY, XZ, YZ, the plane features, or a flat face selected in the view (*Use selection*: `Plane(<face selector>)`), which may be a face of another part. Into itself is `with base: mirror(about=…)` (the mirror image added to the part); a new part is `with BuildPart() as base_mirrored: mirror(base.part, about=…)`, a mirrored copy (left and right hand). A new mirror is about the selected flat face, of that face's part, else about YZ.

## Sketches on parts that move

Agreed 2026-12-08 ([#64](https://github.com/GustavBorgersen/caad/issues/64)). You open the lid, click its top face and draw on it where you see it; everything works as on a part that never moved.

**1. A sketch belongs to the part whose face it is on.**

- A new sketch on the box's face goes into the box's block (`with box:`), whichever part was made last. So does a plane made from a face, and a sketch on that plane is on the same part.
- *Extrude* and *Revolve* default to that part, as *Hole* did already; *New part* and the other parts stay available. Extruding a part's own faces defaults to that part.
- A new part drawn on such a sketch is fastened to the part (rule 2), also through a plane made from its face.
- **A sketch on XY, XZ or YZ is on no part.** It stays put in space. Extrude defaults to the part whose block it is in, or to *New part* when that part has been moved.

**2. What is on a part is shown where the part is now**: the sketch editor, sketches, their regions, planes and previews. The code stays relative to the part as drawn, so a sketch made on the open lid is the same code as one made on the closed lid.

A new part drawn on the open lid is there from its first feature on: its `fastened(lid, knob)` row comes after it, but already holds in the feature's preview and when you roll back to before the row (only for `fastened` of two parts, when nothing else places the part yet).

**3. A sketch on one part, extruded into another: you get what you see, and it is part of that part from then on.** With the lid open at 60°, a circle on the box extruded into the lid makes a cylinder on the box, where you drew it. It belongs to the lid and moves with it, also when it touches nothing: at 90° it has swung 30° along, and back at 60° it is where you drew it.

The sketch stays on the box and the model is rebuilt from code, so the code has to say how the parts were placed when the feature was made:

```python
extrude(onto(lid, sk3.sketch, on=box, at={lid_hinge: 60}), amount=5)
```

"sk3, on the box, as the lid meets it with the hinge at 60°". CAAD writes it; the dialog shows just sk3. `at` has every mate between the two parts that can move (`(x, y)` for a Planar). It refers to the mate itself, so renaming the mate renames it here, and the mate can't be deleted, reversed or made another type while a feature remembers it. Parts that are as drawn relative to each other need no `onto()`.

| | Considered | Why not |
| :-- | :-- | :-- |
| As drawn | The sketch as the parts were drawn (how it was) | The cylinder appears swung away from the sketch; for an inserted part, drawn anywhere, it has no meaning |
| Live | The parts as they are placed at each build | The cylinder would stay on the box while the lid turns: moving would change the lid's shape (rule 1 of *The model*) |
| **Remembered** | The mates' values when it was made; their geometry stays live | Chosen: it follows when the box gets bigger, and never when the lid moves |

- The same for a Revolve (its axis comes along), a Hole (`points(onto(lid, sk3, …))`) and extruding another part's faces. A sketch on XY, XZ or YZ counts as on the fixed part.
- Changing only the depth keeps the remembered values; choosing another part remembers the mates as they are then. A feature made as drawn stays as drawn until you choose its part again.
- A Mirror about another part's face still uses that face as drawn.
- It needs mates between the two parts; without them CAAD asks you to mate them first.
- Editing such a sketch or feature later shows the parts at the remembered values, so that the sketch and what it makes line up, and puts them back after.
- *Use* (another part's edges in a sketch) has the same problem and gets the same answer: `c.project(onto(box, lid.edges()…, on=lid, at={lid_hinge: 60}))`.

**Editing a sketch made before a mate** shows its part as drawn: at that point in the timeline the mate doesn't exist yet.

| Step | Contents |
| :-- | :-- |
| **a** (done 2026-12-08) | A sketch or plane goes into the part it is on; the defaults of Extrude and Revolve |
| **b** (done 2026-12-08) | Everything on a part shown where the part is now |
| **c** (done 2026-12-08) | `onto()`: extruding into another part, *Use* across parts |

## Outside CAAD

Running the file with plain Python builds every part as drawn. `caad.assembly()` returns the placed parts as a build123d `Compound` (children labelled with the parts' names), for a STEP export or any viewer. This keeps doc 07's promise that designs build without CAAD.

## Export

Export is a context-menu command (plus the top bar's *Export*, which acts on the open design):

| Right-click | *Export* gives | Into |
| :-- | :-- | :-- |
| **A part** (parts list, Files tree, the view's part section) | That part alone, as drawn, as STEP or STL | `exports/<design>/<part>.step` / `.stl` |
| **A design** (Files tree; or the top bar) | Everything: **STEP** as one assembly file, the parts placed and labelled with their names; **STL** as one file per part, as drawn | `exports/<design>.step`; `exports/<design>/<part>.stl` |

- **STL per part**, because STL can't keep parts apart or name them, and each part is printed on its own (slicing lays it down anyway, doc 11).
- **A design with one part** follows the same rules: its STEP is `exports/<design>.step`, its STL `exports/<design>/<part>.stl`, so a part's files are always in its design's folder (decided 2026-12-02).
- **Every feature** is exported, also when the view is rolled back. **Parts with no solid** are left out, and the message names them. **Hidden parts** are exported: hiding is only view state.
- **No downloads**: the files go into the workspace folder, which is on the user's computer, and the message says where. A design in no project exports into an `exports/` folder next to it. Old files in `exports/<design>/` (a part renamed or removed) are left alone. The bundled examples keep exports in the page; a click on one in the Files tree downloads it.
- **Outside CAAD**, `caad.assembly()` returns the same placed and labelled `Compound` the design's STEP is made from.

## Import

**An imported part is a part like any other**: its own block, name, colour and mates. It is exported, mated and dragged the same way. Using it as is means the block holds only the import. Building on it means more features follow in the block, which work on its faces and edges as usual (verified: a hole cut into an imported STEP).

```python
from designs.gearbox import shaft              # with the other imports at the top

with BuildPart() as motor:
    insert(import_step("imports/nema17.step"))
    with BuildSketch(motor.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk1:
        Circle(2.5)
    extrude(sk1.sketch, amount=-8, mode=Mode.SUBTRACT)   # built on it

with BuildPart() as shaft1:
    insert(shaft.part)
```

| From | How | Stays linked? |
| :-- | :-- | :-- |
| **A part of another design** in the project | `from designs.<design> import <part>` + `insert(<part>.part)` | **Yes**: the other design is imported on every build (doc 07), so its changes show up here |
| **A STEP file** from outside CAAD | `insert(import_step("imports/<file>.step"))`; the file is copied into the project's `imports/` folder, so the project stays self-contained and versioned | With the copy in `imports/`; replacing that file updates every design using it |

- **One command, *Insert part***, opens a list:
  - the parts of the project's other designs;
  - the STEP files in `imports/`;
  - *From your computer…*, which copies a STEP file into `imports/`.

  *Import STEP file…* (the project's menu and the Imports group in the Files tree, and *New*) only copies a file into `imports/`, without changing any design; its message offers *Insert into <open design>*.

  It adds a new part block at the rollback bar (splitting the block there, as a new part does in step 3), named after the source with a number (`shaft1`, `nema171`, then `shaft2`: <kbd>F2</kbd> renames it) and free (rule 4) until it is mated. The block carries no comment: the timeline reads the import from the code (*Import · shaft from gearbox*, *Import · nema17.step*). The same command is in the context menu of a part or STEP file in the Files tree: *Insert into <open design>*. Several instances are several blocks, with one import line. Inserted into an empty part (a new design's `pass` block), the import takes that block: the design's part is `nema171`, not `design1`.
- **Names**: when the part's name is already taken in the design, it is imported under an alias, `from designs.gearbox import shaft as gearbox_shaft`. Deleting the import feature removes the block, and the import line when nothing else uses it. Renaming a part renames it in the designs that import it: the imported name, and the uses too unless the new name is taken there (then `import new as old`).
- **No import loops**: a design that imports the open one, directly or through others, can't be inserted (Python can't run the loop). *Insert part* shows those designs greyed out, with why.
- Designs run in their project's folder, so `import_step("imports/nema17.step")` finds the file; the page sends the project's `imports/` STEP files to the kernel with its Python files.
- **An imported design's mates stay in that design.** `insert(shaft.part)` brings the part as drawn in its own design, and you mate it here. caad's helpers record each mate with the design it was written in, so importing a design never places parts in the importing one. The imported name itself (`shaft`) is no part here: only the blocks of this design are fixed, mated and in `assembly()`.
- **Assembly STEP files** keep their parts as labelled children (verified: a box and lid exported as one STEP read back as `Compound` children `box` and `lid`). Inserting one asks: *one part*, or *one part per body*, the parts named from the STEP's labels. One body is `insert(step_body("imports/motor.step", "rotor"))` (`caad.step_body`: by its label, or its number from 0 when labels aren't unique).

## The agent

- **`get_timeline`** lists the parts, the mates (type, parts, values, ranges) and each feature's part.
- **`edit_feature`** works on mates like any feature: `angle=60` is a parameter. This is also how the agent "drags".
- **`export_part`** takes an optional part name: without one it exports the whole design, as the context menu does.
- **The guide** teaches one block per part, `with <part>:` for adding to a part later, and the mate helpers with the selectors they take.
- **Parts in other files** are already covered: snippets build them with `load_part(path)` and `render` shows several shapes together, with sections (built 2026-12-01). Each build step adds the agent's side of what it builds (*Build order*).

## What we verified (2026-11-28)

In the page's kernel (build123d 0.13 in Node, as the tests boot it):

| Question | Finding |
| :-- | :-- |
| Several parts in one file, the second drawn on the first? | **Yes**: two `BuildPart` blocks; a lid sketched on the box's top face sits exactly on it |
| Adding to the first part after the second exists? | **Yes**: `with box:` re-enters its builder and adds to it (a cylinder cut later in the file changed the box's volume) |
| build123d's joints | `RigidJoint`, `RevoluteJoint`, `LinearJoint` work inside builders. `connect_to(…, angle=30)` / `position=25` places the second part. Ranges are enforced (`ValueError` outside them). Copies of a part keep their joints |
| Is `connect_to` a live constraint? | **No**: it places once. Moving the arm of a chain afterwards left the tip where it was, so placements have to be recomputed in tree order. That is why CAAD places after the run |
| Speed | 100 `connect_to` calls take 3 ms; placing is just matrices |
| Mating faces | A plain face-to-face rigid joint turned the lid upside down into the box, because both normals point out of their parts. Face mates need one frame flipped, by default |
| STEP import | `import_step` works in Pyodide. An imported STEP inserted into a `BuildPart` (`insert()`; `add()` is deprecated) can be built on (a hole cut: 24000 → 23215 mm³) and the source stays unchanged, so it can be inserted twice. An assembly STEP (`Compound(children=[box, lid])`) reads back as a `Compound` with children labelled `box` and `lid` |
| Record, then place (a prototype of the helpers) | With box, lid (revolute on the rear edges) and knob (fastened to the lid): at angle 0 the lid stays exactly as drawn; at +60° it opens upwards; the knob follows with the same volume, still touching the lid. The parts as drawn are unchanged, so selectors keep working. Orienting B's frame from A's was needed: with each edge's own direction and start point, the lid jumped at angle 0 |

## Decided

| Question | Decision |
| :-- | :-- |
| **Part studio vs assembly** | One kind of file with any number of parts and mates; no assembly object in the code |
| **Moving and shape** | Moving never changes shape; parts are built as drawn, mates and moves only place them |
| **Drawing on another part** | Attaches it with a Fastened mate (a visible row), to the part its first sketch is on |
| **Dragging** | Writes code on release (the mate's value, or the free part's `place` row) |
| **Fixed parts** | The first part by default; any part can be released, and fixed elsewhere |
| **Free parts** | Drag freely; the move is written as `place(…)` |
| **Mate types** | Fastened, Revolute, Slider, Planar (added 2026-12-07), Cylindrical, Ball |
| **Closed loops** | Not supported yet: an error at the mate that closes one |
| **Kind of file** | A *design*, in the project's `designs/` folder (was `parts/`) |
| **Old projects** | Not supported: CAAD is in early development. `parts/` folders aren't read as designs and nothing is migrated. The bundled examples are rewritten from scratch in the new conventions |
| **Sub-assemblies** | Later: for now an imported part comes as drawn and is mated in the importing design; bringing a whole design in with its mates is a future item |
| **Part names** | The block's name, the only name; asked for when a part is made; <kbd>F2</kbd> renames it everywhere, also in designs that import it |
| **Export** | Right-click a part: that part, as drawn. Right-click a design: everything, STEP as one assembly, STL one per part |
| **Import** | One *Insert part* command for parts of other designs (linked) and STEP files (copied into `imports/`); an imported part is a part like any other, used as is or built on |
| **Mate syntax** | A named top-level statement whose arguments are geometry, the part taken from each selector: `lid_hinge = revolute(<box's edge>, <lid's edge>, angle=60, range=(0, 110))`; `fastened(lid, knob)` takes parts; values are keyword arguments; `place(part, Location(…))` for free parts (step 7, 2026-12-04) |
| **Our own placement maths** | caad computes placements itself rather than calling `connect_to`: it must record instead of moving, and the view needs the same formula for dragging |
| **How it ships** | Small steps, each a complete pull request into `main`, with the agent's side in each step (*Build order*) |
| **Print orientation** | Not in the design: parts are drawn as used, and the print file says which face goes down (doc 11) |

## Open

| Question | Options |
| :-- | :-- |
| **Interference, exploded views, motion** | Phase 3 items; the mate tree and placements are what they need |

## Build order

**Phase 2 ships as small steps, each its own pull request into `main`** (decided 2026-12-01). Each step is complete when it merges: it works, has tests, and the guide, the tool descriptions and the docs cover it, so a deploy between steps never shows something half done. The slices 08a–08e above were too big for that: 08a alone touched the kernel, the view, the panels, the dialogs, the project layout, export and the examples. Each step has its own branch off `main` (`phase-2/<n>-<name>`).

**The agent's part (08e) is in every step**, not a slice at the end: CAAD's rule is that a new ability reaches the agent through MCP when it's built (its line in the guide, its tool description). `load_part` and `render` (built 2026-12-01) already cover parts in other files; within a design the steps below add what the agent needs.

| Step | Pull request | Contents | Done when |
| :-- | :-- | :-- | :-- |
| **0** | **The plan** (this section) | The steps, the worked example, orientation | Agreed and in the repo |
| **1** (done) | **Several parts in the kernel and the view** | `analyze` and `run` with several top-level `BuildPart` blocks and `with <part>:` (features in file order, interleaved); every feature knows its part; one mesh per part, each in its own colour (tokens, doc 10); selection and its selectors know their part; rollback, errors, dialogs, delete, rename and sketches work in any block; parameters stay the top-level lines before the first block. Agent: parts in `get_timeline`, the guide's *Part files* section | A hand-written box-and-lid design shows both parts and is edited like any part; files with one part behave exactly as before |
| **2** (done) | **Parts in the Timeline tab** | The parts list above the features (name, colour, show/hide), a stripe in its part's colour on each feature row, renaming a part (<kbd>F2</kbd>: the block and every reference in the design), the part in the selection chip. Agent: rename in the guide | Parts can be seen, hidden and renamed in the GUI |
| **3** (done) | **Making parts in the GUI** | The *Part* field in Extrude and Revolve (also when editing: changing it moves the feature, with its sketch when only it uses that sketch): *New part* with a name (prefilled `partN`, typed names made into Python names) writes a new block, or one of the design's parts writes `with <part>:` when it isn't the current block, splitting the block at the feature if needed; new features land in the right block at the rollback bar. The Fastened mate for a part drawn on another comes with the mates (step 8+). Agent: `edit_feature` with `part` / `new_part`, the guide | The box and lid can be modelled in one file from the GUI alone |
| **4** (done) | **The designs folder and new examples** | `parts/` → `designs/` (`project.ts`, `files.ts`, doc 07, CLAUDE.md, the guide, the tests); the Files tree shows each design's parts under it, also a single one, in their colours (a click opens the design, hover marks the part in the view, <kbd>F2</kbd> renames it); *New design*; the *Assemblies* group and `assemblies/` go. The bundled examples in `designs/`: the single-part bracket, plate and pump body, and `snap_box.py`, the box with its snap-fit lid as one design, drawn closed, sizes in `params.py`. Agent: `list_parts` names each design's parts, `load_part(path, part)` loads one part of a design. Breaking, as decided: nothing is migrated | Projects use `designs/`; the examples show several parts |
| **5** (done) | **Export per part and per design** | Right-click a part (the parts list, the Files tree, a face or edge in the view: its part's section, with Rename and Hide too): that part as drawn, into `exports/<design>/`. Right-click a design or the top bar's *Export*: STEP as one assembly with labelled parts (`exports/<design>.step`), STL one file per part (`exports/<design>/<part>.stl`); no downloads, the message says where. Agent: `export_part` takes a part name | The export rules above work |
| **6** (done) | **Import** (08b) | *Insert part* (<kbd>I</kbd>, the Files tree's *Insert into …*), *Import STEP file…* into `imports/` alone; parts listed once they have a solid, the parts list from one part: parts of other designs (linked, aliased on a name clash, loops greyed out) and STEP files copied into `imports/`; assembly STEP as one part or one per body (`caad.step_body`); new blocks `<part>N` at the rollback bar; deleting an import drops its import line, renaming a part follows into importing designs. Agent: the guide's *Importing parts and STEP files*, `list_parts` lists imports | Parts from elsewhere can be inserted and built on |
| **7** (done) | **Mate syntax** (design) | The brainstorm *Open* asked for, written into this doc (*Mate syntax*): how a mate reads, how it names the geometry on each part, its values | The syntax is agreed |
| **8** (done 2026-12-07) | **Mates and dragging, first cut** (08c, 08d) | caad's `fastened`, `revolute`, `slider`, `planar` and `place` with placing after the run (`assembly()` outside CAAD); mate rows in the timeline (the link icon, the label with the value), rollback, delete and errors at the mate; the mate dialog (<kbd>M</kbd>: two axes selected make a Revolute, two circular edges a Fastened, two flat faces a Planar; Type, *Attach to*, *Moves*, the value, *Reverse direction*, Range, *Flip part over*; a type change renames `<part>_<type>`); the Fastened mate written for a new part drawn on another (rule 2); the view shows each part placed; selecting a part shows a handle for the first link up its branch with a free direction (*Dragging*), and the release writes the angle, position, x and y, or `place()` row. Agent: the guide's *Mates* | A hinge can be added and dragged in the GUI |
| **9+** | **The rest of the mates** | Done since 8: Fastened and Revolute of picked geometry (#62), *Sketches on parts that move* (#64), dragging a parameter (#63). To do: Cylindrical and Ball; fix and release in the GUI (a pin in the parts list); turning free parts; a Planar mate's turn (#61); Mirror about a moved part's face (#67); mates in export and the agent's renders (#60) | Parts move as the walk-through describes |

*Drawing for the agent* (the roadmap's pen mode) is independent of these and can go in between.

Each step comes with kernel tests (`app/tests/kernel/`) and UI tests (`app/tests/full/`), like every feature.

### The worked example: a box with a snap-fit lid

On 2026-11-30 a printable box with a snap-fit lid was modelled through the agent, as two part files sharing their sizes in `params.py`: the lid has ridges on its lip that click into grooves in the box's walls. Without several parts per file, the lid had to be modelled upside down, as it prints, and its fit to the box was checked by placing it by hand in snippets. The steps above turn it into what this doc describes: **one design, the lid drawn on the box's rim in its closed position** (steps 1–3), in the new examples (step 4), exported as a labelled assembly and one STL per part (step 5), and later held by a mate (steps 8+). It is the test case for each step.

### Orientation: modelled as used, printed as the print file says

Parts are drawn where and how they're used: the lid on the box, closed. How a part lies on the print bed is not part of the design but of the print job: the print file's `down` face (doc 11, a selector, so it survives edits). Until slicing exists, a part's STL is exported as drawn and turned over in the slicer. This replaces modelling a part upside down for printing, which only made sense while each part had to be its own file.
