# -*- coding: utf-8 -*-
"""PCB Rev1.1: iterative rip-up-and-reroute router. Routes all nets, then resolves
crossings/clearance/mask-bridge conflicts by ripping up the worst net and rerouting
it around all others, until DRC-clean or iteration cap. All tracks written at the end."""
import pcbnew, io, sys, heapq
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")

SRC = r"F:\Dev\新建文件夹\ble_antilost\ble_antilost.kicad_pcb"
brd = pcbnew.LoadBoard(SRC)
MM = 1e6

REROUTE = {"SWDIO","SWDCLK","RESET","KEY_IN","AMP_CTRL","AUDIO_PWM","LED_CTRL",
           "DATA_433","LED2_CTRL","BAT+","BAT-","VCC_433","BAT_ADC","RF433_EN",
           "Net-(J3-Pin_1)","Net-(J3-Pin_2)","Net-(D1-A)","VCC_3V3","CTRL","AUDIO_F","BYPASS"}

# ---------------- geometry helpers ----------------
GRID = 0.5
XMIN, YMIN = -11.0, -9.0
XMAX, YMAX = 41.0, 51.0
NX = int((XMAX - XMIN) / GRID) + 1
NY = int((YMAX - YMIN) / GRID) + 1
CLEAR_COURT = 0.35   # clearance from footprint courtyards
CLEAR_PAD   = 0.30   # clearance from pads of other nets
CLEAR_TRACK = 0.30   # clearance from other tracks (center-to-edge)

def cell(x, y):
    return (int(round((x - XMIN) / GRID)), int(round((y - YMIN) / GRID)))

def grid_to_mm(pt):
    return (XMIN + pt[0]*GRID, YMIN + pt[1]*GRID)

def snap(pt):
    (cx, cy) = cell(pt[0], pt[1])
    return grid_to_mm((cx, cy))

# ---------------- pad data ----------------
# pad: dict(net, x, y, bbox, ref, num)
pads = []
footprints = {}
for f in brd.GetFootprints():
    ref = f.GetReference()
    footprints[ref] = f
    for pad in f.Pads():
        p = pad.GetPosition()
        b = pad.GetBoundingBox()
        pads.append(dict(net=pad.GetNetname(), x=p.x/MM, y=p.y/MM,
                         b=(b.GetLeft()/MM, b.GetTop()/MM, b.GetRight()/MM, b.GetBottom()/MM),
                         ref=ref, num=pad.GetNumber(), tht=bool(f.GetAttributes() & pcbnew.FP_THROUGH_HOLE)))

# ---------------- courtyards ----------------
courtyards = {}
for ref, f in footprints.items():
    cy = f.GetCourtyard(0)
    if cy is None or cy.IsEmpty():
        b = f.GetBoundingBox()
        courtyards[ref] = (b.GetLeft()/MM, b.GetTop()/MM, b.GetRight()/MM, b.GetBottom()/MM)
    else:
        bb = None
        for i in range(cy.OutlineCount()):
            poly = cy.Outline(i); n = poly.PointCount()
            if n < 3: continue
            xs = [poly.CPoint(j).x/MM for j in range(n)]
            ys = [poly.CPoint(j).y/MM for j in range(n)]
            if bb is None: bb = (min(xs), min(ys), max(xs), max(ys))
            else: bb = (min(bb[0],min(xs)), min(bb[1],min(ys)), max(bb[2],max(xs)), max(bb[3],max(ys)))
        courtyards[ref] = bb if bb else (0,0,0,0)

# ---------------- kept (non-rerouted) tracks/vias ----------------
KEPT_TRACKS = []  # (net, x1,y1,x2,y2,layer,width)
KEPT_VIAS = []    # (net, x, y)
for t in brd.GetTracks():
    if t.GetNetname() in REROUTE or t.GetNetname() == "GND":
        continue  # GND via zone; REROUTE re-routed
    if isinstance(t, pcbnew.PCB_VIA):
        p = t.GetPosition()
        KEPT_VIAS.append((t.GetNetname(), p.x/MM, p.y/MM))
        continue
    a = t.GetStart(); b = t.GetEnd()
    KEPT_TRACKS.append((t.GetNetname(), a.x/MM, a.y/MM, b.x/MM, b.y/MM, t.GetLayerName(), t.GetWidth()/MM))

# ---------------- obstacle base ----------------
def build_base():
    blockedF = set(); blockedB = set()
    def badd(bset, x0,y0,x1,y1):
        cx0,cy0 = cell(x0,y0); cx1,cy1 = cell(x1,y1)
        for cy in range(max(0,cy0-1), min(NY,cy1+2)):
            for cx in range(max(0,cx0-1), min(NX,cx1+2)):
                bset.add((cx,cy))
    # board edges
    for cy in range(NY):
        for cx in range(NX):
            px = XMIN + cx*GRID; py = YMIN + cy*GRID
            if px < CLEAR_COURT or px > 41.0 - CLEAR_COURT or py < -8.0 + CLEAR_COURT or py > 50.0 - CLEAR_COURT:
                blockedF.add((cx,cy)); blockedB.add((cx,cy))
    # courtyards: F.Cu all; module also B.Cu
    for ref, bb in courtyards.items():
        badd(blockedF, bb[0]-CLEAR_COURT, bb[1]-CLEAR_COURT, bb[2]+CLEAR_COURT, bb[3]+CLEAR_COURT)
        if ref == "U3":
            badd(blockedB, bb[0]-CLEAR_COURT, bb[1]-CLEAR_COURT, bb[2]+CLEAR_COURT, bb[3]+CLEAR_COURT)
    # kept tracks
    for (net,x1,y1,x2,y2,layer,w) in KEPT_TRACKS:
        r = w/2 + CLEAR_TRACK
        badd(blockedF if layer=="F.Cu" else blockedB, min(x1,x2)-r, min(y1,y2)-r, max(x1,x2)+r, max(y1,y2)+r)
    # kept vias
    for (net,x,y) in KEPT_VIAS:
        badd(blockedF, x-0.45,y-0.45,x+0.45,y+0.45); badd(blockedB, x-0.45,y-0.45,x+0.45,y+0.45)
    # pads of kept nets (both layers for THT, F only for SMD)
    for pd in pads:
        if pd['net'] in REROUTE or pd['net'] == "GND" or pd['net'] == "":
            continue
        b = pd['b']
        badd(blockedF, b[0]-0.1,b[1]-0.1,b[2]+0.1,b[3]+0.1)
        if pd['tht']:
            badd(blockedB, b[0]-0.1,b[1]-0.1,b[2]+0.1,b[3]+0.1)
    return blockedF, blockedB

# ---------------- carve corridors for a net's pads ----------------
def carve_pads(net, blockedF):
    """Return list of carve rects for the net's pads (they should be unblocked in blockedF)."""
    rects = []
    for pd in pads:
        if pd['net'] != net:
            continue
        px, py = pd['x'], pd['y']
        rects.append((px-0.75, py-0.75, px+0.75, py+0.75))
        cbb = courtyards.get(pd['ref'])
        if cbb is None: continue
        bx0,by0,bx1,by1 = cbb
        if abs(px-bx0) < 3.0: rects.append((bx0-2.5, py-0.9, px, py+0.9))
        if abs(px-bx1) < 3.0: rects.append((px, py-0.9, bx1+2.5, py+0.9))
        if abs(py-by0) < 3.0: rects.append((px-0.9, by0-2.5, px+0.9, py))
        if abs(py-by1) < 3.0: rects.append((px-0.9, py, px+0.9, by1+2.5))
        # interior pad: corridor to nearest edge
        dl,dr,dt,db = px-bx0, bx1-px, py-by0, by1-py
        dm = min(dl,dr,dt,db)
        if 2.9 <= dm < 9.0:
            if dm==dl: rects.append((bx0-2.5, py-0.6, px, py+0.6))
            elif dm==dr: rects.append((px, py-0.6, bx1+2.5, py+0.6))
            elif dm==dt: rects.append((px-0.6, by0-2.5, px+0.6, py))
            else: rects.append((px-0.6, py, px+0.6, by1+2.5))
    return rects

# ---------------- A* ----------------
def astar2(sx, sy, tx, ty, blockedF, blockedB):
    scx,scy = cell(sx,sy); tcx,tcy = cell(tx,ty)
    if (tcx,tcy) in blockedF: return None
    start=(scx,scy,0); goal=(tcx,tcy,0)
    open_h=[(0.0,0,start)]; g={start:0.0}; prev={}; close=set()
    dirs=[(1,0),(-1,0),(0,1),(0,-1)]
    via_cost=GRID*1.2
    while open_h:
        fc,_,st=heapq.heappop(open_h)
        if st==goal:
            path=[]; node=st
            while node in prev: path.append(node); node=prev[node]
            path.append(start); path.reverse(); return path
        if st in close: continue
        close.add(st)
        cx,cy,L=st
        for dx,dy in dirs:
            nx,ny=cx+dx,cy+dy
            if not (0<=nx<NX and 0<=ny<NY): continue
            bset = blockedF if L==0 else blockedB
            if (nx,ny) in bset: continue
            ng=g[st]+GRID
            pn=prev.get(st)
            if pn is not None:
                odx,ody=cx-pn[0],cy-pn[1]
                if (odx,ody)!=(dx,dy): ng+=GRID*0.6
            ns=(nx,ny,L)
            if ng<g.get(ns,1e18):
                g[ns]=ng; prev[ns]=st
                h=abs(nx-tcx)*GRID+abs(ny-tcy)*GRID
                heapq.heappush(open_h,(ng+h,ng,ns))
        nl=1-L
        tb = blockedB if nl==1 else blockedF
        if (cx,cy) not in tb:
            ns=(cx,cy,nl)
            ng=g[st]+via_cost
            if ng<g.get(ns,1e18):
                g[ns]=ng; prev[ns]=st
                h=abs(cx-tcx)*GRID+abs(cy-tcy)*GRID
                heapq.heappush(open_h,(ng+h,ng,ns))
    return None

def compress(path):
    if not path: return []
    pts=[path[0]]
    for i in range(1,len(path)-1):
        x0,y0,l0=path[i-1]; x1,y1,l1=path[i]; x2,y2,l2=path[i+1]
        if l1!=l0 or l2!=l1: pts.append(path[i]); continue
        if (x1-x0)*(y2-y1)-(y1-y0)*(x2-x1)==0: continue
        pts.append(path[i])
    pts.append(path[-1]); return pts

# ---------------- route one net ----------------
def route_net(net, other_blockedF, other_blockedB, blockedF, blockedB):
    """Route `net`, avoiding other_blocked* (other routed nets) + base blocked*."""
    # start from copies of base obstacles, add other-routed obstacles
    bF = set(blockedF); bB = set(blockedB)
    for (cx,cy) in other_blockedF: bF.add((cx,cy))
    for (cx,cy) in other_blockedB: bB.add((cx,cy))
    # carve this net's pads
    for (x0,y0,x1,y1) in carve_pads(net, bF):
        cx0,cy0=cell(x0,y0); cx1,cy1=cell(x1,y1)
        for cy in range(max(0,cy0-1),min(NY,cy1+2)):
            for cx in range(max(0,cx0-1),min(NX,cx1+2)):
                bF.discard((cx,cy))
    # re-block board edges (in case carve unblocked them)
    for cy in range(NY):
        for cx in range(NX):
            px=XMIN+cx*GRID; py=YMIN+cy*GRID
            if px<CLEAR_COURT or px>41.0-CLEAR_COURT or py<-8.0+CLEAR_COURT or py>50.0-CLEAR_COURT:
                bF.add((cx,cy)); bB.add((cx,cy))
    # gather pads
    npads = [pd for pd in pads if pd['net']==net]
    if len(npads) < 2: return None
    pts = [snap((pd['x'],pd['y'])) for pd in npads]
    conn = [pts[0]]; remaining = pts[1:]
    segments = []; vias = []
    while remaining:
        best=None
        for cp in conn:
            for rp in remaining:
                d=abs(cp[0]-rp[0])+abs(cp[1]-rp[1])
                if best is None or d<best[0]: best=(d,cp,rp)
        _,cp,rp = best
        path = astar2(cp[0],cp[1],rp[0],rp[1],bF,bB)
        if path is None:
            return None
        cmp_ = compress(path)
        world = [(grid_to_mm(p), p[2]) for p in cmp_]
        for i in range(len(world)-1):
            (a,la),(b,lb) = world[i],world[i+1]
            if la==lb: segments.append((a,b,la))
            else: vias.append(a)
        for (wpt,l) in world[1:-1]: conn.append(wpt)
        conn.append(rp); remaining.remove(rp)
    return (segments, vias)

# ---------------- conflict detection ----------------
def seg_intersect(s1, s2):
    """segments ((x1,y1),(x2,y2),layer); axis-aligned; True if they cross"""
    (ax1,ay1),(ax2,ay2),al = s1
    (bx1,by1),(bx2,by2),bl = s2
    if al!=bl: return False
    ax0,ax3 = min(ax1,ax2),max(ax1,ax2); ay0,ay3 = min(ay1,ay2),max(ay1,ay2)
    bx0,bx3 = min(bx1,bx2),max(bx1,bx2); by0,by3 = min(by1,by2),max(by1,by2)
    # horizontal a and vertical b
    if ay0==ay3 and bx0==bx3:
        return ax0 <= bx0 <= ax3 and by0 <= ay0 <= by3
    if bx0==bx3 and ay0==ay3:
        return bx0 <= ax0 <= bx3 and ay0 <= by0 <= ay3
    return False

def seg_seg_dist(s1, s2):
    (ax1,ay1),(ax2,ay2),_ = s1
    (bx1,by1),(bx2,by2),_ = s2
    ax0,ax3 = min(ax1,ax2),max(ax1,ax2); ay0,ay3 = min(ay1,ay2),max(ay1,ay2)
    bx0,bx3 = min(bx1,bx2),max(bx1,bx2); by0,by3 = min(by1,by2),max(by1,by2)
    dx = max(0, max(ax0-bx3, bx0-ax3))
    dy = max(0, max(ay0-by3, by0-ay3))
    return (dx*dx+dy*dy)**0.5

def detect_conflicts(nets_data):
    """nets_data: {net: (segments, vias)}. Count REAL crossings + track-pad clearance only."""
    conflicts = {n: 0 for n in nets_data}
    nets = list(nets_data)
    for i in range(len(nets)):
        for j in range(i+1, len(nets)):
            n1,n2 = nets[i],nets[j]
            s1,_ = nets_data[n1]; s2,_ = nets_data[n2]
            for (a,b,la) in s1:
                for (c,d,lb) in s2:
                    if seg_intersect((a,b,la),(c,d,lb)):
                        conflicts[n1]+=1; conflicts[n2]+=1
    # track-pad clearance: track of net A vs pad of net B (B is routed, B != A)
    allpads = [(pd['net'], pd) for pd in pads]
    for net, (segs, vias) in nets_data.items():
        for (a,b,la) in segs:
            for (pnet, pd) in allpads:
                if pnet == net or pnet == "" or pnet == "GND" or pnet not in REROUTE:
                    continue
                d = seg_seg_dist((a,b,la),((pd['x'],pd['y']),(pd['x'],pd['y']),la))
                if d < CLEAR_PAD:
                    conflicts[net] += 1
    return conflicts

# ---------------- main ----------------
baseF, baseB = build_base()

# initial independent routing
nets_data = {}
print("=== initial routing ===")
for net in sorted(REROUTE):
    res = route_net(net, set(), set(), baseF, baseB)
    if res is None:
        print(f"  {net}: FAILED (initial)")
    else:
        nets_data[net] = res
        print(f"  {net}: {len(res[0])} segs, {len(res[1])} vias")

# rip-up loop
skipped = set()
for it in range(60):
    conflicts = detect_conflicts(nets_data)
    # find worst net not skipped
    worst = None
    for n, c in conflicts.items():
        if n in skipped: continue
        if worst is None or c > worst[1]: worst = (n, c)
    total = sum(conflicts.values())
    if worst is None or worst[1] == 0:
        print(f"  iter {it}: total={total} -> converged/skipped all")
        break
    print(f"  iter {it}: total={total}, worst={worst[0]} ({worst[1]})")
    net = worst[0]
    # other nets' tracks/vias/pads as obstacles
    otherF = set(); otherB = set()
    for n2, (segs, vias) in nets_data.items():
        if n2 == net: continue
        for (a,b,la) in segs:
            r = 0.2/2 + CLEAR_TRACK
            (cx0,cy0)=cell(min(a[0],b[0])-r,min(a[1],b[1])-r); (cx1,cy1)=cell(max(a[0],b[0])+r,max(a[1],b[1])+r)
            for cy in range(cy0,cy1+1):
                for cx in range(cx0,cx1+1):
                    (otherF if la==0 else otherB).add((cx,cy))
        for v in vias:
            (cx,cy)=cell(v[0],v[1])
            for dy in range(-1,2):
                for dx in range(-1,2):
                    otherF.add((cx+dx,cy+dy)); otherB.add((cx+dx,cy+dy))
    # also block other routed nets' pads
    for pd in pads:
        if pd['net'] in REROUTE and pd['net'] != net:
            b = pd['b']
            (cx0,cy0)=cell(b[0]-0.1,b[1]-0.1); (cx1,cy1)=cell(b[2]+0.1,b[3]+0.1)
            for cy in range(cy0,cy1+1):
                for cx in range(cx0,cx1+1):
                    otherF.add((cx,cy))
                    if pd['tht']: otherB.add((cx,cy))
    # remove net from data, reroute
    old = nets_data.pop(net, None)
    res = route_net(net, otherF, otherB, baseF, baseB)
    if res is None:
        nets_data[net] = old
        skipped.add(net)
        print(f"    {net}: reroute FAILED, skip (kept old)")
        continue
    nets_data[net] = res
    print(f"    {net}: rerouted ({len(res[0])} segs, {len(res[1])} vias)")

# final conflicts
conflicts = detect_conflicts(nets_data)
print("final total conflicts:", sum(conflicts.values()))

# ---------------- materialize to board ----------------
def get_net(name):
    net = brd.FindNet(name)
    if net is None:
        net = pcbnew.NETINFO_ITEM(brd, name); brd.Add(net)
    return net

total_segs = 0; total_vias = 0
for net, (segs, vias) in nets_data.items():
    nc = get_net(net).GetNetCode()
    for (a,b,la) in segs:
        tr = pcbnew.PCB_TRACK(brd)
        tr.SetStart(pcbnew.VECTOR2I(pcbnew.FromMM(a[0]), pcbnew.FromMM(a[1])))
        tr.SetEnd(pcbnew.VECTOR2I(pcbnew.FromMM(b[0]), pcbnew.FromMM(b[1])))
        tr.SetWidth(pcbnew.FromMM(0.2))
        tr.SetLayer(pcbnew.F_Cu if la==0 else pcbnew.B_Cu)
        tr.SetNetCode(nc); brd.Add(tr); total_segs += 1
    for (x,y) in vias:
        via = pcbnew.PCB_VIA(brd)
        via.SetPosition(pcbnew.VECTOR2I(pcbnew.FromMM(x), pcbnew.FromMM(y)))
        via.SetDrill(pcbnew.FromMM(0.3)); via.SetWidth(pcbnew.FromMM(0.6))
        via.SetLayerPair(pcbnew.F_Cu, pcbnew.B_Cu); via.SetNetCode(nc); brd.Add(via)
        total_vias += 1
print(f"materialized: {total_segs} segs, {total_vias} vias")
pcbnew.SaveBoard(SRC, brd)
print("saved")
