mod astar;
mod grid;
mod proto;

use core::cell::UnsafeCell;

use astar::{predict_one_net, Scratch};
use grid::Grid;
use proto::{Reader, Writer};

const ABI_VERSION: u32 = 1;

const MAGIC_PREDICT_REQ: u32 = u32::from_le_bytes(*b"ECP1");
const MAGIC_PREDICT_RES: u32 = u32::from_le_bytes(*b"ECP2");
const MAGIC_BUILD_REQ: u32 = u32::from_le_bytes(*b"ECB1");
const MAGIC_BUILD_RES: u32 = u32::from_le_bytes(*b"ECB2");

const ERR_BAD_MAGIC: i32 = 1;
const ERR_TRUNCATED: i32 = 2;
const ERR_SIZE: i32 = 3;
const ERR_RANGE: i32 = 4;

const MAX_CELLS: usize = 4_000_000;
const MAX_NETS: u32 = 65_536;
const MAX_PADS_PER_NET: u32 = 65_536;
const MAX_TRACKS: u32 = 1_000_000;
const MAX_POINTS: u32 = 1_000_000;
const MAX_BUILD_WORK: u64 = 2_000_000_000;

struct Global<T>(UnsafeCell<T>);

unsafe impl<T> Sync for Global<T> {}

static OUT: Global<Vec<u8>> = Global(UnsafeCell::new(Vec::new()));
static SCRATCH: Global<Option<Scratch>> = Global(UnsafeCell::new(None));

#[inline]
fn out_store(bytes: Vec<u8>) {
    unsafe {
        *OUT.0.get() = bytes;
    }
}

#[inline]
fn out_ptr() -> *const u8 {
    unsafe { (*OUT.0.get()).as_ptr() }
}

#[inline]
fn out_len() -> usize {
    unsafe { (*OUT.0.get()).len() }
}

#[inline]
fn scratch() -> &'static mut Scratch {
    unsafe {
        let slot = &mut *SCRATCH.0.get();
        if slot.is_none() {
            *slot = Some(Scratch::new());
        }
        slot.as_mut().expect("scratch 刚刚初始化过")
    }
}

#[no_mangle]
pub extern "C" fn eco_abi_version() -> u32 {
    ABI_VERSION
}

#[no_mangle]
pub extern "C" fn eco_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return core::ptr::null_mut();
    }
    let layout = match core::alloc::Layout::from_size_align(len, 8) {
        Ok(layout) => layout,
        Err(_) => return core::ptr::null_mut(),
    };
    unsafe { std::alloc::alloc(layout) }
}

#[no_mangle]
pub unsafe extern "C" fn eco_free(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    if let Ok(layout) = core::alloc::Layout::from_size_align(len, 8) {
        std::alloc::dealloc(ptr, layout);
    }
}

#[no_mangle]
pub extern "C" fn eco_result_ptr() -> *const u8 {
    out_ptr()
}

#[no_mangle]
pub extern "C" fn eco_result_len() -> usize {
    out_len()
}

#[no_mangle]
pub unsafe extern "C" fn eco_predict(ptr: *const u8, len: usize) -> i32 {
    if ptr.is_null() {
        return ERR_TRUNCATED;
    }
    let request = core::slice::from_raw_parts(ptr, len);
    match predict(request) {
        Ok(bytes) => {
            out_store(bytes);
            0
        }
        Err(code) => {
            out_store(Vec::new());
            code
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn eco_build(ptr: *const u8, len: usize) -> i32 {
    if ptr.is_null() {
        return ERR_TRUNCATED;
    }
    let request = core::slice::from_raw_parts(ptr, len);
    match build(request) {
        Ok(bytes) => {
            out_store(bytes);
            0
        }
        Err(code) => {
            out_store(Vec::new());
            code
        }
    }
}

fn read_grid_geometry(r: &mut Reader<'_>) -> Result<(f64, f64, f64, f64, f64, usize, usize), i32> {
    let min_x = r.f64().ok_or(ERR_TRUNCATED)?;
    let min_y = r.f64().ok_or(ERR_TRUNCATED)?;
    let step = r.f64().ok_or(ERR_TRUNCATED)?;
    let max_x = r.f64().ok_or(ERR_TRUNCATED)?;
    let max_y = r.f64().ok_or(ERR_TRUNCATED)?;
    let nx = r.u32().ok_or(ERR_TRUNCATED)? as usize;
    let ny = r.u32().ok_or(ERR_TRUNCATED)? as usize;
    if nx == 0 || ny == 0 || nx > MAX_CELLS || ny > MAX_CELLS {
        return Err(ERR_SIZE);
    }
    if nx > MAX_CELLS / ny {
        return Err(ERR_SIZE);
    }
    Ok((min_x, min_y, step, max_x, max_y, nx, ny))
}

fn predict(request: &[u8]) -> Result<Vec<u8>, i32> {
    let mut r = Reader::new(request);
    if r.u32() != Some(MAGIC_PREDICT_REQ) {
        return Err(ERR_BAD_MAGIC);
    }
    let (min_x, min_y, step, max_x, max_y, nx, ny) = read_grid_geometry(&mut r)?;

    let obstacle_len = r.u32().ok_or(ERR_TRUNCATED)? as usize;
    if obstacle_len != nx * ny {
        return Err(ERR_SIZE);
    }
    let obstacles = r.bytes(obstacle_len).ok_or(ERR_TRUNCATED)?;

    let net_count = r.u32().ok_or(ERR_TRUNCATED)?;
    if net_count > MAX_NETS {
        return Err(ERR_RANGE);
    }

    let grid = Grid {
        min_x,
        min_y,
        max_x,
        max_y,
        step,
        nx,
        ny,
        obstacles: obstacles.to_vec(),
    };

    let scratch = scratch();
    scratch.begin(nx * ny);

    let mut w = Writer::with_capacity(16 + net_count as usize * 32);
    w.u32(MAGIC_PREDICT_RES);
    w.u32(net_count);

    for _ in 0..net_count {
        let pad_count = r.u32().ok_or(ERR_TRUNCATED)?;
        if pad_count > MAX_PADS_PER_NET {
            return Err(ERR_RANGE);
        }
        let mut pads = Vec::with_capacity(pad_count as usize);
        for _ in 0..pad_count {
            let x = r.f64().ok_or(ERR_TRUNCATED)?;
            let y = r.f64().ok_or(ERR_TRUNCATED)?;
            pads.push((x, y));
        }

        let outcome = predict_one_net(&grid, scratch, &pads);
        if outcome.points.len() as u32 > MAX_POINTS {
            return Err(ERR_RANGE);
        }
        w.u8(outcome.status);
        w.u32(outcome.points.len() as u32);
        for point in &outcome.points {
            w.f64(point.0);
            w.f64(point.1);
        }
    }

    Ok(w.into_vec())
}

fn build(request: &[u8]) -> Result<Vec<u8>, i32> {
    let mut r = Reader::new(request);
    if r.u32() != Some(MAGIC_BUILD_REQ) {
        return Err(ERR_BAD_MAGIC);
    }
    let (min_x, min_y, step, max_x, max_y, nx, ny) = read_grid_geometry(&mut r)?;

    let mut grid = Grid::new(min_x, min_y, max_x, max_y, step, nx, ny);

    let track_count = r.u32().ok_or(ERR_TRUNCATED)?;
    if track_count > MAX_TRACKS {
        return Err(ERR_RANGE);
    }
    if (nx * ny) as u64 * track_count as u64 > MAX_BUILD_WORK {
        return Err(ERR_RANGE);
    }
    for _ in 0..track_count {
        let x1 = r.f64().ok_or(ERR_TRUNCATED)?;
        let y1 = r.f64().ok_or(ERR_TRUNCATED)?;
        let x2 = r.f64().ok_or(ERR_TRUNCATED)?;
        let y2 = r.f64().ok_or(ERR_TRUNCATED)?;
        let width = r.f64().ok_or(ERR_TRUNCATED)?;
        grid.block_segment(x1, y1, x2, y2, width / 2.0);
    }

    let via_count = r.u32().ok_or(ERR_TRUNCATED)?;
    if via_count > MAX_TRACKS {
        return Err(ERR_RANGE);
    }
    for _ in 0..via_count {
        let x = r.f64().ok_or(ERR_TRUNCATED)?;
        let y = r.f64().ok_or(ERR_TRUNCATED)?;
        grid.block_circle(x, y, 0.0);
    }

    let pin_count = r.u32().ok_or(ERR_TRUNCATED)?;
    if pin_count > MAX_TRACKS {
        return Err(ERR_RANGE);
    }
    for _ in 0..pin_count {
        let x = r.f64().ok_or(ERR_TRUNCATED)?;
        let y = r.f64().ok_or(ERR_TRUNCATED)?;
        grid.block_circle(x, y, 0.0);
    }

    let mut w = Writer::with_capacity(20 + nx * ny);
    w.u32(MAGIC_BUILD_RES);
    w.u32(nx as u32);
    w.u32(ny as u32);
    w.u32(grid.obstacles.len() as u32);
    w.out.extend_from_slice(&grid.obstacles);
    Ok(w.into_vec())
}
