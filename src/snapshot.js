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
//       固定了这条语义，不改它）；只在 `scanKeys`（记录流 → 语义键）里对**最后一个非空行**
//       做一次"补 `|` 重试"（末尾可能还留着尾随 LF / 空行，所以取最后一个非空段而不是
//       最后一个切分段）。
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
//
// 【性能实现（口径与优化前逐字节等价，改动点如下）】
//  1. `snapshot()` 原先对同一批文件**解析两遍**（语义一遍、几何一遍）；现在 `scanKeys()`
//     一次解析同时产出两套排序键，哈希拼接顺序不变（`file.path + '\n' + keys.join('\n')`）。
//  2. `parseRecord` 不再切出整条 `body` 中间串：直接用 `charCodeAt` 判行尾 `|`/`\r`，
//     用带偏移的 `indexOf('||')` 定位分界，只切外壳与载荷两段去 `JSON.parse`。
//  3. 规范化 JSON 由 `Array.map().join()` 递归组装改成**递归 `+=` 拼串**（V8 里长串追加是
//     O(1) 的 ConsString，只在最后比较/哈希时摊平一次），去掉了每个对象/键的中间数组与闭包；
//     标量与键走"确定无需转义"的快路径，一旦发现需要转义的码元就退回 `JSON.stringify`，
//     转义口径与旧实现完全一致。（实测：`map+join` ≈ 3.8 ms，`push+join` ≈ 3.2 ms，
//     `+=` 递归 ≈ 2.0 ms，都是同一批 350 条真实载荷。）
//  4. payload 顶层 `version` 在序列化时直接跳过，不再 `{...payload}` 复制整个对象。
//  5. 文件正文按 Buffer 读一次：`buffer.isUtf8` 能证明"解码后再编码逐字节相同"时，
//     文件摘要直接哈希原始字节（省掉一次 160 KB 级的 UTF-8 重编码）；否则退回旧口径
//     `sha256(text)`，摘要逐字节不变。
//  6. 不引入任何**跨调用**的内容缓存：工程文件随时会被改写，缓存会算出旧哈希。
// ---------------------------------------------------------------------------

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isUtf8 } = require('node:buffer');

/** 记录流文件扩展名（brief：递归 `*.esch2|*.epcb2|*.epan2|*.ecfg`）。 */
const RECORD_EXTENSIONS = ['.esch2', '.epcb2', '.epan2', '.ecfg'];

/**
 * `snapshot()` 默认的几何图元类型集合。
 * 与 Task 6 `verify` 的 `geomHash(afterDir, ['LINE','ARC','VIA','COMPONENT'])` 对齐，
 * 否则 `beforeSnapshot.geom` 与改后的 geom 不可比。
 */
const SNAPSHOT_GEOM_TYPES = ['LINE', 'ARC', 'VIA', 'COMPONENT'];

/**
 * `parseShell` 把载荷在行内的区间写进这两个游标，省掉每条记录一次 `{start, end}` 分配。
 * 只在同步代码里用，`parseShell` 返回后立刻读走，不做任何跨调用保存。
 */
let payloadStart = 0;
let payloadEnd = 0;

/**
 * 只解析外壳（`{"type":..,"ticket":..,"id":..}`），载荷区间留在 `payloadStart/payloadEnd`。
 * 记录流扫描用得上：类型不参与哈希时就没必要 `JSON.parse` 载荷 —— 旧实现会解析载荷并在
 * 非法时丢掉整条记录，但这类记录本来就不产出键，所以**键集不变**（见 `scanKeys`）。
 * @param {string} line
 * @returns {{type: string, ticket: any, id: any} | null}
 */
function parseShell(line) {
  if (typeof line !== 'string') return null;
  // 宽容 CRLF：行尾 `\r` 去掉（规范仍要求 LF）。
  let end = line.length;
  if (end > 0 && line.charCodeAt(end - 1) === 13 /* \r */) end -= 1;
  if (end === 0 || line.charCodeAt(end - 1) !== 124 /* | */) return null;

  // 外壳与载荷的分界是**第一个** `||`（外壳先出现）。旧实现先在 `body = text.slice(0,-1)`
  // 上找，等价于要求这个 `||` 完全落在去掉行尾 `|` 之后的主体里；`sep + 1 >= bodyEnd`
  // 说明命中的那个 `|` 就是行尾终止符，按旧口径判 `null`（不再切 `body` 中间串）。
  const bodyEnd = end - 1;
  const sep = line.indexOf('||');
  if (sep < 0 || sep + 1 >= bodyEnd) return null;

  let shell;
  try {
    shell = JSON.parse(line.slice(0, sep));
  } catch {
    return null;
  }
  if (!shell || typeof shell !== 'object' || Array.isArray(shell) || typeof shell.type !== 'string') {
    return null;
  }
  payloadStart = sep + 2;
  payloadEnd = bodyEnd;
  return shell;
}

/**
 * 解析一条记录行：`{"type":..,"ticket":..,"id":..}||{..}|`
 * 缺行尾 `|`、外壳/载荷不是合法 JSON、外壳缺 `type` 时返回 `null`。
 * 载荷为空（`|||`，真实盘上表示空值/已删除）时 `payload` 为 `null`，记录仍返回。
 * @param {string} line
 * @returns {{type: string, ticket: any, id: any, payload: any} | null}
 */
function parseRecord(line) {
  const shell = parseShell(line);
  if (shell === null) return null;
  let payload = null;
  if (payloadStart < payloadEnd) {
    try {
      payload = JSON.parse(line.slice(payloadStart, payloadEnd));
    } catch {
      return null;
    }
  }
  return { type: shell.type, ticket: shell.ticket ?? null, id: shell.id ?? null, payload };
}

/**
 * 字符串 → JSON 字面量的快路径。
 * 没有需要转义的码元（`"`、`\`、控制字符、孤立代理项）时输出就是 `'"' + value + '"'`，
 * 与 `JSON.stringify(value)` 逐字节相同；一旦发现可疑码元就整串退回 `JSON.stringify`，
 * 保证转义口径永远和旧实现一致（代理对也会退回，只是慢一点，不影响结果）。
 */
function quoteString(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x22 || code === 0x5c || (code >= 0xd800 && code <= 0xdfff)) {
      return JSON.stringify(value);
    }
  }
  return '"' + value + '"';
}

/**
 * 标量 → JSON 文本（与 `JSON.stringify` 逐字节一致）。
 * 取值域来自 `JSON.parse`：`null` / boolean / 有限数字 / string，
 * 其余类型只在异常输入下出现，全部退回 `JSON.stringify` 并保持旧实现的字符串化口径。
 */
function scalarText(value) {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return quoteString(value);
    case 'number':
      // `JSON.parse` 不产出 NaN/Infinity；-0 的 String() 也是 "0"，与 JSON 一致。
      return Number.isFinite(value) ? String(value) : 'null';
    case 'boolean':
      return value ? 'true' : 'false';
    case 'undefined':
      return 'null';
    default:
      return String(JSON.stringify(value));
  }
}

/**
 * 规范 JSON：对象键按**默认 `Array.prototype.sort()`**（UTF-16 码元序）排，数组保序。
 * `skipVersion` 只对 payload 顶层生效（见顶部注释【语义哈希口径】）。
 */
function objectText(value, skipVersion) {
  const keys = Object.keys(value);
  if (keys.length > 1) keys.sort();
  let text = '{';
  let first = true;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (skipVersion && key === 'version') continue;
    if (first) first = false;
    else text += ',';
    text += quoteString(key);
    text += ':';
    text += canonicalText(value[key]);
  }
  return text + '}';
}

/**
 * 递归生成规范 JSON 文本（数组保序、对象键排序；标量见 `scalarText`）。
 * 用 `+=` 拼串：V8 里长串追加是 O(1) 的 ConsString，只在最后被比较/哈希时才摊平一次；
 * 比"push 进数组再 join"少一次整串拷贝与逐元素开销（实测快约 1.6 倍）。
 */
function canonicalText(value) {
  if (value !== null && typeof value === 'object') {
    if (Array.isArray(value)) {
      let text = '[';
      for (let i = 0; i < value.length; i += 1) {
        if (i > 0) text += ',';
        text += canonicalText(value[i]);
      }
      return text + ']';
    }
    return objectText(value, false);
  }
  return scalarText(value);
}

/**
 * 一条记录的语义排序键：`type` \0 `规范化 id` \0 `规范化 payload`。
 * payload 顶层 `version` 在序列化时跳过（等价于旧实现的 `stripVersion` + `{...}` 复制，
 * 但不再真的复制对象）。
 */
function buildSemanticKey(type, id, payload) {
  const body = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? objectText(payload, true)
    : canonicalText(payload);
  return type + '\u0000' + id + '\u0000' + body;
}

/**
 * 一段记录流文本 → 排序后的语义键列表。
 * @param {string} text
 * @param {Set<string> | null} primaryTypes 为 `null` 表示不限类型（`DOCHEAD` 恒定排除）
 * @param {Set<string> | null} extraTypes 非空时同时产出第二套键（只用于 `snapshot()`：
 *        一次解析同时算语义与几何，避免同一批文件解析两遍；此时 `primaryTypes` 必须是 `null`）
 * @returns {{primary: string[], extra: string[] | null}}
 */
function scanKeys(text, primaryTypes, extraTypes) {
  const chunks = String(text ?? '').split('\n');
  // 末尾可能只剩空行 / 尾随 LF（写回记录流时很容易留下）：重试点取**最后一个非空段**，
  // 否则 `raw` 与 `raw + "\n"` 会对同一份内容算出两个哈希。
  let lastIndex = chunks.length - 1;
  while (lastIndex >= 0 && chunks[lastIndex].trim() === '') lastIndex -= 1;

  const primary = [];
  const extra = extraTypes === null ? null : [];
  for (let index = 0; index < chunks.length; index += 1) {
    const line = chunks[index];
    // 只先解析外壳：类型被过滤掉时连载荷的 `JSON.parse` 都省掉（键集不变，见 parseShell 注释）。
    let shell = parseShell(line);
    let parsedWithoutPayload = shell !== null;
    let payload = null;
    if (shell === null) {
      if (index !== lastIndex) continue;
      // 真实 .esch2 的末条记录可能既没有行尾 `|` 也没有 LF（顶部注释 A 段）。
      // 只对最后一段补一次 `|` 重试；真截断的记录补完仍非合法 JSON，照旧丢弃。
      const withoutCr = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (withoutCr === '' || withoutCr.endsWith('|')) continue;
      // 这条已经包含载荷解析结果，所以下面不再重复解析（且每个流最多走一次）。
      const record = parseRecord(withoutCr + '|');
      if (record === null) continue;
      shell = record;
      payload = record.payload;
      parsedWithoutPayload = false;
    }
    const type = shell.type;
    if (type === 'DOCHEAD') continue; // 整条排除（顶部注释【语义哈希口径】）
    const wantPrimary = primaryTypes === null || primaryTypes.has(type);
    const wantExtra = extra !== null && extraTypes.has(type);
    if (!wantPrimary && !wantExtra) continue;
    if (parsedWithoutPayload && payloadStart < payloadEnd) {
      try {
        payload = JSON.parse(line.slice(payloadStart, payloadEnd));
      } catch {
        continue; // 载荷非法 ⇒ 整条丢弃（与 parseRecord 一致）
      }
    }
    const rawId = shell.id;
    const key = buildSemanticKey(
      type,
      rawId === null || rawId === undefined ? '' : String(rawId),
      payload,
    );
    if (wantPrimary) primary.push(key);
    if (wantExtra) extra.push(key);
  }
  primary.sort();
  if (extra !== null) extra.sort();
  return { primary, extra };
}

/** 一段记录流文本 → 排序后的语义排序键列表。 */
function semanticKeys(text, types) {
  return scanKeys(text, types, null).primary;
}

/** sha256（hex）——字符串按 UTF-8 编码后再哈希。 */
function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** sha256（hex）——直接哈希原始字节。 */
function sha256Bytes(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/**
 * 记录文件正文的 sha256。
 * 旧口径是 `sha256(text)`：UTF-8 解码成字符串、再编码回 UTF-8 后哈希。对合法 UTF-8 文本
 * 这两步互为逆运算，所以直接哈希原始字节得到同一摘要（省掉一次 160 KB 级重编码）。
 * `isUtf8` 为假（含被替换的非法字节）时退回旧口径，摘要逐字节不变。
 */
function sha256OfFile(file) {
  if (isUtf8(file.bytes)) return sha256Bytes(file.bytes);
  return sha256(file.text);
}

/**
 * 递归收集工程目录下的记录流文件，按正斜杠相对路径排序。
 * 每个文件只读一次盘：`bytes` 给文件摘要的快路径，`text` 给记录解析。
 * @returns {Array<{path: string, text: string, bytes: Buffer}>}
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

  const files = [];
  for (let i = 0; i < found.length; i += 1) {
    const full = found[i];
    const bytes = fs.readFileSync(full);
    files.push({
      path: path.relative(root, full).split(path.sep).join('/'),
      text: bytes.toString('utf8'),
      bytes,
    });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

/**
 * 一组记录的哈希：每个文件一段（相对路径 + 排序后的语义键），文件按路径排序后拼接。
 * @param {Array<{path: string, text: string}>} files
 * @param {string[] | null} types
 */
function hashFiles(files, types) {
  const typeSet = types === null ? null : new Set(types);
  const blocks = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    blocks.push(file.path + '\n' + semanticKeys(file.text, typeSet).join('\n'));
  }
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
  const geomTypes = new Set(SNAPSHOT_GEOM_TYPES);
  const entries = [];
  const semanticBlocks = [];
  const geomBlocks = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    // 一次解析同时产出两套键：语义（全类型）/ 几何（SNAPSHOT_GEOM_TYPES）。
    const keys = scanKeys(file.text, null, geomTypes);
    entries.push({ path: file.path, sha256: sha256OfFile(file) });
    semanticBlocks.push(file.path + '\n' + keys.primary.join('\n'));
    geomBlocks.push(file.path + '\n' + keys.extra.join('\n'));
  }

  const result = {
    files: entries,
    semantic: sha256(semanticBlocks.join('\n')),
    geom: sha256(geomBlocks.join('\n')),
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
