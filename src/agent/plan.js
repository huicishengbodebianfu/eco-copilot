'use strict';

// 一次性模型接入：把一句变更意图 + 工程模型摘要，变成通过 validatePlan 的变更计划。
// 设计边界：一次请求一个计划；解析失败或校验失败把原因回喂模型重试一次；不做多轮编排。
// 安全边界：key 只从调用参数或 ECO_MODEL_API_KEY 读取，不写盘、不进日志、不进错误信息。

const fs = require('node:fs');
const path = require('node:path');

const { AgentError, resolveProvider } = require('./providers');
const { validatePlan } = require('../plan/planner');

const PROMPT_VERSION = 'eco-agent-plan/v1';
const DEFAULT_TIMEOUT_MS = 60000;
const MAX_HTTP_SNIPPET = 500;
const REDACTED = '[REDACTED]';

const SYSTEM_PROMPT = [
  '你是「改板参谋」的变更计划生成器。你的唯一输出是一个 JSON 对象，不要 Markdown 代码围栏、不要解释文字。',
  '',
  '计划结构（字段名与层级必须完全一致）：',
  '{',
  '  "intent": "变更意图原文",',
  '  "target": {',
  '    "designator": "被替换器件的位号，形如 U1、R12",',
  '    "to": { "libraryUuid": "目标器件在库中的 UUID", "name": "目标器件名" }',
  '  },',
  '  "remap": [',
  '    { "fromPinNumber": "原器件引脚号（字符串）", "net": "该引脚要接到的网络名" }',
  '  ],',
  '  "expectations": {',
  '    "preserveDesignator": true,',
  '    "preservePrimitiveId": true,',
  '    "preserveCoords": true,',
  '    "allowNetChanges": false',
  '  }',
  '}',
  '',
  '硬性约束：',
  '1. 只输出一个 JSON 对象，前后不要任何其他字符。',
  '2. target.designator 必须是形如 U1、R12 的位号，不能带空格或标点。',
  '3. remap 中每个 fromPinNumber 必须属于给定的引脚号集合；没有重映射就输出 []。',
  '4. expectations 四个字段都必须是布尔值，缺一不可。',
  '5. 不要编造工程模型摘要里不存在的 libraryUuid 或网络名。',
].join('\n');

/**
 * 生成提示词。重试时由调用方把上一次的错误原文放进 feedback，模型才有修正依据。
 *
 * @param {{intent: string, modelSummary?: object|string, pinNumbers?: Array<string|number>,
 *   feedback?: string|null}} opts
 * @returns {{system: string, user: string}}
 */
function buildPrompt(opts) {
  const options = opts || {};
  const intent = String(options.intent || '').trim();
  if (!intent) {
    throw new AgentError('MODEL_CONFIG_MISSING', '缺少变更意图 intent。');
  }

  let summaryText;
  if (typeof options.modelSummary === 'string' && options.modelSummary.trim()) {
    summaryText = options.modelSummary.trim();
  } else if (options.modelSummary && typeof options.modelSummary === 'object') {
    summaryText = JSON.stringify(options.modelSummary, null, 2);
  } else {
    summaryText = '（未提供工程模型摘要）';
  }

  let pinText = '（未提供引脚号集合，跳过引脚号归属校验）';
  if (Array.isArray(options.pinNumbers)) {
    const pins = options.pinNumbers
      .filter((pin) => typeof pin === 'string' || typeof pin === 'number')
      .map((pin) => String(pin).trim())
      .filter((pin) => pin.length > 0);
    if (pins.length > 0) pinText = pins.join(',');
  }

  const lines = [
    '变更意图：',
    intent,
    '',
    '工程模型摘要（JSON）：',
    summaryText,
    '',
    '可用引脚号集合：',
    pinText,
    '',
  ];

  if (options.feedback) {
    lines.push(
      '上一次的输出未通过校验。错误原文如下：',
      String(options.feedback),
      '',
      '请针对上述错误修正后，重新输出完整、合法的 JSON 对象。',
    );
  } else {
    lines.push('只输出 JSON 对象本身。');
  }

  return { system: SYSTEM_PROMPT, user: lines.join('\n') };
}

function redactText(value, secret) {
  if (!secret) return String(value);
  return String(value).split(secret).join(REDACTED);
}

function redactDeep(value, secret) {
  if (!secret) return value;
  if (typeof value === 'string') return redactText(value, secret);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, secret));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      out[redactText(key, secret)] = redactDeep(entry, secret);
    }
    return out;
  }
  return value;
}

function clipSnippet(text) {
  const raw = String(text || '');
  return raw.length > MAX_HTTP_SNIPPET ? `${raw.slice(0, MAX_HTTP_SNIPPET)}…` : raw;
}

function stripCodeFence(text) {
  const raw = String(text).trim();
  const fenced = /^```[A-Za-z0-9_-]*\s*\n?([\s\S]*?)\n?\s*```$/.exec(raw);
  return fenced ? fenced[1].trim() : raw;
}

function extractContent(payload) {
  const message = payload && payload.choices && payload.choices[0] && payload.choices[0].message;
  if (!message) return null;
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = content
      .map((part) => (typeof part === 'string' ? part : part && part.text))
      .filter((part) => typeof part === 'string');
    return parts.length > 0 ? parts.join('') : null;
  }
  return null;
}

function isTimeoutError(err) {
  return Boolean(err) && (err.name === 'TimeoutError' || err.name === 'AbortError');
}

async function readPayload(res) {
  if (typeof res.json === 'function') {
    try {
      return await res.json();
    } catch (err) {
      // 落到 text() 再试一次，某些端点返回 200 但 body 是纯文本
    }
  }
  const text = typeof res.text === 'function' ? await res.text() : '';
  return JSON.parse(text);
}

async function readErrorText(res) {
  if (!res || typeof res.text !== 'function') return '';
  try {
    return await res.text();
  } catch (err) {
    return '';
  }
}

/**
 * 原子写 JSON：先建父目录，写同目录 .tmp，再 rename 覆盖目标。
 * 中途失败不会留下半截 JSON。
 */
function writeJsonAtomic(file, data) {
  const target = path.resolve(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch (unlinkErr) {
      // 清理失败不覆盖原始错误
    }
    throw err;
  }
}

function resolveApiKey(apiKey, env) {
  const fromOption = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (fromOption) return fromOption;
  const source = env || process.env;
  const fromEnv = typeof source.ECO_MODEL_API_KEY === 'string'
    ? source.ECO_MODEL_API_KEY.trim()
    : '';
  return fromEnv;
}

function normalizeInteger(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < 0) {
    throw new AgentError('MODEL_CONFIG_MISSING', `${name} 必须是非负整数（收到: ${value}）。`);
  }
  return value;
}

/**
 * 生成并校验一份变更计划。
 *
 * @param {object} opts
 * @param {string} opts.intent 变更意图
 * @param {object|string} [opts.modelSummary] 工程模型摘要
 * @param {Array<string|number>} [opts.pinNumbers] 器件引脚号集合
 * @param {string} [opts.provider] 厂商名（预设见 providers.js）
 * @param {string} [opts.baseUrl] 覆盖预设的接口地址
 * @param {string} [opts.model] 覆盖预设的模型名
 * @param {string} [opts.apiKey] 缺省读 ECO_MODEL_API_KEY
 * @param {object} [opts.env] 读取 key 的环境变量来源（默认 process.env，便于测试注入）
 * @param {Function} [opts.fetchImpl] 注入 fetch（测试打桩用）
 * @param {number} [opts.temperature=0]
 * @param {number} [opts.timeoutMs=60000]
 * @param {number} [opts.maxRetries=1] 解析/校验失败后的重试次数
 * @param {boolean} [opts.jsonMode=true] 为 false 时不发 response_format
 * @param {string} [opts.recordPath] 可复现运行记录写盘路径
 * @param {boolean} [opts.synthetic=false] 记录是否为打桩产物（如实标注）
 * @param {Function} [opts.onRetry] 重试回调 ({attempt, code, reason})
 * @returns {Promise<object>} 通过 validatePlan 的计划对象（原样返回）
 */
async function generatePlan(opts) {
  const options = opts || {};
  const intent = typeof options.intent === 'string' ? options.intent.trim() : '';
  if (!intent) {
    throw new AgentError('MODEL_CONFIG_MISSING', '缺少变更意图 intent。');
  }

  const resolved = resolveProvider({
    provider: options.provider,
    baseUrl: options.baseUrl,
    model: options.model,
  });

  const secret = resolveApiKey(options.apiKey, options.env);
  if (!secret) {
    throw new AgentError(
      'MODEL_CONFIG_MISSING',
      '缺少模型 API Key：请设置环境变量 ECO_MODEL_API_KEY，或通过 apiKey 参数注入；不要把 key 写进仓库或命令行历史。',
    );
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new AgentError('MODEL_CONFIG_MISSING', '当前运行环境没有可用的 fetch（需要 Node 18+）。');
  }

  const temperature = options.temperature === undefined ? 0 : options.temperature;
  if (typeof temperature !== 'number' || !Number.isFinite(temperature)) {
    throw new AgentError('MODEL_CONFIG_MISSING', 'temperature 必须是有限数字。');
  }

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (options.timeoutMs !== undefined && options.timeoutMs !== null) {
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
      throw new AgentError('MODEL_CONFIG_MISSING', 'timeoutMs 必须是正数（毫秒）。');
    }
    timeoutMs = options.timeoutMs;
  }

  const maxRetries = normalizeInteger(options.maxRetries, 1, 'maxRetries');
  const jsonMode = options.jsonMode !== false;
  const modelSummary = options.modelSummary === undefined ? {} : options.modelSummary;
  const pinNumbers = options.pinNumbers;

  const url = `${resolved.baseUrl}/chat/completions`;
  // 带凭据的网关可能把 token 放在路径或 query 里；错误信息只使用脱敏后的 URL。
  const safeUrl = redactText(url, secret);
  const totalAttempts = maxRetries + 1;

  let lastError = null;
  let lastKind = null;

  for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
    const prompt = buildPrompt({ intent, modelSummary, pinNumbers, feedback: lastError });
    const messages = [
      { role: 'system', content: prompt.system },
      { role: 'user', content: prompt.user },
    ];
    const requestBody = { model: resolved.model, messages, temperature };
    if (jsonMode) requestBody.response_format = { type: 'json_object' };

    let res;
    let payload;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const kind = isTimeoutError(err) ? '超时' : '请求失败';
      const detail = redactText(err && err.message ? err.message : String(err), secret);
      throw new AgentError(
        'MODEL_HTTP_ERROR',
        `模型${kind}（timeoutMs=${timeoutMs}ms，${safeUrl}）：${detail}`,
      );
    }

    if (!res || !res.ok) {
      const status = res && res.status !== undefined ? res.status : 'unknown';
      const rawSnippet = await readErrorText(res);
      const snippet = redactText(clipSnippet(rawSnippet), secret);
      throw new AgentError(
        'MODEL_HTTP_ERROR',
        `模型接口返回 HTTP ${status}（${safeUrl}）${snippet ? `：${snippet}` : ''}`,
      );
    }

    try {
      payload = await readPayload(res);
    } catch (err) {
      lastKind = 'output';
      lastError = `接口响应不是合法 JSON：${redactText(err && err.message ? err.message : String(err), secret)}`;
      if (attempt + 1 < totalAttempts) {
        if (typeof options.onRetry === 'function') {
          options.onRetry({ attempt: attempt + 1, code: 'MODEL_OUTPUT_INVALID', reason: lastError });
        }
        continue;
      }
      break;
    }

    const content = extractContent(payload);
    if (content === null) {
      lastKind = 'output';
      lastError = '接口响应里没有 choices[0].message.content。';
      if (attempt + 1 < totalAttempts) {
        if (typeof options.onRetry === 'function') {
          options.onRetry({ attempt: attempt + 1, code: 'MODEL_OUTPUT_INVALID', reason: lastError });
        }
        continue;
      }
      break;
    }

    let plan;
    try {
      plan = JSON.parse(stripCodeFence(content));
    } catch (err) {
      lastKind = 'output';
      lastError = `输出不是合法 JSON：${redactText(err && err.message ? err.message : String(err), secret)}`;
      if (attempt + 1 < totalAttempts) {
        if (typeof options.onRetry === 'function') {
          options.onRetry({ attempt: attempt + 1, code: 'MODEL_OUTPUT_INVALID', reason: lastError });
        }
        continue;
      }
      break;
    }

    try {
      validatePlan(plan, { pinNumbers });
    } catch (err) {
      lastKind = 'validation';
      lastError = redactText(err && err.message ? err.message : String(err), secret);
      if (attempt + 1 < totalAttempts) {
        if (typeof options.onRetry === 'function') {
          options.onRetry({ attempt: attempt + 1, code: 'MODEL_VALIDATION_FAILED', reason: lastError });
        }
        continue;
      }
      break;
    }

    if (options.recordPath) {
      // 注意：record 里的 plan / baseUrl 等字段经过脱敏，因此不等于 generatePlan 的返回值；
      // 返回值保持原样，调用方要能拿到模型给出的真实数据。这是保真度与安全的取舍。
      const record = {
        provider: redactText(resolved.name, secret),
        model: redactText(resolved.model, secret),
        baseUrl: redactText(resolved.baseUrl, secret),
        promptVersion: PROMPT_VERSION,
        synthetic: options.synthetic === true,
        attempts: attempt + 1,
        request: redactDeep(
          { model: resolved.model, messages, temperature, ...(jsonMode ? { response_format: { type: 'json_object' } } : {}) },
          secret,
        ),
        response: redactDeep({ status: res.status, body: payload }, secret),
        plan: redactDeep(plan, secret),
        createdAt: new Date().toISOString(),
      };
      writeJsonAtomic(options.recordPath, record);
    }

    return plan;
  }

  if (lastKind === 'output') {
    throw new AgentError(
      'MODEL_OUTPUT_INVALID',
      `模型输出无法解析为 JSON（已尝试 ${totalAttempts} 次）：${lastError}`,
    );
  }
  throw new AgentError(
    'MODEL_VALIDATION_FAILED',
    `模型输出未通过 validatePlan 校验（已尝试 ${totalAttempts} 次）：${lastError}`,
  );
}

module.exports = {
  buildPrompt,
  generatePlan,
  PROMPT_VERSION,
  AgentError,
  redactText,
  redactDeep,
  writeJsonAtomic,
};
