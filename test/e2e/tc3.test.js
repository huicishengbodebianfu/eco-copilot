'use strict';

// TC3（端到端）：布通性预判必须"在动铜之前"给出结论，且**一个图元都不许改**。
//
// TC3 证明的是这条安全性质：**在预测器判"不可行"的前提下，工程零写入、语义哈希不变**
// （以及判不可行时逐网络给出 cause）。它**不**证明"禁布区阻断/绕行"——算法层的 NO_PATH
// 不可行性由 test/feasibility.test.js 的"墙"用例覆盖，两者分工不同，别混为一谈。
//
// 本轮复审确认的两个事实（决定了用例怎么写）：
//   a) buildObstaclesFromProject 会把 components[].pins 每一点都当障碍，而 predictNets
//      的第一条判据是"焊盘自身 isBlocked → BLOCKED"。所以**端点焊盘不得同时进入障碍集**，
//      否则焊盘挡住自己、结论恒为 BLOCKED。本用例因此传 components: []，
//      并由下面那条"契约正控"把这条钉住。
//   b) fixtures/board 的 PCB 上没有任何已放置封装（pcb/PCB1.epcb2 里 COMPONENT 记录 = 0），
//      现有焊盘坐标来自原理图源数据，且全部落在板框外（y∈[-505,-295] vs 板框 y0=-5）；
//      TC3_KEEPOUT 也整块在板框外（y∈[-600,-500]）。所以本夹具上 feasible=false 的实测
//      成因是"端点焊盘在板框外"，不是禁布区。这些量只进 t.diagnostic，不写成断言。
//
// 场景：为一个换件后新增的连接做预判。readBoard() 的契约**不含禁布区**，所以这里把
// fixtures/board/README.md 记录的 TC3_KEEPOUT 矩形显式编码成额外障碍，再交给
// buildObstaclesFromProject —— 这是 TC3 实际生效的那条输入路径（编码器本身有正控）。
//
// 断言：
//   1) predictNets 判不可行（feasible:false），逐网络 ok:false 且 cause 非空；
//   2) 工程的语义哈希与改前一致（一个图元都没动）；
//   3) 运行过程中没有任何写调用（child_process.execFile 记录器 + 逐文件字节哈希）。
//
// 另有两条**不碰客户端**的纯逻辑用例：禁布区编码器正控、端点自挡契约正控。

const test = require('node:test');
const assert = require('node:assert');

const {
  SESSION_TIMEOUT_MS,
  skipUnlessRealSession,
  clientReady,
  waitForIdleCliClient,
  makeTempProject,
  hashTree,
  diffTrees,
  delay,
  openSessionReady,
  closeQuietly,
  resetRecordedCliCalls,
  recordedCliCalls,
  writeCalls,
} = require('./_helpers');

const { readComponents, readBoard } = require('../../src/model/project');
const { predictNets, buildObstaclesFromProject } = require('../../src/feasibility/predict');
const { semanticHash } = require('../../src/snapshot');

// fixtures/board/README.md「人为禁布区」：顶层 layer 1、禁止 TRACK、
// 左下角 (100,-600)，宽 300、高 100 mil → x∈[100,400]、y∈[-600,-500]。
// 磁盘记录里的 "R",100,-500,300,100 是 rectPath 的右上角写法，别拿 -500 当左下角。
const TC3_KEEPOUT = Object.freeze({ x0: 100, y0: -600, x1: 400, y1: -500 });
const TC3_KEEPOUT_NAME = 'TC3_KEEPOUT';
const STEP = 10;

// 把一块矩形禁布区编码成栅格能吃的线路障碍：四条边 + 每 STEP 一条横向扫描线。
// 线宽取 0.001 mil（区域本身的"线宽"是细节，区域语义是"整块不许走线"）；
// 扫描线间距 = STEP，配合 Grid 的 radius = halfWidth + step 保证内部没有空行。
function keepoutTracks(rect, step = STEP) {
  const width = 0.001;
  const tracks = [
    { netName: TC3_KEEPOUT_NAME, layer: 1, x1: rect.x0, y1: rect.y0, x2: rect.x1, y2: rect.y0, width },
    { netName: TC3_KEEPOUT_NAME, layer: 1, x1: rect.x0, y1: rect.y1, x2: rect.x1, y2: rect.y1, width },
    { netName: TC3_KEEPOUT_NAME, layer: 1, x1: rect.x0, y1: rect.y0, x2: rect.x0, y2: rect.y1, width },
    { netName: TC3_KEEPOUT_NAME, layer: 1, x1: rect.x1, y1: rect.y0, x2: rect.x1, y2: rect.y1, width },
  ];
  for (let y = rect.y0 + step; y < rect.y1; y += step) {
    tracks.push({ netName: TC3_KEEPOUT_NAME, layer: 1, x1: rect.x0, y1: y, x2: rect.x1, y2: y, width });
  }
  return tracks;
}

function netOfPads(name, pads) {
  return { name, pads: pads.map((pad) => ({ x: pad.x, y: pad.y })) };
}

// ---------------------------------------------------------------------------
// 纯逻辑（不碰客户端、绝不 skip）：禁布区编码器正控
// ---------------------------------------------------------------------------

test('TC3 编码器正控：禁布区矩形被编码成整块填满的障碍（合成板框）', () => {
  const rect = TC3_KEEPOUT;
  const tracks = keepoutTracks(rect, STEP);

  // 编码外框必须与 README 记录的矩形逐字段一致。
  const xs = tracks.flatMap((track) => [track.x1, track.x2]);
  const ys = tracks.flatMap((track) => [track.y1, track.y2]);
  assert.equal(Math.min(...xs), rect.x0, `TC3 编码器：最小 x 期望 ${rect.x0}，实际 ${Math.min(...xs)}`);
  assert.equal(Math.max(...xs), rect.x1, `TC3 编码器：最大 x 期望 ${rect.x1}，实际 ${Math.max(...xs)}`);
  assert.equal(Math.min(...ys), rect.y0, `TC3 编码器：最小 y 期望 ${rect.y0}，实际 ${Math.min(...ys)}`);
  assert.equal(Math.max(...ys), rect.y1, `TC3 编码器：最大 y 期望 ${rect.y1}，实际 ${Math.max(...ys)}`);

  // 正控：把这块区域放进一个"装得下它"的合成板框，采样点必须整块被挡；
  // 采样点位于矩形外 2×step 以上，必须仍然可走（证明只挡了这块区域）。
  const outline = {
    x0: rect.x0 - 200,
    y0: rect.y0 - 200,
    x1: rect.x1 + 200,
    y1: rect.y1 + 200,
  };
  const { grid } = buildObstaclesFromProject({
    components: [],
    tracks,
    vias: [],
    boardOutline: outline,
    step: STEP,
  });

  const inside = [
    [rect.x0 + 5, rect.y0 + 5],
    [rect.x0 + 5, rect.y1 - 5],
    [rect.x1 - 5, rect.y0 + 5],
    [rect.x1 - 5, rect.y1 - 5],
    [(rect.x0 + rect.x1) / 2, (rect.y0 + rect.y1) / 2],
  ];
  for (const [x, y] of inside) {
    assert.equal(
      grid.isBlocked(x, y),
      true,
      `TC3 编码器失败：禁布区内的点 (${x},${y}) 没有被挡住 —— 显式传入的禁布区形同虚设`,
    );
  }

  const outside = [
    [rect.x0 - 2 * STEP, rect.y0 - 2 * STEP],
    [rect.x1 + 2 * STEP, rect.y0 - 2 * STEP],
    [rect.x0 - 2 * STEP, rect.y1 + 2 * STEP],
    [rect.x1 + 2 * STEP, rect.y1 + 2 * STEP],
  ];
  for (const [x, y] of outside) {
    assert.equal(
      grid.isBlocked(x, y),
      false,
      `TC3 编码器失败：禁布区外的点 (${x},${y}) 被误挡 —— 编码外溢到了区域之外`,
    );
  }
});

// ---------------------------------------------------------------------------
// 契约正控（合成板框，不碰客户端、绝不 skip）
//
// Task 8 复审揪出的坑：buildObstaclesFromProject 把 components[].pins 每一点都当障碍，
// 而 predictNets 的第一条判据是"焊盘自身 isBlocked → BLOCKED"。两者叠加 = 焊盘挡住自己，
// 于是**只要端点也进了障碍集，结论恒为 BLOCKED**，与真实可布通性无关。
// 这条正控用最小合成几何把该契约钉住，也就是 TC3 真会话用例必须传 components: [] 的原因。
// ---------------------------------------------------------------------------

test('TC3 契约正控：端点焊盘同时作为障碍 → 必然 BLOCKED；剔除端点后同一网络可布通', () => {
  const outline = { x0: 0, y0: 0, x1: 400, y1: 200 };
  const padA = { x: 100, y: 100 };
  const padB = { x: 300, y: 100 };
  const nets = [{ name: 'CONTRACT_NET', pads: [padA, padB] }];

  const withPinsAsObstacles = buildObstaclesFromProject({
    components: [{ pins: [padA, padB] }],
    tracks: [],
    vias: [],
    boardOutline: outline,
    step: 10,
  });
  const withoutPins = buildObstaclesFromProject({
    components: [],
    tracks: [],
    vias: [],
    boardOutline: outline,
    step: 10,
  });

  const blocked = predictNets({ grid: withPinsAsObstacles.grid, nets, maxNets: 10 });
  assert.equal(
    blocked.feasible,
    false,
    `TC3 契约正控失败：端点同时作为障碍时，期望必然判不可行，实际 feasible=${blocked.feasible}，perNet=${JSON.stringify(blocked.perNet)}`,
  );
  assert.equal(
    blocked.perNet[0].cause,
    'BLOCKED',
    `TC3 契约正控失败：端点挡住自己时 cause 期望 BLOCKED，实际 ${JSON.stringify(blocked.perNet[0])}`,
  );

  const routable = predictNets({ grid: withoutPins.grid, nets, maxNets: 10 });
  assert.equal(
    routable.feasible,
    true,
    `TC3 契约正控失败：同一块板、同一条网络，把端点从障碍集剔除后应当可布通，实际 ` +
      `feasible=${routable.feasible}，perNet=${JSON.stringify(routable.perNet)}` +
      `（若这里不可行，说明"不可行"不是端点自挡造成的，TC3 的结论需要重写）`,
  );
});

// ---------------------------------------------------------------------------
// 真会话（默认 skip）
// ---------------------------------------------------------------------------

test(
  'TC3 真实工程：predictNets 判不可行、语义哈希不变、无任何写调用',
  { timeout: SESSION_TIMEOUT_MS },
  async (t) => {
    if (skipUnlessRealSession(t)) return;

    const client = await clientReady();
    if (!client.ready) {
      t.skip(`客户端不可用：${client.reason}`);
      return;
    }
    // 整包串行跑时，前面的 TC1/TC2 各自开过 headless 会话；客户端偶尔在切换工程后
    // 短暂"open 成功但 readIdentity 90s 超时"。多等一会儿 + 多给两次重试，
    // 避免把环境抖动报成 TC3 失败（真会话用例本就是 opt-in 的慢用例）。
    await waitForIdleCliClient(120000);
    await delay(1500);

    const project = makeTempProject('tc3');
    const treeBefore = hashTree(project.dir);
    const semanticBefore = await semanticHash(project.dir);

    resetRecordedCliCalls();

    let sessionId = null;
    try {
      const opened = await openSessionReady(project.projectFile, 5);
      sessionId = opened.sessionId;
      const identity = opened.identity;

      const components = await readComponents(sessionId, identity);
      const board = await readBoard(sessionId);

      assert.equal(
        board.tracks.length,
        0,
        `TC3 前提不成立：fixtures/board 的铜线应当为空数组（README 明确说明），实际 ${board.tracks.length} 条`,
      );
      assert.equal(
        board.vias.length,
        0,
        `TC3 前提不成立：fixtures/board 的过孔应当为空数组，实际 ${board.vias.length} 个`,
      );

      // ---- 显式把 TC3_KEEPOUT 作为额外障碍传入（readBoard 的契约不含禁布区）----
      //
      // 契约（Task 8 复审）：**同一次预测中，某网络的端点焊盘不得同时出现在障碍集里。**
      // buildObstaclesFromProject 会把 components[].pins 的每一点标成障碍，而 predictNets
      // 的第一条判据就是"焊盘自身 isBlocked → BLOCKED"；两者叠加会让焊盘挡住自己，
      // 结论恒为 BLOCKED，与真实可布通性无关。
      // 本用例的端点是 U1.1 / U2.1，因此 components 必须传 []（上面的契约正控把这条钉住了）。
      const keepout = keepoutTracks(TC3_KEEPOUT, STEP);
      const shared = {
        components: [],
        vias: board.vias,
        boardOutline: board.boardOutline,
        step: STEP,
      };
      const baseObstacles = buildObstaclesFromProject({ ...shared, tracks: board.tracks });
      const keepoutObstacles = buildObstaclesFromProject({
        ...shared,
        tracks: board.tracks.concat(keepout),
      });

      // ---- 待预判的网络：换件后需要新增的一条连接（取真实焊盘）----
      const byDesignator = new Map(components.map((component) => [component.designator, component]));
      const u1 = byDesignator.get('U1');
      const u2 = byDesignator.get('U2');
      assert.ok(u1 && u2, 'TC3 前提不成立：工程里必须同时有 U1 与 U2');
      const pads = [
        u1.pins.find((pin) => String(pin.pinNumber) === '1'),
        u2.pins.find((pin) => String(pin.pinNumber) === '1'),
      ];
      const nets = [netOfPads('TC3_NET', pads)];

      const prediction = predictNets({ grid: keepoutObstacles.grid, nets, maxNets: 20 });
      assert.equal(
        prediction.feasible,
        false,
        `TC3 失败：predictNets 期望判不可行，实际 feasible=${prediction.feasible}，perNet=${JSON.stringify(prediction.perNet)}`,
      );
      assert.equal(
        prediction.perNet.length,
        nets.length,
        `TC3 失败：逐网络结果数量期望 ${nets.length}，实际 ${prediction.perNet.length}`,
      );
      const first = prediction.perNet[0];
      assert.ok(
        first && first.ok === false,
        `TC3 失败：网络 TC3_NET 期望判为不可布通，实际 ${JSON.stringify(first)}`,
      );
      assert.ok(
        typeof first.cause === 'string' && first.cause.length > 0,
        `TC3 失败：判不可行必须给出非空 cause，实际 ${JSON.stringify(first)}`,
      );

      // ---- 以下只是"当前夹具长什么样"的实测记录：仅进诊断，不作为被测性质的断言 ----
      // 焊盘/禁布区是否在板框外、显式禁布区对栅格有没有影响，都会随夹具改动而变；
      // 把它们写成断言等于把夹具当前的坏状态固化成预期，夹具一修好就红。
      const padOutsideFrame = pads
        .map((pad) => ({
          x: pad.x,
          y: pad.y,
          outside:
            pad.x < board.boardOutline.x0 ||
            pad.x > board.boardOutline.x1 ||
            pad.y < board.boardOutline.y0 ||
            pad.y > board.boardOutline.y1,
        }))
        .filter((pad) => pad.outside);

      const keepoutOutsideFrame =
        TC3_KEEPOUT.y1 < board.boardOutline.y0 ||
        TC3_KEEPOUT.y0 > board.boardOutline.y1 ||
        TC3_KEEPOUT.x1 < board.boardOutline.x0 ||
        TC3_KEEPOUT.x0 > board.boardOutline.x1;

      const gridUnchanged =
        Buffer.compare(
          Buffer.from(baseObstacles.grid.obstacles),
          Buffer.from(keepoutObstacles.grid.obstacles),
        ) === 0;
      const obstaclesAllFree = Buffer.from(keepoutObstacles.grid.obstacles).every((byte) => byte === 0);

      t.diagnostic(
        `TC3 实测：perNet=${JSON.stringify(prediction.perNet)}；` +
          `blockedAt=${JSON.stringify(first && first.blockedAt)}；cause=${JSON.stringify(first && first.cause)}；` +
          `板框=${JSON.stringify(board.boardOutline)}；` +
          `落在板框外的焊盘=${JSON.stringify(padOutsideFrame)}；` +
          `TC3_KEEPOUT 整块在板框外=${keepoutOutsideFrame}；` +
          `显式禁布区对栅格零影响=${gridUnchanged}；` +
          `本用例障碍集全空=${obstaclesAllFree}（components 已传 []，端点不参与障碍）`,
      );
      t.diagnostic(
        'TC3 说明：本次 feasible=false 的成因是"端点焊盘落在板框外（Grid 对板外坐标恒 isBlocked）"，' +
          '不是禁布区阻断；TC3 证明的是"预测器判不可行的前提下，工程零写入、语义哈希不变"这条安全性质。' +
          '禁布区/绕行驱动的 NO_PATH 不可行性由 test/feasibility.test.js 的墙用例覆盖，两者分工不同。',
      );

      // ---- 语义哈希与逐文件字节哈希：一个图元都没动 ----
      const semanticAfter = await semanticHash(project.dir);
      assert.equal(
        semanticAfter,
        semanticBefore,
        `TC3 失败：预判过程不得改动工程，语义哈希期望 ${semanticBefore}，实际 ${semanticAfter}`,
      );

      // ---- 没有任何写调用 ----
      const writes = writeCalls();
      assert.deepEqual(
        writes.map((call) => ({ argv: call.argv, writeHit: call.writeHit })),
        [],
        `TC3 失败：预判过程中出现了写调用：${JSON.stringify(
          writes.map((call) => ({ argv: call.argv, writeHit: call.writeHit })),
        )}`,
      );
      const invokes = recordedCliCalls().filter((call) => call.argv.includes('invoke'));
      assert.ok(
        invokes.length >= 3,
        `TC3 的写调用记录器未被真正使用：期望至少 3 次 invoke（identity/components/board），实际 ${invokes.length}`,
      );

      await closeQuietly(sessionId);
      sessionId = null;
      await delay(2500);

      const treeAfter = hashTree(project.dir);
      const changedFiles = diffTrees(treeBefore, treeAfter);
      assert.deepEqual(
        changedFiles,
        [],
        `TC3 失败：只读预判不该改动工程里的任何文件，实际变了 ${JSON.stringify(changedFiles)}`,
      );
    } finally {
      await closeQuietly(sessionId);
      await delay(1000);
    }
  },
);
