'use strict';

// ---------------------------------------------------------------------------
// Task 6 / L5：复验汇总（真会话层）
//
// 【调用顺序是硬约束，改动前先读这一段】
//  `importChanges` 写入的新图元对网表 / DRC / 飞线引擎要**重开工程**才可见。
//  因此 `verify()` 的 `sessionId` **必须**是改完并重开工程后的会话：
//      const before = { ...(await snapshot(dir)), ...(await captureBefore(oldSession)) };
//      await syncPcb(oldSession);                 // 写入并落盘
//      await closeSession(oldSession);
//      const reopened = await openProject(projFile, true);   // ← 重开
//      const result = await verify({ sessionId: reopened, identity, beforeSnapshot: before, afterDir: dir });
//  若拿旧会话调用，读到的是旧画布快照：ERC / DRC / 网表 / 飞线全部失去意义。
//
// 【实测接口形状（lceda-pro 4.1.126）】
//  - `sch_Drc.check(true,false,true)` → `ISCH_DrcError[]`（type: fatalError/error/warn，rule，net）。
//  - `pcb_Drc.check(true,false,true)` → **分组树**，顶层长度是类别数不是错误数；本文递归展平。
//  - `sch_ManufactureData.getBomFile('x','csv')` → `File`，字节是 UTF-16LE + BOM（见 bom.js）；
//    `File.text()` 会按 UTF-8 解成乱码，所以本模块只取 `arrayBuffer()` 再 base64 传回，
//    由 Node 侧 `parseBom` 显式按 `FF FE` 解码。
//  - `getBomFile` / `getNetlistFile` / `getAssemblyVariantsConfigs` 都是 **beta**：运行时可能
//    返回 `undefined` 或抛错。遇到这种情况不崩溃，对应字段返回 `{available:false, reason}`，
//    由报告单列为「未验证项」。
//  - BOM 必须固定装配变量后再比（否则变量切换会产生假差异）：先读
//    `getAssemblyVariantsConfigs()`，优先 `basis`，把同一个 config 传给前后两次 BOM 导出。
//  - `sch_ManufactureData.getNetlistFile()` 不传类型时返回 JLCEDA `.enet`（JSON，含
//    components[].pinInfoMap[].net）；显式传 JLCEDA_PRO/EASYEDA_PRO/PROTEL2 在本机返回
//    undefined，所以这里只用默认参数。
//  - 残留飞线 = `pcb_Document.getRatlines()` 分页计数（先确保飞线计算处于 active）。
//    这是**实测值**：取不到时返回 `available:false`，绝不填 0。
//
// 【改前数据从哪来】
//  改后无法再导出“改前 BOM / 网表”，因此 verify 从 `beforeSnapshot` 里取：
//    - `beforeSnapshot.bom`      ← `captureBefore(session).bom`
//    - `beforeSnapshot.netlist`  ← `captureBefore(session).netlist`
//    - `beforeSnapshot.geom`     ← `snapshot(dir).geom`（Task 1）
//  BOM / 网表缺失时对应项 `available:false` 并写明原因，不会伪造成“通过”。
// ---------------------------------------------------------------------------

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { invoke } = require('../client/cli');
const { geomHash } = require('../snapshot');
const { parseBom, diffBom, decodeBom } = require('./bom');

const GEOM_TYPES = ['LINE', 'ARC', 'VIA', 'COMPONENT'];
// 复验一次要串行跑 ERC / BOM / 网表 / PCB DRC / 飞线；全套测试并行时客户端的
// invoke 会排队，180s 的预算会把“排队等待”误判成超时（并留下仍在运行的渲染）。
const INVOKE_TIMEOUT_MS = 300000;
const WAIT_PROJECT_MS = 30000;
const MAX_BOM_BYTES = 8 * 1024 * 1024;
const RATLINE_PAGE_LIMIT = 200;
const RATLINE_MAX_PAGES = 200;
// 飞线计算收敛轮询上限：状态不是 active 时最多等这么久，超时即判“计数不可信”。
const RATLINE_ACTIVE_WAIT_MS = 15000;

// ---------------------------------------------------------------------------
// 会话内代码
// ---------------------------------------------------------------------------

const PRELUDE = [
  "const ecoSleep = (ms) => new Promise((r) => eda.sys_Timer.setTimeoutTimer('eco-verify-' + Math.random(), ms, r));",
  'const ecoWaitProject = async (timeoutMs) => {',
  '  const until = Date.now() + timeoutMs;',
  '  while (Date.now() < until) {',
  '    try { await eda.dmt_Project.waitForReady(); } catch (e) { /* 工程切换中，下一轮重试 */ }',
  '    const info = await eda.dmt_Project.getCurrentProjectInfo();',
  '    if (info && info.uuid) return info;',
  '    await ecoSleep(300);',
  '  }',
  "  throw new Error('PROJECT_NOT_READY: ' + timeoutMs + 'ms 内没有读到当前工程信息');",
  '};',
].join('\n');

// 打开指定图页并等画布重建完成。ERC / BOM / 网表都依赖画布计算结果。
const OPEN_SCHEMATIC = `
const args = __CLI__.args || {};
const identity = args.identity || null;
const info = await ecoWaitProject(${WAIT_PROJECT_MS});
const schematics = await (async () => {
  let list = await eda.dmt_Schematic.getAllSchematicsInfo();
  const deadline = Date.now() + 30000;
  while ((!Array.isArray(list) || list.length === 0) && Date.now() < deadline) {
    await ecoSleep(300);
    list = await eda.dmt_Schematic.getAllSchematicsInfo();
  }
  return list;
})();
let pageUuid = null;
let matchedSchematic = null;
let matchedPage = null;
for (const schematic of schematics || []) {
  if (identity && String(schematic.name) !== String(identity.schematicName)) continue;
  for (const page of schematic.page || []) {
    if (identity && String(page.name) !== String(identity.pageName)) continue;
    pageUuid = page.uuid;
    matchedSchematic = schematic;
    matchedPage = page;
    break;
  }
  if (pageUuid) break;
}
if (!pageUuid) {
  return {
    ok: false,
    code: 'PAGE_NOT_FOUND',
    message: '找不到图页 ' + (identity ? identity.schematicName + '/' + identity.pageName : '（未指定）'),
  };
}
const tab = await eda.dmt_EditorControl.openDocument(pageUuid);
if (!tab) return { ok: false, code: 'DOC_OPEN_FAILED', message: '图页 ' + pageUuid + ' 打开失败' };
let ready = false;
const readyDeadline = Date.now() + 30000;
while (Date.now() < readyDeadline) {
  const budget = Math.max(500, readyDeadline - Date.now());
  if (await eda.dmt_EditorControl.waitForDocumentReady(tab, budget)) { ready = true; break; }
  await ecoSleep(300);
}
if (!ready) return { ok: false, code: 'DOC_NOT_READY', message: '图页 30s 内未就绪' };
const barrier = await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 });
if (!barrier || barrier.ok !== true) {
  return {
    ok: false,
    code: 'CANVAS_NOT_CONSISTENT',
    message: '原理图画布一致性未收敛（timeout=' + !!(barrier && barrier.timeout) + '）',
    details: (barrier && barrier.details) || null,
  };
}
const sessionIdentity = {
  projectId: String(info.uuid || ''),
  schematicName: String((matchedSchematic && matchedSchematic.name) || ''),
  pageName: String((matchedPage && matchedPage.name) || ''),
};
`;

// 原理图 DRC（本客户端把 ERC 归在 sch_Drc.check）。
const ERC_CODE = `
let ercOut = { ok: false, reason: '未执行' };
try {
  const violations = await eda.sch_Drc.check(true, false, true);
  const list = Array.isArray(violations) ? violations : [];
  const counts = { fatalError: 0, error: 0, warn: 0, other: 0 };
  const trimmed = [];
  for (const item of list) {
    const type = item && item.type ? String(item.type) : 'unknown';
    if (type === 'fatalError') counts.fatalError += 1;
    else if (type === 'error') counts.error += 1;
    else if (type === 'warn' || type === 'warning') counts.warn += 1;
    else counts.other += 1;
    if (trimmed.length < 100) {
      const primitives = Array.isArray(item && item.primitives) ? item.primitives : [];
      trimmed.push({
        type: type,
        rule: String((item && item.rule) || ''),
        net: String((item && item.net) || ''),
        primitives: primitives.slice(0, 5).map((p) => ({
          name: String((p && p.name) || ''),
          primitiveId: String((p && p.primitiveId) || ''),
        })),
      });
    }
  }
  ercOut = { ok: true, counts: counts, total: list.length, items: trimmed, truncated: list.length > trimmed.length };
} catch (e) {
  ercOut = { ok: false, reason: 'SCH_Drc.check 调用失败：' + String((e && e.message) || e) };
}
`;

// BOM：固定装配变量 + 取字节（不经过 File.text()，避免 UTF-16 被按 UTF-8 解码）。
const BOM_CODE = `
let bomOut = { ok: false, reason: '未执行' };
try {
  let variants = [];
  let variantsError = null;
  try {
    const got = await eda.sch_ManufactureData.getAssemblyVariantsConfigs();
    if (Array.isArray(got)) {
      variants = got.map((v) => ({ text: String((v && v.text) || ''), value: String((v && v.value) || '') }));
    } else if (got) {
      variantsError = 'getAssemblyVariantsConfigs 返回非数组：' + typeof got;
    }
  } catch (e) {
    variantsError = String((e && e.message) || e);
  }
  const wanted = args.variant || null;
  let chosen = null;
  if (wanted && wanted.value) {
    const hit = variants.find((v) => v.value === String(wanted.value));
    chosen = hit || { text: String(wanted.text || wanted.value), value: String(wanted.value) };
  } else {
    const basis = variants.find((v) => /^(basis|base|default)$/i.test(v.value)) || variants[0];
    chosen = basis || null;
  }
  let file = null;
  let variantError = null;
  try {
    file = await eda.sch_ManufactureData.getBomFile(
      'eco-bom', 'csv', undefined, undefined, undefined, undefined, undefined, chosen || undefined
    );
  } catch (e) {
    variantError = '带变体调用失败，已回退默认变体：' + String((e && e.message) || e);
    chosen = null;
    file = await eda.sch_ManufactureData.getBomFile('eco-bom', 'csv');
  }
  if (!file) {
    bomOut = {
      ok: false,
      reason: 'getBomFile 返回 undefined（beta 接口在本机不可用）',
      variants: variants,
      variant: chosen,
      variantError: variantError,
    };
  } else {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length > ${MAX_BOM_BYTES}) {
      bomOut = {
        ok: false,
        reason: 'BOM 文件 ' + bytes.length + ' 字节，超过 ' + ${MAX_BOM_BYTES} + ' 上限，拒绝通过 JSON 回传',
        variants: variants,
        variant: chosen,
      };
    } else {
      let binary = '';
      for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
      bomOut = {
        ok: true,
        name: String(file.name || 'eco-bom.csv'),
        size: bytes.length,
        base64: typeof btoa === 'function' ? btoa(binary) : '',
        variants: variants,
        variantsError: variantsError,
        variant: chosen,
        variantError: variantError,
      };
    }
  }
} catch (e) {
  bomOut = { ok: false, reason: 'getBomFile 调用失败：' + String((e && e.message) || e) };
}
`;

const NETLIST_CODE = `
let netlistOut = { ok: false, reason: '未执行' };
try {
  const file = await eda.sch_ManufactureData.getNetlistFile();
  if (!file) {
    netlistOut = { ok: false, reason: 'getNetlistFile 返回 undefined（beta 接口在本机不可用）' };
  } else {
    const content = await file.text();
    netlistOut = {
      ok: true,
      name: String(file.name || ''),
      size: typeof file.size === 'number' ? file.size : content.length,
      text: content,
    };
  }
} catch (e) {
  netlistOut = { ok: false, reason: 'getNetlistFile 调用失败：' + String((e && e.message) || e) };
}
`;

// PCB DRC + 残留飞线（必须最后跑：打开 PCB 文档会切走原理图编辑器）。
const PCB_CODE = `
let pcbOut = { ok: false, reason: '未执行' };
let drcOut = { ok: false, reason: '未执行' };
let ratlineOut = { ok: false, reason: '未执行' };
try {
  const pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
  if (!pcbs || !pcbs.length) {
    pcbOut = { ok: false, reason: '工程内没有 PCB' };
  } else {
    const pcb = pcbs[0];
    const ptab = await eda.dmt_EditorControl.openDocument(pcb.uuid);
    if (!ptab) {
      pcbOut = { ok: false, reason: 'PCB 文档打开失败' };
    } else {
      let pReady = false;
      for (let i = 0; i < 60; i += 1) {
        if (await eda.dmt_EditorControl.waitForDocumentReady(ptab, 5000)) { pReady = true; break; }
        await ecoSleep(300);
      }
      if (!pReady) {
        pcbOut = { ok: false, reason: 'PCB 文档 30s 内未就绪' };
      } else {
        pcbOut = { ok: true, uuid: String(pcb.uuid || ''), name: String(pcb.name || '') };

        // 残留飞线：先等飞线计算收敛，再分页读完，最后与客户端 total 交叉校验。
        // “可能没算完的 0”绝不能写成实测通过：状态不 active / 分页截断 / 计数对不上
        // 一律返回 ok:false，由 Node 侧降级为 available:false 并在报告里摆出两个数。
        try {
          let status = String(await eda.pcb_Document.getCalculatingRatlineStatus());
          if (status !== 'active') {
            try { await eda.pcb_Document.startCalculatingRatline(); } catch (e) { /* 起不来就继续轮询状态 */ }
            let waited = 0;
            while (status !== 'active' && waited < ${RATLINE_ACTIVE_WAIT_MS}) {
              await ecoSleep(500);
              waited += 500;
              try { status = String(await eda.pcb_Document.getCalculatingRatlineStatus()); } catch (e) { status = 'status-error'; }
            }
          }
          if (status !== 'active') {
            ratlineOut = {
              ok: false,
              reason: '飞线计算未在 ${RATLINE_ACTIVE_WAIT_MS}ms 内进入 active（当前 ' + status + '），计数不可信',
            };
          } else {
            let cursor;
            let pages = 0;
            let total = 0;
            let hasMore = false;
            let truncated = false;
            let clientTotal = null;
            let pageFailed = false;
            const sampleNets = [];
            do {
              const page = await eda.pcb_Document.getRatlines({ limit: ${RATLINE_PAGE_LIMIT}, cursor: cursor });
              if (!page) { pageFailed = true; ratlineOut = { ok: false, reason: 'getRatlines 返回 null', pages: pages }; break; }
              const items = Array.isArray(page.items) ? page.items : [];
              total += items.length;
              pages += 1;
              for (const item of items) {
                if (item && item.net && sampleNets.length < 20 && sampleNets.indexOf(String(item.net)) < 0) {
                  sampleNets.push(String(item.net));
                }
              }
              if (typeof page.total === 'number') clientTotal = page.total;
              hasMore = !!page.hasMore;
              cursor = page.nextCursor;
              if (pages >= ${RATLINE_MAX_PAGES} && hasMore) { truncated = true; break; }
            } while (hasMore);
            if (!pageFailed) {
              if (truncated) {
                ratlineOut = {
                  ok: false,
                  reason: '分页达到 ${RATLINE_MAX_PAGES} 页上限，计数不完整',
                  count: total,
                  clientTotal: clientTotal,
                  pages: pages,
                  truncated: true,
                  sampleNets: sampleNets,
                };
              } else if (typeof clientTotal === 'number' && clientTotal !== total) {
                ratlineOut = {
                  ok: false,
                  reason: '分页累加 ' + total + ' 条与客户端 total ' + clientTotal + ' 条不一致（可能未算完）',
                  count: total,
                  clientTotal: clientTotal,
                  pages: pages,
                  truncated: false,
                  sampleNets: sampleNets,
                };
              } else {
                ratlineOut = {
                  ok: true,
                  count: total,
                  pages: pages,
                  truncated: false,
                  clientTotal: clientTotal,
                  sampleNets: sampleNets,
                };
              }
            }
          }
        } catch (e) {
          ratlineOut = { ok: false, reason: '飞线计数失败：' + String((e && e.message) || e) };
        }

        // PCB DRC 返回分组树：递归展平成叶子，再按类别统计。
        try {
          const groups = await eda.pcb_Drc.check(true, false, true);
          const categories = Array.isArray(groups) ? groups.length : 0;
          const leaves = [];
          const walk = (nodes) => {
            for (const node of nodes || []) {
              if (Array.isArray(node && node.list)) {
                if (node.list.length) walk(node.list);
                else if (node && typeof node === 'object' && (node.errorType || node.ruleName)) leaves.push(node);
                continue;
              }
              if (node && typeof node === 'object') leaves.push(node);
            }
          };
          if (Array.isArray(groups)) walk(groups);
          const byType = {};
          const trimmed = [];
          for (const leaf of leaves) {
            const errorType = String((leaf && (leaf.errorType || leaf.ruleName)) || '未知');
            byType[errorType] = (byType[errorType] || 0) + 1;
            if (trimmed.length < 100) {
              trimmed.push({
                errorType: errorType,
                ruleName: String((leaf && leaf.ruleName) || ''),
                explanation: String((leaf && leaf.explanation && leaf.explanation.str) || '').slice(0, 200),
              });
            }
          }
          drcOut = {
            ok: true,
            categories: categories,
            total: leaves.length,
            byType: byType,
            items: trimmed,
            truncated: leaves.length > trimmed.length,
          };
        } catch (e) {
          drcOut = { ok: false, reason: 'PCB_Drc.check 调用失败：' + String((e && e.message) || e) };
        }
      }
    }
  }
} catch (e) {
  pcbOut = { ok: false, reason: 'PCB 读取失败：' + String((e && e.message) || e) };
}
`;

const RETURN_BASE = `return {
  ok: true,
  projectId: sessionIdentity.projectId,
  schematicName: sessionIdentity.schematicName,
  pageName: sessionIdentity.pageName,
`;

const CAPTURE_CODE = `${PRELUDE}
${OPEN_SCHEMATIC}
${BOM_CODE}
${NETLIST_CODE}
${RETURN_BASE}
  bom: bomOut,
  netlist: netlistOut,
};`;

const VERIFY_CODE = `${PRELUDE}
${OPEN_SCHEMATIC}
${ERC_CODE}
${BOM_CODE}
${NETLIST_CODE}
${PCB_CODE}
${RETURN_BASE}
  erc: ercOut,
  bom: bomOut,
  netlist: netlistOut,
  pcb: pcbOut,
  drc: drcOut,
  ratlines: ratlineOut,
};`;

// ---------------------------------------------------------------------------
// 错误与参数
// ---------------------------------------------------------------------------

function failure(code, message, extra) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function requireSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) {
    throw failure('VERIFY_FAILED', `sessionId 必须是非空字符串（必须是改完并重开工程后的会话）`);
  }
  return sessionId;
}

function normalizeIdentity(identity) {
  if (!identity || typeof identity !== 'object') {
    throw failure('VERIFY_FAILED', 'identity 必须包含 projectId / schematicName / pageName');
  }
  for (const key of ['projectId', 'schematicName', 'pageName']) {
    if (typeof identity[key] !== 'string' || !identity[key]) {
      throw failure('VERIFY_FAILED', `identity.${key} 必须是非空字符串`);
    }
  }
  return { projectId: identity.projectId, schematicName: identity.schematicName, pageName: identity.pageName };
}

async function invokeCode(sessionId, source, args, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eco-copilot-verify-'));
  try {
    const file = path.join(dir, 'probe.js');
    fs.writeFileSync(file, source, 'utf8');
    const envelope = await invoke(sessionId, file, args, INVOKE_TIMEOUT_MS);
    if (!envelope || envelope.ok !== true) {
      const code = envelope && envelope.error && envelope.error.code ? envelope.error.code : 'UNKNOWN';
      const message = envelope && envelope.error && envelope.error.message ? envelope.error.message : 'invoke 返回 ok:false';
      throw failure('VERIFY_INVOKE_FAILED', `${label} ${code}: ${message}`, { upstreamCode: code });
    }
    return envelope.value;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 纯映射函数（导出以便离线回归）
// ---------------------------------------------------------------------------

/**
 * JLCEDA `.enet`（JSON）→ 逐脚网络表。
 * 结构：components[<uuid>] = { props: { Designator }, pinInfoMap: { <pin>: { number, net } } }
 * @param {string} text
 * @returns {{available: true, format: string, version: string, pins: Array<{designator: string, pinNumber: string, net: string}>}
 *   | {available: false, reason: string}}
 */
function parseNetlistText(text) {
  if (typeof text !== 'string' || !text.trim()) return { available: false, reason: '网表内容为空' };
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    return { available: false, reason: `网表不是 JSON（当前只解析 JLCEDA .enet）：${e.message}` };
  }
  if (!doc || typeof doc !== 'object' || !doc.components || typeof doc.components !== 'object') {
    return { available: false, reason: '网表缺少 components 字段' };
  }
  const pins = [];
  for (const component of Object.values(doc.components)) {
    if (!component || typeof component !== 'object') continue;
    const designator = String((component.props && component.props.Designator) || '');
    if (!designator) continue;
    const pinMap = component.pinInfoMap && typeof component.pinInfoMap === 'object' ? component.pinInfoMap : {};
    for (const pin of Object.values(pinMap)) {
      if (!pin || typeof pin !== 'object') continue;
      const rawPinNumber = pin.number === undefined || pin.number === null ? pin.pinNumber : pin.number;
      const pinNumber = rawPinNumber === undefined || rawPinNumber === null ? '' : String(rawPinNumber);
      if (!pinNumber) continue;
      const net = pin.net === undefined || pin.net === null ? '' : String(pin.net);
      pins.push({ designator, pinNumber, net });
    }
  }
  return { available: true, format: 'ENET', version: typeof doc.version === 'string' ? doc.version : '', pins };
}

/** 改前网表：支持 captureBefore().netlist / 原始 .enet 文本 / 引脚数组。 */
function normalizeBeforeNetlist(value) {
  if (value === undefined || value === null) {
    return {
      available: false,
      reason: '未提供改前网表（beforeSnapshot.netlist）；请在改前用 captureBefore() 采集并传入',
    };
  }
  if (typeof value === 'string') return parseNetlistText(value);
  if (Array.isArray(value)) return { available: true, format: 'pins', pins: value };
  if (typeof value === 'object') {
    if (value.available === false) return { available: false, reason: value.reason || '改前网表不可用' };
    if (Array.isArray(value.pins)) return { available: true, format: value.format || 'pins', pins: value.pins };
    if (typeof value.text === 'string') return parseNetlistText(value.text);
  }
  return { available: false, reason: '改前网表格式无法识别' };
}

/**
 * 逐脚网表 diff。键 = designator + pinNumber；空网络也参与比较（引脚消失同样是变化）。
 * @param {{available: boolean, pins?: Array<object>, reason?: string}} before
 * @param {{available: boolean, pins?: Array<object>, reason?: string}} after
 */
function compareNetlists(before, after) {
  if (!before || !before.available || !after || !after.available) {
    const reasons = [];
    if (!before || !before.available) reasons.push(`改前：${(before && before.reason) || '不可用'}`);
    if (!after || !after.available) reasons.push(`改后：${(after && after.reason) || '不可用'}`);
    return {
      available: false,
      reason: reasons.join('；'),
      beforePins: before && Array.isArray(before.pins) ? before.pins.length : null,
      afterPins: after && Array.isArray(after.pins) ? after.pins.length : null,
      added: [],
      removed: [],
      changed: [],
      unchanged: null,
    };
  }
  const keyOf = (pin) => `${pin.designator}\u0000${pin.pinNumber}`;
  const beforeMap = new Map(before.pins.map((pin) => [keyOf(pin), pin]));
  const afterMap = new Map(after.pins.map((pin) => [keyOf(pin), pin]));
  const added = [];
  const removed = [];
  const changed = [];

  for (const [key, pin] of afterMap) {
    if (!beforeMap.has(key)) {
      added.push({ designator: pin.designator, pinNumber: pin.pinNumber, net: pin.net });
      continue;
    }
    const previous = beforeMap.get(key);
    if (String(previous.net || '') !== String(pin.net || '')) {
      changed.push({ designator: pin.designator, pinNumber: pin.pinNumber, before: previous.net, after: pin.net });
    }
  }
  for (const [key, pin] of beforeMap) {
    if (!afterMap.has(key)) removed.push({ designator: pin.designator, pinNumber: pin.pinNumber, net: pin.net });
  }

  const sortByPin = (a, b) =>
    a.designator === b.designator ? (a.pinNumber < b.pinNumber ? -1 : 1) : a.designator < b.designator ? -1 : 1;
  return {
    available: true,
    format: after.format || 'ENET',
    beforePins: before.pins.length,
    afterPins: after.pins.length,
    added: added.sort(sortByPin),
    removed: removed.sort(sortByPin),
    changed: changed.sort(sortByPin),
    unchanged: added.length === 0 && removed.length === 0 && changed.length === 0,
  };
}

/** 会话返回的 BOM（base64 字节）→ 文本 + 聚合行。 */
function decodeSessionBom(rawBom) {
  if (!rawBom || rawBom.ok !== true) {
    return { available: false, reason: (rawBom && rawBom.reason) || 'BOM 未返回' };
  }
  if (!rawBom.base64) {
    return { available: false, reason: 'BOM 字节为空（btoa 不可用或 arrayBuffer 读取失败）' };
  }
  const buffer = Buffer.from(rawBom.base64, 'base64');
  try {
    const decoded = decodeBom(buffer);
    const rows = parseBom(buffer);
    return {
      available: true,
      fileName: rawBom.name || '',
      size: buffer.length,
      encoding: decoded.encoding,
      text: decoded.text,
      rows,
      variant: rawBom.variant || null,
      variants: rawBom.variants || [],
      variantError: rawBom.variantError || null,
      variantsError: rawBom.variantsError || null,
    };
  } catch (e) {
    return { available: false, reason: `BOM 解析失败：${e.message}` };
  }
}

/** 改前 BOM：支持 captureBefore().bom（含 rows/text）/ 原始 Buffer / 文本 / 已解析行。 */
function readBeforeBom(beforeSnapshot) {
  const value = beforeSnapshot && typeof beforeSnapshot === 'object' ? beforeSnapshot.bom : beforeSnapshot;
  if (value === undefined || value === null) {
    return { rows: null, reason: '未提供改前 BOM（beforeSnapshot.bom）；请在改前用 captureBefore() 采集并传入' };
  }
  if (Array.isArray(value)) return { rows: value, reason: null };
  if (value && typeof value === 'object' && value.available === false) {
    return { rows: null, reason: value.reason || '改前 BOM 不可用' };
  }
  try {
    if (Buffer.isBuffer(value)) return { rows: parseBom(value), reason: null };
    if (typeof value === 'string') return { rows: parseBom(value), reason: null };
    if (value && typeof value === 'object') {
      if (Array.isArray(value.rows)) return { rows: value.rows, reason: null };
      if (typeof value.text === 'string') return { rows: parseBom(value.text), reason: null };
    }
  } catch (e) {
    return { rows: null, reason: `改前 BOM 解析失败：${e.message}` };
  }
  return { rows: null, reason: '改前 BOM 格式无法识别' };
}

/**
 * 飞线计数的完整性守卫（复审 Important 2）。
 * 只有「状态 active、分页未截断、分页累加与客户端 page.total 一致」才算实测通过；
 * 任一不满足都降级为 `available:false`，并保留两个计数供报告写出差值——
 * 一个可能没算完的 0，比承认“没测出来”更危险。
 * @param {{ok?: boolean, reason?: string, count?: number, clientTotal?: number|null,
 *   pages?: number, truncated?: boolean, sampleNets?: string[]}} rawRat
 */
function normalizeRatlineResult(rawRat) {
  const raw = rawRat && typeof rawRat === 'object' ? rawRat : {};
  const base = {
    method: 'PCB_Document.getRatlines',
    count: typeof raw.count === 'number' ? raw.count : null,
    clientTotal: typeof raw.clientTotal === 'number' ? raw.clientTotal : null,
    pages: typeof raw.pages === 'number' ? raw.pages : null,
    truncated: !!raw.truncated,
    sampleNets: Array.isArray(raw.sampleNets) ? raw.sampleNets : [],
  };
  if (raw.ok !== true) {
    return { ...base, available: false, reason: raw.reason || '未执行飞线计数' };
  }
  if (base.truncated) {
    return {
      ...base,
      available: false,
      reason: `分页达到上限（${base.pages === null ? '?' : base.pages} 页），计数不完整`,
    };
  }
  if (base.count === null) {
    return { ...base, available: false, reason: '飞线计数缺失' };
  }
  if (base.clientTotal !== null && base.clientTotal !== base.count) {
    return {
      ...base,
      available: false,
      reason: `分页累加 ${base.count} 条与客户端 total ${base.clientTotal} 条不一致（可能未算完）`,
    };
  }
  return { ...base, available: true, reason: null };
}

// ---------------------------------------------------------------------------
// 对外接口
// ---------------------------------------------------------------------------

/**
 * 改前采集：在**改之前**的会话里取 BOM（固定装配变量）与网表，结果塞进 beforeSnapshot：
 *   const before = { ...(await snapshot(dir)), ...(await captureBefore(session)) };
 * 采集失败不抛错，对应字段返回 `{available:false, reason}`。
 * @param {string} sessionId 改前会话
 * @param {{identity?: object, variant?: object}} [opts]
 * @returns {Promise<{bom: object, netlist: object}>}
 */
async function captureBefore(sessionId, opts = {}) {
  const session = requireSessionId(sessionId);
  const identity = opts.identity ? normalizeIdentity(opts.identity) : null;
  const raw = await invokeCode(
    session,
    CAPTURE_CODE,
    { mode: 'capture', identity, variant: opts.variant || null },
    'captureBefore',
  );
  if (!raw || raw.ok !== true) {
    throw failure(raw && raw.code ? raw.code : 'CAPTURE_FAILED', (raw && raw.message) || '改前采集失败');
  }
  const bom = decodeSessionBom(raw.bom);
  const afterNet = raw.netlist && raw.netlist.ok === true ? parseNetlistText(raw.netlist.text) : null;
  return {
    identity: {
      projectId: String(raw.projectId || ''),
      schematicName: String(raw.schematicName || ''),
      pageName: String(raw.pageName || ''),
    },
    bom: bom.available
      ? {
          available: true,
          fileName: bom.fileName,
          size: bom.size,
          encoding: bom.encoding,
          text: bom.text,
          rows: bom.rows,
          variant: bom.variant,
          variants: bom.variants,
          variantError: bom.variantError,
        }
      : bom,
    netlist: afterNet && afterNet.available
      ? {
          available: true,
          format: afterNet.format,
          version: afterNet.version,
          pins: afterNet.pins,
          text: raw.netlist.text,
        }
      : {
          available: false,
          reason: (raw.netlist && raw.netlist.reason) || (afterNet && afterNet.reason) || '网表未返回',
        },
  };
}

/**
 * L5 复验汇总。
 *
 * **`sessionId` 必须是改完并重开工程后的会话**：`importChanges` 写入的新图元不会进入旧会话的
 * 画布快照，用旧会话调用会读到旧的 ERC / DRC / 网表 / 飞线（等于没验）。
 *
 * 返回：
 *  - `erc`      `{available, counts:{fatalError,error,warn}, items, ...}`（SCH_Drc.check 详细模式）
 *  - `drc`      `{available, categories, total, byType, items, ratlines:{available,count,...}}`
 *  - `netlist`  `{available, beforePins, afterPins, added, removed, changed, unchanged}`
 *  - `bom`      `{available, encoding, variant, beforeCount, afterCount, diff:{added,removed,changed,unchanged,dnpExcluded}}`
 *  - `geom`     `{available, unchanged, hash, beforeHash}`（只覆盖 LINE/ARC/VIA/COMPONENT）
 *
 * 任何 beta 接口不可用都返回 `{available:false, reason}`，不抛错、不伪造通过。
 * @param {object} opts
 * @param {string} opts.sessionId 重开工程后的会话
 * @param {{projectId: string, schematicName: string, pageName: string}} opts.identity
 * @param {object} opts.beforeSnapshot `snapshot(dir)` 结果 + `captureBefore(session)` 结果
 * @param {string} opts.afterDir 改后的工程目录（几何哈希与磁盘读取用）
 * @returns {Promise<object>}
 */
async function verify(opts = {}) {
  const sessionId = requireSessionId(opts.sessionId);
  const identity = normalizeIdentity(opts.identity);
  if (typeof opts.afterDir !== 'string' || !opts.afterDir) {
    throw failure('VERIFY_FAILED', 'afterDir 必须是改后工程目录路径');
  }
  const afterDir = path.resolve(opts.afterDir);
  const beforeSnapshot = opts.beforeSnapshot && typeof opts.beforeSnapshot === 'object' ? opts.beforeSnapshot : {};

  // 几何哈希：与改前快照的 geom 同口径（LINE/ARC/VIA/COMPONENT）。
  let geom;
  const beforeGeom = typeof beforeSnapshot.geom === 'string' ? beforeSnapshot.geom : null;
  try {
    const afterHash = geomHash(afterDir, GEOM_TYPES);
    geom = {
      available: true,
      hash: afterHash,
      beforeHash: beforeGeom,
      unchanged: beforeGeom === null ? null : afterHash === beforeGeom,
      types: GEOM_TYPES.slice(),
    };
  } catch (e) {
    geom = {
      available: false,
      hash: null,
      beforeHash: beforeGeom,
      unchanged: null,
      types: GEOM_TYPES.slice(),
      reason: `几何哈希计算失败：${e.message}`,
    };
  }

  // 重开后的会话必须与改前 identity 指向同一工程；不一致只告警（不阻断），但报告会写明。
  const beforeBomVariant = beforeSnapshot.bom && beforeSnapshot.bom.variant ? beforeSnapshot.bom.variant : null;
  const raw = await invokeCode(
    sessionId,
    VERIFY_CODE,
    { mode: 'full', identity, variant: beforeBomVariant },
    'verify',
  );
  if (!raw || raw.ok !== true) {
    throw failure((raw && raw.code) || 'VERIFY_SESSION_FAILED', (raw && raw.message) || '复验会话执行失败', {
      details: raw && raw.details,
    });
  }

  const sessionProjectId = String(raw.projectId || '');
  const identityWarning =
    sessionProjectId && sessionProjectId !== identity.projectId
      ? `重开会话的 projectId（${sessionProjectId}）与传入 identity（${identity.projectId}）不一致：请确认复验的是同一个工程`
      : null;

  // ERC
  const rawErc = raw.erc || { ok: false, reason: 'ERC 未返回' };
  let erc;
  if (rawErc.ok === true) {
    const counts = rawErc.counts || {};
    erc = {
      available: true,
      method: 'SCH_Drc.check(true,false,true)',
      counts: {
        fatalError: counts.fatalError || 0,
        error: counts.error || 0,
        warn: counts.warn || 0,
        other: counts.other || 0,
        total: rawErc.total || 0,
      },
      items: rawErc.items || [],
      truncated: !!rawErc.truncated,
    };
  } else {
    erc = { available: false, method: 'SCH_Drc.check(true,false,true)', reason: rawErc.reason || '未执行' };
  }

  // PCB DRC + 残留飞线
  const rawPcb = raw.pcb || { ok: false, reason: 'PCB 未读取' };
  const rawRat = raw.ratlines || { ok: false, reason: '飞线未计数' };
  const ratlines = normalizeRatlineResult(rawRat);
  let drc;
  if (rawPcb.ok !== true) {
    drc = { available: false, reason: rawPcb.reason || '工程内没有 PCB', ratlines };
  } else {
    const rawDrc = raw.drc || { ok: false, reason: 'PCB DRC 未返回' };
    drc = rawDrc.ok === true
      ? {
          available: true,
          method: 'PCB_Drc.check(true,false,true)',
          pcb: { uuid: rawPcb.uuid, name: rawPcb.name },
          categories: rawDrc.categories || 0,
          total: rawDrc.total || 0,
          byType: rawDrc.byType || {},
          items: rawDrc.items || [],
          truncated: !!rawDrc.truncated,
          ratlines,
        }
      : {
          available: false,
          method: 'PCB_Drc.check(true,false,true)',
          reason: rawDrc.reason || '未执行',
          ratlines,
        };
  }
  if (rawPcb.ok !== true) {
    drc.ratlines = { available: false, reason: rawPcb.reason || '工程内没有 PCB', method: 'PCB_Document.getRatlines' };
  }

  // 网表：改后自动采集，改前来自 beforeSnapshot.netlist。
  const afterNetlist =
    raw.netlist && raw.netlist.ok === true
      ? parseNetlistText(raw.netlist.text)
      : { available: false, reason: (raw.netlist && raw.netlist.reason) || 'getNetlistFile 未返回内容' };
  const netlist = compareNetlists(normalizeBeforeNetlist(beforeSnapshot.netlist), afterNetlist);

  // BOM：改后字节在 Node 侧显式按 UTF-16LE 解码；改前来自 beforeSnapshot.bom。
  const afterBom = decodeSessionBom(raw.bom);
  let bom;
  if (!afterBom.available) {
    bom = { available: false, reason: afterBom.reason };
  } else {
    const before = readBeforeBom(beforeSnapshot);
    const base = {
      available: true,
      fileName: afterBom.fileName,
      size: afterBom.size,
      encoding: afterBom.encoding,
      variant: afterBom.variant,
      variants: afterBom.variants,
      variantError: afterBom.variantError,
      variantsError: afterBom.variantsError,
      beforeCount: before.rows ? before.rows.length : null,
      afterCount: afterBom.rows.length,
      afterRows: afterBom.rows,
    };
    bom = before.rows
      ? { ...base, diff: diffBom(before.rows, afterBom.rows) }
      : { ...base, diff: null, diffReason: before.reason };
  }

  return {
    erc,
    drc,
    netlist,
    bom,
    geom,
    meta: {
      generatedAt: new Date().toISOString(),
      identity,
      identityMatch: sessionProjectId ? sessionProjectId === identity.projectId : null,
      sessionProjectId: sessionProjectId || null,
      identityWarning,
      afterDir,
    },
  };
}

module.exports = {
  verify,
  captureBefore,
  parseNetlistText,
  compareNetlists,
  normalizeBeforeNetlist,
  normalizeRatlineResult,
  readBeforeBom,
  decodeSessionBom,
  GEOM_TYPES,
  RATLINE_PAGE_LIMIT,
  RATLINE_MAX_PAGES,
  RATLINE_ACTIVE_WAIT_MS,
};
