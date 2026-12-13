use crate::grid::Grid;

pub const SCALE: i32 = 5;
pub const STEP_COST: i32 = SCALE;
pub const TURN_COST: i32 = 3;
pub const G_UNVISITED: i32 = 0x7fff_ffff;

const STATES_PER_CELL: usize = 4;
const DIR_X: [i32; 4] = [1, 0, -1, 0];
const DIR_Y: [i32; 4] = [0, 1, 0, -1];
const HEAP_INITIAL: usize = 512;

#[derive(Clone, Copy)]
struct StateRec {
    g: i32,
    parent: i32,
    gen: u32,
}

pub struct NetOutcome {
    pub status: u8,
    pub points: Vec<(f64, f64)>,
}

pub struct Scratch {
    cell_count: usize,
    states: Vec<StateRec>,
    cur_gen: u32,
    heap_keys: Vec<u64>,
    heap_len: usize,
    free: Vec<u8>,
    free_ready: bool,
}

impl Scratch {
    pub fn new() -> Self {
        Self {
            cell_count: 0,
            states: Vec::new(),
            cur_gen: 0,
            heap_keys: Vec::new(),
            heap_len: 0,
            free: Vec::new(),
            free_ready: false,
        }
    }

    pub fn begin(&mut self, cell_count: usize) {
        self.cell_count = cell_count;
        self.free_ready = false;
        self.heap_len = 0;
    }

    fn ensure_tables(&mut self) {
        let wanted = self.cell_count * STATES_PER_CELL;
        if self.states.len() == wanted && self.free.len() == self.cell_count {
            return;
        }
        self.states = vec![
            StateRec {
                g: G_UNVISITED,
                parent: -1,
                gen: 0,
            };
            wanted
        ];
        self.free = vec![0u8; self.cell_count];
        self.cur_gen = 0;
        if self.heap_keys.is_empty() {
            self.heap_keys = vec![0u64; HEAP_INITIAL];
        }
    }

    fn ensure_free(&mut self, grid: &Grid) {
        if self.free_ready {
            return;
        }
        self.ensure_tables();
        build_free_mask(grid, &mut self.free);
        self.free_ready = true;
    }

    #[inline]
    fn next_gen(&mut self) {
        self.cur_gen = self.cur_gen.wrapping_add(1);
        if self.cur_gen == 0 {
            for record in self.states.iter_mut() {
                record.gen = 0;
            }
            self.cur_gen = 1;
        }
    }

    #[inline]
    unsafe fn get_g(&self, state: usize) -> i32 {
        let record = self.states.get_unchecked(state);
        if record.gen == self.cur_gen {
            record.g
        } else {
            G_UNVISITED
        }
    }

    #[inline]
    unsafe fn set_state(&mut self, state: usize, g: i32, parent: i32) {
        let record = self.states.get_unchecked_mut(state);
        record.gen = self.cur_gen;
        record.g = g;
        record.parent = parent;
    }

    #[inline]
    fn heap_push(&mut self, key: u64) {
        if self.heap_len >= self.heap_keys.len() {
            let capacity = self.heap_keys.len() * 2;
            self.heap_keys.resize(capacity, 0);
        }
        let end = self.heap_len;
        let mut i = end;

        unsafe {
            while i > 0 {
                let parent = (i - 1) >> 1;
                let parent_key = *self.heap_keys.get_unchecked(parent);
                if key >= parent_key {
                    break;
                }
                *self.heap_keys.get_unchecked_mut(i) = parent_key;
                i = parent;
            }
            *self.heap_keys.get_unchecked_mut(i) = key;
        }
        self.heap_len = end + 1;
    }

    #[inline]
    fn heap_pop(&mut self) -> u64 {
        let top = unsafe { *self.heap_keys.get_unchecked(0) };
        let last = self.heap_len - 1;
        if last == 0 {
            self.heap_len = 0;
            return top;
        }

        let last_key = unsafe { *self.heap_keys.get_unchecked(last) };
        let half = last >> 1;
        let mut i = 0usize;

        unsafe {
            while i < half {
                let mut child = i * 2 + 1;
                let right = child + 1;
                if right < last
                    && *self.heap_keys.get_unchecked(right) < *self.heap_keys.get_unchecked(child)
                {
                    child = right;
                }
                let child_key = *self.heap_keys.get_unchecked(child);
                if last_key < child_key {
                    break;
                }
                *self.heap_keys.get_unchecked_mut(i) = child_key;
                i = child;
            }
            *self.heap_keys.get_unchecked_mut(i) = last_key;
        }
        self.heap_len = last;
        top
    }

    fn find_path(
        &mut self,
        grid: &Grid,
        from: (f64, f64),
        to: (f64, f64),
    ) -> Result<Vec<(u32, u32)>, (f64, f64)> {
        let nx = grid.nx;
        let ny = grid.ny;

        let (sx, sy) = grid.cell_of(from.0, from.1);
        let (gx, gy) = grid.cell_of(to.0, to.1);

        if sx == gx && sy == gy {
            return Ok(vec![(sx as u32, sy as u32)]);
        }

        self.ensure_tables();
        self.next_gen();
        self.heap_len = 0;

        let start_idx = sy * nx + sx;
        let goal_idx = gy * nx + gx;
        let saved_start = self.free[start_idx];
        let saved_goal = self.free[goal_idx];
        self.free[start_idx] = 1;
        self.free[goal_idx] = 1;

        let start_cell = sy * nx + sx;
        let start_base = start_cell * STATES_PER_CELL;
        let start_manhattan =
            ((sx as i32 - gx as i32).abs() + (sy as i32 - gy as i32).abs()) as u64;
        let start_key = ((SCALE as u64) * start_manhattan) << 32;
        let start_tie = ((sx * ny + sy) << 2) as u64;

        for dir in 0..STATES_PER_CELL {
            let state = start_base + dir;
            unsafe { self.set_state(state, 0, -1) };
            self.heap_push(start_key | (start_tie + dir as u64));
        }

        let (mut best_cx, mut best_cy) = (sx, sy);
        let (best_dx, best_dy) = (sx as i64 - gx as i64, sy as i64 - gy as i64);
        let mut best_d2 = best_dx * best_dx + best_dy * best_dy;
        let mut goal_state: i32 = -1;

        let free_ptr = self.free.as_ptr();

        while self.heap_len > 0 {
            let key = self.heap_pop();
            let tie = key as u32;
            let dir_from_key = (tie & 3) as usize;
            let packed_xy = (tie >> 2) as usize;
            let cx = packed_xy / ny;
            let cy = packed_xy - cx * ny;
            let state = (cy * nx + cx) * STATES_PER_CELL + dir_from_key;

            let g = unsafe { self.get_g(state) };
            if g < 0 {
                continue;
            }
            let parent = unsafe { self.states.get_unchecked(state).parent };
            unsafe { self.set_state(state, -g - 1, parent) };

            let (cur_dx, cur_dy) = (cx as i64 - gx as i64, cy as i64 - gy as i64);
            let d2 = cur_dx * cur_dx + cur_dy * cur_dy;
            if d2 < best_d2 || (d2 == best_d2 && (cx < best_cx || (cx == best_cx && cy < best_cy)))
            {
                best_d2 = d2;
                best_cx = cx;
                best_cy = cy;
            }

            if cx == gx && cy == gy {
                goal_state = state as i32;
                break;
            }

            let prev_dir = dir_from_key;

            for dir in 0..STATES_PER_CELL {
                let next_cx = cx as i32 + DIR_X[dir];
                let next_cy = cy as i32 + DIR_Y[dir];
                if next_cx < 0 || next_cx >= nx as i32 || next_cy < 0 || next_cy >= ny as i32 {
                    continue;
                }
                let next_cx_u = next_cx as usize;
                let next_cy_u = next_cy as usize;
                let next_index = next_cy_u * nx + next_cx_u;
                if unsafe { *free_ptr.add(next_index) } == 0 {
                    continue;
                }

                let next_state = next_index * STATES_PER_CELL + dir;
                let prev_g = unsafe { self.get_g(next_state) };
                if prev_g < 0 {
                    continue;
                }

                let next_g = g + STEP_COST + if dir == prev_dir { 0 } else { TURN_COST };
                if next_g < prev_g {
                    unsafe { self.set_state(next_state, next_g, state as i32) };
                    let manhattan = (next_cx - gx as i32).abs() + (next_cy - gy as i32).abs();
                    let key = (((next_g + SCALE * manhattan) as u64) << 32)
                        | ((((next_cx_u * ny + next_cy_u) << 2) | dir) as u64);
                    self.heap_push(key);
                }
            }
        }

        self.free[start_idx] = saved_start;
        self.free[goal_idx] = saved_goal;

        if goal_state < 0 {
            let (wx, wy) = grid.to_world(best_cx, best_cy);
            return Err(((to.0 + wx) / 2.0, (to.1 + wy) / 2.0));
        }

        let mut cells: Vec<(u32, u32)> = Vec::new();
        let mut cursor = goal_state;
        while cursor != -1 {
            let cell_index = (cursor as usize) >> 2;
            let cy = cell_index / nx;
            let cx = cell_index - cy * nx;
            cells.push((cx as u32, cy as u32));
            cursor = self.states[cursor as usize].parent;
        }
        cells.reverse();
        Ok(cells)
    }
}

pub fn build_free_mask(grid: &Grid, mask: &mut Vec<u8>) {
    let nx = grid.nx;
    let ny = grid.ny;

    mask.clear();
    mask.resize(nx * ny, 0);

    let mut col_out = vec![0u8; nx];
    let mut col_cell = vec![0usize; nx];
    for cx in 0..nx {
        let wx = grid.min_x + (cx as f64 + 0.5) * grid.step;
        col_out[cx] = if wx.is_finite() && wx >= grid.min_x && wx <= grid.max_x {
            0
        } else {
            1
        };
        let cell = ((wx - grid.min_x) / grid.step).floor();
        let clamped = if cell < 0.0 {
            0.0
        } else if cell > (nx - 1) as f64 {
            (nx - 1) as f64
        } else {
            cell
        };
        col_cell[cx] = clamped as usize;
    }

    let obstacles = &grid.obstacles;
    let mut idx = 0usize;
    for cy in 0..ny {
        let wy = grid.min_y + (cy as f64 + 0.5) * grid.step;
        if !(wy.is_finite() && wy >= grid.min_y && wy <= grid.max_y) {
            idx += nx;
            continue;
        }
        let cell = ((wy - grid.min_y) / grid.step).floor();
        let cell_u = if cell < 0.0 {
            0usize
        } else if cell > (ny - 1) as f64 {
            ny - 1
        } else {
            cell as usize
        };
        let row_base = cell_u * nx;
        for cx in 0..nx {
            if col_out[cx] == 0 {
                mask[idx] = if obstacles[row_base + col_cell[cx]] == 1 {
                    0
                } else {
                    1
                };
            }
            idx += 1;
        }
    }
}

fn append_segment_points(
    points: &mut Vec<(f64, f64)>,
    grid: &Grid,
    from: (f64, f64),
    to: (f64, f64),
    cells: &[(u32, u32)],
) {
    push_unique(points, from.0, from.1);
    if cells.len() > 2 {
        for cell in &cells[1..cells.len() - 1] {
            let (wx, wy) = grid.to_world(cell.0 as usize, cell.1 as usize);
            push_unique(points, wx, wy);
        }
    }
    push_unique(points, to.0, to.1);
}

#[inline]
fn push_unique(points: &mut Vec<(f64, f64)>, x: f64, y: f64) {
    if let Some(last) = points.last() {
        if last.0 == x && last.1 == y {
            return;
        }
    }
    points.push((x, y));
}

pub fn predict_one_net(grid: &Grid, scratch: &mut Scratch, pads: &[(f64, f64)]) -> NetOutcome {
    if pads.len() < 2 {
        return NetOutcome {
            status: 1,
            points: Vec::new(),
        };
    }

    for pad in pads {
        if grid.is_blocked(pad.0, pad.1) {
            return NetOutcome {
                status: 2,
                points: vec![*pad],
            };
        }
    }

    scratch.ensure_free(grid);

    let mut remaining: Vec<usize> = (1..pads.len()).collect();
    let mut points: Vec<(f64, f64)> = Vec::new();
    let mut tip = 0usize;

    while !remaining.is_empty() {
        let mut best_pos = 0usize;
        let mut best_d2 = f64::INFINITY;
        for (index, &candidate) in remaining.iter().enumerate() {
            let dx = pads[candidate].0 - pads[tip].0;
            let dy = pads[candidate].1 - pads[tip].1;
            let d2 = dx * dx + dy * dy;
            if d2 < best_d2 {
                best_d2 = d2;
                best_pos = index;
            }
        }

        let next = remaining[best_pos];
        match scratch.find_path(grid, pads[tip], pads[next]) {
            Ok(cells) => append_segment_points(&mut points, grid, pads[tip], pads[next], &cells),
            Err(blocked_at) => {
                return NetOutcome {
                    status: 3,
                    points: vec![blocked_at],
                };
            }
        }

        tip = next;
        remaining.remove(best_pos);
    }

    NetOutcome { status: 0, points }
}
