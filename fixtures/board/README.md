# fixtures/board —— R1Spike 干净工程（Task 4 的 L1 读取夹具）

> **此工程含一处人为禁布区，供 TC3 使用。** 位置与复现命令见下文「人为禁布区」一节。
>
> **重建命令依赖官方 `easyeda-eprj3-skill`**（本仓库 `.gitignore` 排除 `_ref/`，需自备）。

## 这是什么

一份用官方 `easyeda-eprj3-skill`（`_ref/easyeda-eprj3-skill`）**重新生成**的最小工程，
不是从 `_spike/r1` 拷贝的——`_spike/r1` 已被 R1 钉子实验改过（U1 从 `MCU8_SO8` 换成了 `MCU8B`），
直接拷贝会让 Task 4 / TC3 的用例前提不成立。

- 工程文件：`R1Spike.eprj3`（folder 格式工程）
- 原理图：`S1` / 图页 `P1`
- PCB：`PCB1`，板框 4000 × 3000 mil（板框为 layer 11 的 `POLY` 图元，线宽 10mil）
- 工程库：`.tmp/library/` 是生成期的临时库目录，**已删除**，不随仓库提交
- 生成时间：2026-12-06，客户端 lceda-pro 4.1.126（半离线模式）

器件（`add-symbol.js` 放置，位号/名称固定）：

| 位号 | 器件名称 | 符号 | 封装 | 引脚数 | 锚点 (mil) |
| --- | --- | --- | --- | --- | --- |
| U1 | `MCU8_SO8` | `MCU8` | `SO8` | 8 | (200, -400) |
| U2 | `MCU8B_SO8` | `MCU8B` | `SO8` | 8 | (500, -400) |
| U3 | `MCU16_SO16` | `MCU16` | `SO16` | 16 | (800, -400) |

三个器件彼此没有网络连接（没有导线、没有网络标签），PCB 上也没有走线与过孔。
这样 `readProject` 读到的 `tracks` / `vias` 必为空数组，任何非空结果都说明读取逻辑串了层或读错了文档。

## 人为禁布区（供 TC3 使用）

在 `PCB1` 的**顶层（layer 1）**放了一块禁止布线（`TRACK`）的矩形禁布区，名称 `TC3_KEEPOUT`：

- 矩形左下角 `(100, -600)`，宽 `300`、高 `100` mil
  → 覆盖范围 `x ∈ [100, 400]`、`y ∈ [-600, -500]`
- 磁盘记录（`pcb/PCB1.epcb2`）：
  ```
  {"type":"REGION","ticket":1535,"id":"14987e27dac83521"}||{"partitionId":"","groupId":0,"layerId":1,"width":1,"prohibitType":["TRACK"],"path":[["R",100,-500,300,100,0,0]],"locked":false,"zIndex":-1,"regionType":"PROHIBIT","name":"TC3_KEEPOUT"}|
  ```
  注意 `path` 里的 `R` 是 `["R", x, y+h, w, h, 0, 0]`（`rectPath` 把左下角 y 加上了高度），
  所以记录的 `-500` 对应左下角 `y = -600`，不要按记录里的 `-500` 当左下角。
- 运行时校验（lceda-pro 4.1.126，headless 会话内）：
  `pcb_PrimitiveRegion.getAll()` 返回 1 个区域，`layer === 1`、`getState_RuleType() === [5]`
  （`EPCB_PrimitiveRegionRuleType.NO_WIRES`）、`getState_ComplexPolygon().polygon === ["R",100,-500,300,100,0,0]`。

复现命令（重复执行前请先删掉已有区域记录，或整份重生成）：

```bash
node _ref/easyeda-eprj3-skill/scripts/add-region.js rect \
  --dir fixtures/board --pcb PCB1 --prohibit TRACK --layer 1 \
  --x 100 --y -600 --w 300 --h 100 --name TC3_KEEPOUT
```

**给 TC3 的关键提醒**：Task 4 的 `readBoard()` 契约只有 `tracks` / `vias` / `boardOutline`，
**不返回禁布区**。所以 TC3 的"不可行"不能指望 `readBoard` 自动带上这块区域：
测试侧必须把上面这块矩形作为额外障碍显式传给 `buildObstaclesFromProject`
（例如 `{ x0: 100, y0: -600, x1: 400, y1: -500 }`）。
这份禁布区的价值是：`fixtures/board` 上确实存在一块**可复核、可复现**的禁布铜区，
评审可以直接在客户端里打开工程看见它，而不是只存在于测试代码的常量里。

（`README` 的这条说明与 brief 的"二选一"对应：`add-region.js` 在本机可用且读得出来，
所以选择了"在 PCB 上留出可复现的禁布位置"；同时因为 `readBoard` 契约不含区域，
把"由测试侧显式传入额外障碍"作为 TC3 实际生效的那条路径写清楚，二者不冲突。）

## 完整重建命令

以下命令在本机（Windows + PowerShell，lceda-pro 4.1.126）逐条验证可用。
`--pins` 的 `1:P1;…` 是 `引脚号:引脚名`；`--pads` 的格式是 `num:x:y:w:h`。

```bash
# 1) 工程骨架
node _ref/easyeda-eprj3-skill/scripts/init.js --dir fixtures/board --name R1Spike \
  --schematic S1 --sheet P1 --pcb PCB1

# 2) 符号
node _ref/easyeda-eprj3-skill/scripts/generate-symbol.js from-pins --dir fixtures/board \
  --name MCU8 --designator U --pins "1:P1;2:P2;3:P3;4:P4;5:P5;6:P6;7:P7;8:P8"
node _ref/easyeda-eprj3-skill/scripts/generate-symbol.js from-pins --dir fixtures/board \
  --name MCU8B --designator U --pins "1:Q1;2:Q2;3:Q3;4:Q4;5:Q5;6:Q6;7:Q7;8:Q8"
node _ref/easyeda-eprj3-skill/scripts/generate-symbol.js from-pins --dir fixtures/board \
  --name MCU16 --designator U \
  --pins "1:R1;2:R2;3:R3;4:R4;5:R5;6:R6;7:R7;8:R8;9:R9;10:R10;11:R11;12:R12;13:R13;14:R14;15:R15;16:R16"

# 3) 封装（SO8 左右各 4 垫；SO16 左右各 8 垫，右列从下往上编号 9..16）
node _ref/easyeda-eprj3-skill/scripts/generate-footprint.js from-pads --dir fixtures/board \
  --name SO8 --designator U \
  --pads "1:-75:75:20:60;2:-75:25:20:60;3:-75:-25:20:60;4:-75:-75:20:60;5:75:-75:20:60;6:75:-25:20:60;7:75:25:20:60;8:75:75:20:60" \
  --outline "R,-100,-50,200,100" --silk "rect,-100,-50,100,50"
node _ref/easyeda-eprj3-skill/scripts/generate-footprint.js from-pads --dir fixtures/board \
  --name SO16 --designator U \
  --pads "1:-75:175:20:60;2:-75:125:20:60;3:-75:75:20:60;4:-75:25:20:60;5:-75:-25:20:60;6:-75:-75:20:60;7:-75:-125:20:60;8:-75:-175:20:60;9:75:-175:20:60;10:75:-125:20:60;11:75:-75:20:60;12:75:-25:20:60;13:75:25:20:60;14:75:75:20:60;15:75:125:20:60;16:75:175:20:60" \
  --outline "R,-100,-100,200,200" --silk "rect,-100,-100,100,100"

# 4) 放置器件
node _ref/easyeda-eprj3-skill/scripts/add-symbol.js --dir fixtures/board --sch S1 --sheet P1 \
  --symbol MCU8  --footprint SO8  --x 200 --y -400 --refdes U1 --name MCU8_SO8
node _ref/easyeda-eprj3-skill/scripts/add-symbol.js --dir fixtures/board --sch S1 --sheet P1 \
  --symbol MCU8B --footprint SO8  --x 500 --y -400 --refdes U2 --name MCU8B_SO8
node _ref/easyeda-eprj3-skill/scripts/add-symbol.js --dir fixtures/board --sch S1 --sheet P1 \
  --symbol MCU16 --footprint SO16 --x 800 --y -400 --refdes U3 --name MCU16_SO16

# 5) 人为禁布区（见上一节）
node _ref/easyeda-eprj3-skill/scripts/add-region.js rect --dir fixtures/board --pcb PCB1 \
  --prohibit TRACK --layer 1 --x 100 --y -600 --w 300 --h 100 --name TC3_KEEPOUT

# 6) 校验 + 清掉生成期临时库（fixture 只留工程本体）
node _ref/easyeda-eprj3-skill/scripts/validate.js --dir fixtures/board
node _ref/easyeda-eprj3-skill/scripts/cleanup.js --dir fixtures/board
```

期望最后输出：`OK (0 errors, 0 warning(s))`。

## 验证

```bash
node --test test/model.test.js        # Task 4 的读取用例
node _ref/easyeda-eprj3-skill/scripts/validate.js --dir fixtures/board
```

`readProject('fixtures/board')` 应读出位号 `U1`/`U2`/`U3`，U1 8 脚、U3 16 脚，
板框约 4010 × 3010 mil（含 10mil 板框线宽外扩，即 `x0=-5, y0=-5, x1=4005, y1=3005`），
`tracks`/`vias` 均为空数组。
