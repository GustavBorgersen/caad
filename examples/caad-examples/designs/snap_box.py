"""A box with a snap-fit lid, drawn closed: the lid sits on the box's rim, its lip reaches into the box and the ridges
on the lip click into grooves in the walls. Sizes in params.py; print the lid upside down."""
from build123d import *
from params import box_d, box_h, box_w, fit, lip, snap, wall

with BuildPart() as box:
    Box(box_w, box_d, box_h, align=(Align.CENTER, Align.CENTER, Align.MIN))

    offset(amount=-wall, openings=box.faces().sort_by(Axis.Z)[-1])

    with BuildSketch(Plane.XY.offset(box_h - lip / 2 - snap)) as groove:
        Rectangle(box_w - 2 * wall + 2 * snap, box_d - 2 * wall + 2 * snap)

    extrude(amount=2 * snap, mode=Mode.SUBTRACT)

with BuildPart() as lid:
    with BuildSketch(box.faces().sort_by(Axis.Z)[-1]) as top:
        Rectangle(box_w, box_d)

    extrude(amount=wall)

    with BuildSketch(Plane.XY.offset(box_h)) as lip_ring:
        Rectangle(box_w - 2 * wall - 2 * fit, box_d - 2 * wall - 2 * fit)
        Rectangle(box_w - 4 * wall, box_d - 4 * wall, mode=Mode.SUBTRACT)

    extrude(amount=-lip)

    with BuildSketch(Plane.XY.offset(box_h - lip / 2 - snap / 2)) as ridge:
        Rectangle(box_w - 2 * wall + 2 * snap - 2 * fit, box_d - 2 * wall + 2 * snap - 2 * fit)
        Rectangle(box_w - 4 * wall, box_d - 4 * wall, mode=Mode.SUBTRACT)

    extrude(amount=snap)
