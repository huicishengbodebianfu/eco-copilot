'use strict';

const test = require('node:test');
const assert = require('node:assert');

const native = require('../src/feasibility/native');
const { Grid } = require('../src/feasibility/grid');
const { predictNets, buildObstaclesFromProject } = require('../src/feasibility/predict');

function inMode(next, run) {
  const previous = native.setMode(next);
  try {
    return run();
  } finally {
    native.setMode(previous);
  }
}

function walledGrid() {
  const grid = new Grid({ minX: 0, minY: 0, maxX: 4010, maxY: 3010, step: 10 });
  grid.blockRect(1200, 0, 1200, 2200);
  grid.blockRect(1200, 2600, 1200, 3010);
  grid.blockSegment(200, 1500, 3000, 1500, 6);
  grid.blockCircle(2600, 2200, 40);
  return grid;
}

const NETS = [
  { name: 'SIG', pads: [{ x: 300, y: 400 }, { x: 3200, y: 2600 }, { x: 600, y: 2500 }] },
  { name: 'CLK', pads: [{ x: 3400, y: 300 }, { x: 200, y: 2800 }] },
  { name: 'LONE', pads: [{ x: 800, y: 800 }] },
  { name: 'ON_PAD', pads: [{ x: 900, y: 900 }, { x: 1200, y: 1500 }] },
];

test('1. 引擎在仓库中可用：engine.wasm 存在、ABI 版本匹配、导出齐全', () => {
  assert.strictEqual(
    inMode('auto', () => native.available()),
    true,
    `引擎不可用：${native.lastError()}（请运行 npm run build:wasm）`,
  );
  assert.strictEqual(inMode('auto', () => native.currentMode()), 'auto');
  assert.strictEqual(native.ABI_VERSION, 1);
  assert.strictEqual(native.lastError(), null);
});

test('2. 引擎真的接管了输入：真 Grid 上必须返回非 null（否则等价性证明会空转）', () => {
  const direct = inMode('auto', () => native.predictNets({ grid: walledGrid(), nets: NETS }));
  assert.notStrictEqual(direct, null, '真 Grid 上引擎返回了 null，说明它根本没接管');
  assert.strictEqual(direct.perNet.length, NETS.length);

  const project = {
    components: [{ designator: 'U1', pins: [{ pinNumber: '1', x: 250, y: 250 }] }],
    tracks: [{ netName: 'GND', layer: 0, x1: 100, y1: 200, x2: 900, y2: 200, width: 10 }],
    vias: [{ netName: 'GND', x: 500, y: 700 }],
    boardOutline: { x0: 0, y0: 0, x1: 1000, y1: 800 },
    step: 10,
  };
  const grid = new Grid({ minX: 0, minY: 0, maxX: 1000, maxY: 800, step: 10 });
  const built = inMode('auto', () => native.buildObstacles(grid, project));
  assert.ok(built instanceof Uint8Array, '引擎没有返回障碍位图');
  assert.strictEqual(built.length, grid.NX * grid.NY);
  assert.ok(built.some((value) => value === 1), '位图全 0，说明引擎没有真的标障碍');
});

test('2. 强制 js 模式时引擎不参与（回退开关本身可用）', () => {
  assert.strictEqual(inMode('js', () => native.available()), false);
  assert.strictEqual(inMode('wasm', () => native.available()), true);
  assert.strictEqual(inMode('nonsense', () => native.currentMode()), 'auto');
});

test('3. predictNets：引擎与 JS 参考实现在同一输入上 JSON 逐字节相同', () => {
  const accelerated = inMode('auto', () =>
    JSON.stringify(predictNets({ grid: walledGrid(), nets: NETS, maxNets: 10 })),
  );
  const reference = inMode('js', () =>
    JSON.stringify(predictNets({ grid: walledGrid(), nets: NETS, maxNets: 10 })),
  );

  assert.strictEqual(accelerated, reference);

  const parsed = JSON.parse(reference);
  assert.strictEqual(parsed.feasible, false);
  assert.deepStrictEqual(
    parsed.perNet.map((net) => net.cause || 'OK'),
    ['OK', 'OK', 'SINGLE_PAD', 'BLOCKED'],
  );
});

test('4. predictNets 走引擎时结果形状不变：失败网络不带 path、成功网络不带 blockedAt', () => {
  const result = inMode('auto', () => predictNets({ grid: walledGrid(), nets: NETS, maxNets: 10 }));

  for (const net of result.perNet) {
    if (net.ok) {
      assert.ok(Array.isArray(net.path) && net.path.length >= 2, `${net.name} 应带 path`);
      assert.ok(
        !Object.prototype.hasOwnProperty.call(net, 'blockedAt'),
        `${net.name} 不应带 blockedAt`,
      );
    } else {
      assert.ok(!Object.prototype.hasOwnProperty.call(net, 'path'), `${net.name} 不应带 path`);
    }
  }
  const sig = result.perNet.find((net) => net.name === 'SIG');
  assert.deepStrictEqual(sig.path[0], [300, 400]);
  const padPoints = new Set(['300,400', '3200,2600', '600,2500']);
  const last = sig.path[sig.path.length - 1];
  assert.ok(
    padPoints.has(`${last[0]},${last[1]}`),
    `path 末点必须是某个焊盘，实际 ${JSON.stringify(last)}`,
  );
  for (const point of sig.path) {
    padPoints.delete(`${point[0]},${point[1]}`);
  }
  assert.deepStrictEqual([...padPoints], [], '有焊盘没被接到折线上');
});

test('5. 确定性：同一输入连跑两次，引擎输出逐字节一致', () => {
  const first = inMode('auto', () =>
    JSON.stringify(predictNets({ grid: walledGrid(), nets: NETS, maxNets: 10 })),
  );
  const second = inMode('auto', () =>
    JSON.stringify(predictNets({ grid: walledGrid(), nets: NETS, maxNets: 10 })),
  );
  assert.strictEqual(first, second);
});

test('6. buildObstaclesFromProject：引擎与 JS 参考实现的障碍位图逐字节相同', () => {
  const project = {
    components: [
      {
        designator: 'U1',
        pins: [
          { pinNumber: '1', x: 250, y: 250 },
          { pinNumber: '2', x: 750, y: 250 },
        ],
      },
    ],
    tracks: [
      { netName: 'GND', layer: 0, x1: 100, y1: 200, x2: 900, y2: 200, width: 10 },
      { netName: '', layer: 1, x1: 100, y1: 400, x2: 300, y2: 400, width: 0 },
      { netName: 'VCC', layer: 1, x1: 600, y1: 600, x2: 600, y2: 600, width: 6 },
      { netName: 'OUT', layer: 0, x1: 5000, y1: 5000, x2: 6000, y2: 6000, width: 8 },
    ],
    vias: [{ netName: 'GND', x: 500, y: 700 }],
    boardOutline: { x0: 0, y0: 0, x1: 1000, y1: 800 },
    step: 10,
  };

  const accelerated = inMode('auto', () => buildObstaclesFromProject(project));
  const reference = inMode('js', () => buildObstaclesFromProject(project));

  assert.strictEqual(accelerated.grid.NX, reference.grid.NX);
  assert.strictEqual(accelerated.grid.NY, reference.grid.NY);
  assert.strictEqual(accelerated.lockedCount, reference.lockedCount);
  assert.strictEqual(accelerated.netlessCount, reference.netlessCount);
  assert.ok(
    Buffer.from(accelerated.grid.obstacles).equals(Buffer.from(reference.grid.obstacles)),
    '障碍位图不一致',
  );

  const marked = accelerated.grid.obstacles.reduce((sum, value) => sum + value, 0);
  assert.ok(marked > 100, `被挡格数太少（${marked}），用例失去鉴别力`);
  assert.ok(marked < accelerated.grid.obstacles.length, '不应该整板被挡');
});

test('7. 鸭子类型栅格不进引擎：spy grid 一被访问就抛，预测仍然不碰它', () => {
  let touched = 0;
  const spyGrid = {
    obstacles: null,
    NX: 0,
    NY: 0,
    toWorld() {
      touched += 1;
      throw new Error('不该访问栅格');
    },
    cellOf() {
      touched += 1;
      throw new Error('不该访问栅格');
    },
    isBlocked() {
      touched += 1;
      throw new Error('不该访问栅格');
    },
  };

  assert.strictEqual(native.predictNets({ grid: spyGrid, nets: NETS }), null);

  const result = predictNets({ grid: spyGrid, nets: NETS, maxNets: 1 });
  assert.strictEqual(result.feasible, false);
  assert.ok(result.perNet.every((net) => net.cause === 'TOO_MANY_NETS'));
  assert.strictEqual(touched, 0);
});

test('8. 非数字焊盘坐标回退到 JS：连 blockedAt 是字符串这种怪相都保持一致', () => {
  const grid = new Grid({ minX: 0, minY: 0, maxX: 1000, maxY: 1000, step: 10 });
  const odd = [{ name: 'STR', pads: [{ x: '100', y: 100 }, { x: 900, y: 900 }] }];

  const accelerated = inMode('auto', () => predictNets({ grid, nets: odd, maxNets: 10 }));
  const reference = inMode('js', () => predictNets({ grid, nets: odd, maxNets: 10 }));

  assert.strictEqual(JSON.stringify(accelerated), JSON.stringify(reference));
  assert.strictEqual(accelerated.perNet[0].cause, 'BLOCKED');
  assert.deepStrictEqual(accelerated.perNet[0].blockedAt, ['100', 100]);
});

test('9. 引擎直接调用时对超限栅格返回 null（不猜、不半途而废）', () => {
  const grid = new Grid({ minX: 0, minY: 0, maxX: 1000, maxY: 1000, step: 10 });
  const oversized = Object.create(grid);
  Object.defineProperty(oversized, 'NX', { value: 4000 });
  Object.defineProperty(oversized, 'NY', { value: 4000 });
  Object.defineProperty(oversized, 'obstacles', { value: new Uint8Array(0) });

  assert.strictEqual(native.predictNets({ grid: oversized, nets: NETS }), null);
});

test('10. 真实尺寸夹具（401×301 栅格、12 网络）在两种模式下结论一致', () => {
  const scene = require('../bench/scene');
  const grid = buildObstaclesFromProject(scene.buildProject({})).grid;
  const nets = scene.placeNets(grid, { netCount: 12, padsPerNet: 3 });
  assert.strictEqual(grid.NX, 401);
  assert.strictEqual(grid.NY, 301);

  const accelerated = inMode('auto', () => JSON.stringify(predictNets({ grid, nets })));
  const reference = inMode('js', () => JSON.stringify(predictNets({ grid, nets })));

  assert.strictEqual(accelerated, reference);

  let points = 0;
  for (const net of JSON.parse(reference).perNet) points += net.path ? net.path.length : 0;
  assert.ok(points > 400, `折线点太少（${points}），对拍没有覆盖到真正的搜索`);
});
