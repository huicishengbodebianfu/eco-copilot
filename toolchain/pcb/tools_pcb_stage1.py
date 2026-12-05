# -*- coding: utf-8 -*-
"""PCB Rev1.1 stage 1: board extension, component moves, new footprints, net reassign, obsolete track cleanup."""
import pcbnew, io, sys, shutil
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")

SRC = r"F:\Dev\新建文件夹\ble_antilost\ble_antilost.kicad_pcb"
shutil.copy(SRC, SRC + ".bak")
brd = pcbnew.LoadBoard(SRC)
MM = 1e6

def fp(ref):
    for f in brd.GetFootprints():
        if f.GetReference() == ref:
            return f
    raise KeyError(ref)

# ---------- 1. board outline: extend top edge from y=0 to y=-8 ----------
# The board outline is a polygon on Edge.Cuts (often via graphic lines). Move the top edge down.
# Find Edge.Cuts lines with y near 0 (top edge) and shift them to -8.
moved_top = 0
for item in brd.GetDrawings():
    if item.GetLayerName() != "Edge.Cuts":
        continue
    if isinstance(item, pcbnew.PCB_SHAPE) and item.GetShape() == pcbnew.SHAPE_T_SEGMENT:
        a = item.GetStart(); b = item.GetEnd()
        ay = a.y/MM; by = b.y/MM
        if abs(ay) < 0.01 or abs(by) < 0.01:
            item.SetStart(pcbnew.VECTOR2I(a.x, pcbnew.FromMM(-8.0)))
            item.SetEnd(pcbnew.VECTOR2I(b.x, pcbnew.FromMM(-8.0)))
            moved_top += 1
print("top edge segments moved:", moved_top)

# ---------- 2. move footprints ----------
moves = [
    ("BT1", (6.0, -4.5), 0.0),
    ("LS1", (6.5, 33.2), 0.0),
    ("J2",  (13.0, -6.0), 0.0),
    ("D1",  (30.5, 30.5), 0.0),
    ("C5",  (12.0, 28.8), 0.0),
    ("C13", (28.35, 36.5), 0.0),
    ("C7",  (13.0, 41.0), 0.0),
    ("C3",  (13.5, 46.0), 0.0),
]
for ref, (x, y), rot in moves:
    f = fp(ref)
    f.SetPosition(pcbnew.VECTOR2I(pcbnew.FromMM(x), pcbnew.FromMM(y)))
    f.SetOrientationDegrees(rot)

# ---------- 3. remove old U3 ----------
u3 = fp("U3")
brd.Remove(u3)

# ---------- 4. add E73 module ----------
e73_fpid = pcbnew.FootprintLoad(r"C:\Program Files\KiCad\share\kicad\footprints\RF_Module.pretty", "E73-2G4M04S")
assert e73_fpid is not None
e73 = e73_fpid
e73.SetReference("U3")
e73.SetPosition(pcbnew.VECTOR2I(pcbnew.FromMM(28.5), pcbnew.FromMM(12.0)))
e73.SetOrientationDegrees(0.0)
e73.SetLayer(pcbnew.F_Cu)
brd.Add(e73)

PINMAP = {
    "0": "GND", "1": "GND", "2": "GND", "3": "", "4": "",
    "5": "", "6": "", "7": "", "8": "", "9": "", "10": "", "11": "",
    "12": "", "13": "", "14": "",
    "15": "GND", "16": "VCC_3V3", "17": "BAT_ADC",
    "18": "", "19": "", "20": "", "21": "", "22": "", "23": "", "24": "", "25": "",
    "26": "KEY_IN", "27": "AMP_CTRL", "28": "AUDIO_PWM", "29": "LED_CTRL",
    "30": "DATA_433", "31": "LED2_CTRL", "32": "RF433_EN",
    "33": "", "34": "", "35": "",
    "36": "RESET", "37": "SWDCLK", "38": "SWDIO",
    "39": "", "40": "", "41": "",
    "42": "GND", "43": "GND",
}
def get_net(name):
    net = brd.FindNet(name)
    if net is None:
        net = pcbnew.NETINFO_ITEM(brd, name)
        brd.Add(net)
    return net

for pad in e73.Pads():
    n = PINMAP.get(pad.GetNumber(), "")
    if n:
        pad.SetNetCode(get_net(n).GetNetCode())
    else:
        pad.SetNetCode(0)

# ---------- 5. add Q1 (SOT-23 PMOS), R13, R14, R15, C15 ----------
q1 = pcbnew.FootprintLoad(r"C:\Program Files\KiCad\share\kicad\footprints\Package_TO_SOT_SMD.pretty", "SOT-23")
q1.SetReference("Q1")
q1.SetPosition(pcbnew.VECTOR2I(pcbnew.FromMM(11.8), pcbnew.FromMM(25.5)))
q1.SetOrientationDegrees(0.0)
q1.SetLayer(pcbnew.F_Cu)
brd.Add(q1)

def add_0603(ref, lib, x, y, rot=0.0):
    f = pcbnew.FootprintLoad(lib, "R_0603_1608Metric" if lib.endswith("Resistor_SMD.pretty") else "C_0603_1608Metric")
    f.SetReference(ref)
    f.SetPosition(pcbnew.VECTOR2I(pcbnew.FromMM(x), pcbnew.FromMM(y)))
    f.SetOrientationDegrees(rot)
    f.SetLayer(pcbnew.F_Cu)
    brd.Add(f)
    return f

r13 = add_0603("R13", r"C:\Program Files\KiCad\share\kicad\footprints\Resistor_SMD.pretty", 12.3, 23.5)
r14 = add_0603("R14", r"C:\Program Files\KiCad\share\kicad\footprints\Resistor_SMD.pretty", 21.29, 29.5)
r15 = add_0603("R15", r"C:\Program Files\KiCad\share\kicad\footprints\Resistor_SMD.pretty", 21.29, 33.5)
c15 = add_0603("C15", r"C:\Program Files\KiCad\share\kicad\footprints\Capacitor_SMD.pretty", 23.5, 33.5)

def set_pad_nets(f, mapping):
    for pad in f.Pads():
        n = mapping.get(pad.GetNumber())
        if n:
            pad.SetNetCode(get_net(n).GetNetCode())
        else:
            pad.SetNetCode(0)

# Q1: SOT-23 AO3401A: pad1=G, pad2=S, pad3=D
set_pad_nets(q1, {"1": "RF433_EN", "2": "VCC_3V3", "3": "VCC_433"})
set_pad_nets(r13, {"1": "RF433_EN", "2": "VCC_3V3"})
set_pad_nets(r14, {"1": "BAT+", "2": "BAT_ADC"})
set_pad_nets(r15, {"1": "BAT_ADC", "2": "GND"})
set_pad_nets(c15, {"1": "BAT_ADC", "2": "GND"})

# ---------- 6. net reassign on existing footprints ----------
# U5 (HT6871) pad6 VDD: VCC_3V3 -> BAT+  ; C12 pad1, C13 pad1 -> BAT+ ; C5 pad1 -> VCC_433 ; U4 pad1 -> VCC_433
def reassign(ref, padno, netname):
    f = fp(ref)
    for pad in f.Pads():
        if pad.GetNumber() == str(padno):
            pad.SetNetCode(get_net(netname).GetNetCode())
            return
    raise KeyError((ref, padno))

for ref, p, n in [("U5", 6, "BAT+"), ("C12", 1, "BAT+"), ("C13", 1, "BAT+"),
                  ("C5", 1, "VCC_433"), ("U4", 1, "VCC_433")]:
    reassign(ref, p, n)

# ---------- 7. delete obsolete tracks ----------
U3_NETS = {"VCC_3V3", "GND", "SWDIO", "SWDCLK", "RESET", "KEY_IN", "AMP_CTRL",
           "AUDIO_PWM", "LED_CTRL", "DATA_433", "LED2_CTRL"}
u3_old_pads = [(5.19,29.38),(9.09,29.38),(5.19,30.64),(9.09,30.64),(5.19,31.91),(9.09,31.91),
               (5.19,33.19),(9.09,33.19),(5.19,34.45),(9.09,34.45),(5.19,35.73),(9.09,35.73)]
# moved components: old pad positions -> allowed nets to cut
old_pos = {
    "BT1": {((16.5, 11.9), "BAT+"), ((18.5, 11.9), "BAT-")},
    "LS1": {((18.59, 22.05), "Net-(J3-Pin_1)"), ((29.39, 22.05), "Net-(J3-Pin_2)")},
    "J2":  {((34.0, 6.0), "VCC_3V3"), ((34.0, 8.54), "SWDIO"), ((34.0, 11.08), "SWDCLK"),
            ((34.0, 13.62), "RESET"), ((34.0, 16.16), "GND")},
    "D1":  {((29.25, 27.78), "LED_CTRL"), ((29.25, 27.78), "Net-(D1-A)")},
    "C7":  {((14.14, 32.55), "KEY_IN")},
    "C3":  {((9.19, 39.66), "RESET")},
}
# net-changed pads (old VCC_3V3 stubs to cut): (ref, padno) -> their old net
changed_pads = [("U5", 6, "VCC_3V3"), ("C12", 1, "VCC_3V3"), ("C13", 1, "VCC_3V3"),
                ("C5", 1, "VCC_3V3"), ("U4", 1, "VCC_3V3")]
changed_pos = []
for ref, p, oldnet in changed_pads:
    f = fp(ref)
    for pad in f.Pads():
        if pad.GetNumber() == str(p):
            pp = pad.GetPosition()
            changed_pos.append(((pp.x/MM, pp.y/MM), oldnet))

to_delete = []
for t in brd.GetTracks():
    if isinstance(t, pcbnew.PCB_VIA):
        continue
    a = t.GetStart(); b = t.GetEnd()
    x1, y1 = a.x/MM, a.y/MM
    x2, y2 = b.x/MM, b.y/MM
    net = t.GetNetname()
    # (a) full-net reroute for battery nets
    if net in ("BAT+", "BAT-"):
        to_delete.append(t)
        continue
    # (b) endpoint near old U3 pads, net affected
    for cx, cy in u3_old_pads:
        if net in U3_NETS and ((abs(x1-cx) < 1.0 and abs(y1-cy) < 1.0) or (abs(x2-cx) < 1.0 and abs(y2-cy) < 1.0)):
            to_delete.append(t)
            break
    else:
        # (c) endpoint near moved-component old pads with matching net
        hit = False
        for ref, pairs in old_pos.items():
            for (cx, cy), n in pairs:
                if net == n and ((abs(x1-cx) < 1.2 and abs(y1-cy) < 1.2) or (abs(x2-cx) < 1.2 and abs(y2-cy) < 1.2)):
                    hit = True
                    break
            if hit:
                break
        if hit:
            to_delete.append(t)
            continue
        # (d) endpoint near net-changed pads with old net
        for (cx, cy), n in changed_pos:
            if net == n and ((abs(x1-cx) < 1.0 and abs(y1-cy) < 1.0) or (abs(x2-cx) < 1.0 and abs(y2-cy) < 1.0)):
                to_delete.append(t)
                break
        else:
            continue
        to_delete.append(t)
print("tracks to delete:", len(to_delete))
for t in to_delete:
    brd.Remove(t)

pcbnew.SaveBoard(SRC, brd)
print("stage1 saved")
# verify module pads
for pad in e73.Pads():
    p = pad.GetPosition()
    if pad.GetNetname():
        print(f"  E73 pad {pad.GetNumber():2s} net={pad.GetNetname():12s} at ({p.x/MM:.2f},{p.y/MM:.2f})")
