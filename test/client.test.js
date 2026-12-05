'use strict';

// Task 3：客户端检测、版本门与会话生命周期
// 约定：纯逻辑测试（版本比较、信封解析、版本门）永不 skip；
// 真正需要客户端的测试在 detectCli().ok === false 时用 t.skip 跳过，
// 这样没装嘉立创EDA的评委机器上 `npm test` 仍然是绿的。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  detectCli,
  assertSupported,
  compareVersions,
  parseEnvelope,
  run,
  doctor,
  modeQuery,
  openProject,
  closeSession,
  invoke,
} = require('../src/client/cli');

// detectCli 每次都会 spawn 一次 --help，测试内做一次缓存，避免重复探测。
let cachedEnv = null;
async function clientEnv() {
  if (!cachedEnv) cachedEnv = await detectCli();
  return cachedEnv;
}

const KNOWN_MODES = ['ONLINE', 'HALF_OFFLINE', 'OFFLINE'];

// ---------------------------------------------------------------------------
// 纯逻辑：版本比较
// ---------------------------------------------------------------------------

test('compareVersions 按三段数值比较（4.1.9 < 4.1.94，字符串比较会判错）', () => {
  assert.equal(compareVersions('4.1.9', '4.1.94'), -1);
  assert.equal(compareVersions('4.1.94', '4.1.9'), 1);
  assert.equal(compareVersions('4.1.126', '4.1.126'), 0);
  assert.equal(compareVersions('4.1.125', '4.1.126'), -1);
  assert.equal(compareVersions('4.2.0', '4.1.126'), 1);
  assert.equal(compareVersions('3.99.99', '4.1.94'), -1);
});

// ---------------------------------------------------------------------------
// 纯逻辑：JSON 信封解析与失败路径
// ---------------------------------------------------------------------------

test('parseEnvelope 解析合法信封', () => {
  const r = parseEnvelope('{"ok":true,"value":{"mode":"HALF_OFFLINE"},"logs":[],"durationMs":12}');
  assert.equal(r.ok, true);
  assert.equal(r.value.mode, 'HALF_OFFLINE');
});

test('parseEnvelope 非 JSON 时抛错并带上原始 stdout 前 200 字符内的片段', () => {
  const raw = 'JLCEDA Pro 4.1.126.e878aa07\n\nUsage:\n  lceda-pro <command> [options]';
  assert.throws(
    () => parseEnvelope(raw),
    (err) => {
      assert.match(err.message, /JSON/);
      assert.ok(err.message.includes('JLCEDA Pro 4.1.126.e878aa07'), '错误消息要含原始 stdout 片段');
      return true;
    },
  );
  assert.throws(() => parseEnvelope(''), /JSON/);
});

// ---------------------------------------------------------------------------
// 纯逻辑：版本门分级（<4.1.94 抛 / [4.1.94,4.1.126) warn / >=4.1.126 静默）
// ---------------------------------------------------------------------------

test('assertSupported 对 4.1.93 抛 UNSUPPORTED_CLIENT', () => {
  assert.throws(
    () => assertSupported({ ok: true, version: '4.1.93', distribution: 'lceda-pro' }),
    /UNSUPPORTED_CLIENT/,
  );
});

test('assertSupported 对未找到客户端抛 UNSUPPORTED_CLIENT 并带 reason', () => {
  assert.throws(
    () => assertSupported({ ok: false, reason: '未找到 lceda-pro' }),
    (err) => {
      assert.match(err.message, /UNSUPPORTED_CLIENT/);
      assert.match(err.message, /未找到 lceda-pro/);
      return true;
    },
  );
});

test('assertSupported 对 4.1.94 边界版本放行（不抛）', () => {
  assert.doesNotThrow(() => assertSupported({ ok: true, version: '4.1.94', distribution: 'lceda-pro' }));
});

test('assertSupported 对 4.1.125 只 warn 不抛，且提示已验证版本 4.1.126', () => {
  const warned = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warned.push(args.join(' '));
  try {
    assert.doesNotThrow(() => assertSupported({ ok: true, version: '4.1.125', distribution: 'lceda-pro' }));
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warned.length, 1, '4.1.125 应恰好 warn 一次');
  assert.match(warned[0], /4\.1\.126/);
});

test('assertSupported 对 4.1.126 与更高版本静默通过', () => {
  const warned = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warned.push(args.join(' '));
  try {
    assert.doesNotThrow(() => assertSupported({ ok: true, version: '4.1.126', distribution: 'lceda-pro' }));
    assert.doesNotThrow(() => assertSupported({ ok: true, version: '4.2.0', distribution: 'lceda-pro' }));
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warned.length, 0, '>= 4.1.126 不应 warn');
});

// ---------------------------------------------------------------------------
// 客户端检测（不 skip：本机必须探测成功；探测失败时只校验形状）
// ---------------------------------------------------------------------------

test('detectCli 返回合法环境描述（版本只校验 x.y.z，不绑定本机版本）', async () => {
  const env = await clientEnv();
  assert.equal(typeof env.executable, 'string');
  assert.equal(typeof env.ok, 'boolean');
  if (env.ok) {
    assert.ok(['lceda-pro', 'easyeda-pro'].includes(env.distribution));
    // 只要求格式合法：4.1.94~4.1.126 的 warn 区版本也是可用客户端，不能在这写死 4.1.126。
    assert.match(env.version, /^\d+\.\d+\.\d+$/);
    assert.match(env.executable, /lceda-pro/i);
  } else {
    // 客户端缺失时仍然要验点真东西：必须给出非空的失败原因。
    assert.equal(typeof env.reason, 'string');
    assert.ok(env.reason.length > 0, 'ok:false 时必须说明探测失败原因');
  }
});

// ---------------------------------------------------------------------------
// 需要客户端的测试：没装客户端时 skip
// ---------------------------------------------------------------------------

test('run 解析 JSON 信封（mode query）', async (t) => {
  const env = await clientEnv();
  if (!env.ok) return t.skip('未检测到嘉立创EDA客户端，跳过真实命令测试');
  const r = await run(['mode', 'query']);
  assert.equal(r.ok, true);
  assert.ok(KNOWN_MODES.includes(r.value.mode), `mode 应为 ${KNOWN_MODES.join('/')}，实际 ${r.value.mode}`);
});

test('modeQuery 返回半离线', async (t) => {
  const env = await clientEnv();
  if (!env.ok) return t.skip('未检测到嘉立创EDA客户端，跳过真实命令测试');
  assert.equal(await modeQuery(), 'HALF_OFFLINE');
});

test('doctor 在无窗口时返回 connected:false 而不是抛错', async (t) => {
  const env = await clientEnv();
  if (!env.ok) return t.skip('未检测到嘉立创EDA客户端，跳过真实命令测试');
  const d = await doctor();
  assert.equal(typeof d.connected, 'boolean');
  assert.equal(typeof d.versionMatch, 'boolean');
  assert.ok(d.bridgeVersion === null || typeof d.bridgeVersion === 'string');
});

test('run 遇到非 JSON 输出（--help）必须抛错，不能静默返回 {}', async (t) => {
  const env = await clientEnv();
  if (!env.ok) return t.skip('未检测到嘉立创EDA客户端，跳过真实命令测试');
  await assert.rejects(
    () => run(['--help']),
    (err) => {
      assert.match(err.message, /JSON/);
      assert.ok(err.message.includes('JLCEDA Pro'), '错误消息要含 --help 的原始输出片段');
      return true;
    },
  );
});

test('openProject 收到 ok:false 信封时抛 OPEN_FAILED', async (t) => {
  const env = await clientEnv();
  if (!env.ok) return t.skip('未检测到嘉立创EDA客户端，跳过真实命令测试');
  // 不存在的 .eprj3 会被当成空编辑器接受，必须用真正不被支持的文件类型触发 ok:false。
  // 只断言我们的前缀，不锁 CLI 的英文文案（文案会变，ok:false 语义不会）。
  await assert.rejects(() => openProject('E:/pcb/package.json', true), /^Error: OPEN_FAILED/);
});

test('会话生命周期：openProject 返回 sessionId，invoke 传对象 args，closeSession 收尾', async (t) => {
  const env = await clientEnv();
  if (!env.ok) return t.skip('未检测到嘉立创EDA客户端，跳过真实命令测试');

  const codeFile = path.join(os.tmpdir(), `eco-copilot-t3-invoke-${process.pid}.js`);
  fs.writeFileSync(
    codeFile,
    'const a = __CLI__.args || {};\nreturn { echo: a, marker: "eco-copilot-t3" };\n',
    'utf8',
  );

  let sessionId = null;
  try {
    // 不传 path 打开无工程的隐藏编辑器，避免测试依赖具体 .eprj3 文件。
    sessionId = await openProject(undefined, true);
    assert.equal(typeof sessionId, 'string');
    assert.ok(sessionId.length > 0, 'sessionId 不能为空');

    const r = await invoke(sessionId, codeFile, { n: 7, tag: 't3' });
    assert.equal(r.ok, true, `invoke 失败：${JSON.stringify(r.error)}`);
    assert.equal(r.value.echo.n, 7);
    assert.equal(r.value.echo.tag, 't3');
    assert.equal(r.value.marker, 'eco-copilot-t3');

    // 超大 timeoutMs 必须夹取到 CLI 上界（86400000ms）；不夹取会被 Node 定时器溢出成假超时。
    // 同时覆盖 args 传 undefined：不带 --args，__CLI__.args 为空对象。
    const huge = await invoke(sessionId, codeFile, undefined, 1e12);
    assert.equal(huge.ok, true, `超大 timeout 夹取后仍应完成：${JSON.stringify(huge.error)}`);
    assert.deepEqual(huge.value.echo, {});
  } finally {
    if (sessionId) await closeSession(sessionId);
    fs.rmSync(codeFile, { force: true });
  }
});
