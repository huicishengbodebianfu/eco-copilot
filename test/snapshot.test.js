// Task 1：语义哈希与快照的行为测试。
// 统一从 ../src/snapshot 导入本任务产出的全部符号（brief Interfaces 段的 5 个接口）。
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const {
  parseRecord,
  semanticHashOfFile,
  semanticHash,
  geomHash,
  snapshot,
} = require('../src/snapshot');

// 用例只用 parseRecord / semanticHashOfFile / geomHash；semanticHash 与 snapshot
// 由 `node scripts/snapshot-cli.js fixtures/mini` 手工验证（证据见 task-1-report.md）。

const MINI = path.join(__dirname, '..', 'fixtures', 'mini');

test('parseRecord 拆分外壳与载荷', () => {
  const r = parseRecord('{"type":"LINE","ticket":3,"id":"a1"}||{"startX":1,"startY":2}|');
  assert.equal(r.type, 'LINE');
  assert.equal(r.id, 'a1');
  assert.deepEqual(r.payload, { startX: 1, startY: 2 });
});

test('parseRecord 对缺尾管道或非 JSON 返回 null', () => {
  assert.equal(parseRecord('{"type":"LINE","ticket":3,"id":"a1"}||{"startX":1}'), null);
  assert.equal(parseRecord('not json||{}|'), null);
});

test('semanticHashOfFile 忽略 ticket 与任意记录的 version', () => {
  // 多条记录必须以 \n 分隔（否则整串会被当成一条无法解析的记录，两边都哈希空串 ⇒ 假绿）。
  // 两条**参与哈希**的记录（LINE / VIA）顺序相反，DOCHEAD 夹在中间：顺序无关、ticket 无关。
  const a = '{"type":"LINE","ticket":1,"id":"a1"}||{"startX":1}|\n' +
            '{"type":"DOCHEAD","ticket":1,"id":"DOCHEAD"}||{"version":1}|\n' +
            '{"type":"VIA","ticket":2,"id":"b2"}||{"x":5}|\n';
  const b = '{"type":"DOCHEAD","ticket":99,"id":"DOCHEAD"}||{"version":7}|\n' +
            '{"type":"VIA","ticket":42,"id":"b2"}||{"x":5}|\n' +
            '{"type":"LINE","ticket":7,"id":"a1"}||{"startX":1}|\n';
  assert.notEqual(semanticHashOfFile(a), semanticHashOfFile('')); // 防假绿：a 必须真的解析出记录
  assert.equal(semanticHashOfFile(a), semanticHashOfFile(b));

  // 非 DOCHEAD 记录上的 version 也必须被剔除：否则删掉 stripVersion 本用例仍会过。
  const v1 = '{"type":"LINE","ticket":1,"id":"a1"}||{"startX":1,"version":1}|';
  const v7 = '{"type":"LINE","ticket":2,"id":"a1"}||{"startX":1,"version":7}|';
  assert.equal(semanticHashOfFile(v1), semanticHashOfFile(v7));

  // 混合 DOCHEAD + 非 DOCHEAD：两侧 ticket / version 全改；DOCHEAD 还改了 updateTime。
  // updateTime 差异是"整条排除 DOCHEAD"这条约束的判别点（只改 version 是测不出来的，
  // 因为 version 本来就会被 stripVersion 去掉）。
  const mixedA = '{"type":"DOCHEAD","ticket":1,"id":"DOCHEAD"}||{"version":1,"updateTime":1}|\n' +
                 '{"type":"LINE","ticket":1,"id":"a1"}||{"startX":1,"version":1}|\n';
  const mixedB = '{"type":"DOCHEAD","ticket":99,"id":"DOCHEAD"}||{"version":7,"updateTime":2}|\n' +
                 '{"type":"LINE","ticket":42,"id":"a1"}||{"startX":1,"version":7}|\n';
  assert.notEqual(semanticHashOfFile(mixedA), semanticHashOfFile(''));
  assert.equal(semanticHashOfFile(mixedA), semanticHashOfFile(mixedB));
});

test('semanticHashOfFile 覆盖缺行尾 | 与 LF 的末条记录', () => {
  // 真实 .esch2 的末条记录就没有 `|`+LF 收尾（见 src/snapshot.js 顶部注释 A 段）。
  const head = '{"type":"LINE","ticket":1,"id":"a1"}||{"startX":1}|\n';
  const withTail = head + '{"type":"VIA","ticket":2,"id":"b2"}||{"x":5}';
  const withoutTail = head;
  assert.notEqual(semanticHashOfFile(withTail), semanticHashOfFile(withoutTail));

  // 写回时容易在末条后面再补一个 LF：那也不能把末条丢掉（否则同一内容有两个哈希）。
  assert.equal(semanticHashOfFile(withTail + '\n'), semanticHashOfFile(withTail));
  assert.equal(semanticHashOfFile(withTail + '\n\n'), semanticHashOfFile(withTail));

  // 真被截断的记录（补上 `|` 也不是合法 JSON）仍然丢弃，不得污染哈希。
  const truncated = head + '{"type":"VIA","ticket":2,"id":"b2"}||{"x":5';
  assert.equal(semanticHashOfFile(truncated), semanticHashOfFile(withoutTail));
});

test('semanticHashOfFile 捕获几何变化', () => {
  const a = '{"type":"LINE","ticket":1,"id":"a1"}||{"startX":1}|';
  const b = '{"type":"LINE","ticket":1,"id":"a1"}||{"startX":2}|';
  assert.notEqual(semanticHashOfFile(a), semanticHashOfFile(b));
});

test('geomHash 只覆盖指定类型', () => {
  const dir = MINI;
  const linesOnly = geomHash(dir, ['LINE']);
  const withVia = geomHash(dir, ['LINE', 'VIA']);
  assert.notEqual(linesOnly, withVia);
});
