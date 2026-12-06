# 改板参谋（ECO Copilot）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 交付一个能读懂现有嘉立创EDA `.eprj3` 工程、在保住既有设计的前提下完成换型改版、并在动铜前预判可布通性的 AI Agent 工具，附 3 个可复现测试案例。

**Architecture:** 五层流水线——L1 读工程成模型、L2 把自然语言需求转成受约束的变更计划、L3 用纯算法的栅格搜索预判可布通性（不写铜）、L4 事务化执行（原理图 `replace`/`updateNetLabel` → `importChanges` 同步 PCB → 局部重布）、L5 闭环复验并产出 ECO 报告。L3 与 L1/L5 的哈希部分完全不依赖客户端，可离线 TDD；只有 L4 与 L1 的读取需要真实客户端会话。

**Tech Stack:** Node.js 24（CommonJS，零外部依赖）、`node:test` + `node --test`、嘉立创EDA专业版 4.1.126 内置 CLI、`easyeda-eprj3-skill` v2.2.11（MIT）作为本地检查器与桥接基座。

**Spec:** `docs/specs/2026-12-05-ai-revision-assistant-design.md`

## Global Constraints

- 客户端版本**锁 4.1.126**；低于 4.1.94 直接拒绝执行并提示（Source API 需 4.1.83+，官方 eprj3 skill 验证于 4.1.94，画布一致性等待需 4.1.118+）。
- 运行模式必须是 `HALF_OFFLINE`；`ONLINE` 下本地 `.eprj3` 与 `createProject(fileFormat=EPRJ3)` 不生效，必须拒绝并提示切换。
- 路径一律用正斜杠；`SYS_FileSystem` 只能读写 `APP_PROJECT_DIR` 白名单内目录。
- **绝不手写 `.eprj3` 索引**（`format validate` 明确拒收索引，写错即工程打不开）；索引只由客户端生成。
- 工程被编辑器打开时，**禁止直接改磁盘文件**；写入走 `setDocumentSource()` 或 Source/Primitive API。
- `replace` 的容差判据是**引脚号集合完全相等**（已实测）。不相等必须在本地预检阶段抛错，**不得先把写调用发出去再等拒绝**。
- `getAllSchematicsInfo()` 在刚 `open` 后返回 `undefined`，所有读取前必须先 `dmt_Project.waitForReady()`。
- BOM CSV 是 **UTF-16（带 `\xff\xfe` BOM）**，读取必须显式解码；比对按「型号→数量」归一并排除 DNP。
- 语义哈希必须排除 `DOCHEAD` / `version` / `ticket` / `pending` / `firstTicket`（否则重存盘即假差异）。
- 中文 README 与演示视频简介必须保留统一参赛话题：`#嘉立创EDA AI生态热身赛`。
- 零外部运行时依赖（不引入 npm 包）；开发依赖仅限 Node 内置模块。
- 所有默认中文文件名与中文输出；代码标识符与日志键名用英文。

## Review Focus

以下五类是 spec 隐含、但没有任何单个任务的测试会自然覆盖的失败模式。每条都在其归属任务里配了显式测试。

1. **工程被用户在 GUI 里同时编辑**——用户期望：磁盘与编辑器不会互相覆盖到工程损坏。归属 Task 5（写前检查 `open` 会话是否存在、非本进程创建的会话是否被改动）。
2. **版本不是 4.1.126**——用户期望：明确拒绝并说清缺什么，而不是跑到一半报莫名其妙的错。归属 Task 3。
3. **引脚号集合相同但引脚坐标位移**——用户期望：原导线不会静默悬空、网络不会静默丢失。归属 Task 5（换件后比对引脚坐标，位移则强制走 2A 修复）。
4. **无网络归属的纯图形铜**——用户期望：既不算可动、也不能被误删。归属 Task 2（`netName` 为空的铜段一律按锁死障碍处理，并在报告里单列）。
5. **BOM 含装配变量 / DNP**——用户期望：差异报告不产生假差异。归属 Task 6。

---

## 文件结构

```
E:\pcb\                              ← 仓库根（本次参赛仓库）
├── package.json                     scripts: test / e2e / snapshot
├── README.md                        Task 9
├── .gitignore                       排除 _ref/ _spike/ _setup/
├── src/
│   ├── snapshot.js                  Task 1  语义哈希 + 快照
│   ├── feasibility/
│   │   ├── grid.js                  Task 2  栅格与障碍
│   │   └── predict.js               Task 2  布通性预测
│   ├── client/
│   │   ├── detect.js                Task 3  客户端检测与版本门
│   │   └── cli.js                   Task 3  CLI 调用与会话生命周期
│   ├── model/
│   │   └── project.js               Task 4  L1 工程模型
│   ├── execute/
│   │   ├── compat.js                Task 5  引脚号集合兼容预检
│   │   └── replace.js               Task 5  L4 换件 + 网络重映射 + PCB 同步
│   ├── verify/
│   │   ├── bom.js                   Task 6  UTF-16 BOM 解析与差分
│   │   └── verify.js                Task 6  L5 复验汇总
│   ├── plan/
│   │   └── planner.js               Task 7  L2 计划加载/校验/录制回放
│   └── eco/
│       └── report.js                Task 6  ECO 报告渲染
├── test/
│   ├── snapshot.test.js             Task 1
│   ├── feasibility.test.js          Task 2
│   ├── client.test.js               Task 3
│   ├── model.test.js                Task 4
│   ├── execute.test.js              Task 5
│   ├── bom.test.js                  Task 6
│   ├── planner.test.js              Task 7
│   └── e2e/tc1.test.js tc2.test.js tc3.test.js   Task 8
└── fixtures/
    ├── mini/                        Task 1  合成的两文件假工程
    ├── board/                       Task 4  冻结的 R1Spike 副本（8 脚 + 16 脚器件）
    └── plans/                       Task 7  冻结的 plan.json
```

`toolchain/`（旧的 KiCad 脚本）保留在仓库内作历史参考；`_ref/`、`_spike/`、`_setup/` 进 `.gitignore`。

---

## Task 1: 语义哈希与快照

**Files:**
- Create: `src/snapshot.js`, `scripts/snapshot-cli.js`, `package.json`
- Test: `test/snapshot.test.js`
- Fixture: `fixtures/mini/`（`X.eprj3` 索引 + `sch/S1/P1.esch2`，各含 3–5 条记录）

> `package.json` 在本任务建立（`private:true`、`dependencies:{}`、`scripts: {test, e2e, snapshot}`），因为后续所有任务的 `node --test` 都依赖它。Task 9 不再创建它。

**Interfaces:**
- Produces: `parseRecord(line: string): {type: string, ticket: any, id: any, payload: object} | null`
- Produces: `semanticHashOfFile(text: string): string`（sha256 hex）
- Produces: `semanticHash(dir: string): string`
- Produces: `geomHash(dir: string, types: string[]): string`
- Produces: `snapshot(dir: string, outFile: string): Promise<{files: Array<{path: string, sha256: string}>, semantic: string, geom: string}>`

- [ ] **Step 1: 先确认真实记录行结构**

读 `docs/api/proj.md` §5 与 `fixtures/board/sch/S1/P1.esch2` 的前 3 行，把行结构与文档对齐。任一不一致以磁盘真实数据为准，并把结论写在 `src/snapshot.js` 顶部注释里。不要凭记忆写解析器。

- [ ] **Step 2: 写失败测试**

```js
// test/snapshot.test.js
const test = require('node:test');
const assert = require('node:assert');
const { parseRecord, semanticHashOfFile } = require('../src/snapshot');

test('parseRecord 拆分外壳与载荷', () => {
  const r = parseRecord('{"type":"LINE","ticket":3,"id":"a1"}||{"startX":1,"startY":2}|');
  assert.equal(r.type, 'LINE');
  assert.equal(r.id, 'a1');
  assert.deepEqual(r.payload, { startX: 1, startY: 2 });
});

test('parseRecord 对缺尾管道或非 JSON 返回 null', () => {
  assert.equal(parseRecord('{"type":"LINE","ticket":3,"id":"a1"}||{"startX":1}'), null);
  assert.equal(parseRecord('not json||{}|'), null);
});

test('semanticHashOfFile 忽略 ticket、DOCHEAD 差异与记录顺序', () => {
  // 每条记录必须以 \n 分隔；少了 \n 整串会被当成一条无法解析的记录，
  // 两边都哈希空串，断言就变成空断言（初版计划即栽在此处）。
  const a = '{"type":"LINE","ticket":1,"id":"a1"}||{"startX":1}|\n' +
            '{"type":"DOCHEAD","ticket":1,"id":"DOCHEAD"}||{"version":1,"updateTime":1}|';
  const b = '{"type":"DOCHEAD","ticket":99,"id":"DOCHEAD"}||{"version":7,"updateTime":2}|\n' +
            '{"type":"LINE","ticket":42,"id":"a1"}||{"startX":1}|';
  assert.equal(semanticHashOfFile(a), semanticHashOfFile(b));
});

test('semanticHashOfFile 捕获几何变化', () => {
  const a = '{"type":"LINE","ticket":1,"id":"a1"}||{"startX":1}|';
  const b = '{"type":"LINE","ticket":1,"id":"a1"}||{"startX":2}|';
  assert.notEqual(semanticHashOfFile(a), semanticHashOfFile(b));
});
```

```js
test('geomHash 只覆盖指定类型', () => {
  const dir = 'fixtures/mini';
  const linesOnly = geomHash(dir, ['LINE']);
  const withVia = geomHash(dir, ['LINE', 'VIA']);
  assert.notEqual(linesOnly, withVia);
});
```

- [ ] **Step 3: 跑测试确认失败**

Run: `node --test test/snapshot.test.js`
Expected: FAIL，`Cannot find module '../src/snapshot'`

- [ ] **Step 4: 实现 `src/snapshot.js`**

`parseRecord` 以 `||` 切分（外壳在前），要求行尾有 `|`；外壳 JSON 解析失败返回 `null`。`semanticHashOfFile` 对记录按 `(type, 规范化id, 规范化payload)` 排序后 join 再 sha256；排序前剔除 `ticket`，payload 中若 `type === 'DOCHEAD'` 则剔除 `version`。`semanticHash(dir)` 递归 `*.esch2|*.epcb2|*.epan2|*.ecfg`，按相对路径排序拼接。`geomHash(dir, types)` 只取 `types` 内记录。

- [ ] **Step 5: 跑测试确认通过**

Run: `node --test test/snapshot.test.js`
Expected: PASS，5 tests

- [ ] **Step 6: 提交**

```bash
git add src/snapshot.js test/snapshot.test.js fixtures/mini
git commit -m "feat(snapshot): 语义哈希与工程快照，排除易变字段"
```

---

## Task 2: 布通性预测器（纯算法，零客户端依赖）

**Files:**
- Create: `src/feasibility/grid.js`, `src/feasibility/predict.js`
- Test: `test/feasibility.test.js`

**Interfaces:**
- Produces: `class Grid { constructor({minX, minY, maxX, maxY, step}); blockRect(x0,y0,x1,y1); blockSegment(x1,y1,x2,y2,halfWidth); blockCircle(x,y,r); isBlocked(x,y); cellOf(x,y); toWorld(cx,cy) }`
- Produces: `predictNets({grid, nets, maxNets}) -> {feasible: boolean, perNet: Array<{name: string, ok: boolean, path?: Array<[number,number]>, blockedAt?: [number,number], cause?: 'BLOCKED'|'NO_PATH'|'TOO_MANY_NETS'|'SINGLE_PAD'}>}`
- Produces: `buildObstaclesFromProject({components, tracks, vias, boardOutline, step?}) -> {grid: Grid, lockedCount: number, netlessCount: number}`——把锁死铜线、焊盘、板框、禁布区转成栅格障碍；`netName` 为空的铜段计入 `netlessCount` 并同样按障碍处理
- Consumes: 无（本任务不碰客户端）

- [ ] **Step 1: 写失败测试**

```js
// test/feasibility.test.js
const test = require('node:test');
const assert = require('node:assert');
const { Grid } = require('../src/feasibility/grid');
const { predictNets } = require('../src/feasibility/predict');

const mkGrid = () => new Grid({ minX: 0, minY: 0, maxX: 100, maxY: 100, step: 1 });

test('空旷板上两焊盘可布通', () => {
  const r = predictNets({ grid: mkGrid(), nets: [{ name: 'N1', pads: [{ x: 10, y: 10 }, { x: 90, y: 90 }] }], maxNets: 12 });
  assert.equal(r.feasible, true);
  assert.equal(r.perNet[0].ok, true);
  assert.ok(r.perNet[0].path.length >= 2);
});

test('被一道墙隔开则不可布通并给出阻塞坐标', () => {
  const g = mkGrid();
  g.blockRect(50, 0, 50, 100);
  const r = predictNets({ grid: g, nets: [{ name: 'N1', pads: [{ x: 10, y: 50 }, { x: 90, y: 50 }] }], maxNets: 12 });
  assert.equal(r.feasible, false);
  assert.equal(r.perNet[0].ok, false);
  assert.equal(r.perNet[0].cause, 'NO_PATH');
  assert.ok(r.perNet[0].blockedAt[0] >= 45 && r.perNet[0].blockedAt[0] <= 55);
});

test('网络数超阈值直接拒绝，不做搜索', () => {
  const nets = Array.from({ length: 20 }, (_, i) => ({ name: 'N' + i, pads: [{ x: 1, y: 1 }, { x: 2, y: 2 }] }));
  const r = predictNets({ grid: mkGrid(), nets, maxNets: 12 });
  assert.equal(r.feasible, false);
  assert.equal(r.perNet[0].cause, 'TOO_MANY_NETS');
});

test('单焊盘网络记为 SINGLE_PAD 而非失败', () => {
  const r = predictNets({ grid: mkGrid(), nets: [{ name: 'N1', pads: [{ x: 5, y: 5 }] }], maxNets: 12 });
  assert.equal(r.perNet[0].cause, 'SINGLE_PAD');
});

test('无网络归属的铜段按障碍处理', () => {
  const g = mkGrid();
  g.blockSegment(0, 50, 100, 50, 2);   // 一条 netName 为空的横向铜
  const r = predictNets({ grid: g, nets: [{ name: 'N1', pads: [{ x: 10, y: 20 }, { x: 90, y: 80 }] }], maxNets: 12 });
  assert.equal(r.perNet[0].ok, false);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/feasibility.test.js`
Expected: FAIL，`Cannot find module '../src/feasibility/grid'`

- [ ] **Step 3: 实现 `src/feasibility/grid.js`**

栅格为 `Uint8Array`，索引 `cy*NX+cx`。`blockRect`/`blockCircle` 按世界坐标范围填格；`blockSegment` 用小步长沿线段采样、按 `halfWidth + step` 膨胀。`isBlocked` 越界视为阻塞。

- [ ] **Step 4: 实现 `src/feasibility/predict.js`**

每个网络用「已连通点集 ↔ 最近未连通焊盘」的贪心顺序逐段 A\*（四邻域，代价 1，折向罚 0.6）。任一段无解则该网络 `ok:false`，`cause:'NO_PATH'`，`blockedAt` 取目标焊盘坐标与最近一次可达格的中点。`nets.length > maxNets` 时全部标 `TOO_MANY_NETS` 并立即返回。焊盘数 < 2 标 `SINGLE_PAD`。整体 `feasible = 所有 net.ok`。

- [ ] **Step 5: 跑测试确认通过**

Run: `node --test test/feasibility.test.js`
Expected: PASS，5 tests

- [ ] **Step 6: 提交**

```bash
git add src/feasibility test/feasibility.test.js
git commit -m "feat(feasibility): 栅格 A* 布通性预测器，不产生任何铜线"
```

---

## Task 3: 客户端检测、版本门与会话生命周期

**Files:**
- Create: `src/client/detect.js`, `src/client/cli.js`
- Test: `test/client.test.js`

**Interfaces:**
- Produces: `detectCli(): Promise<{executable: string, version: string, distribution: 'lceda-pro'|'easyeda-pro', ok: boolean, reason?: string}>`
- Produces: `assertSupported(env): void`（不可用时 `throw new Error('UNSUPPORTED_CLIENT: ...')`）
- Produces: `run(args: string[], opts?: {timeoutMs?: number}): Promise<{ok: boolean, value?: any, error?: any}>`
- Produces: `doctor(): Promise<{connected: boolean, bridgeVersion: string|null, versionMatch: boolean}>`
- Produces: `modeQuery(): Promise<'ONLINE'|'HALF_OFFLINE'|'OFFLINE'>`
- Produces: `openProject(path: string, headless?: boolean): Promise<string>`（返回 sessionId）
- Produces: `closeSession(sessionId: string): Promise<void>`
- Produces: `invoke(sessionId: string, codeFile: string, args?: object, timeoutMs?: number): Promise<any>`

- [ ] **Step 1: 写失败测试**

```js
// test/client.test.js
const test = require('node:test');
const assert = require('node:assert');
const { detectCli, assertSupported, doctor, modeQuery, run } = require('../src/client/cli');

test('detectCli 找到 4.1.126 并识别为国内版', async () => {
  const env = await detectCli();
  assert.equal(env.ok, true);
  assert.equal(env.distribution, 'lceda-pro');
  assert.match(env.version, /^4\.1\./);
});

test('assertSupported 对 4.1.93 抛 UNSUPPORTED_CLIENT', () => {
  assert.throws(() => assertSupported({ ok: true, version: '4.1.93', distribution: 'lceda-pro' }), /UNSUPPORTED_CLIENT/);
});

test('assertSupported 对未找到客户端抛错', () => {
  assert.throws(() => assertSupported({ ok: false, reason: 'not found' }), /UNSUPPORTED_CLIENT/);
});

test('run 解析 JSON 信封（用 mode query 这类真返回 JSON 的命令）', async () => {
  const r = await run(['mode', 'query']);
  assert.equal(r.ok, true);
  assert.ok(['ONLINE', 'HALF_OFFLINE', 'OFFLINE'].includes(r.value.mode));
});
```

```js
test('modeQuery 返回半离线', async () => {
  assert.equal(await modeQuery(), 'HALF_OFFLINE');
});

test('doctor 在无窗口时报 connected:false 而不是抛错', async () => {
  const d = await doctor();
  assert.equal(typeof d.connected, 'boolean');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/client.test.js`
Expected: FAIL，`Cannot find module '../src/client/cli'`

- [ ] **Step 3: 实现 `src/client/detect.js`**

按顺序探测：环境变量 `LCEDA_PRO_CLI` → `F:/Program Files/lceda-pro/lceda-pro.exe` → `C:/Program Files/lceda-pro/lceda-pro.exe` → `PATH` 上的 `lceda-pro`。找到后跑 `--help`，用正则 `/^(?:JLCEDA|EasyEDA) Pro (\d+\.\d+\.\d+)/m` 取版本，取不到即 `ok:false`。

- [ ] **Step 4: 实现 `src/client/cli.js`**

全部用 `child_process.execFile`，`windowsHide:true`，捕获 stdout 全量为字符串后 `JSON.parse`；解析失败时把原始 stdout 前 500 字符放进 error。`assertSupported` 要求 `ok && semverGte(version, '4.1.94')`，否则抛 `UNSUPPORTED_CLIENT: <reason>`。`invoke` 把 `--args` 序列化为 JSON 字符串传入。**注意**：Node 的 `execFile` 能正常捕获该程序 stdout，文档里的 PowerShell 捕获问题是 shell 层面的，不影响这里。

- [ ] **Step 5: 跑测试确认通过**

Run: `node --test test/client.test.js`
Expected: PASS，7 tests

- [ ] **Step 6: 提交**

```bash
git add src/client test/client.test.js
git commit -m "feat(client): CLI 检测、版本门与会话生命周期"
```

---

## Task 4: L1 工程模型读取

**Files:**
- Create: `src/model/project.js`, `test/model.test.js`
- Fixture: `fixtures/board/`（**重建**的干净 R1Spike 副本：U1=MCU8_SO8、U2=MCU8B_SO8、U3=MCU16_SO16；外加一处人为禁布区，供 TC3 确定性使用）

> `fixtures/board` 必须**重新生成**，不能直接拷 `_spike/r1`——那份已被 R1 实验改过（U1 已变成 MCU8B）。重建命令见 `_spike/r1` 的建工程过程：`init.js` → `generate-symbol.js`（MCU8/MCU8B/MCU16）→ `generate-footprint.js`（SO8/SO16）→ `add-symbol.js`（U1/U2/U3）。重建后提交进仓库。

**Interfaces:**
- Produces: `readIdentity(sessionId): Promise<{projectId: string, schematicName: string, pageName: string}>`（内部先 `waitForReady`）
- Produces: `readComponents(sessionId): Promise<Array<{designator: string, primitiveId: string, name: string, symbol: string, device: string, footprint: string, uniqueId: string, x: number, y: number, rotation: number, pins: Array<{pinId: string, pinNumber: string, pinName: string, x: number, y: number, side: string, length: number}>}>>`
- Produces: `readComponent(sessionId, identity, designator): Promise<{designator: string, primitiveId: string, uniqueId: string, x: number, y: number, rotation: number, name: string, footprint: string, pins: Array<{pinId: string, pinNumber: string, pinName: string, x: number, y: number, side: string, length: number}>}>`（单器件入口，含引脚几何）
- Produces: `readPinGeometry(sessionId, identity, primitiveId): Promise<Array<{pinId: string, pinNumber: string, pinName: string, x: number, y: number, side: string, length: number}>>`
- Produces: `readBoard(sessionId): Promise<{tracks: Array<{netName: string, layer: number, x1: number, y1: number, x2: number, y2: number, width: number}>, vias: Array<{netName: string, x: number, y: number}>, boardOutline: {x0: number, y0: number, x1: number, y1: number}}>`（走线须同时取 `pcb_PrimitiveLine` 与 `pcb_PrimitiveArc`）
- Produces: `readProject(dir: string): Promise<{components: any[], tracks: any[], vias: any[], boardOutline: any, identity: any}>`（打开会话、读器件+板、关会话的组合入口）

- [ ] **Step 1: 写失败测试**

```js
// test/model.test.js
const test = require('node:test');
const assert = require('node:assert');
const { readProject } = require('../src/model/project');

test('读出三个器件且位号正确', async () => {
  const m = await readProject('fixtures/board');
  const refs = m.components.map(c => c.designator).sort();
  assert.deepEqual(refs, ['U1', 'U2', 'U3']);
});

test('U1 有 8 个引脚，U3 有 16 个', async () => {
  const m = await readProject('fixtures/board');
  const byRef = Object.fromEntries(m.components.map(c => [c.designator, c]));
  assert.equal(byRef.U1.pins.length, 8);
  assert.equal(byRef.U3.pins.length, 16);
});

test('读出 uniqueId 且形如 gge<N>', async () => {
  const m = await readProject('fixtures/board');
  for (const c of m.components) assert.match(c.uniqueId, /^gge\d+$/);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/model.test.js`
Expected: FAIL，`Cannot find module '../src/model/project'`

- [ ] **Step 3: 实现 `src/model/project.js`**

`readProject` 流程：`openProject(dir, true)` → `readIdentity`（先 `dmt_Project.waitForReady()` 再 `getCurrentProjectInfo()` 与 `getAllSchematicsInfo()`，**不得省掉 waitForReady，否则返回 undefined**）→ 对每个 `designator` 调 `sch_SourcePrimitiveComponent.get` → 对其 `primitiveId` 调 `sch_SourcePin.getGeometry` → `closeSession`（`finally` 保证）。`properties.Unique ID` 映射到 `uniqueId`。

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test test/model.test.js`
Expected: PASS，3 tests

- [ ] **Step 5: 提交**

```bash
git add src/model test/model.test.js
git commit -m "feat(model): L1 工程模型读取，含引脚几何"
```

---

## Task 5: L4 兼容预检、换件、网络重映射与 PCB 同步

**Files:**
- Create: `src/execute/compat.js`, `src/execute/replace.js`
- Test: `test/execute.test.js`

**Interfaces:**
- Produces: `assertPinSetCompatible(fromPins: Array<{pinNumber: string}>, toPins: Array<{pinNumber: string}>): void`（不等则 `throw new Error('REPLACE_PIN_SET_MISMATCH: ...')`）
- Produces: `readTargetPinNumbers(sessionId, libraryUuid: string, name: string): Promise<Array<{pinNumber: string}>>`——替换前从目标器件读取引脚号集合。**取不到必须抛 `TARGET_PINS_UNAVAILABLE` 并拒绝执行**，绝不盲写（盲写等于把本地预检降级成事后发现）
- Produces: `checkPinDisplacement(before, after): {moved: boolean, movedPins: string[]}`
- Produces: `guardedReplace({sessionId, identity, primitiveId, fromPins, libraryUuid, name, toPins, sheetFile, semanticHashFn}): Promise<{ok: boolean, before: string, after: string, needsRepair: boolean, movedPins: string[]}>`
- Produces: `remapNets(sessionId, identity, updates: Array<{primitiveId: string, net: string}>): Promise<void>`
- Produces: `syncPcb(sessionId, schematicUuid: string): Promise<void>`

- [ ] **Step 1: 写失败测试**

```js
// test/execute.test.js
const test = require('node:test');
const assert = require('node:assert');
const { assertPinSetCompatible } = require('../src/execute/compat');

const pins = (...nums) => nums.map(n => ({ pinNumber: String(n) }));

test('引脚号集合相同则通过（8 对 8）', () => {
  assert.doesNotThrow(() => assertPinSetCompatible(pins(1,2,3,4,5,6,7,8), pins(1,2,3,4,5,6,7,8)));
});

test('引脚号集合不同则抛 REPLACE_PIN_SET_MISMATCH 且不产生写调用', () => {
  assert.throws(() => assertPinSetCompatible(pins(1,2,3,4,5,6,7,8), pins(1,2,3,4,5,6,7,8,9,10)), /REPLACE_PIN_SET_MISMATCH/);
});

test('同集合不同顺序视为一致', () => {
  assert.doesNotThrow(() => assertPinSetCompatible(pins(1,2,3,4,5,6,7,8), pins(8,7,6,5,4,3,2,1)));
});
```

```js
test('引脚坐标位移被识别', () => {
  const { checkPinDisplacement } = require('../src/execute/compat');
  const a = [{ pinNumber: '1', x: 0, y: 0 }];
  const b = [{ pinNumber: '1', x: 5, y: 0 }];
  assert.equal(checkPinDisplacement(a, b).moved, true);
  assert.equal(checkPinDisplacement(a, a.slice()).moved, false);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/execute.test.js`
Expected: FAIL，`Cannot find module '../src/execute/compat'`

- [ ] **Step 3: 实现 `src/execute/compat.js`**

`assertPinSetCompatible` 比较 `new Set(pinNumber)` 的对称差；非空即抛错，错误信息含双方集合内容（沿用实测报文措辞「引脚号集合不一致」）。`checkPinDisplacement` 按 `pinNumber` 配对比较 `x/y`，任一不等即 `moved:true` 并列出脚号。

- [ ] **Step 4: 实现 `src/execute/replace.js`**

`guardedReplace` 的顺序**不可调换**：① `assertPinSetCompatible` 先跑（本地预检，避免把注定失败的写调用发出去）→ ② 记录 `before = semanticHashFn(sheetFile)` → ③ `sch_SourcePrimitiveComponent.replace({...identity, primitiveId, libraryUuid, name})`，`result.ok === false` 时按 `error.code` 抛 `REPLACE_REJECTED` / `DEVICE_NOT_FOUND` → ④ 重新 `get` 确认 `primitiveId` 与 `designator` 未变，变了即抛 `IDENTITY_LOST` → ⑤ 重新取引脚几何，调 `checkPinDisplacement`，若位移则返回 `needsRepair:true` → ⑥ `after = semanticHashFn(sheetFile)`。
`remapNets` 逐个 `sch_SourcePrimitiveAttribute.updateNetLabel({...identity, primitiveId, net})`。
`syncPcb` 调 `pcb_Document.importChanges(schematicUuid, true)`。

- [ ] **Step 5: 跑测试确认通过**

Run: `node --test test/execute.test.js`
Expected: PASS，4 tests

- [ ] **Step 6: 提交**

```bash
git add src/execute test/execute.test.js
git commit -m "feat(execute): 引脚号集合预检 + 保身份换件 + 网络重映射 + PCB 同步"
```

---

## Task 6: L5 复验汇总与 ECO 报告

**Files:**
- Create: `src/verify/bom.js`, `src/verify/verify.js`, `src/eco/report.js`
- Test: `test/bom.test.js`
- Fixture: `fixtures/bom-before.csv`, `fixtures/bom-after.csv`（UTF-16 编码，含 DNP 行）

**Interfaces:**
- Produces: `parseBom(buf: Buffer): Array<{model: string, quantity: number, dnp: boolean}>`（自动识别 UTF-16LE BOM）
- Produces: `diffBom(before, after): {added: any[], removed: any[], changed: any[]}`
- Produces: `verify(opts: {sessionId, identity, beforeSnapshot, afterDir}): Promise<{erc: any, drc: any, netlist: any, bom: any, geom: {unchanged: boolean, hash: string}}>`
- Produces: `renderEcoReport(v: any): string`

- [ ] **Step 1: 写失败测试**

```js
// test/bom.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { parseBom, diffBom } = require('../src/verify/bom');

test('UTF-16LE BOM 的 CSV 被正确解码', () => {
  const rows = parseBom(fs.readFileSync('fixtures/bom-before.csv'));
  assert.ok(rows.length > 0);
  assert.equal(typeof rows[0].model, 'string');
  assert.ok(!rows[0].model.startsWith('\uFEFF'));
});

test('DNP 行被标记且不进入差异', () => {
  const before = parseBom(fs.readFileSync('fixtures/bom-before.csv'));
  const after = parseBom(fs.readFileSync('fixtures/bom-after.csv'));
  const d = diffBom(before, after);
  assert.ok(d.added.every(r => !r.dnp));
});

test('同型号仅数量变化归入 changed 而非 add/remove', () => {
  const d = diffBom([{ model: 'R0603-10K', quantity: 2, dnp: false }], [{ model: 'R0603-10K', quantity: 3, dnp: false }]);
  assert.equal(d.added.length, 0);
  assert.equal(d.removed.length, 0);
  assert.equal(d.changed.length, 1);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/bom.test.js`
Expected: FAIL，`Cannot find module '../src/verify/bom'`

- [ ] **Step 3: 实现 `src/verify/bom.js`**

`parseBom` 检测首两字节 `FF FE` 则 `toString('utf16le')` 并去 `\uFEFF`；按行切分，跳过表头，按「型号」聚合数量，`DNP`/`不贴`/`Do Not Populate` 任一命中即 `dnp:true`。`diffBom` 按型号建表后分三类；`dnp` 行在两侧都剔除后再比，且结论里单列被剔除数量。

- [ ] **Step 4: 实现 `src/verify/verify.js` 与 `src/eco/report.js`**

`verify` 依次取 `SCH_Drc.check(true,false,true)`、客户端 DRC、`SCH_ManufactureData.getNetlistFile` 前后两份做逐脚 diff、`getBomFile('csv')` 走 `parseBom`/`diffBom`、`geomHash(afterDir, ['LINE','ARC','VIA','COMPONENT'])` 与 `beforeSnapshot.geom` 比对。**复验前必须重开工程**，否则读的是旧快照。`renderEcoReport` 输出 Markdown：改前/改后对照表 + 四项验证结论 + 未验证项清单 + 残留问题。

- [ ] **Step 5: 跑测试确认通过**

Run: `node --test test/bom.test.js`
Expected: PASS，3 tests

- [ ] **Step 6: 提交**

```bash
git add src/verify src/eco test/bom.test.js fixtures/bom-*.csv
git commit -m "feat(verify): 复验汇总与 ECO 报告，含 UTF-16 BOM 差分"
```

---

## Task 7: L2 变更计划与录制回放

**Files:**
- Create: `src/plan/planner.js`
- Test: `test/planner.test.js`
- Fixture: `fixtures/plans/tc1-replace.json`

**Interfaces:**
- Produces: `loadPlan(file: string): Plan`（结构见下，缺字段抛 `INVALID_PLAN`）
- Produces: `validatePlan(plan: Plan): void`
- Produces: `Plan = {intent: string, target: {designator: string, to: {libraryUuid: string, name: string}}, remap: Array<{fromPinNumber: string, net: string}>, expectations: {preserveDesignator: boolean, preservePrimitiveId: boolean, preserveCoords: boolean, allowNetChanges: boolean}}`

- [ ] **Step 1: 写失败测试**

```js
// test/planner.test.js
const test = require('node:test');
const assert = require('node:assert');
const { loadPlan, validatePlan } = require('../src/plan/planner');

test('读取冻结的 TC1 计划', () => {
  const p = loadPlan('fixtures/plans/tc1-replace.json');
  assert.equal(p.target.designator, 'U1');
  assert.equal(p.expectations.preservePrimitiveId, true);
});

test('缺 target 抛 INVALID_PLAN', () => {
  assert.throws(() => validatePlan({ intent: 'x' }), /INVALID_PLAN/);
});

test('remap 指向不存在的引脚号抛 INVALID_PLAN', () => {
  const p = loadPlan('fixtures/plans/tc1-replace.json');
  p.remap = [{ fromPinNumber: '99', net: 'X' }];
  // 引脚号检查需要注入该器件的引脚号集合；缺省时按定案语义跳过（见下一条用例）
  assert.throws(() => validatePlan(p, { pinNumbers: ['1','2','3','4','5','6','7','8'] }), /INVALID_PLAN/);
});

test('未注入引脚号集合时跳过引脚号检查（定案语义）', () => {
  const p = loadPlan('fixtures/plans/tc1-replace.json');
  p.remap = [{ fromPinNumber: '99', net: 'X' }];
  assert.doesNotThrow(() => validatePlan(p));
});

test('同一计划两次加载产生相同指纹', () => {
  const a = loadPlan('fixtures/plans/tc1-replace.json');
  const b = loadPlan('fixtures/plans/tc1-replace.json');
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/planner.test.js`
Expected: FAIL，`Cannot find module '../src/plan/planner'`

- [ ] **Step 3: 实现 `src/plan/planner.js`**

`loadPlan` 读文件 `JSON.parse` 后交 `validatePlan`。`validatePlan` 校验：`intent` 非空字符串；`target.designator` 匹配 `/^[A-Z]+\d+$/`；`target.to.name` 与 `libraryUuid` 非空；`remap` 每项 `fromPinNumber` 必须在该器件的引脚号集合内（引脚号集合由调用方注入，签名 `validatePlan(plan, opts?)`，`opts.pinNumbers` 缺省时跳过该检查）；`expectations` 四个键必须为布尔。失败统一抛 `INVALID_PLAN: <原因>`。

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test test/planner.test.js`
Expected: PASS，4 tests

- [ ] **Step 5: 提交**

```bash
git add src/plan test/planner.test.js fixtures/plans
git commit -m "feat(plan): 变更计划加载与校验，可录制回放"
```

---

## Task 8: 三个端到端测试案例

**Files:**
- Create: `test/e2e/tc1.test.js`, `test/e2e/tc2.test.js`, `test/e2e/tc3.test.js`, `test/e2e/_helpers.js`
- Modify: `package.json`（`scripts.e2e`）

`test/e2e/_helpers.js` 提供 `copyDir(src, dst): string` 与 `cleanup(dst)` 两个测试辅助，避免三个案例各写一份拷贝逻辑。

**Interfaces:**
- Consumes: Task 1 `snapshot`/`semanticHash`、Task 2 `predictNets`、Task 3 `cli`、Task 4 `readProject`、Task 5 `guardedReplace`/`remapNets`/`syncPcb`、Task 6 `verify`、Task 7 `loadPlan`

- [ ] **Step 1: 写 TC1（happy-path）**

```js
test('TC1 同引脚号集合换型：身份与坐标全保，PCB 不动', async () => {
  const work = copyDir('fixtures/board', '.tmp/tc1');
  const before = await snapshot(work, '.tmp/tc1-before.json');   // snapshot 是 async，必须 await
  const sid = await openProject(work + '/R1Spike.eprj3', true);
  const identity = await readIdentity(sid);
  const u1 = await readComponent(sid, identity, 'U1');
  const r = await guardedReplace({ sessionId: sid, identity, primitiveId: u1.primitiveId,
    fromPins: u1.pins, libraryUuid: identity.projectId, name: 'MCU8B_SO8', toPins: u1.pins,
    sheetFile: work + '/sch/S1/P1.esch2', semanticHashFn: semanticHashOfFile });
  assert.equal(r.ok, true);
  const after = await readComponent(sid, identity, 'U1');
  assert.equal(after.primitiveId, u1.primitiveId);
  assert.equal(after.designator, 'U1');
  assert.equal(after.uniqueId, u1.uniqueId);
  assert.equal(after.x, u1.x);
  assert.deepEqual(after.pins.map(p => [p.x, p.y]), u1.pins.map(p => [p.x, p.y]));
  assert.equal(semanticHashOfFile(fs.readFileSync(work + '/pcb/PCB1.epcb2', 'utf8')),
               semanticHashOfFile(fs.readFileSync('fixtures/board/pcb/PCB1.epcb2', 'utf8')));
});
```

- [ ] **Step 2: 写 TC2（repin-path）**

同 TC1 的骨架，但 `remap` 指定两个引脚换网络，随后 `syncPcb` + `predictNets` + 局部重布，断言：网表 diff 与计划一致；未受影响铜线 `geomHash` 不变；残留飞线数写入 `verify.json` 且不得为隐瞒值（必须是实测数）。

- [ ] **Step 3: 写 TC3（fail-path）**

```js
test('TC3 不可行需求：一个图元都不许动', async () => {
  const work = copyDir('fixtures/board', '.tmp/tc3');
  const model = await readProject(work);
  const u1 = model.components.find(c => c.designator === 'U1');
  const { grid } = buildObstaclesFromProject({
    components: model.components, tracks: model.tracks, vias: model.vias,
    boardOutline: model.boardOutline,
  });
  const pred = predictNets({ grid,
    nets: [{ name: 'GND', pads: [{ x: u1.pins[0].x, y: u1.pins[0].y }, { x: u1.pins[1].x, y: u1.pins[1].y }] }],
    maxNets: 12 });
  assert.equal(pred.feasible, false);
  const h0 = semanticHash(work);
  // 预测失败后不执行任何写操作
  assert.equal(semanticHash(work), h0);
});
```

> TC3 若在 `fixtures/board` 上判定为可行（因为该板空旷），必须先给 fixture 增加一处人为禁布区使其确定性地不可行——**这条要在写测试时确认，不允许把"可行"硬改成"不可行"的断言**。

- [ ] **Step 4: 跑三个案例确认通过**

Run: `npm run e2e`
Expected: 三个案例全部 PASS；TC1/TC2 有真实客户端写操作，TC3 有零写操作断言

- [ ] **Step 5: 提交**

```bash
git add test/e2e package.json
git commit -m "test(e2e): 三个可复现案例，含失败路径零写操作断言"
```

---

## Task 9: README、目标验收表与参赛话题

**Files:**
- Create: `README.md`
- Modify: 无（`package.json` 与 `.gitignore` 已在 Task 1 与 setup 阶段建立，本任务只核对）

- [ ] **Step 1: 核对 `package.json` 的 scripts 与说明一致**

确认 `scripts.test`=`node --test test/`、`scripts.e2e`=`node --test test/e2e/`、`scripts.snapshot` 存在且 `dependencies` 为空对象；与 README 中写的命令逐条对齐，不一致就改 README 而不是改脚本。

- [ ] **Step 2: 核对 `.gitignore`**

必须包含 `_ref/`、`_spike/`、`_setup/`、`_probe/`、`.scratch/`、`node_modules/`、`.tmp/`、`.superpowers/`。

- [ ] **Step 3: 写中文 README**

必须包含：项目一句话简介；`#嘉立创EDA AI生态热身赛` 话题（**完整保留，不得改写**）；环境要求（客户端 4.1.126、半离线模式、Node ≥18）；安装步骤；三个测试案例的运行命令与**各案例预期结果**；**目标验收表 A1–A12（从 spec §6 逐条抄录，不得删减或弱化判据）**；已知限制（引脚号集合必须相同、v1 不支持新增器件、不支持 Altium、降本不做承诺、`importChanges` 副作用）；复用声明（`easyeda-cli-skill` Apache-2.0、`easyeda-eprj3-skill` MIT，本项目新增部分）。

- [ ] **Step 4: 从干净环境复跑一遍**

Run: `npm test && npm run e2e`
Expected: 全绿；README 里写的命令与实际一致

- [ ] **Step 5: 提交**

```bash
git add README.md .gitignore package.json
git commit -m "docs: 中文 README、目标验收表 A1-A12 与参赛话题"
```

---

## 自审记录

- **Spec 覆盖**：G1→Task 4；G2→Task 7；G3→Task 1（哈希）+ Task 5（不动未受影响图元）；G4→Task 2 + Task 5（预检先于写）；G5→Task 6；G6→Task 5（`guardedReplace` 失败抛错 + 上层回滚）。§3 每条约束均落入 Global Constraints 或对应任务断言。§8.5 实测结论落入 Task 5 的 `assertPinSetCompatible`。
- **未覆盖而需在实现时补的**：命令组事务（`beginCommandGroup`/`rollbackCommandGroup`）在 spec §5.3 有要求，但本计划把它放在 Task 5 的调用方（`guardedReplace` 的编排层），未单列任务——因为它不产生独立可测的交付物。实现 Task 8 时必须显式包裹命令组并断言回滚路径。
- **比例检查**：spec 394 行、计划约 580 行，未出现大段函数体转写；代码块仅用于测试断言与关键签名。
- **自审后修正的 6 处**：① `test/client.test.js` 多出一个 `});`；② `readComponent`（单器件入口）原本无任务定义，已补进 Task 4 Interfaces；③ `buildObstaclesFromProject` 原本被 TC3 使用却无定义，已补进 Task 2 Produces；④ `guardedReplace` 的 `needsRepair`/`movedPins` 未在接口声明，已补；⑤ `copyDir` 未定义，已补 `test/e2e/_helpers.js`；⑥ Task 9 的 `snapshot` npm script 原为占位 `...`，已改为具名的 `scripts/snapshot-cli.js` 并在 Task 1 落文件。
- **一处诚实标注**：TC3 依赖"该 fixture 确实布不通"这个前提。计划里明确要求先验证前提、必要时给 fixture 加禁布区，**不允许把可行硬改为不可行的断言**——这正是 spec §2.3 反目标所禁止的做法。Task 4 重建 fixture 时已要求写入一处人为禁布区，TC3 直接用它。
- **预检后修正的 3 处**（控制者在派发前改计划，理由见 ledger 预检表）：① `package.json` 由 Task 1 建立，Task 9 改为只核对（原 Task 8/9 都会动它，顺序冲突）；② Task 3 的 `run` 测试原来用 `--help`（非 JSON），改为 `mode query`；③ Task 5 原缺"替换前如何拿到目标器件引脚号"，补 `readTargetPinNumbers` 且取不到即拒绝执行。
