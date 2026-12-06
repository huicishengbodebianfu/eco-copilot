'use strict';

/**
 * 布通性预测（Task 2b）。
 *
 * 复用 `Grid`（src/feasibility/grid.js）作为唯一栅格：所有"能不能走"的判断都通过
 * `grid.isBlocked(世界坐标)` 完成，绝不直接读 `grid.obstacles`、也不靠 `cellOf` + 数组下标，
 * 因为 `NX = ceil((maxX-minX)/step)` 时末列的格心可能越过 maxX，直接读数组会把板外
 * 当成自由走廊而漏挡。
 *
 * 算法：每个网络按「当前路径末点 → 最近未连通焊盘」的链式贪心逐段跑四邻域 A*。
 * 输出是一条首尾相接的连续折线（链式预估，不是最小生成树；用于可行性判断与量级
 * 估计，不用于直接布线）。
 * 代价用整数表示（步进 1 → 5，折向 0.6 → 3），f 值精确相等，优先级并列时再按
 * (cx, cy, dir) 做稳定次序比较。因此同一输入两次调用得到的 path / blockedAt 逐字节一致。
 *
 * 零运行时依赖：只用 Node 内置能力（本文件甚至不引额外模块，除 Grid）。
 */

const { Grid } = require('./grid');

// 代价放大 5 倍后全部为整数：步进 1 → 5，折向罚 0.6 → 3。
// 这样堆里的 f 值不会因为浮点尾差把本应并列的两个状态排出不同结果。
const SCALE = 5;
const STEP_COST = 1 * SCALE;
const TURN_COST = 3; // 0.6 × 5

// 四邻域，固定展开顺序（东、南、西、北）→ 邻居遍历也是确定性的。
const DIRS = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
];

// 缺省步长：10 mil = 0.254 mm。旧 KiCad 脚本按 0.254 mm 栅格布线，换算到本模块的
// mil 世界坐标（见 grid.js）即 10 mil，两者等价。100 mm 见方板 → ceil(3937.0079/10)
// ≈ 394 × 394 ≈ 15.5 万格，这才是可用量级；用 0.254（mil）量级会得到 2.4 亿格而爆内存。
const DEFAULT_STEP = 10;

// 栅格格数上限：4_000_000 格 ≈ 4 MB 的 Uint8Array。默认值正确不代表调用方不会传一个
// 荒唐的 step，静默分配上百 MB 会表现为"程序卡死"，所以超限一律抛明确错误。
const MAX_CELLS = 4000000;

// A* scratch：按当前栅格尺寸一次性分配，之后每次搜索前 fill 重置复用。
// 不这样做的话每段搜索都要重新分配 4 状态/格（≈52 B/格 + 1 B/格），
// 护栏允许的 4e6 格板上单段就要 ~200 MB —— 护栏文案承诺的"避免上百 MB 静默分配"
// 就只兑现给 Grid 了。复用后同一栅格上的多段/多网络预测不再反复分配。
const scratch = {
  cellCount: 0,
  gScore: null,
  parent: null,
  closed: null,
  cellState: null,
  // 二叉堆用两个平行数组（状态号 / f 值），热路径不建对象；同样按"长度归零"复用。
  heapStates: [],
  heapFs: [],
};

function ensureScratch(cellCount) {
  if (scratch.cellCount !== cellCount) {
    scratch.cellCount = cellCount;
    scratch.gScore = new Float64Array(cellCount * 4);
    scratch.parent = new Int32Array(cellCount * 4);
    scratch.closed = new Uint8Array(cellCount * 4);
    scratch.cellState = new Uint8Array(cellCount);
  }
  return scratch;
}

// ---- 单段 A* ----

function manhattan(ax, ay, bx, by) {
  return Math.abs(ax - bx) + Math.abs(ay - by);
}

/**
 * 在栅格上找从焊盘 from 到焊盘 to 的一段路径。
 * 返回 { cells } 或 { blockedAt }（可行时必带 cells；不可行时给出"目标焊盘与最近可达格的中点"）。
 */
function findPath(grid, from, to) {
  const NX = grid.NX;
  const NY = grid.NY;

  const startCell = grid.cellOf(from.x, from.y);
  const goalCell = grid.cellOf(to.x, to.y);
  const sx = startCell[0];
  const sy = startCell[1];
  const gx = goalCell[0];
  const gy = goalCell[1];

  if (sx === gx && sy === gy) {
    return { cells: [[sx, sy]] };
  }

  const cellCount = NX * NY;
  const shared = ensureScratch(cellCount);
  const gScore = shared.gScore;
  const parent = shared.parent;
  const closed = shared.closed;
  const cellState = shared.cellState;
  const heapStates = shared.heapStates;
  const heapFs = shared.heapFs;

  // 复用前彻底重置：数组里不允许残留上一段搜索的状态。
  gScore.fill(Infinity);
  parent.fill(-1);
  closed.fill(0);
  cellState.fill(0);
  heapStates.length = 0;
  heapFs.length = 0;

  // 格的可通行性缓存：0 未知 / 1 可通行 / 2 障碍。
  // 起点、终点格先按焊盘自身放行（焊盘已确认不在障碍上），这样末列格心越过 maxX
  // 的极小概率情形不会误报 BLOCKED。
  cellState[sy * NX + sx] = 1;
  cellState[gy * NX + gx] = 1;

  function isFreeCell(cx, cy) {
    const idx = cy * NX + cx;
    const known = cellState[idx];
    if (known !== 0) return known === 1;

    const world = grid.toWorld(cx, cy);
    // 规则：只信 isBlocked(世界坐标)。板外坐标它恒为 true，末列越界也自然被挡。
    const blocked = grid.isBlocked(world[0], world[1]);
    cellState[idx] = blocked ? 2 : 1;
    return !blocked;
  }

  function entryLess(i, j) {
    const fi = heapFs[i];
    const fj = heapFs[j];
    if (fi !== fj) return fi < fj;
    // f 并列时按 (cx, cy, dir) 比较，结果与插入顺序、对象键序无关。
    const si = heapStates[i];
    const sj = heapStates[j];
    const ci = Math.floor(si / 4);
    const cj = Math.floor(sj / 4);
    const xi = ci % NX;
    const xj = cj % NX;
    if (xi !== xj) return xi < xj;
    const yi = (ci - xi) / NX;
    const yj = (cj - xj) / NX;
    if (yi !== yj) return yi < yj;
    return si % 4 < sj % 4;
  }

  function heapSwap(i, j) {
    const state = heapStates[i];
    heapStates[i] = heapStates[j];
    heapStates[j] = state;
    const f = heapFs[i];
    heapFs[i] = heapFs[j];
    heapFs[j] = f;
  }

  function heapPush(state, f) {
    let i = heapStates.length;
    heapStates.push(state);
    heapFs.push(f);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!entryLess(i, p)) break;
      heapSwap(i, p);
      i = p;
    }
  }

  function heapPop() {
    const top = heapStates[0];
    const last = heapStates.length - 1;
    if (last === 0) {
      heapStates.pop();
      heapFs.pop();
      return top;
    }

    heapStates[0] = heapStates[last];
    heapFs[0] = heapFs[last];
    heapStates.pop();
    heapFs.pop();

    const n = heapStates.length;
    let i = 0;
    for (;;) {
      const left = i * 2 + 1;
      const right = left + 1;
      let smallest = i;
      if (left < n && entryLess(left, smallest)) smallest = left;
      if (right < n && entryLess(right, smallest)) smallest = right;
      if (smallest === i) break;
      heapSwap(i, smallest);
      i = smallest;
    }
    return top;
  }

  // 起点：四个方向各放一个 g=0 的状态，首步不付折向罚。
  const startBase = (sy * NX + sx) * 4;
  const startH = SCALE * manhattan(sx, sy, gx, gy);
  for (let dir = 0; dir < 4; dir += 1) {
    const state = startBase + dir;
    gScore[state] = 0;
    heapPush(state, startH);
  }

  // "离目标格最近的已闭合格"：NO_PATH 时用它求 blockedAt。并列按 (cx, cy) 取小。
  let bestCx = sx;
  let bestCy = sy;
  let bestD2 = (sx - gx) * (sx - gx) + (sy - gy) * (sy - gy);
  let goalState = -1;

  while (heapStates.length > 0) {
    const state = heapPop();
    if (closed[state] === 1) continue;
    closed[state] = 1;

    const cellIndex = Math.floor(state / 4);
    const cx = cellIndex % NX;
    const cy = (cellIndex - cx) / NX;

    const d2 = (cx - gx) * (cx - gx) + (cy - gy) * (cy - gy);
    if (d2 < bestD2 || (d2 === bestD2 && (cx < bestCx || (cx === bestCx && cy < bestCy)))) {
      bestD2 = d2;
      bestCx = cx;
      bestCy = cy;
    }

    if (cx === gx && cy === gy) {
      goalState = state;
      break;
    }

    const prevDir = state % 4;
    const baseG = gScore[state];

    for (let dir = 0; dir < 4; dir += 1) {
      const nx = cx + DIRS[dir][0];
      const ny = cy + DIRS[dir][1];
      if (nx < 0 || nx >= NX || ny < 0 || ny >= NY) continue;
      if (!isFreeCell(nx, ny)) continue;

      const nextState = (ny * NX + nx) * 4 + dir;
      if (closed[nextState] === 1) continue;

      const nextG = baseG + STEP_COST + (dir === prevDir ? 0 : TURN_COST);
      if (nextG < gScore[nextState]) {
        gScore[nextState] = nextG;
        parent[nextState] = state;
        heapPush(nextState, nextG + SCALE * manhattan(nx, ny, gx, gy));
      }
    }
  }

  if (goalState < 0) {
    const world = grid.toWorld(bestCx, bestCy);
    return { blockedAt: [(to.x + world[0]) / 2, (to.y + world[1]) / 2] };
  }

  const cells = [];
  let cursor = goalState;
  while (cursor !== -1) {
    const cellIndex = Math.floor(cursor / 4);
    const cx = cellIndex % NX;
    const cy = (cellIndex - cx) / NX;
    cells.push([cx, cy]);
    cursor = parent[cursor];
  }
  cells.reverse();
  return { cells };
}

// ---- 单个网络 ----

function appendSegmentPoints(points, grid, from, to, cells) {
  function pushUnique(x, y) {
    if (points.length > 0) {
      const last = points[points.length - 1];
      if (last[0] === x && last[1] === y) return;
    }
    points.push([x, y]);
  }

  // 首点必须是起点焊盘、末点必须是终点焊盘。
  // 只取"内部格心"（cells[1..len-2]）作拐点，不写首/末格的格心：焊盘所在格可能只
  // 部分落在板内（末列格心越过 maxX），把它的格心写进 path 会产生一个板外点；
  // 而"焊盘 → 相邻格心"的线段一定落在两个相邻可通行格的并集里（并集是矩形，凸）。
  pushUnique(from.x, from.y);
  for (let i = 1; i < cells.length - 1; i += 1) {
    const world = grid.toWorld(cells[i][0], cells[i][1]);
    pushUnique(world[0], world[1]);
  }
  pushUnique(to.x, to.y);
}

function predictOneNet(grid, net) {
  const name = net.name;
  const pads = Array.isArray(net.pads) ? net.pads : [];

  // 优先级 1：焊盘数不足。
  if (pads.length < 2) {
    return { name, ok: false, cause: 'SINGLE_PAD' };
  }

  // 优先级 2：任何一个焊盘本身落在障碍格上，它迟早会成为某一段的端点。
  for (let i = 0; i < pads.length; i += 1) {
    if (grid.isBlocked(pads[i].x, pads[i].y)) {
      return { name, ok: false, cause: 'BLOCKED', blockedAt: [pads[i].x, pads[i].y] };
    }
  }

  // 链式续布：每段都从"当前路径末点"（tip）出发，去找离它最近的未连通焊盘。
  // 这样 path 是一条首尾相接的连续折线，消费端可以直接当折线渲染，不会出现
  // "从远处已连通焊盘起笔"导致的穿墙跳线。
  // 取舍：输出是链式预估，**不是最小生成树 / Steiner 树**，总长可能大于树形最优；
  // 它用于判断可行性与量级，不用于直接布线。
  let tip = 0;
  const remaining = [];
  for (let i = 1; i < pads.length; i += 1) remaining.push(i);

  const points = [];

  while (remaining.length > 0) {
    // 离 tip 最近的未连通焊盘；并列时取数组顺序更靠前者，保证确定性。
    let bestPos = 0;
    let bestD2 = Infinity;
    for (let r = 0; r < remaining.length; r += 1) {
      const candidate = remaining[r];
      const dx = pads[candidate].x - pads[tip].x;
      const dy = pads[candidate].y - pads[tip].y;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestPos = r;
      }
    }

    const next = remaining[bestPos];
    const segment = findPath(grid, pads[tip], pads[next]);
    // 优先级 3：起终点都可通行，但中间被隔断。
    if (!segment.cells) {
      return { name, ok: false, cause: 'NO_PATH', blockedAt: segment.blockedAt };
    }

    appendSegmentPoints(points, grid, pads[tip], pads[next], segment.cells);

    tip = next;
    remaining.splice(bestPos, 1);
  }

  return { name, ok: true, path: points };
}

// ---- 对外接口 ----

/**
 * predictNets({ grid, nets, maxNets })
 * -> { feasible, perNet: [{ name, ok, path?, blockedAt?, cause? }] }
 *
 * cause: 'BLOCKED' | 'NO_PATH' | 'TOO_MANY_NETS' | 'SINGLE_PAD'
 */
function predictNets({ grid, nets, maxNets } = {}) {
  const netList = Array.isArray(nets) ? nets : [];
  const limit = typeof maxNets === 'number' && !Number.isNaN(maxNets) ? maxNets : Infinity;

  // 优先级 0（全局）：超阈值不做任何搜索、不碰栅格、也不读焊盘坐标。
  if (netList.length > limit) {
    return {
      feasible: false,
      perNet: netList.map((net) => ({ name: net.name, ok: false, cause: 'TOO_MANY_NETS' })),
    };
  }

  const perNet = netList.map((net) => predictOneNet(grid, net));
  return { feasible: perNet.every((net) => net.ok), perNet };
}

function describeValue(value) {
  if (typeof value === 'number') return String(value);
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  return typeof value;
}

function requireFiniteNumber(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(
      `buildObstaclesFromProject: ${field} 必须为有限数值（实际为 ${describeValue(value)}）`,
    );
  }
}

/**
 * 给定板框尺寸，给出能让 NX*NY 落回格数上限内的最小整数 step。
 * 只用于报错时给出可执行建议，不参与建模。
 */
function suggestStep(width, height) {
  let candidate = Math.max(1, Math.ceil(Math.sqrt((width * height) / MAX_CELLS)));
  while (Math.ceil(width / candidate) * Math.ceil(height / candidate) > MAX_CELLS) {
    candidate = Math.max(candidate + 1, Math.ceil(candidate * 1.05));
  }
  return candidate;
}

/**
 * buildObstaclesFromProject({ components, tracks, vias, boardOutline, step })
 * -> { grid, lockedCount, netlessCount }
 *
 * - 所有 track（无论 netName 是否为空）都按铜段当障碍；空 netName 计入 netlessCount，
 *   有网段计入 lockedCount。
 * - component 的每个 pin、每个 via 位置都按障碍处理（输入形状不含尺寸，按最小障碍=所在格标记）。
 * - 任何非有限坐标都在建栅格前抛错，错误信息点名字段，绝不返回 NaN 造成的假栅格。
 *
 * 调用契约（Task 8 复审补充，仅声明语义，不改变行为）：
 * 本函数会把 `components[].pins` 的每一个点都标成障碍（`blockCircle(x, y, 0)`）；
 * 而 `predictNets()` 的第一条判据正是"任一焊盘自身 `isBlocked` → `cause:'BLOCKED'`"。
 * 因此**同一次预测里，某个网络的端点焊盘不得同时作为 `components` 传进来**：
 * 否则焊盘会挡住自己，结论恒为 `BLOCKED`，与真实可布通性无关。
 * 需要把焊盘当端点时请传 `components: []`（或剔除作为端点的器件），
 * 并保证端点在板框内、且不落在任何 track / via / 禁布区上。
 */
function buildObstaclesFromProject(project) {
  const input = project || {};
  const step = input.step === undefined || input.step === null ? DEFAULT_STEP : input.step;
  requireFiniteNumber(step, 'step');
  if (!(step > 0)) {
    throw new Error(`buildObstaclesFromProject: step 必须为正数（实际为 ${step}）`);
  }

  const outline = input.boardOutline || {};
  requireFiniteNumber(outline.x0, 'boardOutline.x0');
  requireFiniteNumber(outline.y0, 'boardOutline.y0');
  requireFiniteNumber(outline.x1, 'boardOutline.x1');
  requireFiniteNumber(outline.y1, 'boardOutline.y1');
  if (!(outline.x1 > outline.x0) || !(outline.y1 > outline.y0)) {
    throw new Error('buildObstaclesFromProject: boardOutline 必须满足 x1 > x0 且 y1 > y0');
  }

  const tracks = Array.isArray(input.tracks) ? input.tracks : [];
  const vias = Array.isArray(input.vias) ? input.vias : [];
  const components = Array.isArray(input.components) ? input.components : [];

  // 先整体校验，再建栅格：避免出现"部分 input 为 NaN"的半成品结果。
  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i];
    requireFiniteNumber(track.x1, `tracks[${i}].x1`);
    requireFiniteNumber(track.y1, `tracks[${i}].y1`);
    requireFiniteNumber(track.x2, `tracks[${i}].x2`);
    requireFiniteNumber(track.y2, `tracks[${i}].y2`);
    requireFiniteNumber(track.width, `tracks[${i}].width`);
  }

  for (let i = 0; i < vias.length; i += 1) {
    requireFiniteNumber(vias[i].x, `vias[${i}].x`);
    requireFiniteNumber(vias[i].y, `vias[${i}].y`);
  }

  for (let i = 0; i < components.length; i += 1) {
    const pins = Array.isArray(components[i].pins) ? components[i].pins : [];
    for (let j = 0; j < pins.length; j += 1) {
      requireFiniteNumber(pins[j].x, `components[${i}].pins[${j}].x`);
      requireFiniteNumber(pins[j].y, `components[${i}].pins[${j}].y`);
    }
  }

  // Grid 构造时会立刻分配 NX*NY 字节。这里用同一套公式先算格数并设上限护栏：
  // 超限时抛出可读错误（实际格数 + 建议 step），而不是让调用方撞上一次上百 MB 的
  // 静默分配失败（表现为"程序卡死"）。
  const boardWidth = outline.x1 - outline.x0;
  const boardHeight = outline.y1 - outline.y0;
  const nx = Math.max(1, Math.ceil(boardWidth / step));
  const ny = Math.max(1, Math.ceil(boardHeight / step));
  const cellCount = nx * ny;
  if (cellCount > MAX_CELLS) {
    throw new Error(
      `buildObstaclesFromProject: step=${step} 会生成 ${nx} × ${ny} = ${cellCount} 个格，` +
        `超过上限 ${MAX_CELLS}（约 ${MAX_CELLS / 1000000} MB 的栅格）；` +
        `请传入更大的 step（这块板建议 step 至少 ${suggestStep(boardWidth, boardHeight)}）`,
    );
  }

  const grid = new Grid({
    minX: outline.x0,
    minY: outline.y0,
    maxX: outline.x1,
    maxY: outline.y1,
    step,
  });

  let lockedCount = 0;
  let netlessCount = 0;

  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i];
    if (track.netName) {
      lockedCount += 1;
    } else {
      netlessCount += 1;
    }
    grid.blockSegment(track.x1, track.y1, track.x2, track.y2, track.width / 2);
  }

  for (let i = 0; i < vias.length; i += 1) {
    grid.blockCircle(vias[i].x, vias[i].y, 0);
  }

  for (let i = 0; i < components.length; i += 1) {
    const pins = Array.isArray(components[i].pins) ? components[i].pins : [];
    for (let j = 0; j < pins.length; j += 1) {
      grid.blockCircle(pins[j].x, pins[j].y, 0);
    }
  }

  return { grid, lockedCount, netlessCount };
}

module.exports = { predictNets, buildObstaclesFromProject };
