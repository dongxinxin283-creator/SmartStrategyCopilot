/**
 * 智策 Copilot · 跨行业内置案例库（金融与商业 / 医疗与健康 / 教育与文创 / 运营与供应链）
 * 涵盖三类建模形态：纯公式（formula）、纯拟合（fitted）、公式+拟合（formula_first）
 */
(function (global) {
    'use strict';
    var pad2 = function (n) { return String(n).padStart(2, '0'); };
    var ym = function (idx, startYear) {
        var y = (startYear || 2025) + Math.floor(idx / 12);
        return y + '-' + pad2((idx % 12) + 1);
    };
    var ymd = function (idx, startYear) {
        var d = new Date(Date.UTC(startYear || 2026, 0, 1 + idx));
        return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
    };
    var yw = function (idx, startYear) {
        var y = (startYear || 2026) + Math.floor(idx / 52);
        return y + '-W' + pad2((idx % 52) + 1);
    };

    function makeCase(cfg) {
        var grain = cfg.timeGrain || 'month';
        var defaultTimeCol = grain === 'day' ? '日期' : (grain === 'week' ? '周次' : '月份');
        var timeCol = cfg.timeCol || defaultTimeCol;
        var rows = [];
        for (var i = 0; i < (cfg.periods || 18); i++) {
            var row = {};
            row[timeCol] = grain === 'day'
                ? ymd(i, cfg.startYear || 2026)
                : (grain === 'week' ? yw(i, cfg.startYear || 2026) : ym(i, cfg.startYear || 2025));
            Object.assign(row, cfg.genRow(i));
            rows.push(row);
        }
        var headers = [timeCol].concat(Object.keys(cfg.meta));
        var nodes = {};
        Object.keys(cfg.meta).forEach(function (h) { nodes[h] = { type: 'leaf' }; });
        Object.assign(nodes, cfg.nodes || {});
        return {
            id: cfg.id,
            category: cfg.category,
            title: cfg.title,
            tag: cfg.tag,
            desc: cfg.desc,
            name: cfg.name,
            timeCol: timeCol,
            timeGrain: grain,
            headers: headers,
            rows: rows,
            columnMeta: cfg.meta,
            tree: {
                name: cfg.treeName || (cfg.title + '体系'),
                mode: cfg.mode,
                northStarCol: cfg.northStarCol,
                nodes: nodes
            }
        };
    }

    // 1. 出口箱量弹性预测（航运与物流 · 公式+拟合）
    var hybridCase = makeCase({
        id: 'hybrid', category: '航运与物流', title: '出口箱量弹性预测', tag: '公式+拟合',
        desc: '公式与拟合混合建模，测算运价与营销投入对出口计费箱量的弹性拉动',
        name: '航运与物流·箱量弹性预测', startYear: 2024, periods: 24, mode: 'formula_first', northStarCol: '经营利润',
        meta: {
            '客单价': { aggType: 'mean', polarity: 'positive', note: '元' },
            '单位成本': { aggType: 'mean', polarity: 'negative', note: '元' },
            '销售费用': { aggType: 'sum', polarity: 'negative', note: '元' },
            '出口计费箱量': { aggType: 'sum', polarity: 'positive', note: '箱' },
            '营业收入': { aggType: 'sum', polarity: 'positive', note: '元' },
            '营业成本': { aggType: 'sum', polarity: 'negative', note: '元' },
            '经营利润': { aggType: 'sum', polarity: 'positive', note: '元' }
        },
        genRow: function (j) {
            var price = 100 + j * 2 + (j % 3) * 3;
            var unitCost = 62 + j + (j % 2) * 2;
            var mkt = 30000 + j * 1200 + (j % 5) * 400;
            var vol = Math.round(8000 - 40 * price + 0.6 * mkt + (((j * 37) % 401) - 200));
            return { '客单价': price, '单位成本': unitCost, '销售费用': mkt, '出口计费箱量': vol, '营业收入': price * vol, '营业成本': unitCost * vol, '经营利润': price * vol - unitCost * vol - mkt };
        },
        nodes: {
            '出口计费箱量': { type: 'fitted', fitSpec: { featureCols: ['客单价', '销售费用'], fitType: 'linear' } },
            '营业收入': { type: 'formula', formula: '客单价*出口计费箱量' },
            '营业成本': { type: 'formula', formula: '单位成本*出口计费箱量' },
            '经营利润': { type: 'formula', formula: '营业收入-营业成本-销售费用' }
        }
    });

    // 2. 零售增长与营销ROI（商业与营销 · 按日 · 公式+拟合）
    var retailRoiCase = makeCase({
        id: 'retailRoi', category: '商业与营销', title: '零售增长与营销ROI', tag: '公式+拟合',
        desc: '按日监控流量×转化×客单价闭环，自动拟合营销与折扣对转化率的边际效应',
        name: '商业与营销·零售增长ROI', timeGrain: 'day', periods: 24, mode: 'formula_first', northStarCol: '净收益',
        meta: {
            '访客数': { aggType: 'sum', polarity: 'positive', note: '人次' },
            '营销投入': { aggType: 'sum', polarity: 'negative', note: '千元' },
            '折扣力度': { aggType: 'mean', polarity: 'neutral', note: '比例' },
            '客单价': { aggType: 'mean', polarity: 'positive', note: '元' },
            '毛利率': { aggType: 'mean', polarity: 'positive', note: '比例' },
            '履约成本': { aggType: 'sum', polarity: 'negative', note: '元' },
            '转化率': { aggType: 'mean', polarity: 'positive', note: '比例' },
            'GMV': { aggType: 'sum', polarity: 'positive', note: '元' },
            '营业毛利': { aggType: 'sum', polarity: 'positive', note: '元' },
            '净收益': { aggType: 'sum', polarity: 'positive', note: '元' }
        },
        genRow: function (r) {
            var mkt = 12 + r * 1.8 + (r % 3) * 1.5;
            var disc = 0.05 + (r % 4) * 0.025;
            var vis = Math.round(18000 + mkt * 320 + (r % 5) * 200);
            var conv = Number((0.024 + 0.015 * Math.log(1 + mkt / 10) + 0.12 * disc + (((r * 13) % 7) - 3) * 0.0004).toFixed(4));
            var aov = Number((320 - disc * 240 + (r % 3) * 6).toFixed(1));
            var gm = Number((0.44 - disc * 0.7).toFixed(3));
            var ful = Math.round(vis * conv * 18);
            var gmv = Math.round(vis * conv * aov);
            var gp = Math.round(gmv * gm);
            return { '访客数': vis, '营销投入': Number(mkt.toFixed(1)), '折扣力度': Number(disc.toFixed(3)), '客单价': aov, '毛利率': gm, '履约成本': ful, '转化率': conv, 'GMV': gmv, '营业毛利': gp, '净收益': Math.round(gp - mkt * 1000 - ful) };
        },
        nodes: {
            '转化率': { type: 'fitted', fitSpec: { featureCols: ['营销投入', '折扣力度'], fitType: 'auto' } },
            'GMV': { type: 'formula', formula: '访客数*转化率*客单价' },
            '营业毛利': { type: 'formula', formula: 'GMV*毛利率' },
            '净收益': { type: 'formula', formula: '营业毛利-营销投入*1000-履约成本' }
        }
    });

    // 3. CVP 本量利盈亏平衡（财务管理 · 纯公式）
    var cvpCase = makeCase({
        id: 'cvpAnalysis', category: '财务管理', title: 'CVP本量利盈亏平衡', tag: '纯公式',
        desc: '单价、销量、单位变动成本与固定成本拆解，测算盈亏平衡点与安全边际',
        name: '金融与商业·CVP本量利', mode: 'formula', northStarCol: '经营利润',
        meta: {
            '销量': { aggType: 'sum', polarity: 'positive', note: '件' },
            '销售单价': { aggType: 'mean', polarity: 'positive', note: '元' },
            '单位变动成本': { aggType: 'mean', polarity: 'negative', note: '元' },
            '固定成本': { aggType: 'sum', polarity: 'negative', note: '元' },
            '总收入': { aggType: 'sum', polarity: 'positive', note: '元' },
            '变动总成本': { aggType: 'sum', polarity: 'negative', note: '元' },
            '经营利润': { aggType: 'sum', polarity: 'positive', note: '元' }
        },
        genRow: function (i) {
            var q = 2600 + i * 95 + (i % 4) * 120;
            var p = 180 + (i % 5) * 6;
            var vc = 96 + (i % 3) * 4;
            var fc = 145000 + (i % 4) * 3000;
            var rev = q * p, tvc = q * vc;
            return { '销量': q, '销售单价': p, '单位变动成本': vc, '固定成本': fc, '总收入': rev, '变动总成本': tvc, '经营利润': rev - tvc - fc };
        },
        nodes: {
            '总收入': { type: 'formula', formula: '销量*销售单价' },
            '变动总成本': { type: 'formula', formula: '销量*单位变动成本' },
            '经营利润': { type: 'formula', formula: '总收入-变动总成本-固定成本' }
        }
    });

    // 4. CCC 现金转换周期（财务管理 · 纯公式）
    var cccCase = makeCase({
        id: 'cccCycle', category: '财务管理', title: 'CCC现金转换周期', tag: '纯公式',
        desc: 'DSO+DIO-DPO 三段拆解，量化营运资金占用规模与年化资金成本',
        name: '金融与商业·CCC现金周期', mode: 'formula', northStarCol: '月度资金成本',
        meta: {
            'DSO应收天数': { aggType: 'mean', polarity: 'negative', note: '天' },
            'DIO存货天数': { aggType: 'mean', polarity: 'negative', note: '天' },
            'DPO应付天数': { aggType: 'mean', polarity: 'positive', note: '天' },
            '日均营收': { aggType: 'mean', polarity: 'positive', note: '万元' },
            '资金利率': { aggType: 'mean', polarity: 'negative', note: '比例' },
            'CCC周期': { aggType: 'mean', polarity: 'negative', note: '天' },
            '占用资金': { aggType: 'mean', polarity: 'negative', note: '万元' },
            '月度资金成本': { aggType: 'sum', polarity: 'negative', note: '万元' }
        },
        genRow: function (i) {
            var dso = 42 + (i % 5) * 3, dio = 55 - (i % 4) * 2, dpo = 36 + (i % 3) * 4;
            var dailyRev = 85 + i * 2.5, rate = 0.048;
            var ccc = dso + dio - dpo;
            var occ = Number((ccc * dailyRev).toFixed(2));
            return { 'DSO应收天数': dso, 'DIO存货天数': dio, 'DPO应付天数': dpo, '日均营收': Number(dailyRev.toFixed(1)), '资金利率': rate, 'CCC周期': ccc, '占用资金': occ, '月度资金成本': Number((occ * rate / 12).toFixed(2)) };
        },
        nodes: {
            'CCC周期': { type: 'formula', formula: 'DSO应收天数+DIO存货天数-DPO应付天数' },
            '占用资金': { type: 'formula', formula: 'CCC周期*日均营收' },
            '月度资金成本': { type: 'formula', formula: '占用资金*资金利率/12' }
        }
    });

    // 5. 客户生命周期 CLV（商业与营销 · 公式+拟合）
    var clvCase = makeCase({
        id: 'clvValue', category: '商业与营销', title: '客户生命周期CLV', tag: '公式+拟合',
        desc: '拟合服务响应与权益折扣对复购次数的拉动，评估 CLV 净贡献',
        name: '金融与商业·客户CLV', mode: 'formula_first', northStarCol: '客户净贡献',
        meta: {
            '活跃客户数': { aggType: 'sum', polarity: 'positive', note: '人' },
            '服务响应时长': { aggType: 'mean', polarity: 'negative', note: '分钟' },
            '会员权益投入': { aggType: 'mean', polarity: 'negative', note: '元/人' },
            '客单毛利': { aggType: 'mean', polarity: 'positive', note: '元' },
            '获客总成本': { aggType: 'sum', polarity: 'negative', note: '元' },
            '年均复购次数': { aggType: 'mean', polarity: 'positive', note: '次' },
            '单客CLV': { aggType: 'mean', polarity: 'positive', note: '元' },
            '客户净贡献': { aggType: 'sum', polarity: 'positive', note: '元' }
        },
        genRow: function (i) {
            var users = 1400 + i * 50 + (i % 3) * 40;
            var resp = 28 - (i % 6) * 3.5;
            var perk = 45 + (i % 4) * 15;
            var gm = 140 + (i % 3) * 8;
            var cac = users * 165;
            var freq = Number((2.1 + 0.025 * perk - 0.045 * resp + (((i * 11) % 7) - 3) * 0.02).toFixed(2));
            var clv = Number((freq * gm - perk).toFixed(1));
            return { '活跃客户数': users, '服务响应时长': resp, '会员权益投入': perk, '客单毛利': gm, '获客总成本': cac, '年均复购次数': freq, '单客CLV': clv, '客户净贡献': Math.round(users * clv - cac) };
        },
        nodes: {
            '年均复购次数': { type: 'fitted', fitSpec: { featureCols: ['服务响应时长', '会员权益投入'], fitType: 'auto' } },
            '单客CLV': { type: 'formula', formula: '年均复购次数*客单毛利-会员权益投入' },
            '客户净贡献': { type: 'formula', formula: '活跃客户数*单客CLV-获客总成本' }
        }
    });

    // 6. 多渠道营销投放归因（商业与营销 · 按日 · 纯拟合）
    var mktAttrCase = makeCase({
        id: 'mktAttrib', category: '商业与营销', title: '多渠道营销归因', tag: '纯拟合',
        desc: '按日拟合搜索广告、信息流与内容种草对新增付费用户的非线性边际贡献',
        name: '商业与营销·多渠道归因', timeGrain: 'day', periods: 24, mode: 'fitted', northStarCol: '新增付费用户',
        meta: {
            '搜索广告投入': { aggType: 'sum', polarity: 'positive', note: '千元' },
            '信息流投放': { aggType: 'sum', polarity: 'positive', note: '千元' },
            '内容种草投入': { aggType: 'sum', polarity: 'positive', note: '千元' },
            '新增付费用户': { aggType: 'sum', polarity: 'positive', note: '人' }
        },
        genRow: function (i) {
            var s = 18 + i * 1.4 + (i % 4) * 2;
            var f = 22 + (i % 5) * 4.5;
            var c = 12 + (i % 6) * 3.2;
            var users = Math.round(180 + 18 * Math.sqrt(s) + 12 * Math.log(1 + f) + 9.5 * c + (((i * 19) % 21) - 10));
            return { '搜索广告投入': Number(s.toFixed(1)), '信息流投放': Number(f.toFixed(1)), '内容种草投入': Number(c.toFixed(1)), '新增付费用户': users };
        },
        nodes: {
            '新增付费用户': { type: 'fitted', fitSpec: { featureCols: ['搜索广告投入', '信息流投放', '内容种草投入'], fitType: 'auto' } }
        }
    });

    // 7. 慢病健康管理运营（医疗与健康 · 按周 · 公式+拟合）
    var healthcareOpsCase = makeCase({
        id: 'healthcareOps', category: '医疗与健康', title: '慢病健康管理运营', tag: '公式+拟合',
        desc: '按周拟合AI随访触达率与候诊时长对患者复诊留存的影响，推演科室服务结余',
        name: '医疗与健康·慢病管理运营', timeGrain: 'week', periods: 20, mode: 'formula_first', northStarCol: '科室净结余',
        meta: {
            '建档患者数': { aggType: 'sum', polarity: 'positive', note: '人' },
            'AI随访触达率': { aggType: 'mean', polarity: 'positive', note: '比例' },
            '平均候诊时长': { aggType: 'mean', polarity: 'negative', note: '分钟' },
            '次均服务费': { aggType: 'mean', polarity: 'positive', note: '元' },
            '随访人力成本': { aggType: 'sum', polarity: 'negative', note: '元' },
            '平台运维成本': { aggType: 'sum', polarity: 'negative', note: '元' },
            '复诊率': { aggType: 'mean', polarity: 'positive', note: '比例' },
            '复诊人次': { aggType: 'sum', polarity: 'positive', note: '人次' },
            '医疗服务收入': { aggType: 'sum', polarity: 'positive', note: '元' },
            '科室净结余': { aggType: 'sum', polarity: 'positive', note: '元' }
        },
        genRow: function (m) {
            var patients = 1800 + m * 65 + (m % 4) * 40;
            var aiReach = 0.45 + (m % 6) * 0.08;
            var waitMin = 38 - (m % 5) * 5;
            var fee = 240 + (m % 3) * 10;
            var waitPenalty = waitMin > 25 ? (waitMin - 25) * 0.008 : (waitMin - 25) * 0.002;
            var revRate = Number((0.42 + 0.24 * aiReach - waitPenalty + (((m * 17) % 9) - 4) * 0.002).toFixed(4));
            var revCnt = Math.round(patients * revRate);
            var labor = Math.round(95000 - aiReach * 35000 + (m % 3) * 2000);
            var ops = 42000 + Math.round(patients * 8);
            var rev = Math.round(revCnt * fee);
            return { '建档患者数': patients, 'AI随访触达率': Number(aiReach.toFixed(3)), '平均候诊时长': waitMin, '次均服务费': fee, '随访人力成本': labor, '平台运维成本': ops, '复诊率': revRate, '复诊人次': revCnt, '医疗服务收入': rev, '科室净结余': rev - labor - ops };
        },
        nodes: {
            '复诊率': { type: 'fitted', fitSpec: { featureCols: ['AI随访触达率', '平均候诊时长'], fitType: 'auto' } },
            '复诊人次': { type: 'formula', formula: '建档患者数*复诊率' },
            '医疗服务收入': { type: 'formula', formula: '复诊人次*次均服务费' },
            '科室净结余': { type: 'formula', formula: '医疗服务收入-随访人力成本-平台运维成本' }
        }
    });

    // 8. 互联网医院门诊效益（医疗与健康 · 按日 · 纯公式）
    var clinicProfitCase = makeCase({
        id: 'clinicProfit', category: '医疗与健康', title: '互联网医院门诊效益', tag: '纯公式',
        desc: '按日跟踪接诊人次、诊查费与药耗采购、医护薪酬拆解，核算医院运营结余',
        name: '医疗与健康·门诊运营效益', timeGrain: 'day', periods: 24, mode: 'formula', northStarCol: '医院净结余',
        meta: {
            '接诊人次': { aggType: 'sum', polarity: 'positive', note: '人次' },
            '次均诊查费': { aggType: 'mean', polarity: 'positive', note: '元' },
            '次均药耗收入': { aggType: 'mean', polarity: 'positive', note: '元' },
            '医护薪酬': { aggType: 'sum', polarity: 'negative', note: '元' },
            '药耗采购成本': { aggType: 'sum', polarity: 'negative', note: '元' },
            '设备折旧运维': { aggType: 'sum', polarity: 'negative', note: '元' },
            '医疗总收入': { aggType: 'sum', polarity: 'positive', note: '元' },
            '运营总成本': { aggType: 'sum', polarity: 'negative', note: '元' },
            '医院净结余': { aggType: 'sum', polarity: 'positive', note: '元' }
        },
        genRow: function (i) {
            var visits = 3400 + i * 110 + (i % 4) * 80;
            var fee = 68 + (i % 3) * 4, drug = 155 + (i % 5) * 6;
            var rev = visits * (fee + drug);
            var pay = Math.round(240000 + visits * 26), pur = Math.round(visits * drug * 0.68), eq = 68000;
            var cost = pay + pur + eq;
            return { '接诊人次': visits, '次均诊查费': fee, '次均药耗收入': drug, '医护薪酬': pay, '药耗采购成本': pur, '设备折旧运维': eq, '医疗总收入': rev, '运营总成本': cost, '医院净结余': rev - cost };
        },
        nodes: {
            '医疗总收入': { type: 'formula', formula: '接诊人次*(次均诊查费+次均药耗收入)' },
            '运营总成本': { type: 'formula', formula: '医护薪酬+药耗采购成本+设备折旧运维' },
            '医院净结余': { type: 'formula', formula: '医疗总收入-运营总成本' }
        }
    });

    // 9. 体检中心套餐转化（医疗与健康 · 按周 · 公式+拟合）
    var checkupConvCase = makeCase({
        id: 'checkupConv', category: '医疗与健康', title: '体检中心套餐转化', tag: '公式+拟合',
        desc: '按周拟合AI导检推荐率与候检时长对加项转化率的拉动，推演体检中心净利',
        name: '医疗与健康·体检加项转化', timeGrain: 'week', periods: 20, mode: 'formula_first', northStarCol: '中心净利润',
        meta: {
            '到检人数': { aggType: 'sum', polarity: 'positive', note: '人' },
            'AI导检推荐率': { aggType: 'mean', polarity: 'positive', note: '比例' },
            '平均候检时长': { aggType: 'mean', polarity: 'negative', note: '分钟' },
            '基础套餐单价': { aggType: 'mean', polarity: 'positive', note: '元' },
            '加项均价': { aggType: 'mean', polarity: 'positive', note: '元' },
            '检材与人工成本': { aggType: 'sum', polarity: 'negative', note: '元' },
            '加项转化率': { aggType: 'mean', polarity: 'positive', note: '比例' },
            '中心总营收': { aggType: 'sum', polarity: 'positive', note: '元' },
            '中心净利润': { aggType: 'sum', polarity: 'positive', note: '元' }
        },
        genRow: function (i) {
            var cnt = 1200 + i * 45 + (i % 3) * 50;
            var aiRec = 0.35 + (i % 6) * 0.09, wait = 45 - (i % 5) * 6;
            var baseP = 680, addP = 420;
            var conv = Number((0.18 + 0.32 * aiRec - 0.0035 * wait + (((i * 7) % 5) - 2) * 0.003).toFixed(4));
            var rev = Math.round(cnt * (baseP + conv * addP));
            var cost = Math.round(cnt * 410 + 140000);
            return { '到检人数': cnt, 'AI导检推荐率': Number(aiRec.toFixed(2)), '平均候检时长': wait, '基础套餐单价': baseP, '加项均价': addP, '检材与人工成本': cost, '加项转化率': conv, '中心总营收': rev, '中心净利润': rev - cost };
        },
        nodes: {
            '加项转化率': { type: 'fitted', fitSpec: { featureCols: ['AI导检推荐率', '平均候检时长'], fitType: 'auto' } },
            '中心总营收': { type: 'formula', formula: '到检人数*(基础套餐单价+加项转化率*加项均价)' },
            '中心净利润': { type: 'formula', formula: '中心总营收-检材与人工成本' }
        }
    });

    // 10. 患者满意度预测（医疗与健康 · 按周 · 纯拟合）
    var patientSatCase = makeCase({
        id: 'patientSat', category: '医疗与健康', title: '患者满意度预测', tag: '纯拟合',
        desc: '按周以机器学习/非线性拟合候诊时长、问诊时长与AI随访对满意度的阈值影响',
        name: '医疗与健康·满意度预测', timeGrain: 'week', periods: 20, mode: 'fitted', northStarCol: '患者满意度评分',
        meta: {
            '候诊时长': { aggType: 'mean', polarity: 'negative', note: '分钟' },
            '有效问诊时长': { aggType: 'mean', polarity: 'positive', note: '分钟' },
            'AI随访触达率': { aggType: 'mean', polarity: 'positive', note: '比例' },
            '患者满意度评分': { aggType: 'mean', polarity: 'positive', note: '分' }
        },
        genRow: function (i) {
            var wait = 12 + (i % 6) * 6;
            var consult = 8 + (i % 4) * 3;
            var ai = 0.35 + (i % 5) * 0.13;
            var score = Number((72 + (wait > 28 ? -11 : 4) + 1.2 * consult + 14 * ai + (((i * 13) % 7) - 3) * 0.3).toFixed(2));
            return { '候诊时长': wait, '有效问诊时长': consult, 'AI随访触达率': Number(ai.toFixed(2)), '患者满意度评分': score };
        },
        nodes: {
            '患者满意度评分': { type: 'fitted', fitSpec: { featureCols: ['候诊时长', '有效问诊时长', 'AI随访触达率'], fitType: 'auto' } }
        }
    });

    // 11. AI 互动课程商业化（教育与文创 · 公式+拟合）
    var edtechCreativeCase = makeCase({
        id: 'edtechCreative', category: '教育与文创', title: 'AI互动课程商业化', tag: '公式+拟合',
        desc: '拟合AI助教互动与试听完课率对付费转化的拉动，测算内容与算力投入产出比',
        name: '教育与文创·AI课程商业化', mode: 'formula_first', northStarCol: '项目净收益',
        meta: {
            '注册学员数': { aggType: 'sum', polarity: 'positive', note: '人' },
            'AI助教互动频次': { aggType: 'mean', polarity: 'positive', note: '次/周' },
            '试听完课率': { aggType: 'mean', polarity: 'positive', note: '比例' },
            '课程客单价': { aggType: 'mean', polarity: 'positive', note: '元' },
            '获客成本': { aggType: 'sum', polarity: 'negative', note: '元' },
            '内容与算力成本': { aggType: 'sum', polarity: 'negative', note: '元' },
            '付费转化率': { aggType: 'mean', polarity: 'positive', note: '比例' },
            '付费学员数': { aggType: 'sum', polarity: 'positive', note: '人' },
            '课程总收入': { aggType: 'sum', polarity: 'positive', note: '元' },
            '项目净收益': { aggType: 'sum', polarity: 'positive', note: '元' }
        },
        genRow: function (e) {
            var signups = 3200 + e * 140 + (e % 3) * 110;
            var aiInt = 3.2 + (e % 6) * 1.1, trial = 0.35 + (e % 5) * 0.08, price = 680 + (e % 4) * 30;
            var conv = Number((0.045 + 0.012 * aiInt + 0.14 * trial + (((e * 11) % 7) - 3) * 0.001).toFixed(4));
            var paid = Math.round(signups * conv), cac = Math.round(signups * 42);
            var cCost = Math.round(110000 + signups * 6 + aiInt * 3500), rev = Math.round(paid * price);
            return { '注册学员数': signups, 'AI助教互动频次': Number(aiInt.toFixed(1)), '试听完课率': Number(trial.toFixed(3)), '课程客单价': price, '获客成本': cac, '内容与算力成本': cCost, '付费转化率': conv, '付费学员数': paid, '课程总收入': rev, '项目净收益': rev - cac - cCost };
        },
        nodes: {
            '付费转化率': { type: 'fitted', fitSpec: { featureCols: ['AI助教互动频次', '试听完课率'], fitType: 'auto' } },
            '付费学员数': { type: 'formula', formula: '注册学员数*付费转化率' },
            '课程总收入': { type: 'formula', formula: '付费学员数*课程客单价' },
            '项目净收益': { type: 'formula', formula: '课程总收入-获客成本-内容与算力成本' }
        }
    });

    // 12. 数字文创 IP 衍生品收益（教育与文创 · 纯公式）
    var ipMerchCase = makeCase({
        id: 'ipMerch', category: '教育与文创', title: '数字文创IP衍生品', tag: '纯公式',
        desc: '版权保底授权与文创周边销量、制作成本、宣发费用全公式闭环测算',
        name: '教育与文创·IP衍生品收益', mode: 'formula', northStarCol: 'IP总净利',
        meta: {
            '授权SKU数': { aggType: 'mean', polarity: 'positive', note: '个' },
            '单SKU授权费': { aggType: 'mean', polarity: 'positive', note: '元' },
            '文创销量': { aggType: 'sum', polarity: 'positive', note: '件' },
            '周边单价': { aggType: 'mean', polarity: 'positive', note: '元' },
            '单位制作成本': { aggType: 'mean', polarity: 'negative', note: '元' },
            '宣发推广费': { aggType: 'sum', polarity: 'negative', note: '元' },
            '版权授权收入': { aggType: 'sum', polarity: 'positive', note: '元' },
            '文创销售毛利': { aggType: 'sum', polarity: 'positive', note: '元' },
            'IP总净利': { aggType: 'sum', polarity: 'positive', note: '元' }
        },
        genRow: function (i) {
            var sku = 12 + (i % 5) * 2, fee = 18000, vol = 4500 + i * 220 + (i % 4) * 300;
            var price = 128 + (i % 3) * 12, unitCost = 52 + (i % 2) * 4, promo = 95000 + i * 2500;
            var licRev = sku * fee, merchGp = vol * (price - unitCost);
            return { '授权SKU数': sku, '单SKU授权费': fee, '文创销量': vol, '周边单价': price, '单位制作成本': unitCost, '宣发推广费': promo, '版权授权收入': licRev, '文创销售毛利': merchGp, 'IP总净利': licRev + merchGp - promo };
        },
        nodes: {
            '版权授权收入': { type: 'formula', formula: '授权SKU数*单SKU授权费' },
            '文创销售毛利': { type: 'formula', formula: '文创销量*(周边单价-单位制作成本)' },
            'IP总净利': { type: 'formula', formula: '版权授权收入+文创销售毛利-宣发推广费' }
        }
    });

    // 13. 职业技能训练营续费（教育与文创 · 按周 · 公式+拟合）
    var bootcampCase = makeCase({
        id: 'bootcampRenew', category: '教育与文创', title: '技能训练营续费模型', tag: '公式+拟合',
        desc: '按周拟合批改响应时长与社群助教活跃度对完课率的影响，推演训练营续费利润',
        name: '教育与文创·训练营续费', timeGrain: 'week', periods: 20, mode: 'formula_first', northStarCol: '训练营利润',
        meta: {
            '在读学员数': { aggType: 'sum', polarity: 'positive', note: '人' },
            '批改响应小时': { aggType: 'mean', polarity: 'negative', note: '小时' },
            '助教互动分': { aggType: 'mean', polarity: 'positive', note: '分' },
            '续费客单价': { aggType: 'mean', polarity: 'positive', note: '元' },
            '师资运营成本': { aggType: 'sum', polarity: 'negative', note: '元' },
            '完课续费率': { aggType: 'mean', polarity: 'positive', note: '比例' },
            '续费总收入': { aggType: 'sum', polarity: 'positive', note: '元' },
            '训练营利润': { aggType: 'sum', polarity: 'positive', note: '元' }
        },
        genRow: function (i) {
            var stu = 650 + i * 25 + (i % 3) * 30;
            var respH = 18 - (i % 5) * 3, tutor = 65 + (i % 6) * 6, price = 1980;
            var rate = Number((0.24 + 0.004 * tutor - 0.008 * respH + (((i * 9) % 5) - 2) * 0.003).toFixed(4));
            var rev = Math.round(stu * rate * price), cost = 360000 + stu * 180;
            return { '在读学员数': stu, '批改响应小时': respH, '助教互动分': tutor, '续费客单价': price, '师资运营成本': cost, '完课续费率': rate, '续费总收入': rev, '训练营利润': rev - cost };
        },
        nodes: {
            '完课续费率': { type: 'fitted', fitSpec: { featureCols: ['批改响应小时', '助教互动分'], fitType: 'auto' } },
            '续费总收入': { type: 'formula', formula: '在读学员数*完课续费率*续费客单价' },
            '训练营利润': { type: 'formula', formula: '续费总收入-师资运营成本' }
        }
    });

    // 14. 文创内容爆款曝光预测（教育与文创 · 按日 · 纯拟合）
    var contentViralCase = makeCase({
        id: 'contentViral', category: '教育与文创', title: '文创内容曝光预测', tag: '纯拟合',
        desc: '按日拟合封面点击率、完播率与互动评论率对内容有效播放量的协同放大效应',
        name: '教育与文创·内容曝光预测', timeGrain: 'day', periods: 24, mode: 'fitted', northStarCol: '有效播放量',
        meta: {
            '封面点击率': { aggType: 'mean', polarity: 'positive', note: '比例' },
            '视频完播率': { aggType: 'mean', polarity: 'positive', note: '比例' },
            '互动评论率': { aggType: 'mean', polarity: 'positive', note: '比例' },
            '有效播放量': { aggType: 'sum', polarity: 'positive', note: '万次' }
        },
        genRow: function (i) {
            var ctr = 0.06 + (i % 5) * 0.025, comp = 0.25 + (i % 6) * 0.06, eng = 0.015 + (i % 4) * 0.01;
            var views = Number((8 + 420 * ctr * comp + 950 * eng + (((i * 11) % 7) - 3) * 0.8).toFixed(2));
            return { '封面点击率': Number(ctr.toFixed(3)), '视频完播率': Number(comp.toFixed(3)), '互动评论率': Number(eng.toFixed(3)), '有效播放量': views };
        },
        nodes: {
            '有效播放量': { type: 'fitted', fitSpec: { featureCols: ['封面点击率', '视频完播率', '互动评论率'], fitType: 'auto' } }
        }
    });

    // 15. OEE 设备综合效率（运营与供应链 · 按周 · 纯公式）
    var oeeCase = makeCase({
        id: 'oeeLean', category: '运营与供应链', title: 'OEE设备综合效率', tag: '纯公式',
        desc: '按周以可用率×性能率×良品率拆解OEE，量化产线有效产出与制造成本净效益',
        name: '运营与供应链·OEE设备效率', timeGrain: 'week', periods: 20, mode: 'formula', northStarCol: '产线净效益',
        meta: {
            '时间开动率': { aggType: 'mean', polarity: 'positive', note: '比例' },
            '性能开动率': { aggType: 'mean', polarity: 'positive', note: '比例' },
            '合格品率': { aggType: 'mean', polarity: 'positive', note: '比例' },
            '理论产能': { aggType: 'sum', polarity: 'positive', note: '件' },
            '单件产值': { aggType: 'mean', polarity: 'positive', note: '元' },
            '制造成本': { aggType: 'sum', polarity: 'negative', note: '元' },
            'OEE': { aggType: 'mean', polarity: 'positive', note: '比例' },
            '有效产值': { aggType: 'sum', polarity: 'positive', note: '元' },
            '产线净效益': { aggType: 'sum', polarity: 'positive', note: '元' }
        },
        genRow: function (i) {
            var avail = 0.84 + (i % 4) * 0.03, perf = 0.86 + (i % 3) * 0.03, qual = 0.94 + (i % 5) * 0.01;
            var cap = 12000 + i * 200, unitV = 85, mfgCost = 580000 + i * 8000;
            var oee = Number((avail * perf * qual).toFixed(4));
            var val = Math.round(cap * oee * unitV);
            return { '时间开动率': Number(avail.toFixed(3)), '性能开动率': Number(perf.toFixed(3)), '合格品率': Number(qual.toFixed(3)), '理论产能': cap, '单件产值': unitV, '制造成本': mfgCost, 'OEE': oee, '有效产值': val, '产线净效益': val - mfgCost };
        },
        nodes: {
            'OEE': { type: 'formula', formula: '时间开动率*性能开动率*合格品率' },
            '有效产值': { type: 'formula', formula: '理论产能*OEE*单件产值' },
            '产线净效益': { type: 'formula', formula: '有效产值-制造成本' }
        }
    });

    // 16. 电商仓储与库存周转（运营与供应链 · 按周 · 公式+拟合）
    var invTurnCase = makeCase({
        id: 'invTurn', category: '运营与供应链', title: '仓储库存与缺货平衡', tag: '公式+拟合',
        desc: '按周拟合安全库存天数与补货周期对缺货损失率的影响，平衡库存持有成本',
        name: '运营与供应链·库存缺货平衡', timeGrain: 'week', periods: 20, mode: 'formula_first', northStarCol: '仓储净毛利',
        meta: {
            '月订单量': { aggType: 'sum', polarity: 'positive', note: '单' },
            '安全库存天数': { aggType: 'mean', polarity: 'positive', note: '天' },
            '补货周期天数': { aggType: 'mean', polarity: 'negative', note: '天' },
            '单均毛利': { aggType: 'mean', polarity: 'positive', note: '元' },
            '单均售价': { aggType: 'mean', polarity: 'positive', note: '元' },
            '库存持有成本': { aggType: 'sum', polarity: 'negative', note: '元' },
            '缺货损失率': { aggType: 'mean', polarity: 'negative', note: '比例' },
            '缺货损失额': { aggType: 'sum', polarity: 'negative', note: '元' },
            '仓储净毛利': { aggType: 'sum', polarity: 'positive', note: '元' }
        },
        genRow: function (i) {
            var orders = 15000 + i * 350, safeD = 8 + (i % 6) * 2, leadD = 12 - (i % 4) * 1.5;
            var gm = 48, price = 190, hold = Math.round(45000 + safeD * 4200);
            var stockout = Number(Math.max(0.005, 0.085 - 0.0045 * safeD + 0.003 * leadD + (((i * 7) % 5) - 2) * 0.001).toFixed(4));
            var loss = Math.round(orders * price * stockout);
            return { '月订单量': orders, '安全库存天数': safeD, '补货周期天数': leadD, '单均毛利': gm, '单均售价': price, '库存持有成本': hold, '缺货损失率': stockout, '缺货损失额': loss, '仓储净毛利': orders * gm - hold - loss };
        },
        nodes: {
            '缺货损失率': { type: 'fitted', fitSpec: { featureCols: ['安全库存天数', '补货周期天数'], fitType: 'auto' } },
            '缺货损失额': { type: 'formula', formula: '月订单量*单均售价*缺货损失率' },
            '仓储净毛利': { type: 'formula', formula: '月订单量*单均毛利-库存持有成本-缺货损失额' }
        }
    });

    // 17. 采购成本与 OTIF 履约（运营与供应链 · 纯公式）
    var otifProcCase = makeCase({
        id: 'otifProc', category: '运营与供应链', title: '采购成本与OTIF履约', tag: '纯公式',
        desc: '常规采购与紧急溢价采购拆解，结合OTIF准时足量履约率评估供应链净收益',
        name: '运营与供应链·采购OTIF履约', mode: 'formula', northStarCol: '履约净收益',
        meta: {
            '常规采购量': { aggType: 'sum', polarity: 'positive', note: '吨' },
            '基准单价': { aggType: 'mean', polarity: 'negative', note: '元/吨' },
            '紧急采购量': { aggType: 'sum', polarity: 'negative', note: '吨' },
            '紧急单价': { aggType: 'mean', polarity: 'negative', note: '元/吨' },
            '交付总产值': { aggType: 'sum', polarity: 'positive', note: '元' },
            'OTIF履约率': { aggType: 'mean', polarity: 'positive', note: '比例' },
            '采购总支出': { aggType: 'sum', polarity: 'negative', note: '元' },
            '有效履约产值': { aggType: 'sum', polarity: 'positive', note: '元' },
            '履约净收益': { aggType: 'sum', polarity: 'positive', note: '元' }
        },
        genRow: function (i) {
            var regQ = 420 + (i % 5) * 20, regP = 3200, urgQ = 35 - (i % 4) * 6, urgP = 4150;
            var outV = 2250000 + i * 35000, otif = Number((0.88 + (i % 5) * 0.02).toFixed(3));
            var spend = regQ * regP + urgQ * urgP, effV = Math.round(outV * otif);
            return { '常规采购量': regQ, '基准单价': regP, '紧急采购量': urgQ, '紧急单价': urgP, '交付总产值': outV, 'OTIF履约率': otif, '采购总支出': spend, '有效履约产值': effV, '履约净收益': effV - spend };
        },
        nodes: {
            '采购总支出': { type: 'formula', formula: '常规采购量*基准单价+紧急采购量*紧急单价' },
            '有效履约产值': { type: 'formula', formula: '交付总产值*OTIF履约率' },
            '履约净收益': { type: 'formula', formula: '有效履约产值-采购总支出' }
        }
    });

    // 18. 门店单店销售预测（运营与供应链 · 按日 · 纯拟合）
    var storeForecastCase = makeCase({
        id: 'storeForecast', category: '运营与供应链', title: '门店单店销售预测', tag: '纯拟合',
        desc: '按日拟合门店客流量、进店转化率与陈列SKU数对单店销售额的影响',
        name: '运营与供应链·单店销售预测', timeGrain: 'day', periods: 24, mode: 'fitted', northStarCol: '单店月销售额',
        meta: {
            '门前客流量': { aggType: 'sum', polarity: 'positive', note: '人次' },
            '进店转化率': { aggType: 'mean', polarity: 'positive', note: '比例' },
            '陈列SKU数': { aggType: 'mean', polarity: 'positive', note: '个' },
            '单店月销售额': { aggType: 'sum', polarity: 'positive', note: '万元' }
        },
        genRow: function (i) {
            var foot = 18000 + i * 450 + (i % 4) * 600, enter = 0.14 + (i % 5) * 0.02, sku = 180 + (i % 6) * 25;
            var sales = Number((12 + 0.0018 * foot * enter * 10 + 0.15 * sku + (((i * 17) % 11) - 5) * 0.4).toFixed(2));
            return { '门前客流量': foot, '进店转化率': Number(enter.toFixed(3)), '陈列SKU数': sku, '单店月销售额': sales };
        },
        nodes: {
            '单店月销售额': { type: 'fitted', fitSpec: { featureCols: ['门前客流量', '进店转化率', '陈列SKU数'], fitType: 'auto' } }
        }
    });

    global.EXTRA_ZHICE_CASES = [
        hybridCase, retailRoiCase, cvpCase, cccCase, clvCase, mktAttrCase,
        healthcareOpsCase, clinicProfitCase, checkupConvCase, patientSatCase,
        edtechCreativeCase, ipMerchCase, bootcampCase, contentViralCase,
        oeeCase, invTurnCase, otifProcCase, storeForecastCase
    ];
    global.HYBRID_CASE = hybridCase;
    global.RETAIL_ROI_CASE = retailRoiCase;
    global.HEALTHCARE_OPS_CASE = healthcareOpsCase;
    global.EDTECH_CREATIVE_CASE = edtechCreativeCase;
})(window);
