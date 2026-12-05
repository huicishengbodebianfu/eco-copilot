'use strict';

/**
 * 栅格障碍层。
 *
 * 世界坐标统一使用 mil（PCB 常用长度单位），栅格原点为 (minX, minY)，
 * 每格宽高均为 step mil。障碍存放在一维 `Uint8Array` 中，索引为 `cy * NX + cx`，
 * 不走二维数组、也不用 Set —— 保证同一输入逐字节可复现（无随机、无时间依赖）。
 *
 * 语义要点：
 * - blockRect 按闭区间处理，并把上下界各自向外取整到覆盖该点的格；
 *   宽或高为 0 时，上下界落在同一格索引上，因此仍然会挡住那一列/那一行。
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

  // ---- 内部工具：世界坐标 → 未裁剪的格索引（可能越界） ----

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

    // 闭区间：两端点所在格都要覆盖。零宽/零高时上下界相同，
    // 因此仍然会覆盖一整列/一整行，不会退化成"一个格都不挡"。
    const rawCx0 = this._rawCellX(loX);
    const rawCx1 = this._rawCellX(hiX);
    const rawCy0 = this._rawCellY(loY);
    const rawCy1 = this._rawCellY(hiY);

    // 只与栅格实际范围求交，避免把完全位于板外的矩形"裁剪"到边缘格上。
    const xStart = Math.max(0, rawCx0);
    const xEnd = Math.min(this.NX - 1, rawCx1);
    const yStart = Math.max(0, rawCy0);
    const yEnd = Math.min(this.NY - 1, rawCy1);
    if (xStart > xEnd || yStart > yEnd) {
      return this; // 与栅格无交集
    }

    for (let cy = yStart; cy <= yEnd; cy += 1) {
      for (let cx = xStart; cx <= xEnd; cx += 1) {
        this._mark(cx, cy);
      }
    }
    return this;
  }

  /**
   * 沿线段小步长采样，按 halfWidth + step 膨胀后标记障碍。
   * 原地修改，返回 this。
   */
  blockSegment(x1, y1, x2, y2, halfWidth) {
    const radius = Math.max(0, halfWidth) + this.step;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const length = Math.hypot(dx, dy);

    // 采样间距不超过半格，避免出现漏格；退化线段也要采样一次。
    const samples = Math.max(1, Math.ceil(length / (this.step / 2)));
    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples;
      this.blockCircle(x1 + dx * t, y1 + dy * t, radius);
    }
    return this;
  }

  /**
   * 标记与圆相交的所有格（按格内最近点到圆心的距离判定，故 r=0 也会挡住所在格）。
   * 原地修改，返回 this。
   */
  blockCircle(x, y, r) {
    const radius = Math.max(0, r);

    const xStart = Math.max(0, this._rawCellX(x - radius));
    const xEnd = Math.min(this.NX - 1, this._rawCellX(x + radius));
    const yStart = Math.max(0, this._rawCellY(y - radius));
    const yEnd = Math.min(this.NY - 1, this._rawCellY(y + radius));
    if (xStart > xEnd || yStart > yEnd) {
      return this;
    }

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

module.exports = { Grid };
