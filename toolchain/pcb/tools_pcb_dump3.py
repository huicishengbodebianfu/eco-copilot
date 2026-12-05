# -*- coding: utf-8 -*-
import pcbnew, io, sys
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
brd = pcbnew.LoadBoard(r"F:\Dev\新建文件夹\ble_antilost\ble_antilost.kicad_pcb")
for fp in brd.GetFootprints():
    b = fp.GetBoundingBox()
    pos = fp.GetPosition()
    print(f"{fp.GetReference():6s} {fp.GetFPIDAsString():45s} pos=({pos.x/1e6:.2f},{pos.y/1e6:.2f}) bbox L,T,R,B=({b.GetLeft()/1e6:.2f},{b.GetTop()/1e6:.2f},{b.GetRight()/1e6:.2f},{b.GetBottom()/1e6:.2f})")
