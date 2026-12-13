'use strict';

/**
 * 布通性预测（Task 2b）。
 *
 * 复用 `Grid`（src/feasibility/grid.js）作为唯一栅格："能不能走"的判定口径始终是
 * `grid.isBlocked(格心世界坐标)`。本文件不在热路径上直接读 `grid.obstacles` 来替代
 * 这个判定 —— 唯一读它的地方是 `buildFreeMask()`，它把 `isBlocked(格心)` 的结果预计算
 * 成掩码，判定式与 `Grid.isBlocked` 逐字对应（板外格心仍然判 0，见 test 14）。
 * 之所以要预计算：`NX = ceil((maxX-minX)/step)` 时末列的格心可能越过 maxX，逐格调
 * `isBlocked` 才挡得住；而每段搜索都重复调一次 `toWorld` + `isBlocked`（还会分配数组）
 * 是纯浪费，同一张栅格上一次预测内自由格是固定的。
 *
 * 算法：每个网络按「当前路径末点 → 最近未连通焊盘」的链式贪心逐段跑四邻域 A*。
 * 输出是一条首尾相接的连续折线（链式预估，不是最小生成树；用于可行性判断与量级
 * 估计，不用于直接布线）。
 * 代价用整数表示（步进 1 → 5，折向 0.6 → 3），f 值精确相等，优先级并列时再按
 * (cx, cy, dir) 做稳定次序比较。因此同一输入两次调用得到的 path / blockedAt 逐字节一致。
 *
 * 性能实现要点（输出与优化前逐字节一致，见 bench/differential.js 的逐字节对拍）：
 * - 自由格掩码：每次 predictNets 只算一遍 `free[cy*NX+cx]`，替掉每段搜索的惰性逐格
 *   判定（旧实现在 401×301 栅格上每次搜索要跑十万次 `toWorld`，每格还分配一个数组）。
 * - 扁平二叉堆：三个可复用的 typed array（f / 并列键 / 状态号）。并列键打包成
 *   `(cx*NY + cy)*4 + dir`，与 `(cx, cy, dir)` 字典序同序，所以"f 并列时比并列键"
 *   是一次整数比较，不再有 `Math.floor` / `%` 解键。堆按需倍增，跨搜索/跨网络复用。
 * - 只重置写过的状态：用 touched 列表代替 `gScore/parent/closed` 的整表 fill。
 * - 闭合标记编码进 gScore 的负值（`-g-1`）：省掉独立的 closed 表及其重置。
 * 这些只改"多快"，不改"搜索顺序"：f 并列仍按 (cx, cy, dir) 比较，邻居展开顺序仍是
 * 东、南、西、北，NO_PATH 的 bestCx/bestCy/bestD2 记账与 blockedAt 公式一字未改。
 *
 * 零运行时依赖：只用 Node 内置能力（本文件除 Grid 与 native 桥外不引额外模块）。
 */

const { Grid } = require('./grid');
const native = require('./native');

// 代价放大 5 倍后全部为整数：步进 1 → 5，折向罚 0.6 → 3。
// 这样堆里的 f 值不会因为浮点尾差把本应并列的两个状态排出不同结果。
const SCALE = 5;
const STEP_COST = 1 * SCALE;
const TURN_COST = 3; // 0.6 × 5

// 四邻域，固定展开顺序（东、南、西、北）→ 邻居遍历也是确定性的。
// 存成两个 Int8Array 而不是 [[dx,dy],...]：热路径上少一层数组取值。
const DIR_X = new Int8Array([1, 0, -1, 0]);
const DIR_Y = new Int8Array([0, 1, 0, -1]);

// 缺省步长：10 mil = 0.254 mm。旧 KiCad 脚本按 0.254 mm 栅格布线，换算到本模块的
// mil 世界坐标（见 grid.js）即 10 mil，两者等价。100 mm 见方板 → ceil(3937.0079/10)
// ≈ 394 × 394 ≈ 15.5 万格，这才是可用量级；用 0.254（mil）量级会得到 2.4 亿格而爆内存。
const DEFAULT_STEP = 10;

// 栅格格数上限：4_000_000 格 ≈ 4 MB 的 Uint8Array。默认值正确不代表调用方不会传一个
// 荒唐的 step，静默分配上百 MB 会表现为"程序卡死"，所以超限一律抛明确错误。
const MAX_CELLS = native.MAX_CELLS;

// 未访问过的 g 值哨兵。g 是整数（步进 5、折向 3），用 Int32Array 存：
// gScore 是热数组，8 B/状态 → 4 B/状态让缓存足迹减半；闭合仍用负值编码（-g-1），
// 所以"未访问 = 最大正整数"必须是一个永远不会作为合法 g 出现的值。
const G_UNVISITED = 0x7fffffff;

// A* scratch：按当前栅格尺寸一次性分配，之后跨段/跨网络复用。
// 不这样做的话每段搜索都要重新分配 4 状态/格（gScore 4 B + parent 4 B + touched 4 B，
// 即 48 B/格），护栏允许的 4e6 格板上单段就要 ~192 MB —— 护栏文案承诺的"避免上百 MB
// 静默分配"就只兑现给 Grid 了。
//
// 各表语义：
// - gScore[state]：状态 (格 × 4 方向) 的 g 值；**负值表示已闭合**（存 -g-1），
//   未访问过是 `G_UNVISITED`。闭合编码进符号位，省掉独立的 closed 表。
// - parent[state]：父状态号，-1 表示无（起点）。
// - touched：本段搜索写过的状态号（每个状态至多记一次），下次搜索前只重置这些，
//   代替三张表的整表 fill。
// - heapF / heapTie / heapState：扁平二叉堆的三个平行数组（f 值、并列键、状态号）。
const scratch = {
  cellCount: 0,
  gScore: null,
  parent: null,
  touched: null,
  touchedCount: 0,
  heapF: null,
  heapTie: null,
  heapState: null,
};

// 堆的初始容量。真实场景（401×301 栅格、12 网络）峰值只有几千项，按需倍增即可。
const HEAP_INITIAL = 256;

function ensureScratch(cellCount) {
  if (scratch.cellCount !== cellCount) {
    scratch.cellCount = cellCount;
    scratch.gScore = new Int32Array(cellCount * 4).fill(G_UNVISITED);
    scratch.parent = new Int32Array(cellCount * 4).fill(-1);
    // 每个状态最多进一次 touched，容量 4 状态/格正好够。
    scratch.touched = new Int32Array(cellCount * 4);
    scratch.touchedCount = 0;
    scratch.heapF = new Float64Array(HEAP_INITIAL);
    scratch.heapTie = new Int32Array(HEAP_INITIAL);
    scratch.heapState = new Int32Array(HEAP_INITIAL);
  }
  return scratch;
}

// ---- 自由格掩码 ----

/**
 * 一次性算出"格心是否可通行"的掩码：1 = 可走，0 = 不可走。
 *
 * 语义必须与逐格调用 `grid.isBlocked(grid.toWorld(cx, cy))` **完全等价**：
 * 板外格心、落在障碍上的格一律 0；起点/终点格的放行由 findPath 临时覆盖掩码完成
 * （所以这里不做任何"放行"特例）。
 *
 * - 真 `Grid` 实例：按与 `Grid.isBlocked` 逐字相同的判定式做算术快路径。
 *   格心 `w = minX + (cx+0.5)*step`，先看 w 是否落在 [minX,maxX]/[minY,maxY]，
 *   再按 `floor((w-minX)/step)` 夹紧到栅格内取障碍位 —— 与 isBlocked 内部完全一致，
 *   因此末列格心越过 maxX 时依旧判 0（不会退化成"直读障碍数组"的漏挡）。
 *   这两件事都只与 cx / cy 有关，按列/按行各算一次，逐格只剩一次数组查表。
 * - 鸭子类型 grid：不猜它的内部尺寸语义，退回逐格 `toWorld` + `isBlocked`
 *   （与旧实现同一套调用，只是提前一次算完）。
 */
function buildFreeMask(grid) {
  const NX = grid.NX;
  const NY = grid.NY;
  const mask = new Uint8Array(NX * NY);

  if (!(grid instanceof Grid)) {
    let idx = 0;
    for (let cy = 0; cy < NY; cy += 1) {
      for (let cx = 0; cx < NX; cx += 1, idx += 1) {
        const world = grid.toWorld(cx, cy);
        mask[idx] = grid.isBlocked(world[0], world[1]) ? 0 : 1;
      }
    }
    return mask;
  }

  const minX = grid.minX;
  const minY = grid.minY;
  const step = grid.step;
  const maxX = grid.maxX;
  const maxY = grid.maxY;
  const obstacles = grid.obstacles;

  const colOut = new Uint8Array(NX); // 该列格心是否已在板外
  const colCell = new Int32Array(NX); // 该列格心夹紧后落在哪一列
  for (let cx = 0; cx < NX; cx += 1) {
    const wx = minX + (cx + 0.5) * step;
    colOut[cx] = Number.isFinite(wx) && wx >= minX && wx <= maxX ? 0 : 1;
    let cell = Math.floor((wx - minX) / step);
    if (cell < 0) cell = 0;
    else if (cell > NX - 1) cell = NX - 1;
    colCell[cx] = cell;
  }

  let idx = 0;
  for (let cy = 0; cy < NY; cy += 1) {
    const wy = minY + (cy + 0.5) * step;
    if (!(Number.isFinite(wy) && wy >= minY && wy <= maxY)) {
      idx += NX;
      continue;
    }
    let cell = Math.floor((wy - minY) / step);
    if (cell < 0) cell = 0;
    else if (cell > NY - 1) cell = NY - 1;
    const rowBase = cell * NX;
    for (let cx = 0; cx < NX; cx += 1, idx += 1) {
      if (colOut[cx] === 0) {
        mask[idx] = obstacles[rowBase + colCell[cx]] === 1 ? 0 : 1;
      }
    }
  }
  return mask;
}

// ---- 单段 A* ----

/**
 * 在栅格上找从焊盘 from 到焊盘 to 的一段路径。
 * `free` 是 buildFreeMask 的结果（本函数会临时把起点/终点格改成可走，退出前原样改回）。
 * 返回 { cells } 或 { blockedAt }（可行时必带 cells；不可行时给出"目标焊盘与最近可达格的中点"）。
 */
function findPath(grid, from, to, free) {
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
  const touched = shared.touched;

  // 复用前只重置上一段搜索写过的状态（不再对 4 状态/格的整表做 fill）。
  const staleCount = shared.touchedCount;
  for (let i = 0; i < staleCount; i += 1) {
    const state = touched[i];
    gScore[state] = G_UNVISITED;
    parent[state] = -1;
  }
  let tc = 0;

  // 起点、终点格先按焊盘自身放行（焊盘已确认不在障碍上），这样末列格心越过 maxX
  // 的极小概率情形不会误报 BLOCKED。掩码是本次预测共享的，退出前必须原样改回。
  const startIdx = sy * NX + sx;
  const goalIdx = gy * NX + gx;
  const savedStart = free[startIdx];
  const savedGoal = free[goalIdx];
  free[startIdx] = 1;
  free[goalIdx] = 1;

  // ---- 扁平二叉堆（闭包捕获三张表与 heapSize，热路径无属性查找）----
  let heapF = shared.heapF;
  let heapTie = shared.heapTie;
  let heapState = shared.heapState;
  let heapSize = 0;

  function heapPush(state, f, tie) {
    const end = heapSize; // 插入点：堆大小必须按"插入前的长度 + 1"推进
    let i = end;
    if (i >= heapF.length) {
      // 倍增扩容：三张表一起换，容量只增不减，跨搜索复用。
      const cap = heapF.length * 2;
      const nextF = new Float64Array(cap);
      const nextTie = new Int32Array(cap);
      const nextState = new Int32Array(cap);
      nextF.set(heapF);
      nextTie.set(heapTie);
      nextState.set(heapState);
      heapF = shared.heapF = nextF;
      heapTie = shared.heapTie = nextTie;
      heapState = shared.heapState = nextState;
    }
    // 上浮：与旧实现的 entryLess 同义（key < parent 才继续，等价才停）。
    while (i > 0) {
      const p = (i - 1) >> 1;
      const pf = heapF[p];
      if (f > pf || (f === pf && tie >= heapTie[p])) break;
      heapF[i] = pf;
      heapTie[i] = heapTie[p];
      heapState[i] = heapState[p];
      i = p;
    }
    heapF[i] = f;
    heapTie[i] = tie;
    heapState[i] = state;
    // 注意：上浮会挪动元素，最终落点 i 可能远小于插入点；堆大小只按插入前长度 +1 推进。
    heapSize = end + 1;
  }

  function heapPop() {
    const top = heapState[0];
    const n = heapSize - 1;
    if (n === 0) {
      heapSize = 0;
      return top;
    }
    // 末项搬到堆顶后下沉（"挖洞"写法：先拿在手里，比一次挪一格，比交换少一半写）。
    const lastF = heapF[n];
    const lastTie = heapTie[n];
    const lastState = heapState[n];
    const half = n >> 1;
    let i = 0;
    while (i < half) {
      let child = i * 2 + 1;
      const right = child + 1;
      if (right < n) {
        const rf = heapF[right];
        const cf = heapF[child];
        if (rf < cf || (rf === cf && heapTie[right] < heapTie[child])) child = right;
      }
      const cf = heapF[child];
      if (lastF < cf || (lastF === cf && lastTie < heapTie[child])) break;
      heapF[i] = cf;
      heapTie[i] = heapTie[child];
      heapState[i] = heapState[child];
      i = child;
    }
    heapF[i] = lastF;
    heapTie[i] = lastTie;
    heapState[i] = lastState;
    heapSize = n;
    return top;
  }

  // 起点：四个方向各放一个 g=0 的状态，首步不付折向罚。
  // 并列键 = (cx*NY + cy)*4 + dir，与 (cx, cy, dir) 字典序同序。
  const startBase = (sy * NX + sx) << 2;
  const startH = SCALE * (Math.abs(sx - gx) + Math.abs(sy - gy));
  const startTie = (sx * NY + sy) << 2;
  for (let dir = 0; dir < 4; dir += 1) {
    const state = startBase + dir;
    gScore[state] = 0;
    touched[tc] = state;
    tc += 1;
    heapPush(state, startH, startTie + dir);
  }

  // "离目标格最近的已闭合格"：NO_PATH 时用它求 blockedAt。并列按 (cx, cy) 取小。
  let bestCx = sx;
  let bestCy = sy;
  let bestD2 = (sx - gx) * (sx - gx) + (sy - gy) * (sy - gy);
  let goalState = -1;

  while (heapSize > 0) {
    const state = heapPop();
    const g = gScore[state];
    if (g < 0) continue; // 已闭合
    gScore[state] = -g - 1; // 标记闭合（负值编码），g 本身保留可读

    const cellIndex = state >> 2;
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

    const prevDir = state & 3;

    for (let dir = 0; dir < 4; dir += 1) {
      const nx = cx + DIR_X[dir];
      const ny = cy + DIR_Y[dir];
      if (nx < 0 || nx >= NX || ny < 0 || ny >= NY) continue;
      const nidx = ny * NX + nx;
      if (free[nidx] === 0) continue;

      const nextState = (nidx << 2) | dir;
      const prevG = gScore[nextState];
      if (prevG < 0) continue; // 已闭合

      const nextG = g + STEP_COST + (dir === prevDir ? 0 : TURN_COST);
      if (nextG < prevG) {
        if (prevG === G_UNVISITED) {
          touched[tc] = nextState;
          tc += 1;
        }
        gScore[nextState] = nextG;
        parent[nextState] = state;
        heapPush(
          nextState,
          nextG + SCALE * (Math.abs(nx - gx) + Math.abs(ny - gy)),
          ((nx * NY + ny) << 2) | dir,
        );
      }
    }
  }

  // 恢复共享掩码与 touched 记账（无论走哪条返回路径都要执行）。
  free[startIdx] = savedStart;
  free[goalIdx] = savedGoal;
  shared.touchedCount = tc;

  if (goalState < 0) {
    const world = grid.toWorld(bestCx, bestCy);
    return { blockedAt: [(to.x + world[0]) / 2, (to.y + world[1]) / 2] };
  }

  const cells = [];
  let cursor = goalState;
  while (cursor !== -1) {
    const cellIndex = cursor >> 2;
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

function predictOneNet(grid, net, maskHolder) {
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

  // 自由格掩码懒建：只有真要跑搜索时才建，SINGLE_PAD / BLOCKED 早退不做整板扫描。
  if (maskHolder.mask === null) {
    maskHolder.mask = buildFreeMask(grid);
  }
  const free = maskHolder.mask;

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
    const segment = findPath(grid, pads[tip], pads[next], free);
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
  // 这条早退必须留在任何 `grid.*` 访问之前（test 3 用一调用就抛的 spy grid 锁住它）。
  if (netList.length > limit) {
    return {
      feasible: false,
      perNet: netList.map((net) => ({ name: net.name, ok: false, cause: 'TOO_MANY_NETS' })),
    };
  }

  if (grid instanceof Grid && Object.getPrototypeOf(grid) === Grid.prototype) {
    const accelerated = native.predictNets({ grid, nets: netList });
    if (accelerated) return accelerated;
  }

  // 掩码容器：本次预测内共享（同一栅格上所有网络段的自由格是同一份）。
  const maskHolder = { mask: null };
  const perNet = netList.map((net) => predictOneNet(grid, net, maskHolder));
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
    if (tracks[i].netName) {
      lockedCount += 1;
    } else {
      netlessCount += 1;
    }
  }

  const accelerated = native.buildObstacles(grid, { tracks, vias, components });
  if (accelerated) {
    grid.obstacles = accelerated;
    return { grid, lockedCount, netlessCount };
  }

  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i];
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
