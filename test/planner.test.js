'use strict';

// Task 7 / L2 变更计划与录制回放。
// 本套测试只读文件、只做校验，不启动任何 EDA 客户端，也不接触 src/client、src/execute。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadPlan, validatePlan, PlanError } = require('../src/plan/planner');

const FIXTURE = 'fixtures/plans/tc1-replace.json';
const PIN_NUMBERS_SO8 = ['1', '2', '3', '4', '5', '6', '7', '8'];

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eco-plan-'));
}

function writeTmp(dir, name, content) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

test('读取冻结的 TC1 计划', () => {
  const p = loadPlan(FIXTURE);
  assert.equal(p.target.designator, 'U1');
  assert.equal(p.expectations.preservePrimitiveId, true);
});

test('缺 target 抛 INVALID_PLAN', () => {
  assert.throws(() => validatePlan({ intent: 'x' }), /INVALID_PLAN/);
});

// 说明（与 brief 的一处不兼容）：brief 的用例是单参调用 validatePlan(p)，但定案语义是
// “opts.pinNumbers 缺省时跳过引脚号检查”——单参调用下该检查必然跳过，`99` 不会被发现。
// 这里按定案语义注入引脚集合，断言值（INVALID_PLAN）保持不变；另有一条用例记录跳过行为本身。
test('remap 指向不存在的引脚号抛 INVALID_PLAN', () => {
  const p = loadPlan(FIXTURE);
  p.remap = [{ fromPinNumber: '99', net: 'X' }];
  assert.throws(() => validatePlan(p, { pinNumbers: PIN_NUMBERS_SO8 }), /INVALID_PLAN/);
});

test('同一计划两次加载产生相同指纹', () => {
  const a = loadPlan(FIXTURE);
  const b = loadPlan(FIXTURE);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test('未注入引脚号集合时跳过引脚号检查（记录定案语义）', () => {
  const p = loadPlan(FIXTURE);
  p.remap = [{ fromPinNumber: '99', net: 'X' }];
  assert.doesNotThrow(() => validatePlan(p));
});

test('引脚号错误定位到 remap[i].fromPinNumber 并列出可用引脚', () => {
  const p = loadPlan(FIXTURE);
  p.remap = [
    { fromPinNumber: '1', net: 'VCC' },
    { fromPinNumber: '99', net: 'X' },
  ];
  assert.throws(
    () => validatePlan(p, { pinNumbers: ['1', '2', '3'] }),
    (err) => {
      assert.ok(err instanceof PlanError);
      assert.equal(err.code, 'INVALID_PLAN');
      assert.match(err.message, /^INVALID_PLAN: /);
      assert.match(err.message, /remap\[1\]\.fromPinNumber/);
      assert.match(err.message, /可用: 1,2,3/);
      return true;
    },
  );
});

test('其余字段错误也定位到具体字段', () => {
  const cases = [
    [{ intent: '' }, /intent/],
    [{ intent: 'x', target: { designator: 'u1', to: { libraryUuid: 'p', name: 'N' } } }, /target\.designator/],
    [{ intent: 'x', target: { designator: 'U1' } }, /target\.to/],
    [
      {
        intent: 'x',
        target: { designator: 'U1', to: { libraryUuid: '', name: 'N' } },
      },
      /target\.to\.libraryUuid/,
    ],
    [
      {
        intent: 'x',
        target: { designator: 'U1', to: { libraryUuid: 'p', name: '' } },
      },
      /target\.to\.name/,
    ],
    [
      {
        intent: 'x',
        target: { designator: 'U1', to: { libraryUuid: 'p', name: 'N' } },
        remap: [{ fromPinNumber: '', net: 'X' }],
      },
      /remap\[0\]\.fromPinNumber/,
    ],
    [
      {
        intent: 'x',
        target: { designator: 'U1', to: { libraryUuid: 'p', name: 'N' } },
        remap: [{ fromPinNumber: '1', net: '' }],
      },
      /remap\[0\]\.net/,
    ],
    [
      {
        intent: 'x',
        target: { designator: 'U1', to: { libraryUuid: 'p', name: 'N' } },
        remap: [],
        expectations: {
          preserveDesignator: true,
          preservePrimitiveId: true,
          preserveCoords: 'yes',
          allowNetChanges: true,
        },
      },
      /expectations\.preserveCoords/,
    ],
  ];
  for (const [bad, pattern] of cases) {
    assert.throws(
      () => validatePlan(bad),
      (err) => {
        assert.equal(err.code, 'INVALID_PLAN');
        assert.match(err.message, pattern);
        return true;
      },
      `应报 ${pattern}`,
    );
  }
});

test('三种失败互不混淆：文件不存在 / JSON 非法 / 校验不过', () => {
  const dir = tmpDir();
  try {
    const missing = path.join(dir, 'no-such-plan.json');
    assert.throws(
      () => loadPlan(missing),
      (err) => {
        assert.equal(err.code, 'PLAN_NOT_FOUND');
        assert.match(err.message, /^PLAN_NOT_FOUND: /);
        assert.doesNotMatch(err.message, /INVALID_PLAN/);
        return true;
      },
    );

    const broken = writeTmp(dir, 'broken.json', '{ intent: "x", ');
    assert.throws(
      () => loadPlan(broken),
      (err) => {
        assert.equal(err.code, 'INVALID_PLAN');
        assert.match(err.message, /^INVALID_PLAN: JSON 解析失败/);
        return true;
      },
    );

    const invalid = writeTmp(dir, 'invalid.json', JSON.stringify({ intent: 'x' }));
    assert.throws(
      () => loadPlan(invalid),
      (err) => {
        assert.equal(err.code, 'INVALID_PLAN');
        assert.match(err.message, /^INVALID_PLAN: /);
        assert.doesNotMatch(err.message, /JSON 解析失败/);
        return true;
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('读目录抛 PLAN_READ_FAILED，不冒充 PLAN_NOT_FOUND', () => {
  const dir = tmpDir();
  try {
    assert.throws(
      () => loadPlan(dir),
      (err) => {
        assert.ok(err instanceof PlanError);
        assert.equal(err.code, 'PLAN_READ_FAILED');
        assert.match(err.message, /^PLAN_READ_FAILED: 无法读取计划文件: /);
        // 目录读取在 Node 上是稳定的 EISDIR
        assert.match(err.message, /EISDIR/);
        // 交叉断言：既不能退化成“文件不存在”，也不能被当成计划内容不合法
        assert.notEqual(err.code, 'PLAN_NOT_FOUND');
        assert.doesNotMatch(err.message, /PLAN_NOT_FOUND/);
        assert.doesNotMatch(err.message, /INVALID_PLAN/);
        return true;
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('从文件加载非空 remap：顺序保留、额外字段被丢弃、两次指纹一致', () => {
  const dir = tmpDir();
  try {
    const file = writeTmp(
      dir,
      'with-remap.json',
      JSON.stringify({
        version: 7, // 未声明的根级字段：应被 canonicalize 丢弃
        intent: 'TC1：U1 换型 MCU8B_SO8 并显式重映射 2 个引脚',
        target: { designator: 'U1', to: { name: 'MCU8B_SO8', libraryUuid: 'project' } },
        remap: [
          { fromPinNumber: '3', net: 'GND', note: '未声明字段，应被丢弃' },
          { fromPinNumber: '1', net: 'VCC', note: '未声明字段，应被丢弃' },
        ],
        expectations: {
          allowNetChanges: false,
          preserveCoords: true,
          preservePrimitiveId: true,
          preserveDesignator: true,
        },
      }),
    );

    const p = loadPlan(file);
    // 顺序按文件顺序保留（'3' 在 '1' 前，说明没有排序/重排）
    assert.deepEqual(p.remap, [
      { fromPinNumber: '3', net: 'GND' },
      { fromPinNumber: '1', net: 'VCC' },
    ]);
    assert.deepEqual(
      p.remap.map((entry) => Object.keys(entry)),
      [
        ['fromPinNumber', 'net'],
        ['fromPinNumber', 'net'],
      ],
    );
    assert.equal('version' in p, false);
    // 落盘路径上的 canonicalize 是确定性的
    assert.equal(JSON.stringify(loadPlan(file)), JSON.stringify(p));
    // 归一化后的计划仍可通过带引脚集合的完整校验
    assert.doesNotThrow(() => validatePlan(p, { pinNumbers: ['1', '2', '3'] }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('加载结果键序稳定，与源文件键序无关', () => {
  const dir = tmpDir();
  try {
    // 与 fixture 值相同，但源文件里键序被刻意打乱。
    const scrambled = writeTmp(
      dir,
      'scrambled.json',
      JSON.stringify(
        {
          expectations: {
            allowNetChanges: true,
            preserveCoords: true,
            preservePrimitiveId: true,
            preserveDesignator: true,
          },
          remap: [],
          target: { to: { name: 'MCU8B_SO8', libraryUuid: 'project' }, designator: 'U1' },
          intent: loadPlan(FIXTURE).intent,
        },
        null,
        2,
      ),
    );
    const a = loadPlan(FIXTURE);
    const b = loadPlan(scrambled);
    assert.equal(JSON.stringify(a), JSON.stringify(b));
    assert.deepEqual(Object.keys(a), ['intent', 'target', 'remap', 'expectations']);
    assert.deepEqual(Object.keys(a.target), ['designator', 'to']);
    assert.deepEqual(Object.keys(a.target.to), ['libraryUuid', 'name']);
    assert.deepEqual(Object.keys(a.expectations), [
      'preserveDesignator',
      'preservePrimitiveId',
      'preserveCoords',
      'allowNetChanges',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validatePlan 不修改传入对象，也不像 loadPlan 那样读盘', () => {
  const p = loadPlan(FIXTURE);
  const before = JSON.stringify(p);
  validatePlan(p, { pinNumbers: PIN_NUMBERS_SO8 });
  assert.equal(JSON.stringify(p), before);
  // 只做校验：给个带 remap 的对象也不会触碰文件系统
  const q = {
    intent: 'x',
    target: { designator: 'U1', to: { libraryUuid: 'p', name: 'N' } },
    remap: [{ fromPinNumber: '1', net: 'VCC' }],
    expectations: {
      preserveDesignator: true,
      preservePrimitiveId: true,
      preserveCoords: true,
      allowNetChanges: false,
    },
  };
  assert.doesNotThrow(() => validatePlan(q, { pinNumbers: PIN_NUMBERS_SO8 }));
});
