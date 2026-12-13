use crate::geom::Point;

pub const SEV_INFO: u8 = 0;
pub const SEV_WARN: u8 = 1;
pub const SEV_ERROR: u8 = 2;

pub const STATE_PASS: u8 = 0;
pub const STATE_FAIL: u8 = 1;
pub const STATE_UNMEASURED: u8 = 2;

pub struct Pin {
    pub designator: String,
    pub number: String,
    pub p: Point,
    pub net: Option<String>,
}

pub struct Track {
    pub a: Point,
    pub b: Point,
    pub width: f64,
    pub net: String,
}

pub struct Via {
    pub p: Point,
    pub diameter: f64,
    pub net: String,
}

pub struct Board {
    pub outline: Option<[f64; 4]>,
    pub pins: Vec<Pin>,
    pub tracks: Vec<Track>,
    pub vias: Vec<Via>,
}

pub struct Params {
    pub pad_radius: f64,
    pub short_tolerance: f64,
    pub min_trace_mil: f64,
    pub advise_trace_mil: f64,
    pub board_margin: f64,
    pub max_pair_work: u64,
    pub fail_on: u8,
}

impl Default for Params {
    fn default() -> Self {
        Self {
            pad_radius: 10.0,
            short_tolerance: 0.5,
            min_trace_mil: 4.0,
            advise_trace_mil: 6.0,
            board_margin: 0.0,
            max_pair_work: 40_000_000,
            fail_on: 1,
        }
    }
}

pub struct Finding {
    pub rule: &'static str,
    pub severity: u8,
    pub dimension: &'static str,
    pub title: &'static str,
    pub message: String,
    pub location: String,
    pub fix: &'static str,
}

pub struct Unmeasured {
    pub rule: &'static str,
    pub reason: String,
}

pub struct Report {
    pub findings: Vec<Finding>,
    pub unmeasured: Vec<Unmeasured>,
    pub score: i32,
    pub state: u8,
}

pub fn penalty(severity: u8) -> i32 {
    match severity {
        SEV_ERROR => 8,
        SEV_WARN => 3,
        _ => 1,
    }
}

pub fn severity_name(severity: u8) -> &'static str {
    match severity {
        SEV_ERROR => "error",
        SEV_WARN => "warn",
        _ => "info",
    }
}

pub fn state_name(state: u8) -> &'static str {
    match state {
        STATE_PASS => "PASS",
        STATE_FAIL => "FAIL",
        _ => "UNMEASURED",
    }
}

impl Report {
    pub fn build(findings: Vec<Finding>, unmeasured: Vec<Unmeasured>, params: &Params) -> Self {
        let mut sorted = findings;
        sorted.sort_by(|a, b| {
            b.severity
                .cmp(&a.severity)
                .then(a.rule.cmp(b.rule))
                .then(a.location.cmp(&b.location))
                .then(a.message.cmp(&b.message))
        });

        let mut score: i32 = 100;
        for finding in &sorted {
            score -= penalty(finding.severity);
        }
        if score < 0 {
            score = 0;
        }

        let has_error = sorted.iter().any(|f| f.severity == SEV_ERROR);
        let has_warn = sorted.iter().any(|f| f.severity == SEV_WARN);
        let gated = match params.fail_on {
            0 => false,
            1 => has_error,
            _ => has_error || has_warn,
        };

        let state = if gated {
            STATE_FAIL
        } else if !unmeasured.is_empty() {
            STATE_UNMEASURED
        } else {
            STATE_PASS
        };

        Self {
            findings: sorted,
            unmeasured,
            score,
            state,
        }
    }

    pub fn exit_code(&self) -> i32 {
        match self.state {
            STATE_PASS => 0,
            STATE_FAIL => 1,
            _ => 2,
        }
    }

    pub fn counts(&self) -> (usize, usize, usize) {
        let mut error = 0;
        let mut warn = 0;
        let mut info = 0;
        for finding in &self.findings {
            match finding.severity {
                SEV_ERROR => error += 1,
                SEV_WARN => warn += 1,
                _ => info += 1,
            }
        }
        (error, warn, info)
    }
}
