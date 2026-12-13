'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ENGINE_PATH = path.join(__dirname, 'engine.wasm');
const ABI_VERSION = 1;

const MAGIC_REQ = 0x314b4345;
const MAGIC_ANALYZE = 0x314b4145;

const OP_ANALYZE = 0;
const OP_MD = 1;
const OP_HTML = 2;
const OP_JUNIT = 3;
const OP_BRIEF = 4;
const OP_GUARD = 5;
const OP_LEDGER = 6;

const FORMATS = new Map([
  ['json', OP_ANALYZE],
  ['md', OP_MD],
  ['markdown', OP_MD],
  ['html', OP_HTML],
  ['junit', OP_JUNIT],
  ['brief', OP_BRIEF],
]);

const FAIL_ON = new Map([
  ['none', 0],
  ['error', 1],
  ['warn', 2],
]);

const SEVERITY = ['info', 'warn', 'error'];
const STATE = ['PASS', 'FAIL', 'UNMEASURED'];

const DEFAULTS = {
  padRadius: 10,
  shortTolerance: 0.5,
  minTraceMil: 4,
  adviseTraceMil: 6,
  boardMargin: 0,
  maxPairWork: 40000000,
};

let engine = null;
let loadError = null;
let loadAttempted = false;

function fail(message, error) {
  loadError = error ? `${message}: ${error.message}` : message;
  engine = null;
  return null;
}

function load() {
  if (loadAttempted) return engine;
  loadAttempted = true;

  let bytes;
  try {
    bytes = fs.readFileSync(ENGINE_PATH);
  } catch (error) {
    return fail('未能读取 src/check/engine.wasm', error);
  }

  let instance;
  try {
    instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  } catch (error) {
    return fail('src/check/engine.wasm 无法实例化', error);
  }

  const wasmExports = instance.exports;
  for (const name of ['memory', 'eco_check_abi', 'eco_alloc', 'eco_free', 'eco_check', 'eco_result_ptr', 'eco_result_len']) {
    if (!wasmExports[name]) return fail(`engine.wasm 缺少导出 ${name}`);
  }
  const version = wasmExports.eco_check_abi();
  if (version !== ABI_VERSION) return fail(`engine.wasm ABI 版本 ${version}，JS 侧期望 ${ABI_VERSION}`);

  engine = { exports: wasmExports };
  loadError = null;
  return engine;
}

function available() {
  return load() !== null;
}

function lastError() {
  return loadError;
}

class Writer {
  constructor(capacity) {
    this.buf = Buffer.allocUnsafe(Math.max(128, capacity));
    this.len = 0;
  }

  _ensure(extra) {
    if (this.len + extra <= this.buf.length) return;
    let capacity = this.buf.length * 2;
    while (capacity < this.len + extra) capacity *= 2;
    const next = Buffer.allocUnsafe(capacity);
    this.buf.copy(next, 0, 0, this.len);
    this.buf = next;
  }

  u8(value) {
    this._ensure(1);
    this.buf.writeUInt8(value & 0xff, this.len);
    this.len += 1;
  }

  u32(value) {
    this._ensure(4);
    this.buf.writeUInt32LE(value >>> 0, this.len);
    this.len += 4;
  }

  u64(value) {
    this._ensure(8);
    this.buf.writeBigUInt64LE(BigInt(Math.max(0, Math.trunc(value))), this.len);
    this.len += 8;
  }

  f64(value) {
    this._ensure(8);
    this.buf.writeDoubleLE(value, this.len);
    this.len += 8;
  }

  text(value) {
    const bytes = Buffer.from(String(value), 'utf8');
    this.u32(bytes.length);
    this._ensure(bytes.length);
    bytes.copy(this.buf, this.len);
    this.len += bytes.length;
  }
}

function invoke(exports, request) {
  let pointer = 0;
  try {
    pointer = exports.eco_alloc(request.len);
    if (!pointer) return null;
    new Uint8Array(exports.memory.buffer, pointer, request.len).set(
      request.buf.subarray(0, request.len),
    );
    const code = exports.eco_check(pointer, request.len);
    if (code !== 0) return { errorCode: code };
    const resultPointer = exports.eco_result_ptr();
    const resultLength = exports.eco_result_len();
    if (!resultLength) return null;
    const memory = new Uint8Array(exports.memory.buffer);
    if (resultPointer + resultLength > memory.length) return null;
    return { bytes: memory.slice(resultPointer, resultPointer + resultLength) };
  } catch (error) {
    return null;
  } finally {
    if (pointer) {
      try {
        exports.eco_free(pointer, request.len);
      } catch (error) {
        return null;
      }
    }
  }
}

function encodeBoard(writer, model) {
  const outline = model.boardOutline;
  writer.u8(outline ? 1 : 0);
  writer.f64(outline ? outline.x0 : 0);
  writer.f64(outline ? outline.y0 : 0);
  writer.f64(outline ? outline.x1 : 0);
  writer.f64(outline ? outline.y1 : 0);

  writer.u32(model.pins.length);
  for (const pin of model.pins) {
    writer.text(pin.designator);
    writer.text(pin.number);
    writer.f64(pin.x);
    writer.f64(pin.y);
    const net = typeof pin.net === 'string' ? pin.net : null;
    writer.u8(net === null ? 0 : 1);
    if (net !== null) writer.text(net);
  }

  writer.u32(model.tracks.length);
  for (const track of model.tracks) {
    writer.f64(track.x1);
    writer.f64(track.y1);
    writer.f64(track.x2);
    writer.f64(track.y2);
    writer.f64(track.width);
    writer.text(track.net);
  }

  writer.u32(model.vias.length);
  for (const via of model.vias) {
    writer.f64(via.x);
    writer.f64(via.y);
    writer.f64(via.diameter);
    writer.text(via.net);
  }
}

function encodeRequest(op, model, options) {
  const opts = { ...DEFAULTS, ...(options || {}) };
  const formatCode = FORMATS.get(opts.format || 'json');
  const writer = new Writer(256 + model.pins.length * 64 + model.tracks.length * 48);
  writer.u32(MAGIC_REQ);
  writer.u8(op);
  writer.u8(FAIL_ON.has(opts.failOn) ? FAIL_ON.get(opts.failOn) : 1);
  writer.u8(opts.allowAddTrace ? 1 : 0);
  writer.u8(formatCode === undefined ? 0 : formatCode);
  writer.f64(Number(opts.padRadius));
  writer.f64(Number(opts.shortTolerance));
  writer.f64(Number(opts.minTraceMil));
  writer.f64(Number(opts.adviseTraceMil));
  writer.f64(Number(opts.boardMargin));
  writer.u64(Number(opts.maxPairWork));
  writer.text(model.source || '');
  writer.text(opts.when || '');
  return writer;
}

function decodeAnalyze(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  let offset = 0;
  const readU8 = () => {
    const value = view.getUint8(offset);
    offset += 1;
    return value;
  };
  const readU32 = () => {
    const value = view.getUint32(offset, true);
    offset += 4;
    return value;
  };
  const readText = () => {
    const length = readU32();
    const text = decoder.decode(bytes.subarray(offset, offset + length));
    offset += length;
    return text;
  };

  if (readU32() !== MAGIC_ANALYZE) return null;
  const score = readU32();
  const state = readU8();
  const exitCode = readU8();
  const findings = [];
  const findingCount = readU32();
  for (let i = 0; i < findingCount; i += 1) {
    const severity = readU8();
    findings.push({
      severity: SEVERITY[severity] || 'info',
      rule: readText(),
      dimension: readText(),
      title: readText(),
      message: readText(),
      location: readText(),
      fix: readText(),
    });
  }
  const unmeasured = [];
  const unmeasuredCount = readU32();
  for (let i = 0; i < unmeasuredCount; i += 1) {
    unmeasured.push({ rule: readText(), reason: readText() });
  }
  if (offset !== bytes.byteLength) return null;
  return {
    score,
    state: STATE[state] || 'UNMEASURED',
    exitCode,
    findings,
    unmeasured,
    counts: {
      error: findings.filter((f) => f.severity === 'error').length,
      warn: findings.filter((f) => f.severity === 'warn').length,
      info: findings.filter((f) => f.severity === 'info').length,
    },
  };
}

function analyze(model, options) {
  const loaded = load();
  if (!loaded) throw new Error(`检查引擎不可用：${loadError}（请运行 npm run build:wasm）`);
  const writer = encodeRequest(OP_ANALYZE, model, options);
  encodeBoard(writer, model);
  const result = invoke(loaded.exports, writer);
  if (!result || !result.bytes) {
    throw new Error(`检查引擎调用失败（code=${result ? result.errorCode : 'null'}）`);
  }
  const decoded = decodeAnalyze(result.bytes);
  if (!decoded) throw new Error('检查引擎返回了无法解析的结果');
  return decoded;
}

function render(model, options) {
  const loaded = load();
  if (!loaded) throw new Error(`检查引擎不可用：${loadError}（请运行 npm run build:wasm）`);
  const opts = options || {};
  const format = String(opts.format || 'md').toLowerCase();
  const op = FORMATS.get(format);
  if (op === undefined || op === OP_ANALYZE) throw new Error(`不支持的格式：${format}`);
  const writer = encodeRequest(op, model, { ...opts, format });
  encodeBoard(writer, model);
  const result = invoke(loaded.exports, writer);
  if (!result || !result.bytes) {
    throw new Error(`检查引擎渲染失败（code=${result ? result.errorCode : 'null'}）`);
  }
  return Buffer.from(result.bytes).toString('utf8');
}

function guard(before, after, options) {
  const loaded = load();
  if (!loaded) throw new Error(`检查引擎不可用：${loadError}（请运行 npm run build:wasm）`);
  const opts = options || {};
  const writer = encodeRequest(OP_GUARD, before, opts);
  encodeBoard(writer, before);
  encodeBoard(writer, after);
  const result = invoke(loaded.exports, writer);
  if (!result || !result.bytes) {
    throw new Error(`护栏判定失败（code=${result ? result.errorCode : 'null'}）`);
  }
  const text = Buffer.from(result.bytes).toString('utf8');
  const match = /^# 护栏判定：(\w+)/.exec(text);
  return { verdict: match ? match[1] : 'UNKNOWN', text };
}

function ledger(entries) {
  const loaded = load();
  if (!loaded) throw new Error(`检查引擎不可用：${loadError}（请运行 npm run build:wasm）`);
  const writer = new Writer(128 + entries.length * 96);
  writer.u32(MAGIC_REQ);
  writer.u8(OP_LEDGER);
  writer.u8(1);
  writer.u8(0);
  writer.u8(0);
  for (const value of [
    DEFAULTS.padRadius,
    DEFAULTS.shortTolerance,
    DEFAULTS.minTraceMil,
    DEFAULTS.adviseTraceMil,
    DEFAULTS.boardMargin,
  ]) {
    writer.f64(value);
  }
  writer.u64(DEFAULTS.maxPairWork);
  writer.text('');
  writer.text('');
  writer.u32(entries.length);
  for (const entry of entries) {
    writer.text(entry.vendor || '');
    writer.text(entry.model || '');
    writer.text(entry.task || '');
    writer.u8(entry.state === 0 || entry.state === 1 || entry.state === 2 ? entry.state : 2);
    writer.text(entry.detail || '');
  }
  const result = invoke(loaded.exports, writer);
  if (!result || !result.bytes) {
    throw new Error(`台账渲染失败（code=${result ? result.errorCode : 'null'}）`);
  }
  return Buffer.from(result.bytes).toString('utf8');
}

function stateCode(state) {
  const index = STATE.indexOf(state);
  return index < 0 ? 2 : index;
}

module.exports = {
  ABI_VERSION,
  analyze,
  available,
  guard,
  lastError,
  ledger,
  render,
  stateCode,
  FORMATS,
  FAIL_ON,
};
