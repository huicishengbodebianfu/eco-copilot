pub const SQRT1_2: f64 = 0.707_106_781_186_547_6;

#[inline]
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b {
        a
    } else {
        b
    }
}

#[inline]
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b {
        a
    } else {
        b
    }
}

pub struct Grid {
    pub min_x: f64,
    pub min_y: f64,
    pub max_x: f64,
    pub max_y: f64,
    pub step: f64,
    pub nx: usize,
    pub ny: usize,
    pub obstacles: Vec<u8>,
}

impl Grid {
    pub fn new(
        min_x: f64,
        min_y: f64,
        max_x: f64,
        max_y: f64,
        step: f64,
        nx: usize,
        ny: usize,
    ) -> Self {
        Self {
            min_x,
            min_y,
            max_x,
            max_y,
            step,
            nx,
            ny,
            obstacles: vec![0u8; nx * ny],
        }
    }

    #[inline]
    fn raw_cell_x(&self, x: f64) -> f64 {
        ((x - self.min_x) / self.step).floor()
    }

    #[inline]
    fn raw_cell_y(&self, y: f64) -> f64 {
        ((y - self.min_y) / self.step).floor()
    }

    #[inline]
    fn clamp_cell(raw: f64, n: usize) -> f64 {
        let hi = (n - 1) as f64;
        if raw < 0.0 {
            0.0
        } else if raw > hi {
            hi
        } else {
            raw
        }
    }

    #[inline]
    fn mark(&mut self, cx: usize, cy: usize) {
        if cx < self.nx && cy < self.ny {
            self.obstacles[cy * self.nx + cx] = 1;
        }
    }

    fn cell_range_x(&self, lo: f64, hi: f64) -> Option<(usize, usize)> {
        let start = Self::clamp_cell(self.raw_cell_x(lo), self.nx);
        let end = Self::clamp_cell(self.raw_cell_x(hi), self.nx);
        if !(start <= end) {
            return None;
        }
        Some((start as usize, end as usize))
    }

    fn cell_range_y(&self, lo: f64, hi: f64) -> Option<(usize, usize)> {
        let start = Self::clamp_cell(self.raw_cell_y(lo), self.ny);
        let end = Self::clamp_cell(self.raw_cell_y(hi), self.ny);
        if !(start <= end) {
            return None;
        }
        Some((start as usize, end as usize))
    }

    pub fn block_segment(&mut self, x1: f64, y1: f64, x2: f64, y2: f64, half_width: f64) {
        let radius = js_max(0.0, half_width) + self.step;
        let r2 = radius * radius;

        let lo_x = js_min(x1, x2) - radius;
        let hi_x = js_max(x1, x2) + radius;
        let lo_y = js_min(y1, y2) - radius;
        let hi_y = js_max(y1, y2) + radius;

        if hi_x < self.min_x || lo_x > self.max_x || hi_y < self.min_y || lo_y > self.max_y {
            return;
        }

        let (xs, xe) = match self.cell_range_x(lo_x, hi_x) {
            Some(range) => range,
            None => return,
        };
        let (ys, ye) = match self.cell_range_y(lo_y, hi_y) {
            Some(range) => range,
            None => return,
        };

        let half_diag = self.step * SQRT1_2;
        let inner = js_max(0.0, radius - half_diag);
        let inner2 = inner * inner;
        let outer = radius + half_diag;
        let outer2 = outer * outer;

        let dx = x2 - x1;
        let dy = y2 - y1;
        let len2 = dx * dx + dy * dy;

        for cy in ys..=ye {
            let cell_top = self.min_y + (cy as f64) * self.step;
            let cell_bottom = cell_top + self.step;
            let wy = cell_top + self.step / 2.0;

            for cx in xs..=xe {
                let cell_left = self.min_x + (cx as f64) * self.step;
                let cell_right = cell_left + self.step;
                let wx = cell_left + self.step / 2.0;

                let center2 = point_segment_dist2(wx, wy, x1, y1, dx, dy, len2);
                if center2 <= inner2 {
                    self.mark(cx, cy);
                    continue;
                }
                if center2 > outer2 {
                    continue;
                }
                if segment_rect_dist2(x1, y1, x2, y2, cell_left, cell_top, cell_right, cell_bottom)
                    <= r2
                {
                    self.mark(cx, cy);
                }
            }
        }
    }

    pub fn block_circle(&mut self, x: f64, y: f64, r: f64) {
        let radius = js_max(0.0, r);

        if x + radius < self.min_x
            || x - radius > self.max_x
            || y + radius < self.min_y
            || y - radius > self.max_y
        {
            return;
        }

        let (xs, xe) = match self.cell_range_x(x - radius, x + radius) {
            Some(range) => range,
            None => return,
        };
        let (ys, ye) = match self.cell_range_y(y - radius, y + radius) {
            Some(range) => range,
            None => return,
        };

        let r2 = radius * radius;

        for cy in ys..=ye {
            let cell_top = self.min_y + (cy as f64) * self.step;
            let cell_bottom = cell_top + self.step;
            let nearest_y = clamp(y, cell_top, cell_bottom);
            let dy = nearest_y - y;

            for cx in xs..=xe {
                let cell_left = self.min_x + (cx as f64) * self.step;
                let cell_right = cell_left + self.step;
                let nearest_x = clamp(x, cell_left, cell_right);
                let dx = nearest_x - x;
                if dx * dx + dy * dy <= r2 {
                    self.mark(cx, cy);
                }
            }
        }
    }

    #[inline]
    pub fn is_blocked(&self, x: f64, y: f64) -> bool {
        if !x.is_finite() || !y.is_finite() {
            return true;
        }
        if x < self.min_x || x > self.max_x || y < self.min_y || y > self.max_y {
            return true;
        }
        let cx = Self::clamp_cell(self.raw_cell_x(x), self.nx);
        let cy = Self::clamp_cell(self.raw_cell_y(y), self.ny);
        let cx = (cx as usize).min(self.nx - 1);
        let cy = (cy as usize).min(self.ny - 1);
        self.obstacles[cy * self.nx + cx] == 1
    }

    #[inline]
    pub fn cell_of(&self, x: f64, y: f64) -> (usize, usize) {
        let cx = Self::clamp_cell(self.raw_cell_x(x), self.nx) as usize;
        let cy = Self::clamp_cell(self.raw_cell_y(y), self.ny) as usize;
        (cx.min(self.nx - 1), cy.min(self.ny - 1))
    }

    #[inline]
    pub fn to_world(&self, cx: usize, cy: usize) -> (f64, f64) {
        (
            self.min_x + (cx as f64 + 0.5) * self.step,
            self.min_y + (cy as f64 + 0.5) * self.step,
        )
    }
}

#[inline]
fn clamp(value: f64, low: f64, high: f64) -> f64 {
    if value < low {
        low
    } else if value > high {
        high
    } else {
        value
    }
}

#[inline]
fn point_segment_dist2(px: f64, py: f64, ax: f64, ay: f64, dx: f64, dy: f64, len2: f64) -> f64 {
    let mut t = 0.0;
    if len2 > 0.0 {
        t = ((px - ax) * dx + (py - ay) * dy) / len2;
        if t < 0.0 {
            t = 0.0;
        } else if t > 1.0 {
            t = 1.0;
        }
    }
    let qx = px - (ax + dx * t);
    let qy = py - (ay + dy * t);
    qx * qx + qy * qy
}

#[inline]
fn point_rect_dist2(px: f64, py: f64, left: f64, top: f64, right: f64, bottom: f64) -> f64 {
    let nx = clamp(px, left, right);
    let ny = clamp(py, top, bottom);
    let qx = nx - px;
    let qy = ny - py;
    qx * qx + qy * qy
}

#[inline]
fn segment_hits_rect(
    ax: f64,
    ay: f64,
    dx: f64,
    dy: f64,
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
) -> bool {
    let mut t0 = 0.0;
    let mut t1 = 1.0;

    if dx == 0.0 {
        if ax < left || ax > right {
            return false;
        }
    } else {
        let mut a = (left - ax) / dx;
        let mut b = (right - ax) / dx;
        if a > b {
            core::mem::swap(&mut a, &mut b);
        }
        if a > t0 {
            t0 = a;
        }
        if b < t1 {
            t1 = b;
        }
        if t0 > t1 {
            return false;
        }
    }

    if dy == 0.0 {
        if ay < top || ay > bottom {
            return false;
        }
    } else {
        let mut a = (top - ay) / dy;
        let mut b = (bottom - ay) / dy;
        if a > b {
            core::mem::swap(&mut a, &mut b);
        }
        if a > t0 {
            t0 = a;
        }
        if b < t1 {
            t1 = b;
        }
        if t0 > t1 {
            return false;
        }
    }

    true
}

#[inline]
fn segment_rect_dist2(
    ax: f64,
    ay: f64,
    bx: f64,
    by: f64,
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
) -> f64 {
    let dx = bx - ax;
    let dy = by - ay;
    let len2 = dx * dx + dy * dy;

    if segment_hits_rect(ax, ay, dx, dy, left, top, right, bottom) {
        return 0.0;
    }

    let mut best = point_segment_dist2(left, top, ax, ay, dx, dy, len2);
    let d = point_segment_dist2(right, top, ax, ay, dx, dy, len2);
    if d < best {
        best = d;
    }
    let d = point_segment_dist2(left, bottom, ax, ay, dx, dy, len2);
    if d < best {
        best = d;
    }
    let d = point_segment_dist2(right, bottom, ax, ay, dx, dy, len2);
    if d < best {
        best = d;
    }

    let d = point_rect_dist2(ax, ay, left, top, right, bottom);
    if d < best {
        best = d;
    }
    let d = point_rect_dist2(bx, by, left, top, right, bottom);
    if d < best {
        best = d;
    }

    best
}
