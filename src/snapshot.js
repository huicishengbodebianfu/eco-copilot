'use strict';

// ---------------------------------------------------------------------------
// Task 1：语义哈希与工程快照（纯 Node、零外部依赖）
//
// 【Step 1 结论：真实磁盘数据 vs `docs/api/proj.md` §5】
// 取证对象：`_spike/r1/`（R1 实验工程，由 lceda-pro 4.1.126 半离线模式落盘；只读，未改动）
//   - `sch/S1/P1.esch2`  362 条记录 / 162449 B / 11 个 DOCHEAD（首条是 SYMBOL，不是 SCH_PAGE）
//   - `sch/S1/S1.ecfg`     2 条记录
//   - `pcb/PCB1.epcb2`   155 条记录
//   - `sch/S1/S1.evar`     0 B（空文件）
//
// 与文档一致的部分（逐条核对过，按磁盘口径实现）：
//  1. 一条记录 = 外壳 JSON + `||` + 载荷 JSON + `|` + LF：
//     `{"type":"META","ticket":1,"id":"META"}||{"title":"MCU8","description":"","tags":[]}|`
//  2. 外壳键序固定 `type → ticket → id`；`DOCHEAD` 行有 `ticket` 但没有 `id`。
//  3. 行终止是 `|` + LF：三个记录文件的 CR 计数均为 0（无 CRLF）。
//  4. `id` 远不止 16 位 hex：短 id `e0`/`e8`、局部 id `pid8a0e77bacb214e`、
//     键式 id 是**转义成字符串的 JSON 数组**，如 `"[\"LAYER\",1]"`、
//     `"[\"RULE\",\"SAFE\",\"copperThickness1oz\"]"`、`"[\"NET\",\"\"]"`。
//  5. 一个文件可含多份文档（多个 DOCHEAD 段）；`.ecfg` 的 DOCHEAD `docType` 是 `SCH`，`META` 带 `board` 归属。
//
// 与文档不一致的部分（**冲突已记录，实现以磁盘为准**）：
//  A. §5.1 要求"文件末尾必须有 LF"，§6 也说缺尾 LF 会被校验器判 `DATA_NOT_JSON`。
//     实测 `P1.esch2` 的**最后一条 ATTR 记录既没有行尾 `|` 也没有 LF**：
//     LF 计数 361 而记录 362 条，文件末字节是 `}`（`..."yAxisDirection":"up"}`）。
//     `.ecfg` / `.epcb2` 则是正常的 `|` + LF 收尾。
//     ⇒ 处理方式：`parseRecord` 仍严格按 §5.1 —— 缺行尾 `|` 的行返回 `null`（brief 用例 2
//       固定了这条语义，不改它）；只在 `semanticKeys` 里对**最后一个非空行**做一次"补 `|` 重试"
//       （末尾可能还留着尾随 LF / 空行，所以取最后一个非空段而不是最后一个切分段）。
//       于是真实文件里那条未收尾的尾记录照常进入语义哈希 / 几何哈希 —— 否则"改的正好是最后
//       一个图元"这种最容易发生的 ECO 场景会算出未变的哈希，等于在最关键处失效。
//       真被截断的记录补上 `|` 后仍然不是合法 JSON，照旧丢弃，不会把残缺片段当成数据。
//  B. §5.7 把 Y 轴方向字段写作 `tyAxisDirection`；磁盘上真实字段名是 **`yAxisDirection`**
//     （CANVAS / RECT / ATTR 载荷里均为 `"yAxisDirection":"up"`）。字段名以磁盘为准。
//  C. §5.1 把"删除"写作载荷置空串 `||""`；实测 `.epcb2` 里存在**载荷为空**的记录：
//     `{"type":"NET","ticket":1126,"id":"[\"NET\",\"\"]"}|||`（`||` 后直接 `|`）。
//     ⇒ 空载荷按"空值/删除记录"处理：`payload` 记为 `null`，记录本身保留参与哈希。
//  D. 工程里可以有**0 字节**的记录文件（`S1.evar`）。本模块按"零条记录"处理，不报错。
//  E. 索引 `<name>.eprj3` 是纯 JSON（`format:"folder"`），**不是记录流**；它不在本模块的
//     记录文件扩展名内，因此 `semanticHash` / `snapshot` 不会误把它当记录解析。
//
// 【语义哈希口径】
//  - 必须排除 `DOCHEAD` / `version` / `ticket` / `pending` / `firstTicket`：
//    · `DOCHEAD` 整条排除 —— 其载荷带 `updateTime` / `version` / `client` / `editVersion`，
//      每次保存都会变，留着会让"内容没变"的文件算出不同哈希；
//    · `ticket` / `pending` / `pend` / `firstTicket` 只出现在外壳，而参与哈希的只有
//      `(type, 规范化 id, 规范化 payload)`，所以天然排除，无需额外过滤；
//    · payload 顶层 `version` 一律剔除（覆盖 brief 要求的 `DOCHEAD.version`，DOCHEAD 已整条排除）。
//  - 规范化：`id` 统一 `String()`；payload 递归按字典序排键后再序列化，
//    使"键序不同、内容相同"的载荷得到同一哈希（编辑器重排键不应算改动）。
//  - 排序键 = `type`\0`id`\0`payload`；逐文件算完 key 列表并按相对路径排序拼接，最后 sha256。
// ---------------------------------------------------------------------------

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/** 记录流文件扩展名（brief：递归 `*.esch2|*.epcb2|*.epan2|*.ecfg`）。 */
const RECORD_EXTENSIONS = ['.esch2', '.epcb2', '.epan2', '.ecfg'];

/**
 * `snapshot()` 默认的几何图元类型集合。
 * 与 Task 6 `verify` 的 `geomHash(afterDir, ['LINE','ARC','VIA','COMPONENT'])` 对齐，
 * 否则 `beforeSnapshot.geom` 与改后的 geom 不可比。
 */
const SNAPSHOT_GEOM_TYPES = ['LINE', 'ARC', 'VIA', 'COMPONENT'];

/**
 * 解析一条记录行：`{"type":..,"ticket":..,"id":..}||{..}|`
 * 缺行尾 `|`、外壳/载荷不是合法 JSON、外壳缺 `type` 时返回 `null`。
 * 载荷为空（`|||`，真实盘上表示空值/已删除）时 `payload` 为 `null`，记录仍返回。
 * @param {string} line
 * @returns {{type: string, ticket: any, id: any, payload: any} | null}
 */
function parseRecord(line) {
  if (typeof line !== 'string') return null;
  const text = line.endsWith('\r') ? line.slice(0, -1) : line; // 宽容 CRLF，但规范要求 LF
  if (!text.endsWith('|')) return null;
  const body = text.slice(0, -1);
  const sep = body.indexOf('||'); // 外壳在前，取第一个分界
  if (sep < 0) return null;

  let shell;
  try {
    shell = JSON.parse(body.slice(0, sep));
  } catch {
    return null;
  }
  if (!shell || typeof shell !== 'object' || Array.isArray(shell) || typeof shell.type !== 'string') {
    return null;
  }

  const rawPayload = body.slice(sep + 2);
  let payload = null;
  if (rawPayload !== '') {
    try {
      payload = JSON.parse(rawPayload);
    } catch {
      return null;
    }
  }
  return { type: shell.type, ticket: shell.ticket ?? null, id: shell.id ?? null, payload };
}

/** 递归按字典序排键的稳定 JSON 序列化（数组保序）。 */
function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value === undefined ? null : value);
}

/** 剔除 payload 顶层的 `version`（易变字段不参与语义哈希）。 */
function stripVersion(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  if (!Object.prototype.hasOwnProperty.call(payload, 'version')) return payload;
  const rest = { ...payload };
  delete rest.version;
  return rest;
}

/**
 * 一条记录的语义排序键；不参与哈希的记录返回 `null`。
 * @param {{type: string, id: any, payload: any}} record
 * @param {string[] | null} types 为 null 表示不限类型
 */
function semanticKey(record, types) {
  if (record.type === 'DOCHEAD') return null;
  if (types && !types.includes(record.type)) return null;
  const id = record.id === null || record.id === undefined ? '' : String(record.id);
  return [record.type, id, canonicalJson(stripVersion(record.payload))].join('\u0000');
}

/** 一段记录流文本 → 排序后的语义排序键列表。 */
function semanticKeys(text, types) {
  const chunks = String(text ?? '').split('\n');
  // 末尾可能只剩空行 / 尾随 LF（写回记录流时很容易留下）：重试点取**最后一个非空段**，
  // 否则 `raw` 与 `raw + "\n"` 会对同一份内容算出两个哈希。
  let lastIndex = chunks.length - 1;
  while (lastIndex >= 0 && chunks[lastIndex].trim() === '') lastIndex -= 1;
  const keys = [];
  for (let index = 0; index < chunks.length; index += 1) {
    const line = chunks[index];
    let record = parseRecord(line);
    if (!record && index === lastIndex) {
      // 真实 .esch2 的末条记录可能既没有行尾 `|` 也没有 LF（顶部注释 A 段）。
      // 只对最后一段补一次 `|` 重试；真截断的记录补完仍非合法 JSON，照旧丢弃。
      const withoutCr = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (withoutCr !== '' && !withoutCr.endsWith('|')) record = parseRecord(withoutCr + '|');
    }
    if (!record) continue;
    const key = semanticKey(record, types);
    if (key !== null) keys.push(key);
  }
  return keys.sort();
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * 递归收集工程目录下的记录流文件，按正斜杠相对路径排序。
 * @returns {Array<{path: string, text: string}>}
 */
function readRecordFiles(dir) {
  const root = path.resolve(dir);
  const found = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && RECORD_EXTENSIONS.includes(path.extname(entry.name).toLowerCase())) {
        found.push(full);
      }
    }
  };
  walk(root);
  return found
    .map((full) => ({
      path: path.relative(root, full).split(path.sep).join('/'),
      text: fs.readFileSync(full, 'utf8'),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * 一组记录的哈希：每个文件一段（相对路径 + 排序后的语义键），文件按路径排序后拼接。
 * @param {Array<{path: string, text: string}>} files
 * @param {string[] | null} types
 */
function hashFiles(files, types) {
  const blocks = files.map((file) => file.path + '\n' + semanticKeys(file.text, types).join('\n'));
  return sha256(blocks.join('\n'));
}

/**
 * 单份记录流文本的语义哈希（sha256 hex）。
 * 与 `semanticHash(dir)` 的区别：只算这一个文件，且不掺入相对路径。
 * @param {string} text
 * @returns {string}
 */
function semanticHashOfFile(text) {
  return sha256(semanticKeys(text, null).join('\n'));
}

/**
 * 整个工程目录的语义哈希：递归 `.esch2/.epcb2/.epan2/.ecfg`，按相对路径排序拼接。
 * @param {string} dir
 * @returns {string}
 */
function semanticHash(dir) {
  return hashFiles(readRecordFiles(dir), null);
}

/**
 * 只覆盖指定记录类型的几何哈希。
 * @param {string} dir
 * @param {string[]} types 例如 `['LINE','ARC','VIA','COMPONENT']`
 * @returns {string}
 */
function geomHash(dir, types) {
  if (!Array.isArray(types)) throw new TypeError('geomHash: types 必须是字符串数组');
  return hashFiles(readRecordFiles(dir), types);
}

/**
 * 工程快照：每个记录文件的原始 sha256 + 语义哈希 + 几何哈希（默认类型见 SNAPSHOT_GEOM_TYPES）。
 * 同步 IO + `async` 签名：接口要求返回 Promise，调用方一律 `await snapshot(...)`。
 * @param {string} dir 工程根目录
 * @param {string} [outFile] 可选，把快照 JSON 落盘（父目录不存在时自动创建）
 * @returns {Promise<{files: Array<{path: string, sha256: string}>, semantic: string, geom: string}>}
 */
async function snapshot(dir, outFile) {
  const files = readRecordFiles(dir);
  const result = {
    files: files.map((file) => ({ path: file.path, sha256: sha256(file.text) })),
    semantic: hashFiles(files, null),
    geom: hashFiles(files, SNAPSHOT_GEOM_TYPES),
  };
  if (outFile) {
    fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(result, null, 2) + '\n', 'utf8');
  }
  return result;
}

module.exports = {
  parseRecord,
  semanticHashOfFile,
  semanticHash,
  geomHash,
  snapshot,
  SNAPSHOT_GEOM_TYPES,
};
