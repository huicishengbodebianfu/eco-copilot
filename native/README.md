# native/ —— 布通性引擎的 Rust 实现（编译为 WebAssembly）

这里放两个 crate，都编译成 `.wasm` 由 Node 在进程内加载：

| crate | 产物 | 内容 |
| --- | --- | --- |
| `native/`（本目录） | `src/feasibility/engine.wasm` | 布通性引擎：栅格 + A\* |
| `native/check/` | `src/check/engine.wasm` | 改版体检与门禁：评分 / 引脚重合与异网焊盘 / 焊盘级并查集 / 线宽与板框 / 报告渲染 / 护栏 / 台账 |

两份 ABI 都是"`eco_alloc` + 一次调用 + `eco_result_*`"，但协议互不相同，各自的说明在本文件（布通）与
`docs/check/2026-12-13-eco-check.md`（体检）。`npm run build:wasm` 会把两个一起编。

> 产物 `src/feasibility/engine.wasm` **要进仓库**；本目录的 `target/` 不进（见 `.gitignore`）。
> 也就是说：**运行/跑测试不需要 Rust 工具链**，只有"改了 Rust 源码"才需要重建。

## 1. 为什么是 WebAssembly

| 方案 | 零 npm 依赖 | 零 spawn / 零网络 | 跨平台单一产物 | 结论 |
| --- | --- | --- | --- | --- |
| N-API 原生插件 | ✅ | ✅ | ❌ 每个平台/ABI 各编一个 | 需要 node-gyp 体系；Windows 还要 `node.lib` |
| 独立可执行文件 + 管道 | ✅ | ❌ 要 spawn 子进程 | ✅ | 破坏本仓库"默认测试套件零 spawn"的纪律 |
| **WebAssembly** | ✅ | ✅ | ✅ | **采用** |

另外两条现实理由：

1. **不需要 C 工具链**。`wasm32-unknown-unknown` 的链接器 `rust-lld` 随 rustc 一起分发，
   所以只要有 `cargo` 就能重建，不必装 Visual Studio 或 MinGW（本机正是这种情况）。
2. **确定性**。wasm 的整数与 IEEE-754 双精度语义是规范化的，跨平台可复现；
   这正是本仓库"同一输入两次调用输出逐字节一致"这条产品契约需要的性质。

## 2. 重建

```bash
# 一次性（如果本机还没有 target）
rustup target add wasm32-unknown-unknown

# 在仓库根目录
npm run build:wasm        # = node native/build.js
```

`native/build.js` 会调 `cargo build --release --target wasm32-unknown-unknown`，
把产物拷到 `src/feasibility/engine.wasm`，并打印字节数与 sha256（便于对照"仓库里这份是不是当前源码编的"）。

零 crate 依赖：`[dependencies]` 是空的，所以**不需要访问 crates.io**，离线可重建。

## 3. 源码布局

| 文件 | 内容 |
| --- | --- |
| `src/lib.rs` | ABI 导出、协议编排、全局单例（结果缓冲 / scratch） |
| `src/grid.rs` | 栅格障碍层：`blockRect` / `blockSegment` / `blockCircle` / `isBlocked` / `cellOf` / `toWorld` |
| `src/astar.rs` | 自由格掩码 + 链式贪心 A\* + 单网络编排 |
| `src/proto.rs` | 小端二进制读写器（越界一律返回 `None`，不让索引 panic） |

`grid.rs` 与 `astar.rs` 是 `src/feasibility/grid.js` 与 `src/feasibility/predict.js` 的
**逐式移植**：每一个判定式、每一次浮点运算的顺序都相同。代码不带注释，**语义以 JS 参考实现为准**；
三处刻意的结构性差别（都只影响速度、不改搜索顺序）见 `docs/perf/2026-12-13-rust-wasm-feasibility.md` §4.2。

## 4. ABI

```text
eco_abi_version() -> u32                 ABI 版本；JS 侧不匹配就回退
eco_alloc(len) -> *mut u8                请求缓冲（未初始化，对齐 8）
eco_free(ptr, len)
eco_predict(req, len) -> i32             0 = 成功；非 0 = 错误码
eco_build(req, len)   -> i32
eco_result_ptr() -> *const u8            上一次调用的响应
eco_result_len() -> usize
```

错误码：`1` 魔数不符、`2` 请求被截断、`3` 尺寸越界、`4` 计数超护栏。
**任何非 0 都让 JS 侧回退到参考实现**，绝不返回半个结果。

### 4.1 预测请求 `"ECP1"`

```text
u32 magic("ECP1")
f64 minX, minY, step, maxX, maxY        ← 与 Grid 字段同序
u32 NX, NY
u32 obstacle_len;  obstacles[obstacle_len]      (必须等于 NX*NY)
u32 net_count
每个网络: u32 pad_count; pad_count × (f64 x, f64 y)
```

`maxNets` 的早退留在 JS 侧（它必须在碰任何 `grid.*` 之前发生，见 `test/feasibility.test.js` 第 3 条），
所以协议里没有它。

### 4.2 预测响应 `"ECP2"`

```text
u32 magic("ECP2") | u32 net_count
每个网络: u8 status | u32 count | count × (f64 x, f64 y)
   status 0 = ok        → count = 折线点数
   status 1 = SINGLE_PAD→ count = 0
   status 2 = BLOCKED   → count = 1（那个焊盘坐标）
   status 3 = NO_PATH   → count = 1（blockedAt）
```

响应里**不带网络名**：名字是 JS 侧本来就有的，回程只搬数字。

### 4.3 建栅格请求 `"ECB1"` / 响应 `"ECB2"`

```text
u32 magic("ECB1") | f64 minX,minY,step,maxX,maxY | u32 NX, NY
u32 track_count; 每段: f64 x1,y1,x2,y2,width
u32 via_count;   每个: f64 x,y
u32 pin_count;   每个: f64 x,y

u32 magic("ECB2") | u32 NX | u32 NY | u32 len | obstacles[len]
```

输入校验、错误文案、`lockedCount/netlessCount` 与 `MAX_CELLS` 护栏**全部留在 JS 侧**——
那些是产品可读的错误信息，不值得为了几微秒在 Rust 里复刻一遍。

> **协议是两侧的契约**：改任一侧都要同步改 `src/feasibility/native.js`，
> 并把 `ABI_VERSION` 加一（旧 `.wasm` 会因此被拒绝而不是给出错答案）。

## 5. 改 Rust 之后必须做的事

```bash
npm run build:wasm                              # 重建产物
node bench/native-differential.js --cases 300   # 逐字节对拍：引擎 vs JS 参考实现
npm test                                        # 151 tests / 128 pass / 0 fail / 23 skipped
node bench/ab.js --rounds 11                    # 性能与 digest（每轮输出必须逐字节相等）
```

`test/native.test.js` 会硬性要求 `engine.wasm` 存在且 ABI 匹配 —— 忘了重建时它会在
默认测试套件里直接红，不会静默退化成纯 JS。

## 6. 资源

- 布通引擎 32,760 字节、体检引擎 143,207 字节；两者都无 imports（实例化只要 `{}`），无 `WebAssembly.Module` 之外的依赖。
- 内存：状态表 12 B × 4 状态/格 = 48 B/格 + 自由格掩码 1 B/格；`MAX_CELLS = 4e6` 时约 196 MB，
  与 JS 参考实现的量级相同（它也是 4 张 4 B/格 的表）。堆本身很小（真实板峰值约 6 千项）。
- 一次 `predictNets`（12 网络 × 3 焊盘 / 401×301 格）约 100 万次出堆，峰值堆 6.3 K 项。
