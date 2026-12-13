#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const engine = require('../src/check/engine');
const {
  attachNets,
  readModel,
  readNetlistMap,
  normalizeModel,
} = require('../src/check/model');

const EXIT = { PASS: 0, FAIL: 1, UNMEASURED: 2, USAGE: 3 };

const VALUE_FLAGS = new Set([
  '--model',
  '--netlist',
  '--format',
  '--fail-on',
  '--out',
  '--pad-radius',
  '--short-tol',
  '--min-trace',
  '--advise-trace',
  '--board-margin',
  '--before',
  '--after',
  '--results',
]);

function usage(stream) {
  const lines = [
    '用法（Usage）:',
    '  node scripts/eco-check.js check  --model <工程模型.json> [--netlist <.enet>] [选项]',
    '  node scripts/eco-check.js guard  --before <a.json> --after <b.json> [--allow-add-trace] [--assert-unchanged]',
    '  node scripts/eco-check.js ledger --results <目录或文件...> [--out <文件>]',
    '  node scripts/eco-check.js --help',
    '',
    'check 选项:',
    '  --format <json|md|html|junit|brief>   默认 md；json 输出结构化结果',
    '  --fail-on <error|warn|none>           门禁阈值，默认 error',
    '  --out <文件>                          把报告写到文件（stdout 仍打印 json 摘要）',
    '  --pad-radius <mil>                    焊盘外接圆半径，默认 10',
    '  --short-tol <mil>                     引脚重合判定容差，默认 0.5',
    '  --min-trace <mil> / --advise-trace <mil>  线宽下限/建议值，默认 4 / 6',
    '',
    '退出码:',
    '  0 = PASS（无违反门禁的问题）',
    '  1 = FAIL（有违反门禁的问题）',
    '  2 = UNMEASURED（有检查项没测到，不能当通过）',
    '  3 = 用法或输入错误',
  ];
  stream.write(`${lines.join('\n')}\n`);
}

function parseArgs(argv) {
  const options = { positional: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === '--help' || raw === '-h') {
      options.help = true;
      return { options, error: null };
    }
    if (!raw.startsWith('--')) {
      options.positional.push(raw);
      continue;
    }
    const eq = raw.indexOf('=');
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    if (!VALUE_FLAGS.has(flag)) {
      if (['--allow-add-trace', '--assert-unchanged'].includes(flag)) {
        options[flag.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = true;
        continue;
      }
      return { options, error: `不支持的选项：${flag}` };
    }
    let value = eq === -1 ? null : raw.slice(eq + 1);
    if (value === null) {
      value = argv[index + 1];
      index += 1;
      if (value === undefined) return { options, error: `选项 ${flag} 缺少取值` };
    }
    const key = flag.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    options[key] = value;
  }
  return { options, error: null };
}

function numberOption(options, key, fallback) {
  if (options[key] === undefined) return fallback;
  const value = Number(options[key]);
  if (!Number.isFinite(value)) throw new Error(`--${key} 必须是有限数值（收到 ${options[key]}）`);
  return value;
}

function buildOptions(options) {
  return {
    failOn: options.failOn || 'error',
    padRadius: numberOption(options, 'padRadius', 10),
    shortTolerance: numberOption(options, 'shortTol', 0.5),
    minTraceMil: numberOption(options, 'minTrace', 4),
    adviseTraceMil: numberOption(options, 'adviseTrace', 6),
    boardMargin: numberOption(options, 'boardMargin', 0),
    when: options.when || '',
    allowAddTrace: options.allowAddTrace === true,
  };
}

function loadCheckedModel(options) {
  if (!options.model) throw new Error('缺少 --model（工程模型 JSON）');
  let model = readModel(options.model);
  let join = null;
  if (options.netlist) {
    const netlist = readNetlistMap(options.netlist);
    const result = attachNets(model, netlist);
    model = result.model;
    join = { attached: result.attached, missing: result.missing, netlistPins: result.netlistPins };
  }
  return { model, join };
}

function writeOut(file, text) {
  const target = path.resolve(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, target);
}

function commandCheck(args) {
  const { options, error } = parseArgs(args);
  if (error) {
    process.stderr.write(`错误：${error}\n\n`);
    usage(process.stderr);
    return EXIT.USAGE;
  }
  if (options.help) {
    usage(process.stdout);
    return EXIT.PASS;
  }
  const buildOptionsValue = buildOptions(options);
  const { model, join } = loadCheckedModel(options);
  const format = String(options.format || 'md').toLowerCase();

  const analysis = engine.analyze(model, buildOptionsValue);
  let payload;
  if (format === 'json') {
    payload = JSON.stringify({ ...analysis, join, model: { source: model.source } }, null, 2);
  } else {
    payload = engine.render(model, { ...buildOptionsValue, format });
  }

  if (options.out) writeOut(options.out, `${payload}\n`);
  process.stdout.write(`${payload}\n`);
  process.stderr.write(
    `check: ${analysis.state} score=${analysis.score} ` +
      `error=${analysis.counts.error} warn=${analysis.counts.warn} info=${analysis.counts.info} ` +
      `unmeasured=${analysis.unmeasured.length}` +
      `${join ? ` netlist=${join.attached}/${join.attached + join.missing}` : ' netlist=未提供'}\n`,
  );
  return analysis.exitCode;
}

function commandGuard(args) {
  const { options, error } = parseArgs(args);
  if (error) {
    process.stderr.write(`错误：${error}\n\n`);
    usage(process.stderr);
    return EXIT.USAGE;
  }
  if (!options.before || !options.after) throw new Error('guard 需要 --before 与 --after');
  const before = readModel(options.before);
  const after = readModel(options.after);
  const result = engine.guard(before, after, { allowAddTrace: options.allowAddTrace === true });
  process.stdout.write(`${result.text}\n`);

  if (options.assertUnchanged && result.verdict !== 'UNCHANGED') {
    process.stderr.write('护栏：断言「零改动」失败\n');
    return EXIT.FAIL;
  }
  if (result.verdict === 'REFUSE') {
    process.stderr.write('护栏：拒写\n');
    return EXIT.FAIL;
  }
  return EXIT.PASS;
}

function collectLedgerFiles(target) {
  const absolute = path.resolve(target);
  const stat = fs.statSync(absolute);
  if (stat.isFile()) return [absolute];
  return fs
    .readdirSync(absolute)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => path.join(absolute, name));
}

function commandLedger(args) {
  const { options, error } = parseArgs(args);
  if (error) {
    process.stderr.write(`错误：${error}\n\n`);
    usage(process.stderr);
    return EXIT.USAGE;
  }
  const files = [options.results, ...options.positional].filter(Boolean);
  if (files.length === 0) throw new Error('ledger 需要 --results <目录或文件>');

  const entries = [];
  for (const file of files) {
    for (const resolved of collectLedgerFiles(file)) {
      const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
      const rows = Array.isArray(raw) ? raw : raw.runs;
      if (!Array.isArray(rows)) throw new Error(`${resolved} 不是台账格式（需要数组或 {runs:[]}）`);
      for (const row of rows) {
        entries.push({
          vendor: String(row.vendor || ''),
          model: String(row.model || ''),
          task: String(row.task || ''),
          state: engine.stateCode(row.state),
          detail: String(row.detail || ''),
        });
      }
    }
  }
  if (entries.length === 0) throw new Error('台账里没有任何记录');
  const text = engine.ledger(entries);
  if (options.out) writeOut(options.out, text);
  process.stdout.write(text);
  return EXIT.PASS;
}

function main(argv) {
  const command = argv[0];
  if (!command || command === '--help' || command === '-h') {
    usage(process.stdout);
    return EXIT.PASS;
  }
  const rest = argv.slice(1);
  try {
    if (command === 'check') return commandCheck(rest);
    if (command === 'guard') return commandGuard(rest);
    if (command === 'ledger') return commandLedger(rest);
    process.stderr.write(`错误：未知子命令 ${command}\n\n`);
    usage(process.stderr);
    return EXIT.USAGE;
  } catch (error) {
    process.stderr.write(`错误：${error.message}\n`);
    return EXIT.USAGE;
  }
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { main, parseArgs, EXIT };
