'use strict';

/**
 * 性能基准（`npm run bench`）。
 *
 * 设计原则：
 *  1. **零依赖、确定性**：场景由 bench/scene.js 的固定 seed 生成；同一版本两次跑出的
 *     输入逐字节一致，输出 digest 也一致，因此"提速"与"语义不变"可以同时被验证。
 *  2. **每个用例都返回 digest**：`--json` 落盘后用 `bench/compare.js` 比对基线与改后，
 *     digest 不等就说明重构改变了行为（性能数字再好看也不算数）。
 *  3. **测的是产品真实路径**：快照/语义哈希跑真实夹具 `fixtures/board`（含 161 KB
 *     记录流），布通性预测跑 401×301 栅格（对齐夹具板框尺寸），不是玩具尺寸。
 *
 * 用法：
 *   node bench/bench.js                     # 跑全部，打印表格
 *   node bench/bench.js --json bench/base.json
 *   node bench/bench.js --filter feas       # 只跑名字含 feas 的用例
 *   node bench/bench.js --ms 400            # 每个用例的采样预算
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { snapshot, semanticHash, geomHash, semanticHashOfFile } = require('../src/snapshot');
const { predictNets, buildObstaclesFromProject } = require('../src/feasibility/predict');
const { parseBom, diffBom } = require('../src/verify/bom');
const { parseNetlistText, compareNetlists } = require('../src/verify/verify');
const { renderEcoReport } = require('../src/eco/report');
const scene = require('./scene');

const ROOT = path.join(__dirname, '..');
const FIXTURE_BOARD = path.join(ROOT, 'fixtures', 'board');

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function stableDigest(value) {
  return sha256(JSON.stringify(value));
}

function nowMs() {
  return Number(process.hrtime.bigint() / 1000n) / 1000;
}

/// ---- 预构建场景（模块加载时一次）----

const project = scene.buildProject({});
const gridForPredict = scene.buildGrid(project);
const nets = scene.placeNets(gridForPredict, { netCount: 12, padsPerNet: 3 });
const bomBeforeBytes = scene.syntheticBom({ rows: 260 });
const bomAfterBytes = scene.syntheticBom({ rows: 260, mutateFrom: 17 });
const netlistBefore = scene.syntheticNetlist({ components: 60, pins: 8 });
const netlistAfter = scene.syntheticNetlist({ components: 61, pins: 8 });
const reportInput = {
  meta: { generatedAt: '2026-12-12T00:00:00.000Z', projectId: 'bench', schematicName: 'S1', pageName: 'P1', clientVersion: '4.1.126' },
  erc: { available: true, counts: { fatalError: 0, error: 0, warn: 2 } },
  drc: { available: true, categories: 2, total: 7, ratlines: { available: true, count: 3, pages: 1, clientTotal: 3 } },
  netlist: {
    available: true,
    added: [{ designator: 'U1', pinNumber: '1', before: 'A', after: 'B' }],
    removed: [],
    changed: [],
    unchanged: 480,
    beforePins: 480,
    afterPins: 480,
  },
  bom: { available: true, beforeCount: 60, afterCount: 61, diff: { added: [{ model: 'RC61' }], removed: [], changed: [], unchanged: 59 } },
  geom: { available: true, unchanged: true, hash: 'a'.repeat(64), beforeHash: 'a'.repeat(64) },
};

// 语义键文本一次（给语义哈希用例复用，避免把 fs 读盘算进被测函数）
const ESCH2_TEXT = fs.readFileSync(
  path.join(FIXTURE_BOARD, 'sch', 'S1', 'P1.esch2'),
  'utf8',
);

/// ---- 用例表 ----

const CASES = [
  {
    name: 'pipeline_full',
    desc: '离线主链路：快照 → 布通性 → BOM → 网表 → 报告',
    async run() {
      const snap = await snapshot(FIXTURE_BOARD);
      const { grid } = buildObstaclesFromProject(scene.buildProject({}));
      const pred = predictNets({ grid, nets: scene.placeNets(grid, { netCount: 12, padsPerNet: 3 }) });
      const bomDiff = diffBom(parseBom(bomBeforeBytes), parseBom(bomAfterBytes));
      const netDiff = compareNetlists(parseNetlistText(netlistBefore), parseNetlistText(netlistAfter));
      const md = renderEcoReport(reportInput);
      return stableDigest([snap.semantic, pred.feasible, bomDiff.added.length, netDiff.unchanged, sha256(md)]);
    },
  },

  {
    name: 'snapshot_boards',
    desc: '快照：文件 sha256 + 语义哈希 + 几何哈希（真实夹具）',
    async run() {
      const result = await snapshot(FIXTURE_BOARD);
      return stableDigest(result);
    },
  },

  {
    name: 'semanticHash_boards',
    desc: '整目录语义哈希（真实夹具）',
    run() {
      return semanticHash(FIXTURE_BOARD);
    },
  },

  {
    name: 'geomHash_boards',
    desc: '整目录几何哈希（真实夹具）',
    run() {
      return geomHash(FIXTURE_BOARD, ['LINE', 'ARC', 'VIA', 'COMPONENT']);
    },
  },

  {
    name: 'semanticKeys_esch2',
    desc: '161 KB 记录流 → 语义排序键（解析 + 规范化 + 排序）',
    run() {
      return semanticHashOfFile(ESCH2_TEXT);
    },
  },

  {
    name: 'feas_build',
    desc: '建障碍栅格：~245 段铜 + 90 过孔（401×301 格）',
    run() {
      const built = buildObstaclesFromProject(scene.buildProject({}));
      let blocked = 0;
      const cells = built.grid.obstacles;
      for (let i = 0; i < cells.length; i += 1) blocked += cells[i];
      return stableDigest([built.grid.NX, built.grid.NY, blocked, built.lockedCount, built.netlessCount]);
    },
  },

  {
    name: 'feas_predict',
    desc: '布通性预测：12 个网络 × 3 焊盘（401×301 格）',
    run() {
      const result = predictNets({ grid: gridForPredict, nets });
      let points = 0;
      for (const net of result.perNet) points += net.path ? net.path.length : 0;
      return stableDigest([result.feasible, result.perNet.map((n) => [n.name, n.ok, n.cause || null, n.path ? n.path.length : null])]);
    },
  },

  {
    name: 'feas_full',
    desc: '建栅格 + 预测（产品实际调用序列）',
    run() {
      const { grid } = buildObstaclesFromProject(scene.buildProject({}));
      const netList = scene.placeNets(grid, { netCount: 12, padsPerNet: 3 });
      const result = predictNets({ grid, nets: netList });
      return stableDigest([result.feasible, result.perNet.map((n) => n.ok)]);
    },
  },

  {
    name: 'bom_parse',
    desc: 'BOM 解析：260 行 UTF-16LE / TAB 分隔',
    run() {
      const rows = parseBom(bomBeforeBytes);
      return stableDigest([rows.length, rows[0] && rows[0].model]);
    },
  },

  {
    name: 'bom_diff',
    desc: 'BOM 差分：260 行 vs 260 行',
    run() {
      const diff = diffBom(parseBom(bomBeforeBytes), parseBom(bomAfterBytes));
      return stableDigest([diff.added.length, diff.removed.length, diff.changed.length, diff.unchanged]);
    },
  },

  {
    name: 'netlist_parse',
    desc: '网表解析：60 器件 × 8 脚 .enet',
    run() {
      const parsed = parseNetlistText(netlistBefore);
      return stableDigest([parsed.available, parsed.pins.length]);
    },
  },

  {
    name: 'netlist_diff',
    desc: '网表逐脚 diff：480 脚 vs 488 脚',
    run() {
      const diff = compareNetlists(parseNetlistText(netlistBefore), parseNetlistText(netlistAfter));
      return stableDigest([diff.added.length, diff.removed.length, diff.changed.length, diff.unchanged]);
    },
  },

  {
    name: 'report_render',
    desc: 'ECO 报告渲染（Markdown）',
    run() {
      return sha256(renderEcoReport(reportInput));
    },
  },
];

/// ---- 测量 ----

async function measure(run, { budgetMs, minIters = 5, maxIters = 5000 }) {
  await run(); // warmup（含 JIT 预热与任何懒初始化）

  let iters = minIters;
  for (;;) {
    const started = nowMs();
    for (let i = 0; i < iters; i += 1) await run();
    const elapsed = nowMs() - started;
    if (elapsed >= budgetMs || iters >= maxIters) break;
    const scaled = Math.ceil(iters * (budgetMs / Math.max(elapsed, 0.5)));
    iters = Math.min(maxIters, Math.max(iters + 1, scaled));
  }

  // 每次迭代同时记 wall clock 与进程 CPU 时间。
  // 机器是共享的：wall 会被别的进程抢 CPU 拉长，CPU 时间（user+system）对负载不敏感，
  // 是判断"代码真的变快了"的稳健口径。两个都报，别只看一个。
  const wallSamples = [];
  const cpuSamples = [];
  for (let i = 0; i < iters; i += 1) {
    const cpuStarted = process.cpuUsage();
    const started = nowMs();
    await run();
    wallSamples.push(nowMs() - started);
    const cpu = process.cpuUsage(cpuStarted);
    cpuSamples.push((cpu.user + cpu.system) / 1000);
  }
  wallSamples.sort((a, b) => a - b);
  cpuSamples.sort((a, b) => a - b);

  const sum = wallSamples.reduce((acc, value) => acc + value, 0);
  const median = wallSamples[wallSamples.length >> 1];
  const medianCpu = cpuSamples[cpuSamples.length >> 1];
  const p95 = wallSamples[Math.min(wallSamples.length - 1, Math.floor(wallSamples.length * 0.95))];
  return {
    iters,
    medianMs: median,
    medianCpuMs: medianCpu,
    meanMs: sum / wallSamples.length,
    p95Ms: p95,
    minMs: wallSamples[0],
    opsPerSec: median > 0 ? 1000 / median : Infinity,
  };
}

function fmtMs(value) {
  return value >= 10 ? value.toFixed(2) : value.toFixed(3);
}

async function main(argv) {
  const get = (flag, fallback) => {
    const index = argv.indexOf(flag);
    return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
  };
  const budgetMs = Number(get('--ms', '250'));
  const filter = get('--filter', '');
  const jsonPath = get('--json', '');

  const selected = CASES.filter((item) => item.name.includes(filter) || item.desc.includes(filter));
  const results = {};

  process.stdout.write(`# eco-copilot bench  (node ${process.version}, ${budgetMs} ms/case)\n`);
  process.stdout.write(
    '# case                     median ms     cpu ms      ops/s    p95 ms   iters  digest\n',
  );

  let totalMedian = 0;
  for (const item of selected) {
    const stats = await measure(item.run, { budgetMs });
    const digest = await item.run();
    results[item.name] = { ...stats, digest, desc: item.desc };
    totalMedian += stats.medianMs;
    process.stdout.write(
      `  ${item.name.padEnd(22)} ${fmtMs(stats.medianMs).padStart(10)} ${fmtMs(stats.medianCpuMs).padStart(10)} ${stats.opsPerSec
        .toFixed(1)
        .padStart(9)} ${fmtMs(stats.p95Ms).padStart(9)} ${String(stats.iters).padStart(7)}  ${digest.slice(0, 12)}\n`,
    );
  }

  process.stdout.write(`\n  SUM(median) = ${fmtMs(totalMedian)} ms\n`);

  if (jsonPath) {
    const absolute = path.resolve(ROOT, jsonPath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(
      absolute,
      JSON.stringify(
        {
          createdAt: new Date().toISOString(),
          node: process.version,
          platform: process.platform,
          budgetMs,
          cases: results,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    process.stdout.write(`  wrote ${path.relative(ROOT, absolute)}\n`);
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(String((error && error.stack) || error) + '\n');
    process.exitCode = 1;
  });
}

module.exports = { CASES, measure };
