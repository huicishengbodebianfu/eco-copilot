'use strict';

/**
 * 基准对比：`node bench/compare.js <baseline.json> <after.json>`
 *
 * 两个硬约束一起看：
 *   1. **digest 必须相等** —— 每个用例的输出摘要（哈希/结构化摘要）在优化前后逐字节一致，
 *      否则"提速"意味着行为被改了，本次优化不成立（退出码 2）。
 *   2. **median 必须下降** —— 表格给出绝对耗时与倍数，`SUM` 行是总体口径。
 *
 * 退出码：0 = digest 全等且没有回退；1 = 有回退（变慢超过 5%）；2 = digest 不等。
 */

const fs = require('node:fs');
const path = require('node:path');

function load(filePath) {
  const absolute = path.resolve(process.cwd(), filePath);
  return { absolute, data: JSON.parse(fs.readFileSync(absolute, 'utf8')) };
}

function pct(before, after) {
  if (!(before > 0)) return 'n/a';
  return `${(((after - before) / before) * 100).toFixed(1)}%`;
}

/** 低于这个基线耗时的用例，在没有 CPU 口径时不当成可判定的回退（wall 抖动太大）。 */
const NOISE_FLOOR_MS = 3;

function main(argv) {
  if (argv.length < 2) {
    process.stderr.write('用法: node bench/compare.js <baseline.json> <after.json>\n');
    process.exitCode = 1;
    return;
  }
  const base = load(argv[0]);
  const next = load(argv[1]);

  const names = Object.keys(base.data.cases);
  const missing = names.filter((name) => !next.data.cases[name]);
  if (missing.length) {
    process.stderr.write(`after.json 缺少用例：${missing.join(', ')}\n`);
    process.exitCode = 2;
    return;
  }

  process.stdout.write(`# bench compare  baseline=${path.relative(process.cwd(), base.absolute)}\n`);
  process.stdout.write(`#               after   =${path.relative(process.cwd(), next.absolute)}\n\n`);
  process.stdout.write(
    '  case                     wall ms (before→after)   cpu ms (before→after)    cpu×    wall×   digest\n',
  );

  let digestFailures = 0;
  let regressions = 0;
  let sumBefore = 0;
  let sumAfter = 0;
  let sumCpuBefore = 0;
  let sumCpuAfter = 0;
  const speedups = [];
  const cpuSpeedups = [];

  for (const name of names) {
    const before = base.data.cases[name];
    const after = next.data.cases[name];
    const speedup = after.medianMs > 0 ? before.medianMs / after.medianMs : Infinity;
    // CPU 时间口径：两边的产物都带 medianCpuMs 且均 > 0 才算
    // （Windows 的进程 CPU 记账粒度约 15.6 ms，亚毫秒用例会读出 0，不能当分母）
    const hasCpu =
      typeof before.medianCpuMs === 'number' &&
      typeof after.medianCpuMs === 'number' &&
      before.medianCpuMs > 0 &&
      after.medianCpuMs > 0;
    const cpuSpeedup = hasCpu ? before.medianCpuMs / after.medianCpuMs : null;
    const sameDigest = before.digest === after.digest;
    sumBefore += before.medianMs;
    sumAfter += after.medianMs;
    if (hasCpu) {
      sumCpuBefore += before.medianCpuMs;
      sumCpuAfter += after.medianCpuMs;
    }
    speedups.push(speedup);
    if (hasCpu) cpuSpeedups.push(cpuSpeedup);

    if (!sameDigest) digestFailures += 1;
    // 判定回退优先用 CPU 口径（对机器负载不敏感），拿不到再退回 wall。
    // 但 Windows 的 CPU 记账粒度约 15.6 ms，亚毫秒用例读数是 0（拿不到 CPU 口径），
    // 这类用例只能看 wall —— 而 wall 在几毫秒量级上的抖动可以到 ±50%，
    // 所以低于 NOISE_FLOOR_MS 且没有 CPU 口径的用例不判回退（避免假警报）。
    const judged = cpuSpeedup === null ? speedup : cpuSpeedup;
    const judgeable = cpuSpeedup !== null || before.medianMs >= NOISE_FLOOR_MS;
    if (judgeable && judged < 0.95) regressions += 1;

    process.stdout.write(
      `  ${name.padEnd(22)} ${`${before.medianMs.toFixed(2)}→${after.medianMs.toFixed(2)}`.padStart(21)}  ` +
        `${(hasCpu ? `${before.medianCpuMs.toFixed(2)}→${after.medianCpuMs.toFixed(2)}` : '-').padStart(21)}  ` +
        `${(hasCpu ? `${cpuSpeedup.toFixed(2)}x` : '-').padStart(6)}  ${`${speedup.toFixed(2)}x`.padStart(6)}   ` +
        `${sameDigest ? 'OK ' : 'DIFF'}\n`,
    );
  }

  const totalSpeedup = sumAfter > 0 ? sumBefore / sumAfter : Infinity;
  const totalCpuSpeedup = sumCpuAfter > 0 ? sumCpuBefore / sumCpuAfter : Infinity;
  const geomean = (values) =>
    values.length ? Math.exp(values.reduce((acc, v) => acc + Math.log(Math.max(v, 1e-9)), 0) / values.length) : NaN;

  process.stdout.write(
    `\n  SUM   wall ${sumBefore.toFixed(1)} → ${sumAfter.toFixed(1)} ms = ${totalSpeedup.toFixed(2)}x` +
      (sumCpuAfter > 0 ? `   cpu ${sumCpuBefore.toFixed(1)} → ${sumCpuAfter.toFixed(1)} ms = ${totalCpuSpeedup.toFixed(2)}x` : '') +
      `\n        geomean: wall ${geomean(speedups).toFixed(2)}x` +
      (cpuSpeedups.length ? ` / cpu ${geomean(cpuSpeedups).toFixed(2)}x` : '') +
      '\n',
  );

  if (digestFailures > 0) {
    process.stdout.write(`\n  ❌ ${digestFailures} 个用例 digest 不等：行为被改动，优化不成立\n`);
    process.exitCode = 2;
    return;
  }
  if (regressions > 0) {
    process.stdout.write(`\n  ⚠️ ${regressions} 个用例变慢超过 5%\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write('\n  ✅ digest 全等，无回退\n');
}

main(process.argv.slice(2));
