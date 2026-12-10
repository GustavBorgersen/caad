"""CAAD's constrained sketches for build123d (docs/06-sketches.md).

    from caad import Constrained

    with BuildSketch(Plane.XY) as sk1:
        with Constrained() as c:
            r = c.rectangle((0, 0), (60, 40))     # geometry: where it is drawn
            c.length(r.bottom, width)             # dimensions: any expression
            c.coincident(r.center, c.origin)

Numbers in entity and shape calls are geometry: the last solved positions, which are the solver's
starting point and the fallback without a solver. Constraints and dimensions are separate calls.
`c.project(edge)` brings the part's own edges and vertices in as fixed references to constrain to;
`c.fillet`, `c.mirror`, `c.linear_pattern` and `c.circular_pattern` make geometry from geometry.
Leaving the block solves the sketch with PlaneGCS and adds its regions to the enclosing BuildSketch:
loops inside loops alternate between material and hole; loops that cross are merged.
`regions(sk1, (x, y), ...)` picks single areas instead, like clicking regions in a CAD program.

PlaneGCS runs in the CAAD page (WebAssembly). Outside CAAD the sketch is built from its stored
geometry, with a warning when that doesn't satisfy the constraints.
"""

import json
import math
import sys
import warnings

__all__ = ["Constrained", "assembly", "axis", "color", "fastened", "flip", "onto", "place", "placements", "planar", "points",
           "regions", "revolute", "slider", "step_body"]

TOLERANCE = 1e-3  # stored geometry is rounded to 0.001 mm
solves = []  # per solved sketch: {"line", "dof", "solver", "message"}; CAAD shows it in the timeline


# --- Entities ---------------------------------------------------------------------------------

class _Entity:
    reference = False  # part geometry projected with c.project: fixed
    hidden = False  # a helper of an operation (a circular pattern's spokes): not shown in the editor

    def __init__(self, sketch, construction):
        self.id = f"{type(self).__name__.lower()}{len(sketch._entities)}"
        self.construction = construction
        self.line = _caller()[0]  # the statement that made it (for CAAD's sketch editor)
        sketch._entities.append(self)


class Point(_Entity):
    """A point; `x`, `y` are its position (after leaving the block: the solved one)."""

    def __init__(self, sketch, x, y, fixed=False, placed=False):
        super().__init__(sketch, True)
        self.x, self.y, self.fixed = _number(x, "x"), _number(y, "y"), fixed
        self.placed = placed  # drawn as a point (c.point), not a corner or an end: where points() puts holes

    def __repr__(self):
        return f"Point({self.x:g}, {self.y:g})"

    def _primitives(self):
        return [{"id": self.id, "type": "point", "x": self.x, "y": self.y, "fixed": self.fixed}]


class Line(_Entity):
    """A line from `start` to `end` (points)."""

    def __init__(self, sketch, start, end, construction=False):
        super().__init__(sketch, construction)
        self.start, self.end = start, end

    @property
    def length(self):
        return math.dist((self.start.x, self.start.y), (self.end.x, self.end.y))

    def __repr__(self):
        return f"Line({self.start!r}, {self.end!r})"

    def _primitives(self):
        return [{"id": self.id, "type": "line", "p1_id": self.start.id, "p2_id": self.end.id}]

    def _edge(self):
        from build123d import Edge
        return Edge.make_line((self.start.x, self.start.y), (self.end.x, self.end.y))


class Circle(_Entity):
    """A circle around `center` (a point) with radius `r`."""

    fixed = False  # a reference's radius is fixed too

    def __init__(self, sketch, center, r, construction=False):
        super().__init__(sketch, construction)
        self.center, self.r = center, _number(r, "r")

    def __repr__(self):
        return f"Circle({self.center!r}, {self.r:g})"

    def _primitives(self):
        out = [{"id": self.id, "type": "circle", "c_id": self.center.id, "radius": self.r}]
        if self.fixed:
            out.append({"id": f"{self.id}_r", "type": "circle_radius", "c_id": self.id, "radius": self.r})
        return out

    def _edge(self):
        from build123d import Edge, Location, Plane
        return Edge.make_circle(self.r, Plane.XY.move(Location((self.center.x, self.center.y))))


class Arc(_Entity):
    """An arc around `center` from `start` to `end`, counter-clockwise (points)."""

    def __init__(self, sketch, center, start, end, construction=False):
        super().__init__(sketch, construction)
        self.center, self.start, self.end = center, start, end

    @property
    def r(self):
        return math.dist((self.center.x, self.center.y), (self.start.x, self.start.y))

    def _angles(self):
        a = math.atan2(self.start.y - self.center.y, self.start.x - self.center.x)
        b = math.atan2(self.end.y - self.center.y, self.end.x - self.center.x)
        return a, b if b > a else b + 2 * math.pi

    def __repr__(self):
        return f"Arc({self.center!r}, {self.start!r}, {self.end!r})"

    def _primitives(self):
        a, b = self._angles()
        return [{"id": self.id, "type": "arc", "c_id": self.center.id, "start_id": self.start.id, "end_id": self.end.id,
                 "radius": self.r, "start_angle": a, "end_angle": b},
                {"id": f"{self.id}_rules", "type": "arc_rules", "a_id": self.id}]

    def _edge(self):
        from build123d import Edge
        a, b = self._angles()
        m = (a + b) / 2
        mid = (self.center.x + self.r * math.cos(m), self.center.y + self.r * math.sin(m))
        return Edge.make_three_point_arc((self.start.x, self.start.y), mid, (self.end.x, self.end.y))


# --- Shapes -------------------------------------------------------------------------------------

class Rectangle:
    """Four lines with horizontal and vertical sides. `corners` start at the first corner given and go
    (x0, y0), (x1, y0), (x1, y1), (x0, y1); `center` is a construction point in the middle."""

    def __init__(self, sketch, corner, opposite, construction):
        (x0, y0), (x1, y1) = _pair(corner), _pair(opposite)
        self.corners = [Point(sketch, x, y) for x, y in ((x0, y0), (x1, y0), (x1, y1), (x0, y1))]
        self.lines = sketch.polyline(*self.corners, close=True, construction=construction)
        self.bottom, self.right, self.top, self.left = self.lines
        self.center = Point(sketch, (x0 + x1) / 2, (y0 + y1) / 2)
        sketch.horizontal(self.bottom, self.top)
        sketch.vertical(self.left, self.right)
        sketch.symmetric(self.corners[0], self.corners[2], self.center)


class Polygon:
    """A closed polyline through `points`; `lines[i]` goes from `points[i]` to the next one."""

    def __init__(self, sketch, points, construction):
        self.points = [sketch._point(p) for p in points]
        self.lines = sketch.polyline(*self.points, close=True, construction=construction)


# --- The sketch -----------------------------------------------------------------------------------

class Constrained:
    """A constrained sketch. Use inside `with BuildSketch(...)`; see the module's docstring."""

    def __init__(self):
        self._entities = []
        self._constraints = []  # (primitive, source line, source text)
        self._origin = self._axes = None
        self._plane = None  # the sketch's plane in 3D (for c.project); None: Plane.XY
        self.faces = None  # after the block: the regions that were added
        self.dof = None  # after the block: degrees of freedom left (None without a solver)
        self.conflicting, self.problem = [], None  # see _build(strict=False)
        self._implied = set()  # constraint ids of copies (mirror, patterns): redundant for arcs, which is expected

    def __enter__(self):
        self._line = _caller()[0]
        from build123d import BuildSketch, Plane
        sketch = BuildSketch._get_context(log=False)
        if sketch is not None and sketch.output_placements:
            self._plane = Plane(sketch.output_placements[0])
        return self

    def __exit__(self, exc_type, exc, tb):
        if exc_type is None:
            self._build()
        return False

    # Entities and shapes. Numbers here are geometry: where it is drawn.

    def point(self, x, y, construction=False):
        """A point at (x, y). Points drawn this way are where `points(sketch)` puts holes, unless construction=True."""
        return Point(self, x, y, placed=not construction)

    def line(self, start, end, construction=False):
        """A line between two points (points or (x, y) pairs)."""
        return Line(self, self._point(start), self._point(end), construction)

    def polyline(self, *points, close=False, construction=False):
        """Lines through the points, sharing their ends; `close` adds the line back to the first."""
        pts = [self._point(p) for p in points]
        pairs = list(zip(pts, pts[1:])) + ([(pts[-1], pts[0])] if close else [])
        return [Line(self, a, b, construction) for a, b in pairs]

    def circle(self, center, r, construction=False):
        """A circle around `center` (a point or (x, y)) with radius `r`."""
        return Circle(self, self._point(center), r, construction)

    def arc(self, center, start, end, construction=False):
        """An arc around `center` from `start` to `end`, counter-clockwise; keeps its ends on the circle."""
        return Arc(self, self._point(center), self._point(start), self._point(end), construction)

    def rectangle(self, corner, opposite, construction=False):
        """A rectangle between two opposite corners; horizontal and vertical sides built in."""
        return Rectangle(self, corner, opposite, construction)

    def polygon(self, *points, construction=False):
        """A closed polygon through the points."""
        return Polygon(self, points, construction)

    def project(self, item, construction=True):
        """Part geometry in the sketch, to constrain to: an edge (a line, circle or arc) or a vertex of the part,
        projected onto the sketch plane as fixed geometry, e.g. `ref1 = c.project(part.edges().sort_by(Axis.Z)[-1])`.
        The selector runs on every build, so the reference follows the part. Only a guide (construction) unless
        construction=False, which makes it part of the sketch's regions."""
        from build123d import Edge, GeomType, Plane, Vector, Vertex
        if isinstance(item, (list, tuple)):
            if len(item) != 1:
                raise ValueError(f"project() takes one edge or vertex; the selector gave {len(item)}.")
            item = item[0]
        plane = self._plane or Plane.XY
        def local(v):
            v = plane.to_local_coords(Vector(v))
            return (v.X, v.Y)

        def point(xy):
            p = Point(self, xy[0], xy[1], fixed=True)
            p.reference = True
            return p

        def made(e):
            e.reference = True
            return e

        if isinstance(item, Vertex):
            return point(local((item.X, item.Y, item.Z)))
        if not isinstance(item, Edge):
            raise TypeError(f"project() takes an edge or a vertex of the part, not {item!r}.")
        if item.geom_type == GeomType.LINE:
            a, b = local(item.position_at(0)), local(item.position_at(1))
            if math.dist(a, b) < TOLERANCE:  # straight through the plane: a point
                return point(a)
            return made(Line(self, point(a), point(b), construction))
        if item.geom_type != GeomType.CIRCLE:
            raise ValueError(f"project() takes lines, circles and arcs; this edge is a {item.geom_type.name.lower()}.")
        if abs(abs(item.normal().dot(plane.z_dir)) - 1) > 1e-6:
            raise ValueError("project() takes circles and arcs parallel to the sketch plane; this one is tilted.")
        center = local(item.arc_center)
        if item.is_closed:
            circle = made(Circle(self, point(center), item.radius, construction))
            circle.fixed = True
            return circle
        s, m, e = (local(item.position_at(t)) for t in (0, 0.5, 1))
        if (s[0] - center[0]) * (m[1] - center[1]) - (s[1] - center[1]) * (m[0] - center[0]) < 0:
            s, e = e, s  # arcs go counter-clockwise
        return made(Arc(self, point(center), point(s), point(e), construction))

    # Operations: new geometry from existing geometry, kept related to it by constraints

    def fillet(self, corner, r):
        """Round the corner where two lines meet with an arc of radius `r` (a dimension), tangent to both; returns
        the arc. The lines now end where the arc starts; the sharp corner stays where they would meet, as a
        construction point (`<arc>.corner`), so dimensions to it keep working."""
        corner = _p(corner)
        lines = [e for e in self._entities if isinstance(e, Line) and (e.start is corner or e.end is corner)]
        if len(lines) != 2:
            raise ValueError(f"fillet() rounds a corner where two lines meet; {len(lines)} line(s) end at {corner!r}.")
        r = _number(r, "radius")
        if r <= 0:
            raise ValueError("fillet() needs a radius above 0.")
        l1, l2 = lines
        far = [ln.start if ln.end is corner else ln.end for ln in lines]
        u, v = (_unit(p.x - corner.x, p.y - corner.y) for p in far)
        theta = math.acos(max(-1.0, min(1.0, u[0] * v[0] + u[1] * v[1])))
        if theta < 1e-6 or math.pi - theta < 1e-6:
            raise ValueError("fillet() needs a corner; these lines are in line.")
        t, w = r / math.tan(theta / 2), _unit(u[0] + v[0], u[1] + v[1])
        h = r / math.sin(theta / 2)
        p1 = Point(self, corner.x + u[0] * t, corner.y + u[1] * t)
        p2 = Point(self, corner.x + v[0] * t, corner.y + v[1] * t)
        center = Point(self, corner.x + w[0] * h, corner.y + w[1] * h)
        for ln, p in ((l1, p1), (l2, p2)):
            if ln.end is corner:
                ln.end = p
            else:
                ln.start = p
        ccw = (p1.x - center.x) * (p2.y - center.y) - (p1.y - center.y) * (p2.x - center.x) > 0
        arc = Arc(self, center, *((p1, p2) if ccw else (p2, p1)), l1.construction and l2.construction)
        arc.corner = corner
        self.on(corner, l1)
        self.on(corner, l2)
        for ln, p in ((l1, p1), (l2, p2)):  # tangent where they meet: the radius there is square to the line
            spoke = Line(self, center, p, True)  # (tangent() plus a shared end is a double root PlaneGCS can't use)
            spoke.hidden = True
            self.perpendicular(ln, spoke)
        self.radius(arc, r)
        return arc

    def mirror(self, about, *items):
        """Copies of the items (lines, circles, arcs, points) mirrored about a line, kept symmetric to them;
        returns the copies in the same order. The line's own ends aren't copied."""
        about = _l(about)
        d = _unit(about.end.x - about.start.x, about.end.y - about.start.y)

        def copy(p):
            if p is about.start or p is about.end:
                return p
            px, py = p.x - about.start.x, p.y - about.start.y
            k = 2 * (px * d[0] + py * d[1])
            q = Point(self, about.start.x + k * d[0] - px, about.start.y + k * d[1] - py, placed=p.placed)
            self.symmetric(p, q, about)
            return q
        return self._copies(items, copy, flip=True)

    def linear_pattern(self, items, count, dx, dy=0):
        """`count` - 1 copies of the items (a list of lines, circles, arcs, points), each moved (dx, dy) from the one
        before; the offsets are dimensions. Returns the copies, [copy][item]: `pat1[0][0]` is the first item's first copy."""
        items, count = list(items), _count(count)
        dx, dy = _number(dx, "dx"), _number(dy, "dy")
        out = []
        for k in range(1, count):
            def copy(p, k=k):
                q = Point(self, p.x + k * dx, p.y + k * dy, placed=p.placed)
                self._difference(p, q, "x", k * dx)
                self._difference(p, q, "y", k * dy)
                return q
            out.append(self._copies(items, copy))
        return out

    def circular_pattern(self, items, count, center, angle=360):
        """`count` - 1 copies of the items (a list of lines, circles, arcs, points) turned about `center` (a point),
        spread over `angle` degrees counter-clockwise (360: evenly all the way round). Returns [copy][item]."""
        items, count, center = list(items), _count(count), self._point(center)
        angle = _number(angle, "angle")
        step = angle / count if abs(abs(angle) - 360) < 1e-9 else angle / max(count - 1, 1)
        spokes = {}  # hidden construction lines from the centre, which the copies' spokes are equal and turned to

        def spoke(p):
            ln = Line(self, center, p, True)
            ln.hidden = True
            return ln
        out = []
        for k in range(1, count):
            a = math.radians(k * step)

            def copy(p, a=a):
                if p is center:
                    return center
                px, py = p.x - center.x, p.y - center.y
                q = Point(self, center.x + px * math.cos(a) - py * math.sin(a), center.y + px * math.sin(a) + py * math.cos(a),
                          placed=p.placed)
                if math.hypot(px, py) < TOLERANCE:
                    self.coincident(p, q)
                    return q
                if id(p) not in spokes:
                    spokes[id(p)] = spoke(p)
                s = spoke(q)
                self._add({"type": "equal_length", "l1_id": spokes[id(p)].id, "l2_id": s.id},
                          {"type": "l2l_angle_ll", "l1_id": spokes[id(p)].id, "l2_id": s.id, "angle": a})
                return q
            out.append(self._copies(items, copy))
        return out

    @property
    def origin(self):
        """The sketch plane's origin: a fixed point."""
        if self._origin is None:
            self._origin = Point(self, 0, 0, fixed=True)
        return self._origin

    @property
    def x_axis(self):
        """The sketch's x axis: a fixed construction line through the origin."""
        return self._axis()[0]

    @property
    def y_axis(self):
        """The sketch's y axis: a fixed construction line through the origin."""
        return self._axis()[1]

    # Constraints

    def coincident(self, a, b):
        """Two points at the same place."""
        self._add({"type": "p2p_coincident", "p1_id": _p(a).id, "p2_id": _p(b).id})

    def horizontal(self, *items):
        """Lines horizontal; or two points at the same height."""
        self._each_line_or_pair(items, "horizontal")

    def vertical(self, *items):
        """Lines vertical; or two points above each other."""
        self._each_line_or_pair(items, "vertical")

    def parallel(self, a, b):
        """Two lines parallel."""
        self._add({"type": "parallel", "l1_id": _l(a).id, "l2_id": _l(b).id})

    def perpendicular(self, a, b):
        """Two lines perpendicular."""
        self._add({"type": "perpendicular_ll", "l1_id": _l(a).id, "l2_id": _l(b).id})

    def tangent(self, a, b):
        """A line, circle or arc tangent to a circle or arc (or a line)."""
        kinds = {Line: "l", Circle: "c", Arc: "a"}
        if type(a) not in kinds or type(b) not in kinds:
            raise TypeError("tangent() takes lines, circles and arcs.")
        ka, kb = kinds[type(a)], kinds[type(b)]
        if ka + kb in ("cl", "al", "ac"):
            a, b, ka, kb = b, a, kb, ka
        if ka + kb == "ll":
            raise TypeError("tangent() needs a circle or arc; for two lines use parallel() or coincident ends.")
        keys = {"lc": ("l_id", "c_id"), "la": ("l_id", "a_id"), "cc": ("c1_id", "c2_id"),
                "aa": ("a1_id", "a2_id"), "ca": ("c_id", "a_id")}[ka + kb]
        self._add({"type": f"tangent_{ka}{kb}", keys[0]: a.id, keys[1]: b.id})

    def equal(self, *items):
        """Lines of equal length, or circles and arcs of equal radius."""
        first = items[0]
        for other in items[1:]:
            if isinstance(first, Line) and isinstance(other, Line):
                self._add({"type": "equal_length", "l1_id": first.id, "l2_id": other.id})
            elif isinstance(first, (Circle, Arc)) and isinstance(other, (Circle, Arc)):
                a, b = (first, other) if not (isinstance(first, Arc) and isinstance(other, Circle)) else (other, first)
                kind = {(Circle, Circle): "cc", (Circle, Arc): "ca", (Arc, Arc): "aa"}[(type(a), type(b))]
                keys = {"cc": ("c1_id", "c2_id"), "ca": ("c1_id", "a2_id"), "aa": ("a1_id", "a2_id")}[kind]
                self._add({"type": f"equal_radius_{kind}", keys[0]: a.id, keys[1]: b.id})
            else:
                raise TypeError("equal() takes lines, or circles and arcs.")

    def fix(self, *points):
        """Points fixed where they are now."""
        for pt in points:
            pt = _p(pt)
            self._add({"type": "coordinate_x", "p_id": pt.id, "x": pt.x}, {"type": "coordinate_y", "p_id": pt.id, "y": pt.y})

    def on(self, point, target):
        """A point on a line (its infinite extension), a circle or an arc."""
        key = {Line: ("point_on_line_pl", "l_id"), Circle: ("point_on_circle", "c_id"), Arc: ("point_on_arc", "a_id")}
        if type(target) not in key:
            raise TypeError("on() takes a line, circle or arc.")
        kind, k = key[type(target)]
        self._add({"type": kind, "p_id": _p(point).id, k: target.id})

    def midpoint(self, point, line):
        """A point in the middle of a line."""
        line = _l(line)
        self._add({"type": "p2p_symmetric_ppp", "p1_id": line.start.id, "p2_id": line.end.id, "p_id": _p(point).id})

    def symmetric(self, a, b, about):
        """Two points symmetric about a line or a point."""
        if isinstance(about, Line):
            self._add({"type": "p2p_symmetric_ppl", "p1_id": _p(a).id, "p2_id": _p(b).id, "l_id": about.id})
        else:
            self._add({"type": "p2p_symmetric_ppp", "p1_id": _p(a).id, "p2_id": _p(b).id, "p_id": _p(about).id})

    # Dimensions: any expression

    def distance(self, a, b, d):
        """Distance between two points, or between a point and a line."""
        d = _number(d, "distance")
        if isinstance(a, Line) or isinstance(b, Line):
            pt, line = (b, a) if isinstance(a, Line) else (a, b)
            self._add({"type": "p2l_distance", "p_id": _p(pt).id, "l_id": line.id, "distance": d})
        else:
            self._add({"type": "p2p_distance", "p1_id": _p(a).id, "p2_id": _p(b).id, "distance": d})

    def hdistance(self, a, b, d):
        """Horizontal distance from point a to point b (b.x - a.x, signed)."""
        self._difference(a, b, "x", _number(d, "hdistance"))

    def vdistance(self, a, b, d):
        """Vertical distance from point a to point b (b.y - a.y, signed)."""
        self._difference(a, b, "y", _number(d, "vdistance"))

    def length(self, line, d):
        """Length of a line."""
        line = _l(line)
        self._add({"type": "p2p_distance", "p1_id": line.start.id, "p2_id": line.end.id, "distance": _number(d, "length")})

    def radius(self, item, r):
        """Radius of a circle or arc."""
        self._add({"type": _round_kind(item, "radius"), _round_key(item): item.id, "radius": _number(r, "radius")})

    def diameter(self, item, d):
        """Diameter of a circle or arc."""
        self._add({"type": _round_kind(item, "diameter"), _round_key(item): item.id, "diameter": _number(d, "diameter")})

    def angle(self, a, b, degrees):
        """Angle between lines a and b in degrees, 0 to 180 (the sign is ignored): the one as drawn, between the
        sides of the lines away from where they meet. Which of the angles at the corner that is comes from where
        the lines are now, so they keep their arrangement when the value changes."""
        a, b = _l(a), _l(b)
        deg = abs(_number(degrees, "angle"))
        self._add({"type": "l2l_angle_ll", "l1_id": a.id, "l2_id": b.id, "angle": _directed_angle(a, b, math.radians(deg)), "degrees": deg})

    # Internals

    def _point(self, p):
        if isinstance(p, Point):
            return p
        x, y = _pair(p)
        return Point(self, x, y)

    def _axis(self):
        if self._axes is None:
            o = self.origin
            self._axes = (Line(self, o, Point(self, 1, 0, fixed=True), True), Line(self, o, Point(self, 0, 1, fixed=True), True))
        return self._axes

    def _each_line_or_pair(self, items, kind):
        if len(items) == 2 and all(isinstance(i, Point) for i in items):
            self._add({"type": f"{kind}_pp", "p1_id": items[0].id, "p2_id": items[1].id})
            return
        for item in items:
            self._add({"type": f"{kind}_l", "l_id": _l(item).id})

    def _difference(self, a, b, prop, d):
        self._add({"type": "difference", "param1": {"o_id": _p(a).id, "prop": prop},
                   "param2": {"o_id": _p(b).id, "prop": prop}, "difference": d})

    def _copies(self, items, copy, flip=False):
        """Copies of entities, with copy(point) making (or reusing) each point's copy once; `flip`: mirrored, so arcs
        run the other way."""
        made, first = {}, len(self._constraints)

        def pt(p):
            if id(p) not in made:
                made[id(p)] = copy(p)
            return made[id(p)]
        out = []
        for it in items:
            if isinstance(it, Point):
                out.append(pt(it))
            elif isinstance(it, Line):
                out.append(Line(self, pt(it.start), pt(it.end), it.construction))
            elif isinstance(it, Circle):
                c = Circle(self, pt(it.center), it.r, it.construction)
                self.equal(it, c)
                out.append(c)
            elif isinstance(it, Arc):
                ends = (pt(it.end), pt(it.start)) if flip else (pt(it.start), pt(it.end))
                out.append(Arc(self, pt(it.center), *ends, it.construction))
            else:
                raise TypeError(f"Expected lines, circles, arcs or points to copy, not {it!r}.")
        self._implied.update(c[0]["id"] for c in self._constraints[first:])
        return out

    def _add(self, *primitives):
        line, text = _caller()
        for p in primitives:
            p["id"] = f"k{len(self._constraints)}"
            self._constraints.append((p, line, text))

    def _primitives(self):
        # points first: an operation (a fillet) can give an earlier line a later point, and PlaneGCS needs them defined first
        ents = [e for e in self._entities if isinstance(e, Point)] + [e for e in self._entities if not isinstance(e, Point)]
        return [p for e in ents for p in e._primitives()] + [c[0] for c in self._constraints]

    def _build(self, strict=True):
        """Solve and add the regions. CAAD's sketch editor builds with strict=False: problems are kept in
        `conflicting` (constraint ids) and `problem` instead of raised, and no regions are made."""
        from build123d import BuildSketch
        sketch = BuildSketch._get_context(log=False)
        if sketch is not None:
            sketch._caad_sketch = self  # for points(sketch)
        self.conflicting, self.problem = [], None
        result = _solver()(self._primitives())
        info = {"line": self._line, "dof": None, "solver": None, "message": None}
        solves.append(info)
        if result is None:  # no solver: the stored geometry, checked against the constraints
            bad = [c for c in self._constraints if _residual(c[0], self._by_id()) > TOLERANCE]
            if bad:
                info["message"] = "Built from the stored geometry, which doesn't satisfy " + _describe(bad) + \
                    ". Open the part in CAAD (or install planegcs) to solve the sketch."
                warnings.warn(info["message"], stacklevel=3)
        else:
            info["solver"] = "planegcs"
            texts = {c[0]["id"]: c for c in self._constraints}
            conflicting = [texts[i] for i in result["conflicting"] if i in texts]
            if conflicting:
                self.conflicting = [c[0]["id"] for c in conflicting]
                self.problem = "Conflicting constraints: " + _describe(conflicting) + "."
            elif result["status"] not in (0, 1):
                self.problem = ("The sketch's constraints can't be solved from its stored geometry; "
                                "check the dimensions (a size of 0 or a length that can't be reached?).")
            if self.problem:
                if strict:
                    raise ValueError(self.problem)
                return
            self._apply(result["primitives"])
            self.dof = info["dof"] = result["dof"]
            redundant = [texts[i] for i in result["redundant"] if i in texts and i not in self._implied]
            if redundant:
                info["message"] = "Redundant constraints (already implied by others): " + _describe(redundant) + "."
        if not strict:
            return
        self._edges = [e._edge() for e in self._entities if not e.construction and hasattr(e, "_edge")]
        self.faces = _regions(self._edges)
        if self.faces is not None:
            from build123d import BuildSketch, add
            if BuildSketch._get_context(log=False) is not None:
                add(self.faces)

    def _by_id(self):
        return {e.id: e for e in self._entities}

    def _apply(self, primitives):
        entities = self._by_id()
        for p in primitives:
            e = entities.get(p["id"])
            if isinstance(e, Point):
                e.x, e.y = p["x"], p["y"]
            elif isinstance(e, Circle):
                e.r = p["radius"]


def points(sketch, reverse=False, far=None):
    """Where the points drawn in a constrained sketch (with c.point) are, as locations turned like the sketch:
    `with Locations(*points(sk1)): Hole(radius=2.5)` makes a hole at each point. A hole starts at its location and
    drills against the sketch plane's normal: into the face the sketch is on.

    reverse: drill the other way (along the normal) — for a sketch on a plane under the part, or between two extrudes.
    far: the part (its builder, e.g. `far=plate`): start each hole where its line leaves the part on the far side and
         drill back toward the sketch, so a counterbore or countersink is on that face."""
    from build123d import Axis, Location, Plane
    c = getattr(sketch, "_caad_sketch", None)
    if c is None:
        raise TypeError(f"points() takes a sketch with a Constrained block (`with BuildSketch(...) as sk1:`), not {sketch!r}.")
    placed = [e for e in c._entities if isinstance(e, Point) and e.placed]
    if not placed:
        raise ValueError("The sketch has no points to use: draw them with c.point(x, y) (the point tool).")
    locations = [pl * Location((p.x, p.y)) for pl in sketch.output_placements for p in placed]
    if reverse:  # turned over: the hole's -Z (its drilling direction) flips
        locations = [loc * Location((0, 0, 0), (180, 0, 0)) for loc in locations]
    if far is None:
        return locations
    shape = getattr(far, "part", far)
    out = []
    for loc in locations:
        plane = Plane(loc)
        drill = -plane.z_dir
        ahead = [pt for pt, _ in shape.find_intersection_points(Axis(plane.origin, drill)) if (pt - plane.origin).dot(drill) > 1e-6]
        if not ahead:
            raise ValueError(f"A hole at ({plane.origin.X:g}, {plane.origin.Y:g}, {plane.origin.Z:g}) doesn't go through the part, "
                             "so it has no far side: drill the other way, or leave out far=.")
        exit_ = max(ahead, key=lambda pt: (pt - plane.origin).dot(drill))
        out.append(Location(Plane(origin=exit_, x_dir=plane.x_dir, z_dir=drill)))  # drills back (its -Z) toward the sketch
    return out


def axis(sketch, line):
    """The 3D axis along a line of a constrained sketch, from its start to its end:
    `revolve(sk1.sketch, axis=axis(sk1, line1))` turns the sketch about that line. Draw the line as a
    construction line (it is then no edge of the profile); it may be in another sketch than the profile."""
    from build123d import Axis, Location
    c = getattr(sketch, "_caad_sketch", None)
    if c is None:
        raise TypeError(f"axis() takes a sketch with a Constrained block (`with BuildSketch(...) as sk1:`), not {sketch!r}.")
    if not isinstance(line, Line) or not any(e is line for e in c._entities):
        raise TypeError(f"axis() takes a line of that sketch (such as line1 or rect1.left), not {line!r}.")
    pl = sketch.output_placements[0]
    a, b = ((pl * Location((p.x, p.y))).position for p in (line.start, line.end))
    if (b - a).length < TOLERANCE:
        raise ValueError("The axis line has no length.")
    return Axis(a, b - a)


def flip(plane, x=False, y=False):
    """The plane with its X and/or Y direction reversed, at the same origin: `flip(Plane.XY.offset(10), x=True)`.
    A plane is right-handed (its normal is X × Y), so reversing one of them also turns the plane to face the other
    way; reversing both is a half turn about the normal, which keeps it."""
    from build123d import Plane
    if not isinstance(plane, Plane):
        raise TypeError(f"flip() takes a plane, not {plane!r}.")
    xd = -plane.x_dir if x else plane.x_dir
    yd = -plane.y_dir if y else plane.y_dir
    return Plane(origin=plane.origin, x_dir=xd, z_dir=xd.cross(yd))


def step_body(path, body):
    """One body of an assembly STEP file, to insert as a part of its own (docs/08, Import):
    `insert(step_body("imports/gearbox.step", "shaft"))`. `body` is the body's label, as the program that wrote the
    file named it, or its number from 0 when the labels don't tell the bodies apart. A file of one body is
    `import_step(path)`. The path is relative to the project's folder, which designs run in."""
    from build123d import import_step
    bodies = list(import_step(path).children)
    labels = [c.label for c in bodies]
    if isinstance(body, int) and not isinstance(body, bool):
        if not 0 <= body < len(bodies):
            raise ValueError(f"{path} has {len(bodies)} bodies (0 to {len(bodies) - 1}), not {body}.")
        found = bodies[body]
    elif body in labels:
        found = bodies[labels.index(body)]
    else:
        raise ValueError(f"{path} has no body {body!r}; its bodies: " + (", ".join(repr(x) for x in labels) or "none"))
    found.parent = None  # out of the file's assembly: a part of its own
    return found


def regions(sketch, *at):
    """Single regions of a sketch, by a point inside each (in the sketch's own coordinates), to extrude or revolve
    only those: `extrude(regions(sk1, (5, 3), (-5, 3)), amount=5)`. Every area the sketch's lines enclose is a
    region of its own: a circle inside a rectangle makes two (the ring and the disc), a line across a rectangle
    splits it in two, and crossing circles make three. (`sk1.sketch` instead alternates material and hole.)
    Chosen regions that touch are merged."""
    from build123d import Sketch
    if not hasattr(sketch, "output_placements"):
        raise TypeError(f"regions() takes a sketch (`with BuildSketch(...) as sk1:`), not {sketch!r}.")
    if not at:
        raise ValueError("Choose at least one region: regions(sk1, (x, y)) with a point inside it.")
    areas = _sketch_areas(sketch)
    chosen = []
    for p in at:
        x, y = _pair(p)
        i = _area_at(areas, x, y)
        if i is None:
            raise ValueError(f"No region of the sketch contains ({x:g}, {y:g}): the point is outside its closed loops "
                             "or on a line. Choose the regions again.")
        if i not in chosen:
            chosen.append(i)
    faces = [areas[i] for i in chosen]
    if len(faces) > 1:
        faces = faces[0].fuse(*faces[1:]).clean().faces()
    return Sketch([f.moved(pl) for pl in sketch.output_placements for f in faces])


# --- Mates (docs/08): parts placed after the run, along a tree of mates ----------------------------
#
# Every part is built where it was drawn. The helpers only record mates and placements in the design's module
# (its globals), so later features still see the parts as drawn; placements() and assembly() place them after.

class Mate:
    """A mate recorded by fastened(), revolute(), slider() or planar(): `kind`, the parts' names `a` (the part it attaches to)
    and `b` (the part that moves), each part's frame as drawn (`frame_a`, `frame_b`: Locations), the value (`angle`
    in degrees about the frames' Z, or `position` in mm along it), its `range` and the file's `line`. A planar mate has `x`, `y` and `offset` instead, in mm along the first frame's
    X, its Y (times `y_sign`) and its Z, with `x_range` and `y_range`."""
    x = y = offset = 0.0  # offset: a fastened or revolute mate's too (a fastened mate's turn is in `value`)
    x_range = y_range = None
    y_sign = 1
    reverse = False

    def __init__(self, kind, a, b, frame_a, frame_b, value, range_, line):
        self.kind, self.a, self.b = kind, a, b
        self.frame_a, self.frame_b = frame_a, frame_b
        self.value, self.range, self.line = value, range_, line

    @property
    def angle(self):
        return self.value if self.kind == "revolute" else None

    @property
    def position(self):
        return self.value if self.kind == "slider" else None

    def motion(self, value=None):
        """The free movement at `value` (default: the mate's own) as a Location in the first part's frame."""
        from build123d import Location
        v = self.value if value is None else value
        if self.kind == "revolute":  # the frames' Z is turned by reverse, which only the angle follows
            return Location((0, 0, -self.offset if self.reverse else self.offset), (0, 0, v))
        if self.kind == "slider":
            return Location((0, 0, v))
        if self.kind == "fastened":
            return Location((0, 0, self.offset), (0, 0, v))
        if self.kind == "planar":
            return Location((self.x, self.y_sign * self.y, self.offset))
        return Location()

    def transform(self, value=None):
        """Where b is relative to a: a's frame × the motion × b's frame⁻¹."""
        return self.frame_a * self.motion(value) * self.frame_b.inverse()

    def __repr__(self):
        v = f", x={self.x:g}, y={self.y:g}" if self.kind == "planar" else f", {self.value:g}" if self.kind != "fastened" else ""
        return f"{self.kind}({self.a}, {self.b}{v})"


def _user_globals():
    """The globals of the user's file that called into caad: its design's module (the kernel's run namespace)."""
    f = sys._getframe(1)
    while f is not None and f.f_code.co_filename == __file__:
        f = f.f_back
    return f.f_globals if f is not None else {}


def _records(g):
    rec = g.get("__caad_mates__")
    if rec is None:
        rec = g["__caad_mates__"] = {"mates": [], "places": {}}
    return rec


def _design_parts(g):
    """The design's parts in the file's order: [(name, builder)] of its BuildPart blocks. Not the parts it imports
    (`from designs.gearbox import shaft`): those are parts of their own design, here only to insert."""
    from build123d import BuildPart

    def own(b):  # made in this file; a snippet's globals are a copy of the design's, so compare files
        frame = getattr(b, "_python_frame", None)
        return frame is None or frame.f_globals.get("__file__") == g.get("__file__")

    out, seen = [], set()
    for k, v in list(g.items()):
        if isinstance(v, BuildPart) and not k.startswith("_") and id(v) not in seen and own(v):
            seen.add(id(v))
            out.append((k, v))
    return out


def _part_name(g, part, what):
    """The name of a part given as its builder (`lid`) or its name."""
    for name, b in _design_parts(g):
        if part is b or part == name or part is getattr(b, "part", None):
            return name
    raise TypeError(f"{what}: {part!r} is no part of this design (give the part, as in `with BuildPart() as lid:`).")


def _owner(g, geo, what):
    """(part name, the edge or face) for one edge or face of a part (a one-item selector result works too)."""
    from build123d import Edge, Face, ShapeList
    if isinstance(geo, ShapeList):
        if len(geo) != 1:
            raise ValueError(f"{what}: select one edge or face, not {len(geo)}.")
        geo = geo[0]
    if not isinstance(geo, (Edge, Face)):
        raise TypeError(f"{what}: give an edge or a face of a part (such as box.edges()...[-1]), not {geo!r}.")
    for name, b in _design_parts(g):
        shape = b.part
        if shape is None or shape.is_null:
            continue
        pool = shape.edges() if isinstance(geo, Edge) else shape.faces()
        if any(geo.is_same(x) for x in pool):
            return name, geo
    raise ValueError(f"{what}: that {type(geo).__name__.lower()} is on none of the design's parts.")


def _perpendicular(z):
    from build123d import Vector
    ref = Vector(1, 0, 0) if abs(z.X) < 0.9 else Vector(0, 1, 0)
    return (ref - z * ref.dot(z)).normalized()


def _geometry(geo, what):
    """What geometry gives a mate: ("axis", "circle" or "plane", origin, direction). A straight edge: its line (from its
    middle); a circular edge: an axis through its centre along its normal; a cylindrical face: its axis; a flat face:
    the middle of its outline (its centroid would shift with every hole in it) and its normal out of the part."""
    from build123d import Axis, CenterOf, Edge, GeomType
    if isinstance(geo, Edge):
        if geo.geom_type == GeomType.LINE:  # the same direction whichever way the edge runs: its largest component positive
            d = Axis(geo).direction.normalized()
            big = max((d.X, d.Y, d.Z), key=abs)
            return "axis", geo.center(), d if big > 0 else -d
        if geo.geom_type == GeomType.CIRCLE:
            return "circle", geo.arc_center, geo.normal().normalized()
    else:
        if geo.geom_type == GeomType.PLANE:
            c = geo.center()
            n = geo.normal_at(c).normalized()
            middle = geo.center(CenterOf.BOUNDING_BOX)
            return "plane", middle - n * (middle - c).dot(n), n
        if geo.geom_type == GeomType.CYLINDER:
            ax = geo.axis_of_rotation
            d = ax.direction.normalized()
            c = geo.center()
            return "axis", ax.position + d * (c - ax.position).dot(d), d
    raise ValueError(f"{what}: a mate takes a straight or circular edge, or a flat or cylindrical face.")


def _centred(kind, geo_a, geo_b):
    """Do the two centres meet? In a fastened mate always; in a revolute when both have one: circular edges and flat
    faces do (a wheel on its axle), a straight edge or a cylinder has no place of its own along its axis (a hinge)."""
    return kind == "fastened" or kind == "revolute" and "axis" not in (geo_a[0], geo_b[0])


def _frames(geo_a, geo_b, flip=False, reverse=False, centres=False):
    """Both parts' frames, B's oriented from A's so that geometry that already coincides gives no movement: along an
    axis the same direction, origin the point on B's axis nearest A's origin; a flat face's frame faces against A's,
    origin A's origin on B's plane. B's X is A's X (on B's plane). `flip` turns B over: its Z the other way, so B is
    turned half round about X and still moves along A's Z. `reverse` turns both frames' Z: nothing moves, but the
    value counts the other way. `centres`: B's origin is its own, so that the two centres meet (see _centred)."""
    from build123d import Location, Plane
    _, oa, za = geo_a
    xa = _perpendicular(za)
    kind_b, ob, nb = geo_b
    if kind_b != "plane":
        zb = nb if nb.dot(za) >= 0 else -nb
        ob = ob if centres else ob + zb * (oa - ob).dot(zb)
    else:
        zb = -nb
        ob = ob if centres else oa - nb * (oa - ob).dot(nb)
    xb = xa - zb * xa.dot(zb)
    xb = xb.normalized() if xb.length > 1e-6 else _perpendicular(zb)
    if flip:
        zb = -zb
    if reverse:
        za, zb = -za, -zb
    return Location(Plane(origin=oa, x_dir=xa, z_dir=za)), Location(Plane(origin=ob, x_dir=xb, z_dir=zb))


def _connected(rec, a, b):
    """Are parts a and b already joined by the mates so far (a new mate between them would close a loop)?"""
    seen, todo = {a}, [a]
    while todo:
        p = todo.pop()
        for m in rec["mates"]:
            for x, y in ((m.a, m.b), (m.b, m.a)):
                if x == p and y not in seen:
                    seen.add(y)
                    todo.append(y)
    return b in seen


def _in_range(kind, what, value, range_, unit):
    """`range_` as (min, max) numbers (None: no limit); an error when it isn't that, or `value` is outside it."""
    if range_ is None:
        return None
    try:
        lo, hi = (float(x) for x in range_)
    except (TypeError, ValueError):
        raise TypeError(f"{kind}: {'range' if what in ('angle', 'position') else what + '_range'} is (min, max), not {range_!r}.") from None
    if not lo <= value <= hi:
        raise ValueError(f"{kind}: {what} {value:g}{unit} is outside its range {lo:g} to {hi:g}.")
    return lo, hi


def _mate(kind, a, b, value=0, range_=None, flip=False, reverse=False):
    g = _user_globals()
    line = _caller()[0]
    as_drawn = kind == "fastened" and not (_is_geometry(a) and _is_geometry(b))
    if as_drawn:
        if _is_geometry(a) or _is_geometry(b):
            raise TypeError("fastened: give two parts (they stay as drawn), or an edge or face of each (brought together).")
        na, nb = _part_name(g, a, "fastened"), _part_name(g, b, "fastened")
    else:
        (na, ga), (nb, gb) = _owner(g, a, f"{kind}: the first"), _owner(g, b, f"{kind}: the second")
    if na == nb:
        raise ValueError(f"{kind}: both are on {na}; a mate joins two parts.")
    rec = _records(g)
    if _connected(rec, na, nb):
        raise ValueError(f"{kind}({na}, {nb}) closes a loop: {nb} is already attached to {na} through other mates; not supported yet.")
    range_ = _in_range(kind, *(("angle", value, range_, "°") if kind == "revolute" else ("position", value, range_, " mm")))
    if as_drawn:
        from build123d import Location
        fa, fb = Location(), Location()
    else:
        ga, gb = _geometry(ga, f"{kind}: the first"), _geometry(gb, f"{kind}: the second")
        flat = [x[0] == "plane" for x in (ga, gb)]
        if kind == "slider" and all(flat):
            raise ValueError("slider: two flat faces give no direction to slide in. Use planar (slides any way along the "
                             "faces), or an edge of each part that runs the way it slides.")
        if kind == "planar" and not all(flat):
            raise ValueError("planar: give a flat face of each part.")
        fa, fb = _frames(ga, gb, flip, reverse, _centred(kind, ga, gb))
    m = Mate(kind, na, nb, fa, fb, float(value), range_, line)
    rec["mates"].append(m)
    return m


def _is_geometry(x):
    from build123d import Edge, Face, ShapeList
    return isinstance(x, (Edge, Face, ShapeList))


def fastened(a, b, offset=0, angle=0, flip=False):
    """Part b doesn't move relative to part a (docs/08). With two parts, `fastened(box, lid)`, it stays where it was
    drawn. With an edge or face of each, it is brought there, centre to centre: two flat faces against each other, a
    circular edge on a circular edge (a screw in its hole), two axes on one line. offset is the gap in mm along the
    first one's normal or axis, angle turns b about it in degrees, flip=True turns b over, end for end."""
    if (offset or angle or flip) and not (_is_geometry(a) and _is_geometry(b)):
        raise TypeError("fastened: offset, angle and flip need an edge or face of each part; two parts stay as drawn.")
    m = _mate("fastened", a, b, angle, flip=flip)
    m.offset = float(offset)
    return m


def revolute(a, b, angle=0, offset=0, range=None, reverse=False, flip=False):  # noqa: A002 - range is the mate's argument
    """A hinge (docs/08): part b turns about an axis of part a, `angle` degrees from where it was drawn.
    a and b are geometry, one of each part: a straight or circular edge or a cylindrical face (its axis), or a flat
    face (its normal through its centre). Two circular edges or flat faces meet centre to centre (a wheel against its
    axle's end); a straight edge or a cylinder only lines up the axes, and b stays where it is along them (a hinge).
    offset moves b along the axis, a gap in mm. range=(min, max) limits the angle. reverse=True: a positive angle turns
    the other way (at 0 nothing moves). flip=True: b is turned over, end for end (the angle turns the same way)."""
    m = _mate("revolute", a, b, angle, range, flip, reverse)
    m.offset, m.reverse = float(offset), bool(reverse)
    return m


def slider(a, b, position=0, range=None, reverse=False, flip=False):  # noqa: A002 - range is the mate's argument
    """A slide (docs/08): part b moves along an axis of part a, `position` mm from where it was drawn. a and b as for
    revolute(). range=(min, max) limits the position. reverse=True: a positive position slides the other way (at 0
    nothing moves). flip=True: b is turned over, end for end (the position slides the same way)."""
    return _mate("slider", a, b, position, range, flip, reverse)


def planar(a, b, x=0, y=0, offset=0, x_range=None, y_range=None, flip=False):
    """Face on face (docs/08): part b slides any way along a flat face of part a, the faces parallel. a and b are a
    flat face of each part. x and y are mm along the face from where b was drawn: x towards +X and y towards +Y or +Z
    of the part as drawn (on a face that looks along X: x towards +Y, y towards +Z). offset is the gap between the
    faces; x_range and y_range=(min, max) limit the slide. The faces look at each other; flip=True turns b over, so
    they look the same way."""
    ranges = _in_range("planar", "x", x, x_range, " mm"), _in_range("planar", "y", y, y_range, " mm")
    m = _mate("planar", a, b, flip=flip)
    m.x, m.y, m.offset = float(x), float(y), float(offset)
    m.x_range, m.y_range = ranges
    m.y_sign = 1 if max(m.frame_a.y_axis.direction, key=abs) > 0 else -1  # y the same way on opposite faces
    return m


def place(part, location=None, fixed=None):
    """Where a part is, when no mate places it (docs/08): `place(lid, Location((x, y, z), (rx, ry, rz)))` moves it
    from where it was drawn. fixed=True fixes it there (it can't be dragged; parts mated to it follow it);
    `place(box, fixed=False)` releases the first part, which is fixed by default. At most one per part."""
    from build123d import Location
    g = _user_globals()
    name = _part_name(g, part, "place")
    rec = _records(g)
    if name in rec["places"]:
        raise ValueError(f"{name} is placed already on line {rec['places'][name]['line']}: one place() per part.")
    if location is not None and not isinstance(location, Location):
        raise TypeError(f"place: the location is a Location((x, y, z), (rx, ry, rz)), not {location!r}.")
    rec["places"][name] = {"location": location, "fixed": fixed, "line": _caller()[0]}


def _path(mates, start, end):
    """The mates from part `start` to part `end`: [(mate, forward: from its a to its b)], or None when none join them."""
    seen, todo = {start}, [(start, [])]
    while todo:
        p, way = todo.pop(0)
        if p == end:
            return way
        for m in mates:
            for x, y in ((m.a, m.b), (m.b, m.a)):
                if x == p and y not in seen:
                    seen.add(y)
                    todo.append((y, way + [(m, x == m.a)]))
    return None


def _at_value(m, value):
    """A copy of mate `m` at another value: an angle or position, (x, y) for a planar mate."""
    import copy
    m = copy.copy(m)
    if m.kind == "planar":
        m.x, m.y = _pair(value)
    else:
        m.value = float(value)
    return m


class _MovedSketch:
    """A sketch's builder moved by a Location, as onto() gives it to points(), regions() and axis()."""

    def __init__(self, sketch, loc):
        self._of, self._loc = sketch, loc
        self._caad_sketch = getattr(sketch, "_caad_sketch", None)
        self.output_placements = [loc * pl for pl in sketch.output_placements]

    @property
    def sketch_local(self):  # only when asked for: a sketch with only points has none
        return self._of.sketch_local

    @property
    def sketch(self):
        return self._of.sketch.moved(self._loc)


def _moved(obj, loc):
    """A sketch (its builder, for points(), regions() and axis()), shape, location, plane or axis, or a list, moved by `loc`."""
    from build123d import Axis, BuildSketch, Location, Plane, Shape, ShapeList
    if isinstance(obj, BuildSketch):
        return _MovedSketch(obj, loc)
    if isinstance(obj, (list, tuple)):
        moved = [_moved(x, loc) for x in obj]
        return ShapeList(moved) if isinstance(obj, ShapeList) else moved
    if isinstance(obj, Shape):
        return obj.moved(loc)
    if isinstance(obj, Location):
        return loc * obj
    if isinstance(obj, Plane):
        return Plane(loc * obj.location)
    if isinstance(obj, Axis):
        a, b = ((loc * Location(p)).position for p in (obj.position, obj.position + obj.direction))
        return Axis(a, b - a)
    raise TypeError(f"onto() takes a sketch, faces, edges, locations, a plane or an axis, not {obj!r}.")


def onto(part, objects, on, at=None):
    """Geometry of one part where another part meets it (docs/08): `extrude(onto(lid, sk3.sketch, on=box,
    at={lid_hinge: 60}), amount=5)` in the lid's block makes material where sk3, on the box, is when the hinge is at 60.
    It is part of the lid from then on and moves with it: `at` has the value of every mate between the two parts that
    can move ((x, y) for a planar mate), so moving the parts later never changes the lid's shape."""
    g = _user_globals()
    part, on = _part_name(g, part, "onto: the part"), _part_name(g, on, "onto: on")
    at = dict(at or {})
    way = _path(_records(g)["mates"], on, part)
    if way is None:
        raise ValueError(f"onto: no mates before this row join {on} and {part}.")
    from build123d import Location
    loc = Location()  # `part` in the coordinates of `on`
    for m, forward in way:
        if m in at:
            m = _at_value(m, at[m])
        elif m.kind != "fastened":
            name = next((k for k, v in g.items() if v is m), None) or "<the mate's name>"
            raise ValueError(f"onto: say where {m!r} was: at={{{name}: {(m.x, m.y) if m.kind == 'planar' else format(m.value, 'g')}}}.")
        t = m.transform()
        loc = loc * (t if forward else t.inverse())
    return _moved(objects, loc.inverse())


def solve_mates(g):
    """The design's parts placed along the mate tree: {"placements": {name: Location}, "by": {name: (mate, parent)},
    "fixed": [names], "roots": [names]}. Roots are the fixed parts (by default the first part), then one part of each
    group of parts not attached to them: the one with a place() row, else the first in the file."""
    from build123d import Location
    names = [n for n, _ in _design_parts(g)]
    rec = g.get("__caad_mates__") or {"mates": [], "places": {}}
    places = rec["places"]
    mates = [m for m in rec["mates"] if m.a in names and m.b in names]

    def is_fixed(n):
        p = places.get(n)
        return p["fixed"] if p and p["fixed"] is not None else bool(names) and n == names[0]

    fixed = [n for n in names if is_fixed(n)]
    pos, by, roots = {}, {}, []

    def walk(root):
        p = places.get(root)
        pos[root] = p["location"] if p and p["location"] is not None else Location()
        roots.append(root)
        todo = [root]
        while todo:
            parent = todo.pop(0)
            for m in mates:
                if parent not in (m.a, m.b):
                    continue
                child = m.b if m.a == parent else m.a
                if child in pos:
                    continue
                t = m.transform()
                pos[child] = pos[parent] * (t if m.a == parent else t.inverse())
                by[child] = (m, parent)
                todo.append(child)

    def group(start):
        seen, todo = [start], [start]
        while todo:
            p = todo.pop(0)
            for m in mates:
                for x, y in ((m.a, m.b), (m.b, m.a)):
                    if x == p and y not in seen:
                        seen.append(y)
                        todo.append(y)
        return seen

    for n in fixed:
        if n not in pos:
            walk(n)
    for n in names:
        if n not in pos:
            members = group(n)
            walk(next((x for x in members if x in places), members[0]))
    return {"placements": pos, "by": by, "fixed": fixed, "roots": roots}


def placements():
    """{part name: Location} of the design's parts: where its mates and place() rows put them."""
    return solve_mates(_user_globals())["placements"]


def color(part, value):
    """A part's colour, in CAAD's view and in STEP files: a CSS colour name or "#rrggbb", `color(lid, "orange")`.
    A row after the part's block; it changes nothing about the part's shape."""
    from build123d import Color
    g = _user_globals()
    name = _part_name(g, part, "color")
    Color(value)  # an unknown name is an error here, at its row
    _records(g).setdefault("colors", {})[name] = value


def assembly():
    """The design's parts where its mates put them, as a Compound labelled with the parts' names:
    `export_step(assembly(), "box.step")`."""
    from build123d import Compound
    g = _user_globals()
    pos = solve_mates(g)["placements"]
    children = []
    for name, b in _design_parts(g):
        if b.part is None or b.part.is_null:
            continue
        s = b.part.moved(pos[name])
        s.label = name
        if name in _records(g).get("colors", {}):
            from build123d import Color
            s.color = Color(_records(g)["colors"][name])
        children.append(s)
    return Compound(children=children)


# --- Solving ------------------------------------------------------------------------------------

def _solver():
    """PlaneGCS: the CAAD page's WebAssembly (module `caad_gcs`), else None (build the stored geometry)."""
    try:
        import caad_gcs  # registered by the CAAD page's kernel
    except ImportError:
        return lambda primitives: None
    return lambda primitives: json.loads(caad_gcs.solve(json.dumps(primitives)))


def _residual(c, entities):
    """How far the stored geometry is from satisfying constraint `c` (mm, or radians for angles)."""
    e = lambda key: entities[c[key]]  # noqa: E731
    t = c["type"]
    if t == "p2p_coincident":
        return math.dist(_xy(e("p1_id")), _xy(e("p2_id")))
    if t in ("horizontal_l", "vertical_l"):
        line = e("l_id")
        a, b = line.start, line.end
        return abs(a.y - b.y) if t == "horizontal_l" else abs(a.x - b.x)
    if t in ("horizontal_pp", "vertical_pp"):
        a, b = e("p1_id"), e("p2_id")
        return abs(a.y - b.y) if t == "horizontal_pp" else abs(a.x - b.x)
    if t in ("parallel", "perpendicular_ll", "l2l_angle_ll"):
        d1, d2 = _direction(e("l1_id")), _direction(e("l2_id"))
        cross, dot = d1[0] * d2[1] - d1[1] * d2[0], d1[0] * d2[0] + d1[1] * d2[1]
        if t == "parallel":
            return abs(cross)
        if t == "perpendicular_ll":
            return abs(dot)
        diff = math.atan2(cross, dot) - c["angle"]
        return abs(math.atan2(math.sin(diff), math.cos(diff)))
    if t == "coordinate_x":
        return abs(e("p_id").x - c["x"])
    if t == "coordinate_y":
        return abs(e("p_id").y - c["y"])
    if t == "point_on_line_pl":
        return _point_line(e("p_id"), e("l_id"))
    if t in ("point_on_circle", "point_on_arc"):
        target = e("c_id") if t == "point_on_circle" else e("a_id")
        return abs(math.dist(_xy(e("p_id")), _xy(target.center)) - target.r)
    if t == "p2p_symmetric_ppp":
        a, b, m = e("p1_id"), e("p2_id"), e("p_id")
        return math.dist(((a.x + b.x) / 2, (a.y + b.y) / 2), _xy(m))
    if t == "p2p_symmetric_ppl":
        a, b, line = e("p1_id"), e("p2_id"), e("l_id")
        mid = Point.__new__(Point)
        mid.x, mid.y = (a.x + b.x) / 2, (a.y + b.y) / 2
        d = _direction(line)
        return _point_line(mid, line) + abs((b.x - a.x) * d[0] + (b.y - a.y) * d[1])
    if t == "p2p_distance":
        return abs(math.dist(_xy(e("p1_id")), _xy(e("p2_id"))) - c["distance"])
    if t == "p2l_distance":
        return abs(_point_line(e("p_id"), e("l_id")) - c["distance"])
    if t == "difference":
        p1, p2 = entities[c["param1"]["o_id"]], entities[c["param2"]["o_id"]]
        prop = c["param1"]["prop"]
        return abs(getattr(p2, prop) - getattr(p1, prop) - c["difference"])
    if t in ("circle_radius", "arc_radius"):
        return abs(e("c_id" if t == "circle_radius" else "a_id").r - c["radius"])
    if t in ("circle_diameter", "arc_diameter"):
        return abs(2 * e("c_id" if t == "circle_diameter" else "a_id").r - c["diameter"])
    if t == "equal_length":
        return abs(e("l1_id").length - e("l2_id").length)
    if t.startswith("equal_radius_"):
        keys = [k for k in c if k.endswith("_id") and k != "id"]
        return abs(entities[c[keys[0]]].r - entities[c[keys[1]]].r)
    if t == "tangent_lc" or t == "tangent_la":
        round_ = e("c_id") if t == "tangent_lc" else e("a_id")
        return abs(_point_line(round_.center, e("l_id")) - round_.r)
    if t.startswith("tangent_"):
        keys = [k for k in c if k.endswith("_id") and k != "id"]
        a, b = entities[c[keys[0]]], entities[c[keys[1]]]
        d = math.dist(_xy(a.center), _xy(b.center))
        return min(abs(d - (a.r + b.r)), abs(d - abs(a.r - b.r)))
    return 0.0


# --- Regions -----------------------------------------------------------------------------------

def _regions(edges):
    """Faces from the closed loops: loops inside loops alternate between material and hole; loops
    that cross are merged. All face up (+Z), so the sketch extrudes along its plane's normal."""
    edges = _prune(edges)
    if not edges:
        return None
    from build123d import Face, Wire
    faces = [Face(w) for w in Wire.combine(edges) if w.is_closed]
    faces = [-f if f.normal_at().Z < 0 else f for f in faces]
    if not faces:
        return None

    def inside(small, big):
        if small is big or big.area <= small.area:
            return False
        rest = small.cut(big)
        return rest.area < 1e-6 * small.area if rest is not None else True

    depth = [sum(inside(f, g) for g in faces) for f in faces]
    result = None
    for d in sorted(set(depth)):
        for f, fd in zip(faces, depth):
            if fd == d:
                result = f if result is None else (result.fuse(f) if d % 2 == 0 else result.cut(f))
    return result.clean() if result is not None else None


_area_cache = {}


def _sketch_areas(sketch):
    """The regions of a sketch (see regions()), in its own coordinates: of its Constrained block, else of its shapes."""
    c = getattr(sketch, "_caad_sketch", None)
    if c is not None and getattr(c, "_edges", None) is not None:
        return _areas(c._edges)
    try:
        return _areas(sketch.sketch_local.edges())
    except Exception:  # noqa: BLE001 - a sketch without shapes
        return []


def _areas(edges):
    """Every area the edges enclose, as faces facing up (+Z): the edges are split where they cross, those with a
    free end are dropped, and a big face is split by the rest; its pieces but the outside are the regions."""
    from build123d import Compound, Face, Location
    edges = [e for e in edges if e.length > TOLERANCE]
    key = tuple(sorted(_edge_key(e) for e in edges))
    if key in _area_cache:
        return _area_cache[key]
    out = []
    if len(edges) > 1:
        edges = edges[0].fuse(*edges[1:]).edges()
    edges = _prune(list(edges))
    if edges:
        bb = Compound(edges).bounding_box()
        size = 4 * max(bb.size.X, bb.size.Y, 1.0)
        big = Face.make_rect(size, size).moved(Location((bb.center().X, bb.center().Y)))
        out = [f for f in _split(big, edges).faces() if f.bounding_box().size.X < size / 2]  # not the outside
        out = [-f if f.normal_at().Z < 0 else f for f in out]
    if len(_area_cache) > 32:
        _area_cache.clear()
    _area_cache[key] = out
    return out


def _split(face, edges):
    """The face cut into pieces by the edges (OpenCascade's splitter)."""
    from build123d.topology import shape_core
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Splitter
    try:
        from OCP.TopTools import TopTools_ListOfShape as ShapeList
    except ImportError:  # the OCP build CAAD's page runs
        ShapeList = shape_core.List_TopoDS_Shape
    args, tools = ShapeList(), ShapeList()
    args.Append(face.wrapped)
    for e in edges:
        tools.Append(e.wrapped)
    op = BRepAlgoAPI_Splitter()
    op.SetArguments(args)
    op.SetTools(tools)
    op.Build()
    return shape_core.Shape.cast(op.Shape())


def _edge_key(e):
    pts = [e.position_at(t) for t in (0, 0.5, 1)]
    return (e.geom_type.name, round(e.length, 6)) + tuple(round(v, 6) for p in pts for v in (p.X, p.Y))


def _area_at(areas, x, y):
    """The index of the region containing (x, y), else None (outside, or on a line)."""
    from build123d import Vector
    for i, a in enumerate(areas):
        if a.is_inside(Vector(x, y, 0), tolerance=1e-6) and _clearance(_rings(a), x, y) > 1e-6:
            return i
    return None


def _rings(face):
    """A face's boundary as polylines (outer and holes), for quick point tests."""
    rings = []
    for w in [face.outer_wire()] + face.inner_wires():
        pts = []
        for e in w.edges():
            n = 2 if e.geom_type.name == "LINE" else 24
            pts += [(p.X, p.Y) for p in (e.position_at(i / (n - 1)) for i in range(n))]
        rings.append(pts)
    return rings


def _clearance(rings, x, y):
    """Distance from (x, y) to the nearest boundary segment."""
    best = math.inf
    for ring in rings:
        for (ax, ay), (bx, by) in zip(ring, ring[1:] + ring[:1]):
            dx, dy = bx - ax, by - ay
            t = max(0.0, min(1.0, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy))) if dx or dy else 0.0
            best = min(best, math.hypot(x - ax - t * dx, y - ay - t * dy))
    return best


def _inside(rings, x, y):
    """Even-odd test against the polylines."""
    n = False
    for ring in rings:
        for (ax, ay), (bx, by) in zip(ring, ring[1:] + ring[:1]):
            if (ay > y) != (by > y) and x < ax + (y - ay) * (bx - ax) / (by - ay):
                n = not n
    return n


def _region_point(face):
    """A point well inside a region, rounded to a short number: what regions() is given to pick it."""
    rings = _rings(face)
    bb = face.bounding_box()
    c = face.center()
    candidates = [(c.X, c.Y)] + [(bb.min.X + bb.size.X * (i + 0.5) / 16, bb.min.Y + bb.size.Y * (j + 0.5) / 16)
                                 for i in range(16) for j in range(16)]
    scored = [(_clearance(rings, x, y), x, y) for x, y in candidates if _inside(rings, x, y)]
    if not scored:
        return (round(c.X, 3), round(c.Y, 3))
    best, x, y = max(scored)
    for step in (10, 5, 2, 1, 0.5, 0.2, 0.1, 0.05, 0.01, 0.001):
        rx, ry = (round(round(v / step) * step, 6) + 0.0 for v in (x, y))  # + 0.0: no -0
        if _inside(rings, rx, ry) and _clearance(rings, rx, ry) >= 0.5 * best:
            return (rx, ry)
    return (round(x, 3), round(y, 3))


def _prune(edges):
    """Edges without the ones that have a free end (repeatedly): those can't be part of a loop, and a line
    hanging off a corner would otherwise keep that loop from closing."""
    key = lambda v: (round(v.X, 6), round(v.Y, 6))  # noqa: E731
    while True:
        ends = [None if e.is_closed else (key(e.position_at(0)), key(e.position_at(1))) for e in edges]
        count = {}
        for end in filter(None, ends):
            for k in end:
                count[k] = count.get(k, 0) + 1
        keep = [e for e, end in zip(edges, ends) if end is None or (count[end[0]] > 1 and count[end[1]] > 1)]
        if len(keep) == len(edges):
            return keep
        edges = keep


# --- Helpers -----------------------------------------------------------------------------------

def _number(v, what):
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        raise TypeError(f"{what} must be a number, not {v!r}.")
    return float(v)


def _pair(p):
    try:
        x, y = p
        return _number(x, "x"), _number(y, "y")
    except (TypeError, ValueError):
        raise TypeError(f"Expected a point or an (x, y) pair, not {p!r}.") from None


def _p(p):
    if not isinstance(p, Point):
        raise TypeError(f"Expected a point, not {p!r}.")
    return p


def _l(line):
    if not isinstance(line, Line):
        raise TypeError(f"Expected a line, not {line!r}.")
    return line


def _round_kind(item, what):
    if isinstance(item, Circle):
        return f"circle_{what}"
    if isinstance(item, Arc):
        return f"arc_{what}"
    raise TypeError(f"{what}() takes a circle or an arc.")


def _round_key(item):
    return "c_id" if isinstance(item, Circle) else "a_id"


def _count(n):
    n = _number(n, "count")
    if n != int(n) or n < 1:
        raise ValueError(f"count must be a whole number of at least 1, not {n:g}.")
    return int(n)


def _unit(dx, dy):
    n = math.hypot(dx, dy) or 1.0
    return dx / n, dy / n


def _xy(p):
    return (p.x, p.y)


def _direction(line):
    dx, dy = line.end.x - line.start.x, line.end.y - line.start.y
    n = math.hypot(dx, dy) or 1.0
    return dx / n, dy / n


def _directed_angle(a, b, theta):
    """PlaneGCS's angle (counter-clockwise from a's direction to b's) for lines `theta` apart as drawn: each line's
    ray from where they meet towards its middle, the angle turning the way it turns now."""
    d1, d2 = _direction(a), _direction(b)
    cross = lambda u, v: u[0] * v[1] - u[1] * v[0]  # noqa: E731
    s1 = s2 = 1
    cr = cross(d1, d2)
    if abs(cr) > 1e-9:
        t = cross((b.start.x - a.start.x, b.start.y - a.start.y), d2) / cr
        o = (a.start.x + d1[0] * t, a.start.y + d1[1] * t)
        side = lambda line, d: 1 if ((line.start.x + line.end.x) / 2 - o[0]) * d[0] + ((line.start.y + line.end.y) / 2 - o[1]) * d[1] >= 0 else -1  # noqa: E731
        s1, s2 = side(a, d1), side(b, d2)
    turn = 1 if cross((d1[0] * s1, d1[1] * s1), (d2[0] * s2, d2[1] * s2)) >= 0 else -1
    angle = turn * theta + (math.pi if s1 != s2 else 0)
    return math.atan2(math.sin(angle), math.cos(angle))


def _point_line(p, line):
    d = _direction(line)
    return abs((p.x - line.start.x) * d[1] - (p.y - line.start.y) * d[0])


def _caller():
    """(line, source text) of the call in the user's file that led here."""
    import linecache
    f = sys._getframe(1)
    while f is not None and f.f_code.co_filename == __file__:
        f = f.f_back
    if f is None:
        return None, ""
    return f.f_lineno, linecache.getline(f.f_code.co_filename, f.f_lineno).strip()


def _describe(constraints):
    seen, out = set(), []
    for _, line, text in constraints:
        if (line, text) not in seen:
            seen.add((line, text))
            out.append(f"line {line}: {text}" if text else f"line {line}")
    return ", ".join(out)
