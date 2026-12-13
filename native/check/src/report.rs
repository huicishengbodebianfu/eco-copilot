use crate::model::{severity_name, state_name, Report, SEV_ERROR, SEV_WARN};

pub struct Meta {
    pub source: String,
    pub when: String,
}

fn esc(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 8);
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn summary_line(report: &Report) -> String {
    let (error, warn, info) = report.counts();
    format!(
        "{}：健康分 {}/100，{} error / {} warn / {} info",
        state_name(report.state),
        report.score,
        error,
        warn,
        info
    )
}

pub fn markdown(report: &Report, meta: &Meta) -> String {
    let mut out = String::new();
    out.push_str("# 改版体检报告\n\n");
    out.push_str(&format!("- 来源：{}\n", if meta.source.is_empty() { "—" } else { &meta.source }));
    out.push_str(&format!("- 生成时间：{}\n", if meta.when.is_empty() { "—" } else { &meta.when }));
    out.push_str(&format!("- 门禁结论：**{}**\n", summary_line(report)));
    out.push('\n');

    let (error, warn, info) = report.counts();
    out.push_str("| 项 | 值 |\n| --- | --- |\n");
    out.push_str(&format!("| 健康分 | {} / 100 |\n", report.score));
    out.push_str(&format!("| error | {} |\n", error));
    out.push_str(&format!("| warn | {} |\n", warn));
    out.push_str(&format!("| info | {} |\n", info));
    out.push_str(&format!("| 未测量项 | {} |\n", report.unmeasured.len()));
    out.push('\n');

    out.push_str("## 明细\n\n");
    if report.findings.is_empty() {
        out.push_str("- 无违规项\n");
    } else {
        out.push_str("| 级别 | 规则 | 维度 | 说明 | 位置 | 建议 |\n");
        out.push_str("| --- | --- | --- | --- | --- | --- |\n");
        for finding in &report.findings {
            out.push_str(&format!(
                "| {} | {} | {} | {} | {} | {} |\n",
                severity_name(finding.severity),
                finding.rule,
                finding.dimension,
                finding.message.replace('|', "\\|"),
                finding.location.replace('|', "\\|"),
                finding.fix.replace('|', "\\|")
            ));
        }
    }
    out.push('\n');

    out.push_str("## 未测量项\n\n");
    if report.unmeasured.is_empty() {
        out.push_str("- 无\n");
    } else {
        for entry in &report.unmeasured {
            out.push_str(&format!("- {}：{}\n", entry.rule, entry.reason));
        }
    }
    out
}

pub fn html(report: &Report, meta: &Meta) -> String {
    let mut body = String::new();
    body.push_str("<h1>改版体检报告</h1>");
    body.push_str("<p class=\"meta\">来源：");
    body.push_str(&esc(if meta.source.is_empty() { "—" } else { &meta.source }));
    body.push_str("　生成时间：");
    body.push_str(&esc(if meta.when.is_empty() { "—" } else { &meta.when }));
    body.push_str("</p>");

    let class = match report.state {
        0 => "pass",
        1 => "fail",
        _ => "unmeasured",
    };
    body.push_str(&format!(
        "<p class=\"verdict {}\">{}　健康分 <b>{}</b>/100</p>",
        class,
        esc(state_name(report.state)),
        report.score
    ));

    let (error, warn, info) = report.counts();
    body.push_str("<table class=\"counts\"><tr><th>error</th><th>warn</th><th>info</th><th>未测量</th></tr>");
    body.push_str(&format!(
        "<tr><td class=\"e\">{}</td><td class=\"w\">{}</td><td class=\"i\">{}</td><td>{}</td></tr></table>",
        error,
        warn,
        info,
        report.unmeasured.len()
    ));

    body.push_str("<h2>明细</h2>");
    if report.findings.is_empty() {
        body.push_str("<p class=\"empty\">无违规项</p>");
    } else {
        body.push_str("<table class=\"findings\"><tr><th>级别</th><th>规则</th><th>维度</th><th>说明</th><th>位置</th><th>建议</th></tr>");
        for finding in &report.findings {
            let row_class = match finding.severity {
                SEV_ERROR => "e",
                SEV_WARN => "w",
                _ => "i",
            };
            body.push_str(&format!(
                "<tr class=\"{}\"><td>{}</td><td>{}</td><td>{}</td><td>{}</td><td>{}</td><td>{}</td></tr>",
                row_class,
                severity_name(finding.severity),
                esc(finding.rule),
                esc(finding.dimension),
                esc(&finding.message),
                esc(&finding.location),
                esc(finding.fix)
            ));
        }
        body.push_str("</table>");
    }

    body.push_str("<h2>未测量项</h2>");
    if report.unmeasured.is_empty() {
        body.push_str("<p class=\"empty\">无</p>");
    } else {
        body.push_str("<ul>");
        for entry in &report.unmeasured {
            body.push_str(&format!("<li><code>{}</code>：{}</li>", esc(entry.rule), esc(&entry.reason)));
        }
        body.push_str("</ul>");
    }

    format!(
        "<!DOCTYPE html>\n<html lang=\"zh-CN\">\n<head>\n<meta charset=\"utf-8\">\n<title>改版体检报告</title>\n<style>{}</style>\n</head>\n<body>\n{}\n</body>\n</html>\n",
        CSS, body
    )
}

const CSS: &str = "body{font-family:-apple-system,'Segoe UI',sans-serif;margin:32px;color:#1b1b1f;max-width:1100px}table{border-collapse:collapse;margin:12px 0;width:100%}th,td{border:1px solid #d8d8de;padding:6px 8px;font-size:13px;text-align:left;vertical-align:top}th{background:#f4f4f7}.verdict{padding:10px 14px;border-radius:6px;font-size:15px}.verdict.pass{background:#e8f6ec;border:1px solid #a8d5b5}.verdict.fail{background:#fdeaea;border:1px solid #e3a3a3}.verdict.unmeasured{background:#fff6e0;border:1px solid #e0c98a}tr.e td:first-child{color:#b42318;font-weight:600}tr.w td:first-child{color:#9a6700;font-weight:600}tr.i td:first-child{color:#475467}td.e{color:#b42318;font-weight:600}td.w{color:#9a6700;font-weight:600}td.i{color:#475467}.meta{color:#667085;font-size:13px}.empty{color:#667085}";

pub fn junit(report: &Report, meta: &Meta) -> String {
    let (error, warn, _info) = report.counts();
    let failures = error + warn;
    let mut out = String::new();
    out.push_str("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    out.push_str(&format!(
        "<testsuite name=\"eco-copilot check\" tests=\"{}\" failures=\"{}\" errors=\"0\" skipped=\"{}\">\n",
        report.findings.len() + report.unmeasured.len(),
        failures,
        report.unmeasured.len()
    ));
    out.push_str(&format!(
        "  <properties><property name=\"score\" value=\"{}\"/><property name=\"state\" value=\"{}\"/><property name=\"source\" value=\"{}\"/></properties>\n",
        report.score,
        state_name(report.state),
        esc(if meta.source.is_empty() { "—" } else { &meta.source })
    ));

    if report.findings.is_empty() && report.unmeasured.is_empty() {
        out.push_str("  <testcase classname=\"ECO\" name=\"no-findings\"/>\n");
    }
    for finding in &report.findings {
        out.push_str(&format!(
            "  <testcase classname=\"ECO.{}\" name=\"{}\">\n",
            esc(finding.rule),
            esc(&format!("{} {}", severity_name(finding.severity), finding.location))
        ));
        out.push_str(&format!(
            "    <failure type=\"{}\" message=\"{}\">{}</failure>\n",
            esc(severity_name(finding.severity)),
            esc(&finding.message),
            esc(&format!("{}\n建议：{}", finding.message, finding.fix))
        ));
        out.push_str("  </testcase>\n");
    }
    for entry in &report.unmeasured {
        out.push_str(&format!(
            "  <testcase classname=\"ECO.{}\" name=\"unmeasured\">\n    <skipped message=\"{}\"/>\n  </testcase>\n",
            esc(entry.rule),
            esc(&entry.reason)
        ));
    }
    out.push_str("</testsuite>\n");
    out
}

pub fn brief(report: &Report, meta: &Meta) -> String {
    let (error, warn, info) = report.counts();
    let mut out = String::new();
    out.push_str("# 审查简报\n\n");
    if !meta.source.is_empty() {
        out.push_str(&format!("> 来源：{}\n\n", meta.source));
    }
    out.push_str(&format!(
        "**结论：{}**　健康分 **{}/100**（{} error / {} warn / {} info，未测量 {} 项）\n\n",
        state_name(report.state),
        report.score,
        error,
        warn,
        info,
        report.unmeasured.len()
    ));

    out.push_str("## 分级\n\n");
    if error > 0 {
        let first = report.findings.iter().find(|f| f.severity == SEV_ERROR);
        out.push_str(&format!(
            "- **必须修**（{} 项）：先处理 `{}` —— {}\n",
            error,
            first.map(|f| f.rule).unwrap_or("—"),
            first.map(|f| f.title).unwrap_or("—")
        ));
    } else {
        out.push_str("- **必须修**：无\n");
    }
    if warn > 0 {
        let first = report.findings.iter().find(|f| f.severity == SEV_WARN);
        out.push_str(&format!(
            "- **建议修**（{} 项）：例如 `{}` —— {}\n",
            warn,
            first.map(|f| f.rule).unwrap_or("—"),
            first.map(|f| f.title).unwrap_or("—")
        ));
    } else {
        out.push_str("- **建议修**：无\n");
    }
    if info > 0 {
        out.push_str(&format!("- **仅提示**（{} 项）\n", info));
    }
    if !report.unmeasured.is_empty() {
        out.push_str(&format!("- **没测到**（{} 项）：{}\n", report.unmeasured.len(),
            report.unmeasured.iter().map(|u| u.rule).collect::<Vec<_>>().join(", ")));
    }
    out.push('\n');

    out.push_str("## 下一步\n\n");
    let mut step = 1;
    for finding in report.findings.iter().filter(|f| f.severity == SEV_ERROR).take(3) {
        out.push_str(&format!(
            "{}. `{}` {} —— {}\n",
            step,
            finding.rule,
            finding.location,
            finding.fix
        ));
        step += 1;
    }
    if step == 1 {
        out.push_str("1. 无 error，可直接进入下一步；warn 项按需处理。\n");
    }
    if !report.unmeasured.is_empty() {
        out.push_str(&format!(
            "{}. 补齐未测量项所需输入（{}），否则结论只能算「未完整验证」。\n",
            step,
            report.unmeasured.iter().map(|u| u.rule).collect::<Vec<_>>().join(", ")
        ));
    }
    out
}
