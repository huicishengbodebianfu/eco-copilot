'use strict';

// ---------------------------------------------------------------------------
// Task 5 / L4：保身份换件、网络重映射、PCB 同步（真会话层）
//
// 硬约束（实现顺序不可调换，改动前请先读这一段）：
//  1. `assertPinSetCompatible` 必须在任何写调用之前跑 —— 预检的意义就是
//     "不把注定失败的写请求发出去"。本模块的顺序是：
//       读目标引脚（库检索）→ ① 本地预检 → ② 记录写入前语义哈希 → ③ replace
//       → 等待落盘 → ④ 重读身份 → ⑤ 重取引脚几何做位移检测 → ⑥ 写入后语义哈希。
//  2. `readTargetPinNumbers` 取不到目标引脚号时**必须**抛 `TARGET_PINS_UNAVAILABLE`
//     并拒绝执行；半离线下工程库检索常受限，这条是安全阀，绝不盲写。
//     `guardedReplace` 即使收到调用方给的 `toPins`，仍会从工程库实读并交叉校验，
//     库内读不到就直接拒绝。
//  3. `replace` 返回后必须重读该器件，断言 `primitiveId` 与 `designator` 未变；
//     变了（或读不回来）抛 `IDENTITY_LOST`。
//  4. `replace` 后重新取引脚几何，与替换前按 `pinNumber` 配对比较 x/y；
//     任一不等返回 `needsRepair:true` + `movedPins`。只报告，不自动修线路。
//  5. `syncPcb` 调 `pcb_Document.importChanges(schematicUuid, true)`：
//     `replace` / `updateNetLabel` 只改原理图侧，不导 PCB 的话下游布线器无事可做。
//     但 R13 已证该返回值不可信（对不存在的 schematicUuid 也返回 `true`），而 v1
//     读不到 PCB 焊盘、无法复核 —— 故本步骤的结论只能是「已请求同步（未验证）」。
//
// 【事务能力（实测结论，别当 TODO 忽略）】
//  `lceda-pro 4.1.126` 的 `sch_Document` **没有** `beginCommandGroup` /
//  `commitCommandGroup` / `rollbackCommandGroup`（`doc api --class-name SCH_Document`
//  查不到；运行时 `typeof eda.sch_Document.beginCommandGroup === 'undefined'`）。
//  命令组只存在于 `pcb_Document`（beta，且作用于 PCB 文档，不能包原理图 Source 写）。
//  按控制者要求：不发明替代 API，改为"不静默 + 快照兜底"——
//  写入后任何失败都会抛出带 `before` / `after` 语义哈希与 `rollbackRequired:true`
//  的错误，调用方用改前快照（Task 1 snapshot / 目录拷贝）回滚；本模块不擅自
//  改写图页文件（folder 工程是双向同步的，直接写盘会与编辑器抢写）。
// ---------------------------------------------------------------------------

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { invoke } = require('../client/cli');
const { semanticHashOfFile } = require('../snapshot');
const { assertPinSetCompatible, checkPinDisplacement } = require('./compat');

const INVOKE_TIMEOUT_MS = 180000;
const WAIT_PROJECT_MS = 30000;

// 事务能力说明（对外暴露给诊断 / 报告用）。
const COMMAND_GROUP_SUPPORT =
  'unavailable: sch_Document 未提供 beginCommandGroup/commitCommandGroup/rollbackCommandGroup（doc api 与运行时均无）；失败时按语义哈希 + 快照回滚兜底';

const PRELUDE = [
  "const sleep = (ms) => new Promise((r) => eda.sys_Timer.setTimeoutTimer('eco-exec-' + Math.random(), ms, r));",
  'const waitProject = async (timeoutMs) => {',
  '  const until = Date.now() + timeoutMs;',
  '  while (Date.now() < until) {',
  '    try { await eda.dmt_Project.waitForReady(); } catch (e) { /* 工程切换中，下一轮重试 */ }',
  '    const info = await eda.dmt_Project.getCurrentProjectInfo();',
  '    if (info && info.uuid) return info;',
  '    await sleep(300);',
  '  }',
  "  throw new Error('PROJECT_NOT_READY: ' + timeoutMs + 'ms 内没有读到当前工程信息');",
  '};',
  'const waitPersist = async (projectId) => {',
  '  try {',
  '    const result = await eda.sch_SourceDocument.waitForPersistReady({ projectId: projectId });',
  '    if (!result || result.ok !== true) {',
  "      const code = (result && result.error && result.error.code) || 'PERSIST_FAILED';",
  "      const message = (result && result.error && result.error.message) || '落盘等待失败';",
  '      return { ok: false, code: code, message: message };',
  '    }',
  '    return { ok: true, waitedMs: (result.value && result.value.waitedMs) || 0 };',
  '  } catch (e) {',
  "    return { ok: false, code: 'PERSIST_FAILED', message: String((e && e.message) || e) };",
  '  }',
  '};',
].join('\n');

// ---------------------------------------------------------------------------
// 会话内代码：读目标器件引脚号（工程库检索）
// ---------------------------------------------------------------------------

const TARGET_PINS_CODE = `${PRELUDE}
const args = __CLI__.args;
const info = await waitProject(${WAIT_PROJECT_MS});
const projectId = info.uuid;
const normalize = (v) => (v === null || v === undefined ? '' : String(v));
const isProjectLibrary = args.libraryUuid === projectId || args.libraryUuid === 'project';

// 1) 库内按名字找器件（工程库用 projectId 检索；模糊搜索后必须精确匹配 name）。
let matches = [];
let searchError = null;
try {
  for (let page = 1; page <= 3; page += 1) {
    const items = await eda.lib_Device.search(args.name, args.libraryUuid, undefined, undefined, 50, page);
    const list = Array.isArray(items) ? items : [];
    for (const item of list) {
      if (item && normalize(item.name) === args.name) matches.push(item);
    }
    if (list.length < 50) break;
  }
} catch (e) {
  searchError = String((e && e.message) || e);
}
if (!matches.length) {
  return {
    ok: false,
    code: 'TARGET_PINS_UNAVAILABLE',
    message: '工程库内找不到目标器件 ' + args.name + (searchError ? '（库检索失败：' + searchError + '）' : ''),
  };
}

// 2) 器件 → 关联符号；引脚号来自符号几何。
const device = matches[0];
const symbol = device.symbol || null;
if (!symbol || !symbol.uuid) {
  return { ok: false, code: 'TARGET_PINS_UNAVAILABLE', message: '目标器件 ' + args.name + ' 没有关联符号，无法读取引脚号' };
}
const libraryArgs = [];
const pushLibrary = (value) => {
  if (typeof value === 'string' && value && !libraryArgs.includes(value)) libraryArgs.push(value);
};
if (isProjectLibrary) {
  // 实测：工程库符号几何必须传字面量 'project'，传 projectId 会返回 undefined。
  pushLibrary('project');
  pushLibrary(projectId);
} else {
  pushLibrary(symbol.libraryUuid);
  pushLibrary(args.libraryUuid);
  pushLibrary('project');
  pushLibrary(projectId);
}

let geometry = null;
let geometryError = null;
for (const libraryUuid of libraryArgs) {
  try {
    const got = await eda.lib_Symbol.getGeometry(symbol.uuid, libraryUuid);
    if (got && Array.isArray(got.pins) && got.pins.length) {
      geometry = got;
      break;
    }
  } catch (e) {
    geometryError = String((e && e.message) || e);
  }
}
if (!geometry) {
  return {
    ok: false,
    code: 'TARGET_PINS_UNAVAILABLE',
    message: '目标器件 ' + args.name + ' 的符号几何取不到（symbolUuid=' + symbol.uuid + '）' +
      (geometryError ? '：' + geometryError : ''),
  };
}

const seen = new Set();
const pins = [];
for (const pin of geometry.pins) {
  const pinNumber = normalize(pin && pin.pinNumber);
  if (!pinNumber || seen.has(pinNumber)) continue;
  seen.add(pinNumber);
  pins.push({ pinNumber: pinNumber });
}
if (!pins.length) {
  return { ok: false, code: 'TARGET_PINS_UNAVAILABLE', message: '目标器件 ' + args.name + ' 的引脚号集合为空' };
}
return { ok: true, pins: pins, device: { name: normalize(device.name), symbolUuid: symbol.uuid } };
`;

// ---------------------------------------------------------------------------
// 会话内代码：读当前器件 → 预检核对 → replace → 等落盘 → 重读身份 / 引脚
// ---------------------------------------------------------------------------

const REPLACE_CODE = `${PRELUDE}
const args = __CLI__.args;
await waitProject(${WAIT_PROJECT_MS});
const identity = args.identity;

const readComponent = async (primitiveId) => {
  const got = await eda.sch_SourcePrimitiveComponent.get({
    projectId: identity.projectId,
    schematicName: identity.schematicName,
    pageName: identity.pageName,
    primitiveId: primitiveId,
  });
  if (!got || got.ok !== true) {
    return {
      ok: false,
      code: (got && got.error && got.error.code) || 'COMPONENT_READ_FAILED',
      message: (got && got.error && got.error.message) || '器件读取失败',
    };
  }
  const value = got.value || {};
  const props = value.properties || {};
  return {
    ok: true,
    value: {
      primitiveId: value.primitiveId,
      designator: value.designator,
      name: props.Name || '',
    },
  };
};

const readPins = async (primitiveId) => {
  const got = await eda.sch_SourcePin.getGeometry({
    projectId: identity.projectId,
    schematicName: identity.schematicName,
    pageName: identity.pageName,
    primitiveId: primitiveId,
  });
  if (!got || got.ok !== true) {
    return {
      ok: false,
      code: (got && got.error && got.error.code) || 'PIN_GEOMETRY_FAILED',
      message: (got && got.error && got.error.message) || '引脚几何读取失败',
    };
  }
  const pins = (got.value || []).map((pin) => ({
    pinNumber: String(pin.pinNumber),
    x: pin.x,
    y: pin.y,
  }));
  return { ok: true, pins: pins };
};

// 写入前读当前器件与引脚几何（只读，不是写调用）。
const beforeComponent = await readComponent(args.primitiveId);
if (!beforeComponent.ok) {
  return { ok: false, stage: 'read-before', code: beforeComponent.code, message: beforeComponent.message };
}
const beforePins = await readPins(args.primitiveId);
if (!beforePins.ok) {
  return { ok: false, stage: 'pins-before', code: beforePins.code, message: beforePins.message };
}

// 调用方给的 fromPins 是它读到的快照；工程若已被别人改过，按旧快照换件会毁数据。
const actual = new Set(beforePins.pins.map((pin) => pin.pinNumber));
const given = new Set((args.fromPinNumbers || []).map((value) => String(value)));
let consistent = actual.size === given.size;
if (consistent) {
  for (const pinNumber of actual) {
    if (!given.has(pinNumber)) {
      consistent = false;
      break;
    }
  }
}
if (!consistent) {
  return {
    ok: false,
    stage: 'precheck-stale',
    code: 'REPLACE_PIN_SET_MISMATCH',
    message: '当前器件引脚集合与调用方快照不一致（实际 [' + Array.from(actual).sort().join('、') + ']），已在写入前拒绝',
  };
}

// ③ 写：只有前面全部通过才会到达这里。
const replaced = await eda.sch_SourcePrimitiveComponent.replace({
  projectId: identity.projectId,
  schematicName: identity.schematicName,
  pageName: identity.pageName,
  primitiveId: args.primitiveId,
  libraryUuid: args.libraryUuid,
  name: args.name,
});
if (!replaced || replaced.ok !== true) {
  return {
    ok: false,
    stage: 'replace',
    code: (replaced && replaced.error && replaced.error.code) || 'REPLACE_FAILED',
    message: (replaced && replaced.error && replaced.error.message) || '器件替换失败',
  };
}

// Source 写是强制异步落盘的：算磁盘语义哈希之前必须等到队列排空。
const persist = await waitPersist(identity.projectId);

// 落盘与画布重建是两条独立链路（官方 remarks）：不等到文档一致就读回，
// 可能拿到替换前的旧几何，从而把"真位移"误报成 needsRepair:false。
let barrier;
try {
  barrier = await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 30000 });
} catch (e) {
  return {
    ok: false,
    stage: 'canvas-consistency',
    code: 'CANVAS_NOT_CONSISTENT',
    message: '画布一致性等待异常：' + String((e && e.message) || e),
    persist: persist,
  };
}
if (!barrier || barrier.ok !== true) {
  return {
    ok: false,
    stage: 'canvas-consistency',
    code: 'CANVAS_NOT_CONSISTENT',
    message: '画布一致性未收敛（timeout=' + !!(barrier && barrier.timeout) + '，details=' + JSON.stringify((barrier && barrier.details) || null) + '）',
    persist: persist,
  };
}

// ④ 重读身份：primitiveId / designator 必须原样保留。
const afterComponent = await readComponent(args.primitiveId);
if (!afterComponent.ok) {
  return {
    ok: false,
    stage: 'read-after',
    code: 'IDENTITY_LOST',
    message: '换件后重读器件失败（' + afterComponent.code + '）：' + afterComponent.message,
    persist: persist,
  };
}
// ⑤ 重取引脚几何，供位移检测。
const afterPins = await readPins(args.primitiveId);
if (!afterPins.ok) {
  return {
    ok: false,
    stage: 'pins-after',
    code: 'PIN_GEOMETRY_FAILED',
    message: afterPins.message,
    persist: persist,
    afterComponent: afterComponent.value,
  };
}

return {
  ok: true,
  beforeComponent: beforeComponent.value,
  beforePins: beforePins.pins,
  afterComponent: afterComponent.value,
  afterPins: afterPins.pins,
  persist: persist,
  replaced: replaced.value,
};
`;

// ---------------------------------------------------------------------------
// 会话内代码：网络重映射（updateNetLabel 逐个执行）
// ---------------------------------------------------------------------------

const REMAP_CODE = `${PRELUDE}
const args = __CLI__.args;
const info = await waitProject(${WAIT_PROJECT_MS});
const identity = args.identity;
const results = [];
for (const update of args.updates) {
  let outcome;
  try {
    outcome = await eda.sch_SourcePrimitiveAttribute.updateNetLabel({
      projectId: identity.projectId,
      schematicName: identity.schematicName,
      pageName: identity.pageName,
      primitiveId: update.primitiveId,
      net: update.net,
    });
  } catch (e) {
    outcome = { ok: false, error: { code: 'UPDATE_NET_LABEL_FAILED', message: String((e && e.message) || e) } };
  }
  results.push({
    primitiveId: update.primitiveId,
    net: update.net,
    ok: !!(outcome && outcome.ok === true),
    code: (outcome && !outcome.ok && outcome.error && outcome.error.code) || (outcome && outcome.ok ? '' : 'UNKNOWN'),
    message: (outcome && !outcome.ok && outcome.error && outcome.error.message) || '',
  });
}
const persist = await waitPersist(info.uuid);
return { ok: true, results: results, persist: persist };
`;

// ---------------------------------------------------------------------------
// 会话内代码：PCB 同步（open PCB 文档 → importChanges）
//
// 诚实边界（R13）：`importChanges` 对不存在的 schematicUuid 也返回 `true`，
// 返回 `true` **不代表同步生效**。v1 的 `readBoard` 不返回焊盘、夹具 PCB 也没有
// 已放置封装，因此无法“同步后重读焊盘网络”来复核 —— 本步骤只能声明**已请求同步
// （未验证）**，不得声称“PCB 已同步”。`imported !== true` 时仍然失败：值不可信是
// 指 true 不可信，false 至少说明客户端没有报告成功。
// ---------------------------------------------------------------------------

const SYNC_PCB_CODE = `${PRELUDE}
const args = __CLI__.args;
const info = await waitProject(${WAIT_PROJECT_MS});
const pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
if (!pcbs || !pcbs.length) return { ok: false, code: 'PCB_NOT_FOUND', message: '工程内没有 PCB' };

let schematicUuid = args.schematicUuid;
if (!schematicUuid) {
  const schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
  if (!schematics || !schematics.length) return { ok: false, code: 'PCB_SYNC_FAILED', message: '工程内没有原理图' };
  schematicUuid = schematics[0].uuid;
}

const pcb = pcbs[0];
// 画布 / 文档级接口必须先打开文档并等就绪，否则内部会拿空表去 .map。
const tab = await eda.dmt_EditorControl.openDocument(pcb.uuid);
if (!tab) return { ok: false, code: 'DOC_OPEN_FAILED', message: 'PCB 文档打开失败' };
let ready = false;
const until = Date.now() + 30000;
while (Date.now() < until) {
  if (await eda.dmt_EditorControl.waitForDocumentReady(tab, 5000)) {
    ready = true;
    break;
  }
  await sleep(300);
}
if (!ready) return { ok: false, code: 'DOC_NOT_READY', message: 'PCB 文档 30s 内未就绪' };

// 保留这次调用（R13 要求的“已请求同步”动作本身），但不把返回值当成同步生效的证据。
let imported;
try {
  imported = await eda.pcb_Document.importChanges(schematicUuid, true);
} catch (e) {
  return { ok: false, code: 'PCB_SYNC_FAILED', message: String((e && e.message) || e) };
}
if (imported !== true) {
  return { ok: false, code: 'PCB_SYNC_FAILED', message: 'pcb_Document.importChanges 返回 ' + JSON.stringify(imported) };
}
const persist = await waitPersist(info.uuid);
return {
  ok: true,
  syncRequested: true,
  verified: false,
  imported: imported,
  pcbUuid: pcb.uuid,
  schematicUuid: schematicUuid,
  persist: persist,
};
`;

// ---------------------------------------------------------------------------
// 会话内代码的投递
// ---------------------------------------------------------------------------

async function invokeCode(sessionId, source, args, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eco-copilot-exec-'));
  try {
    const file = path.join(dir, 'probe.js');
    fs.writeFileSync(file, source, 'utf8');
    const envelope = await invoke(sessionId, file, args, INVOKE_TIMEOUT_MS);
    if (!envelope || envelope.ok !== true) {
      const code = envelope && envelope.error && envelope.error.code ? envelope.error.code : 'UNKNOWN';
      const message = envelope && envelope.error && envelope.error.message ? envelope.error.message : 'invoke 返回 ok:false';
      const err = new Error(`EXEC_INVOKE_FAILED: ${label} ${code}: ${message}`);
      err.code = 'EXEC_INVOKE_FAILED';
      err.upstreamCode = code;
      throw err;
    }
    return envelope.value;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function failure(code, message, extra) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function requireNonEmptyString(value, field, code) {
  if (typeof value !== 'string' || !value) {
    throw failure(code, `${field} 必须是非空字符串，实际收到 ${JSON.stringify(value)}`);
  }
  return value;
}

function normalizePinList(pins, field, code) {
  if (!Array.isArray(pins) || pins.length === 0) {
    throw failure(code, `${field} 必须是非空的引脚数组`);
  }
  return pins.map((pin, index) => {
    const pinNumber = pin && typeof pin === 'object' ? pin.pinNumber : null;
    if (pinNumber === null || pinNumber === undefined || String(pinNumber) === '') {
      throw failure(code, `${field}[${index}] 缺少合法 pinNumber`);
    }
    return { pinNumber: String(pinNumber) };
  });
}

function defaultSemanticHash(sheetFile) {
  return semanticHashOfFile(fs.readFileSync(sheetFile, 'utf8'));
}

function safeHash(hashFn, sheetFile) {
  try {
    return hashFn(sheetFile);
  } catch {
    return null;
  }
}

// 写入发生后的失败：附上改前/改后语义哈希，供调用方用快照回滚。
function postWriteFailure(code, message, detail) {
  const err = failure(code, message, detail);
  if (err.before !== undefined && err.after !== undefined && err.before !== err.after) {
    err.rollbackRequired = true;
    err.rollbackHint = 'sch_Document 没有命令组事务；请用替换前快照（项目目录拷贝 / snapshot 记录）回滚图页文件';
  }
  return err;
}

// 复审理据：`replace` 只是写调用的入口，`read-after` / `pins-after` /
// `canvas-consistency` 都发生在 replace **之后**，绝不能落进"写入前失败"的兜底
// （那会把 after 伪造成 before、让调用方误判"文件没变、无需回滚"）。
const POST_WRITE_STAGES = ['replace', 'read-after', 'pins-after', 'canvas-consistency'];

/**
 * 会话内失败结果 → 对外错误。写后阶段一律实算 after 并保留 stage；
 * 只有 `replace` 阶段受上游"拒绝即零改动"保证，其余写后阶段强制标记回滚。
 * 导出以便离线回归（不碰客户端）。
 * @param {{ok: boolean, stage?: string, code?: string, message?: string, persist?: object, afterComponent?: object}} raw
 * @param {{before: string, hashFn: (sheetFile: string) => string, sheetFile: string}} context
 */
function translateSessionFailure(raw, context) {
  const before = context ? context.before : undefined;
  const hashFn = context ? context.hashFn : undefined;
  const sheetFile = context ? context.sheetFile : undefined;
  const code = (raw && raw.code) || 'REPLACE_FAILED';
  const message = (raw && raw.message) || '换件失败';
  const stage = raw && raw.stage;

  if (stage && POST_WRITE_STAGES.includes(stage)) {
    const after = safeHash(hashFn, sheetFile);
    const detail = { before, after, stage, upstreamCode: code };
    if (raw.persist) detail.persist = raw.persist;
    if (raw.afterComponent) detail.afterComponent = raw.afterComponent;
    const err = postWriteFailure(code, message, detail);
    if (stage !== 'replace') {
      // 写已经成功：即使算不出哈希变化，也必须让调用方按快照回滚。
      err.rollbackRequired = true;
      if (!err.rollbackHint) {
        err.rollbackHint = 'sch_Document 没有命令组事务；写已成功，请用替换前快照回滚图页文件';
      }
    }
    return err;
  }

  // 写入前失败（read-before / pins-before / precheck-stale）：没有写，无需回滚信息。
  return failure(code, message, { before, after: before, stage });
}

/**
 * 会话调用在传输层失败（invoke 超时 / 通道异常）→ 对外错误。
 * 这种失败可能发生在 `replace` 已提交之后、落盘之前：磁盘哈希可能仍是 `before`，
 * 因此**不能**用 `after !== before` 判断是否需要回滚 —— 一律按"是否已生效未知"处理。
 * 导出以便离线回归（不碰客户端）。
 * @param {Error} error invokeCode 抛出的错误
 * @param {{before: string, hashFn: (sheetFile: string) => string, sheetFile: string}} context
 */
function buildTransportFailure(error, context) {
  const before = context ? context.before : undefined;
  const after = safeHash(context && context.hashFn, context && context.sheetFile);
  const message = String((error && error.message) || error);
  const err = failure('REPLACE_FAILED', `换件调用在会话内失败（可能已部分写入，是否已生效未知）：${message}`, {
    cause: error,
    before,
    after,
    appliedUnknown: true,
    rollbackRequired: true,
  });
  err.rollbackHint = 'sch_Document 没有命令组事务；传输失败无法确认换件/落盘是否已生效，请按改前快照回滚';
  return err;
}

// ---------------------------------------------------------------------------
// 对外接口
// ---------------------------------------------------------------------------

/**
 * 从工程库读取目标器件的引脚号集合。取不到就抛 `TARGET_PINS_UNAVAILABLE`（绝不返回空数组放行）。
 * @param {string} sessionId
 * @param {string} libraryUuid 工程库检索用工程 projectId（也接受 'project'）
 * @param {string} name 目标器件名称（库内唯一）
 * @returns {Promise<Array<{pinNumber: string}>>}
 */
async function readTargetPinNumbers(sessionId, libraryUuid, name) {
  requireNonEmptyString(sessionId, 'sessionId', 'TARGET_PINS_UNAVAILABLE');
  requireNonEmptyString(libraryUuid, 'libraryUuid', 'TARGET_PINS_UNAVAILABLE');
  requireNonEmptyString(name, 'name', 'TARGET_PINS_UNAVAILABLE');

  let raw;
  try {
    raw = await invokeCode(sessionId, TARGET_PINS_CODE, { libraryUuid, name }, 'readTargetPinNumbers');
  } catch (e) {
    throw failure('TARGET_PINS_UNAVAILABLE', `读取目标器件 ${name} 的引脚号失败：${e.message}`, { cause: e });
  }
  if (!raw || raw.ok !== true) {
    throw failure('TARGET_PINS_UNAVAILABLE', (raw && raw.message) || `目标器件 ${name} 的引脚号不可用`, {
      upstreamCode: raw && raw.code,
    });
  }
  if (!Array.isArray(raw.pins) || raw.pins.length === 0) {
    throw failure('TARGET_PINS_UNAVAILABLE', `目标器件 ${name} 的引脚号集合为空`);
  }
  return raw.pins.map((pin) => ({ pinNumber: String(pin.pinNumber) }));
}

/**
 * 保身份换件。顺序：本地预检 → 记快照哈希 → 写 → 重读身份 → 引脚位移检测 → 记改后哈希。
 * 失败一律抛错（错误带 code）：REPLACE_PIN_SET_MISMATCH / TARGET_PINS_UNAVAILABLE /
 * REPLACE_REJECTED / DEVICE_NOT_FOUND / IDENTITY_LOST / PIN_GEOMETRY_FAILED 等。
 * @param {object} options
 * @param {string} options.sessionId
 * @param {{projectId: string, schematicName: string, pageName: string}} options.identity
 * @param {string} options.primitiveId 当前器件图元 ID
 * @param {Array<{pinNumber: string}>} options.fromPins 当前器件引脚（调用方读到的快照）
 * @param {string} options.libraryUuid 目标器件所属库（工程库传 projectId）
 * @param {string} options.name 目标器件名称
 * @param {Array<{pinNumber: string}>} [options.toPins] 目标引脚（可选；给了也会与库内实读交叉校验）
 * @param {string} options.sheetFile 图页记录文件（如 sch/S1/P1.esch2）
 * @param {(sheetFile: string) => string} [options.semanticHashFn] 缺省读文件文本后算语义哈希
 * @returns {Promise<{ok: boolean, before: string, after: string, needsRepair: boolean, movedPins: string[]}>}
 */
async function guardedReplace(options) {
  const opts = options || {};
  const sessionId = requireNonEmptyString(opts.sessionId, 'sessionId', 'REPLACE_FAILED');
  const identity = opts.identity;
  if (!identity || typeof identity !== 'object') {
    throw failure('REPLACE_FAILED', 'identity 必须包含 projectId / schematicName / pageName');
  }
  requireNonEmptyString(identity.projectId, 'identity.projectId', 'REPLACE_FAILED');
  requireNonEmptyString(identity.schematicName, 'identity.schematicName', 'REPLACE_FAILED');
  requireNonEmptyString(identity.pageName, 'identity.pageName', 'REPLACE_FAILED');
  const primitiveId = requireNonEmptyString(opts.primitiveId, 'primitiveId', 'REPLACE_FAILED');
  const libraryUuid = requireNonEmptyString(opts.libraryUuid, 'libraryUuid', 'REPLACE_FAILED');
  const name = requireNonEmptyString(opts.name, 'name', 'REPLACE_FAILED');
  const sheetFile = requireNonEmptyString(opts.sheetFile, 'sheetFile', 'REPLACE_FAILED');
  const fromPins = normalizePinList(opts.fromPins, 'fromPins', 'REPLACE_PIN_SET_MISMATCH');

  // 安全阀：目标引脚必须从工程库实读。库检索受限时在这里失败，绝不盲写。
  const libraryPins = await readTargetPinNumbers(sessionId, libraryUuid, name);
  if (Array.isArray(opts.toPins) && opts.toPins.length) {
    const givenPins = normalizePinList(opts.toPins, 'toPins', 'REPLACE_PIN_SET_MISMATCH');
    try {
      assertPinSetCompatible(givenPins, libraryPins);
    } catch (e) {
      throw failure('REPLACE_PIN_SET_MISMATCH', `调用方给的 toPins 与工程库实读不一致：${e.message}`, {
        fromPins: e.fromPins,
        toPins: e.toPins,
      });
    }
  }

  // ① 本地预检 —— 必须在任何写调用之前。
  assertPinSetCompatible(fromPins, libraryPins);

  // ② 记录写入前语义哈希（快照兜底用）。
  const hashFn = typeof opts.semanticHashFn === 'function' ? opts.semanticHashFn : defaultSemanticHash;
  const before = hashFn(sheetFile);
  if (typeof before !== 'string' || !before) {
    throw failure('REPLACE_FAILED', 'semanticHashFn 必须返回非空字符串');
  }

  // ③ 写 + ④ 重读身份 + ⑤ 引脚几何（一次会话调用完成，会话内也再核对一次预检快照）。
  let raw;
  try {
    raw = await invokeCode(
      sessionId,
      REPLACE_CODE,
      {
        identity: {
          projectId: identity.projectId,
          schematicName: identity.schematicName,
          pageName: identity.pageName,
        },
        primitiveId,
        libraryUuid,
        name,
        fromPinNumbers: fromPins.map((pin) => pin.pinNumber),
      },
      'guardedReplace',
    );
  } catch (e) {
    // 会话调用在传输层失败：可能 replace 已提交但还没落盘，after 可能等于 before。
    // 结论必须与 remapNets 的传输分支一致：按"是否已生效未知"要求快照回滚。
    throw buildTransportFailure(e, { before, hashFn, sheetFile });
  }

  if (!raw || raw.ok !== true) {
    throw translateSessionFailure(raw, { before, hashFn, sheetFile });
  }

  // ⑥ 写入后语义哈希（会话内已等落盘，磁盘可信）。
  let after;
  try {
    after = hashFn(sheetFile);
  } catch (e) {
    throw postWriteFailure('REPLACE_FAILED', `换件后计算语义哈希失败：${e.message}`, { before, after: null, cause: e });
  }
  const persisted = !!(raw.persist && raw.persist.ok);
  if (!persisted && after === before) {
    const persistError = postWriteFailure(
      'PERSIST_FAILED',
      `换件已提交但落盘未完成（${(raw.persist && raw.persist.code) || 'PERSIST_FAILED'}），图页语义哈希未变化，无法确认结果`,
      { before, after },
    );
    // 结果不确定：队列里的写可能稍后才落盘，必须按改前快照回滚兜底。
    persistError.rollbackRequired = true;
    throw persistError;
  }

  const beforeComponent = raw.beforeComponent || {};
  const afterComponent = raw.afterComponent || {};
  if (afterComponent.primitiveId !== primitiveId || afterComponent.designator !== beforeComponent.designator || !afterComponent.designator) {
    throw postWriteFailure(
      'IDENTITY_LOST',
      `换件后器件身份变化：primitiveId ${beforeComponent.primitiveId} → ${afterComponent.primitiveId}，` +
        `designator ${JSON.stringify(beforeComponent.designator)} → ${JSON.stringify(afterComponent.designator)}`,
      { before, after, beforeComponent, afterComponent },
    );
  }

  const displacement = checkPinDisplacement(raw.beforePins || [], raw.afterPins || []);
  return {
    ok: true,
    before,
    after,
    needsRepair: displacement.moved,
    movedPins: displacement.movedPins,
    persisted,
    beforeComponent,
    afterComponent,
  };
}

/**
 * 网络重映射：逐个 `sch_SourcePrimitiveAttribute.updateNetLabel`，最后等落盘。
 * 任一条失败抛 `NET_REMAP_FAILED`（部分成功时带 applied / rollbackRequired）。
 * @param {string} sessionId
 * @param {{projectId: string, schematicName: string, pageName: string}} identity
 * @param {Array<{primitiveId: string, net: string}>} updates
 */
async function remapNets(sessionId, identity, updates) {
  requireNonEmptyString(sessionId, 'sessionId', 'NET_REMAP_FAILED');
  if (!identity || typeof identity !== 'object') throw failure('NET_REMAP_FAILED', 'identity 必须包含工程/原理图/图页标识');
  requireNonEmptyString(identity.projectId, 'identity.projectId', 'NET_REMAP_FAILED');
  requireNonEmptyString(identity.schematicName, 'identity.schematicName', 'NET_REMAP_FAILED');
  requireNonEmptyString(identity.pageName, 'identity.pageName', 'NET_REMAP_FAILED');
  if (!Array.isArray(updates) || updates.length === 0) throw failure('NET_REMAP_FAILED', 'updates 必须是非空数组');

  const normalized = updates.map((update, index) => {
    if (!update || typeof update !== 'object') throw failure('NET_REMAP_FAILED', `updates[${index}] 必须是对象`);
    return {
      primitiveId: requireNonEmptyString(update.primitiveId, `updates[${index}].primitiveId`, 'NET_REMAP_FAILED'),
      net: requireNonEmptyString(update.net, `updates[${index}].net`, 'NET_REMAP_FAILED'),
    };
  });

  let raw;
  try {
    raw = await invokeCode(
      sessionId,
      REMAP_CODE,
      {
        identity: {
          projectId: identity.projectId,
          schematicName: identity.schematicName,
          pageName: identity.pageName,
        },
        updates: normalized,
      },
      'remapNets',
    );
  } catch (e) {
    // 传输层失败时无法知道会话内已经写过几条网络标签：保守标记"可能已部分写入"。
    const err = failure('NET_REMAP_FAILED', `网络重映射调用在会话内失败（可能已部分写入）：${e.message}`, {
      cause: e,
      appliedUnknown: true,
      rollbackRequired: true,
    });
    err.rollbackHint = 'sch_Document 没有命令组事务；传输失败无法确认哪些网络标签已写入，请按改前快照回滚';
    throw err;
  }
  if (!raw || raw.ok !== true) {
    throw failure('NET_REMAP_FAILED', (raw && raw.message) || '网络重映射失败');
  }

  const failed = (raw.results || []).filter((item) => !item.ok);
  if (failed.length) {
    const applied = (raw.results || []).filter((item) => item.ok).map((item) => item.primitiveId);
    const detail = failed
      .map((item) => `${item.primitiveId} → ${item.net}（${item.code}${item.message ? '：' + item.message : ''}）`)
      .join('；');
    const err = failure('NET_REMAP_FAILED', `网络重映射失败 ${failed.length}/${raw.results.length}：${detail}`, {
      applied,
      failed,
    });
    if (applied.length) {
      err.partial = true;
      err.rollbackRequired = true;
      err.rollbackHint = 'sch_Document 没有命令组事务；已成功的网络标签需按替换前快照回滚或重新映射';
    }
    throw err;
  }
  if (!raw.persist || raw.persist.ok !== true) {
    throw failure('NET_REMAP_FAILED', `网络标签已改但落盘未完成（${(raw.persist && raw.persist.code) || 'PERSIST_FAILED'}），无法确认结果`, {
      applied: normalized.map((item) => item.primitiveId),
      appliedUnknown: true,
      // 与 guardedReplace 对"写已进队列但未落盘"的结论保持一致：必须按快照回滚。
      rollbackRequired: true,
    });
  }
}

/**
 * PCB 同步：打开 PCB 文档后 `pcb_Document.importChanges(schematicUuid, true)`。
 * 不传 schematicUuid 时自动取工程内第一张原理图。
 *
 * **语义是“已请求同步（未验证）”，不是“PCB 已同步”。** R13：`importChanges` 对不存在的
 * schematicUuid 也返回 `true`，返回值不能证明归属或生效；v1 的 `readBoard` 不返回焊盘、
 * 夹具 PCB 也没有已放置封装，无法“同步后重读焊盘网络”复核。因此本函数只保证调用发出
 * 并落盘，返回 `{syncRequested:true, verified:false}`；调用方不得据此声称 PCB 已同步。
 * @param {string} sessionId
 * @param {string} [schematicUuid]
 * @returns {Promise<{syncRequested: true, verified: false, pcbUuid: string, schematicUuid: string, note: string}>}
 */
async function syncPcb(sessionId, schematicUuid) {
  requireNonEmptyString(sessionId, 'sessionId', 'PCB_SYNC_FAILED');
  if (schematicUuid !== undefined && (typeof schematicUuid !== 'string' || !schematicUuid)) {
    throw failure('PCB_SYNC_FAILED', 'schematicUuid 必须是非空字符串（或省略以自动取第一张原理图）');
  }
  const args = schematicUuid ? { schematicUuid } : {};
  let raw;
  try {
    raw = await invokeCode(sessionId, SYNC_PCB_CODE, args, 'syncPcb');
  } catch (e) {
    throw failure('PCB_SYNC_FAILED', `PCB 同步请求在会话内失败（未验证是否已同步）：${e.message}`, { cause: e });
  }
  if (!raw || raw.ok !== true) {
    throw failure('PCB_SYNC_FAILED', `${(raw && raw.code) || 'PCB_SYNC_FAILED'} ${(raw && raw.message) || ''}`.trim(), {
      upstreamCode: raw && raw.code,
    });
  }
  if (!raw.persist || raw.persist.ok !== true) {
    throw failure(
      'PCB_SYNC_FAILED',
      `importChanges 已执行但落盘未完成（${(raw.persist && raw.persist.code) || 'PERSIST_FAILED'}）；同步是否生效未验证`,
      {
        imported: true,
        syncRequested: true,
        verified: false,
        pcbUuid: raw.pcbUuid,
      },
    );
  }
  // 只声明“请求已发出、未验证”：importChanges 返回 true 不能当作同步生效的证据。
  return {
    syncRequested: true,
    verified: false,
    pcbUuid: raw.pcbUuid,
    schematicUuid: raw.schematicUuid,
    note: '已请求同步（未验证）：importChanges 返回 true 不代表同步生效，v1 无法复核 PCB 焊盘',
  };
}

module.exports = {
  guardedReplace,
  remapNets,
  syncPcb,
  readTargetPinNumbers,
  translateSessionFailure,
  buildTransportFailure,
  COMMAND_GROUP_SUPPORT,
  INVOKE_TIMEOUT_MS,
};
