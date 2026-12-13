# Rust 重构报告：把布通性引擎搬到 WebAssembly

> 日期：2026-12-13　　工作目录：`E:\pcb`　　运行时：Node v24.14.0 + Rust 1.100.1 / Windows
> 变更：新增 `native/`（Rust）、`src/feasibility/native.js`（桥）、`src/feasibility/engine.wasm`（产物）；
> `src/feasibility/predict.js` 增加"引擎优先、可回退"的分派
> 约束：**公开 API 不变、输出逐字节不变、零 npm 依赖、零 spawn/零网络、不动 `test/` 之外的既有断言**

---

## 1. 结论

| 口径（本机） | Rust 引擎 | JS 参考实现 | 倍数 |
| --- | --- | --- | --- |
| 布通性预测 `feas_predict`（12 网络 × 3 焊盘 / 401×301 格） | 14.5 ms | 34.5 ms | **2.39×** |
| 建栅格 + 预测 `feas_full`（产品实际调用序列） | 16.0 ms | 39.9 ms | **2.49×** |
| 建障碍栅格 `feas_build`（245 段铜 + 90 过孔） | 1.86 ms | 2.42 ms | 1.30× |

同进程交替 A/B（`bench/ab.js`，本仓库的权威口径，连跑 5 次）：

| 运行 | `feas_predict` | `feas_full` | 每轮 digest |
| --- | --- | --- | --- |
| 11 轮 | **2.53×**（2.13–3.38） | **2.32×** | 全等 |
| 11 轮 | **2.43×**（2.29–3.09） | **2.36×** | 全等 |
| 11 轮 | **2.43×**（2.23–2.88） | **2.39×** | 全等 |
| 11 轮 | **2.91×**（2.19–3.62） | **2.38×**（1.75–3.12） | 全等 |
| 13 轮 | **2.67×**（1.84–3.49） | **2.32×**（2.15–2.72） | 全等 |

5 次的中位区间是 **2.43–2.53×**；`feas_full` 5 次落在 **2.32–2.39×**，比 `feas_predict` 稳
（它把变长的预测段与基本不变的建栅格段混在一起，稀释了噪声）。**任何一次都没有出现 digest 不等。**

叠加前一轮的 JS 优化（`2026-12-13-performance-optimization.md`，3.43×），
相对**最初**的实现：

| 用例 | 最初 | 现在 | 倍数 |
| --- | --- | --- | --- |
| `feas_predict` | 116.66 ms | 14.84 ms | **7.86×**（cpu 6.8×） |
| `feas_full` | 123.62 ms | 16.54 ms | **7.48×**（cpu 2.5×） |
| `pipeline_full`（快照 → 布通 → BOM → 网表 → 报告） | 136.26 ms | 26.76 ms | **5.09×** |
| `feas_build` | 2.49 ms | 1.84 ms | 1.36× |
| `netlist_diff` | 0.48 ms | 0.65 ms | **0.74×（变慢，原因见下）** |

`netlist_diff` 变慢是**故意的**：修掉"合成网表引脚号字段写错"之后，这个用例才真正开始 diff 480 vs 488 个引脚
（此前解析出 0 个引脚，等于空转）。它证明的是"用例修对了"，不是"实现退步"。

一句话：**最重的那条计算路径（栅格 A\* 布通性预判）又快了一倍半到两倍**，
并且 `bench/compare.js` 的 13 个用例 digest 与**最初**的基线全部相同 —— 行为一个字节都没改。

> 倍数随机器负载漂移（同一份代码 wall clock 能飘 40%，本轮实测更糟：`feas_predict` 的
> 绝对值在 14–21 ms 之间跳）。所以**唯一当作结论的是"同进程交替 A/B 的逐轮比值中位数"**，
> 绝对毫秒只作量级参考。口径的由来见 `bench/README.md`。

---

## 2. 选哪一段：凭什么说它是"最重的"

不是按文件大小选，按**实测耗时占比**选。上一轮性能报告的 profile 已经把答案写死了：

```text
布通性预测占总耗时的 85%（feas_predict 单用例）
  48.8%  heapPop     ← 闭包堆
  38.7%  findPath    ← 主循环
   2.7%  entryLess + heapSwap
   2.4%  isFreeCell
```

`feas_predict` 一个用例就比 `feas_full` 里的其它部分（建栅格）大一个数量级，
比快照/哈希层大 3–4 倍。把这条路径做成"每个网络、每一段都跑一次四邻域 A\*，
每次约 100 万次出堆"（实测：12 网络 → 995,185 次出堆 / 1,010,785 次入堆，峰值堆 6.3 K 项）。

所以本轮搬的是 `src/feasibility/{grid,predict}.js` 的**数值内核**：
自由格掩码、四邻域 A\*、链式贪心编排、以及建栅格的三类图元标记。

---

## 3. 为什么是 WebAssembly，不是 N-API 或独立进程

本仓库有四条硬约束，它们把可选方案压到只剩一个：

| 约束 | 出处 | N-API | 子进程 | **WASM** |
| --- | --- | --- | --- | --- |
| `dependencies: {}` 不许破 | README §4 / 任务书 §9 | ✅ | ✅ | ✅ |
| 默认测试套件**零 spawn、零网络** | 任务书 §5 坑 9 | ✅ | ❌ | ✅ |
| 一个产物跨平台（评委机器不一定是 Windows） | 交付要求 | ❌ | ✅ | ✅ |
| 不需要 C 工具链就能重建 | 本机无 MSVC / MinGW | ❌（要 `node.lib`） | ✅ | ✅ |

补充两条工程判断：

1. **N-API 在 Windows 上必须链 `node.lib`**（PE 不像 ELF 允许未解析符号），
   意味着重建依赖"node-gyp 那一套 + 与 Node 版本匹配的导入库"。wasm 没有这个问题：
   `rust-lld` 随 rustc 分发，产物也没有任何 imports（实例化只要 `{}`）。
2. **wasm 的语义是规范化的**。整数与 IEEE-754 双精度跨平台可复现，
   正好对上本仓库"同一输入两次调用输出逐字节一致"的产品契约；跨语言边界不吃十进制往返的亏。

代价是：wasm 比原生慢（本机实测这类代码约 1.3–2×），但相对 V8 仍然是净胜。

---

## 4. 实现

### 4.1 结构

```text
native/
├── Cargo.toml            crate-type = cdylib；[dependencies] 为空（零 crate）
├── build.js              npm run build:wasm：cargo build → 拷产物 + 打印 sha256
└── src/
    ├── lib.rs            ABI 导出、协议编排、全局单例
    ├── grid.rs           栅格障碍层（blockRect / blockSegment / blockCircle / isBlocked / …）
    ├── astar.rs          自由格掩码 + 链式贪心 A* + 单网络编排
    └── proto.rs          小端二进制读写器（越界返回 None，不让索引 panic）

src/feasibility/
├── native.js             桥：加载、编码、解码、模式开关、回退判定
├── engine.wasm           产物（32,172 B，进仓库）
├── predict.js            原有 JS 参考实现 + "真 Grid 优先走引擎"的分派
└── grid.js               不变（Grid 类仍是公开契约；Rust 侧只实现它的几何语义）
```

**分派原则**：

1. 全局早退 `TOO_MANY_NETS` 必须留在 JS —— 它要在碰任何 `grid.*` 之前返回
   （`test/feasibility.test.js` 第 3 条用一调用就抛的 spy grid 锁住这条），下推到 Rust 就是改行为。
2. 只有**真 `Grid` 实例**才进引擎。鸭子类型栅格（含 spy grid）走参考实现 ——
   引擎只实现 Grid 的几何语义，猜别的东西就是改行为。
3. 输入无法无损编码（坐标不是 `number`、栅格尺寸越界、引擎缺失/ABI 不符）一律回退。
4. 输入校验、错误文案、`lockedCount/netlessCount`、`MAX_CELLS` 护栏全部留在 JS。

### 4.2 三处结构性优化（都只影响速度，不影响搜索顺序）

| # | JS 版 | Rust 版 | 为什么安全 |
| --- | --- | --- | --- |
| 1 | `touched` 列表：下次搜索前只重置写过的状态 | **代际计数**：`gen[state] == cur_gen` 才算有效 | 陈旧状态读出来就是 `G_UNVISITED`，语义等价，重置从 O(写过的状态) 变 O(1) |
| 2 | `gScore`/`parent`/`touched` 三张平行 typed array | **一条 `StateRec{g,parent,gen}`（12 B）** | 三个字段总是一起访问，打包后一次缓存行命中 5 个状态 |
| 3 | 堆是三条数组（`f`、`tie`、`state`），比较两次 | **一条 `u64` 数组**：`key = (f<<32) \| tie` | 两个分量都是 32 位非负整数 ⇒ 整数序与 `(f,tie)` 字典序同序；`tie` 是 `(cx,cy,dir)` 的双射，弹出来再解一次即可（一次除法） |

第 3 条是这轮最值钱的一处：每次上浮/下沉只碰一条数组，缓存行利用从 5 项升到 8 项。
实测（单数组 vs 两数组，同进程交替）：**1.04×**，但代码少了一条数组、少了一次比较 —— 净赚。

> 另外验证过一个**否定结论**：把"每次出堆的一次整数除法"换成常量除数（编译器会变成乘移位），
> 逐轮比值 0.992 —— **除法不是瓶颈**，没有为它引入魔数除法的复杂度。

### 4.3 内存

状态表 12 B × 4 状态/格 = 48 B/格 + 自由格掩码 1 B/格；4e6 格护栏下约 196 MB，
与 JS 参考实现同量级（它也是 4 张 4 B/格 的表）。堆本身很小（真实板峰值 6.3 K 项 ≈ 50 KB，
全在 L2 里），所以瓶颈是堆的访存次数而不是缓存未命中。

---

## 5. 等价性证据

| 证据 | 结论 |
| --- | --- |
| `node --test --test-concurrency=1 test/*.test.js` | **154 tests / 131 pass / 0 fail / 23 skipped**（新增 11 条引擎契约测试；skip 全部来自真会话门控） |
| `node bench/native-differential.js --cases 300` | `predictNets` 300 场景 **0 处不一致**（原生接管 300）；`buildObstacles` 300 场景位图 **0 处不一致**；非有限坐标（NaN / ±Infinity / −0）一致 |
| `node bench/compare.js bench/baseline-before.json bench/latest.json` | **13 个用例 digest 全部相同**，退出码 0，SUM 411.0 → 83.0 ms（**4.95×**）—— 对照的是**最初**（两轮优化之前）的基线。其中 4 个 digest 因两处 bug 修复而重取样，理由写在 `bench/baseline-before.json` 的 `digestNote` 里；`feas_*` 三项 digest 未变 |
| `node bench/ab.js --rounds 11/13` | **每一轮** digest 全等（同进程、同输入、交替计时） |
| `node bench/differential.js --cases 300` | 旧/新 JS 实现仍 0 处不一致（本轮没动 JS 语义，这条作为对照） |

对拍覆盖的边界（都是"最容易在移植里悄悄改坏"的点）：

- **末列格心越过 maxX**：只能靠 `isBlocked` 判板外，直读 `obstacles` 会漏挡（JS 侧 test 14）；
  随机场景刻意让板框尺寸不整除 step，让这种列高频出现。
- **零宽/零高矩形、零长线段、零半径圆、halfWidth = 0**：capsule 的"半径只来自 step"分支。
- **焊盘落在障碍上 / 板外 / 焊盘数 < 2 / 网络数超阈值**：四条早退分支的优先级
  （`TOO_MANY_NETS` → `SINGLE_PAD` → `BLOCKED` → `NO_PATH`）。
- **浮点位模式**：`NaN`、`±Infinity`、`-0` 的焊盘坐标；`blockedAt` 在 JSON 里表现为 `null`，
  是"有没有被十进制往返搬坏"的哨兵。
- **`grid.blockSegment` 与 `grid.blockCircle` 的判定口径**：`test/feasibility-grid.test.js` 第 16 条
  要求"退化的 blockSegment 与等半径 blockCircle 逐格相同"，Rust 侧必须在同一批格上成立
  （由 `buildObstacles` 的随机场景对拍覆盖）。

### 为什么不会"两种实现一起错"

`test/native.test.js` 除了对拍，还断言了**语义结论**本身：
`['OK','OK','SINGLE_PAD','BLOCKED']` 这组结果、`path` 首末点等于焊盘坐标、
失败网络不带 `path`、位图不是全 0 也不是全 1。两边同时退化成空结果也过不了。

### 5.1 稳定性（同一份代码连续跑）

| 项 | 次数 | 结果 |
| --- | --- | --- |
| `npm test`（完整套件） | 5 | 每次 **154 / 131 pass / 0 fail / 23 skipped**，exit 0，2.08–2.78 s |
| `native-differential --cases 300` | 4 | 每次 **0 处不一致**（累计 1200 场景），非有限坐标每次一致 |
| `ab.js --rounds 11` | 5 | 每次每轮 digest 全等，比值同向（2.43–2.91×） |
| `build:wasm` 重建 | 3 | 产物 sha256 **逐字节相同**（当前 `839d8a01…`，32,172 B） |
| 真实模型端点 | 3 | 每次都复现"首次 `libraryUuid` 空 → 校验失败 → 回喂 → 通过" |

结论：没有观察到抖动、泄漏或状态串扰。需要注意的是**这四次对拍是同一台机器上的同一份二进制**，
它证明的是"实现确定性"，不是"跨平台位级一致"——后者由协议（IEEE-754 位模式搬运）与
wasm 的规范化语义支撑，但**没有在第二台机器上实测**。

---

## 6. 边界：没做什么，以及为什么

1. **没搬快照/语义哈希层**。它只占 10%，而且成本拆解是"规范化 51% / `JSON.parse` 20% /
   fs+sha256 29%"——`JSON.parse` 与 fs 在 Rust 里也要做（除非连 JSON 解析器一起重写，
   那是把"逐字节等价"的风险放大一个量级去换 1.3×）。`feas_full` 里建栅格已经是第二大项，
   本轮把它一起搬了，再往下的余量不在 Rust 能吃到的地方。
2. **没换算法**。桶队列可能再快 20–30%，但需要证明"弹出顺序与 `(f, cx, cy, dir)` 全序完全一致"；
   A\* 的双向版本更是直接改变搜索路径。产品契约是"逐字节不变"，收益不抵风险。
3. **没做多线程/worker 并行**。多网络并行能再快一个核心数，但会引入调度不确定性，
   与"逐字节可复现"冲突。
4. **没优化真会话路径**。`readProject` 一次 spawn 5 次 Electron 客户端（TC1 的 269 s 主要花在这里），
   那是协议改动，本机无法在不占用唯一 EDA 客户端的前提下做回归。
5. **wasm 比原生慢**。同一份 Rust 如果编成本机原生库会再快 1.3–2×，
   但那要求每个平台各出一个二进制 + C 工具链（见 §3）。当前形态是"约束下的最优"，不是"绝对最快"。

---

## 7. 复现

```bash
# 重建引擎（只需一次性装 target：rustup target add wasm32-unknown-unknown）
npm run build:wasm

# 全量测试（不需要 Rust 工具链，产物已在仓库里）
npm test

# 等价性
node bench/native-differential.js --cases 300
node bench/compare.js bench/baseline-before.json bench/latest.json
node bench/differential.js --cases 300

# 性能（权威口径：同进程交替 A/B）
node bench/ab.js --rounds 11 --rev 79e791f

# 两个模式背靠背对比（同一个 bench，换引擎）
node bench/bench.js --filter feas
ECO_FEASIBILITY_ENGINE=js node bench/bench.js --filter feas
```

> `--rev` 要指向**本轮之前**的版本：`79e791f`（2026-12-13 02:35，「perf: 布通性预判提速 3.4 倍」，
> 也就是 Rust 化之前的最后一个提交）。`bench/differential.js` 同理。
