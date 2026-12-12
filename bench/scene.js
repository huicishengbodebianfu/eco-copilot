'use strict';

/**
 * 基准场景（bench 专用，不是 src 的一部分）。
 *
 * 目的：给"性能"一个可重复、可比较的定义。场景全部由确定性 LCG 生成，
 * 不含时间/随机源，因此同一版本两次跑出的基准输入逐字节一致。
 *
 * 尺寸口径对齐真实夹具 `fixtures/board`：板框约 4010 × 3010 mil（4000×3000 + 10mil
 * 板框线宽外扩），默认 step 10 mil —— 即 401 × 301 ≈ 12 万格，这是 Grid 注释里
 * 认可的可用量级。
 */

const { Grid } = require('../src/feasibility/grid');
const { buildObstaclesFromProject } = require('../src/feasibility/predict');

// 确定性 LCG：同一个 seed 永远给出同一串 [0,1)。
function lcg(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

const SMALL_BOARD = { x0: 0, y0: 0, x1: 4010, y1: 3010 };
const LARGE_BOARD = { x0: 0, y0: 0, x1: 8010, y1: 6010 };

/**
 * 造一块"已布铜"的板：一条横向总线 + 若干随机短线 + 过孔。
 * 段宽固定 8 mil，随机源固定 seed，故几何可复现。
 */
function buildProject({ step = 10, outline = SMALL_BOARD, busLines = 25, randomTracks = 220, vias = 90 } = {}) {
  const rand = lcg(0x5eed1234);
  const tracks = [];
  const width = outline.x1 - outline.x0;
  const height = outline.y1 - outline.y0;

  for (let i = 0; i < busLines; i += 1) {
    const y = 260 + (i * (height - 520)) / Math.max(1, busLines - 1);
    tracks.push({
      netName: `BUS${i}`,
      layer: 1,
      x1: 180,
      y1: Math.round(y),
      x2: width - 180,
      y2: Math.round(y),
      width: 8,
    });
  }

  for (let i = 0; i < randomTracks; i += 1) {
    const x1 = 180 + Math.floor(rand() * (width - 360));
    const y1 = 180 + Math.floor(rand() * (height - 360));
    const horizontal = rand() < 0.5;
    const length = 40 + Math.floor(rand() * 420);
    const x2 = horizontal ? Math.min(width - 180, x1 + length) : x1;
    const y2 = horizontal ? y1 : Math.min(height - 180, y1 + length);
    tracks.push({
      netName: rand() < 0.7 ? `N${i}` : null,
      layer: 1 + (i % 2),
      x1,
      y1,
      x2,
      y2,
      width: 8,
    });
  }

  const viaList = [];
  for (let i = 0; i < vias; i += 1) {
    viaList.push({
      x: 200 + Math.floor(rand() * (width - 400)),
      y: 200 + Math.floor(rand() * (height - 400)),
      diameter: 24,
    });
  }

  return { components: [], tracks, vias: viaList, boardOutline: outline, step };
}

/**
 * 在已建好的障碍栅格上挑"自由格"当焊盘，组装成若干网络。
 * 做法：按固定步长扫描格，取格心未被挡的格；焊盘落格心，保证不被自己挡住。
 */
function placeNets(grid, { netCount = 12, padsPerNet = 3 } = {}) {
  const free = [];
  const strideX = 37;
  const strideY = 23;
  for (let cy = 17; cy < grid.NY - 17 && free.length < netCount * padsPerNet; cy += strideY) {
    for (let cx = 13; cx < grid.NX - 13 && free.length < netCount * padsPerNet; cx += strideX) {
      const world = grid.toWorld(cx, cy);
      if (!grid.isBlocked(world[0], world[1])) free.push({ x: world[0], y: world[1] });
    }
  }

  const nets = [];
  let cursor = 0;
  for (let n = 0; n < netCount; n += 1) {
    const pads = [];
    for (let p = 0; p < padsPerNet; p += 1) {
      if (cursor < free.length) {
        pads.push(free[cursor]);
        cursor += 1;
      }
    }
    // 焊盘不够就退化成两脚网络，绝不造出 SINGLE_PAD 的假结论
    if (pads.length >= 2) nets.push({ name: `NET_${n}`, pads });
  }
  return nets;
}

/** 从 project 输入建一次障碍栅格（基准里每次迭代都重跑，故不复用）。 */
function buildGrid(project) {
  return buildObstaclesFromProject(project).grid;
}

/** 合成 .enet 网表 JSON 文本：components × pins，带可复现的网络名。 */
function syntheticNetlist({ components = 60, pins = 8 } = {}) {
  const doc = { components: {} };
  for (let c = 0; c < components; c += 1) {
    const designator = `U${c + 1}`;
    const pinInfoMap = {};
    for (let p = 1; p <= pins; p += 1) {
      pinInfoMap[String(p)] = {
        pinNumber: String(p),
        pinName: `P${p}`,
        net: `NET_${(c * pins + p) % 97}`,
      };
    }
    doc.components[designator] = { props: { Designator: designator }, pinInfoMap };
  }
  return JSON.stringify(doc);
}

/** 合成 BOM（TAB 分隔 + UTF-16LE BOM，对齐本机实测形状）。 */
function syntheticBom({ rows = 260, mutateFrom = null } = {}) {
  const header = [
    'No.',
    'Quantity',
    'Comment',
    'Designator',
    'Footprint',
    'Value',
    'Manufacturer Part',
  ];
  const lines = [header.join('\t')];
  for (let i = 0; i < rows; i += 1) {
    const model = `RC${String(i % 60).padStart(2, '0')}`;
    let quantity = 1 + (i % 4);
    let comment = `${model}_C`;
    if (mutateFrom !== null && i === mutateFrom) {
      quantity += 2;
      comment = `${model}_C_NEW`;
    }
    lines.push(
      [String(i + 1), String(quantity), comment, `R${i + 1}`, 'R0603', '', model].join('\t'),
    );
  }
  return Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from(lines.join('\r\n') + '\r\n', 'utf16le'),
  ]);
}

module.exports = {
  SMALL_BOARD,
  LARGE_BOARD,
  lcg,
  buildProject,
  buildGrid,
  placeNets,
  syntheticNetlist,
  syntheticBom,
};
