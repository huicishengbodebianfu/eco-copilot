'use strict';

/**
 * 栅格障碍层。
 *
 * 世界坐标统一使用 mil（PCB 常用长度单位），栅格原点为 (minX, minY)，
 * 每格宽高均为 step mil。障碍存放在一维 `Uint8Array` 中，索引为 `cy * NX + cx`，
 * 不走二维数组、也不用 Set —— 保证同一输入逐字节可复现（无随机、无时间依赖）。
 *
 * 语义要点：
 * - blockRect 按闭区间处理：两端点各自取所在格，再夹紧到 [0, NX-1]。
 *   宽或高为 0 时两端落同格，因此仍会挡住那一列/那一行；
 *   落在 maxX / maxY 上的点状标记归入末格，不会被丢弃（与 cellOf 的认定一致）。
 * - 完全位于板框之外的图形在入口处早退，绝不会把边缘格误挡。
 * - isBlocked 对板外坐标（超出 [minX,maxX]×[minY,maxY]）一律返回 true。
 * - cellOf / toWorld 互逆：toWorld 返回格中心，因此往返误差不超过 step/2。
 */

class Grid {
  constructor({ minX, minY, maxX, maxY, step }) {
    if (!(step > 0)) {
      throw new Error('Grid: step 必须为正数');
    }
    if (!(maxX > minX) || !(maxY > minY)) {
      throw new Error('Grid: 必须满足 maxX > minX 且 maxY > minY');
    }

    this.minX = minX;
    this.minY = minY;
    this.maxX = maxX;
    this.maxY = maxY;
    this.step = step;

    // 格数向上取整，保证 maxX / maxY 落在格内。
    this.NX = Math.max(1, Math.ceil((maxX - minX) / step));
    this.NY = Math.max(1, Math.ceil((maxY - minY) / step));

    this.obstacles = new Uint8Array(this.NX * this.NY);
  }

  // ---- 内部工具 ----

  _rawCellX(x) {
    return Math.floor((x - this.minX) / this.step);
  }

  _rawCellY(y) {
    return Math.floor((y - this.minY) / this.step);
  }

  _clampCellX(cx) {
    if (cx < 0) return 0;
    if (cx > this.NX - 1) return this.NX - 1;
    return cx;
  }

  _clampCellY(cy) {
    if (cy < 0) return 0;
    if (cy > this.NY - 1) return this.NY - 1;
    return cy;
  }

  _mark(cx, cy) {
    this.obstacles[cy * this.NX + cx] = 1;
  }

  /**
   * 用轴对齐矩形标记障碍（世界坐标，闭区间）。
   * 原地修改，返回 this。
   */
  blockRect(x0, y0, x1, y1) {
    const loX = Math.min(x0, x1);
    const hiX = Math.max(x0, x1);
    const loY = Math.min(y0, y1);
    const hiY = Math.max(y0, y1);

    // 完全在板框之外：一格都不挡（避免把外面的图形裁到边缘格上）。
    if (hiX < this.minX || loX > this.maxX || hiY < this.minY || loY > this.maxY) {
      return this;
    }

    // 闭区间：两端点各自取所在格，再夹紧到栅格内。
    // 零宽/零高时两端得到同一索引，循环仍然执行一次，不会退化成"一个格都不挡"。
    // 夹紧同时保证落在 maxX/maxY 上的点归入末格（floor 会给出 NX，必须夹回 NX-1）。
    const xStart = this._clampCellX(this._rawCellX(loX));
    const xEnd = this._clampCellX(this._rawCellX(hiX));
    const yStart = this._clampCellY(this._rawCellY(loY));
    const yEnd = this._clampCellY(this._rawCellY(hiY));

    for (let cy = yStart; cy <= yEnd; cy += 1) {
      for (let cx = xStart; cx <= xEnd; cx += 1) {
        this._mark(cx, cy);
      }
    }
    return this;
  }

  /**
   * 标记"线段 + 两端半圆"（capsule）覆盖的所有格。
   * 判定口径与 blockCircle 一致：**格矩形到线段的最短距离 <= halfWidth + step** 即挡。
   * 对 capsule 包围盒只扫一遍；中间用格中心距做两次安全剪枝，只有边界那一薄圈格
   * 才计算精确的"矩形-线段"距离。原地修改，返回 this。
   */
  blockSegment(x1, y1, x2, y2, halfWidth) {
    const radius = Math.max(0, halfWidth) + this.step;
    const r2 = radius * radius;

    const loX = Math.min(x1, x2) - radius;
    const hiX = Math.max(x1, x2) + radius;
    const loY = Math.min(y1, y2) - radius;
    const hiY = Math.max(y1, y2) + radius;

    // 整个 capsule 都在板框之外：一格都不挡。
    if (hiX < this.minX || loX > this.maxX || hiY < this.minY || loY > this.maxY) {
      return this;
    }

    const xStart = this._clampCellX(this._rawCellX(loX));
    const xEnd = this._clampCellX(this._rawCellX(hiX));
    const yStart = this._clampCellY(this._rawCellY(loY));
    const yEnd = this._clampCellY(this._rawCellY(hiY));

    // 安全剪枝（都是下界/上界关系，不会改变最终格集）：
    //   中心距 <= radius - halfDiag：格心本身已在半径内，且格心属于该格，故必然要挡；
    //   中心距 >  radius + halfDiag：格内任何点到线段都比中心远 halfDiag 以上，故必然不挡。
    // 中间那一圈才落到精确判定，保证"格矩形最近点 <= radius"的口径，等价于 blockCircle。
    const halfDiag = this.step * Math.SQRT1_2;
    const inner = Math.max(0, radius - halfDiag);
    const inner2 = inner * inner;
    const outer = radius + halfDiag;
    const outer2 = outer * outer;

    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy;

    for (let cy = yStart; cy <= yEnd; cy += 1) {
      const cellTop = this.minY + cy * this.step;
      const cellBottom = cellTop + this.step;
      const wy = cellTop + this.step / 2;

      for (let cx = xStart; cx <= xEnd; cx += 1) {
        const cellLeft = this.minX + cx * this.step;
        const cellRight = cellLeft + this.step;
        const wx = cellLeft + this.step / 2;

        const center2 = pointSegmentDist2(wx, wy, x1, y1, dx, dy, len2);
        if (center2 <= inner2) {
          this._mark(cx, cy);
          continue;
        }
        if (center2 > outer2) {
          continue;
        }

        if (segmentRectDist2(x1, y1, x2, y2, cellLeft, cellTop, cellRight, cellBottom) <= r2) {
          this._mark(cx, cy);
        }
      }
    }
    return this;
  }

  /**
   * 标记与圆相交的所有格（按格内最近点到圆心的距离判定，故 r=0 也会挡住所在格）。
   * 原地修改，返回 this。
   */
  blockCircle(x, y, r) {
    const radius = Math.max(0, r);

    // 完全在板框之外：一格都不挡。
    if (
      x + radius < this.minX ||
      x - radius > this.maxX ||
      y + radius < this.minY ||
      y - radius > this.maxY
    ) {
      return this;
    }

    // 两端都夹紧到栅格内：圆心恰在 maxX/maxY 上（r=0）时归入末格，不会被丢弃。
    const xStart = this._clampCellX(this._rawCellX(x - radius));
    const xEnd = this._clampCellX(this._rawCellX(x + radius));
    const yStart = this._clampCellY(this._rawCellY(y - radius));
    const yEnd = this._clampCellY(this._rawCellY(y + radius));

    const r2 = radius * radius;
    for (let cy = yStart; cy <= yEnd; cy += 1) {
      const cellTop = this.minY + cy * this.step;
      const cellBottom = cellTop + this.step;
      const nearestY = Math.min(Math.max(y, cellTop), cellBottom);
      const dy = nearestY - y;

      for (let cx = xStart; cx <= xEnd; cx += 1) {
        const cellLeft = this.minX + cx * this.step;
        const cellRight = cellLeft + this.step;
        const nearestX = Math.min(Math.max(x, cellLeft), cellRight);
        const dx = nearestX - x;
        if (dx * dx + dy * dy <= r2) {
          this._mark(cx, cy);
        }
      }
    }
    return this;
  }

  /**
   * 世界坐标 → 是否被挡。板外一律视为不可布（true）。
   */
  isBlocked(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return true;
    }
    if (x < this.minX || x > this.maxX || y < this.minY || y > this.maxY) {
      return true;
    }
    const cx = this._clampCellX(this._rawCellX(x));
    const cy = this._clampCellY(this._rawCellY(y));
    return this.obstacles[cy * this.NX + cx] === 1;
  }

  /**
   * 世界坐标 → [cx, cy]，越界坐标裁剪到最近格。
   */
  cellOf(x, y) {
    return [
      this._clampCellX(this._rawCellX(x)),
      this._clampCellY(this._rawCellY(y)),
    ];
  }

  /**
   * 格索引 → 格中心的世界坐标 [x, y]。
   */
  toWorld(cx, cy) {
    return [
      this.minX + (cx + 0.5) * this.step,
      this.minY + (cy + 0.5) * this.step,
    ];
  }
}

// ---- 模块内部几何工具：点到线段 / 点到矩形 / 线段到矩形（都不导出）----

// 点到线段的距离平方（投影参数夹到 [0,1]）。
function pointSegmentDist2(px, py, ax, ay, dx, dy, len2) {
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

// 点到轴对齐矩形的距离平方（按格内最近点，与 blockCircle 的判定同式）。
function pointRectDist2(px, py, left, top, right, bottom) {
  const nx = px < left ? left : px > right ? right : px;
  const ny = py < top ? top : py > bottom ? bottom : py;
  const qx = nx - px;
  const qy = ny - py;
  return qx * qx + qy * qy;
}

// 线段是否与轴对齐矩形相交（含端点在边界上、线段完全在矩形内的情况）。
// 用 Liang–Barsky 裁剪：两个 slab 的 t 区间必须重叠。
function segmentHitsRect(ax, ay, dx, dy, left, top, right, bottom) {
  let t0 = 0;
  let t1 = 1;

  if (dx === 0) {
    if (ax < left || ax > right) return false;
  } else {
    let a = (left - ax) / dx;
    let b = (right - ax) / dx;
    if (a > b) {
      const swap = a;
      a = b;
      b = swap;
    }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return false;
  }

  if (dy === 0) {
    if (ay < top || ay > bottom) return false;
  } else {
    let a = (top - ay) / dy;
    let b = (bottom - ay) / dy;
    if (a > b) {
      const swap = a;
      a = b;
      b = swap;
    }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return false;
  }

  return true;
}

// 线段到轴对齐矩形的距离平方（精确值）：
// 相交或完全包含 → 0；否则最近点对必含矩形角点或线段端点，
// 故 = min(4 个角点到线段, 2 个端点到矩形)。
function segmentRectDist2(ax, ay, bx, by, left, top, right, bottom) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;

  if (segmentHitsRect(ax, ay, dx, dy, left, top, right, bottom)) {
    return 0;
  }

  let best = pointSegmentDist2(left, top, ax, ay, dx, dy, len2);
  let d = pointSegmentDist2(right, top, ax, ay, dx, dy, len2);
  if (d < best) best = d;
  d = pointSegmentDist2(left, bottom, ax, ay, dx, dy, len2);
  if (d < best) best = d;
  d = pointSegmentDist2(right, bottom, ax, ay, dx, dy, len2);
  if (d < best) best = d;

  d = pointRectDist2(ax, ay, left, top, right, bottom);
  if (d < best) best = d;
  d = pointRectDist2(bx, by, left, top, right, bottom);
  if (d < best) best = d;

  return best;
}

module.exports = { Grid };
