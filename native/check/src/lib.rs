mod geom;
mod guard;
mod model;
mod report;
mod rules;

use core::cell::UnsafeCell;

use geom::Point;
use guard::{LedgerEntry, GuardResult};
use model::{Board, Params, Pin, Track, Via};

const ABI_VERSION: u32 = 1;
const MAGIC_REQ: u32 = u32::from_le_bytes(*b"ECK1");
const MAGIC_ANALYZE: u32 = u32::from_le_bytes(*b"EAK1");

const ERR_BAD_MAGIC: i32 = 1;
const ERR_TRUNCATED: i32 = 2;
const ERR_RANGE: i32 = 3;

const MAX_ITEMS: u32 = 200_000;
const MAX_TEXT: u32 = 4096;

struct Global<T>(UnsafeCell<T>);

unsafe impl<T> Sync for Global<T> {}

static OUT: Global<Vec<u8>> = Global(UnsafeCell::new(Vec::new()));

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

struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn u8(&mut self) -> Option<u8> {
        let value = *self.buf.get(self.pos)?;
        self.pos += 1;
        Some(value)
    }

    fn u32(&mut self) -> Option<u32> {
        let bytes = self.buf.get(self.pos..self.pos + 4)?;
        self.pos += 4;
        Some(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    fn u64(&mut self) -> Option<u64> {
        let bytes = self.buf.get(self.pos..self.pos + 8)?;
        self.pos += 8;
        Some(u64::from_le_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        ]))
    }

    fn f64(&mut self) -> Option<f64> {
        let bytes = self.buf.get(self.pos..self.pos + 8)?;
        self.pos += 8;
        Some(f64::from_le_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        ]))
    }

    fn text(&mut self) -> Option<String> {
        let len = self.u32()?;
        if len > MAX_TEXT {
            return None;
        }
        let bytes = self.buf.get(self.pos..self.pos + len as usize)?;
        self.pos += len as usize;
        Some(String::from_utf8_lossy(bytes).into_owned())
    }
}

struct Writer {
    out: Vec<u8>,
}

impl Writer {
    fn with_capacity(capacity: usize) -> Self {
        Self {
            out: Vec::with_capacity(capacity),
        }
    }

    fn u8(&mut self, value: u8) {
        self.out.push(value);
    }

    fn u32(&mut self, value: u32) {
        self.out.extend_from_slice(&value.to_le_bytes());
    }

    fn text(&mut self, value: &str) {
        self.u32(value.len() as u32);
        self.out.extend_from_slice(value.as_bytes());
    }
}

fn parse_params(r: &mut Reader<'_>) -> Result<(Params, bool), i32> {
    let fail_on = r.u8().ok_or(ERR_TRUNCATED)?;
    let allow_add = r.u8().ok_or(ERR_TRUNCATED)? != 0;
    let _format = r.u8().ok_or(ERR_TRUNCATED)?;
    let pad_radius = r.f64().ok_or(ERR_TRUNCATED)?;
    let short_tolerance = r.f64().ok_or(ERR_TRUNCATED)?;
    let min_trace_mil = r.f64().ok_or(ERR_TRUNCATED)?;
    let advise_trace_mil = r.f64().ok_or(ERR_TRUNCATED)?;
    let board_margin = r.f64().ok_or(ERR_TRUNCATED)?;
    let max_pair_work = r.u64().ok_or(ERR_TRUNCATED)?;
    if !pad_radius.is_finite() || pad_radius < 0.0 || pad_radius > 1000.0 {
        return Err(ERR_RANGE);
    }
    if !short_tolerance.is_finite() || short_tolerance < 0.0 || short_tolerance > 1000.0 {
        return Err(ERR_RANGE);
    }
    Ok((Params {
        pad_radius,
        short_tolerance,
        min_trace_mil,
        advise_trace_mil,
        board_margin,
        max_pair_work,
        fail_on,
    }, allow_add))
}

fn parse_board(r: &mut Reader<'_>) -> Result<Board, i32> {
    let has_outline = r.u8().ok_or(ERR_TRUNCATED)?;
    let x0 = r.f64().ok_or(ERR_TRUNCATED)?;
    let y0 = r.f64().ok_or(ERR_TRUNCATED)?;
    let x1 = r.f64().ok_or(ERR_TRUNCATED)?;
    let y1 = r.f64().ok_or(ERR_TRUNCATED)?;
    let outline = if has_outline != 0 {
        if !x0.is_finite() || !y0.is_finite() || !x1.is_finite() || !y1.is_finite() {
            return Err(ERR_RANGE);
        }
        Some([x0, y0, x1, y1])
    } else {
        None
    };

    let pin_count = r.u32().ok_or(ERR_TRUNCATED)?;
    if pin_count > MAX_ITEMS {
        return Err(ERR_RANGE);
    }
    let mut pins = Vec::with_capacity(pin_count as usize);
    for _ in 0..pin_count {
        let designator = r.text().ok_or(ERR_RANGE)?;
        let number = r.text().ok_or(ERR_RANGE)?;
        let x = r.f64().ok_or(ERR_TRUNCATED)?;
        let y = r.f64().ok_or(ERR_TRUNCATED)?;
        let has_net = r.u8().ok_or(ERR_TRUNCATED)?;
        let net = if has_net != 0 {
            Some(r.text().ok_or(ERR_RANGE)?)
        } else {
            None
        };
        if !x.is_finite() || !y.is_finite() {
            return Err(ERR_RANGE);
        }
        pins.push(Pin {
            designator,
            number,
            p: Point { x, y },
            net,
        });
    }

    let track_count = r.u32().ok_or(ERR_TRUNCATED)?;
    if track_count > MAX_ITEMS {
        return Err(ERR_RANGE);
    }
    let mut tracks = Vec::with_capacity(track_count as usize);
    for _ in 0..track_count {
        let a = Point {
            x: r.f64().ok_or(ERR_TRUNCATED)?,
            y: r.f64().ok_or(ERR_TRUNCATED)?,
        };
        let b = Point {
            x: r.f64().ok_or(ERR_TRUNCATED)?,
            y: r.f64().ok_or(ERR_TRUNCATED)?,
        };
        let width = r.f64().ok_or(ERR_TRUNCATED)?;
        let net = r.text().ok_or(ERR_RANGE)?;
        if !a.x.is_finite() || !a.y.is_finite() || !b.x.is_finite() || !b.y.is_finite() {
            return Err(ERR_RANGE);
        }
        tracks.push(Track { a, b, width, net });
    }

    let via_count = r.u32().ok_or(ERR_TRUNCATED)?;
    if via_count > MAX_ITEMS {
        return Err(ERR_RANGE);
    }
    let mut vias = Vec::with_capacity(via_count as usize);
    for _ in 0..via_count {
        let p = Point {
            x: r.f64().ok_or(ERR_TRUNCATED)?,
            y: r.f64().ok_or(ERR_TRUNCATED)?,
        };
        let diameter = r.f64().ok_or(ERR_TRUNCATED)?;
        let net = r.text().ok_or(ERR_RANGE)?;
        if !p.x.is_finite() || !p.y.is_finite() || !diameter.is_finite() {
            return Err(ERR_RANGE);
        }
        vias.push(Via { p, diameter, net });
    }

    Ok(Board {
        outline,
        pins,
        tracks,
        vias,
    })
}

#[no_mangle]
pub extern "C" fn eco_check_abi() -> u32 {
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
pub unsafe extern "C" fn eco_check(ptr: *const u8, len: usize) -> i32 {
    if ptr.is_null() {
        return ERR_TRUNCATED;
    }
    let request = core::slice::from_raw_parts(ptr, len);
    match dispatch(request) {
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

fn dispatch(request: &[u8]) -> Result<Vec<u8>, i32> {
    let mut r = Reader::new(request);
    if r.u32() != Some(MAGIC_REQ) {
        return Err(ERR_BAD_MAGIC);
    }
    let op = r.u8().ok_or(ERR_TRUNCATED)?;
    let (params, allow_add) = parse_params(&mut r)?;
    let source = r.text().ok_or(ERR_RANGE)?;
    let when = r.text().ok_or(ERR_RANGE)?;
    let meta = report::Meta { source, when };

    match op {
        0 => {
            let board = parse_board(&mut r)?;
            let result = rules::analyze(&board, &params);
            Ok(encode_analyze(&result))
        }
        1..=4 => {
            let board = parse_board(&mut r)?;
            let result = rules::analyze(&board, &params);
            let text = match op {
                1 => report::markdown(&result, &meta),
                2 => report::html(&result, &meta),
                3 => report::junit(&result, &meta),
                _ => report::brief(&result, &meta),
            };
            Ok(text.into_bytes())
        }
        5 => {
            let before = parse_board(&mut r)?;
            let after = parse_board(&mut r)?;
            let outcome: GuardResult = guard::guard(&before, &after, allow_add);
            let mut text = format!("# 护栏判定：{}\n\n", outcome.verdict);
            for line in &outcome.lines {
                text.push_str(&format!("- {}\n", line));
            }
            Ok(text.into_bytes())
        }
        6 => {
            let count = r.u32().ok_or(ERR_TRUNCATED)?;
            if count > 1000 {
                return Err(ERR_RANGE);
            }
            let mut entries = Vec::with_capacity(count as usize);
            for _ in 0..count {
                entries.push(LedgerEntry {
                    vendor: r.text().ok_or(ERR_RANGE)?,
                    model: r.text().ok_or(ERR_RANGE)?,
                    task: r.text().ok_or(ERR_RANGE)?,
                    state: r.u8().ok_or(ERR_TRUNCATED)?,
                    detail: r.text().ok_or(ERR_RANGE)?,
                });
            }
            Ok(guard::ledger(&entries).into_bytes())
        }
        _ => Err(ERR_RANGE),
    }
}

fn encode_analyze(result: &model::Report) -> Vec<u8> {
    let mut w = Writer::with_capacity(64 + result.findings.len() * 160);
    w.u32(MAGIC_ANALYZE);
    w.u32(result.score.max(0) as u32);
    w.u8(result.state);
    w.u8(result.exit_code() as u8);
    w.u32(result.findings.len() as u32);
    for finding in &result.findings {
        w.u8(finding.severity);
        w.text(finding.rule);
        w.text(finding.dimension);
        w.text(finding.title);
        w.text(&finding.message);
        w.text(&finding.location);
        w.text(finding.fix);
    }
    w.u32(result.unmeasured.len() as u32);
    for entry in &result.unmeasured {
        w.text(entry.rule);
        w.text(&entry.reason);
    }
    w.out
}
