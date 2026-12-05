# -*- coding: utf-8 -*-
import pcbnew, io, sys
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
brd = pcbnew.LoadBoard(r"F:\Dev\新建文件夹\ble_antilost\ble_antilost.kicad_pcb")
MM = 1e6
for ref in ["U3", "Q1", "R13", "R14", "R15", "C15"]:
    for f in brd.GetFootprints():
        if f.GetReference() == ref:
            print(f"--- {ref} ---")
            for pad in f.Pads():
                p = pad.GetPosition()
                print(f"  pad {pad.GetNumber():3s} net={pad.GetNetname()!r:18s} at ({p.x/MM:.2f},{p.y/MM:.2f})")
print("\nnets on board:")
for net in brd.GetNetInfo().NetsByName():
    pass
names = set()
for t in brd.GetTracks():
    names.add(t.GetNetname())
for f in brd.GetFootprints():
    for pad in f.Pads():
        names.add(pad.GetNetname())
print(sorted(names))
