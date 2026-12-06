'use strict';

// TC3（端到端）：布通性预判必须"在动铜之前"给出结论，且**一个图元都不许改**。
//
// 场景：为一个换件后新增的连接做预判。TC3_KEEPOUT 是 fixtures/board 里记录在案、
// 评审可以直接在客户端里复核的禁布区（fixtures/board/README.md「人为禁布区」一节）。
// readBoard() 的契约**不含禁布区**，所以这里把该矩形显式编码成额外障碍，再交给
// buildObstaclesFromProject —— 这是 TC3 实际生效的那条路径。
//
// 断言：
//   1) predictNets 判不可行（feasible:false），并逐网络给出 cause；
//   2) 工程的语义哈希与改前一致（一个图元都没动）；
//   3) 运行过程中没有任何写调用（child_process.execFile 记录器 + 逐文件字节哈希）。
//
// 另有一条**不碰客户端**的纯逻辑用例：验证禁布区矩形确实被编码成"整块填满"的障碍
// （这是 TC3 的编码器正控；没有它，"显式传禁布区"就只是个装饰参数）。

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
    await waitForIdleCliClient();

    const project = makeTempProject('tc3');
    const treeBefore = hashTree(project.dir);
    const semanticBefore = await semanticHash(project.dir);

    resetRecordedCliCalls();

    let sessionId = null;
    try {
      const opened = await openSessionReady(project.projectFile);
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
      const keepout = keepoutTracks(TC3_KEEPOUT, STEP);
      const shared = {
        components,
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
      const first = prediction.perNet[0];
      assert.ok(
        first && first.ok === false,
        `TC3 失败：网络 TC3_NET 期望判为不可布通，实际 ${JSON.stringify(first)}`,
      );

      // 实测原因必须如实记录：本夹具里焊盘落在板框外，Grid 对板外坐标一律 isBlocked。
      // 这不是"禁布区阻断"，绝不能在报告里写成禁布区的功劳。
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

      // 记录"显式传入的禁布区对栅格的实际影响"：矩形整体在板框外时 Grid 会早退，
      // 障碍数组应当一字不差。若将来夹具修好（禁布区进板框内），这条断言会失败并
      // 提醒维护者把 TC3 改写成"禁布区真正阻断"的用例。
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

      t.diagnostic(
        `TC3 实测：perNet=${JSON.stringify(prediction.perNet)}；` +
          `blockedAt=${JSON.stringify(first && first.blockedAt)}；` +
          `板框=${JSON.stringify(board.boardOutline)}；` +
          `落在板框外的焊盘=${JSON.stringify(padOutsideFrame)}；` +
          `TC3_KEEPOUT 整块在板框外=${keepoutOutsideFrame}；` +
          `显式禁布区对栅格零影响=${gridUnchanged}`,
      );

      assert.equal(
        padOutsideFrame.length,
        pads.length,
        `TC3 说明已失效：期望两个焊盘都落在板框外（这才是本次不可行的实测原因），` +
          `实际只有 ${JSON.stringify(padOutsideFrame)} 在板框外。请重新核对夹具几何后再下结论。`,
      );
      assert.equal(
        keepoutOutsideFrame,
        true,
        'TC3 说明已失效：TC3_KEEPOUT 现在落在板框内，请把本用例改写为"禁布区真正阻断走线"的场景' +
          `（矩形 ${JSON.stringify(TC3_KEEPOUT)}，板框 ${JSON.stringify(board.boardOutline)}）`,
      );
      assert.equal(
        gridUnchanged,
        true,
        'TC3 说明已失效：显式传入 TC3_KEEPOUT 后栅格障碍发生了变化 —— 请重写本断言与报告里的结论',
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
