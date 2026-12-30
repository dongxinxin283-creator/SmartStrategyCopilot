'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

require('../js/engine.js');
const UnifiedCausalEngine = globalThis.UnifiedCausalEngine;

function buildSampleEngine() {
    const engine = new UnifiedCausalEngine();
    const csv = [
        '\uFEFF月份,客单价,单位成本,销售费用,出口计费箱量,营业收入,营业成本,经营利润',
        '2025-01,100,60,30000,4000,400000,240000,130000',
        '2025-02,105,61,32000,4200,441000,256200,152800',
        '2025-03,110,62,34000,4400,484000,272800,177200',
        '2025-04,115,63,36000,4600,529000,289800,203200',
        '2025-05,120,64,38000,4800,576000,307200,230800',
        '2025-06,125,65,40000,5000,625000,325000,260000'
    ].join('\n');
    const parsed = engine.parseCSV(csv);
    engine.loadDataset(parsed.headers, parsed.rows, '月份', 'month');
    engine.northStarCol = '经营利润';
    engine.nodes = {
        '客单价': { type: 'leaf' },
        '单位成本': { type: 'leaf' },
        '销售费用': { type: 'leaf' },
        '出口计费箱量': { type: 'leaf' },
        '营业收入': { type: 'formula', formula: '客单价*出口计费箱量' },
        '营业成本': { type: 'formula', formula: '单位成本*出口计费箱量' },
        '经营利润': { type: 'formula', formula: '营业收入-营业成本-销售费用' }
    };
    return engine;
}

describe('UnifiedCausalEngine - 数据解析与指标树', () => {
    it('应正确解析含 BOM 的 CSV 并识别时间列与数值列', () => {
        const engine = buildSampleEngine();
        assert.equal(engine.timeCol, '月份');
        assert.equal(engine.timeGrain, 'month');
        assert.equal(engine.rawData.length, 6);
        assert.ok(engine.columns.some(c => c.name === '经营利润'));
    });

    it('应正确求值中文公式并检测循环依赖', () => {
        const engine = buildSampleEngine();
        const val = engine.evalFormula('营业收入-营业成本-销售费用', {
            '营业收入': 500000,
            '营业成本': 300000,
            '销售费用': 50000
        });
        assert.equal(val, 150000);

        assert.equal(engine.wouldCreateCycle('客单价', ['营业收入']), true);
        assert.equal(engine.wouldCreateCycle('营业收入', ['客单价', '出口计费箱量']), false);
    });
});

describe('UnifiedCausalEngine - 回归拟合与混合树推演', () => {
    it('多元 OLS 拟合应准确还原线性关系', () => {
        const engine = new UnifiedCausalEngine();
        const headers = ['月份', 'x1', 'x2', 'y'];
        const rows = [];
        for (let i = 1; i <= 10; i++) {
            const x1 = i * 10;
            const x2 = (i % 3) * 5 + 10;
            const y = 2 * x1 - 3 * x2 + 50;
            rows.push({ '月份': `2025-${String(i).padStart(2, '0')}`, x1, x2, y });
        }
        engine.loadDataset(headers, rows, '月份', 'month');
        const fit = engine.fitOLS('y', ['x1', 'x2']);
        assert.ok(fit.r2 > 0.9999);
        const pred = engine.predictFitted(fit, { x1: 100, x2: 20 });
        assert.ok(Math.abs(pred - 190) < 1e-6);
    });

    it('全树求值与边际归因之和应等于北极星总变动', () => {
        const engine = buildSampleEngine();
        const base = engine.evaluateTree({});
        const overrides = {
            '客单价': base.values['客单价'] * 1.1,
            '单位成本': base.values['单位成本'] * 1.05
        };
        const sim = engine.evaluateTree(overrides);
        const attr = engine.computeAttribution(overrides);
        const sumAttr = attr.factors.reduce((s, f) => s + f.value, 0);
        const actualDelta = sim.northStarValue - base.northStarValue;
        assert.ok(Math.abs(sumAttr - actualDelta) < 1e-4);
    });

    it('历史回测在确定性公式树上 MAPE 应接近 0', () => {
        const engine = buildSampleEngine();
        const bt = engine.evaluateBacktest();
        assert.equal(bt.validCount, 6);
        assert.ok(bt.mape < 1e-6);
    });

    it('GBDT 拟合应能捕捉非线性分段阈值并参与 fitAuto 选优', () => {
        const engine = new UnifiedCausalEngine();
        const headers = ['月份', '候诊时长', '随访率', '复诊率'];
        const rows = [];
        for (let i = 1; i <= 20; i++) {
            const wait = 10 + (i % 6) * 6; // 10..40
            const reach = 0.4 + (i % 4) * 0.15;
            // 分段阶跃阈值关系：候诊 > 25 分钟时复诊率显著下降
            const y = 0.55 + (wait > 25 ? -0.18 : 0.05) + (reach > 0.65 ? 0.12 : 0);
            rows.push({ '月份': `2025-${String(i).padStart(2, '0')}`, '候诊时长': wait, '随访率': reach, '复诊率': y });
        }
        engine.loadDataset(headers, rows, '月份', 'month');
        const res = engine.fitAuto('复诊率', ['候诊时长', '随访率'], 0.8);
        const gbdt = res.candidates.find(c => c.fitType === 'gbdt');
        assert.ok(gbdt);
        assert.ok(gbdt.r2 > 0.85);
        const predLowWait = engine.predictFitted(gbdt, { '候诊时长': 15, '随访率': 0.8 });
        const predHighWait = engine.predictFitted(gbdt, { '候诊时长': 38, '随访率': 0.45 });
        assert.ok(predLowWait > predHighWait);
    });

    it('computeFeatureVIF 应能识别高度共线性特征', () => {
        const engine = new UnifiedCausalEngine();
        const headers = ['月份', 'x1', 'x2', 'x3'];
        const rows = [];
        for (let i = 1; i <= 12; i++) {
            const x1 = i * 10;
            const x2 = x1 * 2 + (i % 2) * 0.1; // 与 x1 高度共线
            const x3 = ((i * 7) % 11) + 5;      // 相对独立
            rows.push({ '月份': `2025-${String(i).padStart(2, '0')}`, x1, x2, x3 });
        }
        engine.loadDataset(headers, rows, '月份', 'month');
        const vifs = engine.computeFeatureVIF(['x1', 'x2', 'x3']);
        const vx1 = vifs.find(v => v.feature === 'x1');
        const vx3 = vifs.find(v => v.feature === 'x3');
        assert.equal(vx1.highCollinearity, true);
        assert.equal(vx3.highCollinearity, false);
    });
});

describe('UnifiedCausalEngine - 目标反推 (Goal-Seek)', () => {
    it('单因子反推应精确达到目标北极星值', () => {
        const engine = buildSampleEngine();
        const base = engine.evaluateTree({});
        const target = base.northStarValue * 1.03;
        const res = engine.solveGoalSeekToTarget(target, '客单价');
        assert.equal(res.leafName, '客单价');
        assert.equal(res.hitBound, false);
        const check = engine.evaluateTree({ [res.leafName]: res.solvedVal });
        assert.ok(Math.abs(check.northStarValue - target) / Math.abs(target) < 1e-3);
    });

    it('多因子组合反推应返回可行方案并接近目标值', () => {
        const engine = buildSampleEngine();
        const base = engine.evaluateTree({});
        const target = base.northStarValue * 1.1;
        const res = engine.solveCombinedGoalSeek(target, 4);
        assert.equal(res.feasible, true);
        assert.ok(res.steps.length > 0);
        const check = engine.evaluateTree(res.overrides);
        assert.ok(Math.abs(check.northStarValue - target) / Math.abs(target) < 0.01);
    });

    it('业务约束与刚性锁定应生效（跳过锁定指标并遵守自定义上下限）', () => {
        const engine = buildSampleEngine();
        const base = engine.evaluateTree({});
        const target = base.northStarValue * 1.05;
        const constraints = {
            locked: { '客单价': true, '出口计费箱量': true },
            bounds: { '单位成本': { min: 350, max: 380 } }
        };
        const allRes = engine.solveAllGoalSeekToTarget(target, constraints);
        assert.equal(allRes.some(r => r.leafName === '客单价'), false);
        assert.equal(allRes.some(r => r.leafName === '出口计费箱量'), false);

        const combRes = engine.solveCombinedGoalSeek(target, 4, constraints);
        assert.equal(combRes.overrides['客单价'], undefined);
        assert.equal(combRes.overrides['出口计费箱量'], undefined);
        if (combRes.overrides['单位成本'] !== undefined) {
            assert.ok(combRes.overrides['单位成本'] >= 350 && combRes.overrides['单位成本'] <= 380);
        }
    });
});
