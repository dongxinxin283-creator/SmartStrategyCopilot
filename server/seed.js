'use strict';
// 首次启动：把内置案例写入数据库（数据源复用前端案例定义，保证离线/在线一致）
global.window = global;
global.localStorage = global.localStorage || { getItem() { return null; }, setItem() {}, removeItem() {} };
require('../js/engine.js');
require('../js/agent/knowledge.js');
require('../js/agent/llmClient.js');
require('../js/aiAgent.js');
require('../js/dupontCase.js');
require('../js/cases.js');
require('../js/routeCases.js');
const { db } = require('./db');
const UnifiedCausalEngine = global.UnifiedCausalEngine;
const UnifiedAIAgent = global.UnifiedAIAgent;

function fmtNum(v, decimals = 1) {
    if (v === null || v === undefined || isNaN(v)) return '0';
    return Number(v).toLocaleString('zh-CN', { minimumFractionDigits: 0, maximumFractionDigits: decimals });
}
function fmtSign(v, decimals = 2) {
    const n = Number(v);
    if (isNaN(n)) return '-';
    return (n >= 0 ? '+' : '') + fmtNum(n, decimals);
}
function getNote(engine, col) {
    const meta = engine.metricMeta?.[col];
    if (meta && meta.note !== undefined) return meta.note;
    const node = engine.nodes[col];
    return (node && node.note) || '';
}
// 与前端一致的按单位格式化（比率型显示为 %）
function fmtCol(engine, val, col) {
    const u = String(getNote(engine, col) || '').trim();
    const isPct = /[%％]|百分比|百分数/.test(u);
    if (isPct) {
        if (val === undefined || val === null || isNaN(val)) return '-';
        const n = Number(val);
        return (Math.abs(n) <= 1.5 ? n * 100 : n).toFixed(1) + '%';
    }
    const base = fmtNum(val, 2);
    return u ? base + ' ' + u : base;
}
function fmtNsV(engine, val) { return fmtCol(engine, val, engine.northStarCol); }
function fmtNsD(engine, val) {
    const note = String(getNote(engine, engine.northStarCol) || '');
    if (typeof val === 'number' && isFinite(val) && /[%％]|百分比|百分数/.test(note)) {
        const pct = Math.abs(val) <= 1.5 ? val * 100 : val;
        return (pct >= 0 ? '+' : '') + pct.toFixed(1) + ' 个百分点';
    }
    return (val >= 0 ? '+' : '') + fmtNum(val);
}
function getDistinctTimes(engine) {
    const seen = new Set(), labels = [];
    engine.rawData.forEach(r => { const t = String(r[engine.timeCol] ?? '').trim(); if (t && !seen.has(t)) { seen.add(t); labels.push(t); } });
    return labels;
}
function evalPeriod(engine, label) {
    const rows = engine.rawData.filter(r => String(r[engine.timeCol] ?? '').trim() === label);
    const tmp = new UnifiedCausalEngine();
    tmp.loadDataset(engine.allHeaders.slice(), rows, engine.timeCol, engine.timeGrain);
    tmp.metricMeta = JSON.parse(JSON.stringify(engine.metricMeta || {}));
    tmp.northStarCol = engine.northStarCol;
    tmp.nodes = {};
    engine.columns.forEach(c => { const n = engine.nodes[c.name]; tmp.nodes[c.name] = n ? JSON.parse(JSON.stringify(n)) : { type: 'leaf' }; });
    return tmp.evaluateTree({});
}
function buildTreeLevels(engine, rootCol) {
    const levels = [];
    const visited = new Set();
    let current = [rootCol];
    while (current.length > 0) {
        levels.push(current);
        current.forEach(c => visited.add(c));
        const nextSet = new Set();
        current.forEach(col => {
            const node = engine.nodes[col];
            if (!node || node.type === 'leaf') return;
            const deps = node.type === 'formula'
                ? engine.extractFormulaDeps(node.formula)
                : (node.fit ? node.fit.featureCols : []);
            deps.forEach(d => { if (!visited.has(d)) nextSet.add(d); });
        });
        current = Array.from(nextSet);
    }
    return levels;
}
function semClass(engine, col, delta) {
    if (Math.abs(delta) <= 1e-4) return 'muted';
    const isNeg = engine.isNegativeMetric(col);
    if (isNeg) return delta < 0 ? 'good' : 'bad';
    return delta > 0 ? 'good' : 'bad';
}
function nsSem(engine, delta) {
    if (Math.abs(delta) <= 1e-4) return 'muted';
    const nsNeg = engine.getMetricPolarity(engine.northStarCol) === 'negative' || engine.isNegativeMetric(engine.northStarCol);
    if (nsNeg) return delta < 0 ? 'good' : 'bad';
    return delta > 0 ? 'good' : 'bad';
}

// 为 seed 案例生成三类经营测算报告（周期对比 / 参数联动 / 目标反推），格式与页面版一致
function generateReports(engine, caseDef, tsId, now) {
    const reports = [];
    const nsName = engine.northStarCol;
    const title = caseDef.title || caseDef.name;
    const baseNS = engine.evaluateTree({}).northStarValue;

    // 1. 周期变动对比
    try {
        const periods = getDistinctTimes(engine);
        if (periods.length >= 2) {
            const baseLabel = periods[periods.length - 2], compLabel = periods[periods.length - 1];
            const base = evalPeriod(engine, baseLabel), comp = evalPeriod(engine, compLabel);
            const leaves = engine.getLeafColumns();
            const baseOv = {}, compOv = {};
            leaves.forEach(l => { baseOv[l] = typeof base.values[l] === 'number' ? base.values[l] : 0; compOv[l] = typeof comp.values[l] === 'number' ? comp.values[l] : 0; });
            const attr = engine.computeAttributionBetween(baseOv, compOv);
            const delta = comp.northStarValue - base.northStarValue;
            const pct = Math.abs(base.northStarValue) > 1e-6 ? (delta / Math.abs(base.northStarValue)) * 100 : null;
            const levelNames = ['顶层', '一级分类', '二级分类', '三级分类', '四级分类'];
            const levels = buildTreeLevels(engine, nsName);
            const levelOf = {};
            levels.forEach((cols, lvlIdx) => { cols.forEach(col => { levelOf[col] = levelNames[lvlIdx] || `${lvlIdx}级分类`; }); });

            const drivers = (attr.factors || []).map(f => {
                const b = typeof baseOv[f.name] === 'number' ? baseOv[f.name] : 0;
                const c = typeof compOv[f.name] === 'number' ? compOv[f.name] : 0;
                const d = c - b;
                const p = Math.abs(b) > 1e-6 ? (d / Math.abs(b)) * 100 : null;
                return {
                    name: f.name,
                    level: levelOf[f.name] || '底层输入',
                    b, c, d, p,
                    value: f.value,
                    contribPct: Math.abs(base.northStarValue) > 1e-6 ? (f.value / Math.abs(base.northStarValue)) * 100 : null,
                    move: d > 1e-9 ? '上升' : (d < -1e-9 ? '下降' : '持平')
                };
            });
            const byPct = (a, b) => Math.abs(b.contribPct || 0) - Math.abs(a.contribPct || 0);
            const favorable = drivers.filter(f => f.value >= 0).sort(byPct);
            const adverse = drivers.filter(f => f.value < 0).sort(byPct);
            const sign = delta >= 0 ? '+' : '';
            const dirWord = delta >= 0 ? '上升' : '下降';
            const deltaToken = nsSem(engine, delta);
            const deltaText = `::${deltaToken}[${sign}${fmtNsV(engine, delta)}${pct !== null ? `（${sign}${pct.toFixed(1)}%）` : ''}]`;

            let conclusion = `${nsName}${dirWord} ${deltaText}。`;
            if (favorable[0]) conclusion += ` 最大利好因素是「${favorable[0].name}」，贡献 ::good[${fmtNsD(engine, favorable[0].value)}]；`;
            if (adverse[0]) conclusion += ` 最大利空因素是「${adverse[0].name}」，影响 ::bad[${fmtNsD(engine, adverse[0].value)}]。`;
            if (favorable.length === 0 && adverse.length === 0) conclusion += ' 两个周期底层参数没有明显变化。';

            const driverTable = (list, token) => {
                if (list.length === 0) return '无。\n\n';
                let t = `| 指标 | 层级 | 指标变化 | 对${nsName}贡献 | 贡献占比 |\n|---|---|---|---|---|\n`;
                list.slice(0, 10).forEach(f => {
                    const moveTxt = `${f.move} ${f.d >= 0 ? '+' : ''}${fmtNum(f.d)}${f.p !== null ? `（${f.d >= 0 ? '+' : ''}${f.p.toFixed(1)}%）` : ''}`;
                    const cSign = f.value >= 0 ? '+' : '';
                    const cpTxt = f.contribPct !== null ? `${cSign}${f.contribPct.toFixed(1)}%` : '-';
                    t += `| ${f.name} | ${f.level} | ${moveTxt} | ::${token}[${fmtNsD(engine, f.value)}] | ::${token}[${cpTxt}] |\n`;
                });
                return t + '\n';
            };

            let md = `# 周期变动对比报告\n\n`
                + `- 指标：${nsName}\n`
                + `- 基准周期：${baseLabel}（1 期）\n`
                + `- 对比周期：${compLabel}（1 期）\n`
                + `- 基准值：${fmtNsV(engine, base.northStarValue)}\n`
                + `- 对比值：${fmtNsV(engine, comp.northStarValue)}\n`
                + `- 变动：${sign}${fmtNsV(engine, delta)}${pct !== null ? `（${sign}${pct.toFixed(1)}%）` : ''}\n\n`
                + `**核心结论：** ${conclusion}\n\n`
                + `## 利好因素（推高${nsName}）\n\n`
                + driverTable(favorable, 'good')
                + `## 利空因素（拉低${nsName}）\n\n`
                + driverTable(adverse, 'bad')
                + `## 指标明细（按层级）\n\n`
                + `| 层级 | 指标名称 | 基准周期 | 对比周期 | 差额 | 百分比 |\n|---|---|---|---|---|---|\n`;

            levels.forEach((cols, lvlIdx) => {
                const lvlLabel = levelNames[lvlIdx] || `${lvlIdx}级分类`;
                cols.forEach(col => {
                    const b = typeof base.values[col] === 'number' ? base.values[col] : 0;
                    const c = typeof comp.values[col] === 'number' ? comp.values[col] : 0;
                    const d = c - b;
                    const p = Math.abs(b) > 1e-6 ? (d / Math.abs(b)) * 100 : null;
                    const tok = semClass(engine, col, d);
                    const dTxt = `${d >= 0 ? '+' : ''}${fmtCol(engine, d, col)}`;
                    const pTxt = p !== null ? `${d >= 0 ? '+' : ''}${p.toFixed(1)}%` : '-';
                    const lvlToken = `::lvl${Math.min(lvlIdx, 4)}[${lvlLabel}]`;
                    md += `| ${lvlToken} | ${col} | ${fmtCol(engine, b, col)} | ${fmtCol(engine, c, col)} | ::${tok}[${dTxt}] | ::${tok}[${pTxt}] |\n`;
                });
            });
            md += `\n> 颜色说明：红色 = 利好，绿色 = 利空；贡献占比 = 该指标贡献 ÷ 基准${nsName}值。\n`;
            reports.push({ id: 'rp_seed_' + caseDef.id + '_period', name: `周期变动对比 ${baseLabel} → ${compLabel}`, createdAt: now, type: 'period', treeSchemeId: tsId, treeSchemeName: caseDef.tree.name, backtrack: { baseLabel, compLabel }, markdown: md });
        }
    } catch (e) { console.error('[seed·周期报告]', e.message); }

    // 2. 参数联动测算（复用页面同一生成器，保证与页面上生成的一致）
    try {
        const baseVals = engine.getBaseValues();
        const rawScenarios = (Array.isArray(caseDef.autoScenarios) && caseDef.autoScenarios.length)
            ? caseDef.autoScenarios
            : [
                { col: '营业收入', ratio: 1.05 },
                { col: '营业成本', ratio: 0.95 },
                { col: '销售费用', ratio: 0.90 }
            ];
        const scenarios = rawScenarios.filter(sc => baseVals[sc.col] !== undefined && baseVals[sc.col] !== null);
        if (scenarios.length > 0) {
            const schemes = scenarios.map((sc, i) => ({
                name: '情景' + (i + 1),
                overrides: { [sc.col]: baseVals[sc.col] * sc.ratio },
                savedAt: ''
            }));
            const aiAgent = new UnifiedAIAgent();
            const md = aiAgent.generateExecutiveReport(engine, {}, schemes);
            reports.push({ id: 'rp_seed_' + caseDef.id + '_sim', name: `参数联动测算 · ${caseDef.tree.name} · ${scenarios.length}个情景`, createdAt: now, type: 'sim', treeSchemeId: tsId, treeSchemeName: caseDef.tree.name, backtrack: { schemes: schemes.map(s => ({ name: s.name, overrides: s.overrides })) }, markdown: md });
        }
    } catch (e) { console.error('[seed·情景报告]', e.message); }

    // 3. 目标达标反推（与页面 saveGoalSeekReport 结构一致）
    try {
        const target = baseNS * 1.05;
        const gap = target - baseNS;
        const gapPct = Math.abs(baseNS) > 1e-6 ? (gap / Math.abs(baseNS)) * 100 : null;
        const sign = gap >= 0 ? '+' : '';
        const results = engine.solveAllGoalSeekToTarget(target);
        const combined = engine.solveCombinedGoalSeek(target);
        const steps = (combined && combined.steps) ? combined.steps.slice().sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution)) : [];

        let md = `# 目标达标反推报告 · ${nsName}\n\n`;
        md += `## 一、核心结论\n\n`;
        md += `当前 ${nsName} **${fmtNsV(engine, baseNS)}**，目标 **${fmtNsV(engine, target)}**，距离目标还差 **${fmtNsD(engine, gap)}**${gapPct !== null ? `（${sign}${gapPct.toFixed(1)}%）` : ''}。\n\n`;
        if (steps.length > 0) {
            const actionsDesc = steps.map(s => {
                const dir = s.change >= 0 ? '提升' : '降低';
                const pct = Math.abs(s.changePct || 0).toFixed(1);
                const absTxt = fmtCol(engine, Math.abs(s.change), s.leafName);
                const tok = semClass(engine, s.leafName, s.change);
                return `${s.leafName} ::${tok}[${dir} ${absTxt}（${s.change >= 0 ? '+' : '-'}${pct}%）]`;
            }).join('、');
            md += `为达成目标，需优化 **${steps.length} 项指标**：${actionsDesc}。\n\n`;
            md += combined.feasible
                ? `按此组合调整后，${nsName} 可达到 **${fmtNsV(engine, combined.achievedNS)}**，**可以达到目标**。\n\n`
                : `在现有可行区间内，组合调整最多达到 **${fmtNsV(engine, combined.achievedNS)}**，仍差 **${fmtNsD(engine, combined.remaining)}**，**无法完全达标**，需要放宽参数边界或下调目标。\n\n`;
        } else {
            md += `建议参考下方单项反推结果，评估达标可行性。\n\n`;
        }

        if (steps.length > 0) {
            md += `## 二、达成目标需要做什么\n\n`;
            md += `为达成目标，建议按以下优先级优化指标：\n\n`;
            md += `| 优先级 | 指标 | 当前水平 | 需调整到 | 调整幅度 | 变动比例 | 对目标贡献 |\n|---|---|---|---|---|---|---|\n`;
            steps.slice(0, 10).forEach((s, i) => {
                const sSign = s.change >= 0 ? '+' : '';
                const pSign = s.changePct !== null && s.changePct >= 0 ? '+' : '';
                const tok = semClass(engine, s.leafName, s.change);
                const contribSem = nsSem(engine, s.contribution);
                md += `| ${i + 1} | ${s.leafName} | ${fmtNum(s.baseVal)} | ${fmtNum(s.solvedVal)} | ::${tok}[${sSign}${fmtNum(s.change)}] | ::${tok}[${s.changePct !== null ? `${pSign}${s.changePct.toFixed(1)}%` : '-'}] | ::${contribSem}[${fmtNsD(engine, s.contribution)}] |\n`;
            });
            md += `\n`;
        }

        if (results && results.length > 0) {
            const reachable = results.filter(r => r.reachable);
            md += `## 三、单项反推参考\n\n`;
            md += `共 ${results.length} 个可调项，其中 **${reachable.length} 个单项可达**，其余触及边界（需要组合调整）。\n\n`;
            md += `| 指标 | 当前基准值 | 单项需达到 | 调整幅度 | 变动比例 | 可行性 |\n|---|---|---|---|---|---|\n`;
            results.forEach(r => {
                const s = r.change >= 0 ? '+' : '';
                const ps = r.changePct >= 0 ? '+' : '';
                const tok = semClass(engine, r.leafName, r.change);
                md += `| ${r.leafName} | ${fmtNum(r.baseVal)} | ${fmtNum(r.solvedVal)} | ::${tok}[${s}${fmtNum(r.change)}] | ::${tok}[${ps}${r.changePct.toFixed(1)}%] | ${r.reachable ? '可达' : `触及边界（覆盖 ${(r.coverage !== undefined ? r.coverage * 100 : 0).toFixed(1)}%）`} |\n`;
            });
            md += `\n`;
        }

        md += `\n> 颜色说明：红色 = 利好，绿色 = 利空。\n`;
        const targetLabel = gapPct !== null ? `${sign}${gapPct.toFixed(1)}%` : fmtNsV(engine, target);
        reports.push({ id: 'rp_seed_' + caseDef.id + '_goal', name: `目标达标反推 · ${nsName} ${targetLabel}`, createdAt: now, type: 'goal', treeSchemeId: tsId, treeSchemeName: caseDef.tree.name, backtrack: { targetVal: target }, markdown: md });
    } catch (e) { console.error('[seed·目标报告]', e.message); }

    return reports;
}

function buildEngineForCase(caseDef) {
    const engine = new UnifiedCausalEngine();
    const rows = caseDef.rowsAreArrays
        ? caseDef.rows.map(r => { const o = {}; caseDef.headers.forEach((h, i) => { o[h] = r[i]; }); return o; })
        : caseDef.rows;
    engine.loadDataset(caseDef.headers, rows, caseDef.timeCol, caseDef.timeGrain);
    engine.northStarCol = caseDef.tree.northStarCol;
    engine.metricMeta = JSON.parse(JSON.stringify(caseDef.columnMeta || {}));
    engine.nodes = {};
    Object.keys(caseDef.tree.nodes || {}).forEach(col => {
        const node = caseDef.tree.nodes[col];
        if (node.type === 'fitted' && node.fitSpec) {
            let fit;
            if (node.fitSpec.fitType === 'auto') {
                fit = engine.fitAuto(col, node.fitSpec.featureCols, node.fitSpec.trainRatio ?? 0.8);
            } else {
                fit = engine.fitWithType(col, node.fitSpec.featureCols, node.fitSpec.fitType);
            }
            engine.nodes[col] = { type: 'fitted', fit, polarity: node.polarity || 'positive' };
        } else {
            engine.nodes[col] = JSON.parse(JSON.stringify(node));
        }
    });
    engine.columns.forEach(c => { if (!engine.nodes[c.name]) engine.nodes[c.name] = { type: 'leaf' }; });
    return { engine, rows };
}

function buildDatasetFromCase(caseDef, idx) {
    const { engine, rows } = buildEngineForCase(caseDef);
    const now = new Date().toLocaleString('zh-CN', { hour12: false });
    const tsId = 'ts_seed_' + idx;
    const dsId = 'ds_seed_' + idx;
    return {
        id: dsId,
        name: caseDef.name,
        category: caseDef.category || '',
        headers: caseDef.headers,
        rows,
        timeCol: engine.timeCol,
        timeGrain: engine.timeGrain,
        northStarCol: engine.northStarCol,
        columnMeta: JSON.parse(JSON.stringify(caseDef.columnMeta || {})),
        nodes: JSON.parse(JSON.stringify(engine.nodes)),
        treeSchemes: [{
            id: tsId, name: caseDef.tree.name, mode: caseDef.tree.mode || 'formula',
            northStarCol: caseDef.tree.northStarCol, nodes: JSON.parse(JSON.stringify(engine.nodes)),
            progressIdx: 4, updatedAt: now
        }],
        activeTreeSchemeId: tsId,
        schemes: [],
        savedReports: generateReports(engine, caseDef, tsId, now),
        isBuiltin: true,
        autoScenarios: Array.isArray(caseDef.autoScenarios) ? caseDef.autoScenarios : [],
        updatedAt: now
    };
}

function getSeededCases() {
    const cases = [];
    if (global.DUPONT_CASE) cases.push(global.DUPONT_CASE);
    if (global.ROUTE_COMP_CASE) cases.push(global.ROUTE_COMP_CASE);
    if (global.ROUTE_FIT_CASE) cases.push(global.ROUTE_FIT_CASE);
    if (Array.isArray(global.EXTRA_ZHICE_CASES)) {
        global.EXTRA_ZHICE_CASES.forEach(c => cases.push(c));
    }
    return cases;
}

function seed() {
    const existingRow = db.prepare('SELECT active_dataset_id, datasets FROM workspace WHERE id = 1').get();
    let existingDatasets = [];
    if (existingRow && existingRow.datasets) {
        try {
            const parsed = JSON.parse(existingRow.datasets);
            if (Array.isArray(parsed)) existingDatasets = parsed;
        } catch (e) {}
    }
    const existingNames = new Set(existingDatasets.map(d => d && d.name));
    const cases = getSeededCases();
    const added = [];
    cases.forEach((c, i) => {
        if (!existingNames.has(c.name)) {
            added.push(buildDatasetFromCase(c, i + 1));
        }
    });
    if (added.length === 0) return 0;

    const merged = existingDatasets.concat(added);
    const activeId = (existingRow && existingRow.active_dataset_id) || merged[0].id;
    db.prepare(`INSERT INTO workspace (id, active_dataset_id, datasets, updated_at) VALUES (1, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET active_dataset_id=excluded.active_dataset_id, datasets=excluded.datasets, updated_at=excluded.updated_at`)
        .run(activeId, JSON.stringify(merged), new Date().toISOString());
    return added.length;
}

// 检测历史数据里是否混入了 UTF-8 解码损坏字符（U+FFFD，网络分块边界切碎中文所导致）。
function hasCorruption(v) {
    if (typeof v === 'string') return v.indexOf(String.fromCharCode(0xFFFD)) >= 0;
    if (Array.isArray(v)) return v.some(hasCorruption);
    if (v && typeof v === 'object') return Object.keys(v).some(k => hasCorruption(k) || hasCorruption(v[k]));
    return false;
}

// 自愈：如果工作区内置案例的数据被 UTF-8 分块解码损坏，用本地原始案例重建这些内置案例，
// 保留用户自建的数据集与其余工作区状态。返回修复的数据集数量。
function healCorruptedData() {
    const row = db.prepare('SELECT datasets FROM workspace WHERE id = 1').get();
    if (!row || !row.datasets) return 0;
    let datasets;
    try { datasets = JSON.parse(row.datasets); } catch (e) { return 0; }
    if (!Array.isArray(datasets) || !datasets.length) return 0;
    if (!datasets.some(hasCorruption)) return 0;

    const freshById = {};
    getSeededCases().forEach((c, i) => { const d = buildDatasetFromCase(c, i + 1); freshById[d.id] = d; });
    if (!Object.keys(freshById).length) return 0;

    let healed = 0;
    const next = datasets.map(d => {
        if (freshById[d.id] && hasCorruption(d)) { healed++; return freshById[d.id]; }
        return d;
    });
    if (!healed) return 0;
    db.prepare('UPDATE workspace SET datasets = ?, updated_at = ? WHERE id = 1')
        .run(JSON.stringify(next), new Date().toISOString());
    return healed;
}

// 刷新内置案例（仅替换内置案例，保留用户自建数据集）
function refreshBuiltinCases() {
    const existingRow = db.prepare('SELECT active_dataset_id, datasets FROM workspace WHERE id = 1').get();
    let existingDatasets = [];
    if (existingRow && existingRow.datasets) {
        try {
            const parsed = JSON.parse(existingRow.datasets);
            if (Array.isArray(parsed)) existingDatasets = parsed;
        } catch (e) {}
    }
    const userDatasets = existingDatasets.filter(d => d && !d.isBuiltin && !String(d.id || '').startsWith('ds_seed_'));
    const freshBuiltins = getSeededCases().map((c, i) => buildDatasetFromCase(c, i + 1));
    const merged = freshBuiltins.concat(userDatasets);
    const activeId = (merged[0] && merged[0].id) || null;
    db.prepare(`INSERT INTO workspace (id, active_dataset_id, datasets, updated_at) VALUES (1, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET active_dataset_id=excluded.active_dataset_id, datasets=excluded.datasets, updated_at=excluded.updated_at`)
        .run(activeId, JSON.stringify(merged), new Date().toISOString());
    return freshBuiltins.length;
}

if (require.main === module) {
    if (process.argv.includes('--refresh')) {
        const n = refreshBuiltinCases();
        console.log('已刷新 ' + n + ' 个最新内置案例（含指标体系与预生成报告）');
    } else {
        const n = seed();
        console.log(n > 0 ? ('已写入 ' + n + ' 个内置案例到数据库') : '数据库已有数据，跳过 seed');
    }
}

module.exports = { seed, refreshBuiltinCases, healCorruptedData, buildEngineForCase, generateReports };
if (require.main === module) {
    const healed = healCorruptedData();
    if (healed > 0) console.log(`已自愈 ${healed} 个被 UTF-8 分块损坏的内置案例`);
    const n = seed();
    console.log(n > 0 ? `已写入 ${n} 个内置案例到数据库` : '已有数据，跳过 seed');
}
