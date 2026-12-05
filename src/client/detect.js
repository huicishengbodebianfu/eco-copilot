'use strict';

// 客户端探测：找到 lceda-pro 可执行文件并读出品牌 / 版本 / 发行版。
// 零外部依赖，只用 node:child_process / node:fs / node:path。

const { execFile } = require('node:child_process');
const { existsSync } = require('node:fs');

// 首行形如：JLCEDA Pro 4.1.126.e878aa07 / EasyEDA Pro 4.1.126.xxxx
const VERSION_RE = /^(JLCEDA|EasyEDA) Pro (\d+\.\d+\.\d+)/m;
const HELP_TIMEOUT_MS = 60000;
const MAX_BUFFER = 16 * 1024 * 1024;

// 探测顺序（brief 规定）：环境变量 → 两个标准安装路径 → PATH。
const STANDARD_INSTALL_PATHS = [
  'F:/Program Files/lceda-pro/lceda-pro.exe',
  'C:/Program Files/lceda-pro/lceda-pro.exe',
];

function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

function brandToDistribution(brand) {
  return brand === 'EasyEDA' ? 'easyeda-pro' : 'lceda-pro';
}

// 扫 PATH，只认 lceda-pro.exe（.cmd/.bat 不能用 execFile 直接跑）。
function findOnPath() {
  const rawPath = process.env.PATH || process.env.Path || '';
  const dirs = rawPath.split(';').map((s) => s.trim()).filter(Boolean);
  for (const dir of dirs) {
    const candidate = `${toPosix(dir).replace(/\/+$/, '')}/lceda-pro.exe`;
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

// 返回 { executable } 或 { error }。环境变量一旦显式设置就只认它，不再回退，
// 这样用 LCEDA_PRO_CLI=/nonexistent 可以确定性地模拟“客户端不可用”。
function findExecutable() {
  const configured = (process.env.LCEDA_PRO_CLI || '').trim();
  if (configured) {
    const p = toPosix(configured);
    if (existsSync(p)) return { executable: p };
    return { error: `环境变量 LCEDA_PRO_CLI 指向的程序不存在：${p}` };
  }

  for (const candidate of STANDARD_INSTALL_PATHS) {
    if (existsSync(candidate)) return { executable: candidate };
  }

  const onPath = findOnPath();
  if (onPath) return { executable: onPath };

  return {
    error: `未找到 lceda-pro：已尝试环境变量 LCEDA_PRO_CLI、${STANDARD_INSTALL_PATHS.join('、')} 与 PATH 上的 lceda-pro`,
  };
}

function runHelp(executable) {
  return new Promise((resolve) => {
    execFile(
      executable,
      ['--help'],
      { windowsHide: true, timeout: HELP_TIMEOUT_MS, maxBuffer: MAX_BUFFER, encoding: 'utf8' },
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

async function detectCliUncached() {
  const empty = { executable: '', version: '', distribution: 'lceda-pro' };
  let found;
  try {
    found = findExecutable();
  } catch (e) {
    return { ...empty, ok: false, reason: `探测可执行文件失败：${e.message}` };
  }
  if (!found.executable) return { ...empty, ok: false, reason: found.error };

  let help;
  try {
    help = await runHelp(found.executable);
  } catch (e) {
    return { ...empty, executable: found.executable, ok: false, reason: `执行 --help 失败：${e.message}` };
  }

  const text = help.stdout || '';
  const match = VERSION_RE.exec(text);
  if (!match) {
    return {
      ...empty,
      executable: found.executable,
      ok: false,
      reason: `无法从 --help 输出解析版本号（输出前 200 字符：${text.slice(0, 200)}）`,
    };
  }

  if (help.err && !text.trim()) {
    return {
      ...empty,
      executable: found.executable,
      ok: false,
      reason: `--help 无输出（code=${help.err.code}）：${help.stderr.slice(0, 200)}`,
    };
  }

  return {
    executable: found.executable,
    version: match[2],
    distribution: brandToDistribution(match[1]),
    ok: true,
  };
}

// 单次进程内只探测一次，避免每个命令都多 spawn 一次 --help。
let cached = null;
function detectCli() {
  if (!cached) {
    cached = detectCliUncached().catch((e) => ({
      executable: '',
      version: '',
      distribution: 'lceda-pro',
      ok: false,
      reason: `探测客户端失败：${e.message}`,
    }));
  }
  return cached;
}

module.exports = {
  detectCli,
  VERSION_RE,
  STANDARD_INSTALL_PATHS,
};
