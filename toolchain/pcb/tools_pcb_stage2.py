# -*- coding: utf-8 -*-
"""PCB Rev1.1: reposition footprints (stage2, before routing)."""
import pcbnew, io, sys
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
SRC = r"F:\Dev\新建文件夹\ble_antilost\ble_antilost.kicad_pcb"
brd = pcbnew.LoadBoard(SRC)
MM = 1e6

moves = {
    "J3": (38.5, 33.0), "C11": (23.0, 41.0),
    "K1": (19.2, -7.0), "Q1": (6.5, 23.6), "R13": (6.5, 20.8), "C5": (6.5, 28.0),
    "LS1": (6.3, 33.6),
    "R14": (23.0, 28.7), "R15": (26.5, 28.7), "C15": (28.0, 29.0),
    "U2": (35.0, 41.7),
}
for ref, (x, y) in moves.items():
    for f in brd.GetFootprints():
        if f.GetReference() == ref:
            f.SetPosition(pcbnew.VECTOR2I(pcbnew.FromMM(x), pcbnew.FromMM(y)))
            break
    else:
        print("MISSING:", ref)

pcbnew.SaveBoard(SRC, brd)
print("stage2 saved")
