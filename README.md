# 改板参谋（eco-copilot）

读嘉立创EDA专业版（EasyEDA Pro）的 `.eprj3` 工程：把换型/换料需求（例如"把 U1 换成 XX"）先在动铜前判布通性，再以最小扰动执行，最后产出一份可复核的 ECO 报告。

**#嘉立创EDA AI生态热身赛**　**#嘉立创EDA CLI API AI硬件开发工具生态热身赛**　**#嘉立创EDA AI驱动硬件开发工具生态热身赛**

## 1. 它解决什么问题

改版场景：一块已经画好、已经布好铜、甚至已经投过板的工程，要换主控或换替代料。真正的痛点不是"不会画"，而是两件事：

- **不敢动**。换一个器件会牵动引脚网络、铜线避让、ERC/DRC。改错一处可能整板返工，而风险在动手那一刻无法量化。
- **说不清改了什么**。改完没有对照，评审、同事、半年后的自己都要重新推断"这次到底动了哪些图元、网表差在哪、有没有碰不该碰的铜"。

本项目的输出对准这两点：动工前给出"这么换布得通/布不通"的结论与理由；动工时只动必须动的图元；动工后给出改前/改后对照与**未验证项**，而不是一句"已完成"。

形态要说清：v1 是**库 + 测试**形态，还没有统一 CLI 入口。读取 / 规划 / 预判 / 执行 / 复验 / 报告各层由测试案例驱动串联，唯一的用户级脚本是 `scripts/snapshot-cli.js`（快照与语义哈希）。

## 2. 定位：不是通用自动布线器

EasyEDA Pro 4.1.126 已内置 rip-up & reroute、`RoutingNets`、`keepExisting` 这类布线能力。本项目不与它竞争，也不重写布线器。

本项目做它不做、或不该由它做的两件事：

1. **动工前的布通性预判**——只算不写。用栅格 + 障碍集判定"这组网络在当前几何下还布得通吗"。设计上判不可行就不动铜；但 v1 **没有**把预判接入执行链（`src/execute/**` 不依赖 `src/feasibility/**`，`predictNets` 目前只被测试调用），TC3 证明的是"该次运行零写调用、语义哈希不变"，不是"系统在写入前自动拦截"。
2. **最小扰动的改版执行**——换型、网络改接，做完逐字段核对身份、语义哈希与网表差分，并如实报告复验局限。

一句话边界：它回答"该不该动、动了会怎样"；**布线由客户端/用户完成**——v1 不调用任何布线引擎（`src/` 里没有 `autoRouting` / `RoutingNets` / `keepExisting` / `engineConfig` 调用），改版后的铜线增补需要用户在客户端里做（见限制 12）。

## 3. 明确不做（非目标）

对应设计文档 §2.2，逐条保留：

- **不做通用自动布线器。** 这是本设计最重要的一条边界。
- **不做自动布局。** 官方口径已明确"自动布局仍然禁用"，本项目遵守。
- **不做从零生成整板。** 已有官方 `easyeda-eprj3-skill` 覆盖，重复即无价值。基线测试板由官方工具生成，仅作测试夹具，不计入成果。
- **v1 不含"新增器件 / 加接口"。** 放置器件、绑定封装、BOM 增项会正面撞上"不做自动布局"，工作量是另一个量级。v1 专注换型改版，加器件留待 v2。
- **v1 不含"引脚号集合不同"的换型。** `replace` 的容差判据是引脚号集合完全相等，脚数不同会 `REPLACE_REJECTED`；此时只能走"删了重建"，而重建会重排 `Unique ID`、切断与 PCB 的器件关联。这是产品边界，不是缺陷。
- **不承诺 SPICE 仿真**（v1 范围外；设计文档 §2.2 已列为非目标）。
- **不支持 Altium 工程导入**（客户端导入支持 KiCad/EAGLE/OrCAD/Allegro/PADS/Ltspice，不含 Altium）。
- **v1 只做一次性模型接入，不做多轮编排。** 变更计划可由模型一次性生成（OpenAI 兼容协议，见 §5「模型接入」），生成结果必须通过 `validatePlan`；不做多轮对话、工具调用循环或 Agent 编排。无 key 时仍可用人工编写或录制回放的计划。

## 4. 环境要求

| 项 | 要求 | 本机实测 |
| --- | --- | --- |
| 客户端 | 嘉立创EDA专业版，**4.1.126** | `F:/Program Files/lceda-pro/lceda-pro.exe`，4.1.126 |
| 客户端路径 | 默认按「`LCEDA_PRO_CLI` 环境变量 → 两个标准安装路径 → `PATH`」顺序探测 | 本机命中标准路径，未设该变量 |
| 运行模式 | **HALF_OFFLINE**（半离线）或 **OFFLINE**（全离线）；`ONLINE` 会被 `openProject` 直接拒绝（`UNSUPPORTED_MODE`） | HALF_OFFLINE |
| Node.js | `>=21.0.0`（`package.json` 的 `engines`） | v24.14.0 |
| 外部依赖 | 无。`dependencies: {}`，不需要 `npm install` | 已核实 |
| Rust（可选） | **只有"重建 wasm 引擎"时才需要**：`cargo` + `wasm32-unknown-unknown`。运行、跑测试都不需要（产物 `src/feasibility/engine.wasm` 随仓库提供） | 1.100.1，本机重建通过 |

**客户端不在默认路径时**（例如装在 `D:` 盘）：用环境变量指定，这是唯一的逃生口；否则程序只会报"未找到 lceda-pro"，看起来像没装。

```powershell
$env:LCEDA_PRO_CLI = "D:/Program Files/lceda-pro/lceda-pro.exe"
```

**为什么锁死 4.1.126**：本文依赖的 beta 接口在 4.1.79 / 93 / 103 上连续变更过。已实测的下限是：Source API 需 4.1.83+、落盘等待需 4.1.106+、画布一致性等待需 4.1.118+，而官方 `easyeda-eprj3-skill` 要求 4.1.94+。版本判定是**三段**：低于 4.1.94 直接拒绝执行，4.1.94–4.1.125 打印警告后继续，≥ 4.1.126 静默通过（见 A11）。

**另一条容易踩的环境约束**：客户端的 `SYS_FileSystem` 只能读写 `APP_PROJECT_DIR` 白名单内的路径（本机为 `C:/Users/sengz/Documents/LCEDA-Pro/projects`）。快照与导出必须落在白名单内，否则写入会被拒绝。这个绝对路径按本机 `config.json` 里的 `APP_PROJECT_DIR` 替换，不要照抄。

## 5. 安装与快速开始

零外部依赖，克隆后即可运行：

```bash
node --version     # 需要 >= 21
npm test           # 单元/集成测试；真会话用例（client / model / execute / bom）默认跳过（见下）
npm run test:real  # 等价命令；门控变量由你自己在 shell 里设（零依赖，不用 cross-env）
npm run e2e        # 端到端：默认只有不碰客户端的正控会跑
```

| script | 实际命令 | 作用 |
| --- | --- | --- |
| `npm test` | `node --test --test-concurrency=1 test/*.test.js` | 单元与集成测试；默认零客户端进程 |
| `npm run test:real` | `node --test --test-concurrency=1 test/*.test.js` | 真会话等价入口；**靠环境变量控制**，脚本里不写死 |
| `npm run e2e` | `node --test --test-concurrency=1 test/e2e/*.test.js` | 三个测试案例 |
| `npm run snapshot` | `node scripts/snapshot-cli.js` | 快照 / 语义哈希 CLI |
| `npm run agent-plan` | `node scripts/agent-plan.js` | 模型接入 CLI：一次性生成变更计划（`--help` 不需要 key） |

### 模型接入（一次性生成变更计划）

给一句自然语言变更意图 + 工程模型摘要，调用一家 OpenAI 兼容端点，产出通过 `validatePlan` 的 `Plan`。一次请求一个计划，不做多轮对话、不做工具调用循环（设计文档 §2.2 对应条已同步）。

**配 key。** key 只从环境变量读，唯一读取处是 `src/agent/plan.js`；不写进仓库、测试、fixture、录制文件、日志或错误信息。`--help` 与默认 `npm test` 都不需要 key。

```powershell
$env:ECO_MODEL_API_KEY = "<你的 key>"
```

**跑一次。**

```powershell
node scripts/agent-plan.js --intent "把 U1 换成 MCU8B_SO8" --pin-numbers 1,2,3 --summary summary.json --out plan.json
# 等价：npm run agent-plan -- --intent "把 U1 换成 MCU8B_SO8" --pin-numbers 1,2,3
```

- `--summary` 是工程模型摘要 JSON（可选，缺省为空摘要）。`--provider` 缺省 `deepseek`；预设还有 `openai` / `moonshot` / `zhipu` / `dashscope` / `doubao` / `hunyuan` / `qianfan`，均按 OpenAI 兼容 chat completions 协议拼接 `{baseUrl}/chat/completions`。`--base-url` / `--model` 可覆盖预设。
- stdout 打印计划 JSON，stderr 打印人读摘要（provider / model / 是否重试过）。
- 首次输出解析失败或 `validatePlan` 不通过时，把**上一次的错误原文**回喂给模型重试一次（`maxRetries` 默认 1）；仍失败抛 `MODEL_VALIDATION_FAILED` / `MODEL_OUTPUT_INVALID`。无 key 时在**发请求前**抛 `MODEL_CONFIG_MISSING`，不消耗网络往返；超时（默认 60s，`AbortSignal.timeout`）归入 `MODEL_HTTP_ERROR` 并在消息里说明是超时。

**录制可复现运行记录。**

```powershell
node scripts/agent-plan.js --intent "把 U1 换成 MCU8B_SO8" --pin-numbers 1,2,3 --record fixtures/agent/recorded-deepseek.json
```

`--record` 写出 `{ provider, model, baseUrl, promptVersion, synthetic, attempts, request, response, plan, createdAt }`；`request` / `response` 不含任何请求头，`baseUrl` 与 `plan` 等字段中若出现 key 都会被替换成 `[REDACTED]`（因此 record 里的 plan 不等于库返回值；库返回值保持原样供调用方使用真实数据）。父目录不存在会自动创建，且用「先写 `.tmp` 再 rename」的原子写，中途失败不留半截 JSON。CLI 的 stdout 与 `--out` 落盘同样先脱敏。

**测试与样例。** `test/agent.test.js` 的 16 条用例全部注入 `fetchImpl` 打桩，默认 `npm test` **零网络请求**。`fixtures/agent/sample-exchange.json` 是同一打桩路径产出的样例，显式标 `"synthetic": true`，**不是真实厂商验证记录**。要拿模型兼容性加分，需用真实 key 按上面的录制命令对每家跑一次并提交记录；本任务没有做这件事，所以 A13 记为「部分达成」。

**默认跑的真实结果**（本机实测，2026-12-06）：

- `npm test` → **166 tests / 143 pass / 0 fail / 23 skipped，exit 0**。23 条 skip 全部来自真会话门控：`test/client.test.js` 7 条（含 `detectCli` 的 `--help` 探测）、`test/model.test.js` 8 条、`test/execute.test.js` 7 条、`test/bom.test.js` 1 条。默认跑**不 spawn 任何客户端进程**：门控先于任何 `detectCli()` / `openProject` / 等待。`test/agent.test.js` 16 条全部打桩，零网络请求；`test/native.test.js` 11 条只做"Rust 引擎与 JS 参考实现逐字节等价"，同样零网络、零 spawn。
- `npm run e2e` → **5 tests / 2 pass / 0 fail / 3 skipped，exit 0**。2 条 pass 是 TC3 的两条不碰客户端的契约正控；3 条 skip 是三个真会话案例。

### 真会话门控（两套变量，互不替代）

```powershell
$env:ECO_REAL_SESSION = "1"   # 启用 e2e 与 test/client、test/model、test/execute 的真会话用例
$env:ECO_VERIFY_REAL  = "1"   # 启用 test/bom.test.js 的真会话用例
npm run test:real             # 两个变量都置 1 后再跑这个入口
```

- `ECO_REAL_SESSION` 管 e2e 与 `client` / `model` / `execute` 三个集成文件；`ECO_VERIFY_REAL` 只管 `test/bom.test.js`。只设一个，另一个文件的用例仍会 skip。
- `npm run test:real` 不替你在脚本里设变量：`package.json` 零依赖，Windows 下没有 `cross-env`，只能先 `$env:` 再运行；该脚本与 `npm test` 的命令等价。
- 真会话用例会占用本机唯一一个 EDA 客户端。`npm test` / `npm run test:real` 都已带 `--test-concurrency=1`（测试文件串行），但建议仍然一次只跑一个真会话文件（例如 `$env:ECO_REAL_SESSION="1"; node --test test/e2e/tc1.test.js`），否则易撞共享客户端争用，报 `readIdentity REQUEST_TIMEOUT`。
- **默认 `npm test` 零 spawn 是有条件的**：只在不设门控变量时成立（门控先于任何 `detectCli()` 调用）。设了 `ECO_REAL_SESSION=1`，`detectCli()` 的 `--help` 探测与真会话都会按需拉起客户端。

## 6. 三个测试案例

三个案例都跑同一份冻结夹具，不调用任何模型（录制回放）：工程夹具在 `fixtures/board/`；唯一的冻结计划文件 `fixtures/plans/tc1-replace.json` 只被 `test/planner.test.js` 读取，用于覆盖计划加载与校验。这样同一份输入的指纹逐次一致，哈希类断言才有意义。

### TC1 — 换型（happy path）

- **场景**：U1 `MCU8_SO8` → `MCU8B_SO8`。引脚号集合相同、引脚坐标无位移，引脚重映射为空。TC1 **直接调用执行层**（`guardedReplace`，目标器件名硬编码为 `MCU8B_SO8`），不经过 `fixtures/plans/` 里的计划文件。
- **运行**：`$env:ECO_REAL_SESSION="1"; node --test test/e2e/tc1.test.js`
- **预期结果**：`replace` 一次通过；primitiveId、位号、`Unique ID`、坐标逐字段不变；PCB 语义哈希不变。实测耗时约 269s。
- **证明了什么**：A2 身份保持（逐字段断言）。
- **没证明什么**：ERC/DRC 的"通过"结论——没有改前基线，无法区分本次新增与改前既有违规（限制 7）。

### TC2 — 网络改接（repin path）

- **场景**：TC2 **不做 `replace`**。它先用 `addNetLabel` 造出 `NET_A` / `NET_B` 作为前提，再用 `remapNets` 把这批网络的归属改名到别的引脚（引脚集合不变）。
- **运行**：`$env:ECO_REAL_SESSION="1"; node --test test/e2e/tc2.test.js`
- **预期结果**：网表 `changed` 集合与用例声明的改名集合**精确相等**（不多不少）；`geomHash` 不变；残余飞线数按实测值报告。实测耗时约 214s。
- **证明了什么**：A4 网络改接正确；A3 的网表侧。
- **没证明什么**：改后的铜几何——TC2 不做布线，只断言网表差异与几何哈希，对铜本身没有断言。

### TC3 — 不可行需求（fail path）

- **场景**：需求在几何上不可行。
- **运行**：`$env:ECO_REAL_SESSION="1"; node --test test/e2e/tc3.test.js`
- **预期结果**：`predictNets` 判 `BLOCKED`；工程**零写入**（记录器覆盖范围内无任何写调用）；语义哈希与改前完全一致。实测耗时约 33–153s。
- **证明了什么**：A5 预测先于动作——"预测器判不可行的前提下，工程零写入、语义哈希不变"。
- **没证明什么（重要）**：**不能据此断言"禁布区阻断"已经过验证。** 其"不可行"的实测成因是**端点焊盘坐标落在板框外**，不是禁布区阻断。夹具 `fixtures/board` 里确实有一块可复现的 `TC3_KEEPOUT` 禁布区，但 v1 的 `readBoard` 契约不返回禁布区，真正"禁布区/绕行驱动"的不可行需要给 `src/model` 补 PCB 焊盘源、并让夹具在 PCB 上真正放置封装——v1 未做（详见限制 5、6）。
- 默认跑（不设门控）时，TC3 只有两条契约正控会执行：禁布区矩形被编码成整块填满的障碍（**合成板框**，不是 `fixtures/board` 的真实工程）；端点焊盘同时作为障碍则必然 `BLOCKED`、剔除端点后同一网络可布通。

### 稳定性说明

三个真会话案例（TC1 / TC2 / TC3）在开门控后**单文件串行逐条跑通**；整包并行跑会撞共享客户端争用（`readIdentity REQUEST_TIMEOUT`）。这是环境限制，不是用例逻辑问题，但会直接影响复跑体验。

## 7. 目标验收表（A1–A13）

"实际状态"列是对照仓库现状的判定，`部分达成` / `未达成` 不会被写成 `已达成`。

| 编号 | 验收项 | 通过判据 | 验证方式 | 实际状态 | 说明 |
| --- | --- | --- | --- | --- | --- |
| A1 | 工程可读 | 输出工程模型中器件数、网络数与客户端 BOM/网表一致 | 与 `getBomFile` 结果逐项比对 | **部分达成** | 模型只含 `components/tracks/vias/boardOutline/identity`；**不含网络表、网络类与受保护约束**（`readProject` 不返回 `nets`，也不读 `getAllNetClasses` / `getNetRules`），判据里的"网络数"无法比对。已实测：`fixtures/board` 上 3 器件 / 32 引脚 / 板框约 4010 × 3010 mil（含 10mil 板框线宽外扩） |
| A2 | 身份保持 | 换件后 primitiveId、位号、PCB 器件关联均不变 | 换件前后 `get()` 对比 | **已达成** | TC1 逐字段断言；但夹具 PCB 里 `COMPONENT` = 0，没有"PCB 器件关联"可验，实际断言的是 primitiveId / 位号 / uniqueId / 坐标 + PCB 字节不变 |
| A3 | 零误伤 | 未受影响图元集合**语义哈希**换件前后一致 | 语义哈希比对 | **部分达成** | 机制成立；但几何哈希在夹具上只覆盖原理图 4 条 `COMPONENT` 记录，PCB 侧贡献 0 条，对 PCB 几何没有区分力 |
| A4 | 网络改接正确 | 目标网络归属与计划完全一致，无多余网络变动 | 网表逐脚 diff | **已达成** | TC2 的网表 `changed` 与用例声明的改名集合精确相等 |
| A5 | 预测先于动作 | 不可行需求下，**语义哈希**与改前完全一致（一个图元都没动），且运行日志中无任何写调用 | 语义哈希 + 日志审查 | **已达成** | TC3 零写调用 + 语义哈希不变；写调用计数来自测试侧 `writeCalls()`，按 `WRITE_SIGNATURES` 字符串白名单命中，属启发式——结论只在记录器覆盖范围内成立 |
| A6 | 拒绝有理 | 不可行时给出网络名 + 阻塞坐标区间 + 阻塞源类型 | `feasibility.json` 可核 | **部分达成** | 有 `cause` 与 `blockedAt`（网络名 + 坐标区间），但实测成因是焊盘在板框外；且 `SINGLE_PAD` 判定优先级在 `BLOCKED` 之前 |
| A7 | 事务可回退 | 注入故障后，按"关闭会话→从快照还原→重开"流程恢复，工程**语义哈希**回到改前 | 故障注入用例（补偿式回退，非命令组） | **未达成** | 原理图文档无命令组 API；执行层失败时只返回 before/after 语义哈希与 `rollbackRequired` / `rollbackHint`，实际还原需调用方用改前快照完成（v1 无内置还原）；仓库内也没有端到端故障注入用例 |
| A8 | ERC 通过 | 变更后 ERC 无 error（warning 需逐条说明） | `SCH_Drc.check` | **部分达成** | 能取到结构化 ERC 结果，但无改前基线，无法区分本次新增与改前既有 |
| A9 | DRC 通过 | 变更后客户端 DRC 无 error；残余飞线数如实报告 | 客户端 DRC | **部分达成** | 同上，无改前基线；残留飞线为实测值并带完整性守卫 |
| A10 | 报告可审计 | ECO 报告含改前/改后对照、每步 API 原始信封、四项验证结论 | 人工阅读 + 日志核对 | **部分达成** | 报告渲染改前/改后、未验证项、复验局限，但"每步 API 原始信封"**没有交付物**：记录器只在测试侧（`test/e2e/_helpers.js`），全仓无 `run-log.jsonl` |
| A11 | 版本锁定 | 三段分级：`<4.1.94` **拒绝执行并提示**；`4.1.94 ≤ v < 4.1.126` **警告后继续**（该区间官方 eprj3 skill 已支持，但本项目未验证）；`≥4.1.126` 静默通过 | 版本探测用例（三档各有断言） | **已达成** | 实测：4.1.125 只 warn（`test/client.test.js` 用例断言）；< 4.1.94 抛错拒绝；≥ 4.1.126 静默通过。版本门已接进 `resolveExecutable`（每次真实调用前校验），不再只是"测试里调用" |
| A12 | 可复现 | 3 个测试案例在干净环境按 README 一键跑通 | 从零复跑 | **部分达成** | 默认 `npm test` 全绿且零客户端进程；真会话 e2e 需门控变量手动跑；测试文件已串行（`--test-concurrency=1`） |
| A13 | 模型接入（AI Agent 赛道） | 至少接入 1 家模型，可交互生成变更计划 | 仓库内检索模型调用 + 按录制脚本试跑真实端点 | **部分达成** | 已实现 `src/agent/{providers,plan}.js` 与 `scripts/agent-plan.js`：OpenAI 兼容一次性生成计划，经 `validatePlan` 校验、失败把错误原文回喂重试一次；`test/agent.test.js` 16 条打桩单测（默认零网络）。**尚无真实厂商实测记录**：`fixtures/agent/sample-exchange.json` 是打桩产物（`synthetic: true`）；兼容性加分需按 §5「模型接入」对每家真实跑一次并提交 `--record` 记录 |

统计：**已达成 4 条（A2/A4/A5/A11），部分达成 8 条（A1/A3/A6/A8/A9/A10/A12/A13），未达成 1 条（A7）**。

## 8. 已知限制

以下 13 条每条都是实测结论或明确缺口，按复现时会踩到的顺序排列。

1. **换型只接受引脚号集合完全相同的器件。** 实测 `replace` 的容差判据就是引脚号集合相等，脚数不同会 `REPLACE_REJECTED`。脚数不同的换型需走"删了重建"，而重建会重排 `Unique ID` 并切断与 PCB 的器件关联，v1 不做。
2. **v1 不支持新增器件 / 加接口。** 放置器件、绑定封装、BOM 增项会撞上"不做自动布局"，留待 v2。
3. **不支持 Altium 工程导入。** 客户端导入支持 KiCad/EAGLE/OrCAD/Allegro/PADS/Ltspice，不含 Altium。
4. **不承诺降本。** 半离线下来源库检索常失败，换料候选被限制在工程库；价格/库存数据不保证可得。v1 不做"最低成本方案求解"。
5. **TC3 的性质要说准。** 它证明的是"预测器判不可行的前提下，工程零写入、语义哈希不变"。其"不可行"的实测成因是**端点焊盘坐标落在板框外**，**不是**禁布区阻断。**不能把它解读成"禁布区阻断"已经过验证。** 真正"禁布区/绕行驱动"的不可行，需要给 `src/model` 补 PCB 焊盘源并让夹具在 PCB 上真正放置封装——v1 未做。
6. **预测器当前的坐标空间问题。** `readBoard` 不返回焊盘，PCB 夹具无已放置封装，因此喂给 `buildObstaclesFromProject` 的焊盘类坐标只能来自**原理图引脚**，与 PCB 焊盘不是同一几何（实测相差数十 mil）。生产接线前必须先补 PCB 焊盘源。另一条实测约束：同一次预测中，某网络的端点焊盘**不得同时出现在障碍集**，否则必被自己挡住而恒判 `BLOCKED`。
7. **ERC / DRC / 几何无改前基线。** 只能证明改后状态，不能区分"本次新增"与"改前既有"违规。
8. **原理图文档无命令组 API**（4.1.126 实测）。失败回退只能是补偿式的（关闭会话 → 用改前快照还原 → 重开），不是数据库式事务；v1 的执行层只返回 before/after 语义哈希与回滚提示，"从快照还原"这一步要调用方自己做，且必须保证关闭会话成功。
9. **画布一致性屏障只有代码与文档依据。** 删掉它测试仍然通过（写后引脚读的是源数据层，本环境不会 stale）。
10. **真会话测试的不稳定性与门控。** 默认全部 skip，需要 `ECO_REAL_SESSION` / `ECO_VERIFY_REAL` 两套变量；`test/client.test.js` 7 条（含 `detectCli` 的 `--help` 探测）、`test/model.test.js` 8 条、`test/execute.test.js` 7 条都已在其开头门控（skip 先于任何 `detectCli()` / `openProject` / 等待），所以默认 `npm test` **零 spawn**。开门控后即使用 `--test-concurrency=1` 让测试文件串行，仍会撞共享客户端争用，建议一次只跑一个真会话文件。
11. **模型接入是一次性的，且尚无真实厂商实测记录。** 一次请求生成一个计划，解析/校验失败把错误原文回喂重试一次；不做多轮对话、工具调用循环或 Agent 编排。默认 `npm test` 里所有模型用例都注入 `fetchImpl` 打桩，零网络请求；`fixtures/agent/sample-exchange.json` 明确标 `"synthetic": true`，不能当作真实厂商兼容性验证。真实端点是否兼容（响应格式、`response_format` 支持度、限流）**未实测**，A13 据此记为「部分达成」；要对每家跑通并录制，见 §5「模型接入」。
12. **v1 不调用布线引擎。** `src/` 里没有 `autoRouting` / `RoutingNets` / `keepExisting` / `engineConfig` 调用；改版后的铜线增补（含残线清理）由用户在客户端完成，预测器只回答"布不布得通"，不改铜。
13. **多原理图 / 多图页工程会被拒绝读取。** `readProject` 只支持单原理图单图页；此前只取 `schematics[0].page[0]` 会静默读一半工程。v1 改为快速失败 `MODEL_UNSUPPORTED_MULTI_PAGE`，消息里列出发现的原理图名与图页名。

## 9. 已知风险清单（设计文档 §7，R1–R13）

上面 §8 是落地后实测确认的边界与缺口；这里是立项时识别、至今仍成立的工程风险，逐条保留。

| # | 风险 | 严重度 | 应对 |
| --- | --- | --- | --- |
| ~~R1~~ | ~~`replace` 容差判据未公开~~ → 已由钉子实验解除：判据 = **引脚号集合完全相等**；8 脚换 8 脚成功且身份/位号/`Unique ID`/坐标/引脚坐标全保，8 脚换 16 脚被 `REPLACE_REJECTED` | 已解除 | 产品边界据此收敛：v1 的换型限定在引脚号集合相同的器件 |
| R2 | PCB 无批量写通道，直写会自动按相交点分段（200 次调用 → 202 段），几何校验失真 | 中 | 铜线主改由内置引擎完成，直写只做个位数收尾；分段后重新读回校验 |
| R3 | 半离线模式下来源库检索失败，换料候选被限制在工程库 | 中 | 候选来源默认工程库；来源库仅作可选增强，失败即降级 |
| R4 | `keepExisting` 时保留铜是否被当作障碍参与避让，文档只承诺"保留" | 中 | 实测确认；若不作障碍，则必须靠 L3 预测器补位——这正是预测器的价值 |
| R5 | 索引 `.eprj3` 无任何校验器，写错 = 工程打不开 | 中 | **绝不手写索引**，一律由客户端 `createProject` 生成 |
| R6 | beta 接口跨版本漂移（4.1.79/93/103 连续变更） | 中 | 锁 4.1.126；< 4.1.94 直接拒绝，4.1.94–4.1.125 警告后继续（见 A11） |
| R7 | 报错常被吞成 `false` / 静默返回 `null`（读接口无激活文档时不抛错） | 中 | 所有读调用后校验非空并断言；写调用检查双层 `ok` |
| R8 | 本机没有任何现成 `.eprj3` 工程，三个测试案例都缺基线板 | 高 | 基线板用官方 `easyeda-eprj3-skill` 生成（复用而非自研，不据此主张成果），并随仓库提交冻结副本保证可复现 |
| R9 | `importChanges` 副作用：可能清掉纯封装器件的封装引用、清不掉 Netlist Error 徽标 | 中 | 写进 ECO 报告如实披露；复验前必须重开工程 |
| R10 | 常规引擎 900s 硬上限，超时丢弃全部几何 | 中 | 受影响网络数设上限（v1 取 12），超时按失败处理并回滚 |
| R11 | 若 `replace` 被拒，降级为"删了重建"会切断与 PCB 的器件关联 | 高 | 降级路径必须由用户二次确认，且强制走全量网表 + PCB 关联重建 + 复验，不得默认启用 |
| R12 | 原理图文档无命令组 API（4.1.126 实测），原"事务化编辑"不可用 | 中 | 改为补偿式回退（快照 → 关会话 → 还原 → 重开）；代价是回退更慢，且必须保证关闭会话成功 |
| R13 | `importChanges` 对不存在的 schematicUuid 也返回 `true`，无法用返回值校验归属 | 中 | **未缓解**：v1 无法读 PCB 焊盘，故无法复核；`importChanges` 返回 `true` 不代表同步生效。`syncPcb` 只声明"已请求同步（未验证）"，不声称"PCB 已同步" |

## 10. 复用声明

复用（下面是**我们实际复用**的三个开源技能，位于 `_ref/`，不随参赛仓库提交；`_ref/` 下另有 `easyeda-api-skill`，本项目未直接复用，不列入）：

| 来源 | 许可 | 复用什么 |
| --- | --- | --- |
| `easyeda-cli-skill` | Apache-2.0 | 客户端命令行调用的接入方式与探测思路 |
| `easyeda-eprj3-skill` | MIT（v2.2.11） | `.eprj3` 工程生成与校验脚本；`fixtures/board/R1Spike.eprj3` 由它重建，重建命令见 `fixtures/board/README.md`（需自备该官方技能：`_ref/` 不随仓库提交） |
| `easyeda-format-skill` | MIT | `.eprj3` 文件格式与文法参考 |

**本项目新增**（不是把官方工具换壳）：

- **改版规划层**（`src/plan/planner.js`）：把冻结的变更计划加载并校验成受约束的动作集，失败一律抛带错误码的 `PlanError`。
- **局部重布预判**（`src/feasibility/grid.js`、`src/feasibility/predict.js`）：栅格化 + 障碍集，只算不写；设计上判不可行就不动铜，但 v1 未把它接入执行链（见 §2、A5）。
- **回退机制（未闭环）**（`src/execute/replace.js` 等）：因为无命令组 API，执行失败时返回改前/改后语义哈希与 `rollbackRequired` / `rollbackHint`；实际还原由调用方用改前快照完成，v1 未提供内置还原（故 A7 记为未达成）。
- **ECO 报告**（`src/eco/report.js`）：改前/改后对照、未验证项、复验局限，供评审复核。

基线测试板由官方工具产出，本项目不据此主张任何成果。

## 11. 仓库结构

```text
src/                    15 个模块，按层
├── snapshot.js             文档快照与语义哈希（ticket 无关化）
├── model/project.js        工程读取：器件 / 网络 / 引脚 / 板框
├── plan/planner.js         变更计划加载与校验（PlanError 错误码）
├── agent/providers.js      模型厂商预设与配置解析
├── agent/plan.js           一次性生成计划（validatePlan 校验 + 错误回喂重试）
├── feasibility/grid.js     栅格与障碍编码
├── feasibility/predict.js  布通性预测（只算不写；本文件是语义的参考实现）
├── feasibility/native.js   Rust/WASM 引擎的桥（加载、二进制协议、回退判定）
├── feasibility/engine.wasm Rust 引擎产物（32 KB，跨平台同一份）
├── client/detect.js        客户端探测（detectCli）
├── client/cli.js           客户端会话与调用封装
├── execute/compat.js       换型兼容性判定（引脚号集合等）
├── execute/replace.js      换型执行
├── verify/verify.js        ERC / DRC / 网表差分 / 几何哈希
├── verify/bom.js           BOM 差分
└── eco/report.js           ECO 报告
scripts/snapshot-cli.js 快照 CLI（npm run snapshot）
scripts/agent-plan.js   模型接入 CLI（npm run agent-plan；--help 不需要 key）
scripts/eco-check.js    体检与门禁 CLI（npm run check；check / guard / ledger 三个子命令）
test/                   14 个测试文件：11 个单元/集成（snapshot、feasibility-grid、
                        feasibility、native、check、client、model、execute、bom、planner、agent）
                        + 3 个 e2e（tc1、tc2、tc3），另有 test/e2e/_helpers.js 共享夹具
fixtures/
├── board/R1Spike.eprj3    基线工程：U1/U2/U3，32 引脚，4000×3000 mil 板框，
│                          含一块可复现的 TC3_KEEPOUT 禁布区
├── mini/X.eprj3           最小工程夹具
├── plans/tc1-replace.json 冻结的换型计划（录制回放输入）
├── agent/sample-exchange.json  打桩生成的模型交互样例（synthetic:true，非真实记录）
├── check/                 体检夹具：silent-short（引脚重合 + 3mil 走线）、floating-gnd（悬空焊盘）、ledger
└── bom-before.csv / bom-after.csv   BOM 差分夹具
docs/specs/              立项设计文档（含 §6 验收基线与 §7 风险清单）
docs/api/                客户端 API 摘录：proj / sch / pcb
docs/perf/               性能优化报告（口径、热点证据、等价性证据、边界）
docs/check/              体检与门禁：规则表、退出码、护栏、边界
docs/superpowers/plans/  本次实施计划
bench/                   性能基准与等价性工具（bench/README.md 是方法学）
├── bench.js             13 个用例 + 计时框架（预热/校准/median/p95/cpu/digest）
├── ab.js                同进程交替 A/B（抗机器负载漂移的权威口径）
├── differential.js      旧实现（git 取出）与当前实现逐字节对拍
├── native-differential.js  Rust 引擎与 JS 参考实现逐字节对拍
├── compare.js           基线与改后对比：digest 不等即失败
└── scene.js             确定性场景生成（固定 seed）
native/                  Rust 引擎（编译为 WebAssembly；native/README.md 是构建与 ABI 说明）
├── Cargo.toml           布通性引擎，零 crate 依赖
├── build.js             npm run build:wasm（两个 crate 一起编）
├── src/{lib,grid,astar,proto}.rs   逐式移植自 src/feasibility/{grid,predict}.js
└── check/               改版体检与门禁（评分/几何/并查集/报告/护栏/台账）
    └── src/{lib,geom,model,rules,report,guard}.rs
```

## 12. 开发记录

仓库从立项（2026-12-05）起连续提交，功能提交累计 **30+ 个**；这里不写死精确数（每追加一次评审修复就会变），实时数字用 `git rev-list --count HEAD` 查。功能提交之后只有文档提交（README 重写 + 按复审意见的措辞修订）与评审修复提交。提交跟着任务推进走：实现、补测试、按评审意见修正各自成提交，没有事后补写的历史。其中 `46047dc` 是一次结论收窄：TC3 的"不可行"成因从原先以为的"禁布区阻断"改为实测的"端点焊盘在板框外"，同时把该结论同步进用例说明。这类被推翻的判断没有从历史里抹掉，README 与各任务报告里都保留了修正前后的事实。

## 13. 性能（2026-12-13 优化）

最重的计算路径是**动铜前的布通性预测**（栅格 A\*），其次是快照与语义哈希。这一轮只改实现、不改行为：

| 口径 | 优化前 | 优化后 | 倍数 |
| --- | --- | --- | --- |
| 布通性预测 `feas_predict`（12 网络 × 3 焊盘 / 401×301 格） | 116.7 ms | 34.0 ms | **3.43×**（复测 2.9–3.4×） |
| 建栅格 + 预测 `feas_full` | 123.6 ms | 38.5 ms | **3.21×**（复测 2.8–3.2×） |
| 端到端离线主链路 `pipeline_full`（快照 → 布通 → BOM → 网表 → 报告） | 136.3 ms | 50.1 ms | **2.72×** |
| 快照 `snapshot`（真实夹具，161 KB 记录流） | 12.55 ms | 8.48 ms | 1.48× |
| 语义哈希 / 几何哈希 / 单文件语义键 | 9.95 / 2.91 / 5.10 ms | 7.35 / 1.59 / 3.95 ms | 1.35× / 1.83× / 1.29× |

> 数字是本机 5 组配对运行的 min-of-N；**倍数会随机器负载漂移**（同一份代码在 wall clock 上
> 能飘 40%），所以上表给的是区间而不是单点。测量口径与抗噪方法见 `bench/README.md`。

改法三段：**自由格掩码**（每次预测算一遍，替掉每段搜索的惰性逐格 `toWorld + isBlocked`）、
**扁平 typed-array 二叉堆**（并列键打包成 `(cx*NY+cy)*4+dir`，比较退化为整数比较）、
**只重置写过的状态 + 闭合标记编码进 gScore 负值**（省掉三张表的整表 fill）；
快照侧改成**一次解析同时产出语义键与几何键**、手写字符串累加器。
**搜索语义一字未改**（并列次序、邻居展开顺序、NO_PATH 记账、`blockedAt` 公式原样保留），
所以 path 的每个坐标都与旧实现逐字节相同。

**怎么证明"没改行为"**：`bench/differential.js` 把优化前的实现从 git 取出来，与当前实现跑
同一批随机场景（末列格心越界、零宽图形、焊盘落在障碍/板外、单焊盘、超阈值）逐字节对拍——
300 场景 0 处不一致；`bench/compare.js` 的 13 个用例 digest 全部相同；
`npm test` 仍是 141 tests / 118 pass / 0 fail / 23 skipped。

**为什么哈希层只有 1.3–1.8×**：这一层的成本 ~51% 在规范化序列化、~20% 在 `JSON.parse`、
~29% 在 fs/sha256，余量不在算法里；即使把规范化做到零成本，`snapshot` 上限也只有约 2.0×。
按实测定标，不写成 3×。

**没做什么**：真会话路径没动——`readProject` 一次要 spawn 5 次 Electron 客户端，
TC1 的 269 s 主要花在那里；把它合并成一次会话内批处理是协议改动，本机无法在不占用唯一
EDA 客户端的前提下做回归，不做无法验证的改动。

复现：`npm run bench`（全表）、`node bench/ab.js --rounds 15`（同进程交替 A/B，权威口径）、
`node bench/differential.js --cases 300`（等价性）。方法学与噪声处理见 `bench/README.md`，
完整分析见 `docs/perf/2026-12-13-performance-optimization.md`。

## 14. Rust 加速：把最重的一段搬到 WebAssembly（2026-12-13）

上一轮把最重的计算路径（栅格 A\* 布通性预判，占总耗时 85%）在 JS 里提速了 3.43×；
这一轮**把同一套语义用 Rust 重写**，编译成 32 KB 的 WebAssembly，在 Node 进程内同步调用。
公开 API 与输出**逐字节不变**。

| 口径 | Rust 引擎 | JS 参考实现 | 倍数 |
| --- | --- | --- | --- |
| 布通性预测 `feas_predict`（12 网络 × 3 焊盘 / 401×301 格） | 14.5 ms | 34.5 ms | **2.39×** |
| 建栅格 + 预测 `feas_full`（产品实际调用序列） | 16.0 ms | 39.9 ms | **2.49×** |
| 建障碍栅格 `feas_build`（245 段铜 + 90 过孔） | 1.86 ms | 2.42 ms | 1.30× |

同进程交替 A/B（`bench/ab.js`，权威口径）连跑 5 次：`feas_predict` **2.43× / 2.43× / 2.53× / 2.67× / 2.91×**（单次区间 2.13–3.38），
`feas_full` **2.32× / 2.36× / 2.39× / 2.32× / 2.38×**，**每一轮 digest 全等**。
叠加上一轮的 JS 优化，相对最初的实现（安静机器实测）：`feas_predict` **7.86×**、`feas_full` **7.48×**、
端到端主链路 `pipeline_full` **5.09×**（机器有负载时会掉到 3× 量级，所以只把它当量级参考）。

**稳定性实测**（同一份代码连续跑）：

| 项 | 次数 | 结果 |
| --- | --- | --- |
| 完整测试套件 | 5 | 每次都 **166 tests / 143 pass / 0 fail / 23 skipped**，exit 0，2.08–2.78 s |
| 引擎 vs JS 对拍（300 场景/次） | 4 | 每次都 **0 处不一致**（累计 1200 场景），非有限坐标每次一致 |
| 同进程交替 A/B（11 轮/次） | 5 | 每次 digest 全等，方向一致（见上） |
| 真实模型端点 | 3 | 每次都复现"首次校验失败 → 回喂 → 通过" |

**为什么是 WebAssembly 而不是 N-API 或独立可执行文件**：本仓库有两条硬约束——
`dependencies: {}` 不许破、默认测试套件**零 spawn 零网络**。N-API 插件在 Windows 上必须链
`node.lib`（等于把重建绑到 node-gyp 体系上）；独立进程要 spawn，破坏第二条。
wasm 同时满足两条，而且 `rust-lld` 随 rustc 分发，**重建不需要 Visual Studio / MinGW**
（本机就没有），产物跨平台同一份、零 imports。代价是比原生库慢 1.3–2×，仍净胜 V8。

**结构与纪律**：

- `native/src/{grid,astar}.rs` 是 `src/feasibility/{grid,predict}.js` 的**逐式移植**：
  判定式、浮点运算顺序、堆的并列次序、邻居展开顺序、`NO_PATH` 记账与 `blockedAt` 公式一字未改。
- `src/feasibility/predict.js` 仍是**唯一语义来源**；它只多了一条分派：
  真 `Grid` 实例先问引擎，引擎不可用 / 输入无法无损编码 / 栅格是鸭子类型 → 走原 JS 路径。
  `TOO_MANY_NETS` 的全局早退**必须**留在 JS（它要在碰任何 `grid.*` 之前返回）。
- 跨语言边界是**小端二进制协议**，f64 按 IEEE-754 位模式搬运，不做十进制文本往返，
  所以"逐字节相同"不是"看起来一样"，而是同一个位模式。
- 没有 Rust 工具链的机器照样 `npm test` 全绿（产物在仓库里）；改了 Rust 忘了重建，
  `test/native.test.js` 会硬失败，不会静默退化成纯 JS。

**怎么证明没改行为**：`node bench/native-differential.js --cases 300` —— 300 个固定 seed
随机场景（末列格心越界、零宽/零长图形、焊盘落在障碍/板外、单焊盘、超阈值、NaN/±Infinity/−0）
上引擎与 JS 参考实现**逐字节一致**，障碍位图逐格一致；`node bench/compare.js
bench/baseline-before.json bench/latest.json` —— 13 个用例 digest 与**最初**的基线全部相同；
`npm test` 166 tests / 143 pass / 0 fail / 23 skipped。

**没做什么**：快照/语义哈希层没搬（只占 10%，且 20% 成本在 `JSON.parse`、29% 在 fs+sha256，
搬过去也吃不到）；没换算法（桶队列/双向 A\* 会改搜索路径，与逐字节不变冲突）；
没做多线程（会引入调度不确定性）；真会话路径没动（那是协议改动，本机无法回归）。

复现：`npm run build:wasm`（重建引擎）、`node bench/native-differential.js --cases 300`（等价性）、
`node bench/ab.js --rounds 11`（性能）。完整分析见 `docs/perf/2026-12-13-rust-wasm-feasibility.md`，
构建与 ABI 说明见 `native/README.md`。

## 15. 体检与门禁：eco-check（2026-12-13）

把四家已冻结作品里最值钱的"门禁零件"抄成一套能接 CI 的检查器，**算法全在 Rust**（`native/check/`，编译成 wasm）。

```bash
npm run check -- check --model <工程模型.json> [--netlist <.enet>] [--format md|html|junit|brief|json]
npm run check -- guard --before a.json --after b.json [--allow-add-trace] [--assert-unchanged]
npm run check -- ledger --results fixtures/check/ledger
```

**六条规则**（口径来源已标）：`PIN-001` 引脚末端重合（refit `pinshort`，异网 error/同网 info）、
`PIN-002` 走线端点落进异网焊盘（焊盘半径+线宽/2+6mil）、`PIN-003` 同器件引脚坐标重合、
`NET-001` 焊盘级连通并查集（lceda-forge `connectivity`，悬空焊盘）、`DFM-001` 线宽 4/6 mil（lceda-forge 阈值）、
`GEOM-001` 走线越出板框。

**门禁**：`0 PASS / 1 FAIL / 2 UNMEASURED / 3 用法错误`；三态优先级 **FAIL > UNMEASURED > PASS**，
"没测到"绝不写成"通过"。健康分 `max(0, 100 - Σ)`，`error 8 / warn 3 / info 1`（boardcheck 口径）。
`--fail-on error|warn|none` 决定阈值；`--format junit` 让 GitHub Actions 直读。

**护栏**：`guard` 把 refit 的"要动线就拒写"和 erespin 的"不改则原工程 0 字节变"做成可执行断言 ——
`UNCHANGED / TRACE_ADDED / PINS_MOVED / REFUSE` 四态，`--assert-unchanged` 失败即退 1。

**多厂商台账**：每厂商一份 JSON（`{runs:[{vendor,model,task,state,detail}]}`）合并成 markdown 表 + 三态计数，
明确打印"UNMEASURED 不算通过"。

**必须照实说的边界**：这套检查的几何口径要求"引脚坐标与走线坐标同空间"，而 `readProject` 现在给的是
**原理图引脚坐标**（PCB 夹具无已放置封装，见 §8 限制 6）——所以它目前在**同空间输入**（合成/手工模型、
或未来补上 PCB 焊盘源）下有效，**不能宣称已在真板上生效**；焊盘半径是参数（默认 10 mil）不是实测；
并查集不含铺铜多边形，GND 大铜皮上的焊盘会误报悬空；规模超限时给 UNMEASURED 而不是硬算。

细节见 `docs/check/2026-12-13-eco-check.md`，用例见 `test/check.test.js`（12 条）。