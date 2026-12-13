'use strict';

// 模型厂商预设与解析。
// 全部按 OpenAI 兼容的 chat completions 协议拼 URL：POST {baseUrl}/chat/completions。
// 实际兼容性以各家文档为准；这里只做配置收口，不内置任何 key。

class AgentError extends Error {
  /**
   * @param {string} code 机器可读错误码，供上层分支
   * @param {string} message 面向人的中文说明（调用方保证不含密钥）
   */
  constructor(code, message) {
    super(message);
    this.name = 'AgentError';
    this.code = code;
  }
}

const PRESETS = {
  deepseek: {
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    note: 'OpenAI 兼容；默认厂商。',
  },
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    note: 'OpenAI 兼容。',
  },
  moonshot: {
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'moonshot-v1-8k',
    note: 'OpenAI 兼容。',
  },
  zhipu: {
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-flash',
    note: 'OpenAI 兼容。',
  },
  dashscope: {
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    note: '阿里云百炼 OpenAI 兼容模式。',
  },
  doubao: {
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-pro-32k',
    note: '火山方舟；model 通常需填控制台创建的推理接入点 ID（ep-...）。',
  },
  hunyuan: {
    baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    defaultModel: 'hunyuan-lite',
    note: 'OpenAI 兼容。',
  },
  qianfan: {
    baseUrl: 'https://qianfan.baidubce.com/v2',
    defaultModel: 'ernie-4.0-8k',
    note: '百度千帆 v2 OpenAI 兼容接口。',
  },
};

const DEFAULT_PROVIDER = 'deepseek';

function trimTrailingSlash(url) {
  return url.replace(/\/+$/, '');
}

/**
 * 解析厂商配置：显式 baseUrl / model 覆盖预设；两者都没有时用默认厂商。
 *
 * @param {{provider?: string, baseUrl?: string, model?: string}} opts
 * @returns {{name: string, baseUrl: string, model: string, note?: string}}
 */
function resolveProvider(opts) {
  const options = opts || {};
  const provider = typeof options.provider === 'string' ? options.provider.trim() : '';
  const explicitBaseUrl = typeof options.baseUrl === 'string' ? options.baseUrl.trim() : '';
  const explicitModel = typeof options.model === 'string' ? options.model.trim() : '';

  let name;
  let preset;
  if (provider) {
    if (!Object.prototype.hasOwnProperty.call(PRESETS, provider)) {
      throw new AgentError(
        'MODEL_PROVIDER_UNKNOWN',
        `未知的模型厂商 "${provider}"（可用: ${Object.keys(PRESETS).join(', ')}）`,
      );
    }
    preset = PRESETS[provider];
    name = provider;
  } else if (explicitBaseUrl) {
    name = 'custom';
    preset = null;
  } else {
    name = DEFAULT_PROVIDER;
    preset = PRESETS[DEFAULT_PROVIDER];
  }

  const baseUrl = explicitBaseUrl || (preset && preset.baseUrl) || '';
  if (!baseUrl) {
    throw new AgentError('MODEL_CONFIG_MISSING', '缺少模型接口地址 baseUrl。');
  }

  const model = explicitModel || (preset && preset.defaultModel) || '';
  if (!model) {
    throw new AgentError(
      'MODEL_CONFIG_MISSING',
      `厂商 "${name}" 没有默认模型，请显式提供 model。`,
    );
  }

  const resolved = { name, baseUrl: trimTrailingSlash(baseUrl), model };
  if (preset && preset.note) resolved.note = preset.note;
  return resolved;
}

module.exports = { PRESETS, DEFAULT_PROVIDER, AgentError, resolveProvider };
