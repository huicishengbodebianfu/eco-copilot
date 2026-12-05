# -*- coding: utf-8 -*-
"""Rev1.1 schematic transformation: E73 module + PMOS switch + battery divider + HT6871 rail."""
import re, uuid, io, sys

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
U = lambda: str(uuid.uuid4())

SCH = r"F:\Dev\新建文件夹\ble_antilost\ble_antilost.kicad_sch"
SYM = r"F:\Dev\新建文件夹\ble_antilost\symbols\ble_tag.kicad_sym"

# ---------------------------------------------------------------- symbol defs
def pin(num, name, x, y, ang, ptype="bidirectional"):
    return (f'\t\t\t(pin {ptype} line\n\t\t\t\t(at {x} {y} {ang})\n\t\t\t\t(length 2.54)\n'
            f'\t\t\t\t(name "{name}"\n\t\t\t\t\t(effects\n\t\t\t\t\t\t(font\n\t\t\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t\t\t)\n\t\t\t\t\t)\n\t\t\t\t)\n'
            f'\t\t\t\t(number "{num}"\n\t\t\t\t\t(effects\n\t\t\t\t\t\t(font\n\t\t\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t\t\t)\n\t\t\t\t\t)\n\t\t\t\t)\n\t\t\t)\n')

# ---- E73-2G4M04S1B: 44 pads (0..43)
# left column (x=-12.7, ang 0): y from 8.89 down 2.54
left = [
    ("16", "VCC", "power_in"), ("2", "GND", "power_in"), ("38", "SWDIO", "bidirectional"),
    ("37", "SWDCLK", "input"), ("36", "P0.21/RST", "bidirectional"),
    ("0", "GND", "power_in"), ("1", "GND", "power_in"), ("15", "GND", "power_in"),
    ("42", "GND", "power_in"), ("43", "GND", "power_in"),
    ("3", "DEC2", "passive"), ("4", "DEC3", "passive"), ("14", "DEC1", "passive"),
    ("12", "DEC4", "passive"), ("13", "DCC", "passive"),
]
# right column (x=12.7, ang 180)
right = [
    ("26", "P0.11"), ("27", "P0.12"), ("28", "P0.13"), ("29", "P0.14"),
    ("30", "P0.15"), ("31", "P0.16"), ("17", "P0.02/AIN0"), ("32", "P0.17"),
    ("18", "P0.03"), ("19", "P0.04"), ("20", "P0.05"), ("21", "P0.06"),
    ("22", "P0.07"), ("23", "P0.08"), ("24", "P0.09"), ("25", "P0.10"),
    ("33", "P0.18"), ("34", "P0.19"), ("35", "P0.20"),
    ("39", "P0.22"), ("40", "P0.23"), ("41", "P0.24"),
    ("5", "P0.25"), ("6", "P0.26"), ("7", "P0.27"), ("8", "P0.28"),
    ("9", "P0.29"), ("10", "P0.30"), ("11", "P0.31"),
]
def fmt_y(i):  # y = 8.89 - i*2.54, trim trailing zeros
    v = round(8.89 - i * 2.54, 2)
    s = f"{v:.2f}".rstrip("0").rstrip(".")
    return s if s else "0"

pins_txt = ""
for i, (num, name, *t) in enumerate(left):
    pins_txt += pin(num, name, -12.7, fmt_y(i), 0, t[0] if t else "bidirectional")
for i, (num, name, *t) in enumerate(right):
    pins_txt += pin(num, name, 12.7, fmt_y(i), 180, t[0] if t else "bidirectional")

e73_body = (
    '\t\t(symbol "{name}"\n'
    '\t\t\t(pin_names\n\t\t\t\t(offset 1.016)\n\t\t\t)\n'
    '\t\t\t(exclude_from_sim no)\n\t\t\t(in_bom yes)\n\t\t\t(on_board yes)\n\t\t\t(in_pos_files yes)\n'
    '\t\t\t(duplicate_pin_numbers_are_jumpers no)\n'
    '\t\t\t(property "Reference" "U"\n\t\t\t\t(at 0 13.97 0)\n\t\t\t\t(show_name no)\n\t\t\t\t(do_not_autoplace no)\n'
    '\t\t\t\t(effects\n\t\t\t\t\t(font\n\t\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t\t)\n\t\t\t\t)\n\t\t\t)\n'
    '\t\t\t(property "Value" "{val}"\n\t\t\t\t(at 0 -67.31 0)\n\t\t\t\t(show_name no)\n\t\t\t\t(do_not_autoplace no)\n'
    '\t\t\t\t(effects\n\t\t\t\t\t(font\n\t\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t\t)\n\t\t\t\t)\n\t\t\t)\n'
    '\t\t\t(property "Footprint" "RF_Module:E73-2G4M04S"\n\t\t\t\t(at 0 0 0)\n\t\t\t\t(show_name no)\n\t\t\t\t(do_not_autoplace no)\n\t\t\t\t(hide yes)\n'
    '\t\t\t\t(effects\n\t\t\t\t\t(font\n\t\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t\t)\n\t\t\t\t)\n\t\t\t)\n'
    '\t\t\t(property "Datasheet" "https://www.cdebyte.com/products/E73-2G4M04S1B"\n\t\t\t\t(at 0 0 0)\n\t\t\t\t(show_name no)\n\t\t\t\t(do_not_autoplace no)\n\t\t\t\t(hide yes)\n'
    '\t\t\t\t(effects\n\t\t\t\t\t(font\n\t\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t\t)\n\t\t\t\t)\n\t\t\t)\n'
    '\t\t\t(property "Description" "EBYTE E73-2G4M04S1B nRF52832 BLE 模块（半孔贴片，板载PCB天线），44焊盘"\n'
    '\t\t\t\t(at 0 0 0)\n\t\t\t\t(show_name no)\n\t\t\t\t(do_not_autoplace no)\n\t\t\t\t(hide yes)\n'
    '\t\t\t\t(effects\n\t\t\t\t\t(font\n\t\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t\t)\n\t\t\t\t)\n\t\t\t)\n'
    '\t\t\t(property "ki_keywords" "nRF52832 BLE E73 EBYTE"\n\t\t\t\t(at 0 0 0)\n\t\t\t\t(show_name no)\n\t\t\t\t(do_not_autoplace no)\n\t\t\t\t(hide yes)\n'
    '\t\t\t\t(effects\n\t\t\t\t\t(font\n\t\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t\t)\n\t\t\t\t)\n\t\t\t)\n'
    '\t\t\t(symbol "{unit}_0_0"\n'
    '\t\t\t\t(rectangle\n\t\t\t\t\t(start -10.16 -64.77)\n\t\t\t\t\t(end 10.16 11.43)\n'
    '\t\t\t\t\t(stroke\n\t\t\t\t\t\t(width 0.254)\n\t\t\t\t\t\t(type default)\n\t\t\t\t\t)\n'
    '\t\t\t\t\t(fill\n\t\t\t\t\t\t(type background)\n\t\t\t\t\t)\n\t\t\t\t)\n\t\t\t)\n'
    '\t\t\t(symbol "{unit}_0_1"\n' + pins_txt + '\t\t\t)\n'
    '\t\t\t(embedded_fonts no)\n\t\t)\n')

e73_symfile = e73_body.format(name="E73_2G4M04S1B", unit="E73_2G4M04S1B", val="E73-2G4M04S1B")
e73_sch    = e73_body.format(name="ble_tag:E73_2G4M04S1B", unit="E73_2G4M04S1B", val="E73-2G4M04S1B")

# ---- Q_PMOS_123 (AO3401A SOT-23: 1=G 2=S 3=D), graphic matches Device:Q_PMOS geometry
def qpmos_body(name, unit=None):
    if unit is None:
        unit = name
    g = pin("1", "G", -5.08, 0, 0, "input")
    d = pin("3", "D", 2.54, 5.08, 270, "power_out")
    s = pin("2", "S", 2.54, -5.08, 90, "passive")
    return (
    '\t\t(symbol "' + name + '"\n'
    '\t\t\t(pin_names\n\t\t\t\t(offset 0)\n\t\t\t\t(hide yes)\n\t\t\t)\n'
    '\t\t\t(exclude_from_sim no)\n\t\t\t(in_bom yes)\n\t\t\t(on_board yes)\n\t\t\t(in_pos_files yes)\n'
    '\t\t\t(duplicate_pin_numbers_are_jumpers no)\n'
    '\t\t\t(property "Reference" "Q"\n\t\t\t\t(at 5.08 1.27 0)\n\t\t\t\t(show_name no)\n\t\t\t\t(do_not_autoplace no)\n'
    '\t\t\t\t(effects\n\t\t\t\t\t(font\n\t\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t\t)\n\t\t\t\t\t(justify left)\n\t\t\t\t)\n\t\t\t)\n'
    '\t\t\t(property "Value" "AO3401A"\n\t\t\t\t(at 5.08 -1.27 0)\n\t\t\t\t(show_name no)\n\t\t\t\t(do_not_autoplace no)\n'
    '\t\t\t\t(effects\n\t\t\t\t\t(font\n\t\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t\t)\n\t\t\t\t\t(justify left)\n\t\t\t\t)\n\t\t\t)\n'
    '\t\t\t(property "Footprint" "Package_TO_SOT_SMD:SOT-23"\n\t\t\t\t(at 5.08 2.54 0)\n\t\t\t\t(show_name no)\n\t\t\t\t(do_not_autoplace no)\n\t\t\t\t(hide yes)\n'
    '\t\t\t\t(effects\n\t\t\t\t\t(font\n\t\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t\t)\n\t\t\t\t)\n\t\t\t)\n'
    '\t\t\t(property "Datasheet" ""\n\t\t\t\t(at 0 0 0)\n\t\t\t\t(show_name no)\n\t\t\t\t(do_not_autoplace no)\n\t\t\t\t(hide yes)\n'
    '\t\t\t\t(effects\n\t\t\t\t\t(font\n\t\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t\t)\n\t\t\t\t)\n\t\t\t)\n'
    '\t\t\t(property "Description" "P-MOSFET AO3401A SOT-23 (1=G 2=S 3=D)，低电平导通"\n\t\t\t\t(at 0 0 0)\n\t\t\t\t(show_name no)\n\t\t\t\t(do_not_autoplace no)\n\t\t\t\t(hide yes)\n'
    '\t\t\t\t(effects\n\t\t\t\t\t(font\n\t\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t\t)\n\t\t\t\t)\n\t\t\t)\n'
    '\t\t\t(property "ki_keywords" "PMOS P-MOS load switch"\n\t\t\t\t(at 0 0 0)\n\t\t\t\t(show_name no)\n\t\t\t\t(do_not_autoplace no)\n\t\t\t\t(hide yes)\n'
    '\t\t\t\t(effects\n\t\t\t\t\t(font\n\t\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t\t)\n\t\t\t\t)\n\t\t\t)\n'
    '\t\t\t(symbol "' + unit + '_0_1"\n'
    '\t\t\t\t(circle\n\t\t\t\t\t(center 0.762 0)\n\t\t\t\t\t(radius 2.794)\n'
    '\t\t\t\t\t(stroke\n\t\t\t\t\t\t(width 0.254)\n\t\t\t\t\t\t(type default)\n\t\t\t\t\t)\n'
    '\t\t\t\t\t(fill\n\t\t\t\t\t\t(type none)\n\t\t\t\t\t)\n\t\t\t\t)\n'
    '\t\t\t\t(polyline\n\t\t\t\t\t(pts\n\t\t\t\t\t\t(xy 0.254 1.905) (xy 0.254 -1.905)\n\t\t\t\t\t)\n'
    '\t\t\t\t\t(stroke\n\t\t\t\t\t\t(width 0.254)\n\t\t\t\t\t\t(type default)\n\t\t\t\t\t)\n'
    '\t\t\t\t\t(fill\n\t\t\t\t\t\t(type none)\n\t\t\t\t\t)\n\t\t\t\t)\n\t\t\t)\n'
    '\t\t\t(symbol "' + unit + '_1_1"\n' + g + d + s + '\t\t\t)\n'
    '\t\t\t(embedded_fonts no)\n\t\t)\n')

qpmos_symfile = qpmos_body("Q_PMOS_123", "Q_PMOS_123")
qpmos_sch    = qpmos_body("ble_tag:Q_PMOS_123", "Q_PMOS_123")

# ---------------------------------------------------------------- 1) patch symbol library file
sym_txt = open(SYM, encoding="utf-8").read()
assert "E73_2G4M04S1B" not in sym_txt
sym_txt = sym_txt.rstrip()
assert sym_txt.endswith(")")
# TP4056_MOD BAT+ pin: passive -> power_out (drives BAT+ rail)
BAT_RE = re.compile(r'\(pin passive line\n(\t+)\(at -2\.54 -11\.43 270\)')
def fix_bat(text):
    return BAT_RE.sub(lambda m: '(pin power_out line\n' + m.group(1) + '(at -2.54 -11.43 270)', text, count=1)
sym_txt = sym_txt[:-1].rstrip() + "\n" + e73_symfile + qpmos_symfile + ")\n"
assert BAT_RE.search(sym_txt), "BAT+ pin not found in lib"
sym_txt = fix_bat(sym_txt)
open(SYM, "w", encoding="utf-8", newline="\n").write(sym_txt)
print("symbol lib patched")

# ---------------------------------------------------------------- 2) patch schematic
sch = open(SCH, encoding="utf-8").read()
orig_len = len(sch)

# 2a. insert embedded lib symbols before end of lib_symbols block
i0 = sch.find("(lib_symbols")
depth = 0; iend = -1
for i in range(i0, len(sch)):
    c = sch[i]
    if c == "(": depth += 1
    elif c == ")":
        depth -= 1
        if depth == 0:
            iend = i; break
assert iend > 0
sch = sch[:iend] + e73_sch.replace("\t\t", "\t\t", 1) + qpmos_sch + "\t" + sch[iend:]
print("lib_symbols extended")

# 2b. replace U3 instance block
m = re.search(r'\t\(symbol\n\t\t\(lib_id "ble_tag:NRF52832_MOD"\).*?\n\t\)\n', sch, re.S)
assert m, "U3 instance not found"
pins44 = ""
for n in range(44):
    pins44 += f'\t\t(pin "{n}"\n\t\t\t(uuid "{U()}")\n\t\t)\n'
u3_new = (
    '\t(symbol\n'
    '\t\t(lib_id "ble_tag:E73_2G4M04S1B")\n'
    '\t\t(at 289.56 204.47 0)\n'
    '\t\t(unit 1)\n'
    '\t\t(exclude_from_sim no)\n\t\t(in_bom yes)\n\t\t(on_board yes)\n\t\t(dnp no)\n'
    '\t\t(fields_autoplaced no)\n'
    f'\t\t(uuid "{U()}")\n'
    '\t\t(property "Reference" "U3"\n\t\t\t(at 279.4 189.23 0.0000)\n'
    '\t\t\t(effects\n\t\t\t\t(font\n\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t)\n\t\t\t\t(justify left)\n\t\t\t)\n\t\t)\n'
    '\t\t(property "Value" "E73-2G4M04S1B"\n\t\t\t(at 279.4 271.78 0.0000)\n'
    '\t\t\t(effects\n\t\t\t\t(font\n\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t)\n\t\t\t\t(justify left)\n\t\t\t)\n\t\t)\n'
    '\t\t(property "Footprint" "RF_Module:E73-2G4M04S"\n\t\t\t(at 0 0 0)\n'
    '\t\t\t(effects\n\t\t\t\t(font\n\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t)\n\t\t\t\t(hide yes)\n\t\t\t)\n\t\t)\n'
    + pins44 +
    '\t\t(instances\n\t\t\t(project "simple_circuit"\n\t\t\t\t(path "/c47d37b7-8dbf-4627-a681-4d24eea642c2"\n'
    '\t\t\t\t\t(reference "U3")\n\t\t\t\t\t(unit 1)\n\t\t\t\t)\n\t\t\t)\n\t\t)\n\t)\n')
sch = sch[:m.start()] + u3_new + sch[m.end():]
print("U3 instance replaced")

# 2c. label renames (anchored by unique uuid/position)
def rename_label(sch, old, x, y, new):
    pat = f'\t(label "{old}"\n\t\t(at {x} {y} '
    assert pat in sch, f"label {old}@({x},{y}) not found"
    return sch.replace(pat, f'\t(label "{new}"\n\t\t(at {x} {y} ', 1)

sch = rename_label(sch, "ANT", "304.8", "210.82", "BAT_ADC")          # U3 P0.02 pin stub
sch = rename_label(sch, "VCC_3V3", "353.06", "201.93", "VCC_433")     # U4 VCC
sch = rename_label(sch, "VCC_3V3", "355.6", "222.25", "VCC_433")      # C5
sch = rename_label(sch, "VCC_3V3", "302.26", "58.42", "BAT+")         # U5 VDD
sch = rename_label(sch, "VCC_3V3", "314.96", "49.53", "BAT+")         # C13
sch = rename_label(sch, "VCC_3V3", "314.96", "31.75", "BAT+")         # C12
print("labels renamed")

# ANT note text update
sch = sch.replace('(text "ANT: PCB 天线"', '(text "模块内置PCB天线(板边净空)"', 1)

# TP4056_MOD embedded copy: BAT+ pin passive -> power_out
assert BAT_RE.search(sch), "BAT+ pin not found in sch"
sch = fix_bat(sch)
print("TP4056 BAT+ pin type fixed")

# 2d. helper builders for new sheet elements
def wire(x1, y1, x2, y2):
    return ('\t(wire\n\t\t(pts\n\t\t\t(xy %s %s) (xy %s %s)\n\t\t)\n'
            '\t\t(stroke\n\t\t\t(width 0)\n\t\t\t(type default)\n\t\t)\n\t\t(uuid "%s")\n\t)\n'
            % (x1, y1, x2, y2, U()))
def label(name, x, y):
    return ('\t(label "%s"\n\t\t(at %s %s 0.0000)\n'
            '\t\t(effects\n\t\t\t(font\n\t\t\t\t(size 1.27 1.27)\n\t\t\t)\n\t\t\t(justify left bottom)\n\t\t)\n'
            '\t\t(uuid "%s")\n\t)\n' % (name, x, y, U()))
def nc(x, y):
    return ('\t(no_connect\n\t\t(at %s %s)\n\t\t(uuid "%s")\n\t)\n' % (x, y, U()))
def junction(x, y):
    return ('\t(junction\n\t\t(at %s %s)\n\t\t(diameter 0)\n\t\t(color 0 0 0 0)\n\t\t(uuid "%s")\n\t)\n' % (x, y, U()))

def fnum(v):
    s = f"{v:.2f}".rstrip("0").rstrip(".")
    return s if s else "0"

def rca_symbol(ref, val, lib, fp, x, y):
    x = float(x); y = float(y)
    return ('\t(symbol\n'
            f'\t\t(lib_id "{lib}")\n\t\t(at {x} {y} 0)\n\t\t(unit 1)\n'
            '\t\t(exclude_from_sim no)\n\t\t(in_bom yes)\n\t\t(on_board yes)\n\t\t(dnp no)\n'
            '\t\t(fields_autoplaced no)\n'
            f'\t\t(uuid "{U()}")\n'
            f'\t\t(property "Reference" "{ref}"\n\t\t\t(at {fnum(x+2.032)} {y} 90.0000)\n'
            '\t\t\t(effects\n\t\t\t\t(font\n\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t)\n\t\t\t\t(justify left)\n\t\t\t)\n\t\t)\n'
            f'\t\t(property "Value" "{val}"\n\t\t\t(at {x} {y} 90.0000)\n'
            '\t\t\t(effects\n\t\t\t\t(font\n\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t)\n\t\t\t\t(justify left)\n\t\t\t)\n\t\t)\n'
            f'\t\t(property "Footprint" "{fp}"\n\t\t\t(at 0 0 0)\n'
            '\t\t\t(effects\n\t\t\t\t(font\n\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t)\n\t\t\t\t(hide yes)\n\t\t\t)\n\t\t)\n'
            f'\t\t(pin "1"\n\t\t\t(uuid "{U()}")\n\t\t)\n\t\t(pin "2"\n\t\t\t(uuid "{U()}")\n\t\t)\n'
            '\t\t(instances\n\t\t\t(project "simple_circuit"\n\t\t\t\t(path "/c47d37b7-8dbf-4627-a681-4d24eea642c2"\n'
            f'\t\t\t\t\t(reference "{ref}")\n\t\t\t\t\t(unit 1)\n\t\t\t\t)\n\t\t\t)\n\t\t)\n\t)\n')

def q_symbol(ref, x, y):
    x = float(x); y = float(y)
    pins = "".join(f'\t\t(pin "{n}"\n\t\t\t(uuid "{U()}")\n\t\t)\n' for n in ("1", "2", "3"))
    return ('\t(symbol\n'
            '\t\t(lib_id "ble_tag:Q_PMOS_123")\n'
            f'\t\t(at {x} {y} 0)\n\t\t(unit 1)\n'
            '\t\t(exclude_from_sim no)\n\t\t(in_bom yes)\n\t\t(on_board yes)\n\t\t(dnp no)\n'
            '\t\t(fields_autoplaced no)\n'
            f'\t\t(uuid "{U()}")\n'
            f'\t\t(property "Reference" "{ref}"\n\t\t\t(at {fnum(x+5.08)} {fnum(y-1.27)} 0.0000)\n'
            '\t\t\t(effects\n\t\t\t\t(font\n\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t)\n\t\t\t\t(justify left)\n\t\t\t)\n\t\t)\n'
            '\t\t(property "Value" "AO3401A"\n'
            f'\t\t\t(at {fnum(x+5.08)} {fnum(y+1.27)} 0.0000)\n'
            '\t\t\t(effects\n\t\t\t\t(font\n\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t)\n\t\t\t\t(justify left)\n\t\t\t)\n\t\t)\n'
            '\t\t(property "Footprint" "Package_TO_SOT_SMD:SOT-23"\n\t\t\t(at 0 0 0)\n'
            '\t\t\t(effects\n\t\t\t\t(font\n\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t)\n\t\t\t\t(hide yes)\n\t\t\t)\n\t\t)\n'
            + pins +
            '\t\t(instances\n\t\t\t(project "simple_circuit"\n\t\t\t\t(path "/c47d37b7-8dbf-4627-a681-4d24eea642c2"\n'
            f'\t\t\t\t\t(reference "{ref}")\n\t\t\t\t\t(unit 1)\n\t\t\t\t)\n\t\t\t)\n\t\t)\n\t)\n')

new_elems = ""
# U3 extra GND pins (sheet y): stubs to bus at x=273.05 (clear of SWDIO/SWDCLK/RESET labels at 274.32)
gnd_ys = [208.28, 210.82, 213.36, 215.90, 218.44]
for y in gnd_ys:
    new_elems += wire(276.86, fnum(y), 273.05, fnum(y))
    new_elems += junction(273.05, fnum(y))
new_elems += wire(273.05, 198.12, 273.05, 218.44)   # vertical GND bus
new_elems += wire(273.05, 198.12, 274.32, 198.12)   # link bus to existing GND label net
new_elems += junction(273.05, 198.12)
# U3 NC pins: left DEC/DCC
for y in [220.98, 223.52, 226.06, 228.60, 231.14]:
    new_elems += nc(276.86, fnum(y))
# U3 NC pins: right unused GPIOs
for y in [215.90, 218.44, 220.98, 223.52, 226.06, 228.60, 231.14, 233.68,
          236.22, 238.76, 241.30, 243.84, 246.38, 248.92,
          251.46, 254.00, 256.54, 259.08, 261.62, 264.16, 266.70]:
    new_elems += nc(302.26, fnum(y))
# P0.17 -> RF433_EN stub + label
new_elems += wire(302.26, 213.36, 304.8, 213.36)
new_elems += label("RF433_EN", 304.8, 213.36)

# Q1 + R13 (433 switch) at (320.04,195.58) / (312.42,204.47)
new_elems += q_symbol("Q1", "320.04", "195.58")
new_elems += rca_symbol("R13", "100k", "Device:R", "Resistor_SMD:R_0603_1608Metric", "312.42", "204.47")
new_elems += wire(322.58, 190.50, 322.58, 187.96)          # D up
new_elems += label("VCC_433", 322.58, 187.96)
new_elems += wire(322.58, 200.66, 322.58, 204.47)          # S down
new_elems += label("VCC_3V3", 322.58, 204.47)
new_elems += wire(314.96, 195.58, 309.88, 195.58)          # G left
new_elems += label("RF433_EN", 309.88, 195.58)
new_elems += junction(312.42, 195.58)
new_elems += wire(312.42, 195.58, 312.42, 200.66)          # down to R13 top
new_elems += wire(312.42, 208.28, 312.42, 212.09)          # R13 bottom
new_elems += label("VCC_3V3", 312.42, 212.09)

# battery divider R14/R15/C15
new_elems += rca_symbol("R14", "1M", "Device:R", "Resistor_SMD:R_0603_1608Metric", "190.50", "125.73")
new_elems += rca_symbol("R15", "1M", "Device:R", "Resistor_SMD:R_0603_1608Metric", "190.50", "137.16")
new_elems += rca_symbol("C15", "100nF", "Device:C", "Capacitor_SMD:C_0603_1608Metric", "200.66", "137.16")
new_elems += wire(190.50, 121.92, 190.50, 119.38)
new_elems += label("BAT+", 190.50, 119.38)
new_elems += wire(190.50, 129.54, 190.50, 133.35)
new_elems += junction(190.50, 133.35)
new_elems += wire(190.50, 133.35, 200.66, 133.35)          # node -> C15 top
new_elems += wire(200.66, 133.35, 205.74, 133.35)
new_elems += junction(200.66, 133.35)
new_elems += label("BAT_ADC", 205.74, 133.35)
new_elems += wire(190.50, 140.97, 190.50, 144.78)
new_elems += label("GND", 190.50, 144.78)
new_elems += wire(200.66, 140.97, 200.66, 144.78)
new_elems += label("GND", 200.66, 144.78)

# insert before sheet_instances
i = sch.find("\t(sheet_instances")
assert i > 0
sch = sch[:i] + new_elems + sch[i:]

# rev bump
sch = sch.replace('(rev "1.0")', '(rev "1.1")', 1)
sch = sch.replace('(date "2026-08-16")', '(date "2026-09-05")', 1)

open(SCH, "w", encoding="utf-8", newline="\n").write(sch)
print("schematic written, delta bytes:", len(sch) - orig_len)
