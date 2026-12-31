/**
 * 智策 Copilot · 北极星 AI 决策助手 (UnifiedAIAgent)
 *
 * 借鉴参考项目 assistant 模块的设计：配置化 LLM + 多角色 Agent + 上下文注入。
 * - 已配置 LLM（base_url/api_key）时，走 兼容大模型接口流式对话；
 * - 未配置或调用失败时，自动回退到本地规则引擎（保住"双击即开"）。
 */

(function (global) {
    'use strict';

    // 多模块角色定义（对齐平台「数据 → 指标体系 → 测算 → 报告」工作流）
    const AGENT_MODULES = {
        workflow: {
            id: 'workflow',
            name: '流程领航',
            hint: '数据 → 指标体系 → 测算 → 报告：说明当前在哪一步、下一步建议做什么。',
            system: '你是经营推演平台「智策 Copilot」里的流程领航助手。平台核心工作流是：①数据（数据集列表/数据概览/指标口径/趋势对比）→ ②指标体系（指标体系列表/指标体系设计/指标库）→ ③测算（参数联动/周期对比/目标反推）→ ④报告（经营测算报告）。基于上下文 JSON 中的当前页面、数据集、体系方案、测算与报告状态，告诉用户当前处于哪一步、下一步建议做什么、哪些结果值得重点看。只能依据真实上下文，不得编造。回答克制简洁，用 Markdown。'
        },
        data: {
            id: 'data',
            name: '数据助手',
            hint: '数据概览、指标口径、趋势对比，以及样本/缺失/离群/共线性体检。',
            system: '你是经营推演平台「智策 Copilot」里的数据助手，负责工作流第①步「数据」。基于上下文 JSON 中的数据集字段、时间粒度、指标口径、统计分布、缺失与共线性情况，说明数据概览与质量风险，并给出导入/清洗/口径配置建议。只能基于真实数据回答，用 Markdown。'
        },
        tree: {
            id: 'tree',
            name: '指标体系',
            hint: '搭建指标树、配置公式/拟合、校验公式闭环与历史回测精度。',
            system: '你是经营推演平台「智策 Copilot」里的指标体系助手，负责工作流第②步「指标体系」。基于上下文 JSON 中的指标树结构（公式节点/拟合节点/底层输入）、拟合依据（R²/调整R²/RMSE/MAPE/AICc）与逐期回测，诊断结构合理性与拟合可信度，并给出搭建与重构建议。只能基于真实数据回答，用 Markdown。'
        },
        calc: {
            id: 'calc',
            name: '经营测算',
            hint: '参数联动、变动归因、周期对比、目标反推与组合达标。',
            system: '你是经营推演平台「智策 Copilot」里的经营测算助手，负责工作流第③步「测算」。基于上下文 JSON 中的指标树、参数调整、归因结果、情景对比、周期对比、目标反推与组合达标结果，解释变动原因、识别核心驱动/拖累因素、说明目标缺口与实施动作，并提示边界风险。只能基于真实数据回答，用 Markdown。'
        },
        report: {
            id: 'report',
            name: '报告助手',
            hint: '生成经营测算报告、解读结论、管理已保存报告。',
            system: '你是经营推演平台「智策 Copilot」里的报告助手，负责工作流第④步「报告」。基于上下文 JSON 中的已保存报告、测算结果与核心结论，帮助用户生成、解读和管理经营测算报告，并提炼可复用的经营结论。只能基于真实数据回答，用 Markdown，结构克制。'
        }
    };

    class UnifiedAIAgent {
        constructor() {
            this.isTyping = false;
            this._typeTimer = null;
            this._abortController = null;
            this.chatHistory = [];
            this.activeModule = 'workflow';
            this.actionHandlers = {};
            this.llm = new global.LlmClient();
            this.knowledge = new global.KnowledgeBase();
        }

        // 注册执行型动作：由 app 层注入，负责真正修改状态并返回 Markdown 回执
        registerActionHandler(name, fn) {
            if (typeof fn === 'function') this.actionHandlers[name] = fn;
        }

        getModules() {
            return Object.values(AGENT_MODULES);
        }

        setActiveModule(modId) {
            if (AGENT_MODULES[modId]) this.activeModule = modId;
            return AGENT_MODULES[this.activeModule];
        }

        clearChat(containerId) {
            this.stopGeneration();
            this.chatHistory = [];
            const container = document.getElementById(containerId);
            if (container) {
                container.innerHTML = `
                    <div class="ai-msg-bot ai-welcome-hint">
                        <div class="ai-welcome-title">👋 已开启新对话</div>
                        <div class="ai-welcome-desc">上下文将随当前页面与数据集自动附带，点击「你能做什么？」查看功能说明或直接提问：</div>
                        <div class="ai-starter-chips">
                            <button type="button" class="ai-starter-chip" data-ai-prompt="你能做什么？">✨ 你能做什么？</button>
                            <button type="button" class="ai-starter-chip" data-ai-prompt="帮我自动建树">🌲 帮我自动建树</button>
                            <button type="button" class="ai-starter-chip" data-ai-prompt="目标提升5%怎么调整">🎯 目标提升 5%</button>
                            <button type="button" class="ai-starter-chip" data-ai-prompt="当前数据有哪些风险异常？">🔍 排查风险异常</button>
                        </div>
                    </div>
                `;
            }
        }

        _detectKbDomain(engine) {
            if (!engine || !engine.columns || !engine.columns.length) return '';
            const h = this.inferSchemaAndTreeHeuristic(engine);
            if (h.domain === '通用经营分析') return '通用经营方法论';
            return h.domain || '';
        }

        _appendUserBubble(container, text) {
            if (!container) return;
            const hint = container.querySelector('.ai-welcome-hint');
            if (hint) hint.remove();
            const div = document.createElement('div');
            div.className = 'ai-msg-user';
            div.textContent = text;
            container.appendChild(div);
            container.scrollTop = container.scrollHeight;
        }

        _appendBotBubble(container) {
            if (!container) return null;
            const hint = container.querySelector('.ai-welcome-hint');
            if (hint) hint.remove();
            const div = document.createElement('div');
            div.className = 'ai-msg-bot';
            div.innerHTML = '<span style="color:var(--text-muted); font-size:12px;">正在分析...</span>';
            container.appendChild(div);
            container.scrollTop = container.scrollHeight;
            return div;
        }

        _fmt(val) {
            if (val === undefined || val === null || isNaN(val)) return '0';
            return Number(val).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
        }

        // 按北极星指标单位格式化（比率型显示为百分比，保留 1 位小数）
        _fmtNs(val, engine) {
            if (typeof val === 'number' && isFinite(val)) {
                const note = engine && engine.getMetricNote ? String(engine.getMetricNote(engine.northStarCol) || '') : '';
                if (/[%％]|百分比|百分数/.test(note)) {
                    const n = Math.abs(val) <= 1.5 ? val * 100 : val;
                    return `${n.toFixed(1)}%`;
                }
            }
            return this._fmt(val);
        }

        // =====================================================================
        // 配置管理（委托给 LlmClient）
        // =====================================================================
        getConfig() { return this.llm.getConfig(); }
        saveConfig(cfg) { this.llm.saveConfig(cfg); }
        isConfigured() { return this.llm.isConfigured(); }

        // =====================================================================
        // 上下文构建（打包数据集、指标体系、回测、沙盘与当前页面状态）
        // =====================================================================
        buildContext(engine, leafOverrides, extraCtx = {}) {
            if (!engine || !engine.northStarCol) {
                return {
                    scope: 'empty',
                    pageContext: extraCtx || {},
                    message: '尚未导入数据集，请先在「数据集列表」导入数据或载入示范数据。'
                };
            }
            const attr = engine.computeAttribution(leafOverrides || {});
            const reachable = engine.getReachableCols(engine.northStarCol);
            // 回测对大数据量代价高，仅样本较小时计算（提升响应速度）
            const bt = (typeof engine.evaluateBacktest === 'function' && engine.rawData.length <= 80)
                ? engine.evaluateBacktest()
                : { validCount: 0 };
            const profile = typeof engine.getDatasetProfile === 'function' ? engine.getDatasetProfile() : null;
            const baseVals = engine.getBaseValues();
            const currentNS = attr.finalNorthStar;
            // 敏感度只计算绝对值最大的前 8 个底层输入，避免全量叶子逐项推演拖慢响应
            const sensitivities = engine.getLeafColumns()
                .map(leaf => ({ name: leaf, abs: Math.abs(baseVals[leaf] || 0) }))
                .sort((a, b) => b.abs - a.abs)
                .slice(0, 8)
                .map(({ name: leaf }) => {
                    const cur = (leafOverrides && leafOverrides[leaf] !== undefined) ? leafOverrides[leaf] : baseVals[leaf];
                    const dv = Math.abs(cur) > 1e-4 ? Math.abs(cur) * 0.05 : 1;
                    const nextNS = engine.evaluateTree({ ...(leafOverrides || {}), [leaf]: cur + dv }).northStarValue;
                    return { name: leaf, delta: Number((nextNS - currentNS).toFixed(2)), slope: Number(((nextNS - currentNS) / dv).toFixed(4)) };
                })
                .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
            return {
                scope: 'active_dataset',
                pageContext: {
                    currentView: extraCtx.currentView || 'ds-list',
                    treeMode: extraCtx.treeMode || 'hybrid',
                    activeTreeStep: extraCtx.activeTreeStep || 1,
                    activeTreeSchemeName: extraCtx.activeTreeSchemeName || '',
                    treeSchemesCount: extraCtx.treeSchemesCount || 0,
                    datasetName: extraCtx.datasetName || '',
                    datasetCount: extraCtx.datasetCount || 0,
                    calcSchemeName: extraCtx.calcSchemeName || '',
                    calcSchemeMode: extraCtx.calcSchemeMode || '',
                    sandboxSchemesCount: extraCtx.sandboxSchemesCount || 0,
                    reportsCount: extraCtx.reportsCount || 0
                },
                timeCol: engine.timeCol,
                timeGrain: engine.timeGrain,
                northStarCol: engine.northStarCol,
                baseNorthStarValue: attr.baseNorthStar,
                northStarValue: attr.finalNorthStar,
                totalDelta: attr.totalDelta,
                sampleCount: engine.rawData.length,
                missingTotal: profile ? profile.missingTotal : 0,
                backtest: bt.validCount > 0 ? { validCount: bt.validCount, mapePct: Number(bt.mape.toFixed(2)), r2: Number(bt.r2.toFixed(4)) } : null,
                columns: engine.columns.slice(0, 30).map(c => ({
                    name: c.name, latest: c.latest, mean: c.mean, min: c.dataMin, max: c.dataMax, missing: c.missingCount || 0,
                    polarity: engine.getMetricPolarity(c.name), aggType: engine.getAggType(c.name), note: engine.getMetricNote(c.name)
                })),
                nodes: reachable.map(col => {
                    const node = engine.nodes[col];
                    if (!node || node.type === 'leaf') return { name: col, type: 'leaf' };
                    if (node.type === 'formula') return { name: col, type: 'formula', formula: node.formula };
                    if (node.type === 'fitted') return {
                        name: col, type: 'fitted', fitType: node.fit.fitType, equation: node.fit.equationStr,
                        r2: node.fit.r2 !== undefined ? Number(node.fit.r2.toFixed(4)) : null,
                        adjR2: node.fit.adjR2 !== undefined ? Number(node.fit.adjR2.toFixed(4)) : null,
                        rmse: node.fit.rse !== undefined ? Number(node.fit.rse.toFixed(2)) : null,
                        mape: node.fit.mape !== undefined ? Number(node.fit.mape.toFixed(2)) : null,
                        aic: node.fit.aic !== undefined ? Number(node.fit.aic.toFixed(2)) : null,
                        testR2: node.fit.testR2 !== undefined ? node.fit.testR2 : null,
                        testRmse: node.fit.testRmse !== undefined ? node.fit.testRmse : null,
                        testMape: node.fit.testMape !== undefined ? node.fit.testMape : null,
                        featureCols: node.fit.featureCols || []
                    };
                    return { name: col, type: 'unknown' };
                }),
                sensitivities,
                factors: (attr.factors || []).map(f => ({ name: f.name, contribution: Number(f.value.toFixed(2)) })),
                leafOverrides: leafOverrides || {},
                workspace: {
                    datasets: extraCtx.datasets || [],
                    treeSchemes: extraCtx.treeSchemes || [],
                    scenarios: extraCtx.sandboxSchemes || [],
                    reports: extraCtx.reports || [],
                    periodCompare: extraCtx.periodCompare || null,
                    goalSeek: extraCtx.goal || null,
                    combinedGoal: extraCtx.combinedGoal || null
                }
            };
        }

        // =====================================================================
        // LLM 调用（委托给 LlmClient）
        // =====================================================================
        async streamChat(messages, onDelta) { return this.llm.streamChat(messages, onDelta); }
        async proxyChat(messages) { return this.llm.proxyChat(messages); }

        // 清理回答：去掉思考过程/推理块，只保留最终结论
        _cleanAnswer(md) {
            let s = String(md || '');
            // 已闭合的 think/thinking/reasoning 块
            s = s.replace(/<think[\s\S]*?<\/think>/gi, '');
            s = s.replace(/<thinking[\s\S]*?<\/thinking>/gi, '');
            s = s.replace(/<reasoning[\s\S]*?<\/reasoning>/gi, '');
            // 未闭合的 think/thinking/reasoning 块（流式输出过程中）
            s = s.replace(/<think[\s\S]*$/gi, '');
            s = s.replace(/<thinking[\s\S]*$/gi, '');
            s = s.replace(/<reasoning[\s\S]*$/gi, '');
            // 其他常见的思考过程标记
            s = s.replace(/【[思考推理]过程?】[\s\S]*?(?=\n#|\n##|$)/g, '');
            s = s.replace(/(?:思考过程|推理过程|Thinking|Reasoning)\s*[:：][\s\S]*?(?=\n#|\n##|$)/g, '');
            // 归一化 LaTeX：把 \[...\] / \(...\) 内的换行折叠成单行公式，便于渲染
            s = s.replace(/\\\[([\s\S]*?)\\\]/g, (m, f) => '\\[' + f.replace(/\s+/g, ' ').trim() + '\\]');
            s = s.replace(/\\\(([\s\S]*?)\\\)/g, (m, f) => '\\(' + f.replace(/\s+/g, ' ').trim() + '\\)');
            return s.trim();
        }

        stopGeneration() {
            if (this._abortController) {
                try { this._abortController.abort(); } catch (e) { /* ignore */ }
                this._abortController = null;
            }
            if (this._typeTimer) {
                clearInterval(this._typeTimer);
                this._typeTimer = null;
            }
            this.isTyping = false;
        }

        clearHistory() {
            this.stopGeneration();
            this.chatHistory = [];
        }

        // 统一 agent 调用：LLM 优先，失败/未配置回退本地（支持多轮对话气泡 + 中断控制）
        async askAgent(roleId, engine, leafOverrides, containerId, question, extraCtx = {}) {
            const container = document.getElementById(containerId);
            const effectiveRole = roleId || this.activeModule || 'workflow';
            const role = AGENT_MODULES[effectiveRole] || AGENT_MODULES.general;
            const displayQ = question || role.name;
            const onBusy = typeof extraCtx.onBusyChange === 'function' ? extraCtx.onBusyChange : () => {};

            this.stopGeneration();
            this._abortController = new AbortController();
            const signal = this._abortController.signal;

            this._appendUserBubble(container, displayQ);
            const botBubble = this._appendBotBubble(container);
            this.isTyping = true;
            onBusy(true);

            const isCompound = question ? this.isCompoundActionRequest(question) : false;

            // 单步简单指令：优先由确定性引擎直接执行（0 幻觉、0 延迟）
            if (question && !(this.isConfigured() && isCompound)) {
                const actionReply = this.tryExecuteAction(question, engine, leafOverrides, extraCtx);
                if (actionReply) {
                    this.isTyping = false;
                    onBusy(false);
                    this.typewriteMarkdown(botBubble || containerId, actionReply);
                    return;
                }
            }

            let fallbackPrefix = '';
            if (this.isConfigured()) {
                try {
                    const context = this.buildContext(engine, leafOverrides, extraCtx);
                    const kbDomain = this._detectKbDomain(engine);
                    const prior = this.knowledge.query(displayQ, { module: effectiveRole, domain: kbDomain, minScore: 0.35 });
                    const priorHint = (prior && prior.entry && prior.entry.answer)
                        ? `\n历史高分分析框架参考（可在此基础上优化结构，数值必须严格以当前上下文 JSON 为准）：${this._extractKbSections(prior.entry.answer).join(' → ') || prior.entry.question}`
                        : '';
                    const userPrompt = `当前模块：${role.name}（${role.hint}）${priorHint}\n当前系统上下文 JSON：\n${JSON.stringify(context, null, 0)}\n\n用户问题：${displayQ}`;
                    const recentHistory = this.chatHistory.slice(-8);
                    const systemWithRules = role.system + '\n\n【工具调用规范】当用户要求调参、目标反推、组合达标、自动建树或生成报告（尤其是多步复合指令）时，请主动按顺序调用工具执行，再基于工具返回的真实数值汇总结论；不要编造未执行的数值。\n【硬性要求】始终使用简体中文回答，不要输出英文；不要输出思考过程、推理步骤或任何中间内容，只给出最终结论。';
                    const messages = [
                        { role: 'system', content: systemWithRules },
                        ...recentHistory,
                        { role: 'user', content: userPrompt }
                    ];
                    let full = '';
                    let executedTools = [];
                    const useProxy = typeof window !== 'undefined' && !!window.__cloudBackendReady;
                    const tools = this.getToolDefinitions(engine);

                    try {
                        const loopRes = await this.runToolCallingLoop(messages, tools, engine, leafOverrides, extraCtx, (stepIdx, toolName) => {
                            if (botBubble) {
                                botBubble.innerHTML = this.simpleMarkdownToHtml(`> 正在执行第 ${stepIdx} 步工具调用：\`${toolName}\`…`);
                            }
                            if (container) container.scrollTop = container.scrollHeight;
                        }, { useProxy, signal });
                        full = loopRes.content || '';
                        executedTools = loopRes.executedTools || [];
                    } catch (toolErr) {
                        if (toolErr && toolErr.name === 'AbortError') throw toolErr;
                        if (isCompound && question) {
                            const singleFallback = this.tryExecuteAction(question, engine, leafOverrides, extraCtx);
                            if (singleFallback) {
                                this.isTyping = false;
                                onBusy(false);
                                this.typewriteMarkdown(botBubble || containerId, singleFallback);
                                return;
                            }
                        }
                        if (useProxy) {
                            full = await this.proxyChat(messages, { signal });
                        } else {
                            await this.streamChat(messages, (delta) => {
                                full += delta;
                                const cleaned = this._cleanAnswer(full);
                                if (botBubble && cleaned) {
                                    botBubble.innerHTML = this.simpleMarkdownToHtml(cleaned);
                                }
                                if (container) {
                                    container.scrollTop = container.scrollHeight;
                                }
                            }, { signal });
                        }
                    }
                    // 只保留最终结论：清理思考过程/推理块，并最终渲染一次
                    full = this._cleanAnswer(full);
                    if (botBubble) {
                        const traceHtml = executedTools.length > 0 ? this._renderToolTraceHtml(executedTools) : '';
                        botBubble.innerHTML = traceHtml + this.simpleMarkdownToHtml(full);
                        botBubble.dataset.md = full;
                    }
                    if (container) container.scrollTop = container.scrollHeight;
                    this.chatHistory.push({ role: 'user', content: displayQ });
                    this.chatHistory.push({ role: 'assistant', content: full });
                    if (this.chatHistory.length > 8) this.chatHistory = this.chatHistory.slice(-8);
                    let addedKbEntry = null;
                    if (full && displayQ) {
                        addedKbEntry = this.knowledge.add({
                            question: displayQ,
                            answer: full,
                            module: effectiveRole,
                            domain: kbDomain || '通用经营方法论',
                            northStarCol: engine ? engine.northStarCol : '',
                            source: 'llm'
                        });
                    }
                    if (botBubble) {
                        this._attachBotActions(botBubble, full, addedKbEntry && addedKbEntry.id ? addedKbEntry.id : '');
                        if (container) container.scrollTop = container.scrollHeight;
                    }
                    this.isTyping = false;
                    this._abortController = null;
                    onBusy(false);
                    return;
                } catch (e) {
                    if (e && e.name === 'AbortError') {
                        if (botBubble) {
                            const partial = botBubble.innerHTML || '';
                            botBubble.innerHTML = (partial ? partial + '<br>' : '') + '<span style="font-size:11.5px; color:#64748b;">⏹ 已停止生成</span>';
                        }
                        this.isTyping = false;
                        this._abortController = null;
                        onBusy(false);
                        return;
                    }
                    fallbackPrefix = `> 大模型请求失败（${e.message}），已自动回退本地规则引擎：\n\n`;
                }
            }
            this.isTyping = false;
            this._abortController = null;
            onBusy(false);
            this._askLocal(effectiveRole, engine, leafOverrides, botBubble || containerId, question, fallbackPrefix, extraCtx);
        }

        _renderToolTraceHtml(executedTools) {
            const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            const items = executedTools.map((t, idx) => {
                const argsStr = esc(JSON.stringify(t.args || {}));
                const resPreview = esc(String(t.result || '').replace(/\s+/g, ' ').slice(0, 120));
                return `<div class="ai-trace-step"><b>#${idx + 1} <code>${esc(t.name)}</code></b><div class="ai-trace-meta">入参：<code>${argsStr}</code></div><div class="ai-trace-res">回执：${resPreview}</div></div>`;
            }).join('');
            return `<details class="ai-tool-trace"><summary>🛠️ 已协同调用 ${executedTools.length} 步工具（点击展开执行轨迹）</summary><div class="ai-tool-trace-body">${items}</div></details>`;
        }

        // =====================================================================
        // 增强版多意图本地规则引擎（离线/未配置大模型时提供深度分析）
        // =====================================================================
        // 从知识库历史大模型回答中提取结构化章节框架（标题 + 风格）
        _extractKbSections(answerText) {
            const lines = String(answerText || '').split(/\r?\n/);
            const sections = [];
            lines.forEach(line => {
                const t = line.trim();
                const hMatch = t.match(/^#{1,4}\s+(.+)$/);
                const bMatch = !hMatch && t.match(/^\*\*([一二三四五六七八九十\d]+[.、．]\s*.+?)\*\*$/);
                const title = (hMatch ? hMatch[1] : (bMatch ? bMatch[1] : '')).replace(/\*\*/g, '').trim();
                if (title && title.length <= 40 && sections.length < 6) {
                    sections.push(title);
                }
            });
            return sections;
        }

        // 实时采集当前数据集与指标树的真实指标事实（严禁使用知识库里的旧数据）
        _collectLiveFacts(engine, leafOverrides, extraCtx = {}) {
            const profile = engine.getDatasetProfile ? engine.getDatasetProfile() : { metricCount: engine.columns.length };
            const periodCount = engine.rawData ? engine.rawData.length : 0;
            const metricCount = profile.metricCount || (engine.columns ? engine.columns.length : 0);
            const ns = engine.northStarCol;
            const nsColObj = (engine.columns || []).find(c => c.name === ns);
            const baseRes = engine.evaluateTree({});
            const curRes = engine.evaluateTree(leafOverrides || {});
            const baseNS = baseRes.northStarValue;
            const curNS = curRes.northStarValue;
            const deltaNS = curNS - baseNS;
            const reachable = engine.getReachableCols(ns);
            const formulaCols = reachable.filter(c => engine.nodes[c]?.type === 'formula');
            const fittedCols = reachable.filter(c => engine.nodes[c]?.type === 'fitted');
            const leafCols = engine.getLeafColumns();
            const bt = typeof engine.evaluateBacktest === 'function' ? engine.evaluateBacktest() : { validCount: 0, r2: 0, mape: 0, rmse: 0 };
            const corrs = (typeof engine.computeCorrelations === 'function' && ns) ? engine.computeCorrelations(ns).slice(0, 5) : [];
            const attr = (Object.keys(leafOverrides || {}).length > 0 && typeof engine.computeAttribution === 'function')
                ? engine.computeAttribution(leafOverrides)
                : null;
            const colStats = profile.columnStats || [];
            const zeroCols = colStats.filter(c => c.zeroRatio > 0.3).map(c => `${c.name}(零值占比 ${(c.zeroRatio * 100).toFixed(0)}%)`);
            const volatileCols = colStats
                .filter(c => Math.abs(c.mean) > 1e-6 && (c.std / Math.abs(c.mean)) > 0.45)
                .map(c => ({ name: c.name, cv: c.std / Math.abs(c.mean) }))
                .sort((a, b) => b.cv - a.cv)
                .slice(0, 4);

            // 计算单因子 +10% 敏感度与弹性排行（最多取前 12 个叶子）
            const sensitivities = [];
            leafCols.slice(0, 18).forEach(leaf => {
                const v0 = baseRes.values[leaf] !== undefined ? baseRes.values[leaf] : 0;
                const dv = Math.abs(v0) > 1e-4 ? v0 * 0.1 : 1;
                const ns1 = engine.evaluateTree({ [leaf]: v0 + dv }).northStarValue;
                const delta = ns1 - baseNS;
                if (Math.abs(delta) < 1e-9) return;
                const elasticity = (Math.abs(baseNS) > 1e-9 && Math.abs(v0) > 1e-9)
                    ? (delta / baseNS) / (dv / v0)
                    : 0;
                const isNeg = engine.isNegativeMetric ? engine.isNegativeMetric(leaf) : false;
                sensitivities.push({ name: leaf, baseVal: v0, delta, elasticity, isNeg, pctText: Math.abs(v0) > 1e-4 ? '+10%' : '+1' });
            });
            sensitivities.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));

            // 周期极值与最新一期对比
            let periodInfo = null;
            if (periodCount >= 2 && ns) {
                const rows = engine.rawData;
                const tCol = engine.timeCol;
                const getLabel = (r, idx) => (tCol && r[tCol] !== undefined && r[tCol] !== '') ? String(r[tCol]) : `第${idx + 1}期`;
                const prevR = rows[periodCount - 2], lastR = rows[periodCount - 1];
                let minR = rows[0], maxR = rows[0], minIdx = 0, maxIdx = 0;
                rows.forEach((r, idx) => {
                    if (Number(r[ns]) < Number(minR[ns])) { minR = r; minIdx = idx; }
                    if (Number(r[ns]) > Number(maxR[ns])) { maxR = r; maxIdx = idx; }
                });
                periodInfo = {
                    firstLabel: getLabel(rows[0], 0),
                    lastLabel: getLabel(lastR, periodCount - 1),
                    prevLabel: getLabel(prevR, periodCount - 2),
                    lastVal: Number(lastR[ns]) || 0,
                    prevVal: Number(prevR[ns]) || 0,
                    minLabel: getLabel(minR, minIdx),
                    minVal: Number(minR[ns]) || 0,
                    maxLabel: getLabel(maxR, maxIdx),
                    maxVal: Number(maxR[ns]) || 0
                };
            }

            return {
                profile, periodCount, metricCount, ns, nsColObj, baseNS, curNS, deltaNS,
                reachable, formulaCols, fittedCols, leafCols, bt, corrs, attr,
                zeroCols, volatileCols, sensitivities, periodInfo, extraCtx
            };
        }

        // 按知识库学到的回答框架，套用当前数据集与指标树的实时计算结果生成丰富分析
        _synthesizeWithKbFramework(hit, roleId, engine, leafOverrides, prefix, extraCtx) {
            const f = this._collectLiveFacts(engine, leafOverrides, extraCtx);
            const sections = this._extractKbSections(hit.entry.answer);
            const fmtV = (v, col) => {
                const u = String(engine.getMetricNote ? (engine.getMetricNote(col || f.ns) || '') : '').trim();
                if (/[%％]|百分比|百分数/.test(u) && typeof v === 'number' && isFinite(v)) {
                    return (Math.abs(v) <= 1.5 ? v * 100 : v).toFixed(2) + '%';
                }
                const base = this.formatNumber ? this.formatNumber(v) : Number(v || 0).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
                return u ? `${base} ${u}` : base;
            };
            const nsNode = engine.nodes[f.ns];
            const hasTree = f.reachable.some(c => engine.nodes[c] && engine.nodes[c].type !== 'leaf');

            let md = prefix || '';
            const usedBuckets = new Set();
            const renderBlock = (title) => {
                if (/数据|概览|质量|缺失|样本|体检|范围/.test(title) && !usedBuckets.has('data')) {
                    usedBuckets.add('data');
                    let s = `• **样本与范围**：共 **${f.periodCount}** 期${f.periodInfo ? `（${f.periodInfo.firstLabel} 至 ${f.periodInfo.lastLabel}）` : ''}，包含 **${f.metricCount}** 个数值指标，时间维度 \`${engine.timeCol}\`。\n`;
                    if (f.nsColObj) {
                        s += `• **北极星画像（${f.ns}）**：均值 **${fmtV(f.nsColObj.mean)}**，区间 **[${fmtV(f.nsColObj.dataMin)} ~ ${fmtV(f.nsColObj.dataMax)}]**，最新一期 **${fmtV(f.nsColObj.latest)}**。\n`;
                    }
                    s += f.zeroCols.length > 0
                        ? `• **数据质量预警**：${f.zeroCols.slice(0, 4).join('、')} 存在较多零值，拟合与反推时需留意业务发生频次。\n`
                        : `• **数据完整度**：各核心指标无显著缺失或稀疏异常，满足建模与多期推演要求。\n`;
                    if (f.volatileCols.length > 0) {
                        s += `• **高波动指标**：${f.volatileCols.map(v => `${v.name}(离散系数 ${(v.cv * 100).toFixed(0)}%)`).join('、')}。\n`;
                    }
                    return s;
                }
                if (/结构|树|公式|拟合|回测|口径|体系|拓扑/.test(title) && !usedBuckets.has('tree')) {
                    usedBuckets.add('tree');
                    let s = hasTree
                        ? `• **因果树拓扑**：北极星 **${f.ns}** 已构建 **${f.reachable.length}** 个关联节点（公式 ${f.formulaCols.length} 个 / 拟合 ${f.fittedCols.length} 个 / 底层可调项 ${f.leafCols.length} 个）。\n`
                        : `• **因果树拓扑**：当前 **${f.ns}** 尚未配置下级公式或拟合拆分，处于单节点初始状态。\n`;
                    if (nsNode && nsNode.type === 'formula') s += `• **顶层核心公式**：\`${f.ns} = ${nsNode.formula}\`\n`;
                    if (f.fittedCols.length > 0) {
                        const fitDetails = f.fittedCols.slice(0, 3).map(c => {
                            const fit = engine.nodes[c]?.fit;
                            return fit ? `**${c}**（R²=${(fit.r2 * 100).toFixed(1)}%）` : c;
                        });
                        s += `• **拟合节点精度**：${fitDetails.join('、')}。\n`;
                    }
                    if (f.bt.validCount > 0) {
                        const grade = f.bt.mape < 1 ? '严格闭环（误差极微）' : (f.bt.mape < 10 ? '精度优良' : '建议优化拟合形式或补充特征');
                        s += `• **逐期回测校验**：${f.bt.validCount} 期样本整体 **R² = ${(f.bt.r2 * 100).toFixed(1)}%**，**MAPE = ${f.bt.mape.toFixed(2)}%**（${grade}）。\n`;
                    }
                    return s;
                }
                if (/归因|敏感|影响|驱动|测算|情景|波动|对比|指标|基准|状态/.test(title) && !usedBuckets.has('calc')) {
                    usedBuckets.add('calc');
                    let s = `• **北极星实时水平**：基准 **${fmtV(f.baseNS)}**`;
                    if (Math.abs(f.deltaNS) > 1e-6) {
                        s += ` → 当前推演 **${fmtV(f.curNS)}**（变动 ${f.deltaNS >= 0 ? '+' : ''}${fmtV(f.deltaNS)}）`;
                    }
                    s += `。\n`;
                    if (f.attr && f.attr.factors.length > 0) {
                        s += `\n| 驱动因子 | 贡献变动 | 影响方向 |\n|---|---|---|\n`;
                        f.attr.factors.slice(0, 5).forEach(x => {
                            s += `| ${x.name} | ${x.value >= 0 ? '+' : ''}${fmtV(x.value)} | ${x.value >= 0 ? '正向拉动' : '负向拖累'} |\n`;
                        });
                    } else if (f.sensitivities.length > 0) {
                        s += `\n| 排名 | 底层可调因子 | 单项调整 | 带动 ${f.ns} 变动 | 弹性方向 |\n|---|---|---|---|---|\n`;
                        f.sensitivities.slice(0, 5).forEach((x, idx) => {
                            s += `| ${idx + 1} | ${x.name} | ${x.pctText} | ${x.delta >= 0 ? '+' : ''}${fmtV(x.delta)} | ${x.isNeg ? '负向成本项（宜降）' : '正向增益项（宜升）'} |\n`;
                        });
                    } else if (f.corrs.length > 0) {
                        s += `• **强相关指标**：${f.corrs.slice(0, 4).map(c => `${c.name}(r=${c.r.toFixed(2)})`).join('、')}。\n`;
                    }
                    return s;
                }
                if (/建议|优化|行动|风险|下步|策略|总结|结论/.test(title) && !usedBuckets.has('advice')) {
                    usedBuckets.add('advice');
                    if (!hasTree) {
                        return `1. 前往「**体系设计与罗盘**」为 **${f.ns}** 搭建公式或拟合关系；\n2. 优先纳入强相关因子（如 ${f.corrs.slice(0, 2).map(c => c.name).join('、') || '核心收入/成本项'}）；\n3. 完成逐期回测校验后再开展参数联动与目标达标反推。\n`;
                    }
                    const top1 = f.sensitivities[0];
                    const top2 = f.sensitivities[1];
                    let s = '';
                    if (top1) {
                        const act1 = top1.delta >= 0 ? '提升' : '压降';
                        s += `1. **聚焦最高杠杆因子**：**${top1.name}** 对 ${f.ns} 敏感度最高，建议优先制定${act1}专项动作；\n`;
                    }
                    if (top2) {
                        s += `2. **协同优化次核心因子**：配合调节 **${top2.name}**，可在「目标达标反推」中一键生成多参数组合方案；\n`;
                    }
                    s += `3. **情景留痕与汇报**：在「参数联动测算」保存多套情景对比，一键生成经营测算报告并导出 PDF。\n`;
                    return s;
                }
                return null;
            };

            let renderedCount = 0;
            if (sections.length > 0) {
                sections.forEach(secTitle => {
                    const block = renderBlock(secTitle);
                    if (block) {
                        md += `### ${secTitle}\n${block}\n`;
                        renderedCount++;
                    }
                });
            }
            if (renderedCount === 0) {
                md += `### 综合经营诊断（${f.ns} · ${f.periodCount} 期）\n`;
                md += [
                    renderBlock('数据概览') ? `#### 一、数据画像与质量\n${renderBlock('数据概览')}` : '',
                    renderBlock('体系结构') ? `#### 二、指标树结构与回测\n${renderBlock('体系结构')}` : '',
                    renderBlock('归因测算') ? `#### 三、关键驱动与敏感度\n${renderBlock('归因测算')}` : '',
                    renderBlock('优化建议') ? `#### 四、可执行优化建议\n${renderBlock('优化建议')}` : ''
                ].filter(Boolean).join('\n');
            }
            return md;
        }

        _askLocal(roleId, engine, leafOverrides, targetElOrId, question, prefix = '', extraCtx = {}) {
            const role = AGENT_MODULES[roleId] || AGENT_MODULES.general;
            const isModuleQuickBtn = !String(question || '').trim();
            const lookupQ = isModuleQuickBtn ? role.name : String(question).trim();
            const ns = engine && engine.northStarCol ? String(engine.northStarCol) : '';

            // 快捷按钮模式：始终基于当前工作区与真实数据集输出全景引导与实时分析
            if (isModuleQuickBtn) {
                if (roleId === 'workflow') {
                    this.navigateLocal(engine, leafOverrides, targetElOrId, prefix, extraCtx);
                } else if (roleId === 'data') {
                    this.auditDataLocal(engine, targetElOrId, prefix, extraCtx);
                } else if (roleId === 'tree') {
                    this.diagnoseTreeStructureLocal(engine, targetElOrId, prefix, extraCtx);
                } else if (roleId === 'calc') {
                    this.analyzeCalcModuleLocal(engine, leafOverrides, targetElOrId, prefix, extraCtx);
                } else if (roleId === 'report') {
                    this.answerReportLocal(engine, leafOverrides, targetElOrId, prefix, extraCtx);
                } else {
                    this.answerWorkspaceSummaryLocal(engine, leafOverrides, targetElOrId, prefix, extraCtx);
                }
                return;
            }
            // 反馈闭环：未指定具体数据集/体系且非模块全景泛问时，优先检索问答库
            const skipKbForExplicit = !!(extraCtx && extraCtx.resolvedContext && extraCtx.resolvedContext.explicit);
            const isLiveModuleQuery = /^(?:请|帮我)?(?:查看|分析|看看|说明|介绍|检查|说一下)?(?:一下|下)?(?:当前|最新|全部)?(?:工作区)?(?:指标体系|体系|体系方案|数据|数据集|流程|领航|测算|测算工具|报告|经营测算报告)[？?。！!]?$/.test(lookupQ);
            if (lookupQ && !skipKbForExplicit && !isLiveModuleQuery) {
                const kbDomain = this._detectKbDomain(engine);
                const hit = this.knowledge.query(lookupQ, { module: roleId, domain: kbDomain, minScore: 0.46 })
                    || this.knowledge.query(lookupQ, { domain: kbDomain, minScore: 0.54 });
                if (hit && hit.entry && hit.entry.answer) {
                    this.knowledge.markHit(hit.entry.id);
                    this.typewriteMarkdown(targetElOrId, prefix + hit.entry.answer, null, { kbId: hit.entry.id });
                    return;
                }
            }
            this.answerQuestionLocal(question, engine, leafOverrides, targetElOrId, prefix, extraCtx);
        }

        // 模块 1：流程引导（本地规则）
        navigateLocal(engine, leafOverrides, targetElOrId, prefix = '', extraCtx = {}) {
            if (!engine || !engine.columns || engine.columns.length === 0) {
                this.typewriteMarkdown(targetElOrId, prefix +
                    `### 流程引导：第 1 步（导入数据）\n\n` +
                    `当前尚未载入数据集。建议操作：\n` +
                    `• 在 **「数据集列表」** 点击「+ 新建数据」，上传 Excel / CSV 文件（需含日期 / 周 / 月 / 季 / 年时间列）；\n` +
                    `• 导入后在「数据概览」选择该数据集，核对字段、时间范围与指标口径；\n` +
                    `• 再到 **「体系方案列表」** 点击「新建体系方案」，确认数据集、方案名称、北极星指标和搭建方式。`
                );
                return;
            }
            const reachable = engine.getReachableCols(engine.northStarCol);
            const hasTree = reachable.some(c => engine.nodes[c] && engine.nodes[c].type !== 'leaf');
            const overrideCnt = Object.keys(leafOverrides || {}).length;
            const bt = typeof engine.evaluateBacktest === 'function' ? engine.evaluateBacktest() : { validCount: 0 };
            const view = extraCtx.currentView || '';
            const viewLabels = {
                'ds-list': '数据集列表', 'ds-explore': '数据概览',
                'tree-list': '体系方案列表', 'tree-design': '体系设计与罗盘',
                'calc-compare': '经营测算报告', 'calc-period': '周期变动对比',
                'calc-sim': '参数联动测算', 'calc-goal': '目标达标反推',
                'calc-report-detail': '报告详情', 'ai-config': 'AI 配置', 'faq': 'FAQ 指南'
            };

            let md = prefix + `### 流程领航 · 当前状态与下一步建议\n\n`;
            md += `工作台标准闭环为：**① 数据集管理 → ② 指标体系设计 → ③ 经营测算 → ④ 经营报告**。\n\n`;
            md += `**工作区全局资产**：共 **${extraCtx.datasetCount || 1}** 个数据集、**${(extraCtx.treeSchemesSummary || []).length || extraCtx.treeSchemesCount || 0}** 套指标体系方案、**${extraCtx.reportsCount || 0}** 份已保存报告。\n`;
            md += `• **当前所在页面**：${viewLabels[view] || '工作台'}\n`;
            md += `• **当前数据集**：${extraCtx.datasetName || engine.northStarCol}（**${engine.rawData.length}** 期，时间列 \`${engine.timeCol}\`，**${engine.columns.length}** 个指标）\n`;
            md += `• **指标树进度**：**${engine.northStarCol}** ${hasTree ? `已接入 **${reachable.length}** 个关联节点` : '尚未配置下级拆分关系'}\n`;
            if (extraCtx.activeTreeSchemeName) md += `• **当前编辑体系**：${extraCtx.activeTreeSchemeName}\n`;
            if (extraCtx.calcSchemeName) md += `• **当前测算方案**：${extraCtx.calcSchemeName}${extraCtx.calcSchemeMode ? `（${extraCtx.calcSchemeMode}）` : ''}（已保存情景 ${extraCtx.sandboxSchemesCount || 0} 个）\n`;
            if (bt.validCount > 0) md += `• **模型回测**：MAPE = **${bt.mape.toFixed(2)}%**，整体 R² = **${(bt.r2 * 100).toFixed(1)}%**\n`;
            md += `\n**建议下一步操作**：\n`;

            if (!hasTree) {
                md += `1. 前往 **「体系方案列表」**，确认是否已有方案；没有则点击「新建体系方案」；\n`;
                md += `2. 在「体系设计与罗盘」选择纯公式、纯拟合、先公式后拟合或先拟合后公式，为 **${engine.northStarCol}** 配置拆分关系；\n`;
                md += `3. 完成拟合或公式后查看逐期回测，确认误差可接受。`;
            } else if (view === 'ds-list' || view === 'ds-explore') {
                md += `1. 在「数据概览」核对指标方向、统计口径和单位备注，修改后点击「保存口径设定」；\n`;
                md += `2. 查看趋势对比与分布，确认数据质量；\n`;
                md += `3. 进入「体系方案列表」新建或继续编辑体系方案。`;
            } else if (view === 'tree-list') {
                md += `1. 选择一套方案进入「体系设计与罗盘」继续编辑；\n`;
                md += `2. 如需新版本，点击「新建体系方案」，名称不能与已有方案重复；\n`;
                md += `3. 完成后查看回测和经营罗盘结构。`;
            } else if (view === 'tree-design') {
                md += `1. 按步骤完成指标关系配置，注意公式节点要能闭环到北极星；\n`;
                md += `2. 拟合节点对比 R²、调整 R²、RMSE、MAPE 与 AICc，并查看逐期回测；\n`;
                md += `3. 方案会自动保存；确认结构后可进入经营测算。`;
            } else if (view === 'calc-sim') {
                md += `1. 确认左上角已选择测算方案；未选择时先选择方案；\n`;
                if (overrideCnt === 0) md += `2. 调整底层参数或使用全局 ±% 快速设定，观察指标树与瀑布图联动；\n`;
                else md += `2. 当前已调整 **${overrideCnt}** 项参数，可继续调参或查看瀑布图归因；\n`;
                md += `3. 满意后点击「保存为测算情景」，需要输出时点击「保存测算报告」。`;
            } else if (view === 'calc-period') {
                md += `1. 确认测算方案与数据集；周期对比要求基准和对比来自同一数据集；\n`;
                md += `2. 选择基准周期和对比周期，查看瀑布图与利好 / 利空驱动；\n`;
                md += `3. 点击「保存测算报告」保存周期变动对比报告。`;
            } else if (view === 'calc-goal') {
                md += `1. 确认测算方案，并输入期望达标值；\n`;
                md += `2. 先看单项反推的覆盖率，再点击「生成组合达标方案」查看多参数组合；\n`;
                md += `3. 可将组合应用到参数联动测算，或保存为目标达标反推报告。`;
            } else if (view === 'calc-compare' || view === 'calc-report-detail') {
                md += `1. 在报告列表按类型查看周期对比、参数联动或目标反推报告；\n`;
                md += `2. 点击「查看」进入独立详情页，可返回列表或导出 PDF；\n`;
                md += `3. 如需新结果，回到对应测算页面重新计算并保存。`;
            } else if (extraCtx.calcSchemeName) {
                md += `1. 当前已选测算方案，可进入「参数联动测算」「周期变动对比」或「目标达标反推」；\n`;
                md += `2. 测算结果可保存为情景或报告；\n`;
                md += `3. 报告统一在「经营测算报告」查看和导出。`;
            } else {
                md += `1. 在「经营测算」任一页面选择测算方案；\n`;
                md += `2. 按需进行参数联动、周期对比或目标反推；\n`;
                md += `3. 结果保存后到「经营测算报告」查看。`;
            }
            this.typewriteMarkdown(targetElOrId, md);
        }

        // 模块 2：数据概览与质量体检（含工作区全部数据集清单）
        auditDataLocal(engine, targetElOrId, prefix = '', extraCtx = {}) {
            const dsList = Array.isArray(extraCtx.datasetsSummary) ? extraCtx.datasetsSummary : [];
            if (!engine || !engine.columns || engine.columns.length === 0) {
                this.typewriteMarkdown(targetElOrId, prefix + '### 数据助手\n\n请先在「数据集列表」导入数据后再执行数据体检。');
                return;
            }
            const n = engine.rawData.length;
            const profile = typeof engine.getDatasetProfile === 'function' ? engine.getDatasetProfile() : null;
            const missingCols = engine.columns.filter(c => (c.missingCount || 0) > 0);
            const constCols = engine.columns.filter(c => Math.abs(c.dataMax - c.dataMin) < 1e-9);

            // 离群点检测（超过均值 ± 2.2 倍标准差）
            const outliers = [];
            engine.columns.forEach(col => {
                if (!col.std || col.std < 1e-9) return;
                engine.rawData.forEach((row, idx) => {
                    const v = row[col.name];
                    if (typeof v === 'number' && !isNaN(v) && Math.abs(v - col.mean) > 2.2 * col.std) {
                        const period = (engine.timeCol && row[engine.timeCol]) ? row[engine.timeCol] : `第${idx + 1}期`;
                        outliers.push({ col: col.name, period, val: v, mean: col.mean });
                    }
                });
            });

            // 强共线性对检测（|r| >= 0.95）
            const highCorrPairs = [];
            for (let i = 0; i < engine.columns.length; i++) {
                const c1 = engine.columns[i].name;
                const corrs = engine.computeCorrelations(c1);
                corrs.forEach(item => {
                    if (item.absR >= 0.95 && c1 < item.name) {
                        highCorrPairs.push({ a: c1, b: item.name, r: item.r });
                    }
                });
            }

            let md = prefix + `### 数据助手 · 数据集全景与质量体检\n\n`;
            if (dsList.length > 0) {
                md += `**工作区已有数据集（共 ${dsList.length} 个）**：\n\n`;
                md += `| 数据集名称 | 期数 | 指标数 | 体系数 | 状态 |\n|---|---|---|---|---|\n`;
                dsList.forEach(d => {
                    md += `| ${d.name} | ${d.rows} 期 | ${d.metrics} 个 | ${d.schemeCount} 套 | ${d.active ? '**当前选中**' : '已保存'} |\n`;
                });
                md += `\n`;
            }
            md += `**当前数据集体检（${extraCtx.datasetName || engine.northStarCol}）**：\n`;
            md += `• **样本规模**：**${n}** 期（时间维度：\`${engine.timeCol}\`，跨度 ${profile ? `${profile.startPeriod} ~ ${profile.endPeriod}` : '-'}）\n`;
            md += `• **样本量评估**：${n >= 12 ? '样本充足，支持线性与非线性拟合' : (n >= 6 ? '样本中等，建议优先选用线性/幂律/二次多项式' : '样本偏少（<6期），复杂拟合易过拟合，建议补充历史期数')}\n`;
            md += `• **缺失值检查**：${missingCols.length === 0 ? '无缺失值（完整度 100%）' : missingCols.map(c => `\`${c.name}\` 缺 ${c.missingCount} 行`).join('、')}\n`;
            if (constCols.length > 0) {
                md += `• **无波动常数列**：${constCols.map(c => `\`${c.name}\``).join('、')}（历史数值无变化，不建议作为拟合因素）\n`;
            }
            if (outliers.length > 0) {
                md += `\n**异常波动提示（偏离均值 > 2.2σ）**：\n`;
                outliers.slice(0, 5).forEach(o => {
                    md += `• **${o.col}** 在 \`${o.period}\` 出现极值 **${this._fmt(o.val)}**（历史均值 ${this._fmt(o.mean)}）\n`;
                });
            } else {
                md += `• **离群波动**：未检出显著极端离群值。\n`;
            }
            if (highCorrPairs.length > 0) {
                md += `\n**高度相关指标对（|r| ≥ 0.95，多元回归时注意共线性）**：\n`;
                highCorrPairs.slice(0, 4).forEach(p => {
                    md += `• \`${p.a}\` 与 \`${p.b}\`（r = ${p.r.toFixed(3)}）\n`;
                });
            }
            this.typewriteMarkdown(targetElOrId, md);
        }

        // 专项：相关性分析
        analyzeCorrelationsLocal(engine, targetElOrId, prefix = '') {
            const corrs = engine.computeCorrelations(engine.northStarCol);
            let md = prefix + `### 与「${engine.northStarCol}」相关性排行\n\n`;
            md += `| 指标名称 | 皮尔逊相关系数 r | 关联方向与强度 |\n| :--- | :--- | :--- |\n`;
            corrs.slice(0, 8).forEach(c => {
                const dir = c.r >= 0 ? '正相关' : '负相关';
                const strength = c.absR >= 0.8 ? '强' : (c.absR >= 0.5 ? '中' : '弱');
                md += `| ${c.name} | ${c.r >= 0 ? '+' : ''}${c.r.toFixed(3)} | ${strength}${dir} |\n`;
            });
            md += `\n建议优先将强相关指标纳入「体系设计与罗盘」的公式或拟合模型中。`;
            this.typewriteMarkdown(targetElOrId, md);
        }

        // 专项：单指标敏感度深挖
        analyzeSingleMetricLocal(colName, engine, leafOverrides, targetElOrId, prefix = '') {
            const col = engine.columns.find(c => c.name === colName);
            const node = engine.nodes[colName];
            const baseVals = engine.getBaseValues();
            const curVal = leafOverrides[colName] !== undefined ? leafOverrides[colName] : baseVals[colName];

            const agg = engine.getAggType ? (engine.getAggType(colName) === 'mean' ? '均值' : '汇总') : '汇总';
            const pol = engine.getMetricPolarity ? engine.getMetricPolarity(colName) : 'positive';
            const polTxt = pol === 'negative' ? '负向（越低越好）' : (pol === 'neutral' ? '中性' : '正向（越高越好）');
            let md = prefix + `### 指标专项分析：${colName}\n\n`;
            md += `• **口径属性**：统计口径 **${agg}**，业务方向 **${polTxt}**\n`;
            md += `• **历史概况**：均值 ${this._fmt(col.mean)}，区间 [${this._fmt(col.dataMin)} ~ ${this._fmt(col.dataMax)}]，最新基准值 **${this._fmt(col.latest)}**。\n`;
            if (node && node.type === 'formula') {
                md += `• **节点类型**：公式计算（\`${colName} = ${node.formula}\`）。\n`;
            } else if (node && node.type === 'fitted' && node.fit) {
                md += `• **节点类型**：数据拟合（\`${node.fit.equationStr}\`，R² = ${(node.fit.r2 * 100).toFixed(1)}%）。\n`;
            } else {
                const baseNS = engine.evaluateTree(leafOverrides).northStarValue;
                const d10 = Math.abs(curVal) > 1e-4 ? curVal * 0.1 : 1;
                const upNS = engine.evaluateTree({ ...leafOverrides, [colName]: curVal + d10 }).northStarValue;
                const dnNS = engine.evaluateTree({ ...leafOverrides, [colName]: curVal - d10 }).northStarValue;
                md += `• **节点类型**：底层可调输入项（当前推演值 **${this._fmt(curVal)}**）。\n`;
                md += `• **双向敏感度测算**（相对当前值调整 ±10%）：\n`;
                md += `  - 上调至 \`${this._fmt(curVal + d10)}\` → **${engine.northStarCol}** 变动 **${upNS - baseNS >= 0 ? '+' : ''}${this._fmt(upNS - baseNS)}**\n`;
                md += `  - 下调至 \`${this._fmt(curVal - d10)}\` → **${engine.northStarCol}** 变动 **${dnNS - baseNS >= 0 ? '+' : ''}${this._fmt(dnNS - baseNS)}**\n`;
            }
            this.typewriteMarkdown(targetElOrId, md);
        }

        // 专项：全树敏感度排行
        answerSensitivityLocal(engine, leafOverrides, targetElOrId, prefix = '', question = '') {
            const baseVals = engine.getBaseValues();
            const baseNS = engine.evaluateTree(leafOverrides).northStarValue;
            const leaves = engine.getLeafColumns();
            const impacts = leaves.map(leaf => {
                const cur = leafOverrides[leaf] !== undefined ? leafOverrides[leaf] : baseVals[leaf];
                const stepDelta = Math.abs(cur) > 1e-4 ? cur * 0.1 : 1;
                const testOverrides = { ...leafOverrides, [leaf]: cur + stepDelta };
                const newNS = engine.evaluateTree(testOverrides).northStarValue;
                return { name: leaf, delta: newNS - baseNS, pctText: Math.abs(cur) > 1e-4 ? '+10%' : '+1' };
            }).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));

            let reply = prefix + `### 敏感度测算${question ? `：“${question}”` : ''}\n\n`;
            reply += `基于当前 **${engine.northStarCol}** 指标体系，各底层输入项单独向上微调后的影响排序：\n\n`;
            if (impacts.length > 0) {
                reply += `| 排名 | 底层输入项 | 调整幅度 | 北极星变动 |\n| :--- | :--- | :--- | :--- |\n`;
                impacts.slice(0, 6).forEach((im, i) => {
                    const s = im.delta >= 0 ? '+' : '';
                    reply += `| ${i + 1} | ${im.name} | ${im.pctText} | ${s}${this._fmt(im.delta)} |\n`;
                });
            } else {
                reply += `当前尚未搭建下级拆分关系，请先前往「体系设计与罗盘」配置公式或拟合关系。`;
            }
            this.typewriteMarkdown(targetElOrId, reply);
        }

        // 1. 总结本次沙盘调参的涨跌原因（本地）
        generateAttributionReportLocal(engine, leafOverrides, targetElOrId, prefix = '') {
            if (!engine || !engine.northStarCol) {
                this.typewriteMarkdown(targetElOrId, prefix + '### 提示\n\n请先在「数据集列表」中导入数据，并在「体系设计与罗盘」中选定北极星指标。');
                return;
            }
            const attr = engine.computeAttribution(leafOverrides);
            const delta = attr.totalDelta;
            const sign = delta >= 0 ? '+' : '';
            const trend = delta > 0 ? '提升' : (delta < 0 ? '下降' : '持平');

            let md = prefix + `### 变动归因分析 · ${engine.northStarCol}\n\n`;
            md += `• **基准值**：${this._fmt(attr.baseNorthStar)}\n`;
            md += `• **推演值**：**${this._fmt(attr.finalNorthStar)}**（较基准${trend} **${sign}${this._fmt(delta)}**）\n\n`;
            if (attr.factors.length === 0) {
                md += `当前尚未调整任何底层输入参数。调整参数后，系统将自动拆解各因素对 **${engine.northStarCol}** 的贡献。`;
            } else {
                const sorted = [...attr.factors].sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
                md += `**驱动因素拆解（按影响幅度排序）**：\n`;
                sorted.forEach((f, idx) => {
                    const fSign = f.value >= 0 ? '+' : '';
                    const tag = f.value >= 0 ? '正向拉动' : '负向拖累';
                    md += `${idx + 1}. **${f.name}**（${tag}）：贡献 **${fSign}${this._fmt(f.value)}**\n`;
                });
            }
            this.typewriteMarkdown(targetElOrId, md);
        }

        // 2. 诊断当前北极星指标树结构（含全部已有体系清单）
        diagnoseTreeStructureLocal(engine, targetElOrId, prefix = '', extraCtx = {}) {
            const tsList = Array.isArray(extraCtx.treeSchemesSummary) ? extraCtx.treeSchemesSummary : [];
            const modeMap = { formula: '纯公式', fitted: '纯拟合', hybrid: '混合', formula_first: '先公式后拟合', fitted_first: '先拟合后公式' };
            if (!engine || !engine.northStarCol) {
                this.typewriteMarkdown(targetElOrId, prefix + '### 指标体系\n\n请先导入数据并选定北极星指标。');
                return;
            }
            const reachable = engine.getReachableCols(engine.northStarCol);
            const formulaNodes = [], fittedNodes = [], leafNodes = [];
            reachable.forEach(col => {
                const node = engine.nodes[col];
                if (!node || node.type === 'leaf') { if (col !== engine.northStarCol) leafNodes.push(col); }
                else if (node.type === 'formula') formulaNodes.push({ col, formula: node.formula });
                else if (node.type === 'fitted') fittedNodes.push({ col, fit: node.fit });
            });

            let md = prefix + `### 指标体系 · 方案全景与结构诊断\n\n`;
            if (tsList.length > 0) {
                md += `**工作区已有体系方案（共 ${tsList.length} 套）**：\n\n`;
                md += `| 体系方案名称 | 所属数据集 | 北极星 | 模式 | 状态 |\n|---|---|---|---|---|\n`;
                tsList.forEach(t => {
                    md += `| ${t.name} | ${t.datasetName} | ${t.northStarCol} | ${modeMap[t.mode] || t.mode} | ${t.active ? '**当前**' : '-'} |\n`;
                });
                md += `\n`;
            }
            md += `**当前体系诊断（${extraCtx.activeTreeSchemeName || engine.northStarCol}）**：\n`;
            md += `• **北极星指标**：**${engine.northStarCol}**\n`;
            md += `• **公式计算节点**：${formulaNodes.length} 个\n`;
            md += `• **数据拟合节点**：${fittedNodes.length} 个\n`;
            md += `• **底层输入项**：${leafNodes.length} 个\n\n`;
            if (formulaNodes.length === 0 && fittedNodes.length === 0) {
                md += `当前北极星指标尚未配置下级拆分关系。请前往「指标体系设计」为指标设置公式或拟合规律。`;
            } else {
                if (formulaNodes.length > 0) {
                    md += `**公式节点明细**：\n`;
                    formulaNodes.slice(0, 8).forEach(fn => {
                        md += `• \`${fn.col} = ${fn.formula}\`\n`;
                    });
                    if (formulaNodes.length > 8) md += `• ...等共 ${formulaNodes.length} 个公式节点\n`;
                    md += `\n`;
                }
                if (fittedNodes.length > 0) {
                    md += `**拟合节点明细与统计依据**：\n`;
                    fittedNodes.forEach(fn => {
                        const r2Pct = fn.fit ? (fn.fit.r2 * 100).toFixed(1) : '0.0';
                        const quality = fn.fit && fn.fit.r2 >= 0.8 ? '拟合度较高' : (fn.fit && fn.fit.r2 >= 0.5 ? '中等参考' : '相关性偏弱，建议补充样本或调整特征');
                        const eq = fn.fit && fn.fit.equationStr ? `\`${fn.fit.equationStr}\`` : '';
                        md += `• **${fn.col}**：${eq ? eq + '，' : ''}R² = **${r2Pct}%**（${quality}）\n`;
                    });
                    md += `\n`;
                }
                if (leafNodes.length > 0) {
                    md += `**底层可调输入项（${leafNodes.length} 个）**：${leafNodes.slice(0, 10).join('、')}${leafNodes.length > 10 ? ' 等' : ''}\n`;
                }
                if (typeof engine.evaluateBacktest === 'function') {
                    const bt = engine.evaluateBacktest();
                    if (bt.validCount > 0) {
                        md += `\n**全树历史回测精度**：\n• 样本期数：${bt.validCount} 期 | 平均误差 MAPE：**${bt.mape.toFixed(2)}%** | 整体拟合度 R²：**${(bt.r2 * 100).toFixed(1)}%**`;
                    }
                }
            }
            this.typewriteMarkdown(targetElOrId, md);
        }

        // 4. 经营测算全景（工具介绍 + 当前方案实时敏感度/归因）
        analyzeCalcModuleLocal(engine, leafOverrides, targetElOrId, prefix = '', extraCtx = {}) {
            if (!engine || !engine.northStarCol) {
                this.typewriteMarkdown(targetElOrId, prefix + '### 经营测算\n\n请先导入数据并选定北极星指标。');
                return;
            }
            const f = this._collectLiveFacts(engine, leafOverrides, extraCtx);
            const dsCnt = (extraCtx.datasetsSummary || []).length || extraCtx.datasetCount || 1;
            const tsCnt = (extraCtx.treeSchemesSummary || []).length || extraCtx.treeSchemesCount || 0;
            let md = prefix + `### 经营测算 · 工具全景与实时推演\n\n`;
            md += `**工作区全局概览**：当前共有 **${dsCnt}** 个数据集、**${tsCnt}** 套指标体系、**${extraCtx.reportsCount || 0}** 份测算报告；当前测算方案下已保存 **${extraCtx.sandboxSchemesCount || 0}** 个推演情景。\n\n`;
            md += `**工作台三大测算工具**：\n`;
            md += `1. **参数联动测算**：拖动底层参数实时联动整棵指标树，支持二阶 Shapley 瀑布图归因与多情景保存对比；\n`;
            md += `2. **周期变动对比**：选择同数据集的基准期与对比期，自动拆解利好 / 利空驱动因子与分层明细；\n`;
            md += `3. **目标达标反推**：设定期望目标值，一键同步输出「单项达标水平」与「多参数组合达标方案」。\n\n`;
            md += `**当前测算基准**：数据集「${extraCtx.datasetName || f.ns}」，体系「${extraCtx.calcSchemeName || extraCtx.activeTreeSchemeName || f.ns}」，基准 **${f.ns} = ${this._fmt(f.baseNS)}**`;
            if (f.nsColObj) md += `（历史均值 ${this._fmt(f.nsColObj.mean)}，区间 ${this._fmt(f.nsColObj.dataMin)} ~ ${this._fmt(f.nsColObj.dataMax)}）`;
            if (Math.abs(f.deltaNS) > 1e-6) {
                md += ` → 当前推演 **${this._fmt(f.curNS)}**（${f.deltaNS >= 0 ? '+' : ''}${this._fmt(f.deltaNS)}）`;
            }
            md += `。\n\n`;
            if (f.attr && f.attr.factors.length > 0) {
                md += `**当前调参归因拆解**：\n\n| 驱动因子 | 贡献变动 | 方向 |\n|---|---|---|\n`;
                f.attr.factors.slice(0, 6).forEach(x => {
                    md += `| ${x.name} | ${x.value >= 0 ? '+' : ''}${this._fmt(x.value)} | ${x.value >= 0 ? '正向拉动' : '负向拖累'} |\n`;
                });
            } else if (f.sensitivities.length > 0) {
                md += `**高杠杆驱动因子（单项微调影响排行）**：\n\n| 排名 | 底层因子 | 调整 | 带动 ${f.ns} 变动 | 弹性 |\n|---|---|---|---|---|\n`;
                f.sensitivities.slice(0, 5).forEach((s, i) => {
                    md += `| ${i + 1} | ${s.name} | ${s.pctText} | ${s.delta >= 0 ? '+' : ''}${this._fmt(s.delta)} | ${s.elasticity.toFixed(2)} |\n`;
                });
            }
            md += `\n可直接发送指令体验：「把${f.leafCols[0] || '某参数'}提高 10%」或「目标提升 5%」。`;
            this.typewriteMarkdown(targetElOrId, md);
        }

        // 专项：目标达标反推解读
        answerGoalLocal(engine, leafOverrides, targetElOrId, prefix = '', extraCtx = {}) {
            const g = extraCtx.goal;
            const c = extraCtx.combinedGoal;
            let md = prefix + `### 目标达标反推解读\n\n`;
            if (!extraCtx.calcSchemeName) {
                md += `当前尚未选择测算方案。请先在「目标达标反推」左上角选择体系方案，再输入目标值进行反推。\n\n`;
                md += `反推分两层：\n• **单项反推**：每次只动一个参数，看它单独能否覆盖全部目标缺口；\n• **组合达标**：按各参数剩余潜力分配缺口，迭代求解多参数组合。`;
                this.typewriteMarkdown(targetElOrId, md);
                return;
            }
            if (c) {
                md += `• **组合目标**：${this._fmt(c.targetNS)}，**组合后**：${this._fmt(c.achievedNS)}，剩余偏差 **${this._fmt(c.remaining)}**。\n`;
                md += `• **结论**：${c.feasible ? '当前组合方案可以达到目标。' : '现有可行区间内无法完全达标，需要放宽边界或增加杠杆。'}\n\n`;
                if (c.steps && c.steps.length > 0) {
                    md += `**主要实施动作**：\n\n| 指标 | 建议调整 | 调整比例 | 对目标贡献 |\n|---|---|---|---|\n`;
                    c.steps.slice(0, 6).forEach(s => {
                        md += `| ${s.leafName} | ${s.change >= 0 ? '+' : ''}${this._fmt(s.change)} | ${s.changePct !== null ? `${s.changePct >= 0 ? '+' : ''}${s.changePct.toFixed(1)}%` : '-'} | ${s.contribution >= 0 ? '+' : ''}${this._fmt(s.contribution)} |\n`;
                    });
                }
                md += `\n组合方案采用“敏感度 + 可行区间 + 比例分配 + 迭代 + 二分补足”的方法，页面「测算过程与理论依据」可查看每轮分配明细。`;
            } else if (g) {
                md += `• **当前基准**：${this._fmt(g.baseNS)}；**目标值**：${this._fmt(g.targetVal)}；**目标缺口**：${this._fmt(g.gap)}。\n`;
                md += `• 单项反推已完成，共 ${g.resultsCount || 0} 个可调项；其中 ${g.reachableCount || 0} 个在区间内可达。\n`;
                md += `• 单项覆盖率不足 100% 时，建议点击「生成组合达标方案」，用多参数组合完成目标。`;
            } else {
                md += `请先在「目标达标反推」输入期望达标值，并点击「一键测算达标方案（单项 + 组合）」。\n\n`;
                md += `系统会同步输出「单项反推」（判断每个参数单独能否达标）与「多参数组合达标方案」（展示参数筛选、迭代过程和最终实施动作）。`;
            }
            this.typewriteMarkdown(targetElOrId, md);
        }

        // 专项：周期变动对比解读
        answerPeriodLocal(engine, leafOverrides, targetElOrId, prefix = '', extraCtx = {}) {
            const p = extraCtx.periodCompare;
            let md = prefix + `### 周期变动对比解读\n\n`;
            if (!p) {
                md += `当前没有可解读的周期对比结果。请进入「周期变动对比」：\n`;
                md += `1. 选择测算方案（基准与对比必须来自同一数据集）；\n`;
                md += `2. 设置基准周期和对比周期；\n`;
                md += `3. 查看瀑布图、利好 / 利空因素和分层指标明细，并保存报告。`;
                this.typewriteMarkdown(targetElOrId, md);
                return;
            }
            md += `• **基准周期**：${p.baseLabel}，${engine.northStarCol} = **${this._fmt(p.baseNS)}**；\n`;
            md += `• **对比周期**：${p.compLabel}，${engine.northStarCol} = **${this._fmt(p.compNS)}**；\n`;
            md += `• **变动**：**${p.delta >= 0 ? '+' : ''}${this._fmt(p.delta)}**${p.pct !== null ? `（${p.pct >= 0 ? '+' : ''}${p.pct.toFixed(1)}%）` : ''}。\n\n`;
            if (p.topFavorable) md += `最大利好：**${p.topFavorable.name}**（+${this._fmt(p.topFavorable.value)}）；\n`;
            if (p.topAdverse) md += `最大利空：**${p.topAdverse.name}**（${this._fmt(p.topAdverse.value)}）。\n`;
            md += `\n完整明细可在页面查看，或保存为周期变动对比报告。`;
            this.typewriteMarkdown(targetElOrId, md);
        }

        // 专项：报告中心解读
        answerReportLocal(engine, leafOverrides, targetElOrId, prefix = '', extraCtx = {}) {
            const reports = extraCtx.reports || [];
            let md = prefix + `### 经营测算报告\n\n`;
            if (reports.length === 0) {
                md += `当前还没有保存的报告。三类测算页面都可以点击「保存测算报告」：\n`;
                md += `• 周期变动对比 → 周期报告；\n• 参数联动测算 → 多情景对比报告；\n• 目标达标反推 → 单项 + 组合达标报告。\n\n保存后统一在「经营测算报告」查看。`;
                this.typewriteMarkdown(targetElOrId, md);
                return;
            }
            const typeLabel = { period: '周期变动对比', sim: '参数联动测算', goal: '目标达标反推', autopilot: '一键自动分析' };
            const counts = { period: 0, sim: 0, goal: 0 };
            reports.forEach(r => { if (counts[r.type] !== undefined) counts[r.type]++; });
            md += `共 **${reports.length}** 份报告：周期对比 ${counts.period} 份，参数联动 ${counts.sim} 份，目标反推 ${counts.goal} 份。\n\n`;
            md += `| 报告名称 | 类型 | 应用指标体系 | 所属数据集 | 保存时间 |\n|---|---|---|---|---|\n`;
            reports.slice(0, 6).forEach(r => {
                md += `| ${r.name} | ${typeLabel[r.type] || r.type || '-'} | ${r.schemeName || '-'} | ${r.datasetName || '-'} | ${r.createdAt || '-'} |\n`;
            });
            md += `\n点击「查看」进入独立详情页，可返回列表或导出 PDF。`;
            this.typewriteMarkdown(targetElOrId, md);
        }

        // 专项：指标口径说明
        answerCaliberLocal(engine, leafOverrides, targetElOrId, prefix = '') {
            const meta = engine.metricMeta || {};
            const rows = Object.keys(meta).slice(0, 12);
            let md = prefix + `### 指标口径说明\n\n`;
            md += `指标方向、统计口径和单位备注在「数据概览 → 指标口径」中设置，保存后生效；体系设计步骤 1 中该表为只读。\n\n`;
            if (rows.length === 0) {
                md += `当前还没有单独保存的口径配置，系统使用默认值：业务方向按指标名判断，统计口径默认为汇总。`;
                this.typewriteMarkdown(targetElOrId, md);
                return;
            }
            md += `| 指标 | 业务方向 | 统计口径 | 单位备注 |\n|---|---|---|---|\n`;
            rows.forEach(col => {
                const m = meta[col] || {};
                md += `| ${col} | ${m.polarity === 'positive' ? '正向' : (m.polarity === 'negative' ? '负向' : '中性')} | ${m.aggType === 'mean' ? '均值' : '汇总'} | ${m.note || '-'} |\n`;
            });
            md += `\n汇总口径按周期累加，均值口径按周期平均；口径会影响基准值、拟合缩放和反推边界。`;
            this.typewriteMarkdown(targetElOrId, md);
        }

        // 专项：搭建方式说明
        answerModeLocal(engine, leafOverrides, targetElOrId, prefix = '', extraCtx = {}) {
            const mode = extraCtx.treeMode || 'hybrid';
            let md = prefix + `### 体系搭建方式\n\n`;
            md += `当前方案使用：**${mode}**。\n\n`;
            md += `• **纯公式**：拆分关系全部已知，用加减乘除直接定义；\n`;
            md += `• **纯拟合**：没有可靠公式，由数据拟合规律；\n`;
            md += `• **先公式后拟合**：先搭业务公式，再对难定义的节点做拟合；\n`;
            md += `• **先拟合后公式**：先从数据拟合关系，再用公式补充约束。\n\n`;
            md += `选择方式后步骤顺序会固定；拟合节点建议同时查看 R²、调整 R²、RMSE、MAPE、AICc 和逐期回测。`;
            this.typewriteMarkdown(targetElOrId, md);
        }

        // 专项：指标库
        answerMetricLibraryLocal(engine, leafOverrides, targetElOrId, prefix = '', extraCtx = {}) {
            let md = prefix + `### 指标库

`;
            md += `指标库会自动汇总所有已配置公式或拟合方程的指标，并标注其来源数据集和体系方案。

`;
            md += `- **有什么**：公式指标、拟合指标的登记与检索；
`;
            md += `- **是什么**：跨数据集、跨体系的指标口径沉淀库；
`;
            md += `- **有什么用**：统一复用公式口径，避免重复搭建，便于追溯。

`;
            md += `你可以在左侧「指标库」查看，或直接问我某个指标的定义。`;
            this.typewriteMarkdown(targetElOrId, md);
        }

        // 专项：内置案例
        answerCasesLocal(engine, leafOverrides, targetElOrId, prefix = '', extraCtx = {}) {
            let md = prefix + `### 内置案例

`;
            md += `平台内置三个案例，首页底部可一键加载，每个都能完成「数据 → 指标树 → 测算 → 报告」全流程：

`;
            md += `• **杜邦分析·净资产收益率**（纯公式 · 北极星：净资产收益率）\n`;
            md += `• **航线效益构成（脱敏）**（纯公式 · 北极星：航线效益）\n`;
            md += `• **航线效益拟合（脱敏）**（公式 + 拟合 · 北极星：航线效益）\n\n`;
            md += `可在平台首页底部点击「加载案例」或各案例卡片一键载入体验。`;
            this.typewriteMarkdown(targetElOrId, md);
        }

        // 综合问答：当前工作区概览
        answerWorkspaceSummaryLocal(engine, leafOverrides, targetElOrId, prefix = '', extraCtx = {}) {
            let md = prefix + `### 当前工作区概览\n\n`;
            md += `• **数据集**：${extraCtx.datasetName || engine.northStarCol || '-'}（${engine.rawData.length} 期，${engine.columns.length} 个指标）\n`;
            md += `• **北极星**：${engine.northStarCol}\n`;
            md += `• **体系方案**：共 ${extraCtx.treeSchemesCount || 0} 套${extraCtx.activeTreeSchemeName ? `，当前编辑「${extraCtx.activeTreeSchemeName}」` : ''}\n`;
            if (extraCtx.calcSchemeName) md += `• **测算方案**：「${extraCtx.calcSchemeName}」，已保存情景 ${extraCtx.sandboxSchemesCount || 0} 个\n`;
            md += `• **已保存报告**：${extraCtx.reportsCount || 0} 份\n`;
            if (extraCtx.periodCompare) md += `• **最近周期对比**：${extraCtx.periodCompare.baseLabel} → ${extraCtx.periodCompare.compLabel}，变动 ${this._fmt(extraCtx.periodCompare.delta)}\n`;
            if (extraCtx.combinedGoal) md += `• **最近组合达标**：目标 ${this._fmt(extraCtx.combinedGoal.targetNS)}，组合后 ${this._fmt(extraCtx.combinedGoal.achievedNS)}，${extraCtx.combinedGoal.feasible ? '可达成' : '仍有缺口'}\n`;
            const sampleLeaf = (engine.getLeafColumns && engine.getLeafColumns()[0]) || '底层参数';
            md += `\n你可以直接让我动手，也可以继续提问：\n`;
            md += `• ⚡ 一键自动分析（完整流程）\n• 把${sampleLeaf}降低 5%（直接调参）\n• 目标提升 5%（执行目标反推）\n• 帮我生成一份报告\n• 哪个参数对北极星影响最大？`;
            this.typewriteMarkdown(targetElOrId, md);
        }

        // 解析「指标 + 方向 + 幅度」的调参指令，例如：
        // 「海运运杂费降低5%」「海运运杂费 +10%」「拖车收入设为1000万」「码头成本减少500万」
        parseParamAdjust(question, engine) {
            if (!engine || !engine.columns || engine.columns.length === 0) return null;
            const q = String(question || '').trim();
            const cols = engine.columns.map(c => c.name).sort((a, b) => b.length - a.length);
            const col = cols.find(name => q.includes(name));
            if (!col) return null;
            const leaves = engine.getLeafColumns ? engine.getLeafColumns() : [];
            if (leaves.length > 0 && !leaves.includes(col)) return null; // 只能调整底层输入项

            let dir = 0;
            if (/降低|下调|减少|调低|降|减|压缩|节省/.test(q)) dir = -1;
            else if (/提高|上调|增加|调高|涨|增|升|扩/.test(q)) dir = 1;

            // 百分比
            const pctMatch = q.match(/([+-]?\d+(?:\.\d+)?)\s*[%％]|百分之\s*([\d.]+)/);
            if (pctMatch) {
                let n = parseFloat(pctMatch[1] !== undefined ? pctMatch[1] : pctMatch[2]);
                if (isNaN(n)) return null;
                if (n < 0) { dir = -1; n = Math.abs(n); } else if (n > 0 && dir === 0) dir = 1;
                return { col, mode: 'pct', dir, value: n };
            }

            // 绝对数值（带 万/亿/千/元 单位）
            const absMatch = q.match(/([+-]?\d+(?:\.\d+)?)\s*(万|亿|千|元)?/);
            if (absMatch) {
                let n = parseFloat(absMatch[1]);
                const unit = absMatch[2];
                if (isNaN(n)) return null;
                if (unit === '万') n *= 10000;
                else if (unit === '亿') n *= 100000000;
                else if (unit === '千') n *= 1000;
                // 「设为/改成/设为」表示直接设定目标值
                if (/设为|改成|设置为|设定为|达到\s*$|调到\s*$/.test(q)) {
                    return { col, mode: 'set', dir: 0, value: n };
                }
                // 有方向词则作为变动额，否则按正负号
                if (n < 0) { dir = -1; n = Math.abs(n); } else if (n > 0 && dir === 0) dir = 1;
                return { col, mode: 'delta', dir, value: n };
            }

            // 只有方向、没有幅度：默认 5%
            if (dir !== 0) return { col, mode: 'pct', dir, value: 5 };
            return null;
        }

        // 优先识别「执行型指令」，命中则调用 app 注入的动作处理器，返回 Markdown 回执
        tryExecuteAction(question, engine, leafOverrides, extraCtx = {}) {
            const q = (question || '').trim();
            if (!q) return null;

            // 0. 一键自动分析（完整自动化流程）
            if (/一键|自动分析|全流程|跑一遍|完整分析|自动完成|自动跑|自动做|自动评估/.test(q)) {
                const fn = this.actionHandlers['runAutoPilot'];
                if (fn) return fn(engine, leafOverrides, extraCtx);
            }

            // 0.5 智能自动搭建指标树（离线数学探测：恒等式 + 相关性拟合）
            if (/自动建树|自动搭建|智能建树|一键建树|帮我建树|自动拆解/.test(q)) {
                const fn = this.actionHandlers['autoBuildTree'];
                if (fn) return fn(engine, leafOverrides, extraCtx);
            }

            // 1. 生成 / 保存报告
            if (/生成.*报告|出.*报告|写.*报告|保存.*报告|导出报告|生成报告/.test(q)) {
                const fn = this.actionHandlers['generateReport'];
                if (fn) return fn(engine, leafOverrides, extraCtx);
            }

            // 2. 多参数组合达标（含「组合/多参数」字样且提到目标）
            if (/组合|多参数/.test(q) && /目标|达标|反推|提升|达到|缺口/.test(q)) {
                const fn = this.actionHandlers['runCombinedGoal'];
                if (fn) return fn(engine, leafOverrides, extraCtx, question);
            }

            // 3. 目标达标反推
            if (/目标|达标|反推/.test(q) && /提升|达到|降到|提高到|提高到|值|亿|万|%/.test(q)) {
                const fn = this.actionHandlers['runGoalSeek'];
                if (fn) return fn(engine, leafOverrides, extraCtx, question);
            }

            // 4. 调参
            const adj = this.parseParamAdjust(q, engine);
            if (adj) {
                const fn = this.actionHandlers['adjustParam'];
                if (fn) return fn(engine, leafOverrides, adj);
            }

            return null;
        }

        isCompoundActionRequest(question) {
            const q = String(question || '').trim();
            if (!q) return false;
            const hasConnector = /并且|顺便|然后|同时|接着|再帮我|最后|并生成|且/.test(q);
            let hits = 0;
            if (/涨|降|上调|下调|提高|降低|增加|减少|设为|改成|调整/.test(q)) hits++;
            if (/目标|达标|反推/.test(q)) hits++;
            if (/组合|多参数/.test(q)) hits++;
            if (/生成.*报告|出.*报告|写.*报告|导出报告/.test(q)) hits++;
            if (/自动建树|自动搭建|智能建树/.test(q)) hits++;
            return hits >= 2 || (hasConnector && hits >= 1);
        }

        getToolDefinitions(engine) {
            const leaves = (engine && typeof engine.getLeafColumns === 'function') ? engine.getLeafColumns() : [];
            const leafHint = leaves.length > 0 ? `可选底层参数：${leaves.join('、')}` : '需先加载数据集并配置指标树';
            return [
                {
                    type: 'function',
                    function: {
                        name: 'adjust_param',
                        description: `调整单个底层参数并立即测算对北极星指标的影响。${leafHint}`,
                        parameters: {
                            type: 'object',
                            properties: {
                                col: { type: 'string', description: '底层参数列名' },
                                mode: { type: 'string', enum: ['pct', 'delta', 'set'], description: 'pct=百分比变动, delta=绝对值变动, set=设为目标值' },
                                dir: { type: 'integer', enum: [1, -1, 0], description: '1=增加, -1=减少, 0=绝对设定(set)' },
                                value: { type: 'number', description: '变动幅度（pct 时传百分数如 10 表示 10%）或目标值' }
                            },
                            required: ['col', 'mode', 'dir', 'value']
                        }
                    }
                },
                {
                    type: 'function',
                    function: {
                        name: 'run_goal_seek',
                        description: '执行单项北极星目标达标反推，测算各底层参数分别需要达到的水平。',
                        parameters: {
                            type: 'object',
                            properties: {
                                target_value: { type: 'number', description: '北极星期望达标值（绝对数值）' },
                                target_pct: { type: 'number', description: '相对当前基准的提升百分比（如 10 表示提升 10%，与 target_value 二选一）' }
                            }
                        }
                    }
                },
                {
                    type: 'function',
                    function: {
                        name: 'run_combined_goal',
                        description: '执行多参数组合达标反推，输出协同调整方案与对目标贡献。',
                        parameters: {
                            type: 'object',
                            properties: {
                                target_value: { type: 'number', description: '北极星期望达标值（绝对数值）' },
                                target_pct: { type: 'number', description: '相对当前基准的提升百分比（如 10 表示提升 10%，与 target_value 二选一）' }
                            }
                        }
                    }
                },
                {
                    type: 'function',
                    function: {
                        name: 'auto_build_tree',
                        description: '基于当前数据集自动探测恒等式与相关性拟合，构建指标体系树。',
                        parameters: { type: 'object', properties: {} }
                    }
                },
                {
                    type: 'function',
                    function: {
                        name: 'generate_report',
                        description: '生成并保存当前经营测算结构化分析报告。',
                        parameters: { type: 'object', properties: {} }
                    }
                },
                {
                    type: 'function',
                    function: {
                        name: 'get_live_facts',
                        description: '读取当前北极星指标、基准/模拟值、回测误差及风险扫描事实（只读）。',
                        parameters: { type: 'object', properties: {} }
                    }
                }
            ];
        }

        executeToolCall(toolName, args, engine, leafOverrides, extraCtx = {}) {
            const safeArgs = args && typeof args === 'object' ? args : {};
            const baseNS = (engine && typeof engine.evaluateTree === 'function' && engine.northStarCol)
                ? engine.evaluateTree({}).northStarValue
                : 0;
            const resolveTarget = () => {
                if (Number.isFinite(Number(safeArgs.target_value))) return Number(safeArgs.target_value);
                if (Number.isFinite(Number(safeArgs.target_pct))) return Number((baseNS * (1 + Number(safeArgs.target_pct) / 100)).toFixed(4));
                return null;
            };

            if (toolName === 'adjust_param') {
                const fn = this.actionHandlers['adjustParam'];
                if (!fn) return '未注册 adjustParam 处理器';
                return String(fn(engine, leafOverrides, {
                    col: safeArgs.col,
                    mode: safeArgs.mode || 'pct',
                    dir: safeArgs.dir !== undefined ? Number(safeArgs.dir) : 1,
                    value: Number(safeArgs.value) || 0
                }) || '调参完成');
            }
            if (toolName === 'run_goal_seek') {
                const fn = this.actionHandlers['runGoalSeek'];
                if (!fn) return '未注册 runGoalSeek 处理器';
                const targetVal = resolveTarget();
                return String(fn(engine, leafOverrides, { ...extraCtx, targetVal }, '') || '反推完成');
            }
            if (toolName === 'run_combined_goal') {
                const fn = this.actionHandlers['runCombinedGoal'];
                if (!fn) return '未注册 runCombinedGoal 处理器';
                const targetVal = resolveTarget();
                return String(fn(engine, leafOverrides, { ...extraCtx, targetVal }, '') || '组合反推完成');
            }
            if (toolName === 'auto_build_tree') {
                const fn = this.actionHandlers['autoBuildTree'];
                if (!fn) return '未注册 autoBuildTree 处理器';
                return String(fn(engine, leafOverrides, extraCtx) || '建树完成');
            }
            if (toolName === 'generate_report') {
                const fn = this.actionHandlers['generateReport'];
                if (!fn) return '未注册 generateReport 处理器';
                return String(fn(engine, leafOverrides, extraCtx) || '报告已生成');
            }
            if (toolName === 'get_live_facts') {
                return JSON.stringify(this.buildContext(engine, leafOverrides, extraCtx));
            }
            return `未知工具：${toolName}`;
        }

        async runToolCallingLoop(messages, tools, engine, leafOverrides, extraCtx = {}, onStep = null, opts = {}) {
            const maxSteps = opts.maxSteps || 5;
            const loopMessages = [...messages];
            const executedTools = [];

            for (let step = 1; step <= maxSteps; step++) {
                const msg = await this.llm.chatCompletion(loopMessages, {
                    tools,
                    tool_choice: 'auto',
                    useProxy: !!opts.useProxy,
                    signal: opts.signal
                });
                const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
                if (toolCalls.length === 0) {
                    return { content: msg.content || '', executedTools };
                }

                loopMessages.push({
                    role: 'assistant',
                    content: msg.content || '',
                    tool_calls: toolCalls
                });

                for (const tc of toolCalls) {
                    const fnName = tc.function && tc.function.name;
                    let parsedArgs = {};
                    try {
                        parsedArgs = tc.function && tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
                    } catch (e) { /* ignore parse error */ }
                    if (typeof onStep === 'function') onStep(executedTools.length + 1, fnName, parsedArgs);
                    const toolResult = this.executeToolCall(fnName, parsedArgs, engine, leafOverrides, extraCtx);
                    executedTools.push({ name: fnName, args: parsedArgs, result: toolResult });
                    loopMessages.push({
                        role: 'tool',
                        tool_call_id: tc.id || `call_${step}_${executedTools.length}`,
                        name: fnName,
                        content: toolResult
                    });
                }
            }

            const finalMsg = await this.llm.chatCompletion(loopMessages, { useProxy: !!opts.useProxy, signal: opts.signal });
            return { content: finalMsg.content || '', executedTools };
        }

        // =====================================================================
        // 跨领域语义规划 + 数学验真 + 4-Agent 协同流水线
        // =====================================================================
        inferSchemaAndTreeHeuristic(engine) {
            const cols = (engine && engine.columns) ? engine.columns.map(c => c.name) : [];
            const joined = cols.join(' ');
            let domain = '通用经营分析';
            if (/患者|复诊|门诊|候诊|医疗|科室|随访/.test(joined)) domain = '医疗与健康';
            else if (/学员|课程|完课|试听|助教|文创|教育/.test(joined)) domain = '教育与文创';
            else if (/航线|箱量|船油|驳船|拖轮|引航|共舱/.test(joined)) domain = '航运与物流';
            else if (/设备|OEE|良品|质量成本|产线|BOM|库存/.test(joined)) domain = '生产与供应链';
            else if (/GMV|访客|客单价|ROE|净资产|毛利|净利润|现金/.test(joined)) domain = '金融与商业';

            const scoreNorthStar = (name) => {
                if (/净结余|净收益|净利润|经营利润|航线效益|净资产收益率|ROE/i.test(name)) return 100;
                if (/利润|结余|效益|毛利|GMV|OEE/i.test(name)) return 80;
                if (/总收入|营业收入|营收|收入|产值/i.test(name)) return 60;
                if (/复诊率|转化率|留存率|达成率/i.test(name)) return 40;
                return 10;
            };
            const sortedNs = [...cols].sort((a, b) => scoreNorthStar(b) - scoreNorthStar(a));
            const curNs = engine.northStarCol;
            const hasConfiguredTree = !!(curNs && engine.nodes && engine.nodes[curNs] && engine.nodes[curNs].type !== 'leaf');
            const northStarCol = (hasConfiguredTree || (curNs && cols.includes(curNs) && scoreNorthStar(curNs) >= scoreNorthStar(sortedNs[0])))
                ? curNs
                : (sortedNs[0] || '');

            const columnMeta = {};
            cols.forEach(c => {
                const isMean = /率|比|均|单价|客单价|时长|周期|频次|ROE|OEE|折扣/i.test(c);
                const isNeg = /成本|费用|支出|油耗|损耗|亏损|调空|候诊|时长|流失|退货|呆滞/i.test(c);
                columnMeta[c] = {
                    aggType: isMean ? 'mean' : 'sum',
                    polarity: isNeg ? 'negative' : 'positive'
                };
            });

            return {
                source: 'heuristic',
                domain,
                northStarCol,
                columnMeta,
                formulaHints: [],
                fitHints: []
            };
        }

        async inferSchemaAndTreeWithLLM(engine, useProxy = false) {
            const heuristic = this.inferSchemaAndTreeHeuristic(engine);
            if (!this.isConfigured() || !engine || !engine.columns || engine.columns.length === 0) {
                return heuristic;
            }
            const colStats = engine.columns.map(c => ({
                name: c.name, min: Number(c.min.toFixed(3)), max: Number(c.max.toFixed(3)), mean: Number(c.mean.toFixed(3))
            }));
            const sampleRows = (engine.rawData || []).slice(0, 3);
            const prompt = [
                '你是跨领域经营因果建模规划师。请根据下方数据表字段、统计摘要和3行样本，输出严格的 JSON（不要 Markdown 代码块，不要多余解释）：',
                `字段统计：${JSON.stringify(colStats)}`,
                `样本数据：${JSON.stringify(sampleRows)}`,
                '要求返回格式：',
                '{"domain":"所属行业领域","northStarCol":"最适合作为最终经营目标的北极星列名","columnMeta":{"列名":{"aggType":"sum或mean","polarity":"positive或negative"}},"formulaHints":[{"target":"结果列名","formula":"仅含现有列名的四则运算表达式"}],"fitHints":[{"target":"被拟合列名","featureCols":["因果前因列名1","列名2"]}]}',
                '注意：1) 严格区分因果方向，不要把结果列当成前因去拟合原因列；2) 所有列名必须严格存在于字段列表中。'
            ].join('\n');

            try {
                const msg = await this.llm.chatCompletion([
                    { role: 'system', content: '你只输出合法 JSON，不输出任何额外文字。' },
                    { role: 'user', content: prompt }
                ], { useProxy });
                const raw = String(msg.content || '').replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
                const jsonMatch = raw.match(/\{[\s\S]*\}/);
                if (!jsonMatch) return heuristic;
                const parsed = JSON.parse(jsonMatch[0]);
                const validCols = new Set(engine.columns.map(c => c.name));
                const ns = validCols.has(parsed.northStarCol) ? parsed.northStarCol : heuristic.northStarCol;
                const mergedMeta = { ...heuristic.columnMeta };
                if (parsed.columnMeta && typeof parsed.columnMeta === 'object') {
                    Object.keys(parsed.columnMeta).forEach(k => {
                        if (validCols.has(k) && parsed.columnMeta[k]) {
                            mergedMeta[k] = {
                                aggType: parsed.columnMeta[k].aggType === 'mean' ? 'mean' : 'sum',
                                polarity: parsed.columnMeta[k].polarity === 'negative' ? 'negative' : 'positive'
                            };
                        }
                    });
                }
                return {
                    source: 'llm',
                    domain: parsed.domain || heuristic.domain,
                    northStarCol: ns,
                    columnMeta: mergedMeta,
                    formulaHints: Array.isArray(parsed.formulaHints) ? parsed.formulaHints : [],
                    fitHints: Array.isArray(parsed.fitHints) ? parsed.fitHints : []
                };
            } catch (e) {
                return heuristic;
            }
        }

        _verifyAndApplyTreePlan(engine, plan) {
            const validCols = new Set(engine.columns.map(c => c.name));
            if (plan.northStarCol && validCols.has(plan.northStarCol)) {
                engine.northStarCol = plan.northStarCol;
            }
            engine.metricMeta = { ...(engine.metricMeta || {}), ...(plan.columnMeta || {}) };
            engine.nodes = {};
            engine.columns.forEach(c => { engine.nodes[c.name] = { type: 'leaf' }; });

            const verifications = [];
            const rows = engine.rawData || [];

            // 1. 验真公式节点：全量数据代入检查相对误差，误差 > 2% 则自动降级为拟合节点
            (plan.formulaHints || []).forEach(fh => {
                if (!fh || !validCols.has(fh.target) || !fh.formula) return;
                const deps = engine.extractFormulaDeps(fh.formula).filter(d => validCols.has(d) && d !== fh.target);
                if (deps.length === 0 || engine.wouldCreateCycle(fh.target, deps)) return;

                let absErrSum = 0, absActualSum = 0, cnt = 0;
                rows.forEach(r => {
                    const pred = engine.evalFormula(fh.formula, r);
                    const actual = r[fh.target];
                    if (isFinite(pred) && typeof actual === 'number' && !isNaN(actual)) {
                        absErrSum += Math.abs(pred - actual);
                        absActualSum += Math.abs(actual);
                        cnt++;
                    }
                });
                const relErr = absActualSum > 1e-9 ? absErrSum / absActualSum : 0;
                if (cnt > 0 && relErr <= 0.02) {
                    engine.nodes[fh.target] = { type: 'formula', formula: fh.formula };
                    verifications.push({ target: fh.target, kind: 'formula', verified: true, relErr });
                } else if (deps.length > 0) {
                    try {
                        const fit = engine.fitAuto(fh.target, deps, 0.8);
                        engine.nodes[fh.target] = { type: 'fitted', fit };
                        verifications.push({ target: fh.target, kind: 'fitted_fallback', verified: true, fitType: fit.fitType, r2: fit.r2 });
                    } catch (e) { /* skip */ }
                }
            });

            // 2. 构建拟合节点（OLS / Poly / GBDT 竞赛选优）
            (plan.fitHints || []).forEach(fh => {
                if (!fh || !validCols.has(fh.target)) return;
                if (engine.nodes[fh.target] && engine.nodes[fh.target].type !== 'leaf') return;
                const feats = (fh.featureCols || []).filter(f => validCols.has(f) && f !== fh.target);
                if (feats.length === 0 || engine.wouldCreateCycle(fh.target, feats)) return;
                try {
                    const fit = engine.fitAuto(fh.target, feats, 0.8);
                    engine.nodes[fh.target] = { type: 'fitted', fit };
                    verifications.push({ target: fh.target, kind: 'fitted', verified: true, fitType: fit.fitType, r2: fit.r2 });
                } catch (e) { /* skip */ }
            });

            // 3. 若北极星仍未拆解，用数学探测引擎兜底补全
            const nsNode = engine.nodes[engine.northStarCol];
            if (!nsNode || nsNode.type === 'leaf') {
                const autoRes = engine.autoSuggestTree(engine.northStarCol);
                verifications.push({ target: engine.northStarCol, kind: 'math_auto', count: (autoRes.created || []).length });
            }
            return verifications;
        }

        async runMultiAgentPipeline(engine, leafOverrides = {}, opts = {}) {
            if (!engine || !engine.columns || engine.columns.length === 0) {
                throw new Error('请先载入数据集');
            }
            const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
            const useProxy = typeof window !== 'undefined' && !!window.__cloudBackendReady;
            const stages = [];

            // Stage 1: 🔍 数据体检 Agent
            onProgress({ step: 1, total: 4, id: 'data_audit', agentName: '🔍 数据体检 Agent', status: 'running', summary: '正在扫描样本量、波动率与特征共线性…' });
            const profile = engine.getDatasetProfile();
            const numCols = engine.columns.map(c => c.name);
            const vifs = typeof engine.computeFeatureVIF === 'function' ? engine.computeFeatureVIF(numCols.slice(0, 8)) : [];
            const highVifCols = vifs.filter(v => v.highCollinearity).map(v => `${v.feature}(VIF=${v.vif})`);
            const volatileCols = engine.columns
                .filter(c => Math.abs(c.mean) > 1e-6 && (c.std / Math.abs(c.mean)) > 0.35)
                .map(c => c.name);
            const s1 = {
                step: 1, total: 4, id: 'data_audit', agentName: '🔍 数据体检 Agent', status: 'done',
                summary: `完成 ${profile.rowCount} 期 × ${numCols.length} 个指标体检${highVifCols.length ? `，发现 ${highVifCols.length} 项高共线特征` : '，数据分布健康'}`,
                detail: { rowCount: profile.rowCount, colCount: numCols.length, highVifCols, volatileCols }
            };
            stages.push(s1);
            onProgress(s1);

            // Stage 2: 🌲 语义建模与验真 Agent
            onProgress({ step: 2, total: 4, id: 'semantic_model', agentName: '🌲 语义建模与验真 Agent', status: 'running', summary: '正在识别业务领域、北极星目标与因果结构，并跑全量数学验真…' });
            const plan = opts.skipTreeBuild
                ? { source: 'existing', domain: this.inferSchemaAndTreeHeuristic(engine).domain, northStarCol: engine.northStarCol }
                : await this.inferSchemaAndTreeWithLLM(engine, useProxy);
            const verifications = opts.skipTreeBuild ? [] : this._verifyAndApplyTreePlan(engine, plan);
            const bt = engine.evaluateBacktest();
            const fittedNodes = Object.keys(engine.nodes).filter(k => engine.nodes[k]?.type === 'fitted');
            const s2 = {
                step: 2, total: 4, id: 'semantic_model', agentName: '🌲 语义建模与验真 Agent', status: 'done',
                summary: `识别领域「${plan.domain}」· 北极星「${engine.northStarCol}」· 建模方式：${plan.source === 'llm' ? 'LLM语义+数学验真' : (plan.source === 'existing' ? '复用当前体系' : '启发式+数学探测')} · 回测 MAPE ${bt.validCount > 0 ? bt.mape.toFixed(2) + '%' : 'N/A'}`,
                detail: { domain: plan.domain, northStarCol: engine.northStarCol, source: plan.source, verifications, fittedNodes, backtest: bt }
            };
            stages.push(s2);
            onProgress(s2);

            // Stage 3: ⚡ 推演与反推决策 Agent
            onProgress({ step: 3, total: 4, id: 'decision_seek', agentName: '⚡ 推演与反推决策 Agent', status: 'running', summary: '正在测算核心敏感杠杆与组合达标方案…' });
            const baseRes = engine.evaluateTree({});
            const baseNS = baseRes.northStarValue;
            const targetPct = Number.isFinite(Number(opts.targetPct)) ? Number(opts.targetPct) : 10;
            const targetNS = Number.isFinite(Number(opts.targetValue)) ? Number(opts.targetValue) : baseNS * (1 + targetPct / 100);
            const leaves = engine.getLeafColumns();
            const baseVals = engine.getBaseValues();
            const levers = leaves.map(leaf => {
                const v0 = baseVals[leaf];
                const dv = Math.abs(v0) > 1e-6 ? v0 * 0.1 : 1;
                const ns1 = engine.evaluateTree({ [leaf]: v0 + dv }).northStarValue;
                return { name: leaf, delta10Pct: ns1 - baseNS };
            }).sort((a, b) => Math.abs(b.delta10Pct) - Math.abs(a.delta10Pct));

            let combined = null;
            try {
                combined = engine.solveCombinedGoalSeek(targetNS, 5, opts.constraints || null);
            } catch (e) { combined = null; }

            const s3 = {
                step: 3, total: 4, id: 'decision_seek', agentName: '⚡ 推演与反推决策 Agent', status: 'done',
                summary: combined && combined.steps && combined.steps.length > 0
                    ? `基准 ${baseNS.toFixed(2)} → 目标 ${targetNS.toFixed(2)}，已生成 ${combined.steps.length} 项协同调整方案（${combined.feasible ? '可达标' : '部分达标'}）`
                    : `已完成 ${levers.length} 项底层杠杆敏感性排序`,
                detail: { baseNS, targetNS, topLevers: levers.slice(0, 4), combined }
            };
            stages.push(s3);
            onProgress(s3);

            // Stage 4: 🛡️ 反思与审计 Agent
            onProgress({ step: 4, total: 4, id: 'reflection_audit', agentName: '🛡️ 反思与审计 Agent', status: 'running', summary: '正在审查模型置信度、共线性风险与反推边界…' });
            const warnings = [];
            if (bt.validCount > 0 && bt.mape > 15) {
                warnings.push(`全树历史回测误差偏高（MAPE = ${bt.mape.toFixed(2)}%），建议补充样本或调整拟合特征。`);
            }
            fittedNodes.forEach(fn => {
                const fit = engine.nodes[fn]?.fit;
                if (fit && fit.r2 < 0.7) {
                    warnings.push(`拟合节点「${fn}」解释度偏低（R² = ${(fit.r2 * 100).toFixed(1)}%），推演结果存在不确定性。`);
                }
            });
            if (highVifCols.length > 0) {
                warnings.push(`检测到高共线性特征（${highVifCols.slice(0, 3).join('、')}），单因子独立归因时需警惕特征耦合。`);
            }
            if (combined && !combined.feasible) {
                warnings.push(`按当前历史合理边界，组合方案距离目标尚差 ${(combined.remaining || 0).toFixed(2)}，建议结合业务实际放宽边界或分阶段达成。`);
            }

            const lines = [];
            lines.push(`### 🤖 多智能体协同决策报告 · ${plan.domain}`);
            lines.push(`- **北极星指标**：\`${engine.northStarCol}\`（当前基准：**${baseNS.toFixed(2)}**，设定目标：**${targetNS.toFixed(2)}**）`);
            lines.push(`- **建模与验真**：${s2.summary}`);
            if (levers.length > 0) {
                lines.push(`- **核心敏感杠杆（+10% 变动影响）**：${levers.slice(0, 3).map(l => `\`${l.name}\`(${l.delta10Pct >= 0 ? '+' : ''}${l.delta10Pct.toFixed(2)})`).join('、')}`);
            }
            if (combined && combined.steps && combined.steps.length > 0) {
                lines.push(`\n#### 协同行动建议\n| 指标 | 基准值 | 建议值 | 变动幅度 | 对目标贡献 |\n|---|---|---|---|---|`);
                combined.steps.forEach(st => {
                    lines.push(`| ${st.leafName} | ${st.baseVal.toFixed(2)} | ${st.solvedVal.toFixed(2)} | ${st.change >= 0 ? '+' : ''}${st.change.toFixed(2)} | ${st.contribution >= 0 ? '+' : ''}${st.contribution.toFixed(2)} |`);
                });
            }
            lines.push(`\n#### 🛡️ 反思与风险审计`);
            if (warnings.length === 0) {
                lines.push(`- 经模型回测、共线性及可行域审查，当前推演方案稳健可控，未发现显著越界或过拟合风险。`);
            } else {
                warnings.forEach(w => lines.push(`- ::warn[${w}]`));
            }

            const s4 = {
                step: 4, total: 4, id: 'reflection_audit', agentName: '🛡️ 反思与审计 Agent', status: 'done',
                summary: warnings.length === 0 ? '审计通过：模型精度与边界均处于稳健区间' : `审计提示 ${warnings.length} 项风险需要注意`,
                detail: { warnings }
            };
            stages.push(s4);
            onProgress(s4);

            return {
                domain: plan.domain,
                northStarCol: engine.northStarCol,
                stages,
                warnings,
                combined,
                markdown: lines.join('\n')
            };
        }

        async generateEnglishPitchSummary(reportMarkdown, engine, useProxy = false) {
            const md = String(reportMarkdown || '').trim();
            const nsCol = (engine && engine.northStarCol) ? engine.northStarCol : 'North Star Metric';
            const baseVal = (engine && engine.northStarCol && typeof engine.evaluateTree === 'function')
                ? engine.evaluateTree({}).northStarValue
                : null;
            const bt = (engine && engine.northStarCol && typeof engine.evaluateBacktest === 'function')
                ? engine.evaluateBacktest()
                : null;

            if (this.isConfigured() && md) {
                try {
                    const msg = await this.llm.chatCompletion([
                        {
                            role: 'system',
                            content: 'You are an executive business strategy assistant. Convert the provided Chinese analytical report into a crisp, board-ready English Pitch Summary (under 220 words) with 3 bulleted sections: **Executive Summary**, **Key Quantitative Drivers**, and **Actionable Recommendations**. Strictly preserve all numbers without inventing data.'
                        },
                        { role: 'user', content: md.slice(0, 4000) }
                    ], { useProxy });
                    if (msg && msg.content && msg.content.trim()) {
                        return msg.content.trim();
                    }
                } catch (e) { /* fallback to deterministic EN template */ }
            }

            const lines = [];
            lines.push(`### Executive Pitch Summary · ${nsCol}`);
            lines.push(`- **Target Metric**: \`${nsCol}\`${baseVal !== null ? ` (Current Baseline: **${baseVal.toFixed(2)}**)` : ''}`);
            if (bt && bt.validCount > 0) {
                lines.push(`- **Model Validation**: Historical backtest across ${bt.validCount} periods achieved **MAPE = ${bt.mape.toFixed(2)}%**.`);
            }
            const tableRows = md.split(/\r?\n/).filter(l => /^\|/.test(l.trim()) && !/^\|[-\s|]+\|$/.test(l.trim()));
            if (tableRows.length > 1) {
                lines.push(`- **Key Analytical Highlights (${tableRows.length - 1} items extracted)**:`);
                tableRows.slice(1, 5).forEach(r => {
                    const cells = r.split('|').map(s => s.trim()).filter(Boolean);
                    if (cells.length >= 2) {
                        lines.push(`  - \`${cells[0]}\`: ${cells.slice(1).join(' | ')}`);
                    }
                });
            } else {
                lines.push(`- **Core Methodology**: Hybrid causal tree combining deterministic accounting formulas, statistical/GBDT fitting, and constrained Goal-Seek optimization.`);
            }
            lines.push(`- **Decision Readiness**: Zero-dependency reproducible workflow with human-in-the-loop constraint guardrails and full auditability.`);
            return lines.join('\n');
        }

        _answerRiskAuditLocal(engine, leafOverrides, targetElOrId, prefix = '', extraCtx = {}) {
            const f = this._collectLiveFacts(engine, leafOverrides, extraCtx);
            let md = prefix + `### 风险与异常扫描 · ${f.ns}\n\n`;
            const risks = [];
            if (f.zeroCols.length > 0) risks.push(`• **稀疏/零值风险**：${f.zeroCols.slice(0, 4).join('、')}，建议核实业务口径是否漏填或季节性停运。`);
            if (f.volatileCols.length > 0) risks.push(`• **剧烈波动指标**：${f.volatileCols.map(v => `${v.name}(离散系数 ${(v.cv * 100).toFixed(0)}%)`).join('、')}，推演与反推时宜收窄边界。`);
            const weakFits = f.fittedCols.filter(c => (engine.nodes[c]?.fit?.r2 ?? 1) < 0.7);
            if (weakFits.length > 0) risks.push(`• **弱拟合节点**：${weakFits.map(c => `${c}(R²=${((engine.nodes[c].fit.r2 || 0) * 100).toFixed(1)}%)`).join('、')}，建议切换非线性拟合或增补特征。`);
            if (f.bt.validCount > 0 && f.bt.mape > 15) risks.push(`• **全树回测误差偏高**：当前 MAPE = **${f.bt.mape.toFixed(2)}%**，建议检查公式闭合性与拟合节点残差。`);
            const healthGrade = risks.length === 0 ? '健康（无显著异常）' : (risks.length <= 2 ? '关注（存在局部波动或稀疏项）' : '需治理（多项指标待核查）');
            md += `• **综合健康度评级**：**${healthGrade}**（扫描 ${f.periodCount} 期数据、${f.metricCount} 个指标、${f.reachable.length} 个体系节点）\n\n`;
            md += risks.length > 0 ? risks.join('\n') : `• 当前数据集与指标树未发现显著零值异常、弱拟合或高回测偏差，整体数据底座稳健。`;
            if (f.sensitivities.length > 0) {
                md += `\n\n**高敏感度风险防线（优先监控）**：\n\n| 防线等级 | 底层因子 | 微调 ${f.sensitivities[0].pctText} 影响 | 弹性系数 | 监控建议 |\n|---|---|---|---|---|\n`;
                f.sensitivities.slice(0, 3).forEach((s, i) => {
                    const tip = s.isNeg ? '严控上涨反弹' : '防止下滑失速';
                    md += `| L${i + 1} | ${s.name} | ${s.delta >= 0 ? '+' : ''}${this._fmt(s.delta)} | ${s.elasticity.toFixed(2)} | ${tip} |\n`;
                });
            }
            this.typewriteMarkdown(targetElOrId, md);
        }

        _answerOptimizationLocal(engine, leafOverrides, targetElOrId, prefix = '', extraCtx = {}) {
            const f = this._collectLiveFacts(engine, leafOverrides, extraCtx);
            let md = prefix + `### ${f.ns} 提升突破口与优化建议\n\n`;
            if (f.sensitivities.length === 0) {
                md += `当前 **${f.ns}** 尚未拆解下级可调因子。请先前往「指标体系设计」搭建公式或拟合关系（或点击「🌲 智能建树」），系统即可自动测算高杠杆优化路径。`;
                this.typewriteMarkdown(targetElOrId, md);
                return;
            }
            md += `• **当前基准**：**${this._fmt(f.baseNS)}**${f.nsColObj ? `（历史均值 ${this._fmt(f.nsColObj.mean)}，最新一期 ${this._fmt(f.nsColObj.latest)}）` : ''}\n`;
            md += `• **核心策略**：基于弹性与边际影响测算，优先撬动高弹性正向因子、压降高敏感成本项：\n\n`;
            md += `| 优先级 | 可调因子 | 建议方向 | 单项微调效果 | 弹性系数 |\n|---|---|---|---|---|\n`;
            f.sensitivities.slice(0, 5).forEach((s, i) => {
                const action = s.isNeg ? '降本增效（向下压降）' : '业务扩张（向上提升）';
                md += `| P${i + 1} | ${s.name} | ${action} | ${s.delta >= 0 ? '+' : ''}${this._fmt(s.delta)} | ${s.elasticity.toFixed(2)} |\n`;
            });
            const top1 = f.sensitivities[0];
            md += `\n**一键执行建议**：可直接发送「**把${top1.name}${top1.isNeg ? '降低' : '提高'} 10%**」做沙盘推演，或发送「**目标提升 5%**」生成多参数组合达标方案。`;
            this.typewriteMarkdown(targetElOrId, md);
        }

        _answerTrendExtremesLocal(engine, leafOverrides, targetElOrId, prefix = '', extraCtx = {}) {
            const f = this._collectLiveFacts(engine, leafOverrides, extraCtx);
            let md = prefix + `### ${f.ns} 历史极值与趋势复盘\n\n`;
            if (!f.periodInfo) {
                md += `当前样本期数不足 2 期，暂无法开展趋势与极值对比。`;
                this.typewriteMarkdown(targetElOrId, md);
                return;
            }
            const p = f.periodInfo;
            const diff = p.lastVal - p.prevVal;
            const spanAmp = p.maxVal - p.minVal;
            md += `• **时间跨度**：${p.firstLabel} 至 ${p.lastLabel}（共 **${f.periodCount}** 期）\n`;
            md += `• **最新一期（${p.lastLabel}）**：**${this._fmt(p.lastVal)}**（较上期 ${p.prevLabel} ${diff >= 0 ? '+' : ''}${this._fmt(diff)}）\n`;
            md += `• **历史峰值（${p.maxLabel}）**：**${this._fmt(p.maxVal)}**\n`;
            md += `• **历史谷值（${p.minLabel}）**：**${this._fmt(p.minVal)}**（峰谷极差 **${this._fmt(spanAmp)}**）\n`;
            if (f.nsColObj) {
                const vsMean = p.lastVal - f.nsColObj.mean;
                md += `• **均值偏离**：历史均值 **${this._fmt(f.nsColObj.mean)}**，最新一期较均值 ${vsMean >= 0 ? '高出 +' : '低于 '}${this._fmt(vsMean)}\n`;
            }
            md += `\n**复盘建议**：前往「**周期变动对比**」选择 **${p.minLabel}** 与 **${p.maxLabel}**，即可用瀑布图拆解峰谷差异背后的核心利好/利空驱动因子。`;
            this.typewriteMarkdown(targetElOrId, md);
        }

        _answerPlatformIntroLocal(engine, targetElOrId, prefix = '') {
            let md = prefix + `### 关于「智策 Copilot」\n\n`;
            md += `**智策 Copilot**是面向企业经营决策的「**企业经营因果推演中枢**」，以**北极星指标**为核心，把分散在表格中的业务指标拆解成可追溯、可验证的因果树，打通「**数据治理 → 因果建模 → 推演归因 → 目标反推 → 经营报告**」全链路闭环。\n\n`;
            md += `**四大核心能力**：\n`;
            md += `1. **数据集管理与数据概览**：支持 Excel / CSV 解析、时间归一化、指标口径（正向/负向、汇总/均值）及多指标趋势对比；\n`;
            md += `2. **指标体系设计与指标库**：支持纯公式、纯拟合与混合模式搭建 DAG 因果树，内置循环依赖校验、8 种函数自动拟合及逐期回测；\n`;
            md += `3. **经营测算中枢**：支持参数联动沙盘（二阶 Shapley 归因）、跨周期变动对比，以及单项 + 多参数组合目标反推；\n`;
            md += `4. **经营报告与双引擎 AI**：三类报告一键成文与导出 PDF，AI 助手采用「本地数学/规则引擎保底线 + 在线大模型提上限」双引擎协同，断网 100% 可用。`;
            this.typewriteMarkdown(targetElOrId, md);
        }

        _answerSecurityDeployLocal(targetElOrId, prefix = '') {
            let md = prefix + `### 数据安全、脱敏与部署架构\n\n`;
            md += `• **两种运行模式**：\n`;
            md += `  1. **纯前端离线模式**（双击 \`index.html\`）：全量计算在浏览器本地完成，数据存放在浏览器 \`localStorage\`，零网络外泄风险；\n`;
            md += `  2. **本地后端模式**（\`start.bat\` 启动 \`http://127.0.0.1:8080\`）：由零依赖 Node 24 + SQLite（\`server/data/zhice.db\`）提供持久化，突破浏览器 5MB 容量上限，且默认仅监听本机 \`127.0.0.1\`。\n`;
            md += `• **API Key 与数据安全**：后端静态托管已设置路径白名单拦截 \`server/\` 目录；配置大模型后请求由后端 \`/api/llm/chat\` 代理转发，Key 不暴露到前端请求头中；内置航线案例均已完成等比例脱敏并校验闭环。`;
            this.typewriteMarkdown(targetElOrId, md);
        }

        _answerDataPrepLocal(targetElOrId, prefix = '') {
            let md = prefix + `### 数据导入、日期识别与空值处理\n\n`;
            md += `• **支持格式**：\`.xlsx\`、\`.xls\`、\`.csv\`（点击「数据集列表 → 下载模板」可获取 5 种时间格式示范表）；\n`;
            md += `• **表格要求**：需包含 1 个时间维度列（支持日期、周、月、季、年）和至少 2 个有效数值指标列；\n`;
            md += `• **日期与排序**：已开启 \`cellDates\` 并内置 1900 日期序列号自动还原，倒序时间行会自动按升序重排；\n`;
            md += `• **空值规则**：数值占比 >= 50% 的列识别为指标，空白单元格默认按 \`0\` 填充（表示本期未发生该业务）。`;
            this.typewriteMarkdown(targetElOrId, md);
        }

        _answerFormulaGuideLocal(targetElOrId, prefix = '') {
            let md = prefix + `### 公式编写、混合引用与防环校验\n\n`;
            md += `• **公式写法**：直接用中文指标名加四则运算符（\`+\`、\`-\`、\`*\`、\`/\`）与括号编写，例如 \`总收入-总成本\` 或 \`营业收入/总资产\`；\n`;
            md += `• **最长优先匹配**：引擎按列名长度降序替换变量，不会把「总收入」误拆成「收入」；\n`;
            md += `• **公式与拟合融合**：支持公式节点引用拟合节点、拟合节点引用公式节点，通过记忆化递归统一求值；\n`;
            md += `• **防循环依赖（DAG）**：保存时自动运行 \`wouldCreateCycle\` 深度优先遍历校验，拦截任何闭环引用。`;
            this.typewriteMarkdown(targetElOrId, md);
        }

        _answerFittingGuideLocal(targetElOrId, prefix = '') {
            let md = prefix + `### 数据拟合算法、评估指标与回测\n\n`;
            md += `• **支持函数形式**：单变量支持线性、二次/三次多项式、反双曲正弦（asinh）、带符号平方根、幂律、指数、对数共 8 种；多变量支持多元线性、岭回归、二次多项式、幂律、指数、平方根及交互项；\n`;
            md += `• **防过拟合**：样本 >= 8 期默认按 **80% 训练集 / 20% 测试集**验证（优先按测试集 RMSE 择优），小样本使用带修正的 **AICc** 筛选；\n`;
            md += `• **指标判读**：**R² / 调整 R²** 越接近 100% 越好；**RMSE** 越小越好；**MAPE** `< 5%` 为高精度；**AICc** 越小越优；「逐期回测」则把实测叶子代入整棵树检验全链路精度。`;
            this.typewriteMarkdown(targetElOrId, md);
        }

        _answerAttributionColorLocal(targetElOrId, prefix = '') {
            let md = prefix + `### 归因算法与红绿颜色语义\n\n`;
            md += `• **二阶 Shapley 近似归因**：面对乘法（如 \`单价 * 箱量\`）或非线性拟合时，分别按正序与逆序依次变动因子并取边际贡献均值，消除顺序依赖，且各因子贡献之和严格等于北极星总变动量；\n`;
            md += `• **红绿颜色语义**：遵循国内经营分析与资本市场惯例，**红色 = 利好 / 改善**，**绿色 = 利空 / 恶化**，灰色 = 无变化。系统结合指标「业务方向（正向/负向）」自动判定（如成本下降也标红表示利好）。`;
            this.typewriteMarkdown(targetElOrId, md);
        }

        _answerLlmConfigGuideLocal(targetElOrId, prefix = '') {
            let md = prefix + `### 大模型配置与连接指南\n\n`;
            md += `1. 进入左侧「**AI 配置**」，支持一键填入 **DeepSeek、通义千问、智谱 GLM、Kimi、火山方舟、OpenAI** 及任意 OpenAI 兼容网关；\n`;
            md += `2. 填入 **Base URL（含 /v1）**、**API Key** 与 **模型名称**，点击「**测试连接**」即可实时验证连通性与响应耗时；\n`;
            md += `3. 保存后即切换为在线大模型模式；清空配置或断网时自动无感回退本地规则引擎。`;
            this.typewriteMarkdown(targetElOrId, md);
        }

        _answerKbGuideLocal(targetElOrId, prefix = '') {
            const cnt = this.knowledge ? this.knowledge.getAll().length : 0;
            let md = prefix + `### 问答库与模糊检索机制\n\n`;
            md += `• **自动沉淀**：在线大模型模式下的每次高质量问答，都会自动归纳关键词（含标题与核心概念词）并存入本地**问答库**（当前已沉淀 **${cnt}** 条）；\n`;
            md += `• **离线模糊复用**：切回本地模式后，提问会先通过词组 + 单字加权模糊匹配问答库，命中相似问题直接输出完整解答；点击「AI 配置 → **查看问答库**」可搜索、筛选或管理条目。`;
            this.typewriteMarkdown(targetElOrId, md);
        }

        _contextPrefix(engine, extraCtx = {}) {
            const rc = extraCtx && extraCtx.resolvedContext;
            if (!rc) return '';
            const dsName = rc.datasetName || extraCtx.datasetName || (engine && engine.northStarCol) || '-';
            const tsName = rc.schemeName || extraCtx.calcSchemeName || extraCtx.activeTreeSchemeName || (engine && engine.northStarCol) || '-';
            if (rc.explicit) {
                return `> 已定位至指定对象：**${dsName}** · 指标体系「**${tsName}**」\n\n`;
            }
            const dsList = Array.isArray(extraCtx.datasetsSummary) ? extraCtx.datasetsSummary : [];
            const tsList = Array.isArray(extraCtx.treeSchemesSummary) ? extraCtx.treeSchemesSummary : [];
            const dsNames = dsList.slice(0, 4).map(d => d.name).join('、') + (dsList.length > 4 ? ' 等' : '');
            const repCnt = extraCtx.reportsCount || 0;
            return `> **全局概览**：工作区共 **${dsList.length || extraCtx.datasetCount || 1}** 个数据集${dsNames ? `（${dsNames}）` : ''}、**${tsList.length || extraCtx.treeSchemesCount || 0}** 套指标体系、**${repCnt}** 份报告。未指定具体对象，以下按最新数据集「**${dsName}**」与最新体系「**${tsName}**」细致分析：\n\n`;
        }

        // 3. 交互式问答（多意图本地智能路由）
        answerQuestionLocal(question, engine, leafOverrides, targetElOrId, prefix = '', extraCtx = {}) {
            if (!engine || !engine.northStarCol) {
                this.navigateLocal(engine, leafOverrides, targetElOrId, prefix, extraCtx);
                return;
            }
            const ctxPrefix = prefix + this._contextPrefix(engine, extraCtx);
            const q = (question || '').toLowerCase();
            if (!q.trim()) {
                this.answerWorkspaceSummaryLocal(engine, leafOverrides, targetElOrId, prefix, extraCtx);
                return;
            }
            // 优先执行型指令：让助手真正“动手”
            const actionReply = this.tryExecuteAction(question, engine, leafOverrides, extraCtx);
            if (actionReply) {
                this.typewriteMarkdown(targetElOrId, prefix + actionReply);
                return;
            }
            if (/目标|反推|达标|组合|覆盖率|缺口|触及边界/.test(q)) {
                this.answerGoalLocal(engine, leafOverrides, targetElOrId, ctxPrefix, extraCtx);
                return;
            }
            if (/shapley|红绿|红色|绿色|利好|利空|颜色/.test(q)) {
                this._answerAttributionColorLocal(targetElOrId, prefix);
                return;
            }
            if (/周期|基准周期|对比周期|瀑布/.test(q)) {
                this.answerPeriodLocal(engine, leafOverrides, targetElOrId, ctxPrefix, extraCtx);
                return;
            }
            if (/报告|pdf|导出|保存.*报告/.test(q)) {
                this.answerReportLocal(engine, leafOverrides, targetElOrId, ctxPrefix, extraCtx);
                return;
            }
            if (/口径|单位|正向|负向|汇总|均值/.test(q)) {
                this.answerCaliberLocal(engine, leafOverrides, targetElOrId, ctxPrefix);
                return;
            }
            if (/搭建方式|纯公式|纯拟合|先公式|先拟合/.test(q)) {
                this.answerModeLocal(engine, leafOverrides, targetElOrId, ctxPrefix, extraCtx);
                return;
            }
            if (/指标库|公式库|指标登记|指标定义/.test(q)) {
                this.answerMetricLibraryLocal(engine, leafOverrides, targetElOrId, ctxPrefix, extraCtx);
                return;
            }
            if (/风险|异常|波动|短板|问题|警告|预警/.test(q)) {
                this._answerRiskAuditLocal(engine, leafOverrides, targetElOrId, ctxPrefix, extraCtx);
                return;
            }
            if (/你能做什么|有什么功能|你会什么|介绍一下.*功能|能帮我做什么/.test(q)) {
                this.typewriteMarkdown(targetElOrId, prefix +
                    `### ✨ 我能帮你做什么？\n\n` +
                    `我是 **智策 Copilot**，既能读懂你当前的表格与指标树进行问答，也能直接帮你操作平台：\n\n` +
                    `1. **🤖 多智能体决策**（点上方「多智能体决策」）：4 个专业智能体接力完成「数据体检 → 跨领域建树与验真 → 组合达标反推 → 反思审计」；\n` +
                    `2. **🌲 智能建树**（点上方「智能建树」或输入\`帮我自动建树\`）：自动探测数据公式与相关性拟合，一键搭出指标树；\n` +
                    `3. **⚡ 一键出完整报告**（点上方「一键报告」「周期对比」「变动归因」「目标反推」）：直接生成完整版三类经营测算报告并支持导出 PDF；\n` +
                    `4. **🎯 直接对话调参与反推**：可直接输入\`把营业收入提高 10%\`、\`目标提升 5% 怎么调整\`、\`当前数据有哪些风险异常\`；\n` +
                    `5. **🧭 工作区诊断**：点击上方「流程 / 数据 / 体系 / 测算 / 报告」即可快速诊断当前处于哪一步。`
                );
                return;
            }
            if (/怎么提高|如何提升|如何优化|优化建议|突破口|怎么改|提升.*方法|改善/.test(q)) {
                this._answerOptimizationLocal(engine, leafOverrides, targetElOrId, ctxPrefix, extraCtx);
                return;
            }
            if (/最好|最差|极值|峰值|谷值|趋势|走势/.test(q)) {
                this._answerTrendExtremesLocal(engine, leafOverrides, targetElOrId, ctxPrefix, extraCtx);
                return;
            }
            if (/案例|演示|示例|杜邦|航线效益|载入案例|加载案例/.test(q)) {
                this.answerCasesLocal(engine, leafOverrides, targetElOrId, prefix, extraCtx);
                return;
            }
            if (/测算工具|有哪些测算|怎么测算|分析.*测算|说说.*测算|沙盘|what-if/.test(q)) {
                this.analyzeCalcModuleLocal(engine, leafOverrides, targetElOrId, ctxPrefix, extraCtx);
                return;
            }
            if (/体检|质量|缺失|离群|共线|分布|分析.*数据|看看.*数据|数据.*情况|有哪些数据|数据概览/.test(q)) {
                this.auditDataLocal(engine, targetElOrId, ctxPrefix, extraCtx);
                return;
            }
            if (/流程|怎么用|下一步|不会|指引|帮助|领航|步骤/.test(q)) {
                this.navigateLocal(engine, leafOverrides, targetElOrId, ctxPrefix, extraCtx);
                return;
            }
            if (/相关|关系|因素|推荐/.test(q)) {
                this.analyzeCorrelationsLocal(engine, targetElOrId, ctxPrefix);
                return;
            }
            if (/原因|涨|跌|为什么|归因|贡献/.test(q)) {
                this.generateAttributionReportLocal(engine, leafOverrides, targetElOrId, ctxPrefix);
                return;
            }
            // 若问题中精准提到某个指标列名，优先给出该指标专项分析（含公式/拟合详情）
            const mentionedCol = engine.columns
                .map(c => c.name)
                .sort((a, b) => b.length - a.length)
                .find(name => q.includes(name.toLowerCase()));
            if (mentionedCol && !/目标|反推|达标|敏感|排行|指标体系|体系方案/.test(q)) {
                this.analyzeSingleMetricLocal(mentionedCol, engine, leafOverrides, targetElOrId, ctxPrefix);
                return;
            }
            if (/支持哪些.*拟合|拟合.*形式|拟合.*算法|多项式|幂律|指数|对数|aicc|rmse|过拟合|训练集|测试集/.test(q)) {
                this._answerFittingGuideLocal(targetElOrId, prefix);
                return;
            }
            if (/体系|树|结构|拟合|准不准|回测|mape|r2/.test(q)) {
                this.diagnoseTreeStructureLocal(engine, targetElOrId, ctxPrefix, extraCtx);
                return;
            }
            if (/敏感|弹性|杠杆|排行|哪个.*影响/.test(q)) {
                this.answerSensitivityLocal(engine, leafOverrides, targetElOrId, ctxPrefix, question);
                return;
            }
            if (/公式怎么写|公式语法|四则|循环依赖|画布|罗盘|dag|有向无环/.test(q)) {
                this._answerFormulaGuideLocal(targetElOrId, prefix);
                return;
            }
            if (/日期|时间|序列号|空值|空白|缺失|倒序|模板|excel|csv|导入/.test(q)) {
                this._answerDataPrepLocal(targetElOrId, prefix);
                return;
            }
            if (/大模型|llm|deepseek|通义|千问|智谱|kimi|豆包|火山|openai|测试连接|配置.*模型/.test(q)) {
                this._answerLlmConfigGuideLocal(targetElOrId, prefix);
                return;
            }
            if (/问答库|知识库|模糊|复用|学习/.test(q)) {
                this._answerKbGuideLocal(targetElOrId, prefix);
                return;
            }
            if (/安全|脱敏|隐私|密钥|api.?key|部署|后端|sqlite|数据库|离线|断网|localstorage|8080|存储|保存/.test(q)) {
                this._answerSecurityDeployLocal(targetElOrId, prefix);
                return;
            }
            if (/平台|项目|智策|介绍|是什么|亮点|优势|痛点|解决什么|能干嘛|能做什么|功能/.test(q)) {
                this._answerPlatformIntroLocal(engine, targetElOrId, prefix);
                return;
            }
            this._answerUnknownLocal(question, engine, targetElOrId, prefix);
        }

        _answerUnknownLocal(question, engine, targetElOrId, prefix = '') {
            const q = String(question || '').trim();
            const isDomainRelated = /数据|指标|北极星|公式|拟合|回归|树|测算|归因|敏感|弹性|反推|达标|周期|报告|口径|杜邦|航线|利润|收入|成本|效益|箱量|净资产|周转|杠杆|趋势|风险|异常|模型|回测|工作台|方案|情景|分析/.test(q);
            let md = '';
            if (!isDomainRelated) {
                md = prefix + `### 职责范围说明\n\n`;
                md += `我是**「智策 Copilot」的专属经营指标分析与决策助手**，专注于协助完成当前项目的**数据体检、北极星指标体系拆解、参数联动归因、目标达标反推与经营报告生成**，暂不处理与本平台经营分析无关的问题。\n\n`;
                md += `**你可以这样向我提问或下达指令**：\n`;
                md += `• **智能建树**：「帮我自动建树」\n`;
                md += `• **诊断与归因**：「当前有哪些风险异常」「哪个参数对北极星影响最大」\n`;
                md += `• **调参与反推**：「把某个底层指标降低 5%」「目标提升 5%」\n`;
                md += `• **生成报告**：「一键自动分析」「帮我生成一份报告」`;
            } else {
                md = prefix + `### 这个问题我还需要再学习一下\n\n`;
                md += `当前处于**本地规则模式**，你问的「${q}」属于经营分析范畴，但超出了当前本地规则与问答库的覆盖范围，为保证严谨性我先不强行作答。\n\n`;
                md += `**你可以这样解决**：\n`;
                md += `1. **接入大模型学习**：在左侧「**AI 配置**」接入大模型后再问一次，回答会自动沉淀进**问答库**，以后离线也能直接复用；\n`;
                md += `2. **使用已支持的指令**：直接输入如「帮我自动建树」「有哪些风险异常」「哪个参数影响最大」「目标提升 5%」「帮我生成报告」。`;
            }
            this.typewriteMarkdown(targetElOrId, md);
        }

        // =====================================================================
        // 对外方法（内部走 LLM 优先 + 丰富本地规则兜底）
        // =====================================================================
        runModuleAnalysis(moduleId, engine, leafOverrides, containerId, extraCtx = {}) {
            this.setActiveModule(moduleId);
            this.askAgent(moduleId, engine, leafOverrides, containerId, '', extraCtx);
        }

        generateAttributionReport(engine, leafOverrides, containerId, extraCtx = {}) {
            this.askAgent('calc', engine, leafOverrides, containerId, '', extraCtx);
        }

        diagnoseTreeStructure(engine, containerId, extraCtx = {}) {
            this.askAgent('tree', engine, {}, containerId, '', extraCtx);
        }

        handleUserQuestion(question, engine, leafOverrides, containerId, extraCtx = {}) {
            this.askAgent(this.activeModule || 'workflow', engine, leafOverrides, containerId, question, extraCtx);
        }

        // 4. 生成完整高管汇报 Markdown 文本（保持同步本地，用于导出与打印）
        generateExecutiveReport(engine, leafOverrides, schemes = []) {
            const baseVals = engine.getBaseValues();
            const baseNS = engine.evaluateTree({}).northStarValue;
            const nsNegative = engine.getMetricPolarity(engine.northStarCol) === 'negative' || engine.isNegativeMetric(engine.northStarCol);
            const saved = Array.isArray(schemes) ? schemes : [];
            const rawScenarios = saved.length > 0
                ? saved
                : [{ name: '当前测算', overrides: leafOverrides, savedAt: '' }];

            const scenarios = rawScenarios.map(s => {
                const ov = s.overrides || {};
                const res = engine.evaluateTree(ov);
                const attr = engine.computeAttribution(ov);
                const factorMap = {};
                attr.factors.forEach(f => { factorMap[f.name] = f.value; });
                const value = res.northStarValue;
                const delta = value - baseNS;
                return {
                    name: s.name,
                    ov, res, attr, factorMap, value, delta,
                    pct: Math.abs(baseNS) > 1e-6 ? (delta / Math.abs(baseNS)) * 100 : null,
                    count: Object.keys(ov).length
                };
            });
            const best = scenarios.reduce((a, b) => nsNegative ? (b.value < a.value ? b : a) : (b.value > a.value ? b : a));
            const worst = scenarios.reduce((a, b) => nsNegative ? (b.value > a.value ? b : a) : (b.value < a.value ? b : a));
            const now = new Date().toLocaleDateString('zh-CN');
            const nsName = engine.northStarCol;
            const nsNote = String((engine.getMetricNote && engine.getMetricNote(nsName)) || '');
            // 北极星变动/贡献的好坏：正向北极星增加=好，负向北极星减少=好
            const nsSem = (v) => Math.abs(v) < 1e-9 ? 'muted' : (nsNegative ? (v < 0 ? 'good' : 'bad') : (v > 0 ? 'good' : 'bad'));
            // 比率型北极星（单位含 %）统一按百分数展示，保留 1 位小数
            const fs = (v) => {
                if (typeof v === 'number' && isFinite(v) && /[%％]|百分比|百分数/.test(nsNote)) {
                    const n = Math.abs(v) <= 1.5 ? v * 100 : v;
                    return `${n.toFixed(1)}%`;
                }
                return this._fmt(v);
            };
            // 北极星差值/贡献：比率型用「个百分点」避免与相对 % 混淆
            const fsDelta = (v) => {
                if (typeof v === 'number' && isFinite(v) && /[%％]|百分比|百分数/.test(nsNote)) {
                    const n = Math.abs(v) <= 1.5 ? v * 100 : v;
                    return `${n >= 0 ? '+' : ''}${n.toFixed(1)} 个百分点`;
                }
                return `${v >= 0 ? '+' : ''}${this._fmt(v)}`;
            };
            const signOf = (v) => v >= 0 ? '+' : '';

            let doc = `# ${nsName} · 经营推演与决策汇报\n\n`;
            doc += `> 颜色说明：红色 = 利好，绿色 = 利空。\n\n`;
            doc += `> **生成日期**：${now} | **分析样本数**：${engine.rawData.length} 期\n\n`;
            doc += `> **测算性质**：参数联动属于 what-if 推演——在基准数据上调整底层输入，观察${nsName}联动变化、拆解各因子贡献，并通过多情景对比支持方案取舍。\n\n`;

            doc += `## 一、 核心结论与建议\n\n`;
            doc += `基准${nsName} **${fs(baseNS)}**`;
            doc += saved.length > 0
                ? `，本次共对比 ${scenarios.length} 个已保存方案。\n\n`
                : `，当前为单方案测算。\n\n`;
            doc += `| 方案 | ${nsName} | 较基准变动 | 变动幅度 | 评价 |\n`;
            doc += `|---|---|---|---|---|\n`;
            doc += `| 基准现状 | ${fs(baseNS)} | 0 | 0.0% | 基准 |\n`;
            scenarios.forEach(s => {
                const isBest = scenarios.length > 1 && s === best;
                const isWorst = scenarios.length > 1 && s === worst;
                const evalTxt = isBest ? '**最优**' : (isWorst ? '**最差**' : '—');
                const tok = Math.abs(s.delta) < 1e-9 ? 'muted' : (nsNegative ? (s.delta > 0 ? 'bad' : 'good') : (s.delta > 0 ? 'good' : 'bad'));
                const dTxt = `${signOf(s.delta)}${fs(s.delta)}`;
                const pTxt = s.pct !== null ? `${signOf(s.pct)}${s.pct.toFixed(1)}%` : '-';
                doc += `| ${s.name} | ${fs(s.value)} | ::${tok}[${dTxt}] | ::${tok}[${pTxt}] | ${evalTxt} |\n`;
            });
            doc += '\n';
            if (scenarios.length > 1) {
                const spread = Math.abs(best.value - worst.value);
                const spreadPct = Math.abs(baseNS) > 1e-6 ? (spread / Math.abs(baseNS)) * 100 : null;
                doc += `**方案间最大差距：** ${fs(spread)}${spreadPct !== null ? `（约基准值的 ${spreadPct.toFixed(1)}%）` : ''}。\n\n`;
            } else if (saved.length === 1) {
                doc += `当前仅保存了 1 个情景，尚不足以形成方案对比；建议至少保存 2 个不同调整方向的情景。\n\n`;
            }
            doc += `**各方案主要影响因素：**\n\n`;
            doc += `| 方案 | 最大利好因素 | 利好贡献 | 利好占比 | 最大利空因素 | 利空贡献 | 利空占比 |\n`;
            doc += `|---|---|---|---|---|---|---|\n`;
            scenarios.forEach(s => {
                const pos = s.attr.factors.filter(f => f.value > 0).sort((a, b) => b.value - a.value)[0];
                const neg = s.attr.factors.filter(f => f.value < 0).sort((a, b) => a.value - b.value)[0];
                const posPct = pos && Math.abs(baseNS) > 1e-6 ? (pos.value / Math.abs(baseNS)) * 100 : null;
                const negPct = neg && Math.abs(baseNS) > 1e-6 ? (neg.value / Math.abs(baseNS)) * 100 : null;
                const posName = pos ? pos.name : '—';
                const negName = neg ? neg.name : '—';
                const posVal = pos ? `::good[+${fs(pos.value)}]` : '—';
                const negVal = neg ? `::bad[${fs(neg.value)}]` : '—';
                const posPctTxt = posPct !== null ? `::good[+${posPct.toFixed(1)}%]` : '—';
                const negPctTxt = negPct !== null ? `::bad[${negPct.toFixed(1)}%]` : '—';
                doc += `| ${s.name} | ${posName} | ${posVal} | ${posPctTxt} | ${negName} | ${negVal} | ${negPctTxt} |\n`;
            });
            doc += '\n';

            const recAttr = best.attr || scenarios[0].attr;
            const topPos = recAttr.factors.filter(f => f.value > 0).sort((a, b) => b.value - a.value)[0];
            const topNeg = recAttr.factors.filter(f => f.value < 0).sort((a, b) => a.value - b.value)[0];
            doc += `**结论与建议：**\n\n`;
            if (scenarios.length > 1) {
                doc += `- 推荐采用「**${best.name}**」方案，其${nsName}结果在已保存方案中最优。\n`;
            } else {
                doc += `- 当前只有单方案结果，建议至少保存 2 个不同调整方向的情景后再进行方案推荐。\n`;
            }
            if (topPos) {
                doc += `- 优先强化「${topPos.name}」：在${scenarios.length > 1 ? '推荐方案' : '本次调整'}中是最大正向驱动，预计带来 ${fs(topPos.value)} 的${nsName}增量。\n`;
            } else {
                doc += `- 当前没有明显的正向驱动项，建议重新评估参数调整方向。\n`;
            }
            if (topNeg) {
                doc += `- 重点关注「${topNeg.name}」：它是最大负向拖累，影响 ${fs(topNeg.value)}，建议优先排查并控制其不利变化。\n`;
            } else {
                doc += `- 当前没有明显的负向拖累项，可继续观察其他指标的组合影响。\n`;
            }
            doc += `- 若模型中包含拟合规律节点，建议定期补充最新期实际数据重新拟合，保持规律准确度。\n\n`;
            doc += `## 二、 ${nsName}贡献矩阵\n\n`;
            const factorSet = new Set();
            scenarios.forEach(s => Object.keys(s.factorMap).forEach(k => factorSet.add(k)));
            const factorRows = Array.from(factorSet).sort((a, b) => {
                const maxA = Math.max(...scenarios.map(s => Math.abs(s.factorMap[a] || 0)));
                const maxB = Math.max(...scenarios.map(s => Math.abs(s.factorMap[b] || 0)));
                return maxB - maxA;
            });
            if (factorRows.length === 0) {
                doc += `各方案对${nsName}的净贡献均接近于 0，没有明显驱动因素。\n\n`;
            } else {
                let groupHeader = '| 指标 |';
                let subHeader = '| |';
                let sep = '| :--- |';
                scenarios.forEach(s => {
                    groupHeader += ` ^${s.name} |`;
                    subHeader += ' 参数变动 | 对目标贡献 |';
                    sep += ' :--- | :--- |';
                });
                doc += groupHeader + '\n' + subHeader + '\n' + sep + '\n';
                factorRows.forEach(row => {
                    let line = `| ${row} |`;
                    scenarios.forEach(s => {
                        const contrib = s.factorMap[row] || 0;
                        const base = baseVals[row];
                        const next = (s.ov && s.ov[row] !== undefined) ? s.ov[row] : base;
                        const change = next - base;
                        const changePct = Math.abs(base) > 1e-6 ? (change / Math.abs(base)) * 100 : null;

                        // 参数变动（真正的变动值）
                        const isNeg = engine.isNegativeMetric(row);
                        const chTok = Math.abs(change) < 1e-9 ? 'muted' : (isNeg ? (change < 0 ? 'good' : 'bad') : (change > 0 ? 'good' : 'bad'));
                        const changeTxt = Math.abs(change) < 1e-9
                            ? '::muted[—]'
                            : `::${chTok}[${change >= 0 ? '+' : ''}${this._fmt(change)}${changePct !== null ? `（${change >= 0 ? '+' : ''}${changePct.toFixed(1)}%）` : ''}]`;

                        // 对目标贡献
                        const contribTxt = Math.abs(contrib) < 1e-4
                            ? '::muted[—]'
                            : `::${nsSem(contrib)}[${fsDelta(contrib)}]`;

                        line += ` ${changeTxt} | ${contribTxt} |`;
                    });
                    doc += line + '\n';
                });
                doc += '\n';
                doc += `> “参数变动”= 该指标相对基准值的实际调整量；“对目标贡献”= 该变动带来的${nsName}变化。红色为利好，绿色为利空（中国股市惯例）。\n`;
            }
            return doc;
        }

        _attachBotActions(botBubble, rawMd = '', kbId = '') {
            if (!botBubble) return;
            const prev = botBubble.querySelector('.ai-msg-actions');
            if (prev) prev.remove();
            if (rawMd) botBubble.dataset.md = rawMd;
            if (kbId) botBubble.dataset.kbId = kbId;
            const bar = document.createElement('div');
            bar.className = 'ai-msg-actions';
            bar.innerHTML =
                '<button type="button" class="ai-msg-act-btn" data-msg-act="copy" title="复制回复" aria-label="复制回复">' +
                    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.8A1.3 1.3 0 0 0 9.2 2.5H3.8A1.3 1.3 0 0 0 2.5 3.8v5.4a1.3 1.3 0 0 0 1.3 1.3h1.7"/></svg>' +
                '</button>' +
                '<button type="button" class="ai-msg-act-btn" data-msg-act="up" title="有帮助" aria-label="有帮助">' +
                    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 7.2V13.5H3.2a1 1 0 0 1-1-1V8.2a1 1 0 0 1 1-1h2.3Zm0 0 2.1-4.3a1.1 1.1 0 0 1 2 .5v2.3h2.6a1.2 1.2 0 0 1 1.2 1.4l-.8 4.6a1.3 1.3 0 0 1-1.3 1.1H5.5"/></svg>' +
                '</button>' +
                '<button type="button" class="ai-msg-act-btn" data-msg-act="down" title="需改进" aria-label="需改进">' +
                    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 8.8V2.5H3.2a1 1 0 0 0-1 1v4.3a1 1 0 0 0 1 1h2.3Zm0 0 2.1 4.3a1.1 1.1 0 0 0 2-.5v-2.3h2.6a1.2 1.2 0 0 0 1.2-1.4l-.8-4.6A1.3 1.3 0 0 0 11.3 3H5.5"/></svg>' +
                '</button>';
            botBubble.appendChild(bar);
        }

        // =====================================================================
        // 渲染工具
        // =====================================================================
        typewriteMarkdown(targetElOrId, markdownText, onDone = null, opts = null) {
            let targetEl = null;
            let scrollParent = null;
            if (typeof targetElOrId === 'string') {
                const container = document.getElementById(targetElOrId);
                if (!container) return;
                targetEl = this._appendBotBubble(container);
                scrollParent = container;
            } else {
                targetEl = targetElOrId;
                scrollParent = targetEl ? targetEl.parentElement : null;
            }
            if (!targetEl) return;

            if (this._typeTimer) {
                clearInterval(this._typeTimer);
                this._typeTimer = null;
            }

            this.isTyping = true;
            targetEl.innerHTML = '';
            targetEl.dataset.md = markdownText; // 保存原始 Markdown，供导出对话使用
            let index = 0;
            const length = markdownText.length;
            const parseAndRender = () => {
                targetEl.innerHTML = this.simpleMarkdownToHtml(markdownText.slice(0, index));
                if (scrollParent) scrollParent.scrollTop = scrollParent.scrollHeight;
            };
            this._typeTimer = setInterval(() => {
                index += Math.floor(Math.random() * 5) + 4;
                if (index >= length) {
                    index = length;
                    clearInterval(this._typeTimer);
                    this._typeTimer = null;
                    this.isTyping = false;
                }
                parseAndRender();
                if (index >= length) {
                    this._attachBotActions(targetEl, markdownText, opts && opts.kbId ? opts.kbId : '');
                    if (scrollParent) scrollParent.scrollTop = scrollParent.scrollHeight;
                    if (typeof onDone === 'function') onDone(targetEl);
                }
            }, 12);
        }

        simpleMarkdownToHtml(md) {
            const esc = (s) => String(s)
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;');
            const inline = (s) => esc(s)
                .replace(/::lvl0\[(.*?)\]/g, '<span style="display:inline-block; padding:1px 8px; border-radius:10px; background:#1a3c5e; color:#ffffff; font-size:11px; font-weight:700;">$1</span>')
                .replace(/::lvl1\[(.*?)\]/g, '<span style="display:inline-block; padding:1px 8px; border-radius:10px; background:#dbeafe; color:#1d4ed8; font-size:11px; font-weight:700;">$1</span>')
                .replace(/::lvl2\[(.*?)\]/g, '<span style="display:inline-block; padding:1px 8px; border-radius:10px; background:#ede9fe; color:#6d28d9; font-size:11px; font-weight:700;">$1</span>')
                .replace(/::lvl3\[(.*?)\]/g, '<span style="display:inline-block; padding:1px 8px; border-radius:10px; background:#ccfbf1; color:#0f766e; font-size:11px; font-weight:700;">$1</span>')
                .replace(/::lvl4\[(.*?)\]/g, '<span style="display:inline-block; padding:1px 8px; border-radius:10px; background:#f1f5f9; color:#475569; font-size:11px; font-weight:700;">$1</span>')
                .replace(/::good\[(.*?)\]/g, '<span style="color:#dc2626; font-weight:700;">$1</span>')
                .replace(/::bad\[(.*?)\]/g, '<span style="color:#059669; font-weight:700;">$1</span>')
                .replace(/::warn\[(.*?)\]/g, '<span style="color:#d97706; font-weight:700;">$1</span>')
                .replace(/::muted\[(.*?)\]/g, '<span style="color:#64748b;">$1</span>')
                .replace(/\*\*(.*?)\*\*/g, '<strong style="color:var(--text-primary); font-weight:700;">$1</strong>')
                .replace(/`(.*?)`/g, '<code style="background:rgba(26,60,94,0.08); padding:1px 5px; border-radius:3px; font-family:var(--font-mono); font-size:11.5px;">$1</code>');

            // 提取 LaTeX 公式用占位符替换，渲染完成后再还原为 KaTeX 公式
            const latexBlocks = [];
            let src = String(md || '');
            src = src.replace(/\\\[([\s\S]*?)\\\]/g, (m, f) => {
                latexBlocks.push({ display: true, tex: f.replace(/\s+/g, ' ').trim() });
                return `@@KATEX${latexBlocks.length - 1}@@`;
            });
            src = src.replace(/\\\(([\s\S]*?)\\\)/g, (m, f) => {
                latexBlocks.push({ display: false, tex: f.replace(/\s+/g, ' ').trim() });
                return `@@KATEX${latexBlocks.length - 1}@@`;
            });

            const lines = src.split(/\r?\n/);
            const out = [];
            let i = 0;

            while (i < lines.length) {
                const line = lines[i];
                const trimmed = line.trim();

                // Markdown 表格块（支持 ^ 分组二级表头）
                if (trimmed.startsWith('|')) {
                    const parseRow = (r) => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
                    const isSep = (l) => l && /^\|?[\s:|\-]+\|?$/.test(l.trim()) && l.includes('-');
                    let grouped = false;
                    let sepIndex = -1;
                    let subHeaders = null;
                    if (i + 1 < lines.length && isSep(lines[i + 1])) {
                        sepIndex = i + 1;
                    } else if (trimmed.includes('^') && i + 2 < lines.length && isSep(lines[i + 2])) {
                        grouped = true;
                        sepIndex = i + 2;
                        subHeaders = parseRow(lines[i + 1]);
                    }
                    if (sepIndex !== -1) {
                        const headers = parseRow(line);
                        i = sepIndex + 1;
                        const rows = [];
                        while (i < lines.length && lines[i].trim().startsWith('|')) {
                            rows.push(parseRow(lines[i]));
                            i++;
                        }
                        let headHtml = '';
                        let colCount = headers.length;
                        if (grouped) {
                            colCount = subHeaders.length;
                            let top = '<tr>';
                            top += `<th rowspan="2">${inline(headers[0] || '')}</th>`;
                            for (let k = 1; k < headers.length; k++) {
                                const h = headers[k];
                                if (h.startsWith('^')) top += `<th colspan="2">${inline(h.slice(1))}</th>`;
                                else top += `<th rowspan="2">${inline(h)}</th>`;
                            }
                            top += '</tr>';
                            const sub = '<tr>' + subHeaders.slice(1).map(h => `<th>${inline(h)}</th>`).join('') + '</tr>';
                            headHtml = `<thead>${top}${sub}</thead>`;
                        } else {
                            headHtml = '<thead><tr>' + headers.map(h => `<th>${inline(h)}</th>`).join('') + '</tr></thead>';
                        }
                        let tbl = `<table class="md-table">${headHtml}<tbody>`;
                        rows.forEach(r => {
                            tbl += '<tr>' + Array.from({ length: colCount }, (_, idx) => `<td>${inline(r[idx] || '')}</td>`).join('') + '</tr>';
                        });
                        tbl += '</tbody></table>';
                        out.push(tbl);
                        continue;
                    }
                }

                if (trimmed === '') {
                    out.push('<div style="height:6px;"></div>');
                } else if (/^####\s+/.test(trimmed)) {
                    out.push(`<h4 style="color:var(--navy-deep); margin:9px 0 5px; font-size:13.5px; font-weight:750;">${inline(trimmed.replace(/^####\s+/, ''))}</h4>`);
                } else if (/^###\s+/.test(trimmed)) {
                    out.push(`<h3 style="color:var(--blue-accent); margin:10px 0 6px; font-size:14.5px; font-weight:700;">${inline(trimmed.replace(/^###\s+/, ''))}</h3>`);
                } else if (/^##\s+/.test(trimmed)) {
                    out.push(`<h2 style="color:var(--navy-deep); margin:12px 0 6px; font-size:15.5px; font-weight:800; border-bottom:1px solid #e9ecef; padding-bottom:4px;">${inline(trimmed.replace(/^##\s+/, ''))}</h2>`);
                } else if (/^#\s+/.test(trimmed)) {
                    out.push(`<h1 style="color:var(--navy-deep); margin:6px 0 10px; font-size:17px; font-weight:800;">${inline(trimmed.replace(/^#\s+/, ''))}</h1>`);
                } else if (/^>\s?/.test(trimmed)) {
                    out.push(`<blockquote class="md-quote">${inline(trimmed.replace(/^>\s?/, ''))}</blockquote>`);
                } else if (/^(?:•|-|\*)\s+/.test(trimmed)) {
                    out.push(`<li style="margin-left:16px; margin-bottom:4px; color:var(--text-secondary);">${inline(trimmed.replace(/^(?:•|-|\*)\s+/, ''))}</li>`);
                } else if (/^(\d+)\.\s+/.test(trimmed)) {
                    const m = trimmed.match(/^(\d+)\.\s+(.*)$/);
                    out.push(`<div style="margin-left:4px; margin-bottom:4px; color:var(--text-secondary);"><b>${m[1]}.</b> ${inline(m[2])}</div>`);
                } else {
                    out.push(`<p style="margin:2px 0; color:var(--text-secondary);">${inline(trimmed)}</p>`);
                }
                i++;
            }

            let html = out.join('');
            latexBlocks.forEach((lb, i) => {
                let rendered;
                if (typeof global.katex !== 'undefined' && global.katex.renderToString) {
                    try {
                        const k = global.katex.renderToString(lb.tex, { displayMode: lb.display, throwOnError: false });
                        rendered = lb.display
                            ? `<div style="text-align:center; margin:10px 0; overflow-x:auto;">${k}</div>`
                            : k;
                    } catch (e) {
                        rendered = `<code>${esc(lb.tex)}</code>`;
                    }
                } else {
                    rendered = `<code>${esc(lb.tex)}</code>`;
                }
                html = html.split(`@@KATEX${i}@@`).join(rendered);
            });
            return html;
        }
    }

    global.UnifiedAIAgent = UnifiedAIAgent;
})(typeof window !== 'undefined' ? window : globalThis);
