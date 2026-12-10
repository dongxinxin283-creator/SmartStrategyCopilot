/** 业务试点 + 混合模型 案例（杜邦案例在 dupontCase.js 中） */
(function (global) {
    'use strict';
    var pad2 = function (n) { return String(n).padStart(2, "0"); };

    // 业务试点：经营利润（纯公式）
    var bizHeaders = ['月份', '营业收入', '营业成本', '销售费用', '管理费用', '经营利润'];
    var bizRows = [];
    var bizRev = [820, 860, 910, 940, 990, 1040, 1080, 1130, 1180, 1220, 1270, 1330, 1380, 1430, 1490, 1540, 1600, 1660, 1720, 1790, 1850, 1920, 1990, 2060];
    for (var i = 0; i < 24; i++) {
        var rev = bizRev[i];
        var cost = Math.round(rev * (0.58 + (i % 3) * 0.012));
        var sale = Math.round(rev * (0.10 + (i % 4) * 0.005));
        var admin = Math.round(rev * (0.07 + (i % 2) * 0.008));
        bizRows.push({ '月份': (2019 + Math.floor(i / 12)) + '-' + pad2((i % 12) + 1), '营业收入': rev, '营业成本': cost, '销售费用': sale, '管理费用': admin, '经营利润': rev - cost - sale - admin });
    }
    var bizMeta = { '营业收入': { aggType: 'sum', polarity: 'positive', note: '万元' }, '营业成本': { aggType: 'sum', polarity: 'negative', note: '万元' }, '销售费用': { aggType: 'sum', polarity: 'negative', note: '万元' }, '管理费用': { aggType: 'sum', polarity: 'negative', note: '万元' }, '经营利润': { aggType: 'sum', polarity: 'positive', note: '万元' } };
    var bizNodes = {};
    bizHeaders.forEach(function (h) { if (h !== '月份') bizNodes[h] = { type: 'leaf' }; });
    bizNodes['经营利润'] = { type: 'formula', formula: '营业收入-营业成本-销售费用-管理费用', polarity: 'positive' };

    // 混合模型：出口计费箱量拟合 + 其余公式
    var hybHeaders = ['月份', '客单价', '单位成本', '销售费用', '出口计费箱量', '营业收入', '营业成本', '经营利润'];
    var hybRows = [];
    for (var j = 0; j < 24; j++) {
        var price = 100 + j * 2 + (j % 3) * 3;
        var unitCost = 62 + j + (j % 2) * 2;
        var mkt = 30000 + j * 1200 + (j % 5) * 400;
        var noise = ((j * 37) % 401) - 200;
        var volume = Math.round(8000 - 40 * price + 0.6 * mkt + noise);
        hybRows.push({ '月份': (2019 + Math.floor(j / 12)) + '-' + pad2((j % 12) + 1), '客单价': price, '单位成本': unitCost, '销售费用': mkt, '出口计费箱量': volume, '营业收入': price * volume, '营业成本': unitCost * volume, '经营利润': price * volume - unitCost * volume - mkt });
    }
    var hybMeta = { '客单价': { aggType: 'mean', polarity: 'positive', note: '元' }, '单位成本': { aggType: 'mean', polarity: 'negative', note: '元' }, '销售费用': { aggType: 'sum', polarity: 'negative', note: '元' }, '出口计费箱量': { aggType: 'sum', polarity: 'positive', note: '箱' }, '营业收入': { aggType: 'sum', polarity: 'positive', note: '元' }, '营业成本': { aggType: 'sum', polarity: 'negative', note: '元' }, '经营利润': { aggType: 'sum', polarity: 'positive', note: '元' } };
    var hybNodes = {};
    hybHeaders.forEach(function (h) { if (h !== '月份') hybNodes[h] = { type: 'leaf' }; });
    hybNodes['营业收入'] = { type: 'formula', formula: '客单价*出口计费箱量', polarity: 'positive' };
    hybNodes['营业成本'] = { type: 'formula', formula: '单位成本*出口计费箱量', polarity: 'negative' };
    hybNodes['经营利润'] = { type: 'formula', formula: '营业收入-营业成本-销售费用', polarity: 'positive' };
    hybNodes['出口计费箱量'] = { type: 'fitted', fitSpec: { featureCols: ['客单价', '销售费用'], fitType: 'linear' } };

    global.BIZ_PILOT_CASE = { id: 'bizPilot', title: '业务试点', tag: '纯公式', desc: '航线效益式的收入成本拆解，快速上手', name: '业务试点·经营利润', timeCol: '月份', timeGrain: 'month', headers: bizHeaders, rows: bizRows, columnMeta: bizMeta, tree: { name: '经营利润拆解体系', mode: 'formula', northStarCol: '经营利润', nodes: bizNodes } };
    global.HYBRID_CASE = { id: 'hybrid', title: '混合模型', tag: '公式+拟合', desc: '公式与拟合混合建模，出口计费箱量由数据拟合', name: '混合模型·经营利润', timeCol: '月份', timeGrain: 'month', headers: hybHeaders, rows: hybRows, columnMeta: hybMeta, tree: { name: '经营利润混合体系', mode: 'formula_first', northStarCol: '经营利润', nodes: hybNodes } };
})(window);
