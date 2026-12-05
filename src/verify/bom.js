'use strict';

// ---------------------------------------------------------------------------
// Task 6 / L5：BOM 解析与差分（零依赖）
//
// 【本机实测的 BOM 形状（lceda-pro 4.1.126，`getBomFile('x','csv')`）】
//   - 字节是 **UTF-16LE + `FF FE` BOM**，`File.text()` 按 UTF-8 解会整篇乱码；
//     本文只从字节层解码（`toString('utf16le')` 并去掉 `\uFEFF`）。
//   - 文件虽是 `csv` 扩展名，字段分隔符实测是 **TAB**：
//     `No.\tQuantity\tComment\tDesignator\tFootprint\tValue\tManufacturer Part\t...`。
//     所以分隔符不能写死逗号：按表头自动判别 TAB / 逗号（引号字段按 CSV 规则处理）。
//   - 默认模板没有 DNP 列；是否贴装由「Add into BOM」等属性表达。本文额外把
//     `Add into BOM` 明确为 `no` / `否` 的行也判定为 DNP（见 `isDnpRow`）。
//
// 【型号口径】
//   优先级：Manufacturer Part → 型号 / 器件型号 → Value → Comment → Device / Name。
//   实测工程（Comment=MCU8_SO8、Value 为空）落到 Comment；电阻类若填了 Value
//   （如 10K）则落到 Value，符合「型号 → 数量」归一的需求。
//
// 【DNP 口径（控制者硬约束 3）】
//   `DNP` / `不贴` / `Do Not Populate` 任一命中（不区分大小写）即为 DNP；
//   两表都先剔除 dnp 行再比，剔除条数单列在 `diffBom().dnpExcluded`，绝不静默丢弃。
// ---------------------------------------------------------------------------

/** DNP 关键字：任一命中即视为不贴装。 */
const DNP_PATTERN = /\bdnp\b|不贴|do\s+not\s+populate/i;

/** 型号列优先级（表头 → 小写比较；中文表头原样比较）。 */
const MODEL_HEADERS = [
  'manufacturer part',
  'manufacturer part number',
  'mpn',
  '型号',
  '器件型号',
  '规格型号',
  'value',
  '值',
  'comment',
  'value/comment',
  'device',
  'name',
  '器件',
  '名称',
];

/** 数量列优先级。 */
const QUANTITY_HEADERS = ['quantity', 'qty', '数量', '用量', '装配数量', '单板用量'];

/** 位号列（只用来识别“空行”和做可读告警，不参与聚合）。 */
const DESIGNATOR_HEADERS = ['designator', 'reference', 'refdes', '位号', '器件位号'];

/** 「是否加入 BOM」列：值为 no/否 时按 DNP 处理。 */
const ADD_TO_BOM_HEADERS = ['add into bom', '加入bom', '加入 bom', '是否贴片'];

const FALSE_VALUES = ['no', 'false', '0', '否', '不', 'n', 'none'];
const TRUE_VALUES = ['yes', 'true', '1', '是', 'y'];

/**
 * 判断一个 Buffer/字符串-Buffer 是否是 UTF-16LE（`FF FE`）。
 * @param {Buffer} buf
 */
function isUtf16Le(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe;
}

/**
 * BOM 字节 → 文本。显式处理三种情况，绝不把 UTF-16 当 UTF-8 解：
 *  - `FF FE` → `utf16le`（并去 `\uFEFF`）
 *  - `EF BB BF` → `utf8`（去 BOM）
 *  - 其他 → `utf8`
 * @param {Buffer | string} input
 * @returns {{text: string, encoding: 'utf-16le' | 'utf-8', hadBom: boolean}}
 */
function decodeBom(input) {
  if (typeof input === 'string') {
    const hadBom = input.charCodeAt(0) === 0xfeff;
    return { text: hadBom ? input.slice(1) : input, encoding: 'utf-8', hadBom };
  }
  if (!Buffer.isBuffer(input)) {
    throw new TypeError(`BOM 输入必须是 Buffer 或字符串，实际收到 ${typeof input}`);
  }
  if (isUtf16Le(input)) {
    return { text: input.toString('utf16le').replace(/^\uFEFF/, ''), encoding: 'utf-16le', hadBom: true };
  }
  const utf8 = input.toString('utf8');
  if (input.length >= 3 && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) {
    return { text: utf8.replace(/^\uFEFF/, ''), encoding: 'utf-8', hadBom: true };
  }
  return { text: utf8.replace(/^\uFEFF/, ''), encoding: 'utf-8', hadBom: false };
}

/** 在表头里按优先级找列号；找不到返回 -1。 */
function findColumn(headers, candidates) {
  for (const candidate of candidates) {
    const index = headers.findIndex((header) => header === candidate || header === candidate.replace(/\s+/g, ''));
    if (index >= 0) return index;
  }
  return -1;
}

/**
 * 按优先级列出所有型号候选列号。
 * 不能只取一个固定列：实测 BOM 的 `Manufacturer Part` 往往整列为空，
 * 若固定取它，所有行都会被当成“型号为空”而丢弃。
 */
function findColumns(headers, candidates) {
  const indexes = [];
  for (const candidate of candidates) {
    const index = headers.findIndex((header) => header === candidate || header === candidate.replace(/\s+/g, ''));
    if (index >= 0 && !indexes.includes(index)) indexes.push(index);
  }
  return indexes;
}

/**
 * 按分隔符切一行，支持 CSV 双引号字段（`"a,b"`）与 `""` 转义。
 * TAB 分隔时同样走这段逻辑（真实 BOM 的字段极少带引号，但带也能正确处理）。
 * @param {string} line
 * @param {string} delimiter
 * @returns {string[]}
 */
function splitLine(line, delimiter) {
  const cells = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
      continue;
    }
    if (ch === delimiter) {
      cells.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current);
  return cells.map((cell) => cell.trim());
}

/** 表头规范化：去 BOM / 去引号 / 去首尾空白 / 小写；中文保留。 */
function normalizeHeader(cell) {
  return String(cell == null ? '' : cell)
    .replace(/^\uFEFF/, '')
    .replace(/^"|"$/g, '')
    .trim()
    .toLowerCase();
}

/** 数值化数量：非法或非正数一律回退 1（BOM 里数量为空很常见）。 */
function normalizeQuantity(value) {
  const parsed = Number.parseInt(String(value == null ? '' : value).replace(/[,，\s]/g, ''), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 1;
  return parsed;
}

/**
 * 一行是否是 DNP。命中顺序：
 *  1. 任意单元格出现 `DNP` / `不贴` / `Do Not Populate`；
 *  2. 「Add into BOM」列值为 no/否/0；
 *  3. DNP 专用列值为真（yes/true/1/是）——兼容 `DNP` 列里写 `yes` 表示不贴的模板。
 * @param {string[]} cells
 * @param {{dnp: number, addToBom: number}} columns
 */
function isDnpRow(cells, columns) {
  if (cells.some((cell) => DNP_PATTERN.test(cell))) return true;

  if (columns.addToBom >= 0) {
    const value = String(cells[columns.addToBom] || '').trim().toLowerCase();
    if (FALSE_VALUES.includes(value)) return true;
    if (TRUE_VALUES.includes(value)) return false;
  }

  if (columns.dnp >= 0) {
    const value = String(cells[columns.dnp] || '').trim().toLowerCase();
    if (TRUE_VALUES.includes(value)) return true;
    if (FALSE_VALUES.includes(value)) return false;
  }
  return false;
}

/**
 * 解析 BOM 字节/文本 → 按「型号 + DNP 标记」聚合后的行。
 * @param {Buffer | string} input UTF-16LE（带 BOM）或 UTF-8（可带 BOM）
 * @returns {Array<{model: string, quantity: number, dnp: boolean}>}
 */
function parseBom(input) {
  const { text } = decodeBom(input);
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length < 2) return [];

  const delimiter = lines[0].includes('\t') ? '\t' : ',';
  const headers = splitLine(lines[0], delimiter).map(normalizeHeader);

  const modelColumns = findColumns(headers, MODEL_HEADERS);
  if (modelColumns.length === 0) {
    throw new Error(
      `BOM_HEADER_UNSUPPORTED: 表头里找不到型号列（支持的列名：${MODEL_HEADERS.join(' / ')}）；` +
        `实际表头：${headers.join(' | ')}`,
    );
  }
  const quantityColumn = findColumn(headers, QUANTITY_HEADERS);
  const columns = {
    dnp: headers.findIndex((header) => /^(dnp|dni|不贴|不装配|do not populate|not fitted)$/.test(header)),
    addToBom: findColumn(headers, ADD_TO_BOM_HEADERS),
  };

  const aggregated = new Map();
  for (const line of lines.slice(1)) {
    const cells = splitLine(line, delimiter);
    // 型号按列优先级逐行回退：Manufacturer Part 为空时落到 Value / Comment。
    let model = '';
    for (const index of modelColumns) {
      const value = String(cells[index] == null ? '' : cells[index]).trim();
      if (value) {
        model = value;
        break;
      }
    }
    if (!model) continue; // 空行 / 尾注行不进差分

    const quantity = normalizeQuantity(quantityColumn >= 0 ? cells[quantityColumn] : 1);
    const dnp = isDnpRow(cells, columns);
    const key = `${dnp ? '1' : '0'}\u0000${model}`;
    const existing = aggregated.get(key);
    if (existing) {
      existing.quantity += quantity;
    } else {
      aggregated.set(key, { model, quantity, dnp });
    }
  }

  return Array.from(aggregated.values()).sort((a, b) => {
    if (a.model !== b.model) return a.model < b.model ? -1 : 1;
    return a.dnp === b.dnp ? 0 : a.dnp ? 1 : -1;
  });
}

/** 只取非 DNP 行，按型号建表（同型号不可能重复，parseBom 已聚合）。 */
function toModelMap(rows) {
  const map = new Map();
  for (const row of rows) {
    if (row.dnp) continue;
    map.set(row.model, row.quantity);
  }
  return map;
}

/**
 * BOM 差分：按型号比对数量，DNP 行在两侧都剔除后再比。
 *
 * `dnpExcluded` 单列被剔除的条数与型号，供报告如实写出，绝不静默吞掉。
 * 注意：一个型号若在改前不贴（DNP）而改后贴装，会以「added」出现；
 * 反之改后变 DNP 则以「removed」出现——这与装配语义一致，报告里同时给出 DNP 剔除清单。
 * @param {Array<{model: string, quantity: number, dnp: boolean}>} before
 * @param {Array<{model: string, quantity: number, dnp: boolean}>} after
 * @returns {{added: Array<object>, removed: Array<object>, changed: Array<object>, unchanged: number,
 *   dnpExcluded: {beforeCount: number, afterCount: number, beforeModels: string[], afterModels: string[]}}}
 */
function diffBom(before, after) {
  const beforeRows = Array.isArray(before) ? before : [];
  const afterRows = Array.isArray(after) ? after : [];

  const beforeDnp = beforeRows.filter((row) => row && row.dnp);
  const afterDnp = afterRows.filter((row) => row && row.dnp);
  const beforeMap = toModelMap(beforeRows);
  const afterMap = toModelMap(afterRows);

  const added = [];
  const removed = [];
  const changed = [];
  let unchanged = 0;

  for (const [model, quantity] of afterMap) {
    if (!beforeMap.has(model)) {
      added.push({ model, quantity, dnp: false });
      continue;
    }
    const previous = beforeMap.get(model);
    if (previous === quantity) {
      unchanged += 1;
    } else {
      changed.push({ model, before: previous, after: quantity });
    }
  }
  for (const [model, quantity] of beforeMap) {
    if (!afterMap.has(model)) removed.push({ model, quantity, dnp: false });
  }

  const uniqueModels = (rows) => Array.from(new Set(rows.map((row) => row.model))).sort();
  return {
    added: added.sort((a, b) => (a.model < b.model ? -1 : 1)),
    removed: removed.sort((a, b) => (a.model < b.model ? -1 : 1)),
    changed: changed.sort((a, b) => (a.model < b.model ? -1 : 1)),
    unchanged,
    dnpExcluded: {
      beforeCount: beforeDnp.length,
      afterCount: afterDnp.length,
      beforeModels: uniqueModels(beforeDnp),
      afterModels: uniqueModels(afterDnp),
    },
  };
}

module.exports = {
  parseBom,
  diffBom,
  decodeBom,
  isUtf16Le,
  splitLine,
  normalizeHeader,
  DNP_PATTERN,
  MODEL_HEADERS,
  QUANTITY_HEADERS,
};
