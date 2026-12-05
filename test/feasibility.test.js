'use strict';

/**
 * Task 2b：predictNets / buildObstaclesFromProject 的行为测试。
 *
 * 世界坐标统一为 mil，栅格由 Grid（src/feasibility/grid.js）提供。
 * 断言口径：
 * - cause 优先级 SINGLE_PAD > BLOCKED > NO_PATH，且 TOO_MANY_NETS 是全局早退；
 * - path 首末点必须是焊盘坐标本身；
 * - 同一输入两次调用的 JSON 输出必须逐字节一致。
 */

const test = require('node:test');
const assert = require('node:assert');

const { Grid } = require('../src/feasibility/grid');
const { predictNets, buildObstaclesFromProject } = require('../src/feasibility/predict');

function openGrid(overrides) {
  return new Grid(Object.assign({ minX: 0, minY: 0, maxX: 1000, maxY: 1000, step: 10 }, overrides));
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

// ---- 1. 空旷板可布通 ----

test('1. 空旷板上两焊盘可布通：feasible 为 true 且 path 以焊盘起止', () => {
  const grid = openGrid();
  const nets = [{ name: 'N1', pads: [{ x: 100, y: 100 }, { x: 900, y: 900 }] }];

  const { feasible, perNet } = predictNets({ grid, nets, maxNets: 10 });

  assert.strictEqual(feasible, true);
  assert.strictEqual(perNet.length, 1);

  const net = perNet[0];
  assert.strictEqual(net.name, 'N1');
  assert.strictEqual(net.ok, true);
  assert.ok(Array.isArray(net.path));
  assert.ok(net.path.length >= 2, `path 至少 2 个点，实际 ${net.path.length}`);
  assert.deepStrictEqual(net.path[0], [100, 100]);
  assert.deepStrictEqual(net.path[net.path.length - 1], [900, 900]);
  assert.strictEqual(net.cause, undefined);
  assert.strictEqual(net.blockedAt, undefined);
});

// ---- 2. 被墙隔断 -> NO_PATH ----

test('2. 被一道墙隔开：ok 为 false、cause 为 NO_PATH、blockedAt 落在墙体附近', () => {
  const grid = openGrid();
  grid.blockRect(500, 0, 500, 1000); // 竖直墙，从板底贯穿到板顶

  const nets = [{ name: 'CUT', pads: [{ x: 100, y: 500 }, { x: 600, y: 500 }] }];
  const { feasible, perNet } = predictNets({ grid, nets, maxNets: 10 });

  assert.strictEqual(feasible, false);
  const net = perNet[0];
  assert.strictEqual(net.ok, false);
  assert.strictEqual(net.cause, 'NO_PATH');
  assert.ok(!hasOwn(net, 'path'), '失败的网络不应带 path');
  assert.ok(Array.isArray(net.blockedAt));
  assert.strictEqual(net.blockedAt.length, 2);
  assert.ok(net.blockedAt.every(Number.isFinite));
  assert.ok(
    Math.abs(net.blockedAt[0] - 500) < 100,
    `blockedAt 应靠近 x=500 的墙，实际 ${JSON.stringify(net.blockedAt)}`,
  );
});

// ---- 3. 网络数超阈值 -> TOO_MANY_NETS 且不做搜索 ----

test('3. 网络数超阈值：全部 TOO_MANY_NETS、立即返回、完全不触碰栅格', () => {
  let gridCalls = 0;
  const spyGrid = {
    obstacles: null,
    NX: 0,
    NY: 0,
    toWorld() {
      gridCalls += 1;
      throw new Error('TOO_MANY_NETS 分支不应访问栅格');
    },
    cellOf() {
      gridCalls += 1;
      throw new Error('TOO_MANY_NETS 分支不应访问栅格');
    },
    isBlocked() {
      gridCalls += 1;
      throw new Error('TOO_MANY_NETS 分支不应访问栅格');
    },
  };

  // 焊盘坐标被 getter 包住：一旦实现去读焊盘坐标，就会立刻抛错。
  const forbiddingPad = {
    get x() {
      throw new Error('TOO_MANY_NETS 分支不应读取焊盘坐标');
    },
    get y() {
      throw new Error('TOO_MANY_NETS 分支不应读取焊盘坐标');
    },
  };

  const nets = [
    { name: 'A', pads: [forbiddingPad, forbiddingPad] },
    { name: 'B', pads: [{ x: 0, y: 0 }, { x: 900, y: 900 }] },
    { name: 'C', pads: [{ x: 0, y: 0 }, { x: 900, y: 0 }] },
  ];

  const res = predictNets({ grid: spyGrid, nets, maxNets: 2 });

  assert.strictEqual(res.feasible, false);
  assert.strictEqual(res.perNet.length, 3);
  for (const net of res.perNet) {
    assert.strictEqual(net.ok, false);
    assert.strictEqual(net.cause, 'TOO_MANY_NETS');
    assert.ok(!hasOwn(net, 'path'), 'TOO_MANY_NETS 不应产生 path');
    assert.ok(!hasOwn(net, 'blockedAt'), 'TOO_MANY_NETS 不应产生 blockedAt');
  }
  assert.strictEqual(gridCalls, 0, 'TOO_MANY_NETS 分支不得调用任何栅格方法');

  // 边界：nets.length === maxNets 时并未超阈值，必须真的去布线。
  const twoNets = openGrid();
  const equal = predictNets({
    grid: twoNets,
    nets: [
      { name: 'E1', pads: [{ x: 100, y: 100 }, { x: 200, y: 200 }] },
      { name: 'E2', pads: [{ x: 300, y: 100 }, { x: 400, y: 200 }] },
    ],
    maxNets: 2,
  });
  assert.strictEqual(equal.feasible, true);

  // 空网络列表：没有任何 net 要报错。
  const empty = predictNets({ grid: openGrid(), nets: [], maxNets: 0 });
  assert.strictEqual(empty.feasible, true);
  assert.deepStrictEqual(empty.perNet, []);
});

// ---- 4. 单焊盘 -> SINGLE_PAD（并高于 BLOCKED）----

test('4. 单焊盘网络：cause 为 SINGLE_PAD，且优先于 BLOCKED', () => {
  const lone = predictNets({
    grid: openGrid(),
    nets: [{ name: 'P1', pads: [{ x: 100, y: 100 }] }],
    maxNets: 10,
  });
  assert.strictEqual(lone.feasible, false);
  assert.strictEqual(lone.perNet[0].ok, false);
  assert.strictEqual(lone.perNet[0].cause, 'SINGLE_PAD');
  assert.ok(!hasOwn(lone.perNet[0], 'path'));
  assert.ok(!hasOwn(lone.perNet[0], 'blockedAt'));

  // 零焊盘同样算 SINGLE_PAD。
  const none = predictNets({
    grid: openGrid(),
    nets: [{ name: 'P0', pads: [] }],
    maxNets: 10,
  });
  assert.strictEqual(none.perNet[0].cause, 'SINGLE_PAD');

  // 两个条件同时成立：焊盘数 < 2 且该焊盘落在障碍上 -> 必须报 SINGLE_PAD。
  const blockedGrid = openGrid();
  blockedGrid.blockCircle(100, 100, 30);
  assert.strictEqual(blockedGrid.isBlocked(100, 100), true);

  const both = predictNets({
    grid: blockedGrid,
    nets: [{ name: 'P2', pads: [{ x: 100, y: 100 }] }],
    maxNets: 10,
  });
  assert.strictEqual(both.perNet[0].cause, 'SINGLE_PAD', 'SINGLE_PAD 必须优先于 BLOCKED');
  assert.ok(!hasOwn(both.perNet[0], 'blockedAt'));
});

// ---- 5. 无网络归属的铜段按障碍处理 ----

test('5. 无网络归属的铜段（blockSegment）按障碍处理，目标网络布不通', () => {
  const grid = openGrid();
  // 横向铜：y=500 贯穿全板，halfWidth 10；两端 y=200/800 的焊盘被隔开。
  grid.blockSegment(0, 500, 1000, 500, 10);
  assert.strictEqual(grid.isBlocked(100, 200), false);
  assert.strictEqual(grid.isBlocked(100, 800), false);
  assert.strictEqual(grid.isBlocked(100, 500), true);

  const { feasible, perNet } = predictNets({
    grid,
    nets: [{ name: 'UNDER_COPPER', pads: [{ x: 100, y: 200 }, { x: 900, y: 800 }] }],
    maxNets: 10,
  });

  assert.strictEqual(feasible, false);
  assert.strictEqual(perNet[0].ok, false);
  assert.strictEqual(perNet[0].cause, 'NO_PATH');
});

// ---- 6. BLOCKED 优先于 NO_PATH ----

test('6. 焊盘本身落在障碍上：cause 为 BLOCKED 而不是 NO_PATH，blockedAt 为该焊盘坐标', () => {
  const grid = openGrid();
  grid.blockRect(500, 0, 500, 1000); // 中间还有墙：若真去搜索会得到 NO_PATH
  grid.blockCircle(900, 500, 30); // 目标焊盘自身被挡

  assert.strictEqual(grid.isBlocked(100, 500), false);
  assert.strictEqual(grid.isBlocked(900, 500), true);

  const { feasible, perNet } = predictNets({
    grid,
    nets: [{ name: 'PAD_ON_COPPER', pads: [{ x: 100, y: 500 }, { x: 900, y: 500 }] }],
    maxNets: 10,
  });

  assert.strictEqual(feasible, false);
  const net = perNet[0];
  assert.strictEqual(net.ok, false);
  assert.strictEqual(net.cause, 'BLOCKED', 'BLOCKED 必须优先于 NO_PATH');
  assert.deepStrictEqual(net.blockedAt, [900, 500]);
  assert.ok(!hasOwn(net, 'path'));
});

// ---- 7. buildObstaclesFromProject 的计数与障碍 ----

test('7. buildObstaclesFromProject：空 netName 计入 netlessCount、有网段计入 lockedCount，两类都挡', () => {
  const tracks = [
    { netName: '', layer: 0, x1: 100, y1: 200, x2: 300, y2: 200, width: 10 },
    { netName: '', layer: 1, x1: 100, y1: 400, x2: 300, y2: 400, width: 10 },
    { netName: 'GND', layer: 0, x1: 100, y1: 600, x2: 300, y2: 600, width: 10 },
    { netName: 'VCC', layer: 1, x1: 600, y1: 600, x2: 800, y2: 600, width: 10 },
  ];

  const { grid, lockedCount, netlessCount } = buildObstaclesFromProject({
    components: [],
    tracks,
    vias: [],
    boardOutline: { x0: 0, y0: 0, x1: 1000, y1: 1000 },
    step: 10,
  });

  assert.ok(grid instanceof Grid);
  assert.strictEqual(netlessCount, 2);
  assert.strictEqual(lockedCount, 2);

  for (const track of tracks) {
    const mx = (track.x1 + track.x2) / 2;
    const my = (track.y1 + track.y2) / 2;
    assert.strictEqual(
      grid.isBlocked(mx, my),
      true,
      `track(${track.netName || '无网'}) 中点应被当作障碍`,
    );
  }
  // 没有被铜覆盖的空位仍然可通行。
  assert.strictEqual(grid.isBlocked(500, 900), false);
});

// ---- 8. 板框 / step 决定栅格范围，pin 与 via 被挡 ----

test('8. buildObstaclesFromProject：栅格覆盖板框，component pin 与 via 位置被挡', () => {
  const components = [
    { designator: 'U1', pins: [{ pinNumber: '1', x: 250, y: 250 }, { pinNumber: '2', x: 750, y: 250 }] },
  ];

  const { grid } = buildObstaclesFromProject({
    components,
    tracks: [],
    vias: [{ netName: 'GND', x: 500, y: 700 }],
    boardOutline: { x0: 0, y0: 0, x1: 1000, y1: 800 },
    step: 10,
  });

  assert.strictEqual(grid.NX, 100);
  assert.strictEqual(grid.NY, 80);
  assert.strictEqual(grid.minX, 0);
  assert.strictEqual(grid.minY, 0);
  assert.strictEqual(grid.maxX, 1000);
  assert.strictEqual(grid.maxY, 800);
  assert.strictEqual(grid.step, 10);

  for (const pin of components[0].pins) {
    assert.strictEqual(grid.isBlocked(pin.x, pin.y), true, `pin ${pin.pinNumber} 应被挡`);
  }
  assert.strictEqual(grid.isBlocked(500, 700), true, 'via 位置应被挡');
  assert.strictEqual(grid.isBlocked(600, 500), false, '空位不应被挡');
  // 板框之外一律不可布。
  assert.strictEqual(grid.isBlocked(1001, 500), true);

  // step 缺省值必须是一个明确的固定值（10 mil = 0.254 mm），不能依赖运行时环境。
  const withDefaultStep = buildObstaclesFromProject({
    components: [],
    tracks: [],
    vias: [],
    boardOutline: { x0: 0, y0: 0, x1: 10, y1: 10 },
  });
  assert.strictEqual(withDefaultStep.grid.step, 10);
});

// ---- 9. 确定性 ----

test('9. 确定性：同一输入连跑两次，perNet 的 JSON 逐字节一致', () => {
  function makeScene() {
    const grid = openGrid();
    // 带缺口的墙 + 一处铜，制造大量等价最短路径，考验优先队列的并列次序。
    grid.blockRect(500, 0, 500, 300);
    grid.blockRect(500, 700, 500, 1000);
    grid.blockCircle(700, 500, 40);
    return grid;
  }

  const nets = [
    { name: 'SIG', pads: [{ x: 100, y: 500 }, { x: 900, y: 500 }] },
    { name: 'CLK', pads: [{ x: 120, y: 120 }, { x: 420, y: 620 }] },
  ];

  const runA = predictNets({ grid: makeScene(), nets, maxNets: 10 });
  const runB = predictNets({ grid: makeScene(), nets, maxNets: 10 });

  assert.strictEqual(JSON.stringify(runA.perNet), JSON.stringify(runB.perNet));
  assert.strictEqual(JSON.stringify(runA), JSON.stringify(runB));
  assert.deepStrictEqual(runA.perNet, runB.perNet);
});

// ---- 10. 非有限坐标必须抛错并指明字段 ----

test('10. buildObstaclesFromProject：非有限坐标抛错且错误信息点名字段', () => {
  const outline = { x0: 0, y0: 0, x1: 1000, y1: 1000 };
  const base = { components: [], tracks: [], vias: [], boardOutline: outline, step: 10 };

  assert.throws(
    () =>
      buildObstaclesFromProject(
        Object.assign({}, base, {
          tracks: [{ netName: 'X', layer: 0, x1: NaN, y1: 0, x2: 10, y2: 0, width: 5 }],
        }),
      ),
    /tracks\[0\]\.x1/,
  );

  assert.throws(
    () =>
      buildObstaclesFromProject(
        Object.assign({}, base, {
          vias: [{ netName: 'GND', x: 10, y: Infinity }],
        }),
      ),
    /vias\[0\]\.y/,
  );

  assert.throws(
    () =>
      buildObstaclesFromProject(
        Object.assign({}, base, {
          components: [{ designator: 'U1', pins: [{ pinNumber: '1', x: 10, y: undefined }] }],
        }),
      ),
    /components\[0\]\.pins\[0\]\.y/,
  );

  assert.throws(
    () =>
      buildObstaclesFromProject(
        Object.assign({}, base, { boardOutline: { x0: undefined, y0: 0, x1: 1000, y1: 1000 } }),
      ),
    /boardOutline\.x0/,
  );

  assert.throws(
    () => buildObstaclesFromProject(Object.assign({}, base, { step: NaN })),
    /step/,
  );

  // 反例：坐标全部有限时不抛，且栅格内容干净（无 NaN 造成的"全挡"）。
  assert.doesNotThrow(() =>
    buildObstaclesFromProject({
      components: [{ designator: 'U2', pins: [{ pinNumber: '1', x: 100, y: 100 }] }],
      tracks: [{ netName: 'GND', layer: 0, x1: 10, y1: 10, x2: 20, y2: 10, width: 6 }],
      vias: [{ netName: 'GND', x: 400, y: 400 }],
      boardOutline: outline,
      step: 10,
    }),
  );
});

// ---- 11. 真实尺寸板框 + 缺省 step：栅格必须落在可用量级 ----

test('11. 100 mm 见方板框不传 step：默认栅格在 15 万格量级（锁住 mil 口径）', () => {
  const { grid } = buildObstaclesFromProject({
    components: [],
    tracks: [],
    vias: [],
    // 100 mm = 3937.0079 mil
    boardOutline: { x0: 0, y0: 0, x1: 3937.0079, y1: 3937.0079 },
  });

  assert.strictEqual(grid.step, 10, '缺省 step 必须是 10 mil（= 0.254 mm）');
  assert.strictEqual(grid.NX, Math.ceil(3937.0079 / 10));
  assert.strictEqual(grid.NY, Math.ceil(3937.0079 / 10));

  const cellCount = grid.NX * grid.NY;
  assert.ok(cellCount < 500_000, `默认栅格应在 15 万格量级，实际 ${cellCount} 格`);
  assert.ok(cellCount > 100_000, `默认栅格不应粗到失真，实际 ${cellCount} 格`);
});

// ---- 12. 格数上限护栏 ----

test('12. 荒唐的 step：超过格数上限时抛错，错误信息说明格数与建议', () => {
  assert.throws(
    () =>
      buildObstaclesFromProject({
        components: [],
        tracks: [],
        vias: [],
        // 同一块 100 mm 见方板，step=0.001 会要求约 1.55e13 个格。
        boardOutline: { x0: 0, y0: 0, x1: 3937.0079, y1: 3937.0079 },
        step: 0.001,
      }),
    (err) => {
      assert.match(err.message, /step/);
      assert.match(err.message, /0\.001/);
      assert.match(err.message, /超过上限/);
      assert.match(err.message, /4000000/);
      assert.match(err.message, /建议|请传入更大的 step/);
      return true;
    },
  );
});

// ---- 13. 多焊盘网络的 path 必须是连续折线 ----

test('13. ≥3 焊盘网络：path 为连续折线，沿线每一点（含两端）都必须可通行', () => {
  const grid = openGrid();
  // 竖墙 x=300，y∈[0,800]，底部留缺口 → 左右两侧只能绕远路连通。
  grid.blockRect(300, 0, 300, 800);

  // 起点在右侧、第二个焊盘在左侧、第三个焊盘又在右侧：
  // 若下一段从"任意已连通焊盘"出发（而不是从当前路径末点出发），
  // 就会产生 T(100,150) → A(500,100) 的直线跳线，直接穿过 x=300 的墙。
  const pads = [
    { x: 500, y: 100 },
    { x: 100, y: 150 },
    { x: 900, y: 300 },
  ];
  const { perNet } = predictNets({ grid, nets: [{ name: 'TRI', pads }], maxNets: 10 });
  const net = perNet[0];

  assert.strictEqual(net.ok, true);
  assert.deepStrictEqual(net.path[0], [500, 100], '首点必须是起点焊盘');
  assert.deepStrictEqual(net.path[net.path.length - 1], [900, 300], '末点必须是终点焊盘');
  assert.ok(net.path.length >= 2);

  // 逐段线性采样（1 mil 粒度，含两端）：任何一点被挡都说明折线不可渲染。
  for (let i = 1; i < net.path.length; i += 1) {
    const [ax, ay] = net.path[i - 1];
    const [bx, by] = net.path[i];
    const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay)));
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      const x = ax + (bx - ax) * t;
      const y = ay + (by - ay) * t;
      assert.strictEqual(
        grid.isBlocked(x, y),
        false,
        `path 第 ${i} 段 (${x.toFixed(1)}, ${y.toFixed(1)}) 落在障碍上，折线不可渲染`,
      );
    }
  }
});

// ---- 14. isBlocked 与"直读障碍数组"的判别用例 ----

test('14. 末列格心越过 maxX：只能靠 isBlocked 判板外，直读 obstacles 会漏挡', () => {
  const grid = new Grid({ minX: 0, minY: 0, maxX: 1004, maxY: 1004, step: 10 });

  assert.strictEqual(grid.NX, 101);
  assert.deepStrictEqual(grid.toWorld(100, 50), [1005, 505]);
  assert.strictEqual(grid.isBlocked(1005, 505), true, '末列格心已在板外');
  // 关键：该格在障碍数组里仍是 0 —— 直读数组会把它当成自由走廊。
  assert.strictEqual(grid.obstacles[50 * 101 + 100], 0);

  // 只留末列（数组层面）：直读数组实现会沿末列找到通路，isBlocked 实现必须 NO_PATH。
  grid.blockRect(0, 0, 999, 1004);
  const walled = predictNets({
    grid,
    nets: [{ name: 'EDGE', pads: [{ x: 1002, y: 100 }, { x: 1002, y: 900 }] }],
    maxNets: 10,
  });
  assert.strictEqual(walled.perNet[0].ok, false);
  assert.strictEqual(walled.perNet[0].cause, 'NO_PATH');

  // 同尺寸空板、同样贴边的焊盘：必须能布通。
  // 这条锁住起/终格放行：末列格心在板外，若不放行会误报 NO_PATH。
  const open = new Grid({ minX: 0, minY: 0, maxX: 1004, maxY: 1004, step: 10 });
  const edgeOk = predictNets({
    grid: open,
    nets: [{ name: 'EDGE2', pads: [{ x: 1002, y: 100 }, { x: 1002, y: 900 }] }],
    maxNets: 10,
  });
  assert.strictEqual(edgeOk.perNet[0].ok, true);
});
