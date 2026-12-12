'use strict';

/**
 * 同进程交替 A/B：把"优化前"的实现（从 git 取出）与"优化后"的实现装进**同一个进程**，
 * 用**同一份输入**逐轮交替计时。这是本仓库的权威性能口径，原因是：
 *
 *  - 跨进程跑（两个 node 各跑一遍）会被机器负载漂移污染。本机实测同一份未改动的代码
 *    在 wall clock 上能飘 40%（DSH 本体、编辑器、杀毒都在抢 CPU）。
 *  - Windows 上 `process.cpuUsage()` 的粒度是调度 tick（约 15.6 ms），亚毫秒用例读出来是 0，
 *    中等用例会跳变，不能当唯一依据。
 *  - 交替执行让"旧/新"落在同一段负载里，慢漂移对两边同向作用，比值因此稳定；
 *    再取逐轮比值的中位数，个别尖峰不会决定结论。
 *
 * 同时校验**每一轮输出 digest 相等**：提速与"语义不变"在同一次运行里被一起证明。
 *
 * 用法：
 *   node bench/ab.js                     # 默认 9 轮
 *   node bench/ab.js --rounds 15
 *   node bench/ab.js --rev HEAD~1
 *
 * 退出码：0 = 全部用例 digest 一致；2 = 有 digest 不等（优化改变了行为，结论作废）。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const LEGACY_DIR = path.join(ROOT, '.tmp', 'legacy');
const FIXTURE_BOARD = path.join(ROOT, 'fixtures', 'board');

const LEGACY_SOURCES = [
  ['src/feasibility/grid.js', 'grid.js'],
  ['src/feasibility/predict.js', 'predict.js'],
  ['src/snapshot.js', 'snapshot.js'],
];

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function nowMs() {
  return Number(process.hrtime.bigint() / 1000n) / 1000;
}

function materializeLegacy(rev) {
  fs.mkdirSync(LEGACY_DIR, { recursive: true });
  for (const [repoPath, flatName] of LEGACY_SOURCES) {
    const text = execFileSync('git', ['show', `${rev}:${repoPath}`], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    fs.writeFileSync(path.join(LEGACY_DIR, flatName), text, 'utf8');
  }
}

// ---- 载入两套实现 ----

function loadImplementations() {
  const current = {
    Grid: require(path.join(ROOT, 'src', 'feasibility', 'grid.js')).Grid,
    predict: require(path.join(ROOT, 'src', 'feasibility', 'predict.js')),
    snapshot: require(path.join(ROOT, 'src', 'snapshot.js')),
  };
  const legacy = {
    Grid: require(path.join(LEGACY_DIR, 'grid.js')).Grid,
    predict: require(path.join(LEGACY_DIR, 'predict.js')),
    snapshot: require(path.join(LEGACY_DIR, 'snapshot.js')),
  };
  return { current, legacy };
}

// ---- 用例 ----

function buildCases(impl) {
  const scene = require('./scene');

  // 布通性：固定场景，两套实现各自用自己的 Grid 建同一块板
  const buildFeas = () => {
    const project = scene.buildProject({});
    const { grid } = impl.predict.buildObstaclesFromProject(project);
    const nets = scene.placeNets(grid, { netCount: 12, padsPerNet: 3 });
    return { grid, nets };
  };

  // 快照：同一个真实夹具目录
  const esch2 = fs.readFileSync(path.join(FIXTURE_BOARD, 'sch', 'S1', 'P1.esch2'), 'utf8');

  return {
    feas_predict: {
      setup: buildFeas,
      run: ({ grid, nets }) => JSON.stringify(impl.predict.predictNets({ grid, nets })),
    },
    feas_full: {
      setup: () => null,
      run: () => {
        const built = buildFeas();
        return JSON.stringify(impl.predict.predictNets(built));
      },
    },
    snapshot_boards: {
      setup: () => null,
      // 真实 API：一次调用同时算文件摘要 + 语义 + 几何（优化点就是"只解析一遍"）
      run: () => impl.snapshot.snapshot(FIXTURE_BOARD).then((result) => JSON.stringify(result)),
    },
    semanticHash_boards: {
      setup: () => null,
      run: () => impl.snapshot.semanticHash(FIXTURE_BOARD),
    },
    geomHash_boards: {
      setup: () => null,
      run: () => impl.snapshot.geomHash(FIXTURE_BOARD, impl.snapshot.SNAPSHOT_GEOM_TYPES),
    },
    semanticKeys_esch2: {
      setup: () => null,
      run: () => impl.snapshot.semanticHashOfFile(esch2),
    },
  };
}

// ---- 交替计时 ----

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length >> 1];
}

function runCase(name, legacyCase, currentCase, rounds) {
  return runCaseAsync(name, legacyCase, currentCase, rounds);
}

async function runCaseAsync(name, legacyCase, currentCase, rounds) {
  const legacySetup = legacyCase.setup();
  const currentSetup = currentCase.setup();

  // 预热：两套各跑两次，把 JIT 与惰性分配排除在样本外
  await legacyCase.run(legacySetup);
  await legacyCase.run(legacySetup);
  await currentCase.run(currentSetup);
  await currentCase.run(currentSetup);

  const legacyTimes = [];
  const currentTimes = [];
  const ratios = [];
  let digestMismatch = 0;

  for (let round = 0; round < rounds; round += 1) {
    // 每轮交换先后顺序，抵消"总是先跑的那一侧吃缓存/预热红利"
    const legacyFirst = round % 2 === 0;
    let legacyMs;
    let currentMs;

    if (legacyFirst) {
      const t0 = nowMs();
      const legacyOut = await legacyCase.run(legacySetup);
      legacyMs = nowMs() - t0;
      const t1 = nowMs();
      const currentOut = await currentCase.run(currentSetup);
      currentMs = nowMs() - t1;
      if (legacyOut !== currentOut) digestMismatch += 1;
    } else {
      const t1 = nowMs();
      const currentOut = await currentCase.run(currentSetup);
      currentMs = nowMs() - t1;
      const t0 = nowMs();
      const legacyOut = await legacyCase.run(legacySetup);
      legacyMs = nowMs() - t0;
      if (legacyOut !== currentOut) digestMismatch += 1;
    }

    legacyTimes.push(legacyMs);
    currentTimes.push(currentMs);
    // 逐轮比值：慢漂移对同一轮的两边同向作用，比值比绝对耗时稳
    if (currentMs > 0) ratios.push(legacyMs / currentMs);
  }

  return {
    name,
    legacyMedianMs: median(legacyTimes),
    currentMedianMs: median(currentTimes),
    speedup: median(ratios),
    speedupMin: Math.min(...ratios),
    speedupMax: Math.max(...ratios),
    digestMismatch,
    // 逐轮原始样本：留给 `--verbose` 与 JSON 产物，便于判断"抖动还是结构"
    legacyTimes,
    currentTimes,
    ratios,
  };
}

async function main(argv) {
  const get = (flag, fallback) => {
    const index = argv.indexOf(flag);
    return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
  };
  const rounds = Number(get('--rounds', '9'));
  const rev = get('--rev', 'HEAD');

  process.stdout.write(`# 同进程交替 A/B  (legacy = ${rev}:src/{feasibility/**,snapshot.js}, rounds=${rounds})\n`);
  materializeLegacy(rev);
  const { current, legacy } = loadImplementations();

  const legacyCases = buildCases({ predict: legacy.predict, snapshot: legacy.snapshot, Grid: legacy.Grid, scene: legacy });
  const currentCases = buildCases({ predict: current.predict, snapshot: current.snapshot, Grid: current.Grid, scene: current });

  process.stdout.write(
    '  case                     legacy ms   current ms    speedup   (min–max)     digest\n',
  );

  const results = [];
  let mismatches = 0;
  for (const name of Object.keys(currentCases)) {
    const result = await runCase(name, legacyCases[name], currentCases[name], rounds);
    results.push(result);
    mismatches += result.digestMismatch;
    process.stdout.write(
      `  ${name.padEnd(22)} ${result.legacyMedianMs.toFixed(2).padStart(10)} ${result.currentMedianMs
        .toFixed(2)
        .padStart(12)} ${`${result.speedup.toFixed(2)}x`.padStart(10)}   ${`${result.speedupMin.toFixed(2)}–${result.speedupMax.toFixed(2)}`.padStart(12)}   ${
        result.digestMismatch === 0 ? 'OK' : `DIFF×${result.digestMismatch}`
      }\n`,
    );
  }

  const totalLegacy = results.reduce((acc, r) => acc + r.legacyMedianMs, 0);
  const totalCurrent = results.reduce((acc, r) => acc + r.currentMedianMs, 0);
  process.stdout.write(`\n  SUM(median)  ${totalLegacy.toFixed(1)} ms → ${totalCurrent.toFixed(1)} ms = ${(totalLegacy / totalCurrent).toFixed(2)}x\n`);

  const jsonPath = get('--json', '');
  if (jsonPath) {
    const absolute = path.resolve(ROOT, jsonPath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, JSON.stringify({ rev, rounds, results }, null, 2) + '\n', 'utf8');
    process.stdout.write(`  wrote ${path.relative(ROOT, absolute)}\n`);
  }

  if (mismatches > 0) {
    process.stdout.write(`\n  ❌ ${mismatches} 轮 digest 不等：行为被改动，优化不成立\n`);
    process.exitCode = 2;
    return;
  }
  process.stdout.write('\n  ✅ 每一轮 digest 全等（同进程、同输入、交替计时）\n');
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(String((error && error.stack) || error) + '\n');
    process.exitCode = 1;
  });
}

module.exports = { runCase, median };
