'use strict';

// Task 4：L1 工程模型读取（原理图器件 + 引脚几何 + PCB 走线/过孔/板框）
//
// 约定与 Task 3 一致：
//  - 纯逻辑（返回结构契约、坐标有限性校验、圆弧离散）永不 skip；
//  - 需要嘉立创EDA客户端的用例在 detectCli().ok === false 时 t.skip 跳过，
//    没装客户端的机器上 `npm test` 仍然全绿；
//  - 同一个工程只 open 一次（open/close 会话各约数秒），用例共享同一个模型结果；
//  - 绝对不原地 open fixtures/board（.eprj3 两向同步，客户端保存会把改动写回仓库），
//    一律在 os.tmpdir() 下的拷贝上读，末尾用摘要断言仓库 fixture 未被回写。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  readProject,
  readIdentity,
  readComponent,
  readPinGeometry,
  assertModelShape,
  requireFiniteNumber,
  arcToSegments,
  buildTracks,
} = require('../src/model/project');
const { detectCli, openProject, closeSession } = require('../src/client/cli');

// 真会话门控：与 test/execute.test.js 同一写法，必须先于任何 detectCli / openProject / 等待。
// 默认 npm test 不打开任何客户端；需要读 fixture 时设 ECO_REAL_SESSION=1。
const REAL_SESSION_ENABLED = process.env.ECO_REAL_SESSION === '1';

function skipRealSession(t) {
  if (REAL_SESSION_ENABLED) return false;
  t.skip(
    '真会话用例默认 skip：共享客户端可能被用户可见窗口或并行用例占用；设置 ECO_REAL_SESSION=1 启用（见 task-8-report.md）',
  );
  return true;
}

const FIXTURE_DIR = path.join(__dirname, '..', 'fixtures', 'board');

// 复审修复 2：fixtures/board 是**提交进仓库**的基线工程，后面的端到端用例还要拿它当基准。
// .eprj3 是两向同步的目录工程（编辑器保存会写盘、磁盘改动会被重新读取），所以
// 绝不原地 open —— 一律先拷到 os.tmpdir() 下的临时目录，再在拷贝上读。
// 清理沿用 test/execute.test.js 的既有约定：模块级 tempRoots + process.on('exit')。
const tempRoots = [];

process.on('exit', () => {
  for (const root of tempRoots) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* 进程退出阶段清不掉也不影响结果 */
    }
  }
});

// 整个文件共用一份临时拷贝：客户端会对每个打开的 folder 挂文件监听，
// 反复新建/删除临时工程会把监听拖垮（结论见 test/execute.test.js）。
let tempProject = null;

// 同步建好拷贝再返回；调用方拿到的一定是已经存在的目录。
function tempFixtureDir() {
  if (!tempProject) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eco-copilot-model-'));
    const dir = path.join(root, 'board');
    fs.cpSync(FIXTURE_DIR, dir, { recursive: true });
    tempRoots.push(root);
    tempProject = { root, dir, projectFile: path.join(dir, 'R1Spike.eprj3') };
  }
  return tempProject;
}

// detectCli 会 spawn 一次 --help，测试内缓存。
let cachedEnv = null;
async function clientEnv() {
  if (!cachedEnv) cachedEnv = await detectCli();
  return cachedEnv;
}

// readProject 一次打开工程约十秒，共享同一个 Promise；失败后清空以便重试。
// 注意：拷贝必须先于 readProject 存在，readProject 打开的是临时拷贝而不是 fixtures/board。
let modelPromise = null;
function model() {
  if (!modelPromise) {
    const project = tempFixtureDir();
    modelPromise = readProject(project.dir).catch((e) => {
      modelPromise = null;
      throw e;
    });
  }
  return modelPromise;
}

// ---------------------------------------------------------------------------
// 闭环断言用：fixtures/board 的整目录摘要
//
// 相对路径 + 大小 + mtime + 内容 sha256 逐文件列出后再整体 sha256。
// 客户端只要往仓库 fixture 里写过（哪怕是内容不变的 touch），摘要就会变。
// ---------------------------------------------------------------------------

function fixturesDigest() {
  const lines = [];
  const walk = (dir, prefix) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
        continue;
      }
      const stat = fs.statSync(full);
      const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      lines.push(`${rel}\t${stat.size}\t${Math.round(stat.mtimeMs)}\t${hash}`);
    }
  };
  walk(FIXTURE_DIR, '');
  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
}

// 模块加载时（任何用例跑之前）记下基线。
const FIXTURES_DIGEST_BEFORE = fixturesDigest();

// ---------------------------------------------------------------------------
// 纯逻辑：readProject 的返回结构契约（完全不碰客户端）
// ---------------------------------------------------------------------------

test('readProject 返回结构契约：合法模型通过，缺字段被点名拒绝', () => {
  const ok = {
    components: [
      {
        designator: 'U1',
        primitiveId: 'p1',
        name: 'MCU8_SO8',
        symbol: 'MCU8',
        device: 'dev',
        footprint: 'SO8',
        uniqueId: 'gge1',
        x: 0,
        y: 0,
        rotation: 0,
        pins: [
          { pinId: 'p1-e1', pinNumber: '1', pinName: 'P1', x: 1, y: 2, side: 'left', length: 10 },
        ],
      },
    ],
    tracks: [{ netName: '', layer: 1, x1: 0, y1: 0, x2: 10, y2: 0, width: 6 }],
    vias: [{ netName: '', x: 5, y: 5 }],
    boardOutline: { x0: 0, y0: 0, x1: 100, y1: 80 },
    identity: { projectId: 'uuid', schematicName: 'S1', pageName: 'P1' },
  };
  assert.doesNotThrow(() => assertModelShape(ok));

  // 缺 tracks：错误消息必须点名 tracks，而不是笼统的“结构不对”。
  const missing = { ...ok };
  delete missing.tracks;
  assert.throws(() => assertModelShape(missing), /tracks/);

  // 板框坐标不是有限数（NaN 会让下游障碍静默消失）：必须点名 boardOutline.x1。
  const nan = { ...ok, boardOutline: { ...ok.boardOutline, x1: Number.NaN } };
  assert.throws(() => assertModelShape(nan), /boardOutline\.x1/);

  // 器件缺引脚数组：点名 components[0].pins。
  const noPins = { ...ok, components: [{ ...ok.components[0], pins: undefined }] };
  assert.throws(() => assertModelShape(noPins), /components\[0\]\.pins/);
});

// ---------------------------------------------------------------------------
// 纯逻辑：坐标有限性校验（下游 buildObstaclesFromProject 的生命线）
// ---------------------------------------------------------------------------

test('requireFiniteNumber 对 null/undefined/NaN/字符串显式抛错并点名字段', () => {
  assert.equal(requireFiniteNumber(0, 'x1'), 0);
  assert.equal(requireFiniteNumber(-12.5, 'y'), -12.5);

  for (const bad of [null, undefined, Number.NaN, '3', Infinity]) {
    assert.throws(
      () => requireFiniteNumber(bad, 'track[2].x1'),
      /track\[2\]\.x1/,
      `应拒绝 ${String(bad)}`,
    );
  }
  // 错误消息要带上不合法值的类型，便于定位是谁给了脏数据。
  assert.throws(() => requireFiniteNumber(null, 'x1'), /null/);
  assert.throws(() => requireFiniteNumber(undefined, 'y2'), /undefined/);
  assert.throws(() => requireFiniteNumber(Number.NaN, 'width'), /NaN/);
});

// ---------------------------------------------------------------------------
// 纯逻辑：圆弧离散（弧线也是导线，不能只取弦）
// ---------------------------------------------------------------------------

test('arcToSegments 把 90° 圆弧离散成连续线段，端点精确且带出弧度', () => {
  const segs = arcToSegments(
    { netName: 'N1', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, angle: 90, width: 6 },
    15,
  );

  assert.ok(segs.length > 1, '90° 圆弧应离散成多段');
  assert.equal(segs[0].x1, 0);
  assert.equal(segs[0].y1, 0);
  assert.equal(segs[segs.length - 1].x2, 100);
  assert.equal(segs[segs.length - 1].y2, 0);

  // 相邻段首尾相接（不得有断口）。
  for (let i = 1; i < segs.length; i += 1) {
    assert.equal(segs[i].x1, segs[i - 1].x2);
    assert.equal(segs[i].y1, segs[i - 1].y2);
  }
  // 全部分量有限，且直线段字段齐全。
  for (const s of segs) {
    assert.equal(s.netName, 'N1');
    assert.equal(s.layer, 1);
    assert.equal(s.width, 6);
    for (const k of ['x1', 'y1', 'x2', 'y2']) assert.ok(Number.isFinite(s[k]), `${k} 应为有限数`);
  }

  // 中点离弦的最远距离（矢高）应约 20.7mil：只取弦会得到 0，说明确实描出了弧度。
  // 方向已用真实客户端校验过：+90°（CCW）圆弧从 (0,0) 到 (100,0) 时凸向 -Y，
  // 与 pcb_Primitive.getPrimitivesBBox 给出的包围盒一致（见 task-4-report.md）。
  const minY = Math.min(...segs.map((s) => Math.min(s.y1, s.y2)));
  assert.ok(minY < -15 && minY > -25, `矢高应约 -20.7mil（凸向 -Y），实际 ${minY}`);
});

test('arcToSegments 在角度为 0 或端点重合时退化成一条弦，不产生 NaN', () => {
  const flat = arcToSegments({ netName: '', layer: 1, x1: 0, y1: 0, x2: 50, y2: 0, angle: 0, width: 6 }, 15);
  assert.equal(flat.length, 1);
  assert.deepEqual(flat[0], { netName: '', layer: 1, x1: 0, y1: 0, x2: 50, y2: 0, width: 6 });

  const degenerate = arcToSegments({ netName: '', layer: 1, x1: 10, y1: 10, x2: 10, y2: 10, angle: 90, width: 6 }, 15);
  assert.equal(degenerate.length, 1);
  assert.ok(Number.isFinite(degenerate[0].x2));
});

// ---------------------------------------------------------------------------
// 纯逻辑：raw → tracks / vias 变换（硬约束"Line+Arc 都是导线"的自动化回归保护）
// ---------------------------------------------------------------------------

test('buildTracks：1 条铜线 + 1 段 90° 铜弧 ⇒ 7 段，接点首尾相接且坐标全有限', () => {
  const lines = [{ netName: 'N1', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 6 }];
  // 弧接着直线终点：(100,0) → (200,0)，+90° 应凸向 −Y（与 API bbox 校验过的方向一致）
  const arcs = [{ netName: 'A1', layer: 1, x1: 100, y1: 0, x2: 200, y2: 0, angle: 90, width: 6 }];
  const { tracks, vias } = buildTracks({ lines, arcs, vias: [{ netName: 'V1', x: 10, y: 20 }] });

  assert.equal(tracks.length, 7, 'Line 1 段 + 90° 弧按 15° 离散 6 段');
  assert.deepEqual(vias, [{ netName: 'V1', x: 10, y: 20 }]);

  // 第 0 段是铜线本身（字段与输入逐一对应，不被改写）
  assert.deepEqual(tracks[0], {
    netName: 'N1',
    layer: 1,
    x1: 0,
    y1: 0,
    x2: 100,
    y2: 0,
    width: 6,
  });

  // 弧在直线终点处接上，随后每段首尾相接，最后一段落到弧终点
  assert.equal(tracks[1].x1, 100);
  assert.equal(tracks[1].y1, 0);
  for (let i = 2; i < tracks.length; i += 1) {
    assert.equal(tracks[i].x1, tracks[i - 1].x2, `第 ${i} 段起点应接第 ${i - 1} 段终点`);
    assert.equal(tracks[i].y1, tracks[i - 1].y2, `第 ${i} 段起点应接第 ${i - 1} 段终点`);
  }
  assert.equal(tracks[6].x2, 200);
  assert.equal(tracks[6].y2, 0);

  // 所有交付给下游的分量必须有限（Line 与 Arc 两路都要查）
  for (const t of tracks) {
    assert.equal(t.netName === 'N1' || t.netName === 'A1', true);
    for (const k of ['layer', 'x1', 'y1', 'x2', 'y2', 'width']) {
      assert.ok(Number.isFinite(t[k]), `${k} 应为有限数`);
    }
  }

  // 弧确实被描成弧、不是只留一根弦：矢高约 −20.7mil
  const minY = Math.min(...tracks.slice(1).map((t) => Math.min(t.y1, t.y2)));
  assert.ok(minY < -15 && minY > -25, `弧矢高应约 −20.7mil，实际 ${minY}`);
});

test('buildTracks：非铜层图元（丝印 3 / 元件外形 48 / 板框 11 / 底层阻焊 4）被丢弃', () => {
  const at = { x1: 0, y1: 0, x2: 10, y2: 0, width: 6 };
  const lines = [
    { netName: '', layer: 3, ...at },
    { netName: '', layer: 48, ...at },
    { netName: '', layer: 11, ...at },
    { netName: '', layer: 2, ...at }, // 底层铜，保留
    { netName: '', layer: 15, ...at }, // 内层 1，保留
  ];
  const arcs = [{ netName: '', layer: 4, ...at, angle: 90 }];
  const { tracks } = buildTracks({ lines, arcs, vias: [] });

  assert.deepEqual(tracks.map((t) => t.layer), [2, 15]);
});

test('buildTracks：lines/arcs/vias 全空（或客户端返回 null）时返回空数组', () => {
  assert.deepEqual(buildTracks({ lines: [], arcs: [], vias: [] }), { tracks: [], vias: [] });
  assert.deepEqual(buildTracks({ lines: null, arcs: null, vias: null }), { tracks: [], vias: [] });
  assert.deepEqual(buildTracks({}), { tracks: [], vias: [] });
});

test('buildTracks：坐标有 NaN 时抛出并点名字段，不静默产出坏走线', () => {
  const lines = [{ netName: '', layer: 1, x1: 0, y1: 0, x2: Number.NaN, y2: 0, width: 6 }];
  assert.throws(() => buildTracks({ lines, arcs: [], vias: [] }), /lines\[0\]\.x2/);
});

// ---------------------------------------------------------------------------
// 需要客户端：fixture 上的真实读取
// ---------------------------------------------------------------------------

test('读出三个器件且位号正确', async (t) => {
  if (skipRealSession(t)) return;
  const env = await clientEnv();
  if (!env.ok) return t.skip('未检测到嘉立创EDA客户端');
  const m = await model();
  const refs = m.components.map((c) => c.designator).sort();
  assert.deepEqual(refs, ['U1', 'U2', 'U3']);
});

test('U1 有 8 个引脚，U3 有 16 个', async (t) => {
  if (skipRealSession(t)) return;
  const env = await clientEnv();
  if (!env.ok) return t.skip('未检测到嘉立创EDA客户端');
  const m = await model();
  const byRef = Object.fromEntries(m.components.map((c) => [c.designator, c]));
  assert.equal(byRef.U1.pins.length, 8);
  assert.equal(byRef.U3.pins.length, 16);
});

test('读出 uniqueId 且形如 gge<N>', async (t) => {
  if (skipRealSession(t)) return;
  const env = await clientEnv();
  if (!env.ok) return t.skip('未检测到嘉立创EDA客户端');
  const m = await model();
  for (const c of m.components) assert.match(c.uniqueId, /^gge\d+$/);
});

test('重建后的 fixture 前提成立：U1=MCU8_SO8，U2=MCU8B_SO8，U3=MCU16_SO16', async (t) => {
  if (skipRealSession(t)) return;
  const env = await clientEnv();
  if (!env.ok) return t.skip('未检测到嘉立创EDA客户端');
  const m = await model();
  const byRef = Object.fromEntries(m.components.map((c) => [c.designator, c]));
  assert.equal(byRef.U1.name, 'MCU8_SO8');
  assert.equal(byRef.U1.symbol, 'MCU8');
  assert.equal(byRef.U1.footprint, 'SO8');
  assert.equal(byRef.U2.name, 'MCU8B_SO8');
  assert.equal(byRef.U2.symbol, 'MCU8B');
  assert.equal(byRef.U3.name, 'MCU16_SO16');
  assert.equal(byRef.U3.symbol, 'MCU16');
  assert.equal(byRef.U3.footprint, 'SO16');
});

test('器件坐标与引脚几何都是有限数，且引脚带 side/length', async (t) => {
  if (skipRealSession(t)) return;
  const env = await clientEnv();
  if (!env.ok) return t.skip('未检测到嘉立创EDA客户端');
  const m = await model();
  for (const c of m.components) {
    for (const k of ['x', 'y', 'rotation']) assert.ok(Number.isFinite(c[k]), `${c.designator}.${k}`);
    for (const p of c.pins) {
      for (const k of ['x', 'y', 'length']) assert.ok(Number.isFinite(p[k]), `${c.designator}.${p.pinNumber}.${k}`);
      assert.ok(['left', 'right', 'top', 'bottom', 'unknown'].includes(p.side), `${p.side} 应是已知边`);
      assert.equal(typeof p.pinId, 'string');
      assert.equal(typeof p.pinNumber, 'string');
      assert.equal(typeof p.pinName, 'string');
    }
  }
  // 引脚应当落在器件锚点附近的合理范围（fixture 中引脚长 10mil、间距 30mil）。
  const u1 = m.components.find((c) => c.designator === 'U1');
  assert.equal(u1.x, 200);
  assert.equal(u1.y, -400);
});

test('readBoard 读出板框（4000x3000mil，含 10mil 线宽外扩）且走线/过孔为空数组', async (t) => {
  if (skipRealSession(t)) return;
  const env = await clientEnv();
  if (!env.ok) return t.skip('未检测到嘉立创EDA客户端');
  const m = await model();
  const o = m.boardOutline;
  for (const k of ['x0', 'y0', 'x1', 'y1']) assert.ok(Number.isFinite(o[k]));
  assert.ok(o.x1 - o.x0 > 4000 && o.x1 - o.x0 < 4020, `板宽应约 4010mil，实际 ${o.x1 - o.x0}`);
  assert.ok(o.y1 - o.y0 > 3000 && o.y1 - o.y0 < 3020, `板高应约 3010mil，实际 ${o.y1 - o.y0}`);
  assert.ok(o.x0 < 0 && o.y0 < 0, '板框应含线宽外扩（左上角为负）');
  // fixture 刻意不含铜：这里必须是"真的空"，不能只验类型（Array.isArray 会给假覆盖）。
  assert.deepEqual(m.tracks, []);
  assert.deepEqual(m.vias, []);
});

test('readProject 的 identity 指向 R1Spike 的 S1/P1', async (t) => {
  if (skipRealSession(t)) return;
  const env = await clientEnv();
  if (!env.ok) return t.skip('未检测到嘉立创EDA客户端');
  const m = await model();
  assert.equal(typeof m.identity.projectId, 'string');
  assert.ok(m.identity.projectId.length >= 8, 'projectId 应是工程 UUID');
  assert.equal(m.identity.schematicName, 'S1');
  assert.equal(m.identity.pageName, 'P1');
});

test('单器件入口：readIdentity / readComponent / readPinGeometry 与批量结果一致', async (t) => {
  if (skipRealSession(t)) return;
  const env = await clientEnv();
  if (!env.ok) return t.skip('未检测到嘉立创EDA客户端');

  const m = await model();
  const u1 = m.components.find((c) => c.designator === 'U1');

  const sessionId = await openProject(tempFixtureDir().projectFile, true);
  try {
    const identity = await readIdentity(sessionId);
    assert.equal(identity.schematicName, 'S1');
    assert.equal(identity.pageName, 'P1');

    const one = await readComponent(sessionId, identity, 'U1');
    assert.equal(one.designator, 'U1');
    assert.equal(one.primitiveId, u1.primitiveId);
    assert.equal(one.uniqueId, u1.uniqueId);
    assert.equal(one.name, 'MCU8_SO8');
    assert.equal(one.footprint, 'SO8');
    assert.equal(one.pins.length, 8);

    const pins = await readPinGeometry(sessionId, identity, u1.primitiveId);
    assert.equal(pins.length, 8);
    assert.deepEqual(
      pins.map((p) => [p.pinNumber, p.pinName, p.x, p.y, p.side, p.length]),
      u1.pins.map((p) => [p.pinNumber, p.pinName, p.x, p.y, p.side, p.length]),
    );
  } finally {
    await closeSession(sessionId);
  }
});

// ---------------------------------------------------------------------------
// 闭环：本文件读完 fixture 之后，仓库里的 fixtures/board 必须一个字节都没变
//
// 这是对上面"只在 os.tmpdir() 拷贝上读"的自证：.eprj3 是两向同步的目录工程，
// 一旦有人在仓库 fixture 上原地 open，客户端保存时就会把改动写回仓库，
// 直接污染后续端到端用例的基线。摘要基线在模块加载时（任何 open 之前）记录，
// 这里在所有真实读取都跑完之后重算。
// ---------------------------------------------------------------------------

test('闭环：读完 fixture 后仓库里的 fixtures/board 未被客户端回写', async (t) => {
  // 默认（未开门控）不探测客户端、不开会话：本用例只校验摘要基线自洽，不 spawn 任何进程。
  if (!REAL_SESSION_ENABLED) {
    t.diagnostic('未开 ECO_REAL_SESSION 门控：不探测客户端，仅校验 fixtures 摘要基线自洽');
  } else {
    const env = await clientEnv();
    // 客户端可用时，先确保真实读取确实发生过（读取发生在临时拷贝上）。
    if (env.ok) await model();
  }

  const after = fixturesDigest();
  // 把两个摘要打进报告：相等才是"仓库 fixture 没被回写"的直接证据。
  t.diagnostic(`fixtures/board digest before=${FIXTURES_DIGEST_BEFORE}`);
  t.diagnostic(`fixtures/board digest after =${after}`);
  assert.equal(
    after,
    FIXTURES_DIGEST_BEFORE,
    `fixtures/board 在测试期间被改动了：before=${FIXTURES_DIGEST_BEFORE} after=${after}`,
  );
});
