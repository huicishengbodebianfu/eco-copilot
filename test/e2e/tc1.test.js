'use strict';

// TC1（端到端）：换件必须"只换功能定义，不换身份"。
//
// 场景：U1 由 MCU8_SO8 换成 MCU8B_SO8（8 脚对 8 脚、同封装 SO8）。
// 断言：
//   - 换件后 primitiveId / designator / uniqueId / x / y / rotation 与 8 个引脚的
//     引脚号 + 坐标全部**逐字段不变**（换的是符号/器件定义，不是图元、不是位置）；
//   - 图页语义哈希**必须变化**（证明换件真的发生了，否则上面那些"不变"毫无意义）；
//   - pcb/PCB1.epcb2 的字节哈希与语义哈希**都不变**（replace 只改原理图，
//     同步 PCB 是 syncPcb 的职责，不属于换件）。
//
// 真会话用例：默认 skip（见 _helpers.skipUnlessRealSession），在 os.tmpdir() 的
// fixture 拷贝上跑，fixtures/board 一个字节都不动。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const {
  SESSION_TIMEOUT_MS,
  cli,
  skipUnlessRealSession,
  clientReady,
  waitForIdleCliClient,
  makeTempProject,
  hashFile,
  delay,
  openSessionReady,
  closeQuietly,
} = require('./_helpers');

const { readComponent } = require('../../src/model/project');
const { guardedReplace } = require('../../src/execute/replace');
const { semanticHashOfFile } = require('../../src/snapshot');

function pinTable(pins) {
  return pins
    .map((pin) => ({ pinNumber: pin.pinNumber, x: pin.x, y: pin.y }))
    .sort((a, b) => Number(a.pinNumber) - Number(b.pinNumber));
}

test(
  'TC1 换件 U1 MCU8_SO8→MCU8B_SO8：身份与引脚坐标不变，PCB 语义哈希不变',
  { timeout: SESSION_TIMEOUT_MS },
  async (t) => {
    if (skipUnlessRealSession(t)) return;

    const client = await clientReady();
    if (!client.ready) {
      t.skip(`客户端不可用：${client.reason}`);
      return;
    }
    await waitForIdleCliClient();

    const project = makeTempProject('tc1');
    const opened = await openSessionReady(project.projectFile);
    const sessionId = opened.sessionId;
    const identity = opened.identity;

    try {
      const before = await readComponent(sessionId, identity, 'U1');
      assert.equal(
        before.name,
        'MCU8_SO8',
        `TC1 前提不成立：U1 期望是 MCU8_SO8，实际是 ${before.name}`,
      );

      const pcbSemanticBefore = semanticHashOfFile(fs.readFileSync(project.pcbFile, 'utf8'));
      const pcbBytesBefore = hashFile(project.pcbFile);
      const sheetSemanticBefore = semanticHashOfFile(fs.readFileSync(project.sheetFile, 'utf8'));

      // 不传 toPins：让 guardedReplace 自己从工程库读目标引脚。
      const result = await guardedReplace({
        sessionId,
        identity,
        primitiveId: before.primitiveId,
        fromPins: before.pins,
        libraryUuid: identity.projectId,
        name: 'MCU8B_SO8',
        sheetFile: project.sheetFile,
      });

      assert.equal(result.ok, true, `TC1 失败：guardedReplace 未成功（ok=${result.ok}）`);
      assert.notEqual(
        result.before,
        result.after,
        `TC1 失败：换件后图页语义哈希必须变化，实际 before=${result.before} after=${result.after}`,
      );
      assert.equal(
        result.needsRepair,
        false,
        `TC1 失败：8 脚对 8 脚、同封装同坐标的换件不应要求修线，实际 needsRepair=${result.needsRepair}`,
      );
      assert.deepEqual(
        result.movedPins,
        [],
        `TC1 失败：换件后不应有引脚位移，实际 movedPins=${JSON.stringify(result.movedPins)}`,
      );

      const after = await readComponent(sessionId, identity, 'U1');

      assert.equal(
        after.primitiveId,
        before.primitiveId,
        `TC1 身份断言失败：primitiveId 期望保持 ${before.primitiveId}，实际 ${after.primitiveId}`,
      );
      assert.equal(
        after.designator,
        before.designator,
        `TC1 身份断言失败：designator 期望保持 ${before.designator}，实际 ${after.designator}`,
      );
      assert.equal(
        after.uniqueId,
        before.uniqueId,
        `TC1 身份断言失败：uniqueId 期望保持 ${before.uniqueId}，实际 ${after.uniqueId}`,
      );
      assert.equal(after.x, before.x, `TC1 身份断言失败：x 期望保持 ${before.x}，实际 ${after.x}`);
      assert.equal(after.y, before.y, `TC1 身份断言失败：y 期望保持 ${before.y}，实际 ${after.y}`);
      assert.equal(
        after.rotation,
        before.rotation,
        `TC1 身份断言失败：rotation 期望保持 ${before.rotation}，实际 ${after.rotation}`,
      );

      // 换件确实生效：器件名（读的是符号名）从 MCU8_SO8 变成 MCU8B。
      assert.equal(
        after.name,
        'MCU8B',
        `TC1 失败：换件后 U1 的符号名期望 MCU8B，实际 ${after.name}（换件可能没生效）`,
      );

      const pinsBefore = pinTable(before.pins);
      const pinsAfter = pinTable(after.pins);
      assert.equal(
        pinsAfter.length,
        pinsBefore.length,
        `TC1 引脚断言失败：引脚数期望保持 ${pinsBefore.length}，实际 ${pinsAfter.length}`,
      );
      assert.deepEqual(
        pinsAfter,
        pinsBefore,
        `TC1 引脚断言失败：引脚号/坐标必须逐字段不变，\n期望 ${JSON.stringify(pinsBefore)}\n实际 ${JSON.stringify(pinsAfter)}`,
      );

      const pcbSemanticAfter = semanticHashOfFile(fs.readFileSync(project.pcbFile, 'utf8'));
      const pcbBytesAfter = hashFile(project.pcbFile);
      assert.equal(
        pcbSemanticAfter,
        pcbSemanticBefore,
        `TC1 失败：replace 只改原理图，PCB 语义哈希必须不变，实际 ${pcbSemanticBefore} → ${pcbSemanticAfter}`,
      );
      assert.equal(
        pcbBytesAfter,
        pcbBytesBefore,
        `TC1 失败：replace 不应改动 pcb/PCB1.epcb2 的字节，实际 ${pcbBytesBefore} → ${pcbBytesAfter}`,
      );

      const sheetSemanticAfter = semanticHashOfFile(fs.readFileSync(project.sheetFile, 'utf8'));
      assert.notEqual(
        sheetSemanticAfter,
        sheetSemanticBefore,
        `TC1 失败：换件必须改动图页，图页语义哈希期望变化，实际前后都是 ${sheetSemanticAfter}`,
      );

      t.diagnostic(
        `TC1 实测：primitiveId=${after.primitiveId} designator=${after.designator} uniqueId=${after.uniqueId} ` +
          `x=${after.x} y=${after.y} 引脚=${pinsAfter.length} 个（坐标全部未变）；` +
          `PCB 语义哈希 ${pcbSemanticAfter.slice(0, 12)}… 未变；图页语义哈希 ${sheetSemanticBefore.slice(0, 12)}… → ${sheetSemanticAfter.slice(0, 12)}…`,
      );
    } finally {
      await closeQuietly(sessionId);
      await delay(2000);
    }
  },
);
