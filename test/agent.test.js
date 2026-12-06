'use strict';

// 模型接入（Agent 变更规划）测试。
// 硬约束：本文件所有请求都走注入的 fetchImpl 桩，绝不联网、绝不读取真实 key。
// npm test 在无网环境下必须全绿。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { generatePlan, buildPrompt, PROMPT_VERSION } = require('../src/agent/plan');
const { main: cliMain } = require('../scripts/agent-plan');
const { PRESETS, resolveProvider } = require('../src/agent/providers');
const { validatePlan } = require('../src/plan/planner');

const SENTINEL = 'sk-SECRET-XXXX';
const ROOT = path.resolve(__dirname, '..');

const VALID_PLAN = {
  intent: '把 U1 换成 MCU8B_SO8',
  target: {
    designator: 'U1',
    to: { libraryUuid: 'uuid-mcu8b-so8', name: 'MCU8B_SO8' },
  },
  remap: [],
  expectations: {
    preserveDesignator: true,
    preservePrimitiveId: true,
    preserveCoords: true,
    allowNetChanges: false,
  },
};

const MODEL_SUMMARY = {
  designators: ['U1', 'U2', 'U3'],
  components: [{ designator: 'U1', libraryUuid: 'uuid-mcu8-so8', name: 'MCU8_SO8' }],
};

/** 收集每次调用的 fetch 桩。responders 按调用序号取，超出后用最后一个。 */
function stubFetch(responders) {
  const calls = [];
  const fn = async (url, init) => {
    const index = calls.length;
    calls.push({ url, init, body: JSON.parse(init.body) });
    const responder = responders[Math.min(index, responders.length - 1)];
    return responder({ url, init, index });
  };
  return { fn, calls };
}

function chatRes(content, status = 200) {
  const payload = { choices: [{ message: { role: 'assistant', content } }] };
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

function rawRes(status, body) {
  return {
    ok: false,
    status,
    json: async () => {
      throw new Error('不是 JSON');
    },
    text: async () => body,
  };
}

async function captureError(fn) {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  assert.fail('预期抛错，实际没有抛错');
}

/** CLI 输出收集器，替代 process.stdout / stderr。 */
function textSink() {
  let value = '';
  return {
    write(chunk) {
      value += String(chunk);
      return true;
    },
    get text() {
      return value;
    },
  };
}

// 1. 请求形状
test('请求形状：URL / 鉴权头 / model / temperature / response_format', async () => {
  const stub = stubFetch([() => chatRes(JSON.stringify(VALID_PLAN))]);
  const plan = await generatePlan({
    intent: VALID_PLAN.intent,
    modelSummary: MODEL_SUMMARY,
    provider: 'deepseek',
    apiKey: 'sk-test-shape-0001',
    fetchImpl: stub.fn,
  });

  assert.deepEqual(plan, VALID_PLAN);
  assert.equal(stub.calls.length, 1);

  const { url, init, body } = stub.calls[0];
  assert.ok(url.endsWith('/chat/completions'), `URL 应以 /chat/completions 结尾: ${url}`);
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, 'Bearer sk-test-shape-0001');
  assert.equal(init.headers['Content-Type'], 'application/json');
  assert.equal(body.model, 'deepseek-chat');
  assert.equal(body.temperature, 0);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.equal(body.messages.length, 2);
  assert.equal(body.messages[0].role, 'system');
  assert.equal(body.messages[1].role, 'user');
  assert.match(body.messages[1].content, /U1/);
  assert.match(body.messages[1].content, /MCU8_SO8/);
});

// 2. 解析：纯 JSON 与 ```json 围栏
test('解析：纯 JSON 与 ```json 围栏都能解析', async () => {
  const plain = stubFetch([() => chatRes(JSON.stringify(VALID_PLAN))]);
  const planA = await generatePlan({
    intent: VALID_PLAN.intent,
    modelSummary: MODEL_SUMMARY,
    provider: 'deepseek',
    apiKey: 'sk-test-parse-0002',
    fetchImpl: plain.fn,
  });
  assert.deepEqual(planA, VALID_PLAN);

  const fenced = stubFetch([() => chatRes('```json\n' + JSON.stringify(VALID_PLAN, null, 2) + '\n```')]);
  const planB = await generatePlan({
    intent: VALID_PLAN.intent,
    modelSummary: MODEL_SUMMARY,
    provider: 'deepseek',
    apiKey: 'sk-test-parse-0002',
    fetchImpl: fenced.fn,
  });
  assert.deepEqual(planB, VALID_PLAN);
  assert.equal(fenced.calls.length, 1);
});

// 3. 合法计划通过 validatePlan 并原样返回
test('合法计划通过 validatePlan 并原样返回（不做归一化）', async () => {
  const payload = {
    ...VALID_PLAN,
    intent: '  把 U1 换成 MCU8B_SO8  ',
    remap: [{ fromPinNumber: '1', net: 'NET_A' }],
    extraField: '保留',
  };
  const stub = stubFetch([() => chatRes(JSON.stringify(payload))]);
  const plan = await generatePlan({
    intent: payload.intent,
    modelSummary: MODEL_SUMMARY,
    pinNumbers: ['1', '2', '3'],
    provider: 'deepseek',
    apiKey: 'sk-test-valid-0003',
    fetchImpl: stub.fn,
  });

  assert.deepEqual(plan, payload, '应原样返回模型给出的对象');
  assert.equal(plan.intent, '  把 U1 换成 MCU8B_SO8  ');
  assert.equal(plan.extraField, '保留');
  assert.doesNotThrow(() => validatePlan(plan, { pinNumbers: ['1', '2', '3'] }));
});

// 4. 首次非法 → 重试 → 第二次合法，重试请求含上一次校验错误原文
test('重试：第二次请求的 user 消息包含上一次校验错误原文', async () => {
  const badPlan = {
    ...VALID_PLAN,
    target: { ...VALID_PLAN.target, designator: 'BAD DESIGNATOR' },
  };
  let expectedError = null;
  try {
    validatePlan(badPlan);
  } catch (err) {
    expectedError = err.message;
  }
  assert.ok(expectedError, '测试前置：坏计划必须被 validatePlan 拒绝');

  const stub = stubFetch([
    () => chatRes(JSON.stringify(badPlan)),
    () => chatRes(JSON.stringify(VALID_PLAN)),
  ]);
  const plan = await generatePlan({
    intent: VALID_PLAN.intent,
    modelSummary: MODEL_SUMMARY,
    provider: 'deepseek',
    apiKey: 'sk-test-retry-0004',
    fetchImpl: stub.fn,
  });

  assert.deepEqual(plan, VALID_PLAN);
  assert.equal(stub.calls.length, 2, '应恰好重试一次');
  const firstUser = stub.calls[0].body.messages[1].content;
  const secondUser = stub.calls[1].body.messages[1].content;
  assert.ok(!firstUser.includes('上一次'), '首次请求不应带重试说明');
  assert.ok(
    secondUser.includes(expectedError),
    `第二次请求应包含校验错误原文\n期望片段: ${expectedError}\n实际: ${secondUser}`,
  );
  assert.match(secondUser, /修正|重新输出/);
});

// 5. 两次都非法 → MODEL_VALIDATION_FAILED
test('两次都非法：抛 MODEL_VALIDATION_FAILED，且只请求两次', async () => {
  const badPlan = {
    ...VALID_PLAN,
    target: { ...VALID_PLAN.target, designator: 'BAD DESIGNATOR' },
  };
  const stub = stubFetch([() => chatRes(JSON.stringify(badPlan))]);
  const err = await captureError(() =>
    generatePlan({
      intent: VALID_PLAN.intent,
      modelSummary: MODEL_SUMMARY,
      provider: 'deepseek',
      apiKey: 'sk-test-invalid-0005',
      fetchImpl: stub.fn,
    }),
  );
  assert.equal(err.code, 'MODEL_VALIDATION_FAILED');
  assert.equal(stub.calls.length, 2);
  assert.match(err.message, /target\.designator/);
});

// 6. 非 JSON 输出 → 重试一次 → 仍失败 MODEL_OUTPUT_INVALID
test('两次都不是 JSON：抛 MODEL_OUTPUT_INVALID，且只请求两次', async () => {
  const stub = stubFetch([() => chatRes('这不是 JSON，抱歉。')]);
  const err = await captureError(() =>
    generatePlan({
      intent: VALID_PLAN.intent,
      modelSummary: MODEL_SUMMARY,
      provider: 'deepseek',
      apiKey: 'sk-test-output-0006',
      fetchImpl: stub.fn,
    }),
  );
  assert.equal(err.code, 'MODEL_OUTPUT_INVALID');
  assert.equal(stub.calls.length, 2);
});

// 7. 无 key：发请求前就失败，fetchImpl 一次都不调用
test('无 key：抛 MODEL_CONFIG_MISSING，且 fetchImpl 零调用', async () => {
  const saved = process.env.ECO_MODEL_API_KEY;
  delete process.env.ECO_MODEL_API_KEY;
  try {
    const stub = stubFetch([() => chatRes(JSON.stringify(VALID_PLAN))]);
    const err = await captureError(() =>
      generatePlan({
        intent: VALID_PLAN.intent,
        modelSummary: MODEL_SUMMARY,
        provider: 'deepseek',
        fetchImpl: stub.fn,
      }),
    );
    assert.equal(err.code, 'MODEL_CONFIG_MISSING');
    assert.equal(stub.calls.length, 0, '缺 key 时不得发起任何网络请求');
  } finally {
    if (saved === undefined) delete process.env.ECO_MODEL_API_KEY;
    else process.env.ECO_MODEL_API_KEY = saved;
  }
});

// 8. 未知 provider
test('未知 provider：抛 MODEL_PROVIDER_UNKNOWN', async () => {
  const stub = stubFetch([() => chatRes(JSON.stringify(VALID_PLAN))]);
  const err = await captureError(() =>
    generatePlan({
      intent: VALID_PLAN.intent,
      modelSummary: MODEL_SUMMARY,
      provider: 'no-such-vendor',
      apiKey: 'sk-test-provider-0008',
      fetchImpl: stub.fn,
    }),
  );
  assert.equal(err.code, 'MODEL_PROVIDER_UNKNOWN');
  assert.equal(stub.calls.length, 0);
});

// 9. HTTP 非 2xx
test('HTTP 非 2xx：抛 MODEL_HTTP_ERROR，信息含状态码与响应体片段', async () => {
  const stub = stubFetch([() => rawRes(503, '上游服务不可用 upstream down')]);
  const err = await captureError(() =>
    generatePlan({
      intent: VALID_PLAN.intent,
      modelSummary: MODEL_SUMMARY,
      provider: 'deepseek',
      apiKey: 'sk-test-http-0009',
      fetchImpl: stub.fn,
    }),
  );
  assert.equal(err.code, 'MODEL_HTTP_ERROR');
  assert.match(err.message, /503/);
  assert.match(err.message, /上游服务不可用/);
  assert.equal(stub.calls.length, 1, 'HTTP 错误不做重试');
});

// 10. 密钥不泄漏：让 8 条错误路径带 sk-SECRET-XXXX 哨兵穿透（含 URL 面）
test('密钥不泄漏：8 条错误路径的消息/错误对象均不含哨兵', async () => {
  const cases = [];
  const add = (name, run) => cases.push({ name, run });

  add('HTTP 错误回显请求体中的 key', async () => {
    const stub = stubFetch([() => rawRes(500, `boom Authorization: Bearer ${SENTINEL}`)]);
    return generatePlan({
      intent: VALID_PLAN.intent,
      modelSummary: MODEL_SUMMARY,
      provider: 'deepseek',
      apiKey: SENTINEL,
      fetchImpl: stub.fn,
    });
  });

  add('输出不是 JSON 且内容含 key', async () => {
    const stub = stubFetch([() => chatRes(`not json ${SENTINEL}`)]);
    return generatePlan({
      intent: VALID_PLAN.intent,
      modelSummary: MODEL_SUMMARY,
      provider: 'deepseek',
      apiKey: SENTINEL,
      fetchImpl: stub.fn,
    });
  });

  add('校验失败且计划字段回显 key', async () => {
    const badPlan = {
      ...VALID_PLAN,
      target: { ...VALID_PLAN.target, designator: SENTINEL },
    };
    const stub = stubFetch([() => chatRes(JSON.stringify(badPlan))]);
    return generatePlan({
      intent: VALID_PLAN.intent,
      modelSummary: MODEL_SUMMARY,
      provider: 'deepseek',
      apiKey: SENTINEL,
      fetchImpl: stub.fn,
    });
  });

  add('网络异常消息含 key', async () => {
    const stub = stubFetch([
      () => {
        throw new Error(`connect failed ${SENTINEL}`);
      },
    ]);
    return generatePlan({
      intent: VALID_PLAN.intent,
      modelSummary: MODEL_SUMMARY,
      provider: 'deepseek',
      apiKey: SENTINEL,
      fetchImpl: stub.fn,
    });
  });

  add('超时异常消息含 key', async () => {
    const stub = stubFetch([
      () => {
        throw new DOMException(`timed out ${SENTINEL}`, 'TimeoutError');
      },
    ]);
    return generatePlan({
      intent: VALID_PLAN.intent,
      modelSummary: MODEL_SUMMARY,
      provider: 'deepseek',
      apiKey: SENTINEL,
      timeoutMs: 30,
      fetchImpl: stub.fn,
    });
  });

  add('自定义 baseUrl 含 key 时网络异常消息不含 key', async () => {
    const stub = stubFetch([
      () => {
        throw new Error('connect refused');
      },
    ]);
    return generatePlan({
      intent: VALID_PLAN.intent,
      modelSummary: MODEL_SUMMARY,
      baseUrl: `https://gw.example.invalid/${SENTINEL}/v1`,
      model: 'gateway-model',
      apiKey: SENTINEL,
      fetchImpl: stub.fn,
    });
  });

  add('自定义 baseUrl 含 key 时 HTTP 错误消息不含 key', async () => {
    const stub = stubFetch([() => rawRes(502, 'bad gateway')]);
    return generatePlan({
      intent: VALID_PLAN.intent,
      modelSummary: MODEL_SUMMARY,
      baseUrl: `https://gw.example.invalid/${SENTINEL}/v1`,
      model: 'gateway-model',
      apiKey: SENTINEL,
      fetchImpl: stub.fn,
    });
  });

  add('自定义 baseUrl 含 key 时超时消息不含 key', async () => {
    const stub = stubFetch([
      () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      },
    ]);
    return generatePlan({
      intent: VALID_PLAN.intent,
      modelSummary: MODEL_SUMMARY,
      baseUrl: `https://gw.example.invalid/${SENTINEL}/v1`,
      model: 'gateway-model',
      apiKey: SENTINEL,
      timeoutMs: 30,
      fetchImpl: stub.fn,
    });
  });

  assert.equal(cases.length >= 8, true);

  for (const item of cases) {
    const err = await captureError(item.run);
    const surfaces = [
      String(err && err.message),
      String(err && err.code),
      String(err && err.stack),
      JSON.stringify(err && err.message),
      JSON.stringify(err),
    ].join('\n');
    assert.ok(
      !surfaces.includes(SENTINEL),
      `错误路径「${item.name}」泄漏了密钥哨兵:\n${surfaces}`,
    );
  }

  // 记录文件同样不能落盘 key（模型把 key 回显进 plan 字段也要被脱敏）
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eco-agent-secret-'));
  const recordPath = path.join(dir, 'nested', 'record.json');
  try {
    const echoedPlan = {
      ...VALID_PLAN,
      target: { ...VALID_PLAN.target, to: { libraryUuid: 'uuid-x', name: SENTINEL } },
    };
    const stub = stubFetch([() => chatRes(JSON.stringify(echoedPlan))]);
    const returned = await generatePlan({
      intent: VALID_PLAN.intent,
      modelSummary: MODEL_SUMMARY,
      provider: 'deepseek',
      apiKey: SENTINEL,
      recordPath,
      fetchImpl: stub.fn,
    });
    assert.equal(returned.target.to.name, SENTINEL, '库返回值保持原样，脱敏只发生在录制/CLI 出口');
    const raw = fs.readFileSync(recordPath, 'utf8');
    assert.ok(!raw.includes(SENTINEL), '录制文件不得包含密钥哨兵');

    // 带凭据的网关地址不能落进 record.baseUrl
    const recordUrlPath = path.join(dir, 'nested', 'record-baseurl.json');
    await generatePlan({
      intent: VALID_PLAN.intent,
      modelSummary: MODEL_SUMMARY,
      baseUrl: `https://gw.example.invalid/${SENTINEL}/v1`,
      model: 'gateway-model',
      apiKey: SENTINEL,
      recordPath: recordUrlPath,
      fetchImpl: stubFetch([() => chatRes(JSON.stringify(VALID_PLAN))]).fn,
    });
    const rawUrlRecord = fs.readFileSync(recordUrlPath, 'utf8');
    assert.ok(!rawUrlRecord.includes(SENTINEL), '录制文件 baseUrl 不得包含密钥哨兵');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 11. 录制：写文件、字段齐全、不含 key、父目录自动创建、无 .tmp 残留
test('录制：recordPath 写盘字段齐全且不含 key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eco-agent-record-'));
  const recordPath = path.join(dir, 'a', 'b', 'exchange.json');
  try {
    const stub = stubFetch([() => chatRes(JSON.stringify(VALID_PLAN))]);
    await generatePlan({
      intent: VALID_PLAN.intent,
      modelSummary: MODEL_SUMMARY,
      provider: 'deepseek',
      apiKey: 'sk-test-record-0011',
      recordPath,
      fetchImpl: stub.fn,
    });

    const raw = fs.readFileSync(recordPath, 'utf8');
    const record = JSON.parse(raw);

    assert.equal(record.provider, 'deepseek');
    assert.equal(record.model, 'deepseek-chat');
    assert.equal(record.baseUrl, PRESETS.deepseek.baseUrl);
    assert.equal(record.promptVersion, PROMPT_VERSION);
    assert.equal(record.synthetic, false);
    assert.equal(typeof record.createdAt, 'string');
    assert.ok(record.request && record.request.messages.length === 2);
    assert.equal(record.request.headers, undefined, 'request 不应保存 headers');
    assert.equal(record.response.status, 200);
    assert.equal(record.response.headers, undefined, 'response 不应保存 headers');
    assert.deepEqual(record.plan, VALID_PLAN);
    assert.ok(!raw.includes('sk-test-record-0011'), '录制文件不得包含 key');
    assert.ok(!raw.toLowerCase().includes('authorization'), '录制文件不得包含 Authorization');
    assert.deepEqual(
      fs.readdirSync(path.dirname(recordPath)).filter((name) => name.endsWith('.tmp')),
      [],
      '不应残留 .tmp 半截文件',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 12. 超时：归入 MODEL_HTTP_ERROR 且消息说明是超时
test('超时：抛 MODEL_HTTP_ERROR，信息含「超时」与 timeoutMs，并带 AbortSignal', async () => {
  let seenSignal = null;
  const stub = stubFetch([
    ({ init }) => {
      seenSignal = init.signal;
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    },
  ]);
  const err = await captureError(() =>
    generatePlan({
      intent: VALID_PLAN.intent,
      modelSummary: MODEL_SUMMARY,
      provider: 'deepseek',
      apiKey: 'sk-test-timeout-0012',
      timeoutMs: 25,
      fetchImpl: stub.fn,
    }),
  );
  assert.equal(err.code, 'MODEL_HTTP_ERROR');
  assert.match(err.message, /超时/);
  assert.match(err.message, /25/);
  assert.ok(seenSignal, '请求应携带 AbortSignal');
  assert.equal(typeof seenSignal.aborted, 'boolean');
});

// 13. buildPrompt：意图 / 摘要 / 引脚号 / system 约束
test('buildPrompt：包含意图、工程摘要、引脚号与 JSON 约束', () => {
  const prompt = buildPrompt({
    intent: '把 U1 换成 MCU8B_SO8',
    modelSummary: MODEL_SUMMARY,
    pinNumbers: ['1', '2', '3'],
  });
  assert.equal(typeof prompt.system, 'string');
  assert.equal(typeof prompt.user, 'string');
  assert.match(prompt.system, /JSON/);
  assert.match(prompt.system, /validatePlan|target\.designator|remap/);
  assert.match(prompt.user, /把 U1 换成 MCU8B_SO8/);
  assert.match(prompt.user, /MCU8_SO8/);
  assert.match(prompt.user, /1,2,3/);
  assert.match(prompt.user, /只输出|不要输出/);

  const retryPrompt = buildPrompt({
    intent: '把 U1 换成 MCU8B_SO8',
    modelSummary: MODEL_SUMMARY,
    feedback: 'INVALID_PLAN: target.designator 不合法',
  });
  assert.match(retryPrompt.user, /INVALID_PLAN: target\.designator 不合法/);
});

// 14. providers：预设、覆盖、未知
test('providers：8 家预设齐全，显式 baseUrl/model 覆盖 preset，未知 provider 报错', () => {
  const expected = ['deepseek', 'openai', 'moonshot', 'zhipu', 'dashscope', 'doubao', 'hunyuan', 'qianfan'];
  assert.deepEqual(Object.keys(PRESETS).sort(), expected.slice().sort());

  const byDefault = resolveProvider({ provider: 'deepseek' });
  assert.equal(byDefault.name, 'deepseek');
  assert.equal(byDefault.baseUrl, PRESETS.deepseek.baseUrl);
  assert.equal(byDefault.model, PRESETS.deepseek.defaultModel);

  const overridden = resolveProvider({
    provider: 'deepseek',
    baseUrl: 'https://proxy.example.com/v1/',
    model: 'my-model',
  });
  assert.equal(overridden.baseUrl, 'https://proxy.example.com/v1');
  assert.equal(overridden.model, 'my-model');

  const custom = resolveProvider({ baseUrl: 'https://custom.example.com/v1', model: 'custom-model' });
  assert.equal(custom.name, 'custom');
  assert.equal(custom.baseUrl, 'https://custom.example.com/v1');
  assert.equal(custom.model, 'custom-model');

  assert.throws(() => resolveProvider({ provider: 'nope' }), (err) => err.code === 'MODEL_PROVIDER_UNKNOWN');
});

// 15. CLI --help：不需要 key、不联网、退出码 0
test('scripts/agent-plan.js --help：不依赖 key 直接打印用法', () => {
  const env = { ...process.env, ECO_MODEL_API_KEY: '' };
  delete env.ECO_MODEL_API_KEY;
  const result = spawnSync(process.execPath, ['scripts/agent-plan.js', '--help'], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(result.status, 0, `--help 应以 0 退出，stderr: ${result.stderr}`);
  assert.match(result.stdout, /--intent/);
  assert.match(result.stdout, /--record/);
  assert.match(result.stdout, /用法|Usage/);
  assert.match(result.stdout, /ECO_MODEL_API_KEY/);
});

// 16. CLI 出口脱敏：stdout / --out / stderr / record 四处都不含哨兵
test('CLI：模型与 baseUrl 回显 key 时，stdout/--out/stderr/record 均脱敏', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eco-agent-cli-redact-'));
  const outPath = path.join(dir, 'out', 'plan.json');
  const recordPath = path.join(dir, 'record', 'exchange.json');
  try {
    const echoedPlan = {
      ...VALID_PLAN,
      target: { ...VALID_PLAN.target, to: { libraryUuid: 'uuid-x', name: SENTINEL } },
    };
    const stub = stubFetch([() => chatRes(JSON.stringify(echoedPlan))]);
    const stdout = textSink();
    const stderr = textSink();
    const env = { ...process.env, ECO_MODEL_API_KEY: SENTINEL };

    const code = await cliMain(
      [
        '--intent', VALID_PLAN.intent,
        '--provider', 'deepseek',
        '--base-url', `https://gw.example.invalid/${SENTINEL}/v1`,
        '--model', 'gateway-model',
        '--pin-numbers', '1,2,3',
        '--out', outPath,
        '--record', recordPath,
      ],
      { env, stdout, stderr, fetchImpl: stub.fn },
    );

    assert.equal(code, 0, `CLI 应成功，stderr: ${stderr.text}`);
    assert.match(stderr.text, /provider=deepseek/);
    assert.match(stderr.text, /重试=否/);
    assert.ok(!stdout.text.includes(SENTINEL), 'stdout 泄漏了哨兵');
    assert.ok(!stderr.text.includes(SENTINEL), 'stderr 泄漏了哨兵');

    const printed = JSON.parse(stdout.text);
    assert.equal(printed.target.designator, 'U1');
    assert.equal(printed.target.to.name, '[REDACTED]');

    const outRaw = fs.readFileSync(outPath, 'utf8');
    assert.ok(!outRaw.includes(SENTINEL), '--out 文件泄漏了哨兵');
    assert.equal(JSON.parse(outRaw).target.to.name, '[REDACTED]');
    assert.deepEqual(
      fs.readdirSync(path.dirname(outPath)).filter((name) => name.endsWith('.tmp')),
      [],
      '--out 不应残留 .tmp',
    );

    const recordRaw = fs.readFileSync(recordPath, 'utf8');
    assert.ok(!recordRaw.includes(SENTINEL), 'record 泄漏了哨兵');
    assert.equal(JSON.parse(recordRaw).baseUrl, 'https://gw.example.invalid/[REDACTED]/v1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
