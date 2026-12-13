#[derive(Clone, Copy)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Copy)]
pub struct Segment {
    pub a: Point,
    pub b: Point,
}

#[inline]
pub fn dist(a: Point, b: Point) -> f64 {
    let dx = a.x - b.x;
    let dy = a.y - b.y;
    (dx * dx + dy * dy).sqrt()
}

#[inline]
pub fn dist2(a: Point, b: Point) -> f64 {
    let dx = a.x - b.x;
    let dy = a.y - b.y;
    dx * dx + dy * dy
}

#[inline]
pub fn point_segment_dist2(p: Point, segment: Segment) -> f64 {
    let dx = segment.b.x - segment.a.x;
    let dy = segment.b.y - segment.a.y;
    let len2 = dx * dx + dy * dy;
    let mut t = 0.0;
    if len2 > 0.0 {
        t = ((p.x - segment.a.x) * dx + (p.y - segment.a.y) * dy) / len2;
        if t < 0.0 {
            t = 0.0;
        } else if t > 1.0 {
            t = 1.0;
        }
    }
    let qx = p.x - (segment.a.x + dx * t);
    let qy = p.y - (segment.a.y + dy * t);
    qx * qx + qy * qy
}

#[inline]
pub fn point_segment_dist(p: Point, segment: Segment) -> f64 {
    point_segment_dist2(p, segment).sqrt()
}

#[inline]
fn orient(a: Point, b: Point, c: Point) -> f64 {
    (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
}

fn on_segment(a: Point, b: Point, p: Point) -> bool {
    p.x >= a.x.min(b.x) - 1e-9
        && p.x <= a.x.max(b.x) + 1e-9
        && p.y >= a.y.min(b.y) - 1e-9
        && p.y <= a.y.max(b.y) + 1e-9
}

pub fn segments_intersect(s: Segment, t: Segment) -> bool {
    let d1 = orient(t.a, t.b, s.a);
    let d2 = orient(t.a, t.b, s.b);
    let d3 = orient(s.a, s.b, t.a);
    let d4 = orient(s.a, s.b, t.b);

    if ((d1 > 0.0 && d2 < 0.0) || (d1 < 0.0 && d2 > 0.0))
        && ((d3 > 0.0 && d4 < 0.0) || (d3 < 0.0 && d4 > 0.0))
    {
        return true;
    }
    if d1 == 0.0 && on_segment(t.a, t.b, s.a) {
        return true;
    }
    if d2 == 0.0 && on_segment(t.a, t.b, s.b) {
        return true;
    }
    if d3 == 0.0 && on_segment(s.a, s.b, t.a) {
        return true;
    }
    if d4 == 0.0 && on_segment(s.a, s.b, t.b) {
        return true;
    }
    false
}

pub fn segment_segment_dist(s: Segment, t: Segment) -> f64 {
    if segments_intersect(s, t) {
        return 0.0;
    }
    let mut best = point_segment_dist(s.a, t);
    let d = point_segment_dist(s.b, t);
    if d < best {
        best = d;
    }
    let d = point_segment_dist(t.a, s);
    if d < best {
        best = d;
    }
    let d = point_segment_dist(t.b, s);
    if d < best {
        best = d;
    }
    best
}

pub fn inside_board(b: &[f64; 4], p: Point, margin: f64) -> bool {
    p.x >= b[0] - margin && p.x <= b[2] + margin && p.y >= b[1] - margin && p.y <= b[3] + margin
}

pub fn fmt_num(value: f64) -> String {
    if !value.is_finite() {
        return String::from("NaN");
    }
    let rounded = (value * 1000.0).round() / 1000.0;
    if (rounded - rounded.round()).abs() < 1e-9 {
        format!("{}", rounded as i64)
    } else {
        let mut s = format!("{:.3}", rounded);
        while s.ends_with('0') {
            s.pop();
        }
        if s.ends_with('.') {
            s.pop();
        }
        s
    }
}
