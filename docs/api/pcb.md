# 嘉立创 EDA 专业版（EasyEDA Pro）PCB 侧 JavaScript API 边界调研

> 调研对象：内置 CLI 暴露的 `eda.*` 命名空间中的 PCB 部分
> 客户端：`F:\Program Files\lceda-pro\lceda-pro.exe`，版本 **4.1.126**，运行模式 **HALF_OFFLINE**（半离线）
> 调研方式：**纯只读**。全部结论来自 `doc api` 文档查询 + 只读运行时反射探针（不打开任何工程、不创建/修改任何文档、不改 `config.json`、不关闭他人会话）。
> 证据等级：`[文档]` = CLI `doc api` 权威输出；`[运行时]` = 在 CLI 自建的空编辑器会话里做的只读探针（`Object.keys(eda)` / `typeof eda.x.y`）；`[指南]` = 官方 AI 指南 `prodocs.lceda.cn/storage/texts/api/guide/cli-for-ai.md`。

---

## 0. 三分钟总览

| 维度 | 结论 | 依据 |
| --- | --- | --- |
| 读全板走线/过孔/焊盘/器件 | **能做**。按图元类型 `getAll()` 一次性全量返回；另有分页空间查询 `findPrimitives` | `[文档]` |
| 坐标/尺寸单位 | **mil**（PCB 侧统一） | `[文档][运行时]` |
| 网络信息 | **部分能做**。网络本身只有 name/color/length；网络类、差分对、等长组挂在 `PCB_Drc` 上 | `[文档]` |
| 写走线/过孔 | **能做且 `create` 是 `public`**，但需要先打开并激活该 PCB 文档 | `[文档][指南]` |
| 事务/回滚 | **能做**（`beginCommandGroup` 系列，4.1.93+），但是"历史分组"语义，不是数据库事务 | `[文档]` |
| 自动布线 | **能做**，两套：阻塞式 `autoRouting`（有 900s 硬上限）+ 作业模型 `startAutoRouting`（推荐，支持极速引擎） | `[文档]` |
| 局部重布 / 锁已有铜 | **能做**：`RoutingNets` + `existingPrimitiveMode: KEEP` / `engineConfig.keepExisting` | `[文档]` |
| SES 导入（外部布线器回写） | **通道存在，格式契约未公开** → 最高风险项 | `[文档]` |
| 结构化 DRC | **能做**：`checkDetailed()` 返回带类型/坐标/图元 ID 的违规清单 | `[文档]` |
| 制造文件导出 | **能做**：Gerber/钻孔/坐标/BOM 全套，返回 `File` 对象（不是路径，也不是裸二进制） | `[文档]` |
| PCB 侧 Source 批量写接口 | **不可用**（alpha，运行时只有 1 个方法）→ 只能走画布层图元 API | `[运行时]` |

**稳定性基调**：PCB 命名空间里 `public` 的方法很少（`create` 系、`getAllNetsName`、`getNetlist`、`save`、`importChanges`、`selectLayer`、单位换算）。**读取、修改、删除、DRC、制造、自动布线、事务，全部是 `beta`**。`alpha` 在 `doc api` 里几乎不显现，但官方指南明确说 PCB/DMT 的 Source 类是 `@alpha`。

---

## 1. 读取：能否枚举全板走线 / 过孔 / 焊盘 / 器件

### 结论
**能做，而且可以"一次性拿全板"**。有两条路径，语义不同：

| 路径 | 接口 | 分页 | 返回 | 用途 |
| --- | --- | --- | --- | --- |
| **A. 按类型全量拉取**（推荐做全板快照） | `pcb_PrimitiveLine.getAll()` / `pcb_PrimitiveVia.getAll()` / `pcb_PrimitivePad.getAll()` / `pcb_PrimitiveComponent.getAll()` … 每种图元各一次 | **无分页**，一次返回整型数组 | 该类型的完整图元对象（带 getter） | 拿几何数据 |
| **B. 空间/条件分页查询** | `pcb_Primitive.findPrimitives(options)` | **有分页**：`limit` ∈ `1..1000`（默认 200），`cursor` / `nextCursor` | 轻量 `IPCB_PrimitiveSummary`（无几何，只有 bbox） | 拿 ID 清单 / 局部查询 |
| C. 矩形区域查询 | `pcb_Document.getPrimitivesInRegion(left, right, top, bottom, leftToRight?)` | 无分页 | `Array<IPCB_Primitive>` | 视口/局部区域 |

> **关键提醒**：全板读取要调用 **~14 次**（每种图元一次），不是一个"全板"接口。`findPrimitives` 虽然是一个接口，但只给摘要，要几何还得回头 `getAll()` / `get(id)`，等于 N+1。

### 具体类.方法

#### 1.1 走线（含圆弧走线）
`PCB_PrimitiveLine`（`eda.pcb_PrimitiveLine`）

```
getAll(net?: string, layer?: TPCB_LayersOfLine, primitiveLock?: boolean)
    → Array<IPCB_PrimitiveLine>            visibility: beta
get(primitiveIds: string | string[])       → IPCB_PrimitiveLine | IPCB_PrimitiveLine[]   beta
getAllPrimitiveId()                        → string[]                                    beta
get(primitiveId)                           beta
```
`IPCB_PrimitiveLine` 的读取 getter（**均为 `public`**）：
`getState_PrimitiveType` / `getState_PrimitiveId` / `getState_Net` / `getState_Layer` /
`getState_StartX` / `getState_StartY` / `getState_EndX` / `getState_EndY` /
`getState_LineWidth` / `getState_PrimitiveLock`

附加几何能力（beta）：`getAdjacentPrimitives()`、`getEntireTrack()`。

**圆弧走线**走 `PCB_PrimitiveArc`（`eda.pcb_PrimitiveArc`，`getAll()` beta）。官方 remarks 明确："直线和圆弧线均为导线，对应画布的线条走线和圆弧走线"。→ **枚举走线必须 Line + Arc 两类合并**，只查 Line 会漏圆弧。

#### 1.2 过孔
`PCB_PrimitiveVia`
```
getAll(net?: string, primitiveLock?: boolean) → Array<IPCB_PrimitiveVia>   beta
getState_X / getState_Y / getState_HoleDiameter / getState_Diameter /
getState_ViaType (VIA=0 | BLIND=1 | SUTURE=2) /
getState_DesignRuleBlindViaName / getState_SolderMaskExpansion /
getState_Net / getState_PrimitiveLock                      均 public
```
过孔本身**不带层字段**：通孔是全层，盲埋孔只能通过 `DesignRuleBlindViaName` 间接推层（该名字对应 DRC 规则里的盲埋孔项）。→ **想精确知道过孔跨越哪几层，只能读 DRC 规则配置另外查表。**

#### 1.3 焊盘
`PCB_PrimitivePad`
```
getAll(layer?: TPCB_LayersOfPad, net?: string, primitiveLock?: boolean,
       padType?: EPCB_PrimitivePadType /* NORMAL=0 | TEST=1 | MARK_POINT=2 */)
    → Array<IPCB_PrimitivePad>                                   beta
```
getter（public）：`getState_PadNumber` / `getState_X` / `getState_Y` / `getState_Rotation` /
`getState_Pad`（外形）/ `getState_Net` / `getState_Hole` / `getState_HoleOffsetX` /
`getState_HoleOffsetY` / `getState_HoleRotation` / `getState_Metallization` /
`getState_PadType` / `getState_Layer` / `getState_SolderMaskAndPasteMaskExpansion`

> **坑（文档明写）**：`PCB_PrimitivePad.getAll` **不包含封装内嵌图元**（例如 USB-C 定位孔这类 FOOTPRINT 内的 FILL）。封装内非 Pad 图元拿不到。

#### 1.4 器件实例及其位置 / 旋转
`PCB_PrimitiveComponent`
```
getAll(layer?: TPCB_LayersOfComponent, primitiveLock?: boolean)
    → Array<IPCB_PrimitiveComponent>                              beta
getAllPinsByPrimitiveId(primitiveId: string) → Array<IPCB_PrimitiveComponentPad>   beta
getAllPropertyNames()                                            beta
```
getter（public）：`getState_Designator` / `getState_Name` / `getState_Component` / `getState_Footprint` /
`getState_Layer` / **`getState_X` / `getState_Y` / `getState_Rotation`** / `getState_PrimitiveLock` /
`getState_AddIntoBom` / `getState_Model3D` / `getState_Pads` / `getState_UniqueId` /
`getState_Manufacturer` / `getState_ManufacturerId` / `getState_Supplier` / `getState_SupplierId` /
`getState_OtherProperty`

> **器件焊盘（ComponentPad）必须经器件拿**：官方 remarks 明确"你只能通过 `PCB_PrimitiveComponent.getAllPinsByPrimitiveId` 或 `IPCB_PrimitiveComponent.getAllPins` 获取到器件焊盘图元"。且 `getAllPinsByPrimitiveId` **只返回 Pad，封装内 FILL 等不在其中**。

#### 1.5 其他图元（全板快照要一并扫）
`PCB_PrimitivePolyline.getAll()`（板框/折线）、`PCB_PrimitiveFill.getAll()`、`PCB_PrimitiveRegion.getAll()`、
`PCB_PrimitivePour.getAll()`、`PCB_PrimitivePoured.getAll()`（覆铜结果）、
`PCB_PrimitiveString.getAll()`、`PCB_PrimitiveAttribute.getAll()`、`PCB_PrimitiveDimension.getAll()`、
`PCB_PrimitiveImage.getAll()`、`PCB_PrimitiveObject.getAll()` —— **全部 `beta`**。

#### 1.6 图层枚举
`PCB_Layer.getAllLayers()` → `Array<IPCB_LayerItem>`，`beta`
`IPCB_LayerItem`（`public`）：`id`(EPCB_LayerId) / `name` / `type`(SIGNAL | PLANE | SILKSCREEN | SOLDER_MASK | PASTE_MASK | ASSEMBLY | OTHER | CUSTOM) / `color` / `transparency` / `layerStatus`(NOT_USED=0 | SHOW=1 | HIDDEN=2) / `locked`

> **坑（文档明写）**：`getAllLayers()` **包含停用的内层**（16 铜层可能返回 34 个 SIGNAL，其中多个 `layerStatus=0`）。可用层筛选条件：`type === 'SIGNAL' && layerStatus === 1`。

图元类型枚举 `EPCB_PrimitiveType`：`Arc | Component | Pad | ComponentPad | Polyline | Pour | Fill | Region | Line | Via | Dimension | Image | Object | Poured | String | Attribute`。
层 ID `EPCB_LayerId`：`TOP=1`、`BOTTOM=2`、`BOARD_OUTLINE=11`、`MULTI=12`、`INNER_1..30 = 15..44`、`CUSTOM_1..30 = 71..100`、`HOLE=47` 等。

#### 1.7 飞线（未布通关系）
`pcb_Document.getRatlines(options?: IPCB_RatlineQueryOptions)`，`beta`，**分页**，返回 `{ items: IPCB_Ratline[], nextCursor?, hasMore, total? }`
`IPCB_Ratline`（public）：`net` / `startId` / `endId` / `start{x,y}` / `end{x,y}` / `length` / `locked`

### 单位
**PCB 侧统一为 `mil`**，三重证据：
1. `[运行时]` `await eda.sys_Unit.getFrontendDataUnit()` → **`"mil"`**
2. `[文档]` `SYS_Unit` 类 remarks："原理图数据单位跨度等效为 `10mil` 或 `0.01inch`，**PCB 数据单位跨度等效为 `mil`**"
3. `[文档]` `IPCB_DrcViolation.position` 字段描述："坐标单位为 `mil`（与 PCB 其它坐标接口一致）"

**但存在两处例外，必须记住：**
- `IPCB_DrcViolation.minDistance` / `clearance` 单位是 **10 mil**（"与 DRC 原始数据一致，换算为 mil 需乘以 10"）
- **导出接口**的单位是独立参数：`getGerberFile` 默认 `unit='mm'` + 数字格式 `4:5`；`getPickAndPlaceFile` 可选 `'mm' | 'mil'`。**API 读图元是 mil，导出默认是 mm，别串了。**
- 换算函数是 `public`：`sys_Unit.milToMm / mmToMil / milToInch / inchToMil / mmToInch / inchToMm`

### 是否需要先打开文档
读取类接口**同样受"当前激活文档"约束**（见 §3.5）。`[运行时]` 在无 PCB 文档的空编辑器里实测：`pcb_Net.getAllNetsName()` 返回 `null` → 下游 `.length` 抛 `TypeError: Cannot read properties of null`，**没有结构化错误码**。
→ **风险：读接口在无文档时静默返回 `null` 而不是抛 `DOCUMENT_NOT_ACTIVE`，调用方必须自己判空。**

---

## 2. 网络：`PCB_Net` 提供了什么

### 结论
**`PCB_Net` 很薄**。它只给"网络存在性 + 颜色 + 总长度 + 关联图元"，**不给焊盘列表、不给网络类、不给差分对、不给等长组**。
网络类 / 差分对 / 等长组 / 焊盘对组 **全部挂在 `PCB_Drc` 上**（因为它们是 DRC 规则体系的一部分），这是个反直觉但重要的事实。

### 2.1 `PCB_Net`（`eda.pcb_Net`）
| 方法 | visibility | 签名 / 返回 |
| --- | --- | --- |
| `getAllNets()` | **beta** | `→ Array<IPCB_NetInfo>` |
| `getNet(net: string)` | beta | `→ IPCB_NetInfo \| undefined` |
| `getAllNetsName()` | **public** | `→ string[]` |
| `getAllNetName()` | **public** | 同上（重复接口） |
| `getNetLength(net)` | **public** | `→ number` |
| `getNetColor` / `setNetColor` | beta | |
| `getAllPrimitivesByNet(net: string, primitiveTypes?: Array<EPCB_PrimitiveType>)` | **beta** | `→ Array<IPCB_Primitive>` |
| `getNetlist(type?: ESYS_NetlistType)` | **public** | `→ string`（ALLEGRO / PADS / PROTEL2 / JLCEDA_PRO / EASYEDA_PRO / DISA / DISA_SIMULATION） |
| `setNetlist(type?, netlist: string)` | **public** | `→ boolean` ⚠️ **高危写接口** |
| `selectNet` / `unselectNet` / `unselectAllNets` / `highlightNet` / `unhighlightNet` / `unhighlightAllNets` | beta | 纯 UI |

`IPCB_NetInfo`（public，**只有 3 个字段**）：
```ts
{ net: string; color: {r,g,b,alpha} | null; length: number }
```

> **注意 `IPCB_Primitive` 的属性面很窄**：接口只保证 `getState_PrimitiveType` / `getState_PrimitiveId` / `create` / `toAsync` / `toSync` / `isAsync` / `reset` / `done`。`getAllPrimitivesByNet` 返回的数组想读几何，得再按 `primitiveId` 回具体的 `PCB_PrimitiveLine.get(id)` 等。
> 另外 `getAllPrimitivesByNet` 的官方示例里用的是裸字段访问（`first?.net`、`first?.center`、`first?.pcbItemPrimitiveType`），而接口声明里是 `getState_*` 方法。**两种访问风格文档里并存 —— 这是必须实机确认的第一个点。**

### 2.2 每个网络的焊盘列表
**没有直接接口**。三条可行路径：
1. `getAllPrimitivesByNet(net, ['Pad'])`（beta，但要处理 `ComponentPad` 与独立 `Pad` 的区别）
2. `pcb_PrimitiveComponent.getAll()` → 逐器件 `getAllPinsByPrimitiveId()` → 读 `getState_Net()` 自己聚合（**N+1，但数据最全，包含器件焊盘**）
3. 反查：`pcb_PrimitivePad.getAll(undefined, net)`（beta，一次一个网络；且**不含封装内嵌图元**）

### 2.3 网络类 / 差分对 / 等长组 —— 全在 `PCB_Drc`
| 方法 | visibility | 返回 |
| --- | --- | --- |
| `getAllNetClasses()` | **beta** | `Array<IPCB_NetClassItem>` |
| `getAllDifferentialPairs()` | **beta** | `Array<IPCB_DifferentialPairItem>` 或 `{[key:string]: any}` |
| `getAllEqualLengthNetGroups()` | **beta** | `Array<IPCB_EqualLengthNetGroupItem>` |
| `getAllPadPairGroups()` | **beta** | 焊盘对组 |
| `getPadPairGroupMinWireLength()` | beta | |
| `getNetRules()` | **beta** | `Array<{[key:string]: any}>`（**不透明**） |
| `getCurrentRuleConfiguration()` | beta | `Record<string, any> \| undefined`（**不透明**） |
| `getRegionRules()` / `getNetByNetRules()` | beta | |

```ts
IPCB_NetClassItem            { name: string; nets: string[]; color: {r,g,b,alpha} | null }
IPCB_DifferentialPairItem    { name: string; positiveNet: string; negativeNet: string }
IPCB_EqualLengthNetGroupItem { name: string; nets: string[]; color: {r,g,b,alpha} | null }
```

> **重要陷阱（官方示例自带说明）**：`getNetRules()` 返回的 `Track` 字段存的是**规则名**而不是数值，必须拿这个名字回 `getCurrentRuleConfiguration().config.Physics.Track[name]` 里查实际线宽；默认线宽又是"按层 ID 分组"的，要取首层的 `defaultValue`。→ **"某网络该用多宽"这件事没有直接 API，要两跳查表。** 这段从 `startAutoRouting` 的官方示例里可以完整看到。

`IPC*` 系列规则配置是 `Record<string, any>`，**没有 schema**——这是 AI 助手最容易踩空的地方。

---

## 3. 写入：能否程序化增 / 改 / 删走线与过孔

### 结论
**能，而且 `create` 是 `public`（PCB 侧唯一一批"稳定"能力），`modify`/`delete` 是 `beta`。**
但有两个硬前提：**(a) 必须有打开且激活的 PCB 文档；(b) 只能走"画布层图元 API"，PCB 侧没有可用的 Source 批量层。**

### 3.1 走线
```js
// eda.pcb_PrimitiveLine.create —— visibility: public
create(net: string, layer: TPCB_LayersOfLine,
       startX, startY, endX, endY: number,
       lineWidth?: number, primitiveLock?: boolean)
  → IPCB_PrimitiveLine
```
- 线宽省略时按**当前层默认线宽**创建。
- `lineWidth <= 0` 或坐标非有限数值 → 抛 `SYS_ApiError`，`code === ESYS_ApiErrorCode.INVALID_PARAM`。
- ⚠️ **板框层（`BOARD_OUTLINE = 11`）不能用 Line**，必须用 `PCB_PrimitivePolyline`。
- ⚠️ **会自动按相交点分割**：文档原文"走线与已有图元相交处会被原生分割（如调用 200 次可能得到 202 段）" → **几何校验不能只比段数**。

```js
modify(primitiveId: string | IPCB_PrimitiveLine, property: IPCB_PrimitiveLineModifyOptions)
  → IPCB_PrimitiveLine                          // beta
delete(primitiveIds: string | IPCB_PrimitiveLine | string[] | IPCB_PrimitiveLine[])
  → boolean                                     // beta
getAllPrimitiveId() → string[]                  // beta
```
- ⚠️ **`modify` 返回后必须重新 `get()`** 才能读到画布上的最新值（官方示例原文）。返回值不是"已生效"的承诺。

### 3.2 过孔
```js
// eda.pcb_PrimitiveVia.create —— visibility: public
create(net: string, x: number, y: number,
       holeDiameter: number, diameter: number,
       viaType?: EPCB_PrimitiveViaType,          // VIA=0 | BLIND=1 | SUTURE=2
       designRuleBlindViaName?: string | null,   // 盲埋孔规则项名，定义起止层
       solderMaskExpansion?: IPCB_PrimitiveSolderMaskAndPasteMaskExpansion | null,
       primitiveLock?: boolean)
  → IPCB_PrimitiveVia
```
- 几何约束（文档明写）：`holeDiameter > 0`、`diameter > 0`、`diameter > holeDiameter`；非法时抛 `INVALID_PARAM`，**不会留下半成品图元**。
- ⚠️ **副作用**：官方示例注释写"网络不存在会自动创建" → **写一个图元就可能悄悄新增一个网络**，这对"只读校核"的助手是隐患。
- `modify` / `delete` 均 `beta`。

### 3.3 焊盘 / 器件 / 板框 / 覆铜
| 对象 | 方法 | visibility |
| --- | --- | --- |
| 焊盘 | `pcb_PrimitivePad.create(layer, padNumber, x, y, rotation?, pad?, net?, hole?, holeOffsetX, holeOffsetY, holeRotation, metallization, padType?, specialPad?, solderMaskAndPasteMaskExpansion?, heatWelding?, primitiveLock?)` | **public** |
| 器件 | `pcb_PrimitiveComponent.create({libraryUuid, uuid}, layer, x, y)` | **beta** |
| 器件（鼠标交互） | `pcb_PrimitiveComponent.placeComponentWithMouse` / `placeFootprintWithMouse` | beta |
| 板框/折线 | `pcb_PrimitivePolyline.create(net, layer, polygon: IPCB_Polygon, lineWidth?, primitiveLock?)` | **public** |
| 圆弧 | `pcb_PrimitiveArc.create(...)` | beta |
| 覆铜边框 | `pcb_PrimitivePour.create(net, layer, polygon, fillMode, ..., name, clearance, ...)` | beta |
| 覆铜重建 | `pcb_PrimitivePour.rebuildAllCopperRegions()` / `rebuildCopperRegionsByLayer()` | beta |
| 其他（填充/区域/文本/图片/标注/内嵌对象） | `*.create` | 全部 beta |
| 通用删除 | 各类型的 `.delete(ids)` | 全部 beta |
| 通用修改 | 各类型的 `.modify(id, opts)` | 全部 beta |

- `specialPad` 参数文档明写"**当前暂未实现，请勿使用**"。
- 多边形工厂是 `public`：`pcb_MathPolygon.createPolygon` / `createComplexPolygon` / `splitPolygon`。

### 3.4 覆铜重建是必做收尾
`rebuildAllCopperRegions()`（beta，4.1.103+）：重建全部覆铜（含覆铜边框生成的覆铜 + 内电层覆铜）。文档明写"**当前文档未激活或没有编辑权限时，本接口会抛出错误**"、"覆铜区域较多时耗时较长，建议单独调用或在 `beginCommandGroup` 内成组执行"。
→ **改完走线不重建覆铜 = 铜皮还是旧的。**

### 3.5 必须先打开文档 / Tab（硬约束）
- `[指南]`："Before operating document-layer primitives or starting autorouting, open the target schematic page or PCB with `DMT_EditorControl.openDocument()` and wait for `waitForDocumentReady()`; **the document-layer APIs act on the open document**."
- `[文档]` `startAutoRouting`："自动布线作用于**当前激活的 PCB 文档**。未先打开并激活目标 PCB 时，作业可能停在 fan-out 阶段不再推进；新内核会在启动前直接抛 `DOCUMENT_NOT_ACTIVE`"。
- `[文档]` `rebuildAllCopperRegions`：未激活直接抛错。
- `[运行时]` 空编辑器（无 PCB 文档）里：`pcb_PrimitiveLine.getAll()` → `null`（静默），`pcb_SourceDocument` → **`undefined`（不存在）**。
- 官方示例的标准前置步骤：
```js
const pcbUuid = await eda.dmt_Pcb.createPcb();
await eda.dmt_Project.waitForReady();
const tabId = await eda.dmt_EditorControl.openDocument(pcbUuid);
await eda.dmt_EditorControl.waitForDocumentReady(tabId);
```

### 3.6 PCB 侧没有可用的 Source 批量层（关键否定结论）
`[运行时]` 实测（只读反射，在 CLI 自建的空编辑器会话）：
```
Object.keys(eda).filter(k => /^pcb_/i.test(k))
→ 29 个：pcb_3DPreview, pcb_Dfm, pcb_Document, pcb_Drc, pcb_Event, pcb_Layer,
  pcb_ManufactureData, pcb_MathPolygon, pcb_Net, pcb_Primitive, pcb_PrimitiveArc,
  pcb_PrimitiveAttribute, pcb_PrimitiveComponent, pcb_PrimitiveDimension,
  pcb_PrimitiveFill, pcb_PrimitiveImage, pcb_PrimitiveLine, pcb_PrimitiveObject,
  pcb_PrimitivePad, pcb_PrimitivePolyline, pcb_PrimitivePour, pcb_PrimitivePoured,
  pcb_PrimitiveRegion, pcb_PrimitiveString, pcb_PrimitiveVia, pcb_RayTracerEngine,
  pcb_SelectControl, pcb_SourcePrimitiveComponent
eda.pcb_SourceDocument            → undefined
eda.pcb_SourcePrimitiveComponent  → 存在，但原型链上只有 1 个方法：addFromLibraryFile
```
对照原理图侧（`sch_SourcePrimitiveWire` / `sch_SourcePrimitiveComponent` / `sch_SourcePin` 等完整一套、且是官方推荐的"首选"构建方式）——**PCB 侧完全不对等**。
`[指南]` 原文也确认："PCB and DMT Source classes have no callable signatures in `doc api` (marked @alpha or absent from the help namespace)... `PCB_SourceDocument` is not present in the `eda` help namespace."

→ **结论：PCB 的写入只能"一个图元一次调用"，没有批量提交/无渲染快速写入通道。** 这是自研布线器架构上最关键的一条约束。

---

## 4. 事务：`beginCommandGroup` / `commitCommandGroup` / `rollbackCommandGroup`

### 结论
**能做分组与回滚，但它是"撤销历史分组"，不是数据库事务。** 全部 `beta`，全部 `ADD since EDA v4.1.93`。

### 4.1 语义（文档原文提炼）
```js
const { groupId } = await eda.pcb_Document.beginCommandGroup('批量铺铜');
// ... 执行多项写操作 ...
await eda.pcb_Document.commitCommandGroup(groupId);
await eda.pcb_Document.undoLastCommandGroup();   // 一次撤销整组
```

| 方法 | visibility | 签名 | 语义（文档原文） |
| --- | --- | --- | --- |
| `beginCommandGroup(name?: string)` | beta | `→ IPCB_CommandGroupResult { groupId: string }` | "打开后执行的**所有写操作进入同一历史组**，直到 commit 固化或 rollback 撤销。**同一时间只允许存在一个打开的命令组**" |
| `commitCommandGroup(groupId)` | beta | `→ boolean` | "提交后该组内的写操作**固化为一个可撤销单元**" |
| `rollbackCommandGroup(groupId)` | beta | `→ boolean` | "**按逆序撤销**组内已执行的写操作" |
| `undoLastCommandGroup()` | beta | `→ boolean` | 撤销最近一个**已提交**的命令组 |
| `redoLastCommandGroup()` | beta | `→ boolean` | |

### 4.2 编辑失败能否回滚
**能，但必须由调用方自己驱动**：
- 没有"异常自动回滚"。写操作抛错后，组仍处于打开状态，之前已成功的写操作**还在**。要撤销必须显式 `await rollbackCommandGroup(groupId)`。
- 建议的健壮模式：
```js
const { groupId } = await eda.pcb_Document.beginCommandGroup('AI 改版-批次1');
try {
  /* ... 多次 create/modify/delete ... */
  await eda.pcb_Document.commitCommandGroup(groupId);
} catch (e) {
  await eda.pcb_Document.rollbackCommandGroup(groupId);   // 逆序撤销
  throw e;
}
```

### 4.3 边界与不确定
- **不嵌套**（文档只保证"同一时间只允许存在一个打开的命令组"）。
- **没有 savepoint / 隔离级别 / 并发可见性**语义。
- `rollbackCommandGroup` 返回 `boolean`，**不返回"哪些写操作撤销失败"的清单** → 回滚不完整时无从执行差异补偿。
- 跨文档？（例如同时改封装库）未见说明。
- 与 `save()` 的关系、与 `undoLastCommandGroup` 的交互（提交后 undo 是否会把 AI 的改动和用户的手动改动一起撤掉，取决于用户操作历史）→ **需实机验证，见 §10**。

---

## 5. 自动布线：`autoRouting` vs `startAutoRouting`

### 结论
两者**入参语义一致**（`IPCB_AutoRoutingProps`），差别只在执行模型。**工程上应该一律用作业模型。**

| | `autoRouting(props?)` | `startAutoRouting(props?)` |
| --- | --- | --- |
| visibility | **beta** | **beta** |
| 版本 | ADD 3.2.150 / 4.1.66 | **ADD 4.1.79** |
| 返回 | `IPCB_AutoRoutingResult` | `ISYS_JobHandle { jobId }`（**立即返回**） |
| 阻塞 | 一直阻塞到布线结束 | 不阻塞；作业寿命与调用寿命解耦 |
| 超时 | **内部 900 秒硬上限**，CLI `--timeout` **无法覆盖** | 无文档化上限，可 `cancelAutoJob` |
| 超时/取消后果 | **已算出的几何全部丢弃**（"超时后调用 `save()` 图元可能仍为 0/0"） | 同样只在 `state === 'completed'` 时提交；cancel 丢弃 |
| 极速引擎 | **不支持 `ULTRA_FAST`**，传入抛 `INVALID_PARAM` | **支持**，`engineConfig` 承载配置 |
| 进度 | 无 | `getAutoJobStatus` 轮询 |

```js
IPCB_AutoRoutingResult {
  success: boolean;            // 是否走完流程
  totalNetsCount: number;      // 本次参与布线的网络总数
  successNetsCount: number;    // 布通数（与上式同口径）
  failedNets: string[];
  duration: number;            // ms
}
// 布通率 = successNetsCount / totalNetsCount（勿与全板网络总数混用）
```

### 作业模型四个接口（全部 beta）
```js
startAutoRouting(props?) → ISYS_JobHandle { jobId }
getAutoJobStatus(jobId)  → ISYS_JobStatus
cancelAutoJob(jobId)     → boolean
getAutoJobLog(jobId)     → IPCB_AutoJobSnapshot
```
```ts
ISYS_JobStatus {
  jobId: string;
  state: ESYS_JobState;      // queued | running | completed | canceled | failed
  progress: number;          // 0..100 整数百分比
  error?: { code: string; message: string };
  partial?: boolean;         // 中间结果是否已提交
}
IPCB_AutoJobSnapshot {
  logs: ISYS_JobLogEntry[];
  result: IPCB_AutoRouteIterationData | IPCB_AutoLayoutIterationData | null;
  progress: IPCB_AutoJobProgress | null;   // { progress, routabitity?, fitness?, generation?, generationsNum? }
}
```
- `ULTRA_FAST` 的 `result` **恒为 `null`**（该模式不上报迭代快照），只有 `logs` + `progress`。
- `cancelAutoJob` 对极速引擎是**协作式取消**：置标记后立即返回 `true`，引擎在下一个检查点退出；写回前被取消则不留铜。
- **参数校验时机**：极速引擎在 `startAutoRouting` **返回 jobId 之前**就校验图层相关字段（`engineConfig` 整体类型、`layers[]` 形态与元素字段、`classes[].layers` / `pairClasses[].layers` 是否数字数组），不合法立即抛 `INVALID_PARAM`。jobId 返回后才发现的问题只体现在 `getAutoJobStatus` 的失败状态里。

### 5.1 `IPCB_AutoRoutingProps`（入参，public）
```ts
{
  RoutingNets?: 'selected' | 'selectedComponents' | string[];  // 布线网络
  cornerStyle?: EPCB_AutoRoutingCornerStyle;      // DEGREE_45=0 | DEGREE_90=1
  existingPrimitiveMode?: EPCB_AutoRoutingExistingPrimitiveMode; // KEEP='keep' | REMOVE='remove'
  optimization?: EPCB_AutoRoutingOptimization;    // FASTER=0 | COMPLETION=1 | ULTRA_FAST=2
  engineConfig?: IPCB_AutoRouteEngineConfig;      // 极速模式配置
  layers?: Array<TPCB_LayersOfCopper>;            // 必须传启用层，传停用层被静默忽略
  ignoreNets?: string[];
}
```

### 5.2 `IPCB_AutoRouteEngineConfig`（极速引擎配置，public）
> remarks 三条关键语义："只包含规则与策略，不包含几何与网络连接关系"；"全部字段可省略，最小合法配置 `{}`"；"**普通对象递归合并，数组整体替换**；`null` 会替换默认值而非表示继承"；"长度类字段单位为 **mil**（`1 mm = 39.37007874 mil`）；网格计数/搜索预算/代价/时间类字段无量纲"。

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `grid` | `{ pitch?, maxNodes?, alignTo? }` | 网格参数 |
| `rules` | `{ clearance?, padClearance?, edge?, holeToHole?, width?, via?: {d,h}, viaInPadMin?, viaPadGap? }` | **设计规则覆盖（mil）** |
| `layers` | `Array<IPCB_AutoRouteLayerOption>` | 层策略 |
| `pours` | `Array<{ layer: number; net: string }>` | 待写回的整板正片铺铜声明 |
| `classes` | `Array<IPCB_AutoRouteNetClass>` | 单端网络类，**首匹配生效** |
| `pairClasses` | `Array<IPCB_AutoRoutePairClass>` | 差分对类，首匹配生效 |
| `extraPairs` | `Array<{ name, p, n }>` | 追加/覆盖差分对（P/N 必须真实且不同） |
| `pair` | `{ maxTermDist?, viaCost?, turn?, window?, direct?, lattice?, rounds?, order?, skew?, corridor?, twist?, maxStates?, bump? }` | 差分引擎参数 |
| `power` | `{ decouple?, capPattern?, icMinPads?, maxCapDist?, capShare? }` | 去耦策略 |
| `ground` | `{ pattern?, epVias?: {pitch,max}, noDrop?, dropCost?, stitch?: {pairs?, fill?, net?, when?} }` | 地孔/缝合策略 |
| `cost` | `{ via?, turn45?, shortRun?, neck?, guard?, rip?, corridor?, corridorVia?, hist?, histVia?, histRadius? }` | 代价参数（无量纲） |
| `order` | `{ localSpan? }` | 布线次序 |
| `corner` | `{ chamfer? }` | 拐角平滑 |
| `fan` | `{ exit?, icExit?, icPadMax?, apron?, apronCost?, pairExit?, reserveLen?, reserve?, bigPad? }` | 扇出与逃线 |
| `rounds` | `number` | 剩余网络重布轮数 |
| `pfPasses` | `number` | 主协商 pass 数 |
| `maxRip` | `number` | 是否进入主协商分支的判据值 |
| `cluster` | `Array<number>` | **局部重排半径列表（mil）** |
| `clusterTries` | `number` | 局部重排尝试次数 |
| `skipPairs` | `Array<string>` | 排除差分身份的模式数组（P/N 仍可能作为单端布线） |
| `skipNets` | `Array<string>` | 跳过网络名模式数组 |
| **`keepExisting`** | `boolean` | **是否导入现有走线/过孔作为保留铜（只输出新增铜）** |

### 5.3 `IPCB_AutoRouteNetClass`（单端网络类，public）
```ts
{ name?, nets?: string[]  /* 支持 `*` `?` glob 与 /regex/flags */,
  widths?: number[] /* 宽度档，内部降序，优先于 width */, width?, neck? /* 颈缩线宽 */,
  priority? /* 同阶段越大越先 */, viaCost?,
  layers?: number[] /* 允许参与布线的层 ID */, layerCost?: Record<string,number>,
  neckCost?, decouple?: boolean | null }
```
remarks："**同优先级按数组顺序首匹配，命中即停，不叠加**"。

### 5.4 `IPCB_AutoRouteLayerOption`（单层策略，public）
```ts
{ id: number  /* 必须与叠层中的铜层 ID 一致，缺失或写错该层策略不生效 */,
  use?: 'signal' | 'plane' | 'none',
  nets?: string[]; net?: string;      // 平面网络
  cost?: number;                      // 层长度代价倍率
  dir?: 'H' | 'V' | null;             // 方向偏好
  bias?: number }                     // 非偏好方向附加代价
```

### 5.5 `IPCB_AutoRoutePairClass`（差分，public）
```ts
{ name?, pairs?: string[] /* 差分名或 P 网络名模式 */, width?, gap?, guard?, viaCost?, layers?: number[] }
```

### 5.6 `IPCB_AutoRouteIterationData`（迭代最优解，public）
```ts
{ iterationId: number; stage: number; progress: number; finish?: boolean;
  traces: Array<Record<string,any>>;   // 引擎原始结构：path / layer / width / net
  vias:   Array<Record<string,any>>;   // 引擎原始结构：location / size / net
  routabitity?: number; time?: string }
```
remarks："透传布线引擎每次迭代上报的最优解格式化数据；几何字段（`traces`/`vias`）为**引擎原始结构**，扩展消费时按需取用"。
→ **`traces` / `vias` 的字段没有 schema，是 `Record<string, any>`。** 想做"实时可视化布线过程"必须先实机抓一次样本。

### 5.7 `IAutoRouteBoardSources`（板模型句柄集合，**无 visibility 字段**）
这是**平台自己声明的一份"板模型"依赖契约**，也是外部布线器最该复用的读取清单：
```ts
{
  pcb_Layer:               { getAllLayers() };
  pcb_PrimitiveComponent:  { getAll() };
  pcb_PrimitivePad:        { getAll() };
  pcb_PrimitiveLine:       { getAll() };
  pcb_PrimitivePolyline:   { getAll() };
  pcb_PrimitiveArc:        { getAll() };
  pcb_PrimitiveVia:        { getAll() };
  pcb_PrimitiveString:     { getAll() };
  pcb_PrimitivePour:       { getAll() };
  pcb_PrimitiveFill:       { getAll() };
  pcb_PrimitiveRegion:     { getAll() };
  pcb_Net:                 { getAllNetsName() };
  pcb_Drc:                 { getAllDifferentialPairs(); getAllEqualLengthNetGroups();
                             getCurrentRuleConfiguration(); getNetRules() };
  sys_FileManager:         { getDocumentSource() };
}
```
remarks："由调用方传入 `eda` 上的实例，便于测试替换"。→ **官方承认"够建一个完整板模型"的最小 API 面就是这 14 个句柄。**

### 5.8 局部重布（只布指定网络）
**能做，两条路：**
- 常规引擎：`props.RoutingNets: ['VCC','GND','SDA','SCL']` + `props.ignoreNets: ['NC']`。官方示例直接演示。
- 极速引擎：`RoutingNets` / `layers` / `ignoreNets` / `cornerStyle` **不参与**（文档明写）；网络范围改由 `engineConfig.classes[].nets`（glob/regex）+ `skipNets` + `skipPairs` + `pairClasses[].pairs` 控制。
- ⚠️ 常规引擎超时/中断会丢弃全部已算几何，所以**大板重布建议 `RoutingNets` 按网络分批**（文档原文建议）。

### 5.9 锁定已有走线不动
**能做，三个层次：**
1. `existingPrimitiveMode: EPCB_AutoRoutingExistingPrimitiveMode.KEEP`（`'keep'`）—— 常规引擎保留已有导线/过孔。
2. `engineConfig.keepExisting: true` —— 极速引擎"导入现有走线/过孔作为保留铜，**只输出新增铜**"。
3. 图元级 `primitiveLock = true`（`create` 的末位参数、`modify` 可改），配合 `getAll(..., primitiveLock)` 过滤。

⚠️ 但 `KEEP` 只是"保留"，**不等于"把已有铜当成障碍物做避让"** —— 文档没有承诺保留铜会生成禁布区。这是自研布线器的认知分界线（见 §11）。

### 5.10 配套清除 / 扇出
| 方法 | visibility | 说明 |
| --- | --- | --- |
| `clearRouting(type?: 'all' \| 'net' \| 'connection')` | beta | "如若需要指定清除类型，请提前选择指定图元"（依赖当前选区） |
| `fanout(IPCB_FanoutOptions)` | beta | 4.1.93+；批量生成扇出过孔+引出线 |
| `autoLayout` / `startAutoLayout` | beta | 自动布局，同一套作业模型 |
| `pcb_Event.addRealTimeDrcResultEventListener` | beta | 实时 DRC 事件 |

`IPCB_FanoutOptions`（public）：`componentIds: string[]` / `fanoutType` / `operationType: 'Add'|'Remove'` / `bgaFanoutDirect: '45'|'90'` / `viaPadSpacingType: 'PadCenter'|'Custom'` / `viaPadSpacing` / `minChannelSpace` / `includeNoNet` / `fanoutOuter2Rows` / `ignoreDRC` / `track{widthRuleType,width}` / `via{type,sizeType,outsideDiameter,insideDiameter,blindName}`

> ⚠️ `pcb_Event.*` **全部要求在扩展环境里运行**：`addRealTimeDrcResultEventListener` 的 remarks 原文"**本接口仅扩展有效，在独立脚本环境内调用将始终 `throw Error`**"。→ **CLI `invoke` 脚本无法订阅任何事件，只能轮询。**

---

## 6. SES 通道：外部布线器 → 导入结果

### 结论
**通道存在，但输入契约在 API 文档里是空的。这是本次调研里风险最高的一条。**

### 6.1 现有接口（全部 beta，全部无格式说明）
```js
// eda.pcb_Document —— 全部 visibility: beta
importAutoRouteSesFile(autoRouteFile: File)   → boolean   // 导入自动布线文件（SES）
importAutoRouteJsonFile(autoRouteFile: File)  → boolean   // 导入自动布线文件（JSON）
importAutoRouteJsonFile.remarks: "可以使用 SYS_FileSystem.openReadFileDialog 读入文件"
```
- **参数只有一个 `File` 对象**。没有网络过滤、没有层映射、没有单位参数、没有"只导入哪个区域"的开关。
- `doc api --search ses` 全库只命中 2 处：`PCB_Document.importAutoRouteSesFile` 和 `PCB_Drc.getAllNetClasses`（后者是模糊匹配噪音）。
- `doc api --search specctra` → **0 命中**。→ **API 参考里完全没有出现计划布线格式名的说明。**

### 6.2 为什么仍判断这是"外部布线器"通道
平台同时提供了**四件互为镜像的导出接口**（全部 beta）：
| 导出 | 接口 | 产物 |
| --- | --- | --- |
| DSN | `pcb_ManufactureData.getDsnFile(fileName?)` | "自动布线 **DSN** 文件数据" |
| 布线 JSON | `pcb_ManufactureData.getAutoRouteJsonFile(fileName?)` | 自动布线 JSON |
| **JRouter 专用 JSON** | `pcb_ManufactureData.getAutoRouteJsonFileForJRouter(fileName?)` | "**JRouter 专用**自动布线 JSON" |
| 自动布局 JSON | `pcb_ManufactureData.getAutoLayoutJsonFile(fileName?)` | |

→ **"导出 DSN/JSON → 外部或自家布线器 → 导入 SES/JSON"这条闭环是官方设计出来的**，而且 `getAutoRouteJsonFileForJRouter` 的存在说明：**嘉立创自己就有一个外部布线器（JRouter）走这条通道**。这是自研布线器可行性最有力的间接证据。

### 6.3 无法从文档确认的点（必须实机验证）
1. **SES 到底是不是 Specctra `.ses`**（DSN 导出同名族，高度疑似，但文档零证据）。
2. **坐标系与原点**：SES 里是绝对方程？相对画布原点还是数据原点？（PCB_Document 有 `convertCanvasOriginToDataOrigin` / `getCanvasOrigin`，说明两者不同）
3. **单位**：mil？mm？DSN/`getGerberFile` 默认是 mm，而 API 内部是 mil —— **极易差 39.37 倍**。
4. **能否只导入部分网络**：签名里没有过滤参数，只能靠**文件内容本身**只包含子集。平台是否接受"部分 SES"、是否把未提及的网络视为"保持现状"还是"删除铜" —— **完全未知，这是最危险的一点**（导错可能把整板铜删掉）。
5. **与已有铜的合并策略**：导入是追加、覆盖、还是先清空？
6. **失败时的原子性**：返回 `boolean`，失败时是否留下半导入状态？**没有回滚说明。**
7. `importAutoRouteJsonFile` 的 JSON schema 同样未公开 —— 但**它比 SES 更好攻克**：因为 `getAutoRouteJsonFile()` 能从真实板子导出一份完整样本，格式可以靠"导出→读→改→导入"自举反推。

### 6.4 对"外部自研布线器"能不能用
**能用，但必须按"取证先行"的顺序做**，不能先写布线器：
1. 导出 `getAutoRouteJsonFile()` + `getDsnFile()` 拿真实样本；
2. 用真实样本原样 `importAutoRouteJsonFile()` 回写，验证"零改动往返"（幂等）；
3. 只改一处（移动一段线 1 mil），再导入，验证坐标系/单位/方向符号；
4. 逐步加难度（换层、加过孔、改网络、删段），每一步都 `checkDetailed()` + `getAllPrimitivesByNet()` 校核；
5. 最后才做"部分网络"实验：只改一个网络，观察其他网络的铜是否被保留。
> 这五步是"先验证契约、后写算法"，**没有捷径**。

---

## 7. DRC：能否程序化跑 DRC 并拿到结构化违规清单

### 结论
**能，而且这是 PCB 侧设计得最好的一块。** 三个接口分工清楚：

| 方法 | visibility | 签名 | 语义 |
| --- | --- | --- | --- |
| `check(strict, userInterface, includeVerboseError)` | **beta** | `→ boolean \| any[]` | 老接口。`includeVerboseError=true` 返回**分组树**；`false` 返回门禁布尔值 |
| `checkDetailed(options?: {includeGroups?: boolean})` | **beta** | `→ IPCB_DrcResult` | **推荐**。4.1.93+，返回结构化结果 |
| `getDrcResult()` | **beta** | `→ IPCB_DrcResult` | **不重跑**，只返回最近一次结果；未跑过时 `state='notChecked'`。4.1.93+ |

```js
// 非交互门禁（不弹底部 DRC 面板）
const passed = await eda.pcb_Drc.check(true, false, false);
// 结构化明细
const res = await eda.pcb_Drc.checkDetailed({ includeGroups: true });
```

### 7.1 结果结构（全 `public`）
```ts
IPCB_DrcResult {
  state: 'notChecked' | 'checking' | 'passed' | 'failed' | 'incomplete';
  totalCount: number;
  failedItems: number;              // >0 表示结果不完整
  violations: IPCB_DrcViolation[];
  checkedAt?: number;
  groups?: Array<{ name: string; count: number }>;   // 仅 includeGroups: true
}

IPCB_DrcViolation {
  ruleName: string;                 // 规则名
  errorType: string;                // 错误类型
  layerIds: number[];               // 关联图层
  position: { x: number; y: number };  // ★ 单位 mil
  obj1: string;  obj1Type: string;     // 关联对象（图元）
  obj2?: string; obj2Type?: string;
  explanation: string;
  minDistance?: number;             // ★ 单位 10 mil
  clearance?: number;               // ★ 单位 10 mil
  globalIndex: string;              // 图元 ID
}
```
remarks："DRC 与 DFM 的违规项均包含此处声明的字段，各自在此基础上扩展专有字段"。

→ **完全满足"类型 + 坐标 + 涉及网络/图元"的需求**：`errorType` + `position` + `obj1/obj1Type/obj2/obj2Type/globalIndex` + `layerIds`。缺"涉及网络"的直接字段，但可以用 `globalIndex` 回查图元的 `getState_Net()`。

### 7.2 三个必须知道的坑
1. **`check(strict, false, true)` 的返回不是违规总数**：文档原文"`includeVerboseError=true` 时返回**分组树**，顶层数组长度是错误**类别数**而非错误总数"。想数总数必须 `checkDetailed().totalCount`。
2. **`checkDetailed` 可能抛 `INCOMPLETE_RESULT`**：有检查失败的规则时抛此错，文档明写"**不得视为检查通过**"。`failedItems > 0` 同理。
3. **DRC 也做原理图↔PCB 网表比对**（`[指南]`："Besides geometric rules, `PCB_Drc.check()` also compares the schematic netlist with the PCB netlist"）。→ 网表不一致也会以 DRC 形式暴露，这对"改版一致性校验"是白送的能力。

### 7.3 规则体系（同属 `PCB_Drc`，几乎全 beta）
| 能力 | 方法 | visibility |
| --- | --- | --- |
| 读规则配置 | `getRuleConfiguration(name)` | **public** |
| | `getCurrentRuleConfigurationName()` | **public** |
| | `getCurrentRuleConfiguration()` | beta（`Record<string,any>`，无 schema） |
| | `getAllRuleConfigurations()` | beta |
| | `getDefaultRuleConfigurationName()` | beta |
| 写规则配置 | `saveRuleConfiguration` / `renameRuleConfiguration` / `deleteRuleConfiguration` / `setAsDefaultRuleConfiguration` / `overwriteCurrentRuleConfiguration` | beta |
| 网络规则 | `getNetRules` / `overwriteNetRules` / `getNetByNetRules` / `overwriteNetByNetRules` | beta |
| 区域规则 | `getRegionRules` / `overwriteRegionRules` | beta |
| 网络类 | `createNetClass` / `deleteNetClass` / `modifyNetClassName` / `addNetToNetClass` / `removeNetFromNetClass` / `getAllNetClasses` | beta |
| 差分对 | `createDifferentialPair` / `deleteDifferentialPair` / `modifyDifferentialPairName` / `modifyDifferentialPairPositiveNet` / `modifyDifferentialPairNegativeNet` / `getAllDifferentialPairs` | beta |
| 等长组 | `createEqualLengthNetGroup` / `deleteEqualLengthNetGroup` / `modifyEqualLengthNetGroupName` / `addNetToEqualLengthNetGroup` / `removeNetFromEqualLengthNetGroup` / `getAllEqualLengthNetGroups` | beta |
| 焊盘对组 | `createPadPairGroup` / `deletePadPairGroup` / `modifyPadPairGroupName` / `addPadPairToPadPairGroup` / `removePadPairFromPadPairGroup` / `getAllPadPairGroups` / `getPadPairGroupMinWireLength` | beta |

### 7.4 DFM（附加发现）
`PCB_Dfm`（`eda.pcb_Dfm`）：`getDfmRules()` / `getDfmAvailability()` / `checkDfm(IPCB_DfmCheckOptions)` —— **全 beta**，返回 `IPCB_DfmCheckResult`，违规项 `IPCB_DfmIssue` 继承 `IPCB_ViolationBase`（与 DRC 违规同族字段）。→ 可制造性检查也能结构化拿到。

### 7.5 一个限制
`[运行时]`/`[文档]`：**事件订阅在 CLI 脚本里不可用**。`pcb_Event.addRealTimeDrcResultEventListener` 等全部 `beta` 且"仅扩展有效，独立脚本环境调用将始终 `throw Error`"。
→ **AI 助手只能"改完 → 主动跑 checkDetailed → 读结果"的轮询循环，无法做实时反馈。**

---

## 8. 制造文件导出

### 结论
**能导出 Gerber / 钻孔 / 坐标 / BOM 全套，全部返回 `File` 对象**（浏览器 File API 的 File），**不是路径，也不是裸二进制 buffer**。落盘必须再调 `sys_FileSystem.saveFile(file)` 或 `saveFileToFileSystem(uri, fileData, fileName)`。

### 8.1 核心四个
| 方法 | visibility | 签名要点 | 产物 |
| --- | --- | --- | --- |
| `getGerberFile(fileName?, colorSilkscreen?, unit?, digitalFormat?, other?, layers?, objects?)` | **beta** | `unit: 'mm'\|'inch'`（默认 mm）、`digitalFormat: {integerNumber, decimalNumber}`（默认 4:5）、`layers: Array<IPCB_ManufactureDataGerberLayerConfig>`、`objects: Array<'Pad'\|'Via'\|'Track'\|'Text'\|'Image'\|'Dimension'\|'BoardOutline'\|'BoardCutout'\|'CopperFilled'\|'SolidRegion'\|'FPCStiffener'\|'Line'\|'PlaneZone'\|'ComponentProperty'\|'ComponentSilkscreen'\|'TearDrop'>` | **Gerber + 钻孔 打包文件** |
| `getPickAndPlaceFile(fileName?, fileType?, unit?)` | **beta** | `fileType: 'xlsx'\|'csv'`（默认 xlsx）、`unit: 'mm'\|'mil'` | 坐标文件 |
| `getBomFile(fileName?, fileType?, template?, filterOptions?, statistics?, property?, columns?)` | **beta** | 支持模板、过滤规则、统计项、列配置 | BOM |
| `getManufactureData()` | **beta** | 无参 | ⚠️ **仅私有化部署版本有效**，其它版本**始终 throw** |

- **Gerber 默认参数与编辑器「导出 PCB 制版文件」弹窗的「一键导出」一致**：单位 MM、数字格式 4:5、导出板内真实使用的层及钻孔图层。→ **Gerber 里已经包含钻孔层**，不需要单独的钻孔接口（另有 `getFlyingProbeTestFile` 飞针测试文件，beta）。
- 落盘范例（官方）：
```js
const gerberFile = await eda.pcb_ManufactureData.getGerberFile('MyBoard_Gerber');
if (gerberFile) await eda.sys_FileSystem.saveFile(gerberFile, 'Gerber.zip');
```

### 8.2 完整导出清单（除 `getInteractiveBomFile` 外全部 `beta`）
`getGerberFile` / `get3DFile` / `get3DShellFile` / `getPickAndPlaceFile` / `getFlyingProbeTestFile` /
`getBomFile` / `getTestPointFile` / `getNetlistFile` / `getDxfFile` / `getDxfConfigFile` / `importDxfConfigFile` /
`getPdfFile` / `getPdfConfigFile` / `importPdfConfigFile` /
`getIpcD356AFile` / `getIpc2581CFile` / `getOpenDatabaseDoublePlusFile` /
**`getDsnFile`** / **`getAutoRouteJsonFile`** / **`getAutoRouteJsonFileForJRouter`** / `getAutoLayoutJsonFile` /
`getAltiumDesignerFile` / `getPadsFile` / `getPcbInfoFile` / `getIdxFile` / `getDisaFootprintFile` /
`getInteractiveBomFile`（**无 visibility 字段**）

### 8.3 编码坑（文档明写）
- `getPickAndPlaceFile(fileType='csv')` → 实际是 **UTF-16LE + TAB 分隔、且无扩展名**，需按魔数 `b"\xff\xfe"` 判定。
- `getBomFile(fileType='csv')` → 实际是 **UTF-16（带 `b"\xff\xfe"` BOM）**，直接写 `.csv` 会被误解码。
- → **"导出 CSV" = 导出 UTF-16 CSV**，下游脚本必须显式转码。

### 8.4 绝对不要调用的接口
`placeComponentsOrder` / `placeSmtComponentsOrder` / `placePcbOrder` / `place3DShellOrder` /
`getComponentsOrderUrl` / `getSmtComponentsOrderUrl` / `getPcbOrderUrl` / `getLayoutOrderUrl` / `get3DShellOrderUrl`
—— 这些是**真实下单**接口（全部 beta）。AI 助手里应当直接加黑名单。

---

## 9. 不成熟标注总表（`visibility`）

> 这是判断稳定性的核心依据。CLI 通用 `visibility` 只有三档：`public` / `beta` / `alpha`；另有**部分条目完全没有 `visibility` 字段**（视为未分级，风险等同或高于 alpha）。

### 9.1 关键方法逐条
| 类别 | 方法 | visibility |
| --- | --- | --- |
| **写** | `pcb_PrimitiveLine.create` | **public** |
| | `pcb_PrimitiveVia.create` | **public** |
| | `pcb_PrimitivePad.create` | **public** |
| | `pcb_PrimitivePolyline.create` | **public** |
| | `pcb_PrimitiveArc.create` | beta |
| | `pcb_PrimitiveComponent.create` | beta |
| | `pcb_PrimitivePour.create` | beta |
| | `pcb_PrimitivePoured.create` / `.modify` | **无 visibility 字段** |
| | 各类型 `.modify` / `.delete` | **全部 beta**（无一例外；`PCB_PrimitivePoured.create/.modify`、`PCB_PrimitiveAttribute.create` 连 visibility 字段都没有） |
| **读** | `pcb_Primitive.findPrimitives` | beta |
| | `pcb_PrimitiveLine.getAll` / `.get` / `.getAllPrimitiveId` | beta |
| | `pcb_PrimitiveVia.getAll` | beta |
| | `pcb_PrimitivePad.getAll` | beta |
| | `pcb_PrimitiveComponent.getAll` / `.getAllPinsByPrimitiveId` | beta |
| | `pcb_Layer.getAllLayers` | beta |
| | 各类型 `getState_*`（图元属性 getter） | **public** |
| | 各类型 `setState_*` | beta |
| | `pcb_Document.getPrimitivesInRegion` / `getPrimitiveAtPoint` / `getRatlines` | beta |
| **网络** | `pcb_Net.getAllNetsName` / `getAllNetName` / `getNetLength` / `getNetlist` / `setNetlist` | **public** |
| | `pcb_Net.getAllNets` / `getNet` / `getAllPrimitivesByNet` | beta |
| | `pcb_Drc.getAllNetClasses` / `getAllDifferentialPairs` / `getAllEqualLengthNetGroups` / `getNetRules` / `getCurrentRuleConfiguration` | beta |
| **事务** | `beginCommandGroup` / `commitCommandGroup` / `rollbackCommandGroup` / `undoLastCommandGroup` / `redoLastCommandGroup` | **全 beta**（4.1.93+） |
| **自动布线** | `autoRouting` / `startAutoRouting` / `getAutoJobStatus` / `cancelAutoJob` / `getAutoJobLog` | **全 beta** |
| | `clearRouting` / `fanout` / `autoLayout` / `startAutoLayout` | beta |
| | `IPCB_AutoRouteEngineConfig` / `NetClass` / `PairClass` / `LayerOption` / `IterationData` / `AutoRoutingProps` / `AutoRoutingResult` / `IAutoRouteBoardSources` | 类型本身 `public`（但 `IAutoRouteBoardSources` **无 visibility 字段**） |
| **SES** | `importAutoRouteSesFile` / `importAutoRouteJsonFile` / `importAutoLayoutJsonFile` | **全 beta** |
| | `pcb_ManufactureData.getDsnFile` / `getAutoRouteJsonFile` / `getAutoRouteJsonFileForJRouter` | **全 beta** |
| **DRC** | `check` / `checkDetailed` / `getDrcResult` | **全 beta** |
| | `getRuleConfiguration` / `getCurrentRuleConfigurationName` | **public** |
| | 其余规则/网络类/差分对/等长组增删改查 | beta |
| **制造** | `getGerberFile` / `getPickAndPlaceFile` / `getBomFile` / `getDsnFile` / `get3DFile` … | **全 beta** |
| | `getManufactureData` | beta + **仅私有化版本有效** |
| | `getInteractiveBomFile` | **无 visibility 字段** |
| **图层** | `pcb_Layer.selectLayer` | **public** |
| | `getAllLayers` / `getStackup` / `setTheNumberOfCopperLayers` / `modifyLayer` … | beta |
| **单位** | `sys_Unit.milToMm` 等 6 个换算 | **public** |
| | `sys_Unit.getFrontendDataUnit` | beta |
| **事件** | `pcb_Event.*`（含 `addRealTimeDrcResultEventListener`） | **全 beta + 仅扩展环境有效** |
| **DFM** | `pcb_Dfm.getDfmRules` / `getDfmAvailability` / `checkDfm` | **全 beta** |

### 9.2 结构性结论
1. **`public` 只覆盖"造一个图元"和"读一个网络名"**。凡是"修改既有设计"、"批量"、"事务"、"检查"、"导出"，一律 `beta`。
2. `beta` 在本产品里的实际语义不是"不可用"，而是"**接口存在、行为已实现、但签名/语义可能变**"。4.1.93 / 4.1.79 / 4.1.103 这些带 `ADD since` 的条目说明它们正在快速演进 —— **参赛作品必须锁定版本 4.1.126**。
3. **PCB 侧没有 `public` 的批量写通道**（Source 层是 alpha 且运行时缺失），这是最大的架构性缺口。
4. 有 4 个条目**完全没有 `visibility` 字段**：`PCB_PrimitiveAttribute.create`、`PCB_PrimitivePoured.create`/`.modify`、`PCB_PrimitiveComponentPad.setState_Layer`/`setState_PadNumber`/`reset`、`PCB_ManufactureData.getInteractiveBomFile`、`PCB_MathPolygon.calculateBBoxHeight`、`PCB_Event` 部分。**当作"未分级、不可依赖"处理更安全。**

---

## 10. 不确定或需要实机验证的点

> 本节是本文档里**最该被认真对待**的一节。以下每一条都因为"只读调研"的约束而未能验证 —— 验证它们都需要打开一块真实 PCB 并可能产生写入。

### P0（阻塞性，不验证就不能出方案）
| # | 待验证 | 为什么重要 | 建议验证方式 |
| --- | --- | --- | --- |
| 1 | **SES 文件真实格式**（是否 Specctra `.ses`、坐标原点、单位、层命名映射） | 决定"外部布线器"路线成立与否 | 在一份**可丢弃的**副本工程上：`getDsnFile()` 导出 → 用开源 Specctra 布线器跑一遍 → `importAutoRouteSesFile()` → 观察 |
| 2 | **`importAutoRouteSesFile` 对未提及的网络/已有铜是"保留"还是"清除"** | 猜错会**删掉整板铜**，不可接受 | 同上；导入前后 `getAllPrimitivesByNet()` 逐网络对比 |
| 3 | **`importAutoRouteJsonFile` 的幂等性**（导出→原样导入→是否有变化） | 决定能否把它当安全写通道 | 同 #2 |
| 4 | **能否只导入部分网络** | 决定"局部重布"能否走 SES/JSON 通道 | 构造只含 1 个网络的 SES/JSON，观察其余网络 |
| 5 | **`getAutoRouteJsonFileForJRouter` 与 `getAutoRouteJsonFile` 的差异** | JRouter 格式可能就是"官方外向格式"，最该抄的样本 | 两个都导出，diff |

### P1（影响正确性）
| # | 待验证 |
| --- | --- |
| 6 | **图元属性访问风格**：`getState_*()` 方法 与 裸字段（`first?.net` / `first?.center` / `first?.pcbItemPrimitiveType`）在文档里并存，实际返回哪个 |
| 7 | **`getPrimitivesInRegion(left, right, top, bottom)` 的坐标系**：是数据坐标还是画布坐标？（`convertCanvasOriginToDataOrigin` 的存在说明两者可能不同） |
| 8 | **`minDistance` / `clearance` 的 10-mil 单位**是否真的是 10 mil（文档这么说，但需要一次真实 DRC 结果对照） |
| 9 | **`getAll()` 在超大板上的行为**：无分页，是否 OOM / 超时？`invoke --timeout` 默认 60s 够不够 |
| 10 | **`getAllPrimitivesByNet(net)` 与 `pcb_PrimitivePad.getAll(undefined, net)` 是否包含封装内嵌焊盘**（两处 remarks 说法不同） |
| 11 | **`beginCommandGroup` 的嵌套/异常行为**：组内抛错后组是否仍在打开状态？能否再 begin？ |
| 12 | **`rollbackCommandGroup` 部分失败**：返回 `boolean` 但不返回明细，失败后如何收敛？ |
| 13 | **`undoLastCommandGroup` 与用户手动操作的交互**：会不会把用户的历史一并撤掉 |
| 14 | **`getState_Rotation` / `COMPONENT.angle` 的符号约定**：API 逆时针为正，`[指南]`说 PCB 文件 `COMPONENT.angle` 跟随 API 角度（与原理图的 `(360-angle)%360` 不同），需实测确认 |
| 15 | **`pcb_PrimitiveComponent.create` 在**离线/半离线**模式下的库解析**：需要 `libraryUuid` + `uuid`，半离线时系统库是否可用 |
| 16 | **`addFromLibraryFile`（PCB Source 唯一方法）的实际能力**：能否绕过"必须打开文档"的限制？ |

### P2（影响体验/性能）
| # | 待验证 |
| --- | --- |
| 17 | `IPCB_AutoRouteIterationData.traces` / `vias` 的**真实字段结构**（文档只说是 `Record<string, any>`，形如 `path/layer/width/net`） |
| 18 | 极速引擎 `ULTRA_FAST` 在真实板上的**实际耗时与质量**（`result` 恒 null，只有 `logs`，过程不可视） |
| 19 | `engineConfig.keepExisting: true` 时，保留铜是否被当作**障碍物**参与避让（文档只承诺"保留"） |
| 20 | `startAutoRouting` 在**无文档激活**时是否 100% 抛 `DOCUMENT_NOT_ACTIVE`（新内核承诺，旧内核只"可能停在 fan-out"） |
| 21 | `clearRouting` 的"提前选择指定图元"具体指什么选区语义 |
| 22 | 读接口在**无激活文档**时返回 `null` 而非抛错 —— 这是 bug 还是设计？`[运行时]` 已确认现象，但未确认是否所有接口一致 |

---

## 11. 对"自研布线器"的建议

### 11.1 三条写入通道的取舍（结论先行）

| 通道 | 能力 | 主要代价 | 结论 |
| --- | --- | --- | --- |
| **A. 直接写图元**（`pcb_PrimitiveLine/Via.create`） | 精确、可控、`create` 是 `public`、可进命令组回滚 | ① 一次一个图元，无批量接口；② **自动按相交点分割**（200 次调用 → 202 段），几何校验极难；③ 每个图元都是一次画布操作，千级图元不行；④ 需要激活文档；⑤ 写 via 会**自动创建不存在的网络**；⑥ 写完必须 `rebuildAllCopperRegions()` | **只做"小修小补"通道**（挪一段线、加一个过孔、改线宽），不做全板布线主通道 |
| **B. SES / JSON 导入**（`importAutoRouteSesFile` / `importAutoRouteJsonFile`） | 批量、引擎原生、保留网络/焊盘语义、产物规模不受限 | ① 格式**完全未公开**；② 返回 `boolean`，失败无明细；③ 无网络过滤参数；④ 全 beta；⑤ 对已有铜的处理策略未知（**可能删铜**） | **应当作为全板布线主通道**，但必须先完成 §10 的 P0 五项取证 |
| **C. 内置引擎调参**（`startAutoRouting` + `engineConfig`） | 零格式风险、有进度/取消/日志、`keepExisting` 能保已有铜、可按网络分批 | ① 只能调参数，改不了算法；② `ULTRA_FAST` 过程不可视（`result` 恒 null）；③ 常规引擎 900s / 作业取消即丢弃结果 | **最省力、风险最低的"能赢"路径** |

### 11.2 推荐架构（分层）

```
┌─ 发现层（只读，最稳）
│   pcb_Layer.getAllLayers()                        → 叠层（过滤 layerStatus===1）
│   pcb_PrimitiveComponent.getAll()                  → 器件 + X/Y/Rotation
│   pcb_PrimitiveComponent.getAllPinsByPrimitiveId()  → 器件焊盘（唯一的焊盘权威来源）
│   pcb_PrimitivePad.getAll()                         → 独立焊盘（不含封装内嵌）
│   pcb_PrimitiveLine.getAll() + pcb_PrimitiveArc.getAll()  → 走线（★ 两类别漏）
│   pcb_PrimitiveVia.getAll()                         → 过孔
│   pcb_PrimitivePolyline/Region/Fill/Pour.getAll()   → 板框/禁布/覆铜
│   pcb_Net.getAllNetsName() + getNetLength(net)      → 网络 + 长度
│   pcb_Drc.getAllNetClasses / getAllDifferentialPairs / getAllEqualLengthNetGroups
│   pcb_Drc.getCurrentRuleConfiguration + getNetRules → 线宽/间距（两跳查表）
│   = 恰好就是 IAutoRouteBoardSources 声明的那 14 个句柄
│
├─ 计算层（纯离线，无 API 依赖）
│   自研布线算法在新加坡/本地跑，输入是上一步导出的板模型
│
├─ 写回层（三选一，按改动规模）
│   小改 (< ~50 图元)  → A：直接写图元，包在 beginCommandGroup 里
│   大改 / 全板        → B：JSON/SES 导入（前提：P0 取证完成）
│   想省事 / 想稳      → C：startAutoRouting + engineConfig 调参
│
└─ 校核层（闭环）
    pcb_Drc.checkDetailed({includeGroups:true})  → 结构化违规 + DRC 自带网表比对
    pcb_PrimitivePour.rebuildAllCopperRegions()  → 覆铜重建（改完必做）
    pcb_PrimitiveLine.getAll() 前后对比           → 但注意会自动分段，别用"段数"当校验量
    pcb_Dfm.checkDfm()                            → 可制造性
```

**一条硬规矩**：任何写操作批次都必须
```js
const { groupId } = await eda.pcb_Document.beginCommandGroup('AI改版');
try { /* writes */ await eda.pcb_Document.commitCommandGroup(groupId); }
catch (e) { await eda.pcb_Document.rollbackCommandGroup(groupId); throw e; }
```
且提交前**不要** `save()`（`save` 是 `public`，但会把中间态落到 `.eprj3`，两向同步会立刻写盘）。

### 11.3 内置自动布线已经覆盖了什么（自研别硬碰）

从 `IPCB_AutoRouteEngineConfig` 的字段覆盖面可以相当准确地反推内置极速引擎的能力清单：

| 内置已覆盖 | 对应字段 |
| --- | --- |
| 单端布线（网格 A*，带搜索预算/对齐） | `grid.{pitch,maxNodes,alignTo}` |
| 45°/90° 拐角风格 + 拐角倒角平滑 | `cornerStyle`、`corner.chamfer` |
| **差分对布线**（含 P/N 偏移、保护带、最大端距、转折惩罚、skew 控制、走廊） | `pairClasses`、`extraPairs`、`pair.*` |
| **扇出与逃线**（含 BGA 45°/90°、IC 逃线、预留长度） | `fan.*`、`fanout()` |
| **平面/内电层**（层用途 signal/plane/none、平面网络） | `layers[].use`、`layers[].net(s)` |
| **去耦策略**（电容就近 IC、共享比例、最大距离） | `power.*` |
| **地孔 / 缝合**（EP 过孔阵列、缝合间距、缝合网络） | `ground.*` |
| **rip-up & reroute**（重布轮数、协商 pass、进入协商的判据） | `rounds`、`pfPasses`、`maxRip` |
| **局部重排**（按半径列表做局部优化） | `cluster`、`clusterTries` |
| **代价模型可调**（过孔/45°/短段/颈缩/保护带/rip/走廊/历史） | `cost.*` |
| **按网络类分层约束**（线宽档/颈缩/优先级/层限制/逐层代价） | `classes.*` |
| **保留已有铜，只出新增** | `keepExisting`、`existingPrimitiveMode: KEEP` |
| 分层方向偏好（H/V）+ 方向偏置代价 | `layers[].dir/.bias` |
| 整板正片铺铜写回 | `pours[]` |
| 进度/布通率/结构化日志/可取消 | `getAutoJobStatus` / `getAutoJobLog` / `cancelAutoJob` |
| 自动布局（GA） | `startAutoLayout`（`fitness` / `generation` / `generationsNum`） |

→ **"能布通"这件事本身已经不再是护城河。** 内置引擎已经覆盖到"差分 + 扇出 + 平面 + 去耦 + 缝合 + rip-up + 局部优化 + 代价可调"这个层级。

### 11.4 自研还能在哪赢（按可行性排序）

| 方向 | 为什么内置覆盖不到 | 落地难度 |
| --- | --- | --- |
| **① 改版最小扰动（minimal-diff re-route）** | 内置只有 `KEEP`/`REMOVE` 两个二元开关，是"重布 or 不重布"；**没有"只动受影响的网络、其余铜视为不可动障碍、并最小化几何变化量"的目标函数**。而 `RoutingNets` 已经天然支持子集网络。这是"AI 辅助工程改版"最正当的价值点。 | 中（读 + 调参 + 少量直写即可） |
| **② 可解释的变更计划 + 校核闭环** | 内置只给布通率和 `failedNets`，**不给"为什么这样布"、不给人类可复核的 diff 说明**。把"改了什么、为什么、违反哪些约束、风险等级"结构化输出，是 LLM 的天然优势。 | **低（纯读 + DRC + 文本生成）** |
| **③ 内置代价模型没暴露的约束** | `cost.*` 只能调系数，**不能引入新约束项**：阻抗控制的按层线宽、长度匹配到具体 stackup、热焊盘/散热通道避让、天线净空、机械/结构件避让（除非用 `Region` 禁布区间接表达）、多板一致性。 | 中高（需 SES/JSON 通道） |
| **④ 非标准几何** | 弧形走线（`PCB_PrimitiveArc` 存在但内置布线只给 45°/90°）、柔性板/刚挠结合、异形板。 | 高（通道受限） |
| **⑤ 参数搜索/自动调参** | 内置的 `engineConfig` 参数空间极大（`cost` 11 项 + `grid` 3 项 + `pair` 13 项 + `fan` 9 项 + `rounds/pfPasses/maxRip/cluster`），**它是给专家手调的，没有自动搜索**。用 DRC 通过率 + 总长 + 过孔数 + 差分 skew 做目标，做贝叶斯/进化搜索，是**纯只读闭环、零格式风险**的最快产出点。 | **低（完全可做，且能立刻演示）** |
| **⑥ 跨域协同（原理图 → PCB 一致性）** | DRC 自带网表比对，但**没有"原理图改了 → 自动推算 PCB 该改什么"的能力**。`importChanges()` 是 `public` 但只是机械导入。 | 中 |

**我最推荐的参赛叙事**：不要讲"我写了个更好的布线器"（打不过内置的成熟度，且通道未验证），要讲
> **"AI 改版助手 = 最小扰动重布 + 可解释变更计划 + 参数自动搜索闭环"**，
> 底层写回用 **C（内置引擎调参）+ A（小范围直写）** 保证今天就能跑通，
> 把 **B（SES/JSON）** 作为"已打通的扩展通道"并诚实标注其五项待验证风险。

### 11.5 工程硬约束（写进架构里，别踩）
1. **锁版本 4.1.126**。§9.2 已说明 beta 接口在 4.1.79 / 4.1.93 / 4.1.103 连续变更。
2. **半离线 + `.eprj3` 双向同步**：`[指南]` 明写"不要读写 `.eprj3` 文件本身，编辑器与磁盘双向同步，并发编辑会打架并损坏工程"。**所有改动必须走 API。**
3. **`--mcp http` 无 token 会把编辑器暴露给任何能访问该端口的人** —— 参赛演示环境必须设 `--token` + 绑 `127.0.0.1`。
4. **`session close --destroy`**：CLI 开的窗口要收，但**绝不要关用户自己开的会话**。
5. **黑名单**：`placePcbOrder` / `placeComponentsOrder` / `placeSmtComponentsOrder` / `place3DShellOrder` / `getPcbOrderUrl` 等下单接口，以及 `pcb_Net.setNetlist`（`public` 但能整体替换网表）。
6. **`getManufactureData()` 在非私有化版本必 throw** —— 别写进 happy path。
7. **导出类 API 返回 `File` 对象**，必须 `sys_FileSystem.saveFile` 落盘；CSV 是 UTF-16，要转码。
8. **CLI 脚本里不能用事件**（`pcb_Event.*` 会 throw）→ 一切反馈都必须轮询。

---

## 附：复现命令

```powershell
$exe = 'F:\Program Files\lceda-pro\lceda-pro.exe'

# PowerShell 直接捕获不到这个程序的 stdout，必须用 (& $exe ... | Out-String)
(& $exe doc api --class-name PCB_Document                                  2>&1 | Out-String)
(& $exe doc api --class-name PCB_Document --method-name startAutoRouting   2>&1 | Out-String)
(& $exe doc api --class-name IPCB_AutoRouteEngineConfig                    2>&1 | Out-String)
(& $exe doc api --class-name IPCB_DrcViolation                             2>&1 | Out-String)
(& $exe doc api --search route                                             2>&1 | Out-String)

# 运行时只读探针（在 CLI 自建的空编辑器会话里，纯反射，零写入）
(& $exe doctor                                                             2>&1 | Out-String)
(& $exe session list                                                       2>&1 | Out-String)
(& $exe invoke --session <sessionId> --code-file probe_readonly.js         2>&1 | Out-String)
#   probe_readonly.js: 读 sys_Unit.getFrontendDataUnit()、Object.keys(eda) 里 pcb_* 的键、
#                       以及 pcb_SourceDocument / pcb_SourcePrimitiveComponent 的存在性与方法面

# 官方 AI 指南（对 API 文档的补充，含单位/坐标/写入约束表）
# https://prodocs.lceda.cn/storage/texts/api/guide/cli-for-ai.md
```

**已确认的会话状态**：`doctor` → `connected: true`，`bridgeVersion: 4.1.126.e878aa07`，`versionMatch: true`；`session list` → 仅 1 个 `origin: cli`、`headless: true`、`path: null` 的空编辑器会话（**无工程**）。本次调研**未** `open` 任何工程、**未** `invoke` 任何写操作、**未** 触碰 `config.json`。
