'use strict';

/**
 * 差分 oracle：把"优化前"的实现从 git 里取出来，与"优化后"的实现逐字节对拍。
 *
 * 为什么需要它：`bench/bench.js` 的 digest 只覆盖**一个**固定场景。重构 A* 与栅格
 * 编码时真正危险的是边界情况——末列格心越界、零宽线段、点在 maxX 上、焊盘落在障碍上、
 * 网络数超过上限、step 不整除板宽……这些恰好是 `test/feasibility.test.js` 第 3/13/14 条
 * 手工锁住的点。这里用固定 seed 的随机场景把它们大规模重复一遍。
 *
 * 用法：
 *   node bench/differential.js                      # 默认 200 个随机场景，对比 HEAD
 *   node bench/differential.js --cases 500
 *   node bench/differential.js --rev HEAD~1
 *   node bench/differential.js --keep               # 保留 .tmp/legacy 供人工查看
 *
 * 退出码：0 = 全部一致；2 = 发现差异（打印第一个不一致的场景与 seed）。
 *
 * 注意：改动前必须先提交——"优化前"是从 `git show <rev>:src/feasibility/...` 取的。
 * 未提交的工作区改动不会被当成旧实现。
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const LEGACY_DIR = path.join(ROOT, '.tmp', 'legacy');

const LEGACY_FILES = ['grid.js', 'predict.js'];

// ---- 旧实现物化 ----

function materializeLegacy(rev) {
  fs.mkdirSync(LEGACY_DIR, { recursive: true });
  for (const file of LEGACY_FILES) {
    const text = execFileSync('git', ['show', `${rev}:src/feasibility/${file}`], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    fs.writeFileSync(path.join(LEGACY_DIR, file), text, 'utf8');
  }
}

function loadLegacy() {
  const grid = require(path.join(LEGACY_DIR, 'grid.js'));
  const predict = require(path.join(LEGACY_DIR, 'predict.js'));
  return { Grid: grid.Grid, predictNets: predict.predictNets, buildObstaclesFromProject: predict.buildObstaclesFromProject };
}

// ---- 确定性随机场景 ----

function lcg(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

const STEPS = [5, 7, 10, 13, 20];

/**
 * 一个随机但可复现的场景：
 *  - 板框尺寸/原点刻意取"不整除 step"，让末列/末行格心越界的情形高频出现；
 *  - 障碍混合 rect / segment / circle 三种原语（含零宽、零高、极窄）；
 *  - 焊盘可能落在障碍上、可能落在板外（触发 BLOCKED）、也可能只有 1 个（SINGLE_PAD）。
 */
function makeScene(seed) {
  const rand = lcg(seed);
  const step = STEPS[Math.floor(rand() * STEPS.length)];
  const originX = Math.floor(rand() * 40) - 20;
  const originY = Math.floor(rand() * 40) - 20;
  const width = 120 + Math.floor(rand() * 1080);
  const height = 120 + Math.floor(rand() * 1080);
  const spec = {
    minX: originX,
    minY: originY,
    maxX: originX + width,
    maxY: originY + height,
    step,
  };

  const ops = [];
  const opCount = Math.floor(rand() * 5);
  for (let i = 0; i < opCount; i += 1) {
    const kind = Math.floor(rand() * 3);
    if (kind === 0) {
      const x0 = spec.minX + rand() * width * 1.2 - width * 0.1;
      const y0 = spec.minY + rand() * height * 1.2 - height * 0.1;
      // 三分之一概率退化成零宽/零高（锁 blockRect 的闭区间语义）
      const zeroX = rand() < 0.33;
      const zeroY = rand() < 0.33;
      ops.push({
        kind: 'rect',
        args: [
          x0,
          y0,
          zeroX ? x0 : x0 + rand() * width * 0.6,
          zeroY ? y0 : y0 + rand() * height * 0.6,
        ],
      });
    } else if (kind === 1) {
      ops.push({
        kind: 'segment',
        args: [
          spec.minX + rand() * width,
          spec.minY + rand() * height,
          spec.minX + rand() * width,
          spec.minY + rand() * height,
          rand() < 0.2 ? 0 : rand() * 30,
        ],
      });
    } else {
      ops.push({
        kind: 'circle',
        args: [spec.minX + rand() * width, spec.minY + rand() * height, rand() < 0.15 ? 0 : rand() * 40],
      });
    }
  }

  // 焊盘：多数在板内，少量刻意放到板外或板框边上。
  const padCount = 2 + Math.floor(rand() * 4);
  const pads = [];
  for (let i = 0; i < padCount; i += 1) {
    const mode = rand();
    let x;
    let y;
    if (mode < 0.1) {
      x = spec.minX - 5 - rand() * 50;
      y = spec.minY - 5 - rand() * 50;
    } else if (mode < 0.2) {
      x = spec.maxX;
      y = spec.maxY;
    } else {
      x = spec.minX + rand() * width;
      y = spec.minY + rand() * height;
    }
    pads.push({ x, y });
  }

  const netCount = 1 + Math.floor(rand() * 3);
  const nets = [];
  for (let n = 0; n < netCount; n += 1) {
    // 每个网络从焊盘池里取 1..pads.length 个。取 1 个的概率压到 10%：
    // SINGLE_PAD 是一条早退分支，覆盖太多会把真正跑 A* 的样本挤掉。
    const take = rand() < 0.1 ? 1 : 2 + Math.floor(rand() * pads.length);
    const chosen = [];
    for (let t = 0; t < take; t += 1) chosen.push(pads[Math.floor(rand() * pads.length)]);
    nets.push({ name: `NET_${n}`, pads: chosen });
  }

  const maxNets = rand() < 0.15 ? Math.max(0, nets.length - 1) : nets.length + 1;

  return { spec, ops, nets, maxNets };
}

function applyOps(Grid, spec, ops) {
  const grid = new Grid(spec);
  for (const op of ops) {
    if (op.kind === 'rect') grid.blockRect(op.args[0], op.args[1], op.args[2], op.args[3]);
    else if (op.kind === 'segment') grid.blockSegment(op.args[0], op.args[1], op.args[2], op.args[3], op.args[4]);
    else grid.blockCircle(op.args[0], op.args[1], op.args[2]);
  }
  return grid;
}

// ---- 对拍 ----

function comparePredictions(legacy, cases, opts) {
  let mismatches = 0;
  let firstMismatch = null;
  let feasibility = { feasible: 0, blocked: 0, noPath: 0, tooMany: 0, singlePad: 0 };

  for (let seed = 1; seed <= cases; seed += 1) {
    const scene = makeScene(seed * 2654435761);

    const legacyGrid = applyOps(legacy.Grid, scene.spec, scene.ops);
    const currentGrid = applyOps(opts.Grid, scene.spec, scene.ops);

    // 1) 障碍数组逐字节一致（blockRect / blockSegment / blockCircle 全被覆盖）
    const sameObstacles =
      legacyGrid.NX === currentGrid.NX &&
      legacyGrid.NY === currentGrid.NY &&
      Buffer.from(legacyGrid.obstacles).equals(Buffer.from(currentGrid.obstacles));

    // 2) 预测结果逐字节一致
    const legacyResult = JSON.stringify(legacy.predictNets({ grid: legacyGrid, nets: scene.nets, maxNets: scene.maxNets }));
    const currentResult = JSON.stringify(opts.predictNets({ grid: currentGrid, nets: scene.nets, maxNets: scene.maxNets }));

    // 3) 新实现的确定性：同一输入两次必须一致
    const againGrid = applyOps(opts.Grid, scene.spec, scene.ops);
    const againResult = JSON.stringify(opts.predictNets({ grid: againGrid, nets: scene.nets, maxNets: scene.maxNets }));

    const tally = JSON.parse(currentResult);
    if (tally.perNet.length && tally.perNet.every((net) => net.cause === 'TOO_MANY_NETS')) feasibility.tooMany += 1;
    else if (tally.feasible) feasibility.feasible += 1;
    else {
      const causes = new Set(tally.perNet.map((net) => net.cause));
      if (causes.has('NO_PATH')) feasibility.noPath += 1;
      if (causes.has('BLOCKED')) feasibility.blocked += 1;
      if (causes.has('SINGLE_PAD')) feasibility.singlePad += 1;
    }

    if (!sameObstacles || legacyResult !== currentResult || currentResult !== againResult) {
      mismatches += 1;
      if (!firstMismatch) {
        firstMismatch = {
          seed: seed * 2654435761,
          sameObstacles,
          deterministic: currentResult === againResult,
          legacyResult,
          currentResult,
          scene,
        };
      }
    }
  }

  return { cases, mismatches, firstMismatch, feasibility };
}

function compareObstacleBuild(legacy, cases, opts) {
  let mismatches = 0;
  let firstMismatch = null;

  for (let seed = 1; seed <= cases; seed += 1) {
    const rand = lcg(seed * 40503 + 7);
    const outline = {
      x0: Math.floor(rand() * 20) - 10,
      y0: Math.floor(rand() * 20) - 10,
      x1: 300 + Math.floor(rand() * 1200),
      y1: 300 + Math.floor(rand() * 1200),
    };
    if (outline.x1 <= outline.x0) outline.x1 = outline.x0 + 500;
    if (outline.y1 <= outline.y0) outline.y1 = outline.y0 + 500;

    const tracks = [];
    const trackCount = Math.floor(rand() * 12);
    for (let i = 0; i < trackCount; i += 1) {
      tracks.push({
        netName: rand() < 0.5 ? `N${i}` : '',
        layer: rand() < 0.5 ? 1 : 2,
        x1: outline.x0 + rand() * (outline.x1 - outline.x0),
        y1: outline.y0 + rand() * (outline.y1 - outline.y0),
        x2: outline.x0 + rand() * (outline.x1 - outline.x0),
        y2: outline.y0 + rand() * (outline.y1 - outline.y0),
        width: rand() < 0.2 ? 0 : rand() * 20,
      });
    }
    const vias = [];
    const viaCount = Math.floor(rand() * 6);
    for (let i = 0; i < viaCount; i += 1) {
      vias.push({ netName: 'GND', x: outline.x0 + rand() * (outline.x1 - outline.x0), y: outline.y0 + rand() * (outline.y1 - outline.y0) });
    }
    const components = [
      {
        designator: 'U1',
        pins: [
          { pinNumber: '1', x: outline.x0 + rand() * (outline.x1 - outline.x0), y: outline.y0 + rand() * (outline.y1 - outline.y0) },
          { pinNumber: '2', x: outline.x0 + rand() * (outline.x1 - outline.x0), y: outline.y0 + rand() * (outline.y1 - outline.y0) },
        ],
      },
    ];
    const project = { components, tracks, vias, boardOutline: outline, step: STEPS[Math.floor(rand() * STEPS.length)] };

    const legacyBuilt = legacy.buildObstaclesFromProject(project);
    const currentBuilt = opts.buildObstaclesFromProject(project);

    const same =
      legacyBuilt.grid.NX === currentBuilt.grid.NX &&
      legacyBuilt.grid.NY === currentBuilt.grid.NY &&
      legacyBuilt.lockedCount === currentBuilt.lockedCount &&
      legacyBuilt.netlessCount === currentBuilt.netlessCount &&
      Buffer.from(legacyBuilt.grid.obstacles).equals(Buffer.from(currentBuilt.grid.obstacles));

    if (!same) {
      mismatches += 1;
      if (!firstMismatch) firstMismatch = { seed: seed * 40503 + 7, project };
    }
  }

  return { cases, mismatches, firstMismatch };
}

// ---- 入口 ----

function main(argv) {
  const get = (flag, fallback) => {
    const index = argv.indexOf(flag);
    return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
  };
  const cases = Number(get('--cases', '200'));
  const rev = get('--rev', 'HEAD');
  const keep = argv.includes('--keep');

  const opts = {
    Grid: require(path.join(ROOT, 'src', 'feasibility', 'grid.js')).Grid,
    predictNets: require(path.join(ROOT, 'src', 'feasibility', 'predict.js')).predictNets,
    buildObstaclesFromProject: require(path.join(ROOT, 'src', 'feasibility', 'predict.js')).buildObstaclesFromProject,
  };

  process.stdout.write(`# differential oracle  (legacy = ${rev}:src/feasibility/*)\n`);
  materializeLegacy(rev);
  const legacy = loadLegacy();

  // 旧实现与当前实现必须来自不同代码（否则等于自己比自己，结论无意义）
  const legacySource = fs.readFileSync(path.join(LEGACY_DIR, 'predict.js'), 'utf8');
  const currentSource = fs.readFileSync(path.join(ROOT, 'src', 'feasibility', 'predict.js'), 'utf8');
  if (legacySource === currentSource) {
    process.stdout.write('  （注意：旧实现与当前实现源码相同——本次没有改动 predict.js，对比仅验证确定性）\n');
  }

  const predictReport = comparePredictions(legacy, cases, opts);
  const buildReport = compareObstacleBuild(legacy, cases, opts);

  process.stdout.write(
    `  predictNets : ${predictReport.cases} 场景，${predictReport.mismatches} 处不一致` +
      `（可行 ${predictReport.feasibility.feasible} / NO_PATH ${predictReport.feasibility.noPath} /` +
      ` BLOCKED ${predictReport.feasibility.blocked} / SINGLE_PAD ${predictReport.feasibility.singlePad}` +
      ` / TOO_MANY ${predictReport.feasibility.tooMany}）\n`,
  );
  process.stdout.write(`  buildObstacles : ${buildReport.cases} 场景，${buildReport.mismatches} 处不一致\n`);

  const failed = predictReport.mismatches + buildReport.mismatches;
  if (failed > 0) {
    process.stdout.write('\n  ❌ 发现差异，第一个不一致场景：\n');
    if (predictReport.firstMismatch) {
      process.stdout.write(JSON.stringify(predictReport.firstMismatch, null, 2).slice(0, 4000) + '\n');
    } else {
      process.stdout.write(JSON.stringify(buildReport.firstMismatch, null, 2).slice(0, 4000) + '\n');
    }
    process.exitCode = 2;
    return;
  }

  if (!keep) fs.rmSync(LEGACY_DIR, { recursive: true, force: true });
  process.stdout.write('\n  ✅ 旧/新实现逐字节一致（含障碍数组与确定性复跑）\n');
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(String((error && error.stack) || error) + '\n');
    process.exitCode = 1;
  }
}

module.exports = { makeScene, comparePredictions, compareObstacleBuild };
