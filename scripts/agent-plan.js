#!/usr/bin/env node
'use strict';

// 模型接入 CLI：一句变更意图 → 一份通过 validatePlan 的变更计划。
// key 只从 ECO_MODEL_API_KEY 读取；不打印、不落盘、不进错误信息。
// --help 不依赖任何 key，可直接运行。

const fs = require('node:fs');
const path = require('node:path');

const { generatePlan, redactDeep, redactText, writeJsonAtomic } = require('../src/agent/plan');
const { resolveProvider } = require('../src/agent/providers');

const VALUE_FLAGS = {
  '--intent': 'intent',
  '--provider': 'provider',
  '--model': 'model',
  '--base-url': 'baseUrl',
  '--pin-numbers': 'pinNumbers',
  '--summary': 'summaryPath',
  '--model-summary': 'summaryPath',
  '--out': 'outPath',
  '--record': 'recordPath',
};

function printUsage(stream) {
  const lines = [
    '用法（Usage）:',
    '  node scripts/agent-plan.js --intent "<变更意图>" [选项]',
    '  npm run agent-plan -- --intent "<变更意图>" [选项]',
    '',
    '必填:',
    '  --intent <文本>        自然语言变更意图，例如「把 U1 换成 MCU8B_SO8」',
    '',
    '选项:',
    '  --provider <名称>      模型厂商，默认 deepseek',
    '                         可用: deepseek / openai / moonshot / zhipu / dashscope / doubao / hunyuan / qianfan',
    '  --model <名称>         模型名；缺省用厂商预设',
    '  --base-url <URL>       覆盖厂商预设的接口地址（OpenAI 兼容）',
    '  --pin-numbers <列表>   器件引脚号集合，逗号分隔，例如 1,2,3；缺省跳过引脚号归属校验',
    '  --summary <文件>       工程模型摘要 JSON 文件；缺省用空摘要',
    '  --out <文件>           计划 JSON 另存路径（stdout 仍打印）',
    '  --record <文件>        写出可复现运行记录（不含请求头与 key）',
    '  -h, --help             打印本帮助并退出（不需要 key、不联网）',
    '',
    '环境变量:',
    '  ECO_MODEL_API_KEY      模型 API Key（唯一读取处；不要写进仓库或命令行历史）',
    '',
    '示例:',
    '  $env:ECO_MODEL_API_KEY = "<你的 key>"',
    '  node scripts/agent-plan.js --intent "把 U1 换成 MCU8B_SO8" --pin-numbers 1,2,3 --out plan.json',
    '  node scripts/agent-plan.js --intent "把 U1 换成 MCU8B_SO8" --record fixtures/agent/recorded-deepseek.json',
    '',
    '说明: 一次请求生成一个计划，校验失败会把错误原文回喂模型重试一次。',
  ];
  stream.write(`${lines.join('\n')}\n`);
}

function parseArgs(argv) {
  const options = {};
  const result = { options, help: false, error: null };

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === '--help' || raw === '-h') {
      result.help = true;
      return result;
    }
    if (!raw.startsWith('--')) {
      result.error = `无法识别的参数: ${raw}`;
      return result;
    }

    const eq = raw.indexOf('=');
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    let value = eq === -1 ? null : raw.slice(eq + 1);
    const key = VALUE_FLAGS[flag];
    if (!key) {
      result.error = `不支持的选项: ${flag}`;
      return result;
    }
    if (value === null) {
      value = argv[index + 1];
      index += 1;
      if (value === undefined) {
        result.error = `选项 ${flag} 缺少取值`;
        return result;
      }
    }

    if (key === 'pinNumbers') {
      options.pinNumbers = value
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
    } else {
      options[key] = value;
    }
  }

  return result;
}

function readSummary(summaryPath) {
  const resolved = path.resolve(summaryPath);
  let raw;
  try {
    raw = fs.readFileSync(resolved, 'utf8');
  } catch (err) {
    throw new Error(`无法读取工程模型摘要: ${resolved}（${err.code || err.message}）`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`工程模型摘要不是合法 JSON: ${resolved}（${err.message}）`);
  }
}

async function main(argv, deps) {
  const io = deps || {};
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const env = io.env || process.env;
  const secret = typeof env.ECO_MODEL_API_KEY === 'string' ? env.ECO_MODEL_API_KEY.trim() : '';
  const parsed = parseArgs(argv);

  if (parsed.help) {
    printUsage(stdout);
    return 0;
  }
  if (parsed.error) {
    stderr.write(`错误：${parsed.error}\n\n`);
    printUsage(stderr);
    return 2;
  }

  const options = parsed.options;
  if (!options.intent || !options.intent.trim()) {
    stderr.write('错误：缺少 --intent。\n\n');
    printUsage(stderr);
    return 2;
  }

  let modelSummary = {};
  if (options.summaryPath) {
    try {
      modelSummary = readSummary(options.summaryPath);
    } catch (err) {
      stderr.write(`错误：${err.message}\n`);
      return 2;
    }
  }

  try {
    const resolved = resolveProvider({
      provider: options.provider,
      baseUrl: options.baseUrl,
      model: options.model,
    });

    let retried = false;
    const plan = await generatePlan({
      intent: options.intent,
      modelSummary,
      pinNumbers: options.pinNumbers,
      provider: options.provider,
      baseUrl: options.baseUrl,
      model: options.model,
      recordPath: options.recordPath,
      env,
      fetchImpl: io.fetchImpl,
      onRetry: (info) => {
        retried = true;
        stderr.write(`[重试 ${info.attempt}] ${info.reason}\n`);
      },
    });

    // CLI 是面向终端/文件的出口：模型把 key 回显进合法 plan 时，打印与落盘一律脱敏。
    // 库的 generatePlan 返回值保持原样，供调用方使用真实数据。
    const safePlan = redactDeep(plan, secret);
    if (options.outPath) {
      writeJsonAtomic(options.outPath, safePlan);
    }

    stdout.write(`${JSON.stringify(safePlan, null, 2)}\n`);
    stderr.write(
      `provider=${redactText(resolved.name, secret)} model=${redactText(resolved.model, secret)} ` +
        `baseUrl=${redactText(resolved.baseUrl, secret)} 重试=${retried ? '是' : '否'}\n`,
    );
    return 0;
  } catch (err) {
    const code = err && err.code ? err.code : 'UNKNOWN';
    const message = redactText(err && err.message ? err.message : String(err), secret);
    stderr.write(`错误 [${code}] ${message}\n`);
    return 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      const secret = typeof process.env.ECO_MODEL_API_KEY === 'string'
        ? process.env.ECO_MODEL_API_KEY.trim()
        : '';
      const message = redactText(err && err.message ? err.message : String(err), secret);
      process.stderr.write(`错误 [UNKNOWN] ${message}\n`);
      process.exitCode = 1;
    });
}

module.exports = { main, parseArgs };
