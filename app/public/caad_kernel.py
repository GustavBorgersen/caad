"""CAAD kernel: runs inside Pyodide next to build123d.

Turns a part file into a timeline, runs it up to a feature (rollback), maps errors to the
failing feature, and tessellates the result per face and edge for the 3D view.
"""

import ast
import enum
import inspect
import json
import math
import re
import sys
import time
import traceback

from build123d import Axis, BuildPart, BuildSketch, CenterOf, GeomType, Part, Plane, SortBy
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.BRep import BRep_Tool
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.GCPnts import GCPnts_TangentialDeflection
from OCP.TopAbs import TopAbs_REVERSED
from OCP.TopLoc import TopLoc_Location

MAX_LABEL = 48
_SKETCH_SHAPES = ("rectangle", "polygon", "circle", "arc", "line", "polyline", "point")  # caad.Constrained


# --- Timeline -------------------------------------------------------------------------------

def _call_name(node):
    """Name of a call like `extrude(...)`, `BuildSketch(...)` or `Plane.XY.offset(...)`."""
    if isinstance(node, ast.Call):
        f = node.func
        if isinstance(f, ast.Name):
            return f.id
        if isinstance(f, ast.Attribute):
            return f.attr
    return None


def _is_buildpart(item):
    return _call_name(item.context_expr) == "BuildPart"


def _find_part_block(tree):
    """The file's first part block and its part's name."""
    blocks = _part_blocks(tree)
    return (blocks[0][0], blocks[0][1]) if blocks else (None, None)


def _part_blocks(tree):
    """The file's part blocks in order (docs/08): (with statement, part name, new). A part starts with a top-level
    `with BuildPart() as box:` (new) and is added to later by `with box:`, which re-enters its builder."""
    out, names = [], set()
    for node in tree.body:
        if not isinstance(node, ast.With):
            continue
        item = next((i for i in node.items if _is_buildpart(i)), None)
        if item is not None:
            name = item.optional_vars.id if isinstance(item.optional_vars, ast.Name) else None
            out.append((node, name, True))
            names.add(name)
        elif (len(node.items) == 1 and node.items[0].optional_vars is None
              and isinstance(node.items[0].context_expr, ast.Name) and node.items[0].context_expr.id in names):
            out.append((node, node.items[0].context_expr.id, False))
    return out


def _feature_nodes(tree):
    """Every feature in file order: (statement, its part block, the part's name). Features of different parts can
    interleave (`with box:` after the lid's block); their index is their place in this list. Mate and place rows are
    top-level statements between the blocks (docs/08): (statement, None, None)."""
    blocks = {id(b): (b, name) for b, name, _ in _part_blocks(tree)}
    out = []
    for node in tree.body:
        if id(node) in blocks:
            block, name = blocks[id(node)]
            out += [(s, block, name) for s in block.body]
        elif _mate_call(node) is not None:
            out.append((node, None, None))
    return out


_MATES = ("fastened", "revolute", "slider", "planar")  # caad's mate helpers (docs/08)


def _mate_call(stmt):
    """The call of a mate row (`lid_hinge = revolute(...)`, or without a name) or a place row (`place(lid, ...)`),
    else None."""
    if isinstance(stmt, ast.Assign):
        if not (len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name)):
            return None
    elif not isinstance(stmt, ast.Expr):
        return None
    call = stmt.value
    if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Name)):
        return None
    if call.func.id in _MATES or (call.func.id == "place" and isinstance(stmt, ast.Expr)):
        return call
    return None


def _on_part(stmt, parts, plane_on):
    """The part a sketch or plane statement is on (docs/08): the one part whose face its plane names, also through an
    earlier plane feature (`plane_on`: their parts). None for XY, XZ and YZ, or when it names several parts."""
    if isinstance(stmt, ast.With):
        call = stmt.items[0].context_expr
        exprs = call.args if isinstance(call, ast.Call) else []
    else:
        exprs = [stmt.value] if isinstance(stmt, ast.Assign) else []
    names = {n.id for e in exprs for n in ast.walk(e) if isinstance(n, ast.Name)}
    on = {n for n in names if n in parts} | {plane_on[n] for n in names if plane_on.get(n)}
    return on.pop() if len(on) == 1 else None


def _part_of(src, line):
    """The name of the part whose block holds `line`, or the first part's."""
    for block, name, _ in _part_blocks(ast.parse(src)):
        if block.lineno <= line <= block.end_lineno:
            return name
    return _find_part_block(ast.parse(src))[1]


def _label(stmt, src):
    """Short, human label for a feature statement."""
    if isinstance(stmt, ast.With):
        names = [_call_name(i.context_expr) or "with" for i in stmt.items]
        kind = names[0]
        nice = {"BuildSketch": "Sketch", "BuildLine": "Line", "Locations": "Locations",
                "GridLocations": "Grid", "PolarLocations": "Polar"}.get(kind, kind)
        if any(isinstance(n, ast.With) and _call_name(n.items[0].context_expr) == "Constrained" for n in ast.walk(stmt)):
            shapes = [_call_name(n) for n in ast.walk(stmt) if isinstance(n, ast.Call) and _call_name(n) in _SKETCH_SHAPES]
            return f"{nice}: {', '.join(dict.fromkeys(shapes))}" if shapes else nice
        inner = [_call_name(n.value) for n in ast.walk(stmt) if isinstance(n, ast.Expr)]
        detail = ", ".join(dict.fromkeys(n for n in inner if n))
        return f"{nice}: {detail}" if detail else nice
    if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Call):
        seg = ast.get_source_segment(src, stmt.value) or _call_name(stmt.value) or "call"
    else:
        seg = ast.get_source_segment(src, stmt) or type(stmt).__name__
    seg = " ".join(seg.split())
    return seg if len(seg) <= MAX_LABEL else seg[: MAX_LABEL - 1] + "…"


def _kind(stmt):
    if isinstance(stmt, ast.With):
        return {"BuildSketch": "sketch", "BuildLine": "sketch"}.get(_call_name(stmt.items[0].context_expr), "group")
    if isinstance(stmt, ast.Expr):
        return (_call_name(stmt.value) or "code").lower()
    return "code"


def analyze(src, filename="part.py"):
    """Timeline of a part file: features with line ranges, kind, tier, name and references."""
    tree = ast.parse(src, filename)
    blocks = _part_blocks(tree)
    if not blocks:
        last = max((n.end_lineno for n in tree.body), default=1)
        return {"part": None, "parts": [], "block_line": None,
                "features": [{"index": 0, "line": 1, "end": last, "label": "Custom code", "kind": "code",
                              "tier": "code", "name": None, "refs": [], "part": None}]}
    parts = [{"name": name, "line": block.lineno} for block, name, new in blocks if new]
    feats, names, pendings, planes, solid = [], set(), {}, set(), set()
    part_names = [p["name"] for p in parts]
    plane_on = {}  # plane features made from a part's face: that part
    for i, (s, block, part) in enumerate(_feature_nodes(tree)):
        pending = pendings.setdefault(part, [])  # pending sketches belong to their part's builder
        f = {"index": i, "line": s.lineno, "end": s.end_lineno, "label": _label(s, src), "kind": _kind(s),
             "tier": "code", "name": None, "part": part,
             "refs": sorted({n.id for n in ast.walk(s) if isinstance(n, ast.Name) and n.id in names})}
        info = _mate_info(s, src, part_names) if block is None else _feature_info(s, src, planes)
        if info:
            f.update(tier=info["tier"], name=info.get("name"))
            if info.get("mate"):
                f["mate"] = info["mate"]
            if info.get("kind"):
                f["kind"] = info["kind"]
            if info.get("implicit"):  # adds its faces to the builder's pending faces
                f["implicit"] = True
                pending.append(info.get("name") or f"sketch {i}")
            if info.get("constrained"):  # opens in the sketch editor; plain sketches are converted first
                f["constrained"] = True
                f["points"] = info["points"]  # drawn points: where points(sketch) puts holes
            if info.get("uses_pending"):  # an extrude/revolve without a sketch takes all pending ones
                f["pending"], pendings[part] = pending, []
            if info.get("label"):
                f["label"] = info["label"](f.get("pending", []))
        if f["name"]:
            names.add(f["name"])
            if f["kind"] == "plane":
                planes.add(f["name"])
        if f["kind"] in ("sketch", "plane"):
            f["on"] = _on_part(s, part_names, plane_on)
            if f["kind"] == "plane" and f["name"]:
                plane_on[f["name"]] = f["on"]
        if not isinstance(s, ast.Pass) and block is not None and f["kind"] not in ("sketch", "plane"):
            solid.add(part)
        feats.append(f)
    for p in parts:  # a part is listed once a feature can make a solid: not while it has only `pass`, sketches or planes
        p["solid"] = p["name"] in solid
    return {"part": parts[0]["name"], "parts": parts, "block_line": blocks[0][0].lineno, "features": feats}


# --- Features: code read back as editable features (docs/05-feature-model.md) ---------------

def _choices(*pairs):
    return [{"expr": e, "label": l} for e, l in pairs]


_MODES = _choices((None, "Add"), ("Mode.SUBTRACT", "Remove"), ("Mode.INTERSECT", "Intersect"))
_ALL_MODES = _MODES + _choices(("Mode.REPLACE", "Replace"), ("Mode.PRIVATE", "Private"))

# The part an extrude or revolve builds (docs/08): one of the design's parts, or a new one named in "new_part".
# Not call arguments: changing them moves the statement into another part's block (_change_part).
NEW_PART = "<new>"
_PART_FIELDS = [
    {"name": "part", "label": "Part", "type": "choice", "pseudo": True},  # options: the parts made before it, New part
    {"name": "new_part", "label": "Name", "type": "name", "pseudo": True, "show_if": {"part": NEW_PART}},
]
_RESULT = {"name": "mode", "label": "Result", "type": "choice", "options": _MODES, "hide_if": {"part": NEW_PART}}  # a new part starts empty
# A hole drills one of the parts made before it; no new part (it would have nothing to drill).
_HOLE_PART = {"name": "part", "label": "Part", "type": "choice", "pseudo": True, "existing": True}
# A mirror: of which part ("of": `mirror(<of>.part, …)`, or the part it's in), into itself or a new part (docs/08).
_MIRROR_FIELDS = [
    {"name": "of", "label": "Mirror", "type": "choice", "pseudo": True},  # options: the parts made before it
    {"name": "into", "label": "Into", "type": "choice", "pseudo": True},   # Itself (None), New part, or another part in the code
    {"name": "new_part", "label": "Name", "type": "name", "pseudo": True, "show_if": {"into": NEW_PART}},
]


def _num(expr):
    """An expression for a label: plain numbers get a unit."""
    try:
        float(expr)
        return f"{expr} mm"
    except (TypeError, ValueError):
        return expr


def _onto_calls(node):
    """The outermost `onto(part, objects, on=…, at=…)` calls in a node."""
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "onto" and len(node.args) == 2:
        return [node]
    return [c for n in ast.iter_child_nodes(node) for c in _onto_calls(n)]


def _replaced(src, edits):
    """Source with nodes replaced: [(node, text)], none inside another."""
    t = _Text(src)
    for node, text in sorted(edits, key=lambda e: -t.start(e[0])):
        src = src[:t.start(node)] + text + src[t.end(node):]
    return src


def _plain_expr(expr):
    """An argument's code without onto(): `sk3.sketch` for `onto(lid, sk3.sketch, on=box, at={lid_hinge: 60})`."""
    if not expr or "onto(" not in expr or not _parses(f"f({expr})"):
        return expr
    code = f"f({expr})"
    return _replaced(code, [(c, ast.get_source_segment(code, c.args[1])) for c in _onto_calls(ast.parse(code))])[2:-1]


def _sketch_name(expr):
    """The sketch a sketch field's expression uses: sk1 for sk1.sketch or regions(sk1, ...), else None."""
    try:
        node = ast.parse(_plain_expr(expr) or "", mode="eval").body
    except SyntaxError:
        return None
    if isinstance(node, ast.Attribute) and node.attr == "sketch" and isinstance(node.value, ast.Name):
        return node.value.id
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "regions" and node.args \
            and isinstance(node.args[0], ast.Name) and not node.keywords:
        return node.args[0].id
    return None


def _faces_count(expr):
    """For a selector of the part's faces (`part.faces()...`): "face" when it picks one (ends in an index), else
    "faces"; None for anything else."""
    try:
        node = ast.parse(expr or "", mode="eval").body
    except SyntaxError:
        return None
    if not any(isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == "faces" for n in ast.walk(node)):
        return None
    return "face" if isinstance(node, ast.Subscript) and not isinstance(node.slice, ast.Slice) else "faces"


def _sketch_label(expr):
    """sk1 for sk1.sketch, "sk1 (2 regions)" for regions(sk1, a, b), "face(s)" for the part's faces, else the expression."""
    name = _sketch_name(expr)
    if name and not expr.strip().endswith(".sketch"):
        n = len(ast.parse(expr, mode="eval").body.args) - 1
        return f"{name} ({n} region{'' if n == 1 else 's'})"
    return name or _faces_count(expr) or (expr or "")


def _extrude_label(a, pending):
    verb = {"Mode.SUBTRACT": "Cut", "Mode.INTERSECT": "Intersect"}.get(a.get("mode"), "Extrude")
    sketch = _sketch_label(a.get("to_extrude")) or ", ".join(pending)
    depth = {"Until.LAST": "through all", "Until.NEXT": "up to next"}.get(a.get("until")) or _num(a.get("amount"))
    return ", ".join(x for x in [f"{verb} {sketch}".strip(), depth, "symmetric" if a.get("both") == "True" else None] if x)


# Feature types: tailored dialogs for known build123d calls. Arguments not listed here still show,
# as plain expressions, when they are in the code.
FEATURE_TYPES = {
    "extrude": {
        "fields": [
            *_PART_FIELDS,
            {"name": "to_extrude", "label": "Sketch or faces", "type": "sketch"},
            {"name": "until", "label": "End", "type": "choice",
             "options": _choices((None, "Depth"), ("Until.LAST", "Through all"), ("Until.NEXT", "Up to next"))},
            {"name": "amount", "label": "Depth", "type": "number", "show_if": {"until": None}},
            {"name": "both", "label": "Symmetric", "type": "bool"},
            # A sketch on a face has its normal pointing out of the part: cutting into it needs the opposite.
            # The part's own faces point out of it too: removing or intersecting goes inward, so for faces
            # the dialog turns the flip on with those results (`inward`).
            {"name": "dir", "label": "Opposite direction", "type": "flip", "of": "to_extrude",
             "template": "-{}.faces()[0].normal_at()", "inward": {"mode": ["Mode.SUBTRACT", "Mode.INTERSECT"]}},
            {"name": "taper", "label": "Taper angle", "type": "number"},
            _RESULT,
        ],
        "sketch_arg": "to_extrude",
        "label": _extrude_label,
    },
    "revolve": {
        "fields": [
            *_PART_FIELDS,
            {"name": "profiles", "label": "Sketch or faces", "type": "sketch"},
            {"name": "axis", "label": "Axis", "type": "choice",
             "options": _choices(("Axis.Z", "Z"), ("Axis.X", "X"), ("Axis.Y", "Y"))},
            {"name": "revolution_arc", "label": "Angle", "type": "number"},
            _RESULT,
        ],
        "sketch_arg": "profiles",
        "label": lambda a, p: ", ".join(x for x in [f"Revolve {_sketch_label(a.get('profiles')) or ', '.join(p)}".strip(),
                                                    f"{a.get('revolution_arc') or 360}°", _axis_label(a.get("axis"))] if x),
    },
    "mirror": {
        "fields": [
            *_MIRROR_FIELDS,
            {"name": "about", "label": "About", "type": "choice", "pick": "face", "template": "Plane({})",
             "options": _choices(("Plane.XZ", "XZ (front)"), ("Plane.YZ", "YZ (right)"), ("Plane.XY", "XY (top)"))},
            {"name": "mode", "label": "Result", "type": "choice", "options": _MODES, "hide_if": {"into": NEW_PART}},
        ],
        "label": lambda a, p: _mirror_label(a),
    },
    # `with Locations(...): Hole(...)`: "kind" (the class) and "locations" aren't call arguments (see _patch_hole)
    "hole": {
        "fields": [
            _HOLE_PART,
            {"name": "kind", "label": "Type", "type": "choice", "pseudo": True,
             "options": _choices(("Hole", "Simple"), ("CounterBoreHole", "Counterbore"), ("CounterSinkHole", "Countersink"))},
            {"name": "locations", "label": "At", "type": "choice", "pseudo": True},  # options: the sketches with points
            {"name": "reverse", "label": "Drill the other way", "type": "bool", "pseudo": True},   # points(sk, reverse=True)
            {"name": "far", "label": "Start at the far side", "type": "bool", "pseudo": True},     # points(sk, far=<part>)
            {"name": "radius", "label": "Radius", "type": "number"},
            {"name": "counter_bore_radius", "label": "Counterbore radius", "type": "number", "show_if": {"kind": "CounterBoreHole"}},
            {"name": "counter_bore_depth", "label": "Counterbore depth", "type": "number", "show_if": {"kind": "CounterBoreHole"}},
            {"name": "counter_sink_radius", "label": "Countersink radius", "type": "number", "show_if": {"kind": "CounterSinkHole"}},
            {"name": "counter_sink_angle", "label": "Countersink angle", "type": "number", "show_if": {"kind": "CounterSinkHole"}},
            {"name": "depth", "label": "Depth", "type": "number", "placeholder": "through all"},
        ],
        "label": lambda a, p: f"{ {'CounterBoreHole': 'Counterbore hole', 'CounterSinkHole': 'Countersink hole'}.get(a.get('kind'), 'Hole')}"
                              f" r = {_num(a.get('radius'))}" + (f", depth {_num(a['depth'])}" if a.get("depth") else "")
                              + (f" at {a['at'][len('*points('):-1]}" if (a.get("at") or "").startswith("*points(") else ""),
    },
    "fillet": {
        "fields": [
            {"name": "objects", "label": "Edges", "type": "edges"},
            {"name": "radius", "label": "Radius", "type": "number"},
        ],
        "label": lambda a, p: f"Fillet r = {_num(a.get('radius'))}",
    },
    "chamfer": {
        "fields": [
            {"name": "objects", "label": "Edges", "type": "edges"},
            {"name": "length", "label": "Distance", "type": "number"},
            {"name": "length2", "label": "Second distance", "type": "number"},
            {"name": "angle", "label": "Angle", "type": "number"},
        ],
        "label": lambda a, p: f"Chamfer {_num(a.get('length'))}",
    },
}


def _mirror_label(a):
    about = a.get("about") or "Plane.XZ"
    face = re.match(r"Plane\((\w+)\.", about)
    about = f"a face of {face.group(1)}" if face else "a face" if about.startswith("Plane(") else about.removeprefix("Plane.")
    of = a.get("objects") or ""
    return f"Mirror {of[:-len('.part')] + ' ' if of.endswith('.part') else ''}about {about}"


def _signature(name):
    """Signature of a build123d function, or of a class's constructor; None if it isn't one. caad's mate and place
    helpers too (docs/08)."""
    import build123d
    if name in _MATES or name == "place":
        import caad
        return inspect.signature(getattr(caad, name))
    obj = getattr(build123d, name, None)
    if not callable(obj):
        return None
    try:
        if inspect.isclass(obj):
            return inspect.Signature(list(inspect.signature(obj.__init__).parameters.values())[1:])
        return inspect.signature(obj)
    except (TypeError, ValueError):
        return None


def _bind(call, sig):
    """Map a call's arguments to parameter names: {name: (value node, whole node, is keyword)}.
    None if the call can't be edited argument by argument (*args, **kwargs, wrong arguments)."""
    if any(isinstance(a, ast.Starred) for a in call.args) or any(k.arg is None for k in call.keywords):
        return None
    try:
        bound = sig.bind_partial(*range(len(call.args)), **{k.arg: k for k in call.keywords})
    except TypeError:
        return None
    out = {}
    for name, v in bound.arguments.items():
        if sig.parameters[name].kind in (inspect.Parameter.VAR_POSITIONAL, inspect.Parameter.VAR_KEYWORD):
            return None
        out[name] = (call.args[v], call.args[v], False) if isinstance(v, int) else (v.value, v, True)
    return out


_HOLES = ("Hole", "CounterBoreHole", "CounterSinkHole")


def _located_parts(stmt):
    """(Locations call, inner call) of a `with Locations(...): <one build123d call>` statement, else None: a feature
    placed at positions, edited in a dialog with its positions as the "At" field (holes, and any call: #35)."""
    if not (isinstance(stmt, ast.With) and len(stmt.items) == 1 and len(stmt.body) == 1 and not stmt.items[0].optional_vars):
        return None
    loc, inner = stmt.items[0].context_expr, stmt.body[0]
    if not (isinstance(loc, ast.Call) and isinstance(loc.func, ast.Name) and loc.func.id == "Locations" and loc.args and not loc.keywords):
        return None
    if isinstance(inner, ast.Expr) and isinstance(inner.value, ast.Call) and isinstance(inner.value.func, ast.Name) \
            and _signature(inner.value.func.id) is not None:
        return loc, inner.value
    return None


def _hole_parts(stmt):
    """(Locations call, hole call) of a `with Locations(...): Hole(...)` statement, else None."""
    located = _located_parts(stmt)
    return located if located and located[1].func.id in _HOLES else None


def _located_label(src, loc, call):
    """A located feature's label: "Cylinder at sk1" (a sketch's points), "Box at (0, 0, 5)" (one position), "Box × 4"."""
    at = _hole_points(loc)
    if at:
        return f"{call.func.id} at {at['sketch']}"
    if len(loc.args) == 1 and not isinstance(loc.args[0], ast.Starred):
        seg = " ".join((ast.get_source_segment(src, loc.args[0]) or "").split())
        return f"{call.func.id} at {seg if len(seg) <= 24 else seg[:23] + '…'}"
    return f"{call.func.id} × {len(loc.args)}" if not any(isinstance(a, ast.Starred) for a in loc.args) else f"{call.func.id} at positions"


def _call_of(stmt):
    """The build123d call a statement consists of (the call inside, for a located feature such as a hole), with its
    signature and bound arguments."""
    located = _located_parts(stmt)
    if located:
        call = located[1]
    elif isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Call) and isinstance(stmt.value.func, ast.Name):
        call = stmt.value
    elif _mate_call(stmt) is not None:  # a named mate: `lid_hinge = revolute(...)`
        call = stmt.value
    else:
        return None
    sig = _signature(call.func.id)
    args = _bind(call, sig) if sig else None
    return None if args is None else (call, sig, args)


def _is_none(node):
    return node is None or (isinstance(node, ast.Constant) and node.value is None)


def _feature_info(stmt, src, planes=()):
    """Tier, name and label of a feature statement, or None for plain code. `planes`: the plane features before it."""
    plane = _plane_feature(stmt, src, planes)
    if plane:
        name, parts = plane
        return {"tier": "type", "kind": "plane", "name": name, "label": lambda pending: _plane_label(name, parts)}
    imported = _import_label(stmt, src)
    if imported:
        return {"tier": "code", "kind": "import", "label": lambda pending: imported}
    hole = _hole_parts(stmt)
    located = _located_parts(stmt)
    if located and not hole:  # any other call at positions (#35): its call's dialog, with At
        if _call_of(stmt) is None:
            return None
        label = _located_label(src, *located)
        return {"tier": "call", "kind": located[1].func.id.lower(), "located": True, "label": lambda pending: label}
    if isinstance(stmt, ast.With) and not hole:
        item = stmt.items[0]
        if _call_name(item.context_expr) != "BuildSketch":
            return None
        mode = next((k.value for k in item.context_expr.keywords if k.arg == "mode"), None)
        private = isinstance(mode, ast.Attribute) and mode.attr == "PRIVATE"
        name = item.optional_vars.id if isinstance(item.optional_vars, ast.Name) else None
        blocks = [n for n in stmt.body if isinstance(n, ast.With) and _call_name(n.items[0].context_expr) == "Constrained"]
        placed = sum(1 for b in blocks for n in ast.walk(b) if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute)
                     and n.func.attr == "point" and isinstance(n.func.value, ast.Name))
        return {"tier": "code", "name": name, "implicit": not private, "constrained": bool(blocks), "points": placed}
    found = _call_of(stmt)
    if not found:
        return None
    call, sig, args = found
    ftype = FEATURE_TYPES.get("hole" if hole else call.func.id)
    if not ftype:
        return {"tier": "call"}
    exprs = {n: _plain_expr(ast.get_source_segment(src, v[0])) for n, v in args.items()}
    info = {"tier": "type", "label": lambda pending: ftype["label"](exprs, pending)}
    if hole:
        exprs["kind"] = call.func.id
        t = _Text(src)
        exprs["at"] = _plain_expr(src[t.start(hole[0].args[0]):t.end(hole[0].args[-1])])
        info["kind"] = "hole"
    if "sketch_arg" in ftype and _is_none(args.get(ftype["sketch_arg"], (None,))[0]):
        info["uses_pending"] = True
    return info


# Plane features: `pl1 = <base>[.offset(d)][.rotated((x, y, z))]` in the part block, a plane to sketch or mirror on,
# its X and/or Y reversed by caad's flip() around all of it: `pl1 = flip(Plane.XY.offset(10), x=True)`.
# The base is Plane.XY (or any Plane.<name>), Plane(<flat face>) or an earlier plane feature.
_PLANE_PARTS = ("base", "offset", "rx", "ry", "rz", "fx", "fy")
_FLIP_NOTE = "Reversing X or Y alone also turns the plane to face the other way (its normal is X × Y); both: a half turn."
_PLANE_FIELDS = [
    {"name": "base", "label": "On", "type": "choice", "pick": "face", "template": "Plane({})",
     "options": _choices(("Plane.XY", "XY (top)"), ("Plane.XZ", "XZ (front)"), ("Plane.YZ", "YZ (right)"))},
    {"name": "offset", "label": "Offset", "type": "number"},
    {"name": "rx", "label": "Tilt about x", "type": "number"},
    {"name": "ry", "label": "Tilt about y", "type": "number"},
    {"name": "rz", "label": "Turn about normal", "type": "number"},
    {"name": "fx", "label": "Reverse X", "type": "bool", "note": _FLIP_NOTE},
    {"name": "fy", "label": "Reverse Y", "type": "bool", "note": _FLIP_NOTE},
]


def _is_zero(expr):
    try:
        return float(expr) == 0
    except (TypeError, ValueError):
        return False


def _plane_parts(node, src, planes=()):
    """{base, offset, rx, ry, rz} of a plane expression, as source text (None: absent or 0), or None if the
    expression isn't one (see _PLANE_FIELDS)."""
    parts = dict.fromkeys(_PLANE_PARTS)
    seg = lambda n: ast.get_source_segment(src, n)  # noqa: E731
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "flip":  # flip(<plane>, x=…, y=…)
        if len(node.args) != 1 or isinstance(node.args[0], ast.Starred) or any(k.arg not in ("x", "y") for k in node.keywords):
            return None
        for k in node.keywords:
            if not (isinstance(k.value, ast.Constant) and isinstance(k.value.value, bool)):
                return None
            parts["fx" if k.arg == "x" else "fy"] = "True" if k.value.value else None
        inner = _plane_parts(node.args[0], src, planes)
        if inner is None or inner["fx"] or inner["fy"]:
            return None
        return {**inner, "fx": parts["fx"], "fy": parts["fy"]}

    def method(n, name):
        return (isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == name
                and len(n.args) == 1 and not n.keywords and not isinstance(n.args[0], ast.Starred))
    if method(node, "rotated"):
        rot = node.args[0]
        if not (isinstance(rot, ast.Tuple) and len(rot.elts) == 3 and not any(isinstance(e, ast.Starred) for e in rot.elts)):
            return None
        for k, e in zip(("rx", "ry", "rz"), rot.elts):
            parts[k] = None if _is_zero(seg(e)) else seg(e)
        node = node.func.value
    if method(node, "offset"):
        parts["offset"] = None if _is_zero(seg(node.args[0])) else seg(node.args[0])
        node = node.func.value
    named = isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id == "Plane"
    on_face = (isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "Plane"
               and len(node.args) == 1 and not node.keywords and not isinstance(node.args[0], ast.Starred))
    if not (named or on_face or (isinstance(node, ast.Name) and node.id in planes)):
        return None
    parts["base"] = seg(node)
    return parts


def _plane_feature(stmt, src, planes=()):
    """(name, parts) of a plane feature statement `name = <plane expression>`, else None."""
    if not (isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name)):
        return None
    parts = _plane_parts(stmt.value, src, planes)
    return (stmt.targets[0].id, parts) if parts else None


def _plane_expr(parts):
    out = parts["base"]
    if parts.get("offset"):
        out += f".offset({parts['offset']})"
    if any(parts.get(k) for k in ("rx", "ry", "rz")):
        out += ".rotated((" + ", ".join(parts.get(k) or "0" for k in ("rx", "ry", "rz")) + "))"
    flips = [f"{a}=True" for a, k in (("x", "fx"), ("y", "fy")) if parts.get(k) == "True"]
    return f"flip({out}, {', '.join(flips)})" if flips else out


def _plane_label(name, parts):
    base = parts["base"]
    on = "a face" if base.startswith("Plane(") else base.removeprefix("Plane.")
    bits = [f"Plane {name} on {on}"]
    if parts["offset"]:
        bits.append(f"offset {_num(parts['offset'])}")
    for k, about in (("rx", "about x"), ("ry", "about y"), ("rz", "about its normal")):
        if parts[k]:
            bits.append(f"{_deg(parts[k])} {about}")
    flipped = [a for a, k in (("X", "fx"), ("Y", "fy")) if parts.get(k) == "True"]
    if flipped:
        bits.append(f"{' and '.join(flipped)} reversed")
    return ", ".join(bits)


def _deg(expr):
    try:
        float(expr)
        return f"{expr}°"
    except ValueError:
        return expr


def _axis_label(expr):
    """"about line1" for a revolve about axis(sk1, line1), else None."""
    try:
        node = ast.parse(expr or "", mode="eval").body
    except SyntaxError:
        return None
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "axis" and len(node.args) == 2:
        return f"about {ast.unparse(node.args[1])}"
    return None


def _plane_names(feats):
    return [f["name"] for f in feats if f["kind"] == "plane"]


def _patch_plane(src, index, stmt, name, expr):
    """A plane feature's statement with one part changed: the plane expression is written again from its parts
    (the unchanged ones keep their text)."""
    planes = _plane_names(analyze(src)["features"][:index])
    parts = _plane_parts(stmt.value, src, planes)
    label = next(f["label"] for f in _PLANE_FIELDS if f["name"] == name)
    if expr is not None:
        expr = expr.strip()
        if not _parses(expr):
            raise ValueError(f"{label}: invalid syntax in {expr!r}")
    if name == "base":
        on = _plane_parts(ast.parse(expr, mode="eval").body, expr, planes) if expr else None
        if not on or on["base"] != expr:
            raise ValueError("A plane is on XY, XZ, YZ, a flat face (Plane(face)) or an earlier plane; "
                             "its offset and rotation are fields of their own.")
    elif name in ("fx", "fy"):
        expr = "True" if expr == "True" else None  # unticked: not written
    elif expr is not None and _is_zero(expr):
        expr = None
    parts[name] = expr
    t = _Text(src)
    return src[:t.start(stmt.value)] + _plane_expr(parts) + src[t.end(stmt.value):]


def _read_plane(src, index, feats, stmt, out):
    """read_feature for a plane feature: its parts as pseudo-fields."""
    planes = _plane_names(feats[:index])
    parts = _plane_parts(stmt.value, src, planes)
    env = globals()["_edit_env"] = _env()
    out["call"] = "Plane"
    out["fields"] = []
    for f in _PLANE_FIELDS:
        f = dict(f, pseudo=True, required=f["name"] == "base", default=None if f["name"] in ("base", "fx", "fy") else "0", expr=parts[f["name"]])
        if f["name"] == "base":
            f["options"] = f["options"] + [{"expr": n, "label": n} for n in planes]
        f.update(_evaluate(f["expr"], env) if f["expr"] is not None else {"value": None, "error": None})
        out["fields"].append(f)
    return out


def _axis_options(src, feats, env, first=None):
    """The lines of the constrained sketches in `feats` as revolve axes, axis(sk1, line1): `first`'s sketch first."""
    import caad
    out = []
    for f in sorted((f for f in feats if f["kind"] == "sketch" and f.get("constrained") and f["name"]), key=lambda f: f["name"] != first):
        c = getattr(env.get(f["name"]), "_caad_sketch", None)
        try:
            _, block, cname = _constrained_block(src, f["index"])
        except ValueError:
            continue
        if c is None:
            continue
        # without the block's `c`: the env's is the last sketch's, whose c.origin and axes would be made by looking
        refs = _sketch_refs(block, cname, {k: v for k, v in env.items() if k != cname}, c)
        for e in c._entities:
            ref = refs.get(id(e))
            if isinstance(e, caad.Line) and ref and not ref.startswith(f"{cname}."):
                out.append({"expr": f"axis({f['name']}, {ref})",
                            "label": f"{f['name']}: {ref}" + (" (construction)" if e.construction else "")})
    return out


def _ensure_caad_imports(src):
    """Source importing caad's axis(), flip(), points(), regions() and the mate helpers if calls use them and the file doesn't define them otherwise."""
    tree = ast.parse(src)
    bound = set()
    for n in ast.walk(tree):
        if isinstance(n, (ast.Import, ast.ImportFrom)):
            bound |= {(a.asname or a.name).split(".")[0] for a in n.names}
        elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            bound.add(n.name)
        elif isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store):
            bound.add(n.id)
    called = {n.func.id for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)}
    for name in ("axis", "color", "flip", "onto", "points", "regions") + _MATES + ("place",):
        if name in called and name not in bound:
            src = _ensure_import(src, "caad", name)
    return src


def _feature_stmt(src, index):
    nodes = _feature_nodes(ast.parse(src))
    if not 0 <= index < len(nodes):
        raise ValueError(f"There is no feature {index}.")
    return nodes[index][0]


def _default_expr(value):
    """A parameter default as code, for simple values; None for no default or complex ones."""
    if value is inspect.Parameter.empty or value is None:
        return None
    if isinstance(value, enum.Enum):
        return f"{type(value).__name__}.{value.name}"
    if isinstance(value, (bool, int, float, str)):
        return repr(value)
    return None


def _fields(name, sig, kind=None):
    """Dialog fields for a call: the feature type's fields (`kind` when it isn't the call's name, as for holes),
    or generic ones from the signature."""
    ftype = FEATURE_TYPES.get(kind or name)
    fields = [dict(f) for f in ftype["fields"]] if ftype else []
    listed = {f["name"] for f in fields}
    for p in sig.parameters.values():
        if p.kind in (inspect.Parameter.VAR_POSITIONAL, inspect.Parameter.VAR_KEYWORD):
            continue
        if p.name not in listed:
            generic = ({"type": "choice", "options": _ALL_MODES} if p.name == "mode"
                       else {"type": "bool"} if isinstance(p.default, bool) else {"type": "expr"})
            fields.append({"name": p.name, "label": p.name.replace("_", " ").capitalize(), "extra": bool(ftype),
                           **generic})
    for f in fields:
        if f.get("pseudo"):
            f["required"], f["default"] = True, None
            continue
        p = sig.parameters.get(f["name"]) or next(
            (s.parameters[f["name"]] for s in map(_signature, _HOLES) if s and f["name"] in s.parameters), None)
        f["required"] = p is not None and p.default is inspect.Parameter.empty and f["name"] in sig.parameters
        f["default"] = _default_expr(p.default) if p is not None else None
    return fields


def _describe_value(v):
    """Short text for an evaluated parameter, shown next to its expression."""
    from build123d import Axis, Plane, Shape, ShapeList
    if isinstance(v, bool) or v is None:
        return repr(v)
    if isinstance(v, (int, float)):
        return f"{round(v, 4):g}"
    if isinstance(v, enum.Enum):
        return v.name
    xyz = lambda p: f"({round(p.X, 3) + 0.0:g}, {round(p.Y, 3) + 0.0:g}, {round(p.Z, 3) + 0.0:g})"  # noqa: E731 - no -0
    if isinstance(v, Plane):
        return f"at {xyz(v.origin)}, normal {xyz(v.z_dir)}"
    if isinstance(v, Axis):
        return f"through {xyz(v.position)}, along {xyz(v.direction)}"
    if isinstance(v, ShapeList):
        kinds = {type(x).__name__.lower() for x in v}
        what = kinds.pop() if len(kinds) == 1 else "shape"
        return f"{len(v)} {what}{'' if len(v) == 1 else 's'}"
    if isinstance(v, Shape):
        return f"{type(v).__name__} ({len(v.faces())} faces)" if v.faces() else type(v).__name__
    text = repr(v)
    return text if len(text) <= 60 else text[:59] + "…"


def _evaluate(expr, env):
    try:
        import caad
        # caad's helpers, which writing the feature imports when it uses them (_ensure_caad_imports): a new
        # extrude of selected regions shows its value before the file imports regions()
        env = {**{k: getattr(caad, k) for k in ("axis", "flip", "onto", "points", "regions")}, **env}
        return {"value": _describe_value(eval(expr, env)), "error": None}
    except Exception as e:  # noqa: BLE001 - shown in the dialog
        return {"value": None, "error": f"{type(e).__name__}: {e}"}


def read_feature(src, index):
    """A feature with its parameters as expressions, and their values in the latest run (the page
    rolls back to just before the feature first, so values are what the feature sees)."""
    src = _plain(src, index)[0]  # an extrude of another part's sketch shows as of that sketch
    stmt = _feature_stmt(src, index)
    feats = analyze(src)["features"]
    feat = feats[index]
    out = {"index": index, "kind": feat["kind"], "tier": feat["tier"], "label": feat["label"],
           "name": feat["name"], "pending": feat.get("pending", []),
           # named private sketches before this feature: what a sketch field can refer to
           "sketches": [f["name"] for f in feats[:index] if f["kind"] == "sketch" and f["name"] and not f.get("implicit")]}
    found = _call_of(stmt)
    if feat["kind"] in ("mate", "place"):
        return _read_mate(src, feat, stmt, out)
    if feat["kind"] == "plane" and isinstance(stmt, ast.Assign):
        return _read_plane(src, index, feats, stmt, out)
    if feat["tier"] == "code" or not found:
        return out
    call, sig, args = found
    hole = _hole_parts(stmt)
    located = _located_parts(stmt)
    # The model before the feature, kept for feature_values: previews of the edit replace the latest run.
    env = globals()["_edit_env"] = _env()
    out["call"] = call.func.id
    out["fields"] = _fields(call.func.id, sig, "hole" if hole else None)
    if call.func.id == "mirror":  # its objects are the Mirror and Into fields
        out["fields"] = [f for f in out["fields"] if f["name"] != "objects"]
    if located and not hole:  # where it goes first, as for holes (#35)
        out["fields"] = [{"name": "locations", "label": "At", "type": "choice", "pseudo": True, "required": True, "default": None}] + out["fields"]
    for f in out["fields"]:
        if f["name"] == "kind" and hole:
            f.update(expr=call.func.id, value=None, error=None)
            continue
        if f["name"] in ("reverse", "far") and hole:
            at = _hole_points(hole[0])
            f.update(expr=("True" if at and at[f["name"]] else None), value=None, error=None, required=False)
            continue
        if f["name"] == "locations" and located:
            t = _Text(src)
            at = _hole_points(located[0])
            f.update(expr=f"*points({at['sketch']})" if at else src[t.start(located[0].args[0]):t.end(located[0].args[-1])], value=None, error=None,
                     options=[{"expr": f"*points({g['name']})", "label": f"{g['name']} ({g['points']} point{'' if g['points'] == 1 else 's'})"}
                              for g in feats[:index] if g["kind"] == "sketch" and g["name"] and g.get("points")])
            continue
        if f["name"] == "part":  # the parts this one can be in: those made before it in the file
            made = _made_before(src, stmt, feat["part"])
            f.update(expr=feat["part"], value=None, error=None,
                     options=[{"expr": n, "label": n} for n in made] + ([] if f.get("existing") else [{"expr": NEW_PART, "label": "New part"}]))
            continue
        if f["name"] in ("of", "into"):  # a mirror's part, and where its mirror image goes
            of, into, _ = _mirror_state(src, index)
            if f["name"] == "of":
                f.update(expr=of, value=None, error=None, options=[{"expr": n, "label": n} for n in _made_before(src, stmt, feat["part"])])
            else:
                f.update(expr=into, value=None, error=None, required=False,
                         options=[{"expr": None, "label": "Itself"}, {"expr": NEW_PART, "label": "New part"}])
            continue
        if f["name"] == "new_part":  # a new part's name, prefilled when New part is chosen
            base = f"{_mirror_state(src, index)[0]}_mirrored" if call.func.id == "mirror" else None
            f.update(expr=None, prefill=base if base and base.isidentifier() and _is_free(ast.parse(src), base) else _free_name(src, "part"),
                     required=False)
            continue
        arg = args.get(f["name"])
        f["expr"] = ast.get_source_segment(src, arg[0]) if arg else None
        f.update(_evaluate(f["expr"], env) if f["expr"] is not None else {"value": None, "error": None})
    if hole and not _hole_points(hole[0]):  # explicit positions: nothing to turn around
        out["fields"] = [f for f in out["fields"] if f["name"] not in ("reverse", "far")]
    for f in out["fields"]:
        if f["name"] == "about" and call.func.id == "mirror":  # the plane features before it
            f["options"] = f["options"] + [{"expr": n, "label": n} for n in _plane_names(feats[:index])]
        if f["name"] == "axis" and call.func.id == "revolve":  # lines of the sketches before it
            profile = _sketch_name(ast.get_source_segment(src, args["profiles"][0])) if "profiles" in args else None
            f["options"] = f["options"] + _axis_options(src, feats[:index], env, profile)
    return out


def feature_values(exprs):
    """Values of edited expressions {name: expr}, in the model the last read_feature saw."""
    env = globals().get("_edit_env") or _env()
    return {name: _evaluate(expr, env) for name, expr in dict(exprs).items() if isinstance(expr, str) and expr.strip()}


class _Text:
    """Source text with ast positions (line, UTF-8 byte column) turned into string offsets."""

    def __init__(self, src):
        self.src = src
        self.lines = src.splitlines(keepends=True)
        self.starts = [0]
        for line in self.lines:
            self.starts.append(self.starts[-1] + len(line))

    def at(self, line, col):
        return self.starts[line - 1] + len(self.lines[line - 1].encode()[:col].decode(errors="ignore"))

    def start(self, node):
        return self.at(node.lineno, node.col_offset)

    def end(self, node):
        return self.at(node.end_lineno, node.end_col_offset)

    def own_lines(self, node):
        """(start, end) of the whole lines `node` is alone on (apart from a comma and a comment), else None."""
        before = self.src[self.starts[node.lineno - 1]:self.start(node)]
        after = self.src[self.end(node):self.starts[node.end_lineno]].strip()
        rest = after[1:].strip() if after.startswith(",") else after
        if before.strip() or (rest and not rest.startswith("#")):
            return None
        return self.starts[node.lineno - 1], self.starts[node.end_lineno]


def _parses(code):
    try:
        ast.parse(code, mode="eval")
        return True
    except SyntaxError:
        return False


def _is_default(expr, default):
    """Does the expression equal the parameter's default? (Evaluated with build123d names only.)"""
    import build123d
    if default is inspect.Parameter.empty:
        return False
    try:
        return eval(expr, vars(build123d).copy()) == default
    except Exception:  # noqa: BLE001 - uses the part's names, so it can't be a default
        return False


def _hole_points(loc):
    """{"sketch", "reverse", "far"} of a hole at `Locations(*points(sk, reverse=…, far=…))`, else None."""
    if len(loc.args) != 1 or not isinstance(loc.args[0], ast.Starred):
        return None
    call = loc.args[0].value
    if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Name) and call.func.id == "points"
            and len(call.args) == 1):
        return None
    sketch = call.args[0]
    sketch = sketch.args[1] if _onto_calls(sketch) == [sketch] else sketch  # points(onto(lid, sk1, …))
    if not isinstance(sketch, ast.Name):
        return None
    kw = {k.arg: k.value for k in call.keywords}
    reverse = kw.get("reverse")
    return {"sketch": sketch.id, "reverse": isinstance(reverse, ast.Constant) and reverse.value is True,
            "far": ast.unparse(kw["far"]) if "far" in kw else None}


def _points_call(sketch, reverse, far):
    return f"*points({sketch}" + (", reverse=True" if reverse else "") + (f", far={far}" if far else "") + ")"


def _patch_locations(src, loc, expr):
    """A located feature's positions (the Locations arguments): another sketch's points keeps points()' flags."""
    if not expr:
        raise ValueError("The position (At) is required.")
    t = _Text(src)
    span = (t.start(loc.args[0]), t.end(loc.args[-1]))
    at, new = _hole_points(loc), ast.parse(f"f({expr})", mode="eval").body if _parses(f"f({expr})") else None
    if at and new is not None and len(new.args) == 1 and isinstance(new.args[0], ast.Starred):  # another sketch: keep the flags
        target = _hole_points(ast.parse(f"Locations({expr})", mode="eval").body)
        if target:
            return src[:span[0]] + _points_call(target["sketch"], at["reverse"], at["far"]) + src[span[1]:]
    try:
        ast.parse(f"f({expr})", mode="eval")
    except SyntaxError as e:
        raise ValueError(f"At: {e.msg} in {expr!r}") from None
    return src[:span[0]] + expr + src[span[1]:]


def _patch_hole(src, stmt, name, expr):
    """A hole's "locations" (the Locations arguments) or "kind" (switching the class rewrites just the hole call,
    keeping the arguments the new class takes and giving the ones it needs a start from the radius)."""
    loc, call = _hole_parts(stmt)
    t = _Text(src)
    span = (t.start(loc.args[0]), t.end(loc.args[-1]))
    if name in ("reverse", "far"):  # a flag of points(): rewrite the call
        at = _hole_points(loc)
        if at is None:
            raise ValueError("Only holes at a sketch's points can drill the other way or start at the far side.")
        at[name] = bool(expr and expr != "False")
        if name == "far":
            at["far"] = _part_of(src, stmt.lineno) if at["far"] else None
        return src[:span[0]] + _points_call(at["sketch"], at["reverse"], at["far"]) + src[span[1]:]
    if not expr:
        raise ValueError(f"The hole's {'position' if name == 'locations' else 'type'} is required.")
    if name == "locations":
        return _patch_locations(src, loc, expr)
    if expr not in _HOLES:
        raise ValueError(f"Unknown hole type {expr!r}.")
    if expr == call.func.id:
        return src
    old = _call_of(stmt)[2]
    exprs = {n: ast.get_source_segment(src, v[0]) for n, v in old.items()}
    try:
        r = float(eval(exprs.get("radius", "1"), globals().get("_edit_env") or _env()))
    except Exception:  # noqa: BLE001 - only a starting value
        r = 1.0
    starts = {"counter_bore_radius": _fmt(2 * r), "counter_bore_depth": _fmt(r), "counter_sink_radius": _fmt(2 * r)}
    sig = _signature(expr)
    keep = {n: e for n, e in exprs.items() if n in sig.parameters}
    for n, p in sig.parameters.items():
        if p.default is inspect.Parameter.empty and n not in keep:
            keep[n] = starts.get(n, "1")
    order = [f["name"] for f in FEATURE_TYPES["hole"]["fields"]] + list(sig.parameters)
    text = f"{expr}(" + ", ".join(f"{n}={keep[n]}" for n in dict.fromkeys(order) if n in keep) + ")"
    return src[:t.start(call)] + text + src[t.end(call):]


def _patch_one(src, index, name, expr):
    """Source with one argument of feature `index` changed, added or removed (expr None)."""
    stmt = _feature_stmt(src, index)
    if name in _PLANE_PARTS and _plane_feature(stmt, src, _plane_names(analyze(src)["features"][:index])):
        return _patch_plane(src, index, stmt, name, expr)
    if _hole_parts(stmt) and name in ("kind", "locations", "reverse", "far"):
        return _patch_hole(src, stmt, name, expr)
    if name == "locations" and _located_parts(stmt):  # any call at positions (#35)
        return _patch_locations(src, _located_parts(stmt)[0], expr)
    call, sig, args = _call_of(stmt)
    if expr is None and name not in sig.parameters and _hole_parts(stmt):
        return src  # a field of another hole type, hidden in the dialog
    if name not in sig.parameters:
        raise ValueError(f"{call.func.id}() has no argument '{name}'.")
    param = sig.parameters[name]
    if expr is not None:
        expr = expr.strip()
        try:
            ast.parse(expr, mode="eval")
        except SyntaxError as e:
            raise ValueError(f"{name}: {e.msg} in {expr!r}") from None
        if _is_default(expr, param.default):
            expr = None
    t = _Text(src)
    arg = args.get(name)
    items = sorted([a for a in call.args] + list(call.keywords), key=lambda n: (n.lineno, n.col_offset))
    if expr is None:
        if not arg:
            return src
        value, whole, keyword = arg
        later_positional = [a for a in call.args if t.start(a) > t.start(whole)]
        if later_positional:  # removing it would shift the others: write the default instead
            d = _default_expr(param.default) if param.default is not None else "None"
            if d is None:
                raise ValueError(f"'{name}' can't be removed here; give it a value.")
            return src[:t.start(value)] + d + src[t.end(value):]
        if param.default is inspect.Parameter.empty:
            raise ValueError(f"'{name}' is required.")
        i = items.index(whole)
        span = t.own_lines(whole)
        if span and len(items) > 1:
            a, b = span
        elif i > 0:
            a, b = t.end(items[i - 1]), t.end(whole)
        elif len(items) > 1:
            a, b = t.start(whole), t.start(items[1])
        else:
            a, b = t.start(whole), t.end(whole)
        return src[:a] + src[b:]
    if arg:
        value = arg[0]
        return src[:t.start(value)] + expr + src[t.end(value):]
    new = f"{name}={expr}"
    if not items:
        at = src.index("(", t.end(call.func)) + 1
        return src[:at] + new + src[at:]
    last = items[-1]
    end = t.end(last)
    if t.own_lines(last) and last.lineno > call.lineno:  # one argument per line: add a line
        indent = t.lines[last.lineno - 1][: len(t.lines[last.lineno - 1]) - len(t.lines[last.lineno - 1].lstrip())]
        line_end = t.starts[last.end_lineno] - 1  # before the newline
        has_comma = src[end:line_end].lstrip().startswith(",")
        head = src[:end] + ("" if has_comma else ",") + src[end:line_end]
        return head + f"\n{indent}{new}{',' if has_comma else ''}" + src[line_end:]
    return src[:end] + f", {new}" + src[end:]


def patch_feature(src, index, kind, changes):
    """Source with feature `index`'s arguments changed: {name: expression, or None to remove}.
    Only the changed arguments' text is touched. Refuses if the feature is no longer of `kind`.
    An extrude's or revolve's "part" (a part's name, or NEW_PART with "new_part" its name) moves it (_change_part)."""
    before = analyze(src)["features"]
    if index >= len(before) or before[index]["kind"] != kind or before[index]["tier"] == "code":
        raise ValueError("The file changed: this feature isn't there any more. Close the dialog and try again.")
    if kind in ("mate", "place"):
        return _patch_mate(src, index, kind, changes, before)
    out, brought = _plain(src, index)
    pair = _pair_of(out, index) if brought else None
    changes = {k: v if isinstance(v, str) else None for k, v in dict(changes).items()}  # JS null arrives as JsNull
    mirror = {k: changes.pop(k) for k in ("of", "into") if k in changes} if kind == "mirror" else None
    if mirror is not None and (mirror or changes.get("new_part") is not None):
        mirror["new_part"] = changes.pop("new_part", None)
    part, new_part = changes.pop("part", None), changes.pop("new_part", None)
    for name in sorted(changes, key=lambda n: n != "kind"):  # a hole's type first: the other fields follow it
        out = _patch_one(out, index, name, changes[name])
    if mirror:
        out = _patch_mirror(out, index, mirror)
    elif kind in ("fillet", "chamfer") and changes.get("objects"):  # the part follows its edges
        target = _part_of_expr(out, changes["objects"], before[index]["part"])
        if target:
            out = _change_part(out, index, target, False)
    if new_part is not None and part in (None, NEW_PART):
        out = _change_part(out, index, new_part.strip(), True)
    elif part is not None and part != NEW_PART:
        out = _change_part(out, index, part.strip(), False)
    elif part == NEW_PART:
        raise ValueError("Name the new part.")
    try:
        if brought and _pair_of(out, index) == pair:  # still between the same parts: the remembered mates stay
            out = _bring(out, index, *brought)
        out = _ensure_caad_imports(out)
        after = analyze(out)["features"]
    except SyntaxError as e:
        raise ValueError(f"The change would break the code ({e.msg}); nothing was written.") from None
    if len(after) != len(before) or after[index]["kind"] != kind:
        raise ValueError("The change would alter other features; nothing was written.")
    if new_part is not None and part in (None, NEW_PART) and kind in ("extrude", "revolve"):  # drawn on a part: attached to it
        out = _fasten_new_part(out, index, new_part.strip())
    return out


# A sketch of one part extruded, revolved or drilled into another (docs/08, Sketches on parts that move): the code
# brings it there with onto(), which remembers where the mates were. Dialogs and edits work on the plain feature.
_ONTO_KINDS = ("extrude", "revolve", "hole")


def _plain(src, index):
    """(source with feature `index` without its onto() calls, (on, at) as code of the first one or None)."""
    if analyze(src)["features"][index]["kind"] not in _ONTO_KINDS:
        return src, None
    calls = _onto_calls(_feature_stmt(src, index))
    if not calls:
        return src, None
    kw = {k.arg: ast.get_source_segment(src, k.value) for k in calls[0].keywords}
    return _replaced(src, [(c, ast.get_source_segment(src, c.args[1])) for c in calls]), (kw.get("on"), kw.get("at"))


def _pair_of(src, index):
    """(the part that a plain feature's sketch or faces are on, its own part); "" for a sketch on XY, XZ or YZ, None
    when the code doesn't tell."""
    feats = analyze(src)["features"]
    part, stmt = feats[index]["part"], _feature_stmt(src, index)
    hole, found = _hole_parts(stmt), _call_of(stmt)
    at = _hole_points(hole[0]) if hole else None
    arg = found[2].get(FEATURE_TYPES[found[0].func.id]["sketch_arg"]) if found and not hole else None
    expr = ast.get_source_segment(src, arg[0]) if arg else None
    sketch = at["sketch"] if at else _sketch_name(expr) if expr else None
    if sketch:
        return next((g["on"] or "" for g in feats[:index] if g["kind"] == "sketch" and g["name"] == sketch), None), part
    try:
        return (_part_of_expr(src, expr, None) if expr else None), part
    except ValueError:  # faces of several parts
        return None, part


def _bring(src, index, on, at):
    """Source with plain feature `index`'s sketch or faces brought to its part by onto(); with them what goes along:
    an extrude's direction from its sketch, a revolve's axis (unless it is the part's own)."""
    part, stmt = analyze(src)["features"][index]["part"], _feature_stmt(src, index)
    call = lambda x: f"onto({part}, {x}, on={on}" + (f", at={at}" if at else "") + ")"  # noqa: E731
    seg = lambda n: ast.get_source_segment(src, n)  # noqa: E731
    hole = _hole_parts(stmt)
    if hole:
        sketch = hole[0].args[0].value.args[0]
        return _replaced(src, [(sketch, call(seg(sketch)))])
    found, _, args = _call_of(stmt)
    if found.func.id == "revolve" and "axis" not in args:
        return _bring(_patch_raw(src, index, "axis", "Axis.Z"), index, on, at)
    thing = args[FEATURE_TYPES[found.func.id]["sketch_arg"]][0]
    edits = [(thing, call(seg(thing)))]
    if "dir" in args:
        edits += [(n, call(seg(n))) for n in ast.walk(args["dir"][0]) if isinstance(n, ast.expr) and seg(n) == seg(thing)]
    if "axis" in args and part not in {n.id for n in ast.walk(args["axis"][0]) if isinstance(n, ast.Name)}:
        edits.append((args["axis"][0], call(seg(args["axis"][0]))))
    return _replaced(src, edits)


def _patch_raw(src, index, name, expr):
    """Source with a keyword added at the end of a call feature, also when it is the default."""
    call = _call_of(_feature_stmt(src, index))[0]
    last = max([*call.args, *call.keywords], key=lambda n: (n.end_lineno, n.end_col_offset))
    end = _Text(src).end(last)
    return src[:end] + f", {name}={expr}" + src[end:]


def _is_still(loc):
    return all(abs(v - (i % 5 == 0)) < 1e-6 for i, v in enumerate(_matrix(loc)))


def _remember(ns, source, part):
    """What onto() needs to bring something on part `source` ("": a sketch on XY, XZ or YZ) to `part` as they are in
    `ns` (see _posed): (on, at) as code, or None when the parts are as drawn relative to each other."""
    import caad
    solved = caad.solve_mates(ns)
    pos, by = solved["placements"], solved["by"]
    if part not in pos or source and source not in pos:
        return None
    if not source:  # in space: as if on the fixed part that `part` is attached to
        source = part
        while source in by:
            source = by[source][1]
        if not _is_still(pos[source]):
            raise ValueError(f"{source} has been moved with place(), and the sketch is on no part: draw it on a face instead.")
    if _is_still(pos[source].inverse() * pos[part]):
        return None
    way = caad._path(ns["__caad_mates__"]["mates"], source, part)
    if way is None:
        raise ValueError(f"{part} and {source} have moved and no mates join them: mate them first (M).")
    at = []
    for m, _ in way:
        if m.kind != "fastened":
            if not m._name:
                raise ValueError(f"Give the mate {m!r} a name in the code first: <name> = {m.kind}(...).")
            at.append(f"{m._name}: " + (f"({_fmt6(m.x)}, {_fmt6(m.y)})" if m.kind == "planar" else _fmt6(m.value)))
    return source, "{" + ", ".join(at) + "}" if at else None


def _fmt6(v):
    return f"{round(v, 6) + 0.0:.6f}".rstrip("0").rstrip(".")


def _posed(ns, pose):
    """`ns` with copies of its mates that know their `_name`, at the values in `pose` {name: value}."""
    import caad
    import copy
    rec = ns.get("__caad_mates__") or {"mates": [], "places": {}}
    names, mates = {id(v): k for k, v in ns.items() if isinstance(v, caad.Mate)}, []
    for m in rec["mates"]:
        name = names.get(id(m))
        m = caad._at_value(m, pose[name]) if name in pose else copy.copy(m)
        m._name = name
        mates.append(m)
    return {**ns, "__caad_mates__": {**rec, "mates": mates}}


def _pose(ns, src, index):
    """Where the mates were when feature `index` was made, as its onto() remembers: {name: value}. A sketch: as its own
    c.project(onto(…)) or the first feature that brings it to another part does. Editing it shows the parts so."""
    feats = analyze(src)["features"]
    if not isinstance(index, int) or not 0 <= index < len(feats):
        return {}
    nodes = [s for s, _, _ in _feature_nodes(ast.parse(src))]
    look = [index]
    if feats[index]["kind"] == "sketch" and feats[index]["name"]:
        look += [g["index"] for g in feats[index + 1:] if feats[index]["name"] in g["refs"] and g["kind"] in _ONTO_KINDS]
    for i in look:
        out = {}
        for c in _onto_calls(nodes[i]):
            at = next((k.value for k in c.keywords if k.arg == "at"), None)
            for k, v in zip(at.keys, at.values) if isinstance(at, ast.Dict) else ():
                try:
                    if isinstance(k, ast.Name) and k.id in ns:
                        out.setdefault(k.id, eval(compile(ast.Expression(v), "<at>", "eval"), dict(ns)))  # noqa: S307 - the user's own code
                except Exception:  # noqa: BLE001 - only for showing
                    pass
        if out or _onto_calls(nodes[i]):
            return out
    return {}


def _before(src, index, filename):
    """The names as they are before feature `index`: the latest run's when it ran the same code up to there."""
    tree = _truncate(src, filename, index - 1)
    cur = globals().get("_current") or {}
    if cur.get("ran") and cur["ran"][1] in (index - 1, index) and ast.dump(_truncate(cur["ran"][0], filename, index - 1)) == ast.dump(tree):
        return cur["ns"]
    ns = {"__name__": "__caad__", "__file__": filename}
    with _InProject():
        exec(compile(tree, filename, "exec"), ns)
    return ns


def place_onto(src, index, was=None, filename="part.py"):
    """After feature `index` was made or changed (`was`: the source before the change): when its sketch is on another
    part, that has moved relative to its own, it is brought there with onto(), so that the material is where you see
    the sketch. Nothing changes for a feature between the same parts as before, nor for a new part's first feature."""
    feats = analyze(src)["features"]
    f = feats[index]
    if f["kind"] not in _ONTO_KINDS or f["tier"] != "type" or _onto_calls(_feature_stmt(src, index)):
        return src
    pair = _pair_of(src, index)
    source, part = pair
    if source is None or source == part or not any(g["part"] == part and g["kind"] not in ("sketch", "plane", "mate", "place") for g in feats[:index]):
        return src
    if isinstance(was, str):
        old = analyze(was)["features"]
        if index < len(old) and old[index]["kind"] == f["kind"] and _pair_of(_plain(was, index)[0], index) == pair:
            return src
    try:
        ns = _posed(_before(src, index, filename), {})
    except Exception:  # noqa: BLE001 - the build shows the error
        return src
    brought = _remember(ns, source, part)
    return _ensure_caad_imports(_bring(src, index, *brought)) if brought else src


def onto_expr(expr, part, on):
    """An edge of `part` for c.project in a sketch on part `on` (None: on XY, XZ or YZ), where the view shows it."""
    cur = globals().get("_current") or {}
    if not part or part == on or not cur.get("ns"):
        return expr
    ns = _posed(cur["ns"], cur.get("pose") or {})
    if on:
        brought = _remember(ns, part, on)
        return f"onto({on}, {expr}, on={part}" + (f", at={brought[1]}" if brought[1] else "") + ")" if brought else expr
    brought = _remember(ns, "", part)  # the sketch is as if on the fixed part
    return f"onto({brought[0]}, {expr}, on={part}" + (f", at={brought[1]}" if brought[1] else "") + ")" if brought else expr


_PART_KINDS = ("extrude", "revolve", "mirror", "hole", "fillet", "chamfer")  # features that can change part


def _made_before(src, stmt, own):
    """The parts a feature can be in: those made before it in the file, and its own."""
    return [n for b, n, new in _part_blocks(ast.parse(src)) if new and (b.lineno < stmt.lineno or n == own)]


def _part_of_expr(src, expr, own):
    """The part an expression is about (`base.edges()…`, `Plane(base.faces()…)`): the one part it names, or None
    when it names none. Several parts: a ValueError (a fillet or chamfer works on one part)."""
    parts = {p["name"] for p in analyze(src)["parts"]}
    try:
        named = {n.id for n in ast.walk(ast.parse(expr, mode="eval")) if isinstance(n, ast.Name)} & parts
    except SyntaxError:
        return None
    if len(named) > 1:
        raise ValueError(f"Those are edges of {', '.join(sorted(named))}: select edges of one part (a fillet or chamfer works on one part).")
    return next(iter(named), None)


def _mirror_state(src, index):
    """A mirror's (of, into, its part): `of` the part it mirrors (`mirror(<of>.part)`, or the part it's in), else
    its objects as code; `into` None when it adds to the part it mirrors (no objects), else the part it's in."""
    stmt = _feature_stmt(src, index)
    own = analyze(src)["features"][index]["part"]
    found = _call_of(stmt)
    arg = found[2].get("objects") if found else None
    obj = ast.get_source_segment(src, arg[0]) if arg and not _is_none(arg[0]) else None
    m = re.fullmatch(r"(\w+)\.part", obj or "")
    return (m.group(1) if m else obj or own), (own if obj else None), own


def _patch_mirror(src, index, change):
    """Source with a mirror's "of" (a part), "into" (None: itself, NEW_PART with "new_part" its name, or a part) changed:
    itself is `mirror(about=…)` in that part's block; elsewhere `mirror(<of>.part, about=…)` in the other part's block."""
    of, into, own = _mirror_state(src, index)
    of = change.get("of", of) or own
    into = change.get("into", into)
    new_part = (change.get("new_part") or "").strip()
    if new_part:
        into = NEW_PART
    elif into == NEW_PART:
        raise ValueError("Name the new part.")
    parts = [p["name"] for p in analyze(src)["parts"]]
    is_part = of in parts
    target = (of if is_part else own) if into is None else new_part if into == NEW_PART else into
    objects = None if target == of else f"{of}.part" if is_part else of
    stmt = _feature_stmt(src, index)
    call, _, args = _call_of(stmt)
    if objects and "objects" not in args:  # first, as mirror's own first argument: mirror(base.part, about=…)
        t = _Text(src)
        at = src.index("(", t.end(call.func)) + 1
        src = src[:at] + objects + (", " if call.args or call.keywords else "") + src[at:]
    else:
        src = _patch_one(src, index, "objects", objects)
    if into == NEW_PART:
        return _change_part(src, index, new_part, True)
    return _change_part(src, index, target, False) if target != own else src


def _change_part(src, index, part, new):
    """Source with feature `index` (an extrude, revolve, mirror, hole, fillet or chamfer) in part `part` instead, at
    the same place in the timeline (docs/08): a new part's block (`new`; extrude, revolve and mirror), else
    `with <part>:`. Its sketch goes along when it is the feature just before it, in the same block, and nothing else
    uses it: a part's sketches are in its block."""
    feats = analyze(src)["features"]
    f = feats[index]
    if f["kind"] not in _PART_KINDS:
        raise ValueError("Only an extrude, revolve, mirror, hole, fillet or chamfer can change part.")
    if new and f["kind"] not in ("extrude", "revolve", "mirror"):
        raise ValueError(f"A {f['kind']} works on a part made before it: it can't make a new part.")
    if not new and part == f["part"]:
        return src
    if "pending" in f:
        raise ValueError("Without a sketch it uses its part's pending sketches: choose its sketch or faces first, then the part.")
    nodes = _feature_nodes(ast.parse(src))
    stmt, block, _ = nodes[index]
    call = _call_of(stmt)
    sketch_arg = FEATURE_TYPES[f["kind"]].get("sketch_arg")
    arg = call[2].get(sketch_arg) if call and sketch_arg else None
    hole = _hole_parts(stmt)
    at = _hole_points(hole[0]) if hole else None
    sketch = _sketch_name(ast.get_source_segment(src, arg[0])) if arg else at["sketch"] if at else None
    prev = feats[index - 1] if index > 0 else None
    if (sketch and prev and prev["name"] == sketch and prev["kind"] == "sketch" and nodes[index - 1][1] is block
            and not any(sketch in g["refs"] for g in feats if g["index"] not in (index - 1, index))):
        try:
            return _move_to_part(src, index - 1, index, part, new)
        except _WouldEmpty:  # the sketch stays, so its part keeps a feature
            pass
    return _move_to_part(src, index, index, part, new)


class _WouldEmpty(ValueError):
    pass


def _move_to_part(src, first, last, part, new):
    """Source with features first..last (statements in a row in one block) in part `part`, at the same place in the
    timeline. They go into a block of their own (`with BuildPart() as part:` when `new`, else `with part:`), or the
    neighbouring block when that is `part`'s. The block they leave is split around them: `with <its part>:` again for
    the rest. Refused when it would leave a part without features, or `part` isn't made before them."""
    tree = ast.parse(src)
    blocks = _part_blocks(tree)
    nodes = _feature_nodes(tree)
    moved = [s for s, _, _ in nodes[first:last + 1]]
    block, own = nodes[first][1], nodes[first][2]
    if any(b is not block for _, b, _ in nodes[first:last + 1]):
        raise ValueError("Those features are in different blocks: move them in the code.")
    if new:
        _check_new_name(tree, part)
    else:
        made = next((b for b, n, isnew in blocks if isnew and n == part), None)
        if made is None:
            raise ValueError(f"There is no part {part} in this file.")
        if made.lineno > moved[0].lineno:
            raise ValueError(f"{part} is made later in the file: a feature can only go into a part made before it.")
    body = block.body
    i0, i1 = body.index(moved[0]), body.index(moved[-1])
    pre, post = body[:i0], body[i1 + 1:]
    creates = next(isnew for b, _, isnew in blocks if b is block)
    if not pre and not post and creates:
        raise _WouldEmpty(f"That would leave {own} without features: move them in the code.")

    lines = [ln if ln.endswith("\n") else ln + "\n" for ln in src.splitlines(True)]
    seg = lambda a, b: "".join(lines[a:b])  # noqa: E731 - 0-based lines [a, b)
    indent_of = lambda blk: lines[blk.body[0].lineno - 1][:blk.body[0].col_offset]  # noqa: E731
    indent = indent_of(block)

    def reindent(text, to):
        return "".join(to + ln[len(indent):] if ln.startswith(indent) else ln for ln in text.splitlines(True))

    def trim(text):
        out = text.splitlines(True)
        while out and not out[0].strip():
            out.pop(0)
        while out and not out[-1].strip():
            out.pop()
        return "".join(out)

    # The moved statements' lines, with the comment lines right above them.
    head_end = max(max(i.context_expr.end_lineno, i.optional_vars.end_lineno if i.optional_vars else 0) for i in block.items)
    start, floor = moved[0].lineno - 1, pre[-1].end_lineno if pre else head_end
    while start - 1 >= floor and lines[start - 1].strip().startswith("#"):
        start -= 1
    end = moved[-1].end_lineno
    text = trim(seg(start, end))
    rest = trim(seg(end, block.end_lineno))  # the features after them
    at = tree.body.index(block)
    before = tree.body[at - 1] if at > 0 else None
    after = tree.body[at + 1] if at + 1 < len(tree.body) else None
    is_target = lambda node: not new and any(b is node and n == part for b, n, _ in blocks)  # noqa: E731
    target = f"with BuildPart() as {part}:\n" if new else f"with {part}:\n"
    again = seg(block.lineno - 1, head_end) if creates else f"with {own}:\n"  # the block's start, for the features after
    a, b = block.lineno - 1, block.end_lineno  # the lines replaced
    if not pre:  # before the block: at the end of the part's block just before it, or a block of their own
        if is_target(before):
            a = before.lineno - 1
            out = trim(seg(a, before.end_lineno)) + "\n" + reindent(text, indent_of(before))
            out += seg(before.end_lineno, block.lineno - 1) if post else ""
        else:
            out = target + text + ("\n" if post else "")
        if post:
            out += again + rest
    else:
        out = trim(seg(block.lineno - 1, start))  # the block's start and the features before
        if not post and is_target(after):  # at the start of the part's block just after it
            b = after.end_lineno
            first_line = after.body[0].lineno - 1
            out += seg(block.end_lineno, first_line) + reindent(text, indent_of(after)) + "\n" + seg(first_line, b)
        else:
            out += "\n" + target + text + ("\n" + f"with {own}:\n" + rest if post else "")
    result = seg(0, a) + out + seg(b, len(lines))
    was, now = analyze(src)["features"], analyze(result)["features"]
    if len(now) != len(was) or any(g["part"] != (part if first <= g["index"] <= last else w["part"]) for g, w in zip(now, was)):
        raise ValueError("Moving it would change the timeline: move it in the code.")
    return result


def _free_sketch_name(src):
    used = {n.id for n in ast.walk(ast.parse(src)) if isinstance(n, ast.Name)}
    return next(f"sk{i}" for i in range(1, 10000) if f"sk{i}" not in used)


def _create(kind, params):
    """Canonical code for a new call feature: the sketch or edges positional, the rest as keywords
    in the order of the dialog's fields; arguments at their defaults are left out."""
    sig = _signature(kind)
    if sig is None:
        raise ValueError(f"Unknown feature type '{kind}'.")
    fields = [f for f in _fields(kind, sig) if not f.get("pseudo")]
    params = {k: v for k, v in dict(params).items() if isinstance(v, str) and v.strip()}
    for name in params:
        if name not in sig.parameters:
            raise ValueError(f"{kind}() has no argument '{name}'.")
    first = fields[0]["name"] if fields and fields[0]["type"] in ("sketch", "edges", "faces") else None
    args = [params[first]] if first in params else []
    for f in fields:
        v = params.get(f["name"])
        if f["name"] != first and v is not None and not _is_default(v, sig.parameters[f["name"]].default):
            args.append(f"{f['name']}={v}")
    return [f"{kind}({', '.join(args)})"]


def _ensure_import(src, module, name, asname=None):
    """Source with `from module import name` (`as asname`): added to the file's `from module import …` line if it has
    one, else as a new line after the file's imports."""
    tree = ast.parse(src)
    for n in ast.walk(tree):
        if isinstance(n, ast.ImportFrom) and n.module == module and any((a.name == name and a.asname == asname) or a.name == "*" for a in n.names):
            return src
    item = f"{name} as {asname}" if asname else name
    line = next((n for n in tree.body if isinstance(n, ast.ImportFrom) and n.module == module and n.lineno == n.end_lineno), None)
    if line is not None:
        t = _Text(src)
        names = ", ".join([ast.get_source_segment(src, a) for a in line.names] + [item])
        return src[:t.start(line)] + f"from {module} import {names}" + src[t.end(line):]
    imports = [n for n in tree.body if isinstance(n, (ast.Import, ast.ImportFrom))]
    lines = src.splitlines(True)
    at = imports[-1].end_lineno if imports else 0
    if at and not lines[at - 1].endswith("\n"):
        lines[at - 1] += "\n"
    lines.insert(at, f"from {module} import {item}\n")
    return "".join(lines)


def _drills_away(src, after, sketch, filename="part.py"):
    """Would a hole at the sketch's first point drill away from the part (so it should drill the other way)?
    Checked against the part as it is at `after`: is the material on the drilling side or the other one?"""
    try:
        import caad
        from build123d import Plane
        ns = {"__name__": "__caad__", "__file__": filename}
        upto = None if after is None else after
        with _InProject():
            exec(compile(_truncate(src, filename, upto), filename, "exec"), ns)
        part = ns[_insert_target(ast.parse(src), after)[2]].part
        plane = Plane(caad.points(ns[sketch])[0])
        step = 0.01
        into = part.is_inside(plane.origin - plane.z_dir * step)
        other = part.is_inside(plane.origin + plane.z_dir * step)
        return other and not into
    except Exception:  # noqa: BLE001 - only a default: keep the plain direction
        return False


def _insert_target(tree, after):
    """Where a new feature after feature `after` goes (None: at the end, -1: first): (part block, position in it
    to insert after, -1 for its start, part name). It joins the part of the feature it follows."""
    nodes = _feature_nodes(tree)
    if after is not None and after < 0:
        block, name, _ = _part_blocks(tree)[0]
        return block, -1, name
    i = len(nodes) - 1 if after is None else min(after, len(nodes) - 1)
    stmt, block, name = nodes[i]
    if block is None:  # after a mate row: the part of the nearest feature before it, in a `with <part>:` after the row
        name = next((p for _, b, p in reversed(nodes[:i]) if b is not None), None)
        return None, stmt, name
    return block, block.body.index(stmt), name


def insert_feature(src, after, kind, params):
    """Source with a new feature after feature `after` (None: at the end, -1: first), in canonical form.
    A sketch gets the next free name `skN`; params are {"plane": expr, "body": [lines]} for a sketch,
    {"base", "offset", "rx", "ry", "rz"} for a plane (named `plN`), else the call's arguments as expressions.
    Returns {src, index, name}."""
    tree = ast.parse(src)
    if not _part_blocks(tree):
        raise ValueError("This file has no `with BuildPart()` block to add to.")
    params = dict(params)
    after = after if isinstance(after, int) else None  # JS null arrives as JsNull
    part = params.pop("part", None)
    part = part.strip() if isinstance(part, str) and part.strip() else None
    if not part and kind in ("extrude", "revolve"):  # the part its sketch is on, or whose faces it extrudes
        expr = params.get(FEATURE_TYPES[kind]["sketch_arg"])
        sketch = _sketch_name(expr) if isinstance(expr, str) else None
        try:
            part = _sketch_part(src, sketch) if sketch else _part_of_expr(src, expr, None) if isinstance(expr, str) else None
        except ValueError:  # faces of several parts
            part = None
    if not part and kind in ("fillet", "chamfer", "mirror"):  # the part of its edges, or of the face it mirrors about
        expr = params.get("objects" if kind != "mirror" else "about")
        part = _part_of_expr(src, expr, None) if isinstance(expr, str) else None
    if not part and kind == "hole":  # the part of the face its sketch is on, else the sketch's part
        at = params.get("locations")
        target = _hole_points(ast.parse(f"Locations({at})", mode="eval").body) if isinstance(at, str) and _parses(f"Locations({at})") else None
        part = _sketch_part(src, target["sketch"]) if target else None
    name = None
    if kind == "sketch" and any("Constrained()" in line for line in params.get("body") or []):
        src = _ensure_import(src, "caad", "Constrained")
    if kind == "sketch":
        name = _free_sketch_name(src)
        body = list(params.get("body") or ["pass"])
        lines = [f"with BuildSketch({params.get('plane') or 'Plane.XY'}, mode=Mode.PRIVATE) as {name}:"]
        lines += ["    " + line for line in body]
    elif kind == "hole":
        cls, at = params.pop("kind", None) or "Hole", params.pop("locations", None)
        if not at:
            raise ValueError("A hole needs a position (locations).")
        target = _hole_points(ast.parse(f"Locations({at})", mode="eval").body)
        if target and _drills_away(src, after, target["sketch"]):
            at = _points_call(target["sketch"], True, None)
        lines = [f"with Locations({at}):", "    " + _create(cls, params)[0]]
        if "points(" in at:
            src = _ensure_import(src, "caad", "points")
    elif kind == "plane":
        feats = analyze(src)["features"]
        planes = _plane_names(feats if after is None else feats[:after + 1])
        parts = {k: v.strip() if isinstance(v, str) and v.strip() and not (k != "base" and _is_zero(v)) and v.strip() != "False" else None
                 for k, v in ((k, params.get(k)) for k in _PLANE_PARTS)}
        base = parts["base"] or "Plane.XY"
        on = _plane_parts(ast.parse(base, mode="eval").body, base, planes) if _parses(base) else None
        if not on or on["base"] != base:
            raise ValueError(f"A plane can't be on {base!r}: use XY, XZ, YZ, a flat face (Plane(face)) or an earlier plane.")
        name = _free_name(src, "pl")
        lines = [f"{name} = {_plane_expr({**parts, 'base': base})}"]
    else:
        lines = _create(kind, params)
    placed = _place(src, after, lines)
    if part and kind in _PART_KINDS and part != analyze(placed["src"])["features"][placed["index"]]["part"]:
        placed["src"] = _change_part(placed["src"], placed["index"], part, False)
    if kind in ("sketch", "plane"):  # into the part it is on (docs/08)
        f = analyze(placed["src"])["features"][placed["index"]]
        if f["on"] and f["on"] != f["part"]:
            try:
                placed["src"] = _move_to_part(placed["src"], placed["index"], placed["index"], f["on"], False)
            except ValueError:  # it would empty a part's block: it stays where it was put
                pass
    return {**placed, "name": name}


def _sketch_part(src, sketch):
    """The part a sketch is about: the part it is on (`BuildSketch(base.faces()…)`), else its block's."""
    return next((f["on"] or f["part"] for f in analyze(src)["features"] if f["kind"] == "sketch" and f["name"] == sketch), None)


def _place(src, after, lines):
    """Source with the statement `lines` as a new feature after feature `after` (None: at the end, -1: first), in the
    part of the feature it follows: {src, index}."""
    t = _Text(src)
    tree = ast.parse(src)
    nodes = _feature_nodes(tree)
    block, pos, part = _insert_target(tree, after)
    blank = lambda i: i >= len(t.lines) or not t.lines[i].strip()  # 0-based line index; past the end counts as blank
    if block is None:  # after a mate row: `with <part>:` and the feature, after the row
        if not part:
            raise ValueError("There is no part before this mate to add the feature to.")
        text = f"\nwith {part}:\n" + "".join("    " + line + "\n" for line in lines)
        a = b = t.starts[pos.end_lineno]
        if not blank(pos.end_lineno):
            text += "\n"
        if a == len(src) and src and not src.endswith("\n"):
            text = "\n" + text
        index = [s for s, _, _ in nodes].index(pos) + 1
        return {"src": _ensure_caad_imports(src[:a] + text + src[b:]), "index": index}
    first = block.body[0]
    indent = t.lines[first.lineno - 1][:first.col_offset]
    text = "".join(indent + line + "\n" for line in lines)
    n = len(block.body)
    only_pass = n == 1 and isinstance(first, ast.Pass)
    before = sum(1 for s, _, _ in nodes if s.lineno < first.lineno)  # features before the block (other blocks, mates)
    # Each new feature is its own paragraph: a blank line between it and the features around it (docs/09).
    # Existing code is never reformatted, so a blank line already there is used rather than added.
    if only_pass:
        a, b, index = t.starts[first.lineno - 1], t.starts[first.end_lineno], before
    elif pos < 0:
        a = b = t.starts[first.lineno - 1]
        index = before
        text += "\n"
    else:
        stmt = block.body[pos]
        a = b = t.starts[stmt.end_lineno]
        index = before + pos + 1
        text = "\n" + text
        if pos + 1 < n and not blank(stmt.end_lineno):
            text += "\n"
    if a == len(src) and src and not src.endswith("\n"):
        text = "\n" + text
    return {"src": _ensure_caad_imports(src[:a] + text + src[b:]), "index": index}


def delete_feature(src, index):
    """Source without feature `index`. Refused while a later feature uses it."""
    feats = analyze(src)["features"]
    if not 0 <= index < len(feats):
        raise ValueError(f"There is no feature {index}.")
    f = feats[index]
    key = f["name"] or f"sketch {index}"
    users = [g for g in feats[index + 1:] if (f["name"] and f["name"] in g["refs"]) or key in g.get("pending", [])]
    if users:
        names = "; ".join(f"{g['index'] + 1}. {g['label']}" for g in users)
        raise ValueError(f"'{f['name'] or f['label']}' is used by {names}. Change or delete {'that' if len(users) == 1 else 'those'} first.")
    stmt, block, _ = _feature_nodes(ast.parse(src))[index]
    t = _Text(src)
    a, b = t.starts[stmt.lineno - 1], t.starts[stmt.end_lineno]
    if src[a:t.start(stmt)].strip() or src[t.end(stmt):b].split("#")[0].strip():
        raise ValueError("This feature shares its line with other code: delete it in the code.")
    if block is None:  # a mate or place row: its lines go
        lines = t.lines
        out = "".join(line for i, line in enumerate(lines) if i not in _block_lines(lines, stmt)).rstrip() + "\n"
    elif len(block.body) == 1 and not any(_is_buildpart(i) for i in block.items):  # an emptied `with box:` goes
        lines = t.lines
        out = "".join(line for i, line in enumerate(lines) if i not in _block_lines(lines, block)).rstrip() + "\n"
    elif len(block.body) == 1:
        out = src[:a] + t.lines[stmt.lineno - 1][:stmt.col_offset] + "pass\n" + src[b:]
    else:
        out = src[:a] + src[b:]
    return _drop_design_imports(_tidy_part(out, f["part"]), {n.id for n in ast.walk(stmt) if isinstance(n, ast.Name)})


def _block_lines(lines, block):
    """The 0-based line numbers of a top-level block, with one blank line next to it when it stands between blanks."""
    a, e = block.lineno - 1, block.end_lineno
    out = set(range(a, e))
    if e < len(lines) and not lines[e].strip() and (a == 0 or not lines[a - 1].strip()):
        out.add(e)
    return out


def _color_rows(tree):
    """The `color(part, "orange")` rows: [(statement, part name, the colour's node)]. Not features: a part's colour
    shows on its swatch, not in the timeline (docs/08, Colours)."""
    out = []
    for n in tree.body:
        c = n.value if isinstance(n, ast.Expr) else None
        if (isinstance(c, ast.Call) and isinstance(c.func, ast.Name) and c.func.id == "color" and len(c.args) == 2
                and isinstance(c.args[0], ast.Name) and not c.keywords):
            out.append((n, c.args[0].id, c.args[1]))
    return out


def _colors(src, ns=None):
    """{part: colour} from the code's color() rows, also those a rolled-back run didn't reach: a string, or a name
    whose value is one."""
    out = {}
    try:
        tree = ast.parse(src)
    except SyntaxError:
        return out
    for _, part, node in _color_rows(tree):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            out[part] = node.value
        elif isinstance(node, ast.Name) and isinstance((ns or {}).get(node.id), str):
            out[part] = ns[node.id]
    return out


def set_color(src, part, value):
    """Source with part `part`'s colour `value` (a CSS name or "#rrggbb"; None: back to the palette's): its color()
    row changed, removed, or added after the part's block."""
    from build123d import Color
    tree = ast.parse(src)
    value = value if isinstance(value, str) and value.strip() else None
    if value is not None:
        try:
            Color(value)
        except Exception as e:  # noqa: BLE001
            raise ValueError(f"{value!r} is no colour: use a CSS colour name or #rrggbb.") from e
    row = next((r for r in _color_rows(tree) if r[1] == part), None)
    t = _Text(src)
    if row is not None:
        if value is None:
            lines = t.lines
            return "".join(x for i, x in enumerate(lines) if i not in _block_lines(lines, row[0])).rstrip() + "\n"
        return src[:t.start(row[2])] + repr(value).replace("'", '"') + src[t.end(row[2]):]
    if value is None:
        return src
    block = next((b for b, n, new in _part_blocks(tree) if new and n == part), None)
    if block is None:
        raise ValueError(f"There is no part {part} in this file.")
    lines = t.lines
    end = block.end_lineno
    text = f"color({part}, {repr(value).replace(chr(39), chr(34))})\n"
    out = "".join(lines[:end]) + ("\n" if not "".join(lines[:end]).endswith("\n") else "") + "\n" + text + "".join(lines[end:])
    return _ensure_caad_imports(out)


def _drop_mates(src, part):
    """After a delete (docs/08): when `part` has nothing left that makes a solid, its mate and place rows go with it.
    Otherwise, or when something else uses the part or one of those mates, the source as it is."""
    info = analyze(src)
    if any(p["name"] == part and p["solid"] for p in info["parts"]):
        return src
    tree = ast.parse(src)
    rows = [s for (s, _, _), f in zip(_feature_nodes(tree), info["features"])
            if f["kind"] in ("mate", "place") and part in (f["mate"]["a"], f["mate"]["b"])]
    rows += [s for s, p, _ in _color_rows(tree) if p == part]
    names = {part} | {s.targets[0].id for s in rows if isinstance(s, ast.Assign)}
    skip = {id(n) for s in rows for n in ast.walk(s)} | {id(i.context_expr) for b, _, _ in _part_blocks(tree) for i in b.items}
    if not rows or any(isinstance(n, ast.Name) and n.id in names and isinstance(n.ctx, ast.Load) and id(n) not in skip
                       for n in ast.walk(tree)):
        return src
    lines = src.splitlines(keepends=True)
    drop = set().union(*(_block_lines(lines, s) for s in rows))
    return "".join(line for i, line in enumerate(lines) if i not in drop).rstrip() + "\n"


def _tidy_part(src, part):
    """After a delete (docs/08): a part left with nothing, or with only named sketches and planes that other parts use,
    goes; each of those moves to just before its first use. Otherwise (anything else in it, its name used, or the
    file's only part) the source as it is."""
    if not part:
        return src
    src = _drop_mates(src, part)
    tree = ast.parse(src)
    info = analyze(src)
    if len(info["parts"]) < 2:
        return src
    nodes, feats = _feature_nodes(tree), info["features"]
    blocks = [b for b, name, _ in _part_blocks(tree) if name == part]
    own = [(s, f) for (s, _, p), f in zip(nodes, feats) if p == part and not isinstance(s, ast.Pass)]
    passes = sum(isinstance(s, ast.Pass) for b in blocks for s in b.body)
    heads = {id(i.context_expr) for b in blocks for i in b.items}
    if any(isinstance(n, ast.Name) and n.id == part and isinstance(n.ctx, ast.Load) and id(n) not in heads
           for n in ast.walk(tree)):
        return src
    moves = []
    for s, f in own:
        if f["kind"] not in ("sketch", "plane") or not f["name"] or f.get("implicit"):
            return src
        users = [g for g in feats if f["name"] in g["refs"]]
        if not users or any(g["part"] == part for g in users):
            return src
        moves.append((s, nodes[users[0]["index"]][0]))
    lines = src.splitlines(keepends=True)
    drop = set().union(*(_block_lines(lines, b) for b in blocks))
    insert = {}
    for s, user in moves:
        a = s.lineno - 1
        while lines[a - 1].lstrip().startswith("#"):  # its comments go along (the block's header stops this)
            a -= 1
        u = user.lineno - 1
        while lines[u - 1].lstrip().startswith("#"):
            u -= 1
        for line in lines[a:s.end_lineno]:
            if not line.strip():
                insert.setdefault(u, []).append("\n")
                continue
            cut = min(len(line) - len(line.lstrip(" ")), s.col_offset)
            insert.setdefault(u, []).append(" " * user.col_offset + line[cut:].rstrip("\n") + "\n")
    out = []
    for i, line in enumerate(lines):
        out += insert.get(i, [])
        if i not in drop:
            out.append(line)
    new = "".join(out).rstrip() + "\n"
    try:
        after = analyze(new)
    except SyntaxError:
        return src
    if part in [p["name"] for p in after["parts"]] or len(after["features"]) != len(feats) - passes \
            or sorted(f["name"] or "" for f in after["features"]) != sorted(f["name"] or "" for f in feats if f["part"] != part or f["name"]):
        return src
    return new


def _check_new_name(tree, name):
    """Refuse a new name that isn't free: not a Python name, already used in the file, or a build123d, caad or
    Python name (renaming features and parts, docs/09 and docs/08)."""
    import builtins
    import keyword
    if not name.isidentifier() or keyword.iskeyword(name) or keyword.issoftkeyword(name):
        raise ValueError(f"{name!r} isn't a Python name: letters, digits and _, not starting with a digit.")
    taken = set()
    for n in ast.walk(tree):
        if isinstance(n, ast.Name):
            taken.add(n.id)
        elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            taken.add(n.name)
        elif isinstance(n, ast.arg):
            taken.add(n.arg)
        elif isinstance(n, ast.alias):
            taken.add((n.asname or n.name).split(".")[0])
    if name in taken:
        raise ValueError(f"{name} is already used in this file.")
    import build123d
    import caad
    if hasattr(build123d, name) or hasattr(caad, name) or hasattr(builtins, name):
        raise ValueError(f"{name} is a name of {'build123d' if hasattr(build123d, name) else 'caad' if hasattr(caad, name) else 'Python'}: choose another.")


def rename_part(src, old, name):
    """Source with part `old` renamed to `name` (docs/08): its block (`as old`), `with old:` and every use of it in
    the design (`old.faces()`, `old.part`, ...); only those names change. Refused when the name isn't free, or when
    `old` is also assigned somewhere else."""
    tree = ast.parse(src)
    if old not in [n for _, n, new in _part_blocks(tree) if new]:
        raise ValueError(f"There is no part {old} in this file.")
    name = (name or "").strip()
    if name == old:
        return src
    _check_new_name(tree, name)
    nodes = [n for n in ast.walk(tree) if isinstance(n, ast.Name) and n.id == old]
    stores = sorted((n for n in nodes if isinstance(n.ctx, (ast.Store, ast.Del))), key=lambda n: (n.lineno, n.col_offset))
    if len(stores) > 1:
        raise ValueError(f"{old} is assigned again on line {stores[1].lineno}: rename it in the code.")
    t = _Text(src)
    out = src
    for a, b in sorted({(t.start(n), t.end(n)) for n in nodes}, reverse=True):
        out = out[:a] + name + out[b:]
    before, after = analyze(src), analyze(out)
    if [p["name"] for p in after["parts"]] != [name if p["name"] == old else p["name"] for p in before["parts"]] \
            or len(after["features"]) != len(before["features"]):
        raise ValueError("Renaming would change the timeline: rename it in the code.")
    return out


def rename_feature(src, index, name, old=None):
    """Source with feature `index`'s name (`as sk1`, `pl1 = ...`) changed to `name`, and every later use of it
    (`sk1.sketch`, `points(sk1)`, `Plane(pl1)`, ...): only those names change, nothing else (docs/09).
    Refused when the name isn't free: a Python keyword, used in the file, or a build123d, caad or Python name.
    `old`, when given, is the name the caller saw: refused if the feature no longer has it (the file changed)."""
    feats = analyze(src)["features"]
    if not 0 <= index < len(feats):
        raise ValueError(f"There is no feature {index}.")
    seen, old, name = old, feats[index]["name"], (name or "").strip()
    if not old:
        raise ValueError("This feature has no name to rename.")
    if isinstance(seen, str) and seen != old:
        raise ValueError(f"The file changed: feature {index + 1} is {old} now, not {seen}. Try again.")
    if name == old:
        return src
    tree = ast.parse(src)
    _check_new_name(tree, name)
    stmt = _feature_nodes(tree)[index][0]
    start = (stmt.lineno, stmt.col_offset)
    inside = lambda n: start <= (n.lineno, n.col_offset) and (n.end_lineno, n.end_col_offset) <= (stmt.end_lineno, stmt.end_col_offset)
    nodes = [n for n in ast.walk(tree) if isinstance(n, ast.Name) and n.id == old and (n.lineno, n.col_offset) >= start]
    again = [n for n in nodes if isinstance(n.ctx, (ast.Store, ast.Del)) and not inside(n)]
    if again:
        raise ValueError(f"{old} is assigned again on line {again[0].lineno}: rename it in the code.")
    t = _Text(src)
    out = src
    for a, b in sorted({(t.start(n), t.end(n)) for n in nodes}, reverse=True):
        out = out[:a] + name + out[b:]
    after = analyze(out)["features"]
    if len(after) != len(feats) or after[index]["name"] != name:
        raise ValueError("Renaming would change the timeline: rename it in the code.")
    return out


# --- Mates (docs/08): top-level rows that join two parts, and place rows that move a free part ------------------

_MATE_TYPES = _choices(("fastened", "Fastened"), ("revolute", "Revolute"), ("slider", "Slider"), ("planar", "Planar"))
_MATE_VALUE = {"revolute": ("angle", "°"), "slider": ("position", " mm")}


def _mate_label(name, m):
    """"lid_hinge · Revolute box ↔ lid · 60°" for a mate as run (caad.Mate)."""
    text = f"{m.kind.capitalize()} {m.a} ↔ {m.b}"
    if m.kind in _MATE_VALUE:
        text += f" · {round(m.value, 3) + 0.0:g}{_MATE_VALUE[m.kind][1]}"
    elif m.kind == "planar":
        text += f" · {round(m.x, 3) + 0.0:g}, {round(m.y, 3) + 0.0:g} mm"
    return f"{name} · {text}" if name else text


def _mate_info(stmt, src, parts):
    """Tier, kind ("mate" or "place"), name and label of a mate or place row; None for other top-level code.
    "mate": {type, a, b} with the parts its arguments name (read from the code: a mate's selectors name their part)."""
    call = _mate_call(stmt)
    if call is None:
        return None
    found = _call_of(stmt)
    args = (found[2] if found else None) or {}
    seg = lambda key: " ".join((ast.get_source_segment(src, args[key][0]) or "").split()) if key in args else None  # noqa: E731

    def part(key):
        node = args[key][0] if key in args else None
        return next((n.id for n in ast.walk(node) if isinstance(n, ast.Name) and n.id in parts), None) if node else None

    kind = call.func.id
    if kind == "place":
        p = part("part")
        state = {"True": " · fixed", "False": " · free"}.get(seg("fixed"), "")
        label = f"Place {p or '?'}{' · moved' if seg('location') and seg('location') != 'None' else ''}{state}"
        return {"tier": "type", "kind": "place", "label": lambda pending: label, "mate": {"type": "place", "a": p, "b": None}}
    name = stmt.targets[0].id if isinstance(stmt, ast.Assign) else None
    a, b = part("a"), part("b")
    text = f"{kind.capitalize()} {a or '?'} ↔ {b or '?'}"
    if kind in _MATE_VALUE:
        key, unit = _MATE_VALUE[kind]
        text += f" · {seg(key) or '0'}{unit}"
    elif kind == "planar":
        text += f" · {seg('x') or '0'}, {seg('y') or '0'} mm"
    label = f"{name} · {text}" if name else text
    return {"tier": "type", "kind": "mate", "name": name, "label": lambda pending: label, "mate": {"type": kind, "a": a, "b": b}}


def _read_mate(src, feat, stmt, out):
    """read_feature for a mate or place row: its type, the two parts' geometry (a part's name, or an edge or face
    picked in the view), the value, range and flip; a place row's part, location and fixed."""
    found = _call_of(stmt)
    if not found:
        return out
    call, sig, args = found
    made = [p["name"] for p in analyze(src)["parts"] if p["line"] < stmt.lineno]
    options = [{"expr": n, "label": n} for n in made]
    seg = lambda key: ast.get_source_segment(src, args[key][0]) if key in args else None  # noqa: E731

    def field(name, label, type_, own=True, **kw):
        p = sig.parameters.get(name)
        return {"name": name, "label": label, "type": type_, "expr": seg(name) if own else None, "value": None, "error": None,
                "required": p is not None and p.default is inspect.Parameter.empty and own,
                "default": _default_expr(p.default) if p is not None else None, **kw}

    kind = out["call"] = call.func.id
    if kind == "place":
        out["fields"] = [field("part", "Part", "choice", options=options),
                         field("location", "Location", "expr", placeholder="where it was drawn"),
                         field("fixed", "Fixed", "choice", options=_choices((None, "Default"), ("True", "Fixed"), ("False", "Free")))]
        return out
    one, plane = {"type": ["revolute", "slider"]}, {"type": "planar"}
    as_drawn = {"type": "fastened", "a": made}  # fastened(box, lid): nothing to set
    number = lambda name, label, when: {**field(name, label, "number"), "default": "0", "required": False, "show_if": when, "hide_if": as_drawn}  # noqa: E731
    limits = lambda name, label, when: {**field(name, label, "expr", placeholder="(min, max); empty: no limit"), "show_if": when}  # noqa: E731
    out["fields"] = [
        {"name": "type", "label": "Type", "type": "choice", "pseudo": True, "required": True, "default": None,
         "expr": kind, "value": None, "error": None, "options": _MATE_TYPES},
        field("a", "Attach to", "choice", pick="any", options=options),
        field("b", "Moves", "choice", pick="any", options=options),
        number("angle", "Angle (°)", {"type": ["revolute", "fastened"]}),
        number("position", "Position (mm)", {"type": "slider"}),
        number("x", "X (mm)", plane),
        number("y", "Y (mm)", plane),
        number("offset", "Offset, a gap (mm)", {"type": ["revolute", "planar", "fastened"]}),
        # suggested by the dialog (mate_reverse) while these fields change, until the user sets it
        {**field("reverse", "Reverse direction", "bool", auto=["type", "a", "b"],
                 note="Reverse: the value counts the other way; at 0 nothing moves."), "show_if": one},
        limits("range", "Range", one),
        limits("x_range", "X range", plane),
        limits("y_range", "Y range", plane),
        {**field("flip", "Flip part over", "bool", note="Flip: the part that moves is turned over, end for end."), "hide_if": as_drawn},
    ]
    return out


def _patch_mate(src, index, kind, changes, before):
    """patch_feature for a mate or place row. A mate's "type" renames its call (fastened, revolute, slider, planar),
    dropping the values the new type doesn't take, and its default name (`lid_revolute`) follows."""
    changes = {k: v if isinstance(v, str) else None for k, v in dict(changes).items()}  # JS null arrives as JsNull
    out = src
    if kind == "mate":
        old = _call_of(_feature_stmt(out, index))[0].func.id
        new = changes.pop("type", None) or old
        was = _call_of(_feature_stmt(out, index))[2].get("reverse")
        turned = "reverse" in changes and (changes["reverse"] or "False") != (ast.get_source_segment(out, was[0]) if was else "False")
        name = before[index]["name"]
        if name and (new != old or turned):  # an angle remembered by onto() would mean something else
            users = [f["label"] for f, (s, _, _) in zip(before, _feature_nodes(ast.parse(out)))
                     if any(isinstance(n, ast.Name) and n.id == name for c in _onto_calls(s) for k in c.keywords if k.arg == "at" for n in ast.walk(k.value))]
            if users:
                raise ValueError(f"{'; '.join(users)} remembers where {name} was, so its type and direction can't change. Delete that first, or add it again after.")
        if new not in _MATES:
            raise ValueError(f"Unknown mate type {new!r}.")
        for name in [n for n, v in changes.items() if v is None]:
            if name in _signature(old).parameters:
                out = _patch_one(out, index, name, None)
            del changes[name]
        if new != old:
            args = _call_of(_feature_stmt(out, index))[2]
            for name in [n for n in args if n not in _signature(new).parameters]:
                out = _patch_one(out, index, name, None)
            stmt = _feature_stmt(out, index)
            t = _Text(out)
            out = out[:t.start(stmt.value.func)] + new + out[t.end(stmt.value.func):]
            moving = analyze(out)["features"][index]["mate"]["b"]
            if isinstance(stmt, ast.Assign) and moving and stmt.targets[0].id == f"{moving}_{old}" and _is_free(ast.parse(out), f"{moving}_{new}"):
                out = rename_feature(out, index, f"{moving}_{new}")
    for name, expr in changes.items():
        out = _patch_one(out, index, name, expr)
    try:
        out = _ensure_caad_imports(out)
        after = analyze(out)["features"]
    except SyntaxError as e:
        raise ValueError(f"The change would break the code ({e.msg}); nothing was written.") from None
    if len(after) != len(before) or after[index]["kind"] != kind:
        raise ValueError("The change would alter other features; nothing was written.")
    return out


def _place_row(src, after, text):
    """Source with a top-level row (`text`, whole lines) after feature `after` (None: at the end): after a mate row or
    at the end of a part block, else the block is split there (`with <part>:` carries on after the row). (src, index)."""
    tree = ast.parse(src)
    nodes = _feature_nodes(tree)
    if not nodes:
        raise ValueError("Make the parts first.")
    i = len(nodes) - 1 if after is None or after >= len(nodes) - 1 else after
    if i < 0:
        raise ValueError("A mate goes after the parts it joins: roll forward first.")
    lines = src.splitlines(True)
    if lines and not lines[-1].endswith("\n"):
        lines[-1] += "\n"
    stmt, block, part = nodes[i]
    if block is None or stmt is block.body[-1]:
        at = (stmt if block is None else block).end_lineno
        new = lines[:at] + ["\n", text] + (["\n"] if at < len(lines) and lines[at].strip() else []) + lines[at:]
    else:
        at = stmt.end_lineno
        rest = lines[at:]
        while rest and not rest[0].strip():
            rest.pop(0)
        new = lines[:at] + ["\n", text, "\n", f"with {part}:\n"] + rest
    return "".join(new), i + 1


def _parts_named(src, expr, parts):
    try:
        return [n.id for n in ast.walk(ast.parse(expr, mode="eval")) if isinstance(n, ast.Name) and n.id in parts]
    except SyntaxError:
        return []


def insert_mate(src, after, params):
    """Source with a new mate after feature `after` (None: at the end), at the top level (docs/08): {type, a, b, and
    the values}. Named `<moving part>_<type>`. A Fastened mate between the same two parts stays until the dialog's
    preview or OK (replace_fastened), as the dialog can still change the parts. Returns {src, index, name}."""
    params = {k: v.strip() for k, v in dict(params).items() if isinstance(v, str) and v.strip()}
    kind = params.pop("type", "fastened")
    if kind not in _MATES:
        raise ValueError(f"Unknown mate type {kind!r}.")
    a, b = params.pop("a", None), params.pop("b", None)
    if not a or not b:
        raise ValueError("A mate joins two parts: select an edge or face of each (or two parts).")
    after = after if isinstance(after, int) else None  # JS null arrives as JsNull
    parts = [p["name"] for p in analyze(src)["parts"]]
    pa, pb = (_parts_named(src, a, parts) or [None])[0], (_parts_named(src, b, parts) or [None])[0]
    if pa and pa == pb:
        raise ValueError(f"Both are on {pa}: a mate joins two parts.")
    name = f"{pb or 'part'}_{kind}"
    if not _is_free(ast.parse(src), name):
        name = _free_name(src, name)
    sig = _signature(kind)
    kws = [f"{k}={v}" for k, v in params.items() if k in sig.parameters and not _is_default(v, sig.parameters[k].default)]
    head = f"{name} = {kind}("
    row = head + ", ".join([a, b] + kws) + ")"
    if len(row) > 100:  # one argument per line, as the docs write them
        row = head + (",\n" + " " * len(head)).join([a, b] + kws) + ")"
    out, index = _place_row(src, after, row + "\n")
    line = analyze(out)["features"][index]["line"]
    late = [p["name"] for p in analyze(out)["parts"] if p["name"] in (pa, pb) and p["line"] > line]
    if late:
        raise ValueError(f"{late[0]} is made later in the file: roll forward past it to mate it.")
    return {"src": _ensure_caad_imports(out), "index": index, "name": name}


def replace_fastened(src, index):
    """The mate in row `index` replaces a Fastened mate between the same two parts, which would close a loop (docs/08):
    {src, index: the mate's row now, removed: [the rows that went]}. A mate that other code uses stays."""
    feats = analyze(src)["features"]
    pair = lambda f: {f["mate"]["a"], f["mate"]["b"]}  # noqa: E731
    out, removed = src, []
    if feats[index]["kind"] == "mate" and None not in pair(feats[index]):
        for f in reversed(feats):
            if f["kind"] == "mate" and f["index"] != index and f["mate"]["type"] == "fastened" and pair(f) == pair(feats[index]):
                try:
                    out = delete_feature(out, f["index"])
                    removed.append(f["index"])
                except ValueError:
                    pass
    return {"src": out, "index": index - sum(i < index for i in removed), "removed": removed}


def mate_reverse(kind, a, b):
    """Should a new mate between the expressions `a` and `b` get reverse=True, so that a positive value moves the
    second part away from the first (a lid opens, a drawer comes out; docs/08)? Evaluated on the parts as built now.
    None when it can't tell: not two parts' geometry, or no direction is away (a shaft in its hole)."""
    if kind not in _MATE_VALUE or "_current" not in globals():
        return None
    import caad
    from build123d import CenterOf, Location, Vector
    ns, env = _current["ns"], _env()
    try:
        (na, ga), (nb, gb) = (caad._owner(ns, eval(e, env), kind) for e in (a, b))
        if na == nb:
            return None
        ga, gb = caad._geometry(ga, kind), caad._geometry(gb, kind)
        frames = caad._frames(ga, gb, centres=caad._centred(kind, ga, gb))
        # each part's middle in the mate's frame (Z the axis), the mate at 0
        pa, pb = ((f.inverse() * Location(ns[n].part.center(CenterOf.BOUNDING_BOX))).position for f, n in zip(frames, (na, nb)))
    except Exception:  # noqa: BLE001 - only a suggestion
        return None
    away = pb - pa
    step = Vector(-pb.Y, pb.X, 0) if kind == "revolute" else Vector(0, 0, 1)  # which way a positive value moves it
    s = step.dot(away)
    return None if abs(s) <= 1e-3 * step.length * away.length else s < 0


def _location_text(matrix):
    """`Location((x, y, z), (rx, ry, rz))` for a 4×4 matrix (row-major, 16 numbers); no rotation: `Location((x, y, z))`."""
    from build123d import Location
    from OCP.gp import gp_Trsf
    m = [float(v) for v in list(matrix)]
    t = gp_Trsf()
    t.SetValues(*m[:12])
    loc = Location(t)
    p, r = loc.position, loc.orientation
    num = lambda v, d: f"{round(v, d) + 0.0:g}"  # noqa: E731 - no -0
    pos = f"({num(p.X, 3)}, {num(p.Y, 3)}, {num(p.Z, 3)})"
    rot = [num(v, 2) for v in (r.X, r.Y, r.Z)]
    return f"Location({pos})" if all(v == "0" for v in rot) else f"Location({pos}, ({', '.join(rot)}))"


def place_part(src, part, matrix):
    """Source with free part `part` placed at `matrix` (a drag, docs/08): its place row's location changed, else a
    new `place(part, Location(…))` row at the end."""
    loc = _location_text(matrix)
    feats = analyze(src)["features"]
    row = next((f for f in feats if f["kind"] == "place" and f["mate"]["a"] == part), None)
    if row is not None:
        return patch_feature(src, row["index"], "place", {"location": loc})
    if part not in [p["name"] for p in analyze(src)["parts"]]:
        raise ValueError(f"There is no part {part} in this file.")
    out, _ = _place_row(src, None, f"place({part}, {loc})\n")
    return _ensure_caad_imports(out)


def drop_unused_places(src):
    """After a mate is added or changed (docs/08): {src, removed: [{index, part}]} without the place rows that do
    nothing any more, as mates attach their part to a fixed one. Only rows as a drag writes them go: `place(part,
    Location(<numbers>))`, with no parameter, no `fixed` and no comment."""
    info = analyze(src)
    names = [p["name"] for p in info["parts"]]
    stmts = [s for s, _, _ in _feature_nodes(ast.parse(src))]
    rows = [(f, _call_of(stmts[f["index"]])[2]) for f in info["features"] if f["kind"] == "place" and f["mate"]["a"]]
    fixed = {names[0]} if names else set()
    for f, args in rows:
        value = args["fixed"][0] if "fixed" in args else ast.Constant(None)
        if not isinstance(value, ast.Constant):
            return {"src": src, "removed": []}  # only a run can tell which parts are fixed
        if value.value is not None:
            (fixed.add if value.value else fixed.discard)(f["mate"]["a"])
    held, todo = set(fixed), list(fixed)  # the parts the mates attach to a fixed one
    while todo:
        p = todo.pop()
        for f in info["features"]:
            pair = (f["mate"]["a"], f["mate"]["b"]) if f["kind"] == "mate" else ()
            for q in pair if p in pair else ():
                if q and q not in held:
                    held.add(q)
                    todo.append(q)
    lines, drop, removed = src.splitlines(keepends=True), set(), []
    for f, args in rows:
        stmt, part = stmts[f["index"]], f["mate"]["a"]
        used = {n.id for n in ast.walk(stmt) if isinstance(n, ast.Name)}
        own = set(range(stmt.lineno - 1, stmt.end_lineno))
        above = lines[stmt.lineno - 2] if stmt.lineno > 1 else ""
        if (part in held - fixed and "fixed" not in args and used == {"place", "Location", part}
                and not any("#" in lines[i] or ";" in lines[i] for i in own) and not above.lstrip().startswith("#")):
            drop |= _block_lines(lines, stmt)
            removed.append({"index": f["index"], "part": part})
    return {"src": "".join(x for i, x in enumerate(lines) if i not in drop).rstrip() + "\n" if removed else src, "removed": removed}


def _fasten_new_part(src, index, part):
    """After a new part's extrude or revolve (docs/08, rule 2): when its sketch is on a face of another part, a
    `<part>_fastened = fastened(<other>, <part>)` row after the new part's block attaches it there."""
    tree = ast.parse(src)
    nodes = _feature_nodes(tree)
    stmt, block, _ = nodes[index]
    found = _call_of(stmt)
    sketch_arg = FEATURE_TYPES.get(found[0].func.id, {}).get("sketch_arg") if found else None
    arg = found[2].get(sketch_arg) if found and sketch_arg else None
    sketch = _sketch_name(ast.get_source_segment(src, arg[0])) if arg else None
    on = next((f["on"] for f in analyze(src)["features"] if sketch and f["kind"] == "sketch" and f["name"] == sketch), None)
    if not on or on == part:
        return src
    last = max(i for i, (_, b, _) in enumerate(nodes) if b is block)
    name = f"{part}_fastened" if _is_free(tree, f"{part}_fastened") else _free_name(src, f"{part}_fastened")
    out, _ = _place_row(src, last, f"{name} = fastened({on}, {part})\n")
    return _ensure_caad_imports(out)


def _matrix(loc):
    """A Location as a 4×4 matrix, row-major (16 numbers)."""
    t = loc.wrapped.Transformation()
    return [t.Value(r, c) for r in (1, 2, 3) for c in (1, 2, 3, 4)] + [0.0, 0.0, 0.0, 1.0]


def _held(ns, src, feats, parts):
    """`ns` with the later `fastened(a, b)` rows (two parts, as drawn) that didn't run yet, for parts already made that
    nothing places (docs/08, Sketches on parts that move): a part drawn on the open lid is on it from its first
    feature on, also in that feature's preview and when rolled back to before its Fastened row."""
    from build123d import Location
    import caad
    rec = ns.get("__caad_mates__") or {"mates": [], "places": {}}
    mates, names = list(rec["mates"]), [n for n, _ in parts]
    nodes = _feature_nodes(ast.parse(src))
    for f in feats:
        if f["kind"] != "mate" or f["status"] not in ("rolled-back", "skipped") or f["mate"]["type"] != "fastened":
            continue
        call = nodes[f["index"]][0].value
        args = [a.id if isinstance(a, ast.Name) else None for a in call.args] if isinstance(call, ast.Call) else []
        if len(args) != 2 or not set(args) <= set(names) or args[0] == args[1] or args[1] == names[0]:
            continue
        if args[1] not in rec["places"] and not any(args[1] in (m.a, m.b) for m in mates):
            mates.append(caad.Mate("fastened", *args, Location(), Location(), 0.0, None, None))
    return {**ns, "__caad_mates__": {**rec, "mates": mates}}


def _assembly(ns, src, feats, parts, pose):
    """Where the run's mates and place rows put its parts, for the view (docs/08): {placements: {part: matrix},
    mates: [{feature, kind, a, b, a_frame, b_frame, value, range; a planar one's x, y, y_sign, x_range, y_range}], by: {part: {mate, parent}}, fixed: [parts],
    places: {part: feature}}. The view drags with it: it computes placements itself, with the same formula."""
    if not parts or parts[0][0] is None:
        return None
    try:
        import caad
        ns = _posed(_held(ns, src, feats, parts), pose)
        solved = caad.solve_mates(ns)
    except Exception:  # noqa: BLE001 - placing never fails the run: the parts stay where drawn
        return None
    rec = ns.get("__caad_mates__") or {"mates": [], "places": {}}
    feature = lambda line: next((f["index"] for f in feats if line and f["line"] <= line <= f["end"]), None)  # noqa: E731
    order = {id(m): i for i, m in enumerate(rec["mates"])}
    built = {n for n, _ in parts}
    return {"placements": {n: _matrix(loc) for n, loc in solved["placements"].items() if n in built},
            "mates": [{"feature": feature(m.line), "kind": m.kind, "a": m.a, "b": m.b, "a_frame": _matrix(m.frame_a),
                       "b_frame": _matrix(m.frame_b), "value": m.value, "range": list(m.range) if m.range else None,
                       **({"x": m.x, "y": m.y, "y_sign": m.y_sign, "x_range": list(m.x_range) if m.x_range else None,
                           "y_range": list(m.y_range) if m.y_range else None} if m.kind == "planar" else {})}
                      for m in rec["mates"]],
            "by": {n: {"mate": order[id(m)], "parent": p} for n, (m, p) in solved["by"].items()},
            "fixed": [n for n in solved["fixed"] if n in built],
            "places": {n: feature(p["line"]) for n, p in rec["places"].items()}}


# --- Sketch editor: constrained sketches read into a model and edited as code (docs/06-sketches.md) ---

# --- Import (docs/08): parts of other designs and STEP files, each inserted as a part of its own --------------

_STEP_FILE = re.compile(r"\.(step|stp)$", re.IGNORECASE)


def _import_label(stmt, src):
    """The timeline label of an `insert(...)` feature, or None for other statements: "Import · lid from snap_box"
    for a part of another design, "Import · motor.step" or "Import · shaft from gearbox.step" for a STEP file."""
    if not (isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Call) and isinstance(stmt.value.func, ast.Name)
            and stmt.value.func.id == "insert"):
        return None
    arg = stmt.value.args[0] if stmt.value.args else None
    const = lambda n: n.value if isinstance(n, ast.Constant) else None  # noqa: E731
    if isinstance(arg, ast.Attribute) and arg.attr == "part" and isinstance(arg.value, ast.Name):
        local = arg.value.id
        for n in ast.parse(src).body:
            if isinstance(n, ast.ImportFrom) and n.module:
                for a in n.names:
                    if (a.asname or a.name) == local:
                        return f"Import · {a.name} from {n.module.rsplit('.', 1)[-1]}"
        return f"Import · {local}"
    if isinstance(arg, ast.Call) and _call_name(arg) in ("import_step", "step_body") and arg.args and isinstance(const(arg.args[0]), str):
        file = const(arg.args[0]).rsplit("/", 1)[-1]
        if _call_name(arg) == "step_body" and len(arg.args) > 1:
            body = const(arg.args[1])
            return f"Import · {body if isinstance(body, str) else f'body {body}'} from {file}"
        return f"Import · {file}"
    seg = " ".join((ast.get_source_segment(src, arg) or "").split()) if arg is not None else ""
    label = f"Import · {seg}" if seg else "Import"
    return label if len(label) <= MAX_LABEL else label[: MAX_LABEL - 1] + "…"


def _is_free(tree, name):
    try:
        _check_new_name(tree, name)
        return True
    except ValueError:
        return False


def _numbered(tree, base):
    """The first free `<base>1`, `<base>2`, … in the file (`<base>_1` when the base ends in a digit)."""
    sep = "_" if base[-1:].isdigit() else ""
    return next(f"{base}{sep}{i}" for i in range(1, 10000) if _is_free(tree, f"{base}{sep}{i}"))


def _py_name(text, fallback="part"):
    """A Python name made from a file name or a STEP label: `NEMA 17-motor` → `nema_17_motor`."""
    import keyword
    name = re.sub(r"\W+", "_", str(text)).strip("_").lower() or fallback
    if name[0].isdigit():
        name = f"{fallback}_{name}"
    return name + "_" if keyword.iskeyword(name) else name


def _module_of(path):
    """A file's module name, from its path in the project: designs/snap_box.py → designs.snap_box."""
    return path.removesuffix(".py").replace("/", ".")


def _imported_modules(tree, modules):
    """The modules among `modules` a file imports (`from designs.box import lid`, `from designs import box`, `import designs.box`)."""
    out = set()
    for n in ast.walk(tree):
        if isinstance(n, ast.ImportFrom) and n.module and not n.level:
            if n.module in modules:
                out.add(n.module)
            out |= {f"{n.module}.{a.name}" for a in n.names if f"{n.module}.{a.name}" in modules}
        elif isinstance(n, ast.Import):
            out |= {a.name for a in n.names if a.name in modules}
    return out


def import_choices(src, path):
    """What *Insert part* offers the design at `path` (its path in the project; `src` its text as edited), from the
    project's files in the kernel (docs/08, Import): {"designs": [{path, module, name, parts, loop}], "steps": [path]}.
    `designs` are the project's other designs with parts. `loop` says why one can't be inserted here, else None: it
    imports this design, directly or through others, so inserting it would import this design into itself.
    `steps` are the STEP files in the project's imports/ folder."""
    files = _project_files()
    trees, texts = {}, {}
    for rel, text in files.items():
        if rel.endswith(".py"):
            texts[_module_of(rel)] = src if rel == path else text
            try:
                trees[_module_of(rel)] = (rel, ast.parse(texts[_module_of(rel)]))
            except SyntaxError:
                trees[_module_of(rel)] = (rel, None)
    me = _module_of(path)
    graph = {m: _imported_modules(t, trees) if t else set() for m, (_, t) in trees.items()}

    def route(start):
        """The imports from `start` to this design ([start, …, me]), or None."""
        seen, todo = {start}, [[start]]
        while todo:
            way = todo.pop(0)
            for m in sorted(graph.get(way[-1], ())):
                if m == me:
                    return way + [m]
                if m not in seen:
                    seen.add(m)
                    todo.append(way + [m])
        return None

    out = []
    for m, (rel, tree) in sorted(trees.items(), key=lambda kv: kv[1][0]):
        if m == me or tree is None:
            continue
        parts = [p["name"] for p in analyze(texts[m])["parts"] if p["solid"]]  # parts with only sketches can't be inserted
        if not parts:
            continue
        way = route(m)
        loop = None
        if way:
            via = [x.rsplit(".", 1)[-1] for x in way[1:-1]]
            loop = "it imports this design" + (f" (through {', '.join(via)})" if via else "")
        out.append({"path": rel, "module": m, "name": m.rsplit(".", 1)[-1], "parts": parts, "loop": loop})
    steps = sorted(rel for rel in files if rel.startswith("imports/") and _STEP_FILE.search(rel))
    return {"designs": out, "steps": steps}


def step_bodies(path):
    """The bodies of a STEP file of the project (its path there: imports/motor.step), for *Insert part*: [] when it
    is one body, else each body's key for caad's step_body(): its label when that tells it apart, else its number."""
    from build123d import import_step
    with _InProject():
        shape = import_step(path)
    bodies = list(getattr(shape, "children", None) or ())
    if len(bodies) < 2:
        return []
    labels = [b.label for b in bodies]
    return [label if label and labels.count(label) == 1 else i for i, label in enumerate(labels)]


def _import_part(src, module, part):
    """Source importing part `part` of design `module`, and the name it has here: an existing import of it is used;
    a part whose name is taken in this file is imported `as <design>_<part>`."""
    tree = ast.parse(src)
    for n in tree.body:
        if isinstance(n, ast.ImportFrom) and n.module == module:
            for a in n.names:
                if a.name == part:
                    return src, a.asname or a.name
    local = part
    if not _is_free(tree, part):
        alias = _py_name(f"{module.rsplit('.', 1)[-1]}_{part}")
        local = alias if _is_free(tree, alias) else _numbered(tree, alias)
    return _ensure_import(src, module, part, None if local == part else local), local


def insert_import(src, after, source):
    """Source with an imported part in a new block at the rollback bar (after feature `after`; None: at the end, -1:
    first), named after its source: `lid1`, `motor1` (docs/08, Import). `source` is {"module", "part"} for a part of
    another design of the project (`from designs.box import lid` + `insert(lid.part)`: linked, it follows changes
    there), or {"step": its path in the project, "bodies": [...]} for a STEP file in imports/: without bodies the whole
    file as one part (`insert(import_step(path))`), else one part per body (`insert(step_body(path, "shaft"))`).
    Returns {src, index, names}: the first new feature and the new parts' names."""
    tree = ast.parse(src)
    if not _part_blocks(tree):
        raise ValueError("This file has no `with BuildPart()` block to add to.")
    source = dict(source)
    after = after if isinstance(after, int) else None  # JS null arrives as JsNull
    if source.get("module"):
        module, part = str(source["module"]), str(source["part"])
        src, local = _import_part(src, module, part)
        items = [(part, f"insert({local}.part)")]
    elif source.get("step"):
        path = str(source["step"])
        stem = _py_name(path.rsplit("/", 1)[-1].rsplit(".", 1)[0])
        bodies = list(source.get("bodies") or [])
        if bodies:
            src = _ensure_import(src, "caad", "step_body")
            items = [(_py_name(b) if isinstance(b, str) else f"{stem}_body{b}", f"insert(step_body({json.dumps(path)}, {json.dumps(b)}))")
                     for b in bodies]
        else:
            items = [(stem, f"insert(import_step({json.dumps(path)}))")]
    else:
        raise ValueError("Insert what? A part of another design ({module, part}) or a STEP file ({step}).")
    first, names = None, []
    for base, line in items:
        name = _numbered(ast.parse(src), base)
        placed = _place(src, after, [line])
        try:
            src = _move_to_part(placed["src"], placed["index"], placed["index"], name, True)
            names.append(name)
        except _WouldEmpty:  # the import went into an empty part (only `pass`): it takes the import's name
            src = placed["src"]
            feats = analyze(src)["features"]
            own = feats[placed["index"]]["part"]
            if sum(f["part"] == own for f in feats) == 1 and own != name:
                src = rename_part(src, own, name)
            else:
                name = own
            names.append(name)
        first = placed["index"] if first is None else first
        after = placed["index"]
    return {"src": src, "index": first, "names": names}


def rename_imports(src, module, old, name):
    """Another design's source after part `old` of design `module` was renamed to `name` (docs/08, Names): its
    `from module import old` follows. Where it uses the name `old` itself, those uses become `name` when that is
    free in the file, else it imports `name as old`; an alias (`import old as box_lid`) stays. Unchanged when the
    file doesn't import that part."""
    try:
        tree = ast.parse(src)
    except SyntaxError:
        return src
    hits = [a for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) and n.module == module for a in n.names if a.name == old]
    if not hits:
        return src
    t = _Text(src)
    edits, follow = set(), False
    for a in hits:
        if a.asname:
            text = f"{name} as {a.asname}"
        elif _is_free(tree, name):
            text, follow = name, True
        else:
            text = f"{name} as {old}"
        edits.add((t.start(a), t.end(a), text))
    if follow:
        edits |= {(t.start(n), t.end(n), name) for n in ast.walk(tree) if isinstance(n, ast.Name) and n.id == old}
    out = src
    for a, b, text in sorted(edits, reverse=True):
        out = out[:a] + text + out[b:]
    return out


def _drop_design_imports(src, names):
    """Source without the imports of other designs' parts among `names` that nothing uses any more: after deleting
    an Import feature, its `from designs.box import lid` goes too."""
    tree = ast.parse(src)
    used = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name)}
    project = {_module_of(rel) for rel in _project_files() if rel.endswith(".py")}
    lines = src.splitlines(True)
    for n in sorted((n for n in tree.body if isinstance(n, ast.ImportFrom) and n.module and not n.level
                     and (n.module in project or n.module.startswith("designs."))), key=lambda n: -n.lineno):
        keep = [a for a in n.names if (a.asname or a.name) not in names or (a.asname or a.name) in used]
        if len(keep) == len(n.names):
            continue
        a, b = n.lineno - 1, n.end_lineno
        if keep:
            lines[a:b] = [f"from {n.module} import " + ", ".join(ast.get_source_segment(src, x) for x in keep) + "\n"]
        else:
            del lines[a:b]
    return "".join(lines)


_DIMENSIONS = ("distance", "hdistance", "vdistance", "length", "radius", "diameter", "angle")
_NAME_PREFIX = {"point": "p", "line": "line", "polyline": "line", "circle": "circle", "arc": "arc",
                "rectangle": "rect", "polygon": "poly", "project": "ref", "fillet": "fillet", "mirror": "mirror",
                "linear_pattern": "pattern", "circular_pattern": "pattern"}
_OPERATIONS = ("fillet", "mirror", "linear_pattern", "circular_pattern")


def _constrained_block(src, index):
    """(sketch statement, `with Constrained() as c` statement, c's name) of feature `index`, or a reason why
    the sketch editor can't open it."""
    stmt = _feature_stmt(src, index)
    if not (isinstance(stmt, ast.With) and _call_name(stmt.items[0].context_expr) == "BuildSketch"):
        raise ValueError("This feature isn't a sketch.")
    inner = [n for n in stmt.body if isinstance(n, ast.With) and _call_name(n.items[0].context_expr) == "Constrained"]
    if len(stmt.body) != 1 or len(inner) != 1 or not isinstance(inner[0].items[0].optional_vars, ast.Name):
        raise ValueError("Only constrained sketches (one `with Constrained() as c:` block) open in the sketch editor; "
                         "edit this one in the code.")
    return stmt, inner[0], inner[0].items[0].optional_vars.id


def sketch_open(src, index, filename="part.py"):
    """Start editing sketch `index`: keep the part's names as they are before it (parameters, the builder for a
    face the sketch is on) and return the sketch's model (see _sketch_model)."""
    stmt, _, _ = _constrained_block(src, index)
    ns = {"__name__": "__caad__", "__file__": filename}
    with _InProject():
        exec(compile(_truncate(src, filename, index - 1), filename, "exec"), ns)
    globals()["_sketch_session"] = {"env": ns, "filename": filename}
    model = _sketch_model(src, index)
    model["plane"] = ast.get_source_segment(src, stmt.items[0].context_expr.args[0]) if stmt.items[0].context_expr.args else "Plane.XY"
    model["name"] = stmt.items[0].optional_vars.id if isinstance(stmt.items[0].optional_vars, ast.Name) else None
    model["on"] = analyze(src)["features"][index]["on"]
    # the part's numeric parameters, offered when typing a dimension
    model["params"] = [{"name": n.targets[0].id, "value": ns[n.targets[0].id]} for n in ast.parse(src).body
                       if isinstance(n, ast.Assign) and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name)
                       and isinstance(ns.get(n.targets[0].id), (int, float)) and not isinstance(ns.get(n.targets[0].id), bool)]
    return model


def _sketch_run(src, index):
    """Run the sketch's block on its own in the saved names: (block, c's name, the Constrained, error)."""
    import caad
    import linecache
    session = globals()["_sketch_session"]
    filename = session["filename"]
    linecache.cache[filename] = (len(src), None, src.splitlines(True), filename)
    stmt, block, cname = _constrained_block(src, index)
    env = {"onto": caad.onto, **session["env"]}
    sk = caad.Constrained()
    sk._line = block.lineno
    env[cname] = sk
    error = None
    try:
        args = stmt.items[0].context_expr.args
        if args:  # the plane BuildSketch would use, for c.project
            where = eval(compile(ast.Expression(args[0]), filename, "eval"), env)
            where = where[0] if isinstance(where, list) and len(where) == 1 else where
            sk._plane = where if isinstance(where, Plane) else Plane(where)
        exec(compile(ast.Module(body=block.body, type_ignores=[]), filename, "exec"), env)
        sk._build(strict=False)
    except Exception as e:  # noqa: BLE001 - shown in the editor
        error = {"line": _error_line(e, filename), "message": f"{type(e).__name__}: {e}"}
    return block, cname, sk, env, error


def _sketch_refs(block, cname, env, sk):
    """How the code can refer to each entity: {python id of the entity: expression}, shortest first."""
    import caad
    names = []
    for st in block.body:
        targets = st.targets if isinstance(st, ast.Assign) else []
        for t in targets:
            names += [t.id] if isinstance(t, ast.Name) else [e.id for e in getattr(t, "elts", []) if isinstance(e, ast.Name)]
    # c.origin and the axes are made when first used: only refer to them if the sketch did
    exprs = ([f"{cname}.origin"] if sk._origin is not None else []) + ([f"{cname}.x_axis", f"{cname}.y_axis"] if sk._axes else [])
    def items(expr, obj, depth=0):  # lists: polylines, mirrored copies, patterns ([copy][item])
        if isinstance(obj, (list, tuple)) and depth < 2:
            for i, x in enumerate(obj):
                exprs.extend([f"{expr}[{i}]", f"{expr}[{i}].start", f"{expr}[{i}].end", f"{expr}[{i}].center"])
                items(f"{expr}[{i}]", x, depth + 1)

    for n in names:
        exprs += [n, f"{n}.start", f"{n}.end", f"{n}.center", f"{n}.corner", *[f"{n}.corners[{i}]" for i in range(4)],
                  f"{n}.bottom", f"{n}.right", f"{n}.top", f"{n}.left"]
        obj = env.get(n)
        for attr in ("lines", "points"):
            for i in range(len(getattr(obj, attr, []) or [])):
                exprs += [f"{n}.{attr}[{i}]", f"{n}.{attr}[{i}].start", f"{n}.{attr}[{i}].end"]
        items(n, obj)
    refs = {}
    for e in exprs:
        if f"{cname}." in e and not e.startswith(cname):
            continue
        try:
            obj = eval(e, env)
        except Exception:  # noqa: BLE001 - not every candidate exists
            continue
        if isinstance(obj, caad._Entity) and id(obj) not in refs:
            refs[id(obj)] = e
    return refs


def _involves(prim):
    """Entity ids a PlaneGCS constraint uses."""
    ids = [v for k, v in prim.items() if k.endswith("_id") and k != "id"]
    return ids + [prim[k]["o_id"] for k in ("param1", "param2") if isinstance(prim.get(k), dict)]


def _sketch_model(src, index):
    """The sketch as the editor sees it: entities (with the expression code uses for each), constraints
    (dimensions with their expressions and values), PlaneGCS primitives for solving while dragging,
    degrees of freedom, conflicts, and the block's statements."""
    import caad
    block, cname, sk, env, error = _sketch_run(src, index)
    refs = _sketch_refs(block, cname, env, sk)
    stmt_of = lambda line: next((i for i, st in enumerate(block.body) if line and st.lineno <= line <= st.end_lineno), None)  # noqa: E731
    entities = []
    for e in sk._entities:
        item = {"id": e.id, "kind": type(e).__name__.lower(), "ref": refs.get(id(e)), "stmt": stmt_of(e.line),
                "construction": e.construction, "reference": e.reference, "hidden": e.hidden}
        if isinstance(e, caad.Point):
            item.update(x=e.x, y=e.y, fixed=e.fixed)
        elif isinstance(e, caad.Line):
            item.update(p1=e.start.id, p2=e.end.id)
        elif isinstance(e, caad.Circle):
            item.update(c=e.center.id, r=e.r)
        elif isinstance(e, caad.Arc):
            item.update(c=e.center.id, s=e.start.id, e=e.end.id, r=e.r)
        entities.append(item)
    constraints = []
    for prim, line, text in sk._constraints:
        i = stmt_of(line)
        st = block.body[i] if i is not None else None
        call = st.value if isinstance(st, ast.Expr) and isinstance(st.value, ast.Call) else None
        method = call.func.attr if call is not None and isinstance(call.func, ast.Attribute) else None
        op = _stmt_call(st, cname) if st is not None else None
        if op and op[1] == "fillet" and prim["type"] == "arc_radius":  # a fillet's radius is its dimension
            call, method = op[2], "fillet"
        item = {"id": prim["id"], "type": prim["type"], "method": method, "stmt": i, "text": text,
                "builtin": method is None, "involves": _involves(prim)}
        if method in (*_DIMENSIONS, "fillet") and call.args:
            value = next(prim[k] for k in ("distance", "difference", "radius", "diameter", "angle") if k in prim)
            item["dim"] = {"expr": ast.get_source_segment(src, call.args[-1]),
                           "value": prim["degrees"] if method == "angle" else value}
        constraints.append(item)
    return {"entities": entities, "constraints": constraints, "primitives": sk._primitives(),
            "dof": sk.dof, "conflicting": sk.conflicting, "problem": sk.problem, "error": error, "c": cname,
            "statements": [_statement(src, st, cname) for st in block.body]}


def _statement(src, st, cname):
    out = {"line": st.lineno, "end": st.end_lineno, "text": ast.get_source_segment(src, st)}
    op = _stmt_call(st, cname)
    if op:  # c.<method>(...): its arguments as code, for the editor's fields (a pattern's count and spacing)
        out["call"] = {"method": op[1], "args": [ast.get_source_segment(src, a) for a in op[2].args],
                       "kwargs": {k.arg: ast.get_source_segment(src, k.value) for k in op[2].keywords if k.arg}}
    return out


def _stmt_call(st, cname):
    """(target names or None, method, call) of a statement `x = c.method(...)` or `c.method(...)`, else None."""
    value = st.value if isinstance(st, (ast.Assign, ast.Expr)) else None
    if not (isinstance(value, ast.Call) and isinstance(value.func, ast.Attribute) and isinstance(value.func.value, ast.Name)
            and value.func.value.id == cname):
        return None
    targets = None
    if isinstance(st, ast.Assign) and len(st.targets) == 1:
        t = st.targets[0]
        if isinstance(t, ast.Name):
            targets = [t.id]
        elif isinstance(t, (ast.Tuple, ast.List)) and all(isinstance(x, ast.Name) for x in t.elts):
            targets = [x.id for x in t.elts]
    return targets, value.func.attr, value


def _free_name(src, prefix, taken=()):
    used = {n.id for n in ast.walk(ast.parse(src)) if isinstance(n, ast.Name)} | set(taken)
    return next(f"{prefix}{i}" for i in range(1, 100000) if f"{prefix}{i}" not in used)


def _fmt(v):
    """A number for sketch code: up to 3 decimals, no trailing zeros."""
    v = round(float(v), 3) + 0.0
    return str(int(v)) if v == int(v) else f"{v:.3f}".rstrip("0")


def _point_arg(p, made):
    """An action's point: [x, y] for a new point, or an expression for an existing one ("$k" = made by action k)."""
    if isinstance(p, str):
        for k in sorted(range(len(made)), reverse=True):
            p = p.replace(f"${k}", made[k])
        return p
    x, y = p
    return f"({_fmt(x)}, {_fmt(y)})"


def _block_append(src, block, lines):
    """Source with statements added at the end of the Constrained block (replacing a lone `pass`)."""
    t = _Text(src)
    indent = t.lines[block.body[0].lineno - 1][: block.body[0].col_offset]
    text = "".join(indent + line + "\n" for line in lines)
    if len(block.body) == 1 and isinstance(block.body[0], ast.Pass):
        st = block.body[0]
        return src[: t.starts[st.lineno - 1]] + text + src[t.starts[st.end_lineno]:]
    at = t.starts[block.body[-1].end_lineno]
    if at == len(src) and not src.endswith("\n"):
        text = "\n" + text
    return src[:at] + text + src[at:]


def _literal(node):
    """The number in a literal (5, -3.5), else None."""
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and not isinstance(node.value, bool):
        return node.value
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
        v = _literal(node.operand)
        return -v if v is not None else None
    return None


def _sketch_moves(src, index, points, circles):
    """Source with the geometry literals of the block's entity statements set to the editor's positions:
    {point id: [x, y]}, {circle id: r}. Expressions are left alone; only numbers that change are touched."""
    import caad
    block, cname, sk, env, _ = _sketch_run(src, index)
    t = _Text(src)
    made = {}  # statement index -> entities it made, in order
    for e in sk._entities:
        for i, st in enumerate(block.body):
            if e.line and st.lineno <= e.line <= st.end_lineno:
                made.setdefault(i, []).append(e)
    edits = []

    def set_num(node, value):
        if node is not None and _literal(node) is not None and _fmt(_literal(node)) != _fmt(value):
            edits.append((t.start(node), t.end(node), _fmt(value)))

    def set_pair(node, pt):
        if isinstance(node, ast.Tuple) and len(node.elts) == 2 and pt.id in points:
            x, y = points[pt.id]
            set_num(node.elts[0], x)
            set_num(node.elts[1], y)

    for i, st in enumerate(block.body):
        call = st.value if isinstance(st, (ast.Assign, ast.Expr)) else None
        if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute) and isinstance(call.func.value, ast.Name)
                and call.func.value.id == cname):
            continue
        kind, args, ents = call.func.attr, call.args, made.get(i, [])
        pts = [e for e in ents if isinstance(e, caad.Point)]
        if kind == "point" and len(args) == 2 and pts and pts[0].id in points:
            set_num(args[0], points[pts[0].id][0])
            set_num(args[1], points[pts[0].id][1])
        elif kind == "rectangle" and len(args) >= 2 and len(pts) >= 3:
            set_pair(args[0], pts[0])
            set_pair(args[1], pts[2])
        elif kind in ("line", "polyline", "polygon", "circle", "arc"):
            new_pts = iter(pts)  # each (x, y) argument made one new point, in order
            for a in args:
                if isinstance(a, ast.Tuple):
                    pt = next(new_pts, None)
                    if pt is not None:
                        set_pair(a, pt)
            if kind == "circle" and len(args) >= 2:
                circle = next((e for e in ents if isinstance(e, caad.Circle)), None)
                if circle is not None and circle.id in circles:
                    set_num(args[1], circles[circle.id])
    for a, b, text in sorted(edits, reverse=True):
        src = src[:a] + text + src[b:]
    return src


def _sketch_delete(src, index, entity_ids, constraint_ids):
    """Source without the given entities and constraints, and everything that depends on them."""
    model = _sketch_model(src, index)
    _, block, _ = _constrained_block(src, index)
    ents = {e["id"]: e for e in model["entities"]}
    stmts = {c["stmt"] for c in model["constraints"] if c["id"] in constraint_ids and c["stmt"] is not None}
    gone = set(entity_ids)
    while True:  # an entity's statement goes, with all it made; then whatever uses those
        stmts |= {ents[i]["stmt"] for i in gone if i in ents and ents[i]["stmt"] is not None}
        gone_now = {e["id"] for e in model["entities"] if e["stmt"] in stmts}
        gone_now |= {e["id"] for e in model["entities"] if {e.get("p1"), e.get("p2"), e.get("c"), e.get("s"), e.get("e")} & gone}
        stmts |= {c["stmt"] for c in model["constraints"] if set(c["involves"]) & gone_now and c["stmt"] is not None}
        if gone_now <= gone:
            break
        gone |= gone_now
    t = _Text(src)
    if len(stmts) == len(block.body):  # nothing left: the block keeps a `pass`
        first, last = block.body[0], block.body[-1]
        return src[: t.starts[first.lineno - 1]] + t.lines[first.lineno - 1][: first.col_offset] + "pass\n" + src[t.starts[last.end_lineno]:]
    for i in sorted(stmts, reverse=True):
        st = block.body[i]
        src = src[: t.starts[st.lineno - 1]] + src[t.starts[st.end_lineno]:]
    return src


# --- Trim: cutting a line, circle or arc away at its crossings, as code edits ---

def _ref_re(expr):
    """`expr` as a whole reference in code (`line1.end`, not `line1.end_x` or `xline1.end`; `rect1.corners`, not
    `rect1.corners[0]`)."""
    return re.compile(r"(?<![\w.])" + re.escape(expr) + r"(?![\w\[])")


def _rewrite_block(src, block, edits=None, after=None, drop=(), move=(), renames=(), append=()):
    """The block's statements rewritten: `edits` {statement index: [(node, text)]} replace argument nodes, `after`
    {index: [lines]} adds statements after one, `drop` removes statements, `move` puts statements at the end,
    `renames` [(expression, new expression, from index)] change references in the statements after `from`, and
    `append` adds lines at the end. Comments between statements stay."""
    t = _Text(src)
    body = block.body
    indent = t.lines[body[0].lineno - 1][: body[0].col_offset]
    pieces, moved = [], []
    for k, st in enumerate(body):
        a = t.starts[st.lineno - 1]
        b = t.starts[body[k + 1].lineno - 1] if k + 1 < len(body) else t.starts[st.end_lineno]
        text = src[a:b]
        for node, new in sorted((edits or {}).get(k, []), key=lambda e: -t.start(e[0])):
            text = text[: t.start(node) - a] + new + text[t.end(node) - a:]
        for old, new, frm in sorted(renames, key=lambda r: -len(r[0])):
            if k > frm:
                text = _ref_re(old).sub(new, text)
        if k in drop:
            text = ""
        elif k in move:
            moved.append(text.strip("\n") + "\n")
            text = ""
        pieces.append(text + "".join(indent + line + "\n" for line in (after or {}).get(k, [])))
    out = "".join(pieces) + "".join(moved) + "".join(indent + line + "\n" for line in append)
    if not out.strip():
        out = indent + "pass\n"
    start, end = t.starts[body[0].lineno - 1], t.starts[body[-1].end_lineno]
    return src[:start] + out + src[end:]


def _sketch_explode(src, index, i):
    """Source with statement `i` (a rectangle, polygon or polyline) written as single lines with the constraints it
    had built in, so its sides can be trimmed; and the references it renamed ({old: new}, also in later statements)."""
    block, cname, sk, env, _ = _sketch_run(src, index)
    targets, method, call = _stmt_call(block.body[i], cname)
    seg = lambda n: ast.get_source_segment(src, n)  # noqa: E731
    kw = "".join(f", construction={seg(k.value)}" for k in call.keywords if k.arg == "construction")
    taken = []

    def name():
        taken.append(_free_name(src, "line", taken))
        return taken[-1]

    def lit(p):
        return f"({_fmt(p.x)}, {_fmt(p.y)})"

    def chain(names, firsts, close):  # lines through the points, each starting where the last ended
        out = [f"{names[0]} = {cname}.line({firsts[0]}, {firsts[1]}{kw})"]
        for j in range(1, len(names)):
            end = f"{names[0]}.start" if close and j == len(names) - 1 else firsts[j + 1]
            out.append(f"{names[j]} = {cname}.line({names[j - 1]}.end, {end}{kw})")
        return out

    renames = {}
    obj = env.get(targets[0]) if targets else None
    if method == "rectangle":
        r, L = targets[0], [name() for _ in range(4)]
        k, given = obj.corners, [None if isinstance(x, ast.Tuple) else seg(x) for x in call.args[:2]]
        lines = chain(L, [given[0] or lit(k[0]), lit(k[1]), given[1] or lit(k[2]), lit(k[3])], True)
        lines += [f"{cname}.horizontal({L[0]}, {L[2]})", f"{cname}.vertical({L[3]}, {L[1]})"]
        for j, side in enumerate(("bottom", "right", "top", "left")):
            renames.update({f"{r}.{side}": L[j], f"{r}.lines[{j}]": L[j], f"{r}.corners[{j}]": f"{L[j]}.start"})
        renames[f"{r}.lines"] = f"[{', '.join(L)}]"
        renames[f"{r}.corners"] = "[" + ", ".join(f"{x}.start" for x in L) + "]"
        later = "".join(ast.get_source_segment(src, st) for st in block.body[i + 1:])
        if _ref_re(f"{r}.center").search(later):
            pc = _free_name(src, "p", taken)
            lines += [f"{pc} = {cname}.point({_fmt(obj.center.x)}, {_fmt(obj.center.y)}, construction=True)",
                      f"{cname}.symmetric({L[0]}.start, {L[2]}.start, {pc})"]
            renames[f"{r}.center"] = pc
    else:  # polygon, polyline: the points as written (expressions stay), new points at their solved positions
        kept = method == "polyline" and isinstance(block.body[i].targets[0], (ast.Tuple, ast.List))
        if method == "polygon":
            pts = obj.points
        else:
            segs = [env[t] for t in targets] if kept else obj
            pts = [x.start for x in segs] + [segs[-1].end]
        close = method == "polygon" or any(k.arg == "close" and getattr(k.value, "value", False) for k in call.keywords)
        firsts = [lit(pts[j]) if isinstance(a, ast.Tuple) else seg(a) for j, a in enumerate(call.args)]
        n = len(firsts) - (0 if close else 1)
        L = list(targets) if kept else [name() for _ in range(n)]
        lines = chain(L, firsts, close)
        r = targets[0]
        if method == "polygon":
            for j in range(n):
                renames.update({f"{r}.lines[{j}]": L[j], f"{r}.points[{j}]": f"{L[j]}.start"})
            renames[f"{r}.lines"] = f"[{', '.join(L)}]"
            renames[f"{r}.points"] = "[" + ", ".join(f"{x}.start" for x in L) + "]"
        elif not kept:
            renames.update({f"{r}[{j}]": L[j] for j in range(n)})
            renames[r] = f"[{', '.join(L)}]"
    src = _rewrite_block(src, block, after={i: lines}, drop={i}, renames=[(o, n_, i) for o, n_ in renames.items()])
    return src, renames


def _curve_geo(e):
    import caad
    if isinstance(e, caad.Line):
        return "line", (e.start.x, e.start.y), (e.end.x, e.end.y)
    return "circle", (e.center.x, e.center.y), e.r


def _crossings(a, b):
    """Where two curves (lines, circles, arcs) cross, within both."""
    ga, gb = _curve_geo(a), _curve_geo(b)
    if ga[0] == "circle" and gb[0] == "line":
        ga, gb = gb, ga
    pts = []
    if ga[0] == "line" and gb[0] == "line":
        (p, q), (r_, s_) = ga[1:], gb[1:]
        d1, d2 = (q[0] - p[0], q[1] - p[1]), (s_[0] - r_[0], s_[1] - r_[1])
        den = d1[0] * d2[1] - d1[1] * d2[0]
        if abs(den) > 1e-12:
            t = ((r_[0] - p[0]) * d2[1] - (r_[1] - p[1]) * d2[0]) / den
            pts.append((p[0] + t * d1[0], p[1] + t * d1[1]))
    elif ga[0] == "line":
        (p, q), (c, r) = ga[1:], gb[1:]
        d = (q[0] - p[0], q[1] - p[1])
        n = math.hypot(*d) or 1.0
        d = (d[0] / n, d[1] / n)
        t0 = (c[0] - p[0]) * d[0] + (c[1] - p[1]) * d[1]
        foot = (p[0] + t0 * d[0], p[1] + t0 * d[1])
        h = math.dist(foot, c)
        if h <= r + 1e-9:
            half = math.sqrt(max(0.0, r * r - h * h))
            pts += [(foot[0] - half * d[0], foot[1] - half * d[1])] + ([(foot[0] + half * d[0], foot[1] + half * d[1])] if half > 1e-9 else [])
    else:
        (c1, r1), (c2, r2) = ga[1:], gb[1:]
        d = math.dist(c1, c2)
        if 1e-12 < d <= r1 + r2 + 1e-9 and d >= abs(r1 - r2) - 1e-9:
            x = (d * d + r1 * r1 - r2 * r2) / (2 * d)
            h = math.sqrt(max(0.0, r1 * r1 - x * x))
            u = ((c2[0] - c1[0]) / d, (c2[1] - c1[1]) / d)
            m = (c1[0] + x * u[0], c1[1] + x * u[1])
            pts += [(m[0] - h * u[1], m[1] + h * u[0])] + ([(m[0] + h * u[1], m[1] - h * u[0])] if h > 1e-9 else [])
    return [pt for pt in pts if _within(a, pt) and _within(b, pt)]


def _param(e, pt):
    """Where `pt` is along a curve: 0..1 along a line, the angle from its start (radians) on an arc, the angle on a circle."""
    import caad
    if isinstance(e, caad.Line):
        d = (e.end.x - e.start.x, e.end.y - e.start.y)
        return ((pt[0] - e.start.x) * d[0] + (pt[1] - e.start.y) * d[1]) / ((d[0] ** 2 + d[1] ** 2) or 1e-12)
    a = math.atan2(pt[1] - e.center.y, pt[0] - e.center.x)
    if isinstance(e, caad.Arc):
        return (a - e._angles()[0]) % (2 * math.pi)
    return a % (2 * math.pi)


def _span(e):
    import caad
    if isinstance(e, caad.Line):
        return 1.0
    if isinstance(e, caad.Arc):
        a0, a1 = e._angles()
        return a1 - a0
    return 2 * math.pi


def _within(e, pt, eps=1e-6):
    import caad
    if isinstance(e, caad.Circle):
        return True
    t, size = _param(e, pt), (e.length if isinstance(e, caad.Line) else e.r) or 1.0
    if isinstance(e, caad.Arc) and t > _span(e) + eps / size:  # just before the start: negative
        t -= 2 * math.pi
    return -eps / size <= t <= _span(e) + eps / size


def _sketch_trim(src, index, entity_id, at):
    """Source with the piece of a line, circle or arc around `at` cut away, between the crossings nearest to it (or
    its ends): a line or arc gets shorter or is split in two, a circle becomes an arc, a piece with no crossings
    goes. The new ends stay on what crossed there (c.on). Rectangles, polygons and polylines become single lines first."""
    import caad
    block, cname, sk, env, error = _sketch_run(src, index)
    if error:
        raise ValueError(f"Fix the sketch first: {error['message']}")
    refs = _sketch_refs(block, cname, env, sk)
    e = next((x for x in sk._entities if x.id == entity_id), None)
    if not isinstance(e, (caad.Line, caad.Circle, caad.Arc)) or e.hidden:
        raise ValueError("Trim cuts lines, circles and arcs: click one.")
    if e.reference:
        raise ValueError("Part edges used in the sketch can't be trimmed.")
    i = next((k for k, st in enumerate(block.body) if e.line and st.lineno <= e.line <= st.end_lineno), None)
    op = _stmt_call(block.body[i], cname) if i is not None else None
    if op and op[1] in ("rectangle", "polygon", "polyline") and op[0]:
        ref = refs.get(id(e))
        src, renames = _sketch_explode(src, index, i)
        new = renames.get(ref, ref)
        block, cname, sk, env, _ = _sketch_run(src, index)
        refs = _sketch_refs(block, cname, env, sk)
        e2 = next((x for x in sk._entities if refs.get(id(x)) == new), None)
        if e2 is None:
            raise ValueError("Couldn't find the side to trim after writing the shape as lines.")
        return _sketch_trim(src, index, e2.id, at)
    if op and op[1] in _OPERATIONS:
        raise ValueError(f"What {op[1].replace('_', ' ')} makes can't be trimmed: change what it copies or rounds, or delete it.")
    if not op or op[1] not in ("line", "circle", "arc") or not op[0] or len(op[0]) != 1:
        text = ast.get_source_segment(src, block.body[i]) if i is not None else "?"
        raise ValueError(f"Only lines, circles and arcs drawn on their own, or the sides of a rectangle, polygon or polyline, "
                         f"can be trimmed; this one comes from `{text}`.")
    name, method, call = op[0][0], op[1], op[2]
    axes = sk._axes or ()
    cuts = []  # (parameter, point, the curve crossing there)
    size = (e.length if isinstance(e, caad.Line) else e.r) or 1.0
    for o in sk._entities:
        if o is e or o.hidden or any(o is x for x in axes) or not isinstance(o, (caad.Line, caad.Circle, caad.Arc)):
            continue
        for pt in _crossings(e, o):
            t = _param(e, pt)
            inside = 1e-6 / size < t < _span(e) - 1e-6 / size if not isinstance(e, caad.Circle) else True
            if inside and not any(abs(t - c[0]) < 1e-9 for c in cuts):
                cuts.append((t, pt, o))
    cuts.sort(key=lambda c: c[0])
    tc = min(max(_param(e, at), 0.0), _span(e)) if isinstance(e, caad.Line) else _param(e, at)
    if isinstance(e, caad.Arc) and tc > _span(e):  # outside the arc: the nearer end
        tc = _span(e) if tc - _span(e) < 2 * math.pi - tc else 0.0
    closed = isinstance(e, caad.Circle)
    if not cuts or (closed and len(cuts) < 2):
        return _sketch_delete(src, index, {e.id}, set())
    lo = max((c for c in cuts if c[0] < tc), key=lambda c: c[0], default=cuts[-1] if closed else None)
    hi = min((c for c in cuts if c[0] > tc), key=lambda c: c[0], default=cuts[0] if closed else None)
    if lo is None and hi is None:
        return _sketch_delete(src, index, {e.id}, set())

    seg = lambda n: ast.get_source_segment(src, n)  # noqa: E731
    lit = lambda xy: f"({_fmt(xy[0])}, {_fmt(xy[1])})"  # noqa: E731
    kw = "".join(f", {k.arg}={seg(k.value)}" for k in call.keywords if k.arg)
    edits, after, drop, move, renames, append = {}, {}, set(), set(), [], []

    def on(point, o):
        if refs.get(id(o)):
            append.append(f"{cname}.on({point}, {refs[id(o)]})")

    def redirect(old, arg, pt):
        """Later uses of the end `old` (moving away) meant the point `arg` made or named: keep them on that point."""
        if not isinstance(arg, ast.Tuple):  # an existing point's expression
            renames.append((old, seg(arg), i))
            return
        uses = [k for k in range(i + 1, len(block.body)) if _ref_re(old).search(seg(block.body[k]))]
        for k in uses:  # the first line, circle or arc that starts or ends there takes the point over
            o2 = _stmt_call(block.body[k], cname)
            if not (o2 and o2[0] and len(o2[0]) == 1 and o2[1] in ("line", "arc", "circle")):
                continue
            j = next((j for j, a in enumerate(o2[2].args) if seg(a) == old), None)
            if j is None:
                continue
            attr = {"line": ("start", "end"), "arc": ("center", "start", "end"), "circle": ("center",)}[o2[1]][j]
            edits.setdefault(k, []).append((o2[2].args[j], lit((pt.x, pt.y))))
            renames.append((old, f"{o2[0][0]}.{attr}", k))
            move.update(u for u in uses if u < k)  # constraints on it before that: after it now
            return
        drop.update(uses)  # only constraints used it: they go with it

    if isinstance(e, caad.Line):  # its length (and what depends on it) changes: those dimensions go
        for k in range(i + 1, len(block.body)):
            o2 = _stmt_call(block.body[k], cname)
            if o2 and o2[1] in ("length", "equal", "midpoint") and any(seg(a) == name for a in o2[2].args):
                drop.add(k)
    if closed:
        new = _free_name(src, "arc")
        drop.add(i)
        after[i] = [f"{new} = {cname}.arc({seg(call.args[0])}, {lit(hi[1])}, {lit(lo[1])}{kw})"]
        renames.append((name, new, i))
        on(f"{new}.start", hi[2])
        on(f"{new}.end", lo[2])
    else:
        first, last = (0, 1) if isinstance(e, caad.Line) else (1, 2)  # the argument of the start and of the end
        if lo is None:  # the start's piece: the line starts at the crossing now
            edits.setdefault(i, []).append((call.args[first], lit(hi[1])))
            redirect(f"{name}.start", call.args[first], e.start)
            on(f"{name}.start", hi[2])
        elif hi is None:
            edits.setdefault(i, []).append((call.args[last], lit(lo[1])))
            redirect(f"{name}.end", call.args[last], e.end)
            on(f"{name}.end", lo[2])
        else:  # a piece in the middle: split in two, the second from the far crossing to the old end
            rest = _free_name(src, "line" if isinstance(e, caad.Line) else "arc")
            end = seg(call.args[last]) if not isinstance(call.args[last], ast.Tuple) else lit((e.end.x, e.end.y))
            edits.setdefault(i, []).append((call.args[last], lit(lo[1])))
            if isinstance(e, caad.Line):
                after[i] = [f"{rest} = {cname}.line({lit(hi[1])}, {end}{kw})"]
                append += [f"{cname}.parallel({name}, {rest})", f"{cname}.on({rest}.start, {name})"]
            else:
                after[i] = [f"{rest} = {cname}.arc({name}.center, {lit(hi[1])}, {end}{kw})"]
                append.append(f"{cname}.equal({name}, {rest})")
            renames.append((f"{name}.end", f"{rest}.end", i))
            on(f"{name}.end", lo[2])
            on(f"{rest}.start", hi[2])
    out = _rewrite_block(src, block, edits, after, drop, move, renames, append)
    error = _sketch_run(out, index)[4]
    if error:
        raise ValueError(f"Trimming there would break the sketch: {error['message']}")
    return out


_PLAIN_SHAPES = ("Rectangle", "Circle", "Polygon")


def sketch_convert(src, index, filename="part.py"):
    """Source with plain sketch `index` (Rectangle, Circle, Polygon, at Locations, added or subtracted) written as a
    constrained sketch, keeping its expressions: `Rectangle(width, depth)` gets lengths `width` and `depth`, positions
    become distances from the origin. Checked by building both and comparing their regions; ValueError (the reason)
    when it can't be converted. The sketch's own line stays, so an extrude that takes its pending faces still works."""
    stmt = _feature_stmt(src, index)
    if not (isinstance(stmt, ast.With) and _call_name(stmt.items[0].context_expr) == "BuildSketch"):
        raise ValueError("This feature isn't a sketch.")
    if any(isinstance(n, ast.With) and _call_name(n.items[0].context_expr) == "Constrained" for n in stmt.body):
        raise ValueError("This sketch is already constrained.")
    ns = {"__name__": "__caad__", "__file__": filename}
    with _InProject():
        exec(compile(_truncate(src, filename, index - 1), filename, "exec"), ns)
    value = lambda node: float(eval(compile(ast.Expression(node), filename, "eval"), ns))  # noqa: E731
    text = lambda node: ast.get_source_segment(src, node)  # noqa: E731
    refuse = lambda node, why="": ValueError(  # noqa: E731
        f"Can't convert line {node.lineno} (`{' '.join(text(node).split())[:60]}`){why}; only Rectangle, Circle and Polygon, "
        "optionally at Locations, convert. Edit this sketch in the code.")

    shapes = []  # (call, locations: [((x expr, y expr), (x, y))] or [None] for the origin)
    for st in stmt.body:
        if isinstance(st, ast.Expr) and isinstance(st.value, ast.Call):
            shapes.append((st.value, [None]))
        elif isinstance(st, ast.With) and len(st.items) == 1 and _call_name(st.items[0].context_expr) == "Locations":
            loc = st.items[0].context_expr
            locs = []
            for a in loc.args:
                if loc.keywords or not (isinstance(a, ast.Tuple) and len(a.elts) in (2, 3)) or (len(a.elts) == 3 and value(a.elts[2]) != 0):
                    raise refuse(st, " (locations must be (x, y) points)")
                locs.append(((text(a.elts[0]), text(a.elts[1])), (value(a.elts[0]), value(a.elts[1]))))
            for inner in st.body:
                if not (isinstance(inner, ast.Expr) and isinstance(inner.value, ast.Call)):
                    raise refuse(inner)
                shapes.append((inner.value, locs))
        else:
            raise refuse(st)

    lines, taken = [], set()
    name = lambda prefix: _free_name(src, prefix, taken)  # noqa: E731

    def place(point, loc):
        if loc is None:
            return [f"c.coincident({point}, c.origin)"]
        (xe, ye), _ = loc
        return [f"c.hdistance(c.origin, {point}, {xe})", f"c.vdistance(c.origin, {point}, {ye})"]

    for call, locs in shapes:
        kind = _call_name(call)
        if kind not in _PLAIN_SHAPES or not isinstance(call.func, ast.Name):
            raise refuse(call)
        kw = {k.arg: k.value for k in call.keywords}
        mode = kw.pop("mode", None)
        if mode is not None and not (isinstance(mode, ast.Attribute) and mode.attr in ("ADD", "SUBTRACT")):
            raise refuse(call, " (only added or subtracted shapes)")
        align = kw.pop("align", None) if kind == "Polygon" else None
        if kw or any(isinstance(a, ast.Starred) for a in call.args):
            raise refuse(call, f" ({', '.join(kw) or '*args'} isn't supported)")
        for loc in locs:
            x, y = loc[1] if loc else (0.0, 0.0)
            if kind == "Rectangle" and len(call.args) == 2:
                w, h = value(call.args[0]), value(call.args[1])
                n = name("rect")
                taken.add(n)
                lines += [f"{n} = c.rectangle(({_fmt(x - w / 2)}, {_fmt(y - h / 2)}), ({_fmt(x + w / 2)}, {_fmt(y + h / 2)}))",
                          f"c.length({n}.bottom, {text(call.args[0])})", f"c.length({n}.left, {text(call.args[1])})",
                          *place(f"{n}.center", loc)]
            elif kind == "Circle" and len(call.args) == 1:
                n = name("circle")
                taken.add(n)
                lines += [f"{n} = c.circle(({_fmt(x)}, {_fmt(y)}), {_fmt(value(call.args[0]))})",
                          f"c.radius({n}, {text(call.args[0])})", *place(f"{n}.center", loc)]
            elif kind == "Polygon" and len(call.args) >= 3:
                pts = call.args
                if not all(isinstance(p, ast.Tuple) and len(p.elts) == 2 for p in pts):
                    raise refuse(call, " (points must be (x, y) pairs)")
                # build123d 0.13 keeps a polygon's points as written by default (Align.NONE); other alignments move it
                if align is not None and ast.unparse(align) not in ("None", "Align.NONE", "(Align.NONE, Align.NONE)"):
                    raise refuse(call, " (an aligned polygon)")
                xy = [(value(p.elts[0]) + x, value(p.elts[1]) + y) for p in pts]
                n = name("poly")
                taken.add(n)
                lines += [f"{n} = c.polygon({', '.join(f'({_fmt(a)}, {_fmt(b)})' for a, b in xy)})", f"c.fix(*{n}.points)"]
            else:
                raise refuse(call, " (unexpected arguments)")

    t = _Text(src)
    first, last = stmt.body[0], stmt.body[-1]
    indent = t.lines[first.lineno - 1][: first.col_offset]
    body = indent + "with Constrained() as c:\n" + "".join(f"{indent}    {l}\n" for l in lines)
    out = src[: t.starts[first.lineno - 1]] + body + src[t.starts[last.end_lineno]:]
    out = _ensure_import(out, "caad", "Constrained")

    # Same regions? Build the sketch both ways on its own, in the part's names.
    import copy
    def regions(code, idx):
        node = copy.deepcopy(_feature_stmt(code, idx))
        node.items[0].optional_vars = ast.Name(id="__caad_sketch", ctx=ast.Store())
        import caad
        env = {**ns, "Constrained": caad.Constrained}  # the import the converted file gets
        exec(compile(ast.fix_missing_locations(ast.Module(body=[node], type_ignores=[])), filename, "exec"), env)
        return env["__caad_sketch"].sketch
    before, after = regions(src, index), regions(out, index)
    diff = (before - after).area + (after - before).area
    if diff > 1e-6 * max(before.area, 1.0):
        raise ValueError("Converting would change this sketch: build123d adds and subtracts shapes in order, the "
                         "sketch editor nests them (a loop inside a loop is a hole). Edit this sketch in the code.")
    return out


def sketch_action(src, index, actions):
    """Apply editor actions to sketch `index` and return {src, model, made}. Actions, in order:
      {"op": "add", "kind": point|line|polyline|circle|arc|rectangle|polygon, "args": [...], "construction": bool}
         points are [x, y] (new) or expressions of existing ones ("p1", "rect1.corners[0]", "$0.end": made by
         add k, counting adds only); a circle's radius is a number
      {"op": "add", "kind": "project", "args": [selector expression], "construction": false (optional)}
         part geometry as a reference (c.project)
      {"op": "add", "kind": "fillet", "args": [corner point, radius expression or number]}
      {"op": "add", "kind": "mirror", "args": [line, *entities]}                       (expressions)
      {"op": "add", "kind": "linear_pattern", "args": [[entities], count, dx, dy]}
      {"op": "add", "kind": "circular_pattern", "args": [[entities], count, center point], "angle": degrees (optional)}
      {"op": "arg", "stmt": statement index, "arg": position or keyword, "expr": expression}  - change an argument
      {"op": "trim", "entity": id, "at": [x, y]}  - cut away the piece of a line, circle or arc around a point
      {"op": "constrain", "kind": method name, "refs": [expressions], "value": expression or None}
      {"op": "dimension", "constraint": id, "expr": expression}   - a dimension's new value
      {"op": "move", "points": {id: [x, y]}, "circles": {id: r}}  - geometry after dragging
      {"op": "delete", "entities": [ids], "constraints": [ids]}
    `made` lists the expression each add created (its name)."""
    made = []
    for a in actions:
        a = dict(a)
        op = a["op"]
        _, block, cname = _constrained_block(src, index)
        if op == "add":
            kind = a["kind"]
            args = list(a.get("args") or [])
            if kind == "project":
                if len(args) != 1 or not isinstance(args[0], str):
                    raise ValueError("A project action takes one selector expression.")
                if _onto_calls(ast.parse(args[0], mode="eval")):  # an edge of a part that has moved
                    src = _ensure_import(src, "caad", "onto")
                    _, block, cname = _constrained_block(src, index)
                parts = [args[0].strip()] + (["construction=False"] if a.get("construction") is False else [])
            elif kind in _OPERATIONS:
                def expr(v):
                    if isinstance(v, list):
                        return "[" + ", ".join(expr(x) for x in v) + "]"
                    if isinstance(v, (int, float)) and not isinstance(v, bool):
                        return _fmt(v)
                    v = _point_arg(str(v), made).strip()
                    ast.parse(v, mode="eval")
                    return v
                parts = [expr(x) for x in args]
                if kind == "circular_pattern" and a.get("angle") is not None:
                    parts.append(f"angle={expr(a['angle'])}")
            elif kind == "circle":
                parts = [_point_arg(args[0], made), _fmt(args[1])]
            elif kind == "point":
                parts = [_fmt(args[0]), _fmt(args[1])]
            else:
                parts = [_point_arg(p, made) for p in args]
            if kind == "polyline" and a.get("close"):
                parts.append("close=True")
            if a.get("construction") and kind not in ("project", *_OPERATIONS):
                parts.append("construction=True")
            if kind == "polyline":
                n = len(args) - (0 if a.get("close") else 1)
                names = []
                for _ in range(n):
                    names.append(_free_name(src, "line", names))
                target = ", ".join(names) + ("," if n == 1 else "")
                made.append(names[0] if n == 1 else f"[{', '.join(names)}]")
            else:
                target = _free_name(src, _NAME_PREFIX[kind])
                made.append(target)
            src = _block_append(src, block, [f"{target} = {cname}.{kind}({', '.join(parts)})"])
        elif op == "constrain":
            refs = [_point_arg(r, made) for r in a.get("refs") or []]
            value = a.get("value")
            if isinstance(value, str) and value.strip():
                ast.parse(value, mode="eval")
                refs.append(value.strip())
            elif isinstance(value, (int, float)) and not isinstance(value, bool):
                refs.append(_fmt(value))
            src = _block_append(src, block, [f"{cname}.{a['kind']}({', '.join(refs)})"])
        elif op == "dimension":
            model = _sketch_model(src, index)
            c = next((c for c in model["constraints"] if c["id"] == a["constraint"] and "dim" in c), None)
            if c is None:
                raise ValueError("That dimension isn't in the sketch any more.")
            expr = a["expr"].strip()
            try:
                ast.parse(expr, mode="eval")
            except SyntaxError as e:
                raise ValueError(f"{e.msg} in {expr!r}") from None
            node = block.body[c["stmt"]].value.args[-1]
            t = _Text(src)
            src = src[: t.start(node)] + expr + src[t.end(node):]
        elif op == "move":
            src = _sketch_moves(src, index, {k: v for k, v in dict(a.get("points") or {}).items()},
                                {k: v for k, v in dict(a.get("circles") or {}).items()})
        elif op == "delete":
            src = _sketch_delete(src, index, set(a.get("entities") or []), set(a.get("constraints") or []))
        elif op == "arg":
            expr = str(a["expr"]).strip()
            try:
                ast.parse(expr, mode="eval")
            except SyntaxError as e:
                raise ValueError(f"{e.msg} in {expr!r}") from None
            call = _stmt_call(block.body[a["stmt"]], cname)[2]
            key = a["arg"]
            node = call.args[key] if isinstance(key, int) else next((k.value for k in call.keywords if k.arg == key), None)
            t = _Text(src)
            if node is not None:
                src = src[: t.start(node)] + expr + src[t.end(node):]
            elif isinstance(key, str) and key.isidentifier():  # a keyword left at its default: add it
                at = t.end(call) - 1
                src = src[:at] + f", {key}={expr}" + src[at:]
            else:
                raise ValueError(f"No argument {key!r} to change.")
        elif op == "trim":
            src = _sketch_trim(src, index, a["entity"], a["at"])
        else:
            raise ValueError(f"Unknown sketch action '{op}'.")
    ast.parse(src)
    return {"src": src, "model": _sketch_model(src, index), "made": made}


# --- Running ---------------------------------------------------------------------------------

_PROJECT_DIR = "/project"  # the open part's project: its .py files, importable from its parts (docs/07)


def _file_data(v):
    """A project file's content as sent by the page: text (.py) or bytes (STEP files arrive as a memoryview)."""
    if isinstance(v, str):
        return v
    return v.to_bytes() if hasattr(v, "to_bytes") else bytes(v)


def set_project(files):
    """The open part's project, as {path in the project: content}: its .py files' text, which parts import shared code
    and other designs from (`from params import wall`) with the project's folder as the import root, like
    `python -m`; and the bytes of its imports/ STEP files (docs/08, Import). Designs run in the project's folder,
    so `import_step("imports/motor.step")` finds them, as it does outside CAAD."""
    import os
    import shutil
    shutil.rmtree(_PROJECT_DIR, ignore_errors=True)
    os.makedirs(_PROJECT_DIR, exist_ok=True)
    for rel, data in dict(files).items():
        path = os.path.join(_PROJECT_DIR, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        data = _file_data(data)
        with open(path, "w" if isinstance(data, str) else "wb") as f:
            f.write(data)
    if _PROJECT_DIR not in sys.path:
        sys.path.insert(0, _PROJECT_DIR)
    _forget_project_modules()


def _project_files():
    """The project's current files in the kernel, as {path in project: content}: text for .py files, else bytes."""
    import os
    out = {}
    if not os.path.isdir(_PROJECT_DIR):
        return out
    for root, _, names in os.walk(_PROJECT_DIR):
        for name in names:
            path = os.path.join(root, name)
            rel = os.path.relpath(path, _PROJECT_DIR).replace("\\", "/")
            with open(path, "r" if name.endswith(".py") else "rb") as f:
                out[rel] = f.read()
    return out


class _InProject:
    """`with _InProject():` runs design code in the project's folder, as `python -m` from it would, so relative
    paths (`import_step("imports/motor.step")`) work; the working folder is put back after."""

    def __enter__(self):
        import os
        self.cwd = os.getcwd()
        if os.path.isdir(_PROJECT_DIR):
            os.chdir(_PROJECT_DIR)
        return self

    def __exit__(self, *exc):
        import os
        try:
            os.chdir(self.cwd)
        except OSError:
            pass
        return False


def _forget_project_modules():
    """Drop the project's modules, so the next import reads their current files."""
    import importlib
    for name, mod in list(sys.modules.items()):
        if (getattr(mod, "__file__", None) or "").startswith(_PROJECT_DIR + "/"):
            del sys.modules[name]
    importlib.invalidate_caches()


class _Made:
    """Which feature made each face of a part (hovering a timeline row marks them): after every feature, the part's
    faces that weren't there before are its own. A face a later feature only trimmed (a fillet's neighbours, a
    box's top with a boss on it) stays its maker's: it is matched by its plane or cylinder."""

    def __init__(self):
        self.faces, self.surfaces = {}, {}

    def __call__(self, index, builder):
        try:
            part = builder.part
            if part is None:
                return
            for f in part.faces():
                h = hash(f)
                if h not in self.faces:
                    key = _surface_key(f)
                    self.faces[h] = self.surfaces.setdefault((id(builder), key), index) if key is not None else index
        except Exception:  # noqa: BLE001 - only for showing
            pass

    def owner(self, part, face):
        return self.faces.get(hash(face), -1)


def _surface_key(face):
    """A plane or a cylinder as numbers (where it is, not how it is trimmed), else None."""
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_Cylinder, GeomAbs_Plane
    a = BRepAdaptor_Surface(face.wrapped)
    r = lambda v: round(v, 4) + 0.0  # noqa: E731
    if a.GetType() == GeomAbs_Plane:
        return ("plane",) + tuple(r(x) for x in a.Plane().Coefficients())
    if a.GetType() == GeomAbs_Cylinder:
        cy = a.Cylinder()
        d, p = cy.Axis().Direction(), cy.Axis().Location()
        dv = (d.X(), d.Y(), d.Z())
        if max(dv, key=abs) < 0:
            dv = tuple(-x for x in dv)
        k = p.X() * dv[0] + p.Y() * dv[1] + p.Z() * dv[2]
        return ("cylinder", r(cy.Radius())) + tuple(r(x) for x in dv) + (r(p.X() - k * dv[0]), r(p.Y() - k * dv[1]), r(p.Z() - k * dv[2]))
    return None


def _marked(tree):
    """The run's tree with `__caad_made__(<feature>, <its part's builder>)` after every feature in a part block."""
    names = {id(b): n for b, n, _ in _part_blocks(tree)}
    for i, (stmt, block, _) in enumerate(_feature_nodes(tree)):
        if block is None or stmt not in block.body:
            continue
        hook = ast.parse(f"__caad_made__({i}, {names[id(block)]})").body[0]
        for n in ast.walk(hook):
            ast.copy_location(n, stmt)
            n.lineno = n.end_lineno = stmt.end_lineno
        block.body.insert(block.body.index(stmt) + 1, hook)
    return ast.fix_missing_locations(tree)


def _truncate(src, filename, upto):
    """AST of the file run up to feature `upto` (inclusive; -1: none): the part block holding it is cut after it,
    and what follows that block is left out (later parts don't exist yet at that point)."""
    tree = ast.parse(src, filename)
    nodes = _feature_nodes(tree)
    if upto is None or not nodes or upto >= len(nodes) - 1:
        return tree
    if upto < 0:
        block = next(b for _, b, _ in nodes if b is not None)
        block.body = [ast.copy_location(ast.Pass(), block.body[0])]
    else:
        stmt, block, _ = nodes[upto]
        if block is None:  # a mate or place row: the file up to it
            block = stmt
        else:
            block.body = block.body[: block.body.index(stmt) + 1]
    tree.body = tree.body[: tree.body.index(block) + 1]
    return tree


def _built_parts(ns, info):
    """The parts the run built, in the file's order: [(name, shape)]. A part whose block didn't run yet (rolled
    back to before it) or that is still empty is left out; a file without a named part block shows its last Part."""
    out = []
    for p in info.get("parts") or []:
        builder = ns.get(p["name"]) if p["name"] else None
        shape = builder.part if isinstance(builder, BuildPart) else None
        if shape is not None and not shape.is_null:
            out.append((p["name"], shape))
    if not out:
        shape = _last_part(ns)
        if shape is not None and not shape.is_null:
            out.append((None, shape))
    return out


def _combined(parts):
    """One shape for several parts (a Compound with them as children), or the part itself when there is one."""
    from build123d import Compound
    if not parts:
        return None
    if len(parts) == 1:
        return parts[0][1]
    return Compound(children=[s for _, s in parts])


def _tessellate_parts(parts):
    """One mesh for all parts: their faces and edges numbered in a row, part after part, and `parts` with each
    part's name and its [first, count] of faces and edges (the view colours each part)."""
    out, ranges = None, []
    for name, shape in parts:
        m = tessellate(shape)
        if out is None:
            out = {**m, "faces": [], "face_types": [], "edges": [], "positions": [], "indices": []}
            bb = list(m["bbox"])
        base, ibase = len(out["positions"]) // 3, len(out["indices"])
        ranges.append({"name": name, "faces": [len(out["faces"]), len(m["faces"])], "edges": [len(out["edges"]), len(m["edges"])]})
        out["positions"] += m["positions"]
        out["indices"] += [i + base for i in m["indices"]]
        out["faces"] += [[a + ibase, c] for a, c in m["faces"]]
        out["face_types"] += m["face_types"]
        out["edges"] += m["edges"]
        bb = [min(bb[0], m["bbox"][0]), min(bb[1], m["bbox"][1]), min(bb[2], m["bbox"][2]),
              max(bb[3], m["bbox"][3]), max(bb[4], m["bbox"][4]), max(bb[5], m["bbox"][5])]
    out["bbox"] = bb
    out["parts"] = ranges
    return out


def _objs(kind):
    """The shown faces or edges, numbered as in the mesh: part after part. [(object, part name, part shape)]."""
    cur = globals().get("_current") or {}
    out = []
    for name, shape in cur.get("parts") or []:
        out += [(o, name, shape) for o in (shape.faces() if kind == "face" else shape.edges())]
    return out


def _last_part(ns):
    parts = [v for k, v in ns.items() if not k.startswith("_") and isinstance(v, Part)]
    return parts[-1] if parts else None


def _error_line(exc, filename):
    line = None
    for frame in traceback.extract_tb(exc.__traceback__):
        if frame.filename == filename:
            line = frame.lineno  # keep the innermost frame inside the part file
    if line is None and isinstance(exc, SyntaxError) and exc.filename == filename:
        line = exc.lineno
    return line


def run(src, filename="part.py", upto=None, editing=None):
    """Run the part (up to feature `upto`), return timeline status, mesh and timing. `editing`: the feature being edited,
    the parts are shown where they were when it was made (see _pose)."""
    t0 = time.perf_counter()
    try:
        info = analyze(src, filename)
    except SyntaxError as e:
        return {"ok": False, "timeline": None, "mesh": None, "sketches": [], "planes": [],
                "error": {"feature": None, "line": e.lineno, "message": f"SyntaxError: {e.msg}"},
                "times": {"build": 0, "mesh": 0}}
    feats = info["features"]
    n = len(feats)
    last = n - 1 if upto is None else max(-1, min(upto, n - 1))
    ns = {"__name__": "__caad__", "__file__": filename}
    error = None
    import linecache
    linecache.cache[filename] = (len(src), None, src.splitlines(True), filename)  # caad quotes the user's lines
    caad = sys.modules.get("caad")
    if caad is not None:
        caad.solves.clear()
    _forget_project_modules()  # shared code may have changed
    made = _Made()
    ns["__caad_made__"] = made
    try:
        with _InProject():
            exec(compile(_marked(_truncate(src, filename, last)), filename, "exec"), ns)
    except Exception as e:  # noqa: BLE001 - any error in user code is reported, not raised
        line = _error_line(e, filename)
        fi = next((f["index"] for f in feats if line and f["line"] <= line <= f["end"]), None)
        error = {"feature": fi, "line": line, "message": f"{type(e).__name__}: {e}"}
    t1 = time.perf_counter()
    caad = sys.modules.get("caad")
    for s in caad.solves if caad is not None else []:  # constrained sketches: degrees of freedom, warnings
        f = next((f for f in feats if f["kind"] == "sketch" and f["line"] <= (s["line"] or 0) <= f["end"]), None)
        if f is not None:
            f["sketch"] = {"dof": s["dof"], "message": s["message"]}

    parts = _built_parts(ns, info)  # on error: each part as it was before the failing feature
    shape = _combined(parts)
    for f in feats:
        if f["index"] > last:
            f["status"] = "rolled-back"
        elif error and error["feature"] is not None and f["index"] > error["feature"]:
            f["status"] = "skipped"
        elif error and f["index"] == error["feature"]:
            f["status"] = "error"
        else:
            f["status"] = "ok"
    built = {name for name, _ in parts}
    for p in info["parts"]:  # its features ran but made no solid: only sketches or planes so far (docs/08)
        mine = [f for f in feats if f["part"] == p["name"] and f["index"] <= last]
        if mine and p["name"] not in built and all(f["status"] == "ok" for f in mine):
            p["empty"] = True
    for f in feats:  # a mate's label with its value as run (a parameter shows its number)
        if f["kind"] == "mate" and f["status"] == "ok" and f["name"] and hasattr(ns.get(f["name"]), "kind"):
            f["label"] = _mate_label(f["name"], ns[f["name"]])
    mesh = _tessellate_parts(parts) if parts else None
    if mesh:
        mesh["owners"] = [made.owner(name, f) for name, shape in parts for f in shape.faces()]
    t2 = time.perf_counter()
    pose = _pose(ns, src, editing)
    globals()["_current"] = {"ns": ns, "shape": shape, "part": info["part"], "parts": parts, "pose": pose, "ran": None if error else (src, last)}
    return {"ok": error is None, "timeline": info, "upto": last, "error": error, "mesh": mesh,
            "assembly": _assembly(ns, src, feats, parts, pose),
            "colors": _colors(src, ns),
            "sketches": _sketch_outlines(ns, feats, last), "planes": _plane_outlines(ns, feats, last, shape),
            "summary": _summary(shape) if mesh else None, **_all_params(src, ns),
            "times": {"build": round(t1 - t0, 3), "mesh": round(t2 - t1, 3)}}


class _ProjectSwap:
    """`with _ProjectSwap(files):` runs with another project's files in the kernel (or none: `{}`), then puts the
    open part's project back. Nothing is swapped when `files` is None or already the project's files."""

    def __init__(self, files):
        self.files = None if files is None else {k: _file_data(v) for k, v in dict(files).items()}
        self.saved = None

    def __enter__(self):
        if self.files is not None:
            current = _project_files()
            if current != self.files:
                self.saved = current
                set_project(self.files)
        return self

    def __exit__(self, *exc):
        if self.saved is not None:
            set_project(self.saved)
        return False


def render_part(src, filename="part.py", upto=None, files=None, section=None, region=None):
    """Build a part for an offscreen render (the agent's `render` with `path`), without changing the open part:
    the run's result with `meshes` (one, sectioned when asked) instead of `mesh`."""
    had_current = "_current" in globals()
    current = globals().get("_current")
    caad = sys.modules.get("caad")
    solves = list(caad.solves) if caad is not None else None
    try:
        with _ProjectSwap(files):
            r = run(src, filename, upto)
            shapes = [sh for _, sh in globals()["_current"]["parts"]] if r["mesh"] is not None else []
        r["mesh"] = None
        r["meshes"] = _render_meshes(shapes, section, region)  # each part in its own colour
        return r
    finally:
        if had_current:
            globals()["_current"] = current
        elif "_current" in globals():
            del globals()["_current"]
        if solves is not None:
            caad.solves[:] = solves


def _build_part(src, filename):
    """The parts a design builds, for load_part: {name: shape} of its BuildPart blocks in file order (a file with no
    block: its last Part, as {None: shape}). Raises on errors."""
    ns = {"__name__": "__caad__", "__file__": filename}
    import linecache
    linecache.cache[filename] = (len(src), None, src.splitlines(True), filename)
    _forget_project_modules()
    with _InProject():
        exec(compile(src, filename, "exec"), ns)
    names = [name for _, name, new in _part_blocks(ast.parse(src)) if new and name]
    shapes = {n: ns[n].part for n in names if isinstance(ns.get(n), BuildPart) and ns[n].part is not None}
    if not names and _last_part(ns) is not None:
        shapes[None] = _last_part(ns)
    if not shapes:
        raise ValueError(f"{filename} builds no part")
    return shapes


def _part_loader(parts):
    """load_part(path, part=None) for snippets: builds a design of the workspace, with its own project's shared code.
    `parts` maps workspace paths to {"src", "files"}; the page reads the files the snippet names."""
    parts = dict(parts or {})
    built = {}

    def load_part(path, part=None):
        """A part of a design, by the design's workspace path (as list_parts shows it) and the part's name, e.g.
        load_part("box/designs/box.py", "lid"); without a name, the design's first part."""
        if path in built:
            return _pick(path, built[path], part)
        entry = parts.get(path)
        if entry is None:
            known = ", ".join(sorted(parts)) or "none"
            raise ValueError(f"load_part({path!r}): no such part file in the workspace (paths as list_parts shows them; "
                             f"write the path as a plain string in the call). Files read for this snippet: {known}")
        entry = dict(entry)
        caad = sys.modules.get("caad")
        solves = list(caad.solves) if caad is not None else None
        try:
            with _ProjectSwap(entry.get("files") or {}):
                shape = _build_part(entry["src"], path)
        except Exception as e:  # noqa: BLE001
            line = _error_line(e, path)
            raise ValueError(f"load_part({path!r}) failed: {type(e).__name__}: {e}" + (f" (line {line})" if line else "")) from None
        finally:
            if solves is not None:
                caad.solves[:] = solves
        built[path] = shape
        return _pick(path, shape, part)

    def _pick(path, shapes, part):
        if part is None:
            return next(iter(shapes.values()))
        if part not in shapes:
            raise ValueError(f"load_part({path!r}, {part!r}): {path} has no part {part!r} with a solid; its parts: "
                             + (", ".join(str(n) for n in shapes) or "none"))
        return shapes[part]

    return load_part


def _param_nodes(src):
    """The part's parameters: top-level `name = expression` lines before its BuildPart block."""
    out = []
    for n in ast.parse(src).body:
        if isinstance(n, ast.With):
            break
        if isinstance(n, ast.Assign) and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name):
            out.append(n)
    return out


def _params(src, ns, imported=()):
    """Parameters with a number value (the parameters panel): name, expression, value, line, and `derived` when the
    expression uses another parameter (its own or an imported one): its value follows from others (#34)."""
    nodes = _param_nodes(src)
    names = {n.targets[0].id for n in nodes} | set(imported)
    out = []
    for n in nodes:
        v = ns.get(n.targets[0].id)
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            out.append({"name": n.targets[0].id, "expr": ast.get_source_segment(src, n.value), "value": v, "line": n.lineno,
                        "derived": any(isinstance(x, ast.Name) and x.id in names for x in ast.walk(n.value))})
    return out


def _all_params(src, ns):
    """The parameters panel's lists: the design's own (`params`) and the shared ones it imports (`shared`); a
    problem reading the project's modules never fails the build."""
    try:
        shared = _shared_params(src, ns)
    except Exception:  # noqa: BLE001
        shared = []
    imported = {p["as"] for m in shared for p in m["params"]}
    return {"params": _params(src, ns, imported), "shared": shared}


def _shared_params(src, ns):
    """The parameters a design imports from its project's modules (`from params import wall, ...`, or `*`), by
    module (#34): [{"module", "path" (in the project), "params": [{name, as, expr, value, line, derived, used_by}]}].
    A module with part blocks is a design (imported for its parts) and left out. `used_by`: the project's files that
    import that parameter (the open design among them)."""
    import os
    users = None
    out = []
    for n in ast.parse(src).body:
        if not (isinstance(n, ast.ImportFrom) and n.level == 0 and n.module):
            continue
        rel = n.module.replace(".", "/") + ".py"
        path = os.path.join(_PROJECT_DIR, rel)
        if not os.path.isfile(path):
            continue
        with open(path) as f:
            msrc = f.read()
        try:
            mtree = ast.parse(msrc)
        except SyntaxError:
            continue
        if _part_blocks(mtree):
            continue
        wanted = {a.name: a.asname or a.name for a in n.names}
        if users is None:
            users = _param_users()
        mod_names = {x.targets[0].id for x in _param_nodes(msrc)}
        params = []
        for x in _param_nodes(msrc):
            name = x.targets[0].id
            if "*" not in wanted and name not in wanted:
                continue
            local = wanted.get(name, name)
            v = ns.get(local)
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                params.append({"name": name, "as": local, "expr": ast.get_source_segment(msrc, x.value), "value": v,
                               "line": x.lineno, "used_by": sorted(users.get((n.module, name), set()) | users.get((n.module, "*"), set())),
                               "derived": any(isinstance(y, ast.Name) and y.id in mod_names for y in ast.walk(x.value))})
        if params:
            out.append({"module": n.module, "path": rel, "params": params})
    return out


def _param_users():
    """{(module, name): {project files importing it}} over the project's .py files; `*` imports are under name "*"."""
    import os
    users = {}
    for root, _, names in os.walk(_PROJECT_DIR):
        for fname in names:
            if not fname.endswith(".py"):
                continue
            full = os.path.join(root, fname)
            rel = os.path.relpath(full, _PROJECT_DIR).replace("\\", "/")
            try:
                with open(full) as f:
                    tree = ast.parse(f.read())
            except (OSError, SyntaxError, UnicodeDecodeError):
                continue
            for n in tree.body:
                if isinstance(n, ast.ImportFrom) and n.level == 0 and n.module:
                    for a in n.names:
                        users.setdefault((n.module, a.name), set()).add(rel)
    return users


_MATE_VALUES = ("angle", "position", "x", "y")  # what dragging a mate's grip changes


def drag_mate(src, index, values):
    """Source after dragging mate `index`'s grip (#63): {src, changed: [[name, value]]}. `values` {argument: number as
    code}. A number is written over a number; a value that is a parameter of the design used by nothing but mates'
    values gets the number instead (`hinge_angle = 30`), and every mate using it follows. Refused, with what to do,
    for an expression, a parameter that also shapes geometry, and one from another module (shared with other designs)."""
    feats = analyze(src)["features"]
    if not 0 <= index < len(feats) or feats[index]["kind"] != "mate":
        raise ValueError("The file changed: that mate isn't there any more.")
    mate = feats[index]["name"] or "the mate"
    args = _call_of(_feature_stmt(src, index))[2]
    tree = ast.parse(src)
    params = {n.targets[0].id for n in _param_nodes(src)}
    in_values = set()  # the Name nodes that are a mate's value
    for f, (s, _, _) in zip(feats, _feature_nodes(tree)):
        if f["kind"] == "mate":
            found = _call_of(s)
            for k in _MATE_VALUES:
                if found and k in found[2]:
                    in_values |= {id(n) for n in ast.walk(found[2][k][0]) if isinstance(n, ast.Name)}
    numbers, params_out, changed = {}, {}, []
    for key, expr in dict(values).items():
        arg = args.get(key)
        node = arg[0] if arg else None
        if node is None or _number_node(node):
            numbers[key] = expr
            changed.append([mate, expr])
            continue
        code = ast.get_source_segment(src, node)
        if not isinstance(node, ast.Name):
            raise ValueError(f"{mate}'s {key} is {code}: change it in its dialog or in the code; dragging would replace the expression.")
        if node.id not in params:
            raise ValueError(f"{mate}'s {key} is {node.id}, which isn't set in this design (it comes from a shared module): change it there.")
        stmt = next(n for n in _param_nodes(src) if n.targets[0].id == node.id)
        if not _number_node(stmt.value):
            raise ValueError(f"{mate}'s {key} is {node.id} = {ast.get_source_segment(src, stmt.value)}: change it in the parameters panel.")
        other = next((f for f, (s, _, _) in zip(feats, _feature_nodes(tree))
                      if any(isinstance(n, ast.Name) and n.id == node.id and id(n) not in in_values for n in ast.walk(s))), None)
        if other is None:
            other = next((n for n in tree.body if n.lineno != stmt.lineno and any(isinstance(x, ast.Name) and x.id == node.id for x in ast.walk(n))
                          and not any(n is s for s, _, _ in _feature_nodes(tree))), None)
            other = {"label": ast.get_source_segment(src, other).split("\n")[0]} if other is not None else None
        if other is not None:
            raise ValueError(f"{mate}'s {key} is {node.id}, which also sets {other['label']}: change it in the parameters panel, "
                             f"or give {mate} a number of its own.")
        params_out[node.id] = expr
        changed.append([node.id, expr])
    out = patch_feature(src, index, "mate", numbers) if numbers else src
    for name, expr in params_out.items():
        out = patch_param(out, name, expr)
    return {"src": out, "changed": changed}


def _number_node(node):
    """A number as code: 30, -2.5."""
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
        node = node.operand
    return isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and not isinstance(node.value, bool)


def patch_param(src, name, expr):
    """Set parameter `name` to `expr`: only that expression changes in the source, the rest of the line stays."""
    expr = expr.strip()
    try:
        value = ast.parse(expr, mode="eval").body
    except SyntaxError as e:
        raise ValueError(f"'{expr}' is not an expression: {e.msg}") from None
    if isinstance(value, ast.NamedExpr) or "\n" in expr:
        raise ValueError(f"'{expr}' is not a single expression.")
    node = next((n for n in _param_nodes(src) if n.targets[0].id == name), None)
    if node is None:
        raise ValueError(f"There is no parameter '{name}'.")
    lines = src.split("\n")
    v = node.value
    if v.lineno != v.end_lineno:  # several lines: keep the start of the first and the rest of the last
        lines[v.lineno - 1:v.end_lineno] = [lines[v.lineno - 1][:v.col_offset] + expr + lines[v.end_lineno - 1][v.end_col_offset:]]
    else:
        line = lines[v.lineno - 1]
        lines[v.lineno - 1] = line[:v.col_offset] + expr + line[v.end_col_offset:]
    return "\n".join(lines)


def export_part(src, filename, fmt, part=None):
    """A design, all its features (even when the view is rolled back), as STEP or STL files (docs/08, Export):
    {"files": [{"part", "data"}], "summary", "skipped"}. With `part`: that part as drawn, one file. Without: STEP is
    one file, the parts as labelled children of one assembly; STL is one file per part. `skipped` names the parts with
    no solid, left out. The view's model is left as it was."""
    from build123d import export_step, export_stl
    writers = {"step": export_step, "stl": export_stl}
    if fmt not in writers:
        raise ValueError(f"Can't export as '{fmt}': use step or stl.")
    before = globals().get("_current")
    try:
        r = run(src, filename)
        if not r["ok"]:
            raise ValueError(f"The design doesn't build, so it can't be exported: {r['error']['message']}")
        parts = globals()["_current"]["parts"]  # [(name, shape)] of the parts with a solid, in file order
        names = [p["name"] for p in r["timeline"]["parts"]] if r["timeline"] else []
        if part is not None:
            shape = next((sh for n, sh in parts if n == part), None)
            if shape is None:
                why = "has no solid yet" if part in names else "isn't a part of this design"
                raise ValueError(f"{part} {why}, so it can't be exported; the design's parts: "
                                 + (", ".join(str(n) for n in names) or "none"))
            parts = [(part, shape)]
        if not parts:
            raise ValueError("The design has no solid to export yet.")
        skipped = [] if part is not None else [n for n in names if n not in {name for name, _ in parts}]

        def write(shape):
            path = f"/tmp/caad-export.{fmt}"
            writers[fmt](shape, path)
            with open(path, "rb") as f:
                return f.read()

        for name, shape in parts:
            shape.parent = None  # out of run's combined shape: a shape with a parent can't be written alone
            if name:
                shape.label = name  # the part's name in other CAD programs
            if name in r.get("colors", {}):
                from build123d import Color
                try:
                    shape.color = Color(r["colors"][name])  # its colour too (docs/08, Colours)
                except Exception:  # noqa: BLE001 - the row itself says what's wrong
                    pass
        if fmt == "step" and part is None and len(parts) > 1:
            assembly = _combined(parts)
            assembly.label = filename.rsplit("/", 1)[-1].removesuffix(".py")
            files = [{"part": None, "data": write(assembly)}]
        else:
            files = [{"part": name, "data": write(sh)} for name, sh in parts]
        return {"files": files, "summary": _summary(_combined(parts)), "skipped": skipped}
    finally:
        globals()["_current"] = before


def _summary(shape):
    bb = shape.bounding_box()
    out = {"type": type(shape).__name__, "faces": len(shape.faces()), "edges": len(shape.edges()),
           "bbox": [_r(bb.min.X), _r(bb.min.Y), _r(bb.min.Z), _r(bb.max.X), _r(bb.max.Y), _r(bb.max.Z)]}
    try:
        out["volume"] = _r(shape.volume)
    except Exception:  # noqa: BLE001 - e.g. a 2D result
        pass
    return out


# --- Tessellation ----------------------------------------------------------------------------

def _edge_points(edge, tol, angular):
    """Polyline along an edge, sampled by OpenCascade (one call per edge)."""
    if edge.geom_type == GeomType.LINE:
        a, b = edge.position_at(0), edge.position_at(1)
        return [a.X, a.Y, a.Z, b.X, b.Y, b.Z]
    sampler = GCPnts_TangentialDeflection(BRepAdaptor_Curve(edge.wrapped), angular, tol)
    out = []
    for i in range(1, sampler.NbPoints() + 1):
        p = sampler.Value(i)
        out += [p.X(), p.Y(), p.Z()]
    return out


def _plane_outlines(ns, feats, last, shape):
    """Squares for the plane features up to feature `last` that no feature up to there uses yet: corners x y z…,
    sized to the part."""
    from build123d import Plane
    try:
        half = max(10.0, 0.35 * shape.bounding_box().diagonal) if shape is not None and not shape.is_null else 25.0
    except Exception:  # noqa: BLE001 - an empty shape
        half = 25.0
    out = []
    for f in feats[: last + 1]:
        pl = ns.get(f["name"]) if f["kind"] == "plane" and f.get("status") == "ok" else None
        if not isinstance(pl, Plane) or any(f["name"] in g["refs"] for g in feats[f["index"] + 1: last + 1]):
            continue
        corners = []
        for sx, sy in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
            v = pl.origin + pl.x_dir * (sx * half) + pl.y_dir * (sy * half)
            corners += [v.X, v.Y, v.Z]
        out.append({"name": f["name"], "index": f["index"], "on": f["on"], "corners": corners})
    return out


def _sketch_outlines(ns, feats, last, tol=0.05, angular=0.2):
    """Outlines of the named sketches up to feature `last` that no feature up to there uses yet, for the view: a
    private sketch adds no material, so it would be invisible otherwise. Each has its drawn lines and its regions
    (to select in the view and extrude: regions(sk1, ...))."""
    out = []
    for f in feats[: last + 1]:
        name = f["name"]
        if f["kind"] != "sketch" or not name or not isinstance(ns.get(name), BuildSketch):
            continue
        if any(name in g["refs"] or name in g.get("pending", []) for g in feats[f["index"] + 1: last + 1]):
            continue
        c = getattr(ns[name], "_caad_sketch", None)
        edges = []
        if c is not None and getattr(c, "_edges", None):  # every drawn line, also those that close no area (#2)
            edges = [e.moved(pl) for e in c._edges for pl in ns[name].output_placements]
        else:
            try:
                edges = list(ns[name].sketch.edges())
            except Exception:  # noqa: BLE001 - no regions (only points), or a sketch that failed half-way
                edges = []
        try:
            import caad
            regions = _region_meshes(ns[name], caad._sketch_areas(ns[name]))
        except Exception:  # noqa: BLE001 - regions are a help for picking; the outline still shows
            regions = []
        placed = []
        if c is not None:
            from build123d import Location
            for p in (e for e in c._entities if getattr(e, "placed", False)):
                for pl in ns[name].output_placements:
                    v = (pl * Location((p.x, p.y))).position
                    placed += [v.X, v.Y, v.Z]
        if edges or placed:
            out.append({"name": name, "index": f["index"], "on": f["on"], "points": placed, "regions": regions,
                        "edges": [{"points": _edge_points(e, tol, angular)} for e in edges]})
    return out


def sketch_regions(expr):
    """The regions of the sketch a sketch field uses (sk1.sketch or regions(sk1, ...)) in the latest run, to pick them
    in the view: {"name", "regions": [{"at": [x, y], "selected", "triangles": [x y z…], "lines": [x y z…] (segments)}]}.
    Selected: the regions the expression uses (for sk1.sketch, those that are material)."""
    import caad
    from build123d import Vector
    name = _sketch_name(expr)
    ns = (globals().get("_current") or {}).get("ns") or {}
    sk = ns.get(name) if name else None
    if not isinstance(sk, BuildSketch):
        return {"name": None, "regions": []}
    areas = caad._sketch_areas(sk)
    node = ast.parse(expr, mode="eval").body
    if isinstance(node, ast.Call):
        picked = set()
        for arg in node.args[1:]:
            try:
                x, y = eval(compile(ast.Expression(arg), "<regions>", "eval"), dict(ns))  # noqa: S307 - the user's own code
                picked.add(caad._area_at(areas, float(x), float(y)))
            except Exception:  # noqa: BLE001 - a point that isn't one: picks nothing
                pass
        selected = [i in picked for i in range(len(areas))]
    else:
        try:
            material = sk.sketch_local.faces()
        except Exception:  # noqa: BLE001 - no regions
            material = []
        selected = []
        for a in areas:
            x, y = caad._region_point(a)
            selected.append(any(f.is_inside(Vector(x, y, 0)) for f in material))
    return {"name": name, "regions": [{**m, "selected": sel} for m, sel in zip(_region_meshes(sk, areas), selected)]}


def _region_meshes(sk, areas):
    """Each region of sketch `sk` placed in the world, to draw and pick: {"at": [x, y] (a point inside it, in the
    sketch's own coordinates, for regions(sk1, ...)), "triangles": [x y z…], "lines": [x y z…] (segments)}."""
    import caad
    out = []
    for a in areas:
        tris, lines = [], []
        for pl in sk.output_placements:
            face = a.moved(pl)
            BRepMesh_IncrementalMesh(face.wrapped, 0.05, True, 0.2, True)
            loc = TopLoc_Location()
            tri = BRep_Tool.Triangulation_s(face.wrapped, loc)
            if tri is not None:
                trsf = loc.Transformation()
                nodes = [tri.Node(i).Transformed(trsf) for i in range(1, tri.NbNodes() + 1)]
                for i in range(1, tri.NbTriangles() + 1):
                    for k in tri.Triangle(i).Get():
                        p = nodes[k - 1]
                        tris += [p.X(), p.Y(), p.Z()]
            for e in face.edges():
                pts = _edge_points(e, 0.05, 0.2)
                for k in range(0, len(pts) - 3, 3):
                    lines += pts[k:k + 6]
        out.append({"at": list(caad._region_point(a)), "triangles": tris, "lines": lines})
    return out


def tessellate(shape, tol=0.05, angular=0.2):
    """Per-face triangles and per-edge polylines, as flat lists, plus face/edge ids."""
    BRepMesh_IncrementalMesh(shape.wrapped, tol, True, angular, True)  # whole shape: faces share edge points
    positions, indices, face_ranges, face_types = [], [], [], []
    for face in shape.faces():
        loc = TopLoc_Location()
        tri = BRep_Tool.Triangulation_s(face.wrapped, loc)
        start = len(indices)
        if tri is not None:
            trsf = loc.Transformation()
            base = len(positions) // 3
            for i in range(1, tri.NbNodes() + 1):  # vertices are per face: the viewer smooths per face
                p = tri.Node(i).Transformed(trsf)
                positions += [p.X(), p.Y(), p.Z()]
            flip = face.wrapped.Orientation() == TopAbs_REVERSED
            for i in range(1, tri.NbTriangles() + 1):
                a, b, c = tri.Triangle(i).Get()
                indices += [base + a - 1, base + c - 1, base + b - 1] if flip else [base + a - 1, base + b - 1, base + c - 1]
        face_ranges.append([start, len(indices) - start])
        face_types.append(face.geom_type.name)
    edges = [{"points": _edge_points(e, tol, angular), "type": e.geom_type.name} for e in shape.edges()]
    bb = shape.bounding_box()
    return {"positions": positions, "indices": indices,
            "faces": face_ranges, "face_types": face_types, "edges": edges,
            "bbox": [bb.min.X, bb.min.Y, bb.min.Z, bb.max.X, bb.max.Y, bb.max.Z]}


# --- Selection -------------------------------------------------------------------------------

def _r(v, n=3):
    return round(float(v), n)


def _vec(v):
    return [_r(v.X), _r(v.Y), _r(v.Z)]


def _face_info(face):
    info = {"type": face.geom_type.name, "area": _r(face.area), "center": _vec(face.center(CenterOf.MASS))}
    surf = BRepAdaptor_Surface(face.wrapped)
    if face.geom_type == GeomType.PLANE:
        info["normal"] = _vec(face.normal_at())
    elif face.geom_type == GeomType.CYLINDER:
        cyl = surf.Cylinder()
        d, o = cyl.Axis().Direction(), cyl.Axis().Location()
        info.update(radius=_r(cyl.Radius()), axis=[_r(d.X()), _r(d.Y()), _r(d.Z())], axis_point=[_r(o.X()), _r(o.Y()), _r(o.Z())])
    elif face.geom_type == GeomType.SPHERE:
        info["radius"] = _r(surf.Sphere().Radius())
    return info


def _edge_info(edge):
    info = {"type": edge.geom_type.name, "length": _r(edge.length),
            "start": _vec(edge.position_at(0)), "end": _vec(edge.position_at(1))}
    if edge.geom_type == GeomType.CIRCLE:
        info.update(radius=_r(edge.radius), center=_vec(edge.arc_center))
    elif edge.geom_type == GeomType.LINE:
        d = edge.tangent_at(0)
        info["direction"] = _vec(d)
    return info


def _same_set(a, b):
    return len(a) == len(b) and all(any(x.is_same(y) for y in b) for x in a)


def _env():
    import build123d
    cur = globals().get("_current") or {}
    return {**vars(build123d), **cur.get("ns", {})}


def _base_name(part=None, shape=None):
    """Name to start selectors from: the part's builder, or the variable holding the shown shape."""
    cur = globals()["_current"]
    if part:
        return part
    shape = cur["shape"] if shape is None else shape
    for k, v in cur["ns"].items():
        if v is shape and not k.startswith("_"):
            return k
    return None


def _cached_keys(env):
    """group_by keys that compute each object's value once (a key function, which build123d rounds like its own):
    finding a selector groups the same faces by the same keys many times, and a face's centre is slow to compute
    (seconds per click on an imported part with a hundred faces). The values are build123d's own formulas, so the
    groups are the same; the expressions are verified with build123d afterwards anyway."""
    from build123d import Location
    memo = {}

    def keyed(key):
        k = eval(key, env)
        if isinstance(k, Axis):
            inverse = k.location.inverse()
            value = lambda obj: (inverse * Location(obj.center())).position.Z  # noqa: E731 - as ShapeList.group_by
        else:
            value = {SortBy.AREA: lambda o: o.area, SortBy.LENGTH: lambda o: o.length, SortBy.RADIUS: lambda o: o.radius}.get(k)
            if value is None:
                return k

        def cached(obj):
            slot = (key, id(obj))
            if slot not in memo:
                memo[slot] = value(obj)
            return memo[slot]
        return cached
    return keyed


def _candidates(kind, targets, objs, base):
    """Readable selector expressions that might pick exactly `targets` from `objs`."""
    coll = [(f"{base}.{kind}s()", objs)]
    types = {t.geom_type for t in targets}
    if len(types) == 1:
        gt = types.pop()
        coll.append((f"{base}.{kind}s().filter_by(GeomType.{gt.name})", objs.filter_by(gt)))
        # Lines along an axis, or flat faces facing along an axis: build123d's filter_by(Axis.*)
        if gt == GeomType.LINE or gt == GeomType.PLANE:
            direction = (lambda t: t.tangent_at(0)) if gt == GeomType.LINE else (lambda t: t.normal_at())
            for ax in ("X", "Y", "Z"):
                axis = getattr(Axis, ax)
                if all(abs(abs(direction(t).dot(axis.direction)) - 1) < 1e-6 for t in targets):
                    coll.append((f"{base}.{kind}s().filter_by(Axis.{ax})", objs.filter_by(axis)))
    keys = ["Axis.Z", "Axis.X", "Axis.Y", "SortBy.AREA" if kind == "face" else "SortBy.LENGTH"]
    if any(t.geom_type in (GeomType.CIRCLE, GeomType.CYLINDER, GeomType.SPHERE) for t in targets):
        keys.append("SortBy.RADIUS")
    env = _env()
    single = len(targets) == 1
    keyed = _cached_keys(env)

    out = []
    for cexpr, cobjs in coll:
        if not single and _same_set(cobjs, targets):
            out.append((cexpr, False))
        for key in keys:
            try:  # some keys don't apply to every collection (e.g. radius of a plane)
                groups = cobjs.group_by(keyed(key))
            except Exception:  # noqa: BLE001
                continue
            for i, g in enumerate(groups):
                if _same_set(g, targets):
                    if single:
                        end = 0 if i == 0 else -1 if i == len(groups) - 1 else None
                        out.append((f"{cexpr}.sort_by({key})[{end}]", False) if end is not None
                                   else (f"{cexpr}.group_by({key})[{i}][0]", True))
                    else:
                        end = 0 if i == 0 else -1 if i == len(groups) - 1 else i
                        out.append((f"{cexpr}.group_by({key})[{end}]", end not in (0, -1)))
                elif len(g) > len(targets) and all(any(t.is_same(x) for x in g) for t in targets):
                    gi = 0 if i == 0 else -1 if i == len(groups) - 1 else i
                    for key2 in keys:
                        if key2 == key:
                            continue
                        try:
                            sub = g.group_by(keyed(key2))
                        except Exception:  # noqa: BLE001
                            continue
                        for j, h in enumerate(sub):
                            if _same_set(h, targets) and j in (0, len(sub) - 1):
                                je = 0 if j == 0 else -1
                                tail = f".sort_by({key2})[{je}]" if single else f".group_by({key2})[{je}]"
                                out.append((f"{cexpr}.group_by({key})[{gi}]{tail}", gi not in (0, -1)))
    return out


def select(kind, indices):
    """Describe the selected faces/edges and suggest verified build123d selectors for them."""
    cur = globals().get("_current")
    if not cur or cur["shape"] is None:
        return {"items": [], "selectors": []}
    every = _objs(kind)
    indices = [i for i in indices if 0 <= i < len(every)]  # a build may have replaced the model since the pick
    if not indices:
        return {"items": [], "selectors": []}
    targets = [every[i][0] for i in indices]
    items = [{"kind": kind, "index": i, "part": every[i][1], **(_face_info(t) if kind == "face" else _edge_info(t))}
             for i, t in zip(indices, targets)]
    parts = {every[i][1] for i in indices}
    selectors = []
    if len(parts) > 1:  # several parts: a list of each item's own selector
        singles = [select(kind, [i])["selectors"][0] for i in indices]
        return {"items": items, "selectors": [{"expr": "[" + ", ".join(x["expr"] for x in singles) + "]",
                                               "fragile": any(x["fragile"] for x in singles)}]}
    part, shape = every[indices[0]][1], every[indices[0]][2]
    objs = shape.faces() if kind == "face" else shape.edges()
    base = _base_name(part, shape)
    if base:
        env = _env()
        # Verify the best candidates first (robust, then short) and stop at three: evaluating each one is slow on a
        # large part. Fragile ones are only shown when no robust one works.
        candidates = sorted(dict.fromkeys(_candidates(kind, targets, objs, base)), key=lambda c: (c[1], len(c[0])))
        for expr, fragile in candidates:
            if fragile and any(not x["fragile"] for x in selectors):
                break
            try:  # verify: the expression must give exactly the selection
                got = eval(expr, env)
            except Exception:  # noqa: BLE001
                continue
            got = got if isinstance(got, list) else [got]
            if _same_set(got, targets):
                selectors.append({"expr": expr, "fragile": fragile})
                if len(selectors) == 3:
                    break
        if not selectors and len(indices) > 1:
            # No common selector: a list of each item's own best selector.
            singles = [select(kind, [i])["selectors"][0] for i in indices]
            selectors.append({"expr": "[" + ", ".join(x["expr"] for x in singles) + "]",
                              "fragile": any(x["fragile"] for x in singles)})
        if not selectors:
            local = next(k for k, o in enumerate(objs) if o.is_same(targets[0]))
            selectors.append({"expr": f"{base}.{kind}s()[{local}]", "fragile": True})
    return {"items": items, "selectors": selectors}


def measure(picks):
    """Measurements between the selected faces and edges (picks: [{kind, index}]), for the selection's chip: two of
    them give their distance (the shortest between them), and the angle between two flat faces or two straight
    edges; several of one kind give their total area or length. {gen}-free: the page asks right after select().
    Picks the current model doesn't have (a build replaced it since they were made) give no measurements."""
    cur = globals().get("_current")
    if not cur or cur["shape"] is None or not picks:
        return {}
    every = {k: _objs(k) for k in ("face", "edge")}
    if any(not 0 <= p["index"] < len(every[p["kind"]]) for p in picks):
        return {}
    objs = [(p["kind"], every[p["kind"]][p["index"]][0]) for p in picks]
    out = {}
    if len(objs) == 2:
        (ka, a), (kb, b) = objs
        out["distance"] = _r(a.distance_to(b))
        # the angle between the planes or the lines, 0-90 degrees (opposite normals are parallel faces)
        if ka == kb == "face" and a.geom_type == GeomType.PLANE and b.geom_type == GeomType.PLANE:
            ang = a.normal_at().get_angle(b.normal_at())
            out["angle"] = _r(min(ang, 180 - ang))
        elif ka == kb == "edge" and a.geom_type == GeomType.LINE and b.geom_type == GeomType.LINE:
            ang = a.tangent_at(0).get_angle(b.tangent_at(0))
            out["angle"] = _r(min(ang, 180 - ang))
    kinds = {k for k, _ in objs}
    if len(objs) > 1 and kinds == {"face"}:
        out["total_area"] = _r(sum(o.area for _, o in objs))
    elif len(objs) > 1 and kinds == {"edge"}:
        out["total_length"] = _r(sum(o.length for _, o in objs))
    return out


def resolve(kind, expr):
    """Indices that a selector picks in the current shape (to keep a selection across rebuilds)."""
    cur = globals().get("_current")
    if not cur or cur["shape"] is None:
        return []
    try:
        got = eval(expr, _env())
    except Exception:  # noqa: BLE001
        return []
    got = got if isinstance(got, list) else [got]
    return [i for i, (o, _, _) in enumerate(_objs(kind)) if any(o.is_same(g) for g in got)]


# --- Agent helpers ---------------------------------------------------------------------------

def _describe(value, depth=0):
    """Short, readable description of a snippet result."""
    from build123d import Shape
    if isinstance(value, Shape):
        kind = type(value).__name__
        if kind == "Face":
            return {"shape": "Face", **_face_info(value)}
        if kind == "Edge":
            return {"shape": "Edge", **_edge_info(value)}
        d = _summary(value)
        d["shape"] = d.pop("type")
        return d
    if isinstance(value, list) and depth == 0 and value and all(isinstance(v, Shape) for v in value):
        return {"count": len(value), "items": [_describe(v, 1) for v in value[:12]],
                **({"note": f"{len(value) - 12} more not shown"} if len(value) > 12 else {})}
    text = repr(value)
    return text if len(text) <= 4000 else text[:4000] + "…"


def _snippet_env(parts=None):
    env = _env()
    cur = globals().get("_current") or {}
    env["part"] = cur.get("shape")
    env["_caad_parts"] = [shape for _, shape in cur.get("parts") or []]  # each part on its own (render: its own colour)
    env["load_part"] = _part_loader(parts)
    return env


def snippet(code, parts=None):
    """Run code against the open part's namespace (a copy) without touching files or the view. `parts`: the part
    files `load_part` may build (see _part_loader)."""
    import contextlib
    import io
    env = _snippet_env(parts)
    out = io.StringIO()
    value, error = None, None
    try:
        tree = ast.parse(code, "<snippet>")
        last = tree.body.pop() if tree.body and isinstance(tree.body[-1], ast.Expr) else None
        with contextlib.redirect_stdout(out):
            with _InProject():
                exec(compile(tree, "<snippet>", "exec"), env)
            if last is not None:
                value = eval(compile(ast.Expression(last.value), "<snippet>", "eval"), env)
    except Exception as e:  # noqa: BLE001
        line = _error_line(e, "<snippet>")
        error = f"{type(e).__name__}: {e}" + (f" (line {line})" if line else "")
    return {"output": out.getvalue()[-8000:], "value": None if value is None else _describe(value), "error": error}


def render_snippet(code, parts=None, section=None, region=None):
    """Run code and tessellate its result (a Shape or a list of Shapes) for offscreen rendering, sectioned when asked."""
    import contextlib
    import io
    from build123d import Shape
    env = _snippet_env(parts)
    out = io.StringIO()
    try:
        tree = ast.parse(code, "<snippet>")
        last = tree.body.pop() if tree.body and isinstance(tree.body[-1], ast.Expr) else None
        with contextlib.redirect_stdout(out):
            with _InProject():
                exec(compile(tree, "<snippet>", "exec"), env)
            value = eval(compile(ast.Expression(last.value), "<snippet>", "eval"), env) if last is not None else None
    except Exception as e:  # noqa: BLE001
        line = _error_line(e, "<snippet>")
        raise ValueError(f"{type(e).__name__}: {e}" + (f" (line {line})" if line else "")) from None
    if isinstance(value, Shape):
        shapes = [value]
    elif isinstance(value, list) and value and all(isinstance(v, Shape) for v in value):
        shapes = value
    else:
        raise ValueError("The snippet's last expression must be a Shape or a non-empty list of Shapes.")
    kept = [(i, s) for i, s in enumerate(shapes) if s is not None and not s.is_null]
    shapes = [s for _, s in kept]
    meshes = [{**m, "shape": kept[m["shape"]][0]} for m in _render_meshes(shapes, section, region)]  # index in the result
    return {"output": out.getvalue()[-8000:], "meshes": meshes, "summaries": [_summary(s) for s in shapes]}


def _render_meshes(shapes, section=None, region=None):
    """Meshes for an offscreen render. With `section` ({"plane": "XY" | "XZ" | "YZ", "offset": mm, "keep": "below" |
    "above"}) each shape is cut by that plane through the middle of `region` (or of all the shapes) plus the offset,
    keeping the side below (towards -Z, -Y or -X) or above it; each mesh lists the faces on the cut in `cut`, and
    `shape`: the shape it is of (a section leaves out shapes with nothing on the kept side)."""
    from build123d import Compound, Keep, Vector
    if not section:
        return [{**tessellate(s), "cut": [], "shape": i} for i, s in enumerate(shapes)]
    axis = {"XY": 2, "XZ": 1, "YZ": 0}[section["plane"]]
    if region:
        lo, hi = region[axis], region[axis + 3]
    else:
        boxes = [s.bounding_box() for s in shapes]
        lo = min((b.min.X, b.min.Y, b.min.Z)[axis] for b in boxes)
        hi = max((b.max.X, b.max.Y, b.max.Z)[axis] for b in boxes)
    at = (lo + hi) / 2 + float(section.get("offset") or 0)
    normal = [0, 0, 0]
    normal[axis] = 1
    origin = [0, 0, 0]
    origin[axis] = at
    plane = Plane(origin=origin, z_dir=normal)
    keep = Keep.TOP if section.get("keep") == "above" else Keep.BOTTOM
    out = []
    for index, s in enumerate(shapes):
        kept = s.split(plane, keep=keep)
        if kept is None:
            continue
        if isinstance(kept, (list, tuple)):
            kept = Compound(list(kept))
        if kept.is_null or not kept.faces():
            continue
        cut = [i for i, f in enumerate(kept.faces())
               if f.geom_type == GeomType.PLANE and abs(abs(f.normal_at().dot(Vector(*normal))) - 1) < 1e-6
               and abs((f.center().X, f.center().Y, f.center().Z)[axis] - at) < 1e-4]
        out.append({**tessellate(kept), "cut": cut, "shape": index})
    return out


_API_CLASSES = ["Shape", "ShapeList", "Part", "Sketch", "Curve", "Solid", "Face", "Edge", "Wire", "Vertex",
                "Vector", "Plane", "Location", "Axis", "BuildPart", "BuildSketch", "BuildLine"]


def _caad_help(name):
    """api_help for CAAD's own module: constrained sketches (caad.Constrained and its methods)."""
    import caad
    parts = name.removeprefix("caad.").split(".")
    obj = caad
    for part in parts:
        obj = getattr(obj, part, None)
        if obj is None:
            return f"caad has no '{name}'. See api_help('Constrained')."
    if obj is caad.Constrained:
        methods = [f"  c.{m}{inspect.signature(f)} — {(inspect.getdoc(f) or '').splitlines()[0]}".replace("(self, ", "(").replace("(self)", "()")
                   for m, f in vars(caad.Constrained).items() if not m.startswith("_") and callable(f)]
        props = [f"  c.{m} — {inspect.getdoc(f)}" for m, f in vars(caad.Constrained).items() if isinstance(f, property)]
        return "\n\n".join([f"caad.Constrained (from caad import Constrained)", inspect.getdoc(caad),
                             "Methods:\n" + "\n".join(methods), "References:\n" + "\n".join(props)])
    sig = str(inspect.signature(obj)).replace("(self, ", "(").replace("(self)", "()") if callable(obj) else ""
    return f"caad.{name.removeprefix('caad.')}{sig}\n\n{inspect.getdoc(obj) or ''}"


def api_help(name):
    """Signature and docs of a build123d name, from the build123d the page runs (and CAAD's caad module)."""
    import inspect
    import build123d
    name = name.strip().removeprefix("build123d.")
    if name.split(".")[0] in ("Constrained", "caad", "points", "axis", "regions"):  # CAAD's own (build123d has Axis, not axis)
        return _caad_help(name)
    obj = build123d
    try:
        for part in name.split("."):
            obj = getattr(obj, part)
    except AttributeError:
        obj = None
    if obj is not None and obj is not build123d:
        out = [f"build123d {build123d.__version__}: {name}"]
        try:
            sig = inspect.signature(obj)
            if inspect.isclass(obj) and "*args" in str(sig):  # build123d wraps classes: read __init__
                init = inspect.signature(obj.__init__)
                sig = init.replace(parameters=[p for n, p in init.parameters.items() if n != "self"])
            out.append(f"{name}{sig}")
        except (TypeError, ValueError):
            pass
        doc = inspect.getdoc(obj) or "(no docstring)"
        out.append(doc[:6000] + ("…" if len(doc) > 6000 else ""))
        if inspect.isclass(obj):
            if issubclass(obj, __import__("enum").Enum):
                out.append("Members: " + ", ".join(m.name for m in obj))
            else:
                members = sorted(m for m in dir(obj) if not m.startswith("_"))
                out.append("Members: " + ", ".join(members)[:3000])
        return "\n\n".join(out)
    q = name.lower().split(".")[-1]
    hits = [n for n in dir(build123d) if not n.startswith("_") and q in n.lower()]
    for cls in _API_CLASSES:
        c = getattr(build123d, cls, None)
        hits += [f"{cls}.{m}" for m in dir(c) if not m.startswith("_") and q in m.lower()] if c else []
    if not hits:
        return f"No build123d name matches '{name}'."
    lines = []
    for h in hits[:40]:
        o = build123d
        for part in h.split("."):
            o = getattr(o, part, None)
        first = (inspect.getdoc(o) or "").split("\n")[0][:100] if o is not None else ""
        lines.append(f"- {h}: {first}")
    more = f"\n({len(hits) - 40} more)" if len(hits) > 40 else ""
    return f"'{name}' is not an exact name. Matches:\n" + "\n".join(lines) + more


def highlight_indices(expr):
    """Face and edge indices that a selector expression picks in the shown shape."""
    from build123d import Edge, Face
    cur = globals().get("_current")
    if not cur or cur["shape"] is None:
        return {"error": "No part is shown."}
    try:
        got = eval(expr, _env())
    except Exception as e:  # noqa: BLE001
        return {"error": f"{type(e).__name__}: {e}"}
    got = got if isinstance(got, list) else [got]
    faces = [f for f in got if isinstance(f, Face)]
    edges = [e for e in got if isinstance(e, Edge)]
    if len(faces) + len(edges) < len(got):
        others = {type(g).__name__ for g in got if not isinstance(g, (Face, Edge))}
        return {"error": f"The selector returned {', '.join(sorted(others))}; select faces or edges."}
    return {"faces": [i for i, (f, _, _) in enumerate(_objs("face")) if any(f.is_same(g) for g in faces)],
            "edges": [i for i, (e, _, _) in enumerate(_objs("edge")) if any(e.is_same(g) for g in edges)]}


# --- Sketching ---------------------------------------------------------------------------------

def sketch_plane(expr):
    """The plane a sketch on `expr` (a Plane or a planar face) uses: origin and axes, as BuildSketch places it."""
    from build123d import Face, Plane
    try:
        obj = eval(expr, _env())
    except Exception as e:  # noqa: BLE001
        return {"error": f"{type(e).__name__}: {e}"}
    if isinstance(obj, list):
        if len(obj) != 1:
            return {"error": f"The selector returned {len(obj)} faces; select one flat face."}
        obj = obj[0]
    if isinstance(obj, Face) and obj.geom_type != GeomType.PLANE:
        return {"error": "Sketches need a flat face."}
    try:
        plane = obj if isinstance(obj, Plane) else Plane(obj)
    except Exception as e:  # noqa: BLE001
        return {"error": f"Can't sketch on that: {e}"}
    v = lambda d: [round(d.X, 9), round(d.Y, 9), round(d.Z, 9)]  # noqa: E731
    return {"origin": v(plane.origin), "x": v(plane.x_dir), "y": v(plane.y_dir), "z": v(plane.z_dir)}
