use crate::geom::fmt_num;
use crate::model::Board;

pub struct GuardResult {
    pub verdict: &'static str,
    pub lines: Vec<String>,
}

fn track_key(track: &crate::model::Track) -> String {
    format!(
        "{}|{}|{}|{}|{}|{}",
        track.net,
        fmt_num(track.a.x),
        fmt_num(track.a.y),
        fmt_num(track.b.x),
        fmt_num(track.b.y),
        fmt_num(track.width)
    )
}

fn multiset_diff(left: &mut Vec<String>, right: &mut Vec<String>) -> Vec<String> {
    left.sort();
    right.sort();
    let mut only_left = Vec::new();
    let (mut i, mut j) = (0usize, 0usize);
    while i < left.len() && j < right.len() {
        if left[i] == right[j] {
            i += 1;
            j += 1;
        } else if left[i] < right[j] {
            only_left.push(left[i].clone());
            i += 1;
        } else {
            j += 1;
        }
    }
    while i < left.len() {
        only_left.push(left[i].clone());
        i += 1;
    }
    only_left
}

pub fn guard(before: &Board, after: &Board, allow_add_trace: bool) -> GuardResult {
    let mut before_keys: Vec<String> = before.tracks.iter().map(track_key).collect();
    let mut after_keys: Vec<String> = after.tracks.iter().map(track_key).collect();
    let removed = multiset_diff(&mut before_keys.clone(), &mut after_keys.clone());
    let added = multiset_diff(&mut after_keys, &mut before_keys);

    let mut moved_pins = 0usize;
    for pin in &before.pins {
        if let Some(other) = after
            .pins
            .iter()
            .find(|p| p.designator == pin.designator && p.number == pin.number)
        {
            if (other.p.x - pin.p.x).abs() > 1e-6 || (other.p.y - pin.p.y).abs() > 1e-6 {
                moved_pins += 1;
            }
        }
    }

    let mut lines: Vec<String> = Vec::new();
    lines.push(format!("走线：删 {} 条 / 增 {} 条（改前 {} / 改后 {}）", removed.len(), added.len(), before.tracks.len(), after.tracks.len()));
    lines.push(format!("引脚：位移 {} 个（改前 {} / 改后 {}）", moved_pins, before.pins.len(), after.pins.len()));
    for key in removed.iter().take(5) {
        lines.push(format!("  被改动/删除：{}", key));
    }
    for key in added.iter().take(5) {
        lines.push(format!("  新增：{}", key));
    }

    let verdict = if removed.is_empty() && added.is_empty() && moved_pins == 0 {
        "UNCHANGED"
    } else if !removed.is_empty() {
        "REFUSE"
    } else if !added.is_empty() && !allow_add_trace {
        "REFUSE"
    } else if moved_pins > 0 {
        "PINS_MOVED"
    } else {
        "TRACE_ADDED"
    };

    if verdict == "REFUSE" {
        lines.push(String::from("判定：拒写 —— 改动触及已存在的走线，或未授权新增走线"));
    } else if verdict == "UNCHANGED" {
        lines.push(String::from("判定：零改动 —— 可用于断言「该改的没改时不写一个字节」"));
    } else if verdict == "PINS_MOVED" {
        lines.push(String::from("判定：引脚位移 —— 需人工确认后再写"));
    } else {
        lines.push(String::from("判定：只增走线 —— 允许写入"));
    }

    GuardResult { verdict, lines }
}

pub struct LedgerEntry {
    pub vendor: String,
    pub model: String,
    pub task: String,
    pub state: u8,
    pub detail: String,
}

pub fn ledger(entries: &[LedgerEntry]) -> String {
    let mut out = String::new();
    out.push_str("# 多厂商评测台账\n\n");
    out.push_str("| 厂商 | 模型 | 任务 | 状态 | 说明 |\n| --- | --- | --- | --- | --- |\n");
    let state_text = |state: u8| match state {
        0 => "PASS",
        1 => "FAIL",
        _ => "UNMEASURED",
    };
    let mut pass = 0;
    let mut fail = 0;
    let mut unmeasured = 0;
    for entry in entries {
        match entry.state {
            0 => pass += 1,
            1 => fail += 1,
            _ => unmeasured += 1,
        }
        out.push_str(&format!(
            "| {} | {} | {} | {} | {} |\n",
            entry.vendor.replace('|', "\\|"),
            entry.model.replace('|', "\\|"),
            entry.task.replace('|', "\\|"),
            state_text(entry.state),
            entry.detail.replace('|', "\\|")
        ));
    }
    out.push('\n');
    out.push_str(&format!(
        "合计 {} 条：PASS {} / FAIL {} / UNMEASURED {}。UNMEASURED 不算通过，需补测或在结论里明说。\n",
        entries.len(),
        pass,
        fail,
        unmeasured
    ));
    out
}
