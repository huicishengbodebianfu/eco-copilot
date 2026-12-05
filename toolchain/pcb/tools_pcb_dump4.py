# -*- coding: utf-8 -*-
import pcbnew, io, sys
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
brd = pcbnew.LoadBoard(r"F:\Dev\新建文件夹\ble_antilost\ble_antilost.kicad_pcb")
for ref in ["U1", "BT1", "LS1", "J2", "R1", "C1", "C4", "C7", "C3"]:
    for fp in brd.GetFootprints():
        if fp.GetReference() == ref:
            print(f"\n--- {ref} ---")
            for pad in fp.Pads():
                p = pad.GetPosition()
                print(f"  pad {pad.GetNumber():3s} net={pad.GetNetname():16s} at ({p.x/1e6:.2f},{p.y/1e6:.2f})")
# old U3 tracks: segments whose one end is on U3 pads or within 0.4mm of pad positions
u3 = None
for fp in brd.GetFootprints():
    if fp.GetReference() == "U3": u3 = fp
u3pads = [(p.GetPosition().x/1e6, p.GetPosition().y/1e6) for p in u3.Pads()]
print("\n--- tracks touching old U3 pads ---")
for t in brd.GetTracks():
    if isinstance(t, pcbnew.PCB_VIA):
        p = t.GetPosition(); px, py = p.x/1e6, p.y/1e6
        if any(abs(px-a)<0.8 and abs(py-b)<0.8 for a,b in u3pads):
            print(f"  VIA ({px:.2f},{py:.2f}) net={t.GetNetname()}")
        continue
    a = t.GetStart(); b = t.GetEnd()
    x1,y1,x2,y2 = a.x/1e6,a.y/1e6,b.x/1e6,b.y/1e6
    if any((abs(x1-a0)<0.8 and abs(y1-b0)<0.8) or (abs(x2-a0)<0.8 and abs(y2-b0)<0.8) for a0,b0 in u3pads):
        print(f"  T ({x1:.2f},{y1:.2f})-({x2:.2f},{y2:.2f}) net={t.GetNetname()} layer={t.GetLayerName()}")
print("\n--- BAT+ / VBUS / Net-(U1-OUT+) segments ---")
for t in brd.GetTracks():
    if isinstance(t, pcbnew.PCB_VIA): continue
    if t.GetNetname() in ("BAT+", "VBUS", "Net-(U1-OUT+)"):
        a = t.GetStart(); b = t.GetEnd()
        print(f"  T ({a.x/1e6:.2f},{a.y/1e6:.2f})-({b.x/1e6:.2f},{b.y/1e6:.2f}) net={t.GetNetname()} layer={t.GetLayerName()} w={t.GetWidth()/1e6:.2f}")
