'use strict';

// TC2（端到端）：只改网络归属，不动任何图元几何。
//
// 场景：先在**临时拷贝**上给 U1.1 挂网标 NET_A、给 U2.1 挂网标 NET_B（造前提），
// 再用 remapNets 把这两条网络改名为 NET_C / NET_D，syncPcb 同步，关会话→重开→verify。
// 断言：
//   - 引脚号集合逐位号完全相同（32 脚一个不多一个不少）——"引脚号集合相同"；
//   - 网表差异与计划一致：只有计划里那两个脚从 NET_A/NET_B 变成 NET_C/NET_D，
//     added / removed 为空、beforePins === afterPins；
//   - 未受影响的图元（PCB 的 LINE/ARC/VIA/COMPONENT）geomHash 不变；
//   - 残留飞线数**如实报告实测值**（不省略、不写"通过"）。
//
// 造前提用的是客户端 addNetLabel（写的是临时拷贝，不是 fixtures/board）；
// 被测的写操作只有 remapNets 与 syncPcb。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const {
  SESSION_TIMEOUT_MS,
  skipUnlessRealSession,
  clientReady,
  waitForIdleCliClient,
  makeTempProject,
  delay,
  openSessionReady,
  closeQuietly,
  invokeSource,
} = require('./_helpers');

const { readComponents } = require('../../src/model/project');
const { remapNets, syncPcb } = require('../../src/execute/replace');
const { captureBefore, verify, GEOM_TYPES } = require('../../src/verify/verify');
const { geomHash, snapshot } = require('../../src/snapshot');

const WAIT_PROJECT = `
const sleep = (ms) => new Promise((r) => eda.sys_Timer.setTimeoutTimer('eco-tc2-' + Math.random(), ms, r));
const waitProject = async (timeoutMs) => {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try { await eda.dmt_Project.waitForReady(); } catch (e) { /* 工程切换中，下一轮重试 */ }
    const info = await eda.dmt_Project.getCurrentProjectInfo();
    if (info && info.uuid) return info;
    await sleep(300);
  }
  throw new Error('PROJECT_NOT_READY: ' + timeoutMs + 'ms 内没有读到当前工程信息');
};`;

const ADD_NET_LABEL = `${WAIT_PROJECT}
const info = await waitProject(30000);
const schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
const schematic = schematics[0];
const page = schematic.page[0];
const added = await eda.sch_SourcePrimitiveAttribute.addNetLabel({
  projectId: info.uuid,
  schematicName: schematic.name,
  pageName: page.name,
  net: __CLI__.args.net,
  x: __CLI__.args.x,
  y: __CLI__.args.y,
});
if (!added || added.ok !== true) {
  return {
    ok: false,
    code: (added && added.error && added.error.code) || 'NET_LABEL_ADD_FAILED',
    message: (added && added.error && added.error.message) || '',
  };
}
const persisted = await eda.sch_SourceDocument.waitForPersistReady({ projectId: info.uuid });
// 网表/DRC 这类读模型需要一致性屏障，否则紧跟写入读到的还是旧快照。
try { await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 20000 }); } catch (e) { /* 一致性等待失败不掩盖写结果 */ }
return { ok: true, primitiveId: added.value.primitiveId, net: added.value.net, persisted: !!(persisted && persisted.ok) };
`;

function pinSets(netlist) {
  const groups = {};
  for (const pin of netlist.pins || []) {
    if (!groups[pin.designator]) groups[pin.designator] = [];
    groups[pin.designator].push(String(pin.pinNumber));
  }
  for (const designator of Object.keys(groups)) {
    groups[designator].sort((a, b) => Number(a) - Number(b));
  }
  return groups;
}

function netOf(netlist, designator, pinNumber) {
  const found = (netlist.pins || []).find(
    (pin) => pin.designator === designator && String(pin.pinNumber) === String(pinNumber),
  );
  return found ? found.net : undefined;
}

function sortChanges(changes) {
  return [...changes].sort(
    (a, b) => a.designator.localeCompare(b.designator) || Number(a.pinNumber) - Number(b.pinNumber),
  );
}

test(
  'TC2 remapNets 改两条网络归属：引脚集合不变、网表差异与计划一致、geomHash 不变、飞线数实测',
  { timeout: SESSION_TIMEOUT_MS },
  async (t) => {
    if (skipUnlessRealSession(t)) return;

    const client = await clientReady();
    if (!client.ready) {
      t.skip(`客户端不可用：${client.reason}`);
      return;
    }
    await waitForIdleCliClient();

    const project = makeTempProject('tc2');
    let sessionId = null;

    try {
      const opened = await openSessionReady(project.projectFile);
      sessionId = opened.sessionId;
      let identity = opened.identity;

      // ---- 造前提：两个网标挂在真实引脚上，名字分别是 NET_A / NET_B ----
      const components = await readComponents(sessionId, identity);
      const byDesignator = new Map(components.map((component) => [component.designator, component]));
      const u1 = byDesignator.get('U1');
      const u2 = byDesignator.get('U2');
      assert.ok(u1 && u2, 'TC2 前提不成立：工程里必须同时有 U1 与 U2');

      const pinOf = (component, pinNumber) =>
        component.pins.find((pin) => String(pin.pinNumber) === String(pinNumber));

      const labelA = await invokeSource(project.root, sessionId, ADD_NET_LABEL, {
        net: 'NET_A',
        x: pinOf(u1, '1').x,
        y: pinOf(u1, '1').y,
      });
      const labelB = await invokeSource(project.root, sessionId, ADD_NET_LABEL, {
        net: 'NET_B',
        x: pinOf(u2, '1').x,
        y: pinOf(u2, '1').y,
      });
      assert.equal(
        labelA.ok,
        true,
        `TC2 造前提失败：U1.1 的网标 NET_A 没建成（${labelA.code || ''} ${labelA.message || ''}）`,
      );
      assert.equal(
        labelB.ok,
        true,
        `TC2 造前提失败：U2.1 的网标 NET_B 没建成（${labelB.code || ''} ${labelB.message || ''}）`,
      );

      // ---- 改前快照：此时 U1.1=NET_A、U2.1=NET_B ----
      const beforeSnapshot = {
        ...(await snapshot(project.dir)),
        ...(await captureBefore(sessionId, { identity })),
      };
      assert.equal(
        beforeSnapshot.netlist.available,
        true,
        `TC2 失败：改前网表不可用（${beforeSnapshot.netlist.reason}）`,
      );
      assert.equal(
        netOf(beforeSnapshot.netlist, 'U1', '1'),
        'NET_A',
        `TC2 前提不成立：改前 U1.1 期望属于 NET_A，实际 ${netOf(beforeSnapshot.netlist, 'U1', '1')}`,
      );
      assert.equal(
        netOf(beforeSnapshot.netlist, 'U2', '1'),
        'NET_B',
        `TC2 前提不成立：改前 U2.1 期望属于 NET_B，实际 ${netOf(beforeSnapshot.netlist, 'U2', '1')}`,
      );

      const pinSetsBefore = pinSets(beforeSnapshot.netlist);
      const geomBefore = geomHash(project.dir, GEOM_TYPES);
      const sheetBefore = fs.readFileSync(project.sheetFile, 'utf8');

      // ---- 被测算操作：改两条网络的归属 + 同步 PCB ----
      const plan = [
        { primitiveId: labelA.primitiveId, net: 'NET_C' },
        { primitiveId: labelB.primitiveId, net: 'NET_D' },
      ];
      await remapNets(sessionId, identity, plan);
      await syncPcb(sessionId);

      const geomAfterSync = geomHash(project.dir, GEOM_TYPES);
      assert.equal(
        geomAfterSync,
        geomBefore,
        `TC2 失败：换网络名不得改动 PCB 几何图元（LINE/ARC/VIA/COMPONENT），geomHash ${geomBefore} → ${geomAfterSync}`,
      );

      const sheetAfter = fs.readFileSync(project.sheetFile, 'utf8');
      assert.ok(sheetAfter.includes('NET_C'), 'TC2 失败：图页里找不到改名后的 NET_C（改名没有落盘）');
      assert.ok(sheetAfter.includes('NET_D'), 'TC2 失败：图页里找不到改名后的 NET_D（改名没有落盘）');
      assert.ok(sheetBefore.includes('NET_A'), 'TC2 造前提不成立：改前图页里没有 NET_A');
      assert.ok(
        !sheetAfter.includes('NET_A'),
        'TC2 失败：remapNets 后图页里仍然残留旧网络名 NET_A（改名没有真正落盘）',
      );

      // importChanges 的新图元对网表引擎要重开工程才可见（见 verify() 的 JSDoc）。
      await closeQuietly(sessionId);
      sessionId = null;
      await delay(2500);

      const reopened = await openSessionReady(project.projectFile);
      sessionId = reopened.sessionId;
      identity = reopened.identity;

      const afterNetlist = await captureBefore(sessionId, { identity });
      assert.equal(
        afterNetlist.netlist.available,
        true,
        `TC2 失败：改后网表不可用（${afterNetlist.netlist.reason}）`,
      );

      const result = await verify({
        sessionId,
        identity,
        beforeSnapshot,
        afterDir: project.dir,
      });

      // ---- 断言 1：引脚号集合逐位号完全相同 ----
      const pinSetsAfter = pinSets(afterNetlist.netlist);
      assert.deepEqual(
        pinSetsAfter,
        pinSetsBefore,
        `TC2 失败：改网络归属不得增删引脚，\n期望 ${JSON.stringify(pinSetsBefore)}\n实际 ${JSON.stringify(pinSetsAfter)}`,
      );

      // ---- 断言 2：网表差异与计划一致 ----
      assert.equal(
        result.netlist.available,
        true,
        `TC2 失败：verify 的网表复验不可用（${result.netlist.reason}）`,
      );
      const expectedChanges = sortChanges([
        { designator: 'U1', pinNumber: '1', before: 'NET_A', after: 'NET_C' },
        { designator: 'U2', pinNumber: '1', before: 'NET_B', after: 'NET_D' },
      ]);
      assert.deepEqual(
        sortChanges(result.netlist.changed || []),
        expectedChanges,
        `TC2 失败：网表差异必须与计划一致\n期望 ${JSON.stringify(expectedChanges)}\n实际 ${JSON.stringify(result.netlist.changed)}`,
      );
      assert.deepEqual(
        result.netlist.added,
        [],
        `TC2 失败：改网络归属不应新增网表条目，实际 ${JSON.stringify(result.netlist.added)}`,
      );
      assert.deepEqual(
        result.netlist.removed,
        [],
        `TC2 失败：改网络归属不应删除网表条目，实际 ${JSON.stringify(result.netlist.removed)}`,
      );
      assert.equal(
        result.netlist.beforePins,
        result.netlist.afterPins,
        `TC2 失败：引脚总数必须不变，实际 ${result.netlist.beforePins} → ${result.netlist.afterPins}`,
      );
      assert.equal(
        result.netlist.unchanged,
        false,
        'TC2 失败：两条网络改名后网表不可能 unchanged:true（改名没有生效）',
      );

      // ---- 断言 3：未受影响图元 geomHash 不变 ----
      assert.equal(
        result.geom.available,
        true,
        `TC2 失败：几何哈希不可用（${result.geom.reason}）`,
      );
      assert.equal(
        result.geom.unchanged,
        true,
        `TC2 失败：只改网络归属时几何哈希必须不变，实际 before=${result.geom.beforeHash} after=${result.geom.hash}`,
      );

      // ---- 断言 4：残留飞线数如实报告实测值 ----
      assert.equal(
        result.drc.available,
        true,
        `TC2 失败：PCB DRC 不可用（${result.drc.reason}）`,
      );
      assert.equal(
        result.drc.ratlines.available,
        true,
        `TC2 失败：残留飞线计数不可用（${result.drc.ratlines.reason}）`,
      );
      const ratlineCount = result.drc.ratlines.count;
      assert.equal(
        typeof ratlineCount,
        'number',
        `TC2 失败：残留飞线数必须是实测数字，实际 ${JSON.stringify(ratlineCount)}`,
      );
      assert.equal(
        ratlineCount,
        result.drc.ratlines.clientTotal,
        `TC2 失败：分页累加 ${ratlineCount} 条与客户端 total ${result.drc.ratlines.clientTotal} 条不一致（计数不完整）`,
      );

      t.diagnostic(
        `TC2 实测：网表 ${result.netlist.beforePins} 脚 → ${result.netlist.afterPins} 脚，` +
          `changed=${JSON.stringify(sortChanges(result.netlist.changed || []))}；` +
          `geomHash ${result.geom.hash.slice(0, 12)}… 未变；` +
          `残留飞线实测 ${ratlineCount} 条（分页累加 ${ratlineCount} / 客户端 total ${result.drc.ratlines.clientTotal}，` +
          `页数 ${result.drc.ratlines.pages}，truncated=${result.drc.ratlines.truncated}）`,
      );
    } finally {
      await closeQuietly(sessionId);
      await delay(2000);
    }
  },
);
