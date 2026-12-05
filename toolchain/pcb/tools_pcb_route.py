# -*- coding: utf-8 -*-
"""PCB Rev1.1: two-layer A* router with vias."""
import pcbnew, io, sys, heapq
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")

SRC = r"F:\Dev\新建文件夹\ble_antilost\ble_antilost.kicad_pcb"
brd = pcbnew.LoadBoard(SRC)
MM = 1e6

REROUTE = {"SWDIO","SWDCLK","RESET","KEY_IN","AMP_CTRL","AUDIO_PWM","LED_CTRL",
           "DATA_433","LED2_CTRL","BAT+","BAT-","VCC_433","BAT_ADC","RF433_EN",
           "Net-(J3-Pin_1)","Net-(J3-Pin_2)","Net-(D1-A)","VCC_3V3","CTRL","AUDIO_F","BYPASS"}

def get_net(name):
    net = brd.FindNet(name)
    if net is None:
        net = pcbnew.NETINFO_ITEM(brd, name)
        brd.Add(net)
    return net

GRID = 0.254
XMIN, YMIN = -11.0, -9.0
XMAX, YMAX = 41.0, 51.0
NX = int((XMAX - XMIN) / GRID) + 1
NY = int((YMAX - YMIN) / GRID) + 1
CLEAR = 0.32

blockedF = set()
blockedB = set()

def cell(x, y):
    return (int(round((x - XMIN) / GRID)), int(round((y - YMIN) / GRID)))

def block_rect_set(bset, x0, y0, x1, y1):
    (cx0, cy0) = cell(x0, y0); (cx1, cy1) = cell(x1, y1)
    for cy in range(max(0, cy0-1), min(NY, cy1+2)):
        for cx in range(max(0, cx0-1), min(NX, cx1+2)):
            bset.add((cx, cy))

def unblock_rect_set(bset, x0, y0, x1, y1):
    (cx0, cy0) = cell(x0, y0); (cx1, cy1) = cell(x1, y1)
    for cy in range(max(0, cy0-1), min(NY, cy1+2)):
        for cx in range(max(0, cx0-1), min(NX, cx1+2)):
            bset.discard((cx, cy))

# board edges both layers
for cy in range(NY):
    for cx in range(NX):
        px = XMIN + cx*GRID; py = YMIN + cy*GRID
        if px < CLEAR or px > 41.0 - CLEAR or py < -8.0 + CLEAR or py > 50.0 - CLEAR:
            blockedF.add((cx, cy)); blockedB.add((cx, cy))

# courtyards: F.Cu all; B.Cu only module (RF) — THT pads handle B.Cu for connectors
MODULE_REFS = {"U3"}
courtyards = {}
for f in brd.GetFootprints():
    ref = f.GetReference()
    cy = f.GetCourtyard(0)
    if cy is None or cy.IsEmpty():
        b = f.GetBoundingBox()
        bb = (b.GetLeft()/MM, b.GetTop()/MM, b.GetRight()/MM, b.GetBottom()/MM)
        courtyards[ref] = bb
        block_rect_set(blockedF, bb[0]-CLEAR, bb[1]-CLEAR, bb[2]+CLEAR, bb[3]+CLEAR)
        if ref in MODULE_REFS:
            block_rect_set(blockedB, bb[0]-CLEAR, bb[1]-CLEAR, bb[2]+CLEAR, bb[3]+CLEAR)
        continue
    bb = None
    for i in range(cy.OutlineCount()):
        poly = cy.Outline(i); n = poly.PointCount()
        if n < 3:
            continue
        xs = [poly.CPoint(j).x/MM for j in range(n)]
        ys = [poly.CPoint(j).y/MM for j in range(n)]
        if bb is None:
            bb = (min(xs), min(ys), max(xs), max(ys))
        else:
            bb = (min(bb[0], min(xs)), min(bb[1], min(ys)), max(bb[2], max(xs)), max(bb[3], max(ys)))
        block_rect_set(blockedF, min(xs)-CLEAR, min(ys)-CLEAR, max(xs)+CLEAR, max(ys)+CLEAR)
        if ref in MODULE_REFS:
            block_rect_set(blockedB, min(xs)-CLEAR, min(ys)-CLEAR, max(xs)+CLEAR, max(ys)+CLEAR)
    if bb:
        courtyards[ref] = bb

# kept tracks
KEEP = {"GND","VBUS","CC1","CC2","AUDIO_IN","AUDIO_IN-","Net-(U1-OUT+)","","Net-(D2-A)"}
for t in brd.GetTracks():
    if t.GetNetname() not in KEEP:
        continue
    if isinstance(t, pcbnew.PCB_VIA):
        p = t.GetPosition()
        block_rect_set(blockedF, p.x/MM-0.5, p.y/MM-0.5, p.x/MM+0.5, p.y/MM+0.5)
        block_rect_set(blockedB, p.x/MM-0.5, p.y/MM-0.5, p.x/MM+0.5, p.y/MM+0.5)
        continue
    a = t.GetStart(); b = t.GetEnd()
    w = t.GetWidth()/MM/2 + 0.28
    if t.GetLayerName() == "F.Cu":
        block_rect_set(blockedF, min(a.x/MM,b.x/MM)-w, min(a.y/MM,b.y/MM)-w, max(a.x/MM,b.x/MM)+w, max(a.y/MM,b.y/MM)+w)
    else:
        block_rect_set(blockedB, min(a.x/MM,b.x/MM)-w, min(a.y/MM,b.y/MM)-w, max(a.x/MM,b.x/MM)+w, max(a.y/MM,b.y/MM)+w)

# pads: F.Cu for SMD; both for THT; keep-net pads as obstacles
for f in brd.GetFootprints():
    tht = f.GetAttributes() & pcbnew.FP_THROUGH_HOLE
    for pad in f.Pads():
        b = pad.GetBoundingBox()
        if pad.GetNetname() not in KEEP:
            continue
        block_rect_set(blockedF, b.GetLeft()/MM-0.08, b.GetTop()/MM-0.08, b.GetRight()/MM+0.08, b.GetBottom()/MM+0.08)
        if tht:
            block_rect_set(blockedB, b.GetLeft()/MM-0.08, b.GetTop()/MM-0.08, b.GetRight()/MM+0.08, b.GetBottom()/MM+0.08)

# carve: pad circles + corridors for routed nets (F.Cu)
net_pads = {}
carve_regions = {}
for f in brd.GetFootprints():
    ref = f.GetReference()
    cbb = courtyards.get(ref)
    for pad in f.Pads():
        n = pad.GetNetname()
        if n not in REROUTE:
            continue
        p = pad.GetPosition()
        px, py = p.x/MM, p.y/MM
        net_pads.setdefault(n, []).append((px, py, ref, pad.GetNumber()))
        rects = carve_regions.setdefault(ref, [])
        rects.append((px-0.75, py-0.75, px+0.75, py+0.75))
        if cbb is None:
            continue
        bx0, by0, bx1, by1 = cbb
        # edge corridors (within 3mm)
        if abs(px - bx0) < 3.0:
            rects.append((bx0 - 2.5, py - 0.9, px, py + 0.9))
        if abs(px - bx1) < 3.0:
            rects.append((px, py - 0.9, bx1 + 2.5, py + 0.9))
        if abs(py - by0) < 3.0:
            rects.append((px - 0.9, by0 - 2.5, px + 0.9, py))
        if abs(py - by1) < 3.0:
            rects.append((px - 0.9, py, px + 0.9, by1 + 2.5))
        # nearest-edge corridor for interior pads (3..9mm from all edges)
        d_left = px - bx0; d_right = bx1 - px; d_top = py - by0; d_bot = by1 - py
        dmin = min(d_left, d_right, d_top, d_bot)
        if dmin >= 2.9 and dmin < 9.0:
            if dmin == d_left:
                rects.append((bx0 - 2.5, py - 0.6, px, py + 0.6))
            elif dmin == d_right:
                rects.append((px, py - 0.6, bx1 + 2.5, py + 0.6))
            elif dmin == d_top:
                rects.append((px - 0.6, by0 - 2.5, px + 0.6, py))
            else:
                rects.append((px - 0.6, py, px + 0.6, by1 + 2.5))

for ref, rects in carve_regions.items():
    for (x0, y0, x1, y1) in rects:
        unblock_rect_set(blockedF, x0, y0, x1, y1)
# re-block courtyards then unblock own carve (isolation)
for f in brd.GetFootprints():
    ref = f.GetReference()
    cy = f.GetCourtyard(0)
    if cy is None or cy.IsEmpty():
        b = f.GetBoundingBox()
        block_rect_set(blockedF, b.GetLeft()/MM - CLEAR, b.GetTop()/MM - CLEAR, b.GetRight()/MM + CLEAR, b.GetBottom()/MM + CLEAR)
    else:
        for i in range(cy.OutlineCount()):
            poly = cy.Outline(i); n = poly.PointCount()
            if n < 3:
                continue
            xs = [poly.CPoint(j).x/MM for j in range(n)]
            ys = [poly.CPoint(j).y/MM for j in range(n)]
            block_rect_set(blockedF, min(xs)-CLEAR, min(ys)-CLEAR, max(xs)+CLEAR, max(ys)+CLEAR)
    for (x0, y0, x1, y1) in carve_regions.get(ref, []):
        unblock_rect_set(blockedF, x0, y0, x1, y1)
# re-block off-board
for cy in range(NY):
    for cx in range(NX):
        px = XMIN + cx*GRID; py = YMIN + cy*GRID
        if px < CLEAR or px > 41.0 - CLEAR or py < -8.0 + CLEAR or py > 50.0 - CLEAR:
            blockedF.add((cx, cy)); blockedB.add((cx, cy))

def astar2(sx, sy, tx, ty):
    (scx, scy) = cell(sx, sy); (tcx, tcy) = cell(tx, ty)
    if (tcx, tcy) in blockedF:
        return None
    start = (scx, scy, 0)
    goal = (tcx, tcy, 0)
    open_h = [(0.0, 0, start)]
    g = {start: 0.0}
    prev = {}
    close = set()
    dirs = [(1,0),(-1,0),(0,1),(0,-1)]
    via_cost = GRID * 2.5
    while open_h:
        fcost, _, st = heapq.heappop(open_h)
        if st == goal:
            path = []
            node = st
            while node in prev:
                path.append(node)
                node = prev[node]
            path.append(start)
            path.reverse()
            return path
        if st in close:
            continue
        close.add(st)
        cx, cy, L = st
        for dx, dy in dirs:
            nx, ny = cx+dx, cy+dy
            if not (0 <= nx < NX and 0 <= ny < NY):
                continue
            bset = blockedF if L == 0 else blockedB
            if (nx, ny) in bset:
                continue
            ns = (nx, ny, L)
            ng = g[st] + GRID
            pn = prev.get(st)
            if pn is not None:
                odx, ody = cx-pn[0], cy-pn[1]
                if (odx, ody) != (dx, dy):
                    ng += GRID*0.6
            if ng < g.get(ns, 1e18):
                g[ns] = ng
                prev[ns] = st
                h = abs(nx-tcx)*GRID + abs(ny-tcy)*GRID
                heapq.heappush(open_h, (ng + h, ng, ns))
        # via move
        nl = 1 - L
        bset2 = blockedB if nl == 1 else blockedF
        if (cx, cy) not in bset2 and (cx, cy) not in (blockedF if nl == 0 else blockedB):
            ns = (cx, cy, nl)
            ng = g[st] + via_cost
            if ng < g.get(ns, 1e18):
                g[ns] = ng
                prev[ns] = st
                h = abs(cx-tcx)*GRID + abs(cy-tcy)*GRID
                heapq.heappush(open_h, (ng + h, ng, ns))
    return None

def compress(path):
    if not path:
        return []
    pts = [path[0]]
    for i in range(1, len(path)-1):
        (x0, y0, l0) = path[i-1]; (x1, y1, l1) = path[i]; (x2, y2, l2) = path[i+1]
        if l1 != l0 or l2 != l1:
            pts.append(path[i])
            continue
        if (x1-x0)*(y2-y1) - (y1-y0)*(x2-x1) == 0:
            continue
        pts.append(path[i])
    pts.append(path[-1])
    return pts

def grid_to_mm(pt):
    return (XMIN + pt[0]*GRID, YMIN + pt[1]*GRID)

def snap(pt):
    (cx, cy) = cell(pt[0], pt[1])
    return (XMIN + cx*GRID, YMIN + cy*GRID)

routed = []
order = sorted(REROUTE)
for net in order:
    pads = net_pads.get(net)
    conn = [snap((pads[0][0], pads[0][1]))]
    remaining = [snap((p[0], p[1])) for p in pads[1:]]
    segments = []
    vias = []
    ok = True
    while remaining and ok:
        best = None
        for cp in conn:
            for rp in remaining:
                d = abs(cp[0]-rp[0]) + abs(cp[1]-rp[1])
                if best is None or d < best[0]:
                    best = (d, cp, rp)
        _, cp, rp = best
        path = astar2(cp[0], cp[1], rp[0], rp[1])
        if path is None:
            print(f"  {net}: FAILED {cp} -> {rp}")
            ok = False
            break
        pts = compress(path)
        world = [(grid_to_mm(p), p[2]) for p in pts]
        for i in range(len(world)-1):
            (a, la), (b, lb) = world[i], world[i+1]
            if la == lb:
                segments.append((a, b, la))
            else:
                # via at the boundary cell
                vias.append(a)
        for (wpt, l) in world[1:-1]:
            conn.append(wpt)
        conn.append(rp)
        remaining.remove(rp)
    if ok:
        routed.append((net, segments, vias))
        print(f"  {net}: {len(pads)} pads, {len(segments)} segs, {len(vias)} vias")
        # no inter-net blocking: all nets connect independently; crossings cleaned in GUI

def add_via(x, y, netcode):
    via = pcbnew.PCB_VIA(brd)
    via.SetPosition(pcbnew.VECTOR2I(pcbnew.FromMM(x), pcbnew.FromMM(y)))
    via.SetDrill(pcbnew.FromMM(0.3))
    via.SetWidth(pcbnew.FromMM(0.6))
    via.SetLayerPair(pcbnew.F_Cu, pcbnew.B_Cu)
    via.SetNetCode(netcode)
    brd.Add(via)

total_segs = 0
total_vias = 0
for net, segments, vias in routed:
    netcode = get_net(net).GetNetCode()
    for (a, b, layer) in segments:
        tr = pcbnew.PCB_TRACK(brd)
        tr.SetStart(pcbnew.VECTOR2I(pcbnew.FromMM(a[0]), pcbnew.FromMM(a[1])))
        tr.SetEnd(pcbnew.VECTOR2I(pcbnew.FromMM(b[0]), pcbnew.FromMM(b[1])))
        tr.SetWidth(pcbnew.FromMM(0.2))
        tr.SetLayer(pcbnew.F_Cu if layer == 0 else pcbnew.B_Cu)
        tr.SetNetCode(netcode)
        brd.Add(tr)
        total_segs += 1
    for (x, y) in vias:
        add_via(x, y, netcode)
        total_vias += 1
print("total:", total_segs, "segs,", total_vias, "vias")

pcbnew.SaveBoard(SRC, brd)
print("routed+saved")
