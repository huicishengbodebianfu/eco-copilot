# 嘉立创 EDA 专业版 · 原理图侧 JavaScript API 边界调研

> 调研对象：EasyEDA Pro 桌面客户端内置 CLI（`F:\Program Files\lceda-pro\lceda-pro.exe`，v4.1.126，HALF_OFFLINE）
> 调研方式：`lceda-pro doc api --class-name / --method-name / --search` 只读查询，未创建/修改任何工程，未改动 `config.json`。
> 用途：为「AI 辅助 PCB 工程改版助手」提供技术可行性依据。

## 0. 结论速览

| 问题 | 结论 |
|---|---|
| 能否枚举元件/导线/网络标签 | **能**。`SCH_Document.getElementsInRegion`（public）一次调用取回 9 类元素；元件型号需再逐件 `SCH_SourcePrimitiveComponent.get` |
| 坐标单位 | **10 mil**（源数据层与区域查询一致）；Y 轴向上，`Wire.add` 入参做 Y 轴换算 |
| 引脚连接点坐标 | **已提供**，`SCH_SourcePin.getGeometry` 直接给 `x/y`（连接点）+ side/length/direction/bodyBBox，**无需自己算** |
| 换型号/换封装保留位号与连线 | **能**，`SCH_SourcePrimitiveComponent.replace`（public），保留 primitiveId 与位号、保留 PCB 器件关联 |
| 新增 / 删除元件 | **能**（`add` / `remove`，public）。但 `add` 会重排 `Unique ID`，**破坏与已有 PCB 的关联** |
| 引脚重映射 | **无专用 API**（`swap`/`remap` 检索为 0 命中）。最接近的是 `SCH_Netlist.setNetlist`（网表级整体重连）或"删线→改标签→重连线"手工三件套 |
| 网表导出 | **能**，`SCH_ManufactureData.getNetlistFile`（beta），7 种格式 |
| 网表等价性比对 | **有内置接口** `SYS_Tool.netlistComparison`（beta），但入参语义存疑（见 §11） |
| ERC/DRC | **能**，`SCH_Drc.check`（beta）可拿结构化 `ISCH_DrcError[]` |
| 写导线/网络标签 | **能**，但**端点必须严格一致、不做吸附**，只接受水平/垂直段 |

### 0.1 关键架构事实：两层 API

本机存在**两套并行**的原理图 API，能力与约束完全不同，选错层会直接踩坑：

| | **Source 层**（`sch_SourcePrimitive*` / `sch_SourcePin` / `sch_SourceDocument`） | **Primitive 层**（`sch_Primitive*`） |
|---|---|---|
| 可见性 | 全部 `public` | 几乎全部 `beta`（`create` 为 `beta`，`delete` 为 `beta`） |
| 寻址方式 | `projectId` + `schematicName` + `pageName` 三元组 + 数据 ID | 画布 `primitiveId`（来自当前画布） |
| 依赖图页打开 | **否**（"不依赖当前打开的图页"） | **是**（作用于当前激活图页） |
| 返回值 | `{ok:true,value} \| {ok:false,error:{code}}` | 图元状态对象 `getState_*` |
| 写入生效 | **强制异步落盘**，返回 ok 仅表示进队列 | 画布即时 |
| 读网表/DRC | 需先等画布重建 | 直接读 |

> Source 层的 `remarks` 反复强调：**"落盘与画布计算是两条独立链路，各有一个等待接口"**。这是整个调研中最重要的工程约束（详见 §8）。

### 0.2 调用命名

类 → 命名空间驼峰：`SCH_SourcePrimitiveComponent` → `eda.sch_SourcePrimitiveComponent`；`SCH_Drc` → `eda.sch_Drc`；`SYS_Tool` → `eda.sys_Tool`。（`callPath` 字段已由 CLI 给出，例如 `sch_SourcePrimitiveComponent`。）

---

## 1. 读取：枚举元件 / 导线 / 网络标签

**结论**：能读全，但要分两步——**区域查询拿清单，逐件 get 拿型号**。区域查询不返回器件名/符号名/封装名。

### 1.1 主入口：`SCH_Document.getElementsInRegion` — `public`

`ADD since EDA v4.1.83`，CLI 中标注 `recommendedFor: [{role:"cli", note:"一次调用取回区域内全部元素的业务属性，无需逐图元查询"}]`，且类注释称其为**"全页唯一的区域 / 过滤入口"**。

```
sch_Document.getElementsInRegion({
  projectId, schematicName, pageName,
  region: { minX, minY, maxX, maxY },   // 轴对齐矩形，单位 10mil
  types?: ESCH_SourceElementType[]      // 省略 = 全部 9 类
})
→ { ok:true, value: ISCH_DocumentRegionElement[] }
```

要点：
- **"与区域有交集即算命中，不要求元素整体落入"** —— 想拿全页就传一个覆盖全页的大矩形。
- **要求工程已在前端打开**，否则返回 `ESCH_SourceErrorCode.PROJECT_NOT_FOUND`。这与 `sch_SourceDocument` 下"不依赖前端已打开图页"的接口不同，是两层的分野。
- 全页枚举的可靠做法：`region` 取极端值（如 `minX:-1e9, minY:-1e9, maxX:1e9, maxY:1e9`）——文档说明 `minX>=maxX` 或 `minY>=maxY` 视为空区域，故须保证大小关系正确。

**返回字段（`ISCH_DocumentRegionElement`，public）**：

| 字段 | 类型 | 说明 |
|---|---|---|
| `primitiveId` | string | 图元 ID（可直接喂给 updateNetLabel / removeNetFlag） |
| `type` | `ESCH_SourceElementType` | 9 类之一 |
| `designator` | string? | 位号，**仅器件携带** |
| `x` / `y` | number? | 锚点坐标（器件、网络符号、网络标签） |
| `rotation` | number? | 旋转角度 |
| `mirror` | boolean? | 是否镜像 |
| `net` | string? | 网络名（导线 / 网络标签 / 网络符号） |
| `line` | `number[][]`? | 折线点序列，**仅导线携带** |
| `text` | string? | 文本内容（文本、网络标签） |
| `geometry` | object? | 图形几何（矩形/圆形/圆弧/多边形） |
| `parentId` | string? | 父图元 ID，**仅挂在导线上的网络标签**，值为所属导线组 ID |

`ESCH_SourceElementType`（public，9 值）：`Component` / `Wire` / `Text` / `Rectangle` / `Circle` / `Arc` / `Polygon` / `NetLabel` / `NetFlag`。
**注意：没有 `Junction`。** 结点圆点是派生渲染标记，不可保存（见 §7）。

### 1.2 元件详情：`SCH_SourcePrimitiveComponent.get` — `public`

`ADD since EDA v4.1.83`。**支持两种寻址**：`{primitiveId}`（精确）或 `{designator}`（业务便利入口，如 `'U1'`）；两者同时给出返回 `PARAM_CONFLICT`，都不给返回 `PARAM_REQUIRED`。

返回 `ISCH_SourcePrimitiveComponentDetail`（public）：

| 字段 | 类型 |
|---|---|
| `primitiveId` | string |
| `designator` | string |
| `x` / `y` | number（锚点，**不是外形中心**） |
| `rotation` | number |
| `mirror` | boolean |
| `subPartName` | string（多 Part 部件标识） |
| `properties` | `{[key:string]: string}` |
| `pins` | `ISCH_SourcePrimitiveComponentPinItem[]` |

`ISCH_SourcePrimitiveComponentPinItem`：`pinId` / `pinNumber` / `pinName` / `x` / `y`（**引脚连接点坐标**）。

**器件名/符号名/封装名从哪来**：`properties` 键值表。保留键集合为 `Symbol` / `SymbolName` / `Device` / `DeviceName` / `Devices` / `Footprint` / `FootprintName` / `Footprints` / `Unique ID`——这些由内部维护，`get` 会返回，但**整表回传给 add/update 会被整次拒绝**（见 §3.4）。

### 1.3 导线与网络标签

- **导线**：区域查询 `types:['Wire']` → `line`（折线点序列）+ `net`。
- **网络标签**：区域查询 `types:['NetLabel']` → `text`（标签原文）+ `net` + `parentId`。
  **Source 层没有 `getNetLabel`**（`SCH_SourcePrimitiveAttribute` 只有 `addNetLabel`/`updateNetLabel`/`removeNetLabel`）。**区域查询是读网络标签的唯一 Source 途径**。

⚠️ **网络名的三套语义**（文档明写，极易踩坑）：
- 导线 `net` = 工程 AST 的**组级规范名**（AST 未就绪时回退保存值），可能含跨页前缀 / I/N 显示改写；
- 网络标签 `net` / `text` = 该标签**自身源码原值**（保留 `~...~` 上划线标记），**与所属导线的组级名可能不同**；
- 网络符号 `net` = `Name` 优先，空时回退 `Global Net Name`。
> 需要导线的组级规范名时，用挂在导线上的 NetLabel 的 `parentId` 关联对应 `Wire` 条目。

### 1.4 Primitive 层替代读法（beta）

`SCH_PrimitiveComponent.getAll(componentType?, allSchematicPages?)` → `ISCH_PrimitiveComponent[]`，其 `getState_*` 直接给出 `Designator` / `Name` / `Symbol` / `Footprint` / `X` / `Y` / `Rotation` / `Mirror` / `Net` / `UniqueId` / `Manufacturer` / `Supplier` / `OtherProperty` 等。**优势是型号/封装一次到手**，劣势：
- `allSchematicPages=true` **不会主动加载未打开的图页**，只返回已加载图页中的器件（文档明写）。要覆盖全工程须先逐页 `openDocument`；
- 全部 `beta`；坐标单位同为 10mil。

`SCH_PrimitiveWire.getAll(net?)`（beta）同样可读导线，支持按网络名过滤。

**推荐**：清点用 Source 层 `getElementsInRegion`，型号补全用 `SCH_SourcePrimitiveComponent.get`（避免打开全部图页的副作用）。

---

## 2. 引脚几何：`SCH_SourcePin.getGeometry` — **beta**

`ADD since EDA v4.1.91`。`recommendedFor: [{role:"cli", note:"一次调用拿到全部引脚的连接点、所在边、方向与本体包围盒，可直接据此生成引出线"}]`。

```
sch_SourcePin.getGeometry({ projectId, schematicName, pageName, primitiveId })
→ { ok:true, value: ISCH_SourcePinGeometryItem[] }
```

返回该器件**全部引脚**，顺序与符号模板中引脚定义顺序一致。`ISCH_SourcePinGeometryItem`（public）字段：

| 字段 | 类型 | 说明 |
|---|---|---|
| `pinId` / `pinNumber` / `pinName` | string | 引脚标识 |
| **`x` / `y`** | number | **连接点 X/Y 坐标**（源数据坐标） |
| `side` | `ESCH_SourcePinSide` | `left` / `right` / `top` / `bottom` / `unknown` |
| `length` | number | 引脚长度（**从本体边缘到连接点**） |
| `direction` | `ESCH_PrimitivePinType` | `IN`/`OUT`/`BI`/`Passive`/`Open Collector`/`Open Emitter`/`Power`/`Ground`/`HIZ`/`Terminator`/`Undefined` |
| `bodyBBox` | `{minX,minY,maxX,maxY}` | 本体包围盒，**已含该器件的旋转与镜像** |

### 2.1 是否够用来算连线端点坐标？

**够，而且是官方指定的正确做法。** 官方文档"绝不自己算引脚坐标"的强调在本机得到印证：
- `x` / `y` **就是连接点绝对坐标**，不需要 `锚点 + 引脚偏移 ± 旋转矩阵` 推导；
- `bodyBBox` 已吸收旋转与镜像，无需自行变换；
- `side` 直接决定引出线朝向，`length` 给出本体边缘与连接点的间距 —— 足以生成不压本体的引出桩线。

与 `SCH_SourcePrimitiveComponent.get` 返回的 `pins` 相比，`getGeometry` **额外**给出 `side` / `length` / `direction` / `bodyBBox`（`get` 的 pins 只有 pinId/pinNumber/pinName/x/y）。只连一条线用 `get` 就够；要按边生成引出线必须用 `getGeometry`。

文档明确指出按 `side` 生成引出线的用意：**避免相邻引脚走线几何重叠而被源数据层合并为同一网络**。

**错误码**：器件不存在 → `PRIMITIVE_NOT_FOUND`；目标存在但不是器件 → `PRIMITIVE_TYPE_MISMATCH`；器件未绑定符号或符号缺本体包围盒 → **返回空列表**（不报错）。

### 2.2 放置前的几何：`LIB_Symbol.getGeometry` — beta

`ADD since EDA v4.1.91`。`getGeometry(symbolUuid, libraryUuid, subPartName?)` → `ILIB_SymbolGeometry`（包围盒 + 全部引脚连接点 + 位号/值文本默认锚点）。`libraryUuid` 传 `'project'` 表示当前工程的工程库。收藏库与扩展库**暂不支持**。查无结果返回 `undefined`（不抛异常），参数缺失抛 `SYS_ApiError`。

用途：在**写入原理图之前**完成定位、避让与压线检查。`add` 的 remarks 明确要求先调它。

---

## 3. 器件操作：替换 / 新增 / 删除

### 3.1 `replace` vs `update` vs `updateAttribute` —— 三者边界清晰

全部 `public`，`ADD since EDA v4.1.83`。

| 方法 | 干什么 | 关键约束 |
|---|---|---|
| **`replace`** | **换型号 / 换器件（含封装）** | 由**内部容差判定**是否允许替换；不通过返回 `REPLACE_REJECTED` 且**完全不产生任何改动**。保留 primitiveId 与位号，返回值含"图元 ID 与位号" |
| **`update`** | 移动 / 旋转 / 镜像 / 批量写业务属性 | **明确不承担型号替换**："替换型号须用 `replace`，否则器件与符号/封装/工程库的绑定关系会失配" |
| **`updateAttribute`** | 只改**指定这一条属性**的显示与位置 | "仅调整指定的这一条属性，**不触发父器件重新自动排布**" |

`replace` 入参：`ISCH_SourcePrimitiveComponentReplaceOptions` = `ISCH_SourceIdentity`（projectId/schematicName/pageName）+ `primitiveId` + `libraryUuid` + `name`（目标器件在库内唯一）。
`replace` 的错误定位：`error.message` 在 worker 原始描述后追加本次调用上下文（目标 `libraryUuid`/`name`、当前 `primitiveId`），用于区分三种失败：「当前器件找不到」「目标器件在来源库不存在」「来源库检索失败」。**worker 仅返回 `INTERNAL_ERROR` + `获取来源库器件失败: ...` 通常表示来源库检索链路失败（离线/代理/库索引），而非器件名错误** —— 此时应改用工程库中已导入的同名器件（`libraryUuid` 传工程 `projectId`）。

> 对 HALF_OFFLINE 模式这是**高频风险点**：换型若依赖在线综合库，检索链路可能直接失败。

### 3.2 能否保留位号和周边连接？

**能。** `replace` 只换器件身份（符号/封装绑定），不动画布上的导线与网络标签，位号保留（返回值里带回位号，可校验未变）。
但**几何会变**：新符号引脚位置不同 → 原有导线端点悬空（详见 §4/§7）。"保留周边连接"在电气语义上要靠**网络名**维持 —— 引脚换位后必须补桩线或改标签，否则网络断开。

### 3.3 新增：`add` — public

`add(ISCH_SourcePrimitiveComponentAddOptions)`：
`projectId` / `schematicName` / `pageName` / `libraryUuid` / `name` / `x` / `y` / `designator?` / `rotation?`(默认0) / `mirror?`(默认false) / `subPartName?` / `properties?`

要点：
- `x`/`y` 是**器件锚点，不等于外形中心，也不含引脚长度与引线**；文档要求先用 `LIB_Symbol.getGeometry` 取外形与引脚相对位置再定锚点。
- 属性（位号、值、名称）的**位置与姿态由内部自动计算，调用方无法指定**。
- **不触发渲染**。
- 工程库中只有一个同名同来源库副本时直接复用，不检查来源库更新；非工程库器件按 `libraryUuid`+`name` 解析。

### 3.4 ⚠️ `add` 的身份陷阱（改版助手必须记住）

> "`Unique ID` 在放置时按 `gge<N>` 分配，**删除后重建会换号，与已有 PCB 的器件关联随之丢失**；需要保持器件身份时**必须改用 `replace`**。"

**推论：改版时禁止用「remove + add」实现换型号**，否则 PCB 侧器件关联断裂。`replace` 是唯一保持器件身份的路径。

另：`add`/`update` 的 `properties` 中**出现保留键即整次拒绝**（`PARAM_INVALID`，一次列出全部越界键）。而 `get` 返回的 `properties` **含**这些保留键 —— **整表回传必被拒，回传前必须剔除** `Symbol`/`SymbolName`/`Device`/`DeviceName`/`Devices`/`Footprint`/`FootprintName`/`Footprints`/`Unique ID`。
另：`properties` 为**整表覆盖式写入** —— 省略或传 `null` 表示不改动；**传 `{}` 表示清空全部业务属性**（危险，慎用）。

### 3.5 从文件新增 / 从库文件新增

- `SCH_SourcePrimitiveComponent.addFromLibraryFile` —— **`@alpha`**（存在但 help 不下发签名，无法确认参数；见 §10）。
- `addCbbSymbolFromFile` / `addCbbCircuitFromFile` —— 同样 `@alpha`，属复用模块（CBB）路径。
- `SCH_PrimitiveComponent.create(beta)` 可放器件，但依赖画布上下文与库对象。

**结论**：常规新增走 `add`（库内 `libraryUuid`+`name`）；"从文件放置"这条能力目前处于 alpha，**不宜写进可行性承诺**。

### 3.6 删除：`remove` — public

`remove({projectId, schematicName, pageName, primitiveId})` → `ISCH_SourcePrimitiveComponentRemoveResult`。删除会使该器件的 `Unique ID` 失效（无法再与 PCB 关联）。

---

## 4. 引脚重映射：API 层面最接近的操作

**结论：不存在引脚交换/重映射专用 API。** `doc api --search swap / remap / pinSwap` 均 **0 命中**。`SCH_SourcePin` 只有 `getGeometry` 和 `setNoConnect`。

需要在"信号从 A 脚挪到 B 脚"时，API 层面有两条路：

### 路径 A：手工三件套（精准、可解释）

1. **删原线**：`SCH_SourcePrimitiveWire.remove`（按导线组 ID），或更省事地用 `SCH_SourcePrimitiveWire.removePinWires({..., pinId})` —— **按引脚删走线**，一次清掉该引脚所有连线（返回"引脚 ID 与删除的走线数量"）。这是为改脚场景量身定做的接口。
2. **改网络标签**：`SCH_SourcePrimitiveAttribute.updateNetLabel({..., primitiveId, net?, x?, y?, rotation?})` —— 把原网络的标签改名/移位；或 `addNetLabel` 新建、`removeNetLabel` 删除。
3. **重连线**：`SCH_SourcePrimitiveWire.add` 用 `getGeometry` 给出的 B 脚连接点坐标起一段新线，端点**严格对齐**。

若只是"两个网络的标签互换"（A 脚与 B 脚原本各接一个网络），**甚至不需要动线**：只调两次 `updateNetLabel` 换 `net` 名即可 —— 这是最省事的改脚方式。

### 路径 B：网表级整体重连

`SCH_Netlist.setNetlist(type, netlist, netType)`（**beta**）—— 直接以新网表覆盖连接关系，`netType` 选择 `Wire`（生成实际导线）/`Ratline`（仅飞线）/`None`（仅导入器件）。适合大批量改脚，但**是全量覆盖而非增量修补**，风险与控制力都更差。

### 是否需要"删线→改标签→重连"三件套？

**视情形**：
- 网络名互换（最常见的改脚）→ **两次 `updateNetLabel` 即可，不必动线**；
- 需要改变走线路径 / 引脚位置真的变了 → 必须走三件套（`removePinWires` → `addNetLabel`/`updateNetLabel` → `wire.add`）；
- 大规模重排 → 用 `setNetlist` 更划算。

---

## 5. 网络 / 网表

### 5.1 `SCH_Netlist` 能做什么

| 方法 | 可见性 | 状态 |
|---|---|---|
| `getNetlist(type?)` | public | **已标记 `deprecated`** —— "请使用 `SCH_ManufactureData.getNetlistFile` 替代" |
| `setNetlist(type, netlist, netType?)` | **beta** | 导入网表并写回画布 |

`getNetlist` 细节（仍有参考价值）：默认格式 `JLCEDA` 返回 **JSON**，连接关系在 `components[].pins` 里，**没有顶层 `nets` 字段**；需要按网络分组的文本网表须显式传 `Protel2`。两者字段集合不同，**不能互相当作同一份数据解析**。

### 5.2 导出/读取网表（推荐路径）：`SCH_ManufactureData.getNetlistFile` — beta

`getNetlistFile(fileName?, netlistType?)` → `File | undefined`。可用 `SYS_FileSystem.saveFile` 落盘。
**依赖画布计算**：紧随 Source 写入之后调用，须先 `SCH_Document.waitForAllDocsConsistent`，否则可能导到**尚未重建的旧网表**。

### 5.3 `ESYS_NetlistType` 取值（public）

| 枚举成员 | 值 |
|---|---|
| `ALLEGRO` | `Allegro` |
| `PADS` | `PADS` |
| `PROTEL2` | `Protel2` |
| `JLCEDA_PRO` | `JLCEDA` |
| `EASYEDA_PRO` | `EasyEDA` |
| `DISA` | `DISA` |
| `DISA_SIMULATION` | `DSNET` |

⚠️ 必须传**枚举值**（如 `'Protel2'`），传**枚举成员名**（如 `'JLCEDA_PRO'`）或不存在的格式会抛 `SYS_ApiError`（`code === ESYS_ApiErrorCode.INVALID_PARAM`），**不会静默返回空串**。`type` 合法但取不到网表时返回空字符串。

### 5.4 `ESCH_NetlistImportNetType` 取值（public）

| 成员 | 值 | 含义 |
|---|---|---|
| `WIRE` | `Wire` | 为网络生成导线，以实际走线连通 |
| `RATLINE` | `Ratline` | 不生成导线，以飞线指示连接关系 |
| `NONE` | `None` | 不对网络执行任何操作，仅导入器件 |

不传（`undefined`）等同 `NONE`。**三种方式互斥**。

`setNetlist` 的守卫（重要）：扩展 API 无交互上下文（含无头 CLI），调用后按「确认导入信息」弹窗的「应用修改」等价流程**直接写回画布并等待完成，不会停留等待人工确认**。守卫与强制导入一致：唯一标识重复、目标环境缺失、其它窗口占用时**直接失败**；只读 / 他人签出 / 元件无法绑定库 / 对比中断同样不写回。返回 `boolean`。

### 5.5 能否做网表层面的等价性比对？

**有内置接口**：`SYS_Tool.netlistComparison` — **beta**

```
sys_Tool.netlistComparison(netlist1, netlist2)
→ Array<ISYS_ToolNetlistComparisonItem>
```

入参类型 `string | ISYS_ToolNetlistSource | File`（`ISYS_ToolNetlistSource` = 「网表来源（其它工程）」）。
返回 `ISYS_ToolNetlistComparisonItem`（public）：`type: "Net" | "Component"`、`object: string`、`netlist1Name: string[]`、`netlist2Name: string[]`（文档 example 里把它们叫 `net1`/`net2`，**运行时字段名以实测为准**）。**完全一致时返回空数组**。

⚠️ **可行性关键疑点**：官方 example 只用**文档 UUID**（`docA.uuid`, `docB.uuid`）作为入参，从未演示传原始网表文本或 `File`。因此"改版前后两份 `Protel2` 文本能否直接比对"**未经证实**，见 §11。

**替代方案（零风险）**：自行取 `getNetlistFile(..., 'Protel2')` 两份文本，用 DSU/并查集按「网络 ↔ 引脚集合」建规范签名后自行 diff。Protel2 是标准网表文本，解析成本低，且不依赖 beta 接口的未证实语义。**参赛作品建议以自研 diff 为主、`netlistComparison` 为辅。**

### 5.6 未暴露的区域网表查询

类型 `ISCH_SourceNetlistGetNetlistInRegionOptions` / `ISCH_SourceNetlistRegionResult` / `ISCH_SourceNetlistNet`（含 `name` / `pins` / `netFlags`）**均已定义**，`ISCH_SourceNetlistRegionResult` 注释还写明"只返回至少有一个连接点落在区域内的网络；网表按网络为单位返回，不按区域裁切"。但**遍历全部 SCH_* 类方法后未找到任何调用它的方法** —— 疑为未下发或尚未实现的接口。**不要依赖它。**

---

## 6. ERC / DRC

**结论：能跑，能拿结构化结果。**

### `SCH_Drc.check(strict, userInterface, includeVerboseError)` — **beta**

| 参数 | 类型 | 说明 |
|---|---|---|
| `strict` | boolean | 当前原理图统一为严格检查模式；`true` 时 **warning 同样计入不通过** |
| `userInterface` | boolean | 是否显示 UI（呼出底部 DRC 窗口）。无头场景传 `false` |
| `includeVerboseError` | boolean | `true` → 返回 `ISCH_DrcError[]`；`false` → 返回布尔门禁 |

**两种模式**（文档明写，"非交互执行方式：`check(strict, false, false)`"）：
- `includeVerboseError = true` → **始终返回数组**，无违规为空数组；
- `includeVerboseError = false` → **直接返回门禁布尔值**。

⚠️ **布尔模式的坑**：`strict=true` 时 `warning` 与 `error` 一样使返回 `false`。**"只有 warning 却返回 false"是符合预期的行为，不是缺陷。** 典型场景：刻意保留的未连接引脚（`CHECKFLOATPIN`）导致零 error 但门禁 false。**只关心 error 时必须以详细模式 + 自行过滤 `type`。**

`ISCH_DrcError`（public）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `type` | `"fatalError" \| "error" \| "warn"` | 错误级别 |
| `rule` | string | 触发规则 key |
| `primitives` | `ISCH_DrcErrorPrimitive[]` | 涉及的图元 |
| `net` | string? | 涉及网络 |

常见 `rule` 取值（文档列举）：`ATTRMATCHCODE`（器件标准化，warn，默认启用）、`CHECKFLOATPIN`（悬空引脚）、`IRRREFDES`/`AUTOREFDES`/`REPEATREFDES`（位号非法/未分配/重复）、`<引脚类型>-<引脚类型>`（如 `IN-IN`、`OUT-OUT`，引脚连接方向冲突）。

**依赖画布计算**：紧随 Source 写入后调用须先 `waitForAllDocsConsistent`，否则读到旧结果。`recommendedFor` 明确给 CLI 这一条。

### 其它相关

- `SCH_Document.checkComponentOverlaps`（beta）：检查当前图页疑似器件重叠 —— 布局质量的补充检查。
- `SCH_Event.addPrimitiveEventListener`（beta）：图元事件监听（画布层）。
- 无独立 `SCH_Erc` 类；ERC 与 DRC 在原理图侧是同一入口 `SCH_Drc`。

---

## 7. 写入：导线与网络标签

### 7.1 `SCH_SourcePrimitiveWire` — public

| 方法 | 说明 |
|---|---|
| `add(options)` | 创建导线，返回 `{primitiveId(组ID), net}` |
| `remove(options)` | 删除导线 |
| `removePinWires(options)` | **按引脚删走线**，返回引脚 ID 与删除数量 |

`ISCH_SourcePrimitiveWireAddOptions`：`projectId` / `schematicName` / `pageName` / `line: number[] | number[][]` / `net?`。

### 7.2 端点必须精确匹配吗？—— **是，官方明确**

> "需要与已有导线相连时，**端点坐标必须完全一致**；接口不做吸附——画布上的吸附是鼠标绘制时的交互，**打开文件时也不会补做**。"

完整写入规则（文档原文要点）：
- 按传入折线**逐段原样写入**，**不合并、不吸附、不改写**页面上已有导线与图元；
- 每个顶点都会保留（**包括共线的中间顶点**）；长度为 0 的线段被跳过；
- **每次调用创建一个新的"导线组"**，返回的 `primitiveId` 即该组 ID；
- 传入 `net` 时网络名写入该组（位置取**首段中点**；竖直导线网络名旋转 90°；按画布默认设置**自动转大写**）；
- **T 型连接**：先在该点把原有导线拆成两段，再让新导线端点与拆分点重合（两段可一次传入，也可分两次 `add`）；
- **连接引脚/连接点**：必须让它作为线段**端点**；**导线从连接点上穿过不会连通**；
- 两条导线交叉处**默认不连通**；
- **几何校验**：相邻两点必须**水平或垂直**，**不接受斜线段** → `WIRE_GEOMETRY_INVALID`；
- 仅做 API 与源码之间的 **Y 轴方向换算**（这是唯一由接口代劳的变换）。

### 7.3 junction（结点圆点）不是图元

> junction **不是可保存的图元**（文件中没有对应记录，`ESCH_PrimitiveType` / `ESCH_SourceElementType` 均不含 Junction），而是**由连通图派生的渲染标记**。

渲染条件：该点无引脚时需是 **≥3 条 `LINE` 线段的端点**；有 1 个引脚时需 ≥2 条；有 ≥2 个引脚时需 ≥1 条。

**由此产生的陷阱**：一条横线与一条竖线的**端点落在横线中段**时，该点**电气上连通但不渲染 junction**，显示为灰色未连接点（`r=1`），**DRC 可能判为 `SHOWFLOATING` / `SHOWDANDLING`**。

→ 程序化连线必须主动做**拆段**，不能依赖"画上去就算连上"。

### 7.4 网络标签 — public

| 方法 | 入参要点 |
|---|---|
| `addNetLabel` | `projectId`/`schematicName`/`pageName` + `net` + `x` + `y` + `rotation?` + `mirror?`；返回图元 ID 与网络名 |
| `updateNetLabel` | `primitiveId`（必填）+ `net?` + `x?` + `y?` + `rotation?` —— 只要 ID，其余全部可选，适合"只改网络名" |
| `removeNetLabel` | 按图元 ID 删除 |

⚠️ 注意 `updateNetLabel` **没有 `mirror` 字段**（`addNetLabel` 有）。

### 7.5 写入的一般语义

所有 Source 写入接口共享：
> "本接口返回 `ok` 仅表示已写入 Source 数据；网表 / DRC / 区域查询等接口异步刷新，**通常需等待约 1 秒**才能读到本次改动；**写后立即验证须使用 Source 的 `get` / `getGeometry`**，或等待约 1 秒后重试；**紧随其后的旧快照不代表写入失败**。"

**这是最容易误判的地方**：写完马上 `getElementsInRegion` 或 `getNetlistFile` 拿到旧数据，**不是失败**。

`ESCH_SourceErrorCode`（public，29 值）：`PROJECT_NOT_FOUND` / `SCHEMATIC_NOT_FOUND` / `PAGE_NOT_FOUND` / `PRIMITIVE_NOT_FOUND` / `PRIMITIVE_TYPE_MISMATCH` / `DEVICE_NOT_FOUND` / `DEVICE_AMBIGUOUS` / `DUPLICATE_DESIGNATOR` / `DESIGNATOR_INVALID` / `ATTRIBUTE_KEY_NOT_FOUND` / `PIN_NOT_FOUND` / `WIRE_GEOMETRY_INVALID` / `NET_NOT_FOUND` / `NET_CONFLICT` / `REGION_INVALID` / `PARAM_REQUIRED` / `PARAM_CONFLICT` / `PARAM_INVALID` / `REPLACE_REJECTED` / `NO_CONNECT_BLOCKED` / `LIB_FILE_MULTI_OBJECTS` / `LIB_FILE_NO_PLACEABLE_OBJECT` / `CBB_*` / `INTERNAL_ERROR` / `NOT_IMPLEMENTED` 等。

---

## 8. 异步屏障：三个"等待"各自等什么

三者解决**三个不同**的问题，不可互换。

### 8.1 `SCH_SourceDocument.waitForPersistReady` — beta（等"磁盘是否最新"）

`ADD since EDA v4.1.106`。`({projectId, ...})`。
**"完成" = 目标文档 `pendingDocs` 为空 **且** `pendingManifest` 为 `false`，缺一不可。**
（只看 `pendingDocs` 会漏掉"文档都齐了但工程清单还在写"。）

**何时必须用**：关工程 / 换会话 / 交付 / **被其它进程读取 `eprj3` 文件**。

失败语义三分：
- `PERSIST_TIMEOUT`：窗口内没排空，`message` 列出未落盘文档 —— **可重试**（加大 `timeoutMs`）；
- `PERSIST_FAILED`：队列已排空但最近一次仍失败 —— **真故障**，重试通常无效；
- `INTERNAL_ERROR`：内核内部异常。

这两个落盘码由工程 worker 以**字符串**返回，**未纳入 `ESCH_SourceErrorCode`**，按字面量比对即可。
`notApplicable`（非 folder/云端工程）返回 `{notApplicable:true}`，**属成功，不要当失败重试**。

配套：`getPersistState({projectId})`（beta）给**快照**不阻塞，纯读内存、毫秒级，适合轮询循环判断是否还需继续等待。二者互为**阻塞版 / 快照版**。

### 8.2 `SCH_Document.waitForAllDocsConsistent` — beta（等"画布是否重建完成"）

`ADD since EDA v4.1.118`。`({timeoutMs?})`，默认 `60000`。`recommendedFor: cli`。

等待内容（全部落定才返回）：
- 全部文档创建（图页打开与符号打开，含一次性文档）
- 文档初始化完成
- **实时同步批次（远端增量应用）执行完毕**
- **源码应用完成**
- 等待期间动态新增的上述任务同样纳入等待
- 最后对所有已跟踪文档执行**一轮拉取校验**，把推送延迟转为拉取式收敛

**作用范围**：默认只跟踪**原理图图页文档**，**符号文档的增量不在等待范围内**。

**何时必须用**：写完 Source 后要读**网表 / DRC / 区域查询 / 飞线**等依赖画布计算的接口。

**三条硬约束**：
1. **必须先 `await` 写入接口返回成功，再调本接口** —— "屏障的拉取校验只能闭环『已提交到工程库的变更的推送延迟』，闭环不了『请求仍在传输途中』；未 await 写入即调用，可能在写入生效前就返回 `ok:true`。"
2. **仅在原理图编辑器激活时可用** —— 当前激活 PCB 或面板编辑器时"该主题无响应方"，返回 **`ok=false` 且 `timeout=false`、耗时字段 `0`**。该组合表示**接口不可用或调用失败**，与"等待超时"（`ok=false, timeout=true`，带 `details`）区分。**判空逻辑必须区分这两种 false。**
3. **性能**：每次等待收尾都含一轮对全部已打开图页的拉取校验。高频小写入 + 逐次等待会放大后端压力 → **合并写入后单次等待**。

`details` 诊断字段：`state` 非 `initialized` = 初始化未完成；`pendingTasks > 0` = 任务堆积；`lastStatus === 'failure'` = 同步批次失败。
类型：`ISCH_DocumentWaitForAllDocsConsistentParams` / `...Result` / `...DocDetail`（均 public）。

### 8.3 `DMT_EditorControl.waitForDocumentReady` — beta（等"这个文档数据加载好了没"）

`ADD since EDA v4.1.79`。`(documentUuidOrTabId, timeoutMs?)` → `boolean`。

**等的是指定文档可操作（数据加载完成）**。原生输入文案："避免在文档未就绪时发起读写导致**静默失败或 `create` 挂起**"。

支持：图页文档 UUID（原理图图页/PCB/面板，以及原理图文档 UUID——自动映射到其已打开的图页标签页）、库文档 UUID（符号/封装/面板库）、标签页 ID（画布/2D 预览/3D 预览/面板 3D）。

就绪语义：图页/库文档 = **文档数据加载完成**（后台打开的文档在数据加载完成后同样就绪）；预览标签页 = 预览窗口加载完成（**不追踪 3D 模型资源加载进度**）。
**lazy 打开的标签页在激活前不会加载，等待将超时返回 `false`**；文档打开失败时**快速返回 `false`**。

### 8.4 选型速查

| 你的下一步是… | 用哪个 |
|---|---|
| 读网表 / 跑 DRC / 区域查询 / 取飞线 | `SCH_Document.waitForAllDocsConsistent` |
| 关工程 / 交付 / 让别的进程读 `eprj3` | `SCH_SourceDocument.waitForPersistReady` |
| 刚 `openDocument` 完准备读写画布 | `DMT_EditorControl.waitForDocumentReady` |
| 只想轮询落盘进度不阻塞 | `SCH_SourceDocument.getPersistState` |
| 写后立刻校验（不等 1 秒） | 直接 `Source.get` / `SourcePin.getGeometry` |

---

## 9. 可见性（成熟度）标注总表

三级：`public`（稳定）→ `beta`（可用，语义可能调整）→ `alpha`（设计阶段，**help 不下发签名**）。

### 9.1 Source 层（本调研的主战场）

| 类.方法 | 可见性 |
|---|---|
| `SCH_SourcePrimitiveComponent.add` / `addNetFlag` / `update` / `updateAttribute` / `replace` / `remove` / `removeNetFlag` / `get` | **public** |
| `SCH_SourcePrimitiveWire.add` / `remove` / `removePinWires` | **public** |
| `SCH_SourcePrimitiveAttribute.addNetLabel` / `updateNetLabel` / `removeNetLabel` | **public** |
| `SCH_SourcePrimitiveArc` / `Circle` / `Polygon` / `Rectangle` / `Text` 的 `add` / `remove` | **public** |
| `SCH_SourceDocument.getFunctionGroups` / `transformFunctionGroup` / `removeFunctionGroup` | **public** |
| `SCH_SourceDocument.getPersistState` / `waitForPersistReady` | **beta** |
| `SCH_SourcePin.getGeometry` / `setNoConnect` | **beta** |
| `SCH_SourcePrimitiveComponent.addFromLibraryFile` / `addCbbSymbolFromFile` / `addCbbCircuitFromFile` | **alpha** |

> 官方文档提到的 5 个 Source 类 **全部真实存在且方法名一一吻合**；此外还有 Arc/Circle/Polygon/Rectangle/Text 五个"源数据图形类"（add/remove，public）是官方说明里**没有**的补充。

### 9.2 Primitive 层 / 其它

| 类.方法 | 可见性 |
|---|---|
| `SCH_Document.getElementsInRegion` / `renderRegion` / `importChanges` / `save` | **public** |
| `SCH_Document.waitForAllDocsConsistent` / `checkComponentOverlaps` / `autoRouting` / `autoLayout` | **beta** |
| `SCH_Document.navigateToRegion` / `getPrimitivesInRegion` / `getCurrentFilterConfiguration` | **alpha** |
| `SCH_Drc.check` | **beta** |
| `SCH_Netlist.getNetlist` | **public（已 deprecated）** |
| `SCH_Netlist.setNetlist` | **beta** |
| `SCH_ManufactureData.*`（含 `getNetlistFile`） | 全部 **beta** |
| `SCH_PrimitiveComponent.*` / `SCH_PrimitiveWire.*` / `SCH_PrimitivePin.*` / `SCH_PrimitiveAttribute.*` / `SCH_PrimitiveBus.*` | 几乎全部 **beta** |
| `SCH_SelectControl.getSelectedPrimitives_PrimitiveId` / `doSelectPrimitives` / `doCrossProbeSelect` / `clearSelected` | **public** |
| `SCH_SelectControl` 其余 | **beta** |
| `SCH_Event.addMouseEventListener` / `removeEventListener` / `isEventListenerAlreadyExist` | **public** |
| `SCH_Event.addPrimitiveEventListener` / `addSimulationEnginePullEventListener` | **beta** |
| `SYS_Tool.netlistComparison` | **beta** |
| `DMT_EditorControl.waitForDocumentReady` | **beta** |
| `LIB_Symbol.getGeometry` | **beta** |

### 9.3 ⚠️ alpha 方法的方法论发现（重要）

`doc api --class-name X` **只列出 public/beta 方法**；`@alpha` 方法**存在但不出现**在该列表里，而 `--search` 能命中其名字。显式查询时返回：

```
DOC_QUERY_FAILED: [help] eda.SCH_Document.navigateToRegion 存在，但标记为 @alpha
（设计阶段接口，不下发给 help）：无法通过 help 查到签名；
运行时是否可用以实际调用为准，不要据「help 查不到」推断该方法不存在
```

**因此：不能把 `--class-name` 的输出当作完整 API 面。** 本调研通过 32 个关键词的 `--search` 聚合去重，额外发现 5 个未在类列表中出现的 SCH_* 方法：`SCH_Document.navigateToRegion`、`SCH_Document.getPrimitivesInRegion`、`SCH_Document.getCurrentFilterConfiguration`、`SCH_SourcePrimitiveComponent.addFromLibraryFile`、`SCH_SourcePrimitiveComponent.addCbbSymbolFromFile`（+ `addCbbCircuitFromFile`），均为 alpha。

**结论：`_surfaces.json` 的 714 类清单不含方法级可见性；"官方说明提到的方法都在"可以核实，但"没有更多"不能核实** —— alpha 面不可枚举完整。

---

## 10. 原理图操作最小可行路径：把 U1 换成另一个主控

**前置**：解析源数据标识三元组 `projectId` / `schematicName` / `pageName`（`schematicName` 工程内唯一，`pageName` 在其所属原理图内唯一，组合全局唯一）。Source 层**不存在"当前图页"隐式上下文**，每个调用都要带全三样。

### 阶段 0 · 建立基线（只读，零风险）

| # | 调用 | 目的 |
|---|---|---|
| 0.1 | `SCH_Document.waitForAllDocsConsistent()` | 确保画布已落稳（且须原理图编辑器处于激活态） |
| 0.2 | `SCH_Document.getElementsInRegion({..., types:['Component','Wire','NetLabel']})` | 全页清点，定位 `U1` 的 `primitiveId` |
| 0.3 | `SCH_SourcePrimitiveComponent.get({..., designator:'U1'})` | 取 `properties`（Device/Symbol/Footprint）、`x/y`、`rotation`、`mirror`、`pins[]` |
| 0.4 | `SCH_SourcePin.getGeometry({..., primitiveId})` | 取每脚**连接点 x/y** + `side` + `length` + `bodyBBox` |
| 0.5 | `SCH_ManufactureData.getNetlistFile('baseline_net', 'Protel2')` → `SYS_FileSystem.saveFile` | **保存改版前网表基线**（等价性比对的锚） |
| 0.6 | `SCH_Drc.check(true, false, true)` | 保存改版前 DRC 基线，过滤 `type!=='warn'` 建立已知问题白名单 |

> 0.4 + 0.2 联合可得"U1 每个引脚当前接了哪条线/哪个网络"：把 Wire 的 `line` 端点与引脚 `x/y` 做精确匹配，命中的导线组 +\> `NetLabel.parentId` 即该脚网络。

### 阶段 1 · 执行替换

| # | 调用 | 备注 |
|---|---|---|
| 1.1 | `LIB_Symbol.getGeometry(symbolUuid, libraryUuid)` | 新主控符号的引脚相对几何（**替换前**先算清引脚位移量） |
| 1.2 | `SCH_SourcePrimitiveComponent.replace({..., primitiveId, libraryUuid, name})` | **唯一保身份路径**。可能返回 `REPLACE_REJECTED` → 走 1.2b |
| 1.2b | 若 `REPLACE_REJECTED` / `INTERNAL_ERROR + 获取来源库器件失败` | 确认库可检索；或改传工程库 `libraryUuid = projectId` 用已导入的同名器件 |
| 1.3 | `SCH_SourcePin.getGeometry({..., primitiveId})` **重新取** | 新符号引脚位置已变，**必须重取**，勿复用 0.4 的旧值 |

### 阶段 2 · 修复连接（引脚位移导致原线悬空时）

按"位移是否改变网络语义"二选一：

**A. 仅引脚位置变、网络归属不变**（最常见）
| # | 调用 |
|---|---|
| 2A.1 | `SCH_SourcePrimitiveWire.removePinWires({..., pinId})` —— 逐引脚清掉残留走线（返回删除数量，可用于核对） |
| 2A.2 | `SCH_SourcePrimitiveWire.add({..., line:[pinX,pinY, stubX,stubY], net:'原网络名'})` —— 用 `side` 决定朝外方向，用 `length` 决定桩线长度，避开相邻脚 |
| 2A.3 | `SCH_SourcePrimitiveAttribute.addNetLabel({..., net:'原网络名', x, y})` |

**B. 引脚↔网络映射要变（改脚）**
| # | 调用 |
|---|---|
| 2B.1 | 若只是两网络互换 → 两次 `SCH_SourcePrimitiveAttribute.updateNetLabel({..., primitiveId, net:'新名'})`，**不动线** |
| 2B.2 | 若需换位置 → `removePinWires` → `updateNetLabel`/`addNetLabel` → `wire.add`（端点严格对齐） |
| 2B.3 | 大批量重排 → 改写 Protel2 文本后 `SCH_Netlist.setNetlist('Protel2', text, ESCH_NetlistImportNetType.RATLINE)`（beta，全量覆盖，慎用） |

> **连线三条铁律**：端点严格一致（不吸附）；连引脚必须把引脚作为**线段端点**（穿过不算）；T 型必须先拆段，否则只连通不渲染 junction，DRC 可能报 `SHOWFLOATING`。

### 阶段 3 · 验证闭环

| # | 调用 | 断言 |
|---|---|---|
| 3.1 | `SCH_SourcePrimitiveComponent.get({..., designator:'U1'})` | 位号仍为 U1；`properties.Device/Footprint` 已是新型号（**写后立即验证走 Source.get，不等 1 秒**） |
| 3.2 | `SCH_Document.waitForAllDocsConsistent()` | **必须先 await 所有写入完成**，再等画布重建 |
| 3.3 | `SCH_Drc.check(true, false, true)` | 与 0.6 白名单比对，**只允许不新增 error 级违规**（warn 差异需人工确认） |
| 3.4 | `SCH_ManufactureData.getNetlistFile('after_net','Protel2')` | 改版后网表 |
| 3.5 | 自研 diff（推荐）/ `SYS_Tool.netlistComparison`（beta，入参语义待验证） | 与 0.5 基线比对，输出「新增/消失/改名」三类网络差异 + 器件差异 |
| 3.6 | `SCH_SourceDocument.waitForPersistReady({projectId})` | **仅当要交付/关工程/让其它进程读文件**时才需要 |

### 10.4 一把梭的伪代码骨架

```javascript
// 0. 基线
await eda.sch_Document.waitForAllDocsConsistent();
const inv  = await eda.sch_Document.getElementsInRegion({ projectId, schematicName, pageName,
               region:{minX:-1e9,minY:-1e9,maxX:1e9,maxY:1e9},
               types:['Component','Wire','NetLabel'] });
const u1   = await eda.sch_SourcePrimitiveComponent.get({ projectId, schematicName, pageName, designator:'U1' });
const geo0 = await eda.sch_SourcePin.getGeometry({ projectId, schematicName, pageName, primitiveId:u1.value.primitiveId });

// 1. 替换（保身份）
const rep = await eda.sch_SourcePrimitiveComponent.replace({
  projectId, schematicName, pageName,
  primitiveId: u1.value.primitiveId, libraryUuid, name: '新主控型号'
});
if (!rep.ok) throw new Error('replace rejected: ' + rep.error.code);

// 2. 重取几何 → 按引脚补桩线
const geo1 = await eda.sch_SourcePin.getGeometry({ projectId, schematicName, pageName, primitiveId: rep.value.primitiveId });
for (const pin of geo1.value) {
  const net = netOf(pin.pinId);              // 来自阶段 0 的映射表
  if (!net) continue;
  await eda.sch_SourcePrimitiveWire.removePinWires({ projectId, schematicName, pageName, pinId: pin.pinId });
  const dx = pin.side==='left' ? -1 : pin.side==='right' ? 1 : 0;   // side 决定朝外方向
  const dy = pin.side==='top'  ?  1 : pin.side==='bottom'? -1: 0;
  await eda.sch_SourcePrimitiveWire.add({ projectId, schematicName, pageName,
    line: [pin.x, pin.y, pin.x + dx*40, pin.y + dy*40], net });
}

// 3. 验证（先 await 写入，再等画布）
await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 });
const drc = await eda.sch_Drc.check(true, false, true);
const errs = drc.filter(v => v.type !== 'warn');
```

---

## 11. 不确定或需要实机验证的点

> 下列均**未**在本机通过实际执行验证（本次仅做只读文档查询，未创建/修改工程）。

### 高优先级（影响可行性结论）

1. **`SYS_Tool.netlistComparison` 的入参语义**。类型声明是 `string | ISYS_ToolNetlistSource | File`，但官方 example **只演示传文档 UUID**（`docA.uuid`）—— `string` 到底指"文档 UUID"还是"网表文本"，文档未澄清。若只接受 UUID/File，则"改版前后两份文本直接比对"走不通。**必须实机验证**；不通过就退回自研 diff（§5.5 已给替代方案）。
2. **`replace` 的"内部容差"判据未公开**。文档只说"是否允许替换由内部容差判定"，不通过给 `REPLACE_REJECTED`。**跨厂商/跨封装（引脚数不同）的主控替换能否通过，完全未知** —— 这是"把 U1 换成另一个主控"这个需求成败的核心不确定点。
3. **HALF_OFFLINE 下 `replace` 的来源库检索**。文档明言 `INTERNAL_ERROR + 获取来源库器件失败` 常见于离线/代理不可用/库索引异常。**半离线模式下大概率只能替换"工程库内已导入"的器件**（`libraryUuid = projectId`）。需实机确认当前模式可检索哪些库。
4. **`ISYS_ToolNetlistComparisonItem` 的运行时字段名**。类型定义是 `netlist1Name`/`netlist2Name`，但官方 example 用的是 `item.net1`/`item.net2`，**两者矛盾**。以实跑为准。

### 中优先级（影响实现细节）

5. **`getElementsInRegion` 的全页枚举可靠性**。文档说"与区域有交集即算命中"，未说明超大坐标（`±1e9`）是否被裁剪或有内部上限。若不可靠，需改为按 `bodyBBox` 分块查询。另：**要求工程已在前端打开**，无头 CLI 场景能否满足需实测。
6. **`properties` 中"器件名/符号名/封装名"的精确键名与取值形态**（是名称字符串还是 UUID）。文档只列出保留键名单，未给示例值。若 `properties` 里的 `Device` 是 UUID 而非可读型号名，则"报出器件名"需要再查库。
7. **`getGeometry` 的 `x/y` 与 `get` 的 `pins[].x/y` 是否同一坐标系/同一语义**（均称"连接点坐标"，但未交叉声明等价）。
8. **导线 `net` 的"组级规范名"在 AST 未就绪时的回退值**，以及跨页前缀/`I/N` 改写的具体形态 —— 影响网络名比对的归一化规则。
9. **`add` 的 `properties` 整表覆盖与 `get` 回传的剔除逻辑**需实测：先 `get` → 剔 9 个保留键 → `update` 回传，验证不被 `PARAM_INVALID` 拒绝。
10. **`wire.add` 的 Y 轴换算方向**（文档说"仅做 API 与源码之间的 Y 轴方向换算"），以及 `line` 传 `number[]`（单段）与 `number[][]`（多段）的边界。

### 低优先级（边界行为）

11. `waitForAllDocsConsistent` 在符号编辑器激活时的行为（文档明说只跟踪图页文档、符号增量不在范围内）。
12. `getGeometry` 返回空列表的三种原因（未绑符号 / 符号缺 bodyBBox / 其它）能否区分。
13. `SCH_Drc.check` 在无打开图页时的返回值形态。
14. **alpha 面无法完整枚举** —— 32 关键词搜索只能发现"恰好被这些词命中"的 alpha 方法，可能存在漏网。若参赛作品要宣称"API 边界",应表述为"已核实存在的 public/beta 面"而非"完整面"。
15. **执行环境本身**：本次核实的是 `doc api` 文档面（不需会话即可查）。上述方法**实际执行**仍需扩展/会话运行时上下文（文档中方法均标注 `isAsync: true`，example 一律以 `eda.xxx` 调用）。**"文档存在" ≠ "当前会话可调用"，需实机跑通一次最小脚本。**

---

## 12. 复现本次调研的命令

```powershell
$exe = 'F:\Program Files\lceda-pro\lceda-pro.exe'
# 注意：PowerShell 直接捕获不到该程序 stdout，必须 ( & $exe ... 2>&1 | Out-String )
(& $exe doc api --class-name SCH_SourcePrimitiveComponent 2>&1 | Out-String)
(& $exe doc api --class-name SCH_SourcePrimitiveComponent --method-name replace 2>&1 | Out-String)
(& $exe doc api --search netlist 2>&1 | Out-String)
# 接口类型（ISCH_* / ESCH_* / ESYS_*）同样走 api 命名空间，不走 format
(& $exe doc api --class-name ISCH_SourcePinGeometryItem 2>&1 | Out-String)
```

> 注：`doc format` 命名空间**不包含**这些 `ISCH_*` / `ESCH_*` 接口类型，查询会返回
> `format 命名空间下不存在类型：ISCH_SourcePinGeometryItem`。类型定义一律用 `doc api --class-name`。

原始抓取结果留存于 `E:\pcb\docs\api\_raw\`（`*.json` 类面、`m\` 方法签名、`t\` 类型定义）。
