'use strict';

const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const native = require(path.join(ROOT, 'src', 'feasibility', 'native.js'));
const { Grid } = require(path.join(ROOT, 'src', 'feasibility', 'grid.js'));
const { predictNets, buildObstaclesFromProject } = require(path.join(
  ROOT,
  'src',
  'feasibility',
  'predict.js',
));
const { makeScene } = require('./differential.js');

const STEPS = [5, 7, 10, 13, 20];

function lcg(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function applyOps(spec, ops) {
  const grid = new Grid(spec);
  for (const op of ops) {
    if (op.kind === 'rect') grid.blockRect(op.args[0], op.args[1], op.args[2], op.args[3]);
    else if (op.kind === 'segment') {
      grid.blockSegment(op.args[0], op.args[1], op.args[2], op.args[3], op.args[4]);
    } else grid.blockCircle(op.args[0], op.args[1], op.args[2]);
  }
  return grid;
}

function comparePredictions(cases) {
  let mismatches = 0;
  let firstMismatch = null;
  let nativeHandled = 0;
  const tally = { feasible: 0, blocked: 0, noPath: 0, tooMany: 0, singlePad: 0 };

  for (let seed = 1; seed <= cases; seed += 1) {
    const scene = makeScene(seed * 2654435761);
    if (seed % 7 === 0) {
      const wallX = Math.floor((scene.spec.minX + scene.spec.maxX) / 2);
      scene.ops.push({
        kind: 'rect',
        args: [wallX, scene.spec.minY - 1, wallX, scene.spec.maxY + 1],
      });
    }

    native.setMode('auto');
    const nativeGrid = applyOps(scene.spec, scene.ops);
    native.setMode('js');
    const jsGrid = applyOps(scene.spec, scene.ops);
    native.setMode('auto');

    const direct = native.predictNets({ grid: nativeGrid, nets: scene.nets });
    if (direct) nativeHandled += 1;

    const accelerated = JSON.stringify(
      predictNets({ grid: nativeGrid, nets: scene.nets, maxNets: scene.maxNets }),
    );
    native.setMode('js');
    const reference = JSON.stringify(
      predictNets({ grid: jsGrid, nets: scene.nets, maxNets: scene.maxNets }),
    );
    const again = JSON.stringify(
      predictNets({ grid: jsGrid, nets: scene.nets, maxNets: scene.maxNets }),
    );
    native.setMode('auto');

    const parsed = JSON.parse(reference);
    if (parsed.perNet.length && parsed.perNet.every((net) => net.cause === 'TOO_MANY_NETS')) {
      tally.tooMany += 1;
    } else if (parsed.feasible) {
      tally.feasible += 1;
    } else {
      const causes = new Set(parsed.perNet.map((net) => net.cause));
      if (causes.has('NO_PATH')) tally.noPath += 1;
      if (causes.has('BLOCKED')) tally.blocked += 1;
      if (causes.has('SINGLE_PAD')) tally.singlePad += 1;
    }

    if (accelerated !== reference || reference !== again) {
      mismatches += 1;
      if (!firstMismatch) {
        firstMismatch = {
          seed: seed * 2654435761,
          accelerated,
          reference,
          deterministic: reference === again,
          scene,
        };
      }
    }
  }

  return { cases, mismatches, firstMismatch, nativeHandled, tally };
}

function randomBuildProject(seed) {
  const rand = lcg(seed * 40503 + 7);
  const outline = {
    x0: Math.floor(rand() * 20) - 10,
    y0: Math.floor(rand() * 20) - 10,
    x1: 300 + Math.floor(rand() * 1200),
    y1: 300 + Math.floor(rand() * 1200),
  };
  if (outline.x1 <= outline.x0) outline.x1 = outline.x0 + 500;
  if (outline.y1 <= outline.y0) outline.y1 = outline.y0 + 500;

  const spanX = outline.x1 - outline.x0;
  const spanY = outline.y1 - outline.y0;

  const tracks = [];
  const trackCount = Math.floor(rand() * 14);
  for (let i = 0; i < trackCount; i += 1) {
    tracks.push({
      netName: rand() < 0.5 ? `N${i}` : '',
      layer: rand() < 0.5 ? 1 : 2,
      x1: outline.x0 + rand() * spanX,
      y1: outline.y0 + rand() * spanY,
      x2: outline.x0 + rand() * spanX,
      y2: outline.y0 + rand() * spanY,
      width: rand() < 0.2 ? 0 : rand() * 20,
    });
  }
  if (trackCount > 0 && rand() < 0.3) {
    const x = outline.x0 + rand() * spanX;
    const y = outline.y0 + rand() * spanY;
    tracks.push({ netName: 'DEGEN', layer: 1, x1: x, y1: y, x2: x, y2: y, width: rand() * 6 });
  }

  const vias = [];
  const viaCount = Math.floor(rand() * 8);
  for (let i = 0; i < viaCount; i += 1) {
    vias.push({
      netName: 'GND',
      x: outline.x0 + rand() * spanX,
      y: outline.y0 + rand() * spanY,
    });
  }

  const components = [
    {
      designator: 'U1',
      pins: [
        { pinNumber: '1', x: outline.x0 + rand() * spanX, y: outline.y0 + rand() * spanY },
        { pinNumber: '2', x: outline.x0 + rand() * spanX, y: outline.y0 + rand() * spanY },
      ],
    },
  ];
  if (rand() < 0.5) {
    components[0].pins.push({ pinNumber: '3', x: outline.x1, y: outline.y1 });
    components[0].pins.push({ pinNumber: '4', x: outline.x0 - 30, y: outline.y0 - 30 });
  }

  return {
    components,
    tracks,
    vias,
    boardOutline: outline,
    step: STEPS[Math.floor(rand() * STEPS.length)],
  };
}

function compareObstacles(cases) {
  let mismatches = 0;
  let firstMismatch = null;

  for (let seed = 1; seed <= cases; seed += 1) {
    const project = randomBuildProject(seed);

    native.setMode('auto');
    const accelerated = buildObstaclesFromProject(project);
    native.setMode('js');
    const reference = buildObstaclesFromProject(project);
    native.setMode('auto');

    const same =
      accelerated.grid.NX === reference.grid.NX &&
      accelerated.grid.NY === reference.grid.NY &&
      accelerated.lockedCount === reference.lockedCount &&
      accelerated.netlessCount === reference.netlessCount &&
      Buffer.from(accelerated.grid.obstacles).equals(Buffer.from(reference.grid.obstacles));

    if (!same) {
      mismatches += 1;
      if (!firstMismatch) firstMismatch = { seed, project };
    }
  }

  return { cases, mismatches, firstMismatch };
}

function checkNonFinite() {
  const grid = new Grid({ minX: 0, minY: 0, maxX: 1000, maxY: 1000, step: 10 });
  const nets = [
    { name: 'NAN', pads: [{ x: Number.NaN, y: 100 }, { x: 900, y: 900 }] },
    { name: 'INF', pads: [{ x: 100, y: 100 }, { x: Number.POSITIVE_INFINITY, y: 900 }] },
    { name: 'MIX', pads: [{ x: -0, y: 0 }, { x: 1000, y: 1000 }] },
  ];

  native.setMode('auto');
  const accelerated = JSON.stringify(predictNets({ grid, nets, maxNets: 10 }));
  native.setMode('js');
  const reference = JSON.stringify(predictNets({ grid, nets, maxNets: 10 }));
  native.setMode('auto');

  return { mismatch: accelerated !== reference, accelerated, reference };
}

function main(argv) {
  const get = (flag, fallback) => {
    const index = argv.indexOf(flag);
    return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
  };
  const cases = Number(get('--cases', '300'));
  const verbose = argv.includes('--verbose');

  process.stdout.write('# native differential oracle  (Rust/WASM 引擎 vs JS 参考实现)\n');

  if (!native.available()) {
    process.stdout.write(`  ❌ 引擎不可用：${native.lastError()}\n`);
    process.exitCode = 3;
    return;
  }
  process.stdout.write(`  engine ABI v${native.ABI_VERSION}，已加载\n`);

  const predictReport = comparePredictions(cases);
  const buildReport = compareObstacles(cases);
  const nonFinite = checkNonFinite();

  const liveGrid = new Grid({ minX: 0, minY: 0, maxX: 400, maxY: 400, step: 10 });
  const liveBuild = native.buildObstacles(liveGrid, {
    tracks: [{ netName: 'G', layer: 0, x1: 20, y1: 200, x2: 380, y2: 200, width: 8 }],
    vias: [{ netName: 'G', x: 100, y: 300 }],
    components: [],
  });
  const livePredict = native.predictNets({
    grid: liveGrid,
    nets: [{ name: 'L', pads: [{ x: 50, y: 50 }, { x: 350, y: 350 }] }],
  });
  const engineLive = Boolean(liveBuild) && Boolean(livePredict);

  process.stdout.write(
    `  predictNets    : ${predictReport.cases} 场景，${predictReport.mismatches} 处不一致` +
      `（原生接管 ${predictReport.nativeHandled}；可行 ${predictReport.tally.feasible} /` +
      ` NO_PATH ${predictReport.tally.noPath} / BLOCKED ${predictReport.tally.blocked} /` +
      ` SINGLE_PAD ${predictReport.tally.singlePad} / TOO_MANY ${predictReport.tally.tooMany}）\n`,
  );
  process.stdout.write(
    `  buildObstacles : ${buildReport.cases} 场景，${buildReport.mismatches} 处不一致（逐格位图比对）\n`,
  );
  process.stdout.write(
    `  非有限坐标     : ${nonFinite.mismatch ? '不一致' : '一致'}（NaN / ±Infinity / -0）\n`,
  );
  process.stdout.write(
    `  引擎接管       : ${engineLive ? '活' : '❌ 失效'}（真 Grid 上 predict/build 都返回非 null）` +
      `${predictReport.nativeHandled === cases ? '' : '；但随机场景里有未接管样本'}\n`,
  );

  if (verbose) {
    process.stdout.write(`  nonFinite 输出: ${nonFinite.reference.slice(0, 300)}\n`);
  }

  const notDispatched = predictReport.nativeHandled === cases ? 0 : 1;
  const lowNoPath = predictReport.tally.noPath >= Math.ceil(cases / 20) ? 0 : 1;
  const failed =
    predictReport.mismatches +
    buildReport.mismatches +
    (nonFinite.mismatch ? 1 : 0) +
    (engineLive ? 0 : 1) +
    notDispatched +
    lowNoPath;
  if (failed > 0) {
    process.stdout.write('\n  ❌ 发现差异或证明失效，第一个不一致场景：\n');
    if (predictReport.mismatches || buildReport.mismatches) {
      const detail = predictReport.firstMismatch ||
        buildReport.firstMismatch || { nonFinite };
      process.stdout.write(`${JSON.stringify(detail, null, 2).slice(0, 6000)}\n`);
    }
    if (!engineLive) process.stdout.write('  · 引擎在真 Grid 上返回 null，等价性证明会空转\n');
    if (notDispatched) {
      process.stdout.write(
        `  · 随机场景里只有 ${predictReport.nativeHandled}/${cases} 个被引擎接管\n`,
      );
    }
    if (lowNoPath) {
      process.stdout.write(
        `  · NO_PATH 场景只有 ${predictReport.tally.noPath} 个（下限 ${Math.ceil(cases / 20)}），A* 耗尽分支覆盖不足\n`,
      );
    }
    process.exitCode = 2;
    return;
  }

  process.stdout.write(
    '\n  ✅ 两种实现逐字节一致（预测 JSON、障碍位图、非有限坐标），且引擎确实接管了全部样本\n',
  );
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${String((error && error.stack) || error)}\n`);
    process.exitCode = 1;
  }
}

module.exports = { compareObstacles, comparePredictions, checkNonFinite };
