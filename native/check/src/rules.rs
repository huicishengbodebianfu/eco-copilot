use crate::geom::{dist, dist2, inside_board, point_segment_dist, segment_segment_dist, Segment};
use crate::model::{
    Board, Finding, Params, Unmeasured, SEV_ERROR, SEV_INFO, SEV_WARN,
};

struct Dsu {
    parent: Vec<usize>,
    rank: Vec<u8>,
}

impl Dsu {
    fn new(n: usize) -> Self {
        Self {
            parent: (0..n).collect(),
            rank: vec![0; n],
        }
    }

    fn find(&mut self, x: usize) -> usize {
        let mut root = x;
        while self.parent[root] != root {
            root = self.parent[root];
        }
        let mut cur = x;
        while self.parent[cur] != root {
            let next = self.parent[cur];
            self.parent[cur] = root;
            cur = next;
        }
        root
    }

    fn union(&mut self, a: usize, b: usize) {
        let (ra, rb) = (self.find(a), self.find(b));
        if ra == rb {
            return;
        }
        if self.rank[ra] < self.rank[rb] {
            self.parent[ra] = rb;
        } else if self.rank[ra] > self.rank[rb] {
            self.parent[rb] = ra;
        } else {
            self.parent[rb] = ra;
            self.rank[ra] += 1;
        }
    }
}

fn seg_of(track: &crate::model::Track) -> Segment {
    Segment {
        a: track.a,
        b: track.b,
    }
}

fn bbox(segment: Segment, pad: f64) -> [f64; 4] {
    [
        segment.a.x.min(segment.b.x) - pad,
        segment.a.y.min(segment.b.y) - pad,
        segment.a.x.max(segment.b.x) + pad,
        segment.a.y.max(segment.b.y) + pad,
    ]
}

fn boxes_overlap(a: &[f64; 4], b: &[f64; 4]) -> bool {
    a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3]
}

pub fn check_pin_coincidence(board: &Board, params: &Params, out: &mut Vec<Finding>) {
    let pins = &board.pins;
    for i in 0..pins.len() {
        for j in (i + 1)..pins.len() {
            let a = &pins[i];
            let b = &pins[j];
            if a.designator == b.designator {
                continue;
            }
            let d = dist(a.p, b.p);
            if d > params.short_tolerance {
                continue;
            }
            let same_net = match (&a.net, &b.net) {
                (Some(x), Some(y)) => x == y,
                _ => false,
            };
            let severity = if same_net { SEV_INFO } else { SEV_ERROR };
            out.push(Finding {
                rule: "PIN-001",
                severity,
                dimension: "short",
                title: "引脚末端重合",
                message: format!(
                    "{}.{} 与 {}.{} 端点重合（间距 {} mil），网络 {} / {}",
                    a.designator,
                    a.number,
                    b.designator,
                    b.number,
                    crate::geom::fmt_num(d),
                    a.net.as_deref().unwrap_or("未知"),
                    b.net.as_deref().unwrap_or("未知")
                ),
                location: format!(
                    "({}, {})",
                    crate::geom::fmt_num(a.p.x),
                    crate::geom::fmt_num(a.p.y)
                ),
                fix: "把其中一个引脚/器件挪开，或确认两者本就同网络；DRC 不报这类重合",
            });
        }
    }
}

pub fn check_track_into_pad(board: &Board, params: &Params) -> (Vec<Finding>, Option<Unmeasured>) {
    let mut findings = Vec::new();
    if board.pins.is_empty() {
        return (findings, None);
    }
    if board.pins.iter().all(|p| p.net.is_none()) {
        return (
            findings,
            Some(Unmeasured {
                rule: "PIN-002",
                reason: String::from("未提供网表（--netlist），无法判定走线端点是否落进异网焊盘"),
            }),
        );
    }
    let work = (board.tracks.len() as u64).saturating_mul(board.pins.len() as u64 + 1) * 2;
    if work > params.max_pair_work {
        return (
            findings,
            Some(Unmeasured {
                rule: "PIN-002",
                reason: format!("走线×引脚规模 {} 超过上限 {}，跳过", work, params.max_pair_work),
            }),
        );
    }

    for (index, track) in board.tracks.iter().enumerate() {
        let segment = seg_of(track);
        let reach = params.pad_radius + track.width / 2.0 + 6.0;
        for pin in &board.pins {
            let pin_net = match &pin.net {
                Some(net) => net,
                None => continue,
            };
            if pin_net == &track.net {
                continue;
            }
            let d = point_segment_dist(pin.p, segment);
            if d > reach {
                continue;
            }
            findings.push(Finding {
                rule: "PIN-002",
                severity: SEV_ERROR,
                dimension: "short",
                title: "走线端点落进异网焊盘",
                message: format!(
                    "走线#{}（网络 {}）与焊盘 {}.{}（网络 {}）距离 {} mil ≤ 焊盘半径 {} + 线宽/2 + 6",
                    index,
                    track.net,
                    pin.designator,
                    pin.number,
                    pin_net,
                    crate::geom::fmt_num(d),
                    crate::geom::fmt_num(params.pad_radius)
                ),
                location: format!(
                    "({}, {})",
                    crate::geom::fmt_num(pin.p.x),
                    crate::geom::fmt_num(pin.p.y)
                ),
                fix: "缩短/改走该段走线，或确认两网络是否本就该相连",
            });
            if findings.len() >= 200 {
                return (findings, None);
            }
        }
    }
    (findings, None)
}

pub fn check_connectivity(board: &Board, params: &Params) -> (Vec<Finding>, Option<Unmeasured>) {
    let mut findings = Vec::new();
    if board.pins.is_empty() {
        return (findings, None);
    }
    let pads: Vec<usize> = board
        .pins
        .iter()
        .enumerate()
        .filter(|(_, p)| p.net.is_some())
        .map(|(i, _)| i)
        .collect();
    if pads.is_empty() {
        return (
            findings,
            Some(Unmeasured {
                rule: "NET-001",
                reason: String::from("引脚没有网络信息（未提供 --netlist），连通性无法判定"),
            }),
        );
    }
    if board.tracks.is_empty() {
        return (
            findings,
            Some(Unmeasured {
                rule: "NET-001",
                reason: String::from("工程没有 PCB 走线（未布线板），连通性无从判定"),
            }),
        );
    }
    let work = (board.tracks.len() as u64).saturating_mul(board.tracks.len() as u64 + 1) / 2;
    if work > params.max_pair_work {
        return (
            findings,
            Some(Unmeasured {
                rule: "NET-001",
                reason: format!("走线段数 {} 的两两比对超过上限，跳过", board.tracks.len()),
            }),
        );
    }

    let pin_count = board.pins.len();
    let track_count = board.tracks.len();
    let via_count = board.vias.len();
    let mut dsu = Dsu::new(pin_count + track_count + via_count);
    let track_base = pin_count;
    let via_base = pin_count + track_count;

    let mut boxes: Vec<[f64; 4]> = Vec::with_capacity(track_count);
    for track in &board.tracks {
        let half = track.width / 2.0;
        boxes.push(bbox(seg_of(track), half));
    }

    for i in 0..track_count {
        for j in (i + 1)..track_count {
            if board.tracks[i].net != board.tracks[j].net {
                continue;
            }
            if !boxes_overlap(&boxes[i], &boxes[j]) {
                continue;
            }
            let touch = (board.tracks[i].width + board.tracks[j].width) / 2.0 + 1e-9;
            if segment_segment_dist(seg_of(&board.tracks[i]), seg_of(&board.tracks[j])) <= touch {
                dsu.union(track_base + i, track_base + j);
            }
        }
    }

    for (pi, pin) in board.pins.iter().enumerate() {
        let net = match &pin.net {
            Some(net) => net,
            None => continue,
        };
        for (ti, track) in board.tracks.iter().enumerate() {
            if &track.net != net {
                continue;
            }
            if point_segment_dist(pin.p, seg_of(track)) <= track.width / 2.0 + params.pad_radius {
                dsu.union(pi, track_base + ti);
            }
        }
        for (vi, via) in board.vias.iter().enumerate() {
            if &via.net != net {
                continue;
            }
            if dist(pin.p, via.p) <= params.pad_radius + via.diameter / 2.0 {
                dsu.union(pi, via_base + vi);
            }
        }
    }

    for (vi, via) in board.vias.iter().enumerate() {
        for (ti, track) in board.tracks.iter().enumerate() {
            if track.net != via.net {
                continue;
            }
            if point_segment_dist(via.p, seg_of(track)) <= track.width / 2.0 + via.diameter / 2.0 {
                dsu.union(via_base + vi, track_base + ti);
            }
        }
    }

    let mut nets: Vec<(String, Vec<usize>)> = Vec::new();
    for pi in pads {
        let net = board.pins[pi].net.clone().unwrap_or_default();
        match nets.iter_mut().find(|(name, _)| name == &net) {
            Some((_, list)) => list.push(pi),
            None => nets.push((net, vec![pi])),
        }
    }

    for (net, members) in nets {
        if members.len() < 2 {
            continue;
        }
        let mut roots: Vec<(usize, usize)> = Vec::new();
        for pi in &members {
            let root = dsu.find(*pi);
            match roots.iter_mut().find(|(r, _)| *r == root) {
                Some((_, count)) => *count += 1,
                None => roots.push((root, 1)),
            }
        }
        if roots.len() <= 1 {
            continue;
        }
        roots.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        let floating: usize = roots.iter().skip(1).map(|(_, count)| *count).sum();
        let example = members
            .iter()
            .find(|pi| dsu.find(**pi) == roots[1].0)
            .map(|pi| {
                format!(
                    "{}.{}@({},{})",
                    board.pins[*pi].designator,
                    board.pins[*pi].number,
                    crate::geom::fmt_num(board.pins[*pi].p.x),
                    crate::geom::fmt_num(board.pins[*pi].p.y)
                )
            })
            .unwrap_or_default();
        findings.push(Finding {
            rule: "NET-001",
            severity: SEV_ERROR,
            dimension: "connectivity",
            title: "同网络焊盘未连通",
            message: format!(
                "网络 {} 的 {} 个焊盘分成 {} 个连通块，悬空 {} 个（例：{}）",
                net,
                members.len(),
                roots.len(),
                floating,
                example
            ),
            location: format!("网络 {}", net),
            fix: "补走线/过孔把悬空焊盘接上，或确认该网络是否被有意留空",
        });
        if findings.len() >= 100 {
            break;
        }
    }

    (findings, None)
}

pub fn check_trace_width(board: &Board, params: &Params, out: &mut Vec<Finding>) {
    for (index, track) in board.tracks.iter().enumerate() {
        let width = track.width;
        if !width.is_finite() || width <= 0.0 {
            out.push(Finding {
                rule: "DFM-001",
                severity: SEV_ERROR,
                dimension: "dfm",
                title: "走线宽度非法",
                message: format!("走线#{} 宽度为 {}", index, crate::geom::fmt_num(width)),
                location: format!("走线#{}", index),
                fix: "把线宽设为实际工艺可制造的数值",
            });
            continue;
        }
        if width < params.min_trace_mil {
            out.push(Finding {
                rule: "DFM-001",
                severity: SEV_ERROR,
                dimension: "dfm",
                title: "线宽低于工艺下限",
                message: format!(
                    "走线#{}（网络 {}）线宽 {} mil < 下限 {} mil",
                    index,
                    track.net,
                    crate::geom::fmt_num(width),
                    crate::geom::fmt_num(params.min_trace_mil)
                ),
                location: format!("走线#{}", index),
                fix: "加宽到 ≥ 6 mil（嘉立创常规工艺建议值）",
            });
        } else if width < params.advise_trace_mil {
            out.push(Finding {
                rule: "DFM-001",
                severity: SEV_WARN,
                dimension: "dfm",
                title: "线宽低于建议值",
                message: format!(
                    "走线#{}（网络 {}）线宽 {} mil < 建议 {} mil",
                    index,
                    track.net,
                    crate::geom::fmt_num(width),
                    crate::geom::fmt_num(params.advise_trace_mil)
                ),
                location: format!("走线#{}", index),
                fix: "空间允许时加宽到 6 mil 以上",
            });
        }
    }
}

pub fn check_board_bounds(board: &Board, params: &Params) -> (Vec<Finding>, Option<Unmeasured>) {
    let mut findings = Vec::new();
    let outline = match board.outline {
        Some(o) => o,
        None => {
            return (
                findings,
                Some(Unmeasured {
                    rule: "GEOM-001",
                    reason: String::from("没有板框信息，越界检查无法执行"),
                }),
            )
        }
    };
    for (index, track) in board.tracks.iter().enumerate() {
        let outside_a = !inside_board(&outline, track.a, params.board_margin);
        let outside_b = !inside_board(&outline, track.b, params.board_margin);
        if outside_a || outside_b {
            findings.push(Finding {
                rule: "GEOM-001",
                severity: SEV_WARN,
                dimension: "geometry",
                title: "走线端点越出板框",
                message: format!(
                    "走线#{}（网络 {}）端点 {}({},{}){}({},{}) 超出板框 [{},{}]-[{},{}]",
                    index,
                    track.net,
                    if outside_a { "A" } else { "" },
                    crate::geom::fmt_num(track.a.x),
                    crate::geom::fmt_num(track.a.y),
                    if outside_b { "B" } else { "" },
                    crate::geom::fmt_num(track.b.x),
                    crate::geom::fmt_num(track.b.y),
                    crate::geom::fmt_num(outline[0]),
                    crate::geom::fmt_num(outline[1]),
                    crate::geom::fmt_num(outline[2]),
                    crate::geom::fmt_num(outline[3])
                ),
                location: format!("走线#{}", index),
                fix: "把端点收回板框内，或确认板框是否需要扩大",
            });
            if findings.len() >= 100 {
                break;
            }
        }
    }
    (findings, None)
}

pub fn check_duplicate_pads(board: &Board, out: &mut Vec<Finding>) {
    for i in 0..board.pins.len() {
        for j in (i + 1)..board.pins.len() {
            let a = &board.pins[i];
            let b = &board.pins[j];
            if dist2(a.p, b.p) > 1e-12 {
                continue;
            }
            if a.designator == b.designator && a.number == b.number {
                continue;
            }
            if a.designator == b.designator {
                out.push(Finding {
                    rule: "PIN-003",
                    severity: SEV_WARN,
                    dimension: "short",
                    title: "同器件不同引脚坐标重合",
                    message: format!(
                        "{}.{} 与 {}.{} 坐标完全相同 ({}, {})",
                        a.designator,
                        a.number,
                        b.designator,
                        b.number,
                        crate::geom::fmt_num(a.p.x),
                        crate::geom::fmt_num(a.p.y)
                    ),
                    location: format!("({}, {})", crate::geom::fmt_num(a.p.x), crate::geom::fmt_num(a.p.y)),
                    fix: "检查封装引脚定义；同器件引脚重合通常是封装问题",
                });
            }
        }
    }
}

pub fn analyze(board: &Board, params: &Params) -> crate::model::Report {
    let mut findings: Vec<Finding> = Vec::new();
    let mut unmeasured: Vec<Unmeasured> = Vec::new();

    check_pin_coincidence(board, params, &mut findings);
    check_duplicate_pads(board, &mut findings);

    let (pinshort, u1) = check_track_into_pad(board, params);
    findings.extend(pinshort);
    if let Some(u) = u1 {
        unmeasured.push(u);
    }

    let (connectivity, u2) = check_connectivity(board, params);
    findings.extend(connectivity);
    if let Some(u) = u2 {
        unmeasured.push(u);
    }

    check_trace_width(board, params, &mut findings);

    let (bounds, u3) = check_board_bounds(board, params);
    findings.extend(bounds);
    if let Some(u) = u3 {
        unmeasured.push(u);
    }

    crate::model::Report::build(findings, unmeasured, params)
}

