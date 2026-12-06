# fixtures/plans — 冻结的变更计划（录制回放输入）

这里放的是**录制回放**用的固定变更计划：验收测试直接 `loadPlan()` 读入，
不调用任何模型，因此同一文件每次加载的指纹（`JSON.stringify`）必须完全一致。

## tc1-replace.json

TC1 换型计划：`target.designator = "U1"`，换到 `MCU8B_SO8`，`remap` 为空，
四个 `expectations` 全为 `true`。

### 关于 `target.to.libraryUuid = "project"`

**这是占位符**，运行期由身份三元组的 `projectId` 替换，请勿在计划文件里写死
某个真实库 uuid：库 uuid 由工程投影决定，写死会让计划绑到某一版工程上，回放就不可复现了。

## 字段速览

| 字段 | 含义 |
| --- | --- |
| `intent` | 人读的变更意图，非空字符串 |
| `target.designator` | 待换型器件位号，匹配 `/^[A-Z]+\d+$/` |
| `target.to.libraryUuid` | 目标库器件所属工程（占位 `"project"`，运行期替换） |
| `target.to.name` | 目标库器件名，如 `MCU8B_SO8` |
| `remap` | 引脚到网络的显式重映射 `[{fromPinNumber, net}]`，空数组表示沿用同名网络 |
| `expectations` | 四条布尔期望：位号/primitiveId/坐标必须保持，网络是否允许变化 |

## 校验失败约定

`loadPlan` / `validatePlan` 失败一律抛 `PlanError`，消息前缀即错误码：

- `PLAN_NOT_FOUND: …` —— 文件不存在（`ENOENT` / `ENOTDIR`）
- `PLAN_READ_FAILED: …` —— 路径存在但读不出内容：传了目录（`EISDIR`）、权限不足（`EACCES`）等。
  刻意与 `PLAN_NOT_FOUND` 分开，避免权限问题被误判成「文件不存在」，也避免被当成计划内容非法
- `INVALID_PLAN: JSON 解析失败 …` —— 文件存在但不是合法 JSON
- `INVALID_PLAN: <字段路径> …` —— 结构或取值不合法，字段路径会定位到具体位置，例如
  `INVALID_PLAN: remap[1].fromPinNumber "99" 不在该器件的引脚号集合内（可用: 1,2,3）`
