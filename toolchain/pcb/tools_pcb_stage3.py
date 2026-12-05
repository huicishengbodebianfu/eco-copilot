# -*- coding: utf-8 -*-
"""PCB Rev1.1 stage 3: refill GND zones + widen power traces."""
import pcbnew, io, sys
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
SRC = r"F:\Dev\新建文件夹\ble_antilost\ble_antilost.kicad_pcb"
brd = pcbnew.LoadBoard(SRC)
MM = 1e6

# 0. extend GND zone outlines to new top edge (y=-8): shift any outline point with y near 0 to -8
for z in brd.Zones():
    if z.GetNetname() != "GND":
        continue
    poly = z.Outline()
    for i in range(poly.OutlineCount()):
        chain = poly.Outline(i)
        for j in range(chain.PointCount()):
            p = chain.CPoint(j)
            if abs(p.y/MM) < 0.01:
                chain.SetPoint(j, pcbnew.VECTOR2I(p.x, pcbnew.FromMM(-8.0)))

# 1. fill zones
filler = pcbnew.ZONE_FILLER(brd)
zones = brd.Zones()
filler.Fill(zones)
print("zones filled:", len(zones))

# 2. widen power nets
WIDE = {
    "VBUS": 0.8, "BAT+": 0.8, "BAT-": 0.8, "Net-(U1-OUT+)": 0.8,
    "Net-(J3-Pin_1)": 0.5, "Net-(J3-Pin_2)": 0.5,
}
changed = 0
for t in brd.GetTracks():
    if isinstance(t, pcbnew.PCB_VIA):
        continue
    w = WIDE.get(t.GetNetname())
    if w and t.GetWidth()/MM < w - 0.01:
        t.SetWidth(pcbnew.FromMM(w))
        changed += 1
print("widened tracks:", changed)

pcbnew.SaveBoard(SRC, brd)
print("stage3 saved")
