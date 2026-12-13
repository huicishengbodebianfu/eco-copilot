# 性能优化报告：布通性预测引擎与快照哈希层

> 日期：2026-12-13　　工作目录：`E:\pcb`　　运行时：Node v24.14.0 / Windows
> 变更：`src/feasibility/predict.js`、`src/snapshot.js`、新增 `bench/`
> 约束：公开 API 与**输出逐字节不变**；零新依赖；不动 `test/`、`fixtures/`。

## 1. 结论

| 口径 | 优化前 | 优化后 | 倍数 |
| --- | --- | --- | --- |
| 布通性预测 `feas_predict`（12 网络 × 3 焊盘 / 401×301 格） | 116.7 ms | 34.0 ms | **3.43×**（复测 2.9–3.4×） |
| 建栅格 + 预测 `feas_full`（产品实际调用序列） | 123.6 ms | 38.5 ms | **3.21×**（复测 2.8–3.2×） |
| 端到端离线主链路 `pipeline_full`（快照 → 布通 → BOM → 网表 → 报告） | 136.3 ms | 50.1 ms | **2.72×** |
| 快照 `snapshot`（真实夹具，161 KB 记录流） | 12.55 ms | 8.48 ms | 1.48× |
| 语义哈希 / 几何哈希 / 单文件语义键 | 9.95 / 2.91 / 5.10 ms | 7.35 / 1.59 / 3.95 ms | 1.35× / 1.83× / 1.29× |
| 同进程交替 A/B（`bench/ab.js`，逐轮比值中位数） | — | — | feas **2.9–3.4×**，SUM **2.5–2.8×** |

> 表中绝对值是 min-of-5 配对运行；**倍数本身随机器负载漂移**（本机同一份代码 wall clock 能飘 40%），
> 所以给区间。多次独立测量里 `feas_predict` 的比值从未低于 2.9×，最高 3.4×。

一句话：**最重的计算路径（A\* 布通性预测）快了 3.2–3.5 倍，端到端离线链路快了 2.7 倍**；
快照/哈希层只快 1.3–1.8 倍，因为它的余量在 `JSON.parse` 与磁盘 I/O 上，不在算法里（§5）。

数字全部来自 `bench/`，方法见 §2；**每一轮输出 digest 与优化前逐字节相同**（§4）。

## 2. 测量口径（先解决"数字可信"问题）

本机是共享的：DSH 本体、编辑器、杀毒都在抢 CPU。实测**同一份未改动的代码**
在 wall clock 上能飘 40%（`feas_predict` 在 125 ms 与 174 ms 之间跳）。

更麻烦的是 Windows 的进程 CPU 记账粒度约 15.6 ms：亚毫秒用例读出来是 0，
中等用例读数会跳变。所以单一指标都不可信。最终采用三层口径：

1. **同进程交替 A/B（`bench/ab.js`，权威）**：把优化前的实现从 git 取出，与当前实现装进
   同一进程，用同一份输入逐轮交替计时，取**逐轮比值**的中位数。慢漂移对两边同向作用，
   比值稳；每轮同时比对输出 digest。这是"代码真的变快了"最干净的证据。
2. **跨进程配对全表（`bench/bench.js` + `compare.js`）**：同一份 bench 分别跑在
   优化前的 worktree 与当前工作区，配对交替 5 轮，每轮取 median，再对 5 轮取 min-of-N。
   噪声是单边的（干扰只会让程序变慢），所以最小值最接近真值。用于发现"某个用例掉队"。
3. **新旧实现逐字节对拍（`bench/differential.js`）**：200–300 个随机场景，
   覆盖末列格心越界、零宽/零高图形、焊盘落在障碍/板外、单焊盘、超阈值等边界。

`feas_build`（建障碍栅格）1.03×、`bom/netlist/report` ≈ 1.00×，属于**未触碰**的路径，
它们的数字同时充当"测量没有系统性偏移"的对照。

## 3. 热点证据与改法

### 3.1 布通性预测（占总耗时的 85%）

优化前的 CPU profile（`feas_predict` 单用例）：

```text
 48.8%  heapPop       ← 闭包堆，每次比较要 Math.floor(si/4) / % NX / 除法解键
 38.7%  findPath      ← 主循环（内联了 isFreeCell / heapPush / manhattan）
  2.7%  entryLess + heapSwap
  2.4%  isFreeCell    ← 每格调 toWorld（分配一个数组）+ isBlocked（两次除法）
```

四个结构性问题，逐一改：

| # | 问题 | 改法 |
| --- | --- | --- |
| 1 | 每段搜索都把 `cellState` 清零后**惰性重算整片自由格**，每格 `toWorld` 还分配一个数组（3M 次量级） | **自由格掩码**：每次 `predictNets` 只算一遍 `free[]`；真 `Grid` 走与 `isBlocked` 逐字等价的算术快路径（按列/按行各算一次），鸭子类型 grid 退回 `toWorld + isBlocked`。末列格心越界仍判不可走（test 14 语义保留） |
| 2 | 堆是 JS 数组 + 闭包，比较要 `Math.floor(state/4)`、`% NX`、两次除法 | **扁平二叉堆**：`Float64Array`(f) + `Int32Array`(并列键) + `Int32Array`(状态号)，并列键打包成 `(cx*NY+cy)*4+dir`（与 `(cx,cy,dir)` 字典序同序），比较退化为两次整数比较；按需倍增、跨段复用 |
| 3 | 每段搜索前 `gScore.fill(Infinity)` / `parent.fill(-1)` / `closed.fill(0)`：401×301 上一次要写 6.4 MB | **只重置写过的状态**：`touched` 列表；**闭合标记编码进 gScore 的负值**（`-g-1`），省掉独立的 `closed` 表及其重置 |
| 4 | 内层循环 `DIRS[dir][0]` 二维取值、`manhattan` 函数调用、`moves` 分配 | `Int8Array` 存方向增量、`manhattan` 内联、`gScore` 从 `Float64Array` 换 `Int32Array`（g 恒为整数，热数组缓存足迹减半） |

**搜索语义一字未改**：f 并列仍按 `(cx, cy, dir)` 比较、邻居展开顺序仍是东南西北、
NO_PATH 的 `bestCx/bestCy/bestD2` 记账与 `blockedAt` 公式原样保留。
这是"提速"而不是"换算法"，因此 path 的每个坐标都与旧实现相同。

### 3.2 快照与语义哈希（占总耗时的 10%）

`snapshot()` 原来把同一批文件**解析两遍**（语义一遍、几何一遍）。改成一次解析同时产出两套键；
`canonicalJson` 的 `Array.map().join()` 递归改成手写 `+=` 累加器与字符串快路径；
`parseRecord` 不再切中间串；类型被过滤掉的记录连载荷 `JSON.parse` 都省掉；
文件摘要直接哈希原始字节（合法 UTF-8 时与"解码再编码"逐字节等价）。

### 3.3 工具（这才是让优化可验证的部分）

`bench/bench.js`（用例 + 计时 + digest）、`compare.js`（对比 + 退出码）、
`ab.js`（同进程交替 A/B）、`differential.js`（旧/新逐字节对拍）、`scene.js`（确定性场景）。

## 4. 等价性证据

| 证据 | 结论 |
| --- | --- |
| `node --test --test-concurrency=1 test/*.test.js` | **141 tests / 118 pass / 0 fail / 23 skipped**（skip 全部来自真会话门控；Rust 轮次之后为 154/131，见 `2026-12-13-rust-wasm-feasibility.md`） |
| `node bench/differential.js --cases 300` | `predictNets` 300 场景 0 处不一致；`buildObstacles` 300 场景 0 处不一致；含确定性复跑 |
| `node bench/compare.js ...` | 13 个用例 **digest 全部 OK**，退出码 0，无回退 |
| `node bench/ab.js --rounds 15` | 每一轮 digest 全等（同进程、同输入、交替计时） |

对拍覆盖的边界（都是"最容易在重构里悄悄改坏"的点）：板框尺寸不整除 step（末列/末行格心越界）、
零宽/零高矩形、零半径圆、零宽线段、焊盘落在障碍上、焊盘落在板外、单焊盘网络、网络数超阈值、
同一 grid 两次预测之间加墙（证明掩码没有跨调用缓存）。

## 5. 边界：为什么哈希层到不了 3×

成本拆解（同一份真实数据实测）：规范化序列化 ~51%、`JSON.parse` ~20%、fs/readdir/sha256 ~29%。

- 规范化已经比原实现快 3.3×（同一批 350 条真实载荷：3.8 ms → 2.0 ms）。V8 原生
  `JSON.stringify` 同一批只要 0.50 ms，但它的键序是插入序而不是字典序，做不到"键序无关"的语义；
  试过 PropertyList / replacer / 复用原文 / 手写扫描器重排，都因为会丢嵌套键或并没有更快而放弃。
- `JSON.parse` 是"坏行丢弃"的判据，且 `parseRecord` 要返回解析后的对象，省不掉。
- 即使把规范化做到零成本，`snapshot_boards` 上限约 2.0×。

所以这一层按实测定标（1.3–1.8×），不做虚假承诺。

## 6. 没有做的事（以及为什么）

1. **没有优化真会话路径**。`readProject` 一次要 spawn 5 次 Electron 客户端
   （open → identity → components → board → close），TC1 的 269 s 主要花在这里。
   要提速得把多次 `invoke` 合并成一次会话内批处理——这是**行为/协议改动**，
   而本机无法在不占用唯一 EDA 客户端的前提下做回归（23 条真会话用例默认 skip）。
   不做无法验证的改动。
2. **没有换 A\* 算法**（双向、Dijkstra、桶队列）。桶队列可能再快 20–30%，
   但需要证明弹出顺序与 `(f, cx, cy, dir)` 全序完全一致，收益不抵风险；
   当前 3.2–3.5× 已经越过目标。留作后续：`predict.js` 的堆是本文件里唯一还剩的结构性热点
   （优化后 profile 中 `findPath` 占 91.6%，堆已内联进去）。
3. **没有引入 worker 并行**。多网络并行能再快一个核心数，但会引入调度不确定性，
   与"逐字节可复现"这条产品契约冲突。
4. **内存**：scratch 从 212 B/格降到 192 B/格（gScore 8→4 B），
   4e6 格护栏下约 192 MB 一次性复用分配（旧实现 ~212 MB）。

## 7. 复现

```bash
# 单元/集成测试（不需要客户端）
npm test

# 基准（跨进程全表）
node bench/bench.js --ms 350 --json bench/latest.json
node bench/compare.js bench/baseline-before.json bench/latest.json

# 权威口径：同进程交替 A/B（legacy 从 git 取，默认 HEAD）
node bench/ab.js --rounds 15

# 等价性：新旧实现逐字节对拍
node bench/differential.js --cases 300
```

> 复跑 `ab.js` / `differential.js` 的前提是"优化前"仍在 git 历史里
> （当前工作区未提交时 `HEAD` 就是优化前版本）。若已提交，用 `--rev HEAD~1`。
