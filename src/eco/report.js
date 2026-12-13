'use strict';

// ---------------------------------------------------------------------------
// Task 6 / L5：ECO 复验报告（Markdown，纯函数）
//
// 报告硬约束（控制者第 5 条）：未验证项必须单列成节；`available:false` 的项
// 在总览表、明细、残留问题里都只能写「未验证」，绝不允许出现「通过」。
// 残留飞线数是实测值（来自 PCB_Document.getRatlines 分页计数），未测到时写「未验证」，
// 不会省略、也不会填 0。
//
// 状态词：通过 / 不通过 / 未验证 / 已比对 / 需确认 / 未改动。
//  - 「已比对」用于 BOM：差分本身是 ECO 的预期结果，不代表“无改动”。
//  - 「需确认」用于几何哈希变化：哈希变了不是失败断言，但必须人工确认改动范围。
//  - 「未改动」/「已比对（符合计划）」/「不通过（偏离计划）」是网表在有计划基线时的
//    三种结论（见 renderEcoReport 的 opts.expectedNetChanges）。
// ---------------------------------------------------------------------------

const DASH = '—';

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : DASH;
}

function text(value, fallback = DASH) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function cellText(value, fallback = DASH) {
  return text(value, fallback).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/**
 * 飞线两个计数都摆出来：分页累加值（实际读到的条目数）与客户端 `page.total`。
 * 两者不一致时 `ratlines.available` 已被 verify 降级为 false，这里负责让报告
 * 仍然能看出“差多少”，而不是只回显一句原因。
 */
function ratlineNumbers(ratlines) {
  const source = ratlines && typeof ratlines === 'object' ? ratlines : {};
  const parts = [];
  if (typeof source.count === 'number') parts.push(`分页累加 ${num(source.count)} 条`);
  if (typeof source.clientTotal === 'number') parts.push(`客户端 total ${num(source.clientTotal)} 条`);
  return parts.join(' / ');
}

function ercStatus(erc) {
  if (!erc || erc.available !== true) return '未验证';
  const counts = erc.counts || {};
  if ((counts.fatalError || 0) + (counts.error || 0) > 0) return '不通过';
  return '通过';
}

function drcStatus(drc) {
  if (!drc || drc.available !== true) return '未验证';
  return (drc.total || 0) > 0 ? '不通过' : '通过';
}

function ratlineStatus(ratlines) {
  if (!ratlines || ratlines.available !== true) return '未验证';
  return (ratlines.count || 0) > 0 ? '不通过' : '通过';
}

function netlistCounts(netlist) {
  return {
    added: (netlist.added || []).length,
    removed: (netlist.removed || []).length,
    changed: (netlist.changed || []).length,
  };
}

/**
 * 计划基线：`expectedNetChanges` 是**期望的网络改名集合**，形如
 *   `[{ from: 'NET_A', to: 'NET_B' }, …]`
 * 语义是集合（同一对声明一次即可覆盖该改名影响的所有引脚）。v1 的改版计划只改网络
 * 归属，所以基线不表达新增 / 消失的引脚连接：基线存在时任何 added / removed 都算偏离
 * 计划。传非法值（非数组）时视为“未提供基线”，绝不因此把偏离判成通过。
 * @returns {Array<{from: string, to: string}>|null}
 */
function normalizeExpectedNetChanges(expected) {
  if (!Array.isArray(expected)) return null;
  const pairs = [];
  const seen = new Set();
  for (const item of expected) {
    if (!item || typeof item !== 'object') continue;
    const from = typeof item.from === 'string' ? item.from : '';
    const to = typeof item.to === 'string' ? item.to : '';
    if (!from && !to) continue;
    const key = `${from}\u0000${to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push({ from, to });
  }
  return pairs;
}

/**
 * 逐脚 diff 与计划基线的比对：
 *  - changed 里 (before, after) 落在计划集合 → 符合计划（同一对可覆盖多个引脚）；
 *  - 未命中的 changed、以及任何 added / removed → 偏离项（逐条给出人读文案）。
 */
function planDeviations(netlist, plan) {
  const allowed = new Set(plan.map((pair) => `${pair.from}\u0000${pair.to}`));
  const deviations = [];
  let matchedPins = 0;
  for (const pin of netlist.changed || []) {
    const before = pin.before == null ? '' : String(pin.before);
    const after = pin.after == null ? '' : String(pin.after);
    if (allowed.has(`${before}\u0000${after}`)) matchedPins += 1;
    else {
      deviations.push(
        `网络变化 ${pin.designator}.${pin.pinNumber} ${text(before, '（空）')} → ${text(after, '（空）')}（不在计划内）`,
      );
    }
  }
  for (const pin of netlist.added || []) {
    deviations.push(`新增引脚连接 ${pin.designator}.${pin.pinNumber} → ${text(pin.net, '（空网络）')}（不在计划内）`);
  }
  for (const pin of netlist.removed || []) {
    deviations.push(`消失的引脚连接 ${pin.designator}.${pin.pinNumber}（原 ${text(pin.net, '（空网络）')}）（不在计划内）`);
  }
  return { deviations, matchedPins };
}

/**
 * 网表结论。
 * 不传基线时，有差异判「未验证（无计划基线）」——无法判断是否符合计划，既不能说
 * 「通过」也不能说「不通过」；无差异仍判「通过」。
 * 传了基线才区分「未改动」/「已比对（符合计划）」/「不通过（偏离计划）」。
 */
function netlistStatus(netlist, expected) {
  if (!netlist || netlist.available !== true) return '未验证';
  const counts = netlistCounts(netlist);
  const total = counts.added + counts.removed + counts.changed;
  const plan = normalizeExpectedNetChanges(expected);
  if (!plan) return total > 0 ? '未验证（无计划基线）' : '通过';
  if (total === 0) return '未改动';
  return planDeviations(netlist, plan).deviations.length ? '不通过（偏离计划）' : '已比对（符合计划）';
}

/** 网表总览行的说明列：有基线时写清符合 / 偏离了什么，没基线时写清判断不了。 */
function netlistNote(netlist, expected) {
  if (!netlist || netlist.available !== true) return text(netlist && netlist.reason, '未执行');
  const counts = netlistCounts(netlist);
  const summary = `新增 ${num(counts.added)} / 消失 ${num(counts.removed)} / 变化 ${num(counts.changed)}`;
  const plan = normalizeExpectedNetChanges(expected);
  if (!plan) {
    if (counts.added + counts.removed + counts.changed === 0) return summary;
    return `${summary}；未提供计划基线，无法判断是否符合计划`;
  }
  if (counts.added + counts.removed + counts.changed === 0) return `${summary}；与计划基线一致（无差异）`;
  const { deviations, matchedPins } = planDeviations(netlist, plan);
  if (!deviations.length) {
    return `${summary}；符合计划基线（命中 ${num(matchedPins)} 个引脚变化 / 计划 ${num(plan.length)} 项网络改名）`;
  }
  return `${summary}；偏离计划 ${num(deviations.length)} 项`;
}

function bomStatus(bom) {
  if (!bom || bom.available !== true) return '未验证';
  if (!bom.diff) return '未验证';
  return '已比对';
}

function geomStatus(geom) {
  if (!geom || geom.available !== true) return '未验证';
  if (geom.unchanged === true) return '通过';
  if (geom.unchanged === false) return '需确认';
  return '未验证';
}

/**
 * 未验证项清单：每一项都必须能追溯到具体原因。
 * 传入 `expected`（计划基线）是为了把握手缺口也列出来：网表有差异但没基线时，
 * 结论是「未验证（无计划基线）」而不是「通过」——不能把假阴性换成假阳性。
 */
function collectUnverified(v, expected) {
  const items = [];
  const add = (label, reason) => items.push({ label, reason: text(reason, '原因未提供') });

  if (!v.erc || v.erc.available !== true) add('原理图 ERC', (v.erc && v.erc.reason) || '未执行');
  if (!v.drc || v.drc.available !== true) {
    add('PCB DRC', (v.drc && v.drc.reason) || '未执行');
  }
  const ratlines = v.drc && v.drc.ratlines;
  if (!ratlines || ratlines.available !== true) {
    add('残留飞线', (ratlines && ratlines.reason) || '未执行飞线计数');
  }
  if (!v.netlist || v.netlist.available !== true) {
    add('网表逐脚 diff', (v.netlist && v.netlist.reason) || '未执行');
  } else if (!normalizeExpectedNetChanges(expected)) {
    const counts = netlistCounts(v.netlist);
    if (counts.added + counts.removed + counts.changed > 0) {
      add('网表逐脚 diff', '未提供计划基线，无法判断网表变更是否符合计划');
    }
  }
  if (!v.bom || v.bom.available !== true) {
    add('BOM 差分', (v.bom && v.bom.reason) || '未执行');
  } else if (!v.bom.diff) {
    add('BOM 差分', v.bom.diffReason || '未提供改前 BOM');
  }
  if (!v.geom || v.geom.available !== true) {
    add('几何哈希', (v.geom && v.geom.reason) || '未执行');
  } else if (v.geom.unchanged === null || v.geom.unchanged === undefined) {
    add('几何哈希', '未提供改前几何哈希，未做比对');
  }
  return items;
}

function overallStatus(v, expected) {
  const failed = [];
  if (ercStatus(v.erc) === '不通过') failed.push('原理图 ERC');
  if (drcStatus(v.drc) === '不通过') failed.push('PCB DRC');
  if (ratlineStatus(v.drc && v.drc.ratlines) === '不通过') failed.push('残留飞线');
  // 「不通过」和「不通过（偏离计划）」都必须计入失败项。
  if (String(netlistStatus(v.netlist, expected)).startsWith('不通过')) failed.push('网表');
  if (failed.length) return { label: `不通过（${failed.join('、')}）`, kind: 'fail' };
  if (collectUnverified(v, expected).length) return { label: '未完整验证', kind: 'partial' };
  return { label: '通过', kind: 'pass' };
}

function bomChangeLines(bom) {
  const diff = bom && bom.diff;
  if (!diff) return ['- 未比对（' + text(bom && bom.diffReason, '未提供改前 BOM') + '）'];
  const lines = [];
  for (const row of diff.added || []) lines.push(`- 新增：${row.model} × ${num(row.quantity)}`);
  for (const row of diff.removed || []) lines.push(`- 移除：${row.model} × ${num(row.quantity)}`);
  for (const row of diff.changed || []) {
    lines.push(`- 数量变化：${row.model} ${num(row.before)} → ${num(row.after)}`);
  }
  const excluded = diff.dnpExcluded || {};
  lines.push(
    `- 被剔除的 DNP 行数（按型号聚合后）：改前 ${num(excluded.beforeCount)}、改后 ${num(excluded.afterCount)}` +
      (excluded.beforeModels && excluded.beforeModels.length ? `（改前：${excluded.beforeModels.join('、')}）` : '') +
      (excluded.afterModels && excluded.afterModels.length ? `（改后：${excluded.afterModels.join('、')}）` : ''),
  );
  if (!diff.added?.length && !diff.removed?.length && !diff.changed?.length) lines.push('- 型号 / 数量无差异');
  return lines;
}

function netlistChangeLines(netlist) {
  const lines = [];
  for (const pin of netlist.added || []) lines.push(`- 新增引脚连接：${pin.designator}.${pin.pinNumber} → ${text(pin.net, '（空网络）')}`);
  for (const pin of netlist.removed || []) lines.push(`- 消失的引脚连接：${pin.designator}.${pin.pinNumber}（原 ${text(pin.net, '（空网络）')}）`);
  for (const pin of netlist.changed || []) {
    lines.push(`- 网络变化：${pin.designator}.${pin.pinNumber} ${text(pin.before, '（空）')} → ${text(pin.after, '（空）')}`);
  }
  if (!lines.length) lines.push('- 逐脚网络无差异');
  return lines;
}

/**
 * 复验结果 → Markdown 报告。
 * 对字段缺失/不可用一律降级为「未验证」，不会把没测的写成通过。
 * @param {object} v verify() 的返回值（也接受手工构造的部分字段）
 * @param {object} [opts] `{expectedNetChanges}`：计划基线，见 normalizeExpectedNetChanges。
 *   不传时网表结论为「未验证（无计划基线）」（有差异时）：无法判断是否符合计划，
 *   说明列写明“未提供计划基线，无法判断是否符合计划”。
 * @returns {string}
 */
function renderEcoReport(v, opts = {}) {
  const result = v && typeof v === 'object' ? v : {};
  const options = opts && typeof opts === 'object' ? opts : {};
  const expectedNetChanges = options.expectedNetChanges;
  const plan = normalizeExpectedNetChanges(expectedNetChanges);
  const meta = result.meta && typeof result.meta === 'object' ? result.meta : {};
  const erc = result.erc || {};
  const drc = result.drc || {};
  const ratlines = drc.ratlines || {};
  const netlist = result.netlist || {};
  const bom = result.bom || {};
  const geom = result.geom || {};
  const unverified = collectUnverified(result, expectedNetChanges);
  const overall = overallStatus(result, expectedNetChanges);
  const counts = erc.counts || {};

  const lines = [];
  lines.push('# ECO 复验报告');
  lines.push('');
  lines.push(`- 生成时间：${text(meta.generatedAt, DASH)}`);
  if (meta.identity && meta.identity.projectId) {
    lines.push(`- 工程：${meta.identity.projectId}`);
    lines.push(`- 原理图 / 图页：${text(meta.identity.schematicName)} / ${text(meta.identity.pageName)}`);
  }
  if (meta.afterDir) lines.push(`- 改后目录：${meta.afterDir}`);
  if (meta.clientVersion) lines.push(`- 客户端版本：${meta.clientVersion}`);
  lines.push(`- 总体判定：**${overall.label}**`);
  lines.push('');

  lines.push('## 结论总览');
  lines.push('');
  lines.push('| 验证项 | 结论 | 说明 |');
  lines.push('| --- | --- | --- |');
  lines.push(
    `| 原理图 ERC | ${ercStatus(erc)} | ${
      erc.available === true
        ? `fatalError ${num(counts.fatalError)} / error ${num(counts.error)} / warn ${num(counts.warn)}（门禁仅计 fatalError/error，warn 仅展示）`
        : text(erc.reason, '未执行')
    } |`,
  );
  lines.push(
    `| PCB DRC | ${drcStatus(drc)} | ${
      drc.available === true
        ? `违规类别 ${num(drc.categories)}、违规条目 ${num(drc.total)}`
        : text(drc.reason, '未执行')
    } |`,
  );
  lines.push(
    `| 残留飞线 | ${ratlineStatus(ratlines)} | ${
      ratlines.available === true
        ? `实测 ${num(ratlines.count)} 条（分页 ${num(ratlines.pages)} 次${ratlines.truncated ? '，已达分页上限' : ''}）${
            typeof ratlines.clientTotal === 'number' ? `；客户端 total ${num(ratlines.clientTotal)} 条` : ''
          }`
        : `${cellText(ratlines.reason, '未执行飞线计数')}${
            ratlineNumbers(ratlines) ? `（${ratlineNumbers(ratlines)}）` : ''
          }`
    } |`,
  );
  lines.push(
    `| 网表逐脚 diff | ${netlistStatus(netlist, expectedNetChanges)} | ${netlistNote(netlist, expectedNetChanges)} |`,
  );
  lines.push(
    `| BOM 差分 | ${bomStatus(bom)} | ${
      bom.available === true && bom.diff
        ? `新增 ${num((bom.diff.added || []).length)} / 移除 ${num((bom.diff.removed || []).length)} / 数量变化 ${num((bom.diff.changed || []).length)} / 未变 ${num(bom.diff.unchanged)}`
        : cellText(bom.reason || bom.diffReason, '未执行')
    } |`,
  );
  lines.push(
    `| 几何哈希 | ${geomStatus(geom)} | ${
      geom.available === true
        ? geom.unchanged === true
          ? '与改前快照一致'
          : geom.unchanged === false
            ? '与改前快照不同，需人工确认改动范围'
            : '改前哈希缺失，未比对'
        : text(geom.reason, '未执行')
    } |`,
  );
  lines.push('');

  lines.push('## 改前 / 改后对照');
  lines.push('');
  lines.push('| 指标 | 改前 | 改后 | 变化 |');
  lines.push('| --- | --- | --- | --- |');
  const bomBefore = typeof bom.beforeCount === 'number' ? bom.beforeCount : DASH;
  const bomAfter = typeof bom.afterCount === 'number' ? bom.afterCount : DASH;
  const bomCompared = typeof bom.beforeCount === 'number' && typeof bom.afterCount === 'number';
  lines.push(
    `| BOM 条目（聚合后） | ${num(bomBefore)} | ${num(bomAfter)} | ${
      bomCompared ? (bomBefore === bomAfter ? '持平' : '有变化') : '未比对'
    } |`,
  );
  const pinsCompared = typeof netlist.beforePins === 'number' && typeof netlist.afterPins === 'number';
  lines.push(
    `| 网表引脚数 | ${num(netlist.beforePins)} | ${num(netlist.afterPins)} | ${
      pinsCompared ? (netlist.beforePins === netlist.afterPins ? '持平' : '有变化') : '未比对'
    } |`,
  );
  lines.push(`| ERC fatalError / error / warn | 未采集 | ${num(counts.fatalError)} / ${num(counts.error)} / ${num(counts.warn)} | ${DASH} |`);
  lines.push(`| PCB DRC 违规条目 | 未采集 | ${num(drc.total)} | ${DASH} |`);
  lines.push(`| 残留飞线 | 未采集 | ${ratlines.available === true ? num(ratlines.count) + ' 条' : '未验证'} | ${DASH} |`);
  lines.push(
    `| 几何哈希 | ${text(geom.beforeHash && String(geom.beforeHash).slice(0, 12), '未采集')} | ${text(
      geom.hash && String(geom.hash).slice(0, 12),
      '未采集',
    )} | ${geom.unchanged === true ? '未变' : geom.unchanged === false ? '已变化' : '未比对'} |`,
  );
  lines.push('');

  lines.push('## 明细');
  lines.push('');
  lines.push('### 原理图 ERC（SCH_Drc.check）');
  lines.push('');
  if (erc.available === true) {
    const items = erc.items || [];
    if (!items.length) {
      const counts = erc.counts || {};
      const errorCount = (counts.fatalError || 0) + (counts.error || 0);
      if (errorCount > 0) {
        lines.push(`- 违规条目 ${num(errorCount)} 项（未采集逐条明细）`);
      } else {
        lines.push('- 无违规项');
      }
    } else {
      for (const item of items.slice(0, 50)) {
        lines.push(`- [${text(item.type, 'unknown')}] ${text(item.rule, '未知规则')}${item.net ? `（网络 ${item.net}）` : ''}`);
      }
    }
  } else {
    lines.push(`- 未验证：${text(erc.reason, '未执行')}`);
  }
  lines.push('');

  lines.push('### PCB DRC（PCB_Drc.check）');
  lines.push('');
  if (drc.available === true) {
    const byType = drc.byType || {};
    const keys = Object.keys(byType);
    if (!keys.length) {
      if ((drc.total || 0) > 0) {
        lines.push(`- 违规条目 ${num(drc.total)} 条（未采集逐类明细）`);
      } else {
        lines.push('- 无违规项');
      }
    } else {
      for (const key of keys) lines.push(`- ${key}：${num(byType[key])} 条`);
    }
  } else {
    lines.push(`- 未验证：${text(drc.reason, '未执行')}`);
  }
  lines.push('');
  lines.push(
    `- 残留飞线：${
      ratlines.available === true ? `实测 ${num(ratlines.count)} 条` : `未验证（${text(ratlines.reason, '未执行')}）`
    }${ratlineNumbers(ratlines) ? `（${ratlineNumbers(ratlines)}）` : ''}`,
  );
  lines.push('');

  lines.push('### 网表逐脚 diff');
  lines.push('');
  if (netlist.available === true) {
    lines.push(`- 引脚总数：改前 ${num(netlist.beforePins)} / 改后 ${num(netlist.afterPins)}`);
    for (const line of netlistChangeLines(netlist)) lines.push(line);
    if (plan) {
      const { deviations, matchedPins } = planDeviations(netlist, plan);
      if (deviations.length) {
        lines.push(
          `- 偏离计划 ${num(deviations.length)} 项（计划基线 ${num(plan.length)} 项网络改名，命中 ${num(matchedPins)} 个引脚变化）：`,
        );
        for (const item of deviations) lines.push(`  - ${item}`);
      } else {
        lines.push(
          `- 与计划基线一致（计划 ${num(plan.length)} 项网络改名，命中 ${num(matchedPins)} 个引脚变化，无超预期差异）`,
        );
      }
    } else {
      lines.push('- 未提供计划基线（`expectedNetChanges`），无法判断是否符合计划');
    }
  } else {
    lines.push(`- 未验证：${text(netlist.reason, '未执行')}`);
  }
  lines.push('');

  lines.push('### BOM 差分');
  lines.push('');
  if (bom.available === true) {
    lines.push(`- 编码：${text(bom.encoding, '未知')}${bom.size !== undefined ? `，${num(bom.size)} 字节` : ''}`);
    lines.push(`- 装配变量：${bom.variant ? `${text(bom.variant.text, '未命名')}（${text(bom.variant.value, '?')}）` : '未固定（客户端默认）'}`);
  if (bom.variantError) lines.push(`- 装配变量回退原因：${text(bom.variantError, '—')}`);
    for (const line of bomChangeLines(bom)) lines.push(line);
  } else {
    lines.push(`- 未验证：${text(bom.reason, '未执行')}`);
  }
  lines.push('');

  lines.push('### 几何哈希');
  lines.push('');
  if (geom.available === true) {
    lines.push(`- 覆盖类型：LINE / ARC / VIA / COMPONENT`);
    lines.push(`- 改前：${text(geom.beforeHash, '未采集')}`);
    lines.push(`- 改后：${text(geom.hash, '未采集')}`);
    lines.push(
      `- 结论：${
        geom.unchanged === true ? '未变' : geom.unchanged === false ? '已变化（需人工确认改动范围）' : '未比对'
      }`,
    );
  } else {
    lines.push(`- 未验证：${text(geom.reason, '未执行')}`);
  }
  lines.push('');

  lines.push('## 未验证项');
  lines.push('');
  if (!unverified.length) {
    lines.push('无');
  } else {
    for (const item of unverified) lines.push(`- ${item.label}：${item.reason}`);
  }
  lines.push('');

  lines.push('## 复验局限');
  lines.push('');
  lines.push('- ERC / DRC / 几何均为改后单侧采集或单侧哈希：未采集改前基线，无法区分“本次新增违规”与“改前既有违规”。');
  lines.push('- BOM 差分口径为「型号 → 数量」并剔除 DNP 行；同型号不同封装的替换在 BOM 上可能不可见，需结合网表与几何结论判断。');
  lines.push('');

  lines.push('## 残留问题');
  lines.push('');
  const issues = [];
  if (erc.available === true) {
    for (const item of (erc.items || []).slice(0, 50)) {
      issues.push(`ERC [${text(item.type, 'unknown')}] ${text(item.rule, '未知规则')}${item.net ? `（网络 ${item.net}）` : ''}`);
    }
  }
  if (drc.available === true) {
    for (const [key, value] of Object.entries(drc.byType || {})) issues.push(`DRC ${key}：${num(value)} 条`);
  }
  if (ratlines.available === true && (ratlines.count || 0) > 0) issues.push(`残留飞线 ${num(ratlines.count)} 条未布通`);
  if (netlist.available === true) {
    for (const pin of netlist.added || []) issues.push(`网表新增 ${pin.designator}.${pin.pinNumber} → ${text(pin.net, '（空网络）')}`);
    for (const pin of netlist.removed || []) issues.push(`网表缺失 ${pin.designator}.${pin.pinNumber}`);
    for (const pin of netlist.changed || []) {
      issues.push(`网表变化 ${pin.designator}.${pin.pinNumber} ${text(pin.before, '（空）')} → ${text(pin.after, '（空）')}`);
    }
  }
  if (geom.available === true && geom.unchanged === false) {
    issues.push(`几何哈希已变化（改前 ${text(String(geom.beforeHash || '').slice(0, 12), '未采集')} → 改后 ${text(String(geom.hash || '').slice(0, 12), '未采集')}），需人工确认改动范围`);
  }
  if (issues.length) {
    for (const issue of issues) lines.push(`- ${issue}`);
  } else {
    lines.push('无');
  }
  lines.push('');

  return lines.join('\n');
}

module.exports = {
  renderEcoReport,
  collectUnverified,
  overallStatus,
  ercStatus,
  drcStatus,
  ratlineStatus,
  netlistStatus,
  bomStatus,
  geomStatus,
};
