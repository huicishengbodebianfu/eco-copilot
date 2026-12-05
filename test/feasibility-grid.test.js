'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { Grid } = require('../src/feasibility/grid');

// 统一的测试栅格：100 mil × 100 mil，步长 10 mil。
function makeGrid() {
  return new Grid({ minX: 0, minY: 0, maxX: 100, maxY: 100, step: 10 });
}

function countMarked(grid) {
  let marked = 0;
  for (const v of grid.obstacles) {
    if (v === 1) marked += 1;
  }
  return marked;
}

// ---- 测试侧独立几何工具（不复用被测实现，用于逐格核对"格矩形到线段距离"）----

function pointSegmentDist2(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = 0;
  if (len2 > 0) {
    t = ((px - ax) * dx + (py - ay) * dy) / len2;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
  }
  const qx = px - (ax + dx * t);
  const qy = py - (ay + dy * t);
  return qx * qx + qy * qy;
}

function pointRectDist2(px, py, left, top, right, bottom) {
  const nx = px < left ? left : px > right ? right : px;
  const ny = py < top ? top : py > bottom ? bottom : py;
  const qx = nx - px;
  const qy = ny - py;
  return qx * qx + qy * qy;
}

function segmentHitsRect(ax, ay, bx, by, left, top, right, bottom) {
  const dx = bx - ax;
  const dy = by - ay;
  let t0 = 0;
  let t1 = 1;
  if (dx === 0) {
    if (ax < left || ax > right) return false;
  } else {
    let a = (left - ax) / dx;
    let b = (right - ax) / dx;
    if (a > b) { const s = a; a = b; b = s; }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return false;
  }
  if (dy === 0) {
    if (ay < top || ay > bottom) return false;
  } else {
    let a = (top - ay) / dy;
    let b = (bottom - ay) / dy;
    if (a > b) { const s = a; a = b; b = s; }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return false;
  }
  return true;
}

// 线段到轴对齐矩形的距离平方：相交/包含为 0，否则 min(4 角点到线段, 两端点到矩形)。
function segmentRectDist2(ax, ay, bx, by, left, top, right, bottom) {
  if (segmentHitsRect(ax, ay, bx, by, left, top, right, bottom)) return 0;
  let best = pointSegmentDist2(left, top, ax, ay, bx, by);
  for (const [px, py] of [[right, top], [left, bottom], [right, bottom]]) {
    const d = pointSegmentDist2(px, py, ax, ay, bx, by);
    if (d < best) best = d;
  }
  const dA = pointRectDist2(ax, ay, left, top, right, bottom);
  if (dA < best) best = dA;
  const dB = pointRectDist2(bx, by, left, top, right, bottom);
  if (dB < best) best = dB;
  return best;
}

test('1. 单位：坐标与步长都是 mil，格宽等于 step', () => {
  const grid = new Grid({ minX: 0, minY: 0, maxX: 1000, maxY: 1000, step: 100 });

  // 100 mil 的格宽：250 mil 落在第 2 格（[200,300)），1000 mil 落在最后一格。
  assert.deepStrictEqual(grid.cellOf(250, 250), [2, 2]);
  assert.deepStrictEqual(grid.cellOf(0, 0), [0, 0]);
  assert.deepStrictEqual(grid.cellOf(999.9, 999.9), [9, 9]);

  // toWorld 返回格中心，单位仍是 mil。
  assert.deepStrictEqual(grid.toWorld(0, 0), [50, 50]);
  assert.deepStrictEqual(grid.toWorld(3, 4), [350, 450]);
  assert.strictEqual(grid.step, 100);
});

test('2. 闭区间：blockRect 边界命中，按 step 取整覆盖所有相交格', () => {
  const grid = makeGrid();
  grid.blockRect(20, 20, 80, 80);

  // 左右边界上的点都被挡（闭区间）。
  assert.strictEqual(grid.isBlocked(20, 20), true);
  assert.strictEqual(grid.isBlocked(80, 80), true);
  assert.strictEqual(grid.isBlocked(20, 80), true);
  assert.strictEqual(grid.isBlocked(80, 20), true);

  // 区间内部被挡。
  assert.strictEqual(grid.isBlocked(50, 50), true);

  // 区间外侧的格未被挡。
  assert.strictEqual(grid.isBlocked(19, 19), false);
  assert.strictEqual(grid.isBlocked(95, 95), false);
  assert.strictEqual(grid.isBlocked(5, 50), false);
});

test('3. 零宽矩形必须照样挡格：整列被挡、相邻列整列不挡', () => {
  const grid = makeGrid();
  grid.blockRect(50, 0, 50, 100);

  // 逐行遍历**整列**，而不是抽查 0/50/100 三行：
  // 否则"只标记了落点所在的几行"这种退化实现同样能通过。
  for (let cy = 0; cy < grid.NY; cy += 1) {
    const [, wy] = grid.toWorld(0, cy);
    assert.strictEqual(grid.isBlocked(50, wy), true, `y=${wy} 应被挡（闭区间整列）`);
    assert.strictEqual(grid.isBlocked(55, wy), true, `y=${wy} 同一格 [50,60) 应被挡`);
    assert.strictEqual(grid.isBlocked(40, wy), false, `y=${wy} 左邻列不应被挡`);
    assert.strictEqual(grid.isBlocked(49.9, wy), false, `y=${wy} 左邻列边界不应被挡`);
    assert.strictEqual(grid.isBlocked(60, wy), false, `y=${wy} 右邻列不应被挡`);
  }
});

test('4. 零高矩形必须照样挡格，且只挡那一行', () => {
  const grid = makeGrid();
  grid.blockRect(0, 30, 100, 30);

  assert.strictEqual(grid.isBlocked(0, 30), true);
  assert.strictEqual(grid.isBlocked(50, 30), true);

  assert.strictEqual(grid.isBlocked(50, 20), false);
  assert.strictEqual(grid.isBlocked(50, 40), false);
});

test('5. blockSegment：线段附近被挡，远离处未被挡', () => {
  const grid = makeGrid();
  grid.blockSegment(0, 50, 100, 50, 5);

  // 线段上及紧邻处被挡。
  assert.strictEqual(grid.isBlocked(50, 50), true);
  assert.strictEqual(grid.isBlocked(0, 50), true);
  assert.strictEqual(grid.isBlocked(100, 50), true);
  assert.strictEqual(grid.isBlocked(50, 45), true);

  // 远离线段处（竖直距离远超 halfWidth + step）未被挡。
  assert.strictEqual(grid.isBlocked(50, 95), false);
  assert.strictEqual(grid.isBlocked(50, 5), false);
  assert.strictEqual(grid.isBlocked(50, 85), false);

  // 整条线段上任意采样点都必须被挡（capsule 逐格扫描不得漏格）。
  for (let i = 0; i <= 200; i += 1) {
    const t = i / 200;
    assert.strictEqual(grid.isBlocked(100 * t, 50), true, `线段上 x=${100 * t} 漏格`);
  }

  // 斜线同样不得漏格，且 halfWidth=0 时靠 step 膨胀仍然成立。
  const diag = makeGrid();
  diag.blockSegment(0, 0, 100, 100, 0);
  for (let i = 0; i <= 200; i += 1) {
    const t = i / 200;
    const v = 100 * t;
    assert.strictEqual(diag.isBlocked(v, v), true, `斜线上 (${v}, ${v}) 漏格`);
  }
});

test('6. blockCircle：圆内被挡，圆外未被挡', () => {
  const grid = makeGrid();
  grid.blockCircle(50, 50, 12);

  assert.strictEqual(grid.isBlocked(50, 50), true);
  assert.strictEqual(grid.isBlocked(45, 45), true);
  assert.strictEqual(grid.isBlocked(55, 55), true);

  assert.strictEqual(grid.isBlocked(15, 15), false);
  assert.strictEqual(grid.isBlocked(95, 95), false);
});

test('7. 越界语义：isBlocked 超出 [minX,maxX]×[minY,maxY] 返回 true', () => {
  const grid = makeGrid();

  // 板外，即便没有任何障碍也视为不可布。
  assert.strictEqual(grid.isBlocked(-0.001, 50), true);
  assert.strictEqual(grid.isBlocked(100.001, 50), true);
  assert.strictEqual(grid.isBlocked(50, -0.001), true);
  assert.strictEqual(grid.isBlocked(50, 100.001), true);
  assert.strictEqual(grid.isBlocked(-10, -10), true);

  // 板内且无障碍。
  assert.strictEqual(grid.isBlocked(0, 0), false);
  assert.strictEqual(grid.isBlocked(100, 100), false);
  assert.strictEqual(grid.isBlocked(50, 50), false);
});

test('8. cellOf / toWorld 互逆：往返落回原格内（±step/2）', () => {
  const grid = new Grid({ minX: -50, minY: -50, maxX: 50, maxY: 50, step: 10 });
  const half = grid.step / 2;
  const points = [-50, -45.5, -30.2, -0.1, 0, 3.7, 25, 49.9, 50];

  for (const x of points) {
    for (const y of points) {
      const [cx, cy] = grid.cellOf(x, y);
      const [wx, wy] = grid.toWorld(cx, cy);
      assert.ok(Math.abs(wx - x) <= half, `x=${x} 往返偏差 ${Math.abs(wx - x)} > step/2`);
      assert.ok(Math.abs(wy - y) <= half, `y=${y} 往返偏差 ${Math.abs(wy - y)} > step/2`);
      // 往返后的格必须仍是原来的格。
      assert.deepStrictEqual(grid.cellOf(wx, wy), [cx, cy]);
    }
  }
});

test('9. 确定性：同一操作重复执行两次，结果逐格全等', () => {
  const build = () => {
    const grid = makeGrid();
    grid.blockRect(10, 10, 40, 40);
    grid.blockSegment(0, 80, 100, 60, 3);
    grid.blockCircle(70, 30, 8);
    return grid;
  };

  const a = build();
  const b = build();
  assert.deepStrictEqual(Array.from(a.obstacles), Array.from(b.obstacles));

  // 同一实例上重复执行同样的操作，结果不变（幂等）。
  const before = Array.from(a.obstacles);
  a.blockRect(10, 10, 40, 40);
  a.blockSegment(0, 80, 100, 60, 3);
  a.blockCircle(70, 30, 8);
  assert.deepStrictEqual(Array.from(a.obstacles), before);
});

test('10. 障碍存储在 Uint8Array 中，索引为 cy*NX+cx', () => {
  const grid = makeGrid();
  assert.ok(grid.obstacles instanceof Uint8Array);
  assert.strictEqual(grid.obstacles.length, grid.NX * grid.NY);

  const [cx, cy] = grid.cellOf(35, 25);
  grid.blockCircle(35, 25, 1);
  assert.strictEqual(grid.obstacles[cy * grid.NX + cx], 1);
  assert.strictEqual(grid.obstacles[0 * grid.NX + 9], 0);

  // 所有取值只可能是 0 或 1。
  for (const v of grid.obstacles) {
    assert.ok(v === 0 || v === 1);
  }
});

test('11. 落在 maxX/maxY 上的点状标记必须保留（闭区间上界归入末格）', () => {
  // 板框上界点：cellOf 认定它属于第 9 格，标记侧也必须认。
  const rectPoint = makeGrid();
  rectPoint.blockRect(100, 100, 100, 100);
  assert.strictEqual(rectPoint.isBlocked(100, 100), true);
  assert.strictEqual(countMarked(rectPoint), 1);
  assert.deepStrictEqual(rectPoint.cellOf(100, 100), [9, 9]);
  assert.strictEqual(rectPoint.obstacles[9 * rectPoint.NX + 9], 1);

  // 右边界单点：x=maxX，y 居中。
  const edgePoint = makeGrid();
  edgePoint.blockRect(100, 50, 100, 50);
  assert.strictEqual(edgePoint.isBlocked(100, 50), true);
  assert.strictEqual(countMarked(edgePoint), 1);

  // 圆半径 0 落在板框右上角：也必须挡住所在格。
  const circlePoint = makeGrid();
  circlePoint.blockCircle(100, 100, 0);
  assert.strictEqual(circlePoint.isBlocked(100, 100), true);
  assert.strictEqual(countMarked(circlePoint), 1);

  // 下界 (minX,minY) 与上界行为对称。
  const originPoint = makeGrid();
  originPoint.blockRect(0, 0, 0, 0);
  assert.strictEqual(originPoint.isBlocked(0, 0), true);
  assert.strictEqual(countMarked(originPoint), 1);
});

test('12. 完全在板框之外的图形一格都不挡，贴边相交的仍要挡', () => {
  const outside = makeGrid();
  outside.blockRect(120, 20, 200, 80);
  outside.blockRect(-200, -200, -120, -120);
  outside.blockCircle(500, 500, 10);
  outside.blockSegment(200, 0, 300, 100, 2);
  assert.strictEqual(countMarked(outside), 0);

  // 贴着板框、只有部分在板内的图形照常挡到边缘末格。
  const touchRight = makeGrid();
  touchRight.blockRect(100, 20, 140, 80);
  assert.strictEqual(touchRight.isBlocked(100, 50), true);
  assert.strictEqual(touchRight.isBlocked(85, 50), false); // 倒数第二列不涉及
  assert.strictEqual(countMarked(touchRight), 7); // 仅第 9 列（[90,100)）的第 2..8 行
});

test('13. 判定口径 = 格矩形到线段距离：45° 斜线全板逐格核对', () => {
  const grid = makeGrid();
  grid.blockSegment(0, 0, 100, 100, 0); // halfWidth 0 → 膨胀半径 = step = 10
  const radius = grid.step;
  const r2 = radius * radius;
  let shouldBlock = 0;
  let shouldClear = 0;

  // 不只采样线段上的点：对全板每一格，用测试侧独立的几何工具算出
  // "格矩形到线段的最近距离"，凡距离 < radius 的格都必须被挡。
  for (let cy = 0; cy < grid.NY; cy += 1) {
    const top = grid.minY + cy * grid.step;
    const bottom = top + grid.step;
    for (let cx = 0; cx < grid.NX; cx += 1) {
      const left = grid.minX + cx * grid.step;
      const right = left + grid.step;
      const d2 = segmentRectDist2(0, 0, 100, 100, left, top, right, bottom);
      const [wx, wy] = grid.toWorld(cx, cy);
      const blocked = grid.isBlocked(wx, wy);

      if (d2 < r2 - 1e-9) {
        shouldBlock += 1;
        assert.strictEqual(
          blocked,
          true,
          `格(${cx},${cy}) 距线段 ${Math.sqrt(d2).toFixed(3)} < ${radius}，必须被挡`,
        );
      } else if (d2 > r2 + 1e-9) {
        shouldClear += 1;
        assert.strictEqual(
          blocked,
          false,
          `格(${cx},${cy}) 距线段 ${Math.sqrt(d2).toFixed(3)} > ${radius}，不应被挡`,
        );
      }
    }
  }

  // 反向自检：本用例必须同时存在大量"该挡"和"该空"的格，
  // 否则只测线段所在格就退化成"只采样线段上的点"。
  assert.ok(shouldBlock >= 30, `该被挡的格太少（${shouldBlock}），用例失去鉴别力`);
  assert.ok(shouldClear >= 20, `该空的格太少（${shouldClear}），用例失去鉴别力`);
});

test('14. 端点半圆方向：端点外侧但距离 < radius 的格必须被挡', () => {
  const grid = makeGrid();
  grid.blockSegment(55, 45, 55, 55, 0); // 半径 = step = 10

  // 上端点 (55,55) 正上方一格：格 [50,60]×[60,70] 的最近点 (55,60) 距端点 5 < 10。
  assert.strictEqual(grid.isBlocked(55, 65), true);
  // 斜上方一格：格 [40,50]×[60,70] 的最近点 (50,60) 距端点 sqrt(50)=7.07 < 10。
  assert.strictEqual(grid.isBlocked(45, 65), true);
  // 右侧对称（同时覆盖线段自身格）。
  assert.strictEqual(grid.isBlocked(65, 65), true);
  // 再远一格超出半径。
  assert.strictEqual(grid.isBlocked(55, 75), false);
  assert.strictEqual(grid.isBlocked(35, 65), false);
  // 下端点 (55,45) 下方同理。
  assert.strictEqual(grid.isBlocked(55, 35), true);
  assert.strictEqual(grid.isBlocked(55, 25), false);
});

test('15. halfWidth=0 时膨胀半径完全来自 step', () => {
  const grid = makeGrid();
  grid.blockSegment(30, 55, 70, 55, 0); // 半径 = 10

  // 竖直距离 5 的行被挡，竖直距离 15 的行不挡。
  assert.strictEqual(grid.isBlocked(50, 45), true);
  assert.strictEqual(grid.isBlocked(50, 65), true);
  assert.strictEqual(grid.isBlocked(50, 35), false);
  assert.strictEqual(grid.isBlocked(50, 75), false);

  // 右端点外斜向：格 [70,80]×[40,50] 最近点 (70,50) 距端点 (70,55) 为 5 < 10。
  assert.strictEqual(grid.isBlocked(75, 45), true);
  // 再右一格：格 [80,90]×[40,50] 最近点 (80,50) 距端点 sqrt(125)=11.18 > 10。
  assert.strictEqual(grid.isBlocked(85, 45), false);
});

test('16. 退化线段（起终点重合）与 blockCircle 产生同一批格', () => {
  // 半径都是 halfWidth + step：0 + 10 与显式 10 必须逐格相同。
  const seg = makeGrid();
  seg.blockSegment(55, 55, 55, 55, 0);
  const circle = makeGrid();
  circle.blockCircle(55, 55, 10);
  assert.deepStrictEqual(Array.from(seg.obstacles), Array.from(circle.obstacles));

  // 非零 halfWidth、非格心坐标同样必须一致（半径 4 + 10 = 14）。
  const seg2 = makeGrid();
  seg2.blockSegment(23.7, 71.2, 23.7, 71.2, 4);
  const circle2 = makeGrid();
  circle2.blockCircle(23.7, 71.2, 14);
  assert.deepStrictEqual(Array.from(seg2.obstacles), Array.from(circle2.obstacles));
});
