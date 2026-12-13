# bench/ —— 性能基准与"重构不改行为"的证据

这个目录只做三件事：**给性能一个可测的定义**、**证明提速没有偷偷改变行为**、
**在噪声很大的机器上仍能给出可信数字**。三者缺一不可——没有测量是玄学，
没有等价性是事故，不能抗噪的数字只是运气。

零依赖，`node` 直接跑，不需要 `npm install`。

```bash
node bench/bench.js                        # 全部用例，打印表格
node bench/bench.js --filter feas          # 只跑名字含 feas 的用例
node bench/bench.js --json bench/latest.json
node bench/compare.js bench/baseline-before.json bench/latest.json
node bench/ab.js --rounds 15               # 同进程交替 A/B（权威口径）
node bench/differential.js --cases 200     # 新旧实现逐字节对拍（等价性）
```

## 1. 测什么

`bench/bench.js` 的 13 个用例，覆盖产品的离线计算路径。基准输入全部由
`bench/scene.js` 的固定 seed 生成（确定性 LCG），不含随机源、不含时间依赖，
因此**同一版本两次跑出的输入逐字节一致**。

| 用例 | 覆盖什么 | 优化前 | 优化后 | 倍数 |
| --- | --- | --- | --- | --- |
| `pipeline_full` | 离线主链路：快照 → 布通性 → BOM → 网表 → 报告 | 136.3 ms | 50.1 ms | **2.72×** |
| `feas_predict` | 布通性预测：12 网络 × 3 焊盘（401×301 格） | 116.7 ms | 34.0 ms | **3.43×** |
| `feas_full` | 建栅格 + 预测（产品实际调用序列） | 123.6 ms | 38.5 ms | **3.21×** |
| `snapshot_boards` | 快照（文件 sha256 + 语义 + 几何），真实夹具 | 12.55 ms | 8.48 ms | 1.48× |
| `semanticHash_boards` | 整目录语义哈希 | 9.95 ms | 7.35 ms | 1.35× |
| `geomHash_boards` | 整目录几何哈希 | 2.91 ms | 1.59 ms | 1.83× |
| `semanticKeys_esch2` | 161 KB 记录流 → 解析 + 规范化 + 排序 | 5.10 ms | 3.95 ms | 1.29× |
| `feas_build` | 建障碍栅格（~245 段铜 + 90 过孔） | 2.49 ms | 2.42 ms | 1.03× |
| `bom_parse` / `bom_diff` | 260 行 UTF-16LE BOM 解析 / 差分 | 0.25 / 0.50 ms | 同 | 1.00× |
| `netlist_parse` / `netlist_diff` | 60 器件 × 8 脚网表解析 / 逐脚 diff | 0.24 / 0.48 ms | 同 | 1.00× |
| `report_render` | ECO 报告 Markdown 渲染 | 0.02 ms | 同 | 1.00× |

数字来自 `--ms 350` 的 5 组配对运行（min-of-N），见 §3。尺寸口径对齐真实夹具：
`fixtures/board` 的板框是 4010 × 3010 mil（4000×3000 + 10 mil 板框线宽外扩），
默认 step 10 mil → 401 × 301 ≈ 12 万格，即 `src/feasibility/grid.js` 注释里认可的可用量级。

**不测什么**：真会话路径（`openProject` / `invoke` / ERC / DRC）不在这里。
那条路径的墙钟时间由「每次调用 spawn 一个 Electron 客户端」主导（README §8 限制 10），
属于进程启动与 I/O，不是改算法能解决的部分；混进来只会让数字失去意义。

## 2. 怎么测（三层，抗噪优先）

### (a) 同进程交替 A/B —— 权威口径（`bench/ab.js`）

把"优化前"的实现从 git 取出来（`git show <rev>:src/...`），与当前实现装进**同一个进程**，
用**同一份输入**逐轮交替计时，并同时比对每轮输出 digest。

为什么必须这样：

- 跨进程跑会被机器负载漂移污染。本机实测**同一份未改动的代码**在 wall clock 上能飘 40%
  （DSH 本体、编辑器、杀毒都在抢 CPU）。
- Windows 上 `process.cpuUsage()` 的粒度是调度 tick（约 15.6 ms）：亚毫秒用例读数是 0，
  中等用例会跳变，不能当唯一依据。
- 交替执行让旧/新落在同一段负载里，慢漂移对两边同向作用；再取**逐轮比值**的中位数，
  个别尖峰不决定结论。

```text
  case                     legacy ms   current ms    speedup   (min–max)     digest
  feas_predict               122.76        38.19      3.18x      2.59–4.21     OK
  snapshot_boards             13.18         9.55      1.26x      0.93–2.36     OK
```

`(min–max)` 是逐轮比值的范围——**把抖动如实打出来**，不要只看一个漂亮的数字。

### (b) 跨进程全表（`bench/bench.js` + `compare.js`）

用来发现"整体有没有退化"和"某个用例掉队"。做法：同一份 bench 分别跑在
优化前的 worktree 与当前工作区，**配对交替 5 轮**，每轮取 `medianMs`，再对 5 轮取
**min-of-N**（噪声是单边的——干扰只会让程序变慢，不会让它变快，所以最小值最接近真值）。

`compare.js` 的判定规则：

- `digest` 不等 → 行为被改动，退出码 **2**，性能数字作废；
- 变慢 > 5% → 退出码 **1**；
- 有 CPU 口径时按 CPU 判（对负载不敏感）；亚毫秒用例没有 CPU 口径、且基线 < 3 ms 时
  不判回退（wall 在这个量级的抖动可达 ±50%，判了也是假警报）。

### (c) 新旧实现逐字节对拍（`bench/differential.js`）

digest 只覆盖**一个**固定场景。重构 A* 与栅格编码真正危险的是边界情况，所以还有第二套证据：

```bash
node bench/differential.js --cases 200
#   predictNets : 200 场景，0 处不一致（可行 … / NO_PATH … / BLOCKED … / SINGLE_PAD … / TOO_MANY …）
#   buildObstacles : 200 场景，0 处不一致
```

随机场景刻意覆盖：板框尺寸不整除 step（末列/末行格心越界）、零宽/零高矩形、零半径圆、
零宽线段、焊盘落在障碍上、焊盘落在板外、单焊盘网络、网络数超阈值。对拍内容：
`predictNets` 的完整 JSON（含 path 每个坐标与 blockedAt）、`buildObstaclesFromProject`
的障碍数组逐字节、以及新实现同输入两次复跑的一致性。

> 前提：**"优化前"必须是 git 里已提交的版本**。未提交的工作区改动不会被当作旧实现。
> 默认 `--rev HEAD`；要对比更早的版本用 `--rev <commit>`。
> 对拍只覆盖 `src/feasibility/**`。

### (d) 引擎与参考实现的逐字节对拍（`bench/native-differential.js`）

Rust/WebAssembly 引擎与 `src/feasibility/predict.js` 的 JS 参考实现，是**同一版本的两种实现**。
它们之间没有 git 可依赖（两边都在工作区里），所以对拍靠"同进程切模式"：

```bash
node bench/native-differential.js --cases 300
#   predictNets    : 300 场景，0 处不一致（原生接管 300；可行 … / NO_PATH … / BLOCKED … / SINGLE_PAD … / TOO_MANY …）
#   buildObstacles : 300 场景，0 处不一致（逐格位图比对）
#   非有限坐标     : 一致（NaN / ±Infinity / -0）
```

场景生成复用 `differential.js` 的 `makeScene`（同一个固定 seed 表），另外自带一批
`buildObstaclesFromProject` 的随机工程（含零长线段、宽度 0、板框外的整段、板框角上的 pin）。
`native.js` 的模式开关（`auto` / `js` / `wasm`）就是给这条对拍用的：
`auto` 是引擎，`js` 是参考实现，两者输出必须逐字节相同。

退出码：`0` 一致、`2` 有差异、`3` 引擎不可用（对拍无意义，**不能算通过**）。

> 与 `(c)` 的分工：`(c)` 证明"重构没改 JS 的行为"，`(d)` 证明"移植没改行为"。两者互为补集。

## 3. 本次优化的结果

| 口径 | 优化前 | 优化后 | 倍数 |
| --- | --- | --- | --- |
| 端到端离线主链路（`pipeline_full`，min-of-5 配对） | 136.3 ms | 50.1 ms | **2.72×** |
| 布通性预测（`feas_predict`，min-of-5 配对） | 116.7 ms | 34.0 ms | **3.43×** |
| 建栅格 + 预测（`feas_full`，min-of-5 配对） | 123.6 ms | 38.5 ms | **3.21×** |
| 同进程交替 A/B（`ab.js`，逐轮比值中位数） | — | — | feas **2.9–3.4×**，SUM **2.5–2.8×** |
| 快照 / 语义哈希 / 几何哈希 | — | — | 1.3–1.8×（接近结构上限，见下） |
| **Rust 引擎 vs JS 参考实现**（`ab.js` 的同一口径，第二轮） | — | — | feas_predict **2.67–2.91×**、feas_full **2.32–2.38×** |

> 最后一行的"参考实现"就是上一轮优化后的 JS。两轮叠加后相对**最初**的基线：
> `feas_predict` 116.66 → 14.43 ms（**8.09×**）、`feas_full` 123.62 → 16.70 ms（**7.40×**）、
> `pipeline_full` 136.26 → 44.07 ms（**3.09×**）。详见 `docs/perf/2026-12-13-rust-wasm-feasibility.md`。

**倍数本身会随机器负载漂移**：同一份代码的绝对耗时能飘 40%，所以这里给区间。
多次独立测量里 `feas_predict` 的比值从未低于 2.9×（最高 3.4×）——负载越高，比值越低，
因为旧实现跑得久、被抢占的机会更多。

**为什么哈希层到不了 3×**：成本拆解（同一份真实数据实测，非估算）为
规范化序列化 ~51%、`JSON.parse` ~20%、fs/readdir/sha256 ~29%。
即便把规范化做到零成本，`snapshot_boards` 的上限也只有约 2.0×；
`JSON.parse` 是"坏行丢弃"的判据，不能省。所以这一层按实测定标，不做虚假承诺。

## 4. 目录

```text
bench/
├── bench.js        用例表 + 计时框架（预热 / 校准 / median / p95 / cpu / digest）
├── scene.js        确定性场景生成（板、网络、网表、BOM）
├── compare.js      基线与改后对比，digest 不等即失败
├── ab.js           同进程交替 A/B（权威口径，抗机器负载漂移）
├── differential.js 旧实现（git 取出）与当前实现逐字节对拍
├── native-differential.js  Rust 引擎与 JS 参考实现逐字节对拍
├── baseline-before.json  优化前基准（本机，min-of-5，仅作对比参考）
└── latest.json     最近一次基准产物（gitignore，本地临时）
```
