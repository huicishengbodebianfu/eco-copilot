'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { parseNetlistText } = require('../verify/verify');

function fail(message) {
  const error = new Error(message);
  error.code = 'CHECK_MODEL';
  return error;
}

function requireArray(value, name) {
  if (!Array.isArray(value)) throw fail(`模型缺少数组字段 ${name}`);
  return value;
}

function requireFiniteNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw fail(`模型字段 ${name} 必须是有限数值（实际 ${typeof value}）`);
  }
  return value;
}

function requireText(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw fail(`模型字段 ${name} 必须是非空字符串`);
  return value.trim();
}

function readJson(file) {
  const absolute = path.resolve(file);
  let raw;
  try {
    raw = fs.readFileSync(absolute, 'utf8');
  } catch (error) {
    throw fail(`无法读取模型 ${absolute}（${error.code || error.message}）`);
  }
  try {
    return { absolute, json: JSON.parse(raw) };
  } catch (error) {
    throw fail(`模型不是合法 JSON：${absolute}（${error.message}）`);
  }
}

function normalizeModel(raw, sourceLabel) {
  if (!raw || typeof raw !== 'object') throw fail('模型必须是对象');

  const components = requireArray(raw.components === undefined ? [] : raw.components, 'components');
  const tracks = requireArray(raw.tracks === undefined ? [] : raw.tracks, 'tracks');
  const vias = requireArray(raw.vias === undefined ? [] : raw.vias, 'vias');

  const pins = [];
  components.forEach((component, index) => {
    if (!component || typeof component !== 'object') throw fail(`components[${index}] 必须是对象`);
    const designator = requireText(component.designator, `components[${index}].designator`);
    const componentPins = requireArray(component.pins === undefined ? [] : component.pins, `components[${index}].pins`);
    componentPins.forEach((pin, pinIndex) => {
      const at = `components[${index}].pins[${pinIndex}]`;
      if (!pin || typeof pin !== 'object') throw fail(`${at} 必须是对象`);
      pins.push({
        designator,
        number: String(pin.pinNumber === undefined ? pinIndex + 1 : pin.pinNumber),
        x: requireFiniteNumber(pin.x, `${at}.x`),
        y: requireFiniteNumber(pin.y, `${at}.y`),
        net: null,
      });
    });
  });

  const normalizedTracks = tracks.map((track, index) => {
    const at = `tracks[${index}]`;
    if (!track || typeof track !== 'object') throw fail(`${at} 必须是对象`);
    return {
      net: track.netName === undefined || track.netName === null ? '' : String(track.netName),
      x1: requireFiniteNumber(track.x1, `${at}.x1`),
      y1: requireFiniteNumber(track.y1, `${at}.y1`),
      x2: requireFiniteNumber(track.x2, `${at}.x2`),
      y2: requireFiniteNumber(track.y2, `${at}.y2`),
      width: requireFiniteNumber(track.width, `${at}.width`),
    };
  });

  const normalizedVias = vias.map((via, index) => {
    const at = `vias[${index}]`;
    if (!via || typeof via !== 'object') throw fail(`${at} 必须是对象`);
    return {
      net: via.netName === undefined || via.netName === null ? '' : String(via.netName),
      x: requireFiniteNumber(via.x, `${at}.x`),
      y: requireFiniteNumber(via.y, `${at}.y`),
      diameter: typeof via.diameter === 'number' && Number.isFinite(via.diameter) ? via.diameter : 24,
    };
  });

  let boardOutline = null;
  if (raw.boardOutline && typeof raw.boardOutline === 'object') {
    boardOutline = {
      x0: requireFiniteNumber(raw.boardOutline.x0, 'boardOutline.x0'),
      y0: requireFiniteNumber(raw.boardOutline.y0, 'boardOutline.y0'),
      x1: requireFiniteNumber(raw.boardOutline.x1, 'boardOutline.x1'),
      y1: requireFiniteNumber(raw.boardOutline.y1, 'boardOutline.y1'),
    };
  }

  return {
    source: sourceLabel || '',
    pins,
    tracks: normalizedTracks,
    vias: normalizedVias,
    boardOutline,
    meta: raw.identity && typeof raw.identity === 'object' ? raw.identity : null,
  };
}

function readModel(file) {
  const { absolute, json } = readJson(file);
  return normalizeModel(json, path.relative(process.cwd(), absolute));
}

function readNetlistMap(file) {
  const absolute = path.resolve(file);
  let text;
  try {
    text = fs.readFileSync(absolute, 'utf8');
  } catch (error) {
    throw fail(`无法读取网表 ${absolute}（${error.code || error.message}）`);
  }
  const parsed = parseNetlistText(text);
  if (!parsed.available) throw fail(`网表不可用：${parsed.reason}`);
  const map = new Map();
  for (const pin of parsed.pins) {
    map.set(`${pin.designator}\u0000${pin.pinNumber}`, pin.net);
  }
  return { map, pins: parsed.pins.length, source: path.relative(process.cwd(), absolute) };
}

function attachNets(model, netlist) {
  let attached = 0;
  const pins = model.pins.map((pin) => {
    const key = `${pin.designator}\u0000${pin.number}`;
    if (!netlist.map.has(key)) return pin;
    attached += 1;
    return { ...pin, net: netlist.map.get(key) };
  });
  return {
    model: { ...model, pins, source: `${model.source} + ${netlist.source}` },
    attached,
    missing: model.pins.length - attached,
    netlistPins: netlist.pins,
  };
}

module.exports = {
  attachNets,
  normalizeModel,
  readJson,
  readModel,
  readNetlistMap,
};
