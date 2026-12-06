'use strict';

// Task 8：三个端到端案例（TC1 / TC2 / TC3）的公共设施。
//
// 三条硬约束在这里落地：
//
//  1) 绝不在 fixtures/board 原地操作。本文件只提供"拷到 os.tmpdir() 再跑"的入口，
//     且**每个测试进程只建一份工程拷贝**：客户端会给每个打开的 folder 工程挂文件
//     监听，反复创建/删除临时工程会把监听拖垮（实测：连开多个临时工程后 open 成功
//     但 readIdentity 90s 超时）。拷贝在进程退出时统一删除。
//
//  2) 真会话用例必须 opt-in、默认 skip，与 test/bom.test.js 同一模式：
//     `ECO_REAL_SESSION=1` 才跑；skip 发生在任何 spawn / 等会话之前。
//
//  3) "运行过程中没有任何写调用"用 child_process.execFile 记录器实证：记录器必须在
//     require('../src/client/cli') **之前**安装（cli.js 在加载时就解构了 execFile），
//     每次 CLI 调用都会连同 --code-file 的源码一起留档，命中写 API 特征串即判为写调用。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');

const FIXTURE_BOARD = path.resolve(__dirname, '..', '..', 'fixtures', 'board');
const REAL_SESSION_ENV = 'ECO_REAL_SESSION';
// 真会话 e2e 的预算：共享客户端在"用户开着 EDA / 其它测试并行"时会大幅变慢
// （实测：单跑 40~90s 的用例，串行全量跑到 150~270s）。默认路径全部 skip，
// 所以这里给足预算，避免把客户端排队误报成"实现错了"。
const SESSION_TIMEOUT_MS = 900000;
const INVOKE_TIMEOUT_MS = 180000;

// ---------------------------------------------------------------------------
// CLI 调用记录器（务必先于 client/cli 的 require 安装）
// ---------------------------------------------------------------------------

// 写 API 特征串。只列"写"的入口；读路径实际用到的
// dmt_* / pcb_Primitive* / pcb_Drc / sch_Drc / sch_Document / sch_SourcePin /
// sch_SourcePrimitiveComponent 都不在列表里。
const WRITE_SIGNATURES = [
  'addNetLabel',
  'updateNetLabel',
  'removeNetLabel',
  'sch_SourcePrimitiveWire',
  'importChanges',
  'waitForPersistReady',
  'setNetlist',
  'pcb_SourcePrimitive',
  'sch_SourcePrimitiveComponent.add',
  'sch_SourcePrimitiveComponent.update',
  'sch_SourcePrimitiveComponent.replace',
  'sch_SourcePrimitiveComponent.remove',
  'sch_SourcePin.add',
  'sch_SourcePin.update',
  'sch_SourcePin.replace',
  'sch_SourcePin.remove',
  'pcb_Document.save',
  'saveProject',
];

const cliCalls = [];
let recorderInstalled = false;

function installCliRecorder() {
  if (recorderInstalled) return;
  recorderInstalled = true;
  const realExecFile = childProcess.execFile;
  const patched = function patchedExecFile(file, args) {
    const argv = Array.isArray(args) ? args.slice() : [];
    const codeIndex = argv.indexOf('--code-file');
    const record = {
      file: String(file),
      argv,
      codeSource: null,
      writeHit: null,
    };
    if (codeIndex >= 0 && typeof argv[codeIndex + 1] === 'string') {
      try {
        record.codeSource = fs.readFileSync(argv[codeIndex + 1], 'utf8');
      } catch {
        record.codeSource = null;
      }
    }
    if (record.codeSource) {
      for (const signature of WRITE_SIGNATURES) {
        if (record.codeSource.includes(signature)) {
          record.writeHit = signature;
          break;
        }
      }
    }
    cliCalls.push(record);
    return realExecFile.apply(this, arguments);
  };
  childProcess.execFile = patched;
}

installCliRecorder();

// 记录器必须在上一行之后 require，才能拿到打过补丁的 execFile。
const cli = require('../../src/client/cli');
const { readIdentity } = require('../../src/model/project');

function recordedCliCalls() {
  return cliCalls;
}

function writeCalls() {
  return cliCalls.filter((call) => call.writeHit !== null);
}

function resetRecordedCliCalls() {
  cliCalls.length = 0;
}

// ---------------------------------------------------------------------------
// opt-in 门控（默认 skip，且 skip 先于任何 spawn）
// ---------------------------------------------------------------------------

function realSessionEnabled() {
  return process.env[REAL_SESSION_ENV] === '1';
}

// 返回 true 表示已 skip，调用方必须立刻 return。
// 注意：这里只读环境变量，不 spawn、不开会话、不等客户端。
function skipUnlessRealSession(t) {
  if (realSessionEnabled()) return false;
  t.skip(
    `真会话用例默认 skip：共享客户端可能被用户开着的 EDA 窗口或并行用例占用；` +
      `设置 ${REAL_SESSION_ENV}=1 启用（见 task-8-report.md）`,
  );
  return true;
}

// 客户端 / 桥都可用才跑；否则 skip（不 fail）。
async function clientReady() {
  let env = null;
  try {
    env = await cli.detectCli();
  } catch {
    env = null;
  }
  if (!env || env.ok !== true) return { ready: false, reason: `未检测到客户端：${(env && env.reason) || '未知原因'}` };

  let diag = null;
  try {
    diag = await cli.doctor();
  } catch {
    diag = null;
  }
  if (!diag || diag.connected !== true) return { ready: false, reason: '客户端未连接（doctor connected:false）' };
  return { ready: true, reason: null };
}

// 只等**本仓库 CLI 开的**会话（origin==='cli'），不等用户可见窗口；等不到也继续。
async function waitForIdleCliClient(timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let sessions = [];
    try {
      const envelope = await cli.run(['session', 'list']);
      sessions = Array.isArray(envelope.value) ? envelope.value : [];
    } catch {
      return false;
    }
    const busy = sessions.filter(
      (session) => session && session.status !== 'closed' && session.origin === 'cli',
    );
    if (busy.length === 0) return true;
    await delay(1000);
  }
  return false;
}

// ---------------------------------------------------------------------------
// 临时工程（每个进程一份，进程退出时删）
// ---------------------------------------------------------------------------

let sharedProject = null;

function makeTempProject(tag) {
  if (sharedProject) return sharedProject;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `eco-e2e-${tag}-`));
  const dir = path.join(root, 'board');
  fs.cpSync(FIXTURE_BOARD, dir, { recursive: true });
  sharedProject = {
    root,
    dir,
    projectFile: path.join(dir, 'R1Spike.eprj3'),
    sheetFile: path.join(dir, 'sch/S1/P1.esch2'),
    pcbFile: path.join(dir, 'pcb/PCB1.epcb2'),
  };
  process.once('exit', () => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* 进程退出阶段清不掉不影响测试结果 */
    }
  });
  return sharedProject;
}

// ---------------------------------------------------------------------------
// 哈希 / 文件树
// ---------------------------------------------------------------------------

function hashFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// 整个工程目录的逐文件字节哈希（键为 / 分隔的相对路径，排序后返回）。
function hashTree(dir) {
  const out = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        out[path.relative(dir, full).split(path.sep).join('/')] = hashFile(full);
      }
    }
  };
  walk(dir);
  return out;
}

function diffTrees(before, after) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed = [];
  for (const key of keys) {
    if (before[key] !== after[key]) changed.push(key);
  }
  return changed.sort();
}

// ---------------------------------------------------------------------------
// 会话
// ---------------------------------------------------------------------------

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 客户端偶发 headless 渲染起不来（open 成功但 readIdentity 90s 超时）。
// 这是环境抖动、不是被测逻辑：设置阶段失败就换一个全新会话重试。
async function openSessionReady(projectFile, attempts = 3) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let sessionId = null;
    try {
      sessionId = await cli.openProject(projectFile, true);
      const identity = await readIdentity(sessionId);
      return { sessionId, identity };
    } catch (e) {
      lastError = e;
      if (sessionId) await cli.closeSession(sessionId).catch(() => {});
      if (attempt < attempts) await delay(4000);
    }
  }
  throw lastError;
}

async function closeQuietly(sessionId) {
  if (!sessionId) return;
  try {
    await cli.closeSession(sessionId);
  } catch {
    /* 关会话失败不掩盖用例本身的结论 */
  }
}

// 测试专用的一次性会话代码（只做"造前提 / 读字段"，不参与被测逻辑）。
// 代码文件落在**工程目录之外**（os.tmpdir 的工程根），避免污染工程的语义哈希。
async function invokeSource(rootDir, sessionId, source, args, timeoutMs = INVOKE_TIMEOUT_MS) {
  const file = path.join(rootDir, `probe-${crypto.randomUUID()}.js`);
  fs.writeFileSync(file, source, 'utf8');
  try {
    const envelope = await cli.invoke(sessionId, file, args, timeoutMs);
    if (!envelope || envelope.ok !== true) {
      const code = envelope && envelope.error && envelope.error.code ? envelope.error.code : 'UNKNOWN';
      const message = envelope && envelope.error && envelope.error.message ? envelope.error.message : '';
      throw new Error(`SESSION_PROBE_FAILED: ${code} ${message}`);
    }
    return envelope.value;
  } finally {
    fs.rmSync(file, { force: true });
  }
}

module.exports = {
  FIXTURE_BOARD,
  REAL_SESSION_ENV,
  SESSION_TIMEOUT_MS,
  INVOKE_TIMEOUT_MS,
  cli,
  recordedCliCalls,
  writeCalls,
  resetRecordedCliCalls,
  realSessionEnabled,
  skipUnlessRealSession,
  clientReady,
  waitForIdleCliClient,
  makeTempProject,
  hashFile,
  hashTree,
  diffTrees,
  delay,
  openSessionReady,
  closeQuietly,
  invokeSource,
};
