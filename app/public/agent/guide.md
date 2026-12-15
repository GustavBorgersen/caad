# CAAD guide for agents

How to work in CAAD, how to model well, and a compact guide to build123d. It comes from the page, so it matches the CAAD the user has open; every example is tested against the build123d version the page runs. For exact signatures use `api_help`. **Read it all once (topic `all`) before your first change in a session**; later, look up single sections by name.

How to work:
- Start with `get_status`; `list_parts` shows the user's projects and where things go.
- Change parts with `write_part` (whole file) or `edit_part` (exact replacement); change a feature's arguments with `edit_feature`. All save, rebuild and return the result: check it, and fix errors before you answer.
- When the user says "this", "these edges", "here": call `get_selection` and use the verified selectors it returns. To show what you mean, use `highlight`.
- When the user mentions notes ("see my notes", "fix 2"), or `get_status` says there are some you haven't read: call `get_notes`, and answer and resolve each with `reply_note` (*Notes from the user*).
- Try uncertain code with `run_snippet` first; it changes nothing. It also loads other parts (`load_part`) to check how they fit: see *Several parts*.
- Look at what you made with `render`: another part, several shapes together, a section or a close-up, without changing the user's view (*Checking your work*).
- `export_part` writes STEP or STL into the project's `exports/`: a whole design (STEP: one assembly with the parts named, `exports/<design>.step`; STL: one file per part, `exports/<design>/<part>.stl`), or one part with `part`.
- Follow the conventions in *Part files* and the *Modelling guidelines*: the user's timeline, the GUI's dialogs and sketch editor, and the quality of what you hand over depend on them.

## Notes from the user

The user can pin numbered notes on the model: on a face or an edge, at the point they clicked, with what they want ("make this wall 3 mm") or no text at all ("here"). They can also **draw** on the model with the same tool: a circle round a hole, an arrow at an edge; strokes drawn one after another are one note. They make notes with the Note tool (<kbd>C</kbd>) or *Note here…* / *Draw…* in the view's context menu, often several before they ask you, and then say "see my notes" or "fix 2". Notes are kept in the user's browser per design, not in the code.

- `get_notes` gives the open notes: each one's number as the user sees it, text, part, the point (in the code's coordinates, as drawn even when mates show the part moved), the face or edge under it with **verified selectors** (use those in code, as with `get_selection`), and its thread; and one picture of the user's view with the pins and strokes. For a drawn note the selectors are what its strokes pass over or, for a closed stroke, enclose (several faces and edges: read the picture to see which the user means), and a picture of the view it was drawn in follows when that differs from the user's view now. It marks them read; `get_status` counts the ones you haven't read. `all=true` adds resolved notes.
- Answer on the note with `reply_note`: what you did or what you need to know. When it's done, `resolve=true` ("Done: the wall is 3 mm"). Resolve each note you've finished, so the user sees what's left; never resolve one you haven't done, and don't delete the user's notes (you can't).
- After each rebuild the page checks every note's geometry. A note marked **changed** pointed at geometry that an edit changed or removed (often your own edit): it says what it was, and is on the nearest face or edge to its point now. Check it still means what the user meant (the point and the picture help), and ask (`add_note`) if unsure. A selector that "picks nothing in the model now" means the model changed since then too.
- To ask about a place or show where something is, pin your own note: `add_note(text, selector=…)`, or `point=[x, y, z]`. It is violet and numbered with theirs, and stays until resolved, unlike `highlight`. Their answers come back in `get_notes`.

## Part files

A part file is a *design*: parameters first, then one `with BuildPart() as <name>:` block per part. Every statement directly inside a part's block is one feature in the user's timeline. Most files have one part:

```python
from build123d import *

length = 80        # parameters: plain top-level assignments, in mm
width = 40
thickness = 6
hole_d = 8

with BuildPart() as plate:
    Box(length, width, thickness, align=(Align.CENTER, Align.CENTER, Align.MIN))

    with Locations((-25, 0, thickness), (25, 0, thickness)):
        Hole(hole_d / 2)

    fillet(plate.edges().filter_by(Axis.Z), radius=4)
```

- Name the builder after the part (`plate`, `bracket`): its name is the part's name everywhere, and selectors start from it (`plate.edges()`).

**Several parts in one design**: parts that belong together, like a box and its lid, can share a file. Each has its own block; `with <part>:` adds features to an earlier part later in the file. The timeline runs in file order, so features of different parts can interleave; each part gets its own colour in the view, and `get_timeline` shows each feature's part.

```python
from build123d import *

width = 60
depth = 40
height = 25
wall = 2

with BuildPart() as box:
    Box(width, depth, height, align=(Align.CENTER, Align.CENTER, Align.MIN))

    offset(amount=-wall, openings=box.faces().sort_by(Axis.Z)[-1])   # open at the top

with BuildPart() as lid:
    with BuildSketch(box.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk1:   # drawn on the box's rim
        Rectangle(width, depth)

    extrude(sk1.sketch, amount=wall)

with box:                                             # back to the box: a hole in its floor
    Cylinder(4, wall, align=(Align.CENTER, Align.CENTER, Align.MIN), mode=Mode.SUBTRACT)
```

- Draw a part where it's used, on the part it sits on: the lid closed on the box, not turned over for printing (how it lies on the print bed isn't part of the design).
- A new feature joins the part of the feature before it. Use `with <part>:` to add to another part.
- A sketch (or plane) on a part's face belongs in that part's block, so a sketch on the box's face goes into `with box:` also when the lid was made last; the GUI does the same, and Extrude and Revolve then default to that part. The first sketch of a new part is in the new part's own block.
- Keep a part's sketches in its block, as the lid's `sk1` above: the sketch belongs to the part it makes.
- A part's colour: `color(lid, "hotpink")` (`from caad import color`), a row after its block; a CSS colour name or `#rrggbb`. Without one, parts take the palette in order: orange, mediumseagreen, hotpink, gold, lightslategray, coral, yellowgreen, tan, indianred, silver. The user picks colours from the swatch in the parts list; the row is no timeline feature, and STEP exports carry it.
- The user makes new parts from the Extrude and Revolve dialogs: their *Part* field is one of the design's parts or *New part* with a name (`part1`, `part2`, … unless they type one). The feature moves into that part's block, or a new block at the same place in the timeline (a block is split around it when needed: `with box:` again for the box's features after it), and its sketch goes along when nothing else uses it. `edit_feature` does the same with `{"part": "box"}` or `{"new_part": "lid"}`.
- Every other feature works on the part whose block it is in, so a fillet, chamfer, hole or mirror of an earlier part goes into `with <part>:` (a fillet of `box.edges()…` in the lid's block does nothing). The GUI does this itself: fillets and chamfers go into their edges' part, a hole has a *Part* field (`edit_feature` with `{"part": "box"}`), and a mirror has *Mirror* / *Into* / *About*: `edit_feature` with `{"of": "box"}` (which part), `{"new_part": "box_left"}` (a mirrored copy as a new part: `mirror(box.part, about=…)` in its own block) or `{"into": null}` (back into the part itself).
- A part with only `pass`, sketches or planes is listed with "(no solid yet)" in `get_timeline`; the user's parts list, Files tree and `list_parts` show a part only once it has a feature that makes a solid. When the user deletes a feature and its part is left with nothing, or only with named sketches and planes that other parts use, CAAD removes the part's blocks and moves each of those to just before its first use; an emptied `with box:` goes too.
- Selectors name their part: `lid.faces()` are the lid's faces only, wherever the lid's features are in the file.
- In a snippet each part's builder is there by its name (`box.part`, `lid.part`), and `part` is all of them together.
- The user sees a design's parts in a list above the timeline, each in its colour, and can hide them in the view (a `render` of the open part shows only the visible ones; `get_selection` names each item's part). The Files tree shows each design's parts under it too. Renaming a part (<kbd>F2</kbd> in that list or the tree) renames its block and every use of it in the design; to rename one yourself, change `as old`, `with old:` and every `old.` the same way.
- Files live in **projects**: folders with a `pyproject.toml` (`[tool.caad]`). Designs go in `<project>/designs/`. Parameters shared by several designs go in a module of the project, e.g. `<project>/params.py` with `wall = 3`, and designs import them: `from params import wall` — the project's folder is the import root. `list_parts` shows the layout, each design with its parts. The bundled examples (`caad-examples/`) include `designs/snap_box.py`: a box and its snap-fit lid as one design, drawn closed, sizes in `params.py`.
- Separate features with a blank line, as CAAD does when it adds one: each feature is its own paragraph, like a row in the timeline.
- Keep one feature per statement, directly inside the block: a sketch block, an extrude, a fillet, a `Locations` block with holes. A `with BuildSketch()` / `with Locations()` block counts as one feature together with what is inside it. Don't hide features in functions or loops unless the user asks.
- Use parameters for dimensions the user may want to change. Units are millimetres.
- Select geometry with selectors (`part.edges().filter_by(Axis.Z)`), never with fixed indices.
- Don't call `show()`, exporters or viewers — the page shows the part (`export_part` exports).

## Modelling guidelines

The baseline for every part you make or change.

**Know the design intent first.** What does the part do, what does it attach to or hold, how is it made (3D printed? which way up?), and which dimensions matter? Ask the user when that's unclear and the answer changes the model; otherwise choose sensible defaults and say which.

**Parameters carry the intent.**
- Every dimension the user may change is a named parameter at the top (`inner_w`, `clearance`, not `w2`); values that follow from others are expressions (`outer_w = inner_w + 2 * wall`), never retyped numbers.
- Dimensions shared by parts that fit together live in the project's `params.py`, so the parts can't drift apart. The user sees them in the Parameters panel under *From params.py* and can change them there (it edits `params.py`); a parameter written as a formula of others (`inner_w = box_w - 2 * wall`) shows as its formula, so keep sizes the user tunes as plain values and derive the rest.
- Centre symmetric parts on the origin; place features relative to parameters, not at magic coordinates.

**Build in a sensible order**, so later features survive changes to earlier ones:
1. The main body: a fully constrained sketch extruded or revolved (or a primitive for a plain block).
2. Features that add or remove material: bosses, pockets, cut-outs, shells (`offset`).
3. Holes.
4. Fillets and chamfers last: they depend on edges every earlier feature can change.
5. Cosmetics (text, artwork) at the very end.

**Make features the user can edit.** Prefer the forms in *Features the user can edit in dialogs* and constrained sketches with 0 degrees of freedom (`get_timeline` shows what's left), so the user can change them in the GUI. One feature per statement, with a short comment when its purpose isn't obvious (`# snap ridges, halfway up the lip`).

**Reference geometry robustly.** Selectors by geometry (`sort_by`, `group_by`, `filter_by`), checked with `run_snippet` or `highlight` before you use them; `Select.LAST` only right after the feature that made the edges. When a face's orientation is unclear, sketch on a named plane (`pl1 = Plane.XY.offset(height)`).

**Check every change** (*Checking your work*): read the build result, check that volume and size are plausible, `render` from a view that shows the change (a section for insides, a region for small details), and check fits between parts (*Several parts*).

**Design for 3D printing (FDM)** unless the user says otherwise. Defaults for a 0.4 mm nozzle and PLA/PETG; follow the user's printer and material when they give them:

| What | Default |
| :-- | :-- |
| Walls | 2 mm for boxes and enclosures; never under 1.2 mm (3 lines). Smallest feature 0.8 mm |
| Overhangs | Up to 45° from vertical print without support; bridges up to about 10 mm. Round holes in vertical walls up to about 8 mm are fine; bigger ones as a teardrop or with a flat top |
| Orientation | The largest flat face on the bed. Model parts as they're used (a lid closed on its box), and say which face goes down; the slicer turns it over |
| Bed edges | A 0.4–0.6 mm chamfer against elephant's foot, not a fillet (a fillet on the bed overhangs) |
| Fits (gap per side) | Press 0.1 mm, snug or friction 0.2 mm, sliding 0.3 mm, loose 0.4–0.5 mm. Small holes print about 0.1–0.2 mm undersize |
| Snap fits | A round-profile ridge pushing 0.2–0.4 mm past its partner, on the most flexible spot (the middle of a long wall), with a slightly bigger groove to click into |
| Text, artwork | Engraved or raised 0.4–0.6 mm; strokes at least 0.8 mm (two nozzle widths) |
| Screws | Heat-set inserts or nut traps rather than printed small threads (M3 insert: a 4.0–4.2 mm hole) |

**Work with the user.** They see every change. Work in small steps, say what you changed and the numbers that matter, keep their code style, and touch only the files they asked about. Ask when a choice is theirs (looks, which side, how tight); otherwise decide and say so.

## Builder mode

Builders collect what is created inside them:

- `BuildPart` — 3D solids. `BuildSketch` — 2D faces. `BuildLine` — 1D curves (turn them into a face with `make_face()`).
- Objects combine with the builder's content according to `mode`: `Mode.ADD` (default), `Mode.SUBTRACT`, `Mode.INTERSECT`, `Mode.PRIVATE` (create without combining).
- `align=(Align.CENTER, Align.CENTER, Align.MIN)` places a primitive so it sits on the XY plane, centred in X and Y. The default for 3D primitives is centred in all three.
- `plate.part` is the resulting solid; `sketch.sketch` the resulting face(s).

```python
from build123d import *

with BuildPart() as block:
    Box(40, 30, 20)

    Cylinder(radius=6, height=20, mode=Mode.SUBTRACT)   # a through-hole
```

## Sketches and extrude

A sketch is drawn on a plane (default `Plane.XY`) or on a face, then extruded.

```python
from build123d import *

with BuildPart() as part:
    with BuildSketch(Plane.XY) as base:
        Rectangle(60, 40)
        fillet(base.vertices(), radius=5)               # round the corners (before adding curves)
        Circle(8, mode=Mode.SUBTRACT)

    extrude(amount=10)

    with BuildSketch(part.faces().sort_by(Axis.Z)[-1]):  # sketch on the top face
        RegularPolygon(radius=12, side_count=6)

    extrude(amount=5)
```

- 2D shapes: `Rectangle(w, h)`, `Circle(r)`, `Ellipse(rx, ry)`, `RegularPolygon(radius, side_count)`, `Polygon((x, y), ...)`, `SlotOverall(length, height)`, `SlotCenterToCenter(distance, height)`, `RectangleRounded(w, h, radius)`, `Trapezoid(w, h, left_side_angle)`, `Text("abc", font_size=10)`.
- Planes: `Plane.XY`, `Plane.XZ`, `Plane.YZ`, `Plane.XY.offset(10)`, or a planar face.
- `extrude(amount=..., mode=Mode.SUBTRACT)` cuts; `extrude(amount=-5)` goes the other way; `both=True` extrudes symmetrically; `until=Until.NEXT` extrudes up to the next face; `taper=5` adds draft (degrees).

## Constrained sketches (the form CAAD's sketch editor uses)

For a sketch the user will edit in CAAD, or with design intent (dimensions from parameters, shapes related to each other), write a **named private sketch** with a `Constrained` block, and extrude it by name. CAAD solves it with PlaneGCS at every build.

```python
from build123d import *
from caad import Constrained

width = 60
depth = 40
hole_d = 10

with BuildPart() as plate:
    with BuildSketch(Plane.XY, mode=Mode.PRIVATE) as sk1:
        with Constrained() as c:
            r = c.rectangle((0, 0), (60, 40))         # geometry: where it is drawn
            h = c.circle((15, 20), 5)
            c.coincident(r.corners[0], c.origin)      # constraints and dimensions: separate calls
            c.length(r.bottom, width)
            c.length(r.left, depth)
            c.radius(h, hole_d / 2)
            c.vdistance(r.corners[0], h.center, depth / 2)
            c.hdistance(r.corners[0], h.center, 15)

    extrude(sk1.sketch, amount=5)
```

- Numbers in entity and shape calls (`c.point`, `c.line`, `c.circle`, `c.arc`, `c.rectangle`, `c.polygon`) are **geometry**: where it is drawn, the solver's starting point. Write sensible positions.
- Constraints and dimensions are separate calls; dimension values are any expression. Shared points are coincident (`c.polyline` and `c.rectangle` share their corners). `c.angle(line1, line2, 30)` is the angle between the lines as drawn, 0–180°: draw them roughly at it.
- A loop inside a loop is a hole; crossing loops merge. `construction=True` entities only guide.
- The part's own edges: `ref1 = c.project(part.edges().filter_by(Axis.X).sort_by(Axis.Y)[0])` projects one edge (or vertex) of the part as it is before the sketch onto the sketch plane, fixed: then `c.on(p1, ref1)`, `c.coincident(line1.start, ref1.end)`, `c.equal(h, ref2)`… It's a guide; `construction=False` makes it part of the regions. Circles and arcs must be parallel to the sketch plane.
- Operations: `f = c.fillet(rect1.corners[2], 3)` rounds a corner where two lines end (the radius is a dimension); `c.mirror(line, *items)` copies about a line; `c.linear_pattern([circle1], 4, 10)` and `c.circular_pattern([circle1], 6, c.origin)` copy in a row or around a point (copies as `pattern[copy][item]`, following the originals). `c.point(x, y, construction=True)` is a guide point, not a hole position.
- A fully constrained sketch has 0 degrees of freedom; `get_timeline` reports what's left, and conflicting constraints fail at the sketch, naming them.
- Full API: `api_help("Constrained")`.

## Features the user can edit in dialogs

CAAD reads these forms back as features with a dialog (double-click in the timeline); other code still works but is edited as code. Write them this way when the user will keep working on the part, and change their arguments with `edit_feature` (it keeps the rest of the line as it is).

```python
from build123d import *

radius = 20
height = 12
bolt_r = 2.5

with BuildPart() as hub:
    with BuildSketch(Plane.XZ, mode=Mode.PRIVATE) as sk1:      # the profile, beside the Z axis
        with Locations((radius / 2, height / 2)):
            Rectangle(radius, height)

    revolve(sk1.sketch, axis=Axis.Z)                          # revolve: the sketch, axis, revolution_arc (degrees)

    with Locations((radius + 6, 0, 2)):                       # a lug on one side…
        Box(14, 10, 4)

    mirror(about=Plane.YZ)                                     # …mirrored to the other (adds the mirror image)

    with Locations((radius + 8, 0, 4), (-radius - 8, 0, 4)):  # hole: positions (or a face), then one hole
        CounterBoreHole(radius=bolt_r, counter_bore_radius=2 * bolt_r, counter_bore_depth=1.5)

    fillet(hub.edges().filter_by(GeomType.CIRCLE).sort_by(Axis.Z)[-1:], radius=1)
```

- **Extrude** `extrude(sk1.sketch, amount=…, both=True, until=Until.LAST, mode=Mode.SUBTRACT, dir=…)`; **revolve** `revolve(sk1.sketch, axis=Axis.Z, revolution_arc=90)`: refer to a named private sketch. To extrude, cut or intersect faces of the part itself (no sketch), give their selector: `extrude(part.faces().sort_by(Axis.Z)[-1], amount=5)`. Faces point out of the part, so cutting into it needs `dir=-<the face selector>.faces()[0].normal_at()` (what CAAD's dialog writes) or, for faces facing different ways, a negative `amount`. To revolve about a line of a constrained sketch, draw it with `construction=True` (so it isn't part of the profile) and use `revolve(sk1.sketch, axis=axis(sk1, line1))` (`from caad import Constrained, axis`); the line may be in another sketch than the profile. To use only some areas of a sketch, `extrude(regions(sk1, (0, 0), (25, 0)), amount=5)` (`from caad import Constrained, regions`): the single areas enclosed by its lines (crossings split them; a circle in a rectangle gives a disc and a ring) that contain those points, which must be inside, not on a line.
- **Plane** `pl1 = Plane.XZ.offset(20).rotated((15, 0, 0))` in the part block: a named plane to sketch on (`with BuildSketch(pl1, mode=Mode.PRIVATE) as sk2:`) or to mirror about (`mirror(about=pl1)`). It is on `Plane.XY`/`XZ`/`YZ`, a flat face (`Plane(<face selector>)`) or an earlier plane; `.offset(d)` moves it along its normal and `.rotated((x, y, z))` turns it about its own x axis, y axis and normal (degrees, in that order). Write offset before rotated. To reverse the plane's X and/or Y direction, wrap it in caad's `flip()`: `pl1 = flip(Plane.XY.offset(10), x=True)` (`from caad import flip`); its normal follows (X × Y), so reversing one of them also turns the plane to face the other way.
- **Hole** at the points of a sketch: draw the positions as points in a constrained sketch on the face (`p1 = c.point(10, 5)`, dimensioned like anything else), then `with Locations(*points(sk2)): Hole(radius=…, depth=…)` (`from caad import Constrained, points`; no depth: through all). Each hole drills into the face the sketch is on (against the sketch plane's normal); `points(sk2, reverse=True)` drills the other way (a sketch on a plane under the part, or between two extrudes), and `points(sk2, far=<the part's builder>)` starts each hole where it leaves the part on the far side, so a counterbore or countersink is on that face. Also `CounterBoreHole(radius, counter_bore_radius, counter_bore_depth)` and `CounterSinkHole(radius, counter_sink_radius, counter_sink_angle=82)`; explicit positions `with Locations((x, y, z), …)` work too.
- **Fillet / chamfer** `fillet(<edges selector>, radius=…)`, `chamfer(<edges>, length=…)`; **mirror** `mirror(about=Plane.YZ)` adds the mirror image of everything so far in its part (so mirror before the features that should stay on one side only); `about` may be a face (`Plane(<face selector>)`, of any part). A mirrored copy as its own part: `with BuildPart() as left:` then `mirror(right.part, about=Plane.YZ)`.
- Any other single build123d call (`Box(…)`, `Cylinder(…)`) gets a generic dialog from its signature. So does one call inside `with Locations(...)` (the lug in the hub above): its dialog's *At* field is the positions, a sketch's points (`with Locations(*points(sk1)):`) or explicit ones, so to put pins or bosses where a sketch's points are, draw the points and use `*points(sk1)`; `edit_feature` changes it with `locations`. `GridLocations` / `PolarLocations` blocks are edited as code.

```python
from build123d import *
from caad import Constrained, axis

with BuildPart() as ring:
    with BuildSketch(Plane.XZ, mode=Mode.PRIVATE) as sk1:
        with Constrained() as c:
            r = c.rectangle((10, 0), (14, 4))
            line1 = c.line((0, 0), (0, 10), construction=True)  # the axis: a construction line
            c.coincident(line1.start, c.origin)
            c.vertical(line1)
            c.hdistance(line1.start, r.corners[0], 10)

    revolve(sk1.sketch, axis=axis(sk1, line1))                # a ring about that line

    pl1 = Plane.XY.offset(4)                                   # a plane on the ring's top

    with BuildSketch(pl1, mode=Mode.PRIVATE) as sk2:
        with Locations((12, 0)):
            Circle(1.5)

    extrude(sk2.sketch, amount=3)                              # a peg on it
```

## Lines and profiles

```python
from build123d import *

with BuildPart() as handle:
    with BuildSketch(Plane.XZ) as profile:
        with BuildLine() as outline:
            Polyline((0, 0), (30, 0), (30, 5), (5, 5), (5, 20), (0, 20), close=True)
        make_face()

    revolve(axis=Axis.Z)                                 # revolve the profile around Z
```

- Curves: `Line(a, b)`, `Polyline(a, b, c, ..., close=True)`, `ThreePointArc(a, b, c)`, `CenterArc(center, radius, start_angle, arc_size)`, `TangentArc(a, b, tangent=(dx, dy))`, `Spline(points...)`, `RadiusArc(a, b, radius)`.
- `make_face()` turns the closed outline into a face in the enclosing `BuildSketch`.
- `revolve(axis=Axis.Z, revolution_arc=360)`; `sweep(path=...)`; `loft()` between several sketches on different planes (each created with `mode=Mode.PRIVATE` or in one `BuildSketch` per plane).

## Primitives

`Box(length, width, height)`, `Cylinder(radius, height)`, `Cone(bottom_radius, top_radius, height)`, `Sphere(radius)`, `Torus(major_radius, minor_radius)`, `Wedge(...)`. All take `align`, `rotation=(rx, ry, rz)` in degrees, and `mode`.

## Edge and face operations

```python
from build123d import *

with BuildPart() as cup:
    Cylinder(radius=30, height=40, align=(Align.CENTER, Align.CENTER, Align.MIN))

    offset(amount=-2, openings=cup.faces().sort_by(Axis.Z)[-1])   # shell: 2 mm wall, open top

    fillet(cup.edges().group_by(Axis.Z)[0], radius=1)             # round the bottom outside edge

    chamfer(cup.edges().group_by(Axis.Z)[-1], length=0.5)         # break the top rim
```

- `fillet(edges, radius)`, `chamfer(edges, length, length2=None)`. A too-large radius fails with "Failed creating a fillet" — use a smaller value; `part.part.max_fillet(edges)` gives the limit.
- `offset(amount=-t, openings=face_or_faces)` makes a shell with wall thickness `t`.
- `mirror(about=Plane.YZ)` mirrors everything in the builder; `split(bisect_by=Plane.XZ)` keeps one side.
- Holes on a face or point (they cut downwards along the location's −Z): `Hole(radius, depth=None)`, `CounterBoreHole(radius, counter_bore_radius, counter_bore_depth)`, `CounterSinkHole(radius, counter_sink_radius)`.

## Selectors

Select geometry by properties, never by fixed index — indices change when the model changes.

```python
from build123d import *

with BuildPart() as p:
    Box(40, 30, 10)

    top = p.faces().sort_by(Axis.Z)[-1]                    # highest face

    bottom_edges = p.edges().group_by(Axis.Z)[0]           # all edges at the lowest Z

    vertical = p.edges().filter_by(Axis.Z)                 # edges parallel to Z

    side_faces = p.faces().filter_by(Axis.X)               # planar faces facing ±X

    with Locations(top):
        Hole(4)

    round_edges = p.edges().filter_by(GeomType.CIRCLE)     # the hole's circular edges

    biggest = p.faces().sort_by(SortBy.AREA)[-1]

    new_edges = p.edges(Select.LAST)                       # edges made by the last operation
```

- `sort_by(key)` orders (lowest first, so `[-1]` is the highest/largest); `group_by(key)` makes groups of equal value (`[0]` lowest group, `[-1]` highest); `filter_by(Axis.Z | GeomType.X | lambda s: ...)` keeps matches.
- Keys: `Axis.X/Y/Z` (position along an axis), `SortBy.AREA`, `SortBy.LENGTH`, `SortBy.RADIUS`, `SortBy.VOLUME`, `SortBy.DISTANCE`.
- Geometry types: `GeomType.PLANE`, `CYLINDER`, `CONE`, `SPHERE`, `TORUS`, `BSPLINE` for faces; `LINE`, `CIRCLE`, `ELLIPSE`, `BSPLINE` for edges.
- `Select.ALL` (default), `Select.LAST` (from the last operation), `Select.NEW` (new in the last operation).
- In CAAD, `get_selection` returns verified selectors for what the user clicked — use them.

## Positioning

```python
from build123d import *

with BuildPart() as plate:
    Box(100, 60, 5)

    with GridLocations(80, 40, 2, 2):                      # 4 holes in a 80 x 40 grid
        Hole(3)

    with PolarLocations(radius=15, count=6):               # 6 holes on a circle
        Hole(1.5)

    with Locations((0, 0, 2.5)):
        Cylinder(radius=8, height=10, align=(Align.CENTER, Align.CENTER, Align.MIN))
```

- `Locations((x, y, z), ...)`, also faces/planes/`Location((x, y, z), (rx, ry, rz))`.
- `GridLocations(x_spacing, y_spacing, x_count, y_count)`, `PolarLocations(radius, count, start_angle=0)`, `HexLocations(...)`.
- Nested location blocks multiply; locations apply to objects created directly inside them.
- In algebra style (outside builders) `Pos(x, y, z) * Box(1, 2, 3)` and `Rot(0, 0, 45) * shape` move shapes.

## Checking your work: snippets and renders

`run_snippet` runs Python in the page's kernel and changes nothing. `from build123d import *` is done; the open part's names after its last build are there (its builder, its parameters), `part` is its shape, and `load_part("<workspace path>", "<part>")` builds a part of any design (*Several parts*). The last expression's value is returned; shapes are summarised (type, volume, bounding box).

```python snippet
top = bracket.faces().sort_by(Axis.Z)[-1]       # try a selector before using it
print(top.area, top.center())
part.bounding_box().size                         # the open part's size
```

`render` returns a picture. Nothing you render changes the user's view, open part or selection:

| Argument | What |
| :-- | :-- |
| `view` | `current` (the user's camera; with nothing else it shows exactly what the user sees, selection and highlights included), `iso`, `front`, `back`, `top`, `bottom`, `left`, `right` |
| `path` | Another part file, by its workspace path, without opening it |
| `snippet` | Code whose last expression is a shape or a list of shapes, e.g. `[part, Location((0, 0, 44), (180, 0, 0)) * load_part("box/designs/box.py", "lid")]`. Each shape gets its own colour, in the parts' order: orange, mediumseagreen, hotpink, gold, lightslategray, coral, yellowgreen, tan, indianred, silver |
| `section` | `{"plane": "XY" \| "XZ" \| "YZ", "offset": mm}`: cuts through the middle of what's framed (plus the offset) and keeps the half whose cut faces the camera. Cut faces are a flat fill in a contrasting shade (dark in the light theme, light in the dark one). For walls, grooves, ridges, fits |
| `region` | `[x0, y0, z0, x1, y1, z1]`: frames that box, for small details |
| `zoom` | `2` = twice as close as fitting everything |
| `width`, `height` | Pixels (default 800 × 600; up to 2000) |

Render after every change to the shape, from a view where the change is visible: a feature on the front with `view: "front"`, a snap ridge with a section through it and a `region` around it.

## Several parts: fit and clearance

Parts that fit together (a box and its lid, a shaft and its bearing) are in one design or in separate files. In one design, check them directly: `(box.part & lid.part).volume`, `box.part.distance_to(lid.part)`. For parts in other files, use `load_part` in a snippet: `load_part(path, part)` builds a design of the workspace (a workspace path, as `list_parts` shows it, written as a plain string) with its own project's shared code, and returns the shape of its part `part` (without a name: its first part). Place copies with `Location((x, y, z), (rx, ry, rz)) * shape` (mm, then degrees about X, Y and Z); the original stays where it was modelled.

```python snippet
bracket = load_part("caad-examples/designs/bracket.py")
plate = load_part("caad-examples/designs/plate.py")

on_top = Location((0, -10, 8)) * plate              # the plate laid on the bracket's base
print("overlap:", round((bracket & on_top).volume, 2), "mm³")   # 0: they don't collide
print("gap:", round(bracket.distance_to(on_top), 3), "mm")      # 0 when touching or overlapping
```

- **Overlap** `(a & b).volume`: 0 means the parts don't collide. A press or snap fit overlaps on purpose, by a small amount.
- **Gap** `a.distance_to(b)`: the smallest distance between them, 0 when they touch or overlap. Use it to check a clearance.
- **Moving parts and snap fits**: move one part along its path in steps and watch the overlap; where it starts, the parts collide. A snap-fit lid should overlap 0 when closed and a little on the way (that is how hard it snaps); pushing on a lid is a step along Z towards closed.

```python snippet
plate = load_part("caad-examples/designs/plate.py")
for y in (-10, -5, 0, 5):                            # slide the plate towards the bracket's wall
    moved = Location((0, y, 8)) * plate
    print(f"y = {y}: overlap {(part & moved).volume:.0f} mm³")
```

```python snippet
box = load_part("caad-examples/designs/snap_box.py", "box")
lid = load_part("caad-examples/designs/snap_box.py", "lid")
for z in (0, 1, 2, 3, 4):                            # lift the lid off: its ridges pass the box's walls
    print(f"z = {z}: overlap {(box & Location((0, 0, z)) * lid).volume:.1f} mm³")
```

- **Look at it**: `render` with a `snippet` of the placed parts, and a `section` through the joint.
- Selectors work on loaded parts as on any shape: `load_part("box/designs/box.py", "lid").faces().sort_by(Axis.Z)[0]`.

## Importing parts and STEP files

A design can use a part of another design of its project, or a STEP file, as a part of its own: a block with one `insert(...)`, shown in the timeline as "Import · lid from snap_box" or "Import · motor.step". The user does this with **Insert part** (<kbd>I</kbd>, or *Insert into …* on a part or file in the Files tree); it is added at the rollback bar as a new block, named `<part>1`, `<part>2`, … (renameable like any part); into a new design's empty block (`pass`), it takes that block.

- **A part of another design** is linked: `from designs.snap_box import lid` at the top, then `with BuildPart() as lid1:` / `    insert(lid.part)`. A change to `snap_box.py` shows in every design that imports it. When the name is taken in the file, it is imported with an alias: `from designs.snap_box import lid as snap_box_lid`.
- Never import a design that imports this one (directly or through others): Python can't run an import loop. *Insert part* greys those designs out with the reason.
- **A STEP file** lives in the project's `imports/` folder (files from the user's computer are copied there, by *Insert part* or by *Import STEP file…*, which changes no design): `insert(import_step("imports/motor.step"))`, a path from the project's folder, where designs run. An assembly can be one part, or one part per body: `insert(step_body("imports/motor.step", "rotor"))` with a body's label, or its number from 0 when labels aren't unique (`from caad import step_body`). A STEP file is a solid without features: it can't be edited, only moved and used.
- Add features to an imported part like to any other (`with lid1:`, a hole, a fillet); the original design doesn't change.
- Deleting the import feature removes the block, and the import line when nothing else uses it. Renaming a part also renames it in the project's designs that import it.
- In a snippet, a design's parts are importable as in a design:

```python snippet
from designs.snap_box import lid
print("lid:", round(lid.part.volume), "mm³")
```

## Mates: where parts are and how they move

Every part is built where it is drawn; mates and `place` only say where parts are put afterwards, never change their shape. A mate is a named top-level row between or after the part blocks (`from caad import fastened, revolute, slider, planar, place`), shown in the timeline as `lid_hinge · Revolute box ↔ lid · 60°`:

```python
from build123d import *
from caad import fastened, revolute

hinge_angle = 60  # 0 is closed, as drawn

with BuildPart() as box:
    Box(40, 30, 20)

with BuildPart() as lid:
    with BuildSketch(box.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk1:
        Rectangle(40, 30)

    extrude(sk1.sketch, amount=3)

lid_hinge = revolute(box.edges().filter_by(Axis.X).group_by(Axis.Z)[-1].sort_by(Axis.Y)[-1],
                     lid.edges().filter_by(Axis.X).group_by(Axis.Z)[0].sort_by(Axis.Y)[-1],
                     angle=hinge_angle, range=(0, 110), reverse=True)

with BuildPart() as knob:
    with BuildSketch(lid.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk2:
        Circle(4)

    extrude(sk2.sketch, amount=6)

knob_fastened = fastened(lid, knob)
```

The lid opens 60° about the rear edges; the knob, drawn on the closed lid, goes with it.

- `fastened(box, lid)`, with two parts, keeps them as drawn relative to each other; CAAD writes it when the user draws a new part on another part's face. `fastened(a, b, offset=0, angle=0, flip=False)`, with an edge or face of each part, puts `b` in its place, centre to centre: use it for inserted parts (a motor's face on a plate, a screw's circular edge on its hole's). `offset` is a gap (mm), `angle` turns `b` about the face's normal or the axis.
- `revolute(a, b, angle=0, offset=0, range=None, reverse=False, flip=False)` turns `b` about an axis (degrees; two circular edges or flat faces also meet centre to centre, as a wheel on its axle's end, while straight edges and cylinders leave `b` where it is along the axis; `offset` moves it along the axis), `slider(a, b, position=0, range=None, reverse=False, flip=False)` slides it along one (mm): `a` and `b` are an edge or face of each part. A slider needs a direction, so not two flat faces: give an edge of each part that runs the way it slides. A straight or round edge or a cylinder gives an axis, a flat face a frame at its centre. The first argument is the part it attaches to, the second the part that moves; name a mate `<moving part>_<type>`.
- `planar(a, b, x=0, y=0, offset=0, x_range=None, y_range=None, flip=False)` puts a flat face of `b` on a flat face of `a`: `b` slides any way along the face, the faces stay parallel, and `offset` is the gap between them (mm). `x` and `y` count from where `b` was drawn, towards +X and +Y of the model on a horizontal face, and with `y` up (+Z) on a vertical one (`x` is then +X, or +Y on a face that looks along X). `flip=True` makes the faces look the same way instead of at each other.
- Geometry already in place stays in place: at 0 the part is as drawn.
- **It moves the wrong way: `reverse=True`.** The value counts the other way; at 0 nothing moves. Write mates so that a positive value opens or pulls out (the Mate dialog does this by itself): an edge's own direction is arbitrary, so check with `placements()` or a render and add `reverse=True` if the part goes into the other one.
- **It sits the wrong way round: `flip=True`.** The moving part is turned over, end for end, also at 0 (a shaft put in from its other end). It doesn't change which way a positive value goes. Never use it to change direction.
- One mate joins two parts, never two (a turning part that also sits against a face is one `revolute` of two circular edges or faces, not a `revolute` and a `planar`): mates form a tree from the fixed parts (the design's first part, not one it imports, unless `place(part, fixed=True)` says otherwise); a loop, a mate within one part, or a value outside its `range` is an error at the mate.
- `place(lid, Location((x, y, z), (rx, ry, rz)))` puts a part that no mate places; one row per part.
- **A sketch on one part, material in another that has moved**: features see every part as drawn, so a sketch on the box extruded in the lid's block lands where the *closed* lid meets it. To put it where the open lid is, bring it there with `onto(part, objects, on=<the part it is on>, at={<mate>: <value>})`, `from caad import onto`: in `with lid:`, `extrude(onto(lid, sk3.sketch, on=box, at={lid_hinge: 60}), amount=5)`. `at` fixes the value of every mate between the two parts that can move (`(x, y)` for a `planar`): use numbers, not the mate's parameter, or moving the lid would change its shape. The GUI and `edit_feature` with `part` write it themselves. It takes sketches, faces, edges, axes, planes and locations; for holes `points(onto(lid, sk3, on=box, at=…))`, for a sketch reference `c.project(onto(box, lid.edges()…, on=lid, at=…))`. While editing such a feature the user sees the parts at the remembered values.
- Deleting the last feature that makes a part solid deletes its mate and `place` rows too, unless something else uses the part.
- The user adds a mate with **Mate** (<kbd>M</kbd>, an edge or face selected on each part) and edits it in its dialog (*Type*, *Attach to*, *Moves*, the value, *Reverse direction* = `reverse`, *Range*, *Flip part over* = `flip`); two flat faces make a Planar, two circular edges a Fastened, other edges a Revolute. Selecting a part shows a grip to drag it the ways its first free mate allows, and releasing writes the new `angle`, `position`, `x` and `y`, or `place(...)` (a value that is a design parameter only mates use, `angle=hinge_angle`, changes the parameter; one that also shapes a part, comes from `params.py` or is an expression stays, and the drag is refused); with the mate's dialog open the grip fills in the dialog. `edit_feature` changes a mate like any feature (`{"angle": "90"}`, `{"type": "slider"}`).
- In a snippet, `caad.placements()` gives each part's `Location` and `caad.assembly()` the placed parts as one labelled `Compound` (also outside CAAD: `export_step(assembly(), "box.step")`).

## Common mistakes

- **Fillet fails**: radius too big for the adjacent faces, or the edges were already changed by a cut. Try a smaller radius, fillet earlier in the timeline, or select fewer edges.
- **Nothing happens / wrong side**: extrude direction follows the sketch plane's normal; use a negative `amount`, `both=True`, or a flipped plane (`Plane.XY.reverse()`). Holes drill along −Z of their location.
- **Selector picks the wrong thing**: check it with `run_snippet` (e.g. `len(part.edges().filter_by(Axis.Z))`) or show it to the user with `highlight` before using it.
- **Sketch on a face is rotated unexpectedly**: a face's local X axis may not match the global one; position with `Locations` inside the sketch and check with `render`.
- **Sketch fillet fails with "Vertex must connect exactly two edges"**: `vertices()` also returned a circle's seam point. Fillet the corners before adding circles, or select only the corners.
- **Sketch on `Plane.XZ` faces the other way**: `Plane.XZ` faces −Y (its sketch x is the part's X, its y is Z), so `Plane.XZ.offset(d)` is at Y = −d: right for the front (−Y) face. Check a plane with `run_snippet` (`pl.origin`, `pl.z_dir`).
- **Units** are millimetres; angles are degrees.
