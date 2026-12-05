# -*- coding: utf-8 -*-
"""PCB Rev1.1: minimal track cleanup (separate process)."""
import pcbnew, io, sys
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
SRC = r"F:\Dev\新建文件夹\ble_antilost\ble_antilost.kicad_pcb"
brd = pcbnew.LoadBoard(SRC)
MM = 1e6

REROUTE = {"SWDIO","SWDCLK","RESET","KEY_IN","AMP_CTRL","AUDIO_PWM","LED_CTRL",
           "DATA_433","LED2_CTRL","BAT+","BAT-","VCC_433","BAT_ADC","RF433_EN",
           "Net-(J3-Pin_1)","Net-(J3-Pin_2)","Net-(D1-A)","VCC_3V3","CTRL","AUDIO_F","BYPASS"}

# module courtyard (E73 at 28.5,12): pads span x 19.75..37.25, y 4.28..26.35;
# courtyard bbox ~ (18.6, -2.6)..(38.4, 27.5)
MOD = (18.3, -2.9, 38.7, 27.8)

# all pads for endpoint exemption
all_pads = []
for f in brd.GetFootprints():
    for pad in f.Pads():
        p = pad.GetPosition()
        all_pads.append((p.x/MM, p.y/MM))

def near_any_pad(x, y, tol=0.35):
    return any(abs(x-px) < tol and abs(y-py) < tol for (px, py) in all_pads)

def in_mod(x, y):
    return MOD[0] <= x <= MOD[2] and MOD[1] <= y <= MOD[3]

n = 0
for t in list(brd.GetTracks()):
    if isinstance(t, pcbnew.PCB_VIA):
        if t.GetNetname() == "GND" or t.GetNetname() in REROUTE:
            brd.Remove(t); n += 1
        continue
    a = t.GetStart(); b = t.GetEnd()
    x1, y1 = a.x/MM, a.y/MM; x2, y2 = b.x/MM, b.y/MM
    net = t.GetNetname()
    if net in REROUTE or net == "GND":
        brd.Remove(t); n += 1
        continue
    # delete tracks passing under the module (both endpoints inside its courtyard, not pad-touching)
    if not near_any_pad(x1, y1) and not near_any_pad(x2, y2) and in_mod(x1, y1) and in_mod(x2, y2):
        brd.Remove(t); n += 1
print("deleted:", n)
pcbnew.SaveBoard(SRC, brd)
print("saved")
