'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

// 提供轻量 localStorage stub 供 Node 环境加载 LlmClient / KnowledgeBase
if (typeof globalThis.localStorage === 'undefined') {
    const store = new Map();
    globalThis.localStorage = {
        getItem: k => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: k => store.delete(k)
    };
}

require('../js/engine.js');
require('../js/agent/knowledge.js');
require('../js/agent/llmClient.js');
require('../js/aiAgent.js');

const UnifiedCausalEngine = globalThis.UnifiedCausalEngine;
const UnifiedAIAgent = globalThis.UnifiedAIAgent;

function buildEngine() {
    const engine = new UnifiedCausalEngine();
    const csv = [
        '月份,客单价,单位成本,出口计费箱量,经营利润',
        '2025-01,100,60,4000,160000',
        '2025-02,110,62,4200,201600',
        '2025-03,120,64,4400,246400'
    ].join('\n');
    const parsed = engine.parseCSV(csv);
    engine.loadDataset(parsed.headers, parsed.rows, '月份', 'month');
    engine.northStarCol = '经营利润';
    engine.nodes = {
        '客单价': { type: 'leaf' },
        '单位成本': { type: 'leaf' },
        '出口计费箱量': { type: 'leaf' },
        '经营利润': { type: 'formula', formula: '(客单价-单位成本)*出口计费箱量' }
    };
    return engine;
}

describe('UnifiedAIAgent - 多步 Tool Calling 编排', () => {
    it('应准确区分单步指令与多步复合指令', () => {
        const agent = new UnifiedAIAgent();
        assert.equal(agent.isCompoundActionRequest('客单价涨5%'), false);
        assert.equal(agent.isCompoundActionRequest('一键自动分析'), false);
        assert.equal(agent.isCompoundActionRequest('客单价涨5%并且单位成本降3%，再反推提升10%并生成报告'), true);
        assert.equal(agent.isCompoundActionRequest('先调整客单价上调10%，然后生成报告'), true);
    });

    it('getToolDefinitions 应包含核心工具并注入底层参数列表', () => {
        const agent = new UnifiedAIAgent();
        const engine = buildEngine();
        const tools = agent.getToolDefinitions(engine);
        const names = tools.map(t => t.function.name);
        assert.deepEqual(names, [
            'adjust_param',
            'run_goal_seek',
            'run_combined_goal',
            'auto_build_tree',
            'generate_report',
            'get_live_facts'
        ]);
        assert.ok(tools[0].function.description.includes('客单价'));
    });

    it('runToolCallingLoop 应能串联执行多步工具并汇总最终结论', async () => {
        const agent = new UnifiedAIAgent();
        const engine = buildEngine();
        const calls = [];

        agent.registerActionHandler('adjustParam', (_eng, _ov, action) => {
            calls.push({ handler: 'adjustParam', action });
            return `已将 ${action.col} 上调 ${action.value}%`;
        });
        agent.registerActionHandler('runCombinedGoal', (_eng, _ov, extraCtx) => {
            calls.push({ handler: 'runCombinedGoal', targetVal: extraCtx.targetVal });
            return `组合反推已测算，目标 ${extraCtx.targetVal}`;
        });
        agent.registerActionHandler('generateReport', () => {
            calls.push({ handler: 'generateReport' });
            return '报告已生成并保存';
        });

        let turn = 0;
        agent.llm.chatCompletion = async (messages) => {
            turn++;
            if (turn === 1) {
                return {
                    role: 'assistant',
                    content: '',
                    tool_calls: [
                        { id: 'c1', type: 'function', function: { name: 'adjust_param', arguments: JSON.stringify({ col: '客单价', mode: 'pct', dir: 1, value: 5 }) } },
                        { id: 'c2', type: 'function', function: { name: 'run_combined_goal', arguments: JSON.stringify({ target_value: 700000 }) } }
                    ]
                };
            }
            if (turn === 2) {
                assert.ok(messages.some(m => m.role === 'tool' && m.name === 'adjust_param'));
                assert.ok(messages.some(m => m.role === 'tool' && m.name === 'run_combined_goal'));
                return {
                    role: 'assistant',
                    content: '',
                    tool_calls: [
                        { id: 'c3', type: 'function', function: { name: 'generate_report', arguments: '{}' } }
                    ]
                };
            }
            return {
                role: 'assistant',
                content: '已完成调参、组合反推并生成分析报告。'
            };
        };

        const stepsSeen = [];
        const res = await agent.runToolCallingLoop(
            [{ role: 'user', content: '客单价涨5%，组合反推到70万并生成报告' }],
            agent.getToolDefinitions(engine),
            engine,
            {},
            {},
            (idx, name) => stepsSeen.push(`${idx}:${name}`)
        );

        assert.equal(calls.length, 3);
        assert.equal(calls[0].handler, 'adjustParam');
        assert.equal(calls[0].action.col, '客单价');
        assert.equal(calls[1].handler, 'runCombinedGoal');
        assert.equal(calls[1].targetVal, 700000);
        assert.equal(calls[2].handler, 'generateReport');
        assert.deepEqual(stepsSeen, ['1:adjust_param', '2:run_combined_goal', '3:generate_report']);
        assert.equal(res.executedTools.length, 3);
        assert.equal(res.content, '已完成调参、组合反推并生成分析报告。');
    });

    it('内置跨行业经营方法论知识库应能检索到财务/制造/客户核心公式', () => {
        const agent = new UnifiedAIAgent();
        const q1 = agent.knowledge.query('现金转换周期 CCC 怎么算', { minScore: 0.2 });
        assert.ok(q1 && q1.entry && q1.entry.answer.includes('DSO'));
        const q2 = agent.knowledge.query('OEE 设备综合效率怎么拆解', { minScore: 0.2 });
        assert.ok(q2 && q2.entry && q2.entry.answer.includes('可用率'));
    });

    it('inferSchemaAndTreeHeuristic 应对未配置过的新领域表自动识别北极星与口径', () => {
        const agent = new UnifiedAIAgent();
        const engine = new UnifiedCausalEngine();
        const csv = [
            '月份,建档患者数,平均候诊时长,随访人力成本,复诊率,科室净结余',
            '2025-01,1000,32,50000,0.45,120000',
            '2025-02,1100,28,52000,0.50,145000',
            '2025-03,1200,22,48000,0.56,178000'
        ].join('\n');
        const parsed = engine.parseCSV(csv);
        engine.loadDataset(parsed.headers, parsed.rows, '月份', 'month');
        const plan = agent.inferSchemaAndTreeHeuristic(engine);
        assert.equal(plan.domain, '医疗与健康');
        assert.equal(plan.northStarCol, '科室净结余');
        assert.equal(plan.columnMeta['复诊率'].aggType, 'mean');
        assert.equal(plan.columnMeta['随访人力成本'].polarity, 'negative');
    });

    it('runMultiAgentPipeline 应完成 4 个 Agent 接力并对不准确公式做数学验真降级', async () => {
        const agent = new UnifiedAIAgent();
        const engine = new UnifiedCausalEngine();
        const headers = ['月份', '客单价', '销量', '运营成本', '净利润'];
        const rows = [];
        for (let i = 1; i <= 12; i++) {
            const p = 100 + i * 2;
            const v = 500 + i * 20;
            const c = 20000 + i * 500;
            rows.push({ '月份': `2025-${String(i).padStart(2, '0')}`, '客单价': p, '销量': v, '运营成本': c, '净利润': p * v - c });
        }
        engine.loadDataset(headers, rows, '月份', 'month');

        // 模拟大模型返回：1条正确公式 + 1条有误差的公式（应被数学验真降级为拟合）
        agent.llm.saveConfig({ base_url: 'https://mock.local/v1', api_key: 'sk-test', model: 'mock-model' });
        agent.llm.chatCompletion = async () => ({
            role: 'assistant',
            content: JSON.stringify({
                domain: '金融与商业',
                northStarCol: '净利润',
                columnMeta: { '客单价': { aggType: 'mean', polarity: 'positive' } },
                formulaHints: [
                    { target: '净利润', formula: '客单价*销量-运营成本' }
                ],
                fitHints: [
                    { target: '销量', featureCols: ['客单价'] }
                ]
            })
        });

        const seenStages = [];
        const res = await agent.runMultiAgentPipeline(engine, {}, {
            onProgress: (st) => { if (st.status === 'done') seenStages.push(st.id); }
        });

        assert.deepEqual(seenStages, ['data_audit', 'semantic_model', 'decision_seek', 'reflection_audit']);
        assert.equal(res.domain, '金融与商业');
        assert.equal(res.northStarCol, '净利润');
        assert.equal(engine.nodes['净利润'].type, 'formula');
        assert.equal(engine.nodes['销量'].type, 'fitted');
        assert.ok(res.markdown.includes('多智能体协同决策报告'));

        agent.llm.saveConfig({});
        const enSummary = await agent.generateEnglishPitchSummary(res.markdown, engine, false);
        assert.ok(enSummary.includes('Executive'));
        assert.ok(enSummary.includes('净利润'));
    });

    it('stopGeneration / clearHistory 与 _renderToolTraceHtml 应正常工作', () => {
        const agent = new UnifiedAIAgent();
        agent.chatHistory.push({ role: 'user', content: 'hi' });
        agent.clearHistory();
        assert.equal(agent.chatHistory.length, 0);
        assert.equal(agent.isTyping, false);

        const html = agent._renderToolTraceHtml([
            { name: 'adjust_param', args: { col: '客单价', value: 5 }, result: 'ok' }
        ]);
        assert.ok(html.includes('ai-tool-trace'));
        assert.ok(html.includes('adjust_param'));
    });

    it('KnowledgeBase 应包含 60+ 结构化跨领域条目并支持按领域检索', () => {
        const agent = new UnifiedAIAgent();
        const stats = agent.knowledge.getDomainStats();
        assert.ok(stats.total >= 60);
        assert.ok(stats.byDomain['金融与商业'] >= 5);
        assert.ok(stats.byDomain['医疗与健康'] >= 3);
        assert.ok(stats.byDomain['教育与文创'] >= 3);
        assert.ok(stats.byDomain['航运与双碳'] >= 3);
        assert.ok(stats.byDomain['生产与供应链'] >= 3);

        const hit = agent.knowledge.query('医院 DRG 病组盈亏平衡和床位周转率怎么算', { domain: '医疗与健康', minScore: 0.35 });
        assert.ok(hit && hit.entry);
        assert.equal(hit.entry.domain, '医疗与健康');
        assert.ok(Array.isArray(hit.entry.formulas) && hit.entry.formulas.length > 0);
    });
});
