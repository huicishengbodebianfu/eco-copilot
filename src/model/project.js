'use strict';

// ---------------------------------------------------------------------------
// Task 4：L1 工程模型读取
//
// 目标：把一个 .eprj3 工程读成纯数据模型（器件 + 引脚几何 + 走线/过孔/板框），
// 供 Task 5 的换型改版与 TC3 的可布通性预判使用。
//
// 实现要点（都是本机实测出来的环境事实，改动前请先读这一段）：
//  1. `open` 之后工程树是异步加载的：立刻调 `getCurrentProjectInfo()` /
//     `getAllSchematicsInfo()` 会拿到 `undefined`。必须 `dmt_Project.waitForReady()`
//     再读；就绪前 `waitForReady()` 也可能先返回 false，所以要轮询到读得出 projectId 为止。
//  2. 画布类接口（`sch_PrimitiveComponent.getAll` / `pcb_PrimitiveLine.getAll` …）
//     必须先把对应文档 `dmt_EditorControl.openDocument()` + `waitForDocumentReady()`，
//     否则内部会在空表上 `.map` 而抛 `Cannot read properties of null (reading 'map')`
//     ——这个报错与"工程里没有图元"无关，纯粹是文档没打开。
//  3. Source 系列接口（`sch_SourcePrimitiveComponent.get` / `sch_SourcePin.getGeometry`）
//     不需要打开文档，但器件枚举没有 Source 版接口，设计位号只能从画布 `getAll` 拿。
//  4. 板框不是 Line，而是 `pcb_PrimitivePolyline`（layer 11，polyType BOARD_OUTLINE）；
//     只用 Line/Arc 取板框会得到空集。板框包围盒用 `pcb_Primitive.getPrimitivesBBox`
//     取（已含线宽外扩），避免自己解析 R/P 多边形时漏掉弧线。
//  5. 弧线（`pcb_PrimitiveArc`）也是导线：本模块把它按 ≤15° 离散成连续直线段并入 tracks，
//     下游栅格化只认直线段，直接丢弧等于漏铜。
//  6. 所有交给下游的坐标统一过 `requireFiniteNumber`：NaN/null 必须当场炸掉，
//     否则 `buildObstaclesFromProject` 会把该障碍静默丢掉、把"不可行"误判成"可行"。
//
// 会话生命周期：每个 `openProject` 都配 `closeSession`，用 `try/finally` 保证释放。
// 会话内执行的代码一律写成临时文件再用 `--code-file` 传入（Windows 命令行约 32KB 上限）。
// ---------------------------------------------------------------------------

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openProject, closeSession, invoke } = require('../client/cli');

const PROJECT_EXTENSIONS = ['.eprj3', '.eprj2', '.eprj'];
const READY_TIMEOUT_MS = 30000;
const READY_POLL_MS = 300;
const INVOKE_TIMEOUT_MS = 90000;
// 板框层（EPCB_LayerId.BOARD_OUTLINE）。
const BOARD_OUTLINE_LAYER = 11;
// 铜箔层：顶层 1、底层 2、内层 15..44（INNER_1..INNER_30）。
const INNER_LAYER_MIN = 15;
const INNER_LAYER_MAX = 44;
// 圆弧离散步长（度）。15° 一段在 4000x3000mil 的板上误差远小于栅格。
const ARC_STEP_DEGREES = 15;
const MODEL_KEYS = ['components', 'tracks', 'vias', 'boardOutline', 'identity'];

// ---------------------------------------------------------------------------
// 坐标与结构校验
// ---------------------------------------------------------------------------

// 把任何非有限数（null/undefined/NaN/Infinity/字符串）挡在下游之前，并在错误里点名字段。
function requireFiniteNumber(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    const shown = value === null ? 'null' : value === undefined ? 'undefined' : String(value);
    throw new Error(`MODEL_BAD_COORDINATE: ${field} 必须是有限数，实际收到 ${shown}（${typeof value}）`);
  }
  return value;
}

function requireNonEmptyString(value, field) {
  if (typeof value !== 'string' || !value) {
    throw new Error(`MODEL_SHAPE: ${field} 必须是非空字符串，实际收到 ${JSON.stringify(value)}`);
  }
  return value;
}

// readProject 的返回结构自检：坐标必须有限、字符串必须非空、数组字段必须存在。
// 供测试在不碰客户端的情况下断言"返回结构契约"。
function assertModelShape(model) {
  if (!model || typeof model !== 'object' || Array.isArray(model)) {
    throw new Error('MODEL_SHAPE: readProject 的返回值必须是对象');
  }
  for (const key of MODEL_KEYS) {
    if (!(key in model)) throw new Error(`MODEL_SHAPE: 缺少字段 ${key}`);
  }
  for (const key of ['components', 'tracks', 'vias']) {
    if (!Array.isArray(model[key])) throw new Error(`MODEL_SHAPE: ${key} 必须是数组`);
  }

  requireNonEmptyString(model.identity.projectId, 'identity.projectId');
  requireNonEmptyString(model.identity.schematicName, 'identity.schematicName');
  requireNonEmptyString(model.identity.pageName, 'identity.pageName');

  for (const k of ['x0', 'y0', 'x1', 'y1']) requireFiniteNumber(model.boardOutline[k], `boardOutline.${k}`);

  model.components.forEach((c, i) => {
    if (!c || typeof c !== 'object') throw new Error(`MODEL_SHAPE: components[${i}] 必须是对象`);
    for (const k of ['designator', 'primitiveId', 'uniqueId']) {
      requireNonEmptyString(c[k], `components[${i}].${k}`);
    }
    for (const k of ['x', 'y', 'rotation']) requireFiniteNumber(c[k], `components[${i}].${k}`);
    if (!Array.isArray(c.pins)) throw new Error(`MODEL_SHAPE: components[${i}].pins 必须是数组`);
    c.pins.forEach((p, j) => {
      const at = `components[${i}].pins[${j}]`;
      for (const k of ['pinId', 'pinNumber', 'side']) requireNonEmptyString(p[k], `${at}.${k}`);
      if (typeof p.pinName !== 'string') throw new Error(`MODEL_SHAPE: ${at}.pinName 必须是字符串`);
      for (const k of ['x', 'y', 'length']) requireFiniteNumber(p[k], `${at}.${k}`);
    });
  });

  model.tracks.forEach((tr, i) => {
    for (const k of ['layer', 'x1', 'y1', 'x2', 'y2', 'width']) {
      requireFiniteNumber(tr[k], `tracks[${i}].${k}`);
    }
  });

  model.vias.forEach((v, i) => {
    for (const k of ['x', 'y']) requireFiniteNumber(v[k], `vias[${i}].${k}`);
  });

  return model;
}

// ---------------------------------------------------------------------------
// 圆弧离散（纯函数，便于离线测试）
// ---------------------------------------------------------------------------

// PCB 圆弧只给起点/终点/带符号扫掠角。按弦长和扫掠角反算圆心，再按步长切段。
// 约定：角度为正时逆时针（CCW），圆心落在弦的左侧法线方向。
function arcToSegments(arc, stepDegrees = ARC_STEP_DEGREES) {
  const x1 = requireFiniteNumber(arc.x1, 'arc.x1');
  const y1 = requireFiniteNumber(arc.y1, 'arc.y1');
  const x2 = requireFiniteNumber(arc.x2, 'arc.x2');
  const y2 = requireFiniteNumber(arc.y2, 'arc.y2');
  const angle = requireFiniteNumber(arc.angle, 'arc.angle');
  const layer = requireFiniteNumber(arc.layer, 'arc.layer');
  const width = requireFiniteNumber(arc.width, 'arc.width');
  const netName = arc.netName == null ? '' : String(arc.netName);
  const base = { netName, layer, x1, y1, x2, y2, width };

  const chord = Math.hypot(x2 - x1, y2 - y1);
  // 0° 圆弧或端点重合：退化成一个直线段，绝不产生 NaN。
  if (angle === 0 || chord === 0) return [base];

  const theta = (angle * Math.PI) / 180;
  const half = Math.abs(theta) / 2;
  const radius = chord / (2 * Math.sin(half));
  const offset = radius * Math.cos(half); // 圆心到弦中点的距离
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  const dx = (x2 - x1) / chord;
  const dy = (y2 - y1) / chord;
  // 弦方向的左法线
  const nx = -dy;
  const ny = dx;
  const side = theta > 0 ? 1 : -1;
  const cx = mx + side * offset * nx;
  const cy = my + side * offset * ny;

  const startAngle = Math.atan2(y1 - cy, x1 - cx);
  const step = Number.isFinite(stepDegrees) && stepDegrees > 0 ? stepDegrees : ARC_STEP_DEGREES;
  const steps = Math.max(1, Math.ceil(Math.abs(angle) / step));

  const segments = [];
  let prevX = x1;
  let prevY = y1;
  for (let i = 1; i <= steps; i += 1) {
    const last = i === steps;
    const a = startAngle + theta * (i / steps);
    const px = last ? x2 : cx + radius * Math.cos(a);
    const py = last ? y2 : cy + radius * Math.sin(a);
    segments.push({ netName, layer, x1: prevX, y1: prevY, x2: px, y2: py, width });
    prevX = px;
    prevY = py;
  }
  return segments;
}

// ---------------------------------------------------------------------------
// 会话内执行的代码（写成临时文件后用 --code-file 传入）
// ---------------------------------------------------------------------------

const PRELUDE = [
  "const sleep = (ms) => new Promise((r) => eda.sys_Timer.setTimeoutTimer('eco-model-' + Math.random(), ms, r));",
  'const deadline = (ms) => Date.now() + ms;',
  'const waitProject = async (timeoutMs) => {',
  '  const until = deadline(timeoutMs);',
  '  while (Date.now() < until) {',
  '    try { await eda.dmt_Project.waitForReady(); } catch (e) { /* 工程切换中，下一轮重试 */ }',
  '    const info = await eda.dmt_Project.getCurrentProjectInfo();',
  '    if (info && info.uuid) return info;',
  '    await sleep(300);',
  '  }',
  "  throw new Error('PROJECT_NOT_READY: ' + timeoutMs + 'ms 内没有读到当前工程信息');",
  '};',
  'const openPage = async (pageUuid, label) => {',
  '  const tab = await eda.dmt_EditorControl.openDocument(pageUuid);',
  "  if (!tab) throw new Error('DOC_OPEN_FAILED: ' + label + ' 打开失败');",
  '  const until = deadline(30000);',
  '  while (Date.now() < until) {',
  '    if (await eda.dmt_EditorControl.waitForDocumentReady(tab, 5000)) return tab;',
  '    await sleep(300);',
  '  }',
  "  throw new Error('DOC_NOT_READY: ' + label + ' 30s 内未就绪');",
  '};',
].join('\n');

const IDENTITY_CODE = `${PRELUDE}
const info = await waitProject(30000);
const schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
if (!schematics || !schematics.length) throw new Error('IDENTITY_FAILED: 工程内没有原理图');
// 多原理图 / 多图页：v1 只读第一个原理图的第一页，继续跑会静默读一半工程。
// 与其给出一个“看起来完整”的模型，不如在这里快速失败并列出发现的名字。
const describe = (s) => {
  const pages = (s.page || []).map((p) => p.name).filter(Boolean);
  return s.name + '/' + (pages.length ? pages.join('、') : '（无图页）');
};
if (schematics.length > 1 || (schematics[0].page || []).length > 1) {
  throw new Error(
    'MODEL_UNSUPPORTED_MULTI_PAGE: v1 只支持单原理图单图页的工程，实际发现 ' +
      schematics.length + ' 个原理图：' + schematics.map(describe).join('；'),
  );
}
const schematic = schematics[0];
const page = schematic.page && schematic.page[0];
if (!page) throw new Error('IDENTITY_FAILED: 原理图 ' + schematic.name + ' 没有图页');
return { projectId: info.uuid, schematicName: schematic.name, pageName: page.name };
`;

const COMPONENTS_CODE = `${PRELUDE}
const identity = __CLI__.args;
const only = Array.isArray(identity.designators) ? identity.designators : null;
const schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
let pageUuid = null;
for (const schematic of schematics || []) {
  if (schematic.name !== identity.schematicName) continue;
  for (const page of schematic.page || []) {
    if (page.name === identity.pageName) pageUuid = page.uuid;
  }
}
if (!pageUuid) {
  throw new Error('COMPONENTS_FAILED: 找不到图页 ' + identity.schematicName + '/' + identity.pageName);
}
// 画布 getAll 只用来拿位号清单与符号/封装名；几何与属性以 Source 接口为准。
await openPage(pageUuid, identity.schematicName + '/' + identity.pageName);
const canvas = (await eda.sch_PrimitiveComponent.getAll()) || [];
const names = {};
for (const raw of canvas) {
  let designator = '';
  try { designator = raw.getState_Designator() || ''; } catch (e) { designator = ''; }
  if (!designator) continue;
  let symbolName = '';
  let footprintName = '';
  try {
    const symbol = raw.getState_Symbol();
    symbolName = (symbol && symbol.name) || '';
    const footprint = raw.getState_Footprint();
    footprintName = (footprint && footprint.name) || '';
  } catch (e) { /* 取不到名字就退回属性里的 UUID */ }
  names[designator] = { symbol: symbolName, footprint: footprintName };
}
const designators = (only || Object.keys(names)).filter((d) => !!names[d]).sort();

const out = [];
for (const designator of designators) {
  const got = await eda.sch_SourcePrimitiveComponent.get({
    projectId: identity.projectId,
    schematicName: identity.schematicName,
    pageName: identity.pageName,
    designator,
  });
  if (!got || !got.ok) {
    const code = got && got.error && got.error.code ? got.error.code : 'UNKNOWN';
    throw new Error('COMPONENT_READ_FAILED: ' + designator + ' ' + code);
  }
  const value = got.value;
  const geometry = await eda.sch_SourcePin.getGeometry({
    projectId: identity.projectId,
    schematicName: identity.schematicName,
    pageName: identity.pageName,
    primitiveId: value.primitiveId,
  });
  if (!geometry || !geometry.ok) {
    const code = geometry && geometry.error && geometry.error.code ? geometry.error.code : 'UNKNOWN';
    throw new Error('PIN_GEOMETRY_FAILED: ' + designator + ' ' + code);
  }
  const props = value.properties || {};
  out.push({
    designator: value.designator || designator,
    primitiveId: value.primitiveId,
    name: props.Name || '',
    symbol: names[designator].symbol || props.Symbol || '',
    device: props.Device || '',
    footprint: names[designator].footprint || props.Footprint || '',
    uniqueId: props['Unique ID'] || '',
    x: value.x,
    y: value.y,
    rotation: value.rotation,
    pins: (geometry.value || []).map((p) => ({
      pinId: p.pinId,
      pinNumber: p.pinNumber,
      pinName: p.pinName,
      x: p.x,
      y: p.y,
      side: p.side,
      length: p.length,
    })),
  });
}
return out;
`;

const PIN_GEOMETRY_CODE = `${PRELUDE}
const args = __CLI__.args;
const geometry = await eda.sch_SourcePin.getGeometry({
  projectId: args.projectId,
  schematicName: args.schematicName,
  pageName: args.pageName,
  primitiveId: args.primitiveId,
});
if (!geometry || !geometry.ok) {
  const code = geometry && geometry.error && geometry.error.code ? geometry.error.code : 'UNKNOWN';
  throw new Error('PIN_GEOMETRY_FAILED: ' + args.primitiveId + ' ' + code);
}
return (geometry.value || []).map((p) => ({
  pinId: p.pinId,
  pinNumber: p.pinNumber,
  pinName: p.pinName,
  x: p.x,
  y: p.y,
  side: p.side,
  length: p.length,
}));
`;

const BOARD_CODE = `${PRELUDE}
await waitProject(30000);
const pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
if (!pcbs || !pcbs.length) throw new Error('BOARD_READ_FAILED: 工程内没有 PCB');
const pcb = pcbs[0];
// 不打开 PCB 文档时，pcb_Primitive*.getAll 会在内部空表上 .map 抛错。
await openPage(pcb.uuid, 'PCB ' + pcb.name);

const lines = (await eda.pcb_PrimitiveLine.getAll()) || [];
const arcs = (await eda.pcb_PrimitiveArc.getAll()) || [];
const vias = (await eda.pcb_PrimitiveVia.getAll()) || [];
const polylines = (await eda.pcb_PrimitivePolyline.getAll()) || [];

const lineViews = lines.map((l) => ({
  netName: l.getState_Net() == null ? '' : String(l.getState_Net()),
  layer: l.getState_Layer(),
  x1: l.getState_StartX(),
  y1: l.getState_StartY(),
  x2: l.getState_EndX(),
  y2: l.getState_EndY(),
  width: l.getState_LineWidth(),
}));
const arcViews = arcs.map((a) => ({
  netName: a.getState_Net() == null ? '' : String(a.getState_Net()),
  layer: a.getState_Layer(),
  x1: a.getState_StartX(),
  y1: a.getState_StartY(),
  x2: a.getState_EndX(),
  y2: a.getState_EndY(),
  angle: a.getState_ArcAngle(),
  width: a.getState_LineWidth(),
}));
const viaViews = vias.map((v) => ({
  netName: v.getState_Net() == null ? '' : String(v.getState_Net()),
  x: v.getState_X(),
  y: v.getState_Y(),
}));

// 板框是折线/线/弧的组合，交给 getPrimitivesBBox 统一算（弧线也能算准）。
const outlineIds = []
  .concat(lines, arcs, polylines)
  .filter((p) => p.getState_Layer() === ${BOARD_OUTLINE_LAYER})
  .map((p) => p.getState_PrimitiveId());
let boardOutline = null;
if (outlineIds.length) {
  const box = await eda.pcb_Primitive.getPrimitivesBBox(outlineIds);
  boardOutline = { x0: box.minX, y0: box.minY, x1: box.maxX, y1: box.maxY };
}
return { lines: lineViews, arcs: arcViews, vias: viaViews, boardOutline };
`;

// ---------------------------------------------------------------------------
// 会话内代码的投递
// ---------------------------------------------------------------------------

// 代码文件一律落在 os.tmpdir() 下的新建临时目录，调用结束即删（不污染仓库）。
async function invokeCode(sessionId, source, args, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eco-copilot-model-'));
  try {
    const file = path.join(dir, 'probe.js');
    fs.writeFileSync(file, source, 'utf8');
    const envelope = await invoke(sessionId, file, args, INVOKE_TIMEOUT_MS);
    if (!envelope || envelope.ok !== true) {
      const code = envelope && envelope.error && envelope.error.code ? envelope.error.code : 'UNKNOWN';
      const message = envelope && envelope.error && envelope.error.message ? envelope.error.message : 'invoke 返回 ok:false';
      throw new Error(`MODEL_INVOKE_FAILED: ${label} ${code}: ${message}`);
    }
    return envelope.value;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 工程目录 → .eprj3 文件（open 只认工程文件路径，不认目录）。
function resolveProjectPath(dir) {
  if (typeof dir !== 'string' || !dir.trim()) throw new Error('PROJECT_NOT_FOUND: 工程目录不能为空');
  const target = path.resolve(dir.trim());
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    throw new Error(`PROJECT_NOT_FOUND: 路径不存在 ${target}`);
  }
  if (stat.isFile()) {
    if (!PROJECT_EXTENSIONS.includes(path.extname(target).toLowerCase())) {
      throw new Error(`PROJECT_NOT_FOUND: ${target} 不是 .eprj3 工程文件`);
    }
    return target;
  }
  const found = fs
    .readdirSync(target)
    .filter((name) => PROJECT_EXTENSIONS.includes(path.extname(name).toLowerCase()))
    .sort();
  if (!found.length) throw new Error(`PROJECT_NOT_FOUND: 目录内没有 .eprj3 工程文件 ${target}`);
  if (found.length > 1) {
    throw new Error(`PROJECT_NOT_FOUND: 目录内有多个工程文件（${found.join('、')}），请直接指定其中一个`);
  }
  return path.join(target, found[0]);
}

function isCopperLayer(layer) {
  return layer === 1 || layer === 2 || (layer >= INNER_LAYER_MIN && layer <= INNER_LAYER_MAX);
}

// ---------------------------------------------------------------------------
// 对外接口
// ---------------------------------------------------------------------------

// 工程标识：projectId + 第一张原理图/图页的名字。内部先 waitForReady（否则全是 undefined）。
async function readIdentity(sessionId) {
  let identity;
  try {
    identity = await invokeCode(sessionId, IDENTITY_CODE, undefined, 'readIdentity');
  } catch (e) {
    // 会话内的快速失败码（多原理图/多图页）要原样透出；否则调用方只看到 MODEL_INVOKE_FAILED，
    // 分不清“读失败”和“这个工程 v1 不支持”。
    const surfaced = /MODEL_UNSUPPORTED_MULTI_PAGE[^\n]*/.exec(String((e && e.message) || ''));
    if (surfaced) {
      const err = new Error(surfaced[0]);
      err.code = 'MODEL_UNSUPPORTED_MULTI_PAGE';
      throw err;
    }
    throw e;
  }
  return {
    projectId: requireNonEmptyString(identity && identity.projectId, 'identity.projectId'),
    schematicName: requireNonEmptyString(identity && identity.schematicName, 'identity.schematicName'),
    pageName: requireNonEmptyString(identity && identity.pageName, 'identity.pageName'),
  };
}

// 批量读器件：位号来自画布 getAll，属性/几何来自 Source 接口。
async function readComponents(sessionId, identity) {
  const id = identity || (await readIdentity(sessionId));
  const raw = await invokeCode(sessionId, COMPONENTS_CODE, id, 'readComponents');
  if (!Array.isArray(raw)) throw new Error('MODEL_SHAPE: readComponents 的返回值必须是数组');

  return raw.map((c, i) => {
    const at = `components[${i}]`;
    const designator = requireNonEmptyString(c.designator, `${at}.designator`);
    return {
      designator,
      primitiveId: requireNonEmptyString(c.primitiveId, `${at}.primitiveId`),
      name: typeof c.name === 'string' ? c.name : '',
      symbol: typeof c.symbol === 'string' ? c.symbol : '',
      device: typeof c.device === 'string' ? c.device : '',
      footprint: typeof c.footprint === 'string' ? c.footprint : '',
      uniqueId: requireNonEmptyString(c.uniqueId, `${at}.uniqueId`),
      x: requireFiniteNumber(c.x, `${at}.x`),
      y: requireFiniteNumber(c.y, `${at}.y`),
      rotation: requireFiniteNumber(c.rotation, `${at}.rotation`),
      pins: normalizePins(c.pins, designator),
    };
  });
}

function normalizePins(pins, designator) {
  if (!Array.isArray(pins)) throw new Error(`MODEL_SHAPE: ${designator}.pins 必须是数组`);
  return pins.map((p, j) => {
    const at = `${designator}.pins[${j}]`;
    return {
      pinId: requireNonEmptyString(p.pinId, `${at}.pinId`),
      pinNumber: requireNonEmptyString(p.pinNumber, `${at}.pinNumber`),
      pinName: typeof p.pinName === 'string' ? p.pinName : '',
      x: requireFiniteNumber(p.x, `${at}.x`),
      y: requireFiniteNumber(p.y, `${at}.y`),
      side: requireNonEmptyString(p.side, `${at}.side`),
      length: requireFiniteNumber(p.length, `${at}.length`),
    };
  });
}

// 单器件入口：只读一个位号（可选传 identity，省一次工程标识读取）。
async function readComponent(sessionId, identity, designator) {
  if (typeof designator !== 'string' || !designator) throw new Error('MODEL_SHAPE: designator 不能为空');
  const id = identity || (await readIdentity(sessionId));
  const all = await invokeCode(sessionId, COMPONENTS_CODE, { ...id, designators: [designator] }, 'readComponent');
  if (!Array.isArray(all) || all.length !== 1) {
    throw new Error(`MODEL_COMPONENT_NOT_FOUND: 读不到位号 ${designator}`);
  }
  const c = all[0];
  const at = `components[${designator}]`;
  return {
    designator: requireNonEmptyString(c.designator, `${at}.designator`),
    primitiveId: requireNonEmptyString(c.primitiveId, `${at}.primitiveId`),
    uniqueId: requireNonEmptyString(c.uniqueId, `${at}.uniqueId`),
    x: requireFiniteNumber(c.x, `${at}.x`),
    y: requireFiniteNumber(c.y, `${at}.y`),
    rotation: requireFiniteNumber(c.rotation, `${at}.rotation`),
    name: typeof c.name === 'string' ? c.name : '',
    footprint: typeof c.footprint === 'string' ? c.footprint : '',
    pins: normalizePins(c.pins, designator),
  };
}

// 引脚几何：side / length 只有 Source 的 getGeometry 给得出（含器件旋转与镜像）。
async function readPinGeometry(sessionId, identity, primitiveId) {
  if (typeof primitiveId !== 'string' || !primitiveId) throw new Error('MODEL_SHAPE: primitiveId 不能为空');
  const id = identity || (await readIdentity(sessionId));
  const raw = await invokeCode(
    sessionId,
    PIN_GEOMETRY_CODE,
    { ...id, primitiveId },
    'readPinGeometry',
  );
  if (!Array.isArray(raw)) throw new Error('MODEL_SHAPE: readPinGeometry 的返回值必须是数组');
  return normalizePins(raw, primitiveId);
}

// raw 图元视图 → 下游模型（纯函数，可离线回归）：
//  - 直线与圆弧都算导线（硬约束：只取 Line 会漏弧线里的铜）；
//  - 只保留铜层（顶层/底层/内层 15..44），丝印/板框/机械层一律丢弃；
//  - 弧按 ≤15° 离散成首尾相接的直线段；
//  - 每个数值都过 requireFiniteNumber，坏坐标当场点名抛错。
function buildTracks(raw) {
  const source = raw || {};
  const lines = source.lines || [];
  const arcs = source.arcs || [];

  const tracks = [];
  lines.forEach((l, i) => {
    const layer = requireFiniteNumber(l.layer, `lines[${i}].layer`);
    if (!isCopperLayer(layer)) return; // 丝印/板框/机械层不是铜
    tracks.push({
      netName: typeof l.netName === 'string' ? l.netName : '',
      layer,
      x1: requireFiniteNumber(l.x1, `lines[${i}].x1`),
      y1: requireFiniteNumber(l.y1, `lines[${i}].y1`),
      x2: requireFiniteNumber(l.x2, `lines[${i}].x2`),
      y2: requireFiniteNumber(l.y2, `lines[${i}].y2`),
      width: requireFiniteNumber(l.width, `lines[${i}].width`),
    });
  });
  arcs.forEach((a, i) => {
    const layer = requireFiniteNumber(a.layer, `arcs[${i}].layer`);
    if (!isCopperLayer(layer)) return;
    // 弧线也是导线：离散成连续直线段，避免下游漏铜。
    for (const seg of arcToSegments({ ...a, layer })) tracks.push(seg);
  });

  const vias = (source.vias || []).map((v, i) => ({
    netName: typeof v.netName === 'string' ? v.netName : '',
    x: requireFiniteNumber(v.x, `vias[${i}].x`),
    y: requireFiniteNumber(v.y, `vias[${i}].y`),
  }));

  return { tracks, vias };
}

// 板级模型：铜层直线段（含圆弧离散）+ 过孔 + 板框包围盒。
async function readBoard(sessionId) {
  const raw = await invokeCode(sessionId, BOARD_CODE, undefined, 'readBoard');
  if (!raw || typeof raw !== 'object') throw new Error('MODEL_SHAPE: readBoard 的返回值必须是对象');
  if (!raw.boardOutline) {
    throw new Error('BOARD_OUTLINE_MISSING: PCB 板框层（layer 11）没有图元，无法确定板框');
  }

  const { tracks, vias } = buildTracks(raw);

  const box = raw.boardOutline;
  const boardOutline = {
    x0: requireFiniteNumber(box.x0, 'boardOutline.x0'),
    y0: requireFiniteNumber(box.y0, 'boardOutline.y0'),
    x1: requireFiniteNumber(box.x1, 'boardOutline.x1'),
    y1: requireFiniteNumber(box.y1, 'boardOutline.y1'),
  };
  if (boardOutline.x1 <= boardOutline.x0 || boardOutline.y1 <= boardOutline.y0) {
    throw new Error(`MODEL_BAD_COORDINATE: boardOutline 退化了（${JSON.stringify(boardOutline)}）`);
  }

  return { tracks, vias, boardOutline };
}

// 组合入口：打开一次会话，读器件 + 板，最后关会话（finally 保证释放）。
async function readProject(dir) {
  const projectPath = resolveProjectPath(dir);
  const sessionId = await openProject(projectPath, true);
  try {
    const identity = await readIdentity(sessionId);
    const components = await readComponents(sessionId, identity);
    const board = await readBoard(sessionId);
    return assertModelShape({
      components,
      tracks: board.tracks,
      vias: board.vias,
      boardOutline: board.boardOutline,
      identity,
    });
  } finally {
    await closeSession(sessionId).catch(() => {});
  }
}

module.exports = {
  readProject,
  readIdentity,
  readComponents,
  readComponent,
  readPinGeometry,
  readBoard,
  assertModelShape,
  requireFiniteNumber,
  arcToSegments,
  buildTracks,
  resolveProjectPath,
  isCopperLayer,
  PROJECT_EXTENSIONS,
  ARC_STEP_DEGREES,
  MODEL_KEYS,
};
