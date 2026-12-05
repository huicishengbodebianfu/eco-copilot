# -*- coding: utf-8 -*-
import pcbnew, io, sys
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
brd = pcbnew.LoadBoard(r"F:\Dev\新建文件夹\ble_antilost\ble_antilost.kicad_pcb")
bb = brd.GetBoardEdgesBoundingBox()
print("board bbox L,T,R,B (mm):", bb.GetLeft()/1e6, bb.GetTop()/1e6, bb.GetRight()/1e6, bb.GetBottom()/1e6)
for z in brd.Zones():
    print("zone:", z.GetLayerName(), "net=", z.GetNetname())
# U3 pads
for ref in ["U3", "U4", "U5", "C5", "C12", "C13", "J3"]:
    for fp in brd.GetFootprints():
        if fp.GetReference() == ref:
            print(f"\n--- {ref} at ({fp.GetPosition().x/1e6:.2f},{fp.GetPosition().y/1e6:.2f}) rot={fp.GetOrientationDegrees():.0f} ---")
            for pad in fp.Pads():
                p = pad.GetPosition()
                print(f"  pad {pad.GetNumber():4s} net={pad.GetNetname():16s} at ({p.x/1e6:.2f},{p.y/1e6:.2f})")
# U3 region tracks: all segments within x<20, y 20..45
print("\n--- tracks in U3 region (x<20, 18<y<46) ---")
for t in brd.GetTracks():
    if isinstance(t, pcbnew.PCB_VIA):
        p = t.GetPosition()
        if p.x/1e6 < 20 and 18 < p.y/1e6 < 46:
            print(f"  VIA at ({p.x/1e6:.2f},{p.y/1e6:.2f}) net={t.GetNetname()}")
        continue
    a = t.GetStart(); b = t.GetEnd()
    x1,y1,x2,y2 = a.x/1e6,a.y/1e6,b.x/1e6,b.y/1e6
    if (x1 < 22 and 18 < y1 < 46) or (x2 < 22 and 18 < y2 < 46):
        print(f"  T ({x1:.2f},{y1:.2f})-({x2:.2f},{y2:.2f}) net={t.GetNetname()} layer={t.GetLayerName()} w={t.GetWidth()/1e6:.2f}")
