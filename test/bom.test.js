'use strict';

// Task 6 / L5：BOM 差分（UTF-16LE + DNP 口径）
//
// 纯逻辑用例（parseBom / diffBom）不碰客户端、绝不 skip；
// 真会话用例在 os.tmpdir() 的 fixture 拷贝上跑，客户端不可用时才 skip。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { parseBom, diffBom } = require('../src/verify/bom');
const { renderEcoReport } = require('../src/eco/report');
const { verify, captureBefore, compareNetlists, parseNetlistText, normalizeRatlineResult } = require('../src/verify/verify');
const { detectCli, doctor, run, openProject, closeSession } = require('../src/client/cli');
const { snapshot } = require('../src/snapshot');
const { readIdentity } = require('../src/model/project');

const FIXTURE_DIR = path.join(__dirname, '..', 'fixtures');

test('UTF-16LE BOM 的 CSV 被正确解码', () => {
  const rows = parseBom(fs.readFileSync(path.join(FIXTURE_DIR, 'bom-before.csv')));
  assert.ok(rows.length > 0);
  assert.equal(typeof rows[0].model, 'string');
  assert.ok(!rows[0].model.startsWith('\uFEFF'));
  assert.ok(rows.some((row) => row.dnp), 'fixture 里必须至少有一条 DNP 行');
});

test('UTF-8（无 BOM）与带 BOM 的 UTF-8 输入都能解析', () => {
  const plain = parseBom('型号,数量\nR0603-10K,2\n');
  assert.deepEqual(plain, [{ model: 'R0603-10K', quantity: 2, dnp: false }]);

  const withBom = parseBom(Buffer.from('\uFEFF型号,数量\nC0402-100N,3\n', 'utf8'));
  assert.deepEqual(withBom, [{ model: 'C0402-100N', quantity: 3, dnp: false }]);
});

test('同型号的多行数量被聚合', () => {
  const rows = parseBom(fs.readFileSync(path.join(FIXTURE_DIR, 'bom-before.csv')));
  const byModel = new Map(rows.map((row) => [row.model, row]));
  assert.equal(byModel.get('R0603-10K').quantity, 2);
  assert.equal(byModel.get('MCU8_SO8').quantity, 1);
});

test('DNP 行被标记且不进入差异，剔除数量单列', () => {
  const before = parseBom(fs.readFileSync(path.join(FIXTURE_DIR, 'bom-before.csv')));
  const after = parseBom(fs.readFileSync(path.join(FIXTURE_DIR, 'bom-after.csv')));
  const d = diffBom(before, after);
  assert.ok(d.added.every((row) => !row.dnp));
  assert.ok(d.removed.every((row) => !row.dnp));
  assert.ok(d.changed.every((row) => !row.dnp));
  assert.equal(d.dnpExcluded.beforeCount, 1);
  assert.equal(d.dnpExcluded.afterCount, 1);
  assert.ok(d.dnpExcluded.beforeModels.includes('CAP0402-100N'));
  assert.ok(d.dnpExcluded.afterModels.includes('CAP0402-100N'));
  assert.ok(!d.added.some((row) => row.model === 'CAP0402-100N'));
  assert.ok(!d.removed.some((row) => row.model === 'CAP0402-100N'));
});

test('改前/改后 fixture 的增删改三类都落在正确分类', () => {
  const before = parseBom(fs.readFileSync(path.join(FIXTURE_DIR, 'bom-before.csv')));
  const after = parseBom(fs.readFileSync(path.join(FIXTURE_DIR, 'bom-after.csv')));
  const d = diffBom(before, after);
  assert.deepEqual(d.added.map((row) => row.model).sort(), ['MCU8B_SO8', 'S8050']);
  assert.deepEqual(d.removed.map((row) => row.model).sort(), ['LED0603-RED', 'MCU8_SO8']);
  assert.deepEqual(
    d.changed.map((row) => [row.model, row.before, row.after]),
    [['R0603-10K', 2, 3]],
  );
});

test('同型号仅数量变化归入 changed 而非 add/remove', () => {
  const d = diffBom(
    [{ model: 'R0603-10K', quantity: 2, dnp: false }],
    [{ model: 'R0603-10K', quantity: 3, dnp: false }],
  );
  assert.equal(d.added.length, 0);
  assert.equal(d.removed.length, 0);
  assert.equal(d.changed.length, 1);
  assert.deepEqual(d.changed[0], { model: 'R0603-10K', before: 2, after: 3 });
});

test('DNP 在改后新命中时，该型号按「被剔除」处理并计入 removed', () => {
  const d = diffBom(
    [
      { model: 'R0603-10K', quantity: 1, dnp: false },
      { model: 'LED0603-RED', quantity: 1, dnp: false },
    ],
    [
      { model: 'R0603-10K', quantity: 1, dnp: false },
      { model: 'LED0603-RED', quantity: 1, dnp: true },
    ],
  );
  assert.deepEqual(d.removed.map((row) => row.model), ['LED0603-RED']);
  assert.equal(d.dnpExcluded.afterCount, 1);
  assert.equal(d.dnpExcluded.afterModels[0], 'LED0603-RED');
});

// ---------------------------------------------------------------------------
// ECO 报告：未验证项必须单列，且 available:false 绝不能写成“通过”
// ---------------------------------------------------------------------------

function goodVerification(overrides = {}) {
  return {
    erc: { available: true, method: 'SCH_Drc.check(true,false,true)', counts: { fatalError: 0, error: 0, warn: 0, total: 0 }, items: [] },
    drc: {
      available: true,
      method: 'PCB_Drc.check(true,false,true)',
      categories: 0,
      total: 0,
      byType: {},
      items: [],
      ratlines: { available: true, count: 0, pages: 1, truncated: false },
    },
    netlist: {
      available: true,
      format: 'ENET',
      beforePins: 8,
      afterPins: 8,
      added: [],
      removed: [],
      changed: [],
      unchanged: true,
    },
    bom: {
      available: true,
      encoding: 'utf-16le',
      variant: { text: 'Basis', value: 'basis' },
      beforeCount: 3,
      afterCount: 3,
      diff: {
        added: [],
        removed: [],
        changed: [],
        unchanged: 3,
        dnpExcluded: { beforeCount: 1, afterCount: 1, beforeModels: ['DNP-X'], afterModels: ['DNP-X'] },
      },
    },
    geom: { available: true, unchanged: true, hash: 'a'.repeat(64), beforeHash: 'a'.repeat(64) },
    ...overrides,
  };
}

function sectionOf(markdown, title) {
  const marker = `## ${title}`;
  const start = markdown.indexOf(marker);
  if (start < 0) return null;
  const rest = markdown.slice(start + marker.length);
  const next = rest.indexOf('\n## ');
  return next < 0 ? rest : rest.slice(0, next);
}

test('renderEcoReport 全通过时含「未验证项」小节且写“无”', () => {
  const md = renderEcoReport(goodVerification());
  const unverified = sectionOf(md, '未验证项');
  assert.ok(unverified !== null, '报告必须包含 ## 未验证项');
  assert.match(unverified, /无/);
  assert.match(md, /通过/);
  assert.match(md, /残留飞线/);
  assert.match(md, /实测 0 条/);
});

test('renderEcoReport 对 available:false 一律写「未验证」，绝不写「通过」', () => {
  const md = renderEcoReport({
    erc: { available: false, reason: 'SCH_Drc.check 运行时不可用' },
    drc: { available: false, reason: '工程内没有 PCB', ratlines: { available: false, reason: '没有 PCB 文档' } },
    netlist: { available: false, reason: '未提供改前网表（netlist）' },
    bom: { available: false, reason: 'getBomFile 返回 undefined（beta 接口不可用）' },
    geom: { available: false, unchanged: null, hash: null, reason: 'afterDir 不可读' },
  });
  const unverified = sectionOf(md, '未验证项');
  assert.ok(unverified !== null, '报告必须包含 ## 未验证项');
  for (const reason of [
    'SCH_Drc.check 运行时不可用',
    '工程内没有 PCB',
    '未提供改前网表（netlist）',
    'getBomFile 返回 undefined（beta 接口不可用）',
    'afterDir 不可读',
  ]) {
    assert.ok(unverified.includes(reason), `未验证项小节必须写出：${reason}`);
  }

  const bomLines = md.split('\n').filter((line) => line.includes('BOM 差分'));
  assert.ok(bomLines.length > 0);
  assert.ok(
    bomLines.every((line) => !line.includes('通过')),
    `BOM 不可用时任何一节都不能写“通过”：\n${bomLines.join('\n')}`,
  );
  assert.ok(bomLines.some((line) => line.includes('未验证')));

  const ercLines = md.split('\n').filter((line) => line.includes('原理图 ERC'));
  assert.ok(ercLines.length > 0);
  assert.ok(ercLines.every((line) => !line.includes('通过')));
});

test('renderEcoReport 汇总失败项、残留飞线实测值与 DRC 类别', () => {
  const v = goodVerification({
    erc: { available: true, counts: { fatalError: 0, error: 1, warn: 2, total: 3 }, items: [{ type: 'error', rule: 'IN-IN', net: 'N1' }] },
    drc: {
      available: true,
      categories: 1,
      total: 2,
      byType: { 'Netlist Error': 2 },
      items: [{ errorType: 'Netlist Error', ruleName: 'Import Changes' }],
      ratlines: { available: true, count: 3, pages: 2, truncated: false },
    },
    netlist: {
      available: true,
      beforePins: 8,
      afterPins: 9,
      added: [{ designator: 'U1', pinNumber: '8', net: 'GND' }],
      removed: [],
      changed: [],
      unchanged: false,
    },
    geom: { available: true, unchanged: false, hash: 'b'.repeat(64), beforeHash: 'a'.repeat(64) },
  });
  const md = renderEcoReport(v);
  assert.match(md, /不通过/);
  assert.match(md, /实测 3 条/);
  assert.match(md, /Netlist Error/);
  assert.match(md, /IN-IN/);
  assert.match(md, /U1\.8/);
  assert.match(md, /几何哈希已变化/);
});


// ---------------------------------------------------------------------------
// 终审 I3：成功改名改版（TC2 那种“符合计划”的网表变动）不能判成“不通过”
//
// 计划基线 opts.expectedNetChanges 的形状是期望的网络改名集合：
//   [{ from: 'NET_A', to: 'NET_B' }, …]（集合语义：一对改名覆盖它影响的所有引脚）
// ---------------------------------------------------------------------------

function renamedNetlist(overrides = {}) {
  return goodVerification({
    netlist: {
      available: true,
      beforePins: 8,
      afterPins: 8,
      added: [],
      removed: [],
      changed: [
        { designator: 'U1', pinNumber: '1', before: 'NET_A', after: 'NET_B' },
        { designator: 'U1', pinNumber: '2', before: 'NET_A', after: 'NET_B' },
      ],
      unchanged: false,
      ...overrides,
    },
  });
}

test('网表：不传计划基线时判「未验证（无计划基线）」而非「不通过」，总体为「未完整验证」', () => {
  const md = renderEcoReport(renamedNetlist());
  const row = md.split('\n').find((line) => line.startsWith('| 网表逐脚 diff |'));
  assert.ok(row, '报告必须有网表总览行');
  assert.match(row, /未验证（无计划基线）/);
  assert.doesNotMatch(row, /不通过/);
  assert.match(row, /未提供计划基线，无法判断是否符合计划/);
  assert.match(md, /总体判定：\*\*未完整验证\*\*/);
});

test('网表：差异 ⊆ 计划基线时判「已比对（符合计划）」，总体不再因网表失败', () => {
  const md = renderEcoReport(renamedNetlist(), {
    expectedNetChanges: [{ from: 'NET_A', to: 'NET_B' }],
  });
  const row = md.split('\n').find((line) => line.startsWith('| 网表逐脚 diff |'));
  assert.match(row, /已比对（符合计划）/);
  assert.doesNotMatch(row, /不通过/);
  assert.match(row, /命中 2 个引脚变化/);
  assert.match(md, /与计划基线一致/);
  assert.match(md, /总体判定：\*\*通过\*\*/, '只有符合计划的网表改动时，总体应是「通过」');
});

test('网表：出现超预期差异时判「不通过（偏离计划）」并逐条列出偏离项', () => {
  const v = renamedNetlist({
    changed: [
      { designator: 'U1', pinNumber: '1', before: 'NET_A', after: 'NET_B' },
      { designator: 'U1', pinNumber: '2', before: 'NET_A', after: 'NET_C' },
    ],
    added: [{ designator: 'U3', pinNumber: '16', net: 'NET_D' }],
  });
  const md = renderEcoReport(v, { expectedNetChanges: [{ from: 'NET_A', to: 'NET_B' }] });
  const row = md.split('\n').find((line) => line.startsWith('| 网表逐脚 diff |'));
  assert.match(row, /不通过（偏离计划）/);
  assert.match(row, /偏离计划 2 项/);
  assert.match(md, /偏离计划 2 项（计划基线 1 项网络改名，命中 1 个引脚变化）/);
  assert.match(md, /网络变化 U1\.2 NET_A → NET_C（不在计划内）/);
  assert.match(md, /新增引脚连接 U3\.16 → NET_D（不在计划内）/);
  assert.match(md, /总体判定：\*\*不通过（网表）\*\*/);
});

test('网表：传了计划基线且无任何差异时判「未改动」', () => {
  const md = renderEcoReport(renamedNetlist({ changed: [], unchanged: true }), {
    expectedNetChanges: [{ from: 'NET_A', to: 'NET_B' }],
  });
  const row = md.split('\n').find((line) => line.startsWith('| 网表逐脚 diff |'));
  assert.match(row, /未改动/);
  assert.match(md, /与计划基线一致（无差异）/);
});

test('网表：计划基线传非法值（字符串 / null）时退回“未提供基线”，不把偏离判成通过', () => {
  for (const bad of ['NET_A->NET_B', null, 42]) {
    const md = renderEcoReport(renamedNetlist(), { expectedNetChanges: bad });
    const row = md.split('\n').find((line) => line.startsWith('| 网表逐脚 diff |'));
    assert.match(row, /未验证（无计划基线）/, `基线=${JSON.stringify(bad)} 时不得判通过`);
    assert.doesNotMatch(row, /不通过/, `基线=${JSON.stringify(bad)} 时也不得判不通过`);
    assert.match(row, /未提供计划基线/);
  }
});


// ---------------------------------------------------------------------------
// 复审 Important 1：ERC 总览括注必须与门禁口径一致
// ---------------------------------------------------------------------------

test('ERC 总览括注与门禁口径一致：warn 不计入，仅展示', () => {
  const v = goodVerification({
    erc: {
      available: true,
      counts: { fatalError: 0, error: 0, warn: 5, total: 5 },
      items: [{ type: 'warn', rule: 'CHECKFLOATPIN' }],
    },
  });
  const md = renderEcoReport(v);
  const ercLine = md.split('\n').find((line) => line.startsWith('| 原理图 ERC |'));
  assert.ok(ercLine, '报告必须有 ERC 总览行');
  assert.match(ercLine, /通过/, '0 error / 5 warn 的门禁结论是“通过”');
  assert.match(ercLine, /仅计 fatalError\/error/);
  assert.match(ercLine, /warn 仅展示/);
  assert.ok(!md.includes('warning 也计入'), '旧括注必须消失，否则与门禁自相矛盾');
});

// ---------------------------------------------------------------------------
// 复审 Important 2：飞线“实测值”的完整性守卫（纯逻辑打桩）
// ---------------------------------------------------------------------------

test('飞线完整性守门：分页累加与客户端 total 不一致时降级为未验证', () => {
  const mismatch = normalizeRatlineResult({ ok: true, count: 0, clientTotal: 5, pages: 1, truncated: false });
  assert.equal(mismatch.available, false, '可能没算完的 0 不能当作实测通过');
  assert.match(mismatch.reason, /分页累加 0 条/);
  assert.match(mismatch.reason, /客户端 total 5 条/);
  assert.equal(mismatch.count, 0);
  assert.equal(mismatch.clientTotal, 5);

  const consistent = normalizeRatlineResult({ ok: true, count: 5, clientTotal: 5, pages: 2, truncated: false });
  assert.equal(consistent.available, true);
  assert.equal(consistent.count, 5);
  assert.equal(consistent.clientTotal, 5);

  const truncated = normalizeRatlineResult({ ok: true, count: 200, clientTotal: 400, pages: 200, truncated: true });
  assert.equal(truncated.available, false);
  assert.match(truncated.reason, /分页.*上限/);

  const notActive = normalizeRatlineResult({
    ok: false,
    reason: '飞线计算未在 15000ms 内进入 active（当前 inactive），计数不可信',
  });
  assert.equal(notActive.available, false);
  assert.match(notActive.reason, /active/);
});

test('报告同时写出飞线的分页累加值与客户端 total，且不写“通过”', () => {
  const md = renderEcoReport(
    goodVerification({
      drc: {
        available: true,
        categories: 0,
        total: 0,
        byType: {},
        items: [],
        ratlines: {
          available: false,
          count: 3,
          clientTotal: 5,
          pages: 2,
          truncated: false,
          // 故意不把数字写进 reason：要求报告自己把两个数摆出来，而不是只回显原因。
          reason: '飞线计数不完整',
        },
      },
    }),
  );
  const lines = md.split('\n').filter((line) => line.includes('残留飞线'));
  assert.ok(lines.length > 0);
  const section = lines.join('\n');
  assert.ok(section.includes('3'), section);
  assert.ok(section.includes('5'), section);
  assert.match(section, /分页累加 3 条/, section);
  assert.match(section, /客户端 total 5 条/, section);
  assert.ok(section.includes('未验证'));
  assert.ok(
    lines.every((line) => !line.includes('通过')),
    section,
  );
});
// ---------------------------------------------------------------------------
// 网表逐脚 diff（纯逻辑）
// ---------------------------------------------------------------------------

test('网表逐脚 diff：新增 / 消失 / 网络变化分类正确', () => {
  const before = {
    available: true,
    pins: [
      { designator: 'U1', pinNumber: '1', net: 'GND' },
      { designator: 'U1', pinNumber: '2', net: 'VCC' },
      { designator: 'U2', pinNumber: '1', net: '' },
    ],
  };
  const after = {
    available: true,
    pins: [
      { designator: 'U1', pinNumber: '1', net: 'GND' },
      { designator: 'U1', pinNumber: '2', net: '3V3' },
      { designator: 'U3', pinNumber: '1', net: 'GND' },
    ],
  };
  const d = compareNetlists(before, after);
  assert.equal(d.available, true);
  assert.equal(d.unchanged, false);
  assert.deepEqual(d.added, [{ designator: 'U3', pinNumber: '1', net: 'GND' }]);
  assert.deepEqual(d.removed, [{ designator: 'U2', pinNumber: '1', net: '' }]);
  assert.deepEqual(d.changed, [{ designator: 'U1', pinNumber: '2', before: 'VCC', after: '3V3' }]);
});

test('网表不可用时 available:false，原因同时写明改前/改后', () => {
  const d = compareNetlists(
    { available: false, reason: '未提供改前网表' },
    { available: false, reason: 'getNetlistFile 返回 undefined' },
  );
  assert.equal(d.available, false);
  assert.match(d.reason, /改前：未提供改前网表/);
  assert.match(d.reason, /改后：getNetlistFile 返回 undefined/);
  assert.equal(d.unchanged, null);
});

// ---------------------------------------------------------------------------
// 真会话复验（opt-in；必须在 os.tmpdir() 的 fixture 拷贝上跑）
//
// 共享客户端很容易被“用户开着的 EDA 窗口”或并行的其它客户端测试拖到 invoke 排队。
// 复审 Important 3 裁决：默认 skip，只有显式设置 ECO_VERIFY_REAL=1 才跑这条慢用例；
// 这样 npm test 在正常使用场景（开着 EDA 看作品）也不会挂 5 分钟或变红。
// ---------------------------------------------------------------------------

const REAL_SESSION_ENABLED = process.env.ECO_VERIFY_REAL === '1';

// 只等**本仓库 CLI 开的**会话（origin==='cli'），不等用户可见窗口；
// 上限 60s：等到就错峰跑，等不到也继续（最终是否可用由 doctor 与真实调用决定）。
async function waitForIdleCliClient(timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let sessions = [];
    try {
      const envelope = await run(['session', 'list']);
      sessions = Array.isArray(envelope.value) ? envelope.value : [];
    } catch {
      return false; // 查不到会话表就放弃协调，不影响用例本身
    }
    const busyCli = sessions.filter(
      (session) => session && session.status !== 'closed' && session.origin === 'cli',
    );
    if (busyCli.length === 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}
test('真会话：captureBefore → verify 汇总，BOM 为 UTF-16LE 实测', async (t) => {
  if (!REAL_SESSION_ENABLED) {
    t.skip(
      '真会话用例默认 skip：共享客户端可能被用户可见窗口或并行用例占用；设置 ECO_VERIFY_REAL=1 启用（见 task-6-report.md）',
    );
    return;
  }
  let env = null;
  try {
    env = await detectCli();
  } catch {
    env = null;
  }
  if (!env || !env.ok) {
    t.skip(`客户端不可用：${(env && env.reason) || '未检测到 lceda-pro'}`);
    return;
  }
  let diag;
  try {
    diag = await doctor();
  } catch {
    diag = { connected: false };
  }
  if (!diag.connected) {
    t.skip('客户端未连接（doctor connected:false）');
    return;
  }

  // 与其它测试文件的真会话错峰，避免把共享客户端压到 invoke 排队超时。
  await waitForIdleCliClient();

  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'eco-verify-test-'));
  const copy = path.join(tmp, 'board');
  fs.cpSync(path.join(FIXTURE_DIR, 'board'), copy, { recursive: true });
  const projectFile = path.join(copy, 'R1Spike.eprj3');

  // 本用例在拷贝上做**零写操作**，所以同一会话的画布就是最新状态。
  // 生产调用方在 importChanges 之后必须先 closeSession + openProject 重开再调 verify
  // （写入的新图元对网表/DRC 引擎要重开才可见），见 verify() 的 JSDoc。
  // 这里刻意只开一个会话：全套测试并行时客户端 invoke 会排队，多开一次会让其它
  // 测试文件的客户端调用超时（实测 model.test 的 90s 预算会被拖爆）。
  let session = null;
  try {
    session = await openProject(projectFile, true);
    const identity = await readIdentity(session);
    const beforeSnapshot = {
      ...(await snapshot(copy)),
      ...(await captureBefore(session, { identity })),
    };
    assert.equal(beforeSnapshot.bom.available, true, `改前 BOM 采集失败：${beforeSnapshot.bom.reason}`);
    assert.equal(beforeSnapshot.bom.encoding, 'utf-16le');
    assert.equal(beforeSnapshot.bom.rows.length, 3);
    assert.equal(beforeSnapshot.netlist.available, true, `改前网表采集失败：${beforeSnapshot.netlist.reason}`);
    assert.ok(beforeSnapshot.netlist.pins.length > 0);

    const result = await verify({
      sessionId: session,
      identity,
      beforeSnapshot,
      afterDir: copy,
    });

    assert.equal(result.geom.available, true);
    assert.equal(result.geom.unchanged, true, '未改动工程的几何哈希应保持不变');

    assert.equal(result.erc.available, true, `ERC 不可用：${result.erc.reason}`);
    assert.equal(typeof result.erc.counts.total, 'number');

    assert.equal(result.drc.available, true, `PCB DRC 不可用：${result.drc.reason}`);
    assert.equal(result.drc.ratlines.available, true, `飞线计数不可用：${result.drc.ratlines.reason}`);
    assert.equal(typeof result.drc.ratlines.count, 'number');
    assert.ok(result.drc.ratlines.count >= 0);

    assert.equal(result.bom.available, true, `BOM 不可用：${result.bom.reason}`);
    assert.equal(result.bom.encoding, 'utf-16le', '改后 BOM 必须按 UTF-16LE 实测解码');
    assert.ok(result.bom.afterCount > 0);
    assert.ok(result.bom.diff, `未做 BOM 差分：${result.bom.diffReason || ''}`);
    assert.deepEqual(result.bom.diff.added, []);
    assert.deepEqual(result.bom.diff.removed, []);
    assert.deepEqual(result.bom.diff.changed, []);
    assert.equal(result.bom.diff.dnpExcluded.beforeCount, 0);

    assert.equal(result.netlist.available, true, `网表不可用：${result.netlist.reason}`);
    assert.equal(result.netlist.unchanged, true, '未改动工程的逐脚网表应无差异');
    assert.ok(result.netlist.beforePins > 0);

    const md = renderEcoReport(result);
    assert.match(md, /未验证项/);
    assert.match(md, new RegExp(`实测 ${result.drc.ratlines.count} 条`));
  } finally {
    if (session) await closeSession(session).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2026-12-13：跑完整链路时发现的两处缺陷，各补一条用例锁住
// ---------------------------------------------------------------------------

test('renderEcoReport 只给聚合计数、没给逐条明细时，不得声称「无违规项」', () => {
  const md = renderEcoReport(
    goodVerification({
      erc: { available: true, counts: { fatalError: 0, error: 2, warn: 1, total: 3 }, items: [] },
      drc: {
        available: true,
        categories: 2,
        total: 7,
        byType: {},
        items: [],
        ratlines: { available: true, count: 0, pages: 1, truncated: false },
      },
    }),
  );

  const detail = md.slice(md.indexOf('## 明细'));
  assert.ok(!detail.includes('无违规项'), '聚合计数非零时明细区不得写「无违规项」');
  assert.match(detail, /违规条目 2 项（未采集逐条明细）/);
  assert.match(detail, /违规条目 7 条（未采集逐类明细）/);
  assert.match(md, /不通过/);

  // 反例：真的没有违规时仍要写「无违规项」，否则新分支会把「干净」也写成「未采集」。
  const clean = renderEcoReport(goodVerification());
  assert.match(clean.slice(clean.indexOf('## 明细')), /无违规项/);
});

function enetText(pinField) {
  const doc = { components: {} };
  for (let c = 0; c < 2; c += 1) {
    const designator = `U${c + 1}`;
    const pinInfoMap = {};
    for (let p = 1; p <= 3; p += 1) {
      pinInfoMap[String(p)] = { [pinField]: String(p), pinName: `P${p}`, net: `N${c}${p}` };
    }
    doc.components[designator] = { props: { Designator: designator }, pinInfoMap };
  }
  return JSON.stringify(doc);
}

test('parseNetlistText 兼容 .enet 引脚的 number 与 pinNumber 两种字段名', () => {
  const byNumber = parseNetlistText(enetText('number'));
  const byPinNumber = parseNetlistText(enetText('pinNumber'));

  assert.equal(byNumber.available, true);
  assert.equal(byPinNumber.available, true);
  assert.equal(byNumber.pins.length, 6, '两种字段名都必须解析出全部引脚');
  assert.deepEqual(byNumber.pins, byPinNumber.pins);
  assert.deepEqual(byNumber.pins[0], { designator: 'U1', pinNumber: '1', net: 'N01' });

  // number 优先：两个字段同时存在时以 number 为准（实测格式是主口径）。
  const doc = JSON.parse(enetText('number'));
  doc.components.U1.pinInfoMap['1'].pinNumber = '99';
  const both = parseNetlistText(JSON.stringify(doc));
  assert.equal(both.pins.filter((pin) => pin.designator === 'U1').length, 3);
  assert.equal(both.pins.some((pin) => pin.pinNumber === '99'), false);
  assert.equal(both.pins.some((pin) => pin.designator === 'U1' && pin.pinNumber === '1'), true);
});