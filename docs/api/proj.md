# 嘉立创EDA专业版（EasyEDA Pro）工程/文档管理 API 与 `.eprj3` 格式调研

> **调研对象**：`lceda-pro` 桌面客户端 **4.1.126.e878aa07**（`F:\Program Files\lceda-pro\lceda-pro.exe`）
> **运行模式**：`HALF_OFFLINE`（半离线），见 `C:\Users\sengz\Documents\LCEDA-Pro\config.json`
> **调研性质**：**只读**。未创建/修改任何工程，未改动 `config.json`，未打开示例工程，未关闭任何会话。
> **证据等级标注**：`[实测]` = 本机 CLI 实跑输出；`[官方文档]` = 客户端自带 `docs/*.md` 或 `doc` 命名空间；`[官方仓库]` = github.com/easyeda 公开格式仓库；`[推断]` = 由上述证据推导，**未实机验证**。

## 0. 结论速览

| 问题 | 一句话结论 |
| --- | --- |
| 工程建成本地文件夹工程 | `createProject(..., fileFormat:'eprj3')`；4.1.126 的**默认值已经是 `EPRJ3`**，且该参数**只在半离线/全离线模式生效** |
| 落盘位置 | `APP_PROJECT_DIR[0]` = `C:\Users\sengz\Documents\LCEDA-Pro\projects`，每工程一个同名文件夹 `[推断]` |
| `.eprj3` 是文件还是文件夹 | **两者都是**：`MyProject/` 是文件夹，里面 `MyProject.eprj3` 是**纯 JSON 索引**（不是记录流） |
| 文档树 | `DMT_Schematic` 建"原理图+图页"，`DMT_Pcb` 建 PCB，`DMT_Board` 把两者**绑成一块板子**；三者互不自动归属 |
| `waitForReady()` | **工程树异步刷新**的唯一同步点，默认 60s 超时，返回 boolean |
| `format validate` 能否当质检门 | **能，但是"文件级"门，不是"工程级"门**：它明确拒绝校验 `.eprj3` 索引（`UNSUPPORTED_FORMAT`） |
| 文本级生成最大风险 | **索引 `.eprj3` + `.ecfg`/`.evar` 容器没有校验器兜底**，且与已打开编辑器**双向同步会互相覆盖** |
| 导入外部工程 | KiCad / EAGLE / OrCAD / Allegro / PADS / LTspice / 立创各代 **可导入**；**Altium Designer 只能导出、不能导入** |

---

## 1. 工程生命周期：`createProject` 建的是云端工程还是本地文件夹工程？

### 结论

- **`DMT_Project.createProject` 本身不区分云/本地**。它建的是"当前运行模式下的工程"：**在线模式 → 云端工程**；**半离线 / 全离线 → 本地工程**，落盘格式由 `fileFormat` 决定。
- **`fileFormat` 默认值就是 `EPRJ3`**（`writeAs: "EDMT_ProjectFileFormat.EPRJ2"` 是文档生成器的写法提示，`description` 明确写"默认为 `EPRJ3`"）。
- 但 `fileFormat` 的注释写明了生效条件：**"仅在客户端半离线 / 全离线模式生效，在线环境将忽略该参数"**。所以在 `HALF_OFFLINE` 下它**确实生效**，是可靠开关。
- **要确保建的是本地文件夹工程**：半离线模式下显式传 `fileFormat: 'eprj3'`，并在创建后核实磁盘上出现 `<工程名>/<工程名>.eprj3` 文件夹结构（而不是单个 `.eprj2` SQLite 文件）。

### 依据

`doc api --class-name DMT_Project --method-name createProject` 的 `fileFormat` 参数 `[实测]`：

```
enumValues: { EPRJ2: "eprj2", EPRJ3: "eprj3" }
description: 工程文件格式，默认为 `EPRJ3`；仅在客户端半离线 / 全离线模式生效，在线环境将忽略该参数
required: false
```

完整参数表 `[实测]`：

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `projectFriendlyName` | string | ✅ | 工程友好名称（显示名，可中文） |
| `projectName` | string | ❌ | 工程名（**链接名/磁盘名**），不可重复，**仅 `a-zA-Z` `0-9` `-`**；不指定则由友好名自动生成 |
| `teamUuid` | string | ❌ | 团队 UUID，缺省为个人；无个人工程的环境必须指定 |
| `folderUuid` | string | ❌ | 文件夹 UUID，缺省为根文件夹 |
| `description` | string | ❌ | 工程描述 |
| `collaborationMode` | `EDMT_ProjectCollaborationMode` | ❌ | `STRICT:3` / `FREE:1`；团队权限无需时忽略 |
| `fileFormat` | `EDMT_ProjectFileFormat` | ❌ | `EPRJ2` / `EPRJ3`，默认 `EPRJ3` |

返回值：`string | undefined` —— **工程 UUID，`undefined` 表示创建失败**。

创建后的注意事项（同一份 remarks 原文）`[实测]`：

> 新建工程 **不初始化任何文档**（`getAllBoardsInfo` 等返回空数组），需显式创建 schematic / pcb / board / 首页后再使用
> **工程树异步更新**：创建、修改、删除、复制或移动文档后读取得到旧数据时，先调用 `waitForReady` 等待后重试

### 创建后落在哪个磁盘路径？

`[推断，置信度高]` **`C:\Users\sengz\Documents\LCEDA-Pro\projects\<projectName>\<projectName>.eprj3`**

依据链：

1. `config.json` 里 **`APP_PROJECT_DIR`** 是本地工程根目录白名单 `[实测]`：
   ```json
   "APP_PROJECT_DIR": [
     "C:\\Users\\sengz\\Documents\\LCEDA-Pro\\projects",
     "C:\\Users\\sengz\\Documents\\LCEDA-Pro\\example-projects"
   ]
   ```
   `projects` 是主目录（当前**空**），`example-projects` 挂载的是官方示例。
2. 官方 eprj3 格式说明 `[官方仓库]`：**"工程名称由文件夹名和 `.eprj3` 文件名决定"**，即 `MyProject/MyProject.eprj3`。
3. 本地工程的 **UUID = 工程文件绝对路径的 SHA-256**（不是随机 UUID）`[实测]`：
   > **离线客户端本地路径**形态下：`uuid` 为客户端本地工程标识（**工程文件绝对路径的 SHA-256**）；`teamUuid` 填充本地用户 UUID；`folderUuid` 恒为 `undefined`（离线客户端无文件夹概念）
4. `DMT_Project.waitForReady(projectUuid?)` 的参数说明是 **"工程 UUID 或客户端工程文件路径"** `[实测]` —— 印证本地工程以"路径"为一等公民。
5. **`IDMT_ProjectItem` 没有任何 path 字段** `[实测]`（只有 `itemType/uuid/friendlyName/teamUuid/folderUuid/name/description/data/collaborationMode/lastModifiedAt`），所以 **JS API 拿不到工程磁盘路径**，只能靠 `APP_PROJECT_DIR` + `projectName` 推。

> ⚠️ `projects\` 目录**当前为空**，`example-projects\` 里只有 5 个 `.eprj2` 示例 —— 本机**没有任何现成的 `.eprj3` 工程可供观察**。已核实 `.eprj2` 的魔数是 `SQLite format 3.\0`（单文件 SQLite）`[实测]`，与 `.eprj3` 的文件夹形态形成对照。

---

## 2. 文档树：`DMT_Schematic` / `DMT_Pcb` / `DMT_Board` 各能建什么？

### 结论

| 类 | 能建的文档 | 方法 | 返回值 |
| --- | --- | --- | --- |
| `DMT_Schematic` | 原理图（容器，自带图页 `p1`）+ 图页 | `createSchematic(boardName?)`、`createSchematicPage(schematicUuid)` | **原理图 UUID** / **图页 UUID** |
| `DMT_Pcb` | PCB | `createPcb(boardName?)` | **PCB UUID** |
| `DMT_Board` | 板子（把原理图与 PCB **绑成一对**） | `createBoard(schematicUuid?, pcbUuid?)` | **板子名称（string）**，不是 UUID |

**关键语义**：三者**互不自动归属**。"板子"只是一个把原理图 / PCB 配对的**关联容器**；单独建原理图或 PCB 会得到**游离文档**（`parentBoardName === undefined`）。

### 依据

**`DMT_Board.createBoard`** `[实测]`：
- 参数：`schematicUuid?`（关联原理图 UUID）、`pcbUuid?`（关联 PCB UUID）
- 返回：`string | undefined` —— **"板子名称，如若为 `undefined` 则创建失败"**（注意：返回的是**名字**，不是 UUID）
- 硬约束：**`schematicUuid` 必须传"原理图实体 UUID"，传图页 UUID 会直接返回 `undefined`**
- 官方示例是无参调用：**"由系统自动创建一对原理图/PCB 文档并关联"**

**`DMT_Schematic.createSchematic`** `[实测]`：
- 参数只有 `boardName?`（**按名称**关联，不是 UUID）
- **"本接口按 `boardName` 创建原理图，不校验也不决定其 Board 归属"**
- **创建后必须回读 `getSchematicInfo(uuid).parentBoardName`**；为 `undefined` 即游离原理图，需显式 `createBoard` 建立归属
- 原文警告：**"未经回读即假定归属已建立，会额外产生一块 Board，导致后续按名称选择原理图或 PCB 时命中错误对象"**
- 新原理图**自带一个图页 `p1`**

**`DMT_Schematic.createSchematicPage`** `[实测]`：唯一参数 `schematicUuid`（必填），返回图页 UUID。

**`DMT_Pcb.createPcb`** `[实测]`：参数 `boardName?`，remarks 与 `createSchematic` 逐字同构（不校验也不决定归属 + 必须回读 `parentBoardName`）。

**`DMT_Project.waitForReady()` 的语义** `[实测]`：

> 阻塞等待目标工程**数据加载完成**，且**工程树（左侧树）数据构建完成（不含界面渲染）**，避免误判「工程为空」。
> 工程树刷新为异步过程；创建、修改、删除、复制或移动文档后读取得到旧数据时，应调用本接口等待工程树就绪后重试。
> 接口不可用时按工程数据就绪返回；超过 `timeoutMs` 仍未就绪，或**显式指定的工程不再是当前工程**时返回 `false`。
> 未指定 `projectUuid` 时以当前工程为准，**工程切换过程中应显式传入目标工程 UUID**。

- 参数：`projectUuid?`（UUID **或客户端工程文件路径**）、`timeoutMs?`（缺省 **60000**）
- 返回：`boolean`（是否在超时前就绪）
- 标注：`beta`，**"ADD since EDA v4.1.79"**，`recommendedFor: cli`

**其余文档树方法** `[实测]`：

- `DMT_Schematic`（17 个）：`createSchematic` / `createSchematicPage` / `modifySchematicName` / `modifySchematicPageName` / `modifySchematicPageTitleBlock` / `copySchematic` / `copySchematicPage` / `getSchematicInfo` / `getSchematicPageInfo` / `getAllSchematicsInfo` / `getAllSchematicPagesInfo` / `getCurrentSchematicAllSchematicPagesInfo` / `getCurrentSchematicInfo` / `getCurrentSchematicPageInfo` / `reorderSchematicPages` / `deleteSchematic` / `deleteSchematicPage`
- `DMT_Pcb`（7 个）：`createPcb` / `modifyPcbName` / `copyPcb` / `getPcbInfo` / `getAllPcbsInfo` / `getCurrentPcbInfo` / `deletePcb`
- `DMT_Board`（7 个）：`createBoard` / `modifyBoardName` / `copyBoard` / `getBoardInfo` / `getAllBoardsInfo` / `getCurrentBoardInfo` / `deleteBoard`

---

## 3. 打开/保存：CLI `open --path` vs API `openProject`，以及双向同步的并发风险

### 结论（三者是三个层次，不是替代关系）

| 通道 | 作用域 | 是否产生编辑器窗口/会话 | 用途 |
| --- | --- | --- | --- |
| `lceda-pro open --path <工程>` | **进程级**：起一个编辑器窗口并返回 **session id** | ✅ 是 | 脚本/CI 的入口；**`.eprj3` 在此模式下与编辑器保持双向同步** |
| `DMT_Project.openProject(projectUuid)` | **进程内**：在**已运行的 EDA 前端**里切换当前工程 | ❌ 否（复用已有窗口） | 同一会话内切换工程 |
| `SYS_FileManager.setDocumentSource(src)` | **文档级**：直接替换当前打开文档的源码 | ❌ 否 | **AI 改工程的最安全写入口** |

### 依据

**`open` 的原文** `[实测，来自 lceda-pro --help / open --help]`：

> `open` — Open a project and return its session id; **`.eprj3` folder projects stay in two-way sync with the editor (disk edits reload automatically, editor saves land on disk automatically)**; without `--path` open a bare editor (visible window; `--headless` for a hidden render)
>
> `--path` — Project file path (**.eprj/.eprj2/.eprj3/.elib**); omit to open a bare editor with no project
> `--headless` — Open without a visible window (hidden render); default opens a GUI window (default: false)

**`DMT_Project.openProject`** `[实测]`：
- 参数：`projectUuid`（必填），返回 `boolean`
- **"本操作将会在 EDA 前端打开指定工程，如若原先已打开其它工程且有未保存的变更，执行本操作将直接丢失所有未保存的数据"** ← 自带数据丢失风险
- **"仅打开工程不会激活任何文档"**；调 `SCH_Netlist.getNetlist` / `SCH_PrimitiveComponent.getAllPrimitiveId` / `SCH_Drc.check` / `PCB_Drc` / `PCB_Document` 等画布 API 前，**必须先 `DMT_EditorControl.openDocument` + `waitForDocumentReady`**
- Source 系列接口不要求打开文档，但仍需遵守异步落盘时序

**`SYS_FileManager` 的源码级读写** `[实测]`：

| 方法 | 说明 |
| --- | --- |
| `getDocumentSource()` | 返回**当前文档**的源码字符串（`DOCHEAD` 开头的记录流）；`undefined` = 未打开文档或失败 |
| `setDocumentSource(source)` | 写回源码；**"如果输入的文档源码格式错误，将返回 `false`"** |
| `getProjectFile(fileName?, password?, fileType?: "epro"\|"epro2")` | 导出**整个工程**为单个归档文件（`File`）；需"工程管理 > 下载工程"权限，无权限**始终 throw** |
| `getSchematicFile` / `getDocumentFile` | 取单文档/原理图文件 |
| `getDocumentFootprintSources` | 取文档内封装源码 |

### 关于"不要让 AI 直接读写 `.eprj3` 文件，会和编辑器竞争导致工程损坏"这句警告的核实结果

**❌ 无法核实为官方原文。在 4.1.126 的全部随包文档中，这句话不存在。**

检索范围与结果 `[实测]`：

- `F:\Program Files\lceda-pro\docs\` 下三个文档（`cli-for-ai.md` / `easyeda-cli.md` / `easyeda-format.md`）—— 无此句
- `doc format` 全量格式命名空间（199 个类型，66822 字符）—— 检索 `损坏` / `并发` / `竞争` / `同时打开` / `两个编辑器` **全部 0 命中**
- `--help` 全文 —— 无此句

**目前能核实到的、真正有约束力的原文只有三条**：

1. **双向同步是官方明示的行为**（`open --help`）：磁盘改动编辑器**自动重读**（`disk edits reload automatically`），编辑器保存**自动落盘**（`editor saves land on disk automatically`）。这是**并发风险的事实基础**，但官方把它描述成特性而非禁令。
2. **旧格式才是明确禁止直接改的**（`easyeda-format.md`，`eprj2` 条目）：**"SQLite 文件，使用 V3 格式存储数据。请勿越过客户端直接修改文件内容。"** —— 这句"请勿越过客户端直接修改"**只针对 `.eprj2`（SQLite）**，并**不**覆盖 `.eprj3`。
3. **AI 反向读写在官方立场上是允许且被鼓励的**：`easyeda-format.md` 说 eprj3 是"拆分格式，**便于 Git 管理和第三方工具读写**。后续将主推该格式"；官方 eprj3 skill 仓库的定位就是"从电路定义和 **AI 显式布局布线**生成、编辑和检查 `.eprj3` 工程"。

**因此这句警告的"适用范围"应当这样界定**（我方结论，`[推断]`）：

> 风险**不是"AI 读写 `.eprj3`"本身**，而是**"AI 与一个正打开着该工程的编辑器同时写同一批文件"**。官方 AI 工作流规避这一点的方式是：要求用户给一个**尚不存在的 `.eprj3` 路径**（`no existing .eprj3`），AI 在磁盘上把工程从零生成、校验、**最后才交给客户端打开**（`scripts/open.js`）。一旦工程已被编辑器打开，磁盘与内存两份状态就会互相覆盖（编辑器保存覆盖 AI 的盘上改动；AI 的盘上改动触发编辑器重载，可能丢掉编辑器内存里未落盘的编辑）。

**推荐的规避姿势**：工程已在编辑器里打开时，**不要改磁盘**，改用 `sys_FileManager.setDocumentSource()` 在编辑器内改（有返回值可判错）；工程未打开时才直接写盘。

---

## 4. `.eprj3` 磁盘结构

### 结论

- **`.eprj3` 同时是"文件夹"和"文件"**：
  - `MyProject/` —— 工程根**文件夹**
  - `MyProject/MyProject.eprj3` —— 工程**索引与元数据**，**纯 JSON 单对象**（`format: "folder"`），**不是记录流**
- **创建工程时只生成 `MyProject.eprj3` 这一个文件**，`sch/` `pcb/` `panel/` 目录随后按需生成。
- **命名规则：磁盘文件名 = 文档标题**。原理图图页、PCB、面板的名字**以文件名为准**，不是文件里的字段说了算。
- **`.eprj3` ≈ `epro2` 的解包形态**：`epro2` 是 zip 归档，`eprj3` 是把 zip 拆成散文件直接落盘。

### 依据

`easyeda-format.md`（客户端自带）`[官方文档]`：

| 格式 | 定义 |
| --- | --- |
| `epro2` | V3 及以上版本的工程**归档格式**，是一个 **zip 压缩包** |
| `eprj2` | 离线客户端**默认**工程存储格式，**SQLite 文件**，用 V3 格式存数据。**请勿越过客户端直接修改** |
| `eprj` | V2 及以下离线客户端格式，SQLite（旧 V2 格式），在 V3 客户端打开时**自动升级到 eprj2** |
| `eprj3` | **`epro2` 的拆分（解包）格式**，把 zip 包拆成**独立文件直接存储在磁盘上**，便于 Git 管理和第三方工具读写。**后续将主推该格式** |

命名规则 `[官方仓库]`：

> 工程名称由**文件夹名**和 `.eprj3` **文件名**决定。
> 原理图图页、PCB、面板的名称**以文件名为准**。
> 该格式**没有独立的工程库**：器件、符号、封装均以**独立文件**形式存放在工程内。
> **真彩图（BLOB）和字体不单独存储**，而是随引用它们的文档一起保存。
> **文档缩略图和工程预览结构树在该格式下不存储。**
> 导入工程时，**未关联到已放置元件的游离库数据将被忽略**。

---

## 4b. `.eprj3` 磁盘布局实录

> **取证方式说明**：本机 `projects\` 与 `example-projects\` 中**不存在任何 `.eprj3` 工程**（`example-projects` 只有 5 个 `.eprj2` SQLite 单文件）`[实测]`。因此本节布局来自**官方 eprj3 格式仓库的真实示例工程** `github.com/easyeda/easyeda-eprj3-format` → `example/eprj3-example/`（已逐个文件核对存在性与字节数）`[官方仓库实测]`。全程只读，未下载落盘、未打开编辑器。

### 目录树（官方示例工程的真实形态）

```
eprj3-example/                          ← 工程根文件夹（名字 = 工程名）
├── eprj3-example.eprj3                 3246 B   工程索引与元数据（纯 JSON，非记录流）
├── eprj3-intro.md                      5975 B   说明文件（示例自带，非格式要求）
├── sch/                                        原理图，每张原理图一个文件夹
│   ├── Schematic1/                              ← 文件夹名 = 原理图名
│   │   ├── P1.esch2                  147710 B   ← 图页源码（文件名 = 图页标题）
│   │   ├── P2.esch2                  148089 B
│   │   ├── P3.esch2                  148092 B
│   │   ├── Schematic1.ecfg              756 B   ← 该原理图的设计规则与配置
│   │   └── Schematic1.evar             1703 B   ← 装配变量（Assembly Variant）数据
│   ├── Simulation1/                             ← 仿真原理图（另一个文件夹）
│   └── Simulation2/
├── pcb/
│   └── PCB1.epcb2                               ← PCB 源码（文件名 = PCB 标题）
└── panel/
    └── Panel1.epan2                             ← 面板/拼板源码（文件名 = 面板标题）
```

**注意 `sch/` 下是"两层"结构**：`sch/<原理图名>/<图页标题>.esch2`。**一张原理图的多个图页 = 同一个文件夹下的多个 `.esch2`**，而 `.ecfg` / `.evar` 是**原理图级**（每个原理图文件夹一份，名字 = 原理图名）。

### 扩展名清单

| 扩展名 | 内容 | 是否记录流 |
| --- | --- | --- |
| `.eprj3` | 工程**索引与元数据**：boards / schematics / sheets / pcbs / panels / simSchematics / simulations / owner / config | ❌ **纯 JSON 单对象** |
| `.esch2` | 原理图**图页**源码 | ✅ 记录流（可含**多个** DOCHEAD，内嵌 SYMBOL / DEVICE 等） |
| `.ecfg` | 该**原理图**的设计规则与配置（`docType: SCH`） | ✅ 记录流 |
| `.evar` | **装配变量**数据 | ✅ 记录流 |
| `.epcb2` | **PCB** 源码（`docType: PCB`） | ✅ 记录流 |
| `.epan2` | **面板/拼板**源码（`docType: PANEL`） | ✅ 记录流 |
| （无独立文件） | **BLOB（真彩图）/ FONT / 缩略图** | 随引用它的文档内嵌，不单独落盘 |

### 索引文件 `MyProject.eprj3` 的真实结构（节选，官方示例原样）

```json
{
  "name": "eprj3-example",
  "owner_uuid": "70fdbe422b754f5088c0a554a06ba72b",
  "creator_uuid": "70fdbe422b754f5088c0a554a06ba72b",
  "created_at": "2026-08-28 14:52:43",
  "updated_at": "2026-08-28 14:52:43",
  "modifier_uuid": "70fdbe422b754f5088c0a554a06ba72b",
  "content": "",
  "archive": false,
  "cbb_project": 0,
  "thumb": "",
  "ticket": 1,
  "g_ticket": 1,
  "boards": [],
  "block_symbol_attrs_groups": {},
  "default_sheet": "",
  "branch_uuid": "",
  "pcb_count": 0,
  "format": "folder",                    ← 文件夹工程的标志
  "profile": {
    "boards":      { "b928e3404d112d89": { "uuid": "...", "title": "Board1", "zIndex": 1 } },
    "schematics":  { "e29c1d7709c34a2e": { "uuid": "...", "name": "Schematic1",
                                           "board": "b928e3404d112d89",
                                           "source": "", "version": "1787900071234",
                                           "updateTime": 1787900071364 } },
    "sheets":      { "ea6d0c40a1576515": { "uuid": "...", "title": "P1",
                                           "schematic_uuid": "e29c1d7709c34a2e",
                                           "zIndex": 1, "source": "", "version": "..." } },
    "pcbs":        { "31fcc6617aca97ff": { "uuid": "...", "title": "PCB1",
                                           "board": "b928e3404d112d89", "parent_uuid": "",
                                           "source": "", "version": "..." } },
    "panels":      { "e330b73ea11360a7": { "uuid": "...", "title": "Panel1", "zIndex": null } },
    "blockSymbols": {},
    "owner":       { "uuid": "70fdbe422b754f5088c0a554a06ba72b" },
    "simSchematics": { "edcffad6ed3200aa": { "uuid": "...", "title": "Simulation1", "source": "", "version": "..." } },
    "simulations":   { "a0f62c9735d6c193": { "uuid": "...", "title": "Simulide1",
                                             "simSchematic": "edcffad6ed3200aa",
                                             "docType": 9, "zIndex": 1, "source": "", "version": "..." } }
  },
  "config": { "defaultSheet": "", "settings": {} }
}
```

**索引要点**：

- **所有文档的 uuid 都登记在 `profile.*` 下，是 map（key = uuid）**，不是数组。
- `schematics[].board` / `pcbs[].board` 指向 `boards` 的 uuid —— **这就是"板子"归属关系的落盘形态**（呼应 §2 的 `parentBoardName`）。
- `sheets[].schematic_uuid` 指向所属原理图 uuid。
- `"source": ""` 在示例里恒为空串；`version` / `updateTime` 是**字符串化毫秒时间戳**。
- `simulations[].docType` 用**数字**（`8` = NGspice、`9` = Simulide），与 `EHeaderType` 的字符串枚举不是一套。
- **`format` 字段必须为 `"folder"`**。
- ⚠️ **`.eprj3` 索引里没有 `fileFormat` 字段**，`EPRJ3` 体现在"是文件夹 + `format:"folder"`"。

### `.ecfg` 的真实内容（官方示例，全文 4 条记录）

```
{"type":"DOCHEAD"}||{"docType":"SCH","client":"ecab056ca49c02e8","uuid":"e29c1d7709c34a2e","updateTime":1787900070574,"version":"1787900070331","editVersion":"2.3.0","user":{}}|
{"type":"META","ticket":2,"id":"META"}||{"title":"Schematic1","source":"","board":"b928e3404d112d89","zIndex":null}|
{"type":"RULE","ticket":1110,"id":"[\"RULE\",\"TRACK\",\"copperThickness1oz\"]"}||{"ruleState":"DEFAULT","ruleContext":{"unit":"mm","track":{"isOpen":true,"content":[{"layerId":1,"stroDef":0.254,"stroMax":2.54,"stroMin":0.127}]}}}|
{"type":"RULE","ticket":1111,"id":"[\"RULE\",\"TRACK\",\"copperThickness2oz\"]"}||{"ruleState":"NORMAL","ruleContext":{"unit":"mm","track":{"isOpen":true,"content":[{"layerId":1,"stroDef":0.254,"stroMax":2.54,"stroMin":0.203}]}}}|
```

**这份真实样本一次性印证了 4 件事**：

1. **`DOCHEAD` 行没有 `id`**（`{"type":"DOCHEAD"}`），`ticket` 也可以缺省。
2. **键式 id 的真实形态**：`"[\"RULE\",\"TRACK\",\"copperThickness1oz\"]"` —— **JSON 数组串，且被转义成字符串**；载荷里确实**没有** `ruleType` / `ruleName`（只进 id）。
3. **`RULE` 的长度值走"内部单位"**：`stroDef: 0.254` 配 `unit: "mm"` —— `0.254 mm` 恰好 = 1 个内部单位（见 §5 单位口径）。
4. **`ecfg` 的 `docType` 是 `SCH`**（不是 `SCH_PAGE`），而 `META` 里带 `board` 归属。

### `.esch2` 的真实记录流开头（官方示例 `P1.esch2`）

⚠️ **重要发现：一个 `.esch2` 文件的第一条 `DOCHEAD` 可以是 `SYMBOL` 而不是 `SCH_PAGE`** —— 即**同一文件内可承载多份文档**（图页 + 它内嵌的符号/器件），这也是校验器"一个文件可含多个 DOCHEAD"设计的由来。

```
{"type":"DOCHEAD"}||{"docType":"SYMBOL","client":"ecab056ca49c02e8","uuid":"6941de4f2d2bacf9","updateTime":1787899965330,"version":"1787899965231","editVersion":"2.3.0","user":{}}|
{"type":"META","ticket":6,"id":"META"}||{"title":"Drawing-Symbol_A4","description":"","tags":["特殊器件"],"docType":20,"source":"dae013dc9fb24993ad62a51f9f80d9cd|0819f05c4eef4c71ace90d822a990e87"}|
{"type":"ATTR","ticket":72,"id":"e8"}||{"x":2547,"y":159,"rotation":0,"color":null,"fontFamily":null,"fontSize":20,...,"key":"Symbol","parentId":"pid8a0e77bacb214e","zIndex":1,"locked":false,"partId":"pid8a0e77bacb214e"}|
{"type":"TABLE","ticket":62,"id":"e728"}||{"startX":459.99...,"startY":-190,"rotation":0,"rowSizes":[...],"colSizes":[...],"tableCell":[{"id":"e729",...},...]}|
```

**这份真实样本又印证了 4 件事**：

1. **`id` 不是只有"16 位 hex"**：`"e8"` / `"e728"` 这类**短串**与 `"pid8a0e77bacb214e"` 混存（2.0 迁移数据 / 符号局部 id）。
2. **`TABLE` 的单元格是内嵌数组**（`tableCell`），**不单独占行** —— 与 `doc format` 里 `TTableCell`"不是独立图元"的说法一致。
3. **`META.docType` 是数字 `20`**（与 `SIMULATION` 类的数值枚举一致），而 `DOCHEAD.docType` 是字符串 `"SYMBOL"` —— **两个 `docType` 不是同一套枚举，别混**。
4. ⚠️ **示例文件里完全没有 `tyAxisDirection` 字段**（该样本 `editVersion` 是 `2.3.0`，早于该字段引入）。按 `TYAxisDirection` 文档的定义，**字段缺失 ≡ `down`（Y 向下）**。这意味着：**照抄这份官方示例的坐标语义 = 拿到 Y 向下的坐标**，与"写 eprj3 应写 `up`"的规范相反（详见 §5 最后一项）。

---

## 5. 行式格式：完整定义、id 形态、成组约束、单位、Y 轴

### 5.1 行式结构的完整定义

**结论** —— 一条记录 = **外壳 JSON** + `||` + **载荷 JSON** + `|` + **LF**：

```
{"type":"<T>","ticket":<n>,"id":"<ID>"}||{<payload>}|\n
 └──────────── 外壳（shell）────────────┘  └─载荷─┘ └行终止
```

- **分隔符 `||`**：外壳/载荷分界。
- **行终止符 `|` + 换行**，且**换行必须是 LF，不是 CRLF**。
- **文件末尾必须有 LF**（见 §6 实测：缺尾 LF 会让最后一条记录被判 `DATA_NOT_JSON`）。
- **外壳键序固定为 `type → ticket → id`**（编码器 `ProConsistencyManager` 的 `const typeObj = { type: dataType, ticket: ticket, id }`）。
- **外壳可选附带 `firstTicket` / `pend` / `num` / `client`** —— 框架附加信息，**透传即可，不要当坏数据**。
- **`DOCHEAD` 行没有 `id`**，`ticket` 可缺省（实测样本 `{"type":"DOCHEAD"}`）。
- **删除**：载荷置空串 `||""`；整文档删除追加 `DELETE_DOC` 标识。**已删记录保留在日志里**（克隆工程可去除）。
- **最终一致性**：`type` + `id` 相同时**保留 `ticket` 更大的**；`ticket` 也相同时**保留文档头 `client` 更小的**。
- **颜色** `"#RRGGBB"`（`""` = 全透明 / 无颜色，`null` = 取主题默认，**两者不同**）；**布尔用 `1`/`0`**（注意：真实样本里也存在 `false`，如 `"keyVisible":false`）`[官方仓库]`。

**⚠️ 官方 README 与真实样本/内置文档的一处措辞冲突**（已核实，以真实样本为准）：

> eprj3 README 原文说：**"There are no special delimiter lines in the file"** / **"文件中没有特殊的分隔符行"**。

这句**指的是"记录之间没有额外的分隔行"**（不存在 `---` 之类），**不是说没有 `||` 和行尾 `|`** —— 因为**同一份 README 给出的示例自带 `||` 与行尾 `|`**，且内置 `TSchBase` 文档明确写：

> 每条数据是一行，形如 `{"type":...,"ticket":...,"id":...}||{...}`：前半段是通用外壳，后半段才是各类型描述的内容。行终止符是 `|` 加换行（**LF，不是 CRLF**）：`||` 是外壳/载荷分界，行尾的 `|`+换行才是记录结束。

**判定：`||` + 行尾 `|` + LF 是硬要求，实测校验器也按此解析**（缺尾 LF 直接被拒，CRLF 被报 `CRLF_DETECTED`）。

### 5.2 外层记录流与"文档"的关系

- 每个文档的**首条记录是 `DOCHEAD`**，标识文档类型。
- **一个文件可以含多个文档**（多个 `DOCHEAD` 段）—— 校验器明确支持，实测 `P1.esch2` 第一条就是 `SYMBOL` 文档。
- 文档类型枚举 `EHeaderType`（20 个）：`DOCHEAD` / `EDIT_HEAD` / `SCH` / `SCH_PAGE` / `PCB` / `PANEL` / `PANEL_LIB` / `SYMBOL` / `FOOTPRINT` / `DEVICE` / `BLOB` / `INSTANCE` / `CONFIG` / `BOARD` / `FONT` / `VARIANT` / `COMPONENT_GROUP` / `COMPONENT_GROUP_DATA` / `SIMULATION` / `SIM_SCH`（值 = `"SIMULATION_SCH"`）。

### 5.3 `DOCHEAD` 载荷字段（`TDocHead`）

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `docType` | ✅ | `EHeaderType` |
| `uuid` | ✅ | 文档唯一标识，**四类形态**（见下） |
| `client` | ✅ | 客户端标识，16 位小写 hex |
| `updateTime` | ❌ | 毫秒时间戳；**同时充作文档版本来源** |
| `version` | ❌ | 缺省回落为 `updateTime` 的字符串形式 |
| `user` | ❌ | `TUser` |
| `ticket` | ❌ | 与所在行外层 `ticket` 同源 |
| `editVersion` | ❌ | 写入该文档的编辑器版本（如 `4.1.54.b0965573`） |
| `firstTicket` | ❌ | 首次创建的逻辑时钟 |

**`DOCHEAD.uuid` 的四类形态**（不要按"恒为 16 位 hex"解析）：

- **普通文档**：16 位小写 hex，如 `ae038fff0b42ee51`
- **常量文档**：直接用类型名，如 `FONT` / `CONFIG` / `BLOB`
- **宿主内嵌文档**：`<宿主 uuid>_<宿主内壳 id>`，真机如 `52caa9452ee66dee_ie6750`
- **实例文档**：含 `_$` 与 `~` 两级分隔符，真机如 `3c810a1544706db5_$30968987fbc1647d~ie0_$bbbca101b360e299`
- **分组数据**：`<instancePath>@<groupUuid>`

### 5.4 记录 `id` 的唯一性约束（4 类形态）

| 形态 | 生成方式 | 判据 | 已知取值 |
| --- | --- | --- | --- |
| **普通** `TElementId` | 编辑器新建时生成**随机 16 位小写 hex** | 就是 16 位 `[0-9a-f]`（**面板域必带 `e` 前缀、共 17 字符**） | 多数图元；真机如 `16b7c4a1e9d2b6f8` |
| **固定单例** `TSingletonElementId` | **不生成**，写盘端写死成类型名 | 是类型名 / 含下划线 / 含大写 | `META` `CANVAS` `BOARD` `ACTIVE_LAYER` `PREFERENCE` `PANELIZE` `RULE_TEMPLATE` `D3_ATTRIBUTE` `UNIVERSAL` `NG_SETTING` |
| **键式** `TKeyedElementId` | 写成 **JSON 数组串** `["<类型名>", <键1>, <键2>…]` | **以 `[` 开头** | `LAYER` / `LAYER_3D` / `LAYER_PHYS` / `LAYER_FILL` / `SILK_OPTS` / `NET` / `PRIMITIVE` / `POURED` / `RULE` / `RULE_SELECTOR` / `X_NET_GROUP`；原理图域 `DIFFERENTIAL_PAIR` / `NET_CLASS` / `EQL_NET_GRP` |
| **复合** `TCompositeElementId` | `<父图元 id>` + `<子图元局部 id>`，**直接拼接、无分隔符** | 明显更长且以某图元 id 为前缀 | 封装内子图元；真机 `8b03d289a7c042ac` + `bfce15` → `8b03d289a7c042acbfce15` |

**四条硬性提醒** `[官方文档]`：

1. **"别把「16 位 hex」当成校验规则"** —— 2.0 迁移数据的 id 是 `ie0` / `ie1` / `e3` 这类短串；`PART` 行 id 在 2.0 数据里是 `-1`、`TPS16417DRCR.1`。按长度或字符集硬校验存量数据**一定误判**。
2. **键式 id 里"有几段的来源字段只进 id、不进载荷"** —— `LAYER_PHYS`/`LAYER_FILL` 的**层号**、`RULE` 的**规则类型与规则名**、`RULE_SELECTOR` 的**选择器标识**、`X_NET_GROUP` 的**组名**。**光读载荷看不到，必须解析 id 才知道**；写盘时要**先从载荷里删掉**这些字段再编进 id。
3. **复合 id 不能按字符集校验**：前缀换了、整条 id 跟着换（元件 id 变更时按前缀整体重写）。
4. **`PART` 行的外壳 `id` 就是 `partId`**；`TMSchComponent.partId` 必须指向它。

**唯一性范围**：普通形态 id 是**文档内唯一**（不是工程内、更不是全局）。引用**本文档里的行**用 `id`；引用**另一份文档**用 `TDocUuid`。

### 5.5 成组增删的硬约束清单（这就是文本级生成最容易踩雷的地方）

| # | 组 | 约束 | 违反后果 |
| --- | --- | --- | --- |
| 1 | **COMPONENT ↔ ATTR ↔ PAD_NET**（PCB） | 同一生命周期：新增 COMPONENT **必须**一并写出它的 ATTR 与 PAD_NET；删除时一并删 | **只删 COMPONENT 会留下悬空引用，数据不合法** |
| 2 | **COMPONENT ↔ ATTR**（SCH） | 同 1（SCH 无 PAD_NET） | 悬空引用 |
| 3 | **WIRE ↔ LINE + ATTR** | `lineGroup` 是**必填**；新增 WIRE 必须一并写出成员 LINE；删除 WIRE 必须一并删 LINE **与 ATTR** | LINE 无法脱离组独立存在；只删 WIRE 留悬空引用 |
| 4 | **BUS ↔ LINE + ATTR** | 与 3 逐字同构 | 同上 |
| 5 | **BUS ↔ BUSENTRY** | `BUSENTRY` **不单独占一行**，是 `TBus.busEntry` map 的 value | 独立生成 BUSENTRY 行会被 3.0 解码器**忽略** |
| 6 | **POUR ↔ POURED** | 有 POUR 才写 POURED；**删 POUR 必须一并删它的 POURED** | 残留悬空的 POURED 记录 |
| 7 | **X_NET_GROUP ↔ X_NET** | 新增组必须一并写出组内 X_NET；**删组必须删光组内 X_NET**（组内清空后才能删组） | 悬空 X_NET |
| 8 | **SHELL ↔ SHELL_ENTITY / CREASE** | `SHELL_ENTITY` 靠 `refs` 引用 `CREASE` 来区分"侧面挖槽" | 归属丢失 |
| 9 | **Teardrop → refs 目标** | 被 `refs` 引用的焊盘/过孔/走线被删时，**必须把泪滴一并删除** | 悬空 refs |
| 10 | **RULE ↔ RULE_SELECTOR** | 配套：规则内容在 `RULE.ruleContext`，作用对象在 `RULE_SELECTOR.ruleSelect`；`ruleSelector.ruleKeyValue` 按规则类型指向 `RULE.ruleName` | 规则不生效/悬空 |
| 11 | **PART 只在 SYMBOL 文档** | **SCH 文档里一个 PART 行都没有**（只有 symbol-consistency-manager 实现了 `onPart`） | 去图页里找 PART = 徒劳 |
| 12 | **PAD_NET / FOOTPRINT_NET 的键** | `["PAD_NET", 元件id, 焊盘编号, 封装内局部id]` / `["FOOTPRINT_NET", 元件id, 封装内局部id]`；**这三段只存在于 id 里，载荷里不再写** | 键丢了就无法定位焊盘 |
| 13 | **GROUP 的解引用语义（分域不同）** | **PCB** `TPcbGroup`：删除 GROUP **不删成员**，只清成员的 `groupId`；**面板** `TPanelGroup` **相反**：删组合会**连同成员图元和子组合一起删**（只有"取消组合"保留成员） | 跨域照搬语义会误删/漏删 |
| 14 | **DIMENSION ↔ 关联图元** | 删被尺寸标注关联的图元时，**只有 `LENGTH-*` 一类会级联删除**（`LENGTH-CONSTRAINT` / `LENGTH-MEASUREMENT`，靠 `start.id`/`end.id` 扫描）；`RADIUS-MEASUREMENT` 挂在 `ellipseId` 上，**不在扫描范围** → 会残留 | 残留孤立 DIMENSION |
| 15 | **封装内槽孔** | 封装内部的槽孔是**内嵌子图元（复合 id）**，全局 `getAll()` 类接口**未必查得到** | 以为没有、实际有 |
| 16 | **X_NET 不能脱离组** | `xNetsGroup` 必须指向已存在的 X_NET 组 | 悬空 |

### 5.6 单位口径（三个域三套，别混）

| 域 | 单位 | 定义 | 依据 |
| --- | --- | --- | --- |
| **原理图族**（`SCH_PAGE` / `SCH` / `SYMBOL` / `SIMULATION`） | **0.01 inch** | 1 单位 = 10 mil = 0.254 mm；**字号 `fontSize` 同单位** | `TSchBase`："坐标与长度的单位是 0.01 inch（即 1 个单位 = 10 mil = 0.254 mm），字号（fontSize）同单位" |
| **PCB 族**（`PCB` / `FOOTPRINT`） | **mil** | 坐标、线宽、圆弧半径同 | `TSchBase` / `TPcbBase`："坐标（`startX`…）与线宽 `width` 的单位都是 mil" |
| **设计规则**（`TRuleContext`，`.ecfg` 里的 `RULE`） | **内部单位** | **1 单位 = 10 mil = 0.01 inch = 0.254 mm**；**写盘不做 ×10**，消费端展示时才 `*10` 当 mil 用 | `TRuleContext`："本类型里的长度类数值是「内部单位」，不是 mil —— 1 单位 = 10 mil = 0.01 inch = 0.254 mm" |
| **FPC 补强板厚度** | **mm** | **读写两端都不做 ×10/÷10 换算**，盘上写多少就是多少 | `TPcbFpcFill`："厚度单位是 mm，与坐标的单位（mil）不同" |

**`RULE` 的两个额外坑**：

- **`unit` 字段与数值单位无关**：它只决定**显示与精度**（小数位），**不参与任何换算**。示例里 `"unit":"mm"` 配 `"stroDef":0.254` 就是内部单位 1 的 mm 显示。
- **时间量纲例外**：`NET_LENGTH` / `NET_LENGTH_TOLERANCE` 的 `unit` 若是时间单位（如 `ps`），数值表示**传输延迟**而非几何长度；`DIFFER_ENTAIL`（差分对）由独立的 `toleranceUnit` 承载（**可缺省**，缺省时量纲随 `unit`）。
- 角度：**度，逆时针为正**，读写两腿**不做度↔弧度换算**（只有渲染层转弧度）。两处边界：`PIN` 的文件值与模型值**相差 +180**；`RECT`/`ELLIPSE` 顶层 `rotation` **恒为 0**，真值在内嵌 `text.rotation`。

### 5.7 `TYAxisDirection` 的 Y 向上翻转：边界确认

**结论 —— 边界成立，且是你给的版本，但要补两条**：

> **只对原理图族（`SCH` / `SCH_PAGE` / `SIM_SCH` / `SIMULATION` / `SYMBOL`）生效；`FOOTPRINT` / `DEVICE` / `BLOB` / `PCB` 段整段原样透传。**

**原文** `[官方文档，doc format --class-name TYAxisDirection]`：

> **只有原理图族参与**（`SCH` / `SCH_PAGE` / `SIM_SCH` / `SIMULATION` / `SYMBOL`）。
> `FOOTPRINT` / `DEVICE` / `BLOB` / `PCB` 段**整段原样透传** —— PCB 的 y 语义自 2.0 起就与 3.0 一致，从未取反，不在该转换范围内。

**补充 1：判别规则是"（文档类型, 图元类型）双键"，不是只看图元名。**

> **判别规则是（文档类型, 图元类型）双键**，不是只看图元名：`POLY` 在原理图域是 `points`（点数组）、在封装域是 `path`（路径串），**同名不同义**，只按图元名分派会把封装的多边形也翻掉**且不报错**。

**补充 2：翻转字段是白名单，不是"所有 y"。**

| 图元 | 翻转的字段 |
| --- | --- |
| `ATTR` / `TEXT` / `PIN` / `COMPONENT` | `y` |
| `CANVAS` | `originY` |
| `LINE` | `startY`、`endY` |
| `ARC` | `startY`、`referY`、`endY` |
| `OBJ` / `TABLE` | `startY` |
| `CIRCLE` / `ELLIPSE` | `centerY` + **内嵌 `text.y`** |
| `RECT` / `MASK_REGION` | `dotY1`、`dotY2`（`RECT` 另有内嵌 `text.y`） |
| `POLY` | `points` 数组里**每个元素**的 `y` |
| `BEZIER` | `controls` 数组的**奇数下标** |
| `BUSENTRY` | `pointY` |
| `BUS` | `busEntry` 里**每个接入点**的 `pointY` |

**一律不翻转**：`META` / `GROUP` / `WIRE` / `PART` / `NG_SETTING` / `ELE_PLACEHOLDER`（**这类行原样透传，连 JSON 解析都不做，因此也不会带该字段**）；
以及所有**非坐标字段**：`rotation`、`isMirror`、`zIndex`，与所有**幅值字段**（`height` / `radius` / `radiusX` / `radiusY` / `length` / `expandHeight` / `rowSizes` / `colSizes` / `lineHeight`）。

⚠️ **注意 `WIRE` 不翻，但它的成员 `LINE` 是翻的**；`PART` 不翻，真机上它多出的 `BBOX` 同样透传不管。

**语义与写盘规则**：

| 取值 | 坐标系 | y 增大方向 | 谁在用 |
| --- | --- | --- | --- |
| `down` | 屏幕坐标（图形学惯例） | **向下** | 编辑器内部、云端。**云格式一律是它**，也是本字段默认语义 |
| `up` | 笛卡尔坐标（数学惯例） | **向上** | **只有** eprj3 本地文件夹工程：插件、JS API `eda.*`、库源体系都按 Y 向上 |

- **写 eprj3 本地文件时一律写 `"up"`**，并且**把屏幕坐标的 y 取反**成笛卡尔坐标。
- **字段缺失等价于 `down`** —— "读到 `down`" 与 "根本没这个字段"**是同一件事**，不要用"有没有该字段"区分。
- 实现只认字面量 `'up'`：读到别的值（或已被剥过的行）一律按云格式处理、**不翻也不删**。
- 该字段的加/去由 `addUpAndFlipY` / `stripUpAndFlipY` 负责，**业务层不该感知它**（读盘时就被剥离）。

⚠️ **实测反证**：官方示例 `P1.esch2`（`editVersion: 2.3.0`）**完全没有 `tyAxisDirection` 字段**。所以**照抄官方示例的坐标会落到"`down`"语义**，与规范要求的 `up` 相反 —— **文本级生成必须自己显式写 `"tyAxisDirection":"up"` 并预先翻 y**，否则整张原理图上下镜像。

⚠️ **`workflow.md` 与格式文档在 PCB 的 Y 语义上表述不一致**：`workflow.md` 说 "PCB records are **mil, Y-up**"，而 `TYAxisDirection` 文档说 PCB 段**从不取反**（编辑器内部是 Y-down）。**操作层面的两家结论一致：绝对不要对 PCB 段做翻转**；但 PCB 的 y 到底是"存的就是向上"还是"存的是向下"，**需要在实机上用一块不对称板框验证**（见 §10）。

---

## 6. 校验器：`format validate` 能校验什么？

### 结论

**能，而且质量很高，但它只是"单文件记录流"这一级门 —— 它不是工程级门。**

- **能校验**：结构（记录流/行终止）、JSON 合法性、文档头（`DOCHEAD` 必填字段）、**每个原子的 JSON Schema 必填字段**、**跨原子引用**（`REF_DANGLING`）、**成组约束**（`COMPANION_MISSING`）、编码卫生（BOM / CRLF）。
- **不能校验**：`.eprj3` **索引文件**（明确 `UNSUPPORTED_FORMAT`）、2.x 的 JSON 行格式、**跨文件**引用（只能给 `REF_UNVERIFIABLE` info）、**工程级**的唯一性/索引一致性。
- **输入**：**单个文本文件**，任意扩展名，内容必须是**完整记录流**；官方 hint 列举的合法输入是"整工程/整文件导出，或工程目录下的 **`.esch2` / `.epcb2` / `.epan2` / `.ecfg`**"。
- **多条 `DOCHEAD` 装在一个文件里是被支持的**（"checks the whole record stream (one file may contain multiple DOCHEAD documents)"）。

### 确切命令行用法

```bash
lceda-pro format validate --file <path> [--lenient <boolean>] [--no-schema <boolean>] [--max-problems <number>]
```

| 选项 | 说明 |
| --- | --- |
| `--file` | **必填**。完整 eprj3 源码文本文件路径（任意扩展名；内容必须是完整记录流） |
| `--lenient` | 把**缺失必填字段降级为 warning**（用于旧版编辑器文件），默认 `false` |
| `--no-schema` | **跳过**逐原子 JSON Schema 字段检查（只做结构/引用检查），默认 `false` |
| `--max-problems` | 最多返回 N 条问题（**summary 计数仍完整**） |
| `--fail-on-problem` | （`--help` 的 Examples 里出现）**有 ERROR 时以非 0 退出**，用于脚本门禁。⚠️ 未出现在 Options 表里，但**实测可用**（见下） |

`[实测]` 三条命令真实输出：

```
# 1) 有 ERROR：--fail-on-problem 让退出码变 1（无此开关时退出码 0）
lceda-pro format validate --file A-noeol.esch2 --fail-on-problem   → exit=1
lceda-pro format validate --file A-noeol.esch2                     → exit=0

# 2) 索引文件：直接拒收
lceda-pro format validate --file index-shape.eprj3
  → value.ok=false, byCode={"UNSUPPORTED_FORMAT":1}
    hint: 本校验器只处理 DOCHEAD 记录流（整工程/整文件导出，或工程目录下的 .esch2/.epcb2/.epan2/.ecfg）。
          2.x 的 JSON 行格式，以及 .eprj3 这种 folder 清单（它只是索引，不含记录）不在校验范围内。

# 3) 最小合法 SCH_PAGE：通过
lceda-pro format validate --file G-good.esch2
  → value.ok=true, error=0, warning=0, info=1 (REF_UNVERIFIABLE)
```

### 返回结构（实测，逐字段）

外层是统一信封 `{"ok":true,"value":{...},"logs":[],"durationMs":N}`。
⚠️ **注意双层 `ok`**：外层 `ok` 只表示"命令跑通了"；**真正结论看 `value.ok`**。

```jsonc
{
  "ok": true,                      // 信封层：命令是否执行成功
  "value": {
    "ok": false,                   // ★ 校验结论：仍有 ERROR 即 false
    "input": {
      "kind": "file",
      "bytes": 353,
      "records": 4,                // 记录条数
      "bom": false,                // 是否带 UTF-8 BOM
      "crlf": false,               // 是否用 CRLF 行尾
      "path": "E:\\...\\x.esch2"
    },
    "docs": [{                     // 每个 DOCHEAD 一段
      "index": 0,
      "uuid": "ae038fff0b42ee51",
      "docType": "SCH_PAGE",
      "records": 4,
      "atoms": 3,                  // 非 DOCHEAD 的记录数
      "deleted": false,
      "startLine": 1
    }],
    "summary": {                   // 全量统计（不受 max-problems 影响）
      "error": 19, "warning": 1, "info": 0,
      "byCode": { "SCHEMA_REQUIRED": 17, "REF_DANGLING": 1,
                  "DATA_NOT_JSON": 1, "COMPANION_MISSING": 1 }
    },
    "problems": [{                 // 每条问题
      "severity": "error",         // error | warning | info
      "code": "SCHEMA_REQUIRED",
      "message": "缺少必填字段 \"zIndex\"",
      "expected": "该字段必填（类型里没有 ? 或 | undefined）",
      "field": "zIndex",
      "value": "nosuchid",         // 有值时出现
      "hint": "生成的格式应包含 DOCHEAD → CANVAS → …",  // 有修复建议时出现
      "docIndex": 0,
      "docUuid": "ae038fff0b42ee51",
      "docType": "SCH_PAGE",
      "recordIndex": 1,            // 文档内第几条（0 基）
      "fileLine": 2,               // ★ 文件行号
      "offset": 109,               // ★ 文件字节偏移
      "type": "META",
      "id": "META"
    }]
  }
}
```

**实测见到的 `code` 取值**：`SCHEMA_REQUIRED`（缺必填字段）、`REF_DANGLING`（引用指向不存在的 id）、`DATA_NOT_JSON`（载荷不是合法 JSON）、`COMPANION_MISSING`（成组缺失，如"SCH_PAGE 文档段缺少 META / CANVAS"）、`CRLF_DETECTED`（info 级）、`REF_UNVERIFIABLE`（info 级，跨文档引用本文件内无法校验）、`UNSUPPORTED_FORMAT`（输入不是记录流）。

**`COMPANION_MISSING` 的严重度会变**：`缺少 META` = **error**，`缺少 CANVAS` = **warning**（"缺 CANVAS 时编辑器使用缺省画布配置"）。这条**直接印证了 §5.5 的成组约束会被机器检查**。

### 校验器的三个"实测坑"

1. **文件末尾必须带 LF**：同样的内容，`-NoNewline` 结尾（最后一行没有 `\n`）→ **最后一条记录被判 `DATA_NOT_JSON`**；补一个 `\n` → 恢复正常。**这是最容易让人误以为"我的 JSON 写错了"的坑。**
2. **CRLF 只报 info 不报 error**：CRLF 文件 `value.ok` 仍可为 false（因其他 error），但 CRLF 本身只产生 `info CRLF_DETECTED`，**不会拦截**。规范要求 LF，稳妥起见一律写 LF。
3. **`--help` 的 Options 表漏了 `--fail-on-problem`**，但 Examples 里有、**实测确实生效**（exit=1）。做 CI 门禁就靠它。

---

## 7. 导出通道：`SYS_FileManager` / `SYS_FormatConversion` / `DMT_Board`

### 结论

- **BOM 导出的家在 `SCH_ManufactureData` 和 `PCB_ManufactureData`**，方法名 **`getBomFile()`**（不是 `SYS_FileManager`，也不是 `DMT_Board`）。
- **`SYS_FileManager` 管"文件级 I/O"**：导入工程、取工程/文档/原理图/库文件、读写文档源码。**不产生 BOM/Gerber。**
- **`SYS_FormatConversion` 只做"库格式转换"**（Altium / T/DISA → 立创库），只有 4 个方法。
- **`PCB_ManufactureData` 是导出总汇**（44 个方法），Gerber / 3D / 坐标 / DXF / PDF / IPC / ODB++ / 网表 / BOM / 下单 URL 都在这里。
- **`DMT_Board` 只做文档树管理**（7 个方法），**没有任何导出能力**。

### 依据 `[实测]`

**`SCH_ManufactureData`（17 个方法）**：

| 方法 | 用途 |
| --- | --- |
| **`getBomFile`** | **BOM 导出（原理图侧）** |
| `getBomTemplates` / `uploadBomTemplateFile` / `getBomTemplateFile` / `deleteBomTemplate` | BOM 模板管理 |
| `getNetlistFile` / `getSimulationNetlistFile` | 网表 / 仿真网表 |
| `getExportDocumentFile` | 导出文档 |
| `getPngFile` / `getSvgFile` | 位图 / 矢量图 |
| `getAltiumDesignerFile` | **导出为 Altium** |
| `getDisaSymbolFile` | DISA 符号 |
| `getAssemblyVariantsConfigs` | 装配体变量配置 |
| `placeComponentsOrder` / `placeSmtComponentsOrder` / `getComponentsOrderUrl` / `getSmtComponentsOrderUrl` | 元件下单 |

**`PCB_ManufactureData`（44 个方法，摘关键）**：

| 分类 | 方法 |
| --- | --- |
| **BOM** | **`getBomFile`**（PCB 侧）、`getBomTemplates`、`uploadBomTemplateFile`、`getBomTemplateFile`、`deleteBomTemplate` |
| Gerber / 制造 | `getGerberFile`、`getManufactureData`、`getPcbInfoFile`、`getIpcD356AFile`、`getIpc2581CFile`、`getOpenDatabaseDoublePlusFile`(ODB++)、`getFlyingProbeTestFile`、`getTestPointFile` |
| **DXF / PDF** | `getDxfFile`、`getDxfConfigFile`、`importDxfConfigFile`、`getPdfFile`、`getPdfConfigFile`、`importPdfConfigFile` |
| **3D** | `get3DFile`、`get3DShellFile`、`getIdxFile` |
| 贴装 / 装配 | `getPickAndPlaceFile`、`getInteractiveBomFile`（交互式 BOM） |
| 网表 / 自动布线 | `getNetlistFile`、`getDsnFile`、`getAutoRouteJsonFile`、`getAutoRouteJsonFileForJRouter`、`getAutoLayoutJsonFile` |
| 逆向/互通 | `getAltiumDesignerFile`、`getPadsFile`、`getDisaFootprintFile` |
| 下单 | `placeComponentsOrder`、`placeSmtComponentsOrder`、`placePcbOrder`、`place3DShellOrder`、`getPcbOrderUrl`、`getLayoutOrderUrl` 等 |

**`SYS_FileManager`（16 个方法，全文）**：

`getProjectFile`、`getDocumentFile`、`getSchematicFile`、`getDocumentSource`、`getDocumentFootprintSources`、`setDocumentSource`、`getProjectFileByProjectUuid`、`getDeviceFileByDeviceUuid`、`getSymbolFileBySymbolUuid`、`getFootprintFileByFootprintUuid`、`getCbbFileByCbbUuid`、`getPanelLibraryFileByPanelLibraryUuid`、`importProjectByProjectFile`、`extractProjectInfo`、`extractLibInfo`、`importLibrary`

**`SYS_FormatConversion`（4 个方法，全文）**：

`convertAltiumDesignerLibrariesToEasyEDASingleFile`、`convertAltiumDesignerLibrariesToEasyEDAMultiFiles`、`convertDisaLibrariesToEasyEDASingleFile`、`convertDisaLibrariesToEasyEDAMultiFiles`

**导出到本地磁盘的姿势** `[实测，来自 `getProjectFile` 的 remarks]`：这些方法**返回 `File` 对象**，落盘要配 **`SYS_FileSystem.saveFile`**：
> 可以使用 `SYS_FileSystem.saveFile` 接口将文件导出到本地文件系统

⚠️ `getProjectFile` 的权限坑：**"本接口需要启用 工程管理 > 下载工程 权限，没有权限调用将始终 `throw Error`"**。

---

## 8. DXF / 其他格式导入：`importProjectByProjectFile` 支持哪些外部格式？

### 结论

`SYS_FileManager.importProjectByProjectFile` 的 `fileType` 取值是**封闭枚举（10 个）**：

```
"JLCEDA" | "JLCEDA Pro" | "EasyEDA" | "EasyEDA Pro"
| "Allegro" | "OrCAD" | "EAGLE" | "KiCad" | "PADS" | "LTspice"
```

**对你的"把别人的工程导进来做改版演示"这个用途来说：**

| 格式 | 能否**导入** | 备注 |
| --- | --- | --- |
| **KiCad** | ✅ **能** | 枚举内 |
| **EAGLE** | ✅ **能** | 枚举内 |
| OrCAD / Allegro / PADS / LTspice | ✅ 能 | 枚举内 |
| 立创各代（`JLCEDA` / `JLCEDA Pro` / `EasyEDA` / `EasyEDA Pro`） | ✅ 能 | 枚举内 |
| **Altium Designer** | ❌ **不能** | **不在枚举内**。Altium 只出现在**导出**方向（`getAltiumDesignerFile`）和**库转换**方向（`convertAltiumDesignerLibrariesTo*`）。**这是一个真实的缺口，选型时要注意。** |

⚠️ 注意 `fileType` 是 **`required: false`**，且 **`"Altium"` 这个字符串不在 union 里** —— 传了会被类型拒绝（或被当作未识别）。

### 依据 `[实测]`

`doc api --class-name SYS_FileManager --method-name importProjectByProjectFile`：

| 参数 | 类型 | 必填 |
| --- | --- | --- |
| `projectFile` | `File` | ✅ |
| `fileType` | 上述 10 值 union | ❌ |
| `props` | `ISYS_FileManagerImportProjectOptions` | ❌ |
| `saveTo` | `ISYS_FileManagerImportProjectSaveTo` | ❌ |
| `librariesImportSetting` | `ISYS_FileManagerLibrariesImportOptions` | ❌ |

- `saveTo` 三选一：`ISYS_FileManagerImportProjectSaveToNewProject`（新建工程）/ `...SaveToExistingProject`（已有工程）/**`...SaveToOfflineClient`（离线客户端本地路径）**
- **"支持新建工程、已有工程与离线客户端本地路径三种形态"** —— 对半离线场景，用 **`SaveToOfflineClient`** 才能把导入结果落成本地工程
- 返回 `IDMT_BriefProjectItem`（`itemType/uuid/friendlyName/teamUuid/folderUuid`）；`SaveToOfflineClient` 形态下 **`uuid` = 工程文件绝对路径的 SHA-256**
- 已知限制：**"暂不支持提取库的相关配置，如果需求提取库，将会按照默认配置提取"**

**DXF 方向的可用方法**（在 `PCB_ManufactureData`，不在 `SYS_FileManager`）`[实测]`：

- **导出 DXF**：`getDxfFile`（取 DXF 文件）、`getDxfConfigFile`（取当前 DXF 导出配置）、`importDxfConfigFile`（用配置生成 DXF）
- DXF 作为**导入**（DXF → PCB）**不在**本 API 面里：`SYS_FileManager` 无 `importDxf`，`importProjectByProjectFile` 的枚举也没有 DXF。

---

## 9. 文本级 `.eprj3` 生成路线评估

### 9.1 可行性判定：**官方支持，且已有成熟参考实现**

这条路线**不是"逆向猜出来的野路子"**，官方明确背书：

1. `easyeda-format.md`：eprj3 的目的是"**便于 Git 管理和第三方工具读写**。后续将主推该格式"。
2. 官方专门维护了一个**"工程 Skill"**仓库 `easyeda/easyeda-eprj3-skill`，标题就是 **"从电路定义和 AI 显式布局布线生成、编辑和检查 `.eprj3` 工程"**，带 `scripts/init.js` / `build.js` / `add-symbol.js` / `add-wire.js` / `validate.js` / `open.js` 一整套工具链 `[官方仓库]`。
3. 官方还维护 `easyeda/easyeda-format-skill`（逐记录字段表 `primitives/`、真实样本 `examples/`、JSON Schema `schemas/`）—— **`format validate` 用的就是这套 JSON Schema**。
4. 客户端**内置校验器** `format validate`，专门为"AI 生成的 eprj3 源文件"设计（help 原文："run this before opening/saving so write-time defects surface with line/field/hint"）。

**结论：可行。这是一条"有官方质检点、有官方参考实现"的路线，值得作为备选主路线。**

### 9.2 必须踩准的点（缺一个就白干）

| # | 必踩点 | 错了会怎样 |
| --- | --- | --- |
| 1 | **必须先建索引 `MyProject.eprj3`（`format:"folder"` + `profile.*` 全量登记），再建 `sch/<名>/<页>.esch2`、`pcb/<名>.epcb2`** | 索引缺条目 → 编辑器看不到文档/工程打不开；**而且索引没有校验器** |
| 2 | **每个原理图文件夹都要有 `.ecfg`（`docType: SCH`）**，`META` 里带 `board` 归属 | 缺 `.ecfg` → 该原理图的设计规则丢失 / 容器结构不完整 |
| 3 | **`sch/` 是两层：`sch/<原理图名>/<图页标题>.esch2`**，文件名即标题 | 层级写错 → 目录不是工程 |
| 4 | **行终止必须是 `|` + LF，且文件末尾必须有 LF** | 缺尾 LF → 最后一条记录 `DATA_NOT_JSON`（**已实测**） |
| 5 | **`tyAxisDirection:"up"` + 预先翻转 y，只对原理图族，不要碰 PCB** | 漏写 → 全图上下镜像（**官方示例就漏写了**） |
| 6 | **单位三套：SCH 0.01 inch / PCB mil / RULE 内部单位（1 = 0.254 mm）** | 混了 → 尺寸差 10 倍或 2.54 倍 |
| 7 | **id 四形态都要能生成与解析**；键式 id 的键字段**只进 id 不进载荷** | 只写随机 hex → RULE/NET/LAYER 全废 |
| 8 | **成组约束 16 条（§5.5）逐条落** | 悬空引用 → 校验器报错；更糟的是**校验器查不出的语义错**（如 DIMENSION 残留） |
| 9 | **`DOCHEAD` 无 `id`；外壳键序 `type→ticket→id`；`ticket` 逻辑时钟要单调** | 最终一致性框架会选错记录版本 |
| 10 | **别对已打开的工程改盘**（见 §3） | 与编辑器双向同步互相覆盖 |
| 11 | **`format validate` 不校验 `.eprj3` 索引** → 必须**自己写索引一致性检查** | 索引错 = 工程打不开，且无任何工具会告诉你 |

### 9.3 与"走 JS API"的优劣对比

| 维度 | **文本级生成 `.eprj3`** | **走 JS API（`eda.*`）** |
| --- | --- | --- |
| 是否需要编辑器在跑 | ❌ **不需要**（纯离线文件操作） | ✅ **必须**（每条命令过 bridge，需 session） |
| 是否需要 GUI 窗口 | ❌ 不需要 | ✅ 需要（`--headless` 可隐藏，但仍是真编辑器） |
| **质检点** | `format validate`（文件级，**覆盖结构/JSON/必填/引用/成组**）+ 官方 skill 的 `validate.js`（工程级：索引形状、容器结构、uuid/ticket 唯一性、Device/Symbol/Footprint 引用完整性、wire/net 联动、PCB pad/net 引用） | **没有事务性校验**：靠返回值 + 自己的断言；`setDocumentSource` 只回 bool |
| **性能** | ✅ 快（一次写整个工程，无 IPC） | ❌ 慢（每个图元一次 await，`createProject` 本身就要 1~3.5s） |
| **原子性 / 回滚** | ✅ **好**：整目录生成，失败就删目录重来 | ❌ 差：中途失败留下半成品工程；`openProject` 还会**直接丢掉未保存变更** |
| **能否从零建工程** | ✅ **能**（这是唯一能"无编辑器造工程"的路） | ⚠️ 需先 `createProject` 建壳，再逐个文档建，慢且受工程树异步刷新骚扰（到处要 `waitForReady`） |
| **语义正确性保障** | ❌ **弱**：字段全靠读文档，错了可能"校验通过但编辑器崩/显示错" | ✅ **强**：编辑器自己算几何、算归属、算连线 |
| **几何/DRC/网表** | ❌ 全要自己算（导线必须**坐标精确相等**才能连上引脚） | ✅ 现成：`SCH_Drc.check`、`PCB_Drc`、`SCH_Netlist.getNetlist` |
| **改**已有工程（改版场景） | ⚠️ 需自己 diff/合并，风险高 | ✅ **强项**：`PCB_Primitive*` / `SCH_Primitive*` 逐图元增删改 |
| **导出（Gerber/BOM/PDF）** | ❌ 不能 | ✅ 能（`PCB_ManufactureData` / `SCH_ManufactureData`） |
| **并发安全** | ❌ 与已打开编辑器**双向同步打架** | ✅ 单一写者（编辑器独占） |
| **依赖的官方支持面** | 格式文档 + `format validate` + 官方 skill 仓库 | `doc api`（714 类型）+ 会话管理 |
| **最适合** | **从零生成新工程 / CI 里的离线产出 / Git 友好交付** | **改现有工程 / 需要 DRC·网表·导出 的闭环** |

### 9.4 对"AI 辅助 PCB 工程改版助手"的建议路线

**改版 = 读现有 + 改 + 验证 + 导出 → 主路线应当是 JS API，而不是文本级。**

- **主力：JS API**。改版必须读现有工程的精确几何/网络/规则，还要跑 DRC 与导出 Gerber/BOM 自证改对了 —— 这些**只有编辑器能给**。写入口优先 **`sys_FileManager.setDocumentSource()`**（返回 bool 可判错），其次 `*_Primitive*` 逐图元 API；**不要**在工程打开时改磁盘。
- **文本级只用在两个窄场景**：
  1. **冷启动造演示工程**：没有现成工程时，用文本级一次性生成一个干净的 `.eprj3`（带 `tyAxisDirection:"up"` 与正确单位），过 `format validate`，再交给编辑器打开。**比用 API 逐个 `createSchematic`/`createPcb` 快一个数量级**。
  2. **导入别人的工程做改版演示**：**不要**自己解析 Altium/KiCad 文件 —— 用 `importProjectByProjectFile` + `saveTo: SaveToOfflineClient`（KiCad/EAGLE/OrCAD/Allegro/PADS 都支持），把外部工程导成**本地 `.eprj3`**，然后回到 JS API 路线做改版。**Altium 导入这条路走不通**（见 §8），演示选型时避开 Altium 源文件。
- **两条腿都必须有的一道门**：任何产物在"交给编辑器打开"之前先过 `lceda-pro format validate --file <每个 .esch2/.epcb2/.epan2/.ecfg> --fail-on-problem`，并在 CI 里用**退出码**判定（不要只读 `value.ok`）。

---

## 10. 不确定或需要实机验证的点

按"对选型影响大小"排序。**以下全部需要写权限或需要打开编辑器，本次只读调研无法闭环。**

### 10.1 高影响 · 必须实机验证

| # | 待验证 | 怎么验（最小代价） | 为什么重要 |
| --- | --- | --- | --- |
| 1 | **`createProject` 半离线 + `fileFormat:'eprj3'` 后，磁盘真实路径与命名**（是否 `projects\<projectName>\<projectName>.eprj3`；用 friendlyName 还是 projectName 作目录名） | 建一个**一次性**测试工程，立刻 `Get-ChildItem` 看落盘，然后删除 | 决定所有后续路径拼接与文件监听逻辑；`IDMT_ProjectItem` 无 path 字段，只能靠这条确认 |
| 2 | **`tyAxisDirection` 在 4.1.126 真实写盘时到底写不写** | 用编辑器打开官方示例 `P1.esch2` 所在的 `.eprj3`，做一次"无改动保存"，看文件里是否被注入 `"tyAxisDirection":"up"` | 决定"翻 y 还是不翻"。**官方示例没有该字段**，而规范说写盘一律写 `up` —— 两者矛盾，必须看真机 |
| 3 | **PCB 段的 y 语义到底是向上还是向下** | 造一块**上下不对称**的板框（如只有上边有缺口），文本级写盘后打开，看是否上下颠倒 | `workflow.md` 说 PCB 是 Y-up，`TYAxisDirection` 说 PCB 从不翻转（编辑器内部 Y-down）。两家表述冲突，**只能实测** |
| 4 | **`format validate` 对 `.ecfg` / `.evar` 的实际接受度** | 对真实 `.ecfg` / `.evar` 跑 validate | help 的 hint 里列了 `.ecfg` 但**没列 `.evar`**；`.evar` 是否算记录流未知 |
| 5 | **`.eprj3` 索引的完整校验规则**（`ticket`/`g_ticket` 语义、`profile.*` 缺条目会不会被编辑器容错、`pcb_count`/`boards` 是否必须与 `profile` 一致） | 手工改坏索引的一个字段，看编辑器报什么错 | **索引没有任何校验器**（实测 `UNSUPPORTED_FORMAT`），这是文本级路线的**最大盲区** |
| 6 | **工程库（器件/符号/封装）在 `.eprj3` 里到底落在哪个目录** | 建一个含器件的工程，看是否出现 `lib/` 或类似目录 | 官方 README 说"没有独立工程库，器件/符号/封装以独立文件存在工程内"，但**官方示例根目录只有 `sch/` `pcb/` `panel/`，没有库目录**（示例的原理图可能不含器件）。这是布局认知的缺口 |

### 10.2 中影响 · 影响工程量但不影响可行性

| # | 待验证 | 说明 |
| --- | --- | --- |
| 7 | **`importProjectByProjectFile` 对 Altium 是否真的不支持** | `fileType` union 里确实没有 Altium，但底层可能有未暴露的通道；需要拿一个 Altium 工程实测一次（或读 `ISYS_FileManagerImportProjectOptions` 看有无隐藏字段） |
| 8 | **`SYS_FileSystem.saveFile` 的确切签名** | 导出 BOM/Gerber 必须配它，本次未查（`SYS_FileSystem` 类未展开） |
| 9 | **`.evar` / `.ecfg` 在最小工程里是否必填** | 官方 `init.js` 一次生成"索引 + 原理图容器（`.ecfg`/`.evar`）+ 首页 + PCB"，暗示两者都要；但如果只做 PCB 级改版，`.ecfg` 能否缺省需实测 |
| 10 | **`setDocumentSource` 的"格式错误返回 false"边界** | 它只回 bool，不告诉你哪里错。需要实测：能否用它做"生成 → 回写 → 判错"的闭环，还是必须先过 `format validate` |
| 11 | **`ticket` 逻辑时钟的生成策略** | 规范只说要单调，没说起点/步长/多客户端如何取。官方 skill 的 `init.js` 可以从源码读（未读） |
| 12 | **`DOCHEAD` 的 `client` 值怎么取** | 官方示例是 `ecab056ca49c02e8`（16 hex）。文本级生成时能否随便填？会不会影响"`client` 更小的胜出"的最终一致性判定？建议随机生成但保持稳定 |

### 10.3 低影响 · 已知即可

| # | 事项 |
| --- | --- |
| 13 | `waitForReady` 标 `beta` 且 "ADD since EDA v4.1.79"，本机 4.1.126 可用，但 API 面仍在演进（官方明示 "command names, options, API signatures, and design-file fields may change"），**版本升级要重跑本次的取证命令** |
| 14 | `.eprj2` → `.eprj3` 的**自动升级**路径未验证（`eprj` → `eprj2` 有明确说明；`eprj2` → `eprj3` 是否有转换命令未查） |
| 15 | 本机 `projects\` 为空、`example-projects\` 只有 `.eprj2`，**全程没有任何 `.eprj3` 真机样本**；本报告 §4b 的布局全部来自官方仓库示例，**与 4.1.126 实际产物可能有差异** |
| 16 | `SYS_FormatConversion` 只有库转换，**没有工程格式转换**；工程级转换要靠 `importProjectByProjectFile` |
| 17 | `config.json` 存在 `config.json.bak-20261205-224347`（本次调研**之前**就有的备份文件，非本会话产生），提示该文件近期被改动过；本次调研**未读取后写入、未修改** |

---

## 附录 A：本次调研实际执行的命令（可复现）

```powershell
$exe = 'F:\Program Files\lceda-pro\lceda-pro.exe'

# —— 所有 CLI 调用都必须走管道，否则 PowerShell 抓不到 stdout ——
(& $exe --help 2>&1 | Out-String)
(& $exe open --help 2>&1 | Out-String)
(& $exe doc --help 2>&1 | Out-String)
(& $exe doc format --help 2>&1 | Out-String)
(& $exe format validate --help 2>&1 | Out-String)

# —— API 面 ——
(& $exe doc api --class-name DMT_Project --method-name createProject 2>&1 | Out-String)
(& $exe doc api --class-name DMT_Project --method-name openProject 2>&1 | Out-String)
(& $exe doc api --class-name DMT_Project --method-name waitForReady 2>&1 | Out-String)
(& $exe doc api --class-name DMT_Schematic --method-name createSchematic 2>&1 | Out-String)
(& $exe doc api --class-name DMT_Schematic --method-name createSchematicPage 2>&1 | Out-String)
(& $exe doc api --class-name DMT_Pcb --method-name createPcb 2>&1 | Out-String)
(& $exe doc api --class-name DMT_Board --method-name createBoard 2>&1 | Out-String)
(& $exe doc api --class-name SYS_FileManager 2>&1 | Out-String)
(& $exe doc api --class-name SYS_FileManager --method-name importProjectByProjectFile 2>&1 | Out-String)
(& $exe doc api --class-name SYS_FileManager --method-name setDocumentSource 2>&1 | Out-String)
(& $exe doc api --class-name PCB_ManufactureData 2>&1 | Out-String)
(& $exe doc api --class-name SCH_ManufactureData 2>&1 | Out-String)
(& $exe doc api --class-name SYS_FormatConversion 2>&1 | Out-String)

# —— 格式面 ——
(& $exe doc format --class-name TDocHead 2>&1 | Out-String)
(& $exe doc format --class-name EHeaderType 2>&1 | Out-String)
(& $exe doc format --class-name TYAxisDirection 2>&1 | Out-String)   # 亦可用: doc format --search eprj
(& $exe doc format 2>&1 | Out-String)                                # 全量 199 类型，约 67KB

# —— 校验器（探针文件一律建在 E:\pcb\docs\api\_raw\，绝不落在工程目录） ——
(& $exe format validate --file 'E:\pcb\docs\api\_raw\A-noeol.esch2' 2>&1 | Out-String)
(& $exe format validate --file 'E:\pcb\docs\api\_raw\A-noeol.esch2' --fail-on-problem 2>&1 | Out-String)
(& $exe format validate --file 'E:\pcb\docs\api\_raw\B-eol.esch2' 2>&1 | Out-String)
(& $exe format validate --file 'E:\pcb\docs\api\_raw\C-crlf.esch2' 2>&1 | Out-String)
(& $exe format validate --file 'E:\pcb\docs\api\_raw\index-shape.eprj3' 2>&1 | Out-String)
(& $exe format validate --file 'E:\pcb\docs\api\_raw\G-good.esch2' 2>&1 | Out-String)
```

**只读取证**（全部 `Get-Content` / `Get-ChildItem`，无写入）：

```powershell
Get-Content 'C:\Users\sengz\Documents\LCEDA-Pro\config.json' -Raw
Get-ChildItem 'C:\Users\sengz\Documents\LCEDA-Pro' -Recurse -Filter '*.eprj3'      # 0 结果
Get-ChildItem 'C:\Users\sengz\Documents\LCEDA-Pro' -Recurse -Include '*.esch2','*.epcb2','*.epan2'  # 0 结果
Get-Content 'C:\...\example-projects\示例工程_FPC补强设计.eprj2' -AsByteStream -TotalCount 16  # "SQLite format 3."
Get-ChildItem 'F:\Program Files\lceda-pro\docs' -Recurse        # cli-for-ai.md / easyeda-cli.md / easyeda-format.md
```

## 附录 B：本次调研生成的中间文件（`E:\pcb\docs\api\_raw\`）

| 文件 | 内容 |
| --- | --- |
| `_format-surface.full.json` | `doc format` 全量输出（199 类型，66822 字符）—— 后续 grep 依据 |
| `DMT_*.raw.txt`、`SYS_*.raw.txt` | 各类 API 面的原始 JSON |
| `m_<类>.<方法>.json` | 各方法签名原始返回 |
| `A-noeol.esch2` / `B-eol.esch2` / `C-crlf.esch2` / `G-good.esch2` / `index-shape.eprj3` | **校验器探针文件**（故意构造，用于测返回结构与边界；**均在 `E:\pcb` 下，不涉及任何工程目录**） |

> ⚠️ 探针文件是可随时删除的临时物。**未在 `C:\Users\sengz\Documents\LCEDA-Pro\` 下写入任何文件**，未创建/修改工程，未改动 `config.json`，未打开任何示例工程，未操作任何编辑器会话。
