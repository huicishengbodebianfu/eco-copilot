'use strict';

// lceda-pro CLI 封装：信封解析、版本门、会话生命周期。
// 所有 spawn 都用 execFile + windowsHide + 明确的 timeout，绝不让子进程无超时挂住。

const { execFile } = require('node:child_process');
const { detectCli } = require('./detect');

const DEFAULT_TIMEOUT_MS = 60000;
const MAX_BUFFER = 16 * 1024 * 1024;
// invoke 的 --timeout 是 CLI 自己的调用预算，spawn 超时要比它宽一点，
// 让 CLI 先把 REQUEST_TIMEOUT 这个 JSON 信封吐回来，而不是被我们直接杀掉。
const INVOKE_SPAWN_MARGIN_MS = 15000;
// CLI 文档规定的 --timeout 合法区间上界（1-86400000ms）；超出会被 Node 定时器溢出成近似 1ms。
const CLI_MAX_TIMEOUT_MS = 86400000;

// 版本门分级：Source API / 官方 eprj3 skill 的下限与已验证版本。
const MIN_SUPPORTED_VERSION = '4.1.94';
const VERIFIED_VERSION = '4.1.126';

// 只比较 x.y.z 三段，缺段按 0 处理；不做完整 semver 解析。
function compareVersions(a, b) {
  const parse = (v) =>
    String(v == null ? '' : v)
      .trim()
      .split('.')
      .slice(0, 3)
      .map((part) => {
        const n = Number.parseInt(part, 10);
        return Number.isFinite(n) ? n : 0;
      });
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const l = left[i] || 0;
    const r = right[i] || 0;
    if (l < r) return -1;
    if (l > r) return 1;
  }
  return 0;
}

function parseEnvelope(stdout) {
  const text = String(stdout == null ? '' : stdout).trim();
  if (!text) throw new Error('CLI 输出为空，无法解析 JSON 信封');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`CLI 输出不是合法 JSON：${text.slice(0, 200)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`CLI 输出不是合法 JSON 信封（期望对象）：${text.slice(0, 200)}`);
  }
  return parsed;
}

// 解析可执行文件，并**立即**过版本门：低于 4.1.94 的客户端连 --help 之外的命令都不该发，
// 免得错误表现成难懂的接口异常。envProvider 只用于测试注入（默认走 detectCli）。
async function resolveExecutable(envProvider = detectCli) {
  const env = await envProvider();
  assertSupported(env);
  if (!env.ok || !env.executable) {
    throw new Error(`UNSUPPORTED_CLIENT: ${env.reason || '未检测到可用的嘉立创EDA客户端'}`);
  }
  return env.executable;
}

function execCli(executable, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      executable,
      args,
      { windowsHide: true, timeout: timeoutMs, maxBuffer: MAX_BUFFER, encoding: 'utf8' },
      (err, stdout, stderr) => {
        resolve({
          err,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        });
      },
    );
  });
}

// 执行一条 CLI 命令并解析 JSON 信封。解析失败直接抛错（绝不静默返回 {}）。
async function run(args, opts = {}) {
  const argv = Array.isArray(args) ? args : [args];
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const label = `lceda-pro ${argv.join(' ')}`;
  const executable = await resolveExecutable();
  const { err, stdout, stderr } = await execCli(executable, argv, timeoutMs);

  if (err && err.killed) {
    throw new Error(`CLI_TIMEOUT: ${label} 超过 ${timeoutMs}ms 未返回，已终止子进程`);
  }
  if (err && err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    throw new Error(
      `CLI_OUTPUT_TOO_LARGE: ${label} 的信封超过 ${MAX_BUFFER} 字节上限，输出被截断（不是 JSON 解析问题）`,
    );
  }
  if (!stdout.trim() && err) {
    const detail = stderr.trim() ? `stderr（前 500 字符）：${stderr.slice(0, 500)}` : `未产生任何输出`;
    throw new Error(`CLI_FAILED: ${label} 执行失败（code=${err.code}）；${detail}`);
  }

  try {
    return parseEnvelope(stdout);
  } catch (e) {
    const stderrPart = stderr.trim() ? `；stderr（前 500 字符）：${stderr.slice(0, 500)}` : '';
    throw new Error(`${e.message}；命令：${label}${stderrPart}`);
  }
}

// 版本门：<4.1.94 抛；[4.1.94, 4.1.126) 只 warn；>=4.1.126 静默。
function assertSupported(env) {
  if (!env || !env.ok) {
    throw new Error(`UNSUPPORTED_CLIENT: ${(env && env.reason) || '未检测到可用的嘉立创EDA客户端'}`);
  }
  const version = env.version || '';
  if (compareVersions(version, MIN_SUPPORTED_VERSION) < 0) {
    throw new Error(
      `UNSUPPORTED_CLIENT: 客户端版本 ${version} 低于最低支持版本 ${MIN_SUPPORTED_VERSION}，请升级嘉立创EDA`,
    );
  }
  if (compareVersions(version, VERIFIED_VERSION) < 0) {
    console.warn(
      `[eco-copilot] 已验证的客户端版本为 ${VERIFIED_VERSION}，当前 ${version} 的行为可能不同，请留意接口差异。`,
    );
  }
}

// 探针：无窗口 / 未连接时返回 connected:false，绝不抛错。
async function doctor() {
  const unavailable = { connected: false, bridgeVersion: null, versionMatch: false };
  let r;
  try {
    r = await run(['doctor']);
  } catch {
    return unavailable;
  }
  if (!r.ok || !r.value || typeof r.value !== 'object') return unavailable;
  return {
    connected: Boolean(r.value.connected),
    bridgeVersion: typeof r.value.bridgeVersion === 'string' ? r.value.bridgeVersion : null,
    versionMatch: Boolean(r.value.versionMatch),
  };
}

async function modeQuery() {
  const r = await run(['mode', 'query']);
  if (!r.ok) {
    throw new Error(`MODE_QUERY_FAILED: ${(r.error && r.error.message) || '未知错误'}`);
  }
  const mode = r.value && r.value.mode;
  if (!['ONLINE', 'HALF_OFFLINE', 'OFFLINE'].includes(mode)) {
    throw new Error(`MODE_QUERY_FAILED: 无法识别的运行模式 ${JSON.stringify(mode)}`);
  }
  return mode;
}

// 在线模式（ONLINE）下 `createProject(fileFormat=EPRJ3)` 与本地文件夹工程都不可用，
// open 注定失败或打开一个错的编辑器；先查模式可以把真正的原因说出来。
async function assertOfflineMode(queryMode) {
  const mode = await queryMode();
  if (mode === 'ONLINE') {
    throw new Error(
      'UNSUPPORTED_MODE: 当前客户端处于在线模式（ONLINE）。需在客户端切到半离线（HALF_OFFLINE）或全离线（OFFLINE）模式：' +
        '在线模式无法 createProject(fileFormat=EPRJ3)，也无法使用本地文件夹工程。',
    );
  }
  return mode;
}

// 打开工程，成功返回 sessionId 字符串（不是整个信封）；失败直接抛错。
// deps 只用于测试注入（modeQuery / run），生产调用不传。
async function openProject(projectPath, headless = true, deps = {}) {
  const queryMode = typeof deps.modeQuery === 'function' ? deps.modeQuery : modeQuery;
  const runCli = typeof deps.run === 'function' ? deps.run : run;
  await assertOfflineMode(queryMode);

  const args = ['open'];
  if (typeof projectPath === 'string' && projectPath.trim()) {
    args.push('--path', projectPath.trim());
  }
  args.push('--headless', headless === false ? 'false' : 'true');

  const r = await runCli(args);
  if (!r.ok) {
    throw new Error(`OPEN_FAILED: ${(r.error && r.error.message) || 'open 返回 ok:false'}`);
  }
  const sessionId = r.value && r.value.sessionId;
  if (typeof sessionId !== 'string' || !sessionId) {
    throw new Error(`OPEN_FAILED: open 未返回 sessionId（value=${JSON.stringify(r.value)}）`);
  }
  return sessionId;
}

async function closeSession(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) {
    throw new Error('CLOSE_FAILED: sessionId 不能为空');
  }
  const r = await run(['session', 'close', '--session', sessionId, '--destroy']);
  if (!r.ok) {
    throw new Error(`CLOSE_FAILED: ${(r.error && r.error.message) || 'session close 返回 ok:false'}`);
  }
}

// 在会话里执行一段源码文件；args 是对象时序列化成 JSON 字符串，
// undefined 时干脆不带 --args（CLI 会把 __CLI__.args 留成 undefined）。
// 返回原始信封：ok:true 只代表代码跑完，业务结果要看 value。
async function invoke(sessionId, codeFile, args, timeoutMs) {
  if (typeof sessionId !== 'string' || !sessionId) {
    throw new Error('INVOKE_FAILED: sessionId 不能为空');
  }
  if (typeof codeFile !== 'string' || !codeFile) {
    throw new Error('INVOKE_FAILED: codeFile 不能为空');
  }

  const argv = ['invoke', '--session', sessionId, '--code-file', codeFile];
  if (args !== undefined) {
    argv.push('--args', typeof args === 'string' ? args : JSON.stringify(args));
  }

  // 按 CLI 文档的合法区间（1-86400000ms）夹取：越界值会让 Node 定时器溢出成近似 1ms，
  // 表现为误导性的“立刻超时”，所以宁可按上界截断。
  const budgetMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(Math.floor(timeoutMs), CLI_MAX_TIMEOUT_MS) : null;
  if (budgetMs !== null) {
    argv.push('--timeout', String(budgetMs));
  }

  const spawnTimeoutMs = budgetMs === null ? DEFAULT_TIMEOUT_MS : Math.min(budgetMs + INVOKE_SPAWN_MARGIN_MS, CLI_MAX_TIMEOUT_MS + INVOKE_SPAWN_MARGIN_MS);

  return run(argv, { timeoutMs: spawnTimeoutMs });
}

module.exports = {
  detectCli,
  compareVersions,
  parseEnvelope,
  run,
  resolveExecutable,
  assertSupported,
  assertOfflineMode,
  doctor,
  modeQuery,
  openProject,
  closeSession,
  invoke,
  DEFAULT_TIMEOUT_MS,
  MIN_SUPPORTED_VERSION,
  VERIFIED_VERSION,
};
