'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const engine = require('../src/check/engine');
const { normalizeModel, attachNets, readModel, readNetlistMap } = require('../src/check/model');
const { main } = require('../scripts/eco-check');

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'check');

function board({ components = [], tracks = [], vias = [], outline = { x0: 0, y0: 0, x1: 1000, y1: 800 } } = {}) {
  return normalizeModel({ components, tracks, vias, boardOutline: outline }, 'inline');
}

function pin(designator, number, x, y) {
  return { designator, pins: [{ pinNumber: String(number), x, y }] };
}

function track(net, x1, y1, x2, y2, width = 10) {
  return { netName: net, layer: 1, x1, y1, x2, y2, width };
}

function withNets(model, entries) {
  const netlist = new Map(entries.map(([key, net]) => [key, net]));
  return attachNets(model, { map: netlist, pins: entries.length, source: 'inline.enet' }).model;
}

function rulesOf(analysis, rule) {
  return analysis.findings.filter((finding) => finding.rule === rule);
}

function capture(run) {
  const out = [];
  const err = [];
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  process.stdout.write = (chunk) => {
    out.push(String(chunk));
    return true;
  };
  process.stderr.write = (chunk) => {
    err.push(String(chunk));
    return true;
  };
  try {
    return { code: run(), out: out.join(''), err: err.join('') };
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
}

test('1. 检查引擎可用：engine.wasm 存在、ABI 匹配、导出齐全', () => {
  assert.strictEqual(
    engine.available(),
    true,
    `引擎不可用：${engine.lastError()}（请运行 npm run build:wasm）`,
  );
  assert.strictEqual(engine.ABI_VERSION, 1);
  assert.strictEqual(engine.lastError(), null);
});

test('2. PIN-001 引脚末端重合：异网判 error，同网降级为 info', () => {
  const raw = {
    components: [
      { designator: 'J1', pins: [{ pinNumber: '1', x: 350, y: 120 }, { pinNumber: '2', x: 300, y: 200 }] },
      { designator: 'U3', pins: [{ pinNumber: '2', x: 350, y: 120 }] },
    ],
    tracks: [],
    vias: [],
    boardOutline: { x0: 0, y0: 0, x1: 900, y1: 600 },
  };

  const unknown = engine.analyze(normalizeModel(raw, 'unknown-net'));
  const unknownFindings = rulesOf(unknown, 'PIN-001');
  assert.strictEqual(unknownFindings.length, 1);
  assert.strictEqual(unknownFindings[0].severity, 'error');
  assert.match(unknownFindings[0].message, /J1\.1/);
  assert.match(unknownFindings[0].message, /U3\.2/);

  const joined = withNets(normalizeModel(raw, 'same-net'), [
    ['J1\u00001', 'GND'],
    ['J1\u00002', 'N_A'],
    ['U3\u00002', 'GND'],
  ]);
  const sameNet = rulesOf(engine.analyze(joined), 'PIN-001');
  assert.strictEqual(sameNet.length, 1);
  assert.strictEqual(sameNet[0].severity, 'info', '同网络重合不应判 error');
});

test('3. PIN-002 走线端点落进异网焊盘：有网表才判，没网表必须 UNMEASURED', () => {
  const raw = {
    components: [pin('U3', 1, 500, 120), pin('U3', 2, 350, 120)],
    tracks: [track('VBUS', 500, 120, 640, 120, 8)],
    vias: [],
    boardOutline: { x0: 0, y0: 0, x1: 900, y1: 600 },
  };

  const blind = engine.analyze(normalizeModel(raw, 'no-netlist'));
  assert.strictEqual(rulesOf(blind, 'PIN-002').length, 0);
  assert.ok(
    blind.unmeasured.some((entry) => entry.rule === 'PIN-002'),
    '没有网表时必须把 PIN-002 标成未测量，不能装作通过',
  );

  const joined = withNets(normalizeModel(raw, 'with-netlist'), [
    ['U3\u00001', 'N_CC1'],
    ['U3\u00002', 'GND'],
  ]);
  const swept = engine.analyze(joined);
  const shots = rulesOf(swept, 'PIN-002');
  assert.strictEqual(shots.length, 1, '退化了就说明几何判定没生效');
  assert.strictEqual(shots[0].severity, 'error');
  assert.match(shots[0].message, /VBUS/);
  assert.match(shots[0].message, /N_CC1/);
});

test('4. NET-001 焊盘级连通：悬空焊盘被查出，连上就不报', () => {
  const open = {
    components: [pin('U1', 4, 100, 100), pin('C1', 1, 400, 300), pin('C2', 1, 600, 300)],
    tracks: [track('GND', 100, 100, 200, 100, 10)],
    vias: [],
    boardOutline: { x0: 0, y0: 0, x1: 900, y1: 600 },
  };
  const joined = withNets(normalizeModel(open, 'floating'), [
    ['U1\u00004', 'GND'],
    ['C1\u00001', 'GND'],
    ['C2\u00001', 'GND'],
  ]);
  const floating = engine.analyze(joined);
  const findings = rulesOf(floating, 'NET-001');
  assert.strictEqual(findings.length, 1);
  assert.strictEqual(findings[0].severity, 'error');
  assert.match(findings[0].message, /悬空 2 个/);

  const connected = {
    ...open,
    tracks: [
      track('GND', 100, 100, 400, 300, 10),
      track('GND', 400, 300, 600, 300, 10),
    ],
  };
  const joinedConnected = withNets(normalizeModel(connected, 'connected'), [
    ['U1\u00004', 'GND'],
    ['C1\u00001', 'GND'],
    ['C2\u00001', 'GND'],
  ]);
  assert.strictEqual(rulesOf(engine.analyze(joinedConnected), 'NET-001').length, 0);
});

test('5. DFM-001 线宽：低于 4 mil 判 error，4–6 mil 判 warn，≥ 6 干净', () => {
  const make = (width) =>
    board({ tracks: [track('SIG', 100, 100, 200, 100, width)], outline: { x0: 0, y0: 0, x1: 400, y1: 400 } });

  assert.strictEqual(rulesOf(engine.analyze(make(3)), 'DFM-001')[0].severity, 'error');
  assert.strictEqual(rulesOf(engine.analyze(make(5)), 'DFM-001')[0].severity, 'warn');
  assert.strictEqual(rulesOf(engine.analyze(make(8)), 'DFM-001').length, 0);
});

test('6. 健康分是扣分制：error 8 / warn 3 / info 1，下限 0', () => {
  const clean = engine.analyze(board({ tracks: [track('SIG', 100, 100, 200, 100, 8)] }));
  assert.strictEqual(clean.score, 100);

  const warnOnly = engine.analyze(board({ tracks: [track('SIG', 100, 100, 200, 100, 5)] }));
  assert.strictEqual(warnOnly.score, 97);

  const errorOnly = engine.analyze(board({ tracks: [track('SIG', 100, 100, 200, 100, 2)] }));
  assert.strictEqual(errorOnly.score, 92);

  const many = engine.analyze(
    board({
      tracks: Array.from({ length: 20 }, (_, index) => track(`N${index}`, 100, 100 + index, 200, 100 + index, 1)),
      outline: { x0: 0, y0: 0, x1: 400, y1: 400 },
    }),
  );
  assert.strictEqual(many.score, 0, '扣分不能变成负数');
});

test('7. 门禁语义：--fail-on error|warn|none 与 PASS/FAIL/UNMEASURED 三态', () => {
  const withWarn = board({ tracks: [track('SIG', 100, 100, 200, 100, 5)] });
  assert.strictEqual(engine.analyze(withWarn, { failOn: 'error' }).state, 'PASS');
  assert.strictEqual(engine.analyze(withWarn, { failOn: 'error' }).exitCode, 0);
  assert.strictEqual(engine.analyze(withWarn, { failOn: 'warn' }).state, 'FAIL');
  assert.strictEqual(engine.analyze(withWarn, { failOn: 'warn' }).exitCode, 1);

  const withError = board({ tracks: [track('SIG', 100, 100, 200, 100, 2)] });
  assert.strictEqual(engine.analyze(withError, { failOn: 'none' }).state, 'PASS');

  const unmeasured = engine.analyze(
    board({ components: [pin('U1', 1, 100, 100)], tracks: [track('GND', 100, 100, 200, 100, 8)] }),
    { failOn: 'error' },
  );
  assert.strictEqual(unmeasured.state, 'UNMEASURED');
  assert.strictEqual(unmeasured.exitCode, 2, '没测到不能算通过');
  assert.ok(unmeasured.unmeasured.length >= 2);
});

test('8. 报告格式：md / html / junit / brief 各有锚点，HTML 转义且无外链', () => {
  const model = withNets(
    normalizeModel(
      {
        components: [pin('U1', 1, 100, 100), pin('U2', 1, 100, 100)],
        tracks: [],
        vias: [],
        boardOutline: { x0: 0, y0: 0, x1: 400, y1: 400 },
      },
      'xss-<script>alert(1)</script>',
    ),
    [['U1\u00001', 'A'], ['U2\u00001', 'B']],
  );

  const md = engine.render(model, { format: 'md' });
  assert.match(md, /# 改版体检报告/);
  assert.match(md, /\| 级别 \| 规则 \|/);

  const html = engine.render(model, { format: 'html' });
  assert.match(html, /<!DOCTYPE html>/);
  assert.match(html, /<style>/);
  assert.ok(!html.includes('<script>'), '来源里的标签必须被转义');
  assert.match(html, /&lt;script&gt;/);
  assert.ok(!html.includes('http'), '单文件报告不允许外链');

  const junit = engine.render(model, { format: 'junit' });
  assert.match(junit, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(junit, /<testsuite name="eco-copilot check" tests="\d+"/);
  assert.match(junit, /<failure type="error"/);

  const brief = engine.render(model, { format: 'brief' });
  assert.match(brief, /# 审查简报/);
  assert.match(brief, /结论：FAIL/);
  assert.match(brief, /## 下一步/);

  assert.strictEqual(md, engine.render(model, { format: 'md' }), '同一输入两次渲染必须逐字节一致');
});

test('9. 护栏：零改动 / 只增走线 / 动到已有走线必须拒写', () => {
  const before = board({ tracks: [track('GND', 100, 100, 300, 100, 10)], outline: { x0: 0, y0: 0, x1: 500, y1: 500 } });
  assert.strictEqual(engine.guard(before, before).verdict, 'UNCHANGED');

  const added = board({
    tracks: [track('GND', 100, 100, 300, 100, 10), track('SIG', 100, 200, 300, 200, 10)],
    outline: { x0: 0, y0: 0, x1: 500, y1: 500 },
  });
  assert.strictEqual(engine.guard(added, before).verdict, 'REFUSE');
  assert.strictEqual(engine.guard(before, added).verdict, 'REFUSE', '默认不允许新增走线');
  assert.strictEqual(engine.guard(before, added, { allowAddTrace: true }).verdict, 'TRACE_ADDED');

  const moved = board({ tracks: [track('GND', 100, 100, 320, 100, 10)], outline: { x0: 0, y0: 0, x1: 500, y1: 500 } });
  assert.strictEqual(engine.guard(before, moved).verdict, 'REFUSE', '走线被改动必须拒写');
});

test('10. 多厂商台账：三态计数，UNMEASURED 不算通过', () => {
  const text = engine.ledger([
    { vendor: 'magpie', model: 'deepseek-v4.1-flash:free', task: 'plan-u1', state: 0, detail: 'attempts=2' },
    { vendor: 'openai', model: 'gpt-4o-mini', task: 'plan-u1', state: 2, detail: '未配置 key' },
    { vendor: 'moonshot', model: 'moonshot-v1-8k', task: 'plan-u1', state: 1, detail: '校验失败' },
  ]);
  assert.match(text, /\| magpie \| deepseek-v4\.1-flash:free \| plan-u1 \| PASS \| attempts=2 \|/);
  assert.match(text, /合计 3 条：PASS 1 \/ FAIL 1 \/ UNMEASURED 1/);
  assert.match(text, /UNMEASURED 不算通过/);
});

test('11. CLI：退出码 0/1/2/3 与 --out 落盘', () => {
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'eco-check-'));
  try {
    const outFile = path.join(tmp, 'report.md');
    const ok = capture(() => main(['check', '--model', path.join(FIXTURES, 'floating-gnd.json'), '--netlist', path.join(FIXTURES, 'floating-gnd.enet'), '--format', 'md', '--out', outFile]));
    assert.strictEqual(ok.code, 1, '有 error 时必须 FAIL');
    assert.match(ok.err, /check: FAIL score=/);
    assert.ok(fs.existsSync(outFile));
    assert.match(fs.readFileSync(outFile, 'utf8'), /NET-001/);

    const unmeasured = capture(() => main(['check', '--model', path.join(FIXTURES, 'floating-gnd.json'), '--fail-on', 'none']));
    assert.strictEqual(unmeasured.code, 2, '没网表且无 error 时是 UNMEASURED');

    const pass = capture(() => main(['check', '--model', path.join(FIXTURES, 'floating-gnd.json'), '--netlist', path.join(FIXTURES, 'floating-gnd.enet'), '--fail-on', 'none']));
    assert.strictEqual(pass.code, 0);

    const usage = capture(() => main(['check']));
    assert.strictEqual(usage.code, 3);
    assert.match(usage.err, /缺少 --model/);

    const unknown = capture(() => main(['nosuch']));
    assert.strictEqual(unknown.code, 3);

    const guardSame = capture(() => main(['guard', '--before', path.join(FIXTURES, 'silent-short.json'), '--after', path.join(FIXTURES, 'silent-short.json'), '--assert-unchanged']));
    assert.strictEqual(guardSame.code, 0);
    assert.match(guardSame.out, /护栏判定：UNCHANGED/);

    const guardRefuse = capture(() => main(['guard', '--before', path.join(FIXTURES, 'silent-short.json'), '--after', path.join(FIXTURES, 'floating-gnd.json')]));
    assert.strictEqual(guardRefuse.code, 1, '改到已有走线必须退出 1');
    assert.match(guardRefuse.out, /护栏判定：REFUSE/);

    const ledger = capture(() => main(['ledger', '--results', path.join(FIXTURES, 'ledger')]));
    assert.strictEqual(ledger.code, 0);
    assert.match(ledger.out, /多厂商评测台账/);
    assert.match(ledger.out, /PASS 1 \/ FAIL 0 \/ UNMEASURED 1/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('12. 模型校验：坏模型给出点名的错误，而不是静默算错', () => {
  assert.throws(() => normalizeModel({ components: [], tracks: 'nope' }, 'x'), /tracks/);
  assert.throws(
    () => normalizeModel({ components: [{ designator: 'U1', pins: [{ pinNumber: '1', x: 'x', y: 0 }] }] }, 'x'),
    /components\[0\]\.pins\[0\]\.x/,
  );
  assert.throws(() => normalizeModel({ components: [{ pins: [] }] }, 'x'), /designator/);

  const fixture = readModel(path.join(FIXTURES, 'silent-short.json'));
  assert.strictEqual(fixture.pins.length, 10);
  assert.strictEqual(fixture.tracks.length, 3);
  const netlist = readNetlistMap(path.join(FIXTURES, 'silent-short.enet'));
  assert.strictEqual(netlist.pins, 10);
});
