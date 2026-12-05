'use strict';

// ---------------------------------------------------------------------------
// Task 5 / L4：兼容预检（纯逻辑，不碰客户端）
//
// 这里只有两件事，都是"把注定失败或需要下游注意的换件挡在决策层"：
//  1. `assertPinSetCompatible`：换件容差 = 引脚号集合完全相等。
//     必须在任何写调用之前跑 —— 预检的意义就是"不把注定失败的写请求发出去"。
//  2. `checkPinDisplacement`：换件后按 `pinNumber` 配对比较引脚坐标，
//     只报告位移、不自动改线路（修线是下游的事）。
//
// 二者都不读客户端、不读磁盘，因此可以离线回归；真实会话里由 replace.js 调用。
// ---------------------------------------------------------------------------

const MISMATCH_CODE = 'REPLACE_PIN_SET_MISMATCH';
const GEOMETRY_CODE = 'PIN_GEOMETRY_INVALID';

// 引脚号统一按字符串比较：Source 接口给的是字符串，但调用方偶尔会传数字，
// 数字 1 与字符串 '1' 必须是同一个脚，否则会出现"看起来不一致"的假拒绝。
function toPinNumber(value) {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text === '' ? null : text;
}

// 引脚号自然序：纯数字按数值（2 < 10），其余按字符串比较，避免 10 排到 2 前面。
function comparePinNumbers(a, b) {
  const numeric = /^\d+$/;
  if (numeric.test(a) && numeric.test(b)) {
    const na = Number.parseInt(a, 10);
    const nb = Number.parseInt(b, 10);
    if (na !== nb) return na - nb;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

// 入参 → 去重后的引脚号集合。非数组 / 条目缺 pinNumber 直接抛错：
// 预检函数绝不能在"参数坏了"的时候悄悄返回通过。
function pinNumberSet(pins, label) {
  if (!Array.isArray(pins)) {
    const err = new Error(`${MISMATCH_CODE}: ${label}的引脚集合必须是数组，实际收到 ${JSON.stringify(pins)}`);
    err.code = MISMATCH_CODE;
    throw err;
  }
  const set = new Set();
  pins.forEach((pin, index) => {
    const number = pin && typeof pin === 'object' ? toPinNumber(pin.pinNumber) : null;
    if (number === null) {
      const err = new Error(`${MISMATCH_CODE}: ${label}的第 ${index + 1} 个引脚缺少合法 pinNumber（${JSON.stringify(pin)}）`);
      err.code = MISMATCH_CODE;
      throw err;
    }
    set.add(number);
  });
  return set;
}

function mismatchError(message, detail) {
  const err = new Error(`${MISMATCH_CODE}: ${message}`);
  err.code = MISMATCH_CODE;
  Object.assign(err, detail);
  return err;
}

/**
 * 引脚号集合预检：两侧集合完全相等才通过，否则抛 `REPLACE_PIN_SET_MISMATCH`。
 * 空集合对空集合不算兼容（没有依据的"通过"与盲写等价）。
 * @param {Array<{pinNumber: string|number}>} fromPins 当前器件引脚
 * @param {Array<{pinNumber: string|number}>} toPins 目标器件引脚
 */
function assertPinSetCompatible(fromPins, toPins) {
  const fromSet = pinNumberSet(fromPins, '当前器件');
  const toSet = pinNumberSet(toPins, '目标器件');
  const fromOnly = [...fromSet].filter((n) => !toSet.has(n)).sort(comparePinNumbers);
  const toOnly = [...toSet].filter((n) => !fromSet.has(n)).sort(comparePinNumbers);
  const fromList = [...fromSet].sort(comparePinNumbers);
  const toList = [...toSet].sort(comparePinNumbers);

  if (fromSet.size === 0 && toSet.size === 0) {
    throw mismatchError('引脚号集合不一致（当前与目标均为空集合，无法判定兼容）', {
      fromPins: fromList,
      toPins: toList,
      fromOnly,
      toOnly,
    });
  }
  if (fromOnly.length === 0 && toOnly.length === 0) return;

  throw mismatchError(
    `引脚号集合不一致（当前 [${fromList.join('、')}]，目标 [${toList.join('、')}]；` +
      `仅当前 [${fromOnly.join('、')}]，仅目标 [${toOnly.join('、')}]）`,
    { fromPins: fromList, toPins: toList, fromOnly, toOnly },
  );
}

// 引脚几何入参校验：位移检测只做配对比较，但条目本身必须能定位到脚。
function normalizeGeometry(pins, label) {
  if (!Array.isArray(pins)) {
    const err = new Error(`${GEOMETRY_CODE}: ${label}的引脚几何必须是数组，实际收到 ${JSON.stringify(pins)}`);
    err.code = GEOMETRY_CODE;
    throw err;
  }
  return pins.map((pin, index) => {
    const number = pin && typeof pin === 'object' ? toPinNumber(pin.pinNumber) : null;
    if (number === null) {
      const err = new Error(`${GEOMETRY_CODE}: ${label}的第 ${index + 1} 个引脚缺少合法 pinNumber（${JSON.stringify(pin)}）`);
      err.code = GEOMETRY_CODE;
      throw err;
    }
    return { pinNumber: number, x: pin.x, y: pin.y };
  });
}

/**
 * 引脚位移检测：按 `pinNumber` 配对比较 x/y，任一不等即 moved。
 * 只有一侧存在的脚也计入 movedPins —— 脚消失/新增同样会让既有走线对不上，
 * 静默放过等于漏报。只报告，不修线路。
 * @param {Array<{pinNumber: string, x: number, y: number}>} before
 * @param {Array<{pinNumber: string, x: number, y: number}>} after
 * @returns {{moved: boolean, movedPins: string[]}}
 */
function checkPinDisplacement(before, after) {
  const beforePins = normalizeGeometry(before, '替换前');
  const afterPins = normalizeGeometry(after, '替换后');
  const beforeMap = new Map(beforePins.map((p) => [p.pinNumber, p]));
  const afterMap = new Map(afterPins.map((p) => [p.pinNumber, p]));

  const moved = new Set();
  for (const [pinNumber, pin] of beforeMap) {
    const next = afterMap.get(pinNumber);
    if (!next || next.x !== pin.x || next.y !== pin.y) moved.add(pinNumber);
  }
  for (const pinNumber of afterMap.keys()) {
    if (!beforeMap.has(pinNumber)) moved.add(pinNumber);
  }

  const movedPins = [...moved].sort(comparePinNumbers);
  return { moved: movedPins.length > 0, movedPins };
}

module.exports = {
  assertPinSetCompatible,
  checkPinDisplacement,
  comparePinNumbers,
  MISMATCH_CODE,
  GEOMETRY_CODE,
};
