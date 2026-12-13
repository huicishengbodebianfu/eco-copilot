'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ENGINE_PATH = path.join(__dirname, 'engine.wasm');

const ABI_VERSION = 1;

const MAGIC_PREDICT_REQ = 0x31504345;
const MAGIC_PREDICT_RES = 0x32504345;
const MAGIC_BUILD_REQ = 0x31424345;
const MAGIC_BUILD_RES = 0x32424345;

const MAX_CELLS = 4000000;

const STATUS_OK = 0;
const STATUS_SINGLE_PAD = 1;
const STATUS_BLOCKED = 2;
const STATUS_NO_PATH = 3;

const MODES = new Set(['auto', 'js', 'wasm']);

function normalizeMode(value) {
  return MODES.has(value) ? value : 'auto';
}

let mode = normalizeMode(process.env.ECO_FEASIBILITY_ENGINE);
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
    return fail(`未能读取 ${path.relative(path.join(__dirname, '..', '..'), ENGINE_PATH)}`, error);
  }

  let instance;
  try {
    const module = new WebAssembly.Module(bytes);
    instance = new WebAssembly.Instance(module, {});
  } catch (error) {
    return fail('engine.wasm 无法实例化（产物损坏或 ABI 不兼容）', error);
  }

  const wasmExports = instance.exports;
  for (const name of [
    'memory',
    'eco_abi_version',
    'eco_alloc',
    'eco_free',
    'eco_predict',
    'eco_build',
    'eco_result_ptr',
    'eco_result_len',
  ]) {
    if (!wasmExports[name]) {
      return fail(`engine.wasm 缺少导出 ${name}（产物版本过旧？）`);
    }
  }

  let version;
  try {
    version = wasmExports.eco_abi_version();
  } catch (error) {
    return fail('engine.wasm 的 eco_abi_version() 调用失败', error);
  }
  if (version !== ABI_VERSION) {
    return fail(`engine.wasm 的 ABI 版本是 ${version}，JS 侧期望 ${ABI_VERSION}`);
  }

  engine = { exports: wasmExports };
  loadError = null;
  return engine;
}

function available() {
  if (mode === 'js') {
    loadError = loadError || 'ECO_FEASIBILITY_ENGINE=js：引擎被显式关闭';
    return false;
  }
  return load() !== null;
}

function currentMode() {
  return mode;
}

function setMode(next) {
  const previous = mode;
  mode = normalizeMode(next);
  return previous;
}

function lastError() {
  return loadError;
}

class Writer {
  constructor(capacity) {
    this.buf = Buffer.allocUnsafe(Math.max(64, capacity));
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

  f64(value) {
    this._ensure(8);
    this.buf.writeDoubleLE(value, this.len);
    this.len += 8;
  }

  bytes(source) {
    this._ensure(source.length);
    this.buf.set(source, this.len);
    this.len += source.length;
  }
}

function release(exports, pointer, len) {
  try {
    exports.eco_free(pointer, len);
  } catch (error) {
    return;
  }
}

function invoke(exports, callName, request) {
  let pointer = 0;
  try {
    pointer = exports.eco_alloc(request.len);
    if (!pointer) return null;

    new Uint8Array(exports.memory.buffer, pointer, request.len).set(
      request.buf.subarray(0, request.len),
    );

    const code = exports[callName](pointer, request.len);
    if (code !== 0) return null;

    const resultPointer = exports.eco_result_ptr();
    const resultLength = exports.eco_result_len();
    if (!resultLength) return null;

    const memory = new Uint8Array(exports.memory.buffer);
    if (resultPointer + resultLength > memory.length) return null;
    return memory.slice(resultPointer, resultPointer + resultLength);
  } catch (error) {
    return null;
  } finally {
    if (pointer) release(exports, pointer, request.len);
  }
}

function collectPads(nets) {
  const rows = new Array(nets.length);
  for (let i = 0; i < nets.length; i += 1) {
    const net = nets[i];
    if (net === null || typeof net !== 'object') return null;
    const pads = net.pads;
    if (pads === undefined || pads === null) {
      rows[i] = [];
      continue;
    }
    if (!Array.isArray(pads)) return null;
    const points = new Array(pads.length);
    for (let p = 0; p < pads.length; p += 1) {
      const pad = pads[p];
      if (pad === null || typeof pad !== 'object') return null;
      const x = pad.x;
      const y = pad.y;
      if (typeof x !== 'number' || typeof y !== 'number') return null;
      points[p] = [x, y];
    }
    rows[i] = points;
  }
  return rows;
}

function gridIsEncodable(grid) {
  if (!grid || typeof grid !== 'object') return false;
  const { NX, NY, minX, minY, maxX, maxY, step } = grid;
  if (!Number.isInteger(NX) || !Number.isInteger(NY)) return false;
  if (NX < 1 || NY < 1 || NX > MAX_CELLS || NY > MAX_CELLS) return false;
  if (NX > Math.floor(MAX_CELLS / NY)) return false;
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return false;
  if (!Number.isFinite(maxX) || !Number.isFinite(maxY)) return false;
  if (!Number.isFinite(step) || step <= 0) return false;
  if (!(grid.obstacles instanceof Uint8Array)) return false;
  if (grid.obstacles.length !== NX * NY) return false;
  return true;
}

function predictNets({ grid, nets }) {
  if (mode === 'js') return null;
  const loaded = load();
  if (!loaded) {
    if (mode === 'wasm') {
      throw new Error(`ECO_FEASIBILITY_ENGINE=wasm，但 Rust 引擎不可用：${loadError}`);
    }
    return null;
  }
  if (!gridIsEncodable(grid) || !Array.isArray(nets)) return null;
  const padsByNet = collectPads(nets);
  if (!padsByNet) return null;

  const request = new Writer(128 + grid.obstacles.length + nets.length * 96);
  request.u32(MAGIC_PREDICT_REQ);
  request.f64(grid.minX);
  request.f64(grid.minY);
  request.f64(grid.step);
  request.f64(grid.maxX);
  request.f64(grid.maxY);
  request.u32(grid.NX);
  request.u32(grid.NY);
  request.u32(grid.obstacles.length);
  request.bytes(grid.obstacles);
  request.u32(nets.length);
  for (const points of padsByNet) {
    request.u32(points.length);
    for (const point of points) {
      request.f64(point[0]);
      request.f64(point[1]);
    }
  }

  const response = invoke(loaded.exports, 'eco_predict', request);
  if (!response) return null;
  return decodePredict(response, nets);
}

function decodePredict(bytes, nets) {
  try {
    return decodePredictFrame(bytes, nets);
  } catch (error) {
    return null;
  }
}

function decodePredictFrame(bytes, nets) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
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
  const readF64 = () => {
    const value = view.getFloat64(offset, true);
    offset += 8;
    return value;
  };

  if (view.byteLength < 8 || readU32() !== MAGIC_PREDICT_RES) return null;
  const count = readU32();
  if (count !== nets.length) return null;

  const perNet = new Array(count);
  let feasible = true;

  for (let i = 0; i < count; i += 1) {
    const name = nets[i].name;
    const status = readU8();
    const valueCount = readU32();

    if (status === STATUS_OK) {
      const path = new Array(valueCount);
      for (let p = 0; p < valueCount; p += 1) {
        path[p] = [readF64(), readF64()];
      }
      perNet[i] = { name, ok: true, path };
    } else if (status === STATUS_BLOCKED || status === STATUS_NO_PATH) {
      const blockedAt = [readF64(), readF64()];
      perNet[i] = {
        name,
        ok: false,
        cause: status === STATUS_BLOCKED ? 'BLOCKED' : 'NO_PATH',
        blockedAt,
      };
      feasible = false;
    } else if (status === STATUS_SINGLE_PAD) {
      perNet[i] = { name, ok: false, cause: 'SINGLE_PAD' };
      feasible = false;
    } else {
      return null;
    }
  }

  if (offset !== bytes.byteLength) return null;
  return { feasible, perNet };
}

function buildObstacles(grid, { tracks, vias, components }) {
  if (mode === 'js') return null;
  const loaded = load();
  if (!loaded) {
    if (mode === 'wasm') {
      throw new Error(`ECO_FEASIBILITY_ENGINE=wasm，但 Rust 引擎不可用：${loadError}`);
    }
    return null;
  }
  if (!gridIsEncodable(grid)) return null;

  const occupied = Buffer.from(
    grid.obstacles.buffer,
    grid.obstacles.byteOffset,
    grid.obstacles.length,
  );
  if (occupied.includes(1)) return null;

  const pinRows = [];
  for (const component of components) {
    const pins = Array.isArray(component.pins) ? component.pins : [];
    for (const pin of pins) pinRows.push(pin);
  }

  const request = new Writer(64 + tracks.length * 40 + (vias.length + pinRows.length) * 16);
  request.u32(MAGIC_BUILD_REQ);
  request.f64(grid.minX);
  request.f64(grid.minY);
  request.f64(grid.step);
  request.f64(grid.maxX);
  request.f64(grid.maxY);
  request.u32(grid.NX);
  request.u32(grid.NY);
  request.u32(tracks.length);
  for (const track of tracks) {
    request.f64(track.x1);
    request.f64(track.y1);
    request.f64(track.x2);
    request.f64(track.y2);
    request.f64(track.width);
  }
  request.u32(vias.length);
  for (const via of vias) {
    request.f64(via.x);
    request.f64(via.y);
  }
  request.u32(pinRows.length);
  for (const pin of pinRows) {
    request.f64(pin.x);
    request.f64(pin.y);
  }

  const response = invoke(loaded.exports, 'eco_build', request);
  if (!response) return null;

  const view = new DataView(response.buffer, response.byteOffset, response.byteLength);
  if (response.byteLength < 17) return null;
  let offset = 0;
  const readU32 = () => {
    const value = view.getUint32(offset, true);
    offset += 4;
    return value;
  };
  if (readU32() !== MAGIC_BUILD_RES) return null;
  const nx = readU32();
  const ny = readU32();
  const length = readU32();
  if (nx !== grid.NX || ny !== grid.NY) return null;
  if (length !== grid.NX * grid.NY) return null;
  if (offset + length !== response.byteLength) return null;

  return response.slice(offset, offset + length);
}

module.exports = {
  ABI_VERSION,
  MAX_CELLS,
  available,
  buildObstacles,
  currentMode,
  lastError,
  predictNets,
  setMode,
};
