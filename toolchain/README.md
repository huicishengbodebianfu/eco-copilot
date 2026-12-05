# toolchain — 从 ble_antilost 提取的 EDA 自动化脚本

## 来源与完整性

| 项 | 值 |
|---|---|
| 来源工程 | `F:\Dev\新建文件夹\ble_antilost`（便携式 BLE 防丢标签，nRF52832 双层板 41×50mm） |
| 提取时间 | 2026-12-05 |
| 文件数 | 16 |
| 完整性 | 16/16 与源文件 SHA256 逐字节一致，见 [`MANIFEST.sha256`](MANIFEST.sha256) |
| 原 git 状态 | `Rev1.1_改板/` 在整个工程里是**未跟踪**状态（`?? Rev1.1_改板/`），即这套脚本从未提交入库 —— 本次提取是它目前唯一的留档 |

未提取的内容：`firmware/armgcc/Makefile`、`firmware/bootloader/armgcc/Makefile`。它们是固件编译配置，脱离 `firmware/` 源码树后单独存在没有意义。需要完整工程时说一声，可以整包搬过来。

## 这批脚本是什么

当时为做 **Rev1.0 → Rev1.1 改板** 写的任务专用脚本，分两个技术栈：

1. **KiCad `pcbnew` Python API**（`pcb/`）—— 直接加载 `.kicad_pcb`，做器件摆位、换封装、改网络、A* 自动布线、撕线重布、铺铜加宽，然后存盘。
2. **纯文本 S-expression 手术**（`sch/`）—— 完全不依赖 KiCad，把 `.kicad_sch` / `.kicad_sym` 当文本解析改写。

---

## pcb/ —— 板级操作（`pcbnew` API）

### 盘点类（只读）

| 文件 | 作用 |
|---|---|
| [`tools_pcb_dump.py`](pcb/tools_pcb_dump.py) | 全板盘点：每个 footprint 的 ref / FPID / 坐标 / 旋转 / 层；按网络统计走线段数与过孔数、线宽集合；zone 列表；板框 bbox |
| [`tools_pcb_dump2.py`](pcb/tools_pcb_dump2.py) | 指定器件（U3/U4/U5/C5/C12/C13/J3）的焊盘→网络→坐标表；指定区域内（`x<20, 18<y<46`）的走线与过孔清单 |
| [`tools_pcb_dump3.py`](pcb/tools_pcb_dump3.py) | 所有 footprint 的包围盒 `L,T,R,B`，用于布局避让核算 |
| [`tools_pcb_dump4.py`](pcb/tools_pcb_dump4.py) | 指定 ref 的焊盘网络坐标；**旧 U3 焊盘上挂着的走线**；`BAT+`/`VBUS`/`Net-(U1-OUT+)` 电源段清单 |
| [`tools_pcb_check.py`](pcb/tools_pcb_check.py) | 核对 U3/Q1/R13/R14/R15/C15 的焊盘网络赋值是否正确 + 全板网络名集合 |

### 改造类（写盘）

| 文件 | 作用 |
|---|---|
| [`tools_pcb_stage1.py`](pcb/tools_pcb_stage1.py) | **改板主干**：①板框上边缘从 `y=0` 拉到 `y=-8mm`；②8 个器件重新摆位；③删掉旧 U3，装入 `RF_Module:E73-2G4M04S`（44 焊盘，带完整 `PINMAP` 网络映射）；④新增 Q1(SOT-23) + R13/R14/R15/C15(0603) 并赋网络；⑤5 个既有焊盘改网络（`VCC_3V3`→`BAT+` / `VCC_433`）；⑥按「旧焊盘坐标邻近 + 网络匹配」规则批量清理失效走线。存盘前自动 `.bak` 备份 |
| [`tools_pcb_stage2.py`](pcb/tools_pcb_stage2.py) | 11 个器件的重新摆位（布线前） |
| [`tools_pcb_stage3.py`](pcb/tools_pcb_stage3.py) | GND zone 轮廓跟随新板框（`y=0`→`-8`）、`ZONE_FILLER` 重新铺铜、电源网络加宽（`VBUS`/`BAT+`/`BAT-`/`Net-(U1-OUT+)` → 0.8mm，喇叭网络 → 0.5mm） |
| [`tools_pcb_del.py`](pcb/tools_pcb_del.py) | 按网络名批量删除走线/过孔（硬编码 `REROUTE` 集合 + `GND`），并删除两端都落在模块 courtyard 内、且不接触焊盘的走线 |

### 布线类

| 文件 | 作用 |
|---|---|
| [`tools_pcb_route.py`](pcb/tools_pcb_route.py) | **双层 A\* 布线器**：0.254mm 网格；状态 = `(x, y, layer)`，F/B 两层可换层，换层计过孔代价；courtyard / 焊盘 / 已存走线按间距膨胀成障碍栅格；每个网络用「最近点贪心 MST」串起全部焊盘；最后折线压缩（共线段合并）并落盘。焊盘周围会「开走廊」（carve）从 courtyard 边缘引出 |
| [`tools_pcb_ripup.py`](pcb/tools_pcb_ripup.py) | **撕线重布循环**：先让各网络独立布通，再检测两类真实冲突（同层线段交叉、走线—异网焊盘间距不足），挑冲突最重的网络撕掉、把其余网络的走线与焊盘全部当障碍重布，最多 60 轮；`skipped` 集合避免死循环。全部成功后才一次性写回板子 |
| [`tools_pcb_patch_final.py`](pcb/tools_pcb_patch_final.py) | 手工补最后几条布不下去的残段（`Net-(J3-Pin_1)`、`Net-(J3-Pin_2)`、`AUDIO_F`、`BAT_ADC`），直连 `F.Cu` 线段。代码里保留了大量当时的坐标推算注释 |

---

## sch/ —— 原理图改版（纯文本，不依赖 KiCad）

[`tools_rev11_sch.py`](sch/tools_rev11_sch.py) —— 单文件但内容最重，做了：

1. **凭空生成两个符号**并写进 `.kicad_sym`：44 脚的 `E73_2G4M04S1B`（左右各一列引脚，`y = 8.89 - i*2.54` 逐脚递减）和 `Q_PMOS_123`（AO3401A，1=G / 2=S / 3=D）。
2. 把 `TP4056_MOD` 的 `BAT+` 引脚从 `passive` 改成 `power_out`（否则走 `BAT+` 轨会 ERC 报错），用正则 `(pin passive line\n\t+(at -2.54 -11.43 270)` 精确锚定。
3. **括号配对**定位 `(lib_symbols ...)` 块的结束位置 —— 靠手写 `depth` 计数器扫字符，不是正则。
4. 正则替换 U3 实例块为新模块（含 44 个 `pin` uuid）。
5. `rename_label()` 用**唯一坐标**锚定 label 改名（同一个 `VCC_3V3` 在 6 个不同坐标出现，靠 `(at x y` 区分）。
6. 批量生成 `wire` / `junction` / `label` / `no_connect` 元素并插入 `(sheet_instances` 之前；含 U3 多余 GND 引脚的竖直汇流条、21 个空脚 `no_connect`。
7. 改 `rev 1.0 → 1.1`、`date`。

---

## firmware/ —— 固件侧小工具

| 文件 | 作用 | 依赖 |
|---|---|---|
| [`wav2c.py`](firmware/wav2c.py) | WAV（16-bit）→ 16kHz 单声道 8bit C 数组，供固件 PWM 播放自定义语音。`g_custom_audio_len` 用 `sizeof` 编译期绑定，避免手改数组导致越界读 | 标准库 |
| [`merge_hex.py`](firmware/merge_hex.py) | 多个已寻址 Intel HEX 合并成单文件（剥离 `start_addr` 记录），等价官方 `mergehex` | `intelhex`（本机已装） |
| [`setup.bat`](firmware/setup.bat) | nRF5 SDK / arm-none-eabi-gcc / nrfutil 环境安装，免管理员、幂等可重跑 | — |

---

## 要跑起来还缺什么（重要）

1. **13 个 pcb/sch 脚本全部硬编码绝对路径** `F:\Dev\新建文件夹\ble_antilost\...`。搬到 `E:\pcb` 后路径失效，必须先改路径常量才能执行。`tools_pcb_stage1.py` 另外还硬编码了 KiCad 封装库路径 `C:\Program Files\KiCad\share\kicad\footprints\...`。
2. **本机没装 KiCad**（已全盘确认）。`pcbnew` 不是 pip 包，它是 KiCad 随附的 SWIG 绑定，只能通过 KiCad 自带 Python 使用。所以 `pcb/` 这 12 个脚本**当前无法运行**，需要先装 KiCad。`sch/` 那个是纯文本操作，用系统 Python 3.14 就能跑（但它要目标 `.kicad_sch` 存在，且没有 KiCad 就没法验证生成结果对不对）。
3. **这些不是通用工具，是任务专用脚本**：`REROUTE` 网络集合、器件坐标、`PINMAP` 引脚映射、courtyard 矩形都写死在这一块板上。复用思路而不是复用代码。

## 与嘉立创EDA赛事的关系

赛事要求作品**实质接入嘉立创EDA CLI 或 `.eprj3` 工程数据**，而这里是 KiCad 生态。所以：

- ❌ 不能直接拿去参赛（技术栈不匹配，且赛事要求赛期内新立项）
- ✅ 可作为**方法论参考**：A\* 布线 + 冲突检测撕线重布、符号自动生成、按坐标锚定改图 —— 这套思路换成 `lceda-pro invoke` + EasyEDA 的 `SCH_SourcePrimitive*` API 同样成立
- ✅ 可作为**能力佐证**：说明你已经做过「让 AI 直接操作 EDA 工程文件」这件事
