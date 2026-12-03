"""A box with a snap-fit lid, drawn closed: the lid sits on the box's rim, its lip reaches into the box and the ridge
around the lip clicks into a groove in the walls. Sizes in params.py; print the lid upside down."""
from build123d import *
from caad import Constrained
from params import box_d, box_h, box_w, fit, lip, snap, wall

with BuildPart() as box:
    with BuildSketch(Plane.XY, mode=Mode.PRIVATE) as sk1:
        with Constrained() as c:
            rect1 = c.rectangle((-30, -20), (30, 20))
            c.coincident(rect1.center, c.origin)
            c.hdistance(rect1.corners[0], rect1.corners[1], box_w)
            c.vdistance(rect1.corners[1], rect1.corners[2], box_d)

    extrude(sk1.sketch, amount=box_h)

    offset(amount=-wall, openings=box.faces().sort_by(Axis.Z)[-1])   # open at the top

    pl1 = Plane.XY.offset(box_h - lip / 2 - snap)   # the groove's bottom

    with BuildSketch(pl1, mode=Mode.PRIVATE) as sk2:   # the inside, widened by the groove's depth
        with Constrained() as c:
            rect2 = c.rectangle((-27.6, -17.6), (27.6, 17.6))
            c.coincident(rect2.center, c.origin)
            c.hdistance(rect2.corners[0], rect2.corners[1], box_w - 2 * wall + 2 * snap)
            c.vdistance(rect2.corners[1], rect2.corners[2], box_d - 2 * wall + 2 * snap)

    extrude(sk2.sketch, amount=2 * snap, mode=Mode.SUBTRACT)   # the groove in the walls

with BuildPart() as lid:
    with BuildSketch(box.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk3:   # drawn on the box's rim
        with Constrained() as c:
            rect3 = c.rectangle((-30, -20), (30, 20))
            c.coincident(rect3.center, c.origin)
            c.hdistance(rect3.corners[0], rect3.corners[1], box_w)
            c.vdistance(rect3.corners[1], rect3.corners[2], box_d)

    extrude(sk3.sketch, amount=wall)

    with BuildSketch(box.faces().sort_by(Axis.Z)[-1], mode=Mode.PRIVATE) as sk4:   # the lip: a ring inside the walls
        with Constrained() as c:
            rect4 = c.rectangle((-26.8, -16.8), (26.8, 16.8))
            c.coincident(rect4.center, c.origin)
            c.hdistance(rect4.corners[0], rect4.corners[1], box_w - 2 * wall - 2 * fit)
            c.vdistance(rect4.corners[1], rect4.corners[2], box_d - 2 * wall - 2 * fit)
            rect5 = c.rectangle((-24, -14), (24, 14))
            c.coincident(rect5.center, c.origin)
            c.hdistance(rect5.corners[0], rect5.corners[1], box_w - 4 * wall)
            c.vdistance(rect5.corners[1], rect5.corners[2], box_d - 4 * wall)

    extrude(sk4.sketch, amount=-lip)   # down into the box

    pl2 = Plane.XY.offset(box_h - lip / 2 - snap / 2)   # the ridge's bottom, halfway down the lip

    with BuildSketch(pl2, mode=Mode.PRIVATE) as sk5:   # the ridge: the lip widened by the groove's depth
        with Constrained() as c:
            rect6 = c.rectangle((-27.4, -17.4), (27.4, 17.4))
            c.coincident(rect6.center, c.origin)
            c.hdistance(rect6.corners[0], rect6.corners[1], box_w - 2 * wall + 2 * snap - 2 * fit)
            c.vdistance(rect6.corners[1], rect6.corners[2], box_d - 2 * wall + 2 * snap - 2 * fit)
            rect7 = c.rectangle((-24, -14), (24, 14))
            c.coincident(rect7.center, c.origin)
            c.hdistance(rect7.corners[0], rect7.corners[1], box_w - 4 * wall)
            c.vdistance(rect7.corners[1], rect7.corners[2], box_d - 4 * wall)

    extrude(sk5.sketch, amount=snap)
