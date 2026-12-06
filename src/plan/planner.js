'use strict';

/**
 * L2 变更计划（Plan）的加载与校验。
 *
 * 职责边界：只做文件 I/O 与结构校验，不做任何语义推断、不读写工程、不接触 EDA 客户端。
 * 录制回放依赖这里的行为完全确定：同一份计划文件两次加载得到 `JSON.stringify` 相同的对象，
 * 因此返回对象一律按固定的键序重建，不注入时间戳、随机 id，也不依赖源文件的键序。
 *
 * 错误约定（`PlanError.code` 即消息前缀）：
 * - `PLAN_NOT_FOUND`            计划文件不存在
 * - `PLAN_READ_FAILED`          文件存在但读不了（权限等；仅在需要区分定位时出现）
 * - `INVALID_PLAN: JSON 解析失败 …`  文件存在但不是合法 JSON
 * - `INVALID_PLAN: <字段路径> …`     结构或取值不合法，消息定位到具体字段
 */

const fs = require('node:fs');
const path = require('node:path');

/** 位号：大写字母开头 + 数字，如 U1、R12。 */
const DESIGNATOR_RE = /^[A-Z]+\d+$/;

/** expectations 的四个键，顺序即输出键序。 */
const EXPECTATION_KEYS = [
  'preserveDesignator',
  'preservePrimitiveId',
  'preserveCoords',
  'allowNetChanges',
];

class PlanError extends Error {
  /**
   * @param {string} code 错误码，同时作为消息前缀
   * @param {string} detail 人读的细节（含字段路径 / 文件路径 / 可用取值）
   */
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.name = 'PlanError';
    this.code = code;
  }
}

function fail(detail) {
  throw new PlanError('INVALID_PLAN', detail);
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 把非法取值描述成人读片段，便于报错定位。 */
function describe(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (Array.isArray(value)) return `数组（长度 ${value.length}）`;
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'object') return '对象';
  return `${typeof value} ${String(value)}`;
}

function requireObject(value, fieldPath) {
  if (!isPlainObject(value)) {
    fail(`${fieldPath} 缺失或不是对象（收到: ${describe(value)}）`);
  }
  return value;
}

function requireNonEmptyString(value, fieldPath) {
  if (typeof value !== 'string') {
    fail(`${fieldPath} 必须是字符串（收到: ${describe(value)}）`);
  }
  if (value.length === 0) {
    fail(`${fieldPath} 不能为空字符串`);
  }
  return value;
}

/**
 * 按固定键序重建计划对象。只拷贝已声明的字段，丢弃任何额外字段，
 * 保证同一份计划内容的序列化结果与源文件键序无关。
 */
function canonicalize(plan) {
  return {
    intent: plan.intent,
    target: {
      designator: plan.target.designator,
      to: {
        libraryUuid: plan.target.to.libraryUuid,
        name: plan.target.to.name,
      },
    },
    remap: plan.remap.map((entry) => ({
      fromPinNumber: entry.fromPinNumber,
      net: entry.net,
    })),
    expectations: {
      preserveDesignator: plan.expectations.preserveDesignator,
      preservePrimitiveId: plan.expectations.preservePrimitiveId,
      preserveCoords: plan.expectations.preserveCoords,
      allowNetChanges: plan.expectations.allowNetChanges,
    },
  };
}

/**
 * 归一化引脚号集合：数组元素可为字符串或数字，转成字符串后去重并保留注入顺序。
 * @returns {Map<string, number>} 有序集合
 */
function normalizePinNumbers(pinNumbers) {
  if (!Array.isArray(pinNumbers)) {
    fail(`opts.pinNumbers 必须是字符串数组（收到: ${describe(pinNumbers)}）`);
  }
  const set = new Map();
  for (const entry of pinNumbers) {
    if (typeof entry !== 'string' && typeof entry !== 'number') {
      fail(`opts.pinNumbers 必须是字符串数组（含非法元素: ${describe(entry)}）`);
    }
    const key = String(entry);
    if (!set.has(key)) set.set(key, set.size);
  }
  return set;
}

/**
 * 校验变更计划，不合法即抛 `INVALID_PLAN: <字段路径> …`。
 *
 * @param {object} plan 变更计划
 * @param {{pinNumbers?: Array<string|number>}} [opts]
 *   `pinNumbers` 为该器件的引脚号集合（由调用方从工程/库注入）；
 *   缺省时跳过 remap 的引脚号归属检查，其余校验照常。
 * @returns {void}
 */
function validatePlan(plan, opts) {
  requireObject(plan, '计划');

  requireNonEmptyString(plan.intent, 'intent');

  requireObject(plan.target, 'target');
  const designator = requireNonEmptyString(plan.target.designator, 'target.designator');
  if (!DESIGNATOR_RE.test(designator)) {
    fail(
      `target.designator ${describe(designator)} 不匹配 ${DESIGNATOR_RE}（形如 U1、R12）`,
    );
  }

  requireObject(plan.target.to, 'target.to');
  requireNonEmptyString(plan.target.to.libraryUuid, 'target.to.libraryUuid');
  requireNonEmptyString(plan.target.to.name, 'target.to.name');

  if (!Array.isArray(plan.remap)) {
    fail(`remap 缺失或不是数组（收到: ${describe(plan.remap)}）`);
  }
  plan.remap.forEach((entry, index) => {
    requireObject(entry, `remap[${index}]`);
    requireNonEmptyString(entry.fromPinNumber, `remap[${index}].fromPinNumber`);
    requireNonEmptyString(entry.net, `remap[${index}].net`);
  });

  requireObject(plan.expectations, 'expectations');
  for (const key of EXPECTATION_KEYS) {
    if (typeof plan.expectations[key] !== 'boolean') {
      fail(
        `expectations.${key} 必须是布尔值（收到: ${describe(plan.expectations[key])}）`,
      );
    }
  }

  const pinNumbers = opts && opts.pinNumbers;
  if (pinNumbers !== undefined) {
    const available = normalizePinNumbers(pinNumbers);
    const list = available.size > 0 ? [...available.keys()].join(',') : '无';
    plan.remap.forEach((entry, index) => {
      if (!available.has(entry.fromPinNumber)) {
        fail(
          `remap[${index}].fromPinNumber ${describe(entry.fromPinNumber)} ` +
            `不在该器件的引脚号集合内（可用: ${list}）`,
        );
      }
    });
  }
}

/**
 * 读取并校验一份变更计划文件。
 *
 * @param {string} file 计划文件路径（相对路径按当前工作目录解析）
 * @returns {{intent: string, target: {designator: string, to: {libraryUuid: string, name: string}},
 *   remap: Array<{fromPinNumber: string, net: string}>,
 *   expectations: {preserveDesignator: boolean, preservePrimitiveId: boolean,
 *     preserveCoords: boolean, allowNetChanges: boolean}}}
 */
function loadPlan(file) {
  if (typeof file !== 'string' || file.length === 0) {
    fail(`loadPlan 需要非空的文件路径（收到: ${describe(file)}）`);
  }

  const resolved = path.resolve(file);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      throw new PlanError('PLAN_NOT_FOUND', `计划文件不存在: ${resolved}`);
    }
    const code = err && err.code ? err.code : err && err.message;
    throw new PlanError('PLAN_READ_FAILED', `无法读取计划文件: ${resolved}（${code}）`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const reason = raw.trim().length === 0 ? '文件为空' : err && err.message;
    throw new PlanError('INVALID_PLAN', `JSON 解析失败（${resolved}）: ${reason}`);
  }

  validatePlan(parsed);
  return canonicalize(parsed);
}

module.exports = { loadPlan, validatePlan, PlanError, DESIGNATOR_RE };
