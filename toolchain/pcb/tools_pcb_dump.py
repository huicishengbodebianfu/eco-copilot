# -*- coding: utf-8 -*-
import pcbnew, io, sys
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
brd = pcbnew.LoadBoard(r"F:\Dev\新建文件夹\ble_antilost\ble_antilost.kicad_pcb")
print("board:", brd.GetFileName())
for fp in brd.GetFootprints():
    pos = fp.GetPosition()
    print(f"{fp.GetReference():6s} {fp.GetFPIDAsString():55s} x={pos.x/1e6:.2f} y={pos.y/1e6:.2f} rot={fp.GetOrientationDegrees():7.2f} layer={fp.GetLayerName()}")
# nets
print("\n--- nets ---")
for net in brd.GetNetInfo().NetsByName():
    pass
nets = {}
for track in brd.GetTracks():
    if isinstance(track, pcbnew.PCB_VIA):
        nets.setdefault(track.GetNetname(), []).append(None)
    else:
        nets.setdefault(track.GetNetname(), []).append(track)
print("track count:", sum(len(v) for v in nets.values()))
for n, t in sorted(nets.items()):
    if not n: continue
    segs = [x for x in t if x is not None]
    vias = len(t) - len(segs)
    w = sorted(set(x.GetWidth()/1e6 for x in segs))
    print(f"{n:20s} segments={len(segs):4d} vias={vias} widths={w}")
# zones
print("\n--- zones ---")
for z in brd.Zones():
    print(z.GetLayerName(), "net=", z.GetNetname(), "outline:", z.Outline().GetBoundingBox())
# board outline
bb = brd.GetBoardEdgesBoundingBox()
print("board bbox:", bb.GetLeft()/1e6, bb.GetTop()/1e6, bb.GetRight()/1e6, bb.GetBottom()/1e6)
