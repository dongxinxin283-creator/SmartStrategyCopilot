/**
 * 智策 Copilot · 主控制器 (app.js)
 * 四大模块 11 个子视图：数据集管理(导入/概况/趋势) -> 指标体系管理(方案库/编排/经营罗盘) -> 经营测算(联动/反推/对比报告) -> 系统支持(AI配置/FAQ)
 */

(function () {
    'use strict';

    const engine = new window.UnifiedCausalEngine();
    const aiAgent = new window.UnifiedAIAgent();

    const STORAGE_KEY = 'zhice_datasets_v2';
    const CLOUD_BASE = ''; // 同源后端（由 server/server.js 托管时为空；独立部署时填完整地址）
    let cloudBackendReady = false; // 后端 /api 是否可达
    const GRAIN_LABELS = { day: '按日', week: '按周', month: '按月', quarter: '按季', year: '按年' };
    const MODE_LABELS = {
        formula: '纯公式',
        fitted: '纯拟合',
        hybrid: '混合·先公式',
        formula_first: '混合·先公式',
        fitted_first: '混合·先拟合'
    };
    const LOOP_TOLERANCE_PCT = 0.01; // 纯公式数据闭环校验的相对误差阈值（0.01%，容忍四舍五入尾差）

    let currentView = 'ds-list';
    let dsExploreNeedsSelection = false;
    let treeDesignNeedsSelection = false;
    let activeDsExploreTab = 'preview';
    const escHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    let activeTreeStep = 1;
    let leafOverrides = {};
    let schemes = [];            // 经营测算情景 [{ id, name, treeSchemeId, overrides, result, savedAt }]
    let savedReports = [];       // 已保存的情景对比报告快照 [{ id, name, createdAt, markdown, compare }]
    let activeReportMarkdown = null; // 当前查看的报告快照（用于复制/打印/导出）
    let activeReportName = '';
    let lastPeriodCompareResult = null; // 最近一次周期变动对比结果（用于保存报告）
    let lastGoalSeekResult = null;      // 最近一次目标反推结果（用于保存报告）
    let lastCombinedGoalResult = null;  // 最近一次多参数组合达标结果
    let currentReportDetail = null;     // 当前查看的经营测算报告详情
    let metaDraft = null;           // 数据概览中尚未保存的指标口径草稿
    let metaDraftDsId = null;
    let treeSchemes = [];        // 指标体系方案 [{ id, name, mode, northStarCol, nodes, updatedAt }]
    let activeTreeSchemeId = null;
    // 经营测算单独选择的体系方案（默认不自动带出，需用户手动选择）
    let calcTreeSchemeId = null;
    let currentTreeMode = 'hybrid';
    let currentAutoScenarios = null; // 案例级自动测算情景配置
    let isTreeDirty = false;
    let pendingFitResult = null;
    let lastFitTargetCol = '';
    let fitDraftFeatures = {};
    let lastExcelBuffer = null;
    let datasets = [];
    let activeDatasetId = null;
    let pendingNewDataset = null;
    let pendingImportConfirm = null;
    let renameTargetDsId = null;
    let pendingMetricsCtrl = null;
    let selectedDistCol = '';
    let trendScale = 'raw'; // 'raw' | 'index' | 'minmax' | 'zscore'

    const chartInstances = {};
    let trendSelectedMetrics = new Set();
    let trendStartIdx = 0;
    let trendEndIdx = -1;

    function fmt(val, decimals = 1) {
        if (val === undefined || val === null || isNaN(val)) return '0';
        return Number(val).toLocaleString('zh-CN', {
            minimumFractionDigits: 0,
            maximumFractionDigits: decimals
        });
    }

    // 按指标口径单位格式化（比率型指标自动显示为百分比，保留 1 位小数）
    function fmtCol(val, colName) {
        const unit = colName ? String(engine.getMetricNote(colName) || '') : '';
        return fmtWithUnit(val, unit);
    }

    // 按北极星指标单位格式化（全局通用）
    function fmtNs(val) {
        return fmtCol(val, engine.northStarCol);
    }

    // 北极星差值/贡献格式化：比率型用「个百分点」避免与相对 % 混淆
    function fmtNsDelta(val) {
        const note = String(engine.getMetricNote(engine.northStarCol) || '');
        if (typeof val === 'number' && isFinite(val) && /[%％]|百分比|百分数/.test(note)) {
            const pct = Math.abs(val) <= 1.5 ? val * 100 : val;
            return `${pct >= 0 ? '+' : ''}${pct.toFixed(1)} 个百分点`;
        }
        return `${val >= 0 ? '+' : ''}${fmt(val)}`;
    }

    // 将更新时间字符串转为可比较的时间戳（用于列表按更新时间倒序排列）
    function timeValue(v) {
        if (!v) return 0;
        const t = Date.parse(String(v));
        return isNaN(t) ? 0 : t;
    }

    /**
     * 按指标「单位 / 口径备注」格式化数值。
     * 单位为百分号时，按百分数展示并保留 1 位小数（兼容 0.85 与 85 两种存法）。
     */
    function fmtWithUnit(val, unit) {
        const u = String(unit || '').trim();
        const isPct = /[%％]|百分比|百分数/.test(u);
        if (isPct) {
            if (val === undefined || val === null || isNaN(val)) return '-';
            const n = Number(val);
            const pct = Math.abs(n) <= 1.5 ? n * 100 : n;
            return `${pct.toFixed(1)}%`;
        }
        // 非百分比单位（次 / 倍 / 万元等）：保留最多 2 位小数，避免小变动被舍入为 0
        const base = fmt(val, 2);
        return u ? `${base} ${u}` : base;
    }

    function downloadFile(filename, content, mimeType) {
        const blob = new Blob([content], { type: mimeType });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.click();
        URL.revokeObjectURL(url);
    }

    function showToast(msg, type = 'info') {
        const container = document.getElementById('toastContainer');
        if (!container) return;
        const last = container.lastElementChild;
        if (last && last.textContent === msg && Date.now() - Number(last.dataset.ts || 0) < 1000) return;
        const item = document.createElement('div');
        item.className = `toast-item ${type}`;
        item.dataset.ts = String(Date.now());
        item.textContent = msg;
        container.appendChild(item);
        setTimeout(() => {
            item.style.opacity = '0';
            item.style.transition = 'opacity 0.25s';
            setTimeout(() => item.remove(), 260);
        }, 2800);
    }

    function toggleModal(id, show) {
        const el = document.getElementById(id);
        if (el) el.classList.toggle('active', show);
    }

    function setTreeDirty(dirty) {
        isTreeDirty = !!dirty;
        const badge = document.getElementById('treeDirtyBadge');
        if (badge) badge.style.display = isTreeDirty ? 'inline-block' : 'none';
    }

    // 切换节点类型（叶子/公式/拟合）时保留已配置的单位备注与统计口径
    function carryNodeMeta(col, node) {
        const prev = engine.nodes[col] || {};
        if (prev.note !== undefined) node.note = prev.note;
        if (prev.aggType !== undefined) node.aggType = prev.aggType;
        return node;
    }

    function semanticDeltaClass(colName, delta) {
        if (Math.abs(delta) <= 1e-4) return 'flat';
        const isNeg = engine.isNegativeMetric(colName);
        if (isNeg) return delta < 0 ? 'good' : 'bad';
        return delta > 0 ? 'good' : 'bad';
    }

    // 北极星本身的变动 / 对北极星的贡献：按北极星业务方向判定好坏
    // （正向北极星：增加=好；负向北极星：减少=好）
    function nsDeltaSemantic(delta) {
        if (Math.abs(delta) <= 1e-4) return 'muted';
        const nsNeg = engine.getMetricPolarity(engine.northStarCol) === 'negative'
            || engine.isNegativeMetric(engine.northStarCol);
        if (nsNeg) return delta < 0 ? 'good' : 'bad';
        return delta > 0 ? 'good' : 'bad';
    }

    function deltaClass(delta, colName = '') {
        if (Math.abs(delta) <= 1e-4) return 'delta-flat';
        if (colName && engine.isNegativeMetric(colName)) {
            return delta < 0 ? 'delta-up' : 'delta-down';
        }
        return delta > 0 ? 'delta-up' : 'delta-down';
    }

    // =========================================================================
    // 导航与全屏演示控制
    // =========================================================================
    const ALL_VIEWS = [
        'ds-list', 'ds-explore',
        'tree-list', 'tree-design', 'metric-library',
        'calc-sim', 'calc-period', 'calc-goal', 'calc-compare', 'calc-report-detail',
        'ai-config', 'faq'
    ];

    function setActiveNav(nav) {
        document.querySelectorAll('.nav-link[data-nav]').forEach(l => {
            l.classList.toggle('active', l.getAttribute('data-nav') === nav);
        });
    }

    function renderDsExploreFlat() {
        const emptyEl = document.getElementById('dsExploreEmptyState');
        const contentEl = document.getElementById('dsExploreContent');
        const selWrap = document.getElementById('dsExploreSelectWrap');
        const sel = document.getElementById('dsExploreDatasetSelect');
        const titleEl = document.getElementById('dsExploreEmptyTitle');
        const textEl = document.getElementById('dsExploreEmptyText');
        const hasData = engine.rawData && engine.rawData.length > 0 && engine.columns.length > 0;
        const needsSelect = datasets.length > 0 && !pendingNewDataset && (dsExploreNeedsSelection || !hasData);

        if (needsSelect) {
            if (emptyEl) emptyEl.style.display = 'block';
            if (contentEl) contentEl.style.display = 'none';
            if (selWrap) selWrap.style.display = 'flex';
            if (titleEl) titleEl.textContent = '请选择要查看的数据集';
            if (textEl) textEl.textContent = '从下方选择一个已保存的数据集，查看其数据概览与趋势对比。';
            if (sel) {
                const sorted = [...datasets].sort((a, b) => timeValue(b.updatedAt) - timeValue(a.updatedAt));
                sel.innerHTML = sorted.map(d => `<option value="${d.id}" ${d.id === activeDatasetId ? 'selected' : ''}>${d.name}</option>`).join('');
                if (activeDatasetId && datasets.some(d => d.id === activeDatasetId)) sel.value = activeDatasetId;
            }
            return;
        }

        if (selWrap) selWrap.style.display = 'none';
        if (titleEl) titleEl.textContent = '尚未导入或选中任何数据集';
        if (textEl) textEl.textContent = '请点击下方「+ 新建数据」导入 Excel / CSV 数据文件（支持包含时间列与数值指标列的 .xlsx / .csv 文件），即可在此查看数据概况、趋势对比并筛选保存。';
        if (emptyEl) emptyEl.style.display = hasData ? 'none' : 'block';
        if (contentEl) contentEl.style.display = hasData ? 'flex' : 'none';
        if (!hasData) return;

        renderDatasetInfoHeader();
        renderDsAiInsightBar();
        initDsExploreTabs();
        renderMetricMetaTable('datasetMetaTableBody', true);
        renderDatasetProfile();
        renderTrendCompare();
        renderDataPreview(engine.allHeaders, engine.rawData);
        setTimeout(() => {
            chartInstances.dist?.resize();
            chartInstances.trend?.resize();
        }, 40);
    }

    let maxTreeProgressIdx = 0;

    function isHybridMode(mode = currentTreeMode) {
        return mode === 'hybrid' || mode === 'formula_first' || mode === 'fitted_first';
    }

    function getVisibleTreeSteps() {
        if (currentTreeMode === 'formula') return [1, 2, 4];
        if (currentTreeMode === 'fitted') return [1, 3, 4];
        // 混合模式：按用户选择的先后顺序排列步骤
        if (currentTreeMode === 'fitted_first') return [1, 3, 2, 4];
        return [1, 2, 3, 4];
    }

    function updateTreeStepperVisibility() {
        const visible = getVisibleTreeSteps();
        const pills = {};
        document.querySelectorAll('#treeWorkflowStepper [data-treestep]').forEach(p => {
            pills[Number(p.getAttribute('data-treestep'))] = p;
        });
        const arrows = Array.from(document.querySelectorAll('#treeWorkflowStepper .step-arrow'));

        // 先全部隐藏，再按当前流程顺序摆放
        Object.keys(pills).forEach(st => { pills[st].style.display = 'none'; });
        arrows.forEach(a => { a.style.display = 'none'; });

        let order = 0;
        visible.forEach((st, idx) => {
            const p = pills[st];
            if (p) {
                p.style.display = '';
                p.style.order = String(order++);
                const numEl = p.querySelector('.step-num');
                if (numEl) numEl.textContent = String(idx + 1);
            }
            if (idx < visible.length - 1) {
                const arrow = arrows[idx];
                if (arrow) {
                    arrow.style.display = '';
                    arrow.style.order = String(order++);
                }
            }
        });

        const pill4 = document.querySelector('#treeWorkflowStepper [data-treestep="4"] span:last-child');
        if (pill4) {
            pill4.textContent = currentTreeMode === 'formula' ? '全景罗盘' : '全景罗盘与检验';
        }
    }

    /**
     * 体系设计页空态切换：当前数据集没有体系方案时，隐藏设计主体并展示空态引导。
     * @returns {boolean} 是否存在可用的当前方案
     */
    function renderTreeDesignEmptyState() {
        const emptyEl = document.getElementById('treeDesignEmptyState');
        const mainEl = document.getElementById('treeDesignMain');
        const selWrap = document.getElementById('treeDesignSelectWrap');
        const sel = document.getElementById('treeDesignSchemeSelect');
        const titleEl = document.getElementById('treeDesignEmptyTitle');
        const textEl = document.getElementById('treeDesignEmptyText');
        const hasScheme = treeSchemes.length > 0 && treeSchemes.some(t => t.id === activeTreeSchemeId);
        const needsSelect = treeDesignNeedsSelection && treeSchemes.length > 0;

        if (needsSelect) {
            if (emptyEl) emptyEl.style.display = 'block';
            if (mainEl) mainEl.style.display = 'none';
            if (titleEl) titleEl.textContent = '请选择要查看的体系方案';
            if (textEl) textEl.textContent = '从下方选择一套已保存的体系方案，继续查看或编辑。';
            if (selWrap) selWrap.style.display = 'flex';
            if (sel) {
                const sorted = [...treeSchemes].sort((a, b) => timeValue(b.updatedAt) - timeValue(a.updatedAt));
                sel.innerHTML = sorted.map(t => `<option value="${t.id}" ${t.id === activeTreeSchemeId ? 'selected' : ''}>${t.name} [${MODE_LABELS[t.mode] || '混合'}]</option>`).join('');
                if (activeTreeSchemeId && treeSchemes.some(t => t.id === activeTreeSchemeId)) sel.value = activeTreeSchemeId;
            }
            return false;
        }

        if (selWrap) selWrap.style.display = 'none';
        if (titleEl) titleEl.textContent = '当前数据集还没有指标体系方案';
        if (textEl) textEl.textContent = '指标体系方案用于定义北极星指标及其拆分关系。请先新建一套体系方案，确认方案名称、北极星指标与搭建方式后，再进入体系设计流程。';
        if (emptyEl) emptyEl.style.display = hasScheme ? 'none' : 'block';
        if (mainEl) mainEl.style.display = hasScheme ? 'block' : 'none';
        return hasScheme;
    }

    function switchTreeStep(step, force = false) {
        if (!renderTreeDesignEmptyState()) return;
        setTreeMode(currentTreeMode); // 同步「搭建方式」只读展示与步骤顺序
        const visible = getVisibleTreeSteps();
        let s = Number(step) || 1;
        if (!visible.includes(s)) s = visible[0];

        const targetIdx = visible.indexOf(s);
        // 混合模式下「公式配置」与「数据拟合」是两条独立路径，允许任意顺序切换
        const freeOrder = isHybridMode() && (s === 2 || s === 3);
        if (!force && targetIdx > maxTreeProgressIdx && !freeOrder) {
            showToast('请按顺序点击「下一步」逐步完成体系搭建', 'warn');
            return;
        }
        activeTreeStep = s;
        if (targetIdx > maxTreeProgressIdx) maxTreeProgressIdx = targetIdx;

        const visIdx = visible.indexOf(s);
        const totalVis = visible.length;

        document.querySelectorAll('#treeWorkflowStepper .tree-step-pill').forEach(btn => {
            const bStep = Number(btn.getAttribute('data-treestep'));
            const bIdx = visible.indexOf(bStep);
            btn.classList.toggle('active', bStep === s);
            btn.classList.toggle('done', bIdx !== -1 && (bIdx < visIdx || bIdx < maxTreeProgressIdx));
        });

        const guides = {
            1: {
                title: `步骤 ${visIdx + 1} / ${totalVis}：选定北极星指标与前置口径`,
                text: '选择数据集、方案名称与北极星目标，并设定各指标属于「正向」「负向」还是「中性」方向及单位备注。'
            },
            2: {
                title: `步骤 ${visIdx + 1} / ${totalVis}：配置确定性计算公式`,
                text: isHybridMode()
                    ? '选择需用公式拆解的指标，点击下方指标芯片或输入四则运算表达式，下方实时预览树状结构；混合模式下本步与「数据拟合」可任意顺序执行。'
                    : '选择需用公式拆解的指标，点击下方指标芯片或输入四则运算表达式，下方实时预览树状结构。'
            },
            3: {
                title: `步骤 ${visIdx + 1} / ${totalVis}：多模型数据拟合与方案对比`,
                text: isHybridMode()
                    ? '勾选影响因素与训练集/测试集划分后点击「生成全部拟合方案对比」，对比后点击选用；混合模式下本步与「公式配置」可任意顺序执行。'
                    : '勾选影响因素与训练集/测试集划分后点击「生成全部拟合方案对比」，对比各方案实际/拟合曲线后点击选用。'
            },
            4: {
                title: currentTreeMode === 'formula'
                    ? `步骤 ${visIdx + 1} / ${totalVis}：北极星全景罗盘`
                    : `步骤 ${visIdx + 1} / ${totalVis}：全景罗盘与检验`,
                text: currentTreeMode === 'formula'
                    ? '查看纯公式指标树的完整因果拓扑画布（支持手动拖拽调整节点位置）；双击节点可跳回公式配置修改。'
                    : '查看北极星经营罗盘交互式拓扑画布（支持手动拖拽节点防重叠）与历史回测误差检验；双击节点可跳回对应步骤修改。'
            }
        };
        const g = guides[s];
        const titleEl = document.getElementById('treeStepGuideTitle');
        const textEl = document.getElementById('treeStepGuideText');
        if (titleEl) titleEl.textContent = g.title;
        if (textEl) textEl.textContent = g.text;

        const nextBtn = document.getElementById('treeStepNextBtn');
        if (nextBtn) {
            if (visIdx < totalVis - 1) {
                nextBtn.style.display = '';
                nextBtn.textContent = '执行下一步 →';
            } else {
                nextBtn.style.display = 'none';
            }
        }

        const pct = Math.round(((Math.max(visIdx, maxTreeProgressIdx) + 1) / totalVis) * 100);
        const progFill = document.getElementById('treeWorkflowProgressFill');
        const progLbl = document.getElementById('treeWorkflowProgressLabel');
        if (progFill) progFill.style.width = `${pct}%`;
        if (progLbl) progLbl.textContent = `搭建进度：${Math.max(visIdx, maxTreeProgressIdx) + 1} / ${totalVis}（${pct}%）`;

        for (let i = 1; i <= 4; i++) {
            const panel = document.getElementById(`treeStepPanel${i}`);
            if (panel) panel.style.display = i === s ? 'block' : 'none';
        }

        renderAllTreeSchemeSelectors();
        if (s === 1) renderTreeStep1();
        else if (s === 2) renderTreeStep2();
        else if (s === 3) renderTreeStep3();
        else if (s === 4) renderTreeStep4();
    }

    function switchView(view) {
        const needsData = ['ds-explore', 'tree-list', 'tree-design', 'calc-sim', 'calc-period', 'calc-goal', 'calc-compare', 'calc-report-detail'];
        if (needsData.includes(view) && engine.columns.length === 0) {
            showToast('请先在「数据集列表」导入业务数据。', 'warn');
            return;
        }
        currentView = view;
        ALL_VIEWS.forEach(v => {
            const el = document.getElementById(`view-${v}`);
            if (el) {
                el.classList.toggle('active', v === view);
                el.style.display = v === view ? 'block' : 'none';
            }
        });
        setActiveNav(view);
        if (view === 'calc-report-detail') {
            document.querySelector('.nav-link[data-nav="calc-compare"]')?.classList.add('active');
        }

        if (view === 'ds-explore') {
            renderDsExploreFlat();
        } else if (view === 'tree-list') {
            renderTreeSchemesLibrary();
        } else if (view === 'tree-design') {
            switchTreeStep(activeTreeStep);
        } else if (view === 'metric-library') {
            renderMetricLibrary();
        } else if (view === 'calc-sim') {
            renderCalcSimView();
        } else if (view === 'calc-period') {
            renderCalcPeriodView();
        } else if (view === 'calc-goal') {
            renderCalcGoalView();
        } else if (view === 'calc-compare') {
            renderCalcCompareView();
        } else if (view === 'calc-report-detail') {
            renderCalcReportDetailView();
        } else if (view === 'ai-config') {
            openLlmConfigView();
        }
    }

    // 点击左侧导航进入页面时重置该页面的临时状态
    function resetViewStateOnNav(view) {
        if (view === 'ds-explore') {
            selectedDistCol = '';
            trendSelectedMetrics = new Set();
            trendStartIdx = 0;
            trendEndIdx = -1;
            trendScale = 'raw';
        } else if (view === 'tree-design') {
            if (activeTreeSchemeId && treeSchemes.some(t => t.id === activeTreeSchemeId)) {
                applyTreeSchemeToEngine(activeTreeSchemeId, false);
                activeTreeStep = getVisibleTreeSteps()[maxTreeProgressIdx] || 1;
            } else {
                activeTreeStep = 1;
                maxTreeProgressIdx = 0;
            }
            pendingFitResult = null;
            fitDraftFeatures = {};
        }
    }

    const LANDING_DOMAIN_ORDER = [
        { name: '财务管理', icon: '💼' },
        { name: '商业与营销', icon: '📈' },
        { name: '医疗与健康', icon: '🏥' },
        { name: '教育与文创', icon: '🎓' },
        { name: '航运与物流', icon: '🚢' },
        { name: '运营与供应链', icon: '⚙️' }
    ];

    // 首页底部：以 6 个高对比度行业领域胶囊收尾（不铺案例卡片），点击即可进入对应领域
    function renderLandingCases() {
        const grid = document.getElementById('landingCaseGrid');
        if (!grid) return;
        const cases = getAllZhiceCases();

        // 清理旧的筛选栏与展开按钮（如有）
        document.getElementById('landingCaseFilterBar')?.remove();
        document.getElementById('landingCaseToggleWrap')?.remove();

        const domainNames = LANDING_DOMAIN_ORDER.map(d => d.name);
        cases.forEach(c => {
            const cat = c.category || '其他领域';
            if (!domainNames.includes(cat)) domainNames.push(cat);
        });

        grid.innerHTML = domainNames.map(cat => {
            const list = cases.filter(c => (c.category || '其他领域') === cat);
            if (list.length === 0) return '';
            const meta = LANDING_DOMAIN_ORDER.find(d => d.name === cat) || { icon: '📊' };
            return `
                <button type="button" class="l-domain-capsule" data-domain-jump="${cat}" title="点击载入并查看「${cat}」领域案例">
                    <span class="l-domain-ico">${meta.icon}</span>
                    <span class="l-domain-name">${cat}</span>
                    <span class="l-domain-cnt">${list.length}</span>
                </button>
            `;
        }).join('');

        grid.querySelectorAll('[data-domain-jump]').forEach(btn => {
            btn.addEventListener('click', () => {
                const targetCat = btn.getAttribute('data-domain-jump');
                loadAllCases(true);
                activeDsListDomain = targetCat || '全部';
                const hit = datasets.find(d => (d.category || inferDatasetCategory(d)) === targetCat);
                if (hit) activateDataset(hit.id);
                renderDatasetList();
                document.body.classList.remove('landing-mode');
                switchView('ds-list');
            });
        });

        const loadAllBtn = document.getElementById('loadAllCasesBtn');
        if (loadAllBtn && !loadAllBtn._bound) {
            loadAllBtn._bound = true;
            loadAllBtn.addEventListener('click', () => {
                loadAllCases(true);
                activeDsListDomain = '全部';
                renderDatasetList();
                document.body.classList.remove('landing-mode');
                switchView('ds-list');
            });
        }
    }

    function isDarkTheme() {
        return document.documentElement.getAttribute('data-theme') === 'dark';
    }

    function adaptChartOptionForTheme(opt) {
        if (!opt || typeof opt !== 'object' || !isDarkTheme()) return opt;
        const patchAxis = (ax) => {
            if (!ax) return ax;
            const list = Array.isArray(ax) ? ax : [ax];
            list.forEach(a => {
                if (!a || typeof a !== 'object') return;
                a.axisLabel = { color: '#cbd5e1', ...(a.axisLabel || {}) };
                if (a.axisLabel.color === '#475569' || a.axisLabel.color === '#64748b' || a.axisLabel.color === '#334155' || a.axisLabel.color === '#1e293b' || a.axisLabel.color === '#1a1a1a') {
                    a.axisLabel.color = '#cbd5e1';
                }
                a.nameTextStyle = { color: '#cbd5e1', ...(a.nameTextStyle || {}) };
                a.axisLine = { ...(a.axisLine || {}), lineStyle: { color: 'rgba(203,213,225,0.28)', ...((a.axisLine && a.axisLine.lineStyle) || {}) } };
                if (a.splitLine !== false) {
                    a.splitLine = { ...(a.splitLine || {}), lineStyle: { color: 'rgba(203,213,225,0.12)', ...((a.splitLine && a.splitLine.lineStyle) || {}) } };
                }
            });
            return ax;
        };
        if (opt.title) {
            const titles = Array.isArray(opt.title) ? opt.title : [opt.title];
            titles.forEach(t => {
                if (t) {
                    t.textStyle = { ...(t.textStyle || {}), color: '#f1f5f9' };
                    if (t.subtextStyle) t.subtextStyle.color = '#cbd5e1';
                }
            });
        }
        if (opt.legend) {
            const legs = Array.isArray(opt.legend) ? opt.legend : [opt.legend];
            legs.forEach(l => {
                if (l) l.textStyle = { ...(l.textStyle || {}), color: '#e2e8f0' };
            });
        }
        if (opt.xAxis) patchAxis(opt.xAxis);
        if (opt.yAxis) patchAxis(opt.yAxis);
        if (opt.tooltip && typeof opt.tooltip === 'object') {
            opt.tooltip.backgroundColor = 'rgba(30, 41, 59, 0.96)';
            opt.tooltip.borderColor = 'rgba(148, 163, 184, 0.28)';
            opt.tooltip.textStyle = { ...(opt.tooltip.textStyle || {}), color: '#f1f5f9' };
        }
        return opt;
    }

    function initThemedChart(dom) {
        return echarts.init(dom);
    }

    // 主题切换（Light / Dark）
    function initThemeToggle() {
        const THEME_KEY = 'zhice_theme_v1';
        const MOON_SVG = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>';
        const SUN_SVG = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>';
        const applyTheme = (theme, rerenderCharts = false) => {
            const mode = theme === 'dark' ? 'dark' : 'light';
            document.documentElement.setAttribute('data-theme', mode);
            try { localStorage.setItem(THEME_KEY, mode); } catch (e) {}
            const icon = mode === 'dark' ? SUN_SVG : MOON_SVG;
            const tip = mode === 'dark' ? '切换为浅色模式' : '切换为深色模式';
            ['themeToggleBtn', 'landingThemeToggleBtn'].forEach(id => {
                const btn = document.getElementById(id);
                if (btn) {
                    btn.innerHTML = icon;
                    btn.title = tip;
                }
            });
            if (rerenderCharts && typeof currentView === 'string' && !document.body.classList.contains('landing-mode')) {
                setTimeout(() => switchView(currentView), 20);
            }
        };
        let saved = 'light';
        try { saved = localStorage.getItem(THEME_KEY) || 'light'; } catch (e) {}
        applyTheme(saved, false);
        ['themeToggleBtn', 'landingThemeToggleBtn'].forEach(id => {
            const btn = document.getElementById(id);
            if (btn && !btn._themeBound) {
                btn._themeBound = true;
                btn.addEventListener('click', () => {
                    const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
                    applyTheme(cur === 'dark' ? 'light' : 'dark', true);
                });
            }
        });
    }

    // 平台首页：进入工作台 / 返回首页
    function initLanding() {
        initThemeToggle();
        const enter = () => {
            document.body.classList.remove('landing-mode');
            document.querySelector('.main-pane')?.scrollTo({ top: 0, behavior: 'auto' });
        };
        document.getElementById('enterWorkbenchBtn')?.addEventListener('click', enter);
        document.getElementById('brandHomeBtn')?.addEventListener('click', () => {
            document.body.classList.add('landing-mode');
            window.scrollTo({ top: 0, behavior: 'auto' });
        });

        renderLandingCases();

        // 平台简介：点击展开 / 收起 01-04 整块内容（右上角按钮）
        document.getElementById('lIntroToggle')?.addEventListener('click', () => {
            const block = document.getElementById('lIntroSections');
            const btn = document.getElementById('lIntroToggle');
            if (!block || !btn) return;
            const hidden = block.style.display === 'none';
            block.style.display = hidden ? 'block' : 'none';
            btn.textContent = hidden ? '收起平台简介' : '平台简介';
            if (hidden) {
                document.getElementById('l-what')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
        });
    }

    function initNavigation() {
        document.querySelectorAll('.nav-link[data-nav]').forEach(link => {
            link.addEventListener('click', () => {
                const nav = link.getAttribute('data-nav');
                resetViewStateOnNav(nav);
                switchView(nav);
                document.querySelector('.main-pane')?.scrollTo({ top: 0, behavior: 'auto' });
            });
        });

        document.getElementById('simGoBuilderBtn')?.addEventListener('click', () => { treeDesignNeedsSelection = true; activeTreeStep = 1; switchView('tree-design'); });
        document.getElementById('goalGoBuilderBtn')?.addEventListener('click', () => { treeDesignNeedsSelection = true; activeTreeStep = 1; switchView('tree-design'); });
        document.getElementById('goToCompareFromSimBtn')?.addEventListener('click', () => switchView('calc-compare'));
        document.querySelectorAll('[data-report-type]').forEach(btn => {
            btn.addEventListener('click', () => {
                const t = btn.getAttribute('data-report-type');
                switchView(t === 'period' ? 'calc-period' : (t === 'sim' ? 'calc-sim' : 'calc-goal'));
            });
        });

        document.getElementById('goToSimFromCompareBtn')?.addEventListener('click', () => {
            // 新增测算情景：完全重置测算状态，重新选择方案、从基准开始
            leafOverrides = {};
            calcTreeSchemeId = null;
            const gSel = document.getElementById('globalPctSelect');
            if (gSel) gSel.value = '0';
            switchView('calc-sim');
        });

        document.querySelectorAll('#treeWorkflowStepper .tree-step-pill').forEach(btn => {
            btn.addEventListener('click', () => switchTreeStep(Number(btn.getAttribute('data-treestep'))));
        });
        document.getElementById('treeStepNextBtn')?.addEventListener('click', () => {
            const vis = getVisibleTreeSteps();
            const idx = vis.indexOf(activeTreeStep);
            if (activeTreeStep === 3 && pendingFitResult) {
                const tCol = pendingFitResult.targetCol;
                if (engine.nodes[tCol]?.type !== 'fitted' && !engine.wouldCreateCycle(tCol, pendingFitResult.featureCols)) {
                    const prevPol = engine.nodes[tCol]?.polarity || (engine.isNegativeMetric(tCol) ? 'negative' : 'positive');
                    engine.nodes[tCol] = carryNodeMeta(tCol, { type: 'fitted', fit: pendingFitResult, polarity: prevPol });
                    setTreeDirty(true);
                    showToast(`已自动采纳「${tCol}」当前拟合方案`, 'info');
                }
            }
            if (idx >= 0 && idx < vis.length - 1) {
                syncActiveDatasetState();
                maxTreeProgressIdx = Math.max(maxTreeProgressIdx, idx + 1);
                const cur = treeSchemes.find(t => t.id === activeTreeSchemeId);
                if (cur) cur.progressIdx = vis[maxTreeProgressIdx] || maxTreeProgressIdx;
                persistDatasets();
                switchTreeStep(vis[idx + 1], true);
            }
        });
    }

    // =========================================================================
    // 1. 数据集管理：导入与列表 / 概况与分布 / 趋势对比
    // =========================================================================
    function downloadTemplateXlsx() {
        if (typeof XLSX === 'undefined') {
            showToast('Excel 解析库未加载，无法生成模板', 'error');
            return;
        }
        const metrics = ['北极星总利润', '业务总收入', '运营总成本', '业务单价', '业务量', '市场景气度'];
        const makeSheet = (timeHeader, timeValues) => {
            const rows = [[timeHeader, ...metrics]];
            timeValues.forEach((tv, i) => {
                rows.push([
                    tv,
                    120 + (i % 5) * 15,
                    520 + i * 8,
                    400 + i * 4,
                    52 + i,
                    10 + (i % 3),
                    80 + (i % 4) * 2
                ]);
            });
            return XLSX.utils.aoa_to_sheet(rows);
        };

        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, makeSheet('年份', ['2022', '2023', '2024', '2025']), '按年');
        XLSX.utils.book_append_sheet(wb, makeSheet('季度', ['2025Q1', '2025Q2', '2025Q3', '2025Q4']), '按季');
        XLSX.utils.book_append_sheet(wb, makeSheet('年月', ['2025-01', '2025-02', '2025-03', '2025-04', '2025-05', '2025-06']), '按月');
        XLSX.utils.book_append_sheet(wb, makeSheet('周', ['2025-W1', '2025-W2', '2025-W3', '2025-W4', '2025-W5', '2025-W6']), '按周');
        XLSX.utils.book_append_sheet(wb, makeSheet('日期', ['2025-01-01', '2025-01-02', '2025-01-03', '2025-01-04', '2025-01-05', '2025-01-06']), '按日');

        const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
        downloadFile('数据导入模板_多时间格式.xlsx', out, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        showToast('已下载多时间格式模板（5 个 sheet）', 'success');
    }

    function initDatasetModule() {
        const fileInput = document.getElementById('dataFileInput');
        document.getElementById('openImportFileBtn')?.addEventListener('click', () => fileInput?.click());
        document.getElementById('openImportFileBtnEmpty')?.addEventListener('click', () => fileInput?.click());
        document.getElementById('downloadTemplateBtn')?.addEventListener('click', downloadTemplateXlsx);
        document.getElementById('dsExploreLoadBtn')?.addEventListener('click', () => {
            const id = document.getElementById('dsExploreDatasetSelect')?.value;
            if (!id) return;
            dsExploreNeedsSelection = false;
            activateDataset(id);
            switchView('ds-explore');
        });
        document.getElementById('saveDatasetMetaBtn')?.addEventListener('click', saveDatasetMetaDraft);
        document.getElementById('resetDatasetMetaBtn')?.addEventListener('click', resetDatasetMetaDraft);
        fileInput?.addEventListener('change', e => {
            const file = e.target.files[0];
            if (file) handleRawFile(file);
            e.target.value = '';
        });

        document.getElementById('pendingDsNameInput')?.addEventListener('input', () => {
            if (pendingNewDataset) renderDatasetInfoHeader();
        });

        document.getElementById('datasetInfoSelect')?.addEventListener('change', e => {
            const id = e.target.value;
            if (id && id !== activeDatasetId && datasets.some(d => d.id === id)) {
                activateDataset(id);
            }
        });

        document.getElementById('pendingSheetSelect')?.addEventListener('change', e => {
            if (lastExcelBuffer) {
                const base = pendingNewDataset?.baseFileName || 'Excel数据';
                loadExcelBuffer(lastExcelBuffer, e.target.value, base);
            }
        });

        document.getElementById('pendingTimeColSelect')?.addEventListener('change', e => {
            if (!pendingNewDataset) return;
            const timeCol = e.target.value;
            pendingNewDataset.explicitTimeCol = timeCol;
            engine.loadDataset(pendingNewDataset.headers, pendingNewDataset.rows, timeCol, pendingNewDataset.explicitTimeGrain);
            populatePendingImportControls(pendingNewDataset.suggestedName);
            applyPendingFiltersToEngine();
        });

        document.getElementById('pendingTimeGrainSelect')?.addEventListener('change', e => {
            if (!pendingNewDataset) return;
            pendingNewDataset.explicitTimeGrain = e.target.value;
            engine.timeGrain = e.target.value;
            // 切换粒度后，时间范围筛选控件自动切换对应格式（日/月/周/年/周期）
            populatePendingImportControls(pendingNewDataset.suggestedName);
            applyPendingFiltersToEngine();
        });

        document.getElementById('pendingStartPeriodSelect')?.addEventListener('change', () => {
            const s = document.getElementById('pendingStartPeriodSelect');
            const e = document.getElementById('pendingEndPeriodSelect');
            if (s && e && Number(s.value) > Number(e.value)) s.value = e.value;
            applyPendingFiltersToEngine();
        });

        document.getElementById('pendingEndPeriodSelect')?.addEventListener('change', () => {
            const s = document.getElementById('pendingStartPeriodSelect');
            const e = document.getElementById('pendingEndPeriodSelect');
            if (s && e && Number(e.value) < Number(s.value)) e.value = s.value;
            applyPendingFiltersToEngine();
        });

        document.getElementById('pendingStartDateInput')?.addEventListener('change', () => syncPendingDateInputs(true));
        document.getElementById('pendingEndDateInput')?.addEventListener('change', () => syncPendingDateInputs(false));
        document.getElementById('pendingStartMonthInput')?.addEventListener('change', () => syncPendingMonthInputs(true));
        document.getElementById('pendingEndMonthInput')?.addEventListener('change', () => syncPendingMonthInputs(false));
        document.getElementById('pendingStartWeekInput')?.addEventListener('change', () => syncPendingWeekInputs(true));
        document.getElementById('pendingEndWeekInput')?.addEventListener('change', () => syncPendingWeekInputs(false));
        document.getElementById('pendingStartYearInput')?.addEventListener('change', () => syncPendingYearInputs(true));
        document.getElementById('pendingEndYearInput')?.addEventListener('change', () => syncPendingYearInputs(false));

        document.getElementById('confirmPendingImportBtn')?.addEventListener('click', confirmPendingImportDataset);
        document.getElementById('cancelPendingImportBtn')?.addEventListener('click', cancelPendingImportDataset);
    }

    function hideSheetSelector() {
        const wrap = document.getElementById('pendingSheetWrap');
        if (wrap) wrap.style.display = 'none';
        lastExcelBuffer = null;
    }

    function handleRawFile(file) {
        const name = file.name.toLowerCase();
        if (name.endsWith('.xlsx') || name.endsWith('.xls')) {
            const reader = new FileReader();
            reader.onload = ev => {
                lastExcelBuffer = ev.target.result;
                loadExcelBuffer(lastExcelBuffer, null, file.name.replace(/\.(xlsx|xls)$/i, ''));
            };
            reader.readAsArrayBuffer(file);
            return;
        }
        hideSheetSelector();
        const reader = new FileReader();
        reader.onload = ev => {
            parseAndLoadText(ev.target.result, 'csv', file.name.replace(/\.(csv|txt)$/i, ''));
        };
        reader.readAsText(file, 'UTF-8');
    }

    function loadExcelBuffer(buffer, targetSheet, baseFileName = 'Excel数据') {
        try {
            const parsed = engine.parseExcel(buffer, targetSheet);
            const dsName = parsed.sheetNames.length > 1 ? `${baseFileName} - ${parsed.activeSheet}` : baseFileName;
            applyLoadedDataset(parsed.headers, parsed.rows, `工作表【${parsed.activeSheet}】`, undefined, undefined, false, dsName, true, {
                sheetNames: parsed.sheetNames,
                activeSheet: parsed.activeSheet,
                baseFileName
            });
        } catch (err) {
            showToast(`Excel 解析失败：${err.message}`, 'error');
        }
    }

    function parseAndLoadText(text, format, customName = null) {
        try {
            const parsed = engine.parseCSV(text);
            const dsName = customName || `导入数据_${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
            applyLoadedDataset(parsed.headers, parsed.rows, '', undefined, undefined, false, dsName, true);
        } catch (err) {
            showToast(`导入失败：${err.message}`, 'error');
        }
    }

    function applyLoadedDataset(headers, rows, sourceLabel, explicitTimeCol = undefined, explicitTimeGrain = undefined, isUpdatingCurrent = false, datasetName = '未命名数据集', needNaming = false, extra = {}) {
        engine.loadDataset(headers, rows, explicitTimeCol, explicitTimeGrain);
        leafOverrides = {};
        schemes = [];

        if (!isUpdatingCurrent) {
            if (needNaming) {
                pendingImportConfirm = {
                    headers,
                    rows,
                    sourceLabel,
                    suggestedName: datasetName,
                    sheetNames: extra.sheetNames || [],
                    activeSheet: extra.activeSheet || '',
                    baseFileName: extra.baseFileName || datasetName
                };
                openImportConfirmModal();
                return;
            }
            createDataset(headers, rows, datasetName);
        } else {
            syncActiveDatasetState();
        }
        persistDatasets();
        renderDatasetList();
        finishImportCommon(headers, rows, sourceLabel);
    }

    function openImportConfirmModal() {
        if (!pendingImportConfirm) return;
        const nameInput = document.getElementById('importConfirmNameInput');
        const timeColSel = document.getElementById('importConfirmTimeColSelect');
        const grainSel = document.getElementById('importConfirmGrainSelect');
        const errEl = document.getElementById('importConfirmError');
        if (errEl) errEl.style.display = 'none';

        if (nameInput) nameInput.value = pendingImportConfirm.suggestedName || '';

        const tmpEngine = new window.UnifiedCausalEngine();
        tmpEngine.loadDataset(pendingImportConfirm.headers, pendingImportConfirm.rows, undefined, undefined);
        if (timeColSel) {
            timeColSel.innerHTML = pendingImportConfirm.headers.map(h =>
                `<option value="${h}" ${h === tmpEngine.timeCol ? 'selected' : ''}>${h}</option>`
            ).join('');
        }
        if (grainSel) {
            const g = ['day', 'week', 'month'].includes(tmpEngine.timeGrain) ? tmpEngine.timeGrain : 'month';
            grainSel.value = g;
        }
        toggleModal('importConfirmModal', true);
        setTimeout(() => { if (nameInput) { nameInput.focus(); nameInput.select(); } }, 50);
    }

    function cancelImportConfirm() {
        toggleModal('importConfirmModal', false);
        pendingImportConfirm = null;
        if (activeDatasetId && datasets.some(d => d.id === activeDatasetId)) {
            activateDataset(activeDatasetId);
        } else {
            resetEmptyDatasetView();
        }
        switchView('ds-list');
    }

    function confirmImportSettings() {
        if (!pendingImportConfirm) return;
        const name = document.getElementById('importConfirmNameInput')?.value.trim();
        const timeCol = document.getElementById('importConfirmTimeColSelect')?.value;
        const grain = document.getElementById('importConfirmGrainSelect')?.value || 'month';
        const errEl = document.getElementById('importConfirmError');
        if (!name) {
            if (errEl) { errEl.textContent = '请输入数据集名称'; errEl.style.display = 'block'; }
            return;
        }
        if (!timeCol) {
            if (errEl) { errEl.textContent = '请选择时间列'; errEl.style.display = 'block'; }
            return;
        }

        // 用确认的时间列与粒度重新载入
        engine.loadDataset(pendingImportConfirm.headers, pendingImportConfirm.rows, timeCol, grain);
        pendingNewDataset = {
            headers: pendingImportConfirm.headers,
            rows: pendingImportConfirm.rows,
            sourceLabel: pendingImportConfirm.sourceLabel,
            explicitTimeCol: timeCol,
            explicitTimeGrain: grain,
            suggestedName: name,
            sheetNames: pendingImportConfirm.sheetNames || [],
            activeSheet: pendingImportConfirm.activeSheet || '',
            baseFileName: pendingImportConfirm.baseFileName || name
        };
        toggleModal('importConfirmModal', false);
        pendingImportConfirm = null;
        openPendingImportExplore();
    }

    function initImportConfirmModal() {
        document.getElementById('importConfirmOkBtn')?.addEventListener('click', confirmImportSettings);
        document.getElementById('importConfirmCancelBtn')?.addEventListener('click', cancelImportConfirm);
        document.getElementById('importConfirmCloseBtn')?.addEventListener('click', cancelImportConfirm);
        document.getElementById('importConfirmNameInput')?.addEventListener('keydown', e => {
            if (e.key === 'Enter') confirmImportSettings();
            else if (e.key === 'Escape') cancelImportConfirm();
        });
        const overlay = document.getElementById('importConfirmModal');
        if (overlay) {
            overlay.addEventListener('click', e => {
                if (e.target === overlay) cancelImportConfirm();
            });
        }
    }

    function normalizeDateStr(val) {
        if (val === null || val === undefined) return null;
        // 兜底：若传入的是 Date 对象（未经 engine 格式化），按本地日期还原，避免 UTC 偏移
        if (val instanceof Date) {
            return `${val.getFullYear()}-${String(val.getMonth() + 1).padStart(2, '0')}-${String(val.getDate()).padStart(2, '0')}`;
        }
        const s = String(val).trim();
        if (!s) return null;
        const m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:\s+\d{1,2}:\d{1,2}(?::\d{1,2})?)?$/);
        if (!m) return null;
        const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
        if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
        return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }

    function detectDateRangeMeta(rows, timeCol) {
        if (!rows || rows.length === 0 || !timeCol) return { isDate: false, dates: [] };
        const dates = rows.map(r => normalizeDateStr(r[timeCol]));
        const valid = dates.filter(Boolean);
        if (valid.length === 0 || valid.length / rows.length < 0.8) {
            return { isDate: false, dates: [] };
        }
        const sorted = valid.slice().sort();
        return { isDate: true, dates, minDate: sorted[0], maxDate: sorted[sorted.length - 1] };
    }

    function findDateRangeIndices(dates, startDate, endDate) {
        let first = -1, last = -1;
        for (let i = 0; i < dates.length; i++) {
            const d = dates[i];
            if (!d) continue;
            if (d >= startDate && d <= endDate) {
                if (first === -1) first = i;
                last = i;
            }
        }
        return { startIdx: first, endIdx: last };
    }

    function normalizeMonthStr(val) {
        if (val === null || val === undefined) return null;
        const s = String(val).trim();
        if (!s) return null;
        const m = s.match(/^(\d{4})[-/.](\d{1,2})(?:[-/.]\d{1,2})?/);
        if (!m) return null;
        const y = Number(m[1]), mo = Number(m[2]);
        if (mo < 1 || mo > 12) return null;
        return `${y}-${String(mo).padStart(2, '0')}`;
    }

    function normalizeWeekStr(val) {
        if (val === null || val === undefined) return null;
        const s = String(val).trim();
        if (!s) return null;
        let m = s.match(/^(\d{4})[-/]?[wW]\s*(\d{1,2})/);
        if (m) return `${m[1]}-W${String(Number(m[2])).padStart(2, '0')}`;
        m = s.match(/^(\d{4})年\s*第?(\d{1,2})周/);
        if (m) return `${m[1]}-W${String(Number(m[2])).padStart(2, '0')}`;
        return null;
    }

    function normalizeYearStr(val) {
        if (val === null || val === undefined) return null;
        const s = String(val).trim();
        if (!s) return null;
        const m = s.match(/^(\d{4})/);
        return m ? m[1] : null;
    }

    function syncPendingDateInputs(changedStart) {
        if (!pendingNewDataset) return;
        const sDateEl = document.getElementById('pendingStartDateInput');
        const eDateEl = document.getElementById('pendingEndDateInput');
        const sSel = document.getElementById('pendingStartPeriodSelect');
        const eSel = document.getElementById('pendingEndPeriodSelect');
        if (!sDateEl || !eDateEl || !sSel || !eSel) return;

        if (sDateEl.value && eDateEl.value && sDateEl.value > eDateEl.value) {
            if (changedStart) eDateEl.value = sDateEl.value;
            else sDateEl.value = eDateEl.value;
        }
        const timeCol = document.getElementById('pendingTimeColSelect')?.value || engine.timeCol;
        const meta = detectDateRangeMeta(pendingNewDataset.rows, timeCol);
        if (!meta.isDate) return;

        const { startIdx, endIdx } = findDateRangeIndices(meta.dates, sDateEl.value || meta.minDate, eDateEl.value || meta.maxDate);
        if (startIdx === -1 || endIdx === -1) {
            showToast('所选日期区间内无数据记录', 'warn');
            return;
        }
        sSel.value = String(startIdx);
        eSel.value = String(endIdx);
        applyPendingFiltersToEngine();
    }

    function syncPendingMonthInputs(changedStart) {
        if (!pendingNewDataset) return;
        const sMonthEl = document.getElementById('pendingStartMonthInput');
        const eMonthEl = document.getElementById('pendingEndMonthInput');
        const sSel = document.getElementById('pendingStartPeriodSelect');
        const eSel = document.getElementById('pendingEndPeriodSelect');
        if (!sMonthEl || !eMonthEl || !sSel || !eSel) return;

        if (sMonthEl.value && eMonthEl.value && sMonthEl.value > eMonthEl.value) {
            if (changedStart) eMonthEl.value = sMonthEl.value;
            else sMonthEl.value = eMonthEl.value;
        }
        const timeCol = document.getElementById('pendingTimeColSelect')?.value || engine.timeCol;
        const startVal = sMonthEl.value || '';
        const endVal = eMonthEl.value || '';
        let first = -1, last = -1;
        pendingNewDataset.rows.forEach((r, i) => {
            const m = normalizeMonthStr(r[timeCol]);
            if (!m) return;
            if (startVal && m < startVal) return;
            if (endVal && m > endVal) return;
            if (first === -1) first = i;
            last = i;
        });
        if (first === -1 || last === -1) {
            showToast('所选年月区间内无数据记录', 'warn');
            return;
        }
        sSel.value = String(first);
        eSel.value = String(last);
        applyPendingFiltersToEngine();
    }

    function syncPendingWeekInputs(changedStart) {
        if (!pendingNewDataset) return;
        const sEl = document.getElementById('pendingStartWeekInput');
        const eEl = document.getElementById('pendingEndWeekInput');
        const sSel = document.getElementById('pendingStartPeriodSelect');
        const eSel = document.getElementById('pendingEndPeriodSelect');
        if (!sEl || !eEl || !sSel || !eSel) return;

        if (sEl.value && eEl.value && sEl.value > eEl.value) {
            if (changedStart) eEl.value = sEl.value;
            else sEl.value = eEl.value;
        }
        const timeCol = document.getElementById('pendingTimeColSelect')?.value || engine.timeCol;
        const startVal = sEl.value || '';
        const endVal = eEl.value || '';
        let first = -1, last = -1;
        pendingNewDataset.rows.forEach((r, i) => {
            const w = normalizeWeekStr(r[timeCol]);
            if (!w) return;
            if (startVal && w < startVal) return;
            if (endVal && w > endVal) return;
            if (first === -1) first = i;
            last = i;
        });
        if (first === -1 || last === -1) {
            showToast('所选周区间内无数据记录', 'warn');
            return;
        }
        sSel.value = String(first);
        eSel.value = String(last);
        applyPendingFiltersToEngine();
    }

    function syncPendingYearInputs(changedStart) {
        if (!pendingNewDataset) return;
        const sEl = document.getElementById('pendingStartYearInput');
        const eEl = document.getElementById('pendingEndYearInput');
        const sSel = document.getElementById('pendingStartPeriodSelect');
        const eSel = document.getElementById('pendingEndPeriodSelect');
        if (!sEl || !eEl || !sSel || !eSel) return;

        if (sEl.value && eEl.value && Number(sEl.value) > Number(eEl.value)) {
            if (changedStart) eEl.value = sEl.value;
            else sEl.value = eEl.value;
        }
        const timeCol = document.getElementById('pendingTimeColSelect')?.value || engine.timeCol;
        const startVal = sEl.value || '';
        const endVal = eEl.value || '';
        let first = -1, last = -1;
        pendingNewDataset.rows.forEach((r, i) => {
            const y = normalizeYearStr(r[timeCol]);
            if (!y) return;
            if (startVal && y < startVal) return;
            if (endVal && y > endVal) return;
            if (first === -1) first = i;
            last = i;
        });
        if (first === -1 || last === -1) {
            showToast('所选年份区间内无数据记录', 'warn');
            return;
        }
        sSel.value = String(first);
        eSel.value = String(last);
        applyPendingFiltersToEngine();
    }

    function createMultiSelectDropdown({ containerId, options, initialValues = [], placeholder = '全部指标', emptyText = '未选择指标', onChange }) {
        const container = document.getElementById(containerId);
        if (!container) return null;

        let selected = [...initialValues];
        // 兼容字符串数组与 { value, label, title } 对象数组（后者可带相关性等信息）
        const currentOptions = options.map(o => (typeof o === 'string'
            ? { value: o, label: o, title: o }
            : { value: o.value, label: o.label !== undefined ? o.label : o.value, title: o.title || o.label || o.value }));
        const labelOf = (v) => (currentOptions.find(o => o.value === v)?.label) || v;

        container.innerHTML = `
            <button class="filter-multiselect-btn" type="button">
                <span class="btn-text">${placeholder}</span>
                <span class="btn-arrow">▼</span>
            </button>
            <div class="filter-dropdown-menu">
                <div class="filter-search-box">
                    <input type="text" class="filter-search-input" placeholder="输入关键字搜索指标...">
                </div>
                <div class="filter-action-row">
                    <button type="button" class="filter-action-btn btn-select-all">全选</button>
                    <button type="button" class="filter-action-btn btn-clear-all">清除</button>
                </div>
                <div class="filter-options-box"></div>
            </div>
        `;

        const btn = container.querySelector('.filter-multiselect-btn');
        const textSpan = container.querySelector('.btn-text');
        const menu = container.querySelector('.filter-dropdown-menu');
        const searchInput = container.querySelector('.filter-search-input');
        const selectAllBtn = container.querySelector('.btn-select-all');
        const clearAllBtn = container.querySelector('.btn-clear-all');
        const optionsBox = container.querySelector('.filter-options-box');

        function renderOptions(q = '') {
            optionsBox.innerHTML = '';
            const kw = q.trim().toLowerCase();
            const filtered = currentOptions.filter(opt =>
                !kw || opt.label.toLowerCase().includes(kw) || opt.value.toLowerCase().includes(kw));
            if (filtered.length === 0) {
                optionsBox.innerHTML = '<div style="padding:8px; color:#64748b; font-size:11px; text-align:center;">无匹配指标</div>';
                return;
            }
            filtered.forEach(opt => {
                const lbl = document.createElement('label');
                lbl.className = 'filter-opt-label';
                lbl.title = opt.title;
                const checked = selected.includes(opt.value) ? 'checked' : '';
                lbl.innerHTML = `<input type="checkbox" value="${opt.value}" ${checked}><span>${opt.label}</span>`;
                lbl.querySelector('input').addEventListener('change', e => {
                    if (e.target.checked) {
                        if (!selected.includes(opt.value)) selected.push(opt.value);
                    } else {
                        selected = selected.filter(v => v !== opt.value);
                    }
                    updateSummary();
                    if (onChange) onChange(selected);
                });
                optionsBox.appendChild(lbl);
            });
        }

        function updateSummary() {
            if (selected.length === currentOptions.length) {
                textSpan.textContent = `全部 (${selected.length}/${currentOptions.length})`;
            } else if (selected.length === 0) {
                textSpan.textContent = `${emptyText} (0)`;
            } else if (selected.length === 1) {
                textSpan.textContent = labelOf(selected[0]);
            } else {
                textSpan.textContent = `已选 ${selected.length}/${currentOptions.length} 个`;
            }
        }

        btn.addEventListener('click', e => {
            e.stopPropagation();
            const isOpen = menu.classList.contains('show');
            document.querySelectorAll('.filter-dropdown-menu.show').forEach(m => m.classList.remove('show'));
            document.querySelectorAll('.bento-card.dropdown-open-card').forEach(c => c.classList.remove('dropdown-open-card'));
            if (!isOpen) {
                menu.classList.add('show');
                container.closest('.bento-card')?.classList.add('dropdown-open-card');
                searchInput.focus();
            }
        });

        menu.addEventListener('click', e => e.stopPropagation());
        searchInput.addEventListener('input', e => renderOptions(e.target.value));

        selectAllBtn.addEventListener('click', () => {
            selected = currentOptions.map(o => o.value);
            renderOptions(searchInput.value);
            updateSummary();
            if (onChange) onChange(selected);
        });

        clearAllBtn.addEventListener('click', () => {
            selected = [];
            renderOptions(searchInput.value);
            updateSummary();
            if (onChange) onChange(selected);
        });

        if (!window._msOutsideBound) {
            window._msOutsideBound = true;
            document.addEventListener('click', () => {
                document.querySelectorAll('.filter-dropdown-menu.show').forEach(m => m.classList.remove('show'));
                document.querySelectorAll('.bento-card.dropdown-open-card').forEach(c => c.classList.remove('dropdown-open-card'));
            });
        }

        renderOptions();
        updateSummary();
        return {
            getSelected: () => [...selected]
        };
    }

    function populatePendingImportControls(suggestedName) {
        if (!pendingNewDataset) return;
        const nameInput = document.getElementById('pendingDsNameInput');
        if (nameInput) nameInput.value = suggestedName || pendingNewDataset.suggestedName || '';

        const sheetWrap = document.getElementById('pendingSheetWrap');
        const sheetSel = document.getElementById('pendingSheetSelect');
        if (sheetWrap && sheetSel) {
            if (pendingNewDataset.sheetNames && pendingNewDataset.sheetNames.length > 1) {
                sheetWrap.style.display = 'flex';
                sheetSel.innerHTML = pendingNewDataset.sheetNames.map(s =>
                    `<option value="${s}" ${s === pendingNewDataset.activeSheet ? 'selected' : ''}>${s}</option>`
                ).join('');
            } else {
                sheetWrap.style.display = 'none';
            }
        }

        const timeColSel = document.getElementById('pendingTimeColSelect');
        if (timeColSel) {
            timeColSel.innerHTML = pendingNewDataset.headers.map(h =>
                `<option value="${h}" ${h === engine.timeCol ? 'selected' : ''}>${h}</option>`
            ).join('');
        }

        const grainSel = document.getElementById('pendingTimeGrainSelect');
        if (grainSel) {
            // 当前仅支持日 / 周 / 月；识别为年或季时回退为月
            const supportedGrains = ['day', 'week', 'month'];
            let g = engine.timeGrain || 'month';
            if (!supportedGrains.includes(g)) g = 'month';
            engine.timeGrain = g;
            grainSel.value = g;
            // 粒度已在导入确认弹窗中确定，进入数据概览后锁定不可更改
            grainSel.disabled = true;
        }

        const startSel = document.getElementById('pendingStartPeriodSelect');
        const endSel = document.getElementById('pendingEndPeriodSelect');
        const fullRows = pendingNewDataset.rows || [];
        if (startSel && endSel && fullRows.length > 0) {
            const opts = selIdx => fullRows.map((r, i) => {
                const v = engine.timeCol ? r[engine.timeCol] : null;
                const lbl = (v !== undefined && v !== null && String(v).trim() !== '') ? v : `第${i + 1}期`;
                return `<option value="${i}" ${i === selIdx ? 'selected' : ''}>${lbl}</option>`;
            }).join('');
            startSel.innerHTML = opts(0);
            endSel.innerHTML = opts(fullRows.length - 1);

            const meta = detectDateRangeMeta(fullRows, engine.timeCol);
            const startDateEl = document.getElementById('pendingStartDateInput');
            const endDateEl = document.getElementById('pendingEndDateInput');
            const grain = engine.timeGrain;

            // 先隐藏所有时间输入控件
            ['pendingStartDateInput', 'pendingEndDateInput', 'pendingStartMonthInput', 'pendingEndMonthInput',
                'pendingStartWeekInput', 'pendingEndWeekInput', 'pendingStartYearInput', 'pendingEndYearInput']
                .forEach(id => {
                    const el = document.getElementById(id);
                    if (el) el.style.display = 'none';
                });

            if (grain === 'day' && meta.isDate && startDateEl && endDateEl) {
                // 按日：保留日历筛选
                startDateEl.style.display = '';
                endDateEl.style.display = '';
                startDateEl.min = meta.minDate;
                startDateEl.max = meta.maxDate;
                endDateEl.min = meta.minDate;
                endDateEl.max = meta.maxDate;
                startDateEl.value = meta.minDate;
                endDateEl.value = meta.maxDate;
                startSel.style.display = 'none';
                endSel.style.display = 'none';
            } else {
                // 按月 / 按周等：用逐期下拉，只列出数据源里实际存在的时间点，格式与数据/模板保持一致
                startSel.style.display = '';
                endSel.style.display = '';
            }
        }

        const colNames = engine.columns.map(c => c.name);
        pendingMetricsCtrl = createMultiSelectDropdown({
            containerId: 'pendingMetricsDropdown',
            options: colNames,
            initialValues: colNames,
            placeholder: '全部指标',
            onChange: () => applyPendingFiltersToEngine()
        });
    }

    function openPendingImportExplore() {
        if (!pendingNewDataset) return;
        dsExploreNeedsSelection = false;
        const bar = document.getElementById('pendingImportBar');
        if (bar) bar.style.display = 'block';
        populatePendingImportControls(pendingNewDataset.suggestedName);
        applyPendingFiltersToEngine();
        switchView('ds-explore');
        showToast('数据已载入概览，请自由筛选时间周期与指标后点击「确认保存为数据集」', 'info');
    }

    function applyPendingFiltersToEngine() {
        if (!pendingNewDataset) return;
        const startIdx = Number(document.getElementById('pendingStartPeriodSelect')?.value || 0);
        const endIdx = Number(document.getElementById('pendingEndPeriodSelect')?.value || (pendingNewDataset.rows.length - 1));
        const selectedCols = pendingMetricsCtrl ? pendingMetricsCtrl.getSelected() : engine.columns.map(c => c.name);

        if (endIdx < startIdx || selectedCols.length === 0) return;

        const timeCol = document.getElementById('pendingTimeColSelect')?.value || pendingNewDataset.explicitTimeCol || engine.timeCol;
        const timeGrain = document.getElementById('pendingTimeGrainSelect')?.value || pendingNewDataset.explicitTimeGrain || engine.timeGrain;
        const filteredHeaders = [timeCol, ...selectedCols];
        const filteredRows = pendingNewDataset.rows.slice(startIdx, endIdx + 1).map(r => {
            const obj = { [timeCol]: r[timeCol] };
            selectedCols.forEach(c => { obj[c] = r[c]; });
            return obj;
        });

        engine.loadDataset(filteredHeaders, filteredRows, timeCol, timeGrain);
        selectedDistCol = '';
        trendSelectedMetrics = new Set();
        trendStartIdx = 0;
        trendEndIdx = -1;
        renderDataPreview(filteredHeaders, filteredRows);
        renderDsExploreFlat();
    }

    function confirmPendingImportDataset() {
        if (!pendingNewDataset) return;
        const name = document.getElementById('pendingDsNameInput')?.value.trim();
        if (!name) return showToast('请输入数据集名称', 'warn');
        if (datasets.some(d => (d.name || '').trim() === name)) return showToast(`已存在同名数据集「${name}」，请换一个名称`, 'warn');

        const startIdx = Number(document.getElementById('pendingStartPeriodSelect')?.value || 0);
        const endIdx = Number(document.getElementById('pendingEndPeriodSelect')?.value || (pendingNewDataset.rows.length - 1));
        if (endIdx < startIdx) return showToast('结束周期不能早于开始周期', 'warn');

        const selectedCols = pendingMetricsCtrl ? pendingMetricsCtrl.getSelected() : engine.columns.map(c => c.name);
        if (selectedCols.length < 2) return showToast('请至少选择 2 个指标用于分析', 'warn');

        applyPendingFiltersToEngine();
        const savedHeaders = engine.allHeaders.slice();
        const savedRows = engine.rawData.slice();
        const sourceLabel = pendingNewDataset.sourceLabel;
        pendingNewDataset = null;
        dsExploreNeedsSelection = false;

        const bar = document.getElementById('pendingImportBar');
        if (bar) bar.style.display = 'none';

        createDataset(savedHeaders, savedRows, name);
        persistDatasets();
        renderDatasetList();
        finishImportCommon(savedHeaders, savedRows, sourceLabel);
        switchView('ds-list');
        showToast(`已确认保存「${name}」（${savedRows.length} 期 · ${selectedCols.length} 个指标）并同步至数据集列表`, 'success');
    }

    function cancelPendingImportDataset() {
        pendingNewDataset = null;
        const bar = document.getElementById('pendingImportBar');
        if (bar) bar.style.display = 'none';
        if (activeDatasetId && datasets.some(d => d.id === activeDatasetId)) {
            activateDataset(activeDatasetId);
        } else {
            resetEmptyDatasetView();
        }
        switchView('ds-list');
        showToast('已取消本次导入', 'info');
    }

    function finishImportCommon(headers, rows) {
        renderDataPreview(headers, rows);
    }

    function renderDataPreview(headers, rows) {
        const table = document.getElementById('previewDataTable');
        const badge = document.getElementById('dataSummaryBadge');
        if (!table || !rows || rows.length === 0) return;
        if (badge) badge.textContent = `共 ${rows.length} 行 × ${headers.length} 列`;
        const previewRows = rows.slice(0, 25);
        let html = `<thead><tr>${headers.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>`;
        previewRows.forEach(r => {
            html += `<tr>${headers.map(h => {
                const v = r[h];
                const disp = (typeof v === 'number' && isFinite(v)) ? fmtCol(v, h) : (v !== undefined ? v : '');
                return `<td>${disp}</td>`;
            }).join('')}</tr>`;
        });
        html += '</tbody>';
        table.innerHTML = html;
    }

    function createDataset(headers, rows, name, initialTreeSchemes = null) {
        // 导入数据后不再自动生成默认体系方案：由用户在「指标体系设计」中点击新建，
        // 确认方案名称、北极星指标与搭建方式后再创建，避免出现无配置意义的占位方案。
        const initSchemes = Array.isArray(initialTreeSchemes) ? initialTreeSchemes : [];

        const newDs = {
            id: 'ds_' + Date.now(),
            name: name || '未命名数据集',
            headers,
            rows,
            timeCol: engine.timeCol,
            timeGrain: engine.timeGrain,
            northStarCol: engine.northStarCol,
            columnMeta: {},
            nodes: JSON.parse(JSON.stringify(engine.nodes)),
            treeSchemes: initSchemes,
            activeTreeSchemeId: initSchemes.length > 0 ? initSchemes[0].id : null,
            schemes: [],
            updatedAt: new Date().toLocaleString('zh-CN', { hour12: false })
        };
        datasets.unshift(newDs);
        activeDatasetId = newDs.id;
        treeSchemes = newDs.treeSchemes;
        activeTreeSchemeId = newDs.activeTreeSchemeId;
        setTreeDirty(false);
    }

    // 一键载入杜邦分析案例：生成数据 + 自动搭建 ROE 公式因果树
    function getAllZhiceCases() {
        const list = [];
        if (window.DUPONT_CASE) {
            list.push(Object.assign({}, window.DUPONT_CASE, { id: 'dupont', category: '财务管理', title: '杜邦分析', tag: '纯公式', desc: 'ROE 杜邦三层拆解，层层归因驱动净资产收益率' }));
        }
        if (window.ROUTE_COMP_CASE) list.push(Object.assign({}, window.ROUTE_COMP_CASE, { category: '航运与物流' }));
        if (window.ROUTE_FIT_CASE) list.push(Object.assign({}, window.ROUTE_FIT_CASE, { category: '航运与物流' }));
        if (Array.isArray(window.EXTRA_ZHICE_CASES)) {
            window.EXTRA_ZHICE_CASES.forEach(c => list.push(c));
        }
        return list;
    }

    // 一键载入案例：生成数据 + 自动搭建指标树（公式/拟合）
    function buildCaseDataset(caseDef) {
        const caseRows = caseDef.rowsAreArrays
            ? caseDef.rows.map(r => { const o = {}; caseDef.headers.forEach((h, i) => { o[h] = r[i]; }); return o; })
            : caseDef.rows;
        currentAutoScenarios = Array.isArray(caseDef.autoScenarios) ? caseDef.autoScenarios : null;
        engine.loadDataset(caseDef.headers, caseRows, caseDef.timeCol, caseDef.timeGrain);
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
        engine.columns.forEach(c => {
            if (!engine.nodes[c.name]) engine.nodes[c.name] = { type: 'leaf' };
        });

        currentTreeMode = caseDef.tree.mode || 'formula';
        const doneVis = getVisibleTreeSteps();
        const doneIdx = doneVis.length - 1; // 已完成全部可见步骤（索引）

        const now = new Date().toLocaleString('zh-CN', { hour12: false });
        const ts = {
            id: 'ts_' + Date.now(),
            name: caseDef.tree.name,
            mode: caseDef.tree.mode || 'formula',
            northStarCol: caseDef.tree.northStarCol,
            nodes: JSON.parse(JSON.stringify(engine.nodes)),
            progressIdx: doneVis[doneIdx] || doneIdx,
            updatedAt: now
        };
        let initialReports = Array.isArray(caseDef.savedReports) ? JSON.parse(JSON.stringify(caseDef.savedReports)) : [];
        if (initialReports.length === 0 && engine.northStarCol) {
            try {
                const baseRes = engine.evaluateTree({});
                const baseNS = baseRes.northStarValue;
                const leaves = engine.getLeafColumns();
                const baseVals = engine.getBaseValues();
                const impacts = leaves.map(leaf => {
                    const v0 = baseVals[leaf];
                    const dv = Math.abs(v0) > 1e-6 ? v0 * 0.1 : 1;
                    const ns1 = engine.evaluateTree({ [leaf]: v0 + dv }).northStarValue;
                    return { name: leaf, delta: ns1 - baseNS };
                }).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));

                // 1) 完整版「参数联动测算」报告（与点击保存测算报告完全一致）
                const simScenarios = impacts.slice(0, 3).map((imp, idx) => {
                    const col = imp.name;
                    const v0 = baseVals[col] || 0;
                    const ratio = engine.isNegativeMetric && engine.isNegativeMetric(col) ? 0.95 : 1.05;
                    const v1 = Number((v0 * ratio).toFixed(Math.abs(v0) < 10 ? 4 : 2));
                    const ov = { [col]: v1 };
                    return {
                        name: `情景 ${idx + 1}`,
                        overrides: ov,
                        result: engine.evaluateTree(ov)
                    };
                });
                const simMd = aiAgent.generateExecutiveReport(engine, {}, simScenarios);

                // 2) 完整版「目标达标反推（+5%）」报告
                const targetNS = baseNS * 1.05;
                const goalObj = {
                    targetVal: targetNS,
                    baseNS,
                    gap: targetNS - baseNS,
                    gapPct: Math.abs(baseNS) > 1e-6 ? ((targetNS - baseNS) / Math.abs(baseNS)) * 100 : null,
                    results: engine.solveAllGoalSeekToTarget(targetNS)
                };
                const combined = engine.solveCombinedGoalSeek(targetNS, 5);
                const goalMd = buildGoalSeekReportMarkdown(goalObj, combined);

                initialReports = [
                    { id: nextReportId('rp_sim'), name: `参数联动测算 · ${caseDef.tree.name} · ${simScenarios.length}个情景`, createdAt: now, type: 'sim', treeSchemeId: ts.id, treeSchemeName: ts.name, markdown: simMd },
                    { id: nextReportId('rp_goal'), name: `目标达标反推 · ${engine.northStarCol} +5.0%`, createdAt: now, type: 'goal', treeSchemeId: ts.id, treeSchemeName: ts.name, markdown: goalMd }
                ];

                // 3) 若至少 2 期，补充完整版「周期变动对比」报告
                const periods = getPeriodLabels();
                if (periods.length >= 2) {
                    const n = periods.length;
                    const base = evaluatePeriodRange(n - 2, n - 2, periods);
                    const comp = evaluatePeriodRange(n - 1, n - 1, periods);
                    const baseOv = {}, compOv = {};
                    leaves.forEach(l => {
                        baseOv[l] = typeof base.res.values[l] === 'number' ? base.res.values[l] : 0;
                        compOv[l] = typeof comp.res.values[l] === 'number' ? comp.res.values[l] : 0;
                    });
                    const attr = engine.computeAttributionBetween(baseOv, compOv);
                    attr.factors.sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
                    const delta = comp.res.northStarValue - base.res.northStarValue;
                    const pObj = {
                        baseLabel: base.rangeLabel,
                        compLabel: comp.rangeLabel,
                        baseNS: base.res.northStarValue,
                        compNS: comp.res.northStarValue,
                        delta,
                        pct: Math.abs(base.res.northStarValue) > 1e-6 ? (delta / Math.abs(base.res.northStarValue)) * 100 : null,
                        reachable: engine.getReachableCols(engine.northStarCol),
                        baseValues: base.res.values,
                        compValues: comp.res.values,
                        baseLeafValues: baseOv,
                        compLeafValues: compOv,
                        attrFactors: attr.factors,
                        baseRows: base.rowsCount,
                        compRows: comp.rowsCount
                    };
                    initialReports.unshift({
                        id: nextReportId('rp_period'),
                        name: `周期变动对比 ${pObj.baseLabel} → ${pObj.compLabel}`,
                        createdAt: now,
                        type: 'period',
                        treeSchemeId: ts.id,
                        treeSchemeName: ts.name,
                        markdown: buildPeriodCompareReportMarkdown(pObj)
                    });
                }
            } catch (e) { /* ignore report gen error */ }
        }

        return {
            id: 'ds_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
            name: caseDef.name,
            category: caseDef.category || '',
            headers: caseDef.headers,
            rows: caseRows,
            timeCol: caseDef.timeCol,
            timeGrain: caseDef.timeGrain,
            northStarCol: caseDef.tree.northStarCol,
            columnMeta: JSON.parse(JSON.stringify(caseDef.columnMeta || {})),
            nodes: JSON.parse(JSON.stringify(engine.nodes)),
            treeSchemes: [ts],
            activeTreeSchemeId: ts.id,
            schemes: [],
            savedReports: initialReports,
            isBuiltin: true,
            autoScenarios: Array.isArray(caseDef.autoScenarios) ? caseDef.autoScenarios : [],
            updatedAt: now
        };
    }

    function loadCase(caseId) {
        const caseDef = getAllZhiceCases().find(c => c.id === caseId);
        if (!caseDef) return showToast('未找到案例配置', 'error');

        const existing = datasets.find(d => d.name === caseDef.name);
        if (existing) {
            activateDataset(existing.id);
            activeTreeStep = 4;
            showToast(`已存在「${caseDef.name}」，已切换并载入`, 'success');
            switchView('tree-design');
            return;
        }

        try {
            const newDs = buildCaseDataset(caseDef);
            datasets.unshift(newDs);
            activeDatasetId = newDs.id;
            treeSchemes = newDs.treeSchemes;
            activeTreeSchemeId = newDs.activeTreeSchemeId;
            currentTreeMode = newDs.treeSchemes[0].mode;
            {
                const nsVis = getVisibleTreeSteps();
                const nsIdx = nsVis.indexOf(newDs.treeSchemes[0].progressIdx);
                maxTreeProgressIdx = nsIdx >= 0 ? nsIdx : nsVis.length - 1;
            }
            setTreeDirty(false);
            calcTreeSchemeId = null;
            leafOverrides = {};
            schemes = [];
            savedReports = Array.isArray(newDs.savedReports) ? newDs.savedReports : [];
            persistDatasets();
            renderDatasetList();
            showToast(`已载入案例「${caseDef.name}」，指标体系已自动搭建`, 'success');
            activeTreeStep = 4;
            switchView('tree-design');
        } catch (err) {
            showToast(`载入案例失败：${err.message}`, 'error');
        }
    }

    function loadAllCases(silent = false) {
        const cases = getAllZhiceCases();
        let loaded = 0, existed = 0;
        const fresh = [];
        cases.forEach(caseDef => {
            if (datasets.find(d => d.name === caseDef.name)) { existed++; return; }
            try {
                const newDs = buildCaseDataset(caseDef);
                datasets.unshift(newDs);
                fresh.push(newDs);
                loaded++;
            } catch (err) {
                if (!silent) showToast(`载入「${caseDef.name}」失败：${err.message}`, 'error');
            }
        });
        if (loaded === 0 && existed === 0) return;
        persistDatasets();
        renderDatasetList();
        const preferredCase = cases.find(c => c.id === 'retailRoi') || cases[0];
        const firstDs = (preferredCase && datasets.find(d => d.name === preferredCase.name)) || fresh[0] || datasets.find(d => d.name === cases[0].name);
        if (firstDs) activateDataset(firstDs.id);
        if (!silent) showToast(`已加载内置案例（新增 ${loaded} 个，已存在 ${existed} 个）`, 'success');
    }

    // 自动为杜邦案例生成三类经营测算报告（周期对比 / 参数联动 / 目标反推）
    // 生成单个经营测算报告（基于当前指标体系），成功返回 true
    function generatePeriodCompareReportNow() {
        if (!engine.northStarCol || !activeTreeSchemeId) return false;
        calcTreeSchemeId = activeTreeSchemeId;
        try {
            const periods = getPeriodLabels();
            const n = periods.length;
            if (n < 2) return false;
            const base = evaluatePeriodRange(n - 2, n - 2, periods);
            const comp = evaluatePeriodRange(n - 1, n - 1, periods);
            const leaves = engine.getLeafColumns();
            const baseOv = {}, compOv = {};
            leaves.forEach(l => {
                baseOv[l] = typeof base.res.values[l] === 'number' ? base.res.values[l] : 0;
                compOv[l] = typeof comp.res.values[l] === 'number' ? comp.res.values[l] : 0;
            });
            const attr = engine.computeAttributionBetween(baseOv, compOv);
            attr.factors.sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
            const delta = comp.res.northStarValue - base.res.northStarValue;
            lastPeriodCompareResult = {
                baseLabel: base.rangeLabel,
                compLabel: comp.rangeLabel,
                baseNS: base.res.northStarValue,
                compNS: comp.res.northStarValue,
                delta,
                pct: Math.abs(base.res.northStarValue) > 1e-6 ? (delta / Math.abs(base.res.northStarValue)) * 100 : null,
                reachable: engine.getReachableCols(engine.northStarCol),
                baseValues: base.res.values,
                compValues: comp.res.values,
                baseLeafValues: baseOv,
                compLeafValues: compOv,
                attrFactors: attr.factors,
                baseRows: base.rowsCount,
                compRows: comp.rowsCount
            };
            savePeriodCompareReport();
            recordAnalysisRun('period_compare', '周期变动对比报告', { delta: lastPeriodCompareResult.delta, pct: lastPeriodCompareResult.pct });
            return true;
        } catch (e) { console.error('[周期对比报告]', e); return false; }
    }

    function generateScenarioReportNow() {
        if (!engine.northStarCol || !activeTreeSchemeId) return false;
        calcTreeSchemeId = activeTreeSchemeId;
        try {
            const baseVals = engine.getBaseValues();
            const leafCols = engine.getLeafColumns ? engine.getLeafColumns() : [];
            const fallbackScenarios = leafCols.slice(0, 3).map(col => ({
                col,
                ratio: engine.isNegativeMetric && engine.isNegativeMetric(col) ? 0.95 : 1.05
            }));
            let scenarios = (Array.isArray(currentAutoScenarios) && currentAutoScenarios.length)
                ? currentAutoScenarios.filter(sc => baseVals[sc.col] !== undefined && baseVals[sc.col] !== null)
                : [];
            if (scenarios.length === 0) scenarios = fallbackScenarios;
            scenarios.forEach(sc => {
                if (baseVals[sc.col] === undefined || baseVals[sc.col] === null) return;
                const val = baseVals[sc.col] * sc.ratio;
                leafOverrides = { [sc.col]: Number(val.toFixed(Math.abs(val) < 10 ? 4 : 2)) };
                saveScheme();
            });
            leafOverrides = {};
            saveCompareReport();
            recordAnalysisRun('scenario', '参数联动测算报告', { scenarios: scenarios.length });
            return true;
        } catch (e) { console.error('[参数联动报告]', e); return false; }
    }

    function generateGoalSeekReportNow() {
        if (!engine.northStarCol || !activeTreeSchemeId) return false;
        calcTreeSchemeId = activeTreeSchemeId;
        try {
            const baseNS = engine.evaluateTree({}).northStarValue;
            const targetVal = baseNS * 1.05;
            lastGoalSeekResult = {
                targetVal,
                baseNS,
                gap: targetVal - baseNS,
                gapPct: Math.abs(baseNS) > 1e-6 ? ((targetVal - baseNS) / Math.abs(baseNS)) * 100 : null,
                results: engine.solveAllGoalSeekToTarget(targetVal)
            };
            lastCombinedGoalResult = engine.solveCombinedGoalSeek(targetVal);
            saveGoalSeekReport();
            recordAnalysisRun('goal_seek', '目标达标反推报告', { targetVal, baseNS });
            return true;
        } catch (e) { console.error('[目标反推报告]', e); return false; }
    }

    function autoGenerateDupontReports() {
        generatePeriodCompareReportNow();
        generateScenarioReportNow();
        generateGoalSeekReportNow();
        renderSavedReportList();
    }

    function updateImportFilterCounts() {
        const startIdx = Number(document.getElementById('importStartPeriodSelect')?.value || 0);
        const endIdx = Number(document.getElementById('importEndPeriodSelect')?.value || 0);
        const periodHint = document.getElementById('importPeriodCountHint');
        if (periodHint) periodHint.textContent = `${Math.max(0, endIdx - startIdx + 1)} 期`;

        const checkedCnt = document.querySelectorAll('#importMetricsChecklist input[type="checkbox"]:checked').length;
        const metricHint = document.getElementById('importMetricCountHint');
        if (metricHint) metricHint.textContent = `${checkedCnt} 个`;
    }

    function openDatasetNameModal(suggestedName) {
        const overlay = document.getElementById('datasetNameModal');
        const input = document.getElementById('datasetNameInput');
        if (!overlay || !input) return;
        input.value = suggestedName || '';

        const startSel = document.getElementById('importStartPeriodSelect');
        const endSel = document.getElementById('importEndPeriodSelect');
        if (startSel && endSel && engine.rawData.length > 0) {
            const opts = (selIdx) => engine.rawData.map((r, i) => {
                const lbl = engine.timeCol && r[engine.timeCol] !== undefined ? r[engine.timeCol] : `第${i + 1}期`;
                return `<option value="${i}" ${i === selIdx ? 'selected' : ''}>${lbl}</option>`;
            }).join('');
            startSel.innerHTML = opts(0);
            endSel.innerHTML = opts(engine.rawData.length - 1);
        }

        const list = document.getElementById('importMetricsChecklist');
        if (list) {
            list.innerHTML = engine.columns.map(c =>
                `<label class="import-metric-opt" title="${c.name}"><input type="checkbox" value="${c.name}" checked><span>${c.name}</span></label>`
            ).join('');
            list.querySelectorAll('input[type="checkbox"]').forEach(cb => {
                cb.addEventListener('change', updateImportFilterCounts);
            });
        }
        updateImportFilterCounts();

        overlay.classList.add('active');
        setTimeout(() => { input.focus(); input.select(); }, 50);
    }

    function confirmDatasetName() {
        const overlay = document.getElementById('datasetNameModal');
        const input = document.getElementById('datasetNameInput');
        if (!overlay || !input || !pendingNewDataset) return;
        const name = input.value.trim();
        if (!name) return showToast('请输入数据集名称', 'warn');
        if (datasets.some(d => (d.name || '').trim() === name)) return showToast(`已存在同名数据集「${name}」，请换一个名称`, 'warn');

        const startIdx = Number(document.getElementById('importStartPeriodSelect')?.value || 0);
        const endIdx = Number(document.getElementById('importEndPeriodSelect')?.value || (engine.rawData.length - 1));
        if (endIdx < startIdx) return showToast('结束周期不能早于开始周期', 'warn');

        const selectedCols = Array.from(document.querySelectorAll('#importMetricsChecklist input[type="checkbox"]:checked'))
            .map(cb => cb.value);
        if (selectedCols.length < 2) return showToast('请至少选择 2 个指标用于分析', 'warn');

        const timeCol = engine.timeCol;
        const timeGrain = engine.timeGrain;
        const filteredHeaders = [timeCol, ...selectedCols];
        const filteredRows = engine.rawData.slice(startIdx, endIdx + 1).map(r => {
            const obj = { [timeCol]: r[timeCol] };
            selectedCols.forEach(c => { obj[c] = r[c]; });
            return obj;
        });

        const p = pendingNewDataset;
        pendingNewDataset = null;
        overlay.classList.remove('active');

        engine.loadDataset(filteredHeaders, filteredRows, timeCol, timeGrain);
        createDataset(filteredHeaders, filteredRows, name);
        persistDatasets();
        renderDatasetList();
        finishImportCommon(filteredHeaders, filteredRows, p.sourceLabel);
        showToast(`已同步保存「${name}」（${filteredRows.length} 期 · ${selectedCols.length} 个指标）`, 'success');
    }

    function cancelDatasetName() {
        const overlay = document.getElementById('datasetNameModal');
        const input = document.getElementById('datasetNameInput');
        if (overlay) overlay.classList.remove('active');
        if (input) input.value = '';
        pendingNewDataset = null;
        resetEmptyDatasetView();
        showImportStatus('已取消本次导入。', false);
    }

    function openDatasetRenameModal(dsId) {
        const ds = datasets.find(d => d.id === dsId);
        if (!ds) return;
        renameTargetDsId = dsId;
        const input = document.getElementById('datasetRenameInput');
        const err = document.getElementById('datasetRenameError');
        if (input) {
            input.value = ds.name || '';
            if (err) err.style.display = 'none';
            setTimeout(() => { input.focus(); input.select(); }, 50);
        }
        toggleModal('datasetRenameModal', true);
    }

    function cancelDatasetRename() {
        toggleModal('datasetRenameModal', false);
        renameTargetDsId = null;
        const err = document.getElementById('datasetRenameError');
        if (err) err.style.display = 'none';
    }

    function confirmDatasetRename() {
        const ds = datasets.find(d => d.id === renameTargetDsId);
        if (!ds) {
            cancelDatasetRename();
            return;
        }
        const input = document.getElementById('datasetRenameInput');
        const err = document.getElementById('datasetRenameError');
        const newName = (input?.value || '').trim();

        if (!newName) {
            if (err) { err.textContent = '数据集名称不能为空'; err.style.display = 'block'; }
            return;
        }
        const duplicated = datasets.some(d => d.id !== renameTargetDsId && (d.name || '').trim() === newName);
        if (duplicated) {
            if (err) { err.textContent = `已存在同名数据集「${newName}」，请换一个名称`; err.style.display = 'block'; }
            return;
        }

        ds.name = newName;
        persistDatasets();
        renderDatasetList();
        if (currentView === 'ds-explore' && activeDatasetId === ds.id) renderDatasetInfoHeader();
        cancelDatasetRename();
        showToast(`已重命名为「${newName}」`, 'success');
    }

    function initDatasetRenameModal() {
        document.getElementById('datasetRenameConfirmBtn')?.addEventListener('click', confirmDatasetRename);
        document.getElementById('datasetRenameCancelBtn')?.addEventListener('click', cancelDatasetRename);
        document.getElementById('datasetRenameCloseBtn')?.addEventListener('click', cancelDatasetRename);
        document.getElementById('datasetRenameInput')?.addEventListener('keydown', e => {
            if (e.key === 'Enter') confirmDatasetRename();
            else if (e.key === 'Escape') cancelDatasetRename();
        });
        const overlay = document.getElementById('datasetRenameModal');
        if (overlay) {
            overlay.addEventListener('click', e => {
                if (e.target === overlay) cancelDatasetRename();
            });
        }
    }

    function initDatasetNameModal() {
        const overlay = document.getElementById('datasetNameModal');
        if (!overlay) return;
        document.getElementById('datasetNameConfirmBtn')?.addEventListener('click', confirmDatasetName);
        document.getElementById('datasetNameCancelBtn')?.addEventListener('click', cancelDatasetName);
        document.getElementById('datasetNameCloseBtn')?.addEventListener('click', cancelDatasetName);
        document.getElementById('importStartPeriodSelect')?.addEventListener('change', () => {
            const s = document.getElementById('importStartPeriodSelect');
            const e = document.getElementById('importEndPeriodSelect');
            if (Number(s.value) > Number(e.value)) s.value = e.value;
            updateImportFilterCounts();
        });
        document.getElementById('importEndPeriodSelect')?.addEventListener('change', () => {
            const s = document.getElementById('importStartPeriodSelect');
            const e = document.getElementById('importEndPeriodSelect');
            if (Number(e.value) < Number(s.value)) e.value = s.value;
            updateImportFilterCounts();
        });
        document.getElementById('importSelectAllBtn')?.addEventListener('click', () => {
            document.querySelectorAll('#importMetricsChecklist input[type="checkbox"]').forEach(cb => { cb.checked = true; });
            updateImportFilterCounts();
        });
        document.getElementById('importInvertSelBtn')?.addEventListener('click', () => {
            document.querySelectorAll('#importMetricsChecklist input[type="checkbox"]').forEach(cb => { cb.checked = !cb.checked; });
            updateImportFilterCounts();
        });
        document.getElementById('datasetNameInput')?.addEventListener('keydown', e => {
            if (e.key === 'Enter') confirmDatasetName();
            else if (e.key === 'Escape') cancelDatasetName();
        });
        overlay.addEventListener('click', e => {
            if (e.target === overlay) cancelDatasetName();
        });
    }

    // 数据概况与分布
    /**
     * 数据概览顶部：标注当前数据集的基本信息（名称、状态、时间维度、跨度、期数、指标数、来源等）。
     */
    function renderDatasetInfoHeader() {
        const bar = document.getElementById('datasetInfoBar');
        if (!bar) return;
        const hasData = engine.rawData && engine.rawData.length > 0 && engine.columns.length > 0;
        if (!hasData) {
            bar.style.display = 'none';
            return;
        }
        bar.style.display = 'block';

        const isPending = !!pendingNewDataset;
        const ds = datasets.find(d => d.id === activeDatasetId);
        let name = '';
        if (isPending) {
            name = (document.getElementById('pendingDsNameInput')?.value || pendingNewDataset.suggestedName || '').trim();
        } else if (ds) {
            name = ds.name || '';
        }

        // 当前数据集：已保存数据集可直接下拉切换；导入预览阶段显示名称文本
        const selEl = document.getElementById('datasetInfoSelect');
        const nameEl = document.getElementById('datasetInfoName');
        if (selEl) {
            selEl.style.display = isPending ? 'none' : '';
            if (!isPending) {
                const sortedDs = [...datasets].sort((a, b) => timeValue(b.updatedAt) - timeValue(a.updatedAt));
                selEl.innerHTML = sortedDs.map(d =>
                    `<option value="${d.id}" ${d.id === activeDatasetId ? 'selected' : ''}>${d.name}</option>`
                ).join('');
                selEl.value = activeDatasetId || '';
            }
        }
        if (nameEl) {
            nameEl.style.display = isPending ? '' : 'none';
            if (isPending) nameEl.textContent = name || '未命名数据集';
        }

        const statusEl = document.getElementById('datasetInfoStatus');
        if (statusEl) {
            statusEl.textContent = isPending ? '导入预览 · 未保存' : '已保存';
            statusEl.className = `dataset-info-status ${isPending ? 'pending' : 'saved'}`;
        }
        const updatedEl = document.getElementById('datasetInfoUpdated');
        if (updatedEl) {
            updatedEl.textContent = isPending
                ? '确认保存后加入数据集列表'
                : `最后更新：${ds?.updatedAt || '-'}`;
        }

        const profile = engine.getDatasetProfile();
        const grainLabel = GRAIN_LABELS[profile.timeGrain] || profile.timeGrain || '-';

        // 概况 KPI（由原「数据概况与指标分布」区块上移融合）
        const kpiEl = document.getElementById('datasetInfoKpis');
        if (kpiEl) {
            kpiEl.innerHTML = `
                <div class="profile-kpi-card"><div class="profile-kpi-label">数据期数</div><div class="profile-kpi-val tabular-num">${profile.rowCount} 期</div></div>
                <div class="profile-kpi-card"><div class="profile-kpi-label">时间维度与粒度</div><div class="profile-kpi-val">${profile.timeCol || '-'}（${grainLabel}）</div></div>
                <div class="profile-kpi-card"><div class="profile-kpi-label">时间跨度</div><div class="profile-kpi-val tabular-num" style="font-size:13px;">${profile.startPeriod || '-'} ~ ${profile.endPeriod || '-'}</div></div>
                <div class="profile-kpi-card"><div class="profile-kpi-label">数值指标数</div><div class="profile-kpi-val tabular-num">${profile.metricCount} 个</div></div>
                <div class="profile-kpi-card"><div class="profile-kpi-label">缺失值总数</div><div class="profile-kpi-val tabular-num" style="color:${profile.missingTotal > 0 ? 'var(--alert-red)' : 'var(--green-dark)'};">${profile.missingTotal}</div></div>
            `;
        }

        // 补充信息（不重复 KPI）：仅导入预览阶段显示来源
        const extra = [];
        if (isPending) {
            const src = [pendingNewDataset.sourceLabel,
                pendingNewDataset.activeSheet ? `工作表 ${pendingNewDataset.activeSheet}` : '']
                .filter(Boolean).join(' · ');
            if (src) extra.push(['来源', src]);
        }
        const metaEl = document.getElementById('datasetInfoMeta');
        if (metaEl) {
            if (extra.length === 0) {
                metaEl.innerHTML = '';
                metaEl.style.display = 'none';
            } else {
                metaEl.style.display = 'flex';
                metaEl.innerHTML = extra.map(([k, v]) =>
                    `<span class="ds-info-chip"><b>${k}</b>${v}</span>`
                ).join('');
            }
        }
    }

    function renderDatasetProfile() {
        const table = document.getElementById('profileMetricTable');
        if (!table || engine.columns.length === 0) return;

        const profile = engine.getDatasetProfile();

        if (!selectedDistCol || !profile.metrics.some(m => m.name === selectedDistCol)) {
            selectedDistCol = profile.metrics[0]?.name || '';
        }

        let html = `<thead><tr>
            <th>指标名称</th><th>有效/缺失</th><th>最小值</th><th>均值</th><th>中位数</th><th>标准差</th><th>最大值</th><th>最新值</th>
        </tr></thead><tbody>`;
        profile.metrics.forEach(m => {
            const isSel = m.name === selectedDistCol;
            html += `<tr class="${isSel ? 'selected-row' : ''}" data-distcol="${m.name}">
                <td>${m.name}</td>
                <td>${m.count} / ${m.missingCount}</td>
                <td>${fmtCol(m.min, m.name)}</td>
                <td>${fmtCol(m.mean, m.name)}</td>
                <td>${fmtCol(m.median, m.name)}</td>
                <td>${fmtCol(m.std, m.name)}</td>
                <td>${fmtCol(m.max, m.name)}</td>
                <td><b>${fmtCol(m.latest, m.name)}</b></td>
            </tr>`;
        });
        html += '</tbody>';
        table.innerHTML = html;

        table.querySelectorAll('tbody tr').forEach(tr => {
            tr.addEventListener('click', () => {
                selectedDistCol = tr.getAttribute('data-distcol');
                table.querySelectorAll('tbody tr').forEach(r => r.classList.toggle('selected-row', r === tr));
                renderDistributionChart(selectedDistCol);
            });
        });
        renderDistributionChart(selectedDistCol);
    }

    function renderDistributionChart(colName) {
        const dom = document.getElementById('chartDistribution');
        const titleEl = document.getElementById('distChartTitle');
        if (!dom || typeof echarts === 'undefined' || !colName) return;

        const dist = engine.getColumnDistribution(colName);
        if (titleEl) titleEl.textContent = `${colName} · 数值分布直方图（按极差等宽分 ${dist.bins.length} 组）`;
        if (!chartInstances.dist) chartInstances.dist = initThemedChart(dom);
        chartInstances.dist.setOption({
            tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
            grid: { left: 46, right: 16, top: 30, bottom: 48 },
            xAxis: {
                type: 'category',
                data: dist.bins.map(b => b.label),
                axisLabel: { color: '#64748B', fontSize: 10.5, rotate: dist.bins.length > 5 ? 20 : 0 }
            },
            yAxis: {
                type: 'value',
                name: '频数（期）',
                nameTextStyle: { color: '#64748B', fontSize: 10.5 },
                minInterval: 1,
                splitLine: { lineStyle: { color: '#F1F5F9' } },
                axisLabel: { color: '#64748B', fontSize: 10.5 }
            },
            series: [{
                name: '频数',
                type: 'bar',
                barMaxWidth: 34,
                itemStyle: { color: '#1a3c5e', borderRadius: [4, 4, 0, 0] },
                label: {
                    show: true,
                    position: 'top',
                    color: '#1a3c5e',
                    fontWeight: 700,
                    fontSize: 11.5,
                    formatter: '{c} 期'
                },
                data: dist.bins.map(b => b.count)
            }]
        }, true);
    }

    // 趋势可视化对比（指数化切换 + X/Y轴滑动）
    function initTrendCompare() {
        const chips = document.getElementById('trendMetricChips');
        const scaleGroup = document.getElementById('trendScaleGroup');

        if (scaleGroup) {
            scaleGroup.querySelectorAll('[data-scale]').forEach(btn => {
                btn.addEventListener('click', () => {
                    trendScale = btn.getAttribute('data-scale');
                    scaleGroup.querySelectorAll('[data-scale]').forEach(b => b.classList.toggle('active', b === btn));
                    renderTrendChart();
                });
            });
        }

        if (chips) {
            chips.addEventListener('click', e => {
                const chip = e.target.closest('[data-metric]');
                if (!chip) return;
                const name = chip.getAttribute('data-metric');
                if (trendSelectedMetrics.has(name)) {
                    if (trendSelectedMetrics.size > 1) trendSelectedMetrics.delete(name);
                } else {
                    trendSelectedMetrics.add(name);
                    if (trendSelectedMetrics.size > 8) {
                        const first = trendSelectedMetrics.values().next().value;
                        trendSelectedMetrics.delete(first);
                    }
                }
                renderTrendCompare();
            });
        }
    }

    function getTrendRowLabel(i) {
        const row = engine.rawData[i] || {};
        if (engine.timeCol && row[engine.timeCol] !== undefined && row[engine.timeCol] !== '') {
            return String(row[engine.timeCol]);
        }
        return `第${i + 1}期`;
    }

    function renderTrendCompare() {
        const chips = document.getElementById('trendMetricChips');
        if (!chips || engine.columns.length === 0) return;

        if (trendSelectedMetrics.size === 0) {
            const defaults = [];
            if (engine.northStarCol && engine.columns.some(c => c.name === engine.northStarCol)) defaults.push(engine.northStarCol);
            engine.columns.forEach(c => {
                if (!defaults.includes(c.name) && defaults.length < 5) defaults.push(c.name);
            });
            defaults.forEach(d => trendSelectedMetrics.add(d));
        }

        chips.innerHTML = '';
        engine.columns.forEach(c => {
            const on = trendSelectedMetrics.has(c.name);
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = `trend-metric-chip ${on ? 'on' : ''}`;
            chip.setAttribute('data-metric', c.name);
            chip.textContent = c.name;
            chips.appendChild(chip);
        });

        renderTrendChart();
    }

    function renderTrendChart() {
        const dom = document.getElementById('chartTrend');
        if (!dom || typeof echarts === 'undefined' || engine.rawData.length === 0) return;
        if (!chartInstances.trend) chartInstances.trend = initThemedChart(dom);

        const n = engine.rawData.length;
        const start = Math.max(0, trendStartIdx);
        const end = trendEndIdx === -1 ? n - 1 : Math.min(n - 1, trendEndIdx);

        const xLabels = [];
        for (let i = start; i <= end; i++) xLabels.push(getTrendRowLabel(i));

        const selected = engine.columns.filter(c => trendSelectedMetrics.has(c.name));
        const series = selected.map(c => {
            const rawVals = [];
            for (let i = start; i <= end; i++) {
                const v = engine.rawData[i][c.name];
                rawVals.push(typeof v === 'number' && !isNaN(v) ? v : null);
            }
            let data = rawVals;
            const nums = rawVals.filter(v => typeof v === 'number');
            if (trendScale === 'index') {
                const base = rawVals.find(v => typeof v === 'number' && Math.abs(v) > 1e-6);
                data = rawVals.map(v => (typeof v === 'number' && base) ? Number(((v / Math.abs(base)) * 100).toFixed(2)) : null);
            } else if (trendScale === 'minmax' && nums.length > 0) {
                const min = Math.min(...nums);
                const max = Math.max(...nums);
                const range = max - min;
                data = rawVals.map(v => (typeof v === 'number') ? (Math.abs(range) < 1e-9 ? 50 : Number((((v - min) / range) * 100).toFixed(2))) : null);
            } else if (trendScale === 'zscore' && nums.length > 0) {
                const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
                const std = Math.sqrt(nums.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / Math.max(1, nums.length - 1));
                data = rawVals.map(v => (typeof v === 'number') ? (std < 1e-9 ? 0 : Number(((v - mean) / std).toFixed(3))) : null);
            }
            return {
                name: c.name,
                type: 'line',
                smooth: true,
                showSymbol: true,
                symbol: 'circle',
                symbolSize: xLabels.length > 60 ? 4 : 6,
                connectNulls: false,
                lineStyle: { width: 2.2 },
                data
            };
        });

        chartInstances.trend.setOption({
            color: ['#1a3c5e', '#10b981', '#f59e0b', '#6d28d9', '#dc2626', '#0891b2', '#db2777', '#65a30d'],
            tooltip: {
                trigger: 'axis',
                backgroundColor: 'rgba(15,23,42,0.92)',
                borderColor: 'transparent',
                textStyle: { color: '#fff', fontSize: 12 },
                confine: true
            },
            legend: {
                type: 'scroll',
                top: 0,
                left: 0,
                itemWidth: 14,
                itemHeight: 8,
                textStyle: { fontSize: 11, color: '#475569' }
            },
            grid: { left: 56, right: 48, top: 40, bottom: 62 },
            xAxis: {
                type: 'category',
                data: xLabels,
                boundaryGap: false,
                axisLabel: { color: '#64748B', fontSize: 11, hideOverlap: true },
                axisLine: { lineStyle: { color: '#E2E8F0' } },
                axisTick: { show: false }
            },
            yAxis: {
                type: 'value',
                name: trendScale === 'index' ? '指数 (首期=100)' : (trendScale === 'minmax' ? '归一化 (0~100)' : (trendScale === 'zscore' ? '标准化 (Z-score)' : '')),
                nameTextStyle: { color: '#64748B', fontSize: 11 },
                scale: true,
                splitLine: { lineStyle: { color: '#F1F5F9' } },
                axisLabel: { color: '#64748B', fontSize: 11 }
            },
            dataZoom: [
                { type: 'slider', xAxisIndex: 0, bottom: 10, height: 18, borderColor: '#dee2e6' },
                { type: 'inside', xAxisIndex: 0 },
                { type: 'slider', yAxisIndex: 0, right: 8, width: 16, borderColor: '#dee2e6' },
                { type: 'inside', yAxisIndex: 0 }
            ],
            series
        }, true);
    }

    function showAppDialog({ title = '确认操作', message = '', showInput = false, defaultValue = '' }) {
        return new Promise((resolve) => {
            const modal = document.getElementById('appDialogModal');
            const titleEl = document.getElementById('appDialogTitle');
            const msgEl = document.getElementById('appDialogMessage');
            const inputEl = document.getElementById('appDialogInput');
            const okBtn = document.getElementById('appDialogOkBtn');
            const cancelBtn = document.getElementById('appDialogCancelBtn');
            const closeBtn = document.getElementById('appDialogCloseBtn');
            if (!modal || !okBtn || !cancelBtn || modal.classList.contains('active')) {
                resolve(showInput ? null : false);
                return;
            }
            if (titleEl) titleEl.textContent = title;
            if (msgEl) msgEl.textContent = message;
            if (inputEl) {
                inputEl.style.display = showInput ? 'block' : 'none';
                inputEl.value = showInput ? (defaultValue || '') : '';
            }
            modal.classList.add('active');
            if (showInput && inputEl) setTimeout(() => { inputEl.focus(); inputEl.select(); }, 30);

            const cleanup = (result) => {
                modal.classList.remove('active');
                okBtn.removeEventListener('click', onOk);
                cancelBtn.removeEventListener('click', onCancel);
                closeBtn?.removeEventListener('click', onCancel);
                modal.removeEventListener('click', onBackdrop);
                inputEl?.removeEventListener('keydown', onKeydown);
                resolve(result);
            };
            const onOk = () => cleanup(showInput ? (inputEl ? inputEl.value : '') : true);
            const onCancel = () => cleanup(showInput ? null : false);
            const onBackdrop = (e) => { if (e.target === modal) onCancel(); };
            const onKeydown = (e) => {
                if (e.key === 'Enter') { e.preventDefault(); onOk(); }
                else if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
            };
            okBtn.addEventListener('click', onOk);
            cancelBtn.addEventListener('click', onCancel);
            closeBtn?.addEventListener('click', onCancel);
            modal.addEventListener('click', onBackdrop);
            inputEl?.addEventListener('keydown', onKeydown);
        });
    }
    function appConfirm(message, title = '确认操作') {
        return showAppDialog({ title, message, showInput: false });
    }
    function appPrompt(message, defaultValue = '', title = '请输入') {
        return showAppDialog({ title, message, showInput: true, defaultValue });
    }

    // 数据集持久化与切换
    function persistDatasets() {
        const state = { activeDatasetId, datasets, updatedAt: new Date().toISOString() };
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        } catch (e) {
            showToast('本地存储空间已满，建议删除旧数据集或导出备份 (.json)', 'warn');
        }
        // 云同步：后端可达时把完整工作区快照写入数据库（失败静默，不阻塞本地）
        if (cloudBackendReady) {
            fetch(CLOUD_BASE + '/api/state', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(state)
            }).catch(() => {});
        }
    }

    function syncActiveDatasetState() {
        const ds = datasets.find(d => d.id === activeDatasetId);
        if (!ds) return;
        const now = new Date().toLocaleString('zh-CN', { hour12: false });
        // 当前方案同步记录最新结构与更新时间（避免方案列表时间/校验结果滞后）
        const cur = treeSchemes.find(t => t.id === activeTreeSchemeId);
        if (cur) {
            cur.northStarCol = engine.northStarCol;
            cur.nodes = JSON.parse(JSON.stringify(engine.nodes));
            cur.updatedAt = now;
        }
        ds.timeCol = engine.timeCol;
        ds.timeGrain = engine.timeGrain;
        ds.northStarCol = engine.northStarCol;
        ds.nodes = JSON.parse(JSON.stringify(engine.nodes));
        ds.treeSchemes = JSON.parse(JSON.stringify(treeSchemes));
        ds.activeTreeSchemeId = activeTreeSchemeId;
        ds.savedReports = JSON.parse(JSON.stringify(savedReports));
        ds.updatedAt = now;
        persistDatasets();
        renderDatasetList();
    }

    function activateDataset(id) {
        const ds = datasets.find(d => d.id === id);
        if (!ds) return;
        activeDatasetId = id;
        engine.loadDataset(ds.headers, ds.rows, ds.timeCol, ds.timeGrain);
        // 兼容旧数据：把已有方案中配置过的单位/口径/业务方向迁移为数据集级设置
        if (!ds.columnMeta) {
            ds.columnMeta = {};
            (ds.treeSchemes || []).forEach(ts => {
                Object.keys(ts.nodes || {}).forEach(col => {
                    const n = ts.nodes[col] || {};
                    ds.columnMeta[col] = ds.columnMeta[col] || {};
                    ['polarity', 'aggType', 'note'].forEach(k => {
                        if (n[k] !== undefined && ds.columnMeta[col][k] === undefined) ds.columnMeta[col][k] = n[k];
                    });
                });
            });
        }
        engine.metricMeta = JSON.parse(JSON.stringify(ds.columnMeta || {}));

        // 不再自动补一个「默认指标体系方案」：没有方案时进入体系设计会显示空态，
        // 由用户点击「新建体系方案」并确认名称 / 北极星 / 搭建方式后再创建。
        treeSchemes = Array.isArray(ds.treeSchemes) ? ds.treeSchemes : [];
        activeTreeSchemeId = (ds.activeTreeSchemeId && treeSchemes.some(t => t.id === ds.activeTreeSchemeId))
            ? ds.activeTreeSchemeId
            : (treeSchemes.length > 0 ? treeSchemes[0].id : null);

        if (activeTreeSchemeId) {
            applyTreeSchemeToEngine(activeTreeSchemeId, false);
        } else {
            // 空态：保持指标树为全叶子占位，仅用于其他页面的兜底计算
            engine.nodes = {};
            engine.columns.forEach(c => { engine.nodes[c.name] = { type: 'leaf' }; });
            if (ds.northStarCol && engine.columns.some(c => c.name === ds.northStarCol)) {
                engine.northStarCol = ds.northStarCol;
            }
            currentTreeMode = 'hybrid';
            maxTreeProgressIdx = 0;
        }
        setTreeDirty(false);
        leafOverrides = {};
        calcTreeSchemeId = activeTreeSchemeId || (treeSchemes[0] ? treeSchemes[0].id : null); // 默认选中当前数据集的首套体系方案，避免进入经营测算出现空白态
        metaDraft = null;
        metaDraftDsId = null;
        schemes = (Array.isArray(ds.schemes) ? ds.schemes : []).map(s => ({ ...s, overrides: { ...(s.overrides || {}) } }));
        savedReports = Array.isArray(ds.savedReports) ? ds.savedReports : [];

        persistDatasets();
        renderDatasetList();
        renderSchemeList();

        const pendingBar = document.getElementById('pendingImportBar');
        if (pendingBar && !pendingNewDataset) pendingBar.style.display = 'none';

        selectedDistCol = '';
        trendSelectedMetrics = new Set();
        trendStartIdx = 0;
        trendEndIdx = -1;

        switchView(currentView);
    }

    function resetEmptyDatasetView() {
        engine.rawData = [];
        engine.allHeaders = [];
        engine.columns = [];
        engine.northStarCol = '';
        engine.nodes = {};
        treeSchemes = [];
        activeTreeSchemeId = null;
        schemes = [];
        savedReports = [];
        trendSelectedMetrics = new Set();
        trendStartIdx = 0;
        trendEndIdx = -1;
        if (chartInstances.trend) { chartInstances.trend.dispose(); delete chartInstances.trend; }
        if (chartInstances.dist) { chartInstances.dist.dispose(); delete chartInstances.dist; }
        renderSchemeList();
        renderDsExploreFlat();
    }

    function inferDatasetCategory(ds) {
        if (ds && ds.category) return ds.category;
        const matchedCase = getAllZhiceCases().find(c => c.name === (ds && ds.name));
        if (matchedCase && matchedCase.category) return matchedCase.category;
        const text = `${(ds && ds.name) || ''} ${((ds && ds.headers) || []).join(' ')}`;
        if (/患者|复诊|门诊|候诊|医疗|科室|体检|随访/.test(text)) return '医疗与健康';
        if (/学员|课程|完课|试听|文创|教育|训练营|播放/.test(text)) return '教育与文创';
        if (/航线|箱量|船油|驳船|拖轮|引航|共舱/.test(text)) return '航运与物流';
        if (/OEE|库存|缺货|采购|OTIF|门店|产线/.test(text)) return '运营与供应链';
        if (/杜邦|ROE|CVP|CCC|现金|净资产/.test(text)) return '财务管理';
        if (/GMV|零售|CLV|营销|转化|渠道/.test(text)) return '商业与营销';
        return '通用经营';
    }

    function initDsExploreTabs() {
        const bar = document.getElementById('dsExploreTabBar');
        if (!bar) return;
        const applyTab = (tabName) => {
            activeDsExploreTab = tabName;
            bar.querySelectorAll('[data-explore-tab]').forEach(btn => {
                btn.classList.toggle('active', btn.getAttribute('data-explore-tab') === tabName);
            });
            document.querySelectorAll('.ds-explore-pane').forEach(pane => {
                pane.style.display = pane.getAttribute('data-explore-pane') === tabName ? 'block' : 'none';
            });
            if (tabName === 'charts' || tabName === 'trend') {
                setTimeout(() => {
                    chartInstances.dist?.resize();
                    chartInstances.trend?.resize();
                }, 40);
            }
        };
        if (!bar._bound) {
            bar._bound = true;
            bar.querySelectorAll('[data-explore-tab]').forEach(btn => {
                btn.addEventListener('click', () => applyTab(btn.getAttribute('data-explore-tab') || 'charts'));
            });
        }
        applyTab(activeDsExploreTab);
    }

    function renderDsAiInsightBar() {
        const bar = document.getElementById('dsAiInsightBar');
        if (!bar) return;
        if (!engine || !engine.columns || engine.columns.length === 0) {
            bar.style.display = 'none';
            return;
        }
        const dsObj = datasets.find(d => d.id === activeDatasetId);
        const domain = dsObj ? inferDatasetCategory(dsObj) : '通用经营';
        const volatileCnt = engine.columns.filter(c => Math.abs(c.mean) > 1e-6 && (c.std / Math.abs(c.mean)) > 0.35).length;
        const vifs = typeof engine.computeFeatureVIF === 'function' ? engine.computeFeatureVIF(engine.columns.slice(0, 8).map(c => c.name)) : [];
        const highVifCnt = vifs.filter(v => v.highCollinearity).length;
        const alerts = [];
        if (volatileCnt > 0) alerts.push(`<b>${volatileCnt}</b> 项高波动指标`);
        if (highVifCnt > 0) alerts.push(`<b>${highVifCnt}</b> 项强共线特征`);
        const alertText = alerts.length > 0 ? `发现 ${alerts.join('、')}` : '数据分布健康，未发现显著共线或异常波动';
        bar.style.display = 'flex';
        bar.innerHTML = `
            <div>
                <span style="font-weight:800;">🤖 智能体主动体检（${escHtml(domain)}）：</span>
                <span>共 <b>${engine.rawData.length}</b> 期 × <b>${engine.columns.length}</b> 个指标，${alertText}。</span>
            </div>
            <button type="button" class="ai-copilot-btn" id="dsExploreRunMaBtn" style="padding:5px 12px; font-size:12px;">一键多智能体决策 →</button>
        `;
        document.getElementById('dsExploreRunMaBtn')?.addEventListener('click', () => {
            document.querySelector('.agent-shell')?.classList.remove('ai-collapsed');
            document.getElementById('aiQuickMultiAgent')?.click();
        });
    }

    let activeDsListDomain = '全部';
    let dsListSearchQuery = '';

    function renderDatasetList() {
        const tbody = document.getElementById('datasetListTableBody');
        if (!tbody) return;

        const chipsEl = document.getElementById('dsDomainFilterChips');
        const searchEl = document.getElementById('dsListSearchInput');
        if (searchEl && !searchEl._bound) {
            searchEl._bound = true;
            searchEl.addEventListener('input', () => {
                dsListSearchQuery = (searchEl.value || '').trim().toLowerCase();
                renderDatasetList();
            });
        }

        const domainCounts = { '全部': datasets.length };
        const orderedDomains = ['全部', '财务管理', '商业与营销', '医疗与健康', '教育与文创', '航运与物流', '运营与供应链'];
        datasets.forEach(ds => {
            const cat = inferDatasetCategory(ds);
            domainCounts[cat] = (domainCounts[cat] || 0) + 1;
            if (!orderedDomains.includes(cat)) orderedDomains.push(cat);
        });
        if (chipsEl) {
            chipsEl.innerHTML = orderedDomains
                .filter(d => d === '全部' || (domainCounts[d] || 0) > 0)
                .map(d => `<button type="button" class="ds-domain-chip${activeDsListDomain === d ? ' active' : ''}" data-ds-domain="${d}">${d} (${domainCounts[d] || 0})</button>`)
                .join('');
            chipsEl.querySelectorAll('[data-ds-domain]').forEach(btn => {
                btn.addEventListener('click', () => {
                    activeDsListDomain = btn.getAttribute('data-ds-domain') || '全部';
                    renderDatasetList();
                });
            });
        }

        if (datasets.length === 0) {
            tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; color:var(--text-muted); padding:28px;">暂无已保存的数据集。请点击右上角「+ 新建数据」导入 Excel / CSV 文件。</td></tr>';
            return;
        }

        const sortedDatasets = [...datasets]
            .filter(ds => {
                const cat = inferDatasetCategory(ds);
                if (activeDsListDomain !== '全部' && cat !== activeDsListDomain) return false;
                if (dsListSearchQuery) {
                    const hay = `${ds.name || ''} ${cat}`.toLowerCase();
                    if (!hay.includes(dsListSearchQuery)) return false;
                }
                return true;
            })
            .sort((a, b) => timeValue(b.updatedAt) - timeValue(a.updatedAt));

        if (sortedDatasets.length === 0) {
            tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; color:var(--text-muted); padding:24px;">当前筛选条件下没有匹配的数据集。</td></tr>';
            return;
        }
        const shortDatasetName = (name) => String(name || '').replace(/^(?:金融与商业|财务管理|商业与营销|医疗与健康|教育与文创|航运与物流|运营与供应链)\s*[·•\-—]\s*/, '').trim() || String(name || '');
        tbody.innerHTML = sortedDatasets.map(ds => {
            const schemeCnt = Array.isArray(ds.treeSchemes) ? ds.treeSchemes.length : 0;
            const metricCnt = Math.max(0, (ds.headers || []).length - 1);
            const domainLabel = inferDatasetCategory(ds);
            const displayName = shortDatasetName(ds.name);
            return `
                <tr data-dsid="${escHtml(ds.id)}">
                    <td style="font-weight:700;" title="${escHtml(ds.name)}">${escHtml(displayName)}</td>
                    <td><span class="l-case-tag" style="background:#eef2ff; color:#1e40af; border-color:#c7d2fe;">${escHtml(domainLabel)}</span></td>
                    <td class="tabular-num">${ds.rows.length} 期</td>
                    <td>${ds.timeCol || '时间'}</td>
                    <td><span class="pill-badge-green">${GRAIN_LABELS[ds.timeGrain] || '按月'}</span></td>
                    <td class="tabular-num">${metricCnt} 个</td>
                    <td class="tabular-num">${schemeCnt} 套</td>
                    <td style="color:var(--text-muted);">${ds.updatedAt || '-'}</td>
                    <td>
                        <div style="display:flex; gap:6px; align-items:center;">
                            <button class="aux-action-btn" data-act="explore" data-dsid="${ds.id}" style="padding:3px 9px; font-size:11px;">查看</button>
                            <button class="aux-action-btn" data-act="rename" data-dsid="${ds.id}" style="padding:3px 9px; font-size:11px;">重命名</button>
                            <button class="reset-btn" data-act="delete" data-dsid="${ds.id}" style="padding:3px 9px; font-size:11px;">删除</button>
                        </div>
                    </td>
                </tr>
            `;
        }).join('');

        tbody.querySelectorAll('[data-act]').forEach(btn => {
            btn.addEventListener('click', async e => {
                e.stopPropagation();
                const act = btn.getAttribute('data-act');
                const id = btn.getAttribute('data-dsid');
                const ds = datasets.find(x => x.id === id);
                if (!ds) return;

                if (act === 'explore') {
                    dsExploreNeedsSelection = false;
                    if (ds.id !== activeDatasetId) activateDataset(ds.id);
                    switchView('ds-explore');
                    return;
                }
                if (act === 'rename') {
                    openDatasetRenameModal(ds.id);
                    return;
                }
                if (act === 'delete') {
                    if (!(await appConfirm(`确定删除数据集「${ds.name}」吗？`, '删除数据集'))) return;
                    datasets = datasets.filter(x => x.id !== ds.id);
                    if (activeDatasetId === ds.id) {
                        if (datasets.length > 0) activateDataset(datasets[0].id);
                        else {
                            activeDatasetId = null;
                            persistDatasets();
                            resetEmptyDatasetView();
                            renderDatasetList();
                                            }
                    } else {
                        persistDatasets();
                        renderDatasetList();
                    }
                }
            });
        });
    }

    function applyWorkspaceState(parsed) {
        if (parsed && Array.isArray(parsed.datasets) && parsed.datasets.length > 0) {
            datasets = parsed.datasets;
            let targetId = parsed.activeDatasetId && datasets.some(d => d.id === parsed.activeDatasetId)
                ? parsed.activeDatasetId
                : datasets[0].id;
            try {
                const MIG_KEY = 'zhice_default_ds_migrated_20261231';
                if (!localStorage.getItem(MIG_KEY)) {
                    localStorage.setItem(MIG_KEY, '1');
                    const retail = datasets.find(d => d.name === '商业与营销·零售增长ROI');
                    if (retail) targetId = retail.id;
                }
            } catch (e) {}
            activateDataset(targetId);
        } else if (datasets.length === 0 && !cloudBackendReady) {
            // 纯静态部署/首次打开且本地无缓存时，自动载入全部内置案例，真正开箱即用
            loadAllCases(true);
            return;
        }
        renderDatasetList();
        renderCloudStatus();
    }

    function loadSavedDatasets() {
        localStorage.removeItem('zhice_datasets_v1');
        const localState = (() => {
            try { const raw = localStorage.getItem(STORAGE_KEY); return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
        })();
        const pushLocal = () => {
            if (localState) {
                fetch(CLOUD_BASE + '/api/state', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(localState) }).catch(() => {});
            }
        };
        // 优先从后端数据库加载；后端不可达则回退本地 localStorage（兼容 file:// 双击打开）
        fetch(CLOUD_BASE + '/api/health', { method: 'GET' })
            .then(r => { if (!r.ok) throw new Error('no backend'); return r.json(); })
            .then(() => {
                cloudBackendReady = true;
                return fetch(CLOUD_BASE + '/api/state').then(r => r.ok ? r.json() : null);
            })
            .then(state => {
                const dbHas = state && Array.isArray(state.datasets) && state.datasets.length > 0;
                const localHas = localState && Array.isArray(localState.datasets) && localState.datasets.length > 0;
                if (dbHas && localHas) {
                    const dbT = new Date(state.updatedAt || 0).getTime();
                    const loT = new Date(localState.updatedAt || 0).getTime();
                    if (loT > dbT) {
                        applyWorkspaceState(localState);
                        pushLocal();
                        showToast('本地数据更新，已同步到服务器', 'info');
                    } else {
                        applyWorkspaceState(state);
                    }
                } else if (dbHas) {
                    applyWorkspaceState(state);
                } else if (localHas) {
                    applyWorkspaceState(localState);
                    pushLocal();
                } else {
                    applyWorkspaceState(null);
                }
            })
            .catch(() => {
                cloudBackendReady = false;
                applyWorkspaceState(localState);
            });
    }

    function renderCloudStatus() {
        window.__cloudBackendReady = cloudBackendReady; // 供 aiAgent 判断是否走后端代理
        const pill = document.getElementById('cloudStatusPill');
        if (pill) {
            pill.textContent = cloudBackendReady ? '云端已连接' : '本地模式';
            pill.className = 'cloud-status-pill' + (cloudBackendReady ? ' online' : '');
        }
        // 云端已连接时，同步知识库与后端 LLM 配置（本地/云端闭环）
        if (cloudBackendReady) {
            aiAgent.knowledge.syncFromCloud().then(ok => {
                if (ok) aiAgent.knowledge.syncToCloud();
            });
            if (!aiAgent.isConfigured()) {
                fetch(CLOUD_BASE + '/api/llm-config')
                    .then(r => r.ok ? r.json() : null)
                    .then(cfg => {
                        if (cfg && cfg.base_url && cfg.api_key && cfg.model) {
                            aiAgent.saveConfig({
                                base_url: cfg.base_url,
                                api_key: cfg.api_key,
                                model: cfg.model,
                                temperature: cfg.temperature !== undefined ? cfg.temperature : 0.2,
                                reasoning_effort: cfg.reasoning_effort || '',
                                timeout_seconds: cfg.timeout_seconds || 60
                            });
                            openLlmConfigView();
                        }
                    })
                    .catch(() => {});
            }
        }
    }

    function recordAnalysisRun(kind, name, summary) {
        if (!cloudBackendReady) return;
        fetch(CLOUD_BASE + '/api/analysis-runs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ datasetId: activeDatasetId, name, kind, summary: summary || {} })
        }).catch(() => {});
    }

    function showImportStatus(msg, isSuccess) {
        if (msg) showToast(msg, isSuccess ? 'success' : 'error');
    }

    // =========================================================================
    // 2. 指标体系管理：方案列表 / 指标体系设计
    // =========================================================================
    function applyTreeSchemeToEngine(schemeId, refreshView = true) {
        const ts = treeSchemes.find(t => t.id === schemeId);
        if (!ts) return;
        activeTreeSchemeId = ts.id;
        treeDesignNeedsSelection = false;
        currentTreeMode = ts.mode || 'hybrid';
        if (ts.northStarCol && engine.columns.some(c => c.name === ts.northStarCol)) {
            engine.northStarCol = ts.northStarCol;
        }
        engine.nodes = {};
        let hasConfigured = false;
        engine.columns.forEach(c => {
            engine.nodes[c.name] = (ts.nodes && ts.nodes[c.name])
                ? JSON.parse(JSON.stringify(ts.nodes[c.name]))
                : { type: 'leaf' };
            if (engine.nodes[c.name].type === 'formula' || engine.nodes[c.name].type === 'fitted') {
                hasConfigured = true;
            }
        });
        // progressIdx 是「步骤号」（1~4），需换算成可见步骤数组的下标（0 起），避免进度超 100%
        const vis = getVisibleTreeSteps();
        let pIdx;
        if (typeof ts.progressIdx === 'number') {
            const idx = vis.indexOf(ts.progressIdx);
            pIdx = idx >= 0 ? idx : (hasConfigured ? vis.length - 1 : 0);
        } else {
            pIdx = hasConfigured ? vis.length - 1 : 0;
        }
        maxTreeProgressIdx = pIdx;
        const ds = datasets.find(d => d.id === activeDatasetId);
        if (ds) {
            ds.activeTreeSchemeId = activeTreeSchemeId;
            ds.northStarCol = engine.northStarCol;
            ds.nodes = JSON.parse(JSON.stringify(engine.nodes));
        }
        setTreeDirty(false);
        if (refreshView) switchView(currentView);
    }

    function saveCurrentTreeScheme() {
        if (!activeDatasetId) return;
        const cur = treeSchemes.find(t => t.id === activeTreeSchemeId);
        if (!cur) return showToast('当前没有可保存的体系方案', 'warn');
        cur.mode = currentTreeMode;
        cur.northStarCol = engine.northStarCol;
        cur.nodes = JSON.parse(JSON.stringify(engine.nodes));
        cur.updatedAt = new Date().toLocaleString('zh-CN', { hour12: false });
        setTreeDirty(false);
        syncActiveDatasetState();
        renderAllTreeSchemeSelectors();
        if (currentView === 'tree-list') renderTreeSchemesLibrary();
        showToast(`已保存当前方案「${cur.name}」`, 'success');
    }

    function cascadeDeleteSchemeArtifacts(ds, tsId, tsName) {
        if (!ds) return 0;
        const matchRep = (r) => r.treeSchemeId === tsId
            || (!r.treeSchemeId && tsName && r.treeSchemeName === tsName)
            || ((ds.treeSchemes || []).length === 0 && !r.treeSchemeId);
        const beforeLen = (ds.savedReports || []).length;
        ds.savedReports = (ds.savedReports || []).filter(r => !matchRep(r));
        ds.schemes = (ds.schemes || []).filter(s => s.treeSchemeId !== tsId);
        if (ds.id === activeDatasetId) {
            savedReports = ds.savedReports;
            schemes = ds.schemes;
            if (calcTreeSchemeId === tsId) {
                calcTreeSchemeId = treeSchemes[0] ? treeSchemes[0].id : null;
            }
        }
        return beforeLen - ds.savedReports.length;
    }

    async function deleteTreeSchemeById(id) {
        const target = treeSchemes.find(t => t.id === id);
        if (!target) return showToast('当前没有可删除的指标体系方案', 'warn');
        if (!(await appConfirm(`确定删除指标体系方案「${target.name}」吗？（关联的测算报告与情景方案也将同步删除）`, '删除指标体系方案'))) return;
        treeSchemes = treeSchemes.filter(t => t.id !== id);
        const curDs = datasets.find(d => d.id === activeDatasetId);
        if (curDs) curDs.treeSchemes = treeSchemes;
        const removedReports = cascadeDeleteSchemeArtifacts(curDs, id, target.name);
        if (activeTreeSchemeId === id) {
            if (treeSchemes.length > 0) {
                activeTreeSchemeId = treeSchemes[0].id;
                applyTreeSchemeToEngine(activeTreeSchemeId, false);
            } else {
                // 删到没有方案时回到空态
                activeTreeSchemeId = null;
                engine.nodes = {};
                engine.columns.forEach(c => { engine.nodes[c.name] = { type: 'leaf' }; });
                maxTreeProgressIdx = 0;
                setTreeDirty(false);
            }
        }
        syncActiveDatasetState();
        renderSavedReportList();
        renderSchemeList();
        switchView(currentView);
        showToast(removedReports > 0 ? `已删除方案「${target.name}」及 ${removedReports} 份关联报告` : `已删除方案「${target.name}」`, 'info');
    }

    // 方案名称全局唯一校验（跨所有数据集）
    function isSchemeNameTaken(name, excludeId = null) {
        const target = (name || '').trim();
        if (!target) return false;
        return datasets.some(d =>
            (d.treeSchemes || []).some(t => t.id !== excludeId && (t.name || '').trim() === target)
        );
    }

    // 查找经营测算当前选中的方案（跨数据集）
    function getCalcScheme() {
        if (!calcTreeSchemeId) return null;
        for (const ds of datasets) {
            const ts = (ds.treeSchemes || []).find(t => t.id === calcTreeSchemeId);
            if (ts) return { ds, ts };
        }
        return null;
    }

    function renderAllTreeSchemeSelectors() {
        // 汇总所有数据集的方案，供经营测算跨数据集选择
        const all = [];
        datasets.forEach(ds => {
            (ds.treeSchemes || []).forEach(ts => all.push({ ds, ts }));
        });
        const exists = all.some(x => x.ts.id === calcTreeSchemeId);
        if (calcTreeSchemeId && !exists) calcTreeSchemeId = null;
        all.sort((a, b) => timeValue(b.ts.updatedAt) - timeValue(a.ts.updatedAt));

        const opts = all.length > 0
            ? `<option value="" ${calcTreeSchemeId ? '' : 'selected'}>请选择体系方案</option>` +
              all.map(({ ts }) =>
                `<option value="${ts.id}" ${ts.id === calcTreeSchemeId ? 'selected' : ''}>${ts.name} [${MODE_LABELS[ts.mode] || '混合'}]</option>`
            ).join('')
            : '<option value="">暂无体系方案，请先在体系设计中新建</option>';
        ['sandboxTreeSchemeSelect', 'goalTreeSchemeSelect', 'periodTreeSchemeSelect'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.innerHTML = opts;
        });
        const nameInp = document.getElementById('treeSchemeNameInput');
        const cur = treeSchemes.find(t => t.id === activeTreeSchemeId);
        if (nameInp) nameInp.value = cur ? cur.name : '';
    }

    // 2.1 指标体系列表（支持跨数据集筛选与明细查看）
    let treeListFilterDsId = '__all__';
    let detailModalTarget = null;

    function openSchemeDetailModal(dsId, tsId) {
        const ds = datasets.find(d => d.id === dsId);
        if (!ds) return;
        const ts = (ds.treeSchemes || []).find(t => t.id === tsId);
        if (!ts) return;

        detailModalTarget = { dsId, tsId };
        document.getElementById('schemeDetailTitle').textContent = `体系方案明细：${ts.name}`;
        document.getElementById('schemeDetailSub').textContent = `所属数据集：${ds.name} · 搭建方式：${MODE_LABELS[ts.mode] || '混合'} · 北极星：${ts.northStarCol} · 更新于 ${ts.updatedAt || '-'}`;

        const tbody = document.getElementById('schemeDetailBody');
        if (tbody) {
            const nodes = ts.nodes || {};
            const colNames = Object.keys(nodes);
            if (colNames.length === 0) {
                tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; color:var(--text-muted); padding:20px;">暂无节点配置</td></tr>';
            } else {
                tbody.innerHTML = colNames.map(col => {
                    const n = nodes[col] || { type: 'leaf' };
                    const isRoot = col === ts.northStarCol;
                    const typeTxt = n.type === 'formula' ? '<span class="pill-badge-blue">计算公式</span>'
                        : (n.type === 'fitted' ? '<span class="pill-badge-purple">数据拟合</span>'
                        : '<span class="pill-badge-green">底层输入</span>');
                    const isNeg = n.polarity === 'negative' || (!n.polarity && /成本|费用|支出|油耗|损耗|亏损|调空|滞期|cost|expense|fuel/i.test(col));
                    const polTxt = isNeg ? '成本/负向' : '正向指标';
                    const exprTxt = n.type === 'formula' ? `<code>${n.formula}</code>`
                        : (n.type === 'fitted' && n.fit ? `<code>${engine.formatFitEquation(n.fit)}</code>` : '独立可调输入项');
                    const r2Txt = n.type === 'fitted' && n.fit ? `${(n.fit.r2 * 100).toFixed(1)}%` : '-';
                    return `<tr style="${isRoot ? 'background:#eef4fa; font-weight:700;' : ''}">
                        <td>${isRoot ? '[北极星] ' : ''}${col}</td>
                        <td>${typeTxt}</td>
                        <td>${polTxt}</td>
                        <td style="word-break:break-all;">${exprTxt}</td>
                        <td>${r2Txt}</td>
                    </tr>`;
                }).join('');
            }
        }
        toggleModal('schemeDetailModal', true);
    }

    // 指标库：跨数据集 / 跨体系汇总所有已配置公式 / 拟合方程的指标，并标注来源
    function renderMetricLibrary() {
        const tbody = document.getElementById('metricLibraryBody');
        const summary = document.getElementById('metricLibrarySummary');
        if (!tbody) return;

        const esc = (s) => String(s ?? '')
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

        const keyword = (document.getElementById('metricLibrarySearch')?.value || '').trim().toLowerCase();
        const typeFilter = document.getElementById('metricLibraryTypeFilter')?.value || 'all';

        const rows = [];
        datasets.forEach(ds => {
            const columnMeta = ds.columnMeta || {};
            (Array.isArray(ds.treeSchemes) ? ds.treeSchemes : []).forEach(ts => {
                Object.keys(ts.nodes || {}).forEach(col => {
                    const node = ts.nodes[col];
                    if (!node || (node.type !== 'formula' && node.type !== 'fitted')) return;
                    const meta = columnMeta[col] || {};
                    const polarity = meta.polarity || node.polarity || 'neutral';
                    const aggType = meta.aggType || node.aggType || 'sum';
                    const expr = node.type === 'formula'
                        ? (node.formula || '')
                        : ((node.fit && node.fit.equationStr) ? node.fit.equationStr : ((node.fit && node.fit.fitType) ? node.fit.fitType : ''));
                    rows.push({
                        name: col,
                        type: node.type,
                        expr,
                        polarity,
                        aggType,
                        dsName: ds.name || '未命名数据集',
                        schemeName: ts.name || '未命名方案',
                        keyword: (col + ' ' + expr).toLowerCase()
                    });
                });
            });
        });

        const total = rows.length;
        if (summary) {
            summary.textContent = `共登记 ${total} 条指标定义 · 公式 ${rows.filter(r => r.type === 'formula').length} 条 · 拟合 ${rows.filter(r => r.type === 'fitted').length} 条`;
        }

        const filtered = rows.filter(r => {
            if (typeFilter !== 'all' && r.type !== typeFilter) return false;
            if (keyword && !r.keyword.includes(keyword)) return false;
            return true;
        });

        if (filtered.length === 0) {
            tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; color:var(--text-muted); padding:28px;">暂无匹配的指标定义。请在「指标体系设计」中为指标配置公式或拟合关系。</td></tr>';
            return;
        }

        const polarityLabel = { positive: '正向', negative: '负向', neutral: '中性' };
        tbody.innerHTML = filtered.map(r => `
            <tr>
                <td style="font-weight:700;">${esc(r.name)}</td>
                <td><span class="pill-badge-${r.type === 'formula' ? 'blue' : 'green'}">${r.type === 'formula' ? '公式' : '拟合'}</span></td>
                <td style="font-family:var(--font-mono); font-size:12px; max-width:420px; white-space:normal; word-break:break-word;">${esc(r.expr) || '—'}</td>
                <td>${polarityLabel[r.polarity] || '中性'}</td>
                <td>${r.aggType === 'mean' ? '均值' : '汇总'}</td>
                <td>${esc(r.dsName)}</td>
                <td>${esc(r.schemeName)}</td>
            </tr>
        `).join('');
    }

    function initMetricLibrary() {
        document.getElementById('metricLibrarySearch')?.addEventListener('input', renderMetricLibrary);
        document.getElementById('metricLibraryTypeFilter')?.addEventListener('change', renderMetricLibrary);
    }

    let activeTreeListDomain = '全部';
    let treeListSearchQuery = '';

    function renderTreeSchemesLibrary() {
        const tbody = document.getElementById('treeSchemesTableBody');
        const filterSel = document.getElementById('treeListDatasetFilter');
        const chipsEl = document.getElementById('treeDomainFilterChips');
        const searchEl = document.getElementById('treeListSearchInput');
        if (!tbody) return;

        const datasetsByTime = [...datasets].sort((a, b) => timeValue(b.updatedAt) - timeValue(a.updatedAt));
        const totalAll = datasets.reduce((s, d) => s + ((d.treeSchemes || []).length || 0), 0);

        if (chipsEl) {
            const domainCounts = { '全部': totalAll };
            datasetsByTime.forEach(d => {
                const dom = inferDatasetCategory(d);
                domainCounts[dom] = (domainCounts[dom] || 0) + ((d.treeSchemes || []).length || 0);
            });
            const domains = ['全部', ...Object.keys(domainCounts).filter(k => k !== '全部')];
            if (!domains.includes(activeTreeListDomain)) activeTreeListDomain = '全部';
            chipsEl.innerHTML = domains.map(dom => `
                <button type="button" class="ds-domain-chip ${activeTreeListDomain === dom ? 'active' : ''}" data-tree-domain="${dom}">
                    ${dom}<span>${domainCounts[dom] || 0}</span>
                </button>
            `).join('');
            chipsEl.querySelectorAll('[data-tree-domain]').forEach(btn => {
                btn.onclick = () => {
                    activeTreeListDomain = btn.getAttribute('data-tree-domain') || '全部';
                    renderTreeSchemesLibrary();
                };
            });
        }
        if (searchEl && !searchEl._bound) {
            searchEl._bound = true;
            searchEl.addEventListener('input', () => {
                treeListSearchQuery = (searchEl.value || '').trim().toLowerCase();
                renderTreeSchemesLibrary();
            });
        }

        if (filterSel) {
            if (treeListFilterDsId !== '__all__' && !datasets.some(d => d.id === treeListFilterDsId)) {
                treeListFilterDsId = '__all__';
            }
            filterSel.innerHTML = `<option value="__all__" ${treeListFilterDsId === '__all__' ? 'selected' : ''}>全部数据集（${totalAll} 套体系）</option>` +
                datasetsByTime.map(d => `<option value="${d.id}" ${treeListFilterDsId === d.id ? 'selected' : ''}>${d.name}（${(d.treeSchemes || []).length}）</option>`).join('');
            filterSel.value = treeListFilterDsId;
            // 直接绑定在筛选器上，避免任何重新渲染后事件失效
            filterSel.onchange = e => {
                treeListFilterDsId = e.target.value;
                renderTreeSchemesLibrary();
            };
        }

        const targetDatasets = (treeListFilterDsId === '__all__'
            ? datasetsByTime
            : datasetsByTime.filter(d => d.id === treeListFilterDsId))
            .filter(d => activeTreeListDomain === '全部' || inferDatasetCategory(d) === activeTreeListDomain);

        const rows = [];
        const tmpEngine = new window.UnifiedCausalEngine();

        targetDatasets.forEach(ds => {
            try {
                tmpEngine.loadDataset(ds.headers, ds.rows, ds.timeCol, ds.timeGrain);
            } catch (e) { return; }

            (ds.treeSchemes || []).forEach(ts => {
                if (treeListSearchQuery) {
                    const hay = `${ts.name || ''} ${ts.northStarCol || ''} ${ds.name || ''} ${inferDatasetCategory(ds)}`.toLowerCase();
                    if (!hay.includes(treeListSearchQuery)) return;
                }
                let fCnt = 0, fitCnt = 0, leafCnt = 0;
                let nsName = ts.northStarCol || '-';
                let btTxt = '尚未配置拆分';
                try {
                    tmpEngine.northStarCol = ts.northStarCol || tmpEngine.northStarCol;
                    tmpEngine.nodes = JSON.parse(JSON.stringify(ts.nodes || {}));
                    nsName = tmpEngine.northStarCol || '-';
                    const reachable = tmpEngine.getReachableCols(tmpEngine.northStarCol);
                    fCnt = reachable.filter(c => tmpEngine.nodes[c]?.type === 'formula').length;
                    fitCnt = reachable.filter(c => tmpEngine.nodes[c]?.type === 'fitted').length;
                    leafCnt = reachable.filter(c => c !== tmpEngine.northStarCol && (!tmpEngine.nodes[c] || tmpEngine.nodes[c].type === 'leaf')).length;
                    const bt = tmpEngine.evaluateBacktest();
                    if (ts.mode === 'formula') {
                        // 纯公式：只做数据闭环校验，不做历史回测精度
                        let maxRelErrPct = 0;
                        if (bt.validCount > 0) {
                            bt.points.forEach(p => {
                                if (Math.abs(p.actual) > 1e-9) maxRelErrPct = Math.max(maxRelErrPct, Math.abs(p.error / p.actual) * 100);
                            });
                        }
                        const loopClosed = bt.validCount > 0 && maxRelErrPct < LOOP_TOLERANCE_PCT;
                        btTxt = bt.validCount > 0
                            ? (loopClosed ? `✅ 闭环 ${bt.validCount}/${tmpEngine.rawData.length} 期` : `⚠️ 未闭环 ${bt.validCount}/${tmpEngine.rawData.length} 期`)
                            : '尚未配置拆分';
                    } else {
                        btTxt = bt.validCount > 0 ? `MAPE ${bt.mape.toFixed(2)}% · R² ${(bt.r2 * 100).toFixed(1)}%` : '尚未配置拆分';
                    }
                } catch (e) {
                    // 单个方案解析失败不应阻断整张列表（否则筛选看起来“没有联动”）
                    btTxt = '关系解析失败，请打开方案检查';
                }

                rows.push({
                    updatedAt: ts.updatedAt,
                    html: `
                    <tr>
                        <td style="font-weight:700;">${ts.name}</td>
                        <td>${ds.name}</td>
                        <td>${nsName}</td>
                        <td><span class="pill-badge-green">${MODE_LABELS[ts.mode] || '混合'}</span></td>
                        <td>公式 ${fCnt} · 拟合 ${fitCnt} · 输入 ${leafCnt}</td>
                        <td class="tabular-num">${btTxt}</td>
                        <td style="color:var(--text-muted);">${ts.updatedAt || '-'}</td>
                        <td>
                            <div style="display:flex; gap:6px; align-items:center;">
                                <button class="aux-action-btn" data-ts-act="detail" data-ds-id="${ds.id}" data-ts-id="${ts.id}" style="padding:3px 9px; font-size:11px;">查看详情</button>
                                <button class="aux-action-btn" data-ts-act="rename" data-ds-id="${ds.id}" data-ts-id="${ts.id}" style="padding:3px 9px; font-size:11px;">重命名</button>
                                <button class="reset-btn" data-ts-act="del" data-ds-id="${ds.id}" data-ts-id="${ts.id}" style="padding:3px 9px; font-size:11px;">删除</button>
                            </div>
                        </td>
                    </tr>
                `
                });
            });
        });

        rows.sort((a, b) => timeValue(b.updatedAt) - timeValue(a.updatedAt));
        tbody.innerHTML = rows.length > 0
            ? rows.map(r => r.html).join('')
            : '<tr><td colspan="8" style="text-align:center; color:var(--text-muted); padding:28px;">暂无已存档的指标体系方案。</td></tr>';

        const summaryEl = document.getElementById('treeListSummary');
        if (summaryEl) {
            summaryEl.textContent = `共 ${totalAll} 套方案 · 当前显示 ${rows.length} 套 · 按更新时间倒序`;
        }

        tbody.querySelectorAll('[data-ts-act]').forEach(btn => {
            btn.addEventListener('click', async () => {
                const act = btn.getAttribute('data-ts-act');
                const dsId = btn.getAttribute('data-ds-id');
                const tsId = btn.getAttribute('data-ts-id');

                if (act === 'detail') {
                    if (dsId !== activeDatasetId) activateDataset(dsId);
                    applyTreeSchemeToEngine(tsId, false);
                    activeTreeStep = getVisibleTreeSteps()[maxTreeProgressIdx] || 1;
                    switchView('tree-design');
                    return;
                }
                if (act === 'rename') {
                    const ds = datasets.find(d => d.id === dsId);
                    if (!ds) return;
                    const target = (ds.treeSchemes || []).find(t => t.id === tsId);
                    if (!target) return;
                    const newName = await appPrompt('请输入新的体系方案名称：', target.name || '', '重命名体系方案');
                    if (newName === null) return;
                    const trimmed = (newName || '').trim();
                    if (!trimmed) return showToast('名称不能为空', 'warn');
                    target.name = trimmed;
                    if (dsId === activeDatasetId) treeSchemes = ds.treeSchemes;
                    persistDatasets();
                    renderTreeSchemesLibrary();
                    renderAllTreeSchemeSelectors();
                    showToast('已重命名方案', 'success');
                    return;
                }
                if (act === 'del') {
                    const ds = datasets.find(d => d.id === dsId);
                    if (!ds) return;
                    const target = (ds.treeSchemes || []).find(t => t.id === tsId);
                    if (!target) return;
                    if (!(await appConfirm(`确定删除指标体系方案「${target.name}」吗？（关联的测算报告与情景方案也将同步删除）`, '删除指标体系方案'))) return;
                    ds.treeSchemes = (ds.treeSchemes || []).filter(t => t.id !== tsId);
                    if (dsId === activeDatasetId) {
                        treeSchemes = ds.treeSchemes;
                        if (activeTreeSchemeId === tsId) {
                            if (treeSchemes.length > 0) {
                                activeTreeSchemeId = treeSchemes[0].id;
                                applyTreeSchemeToEngine(activeTreeSchemeId, false);
                            } else {
                                activeTreeSchemeId = null;
                                engine.nodes = {};
                                engine.columns.forEach(c => { engine.nodes[c.name] = { type: 'leaf' }; });
                                setTreeDirty(false);
                            }
                        }
                    }
                    const removedReports = cascadeDeleteSchemeArtifacts(ds, tsId, target.name);
                    persistDatasets();
                    renderTreeSchemesLibrary();
                    renderAllTreeSchemeSelectors();
                    renderDatasetList();
                    renderSavedReportList();
                    renderSchemeList();
                    showToast(removedReports > 0 ? `已删除方案「${target.name}」及 ${removedReports} 份关联报告` : `已删除方案「${target.name}」`, 'info');
                }
            });
        });
    }

    function setTreeMode(mode) {
        currentTreeMode = mode;
        // 搭建方式在新建方案时已确定，页面只展示当前方式，不再提供切换
        const modeEl = document.getElementById('treeModeCurrent');
        if (modeEl) {
            modeEl.textContent = mode === 'formula' ? '纯公式'
                : (mode === 'fitted' ? '纯拟合'
                : (mode === 'fitted_first' ? '混合模式（先拟合后公式）' : '混合模式（先公式后拟合）'));
        }
        const desc = document.getElementById('treeModeDesc');
        if (mode === 'formula') {
            if (desc) desc.textContent = '纯公式模式：已隐藏数据拟合环节，所有节点使用确定性公式拆解。';
        } else if (mode === 'fitted') {
            if (desc) desc.textContent = '纯拟合模式：已隐藏公式配置环节，由历史数据拟合多模型对比后自主选用。';
        } else if (mode === 'fitted_first') {
            if (desc) desc.textContent = '混合模式（先拟合后公式）：先对中间指标做数据拟合，再配置上层公式将其接入北极星树。';
        } else {
            if (desc) desc.textContent = '混合模式（先公式后拟合）：先配置确定性公式搭出树结构，再对未知关系做数据拟合。';
        }
        updateTreeStepperVisibility();
    }

    function updateFormulaDepsPreview(expr, target) {
        const box = document.getElementById('formulaDepsPreview');
        if (!box) return;
        if (!expr || !expr.trim()) {
            box.innerHTML = '解析确认：尚未输入表达式';
            return;
        }
        const deps = engine.extractFormulaDeps(expr);
        if (deps.length === 0) {
            box.innerHTML = '<span style="color:var(--alert-red);">解析确认：未识别到有效指标列名</span>';
            return;
        }
        const hasCycle = deps.includes(target) || engine.wouldCreateCycle(target, deps);
        const tags = deps.map(d => `<span class="pill-badge-blue" style="margin-right:4px;">${d}</span>`).join('');
        box.innerHTML = `解析引用变量：${tags}${hasCycle ? ' <span style="color:var(--alert-red); font-weight:700;">（存在循环引用！）</span>' : ''}`;
    }

    function syncNewSchemeNorthStarOptions(dsId) {
        const nsSel = document.getElementById('newSchemeNorthStarSelect');
        if (!nsSel) return;
        const ds = datasets.find(d => d.id === dsId);
        if (!ds) { nsSel.innerHTML = ''; return; }
        const tmp = new window.UnifiedCausalEngine();
        try {
            tmp.loadDataset(ds.headers, ds.rows, ds.timeCol, ds.timeGrain);
            nsSel.innerHTML = tmp.columns.map(c => `<option value="${c.name}">${c.name}</option>`).join('');
            if (ds.northStarCol && tmp.columns.some(c => c.name === ds.northStarCol)) {
                nsSel.value = ds.northStarCol;
            }
        } catch (e) {
            nsSel.innerHTML = '';
        }
    }

    /**
     * 打开「新建体系方案」弹窗：确认数据集、方案名称、北极星指标与搭建方式。
     */
    function openNewTreeSchemeModal() {
        if (datasets.length === 0) {
            showToast('请先在「数据集列表」导入数据后再新建指标体系。', 'warn');
            switchView('ds-list');
            return;
        }
        const dsSel = document.getElementById('newSchemeDatasetSelect');
        const targetId = (activeDatasetId && datasets.some(d => d.id === activeDatasetId))
            ? activeDatasetId
            : datasets[0].id;
        if (dsSel) {
            dsSel.innerHTML = datasets.map(d =>
                `<option value="${d.id}" ${d.id === targetId ? 'selected' : ''}>${d.name}</option>`
            ).join('');
            dsSel.value = targetId;
        }
        syncNewSchemeNorthStarOptions(targetId);
        const ds = datasets.find(d => d.id === targetId);
        const nameInput = document.getElementById('newSchemeNameInput');
        if (nameInput) nameInput.value = ds ? `${ds.name} · 指标体系方案` : '新指标体系方案';
        const hint = document.getElementById('newTreeSchemeHint');
        if (hint) hint.textContent = '请确认所选数据集、方案名称、北极星指标与搭建方式，确认后进入体系设计流程。';
        toggleModal('newTreeSchemeModal', true);
        setTimeout(() => { if (nameInput) { nameInput.focus(); nameInput.select(); } }, 50);
    }

    function confirmNewTreeScheme() {
        const dsId = document.getElementById('newSchemeDatasetSelect')?.value;
        const nsCol = document.getElementById('newSchemeNorthStarSelect')?.value;
        const mode = document.getElementById('newSchemeModeSelect')?.value || 'hybrid';
        const name = document.getElementById('newSchemeNameInput')?.value.trim();
        if (!dsId) return showToast('请选择数据集', 'warn');
        if (!nsCol) return showToast('请选择北极星核心指标', 'warn');
        if (!name) return showToast('请输入方案名称', 'warn');

        // 方案名称全局唯一（跨数据集也不允许重名）
        if (isSchemeNameTaken(name)) {
            return showToast(`已存在同名体系方案「${name}」，请换一个名称`, 'warn');
        }
        if (dsId !== activeDatasetId) {
            activateDataset(dsId);
        }
        const freshNodes = {};
        engine.columns.forEach(c => { freshNodes[c.name] = { type: 'leaf' }; });
        const newTs = {
            id: 'ts_' + Date.now(),
            name,
            mode,
            northStarCol: nsCol,
            nodes: freshNodes,
            progressIdx: 0,
            updatedAt: new Date().toLocaleString('zh-CN', { hour12: false })
        };
        treeSchemes.push(newTs);
        applyTreeSchemeToEngine(newTs.id, false);
        maxTreeProgressIdx = 0;
        syncActiveDatasetState();
        toggleModal('newTreeSchemeModal', false);
        activeTreeStep = 1;
        switchView('tree-design');
        showToast(`已基于所选数据集新建体系方案「${name}」`, 'success');
    }

    function initTreeModule() {
        document.getElementById('closeSchemeDetailBtn')?.addEventListener('click', () => toggleModal('schemeDetailModal', false));
        document.getElementById('closeSchemeDetailBtn2')?.addEventListener('click', () => toggleModal('schemeDetailModal', false));
        document.getElementById('schemeDetailGoBuilderBtn')?.addEventListener('click', () => {
            if (!detailModalTarget) return;
            toggleModal('schemeDetailModal', false);
            if (detailModalTarget.dsId !== activeDatasetId) activateDataset(detailModalTarget.dsId);
            applyTreeSchemeToEngine(detailModalTarget.tsId, false);
            activeTreeStep = 2;
            switchView('tree-design');
        });
        document.getElementById('schemeDetailGoCompassBtn')?.addEventListener('click', () => {
            if (!detailModalTarget) return;
            toggleModal('schemeDetailModal', false);
            if (detailModalTarget.dsId !== activeDatasetId) activateDataset(detailModalTarget.dsId);
            applyTreeSchemeToEngine(detailModalTarget.tsId, false);
            activeTreeStep = 4;
            switchView('tree-design');
        });

        document.getElementById('treeDesignSchemeLoadBtn')?.addEventListener('click', () => {
            const id = document.getElementById('treeDesignSchemeSelect')?.value;
            if (!id) return;
            const owner = datasets.find(d => (d.treeSchemes || []).some(t => t.id === id));
            if (owner && owner.id !== activeDatasetId) activateDataset(owner.id);
            treeDesignNeedsSelection = false;
            applyTreeSchemeToEngine(id, false);
            // 查看/继续编辑已有方案：展示完整进度（最后一步），而非从头开始
            const vis = getVisibleTreeSteps();
            activeTreeStep = vis[vis.length - 1];
            switchView('tree-design');
        });
        document.getElementById('createNewTreeSchemeBtn')?.addEventListener('click', openNewTreeSchemeModal);
        document.getElementById('createFirstTreeSchemeBtn')?.addEventListener('click', openNewTreeSchemeModal);
        document.getElementById('newTreeSchemeCloseBtn')?.addEventListener('click', () => toggleModal('newTreeSchemeModal', false));
        document.getElementById('newTreeSchemeCancelBtn')?.addEventListener('click', () => toggleModal('newTreeSchemeModal', false));
        document.getElementById('newSchemeDatasetSelect')?.addEventListener('change', e => {
            syncNewSchemeNorthStarOptions(e.target.value);
            const ds = datasets.find(d => d.id === e.target.value);
            const nameInput = document.getElementById('newSchemeNameInput');
            if (ds && nameInput) nameInput.value = `${ds.name} · 指标体系方案`;
        });
        document.getElementById('newTreeSchemeConfirmBtn')?.addEventListener('click', confirmNewTreeScheme);

        document.getElementById('treeStepDatasetSelect')?.addEventListener('change', e => {
            const dsId = e.target.value;
            if (dsId && dsId !== activeDatasetId) {
                activateDataset(dsId);
                maxTreeProgressIdx = 0;
                switchTreeStep(1, true);
                showToast('已切换数据集，请重新按顺序确认搭建流程', 'info');
            }
        });

        document.getElementById('treeStepSchemeNameInput')?.addEventListener('change', e => {
            const newName = e.target.value.trim();
            const cur = treeSchemes.find(t => t.id === activeTreeSchemeId);
            if (!cur) return;
            if (!newName) {
                e.target.value = cur.name;
                return;
            }
            if (isSchemeNameTaken(newName, cur.id)) {
                showToast(`已存在同名体系方案「${newName}」，请换一个名称`, 'warn');
                e.target.value = cur.name;
                return;
            }
            cur.name = newName;
            syncActiveDatasetState();
            renderAllTreeSchemeSelectors();
            showToast(`已将方案重命名为「${newName}」`, 'info');
        });

        document.getElementById('treeNorthStarSelect')?.addEventListener('change', e => {
            engine.northStarCol = e.target.value;
            setTreeDirty(true);
            maxTreeProgressIdx = 0;
            syncActiveDatasetState();
            switchTreeStep(1, true);
            showToast('已变更北极星指标，请按顺序重新确认搭建流程', 'info');
        });

        document.getElementById('treeSchemeNameInput')?.addEventListener('change', e => {
            const newName = e.target.value.trim();
            const cur = treeSchemes.find(t => t.id === activeTreeSchemeId);
            if (!cur) return;
            if (!newName) {
                e.target.value = cur.name;
                return;
            }
            if (isSchemeNameTaken(newName, cur.id)) {
                showToast(`已存在同名体系方案「${newName}」，请换一个名称`, 'warn');
                e.target.value = cur.name;
                return;
            }
            cur.name = newName;
            const stepInp = document.getElementById('treeStepSchemeNameInput');
            if (stepInp) stepInp.value = newName;
            syncActiveDatasetState();
            renderAllTreeSchemeSelectors();
            showToast(`已将当前方案重命名为「${newName}」`, 'info');
        });

        document.getElementById('saveTreeSchemeBtn')?.addEventListener('click', saveCurrentTreeScheme);
        document.getElementById('deleteTreeSchemeBtn')?.addEventListener('click', () => deleteTreeSchemeById(activeTreeSchemeId));

        // Step 2: Formula events
        document.getElementById('formulaTargetSelect')?.addEventListener('change', e => {
            syncFormulaEditor(e.target.value);
        });

        document.getElementById('formulaExprInput')?.addEventListener('input', e => {
            const target = document.getElementById('formulaTargetSelect')?.value;
            updateFormulaDepsPreview(e.target.value, target);
        });

        document.getElementById('applyFormulaNodeBtn')?.addEventListener('click', () => {
            const target = document.getElementById('formulaTargetSelect')?.value;
            const expr = document.getElementById('formulaExprInput')?.value.trim();
            if (!target) return;
            if (!expr) return showToast('请输入计算公式，例如：航线总收入 - 航线总成本', 'warn');

            try {
                const deps = engine.extractFormulaDeps(expr);
                if (deps.length === 0) return showToast('公式中至少需要包含一个已导入的指标名称', 'warn');
                if (deps.includes(target) || engine.wouldCreateCycle(target, deps)) {
                    return showToast('公式存在循环引用，请修改后重试', 'error');
                }
                engine.evalFormula(expr, engine.getBaseValues());
                const prevPol = engine.nodes[target]?.polarity || (engine.isNegativeMetric(target) ? 'negative' : 'positive');
                engine.nodes[target] = carryNodeMeta(target, { type: 'formula', formula: expr, polarity: prevPol });
                setTreeDirty(true);
                syncActiveDatasetState();
                renderTreeStep2(target);
                const reachable = engine.getReachableCols(engine.northStarCol).includes(target);
                if (reachable) {
                    showToast(`已应用「${target}」计算公式`, 'success');
                } else {
                    showToast(`已保存「${target}」公式；它尚未接入北极星树，待上层指标引用后会自动显示（先配公式或先拟合都可以）`, 'warn');
                }
            } catch (err) {
                showToast(`公式有误：${err.message}`, 'error');
            }
        });

        document.getElementById('applyFormulaLeafBtn')?.addEventListener('click', () => {
            const target = document.getElementById('formulaTargetSelect')?.value;
            if (!target) return;
            const prevPol = engine.nodes[target]?.polarity || (engine.isNegativeMetric(target) ? 'negative' : 'positive');
            engine.nodes[target] = carryNodeMeta(target, { type: 'leaf', polarity: prevPol });
            setTreeDirty(true);
            syncActiveDatasetState();
            renderTreeStep2(target);
            showToast(`已将「${target}」重置为底层输入项`, 'info');
        });

        // Step 3: Fitting events
        document.getElementById('fitTargetSelect')?.addEventListener('change', e => {
            lastFitTargetCol = e.target.value;
            syncFitEditor(e.target.value);
        });

        document.getElementById('runFitPreviewBtn')?.addEventListener('click', () => {
            const target = document.getElementById('fitTargetSelect')?.value;
            if (!target) return;
            lastFitTargetCol = target;
            const checked = fitDraftFeatures[target] !== undefined
                ? [...fitDraftFeatures[target]]
                : [...fitFeatureState.values];
            fitDraftFeatures[target] = checked;
            const splitRatio = Number(document.getElementById('fitSplitRatioSelect')?.value || 0.8);

            try {
                const fit = engine.fitAuto(target, checked, splitRatio);
                pendingFitResult = fit;
                renderFitCandidatesGrid(fit, target, checked);
            } catch (err) {
                showToast(`拟合失败：${err.message}`, 'error');
            }
        });

        document.getElementById('applyFitLeafBtn')?.addEventListener('click', () => {
            const target = document.getElementById('fitTargetSelect')?.value;
            if (!target) return;
            const prevPol = engine.nodes[target]?.polarity || (engine.isNegativeMetric(target) ? 'negative' : 'positive');
            engine.nodes[target] = carryNodeMeta(target, { type: 'leaf', polarity: prevPol });
            pendingFitResult = null;
            delete fitDraftFeatures[target];
            setTreeDirty(true);
            syncActiveDatasetState();
            renderTreeStep3(target);
            showToast(`已清除「${target}」的拟合关系`, 'info');
        });
    }

    function disposeFitCandidateCharts() {
        Object.keys(chartInstances).forEach(k => {
            if (k.startsWith('fitCand_') && chartInstances[k]) {
                chartInstances[k].dispose();
                delete chartInstances[k];
            }
        });
    }

    function renderTreeStep1() {
        const dsSel = document.getElementById('treeStepDatasetSelect');
        if (dsSel) {
            const sortedDs = [...datasets].sort((a, b) => timeValue(b.updatedAt) - timeValue(a.updatedAt));
            dsSel.innerHTML = sortedDs.map(d =>
                `<option value="${d.id}" ${d.id === activeDatasetId ? 'selected' : ''}>${d.name}（${d.rows.length} 期）</option>`
            ).join('');
        }
        const nameInput = document.getElementById('treeStepSchemeNameInput');
        const curScheme = treeSchemes.find(t => t.id === activeTreeSchemeId);
        if (nameInput) nameInput.value = curScheme ? curScheme.name : '';

        const nsSel = document.getElementById('treeNorthStarSelect');
        if (nsSel) {
            nsSel.innerHTML = engine.columns.map(c =>
                `<option value="${c.name}" ${c.name === engine.northStarCol ? 'selected' : ''}>${c.name}</option>`
            ).join('');
        }
        renderAllTreeSchemeSelectors();
        setTreeMode(currentTreeMode);

        renderMetricMetaTable('polarityConfigTableBody', false, true);
    }

    // 数据集级指标口径：业务方向 / 统计口径 / 单位备注（所有体系方案共用）
    function updateDatasetMetricMeta(col, patch) {
        const ds = datasets.find(d => d.id === activeDatasetId);
        if (!ds) return;
        ds.columnMeta = ds.columnMeta || {};
        ds.columnMeta[col] = { ...(ds.columnMeta[col] || {}), ...patch };
        engine.metricMeta = JSON.parse(JSON.stringify(ds.columnMeta));
        persistDatasets();
    }

    // 保存数据概览中的口径草稿，保存后才对指标体系生效
    function saveDatasetMetaDraft() {
        if (!metaDraft || metaDraftDsId !== activeDatasetId) {
            metaDraft = {};
            metaDraftDsId = activeDatasetId;
        }
        const ds = datasets.find(d => d.id === activeDatasetId);
        if (!ds) return;
        // 以表格当前控件值兜底收集，避免个别 change 事件未触发导致漏保存
        const tbody = document.getElementById('datasetMetaTableBody');
        if (tbody) {
            tbody.querySelectorAll('tr').forEach(tr => {
                const pol = tr.querySelector('.polarity-row-select');
                if (!pol) return;
                const col = pol.getAttribute('data-polcol');
                const agg = tr.querySelector('.agg-type-select')?.value;
                const noteInp = tr.querySelector('.polarity-note-input');
                metaDraft[col] = {
                    polarity: pol.value,
                    aggType: agg,
                    note: noteInp ? noteInp.value.trim() : ''
                };
            });
        }
        ds.columnMeta = ds.columnMeta || {};
        Object.keys(metaDraft).forEach(col => {
            ds.columnMeta[col] = { ...(ds.columnMeta[col] || {}), ...metaDraft[col] };
        });
        engine.metricMeta = JSON.parse(JSON.stringify(ds.columnMeta));
        persistDatasets();
        metaDraft = null;
        metaDraftDsId = null;
        const badge = document.getElementById('datasetMetaDirty');
        if (badge) badge.style.display = 'none';
        renderMetricMetaTable('datasetMetaTableBody', true);
        showToast('已保存口径设定，该数据集下的所有体系方案已同步', 'success');
    }

    function resetDatasetMetaDraft() {
        metaDraft = null;
        metaDraftDsId = null;
        const badge = document.getElementById('datasetMetaDirty');
        if (badge) badge.style.display = 'none';
        renderMetricMetaTable('datasetMetaTableBody', true);
        showToast('已还原到上次保存的口径', 'info');
    }

    function renderMetricMetaTable(tbodyId, useDraft = false, readOnly = false) {
        const tbody = document.getElementById(tbodyId);
        if (!tbody) return;
        if (!engine.columns.length) {
            tbody.innerHTML = '';
            return;
        }

        // 只读模式：直接渲染文本，不提供任何可编辑控件
        if (readOnly) {
            tbody.innerHTML = engine.columns.map(c => {
                const isRoot = c.name === engine.northStarCol;
                const pol = engine.getMetricPolarity(c.name);
                const polTxt = pol === 'negative' ? '负向' : (pol === 'neutral' ? '中性' : '正向');
                const aggType = engine.getAggType(c.name);
                const note = engine.getMetricNote(c.name);
                return `<tr>
                    <td style="font-weight:${isRoot ? '700' : '500'};">${isRoot ? '[北极星] ' : ''}${c.name}</td>
                    <td>${polTxt}</td>
                    <td>${aggType === 'mean' ? '均值' : '汇总（求和）'}</td>
                    <td style="color:var(--text-muted);">${note || '—'}</td>
                </tr>`;
            }).join('');
            return;
        }

        const draftActive = useDraft && metaDraft && metaDraftDsId === activeDatasetId;
        tbody.innerHTML = engine.columns.map(c => {
            const isRoot = c.name === engine.northStarCol;
            const d = draftActive ? (metaDraft[c.name] || {}) : {};
            const pol = d.polarity || engine.getMetricPolarity(c.name);
            const aggType = d.aggType || engine.getAggType(c.name);
            const note = d.note !== undefined ? d.note : engine.getMetricNote(c.name);
            return `
                <tr>
                    <td style="font-weight:${isRoot ? '700' : '500'};">${isRoot ? '[北极星] ' : ''}${c.name}</td>
                    <td>
                        <select class="modern-select polarity-row-select" data-polcol="${c.name}" style="width:100%;" ${readOnly ? 'disabled' : ''}>
                            <option value="positive" ${pol === 'positive' ? 'selected' : ''}>正向（越大越好）</option>
                            <option value="negative" ${pol === 'negative' ? 'selected' : ''}>负向（越小越好）</option>
                            <option value="neutral" ${pol === 'neutral' ? 'selected' : ''}>中性（客观参考）</option>
                        </select>
                    </td>
                    <td>
                        <select class="modern-select agg-type-select" data-aggcol="${c.name}" style="width:100%;" ${readOnly ? 'disabled' : ''}>
                            <option value="sum" ${aggType === 'sum' ? 'selected' : ''}>汇总（求和）</option>
                            <option value="mean" ${aggType === 'mean' ? 'selected' : ''}>均值</option>
                        </select>
                    </td>
                    <td>
                        <input type="text" class="modern-input polarity-note-input" data-notecol="${c.name}" value="${note}" placeholder="例如：元 / TEU / %" ${readOnly ? 'disabled' : ''}>
                    </td>
                </tr>
            `;
        }).join('');

        const applyMeta = (col, patch) => {
            if (useDraft) {
                if (metaDraftDsId !== activeDatasetId || !metaDraft) {
                    metaDraft = {};
                    metaDraftDsId = activeDatasetId;
                }
                metaDraft[col] = { ...(metaDraft[col] || {}), ...patch };
                const badge = document.getElementById('datasetMetaDirty');
                if (badge) badge.style.display = 'inline-block';
            } else {
                updateDatasetMetricMeta(col, patch);
            }
        };

        if (readOnly) return;

        tbody.querySelectorAll('.polarity-row-select').forEach(sel => {
            sel.addEventListener('change', e => {
                const col = e.target.getAttribute('data-polcol');
                if (!col) return;
                applyMeta(col, { polarity: e.target.value });
                if (!useDraft) showToast(`已更新「${col}」业务方向`, 'info');
            });
        });
        tbody.querySelectorAll('.polarity-note-input').forEach(inp => {
            inp.addEventListener('change', e => {
                const col = e.target.getAttribute('data-notecol');
                if (!col) return;
                applyMeta(col, { note: e.target.value.trim() });
            });
        });
        tbody.querySelectorAll('.agg-type-select').forEach(sel => {
            sel.addEventListener('change', e => {
                const col = e.target.getAttribute('data-aggcol');
                if (!col) return;
                applyMeta(col, { aggType: e.target.value });
                if (!useDraft) showToast(`已将「${col}」统计口径设为${e.target.value === 'mean' ? '均值' : '汇总（求和）'}`, 'info');
            });
        });
    }

    function renderTreeStep2(keepTarget) {
        const select = document.getElementById('formulaTargetSelect');
        if (!select) return;
        const prev = keepTarget || select.value || engine.northStarCol;

        select.innerHTML = '';
        engine.columns.forEach(c => {
            const opt = document.createElement('option');
            opt.value = c.name;
            const node = engine.nodes[c.name];
            const tag = c.name === engine.northStarCol ? '北极星' : (node?.type === 'formula' ? '公式' : (node?.type === 'fitted' ? '拟合' : '输入项'));
            opt.textContent = `${c.name} [${tag}]`;
            select.appendChild(opt);
        });

        select.value = engine.columns.some(c => c.name === prev) ? prev : engine.northStarCol;
        syncFormulaEditor(select.value);
        renderFormulaTreePreview();
    }

    function syncFormulaEditor(targetCol) {
        const chipsWrap = document.getElementById('formulaMetricChips');
        if (chipsWrap) {
            chipsWrap.innerHTML = '';
            engine.columns.filter(c => c.name !== targetCol).forEach(c => {
                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'metric-chip';
                chip.textContent = `+ ${c.name}`;
                chip.addEventListener('click', () => {
                    const input = document.getElementById('formulaExprInput');
                    if (input) {
                        input.value = input.value ? `${input.value} ${c.name}` : c.name;
                        updateFormulaDepsPreview(input.value, targetCol);
                        input.focus();
                    }
                });
                chipsWrap.appendChild(chip);
            });
        }

        const node = engine.nodes[targetCol] || { type: 'leaf' };
        const exprInput = document.getElementById('formulaExprInput');
        if (exprInput) {
            exprInput.value = node.type === 'formula' ? node.formula : '';
            updateFormulaDepsPreview(exprInput.value, targetCol);
        }
    }

    function renderFormulaTreePreview() {
        const container = document.getElementById('formulaTreePreview');
        if (!container) return;

        const sim = engine.evaluateTree({});
        const root = engine.northStarCol;
        const levels = buildTreeLevels(root);

        const levelNames = ['顶层 · 北极星指标', '一级分解指标', '二级分解指标', '三级分解指标', '四级分解指标'];
        const inTree = new Set(levels.flat());
        const selectedTarget = document.getElementById('formulaTargetSelect')?.value;
        let html = '';
        if (selectedTarget && engine.columns.some(c => c.name === selectedTarget) && !inTree.has(selectedTarget)) {
            html += `<div class="formula-tree-warn">
                当前编辑的「${selectedTarget}」尚未接入北极星树：为该指标配置的公式/拟合已保存，只是还没被上层指标引用。后续在上层公式中引用它之后，它会连同下级结构自动出现在树中（先配公式或先拟合均可）。
            </div>`;
        }
        levels.forEach((cols, lvlIdx) => {
            const lvlTitle = levelNames[lvlIdx] || `${lvlIdx} 级分解指标`;
            html += `<div class="tree-level-heading"><span>${lvlTitle}</span><span class="pill-badge-blue" style="font-size:10px; padding:1px 6px;">${cols.length} 项</span></div>`;
            html += `<div class="tree-grid-row">`;
            cols.forEach(col => {
                const node = engine.nodes[col] || { type: 'leaf' };
                const isRoot = col === root;
                const polTag = engine.isNegativeMetric(col) ? '负向' : (engine.getMetricPolarity(col) === 'neutral' ? '中性' : '正向');
                let badgeHtml = `<span class="pill-badge-green">输入 · ${polTag}</span>`;
                let descText = '底层输入指标';

                if (node.type === 'formula') {
                    badgeHtml = `<span class="pill-badge-blue">公式 · ${polTag}</span>`;
                    descText = `= ${node.formula}`;
                } else if (node.type === 'fitted') {
                    badgeHtml = `<span class="pill-badge-purple">拟合 R²=${(node.fit.r2 * 100).toFixed(0)}%</span>`;
                    descText = engine.formatFitEquation(node.fit);
                }

                html += `
                    <div class="tree-node-card ${isRoot ? 'root-card' : ''}" data-editcol="${col}" style="cursor:pointer;" title="点击编辑 ${col}">
                        <div class="tree-node-title">
                            <span>${isRoot ? '[北极星] ' : ''}${col}</span>
                            ${badgeHtml}
                        </div>
                        <div class="tree-node-val ${isRoot ? 'root-val' : ''}">${fmtCol(sim.values[col], col)}</div>
                        <div class="tree-node-footer" style="word-break:break-all; color:var(--text-muted);">${descText}</div>
                    </div>
                `;
            });
            html += `</div>`;
        });

        const unused = engine.columns.map(c => c.name).filter(c => !inTree.has(c));
        if (unused.length > 0) {
            const configuredUnused = unused.filter(u => {
                const n = engine.nodes[u];
                return n && (n.type === 'formula' || n.type === 'fitted');
            });
            const hint = configuredUnused.length > 0
                ? `未接入当前北极星树的指标（其中 ${configuredUnused.length} 个已配置公式/拟合，需由上层指标引用后才会显示在树中）：`
                : '未接入当前北极星树的其余指标：';
            html += `<div style="margin-top:16px; padding:12px 16px; background:var(--surface-light); border-radius:var(--radius-md); border:1px dashed var(--card-border);">
                <div style="font-size:12px; font-weight:700; color:var(--text-muted); margin-bottom:8px;">${hint}</div>
                <div style="display:flex; flex-wrap:wrap; gap:8px;">
                    ${unused.map(u => {
                        const n = engine.nodes[u];
                        const tag = n?.type === 'formula' ? ' · 已配公式' : (n?.type === 'fitted' ? ' · 已配拟合' : '');
                        return `<span class="metric-chip" data-editcol="${u}">${u} (${fmt(sim.values[u])})${tag}</span>`;
                    }).join('')}
                </div>
            </div>`;
        }

        container.innerHTML = html;
        container.querySelectorAll('[data-editcol]').forEach(el => {
            el.addEventListener('click', () => {
                const col = el.getAttribute('data-editcol');
                const sel = document.getElementById('formulaTargetSelect');
                if (sel) {
                    sel.value = col;
                    syncFormulaEditor(col);
                }
            });
        });
    }

    function renderTreeStep3(keepTarget) {
        const select = document.getElementById('fitTargetSelect');
        if (!select) return;
        const prev = keepTarget || lastFitTargetCol || select.value || engine.northStarCol;

        select.innerHTML = '';
        engine.columns.forEach(c => {
            const opt = document.createElement('option');
            opt.value = c.name;
            const node = engine.nodes[c.name];
            const tag = c.name === engine.northStarCol ? '北极星' : (node?.type === 'formula' ? '公式' : (node?.type === 'fitted' ? '拟合' : '输入项'));
            opt.textContent = `${c.name} [${tag}]`;
            select.appendChild(opt);
        });

        select.value = engine.columns.some(c => c.name === prev) ? prev : engine.northStarCol;
        syncFitEditor(select.value);
    }

    // 影响因素下拉多选：已选数量提示
    let fitFeatureState = { values: [], total: 0 };
    function updateFitFeatureSummary(values, total) {
        if (Array.isArray(values)) fitFeatureState.values = values.slice();
        if (typeof total === 'number') fitFeatureState.total = total;
        const sumEl = document.getElementById('fitFeatureSelectedSummary');
        if (!sumEl) return;
        sumEl.textContent = `已选 ${fitFeatureState.values.length} / ${fitFeatureState.total} 个`;
        sumEl.title = fitFeatureState.values.length > 0
            ? fitFeatureState.values.join('、')
            : '尚未选择影响因素';
    }

    function syncFitEditor(targetCol) {
        pendingFitResult = null;
        disposeFitCandidateCharts();

        const ddHost = document.getElementById('fitFeaturesDropdown');
        const node = engine.nodes[targetCol] || { type: 'leaf' };
        const selectedFeatures = (node.type === 'fitted' && node.fit)
            ? node.fit.featureCols
            : (fitDraftFeatures[targetCol] || []);

        if (ddHost) {
            const corrs = engine.computeCorrelations(targetCol);
            const opts = corrs.map(item => {
                const rSign = item.r >= 0 ? '+' : '';
                return {
                    value: item.name,
                    label: `${item.name}（r=${rSign}${item.r.toFixed(2)}）`,
                    title: `${item.name} 与 ${targetCol} 的相关系数 r=${rSign}${item.r.toFixed(2)}`
                };
            });
            const validSelected = selectedFeatures.filter(n => opts.some(o => o.value === n));
            createMultiSelectDropdown({
                containerId: 'fitFeaturesDropdown',
                options: opts,
                initialValues: validSelected,
                placeholder: '请选择影响因素（可多选）',
                emptyText: '未选择影响因素',
                onChange: vals => {
                    fitDraftFeatures[targetCol] = vals.slice();
                    updateFitFeatureSummary(vals, opts.length);
                }
            });
            fitFeatureState.values = validSelected.slice();
            fitFeatureState.total = opts.length;
            updateFitFeatureSummary();
        }

        renderAppliedFittedSummary(targetCol);

        const sec = document.getElementById('fitCandidatesSection');
        if (node.type === 'fitted' && node.fit) {
            pendingFitResult = node.fit;
            renderFitCandidatesGrid(node.fit, targetCol, node.fit.featureCols);
        } else if (sec) {
            sec.style.display = 'none';
        }
    }

    function renderAppliedFittedSummary(targetCol) {
        const box = document.getElementById('appliedFittedSummary');
        if (!box) return;
        const node = engine.nodes[targetCol];
        const labels = {
            linear: '线性回归',
            ridge: '岭回归 (抗共线性)',
            poly2_multi: '多元二次多项式',
            sqrt_multi: '多元平方根 (边际递减)',
            interact_multi: '多元交互效应回归',
            power_multi: '多元幂律 (弹性模型)',
            exp_multi: '多元指数回归',
            poly2: '二次多项式',
            poly3: '三次多项式',
            asinh: '反双曲正弦曲线',
            signed_sqrt: '符号平方根曲线',
            power: '幂律函数',
            exp: '指数函数',
            log: '对数函数'
        };
        if (node && node.type === 'fitted' && node.fit) {
            const f = node.fit;
            const lbl = labels[f.fitType] || f.fitType;
            box.innerHTML = `
                <div style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px;">
                    <div>
                        <span class="pill-badge-purple" style="margin-right:8px;">已采纳方案 · ${lbl}</span>
                        <strong style="font-size:13px; color:var(--text-primary);">${engine.formatFitEquation(f)}</strong>
                    </div>
                    <div style="display:flex; gap:10px; font-size:12px; color:var(--text-muted);">
                        <span>R² = ${(f.r2 * 100).toFixed(1)}%</span>
                        <span>RMSE ≈ ±${fmt(f.rse, 2)}</span>
                        <span>自变量：${(f.featureCols || []).join('、')}</span>
                    </div>
                </div>
            `;
        } else if (node && node.type === 'formula') {
            box.innerHTML = `<span style="color:var(--text-muted); font-size:12.5px;">「${targetCol}」当前已配置为确定性公式（<code>${node.formula}</code>）；若需改用拟合方程，可在上方勾选自变量计算并选用方案覆盖。</span>`;
        } else {
            box.innerHTML = `<span style="color:var(--text-muted); font-size:12.5px;">「${targetCol}」尚未采纳拟合方程，请在上方勾选影响因素并点击「开始拟合计算」。</span>`;
        }
    }

    // 拟合指标分级（用于卡片数值着色）：green=好 / orange=一般 / red=偏弱
    function fitMetricClass(kind, v) {
        if (v === null || v === undefined || !isFinite(v)) return '';
        if (kind === 'r2') return v >= 0.8 ? 'metric-good' : (v >= 0.6 ? 'metric-mid' : 'metric-weak');
        if (kind === 'testR2') return v >= 0.6 ? 'metric-good' : (v >= 0 ? 'metric-mid' : 'metric-weak');
        if (kind === 'mape') return v <= 10 ? 'metric-good' : (v <= 20 ? 'metric-mid' : 'metric-weak');
        if (kind === 'rmsePct') return v <= 10 ? 'metric-good' : (v <= 25 ? 'metric-mid' : 'metric-weak');
        return '';
    }

    // 展示未参与对比的拟合形式及原因（样本不足 / 数学前提不满足 / 求解失败）
    function renderFitRejectedNote(fit) {
        const el = document.getElementById('fitRejectedNote');
        if (!el) return;
        const labels = {
            linear: '线性回归', ridge: '岭回归', poly2: '二次多项式', poly3: '三次多项式',
            asinh: '反双曲正弦', signed_sqrt: '符号平方根', power: '幂律函数', exp: '指数函数', log: '对数函数',
            poly2_multi: '多元二次多项式', sqrt_multi: '多元平方根', interact_multi: '多元交互效应',
            power_multi: '多元幂律', exp_multi: '多元指数'
        };
        const rejected = Array.isArray(fit.rejected) ? fit.rejected : [];
        if (rejected.length === 0) {
            el.style.display = 'none';
            el.innerHTML = '';
            return;
        }
        const featureCnt = (fit.featureCols || []).length;
        const multiOnlyNote = featureCnt <= 1
            ? '<div style="margin-top:3px; opacity:0.85;">另：岭回归、多元二次多项式、多元交互效应需要勾选 ≥2 个影响因素，当前仅选了 1 个，故不参与本次对比。</div>'
            : '';
        el.style.display = 'block';
        el.innerHTML = `<div class="fit-rejected-title">未参与本次对比的拟合形式（${rejected.length} 种，已自动跳过）</div>` +
            `<div>系统内置 6 类回归方法（单因素下展开为 8 种函数形式），只有满足数学前提且样本足够的才会参与对比：</div>` +
            rejected.map(r => `<span class="fit-rejected-item"><b>${labels[r.fitType] || r.fitType}</b>：${r.reason}</span>`).join('') +
            multiOnlyNote;
    }

    function renderFitCandidatesGrid(fit, targetCol, featureCols) {
        disposeFitCandidateCharts();
        const sec = document.getElementById('fitCandidatesSection');
        const titleEl = document.getElementById('fitCandidatesTitle');
        const subEl = document.getElementById('fitCandidatesSub');
        const grid = document.getElementById('fitCandidatesGrid');
        if (!sec || !grid) return;
        renderFitRejectedNote(fit);

        const algoDesc = {
            linear: '等比例线性关系，可解释性最强，适合稳定线性驱动',
            ridge: '加入 L2 正则惩罚，抗多重共线性、防系数震荡过拟合',
            poly2_multi: '含各因素平方项，捕捉非线性弯曲与拐点效应',
            sqrt_multi: '平方根变换（支持负/零值），刻画规模边际递减规律',
            interact_multi: '加入主因素乘积交互项，捕捉协同放大或抵消效应',
            power_multi: '双对数弹性模型（需全正），系数即弹性百分比变化',
            exp_multi: '指数增长模型（需 Y>0），适合复利增长或加速扩散',
            poly2: '二次抛物线，适合单因素存在拐点或极值的场景',
            poly3: '三次 S 型曲线，适合多拐点但需关注测试集防过拟合',
            asinh: '反双曲正弦曲线（支持负/零值），平滑刻画边际收敛',
            signed_sqrt: '符号平方根曲线（支持负/零值），刻画收益/成本边际递减',
            power: '幂律弹性曲线（需 X,Y>0），适合规模效应与弹性分析',
            exp: '指数曲线（需 Y>0），适合复利增长或指数衰减规律',
            log: '对数曲线（需 X>0），适合前期增长快、后期趋于饱和'
        };
        const cands = (Array.isArray(fit.candidates) && fit.candidates.length > 0) ? fit.candidates : [fit];
        const labels = {
            linear: featureCols.length > 1 ? '多元线性回归' : '线性回归',
            ridge: '岭回归 (抗共线性)',
            poly2_multi: '多元二次多项式',
            sqrt_multi: '多元平方根 (边际递减)',
            interact_multi: '多元交互效应回归',
            power_multi: '多元幂律 (弹性模型)',
            exp_multi: '多元指数回归',
            poly2: '二次多项式',
            poly3: '三次多项式',
            asinh: '反双曲正弦曲线',
            signed_sqrt: '符号平方根曲线',
            power: '幂律函数',
            exp: '指数函数',
            log: '对数函数'
        };

        sec.style.display = 'block';
        if (titleEl) titleEl.textContent = `${targetCol} — 多模型拟合方案对比（共 ${cands.length} 种）`;
        const hasTest = cands[0] && cands[0].testCount > 0;
        const trainN = cands[0]?.trainCount || 0;
        const testN = cands[0]?.testCount || 0;
        if (subEl) {
            const splitInfo = hasTest
                ? `训练集 ${trainN} 期（拟合参数） · 测试集 ${testN} 期（验证样本外预测精度，按测试集 RMSE 最小推荐）`
                : `全量数据拟合（未划分测试集），按 AICc 排序`;
            let extra = '';
            if (/效益|利润|毛利|净利/.test(targetCol) && (featureCols || []).length <= 1) {
                extra += '；利润型指标通常受收入与成本双向影响，单因素只能解释一部分波动，建议改用「收入 − 成本」公式或同时选择收入、成本类因素';
            }
            if (hasTest) {
                const allNeg = cands.every(c => isFinite(c.testR2) && c.testR2 < 0);
                if (allNeg) {
                    extra = '；当前所有候选的测试 R² 均为负，说明样本外预测普遍不如直接取测试集均值，建议增加样本或更换影响因素后再拟合';
                } else if (testN < 8) {
                    extra = `；测试集仅 ${testN} 期，R² 波动较大，请结合 RMSE / MAPE 综合判断`;
                }
            }
            subEl.textContent = `${splitInfo}；求解前已自动标准化并反标准化还原${extra}`;
        }

        const savedNode = engine.nodes[targetCol];
        const savedFitType = (savedNode?.type === 'fitted' && savedNode.fit) ? savedNode.fit.fitType : null;
        const savedFeaturesKey = (savedNode?.type === 'fitted' && savedNode.fit) ? (savedNode.fit.featureCols || []).join('|') : '';
        const currFeaturesKey = (featureCols || []).join('|');

        const hasNum = v => v !== null && v !== undefined && isFinite(v);
        const targetMean = Math.abs(engine.columns.find(x => x.name === targetCol)?.mean || 0);

        const rowsHtml = cands.map((c, idx) => {
            const isRec = c.isRecommended || idx === 0;
            const isAdopted = savedFitType === c.fitType && savedFeaturesKey === currFeaturesKey;
            const label = labels[c.fitType] || c.fitType;
            const adjR2 = c.adjR2 !== undefined ? c.adjR2 : c.r2;
            const outWarn = (c.testCount > 0 && hasNum(c.testR2) && c.testR2 < 0)
                ? '<span class="pill-badge-warn" title="R² 为负表示预测误差比直接使用测试集均值还大">样本外弱于均值</span>'
                : '';
            const recBadge = isRec ? `<span class="pill-badge-green">${c.testCount > 0 ? '测试集最优' : 'AICc 推荐'}</span>` : '';
            const testR2Txt = (!hasNum(c.testR2) || c.testR2 === -999)
                ? '—'
                : (c.testR2 <= -1 ? '≤ -100%' : `${(c.testR2 * 100).toFixed(1)}%`);
            const testRmseTxt = hasNum(c.testRmse) ? fmt(c.testRmse, 2) : '—';
            const testMapeTxt = hasNum(c.testMape) ? `${c.testMape.toFixed(1)}%` : '—';
            const testRmsePct = (targetMean > 1e-9 && hasNum(c.testRmse)) ? (c.testRmse / targetMean) * 100 : null;
            const rsePct = (targetMean > 1e-9 && hasNum(c.rse)) ? (c.rse / targetMean) * 100 : null;
            const metricCells = c.testCount > 0
                ? `<td class="tabular-num"><strong class="${fitMetricClass('r2', c.r2)}">${(c.r2 * 100).toFixed(1)}%</strong></td>
                   <td class="tabular-num"><strong class="${fitMetricClass('testR2', c.testR2)}">${testR2Txt}</strong></td>
                   <td class="tabular-num"><strong class="${fitMetricClass('rmsePct', testRmsePct)}" title="${testRmsePct !== null ? `约占目标均值 ${testRmsePct.toFixed(1)}%` : ''}">${testRmseTxt}</strong></td>
                   <td class="tabular-num"><strong class="${fitMetricClass('mape', c.testMape)}">${testMapeTxt}</strong></td>`
                : `<td class="tabular-num"><strong class="${fitMetricClass('r2', c.r2)}">${(c.r2 * 100).toFixed(1)}%</strong></td>
                   <td class="tabular-num"><strong class="${fitMetricClass('r2', adjR2)}">${(adjR2 * 100).toFixed(1)}%</strong></td>
                   <td class="tabular-num"><strong class="${fitMetricClass('rmsePct', rsePct)}" title="${rsePct !== null ? `约占目标均值 ${rsePct.toFixed(1)}%` : ''}">${fmt(c.rse, 2)}</strong></td>
                   <td class="tabular-num">${fmt(c.aic, 1)}</td>`;
            const eq = engine.formatFitEquation(c);
            return `<tr class="fit-summary-row ${isRec ? 'recommended' : ''} ${isAdopted ? 'adopted' : ''}" data-candidx="${idx}">
                <td class="fit-row-mark"><span></span></td>
                <td class="fit-scheme-cell"><b>${label}</b><div class="fit-scheme-badges">${recBadge}${outWarn}${isAdopted ? '<span class="pill-badge-purple">当前已采纳</span>' : ''}</div></td>
                <td class="fit-eq-cell" title="${eq}"><code>${eq}</code></td>
                ${metricCells}
                <td><button type="button" class="aux-action-btn fit-adopt-btn" data-candidx="${idx}" style="padding:3px 9px; font-size:11px; white-space:nowrap;">${isAdopted ? '已采纳' : '选用'}</button></td>
            </tr>`;
        }).join('');

        const metricHeader = hasTest
            ? '<th class="tabular-num">训练 R²</th><th class="tabular-num">测试 R²</th><th class="tabular-num">测试 RMSE</th><th class="tabular-num">测试 MAPE</th>'
            : '<th class="tabular-num">样本内 R²</th><th class="tabular-num">调整 R²</th><th class="tabular-num">RMSE</th><th class="tabular-num">AICc</th>';

        grid.innerHTML = `
            <div class="fit-summary-table-wrap">
                <table class="studio-table fit-summary-table">
                    <thead>
                        <tr>
                            <th style="width:30px;"></th>
                            <th>方案</th>
                            <th>拟合方程</th>
                            ${metricHeader}
                            <th style="width:88px;">操作</th>
                        </tr>
                    </thead>
                    <tbody>${rowsHtml}</tbody>
                </table>
            </div>
            <div class="fit-chart-pair">
                <div class="fit-chart-box">
                    <div class="fit-chart-box-title">实际值 vs 拟合曲线</div>
                    <div id="fitChartCurve" class="fit-chart-canvas"></div>
                </div>
                <div class="fit-chart-box">
                    <div class="fit-chart-box-title">散点回归对比</div>
                    <div id="fitChartScatter" class="fit-chart-canvas"></div>
                </div>
            </div>
        `;

        // Render mini charts for every candidate simultaneously (default: Actual vs Fitted curve with Train/Test shading)
        const valid = engine.rawData.filter(r =>
            typeof r[targetCol] === 'number' && !isNaN(r[targetCol]) &&
            featureCols.every(f => typeof r[f] === 'number' && !isNaN(r[f]))
        );
        const splitIdx = hasTest ? trainN : valid.length;
        const trainValid = valid.slice(0, splitIdx);
        const testValid = valid.slice(splitIdx);

        const renderCandChart = (cand, idx, chartMode) => {
            const domId = chartMode === 'curve' ? 'fitChartCurve' : 'fitChartScatter';
            const chartKey = `fitCand_${chartMode}`;
            const dom = document.getElementById(domId);
            if (!dom || typeof echarts === 'undefined') return;
            if (chartInstances[chartKey]) {
                chartInstances[chartKey].dispose();
            }
            const chart = initThemedChart(dom);
            chartInstances[chartKey] = chart;

            if (chartMode === 'curve') {
                const xLabels = valid.map((r, i) => (engine.timeCol && r[engine.timeCol] !== undefined) ? String(r[engine.timeCol]) : `第${i + 1}期`);
                const actualData = valid.map(r => r[targetCol]);
                const fittedData = valid.map(r => {
                    const fv = {};
                    featureCols.forEach(f => { fv[f] = r[f]; });
                    const yp = engine.predictFitted(cand, fv);
                    return isFinite(yp) ? Number(yp.toFixed(2)) : null;
                });
                const fittedSeries = {
                    name: '拟合值',
                    type: 'line',
                    data: fittedData,
                    showSymbol: valid.length <= 30,
                    symbolSize: 4,
                    smooth: false,
                    lineStyle: { color: '#dc2626', width: 1.8, type: 'dashed' },
                    itemStyle: { color: '#dc2626' }
                };
                if (hasTest && splitIdx < valid.length) {
                    fittedSeries.markLine = {
                        symbol: ['none', 'none'],
                        silent: true,
                        lineStyle: { color: '#d97706', width: 1.5, type: 'dashed' },
                        label: {
                            show: true,
                            position: 'insideEndTop',
                            formatter: '测试集起点',
                            fontSize: 10,
                            color: '#b45309',
                            backgroundColor: 'rgba(255,255,255,0.85)',
                            padding: [2, 4]
                        },
                        data: [{ xAxis: xLabels[splitIdx] }]
                    };
                    fittedSeries.markArea = {
                        silent: true,
                        itemStyle: { color: 'rgba(245, 158, 11, 0.12)' },
                        label: { show: true, position: 'insideTop', formatter: '测试集', fontSize: 10, color: '#b45309' },
                        data: [[{ xAxis: xLabels[splitIdx] }, { xAxis: xLabels[valid.length - 1] }]]
                    };
                }
                chart.setOption({
                    tooltip: { trigger: 'axis', confine: true },
                    legend: { top: 0, textStyle: { fontSize: 10 }, itemWidth: 12, itemHeight: 6 },
                    grid: { left: 46, right: 14, top: 24, bottom: 24 },
                    xAxis: { type: 'category', data: xLabels, axisLabel: { fontSize: 10, color: '#64748B', hideOverlap: true }, splitLine: { show: false } },
                    yAxis: { type: 'value', scale: true, axisLabel: { fontSize: 10, color: '#64748B' }, splitLine: { lineStyle: { color: '#F1F5F9' } } },
                    series: [
                        {
                            name: '实际值',
                            type: 'line',
                            data: actualData,
                            showSymbol: valid.length <= 30,
                            symbolSize: 4,
                            smooth: false,
                            lineStyle: { color: '#1a3c5e', width: 1.8 },
                            itemStyle: { color: '#1a3c5e' }
                        },
                        fittedSeries
                    ]
                }, true);
                return;
            }

            if (featureCols.length === 1) {
                const xCol = featureCols[0];
                const trainPts = trainValid.map(r => [r[xCol], r[targetCol]]);
                const testPts = testValid.map(r => [r[xCol], r[targetCol]]);
                const allXs = valid.map(r => r[xCol]).sort((a, b) => a - b);
                const minX = allXs[0], maxX = allXs[allXs.length - 1];
                const curve = [];
                for (let i = 0; i <= 50; i++) {
                    const x = minX + (maxX - minX) * i / 50;
                    const yPred = engine.predictFitted(cand, { [xCol]: x });
                    if (isFinite(yPred)) {
                        curve.push([Number(x.toFixed(4)), Number(yPred.toFixed(2))]);
                    }
                }
                const seriesList = [
                    { name: '训练集', type: 'scatter', data: trainPts, symbolSize: 5, itemStyle: { color: '#1a3c5e' } },
                    { name: '拟合曲线', type: 'line', data: curve, showSymbol: false, smooth: true, lineStyle: { color: '#dc2626', width: 2 } }
                ];
                if (testPts.length > 0) {
                    seriesList.splice(1, 0, { name: '测试集', type: 'scatter', data: testPts, symbolSize: 6, itemStyle: { color: '#f59e0b' } });
                }
                chart.setOption({
                    tooltip: { trigger: 'item', confine: true },
                    legend: { top: 0, textStyle: { fontSize: 10 }, itemWidth: 10, itemHeight: 6 },
                    grid: { left: 44, right: 14, top: 24, bottom: 22 },
                    xAxis: { type: 'value', scale: true, axisLabel: { fontSize: 10, color: '#64748B' }, splitLine: { lineStyle: { color: '#F1F5F9' } } },
                    yAxis: { type: 'value', scale: true, axisLabel: { fontSize: 10, color: '#64748B' }, splitLine: { lineStyle: { color: '#F1F5F9' } } },
                    series: seriesList
                }, true);
            } else {
                const toPredPts = rows => rows.map(r => {
                    const fv = {};
                    featureCols.forEach(f => { fv[f] = r[f]; });
                    const yp = engine.predictFitted(cand, fv);
                    return [r[targetCol], isFinite(yp) ? Number(yp.toFixed(2)) : null];
                });
                const trainPred = toPredPts(trainValid);
                const testPred = toPredPts(testValid);
                const all = [...trainPred, ...testPred].map(p => p[1]).filter(v => typeof v === 'number' && isFinite(v));
                const minV = all.length > 0 ? Math.min(...all) : 0;
                const maxV = all.length > 0 ? Math.max(...all) : 1;
                const pad = (maxV - minV) * 0.1 || 1;
                const lo = minV - pad, hi = maxV + pad;
                const seriesList = [
                    { name: '训练集', type: 'scatter', data: trainPred, symbolSize: 5, itemStyle: { color: '#1a3c5e' } },
                    { name: '理想线', type: 'line', data: [[lo, lo], [hi, hi]], showSymbol: false, lineStyle: { color: '#94a3b8', width: 1.5, type: 'dashed' } }
                ];
                if (testPred.length > 0) {
                    seriesList.splice(1, 0, { name: '测试集', type: 'scatter', data: testPred, symbolSize: 6, itemStyle: { color: '#f59e0b' } });
                }
                chart.setOption({
                    tooltip: { trigger: 'item', confine: true },
                    legend: { top: 0, textStyle: { fontSize: 10 }, itemWidth: 10, itemHeight: 6 },
                    grid: { left: 44, right: 14, top: 24, bottom: 22 },
                    xAxis: { type: 'value', scale: true, axisLabel: { fontSize: 10, color: '#64748B' }, splitLine: { lineStyle: { color: '#F1F5F9' } } },
                    yAxis: { type: 'value', scale: true, axisLabel: { fontSize: 10, color: '#64748B' }, splitLine: { lineStyle: { color: '#F1F5F9' } } },
                    series: seriesList
                }, true);
            }
        };

        const setSelectedRow = idx => {
            grid.querySelectorAll('tr.fit-summary-row').forEach(tr => {
                tr.classList.toggle('selected', Number(tr.getAttribute('data-candidx')) === idx);
            });
        };

        let selectedIdx = cands.findIndex(c => c.isRecommended);
        if (selectedIdx < 0) selectedIdx = 0;

        const renderSelectedCandidate = idx => {
            setSelectedRow(idx);
            const cand = cands[idx];
            if (!cand || typeof echarts === 'undefined' || valid.length === 0) return;
            renderCandChart(cand, idx, 'curve');
            renderCandChart(cand, idx, 'scatter');
            setTimeout(() => {
                chartInstances.fitCand_curve?.resize();
                chartInstances.fitCand_scatter?.resize();
            }, 30);
        };
        renderSelectedCandidate(selectedIdx);

        grid.querySelectorAll('tr.fit-summary-row').forEach(tr => {
            tr.addEventListener('click', () => {
                renderSelectedCandidate(Number(tr.getAttribute('data-candidx')));
            });
        });

        grid.querySelectorAll('.fit-adopt-btn').forEach(btn => {
            btn.addEventListener('click', e => {
                e.stopPropagation();
                const idx = Number(btn.getAttribute('data-candidx'));
                const cand = cands[idx];
                if (!cand) return;
                if (engine.wouldCreateCycle(targetCol, cand.featureCols)) {
                    return showToast('所选影响因素会导致循环依赖，请取消部分因素后重试', 'error');
                }
                const recCand = cands.find(x => x.isRecommended) || cands[0];
                const label = labels[cand.fitType] || cand.fitType;
                const recLabel = labels[recCand.fitType] || recCand.fitType;
                const chosenFit = {
                    ...cand,
                    candidates: cands,
                    diagnosis: cand.fitType === recCand.fitType
                        ? `已采纳 AICc 推荐方案「${label}」（R²=${(cand.r2 * 100).toFixed(1)}%）。`
                        : `已自主选用「${label}」（R²=${(cand.r2 * 100).toFixed(1)}%）；AICc 推荐为「${recLabel}」。`
                };
                const prevPol = engine.nodes[targetCol]?.polarity || (engine.isNegativeMetric(targetCol) ? 'negative' : 'positive');
                engine.nodes[targetCol] = carryNodeMeta(targetCol, { type: 'fitted', fit: chosenFit, polarity: prevPol });
                pendingFitResult = chosenFit;
                setTreeDirty(true);
                syncActiveDatasetState();
                renderAppliedFittedSummary(targetCol);
                renderFitCandidatesGrid(chosenFit, targetCol, featureCols);
                const reachable = engine.getReachableCols(engine.northStarCol).includes(targetCol);
                if (reachable) {
                    showToast(`已采纳「${targetCol}」的 ${label} 拟合方案`, 'success');
                } else {
                    showToast(`已保存「${targetCol}」的 ${label} 拟合方案；该指标尚未接入北极星树，后续被上层公式引用后会自动显示`, 'warn');
                }
            });
        });
    }

    function renderTreeStep4() {
        renderCompassView();
        renderBacktestPanel();
        setTimeout(() => {
            chartInstances.compass?.resize();
            chartInstances.backtest?.resize();
        }, 60);
    }

    function renderBacktestPanel() {
        const sec = document.getElementById('backtestSection');
        const badges = document.getElementById('backtestSummaryBadges');
        const dom = document.getElementById('chartBacktest');
        const detailTbl = document.getElementById('backtestDetailTable');
        if (!sec || !dom) return;

        // 纯公式模式无需历史回测检验
        if (currentTreeMode === 'formula') {
            sec.style.display = 'none';
            if (chartInstances.backtest) { chartInstances.backtest.dispose(); delete chartInstances.backtest; }
            return;
        }

        const bt = engine.evaluateBacktest();
        if (bt.validCount === 0) {
            sec.style.display = 'none';
            if (chartInstances.backtest) { chartInstances.backtest.dispose(); delete chartInstances.backtest; }
            return;
        }

        sec.style.display = 'block';
        if (badges) {
            const mapeCls = bt.mape <= 5 ? 'pill-badge-green' : 'pill-badge-blue';
            badges.innerHTML = `
                <span class="${mapeCls}">平均误差 MAPE: ${bt.mape.toFixed(2)}%</span>
                <span class="pill-badge-purple">整体 R²: ${(bt.r2 * 100).toFixed(1)}%</span>
                <span class="pill-badge-blue">${bt.validCount} 期回测</span>
            `;
        }

        if (typeof echarts !== 'undefined') {
            if (!chartInstances.backtest) chartInstances.backtest = initThemedChart(dom);
            chartInstances.backtest.setOption({
                tooltip: { trigger: 'axis' },
                legend: { data: ['历史真实值', '模型回测值'], top: 2, textStyle: { fontSize: 11 } },
                grid: { left: 54, right: 20, top: 34, bottom: 28 },
                xAxis: {
                    type: 'category',
                    data: bt.points.map(p => p.label),
                    axisLabel: { color: '#64748B', fontSize: 11, hideOverlap: true },
                    axisLine: { lineStyle: { color: '#E2E8F0' } }
                },
                yAxis: {
                    type: 'value',
                    scale: true,
                    splitLine: { lineStyle: { color: '#F1F5F9' } },
                    axisLabel: { color: '#64748B', fontSize: 11 }
                },
                series: [
                    { name: '历史真实值', type: 'line', data: bt.points.map(p => Number(p.actual.toFixed(2))), smooth: true, lineStyle: { color: '#1a3c5e', width: 2.2 }, itemStyle: { color: '#1a3c5e' } },
                    { name: '模型回测值', type: 'line', data: bt.points.map(p => Number(p.predicted.toFixed(2))), smooth: true, lineStyle: { color: '#6d28d9', width: 2, type: 'dashed' }, itemStyle: { color: '#6d28d9' } }
                ]
            }, true);
            setTimeout(() => chartInstances.backtest?.resize(), 30);
        }

        if (detailTbl) {
            let html = `<thead><tr><th>周期</th><th>历史真实值</th><th>模型回测值</th><th>绝对误差</th><th>相对误差</th></tr></thead><tbody>`;
            bt.points.forEach(p => {
                const rel = Math.abs(p.actual) > 1e-6 ? (Math.abs(p.error / p.actual) * 100).toFixed(2) + '%' : '-';
                html += `<tr>
                    <td>${p.label}</td>
                    <td>${fmt(p.actual, 2)}</td>
                    <td>${fmt(p.predicted, 2)}</td>
                    <td>${p.error >= 0 ? '+' : ''}${fmt(p.error, 2)}</td>
                    <td>${rel}</td>
                </tr>`;
            });
            html += '</tbody>';
            detailTbl.innerHTML = html;
        }
    }

    // 2.3 经营罗盘视图（参考经营罗盘截图）
    let compassOrient = 'LR';

    function renderCompassView() {
        renderAllTreeSchemeSelectors();
        const dom = document.getElementById('compassCanvasChart');
        if (!dom || engine.columns.length === 0 || typeof echarts === 'undefined') return;

        if (chartInstances.compass) {
            chartInstances.compass.dispose();
            delete chartInstances.compass;
        }
        chartInstances.compass = initThemedChart(dom);

        const base = engine.evaluateTree({});
        const sim = engine.evaluateTree(leafOverrides);
        const root = engine.northStarCol;
        const bt = engine.evaluateBacktest();
        // 纯公式模式：校验历史数据是否按公式闭环（逐期代入底层真实值应还原北极星真实值）。
        // 阈值采用“最大相对误差百分比”，可解释为：容忍数据四舍五入/录入产生的尾差。
        let maxRelErrPct = 0;
        if (bt.validCount > 0) {
            bt.points.forEach(p => {
                if (Math.abs(p.actual) > 1e-9) {
                    maxRelErrPct = Math.max(maxRelErrPct, Math.abs(p.error / p.actual) * 100);
                }
            });
        }
        const loopClosed = bt.validCount > 0 && maxRelErrPct < LOOP_TOLERANCE_PCT;

        const getDeps = (col) => {
            const n = engine.nodes[col];
            if (!n || n.type === 'leaf') return [];
            return n.type === 'formula' ? engine.extractFormulaDeps(n.formula) : (n.fit ? n.fit.featureCols : []);
        };

        const levels = buildTreeLevels(root);
        const nodes = [];
        const links = [];
        const nodeSet = new Set();
        let stats = { total: 0, formula: 0, fitted: 0, leaf: 0 };

        const isLR = compassOrient === 'LR';
        const typeColor = { root: '#1a3c5e', formula: '#2563eb', fitted: '#6d28d9', leaf: '#059669' };
        const typeMap = { root: '北极星指标', formula: '计算公式', fitted: '数据拟合', leaf: '底层输入' };

        // 子树感知防重叠布局：每个叶子占 1 个独立槽位，父节点居中于子节点，确保零交叉、零重叠
        const SLOT_STEP = isLR ? 76 : 170;
        const TIER_STEP = isLR ? 205 : 105;
        const levelOf = {};
        levels.forEach((cols, d) => cols.forEach(c => { levelOf[c] = d; }));

        const placedChildren = new Map();
        const layoutVisited = new Set();
        let nextLeafSlot = 0;
        const slotPos = {};

        function assignSlots(col) {
            if (layoutVisited.has(col)) return slotPos[col];
            layoutVisited.add(col);
            const deps = getDeps(col).filter(d => levelOf[d] === levelOf[col] + 1);
            if (deps.length === 0) {
                slotPos[col] = nextLeafSlot++;
                return slotPos[col];
            }
            const childSlots = deps.map(d => assignSlots(d));
            placedChildren.set(col, deps);
            slotPos[col] = childSlots.reduce((a, b) => a + b, 0) / childSlots.length;
            return slotPos[col];
        }
        assignSlots(root);

        // 兜底：若存在跨层共享节点未被分配槽位，按层级顺序补齐
        levels.forEach(cols => {
            cols.forEach(c => {
                if (slotPos[c] === undefined) slotPos[c] = nextLeafSlot++;
            });
        });

        // 同层防碰撞微调：确保同一层级内任意两节点槽位间距 >= 1.0
        levels.forEach(cols => {
            cols.sort((a, b) => slotPos[a] - slotPos[b]);
            for (let i = 1; i < cols.length; i++) {
                if (slotPos[cols[i]] - slotPos[cols[i - 1]] < 1.0) {
                    slotPos[cols[i]] = slotPos[cols[i - 1]] + 1.0;
                }
            }
        });

        const totalSlots = Math.max(1, nextLeafSlot, ...Object.values(slotPos).map(v => v + 1));
        const vp = document.getElementById('compassCanvasViewport');
        const vpWidth = vp ? Math.max(760, vp.clientWidth - 4) : 960;

        const neededW = isLR
            ? Math.max(vpWidth, levels.length * TIER_STEP + 180)
            : Math.max(vpWidth, totalSlots * SLOT_STEP + 140);
        const neededH = isLR
            ? Math.max(720, totalSlots * SLOT_STEP + 100)
            : Math.max(720, levels.length * TIER_STEP + 120);

        dom.style.width = `${neededW}px`;
        dom.style.height = `${neededH}px`;
        chartInstances.compass.resize();

        levels.forEach((cols, d) => {
            cols.forEach(col => {
                if (nodeSet.has(col)) return;
                nodeSet.add(col);
                const isRoot = col === root;
                const node = engine.nodes[col] || { type: 'leaf' };
                const type = isRoot ? 'root' : (node.type || 'leaf');
                stats.total++;
                if (node.type === 'formula') stats.formula++;
                else if (node.type === 'fitted') stats.fitted++;
                else stats.leaf++;

                let relText = '底层输入驱动项';
                let badgeText = isRoot ? '北极星' : '输入';
                if (node.type === 'formula') {
                    badgeText = isRoot ? '北极星·公式' : '公式';
                    relText = `= ${node.formula}`;
                } else if (node.type === 'fitted' && node.fit) {
                    badgeText = isRoot ? '北极星·拟合' : `拟合 R²=${(node.fit.r2 * 100).toFixed(0)}%`;
                    relText = engine.formatFitEquation(node.fit);
                }
                const shortRel = relText.length > 16 ? relText.slice(0, 15) + '…' : relText;

                const sPos = slotPos[col] || 0;
                const x = isLR ? (d * TIER_STEP + 130) : (sPos * SLOT_STEP + 130);
                const y = isLR ? (sPos * SLOT_STEP + 65) : (d * TIER_STEP + 75);

                nodes.push({
                    name: col,
                    x,
                    y,
                    value: Number(sim.values[col] || 0),
                    baseValue: Number(base.values[col] || 0),
                    unit: engine.getMetricNote(col),
                    nodeType: type,
                    badgeText,
                    formula: relText,
                    shortRel,
                    symbol: 'circle',
                    symbolSize: 2,
                    itemStyle: {
                        color: typeColor[type] || '#059669',
                        borderColor: '#ffffff',
                        borderWidth: 1
                    }
                });

                getDeps(col).forEach(dep => {
                    links.push({ source: col, target: dep });
                });
            });
        });

        // Filter links to valid nodes
        const validLinks = links.filter(l => nodeSet.has(l.source) && nodeSet.has(l.target));

        const sumEl = document.getElementById('compassSummaryStrip');
        if (sumEl) {
            const rootBase = base.values[root] || 0;
            const rootUnit = engine.getMetricNote(root);
            // 罗盘页只展示指标体系基本结构；参数调整后的测算结果在「参数联动测算」模块单独展示
            sumEl.innerHTML = `
                <div class="tcs-kpi"><div class="tcs-kpi-label">北极星核心指标</div><div class="tcs-kpi-val">${root}</div></div>
                <div class="tcs-kpi"><div class="tcs-kpi-label">基期基准值</div><div class="tcs-kpi-val tabular-num">${fmtWithUnit(rootBase, rootUnit)}</div></div>
                <div class="tcs-kpi"><div class="tcs-kpi-label">节点构成（共 ${stats.total} 个）</div><div class="tcs-kpi-val">公式 ${stats.formula} · 拟合 ${stats.fitted} · 输入 ${stats.leaf}</div></div>
                ${currentTreeMode === 'formula'
                    ? `<div class="tcs-kpi"><div class="tcs-kpi-label">数据闭环校验</div><div class="tcs-kpi-val tabular-num">${bt.validCount > 0 ? (loopClosed ? `✅ 已闭环（${bt.validCount}/${engine.rawData.length} 期）` : `⚠️ 未闭环（${bt.validCount}/${engine.rawData.length} 期）`) : '暂无可校验数据'}</div></div>`
                    : `<div class="tcs-kpi"><div class="tcs-kpi-label">历史回测精度</div><div class="tcs-kpi-val tabular-num">${bt.validCount > 0 ? `R² ${(bt.r2 * 100).toFixed(1)}% · MAPE ${bt.mape.toFixed(2)}%` : '暂无回测'}</div></div>`}
            `;
        }

        const darkMode = false;
        const richStyles = {
            title: { fontSize: 12, fontWeight: 700, color: darkMode ? '#f8fafc' : '#0f172a', lineHeight: 18 },
            tagRoot: { fontSize: 10, fontWeight: 700, color: '#ffffff', backgroundColor: darkMode ? '#0f766e' : '#1a3c5e', borderRadius: 3, padding: [2, 5] },
            tagFormula: { fontSize: 10, fontWeight: 700, color: darkMode ? '#bfdbfe' : '#1d4ed8', backgroundColor: darkMode ? 'rgba(59,130,246,0.28)' : '#dbeafe', borderRadius: 3, padding: [2, 5] },
            tagFitted: { fontSize: 10, fontWeight: 700, color: darkMode ? '#ddd6fe' : '#6d28d9', backgroundColor: darkMode ? 'rgba(139,92,246,0.28)' : '#ede9fe', borderRadius: 3, padding: [2, 5] },
            tagLeaf: { fontSize: 10, fontWeight: 700, color: darkMode ? '#99f6e4' : '#047857', backgroundColor: darkMode ? 'rgba(20,184,166,0.26)' : '#d1fae5', borderRadius: 3, padding: [2, 5] },
            val: { fontSize: 13, fontWeight: 700, color: darkMode ? '#5eead4' : '#1a3c5e', lineHeight: 19, padding: [2, 0] },
            rel: { fontSize: 10, color: darkMode ? '#cbd5e1' : '#64748b', lineHeight: 14 }
        };

        chartInstances.compass.setOption({
            tooltip: {
                trigger: 'item',
                backgroundColor: 'rgba(15,23,42,0.94)',
                borderColor: 'transparent',
                textStyle: { color: '#fff', fontSize: 12 },
                formatter: (p) => {
                    if (p.dataType !== 'node') return '';
                    const d = p.data;
                    const unit = d.unit || '';
                    const diff = d.value - d.baseValue;
                    let s = `<b>${d.name}</b>${unit ? ` <span style="opacity:0.75">（${unit}）</span>` : ''}`
                        + `<br/>基准值：${fmtWithUnit(d.baseValue, unit)}<br/>测算值：${fmtWithUnit(d.value, unit)}`;
                    if (Math.abs(diff) > 1e-4) {
                        const pct = Math.abs(d.baseValue) > 1e-6 ? (diff / Math.abs(d.baseValue)) * 100 : null;
                        s += `（${diff >= 0 ? '+' : ''}${fmtWithUnit(diff, unit)}`
                            + (pct !== null ? `，${diff >= 0 ? '+' : ''}${pct.toFixed(1)}%` : '') + '）';
                    }
                    s += `<br/>类型：${typeMap[d.nodeType] || '底层输入'}`;
                    if (d.formula) s += `<br/><span style="opacity:0.88">关系：${d.formula}</span>`;
                    s += `<br/><span style="opacity:0.7; font-size:11px;">提示：可拖拽调整位置，双击跳转编辑</span>`;
                    return s;
                }
            },
            series: [{
                type: 'graph',
                layout: 'none',
                roam: true,
                draggable: true,
                left: 115,
                right: 115,
                top: 65,
                bottom: 65,
                zoom: nodes.length === 1 ? 1 : undefined,
                center: nodes.length === 1 ? [0, 0] : undefined,
                edgeSymbol: ['none', 'arrow'],
                edgeSymbolSize: [0, 6],
                data: nodes,
                links: validLinks,
                lineStyle: { color: darkMode ? '#94a3b8' : '#94a3b8', width: 1.4, curveness: 0.05, opacity: 0.85 },
                emphasis: { focus: 'adjacency', lineStyle: { width: 2.5, color: darkMode ? '#5eead4' : '#1a3c5e' } },
                label: {
                    show: true,
                    position: 'inside',
                    backgroundColor: darkMode ? '#334155' : '#ffffff',
                    borderColor: darkMode ? 'rgba(203, 213, 225, 0.34)' : '#cbd5e1',
                    borderWidth: 1.2,
                    borderRadius: 6,
                    padding: [7, 10],
                    shadowColor: 'rgba(15, 23, 42, 0.08)',
                    shadowBlur: 8,
                    shadowOffsetY: 2,
                    formatter: (p) => {
                        const d = p.data;
                        const tagKey = d.nodeType === 'root' ? 'tagRoot' : (d.nodeType === 'formula' ? 'tagFormula' : (d.nodeType === 'fitted' ? 'tagFitted' : 'tagLeaf'));
                        const unit = d.unit || '';
                        const isPctUnit = /[%％]|百分比|百分数/.test(unit);
                        const unitShort = isPctUnit ? '%' : (unit.length > 12 ? unit.slice(0, 11) + '…' : unit);
                        return `{title|${d.name}}  {${tagKey}|${d.badgeText}}\n{val|${fmtWithUnit(d.value, unitShort)}}\n{rel|${d.shortRel}}`;
                    },
                    rich: richStyles
                }
            }]
        }, true);

        chartInstances.compass.on('dblclick', (params) => {
            if (params.dataType !== 'node') return;
            const col = params.data.name;
            const node = engine.nodes[col];
            if (node && node.type === 'fitted' && getVisibleTreeSteps().includes(3)) {
                switchTreeStep(3);
                const sel = document.getElementById('fitTargetSelect');
                if (sel) { sel.value = col; syncFitEditor(col); }
            } else if (getVisibleTreeSteps().includes(2)) {
                switchTreeStep(2);
                const sel = document.getElementById('formulaTargetSelect');
                if (sel) { sel.value = col; syncFormulaEditor(col); }
            } else if (getVisibleTreeSteps().includes(3)) {
                switchTreeStep(3);
                const sel = document.getElementById('fitTargetSelect');
                if (sel) { sel.value = col; syncFitEditor(col); }
            }
        });
    }

    function buildTreeLevels(rootCol) {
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

    // =========================================================================
    // 3. 经营测算：参数联动测算 / 目标达标反推 / 经营测算报告
    // =========================================================================
    function initCalcModule() {
        document.getElementById('sensitivityPctSelect')?.addEventListener('change', renderSensitivityChart);
        document.getElementById('reportSchemeFilter')?.addEventListener('change', renderSavedReportList);
        ['sandboxTreeSchemeSelect', 'goalTreeSchemeSelect', 'periodTreeSchemeSelect'].forEach(id => {
            document.getElementById(id)?.addEventListener('change', e => {
                const schemeId = e.target.value;
                if (!schemeId) {
                    calcTreeSchemeId = null;
                    persistDatasets();
                    switchView(currentView);
                    showToast('请先选择测算所用的体系方案', 'warn');
                    return;
                }

                // 方案可能属于其他数据集：先定位并激活所属数据集
                let ownerDs = null;
                for (const ds of datasets) {
                    if ((ds.treeSchemes || []).some(t => t.id === schemeId)) { ownerDs = ds; break; }
                }
                if (!ownerDs) {
                    calcTreeSchemeId = null;
                    persistDatasets();
                    switchView(currentView);
                    return showToast('未找到该体系方案，请刷新页面重试', 'error');
                }
                if (ownerDs.id !== activeDatasetId) {
                    activateDataset(ownerDs.id); // 会重置 calcTreeSchemeId
                }
                calcTreeSchemeId = schemeId;
                applyTreeSchemeToEngine(schemeId, false);
                leafOverrides = {};
                persistDatasets();
                switchView(currentView);
                showToast('已选择测算所用的指标体系方案', 'info');
            });
        });

        document.getElementById('globalPctSelect')?.addEventListener('change', e => {
            const raw = e.target.value;
            if (raw === '') return; // 自定义：保持当前各滑块值
            const pct = Number(raw);
            if (!isFinite(pct)) return;
            if (pct === 0) {
                leafOverrides = {};
                renderCalcSimView();
                return;
            }
            const next = {};
            engine.getLeafColumns().forEach(leaf => {
                const col = engine.columns.find(c => c.name === leaf);
                if (!col) return;
                const agg = engine.getAggType(leaf);
                const base = agg === 'mean'
                    ? col.mean
                    : ((typeof col.sum === 'number' && !isNaN(col.sum)) ? col.sum : col.latest);
                if (Math.abs(base) < 1e-9) return;
                next[leaf] = base * (1 + pct / 100);
            });
            leafOverrides = next;
            renderCalcSimView();
            showToast(`已将全部底层参数按基准统一调整 ${pct > 0 ? '+' : ''}${pct}%`, 'info');
        });

        document.getElementById('saveSchemeBtn')?.addEventListener('click', saveScheme);
        document.getElementById('saveCompareReportBtn')?.addEventListener('click', saveCompareReport);
        document.getElementById('runPeriodCompareBtn')?.addEventListener('click', runPeriodCompare);
        document.getElementById('savePeriodCompareReportBtn')?.addEventListener('click', savePeriodCompareReport);
        document.getElementById('periodGoBuilderBtn')?.addEventListener('click', () => { treeDesignNeedsSelection = true; activeTreeStep = 1; switchView('tree-design'); });

        document.getElementById('runAllGoalSeekBtn')?.addEventListener('click', () => {
            executeAllGoalSeekPage();
            executeCombinedGoalSeekPage();
        });
        document.getElementById('applyCombinedGoalBtn')?.addEventListener('click', applyCombinedGoalToSim);
        document.getElementById('saveGoalReportBtn')?.addEventListener('click', saveGoalSeekReport);

        // 报告按钮（弹窗 + 独立页）
        document.getElementById('closeReportModalBtn')?.addEventListener('click', () => toggleModal('reportExportModal', false));
        document.getElementById('closeReportBtn2')?.addEventListener('click', () => toggleModal('reportExportModal', false));
        document.getElementById('copyReportBtn')?.addEventListener('click', () => copyReportText());
        document.getElementById('printReportBtn')?.addEventListener('click', printExecutiveReport);
        document.getElementById('downloadReportBtn')?.addEventListener('click', downloadReportMarkdown);

        document.getElementById('backToReportListBtn')?.addEventListener('click', () => switchView('calc-compare'));
        document.getElementById('backtrackReportBtn')?.addEventListener('click', backtrackReport);
        document.getElementById('reportDetailExportPdfBtn')?.addEventListener('click', printExecutiveReport);
    }

    function copyReportText() {
        const md = activeReportMarkdown || aiAgent.generateExecutiveReport(engine, leafOverrides, schemes);
        navigator.clipboard?.writeText(md).then(() => showToast('已复制报告全文到剪贴板', 'success'));
    }

    function downloadReportMarkdown() {
        const md = activeReportMarkdown || aiAgent.generateExecutiveReport(engine, leafOverrides, schemes);
        const name = activeReportName || `${engine.northStarCol}_经营测算报告`;
        downloadFile(`${name}.md`, md, 'text/markdown;charset=utf-8');
    }

    function ensureDefaultCalcScheme() {
        if (calcTreeSchemeId && treeSchemes.some(t => t.id === calcTreeSchemeId)) return;
        if (activeTreeSchemeId && treeSchemes.some(t => t.id === activeTreeSchemeId)) {
            calcTreeSchemeId = activeTreeSchemeId;
        } else if (treeSchemes.length > 0) {
            calcTreeSchemeId = treeSchemes[0].id;
        } else {
            calcTreeSchemeId = null;
        }
    }

    // 3.1 参数联动测算
    function renderCalcSimView() {
        ensureDefaultCalcScheme();
        renderAllTreeSchemeSelectors();
        const guard = document.getElementById('simEmptyGuard');
        const main = document.getElementById('simMainContent');
        const metaEl = document.getElementById('sandboxSchemeMeta');
        const btn = document.getElementById('simGoBuilderBtn');
        const titleEl = guard?.querySelector('h3');
        const textEl = guard?.querySelector('p');
        const calcTs = calcTreeSchemeId ? treeSchemes.find(t => t.id === calcTreeSchemeId) : null;

        // 未手动选择测算方案：不自动带出当前方案
        if (!calcTs) {
            const noSchemes = treeSchemes.length === 0;
            if (metaEl) metaEl.textContent = noSchemes ? '尚未创建体系方案' : '尚未选择测算方案';
            if (guard) guard.style.display = 'block';
            if (main) main.style.display = 'none';
            if (titleEl) titleEl.textContent = noSchemes ? '当前数据集还没有体系方案' : '尚未选择测算方案';
            if (textEl) textEl.textContent = noSchemes
                ? '请先在「指标体系设计」新建体系方案并完成指标拆解，再进行参数联动测算。'
                : '请在左上角「测算所用体系方案」下拉中选择一个方案，再开始参数联动测算。';
            if (btn) {
                btn.style.display = noSchemes ? '' : 'none';
                btn.textContent = '前往体系设计 →';
            }
            return;
        }

        if (btn) btn.style.display = '';
        // 确保 engine 当前加载的是测算所选的方案
        if (activeTreeSchemeId !== calcTreeSchemeId) {
            applyTreeSchemeToEngine(calcTreeSchemeId, false);
            leafOverrides = {};
        }
        if (metaEl) {
            metaEl.textContent = `建模方式：${MODE_LABELS[calcTs.mode] || '混合'} · 更新于 ${calcTs.updatedAt || '-'}`;
        }

        const rootNode = engine.nodes[engine.northStarCol];
        const isEmptyTree = !rootNode || rootNode.type === 'leaf';
        if (guard) guard.style.display = isEmptyTree ? 'block' : 'none';
        if (main) main.style.display = isEmptyTree ? 'none' : 'block';
        if (isEmptyTree) {
            if (titleEl) titleEl.textContent = '当前北极星指标尚未配置下级拆分关系';
            if (textEl) textEl.textContent = '请先在「指标体系设计」中为北极星指标设置公式或拟合关系，然后再进行参数联动测算。';
            if (btn) btn.textContent = '前往关系编排 →';
            return;
        }

        const gSel = document.getElementById('globalPctSelect');
        if (gSel && Object.keys(leafOverrides).length === 0) gSel.value = '0';
        renderStep3Sliders();
        updateStep3Outputs();
        renderSchemeList();
    }

    function renderStep3Sliders() {
        const container = document.getElementById('step3LeafSliders');
        if (!container) return;
        container.innerHTML = '';

        const leaves = engine.getLeafColumns();
        leaves.forEach(leafName => {
            const col = engine.columns.find(c => c.name === leafName);
            if (!col) return;
            // 基准值按统计口径取累计汇总或均值
            const aggType = engine.getAggType(col.name);
            const baseVal = aggType === 'mean'
                ? col.mean
                : ((typeof col.sum === 'number' && !isNaN(col.sum)) ? col.sum : col.latest);
            const curVal = leafOverrides[leafName] !== undefined ? leafOverrides[leafName] : baseVal;
            const periodCount = Math.max(1, col.count || engine.rawData.length || 1);
            // 历史区间按指标口径计算：均值口径用单期区间，汇总口径用期数×单期极值构成的汇总区间
            const intervalMin = aggType === 'mean' ? col.dataMin : col.dataMin * periodCount;
            const intervalMax = aggType === 'mean' ? col.dataMax : col.dataMax * periodCount;
            const diff = curVal - baseVal;
            const pct = Math.abs(baseVal) > 1e-6 ? ((diff / Math.abs(baseVal)) * 100).toFixed(1) : '0.0';
            const sign = diff >= 0 ? '+' : '';
            const diffTxt = Math.abs(diff) <= 1e-4 ? '0' : `${sign}${fmt(diff)}`;
            const badgeCls = Math.abs(diff) <= 1e-4 ? '' : (deltaClass(diff, col.name) === 'delta-up' ? 'positive' : 'negative');
            const spanBase = Math.abs(baseVal) > 1e-6 ? Math.abs(baseVal) : (intervalMax - intervalMin || 1);
            const sliderMin = Math.min(0, baseVal) - spanBase * 0.5;
            const sliderMax = Math.max(0, baseVal) + spanBase * 0.5;
            const sliderStep = Math.max(spanBase / 100, 0.01);
            const outOfSample = curVal < intervalMin || curVal > intervalMax;
            const intervalLabel = aggType === 'mean' ? '历史区间' : '历史汇总区间';
            const warnText = `当前值超出历史${aggType === 'mean' ? '' : '汇总'}区间 [${fmt(intervalMin)} ~ ${fmt(intervalMax)}]，若驱动拟合节点则外推仅供参考`;

            const item = document.createElement('div');
            item.className = 'leaf-slider-item';
            item.innerHTML = `
                <div class="leaf-slider-top">
                    <span class="leaf-name">${col.name}</span>
                    <span class="leaf-val-badge ${badgeCls}">${fmt(curVal)} (${diffTxt}, ${sign}${pct}%)</span>
                </div>
                <div class="slider-control-row">
                    <input type="range" min="${sliderMin}" max="${sliderMax}" step="${sliderStep}" value="${Math.min(sliderMax, Math.max(sliderMin, curVal))}">
                    <input type="number" class="leaf-num-input tabular-num" step="${sliderStep}" value="${curVal}">
                </div>
                <div class="leaf-meta-row">
                    <span>基准: ${fmt(baseVal)}</span>
                    <span>${intervalLabel}: ${fmt(intervalMin)} ~ ${fmt(intervalMax)}</span>
                </div>
                <div class="extrapolation-warn" style="display:${outOfSample ? 'block' : 'none'};">
                    ${warnText}
                </div>
            `;

            const range = item.querySelector('input[type="range"]');
            const numInput = item.querySelector('.leaf-num-input');
            const warnEl = item.querySelector('.extrapolation-warn');
            const applyVal = (v, fromRange) => {
                if (isNaN(v)) return;
                leafOverrides[col.name] = v;
                if (fromRange && numInput) numInput.value = v;
                if (!fromRange && range) range.value = Math.min(sliderMax, Math.max(sliderMin, v));
                const d = v - baseVal;
                const p = Math.abs(baseVal) > 1e-6 ? ((d / Math.abs(baseVal)) * 100).toFixed(1) : '0.0';
                const badge = item.querySelector('.leaf-val-badge');
                if (badge) {
                    const dTxt = Math.abs(d) <= 1e-4 ? '0' : `${d >= 0 ? '+' : ''}${fmt(d)}`;
                    badge.textContent = `${fmt(v)} (${dTxt}, ${d >= 0 ? '+' : ''}${p}%)`;
                    const dc = Math.abs(d) <= 1e-4 ? '' : (deltaClass(d, col.name) === 'delta-up' ? 'positive' : 'negative');
                    badge.className = `leaf-val-badge ${dc}`;
                }
                if (warnEl) warnEl.style.display = (v < intervalMin || v > intervalMax) ? 'block' : 'none';
                updateStep3Outputs();
            };

            range.addEventListener('input', e => {
                const gSel = document.getElementById('globalPctSelect');
                if (gSel) gSel.value = '';
                applyVal(parseFloat(e.target.value), true);
            });
            numInput.addEventListener('change', e => {
                const gSel = document.getElementById('globalPctSelect');
                if (gSel) gSel.value = '';
                applyVal(parseFloat(e.target.value), false);
            });
            container.appendChild(item);
        });
    }

    function updateStep3Outputs() {
        const baseRes = engine.evaluateTree({});
        const simRes = engine.evaluateTree(leafOverrides);
        const root = engine.northStarCol;

        const baseNS = baseRes.northStarValue;
        const simNS = simRes.northStarValue;
        const delta = simNS - baseNS;

        document.getElementById('bannerNsName').textContent = root;
        document.getElementById('kpiNsValue').textContent = `${fmtCol(baseNS, root)} → ${fmtCol(simNS, root)}`;
        const deltaEl = document.getElementById('kpiNsDelta');
        const deltaPct = Math.abs(baseNS) > 1e-6 ? (delta / Math.abs(baseNS)) * 100 : null;
        deltaEl.textContent = `${delta >= 0 ? '+' : ''}${fmtCol(delta, root)}`
            + (deltaPct !== null ? `（${delta >= 0 ? '+' : ''}${deltaPct.toFixed(1)}%）` : '');
        const rootSem = semanticDeltaClass(root, delta);
        deltaEl.style.color = rootSem === 'good' ? 'var(--alert-red)' : (rootSem === 'bad' ? 'var(--green-dark)' : 'var(--text-muted)');

        const reachable = engine.getReachableCols(root);
        const fCount = reachable.filter(c => engine.nodes[c]?.type === 'formula').length;
        const fitCount = reachable.filter(c => engine.nodes[c]?.type === 'fitted').length;
        document.getElementById('kpiNodeCounts').textContent = `${fCount} / ${fitCount}`;

        renderStep3TreeCards(baseRes.values, simRes.values);
        renderWaterfallChart();
        renderSensitivityChart();
    }

    function renderStep3TreeCards(baseValues, simValues, containerId = 'step3TreeCards') {
        const container = document.getElementById(containerId);
        if (!container) return;
        const root = engine.northStarCol;
        const levels = buildTreeLevels(root);
        const levelNames = ['顶层 · 北极星指标', '一级分解指标', '二级分解指标', '三级分解指标', '四级分解指标'];

        let html = '';
        levels.forEach((cols, lvlIdx) => {
            const lvlTitle = levelNames[lvlIdx] || `${lvlIdx} 级分解指标`;
            html += `<div class="tree-level-heading"><span>${lvlTitle}</span><span class="pill-badge-blue" style="font-size:10px; padding:1px 6px;">${cols.length} 项</span></div>`;
            html += `<div class="tree-grid-row">`;
            cols.forEach(col => {
                const node = engine.nodes[col] || { type: 'leaf' };
                const isRoot = col === root;
                const bVal = baseValues[col] || 0;
                const sVal = simValues[col] || 0;
                const diff = sVal - bVal;
                const sem = semanticDeltaClass(col, diff);
                const diffColor = sem === 'good' ? 'var(--alert-red)' : (sem === 'bad' ? 'var(--green-dark)' : 'var(--text-muted)');
                const pct = Math.abs(bVal) > 1e-6 ? (diff / Math.abs(bVal)) * 100 : null;
                const pctTxt = pct !== null ? `（${diff >= 0 ? '+' : ''}${pct.toFixed(1)}%）` : '';

                let badgeHtml = '<span class="pill-badge-green">输入</span>';
                if (node.type === 'formula') badgeHtml = '<span class="pill-badge-blue">公式</span>';
                if (node.type === 'fitted') badgeHtml = '<span class="pill-badge-purple">拟合</span>';

                html += `
                    <div class="tree-node-card ${isRoot ? 'root-card' : ''}">
                        <div class="tree-node-title">
                            <span>${isRoot ? '[北极星] ' : ''}${col}</span>
                            ${badgeHtml}
                        </div>
                        <div class="tree-node-val ${isRoot ? 'root-val' : ''}">${fmtCol(sVal, col)}</div>
                        <div class="tree-node-footer">
                            <span>基准: ${fmtCol(bVal, col)}</span>
                            <span style="font-weight:700; color:${diffColor};">变动: ${diff >= 0 ? '+' : ''}${fmtCol(diff, col)}${pctTxt}</span>
                        </div>
                    </div>
                `;
            });
            html += `</div>`;
        });
        container.innerHTML = html;
    }

    function renderWaterfallChart(options = {}) {
        const attr = options.attr || engine.computeAttribution(leafOverrides);
        const chartKey = options.chartKey || 'waterfall';
        const domId = options.domId || 'chartWaterfall';
        const summaryId = options.summaryId || 'waterfallSummary';
        const baseLabel = options.baseLabel || '基准值';
        const finalLabel = options.finalLabel || '测算结果';
        const baseLeafVals = options.baseLeafValues || engine.getBaseValues();
        const finalLeafVals = options.finalLeafValues || leafOverrides;
        const dom = document.getElementById(domId);
        if (!dom || typeof echarts === 'undefined') return;
        if (!chartInstances[chartKey]) chartInstances[chartKey] = initThemedChart(dom);

        const categories = [baseLabel, ...attr.factors.map(f => f.name), finalLabel];
        const placeholders = [0];
        const posData = [attr.baseNorthStar];
        const negData = ['-'];

        let running = attr.baseNorthStar;
        attr.factors.forEach(f => {
            if (f.value >= 0) {
                placeholders.push(running);
                posData.push(Number(f.value.toFixed(2)));
                negData.push('-');
            } else {
                placeholders.push(running + f.value);
                posData.push('-');
                negData.push(Number(Math.abs(f.value).toFixed(2)));
            }
            running += f.value;
        });

        placeholders.push(0);
        posData.push(Number(attr.finalNorthStar.toFixed(2)));
        negData.push('-');

        const baseValues = baseLeafVals;
        const baseNS = attr.baseNorthStar;
        const finalNS = attr.finalNorthStar;
        const totalDelta = finalNS - baseNS;
        const pctOf = v => Math.abs(baseNS) > 1e-6 ? (v / Math.abs(baseNS)) * 100 : null;
        const totalPct = pctOf(totalDelta);
        const signOf = v => v >= 0 ? '+' : '';
        const fns = (v) => fmtCol(v, engine.northStarCol);

        // 顶部摘要：基准 → 测算结果 + 总变动幅度
        const summaryEl = document.getElementById(summaryId);
        if (summaryEl) {
            summaryEl.textContent = attr.factors.length === 0
                ? '当前未调整参数，瀑布图无变动'
                : `${baseLabel} ${fns(baseNS)} → ${finalLabel} ${fns(finalNS)} · 净变动 ${signOf(totalDelta)}${fns(totalDelta)}`
                    + (totalPct !== null ? `（${signOf(totalPct)}${totalPct.toFixed(1)}%）` : '')
                    + '；柱上括号内为各因子贡献占基准值的比例';
        }

        const factorLabel = (idx) => {
            if (idx <= 0 || idx >= categories.length - 1) return '';
            const f = attr.factors[idx - 1];
            if (!f) return '';
            const pc = pctOf(f.value);
            return `${signOf(f.value)}${fns(f.value)}` + (pc !== null ? `\n(${signOf(pc)}${pc.toFixed(1)}%)` : '');
        };
        const posLabelFormatter = p => {
            const i = p.dataIndex;
            if (i === 0) return `基准\n${fns(baseNS)}`;
            if (i === categories.length - 1) {
                return `结果\n${fns(finalNS)}\n${signOf(totalDelta)}${fns(totalDelta)}` + (totalPct !== null ? ` (${signOf(totalPct)}${totalPct.toFixed(1)}%)` : '');
            }
            const f = attr.factors[i - 1];
            return f && f.value >= 0 ? factorLabel(i) : '';
        };
        const negLabelFormatter = p => {
            const i = p.dataIndex;
            if (i <= 0 || i >= categories.length - 1) return '';
            const f = attr.factors[i - 1];
            return f && f.value < 0 ? factorLabel(i) : '';
        };

        chartInstances[chartKey].setOption({
            tooltip: {
                trigger: 'axis',
                axisPointer: { type: 'shadow' },
                formatter: (params) => {
                    const idx = params[0]?.dataIndex;
                    if (idx === undefined) return '';
                    if (idx === 0) return `<b>${baseLabel}</b><br/>${fns(baseNS)}`;
                    if (idx === categories.length - 1) {
                        return `<b>${finalLabel}</b><br/>${fns(finalNS)}<br/>净变动：${signOf(totalDelta)}${fns(totalDelta)}`
                            + (totalPct !== null ? `（${signOf(totalPct)}${totalPct.toFixed(1)}%）` : '');
                    }
                    const f = attr.factors[idx - 1];
                    if (!f) return categories[idx];
                    const baseLeaf = baseValues[f.name];
                    const newLeaf = finalLeafVals[f.name] !== undefined ? finalLeafVals[f.name] : baseLeaf;
                    const dLeaf = newLeaf - baseLeaf;
                    const pLeaf = Math.abs(baseLeaf) > 1e-6 ? (dLeaf / Math.abs(baseLeaf)) * 100 : null;
                    const contribPct = pctOf(f.value);
                    let s = `<b>${f.name}</b><br/>参数：${fmt(baseLeaf)} → ${fmt(newLeaf)}`;
                    if (pLeaf !== null) s += `（${signOf(dLeaf)}${pLeaf.toFixed(1)}%）`;
                    s += `<br/>对北极星变动的贡献：${signOf(f.value)}${fns(f.value)}`;
                    if (contribPct !== null) s += `<br/>相当于基准值的 ${signOf(contribPct)}${contribPct.toFixed(1)}%`;
                    return s;
                }
            },
            grid: { left: 54, right: 20, top: 44, bottom: 32 },
            xAxis: { type: 'category', data: categories, axisLabel: { color: '#475569', fontSize: 11.5, interval: 0, rotate: categories.length > 6 ? 18 : 0 } },
            yAxis: { type: 'value', splitLine: { lineStyle: { color: '#F1F5F9' } } },
            series: [
                { name: '辅助', type: 'bar', stack: 'total', itemStyle: { borderColor: 'transparent', color: 'transparent' }, emphasis: { itemStyle: { borderColor: 'transparent', color: 'transparent' } }, data: placeholders },
                {
                    name: '正向/结果', type: 'bar', stack: 'total', barMaxWidth: 44,
                    itemStyle: { borderRadius: 4, color: (p) => (p.dataIndex === 0 || p.dataIndex === categories.length - 1) ? '#1a3c5e' : '#dc2626' },
                    label: { show: true, position: 'top', fontSize: 10, color: '#334155', lineHeight: 13, formatter: posLabelFormatter },
                    data: posData
                },
                {
                    name: '负向拖累', type: 'bar', stack: 'total', barMaxWidth: 44,
                    itemStyle: { borderRadius: 4, color: '#059669' },
                    label: { show: true, position: 'bottom', fontSize: 10, color: '#b91c1c', lineHeight: 13, formatter: negLabelFormatter },
                    data: negData
                }
            ]
        }, true);
        setTimeout(() => chartInstances[chartKey]?.resize(), 30);
    }

    // 参数敏感性分析（龙卷风图）：各底层参数单独按选定幅度变动对北极星的影响
    function renderSensitivityChart() {
        const dom = document.getElementById('chartSensitivity');
        const summaryEl = document.getElementById('sensitivitySummary');
        const pctSel = document.getElementById('sensitivityPctSelect');
        if (!dom || typeof echarts === 'undefined') return;
        const pct = Math.max(1, Math.min(100, Number(pctSel?.value || 20))) / 100;
        const pctLabel = `${Math.round(pct * 100)}%`;

        const leaves = engine.getLeafColumns();
        const baseVals = engine.getBaseValues();
        const current = {};
        leaves.forEach(l => { current[l] = leafOverrides[l] !== undefined ? leafOverrides[l] : baseVals[l]; });
        const baseNS = engine.evaluateTree(current).northStarValue;

        const rows = [];
        leaves.forEach(l => {
            const v = current[l];
            if (typeof v !== 'number' || !isFinite(v)) return;
            const loNS = engine.evaluateTree({ ...current, [l]: v * (1 - pct) }).northStarValue;
            const hiNS = engine.evaluateTree({ ...current, [l]: v * (1 + pct) }).northStarValue;
            rows.push({ name: l, low: Math.min(loNS, hiNS), high: Math.max(loNS, hiNS), delta: Math.abs(hiNS - loNS) });
        });
        rows.sort((a, b) => b.delta - a.delta);
        const top = rows;

        if (summaryEl) {
            summaryEl.textContent = top.length > 0
                ? `各参数单独 ±${pctLabel} · 基准 ${fmtCol(baseNS, engine.northStarCol)} · 影响最大：${top[0].name}（${fmtCol(top[0].low, engine.northStarCol)} ~ ${fmtCol(top[0].high, engine.northStarCol)}）`
                : '暂无可调参数';
        }

        // 展示全部可调指标，高度随条目数自适应
        const chartHeight = Math.max(340, top.length * 30 + 70);
        dom.style.height = `${chartHeight}px`;
        if (!chartInstances.sensitivity) chartInstances.sensitivity = initThemedChart(dom);
        const chart = chartInstances.sensitivity;
        if (top.length === 0) {
            chart.clear();
            chart.setOption({ title: { text: '暂无可调参数', left: 'center', top: 'middle', textStyle: { fontSize: 13, color: '#94a3b8' } } }, true);
            return;
        }

        const vals = [baseNS, ...top.flatMap(r => [r.low, r.high])];
        let minV = Math.min(...vals), maxV = Math.max(...vals);
        const pad = (maxV - minV || Math.abs(baseNS) || 1) * 0.15;
        minV -= pad; maxV += pad;
        const categories = top.map(r => r.name);
        const data = top.map((r, i) => [i, r.low, r.high]);

        chart.setOption({
            tooltip: {
                trigger: 'item',
                formatter: p => {
                    const r = top[p.dataIndex];
                    if (!r) return '';
                    return `<b>${r.name}</b><br/>-${pctLabel}：${fmtNs(r.low)}<br/>+${pctLabel}：${fmtNs(r.high)}<br/>影响幅度：${fmtNs(r.delta)}`;
                }
            },
            grid: { left: 132, right: 42, top: 18, bottom: 30 },
            xAxis: { type: 'value', min: minV, max: maxV, axisLabel: { fontSize: 10, color: '#64748B' }, splitLine: { lineStyle: { color: '#F1F5F9' } } },
            yAxis: { type: 'category', data: categories, inverse: true, axisLabel: { fontSize: 11, color: '#334155' }, axisLine: { lineStyle: { color: '#E2E8F0' } } },
            series: [
                {
                    type: 'custom',
                    renderItem: (params, api) => {
                        const idx = api.value(0);
                        const low = api.value(1), high = api.value(2);
                        const pL = api.coord([low, idx]);
                        const pH = api.coord([high, idx]);
                        const h = Math.min(18, (api.size([0, 1])[1] || 20) * 0.55);
                        const x = Math.min(pL[0], pH[0]);
                        const w = Math.max(2, Math.abs(pH[0] - pL[0]));
                        return {
                            type: 'rect',
                            shape: { x, y: pL[1] - h / 2, width: w, height: h },
                            style: api.style({ fill: '#2563eb', opacity: 0.85 })
                        };
                    },
                    encode: { x: [1, 2], y: 0 },
                    data
                },
                {
                    type: 'line',
                    data: [],
                    silent: true,
                    markLine: {
                        symbol: 'none',
                        lineStyle: { color: '#94a3b8', type: 'dashed', width: 1.2 },
                        label: { formatter: '基准', position: 'end', fontSize: 10, color: '#64748b' },
                        data: [{ xAxis: baseNS }]
                    }
                }
            ]
        }, true);
        setTimeout(() => chart.resize(), 30);
    }

    // 3.2 目标达标反推独立页面
    function renderCalcGoalView() {
        ensureDefaultCalcScheme();
        renderAllTreeSchemeSelectors();
        lastGoalSeekResult = null;
        lastCombinedGoalResult = null;
        const combinedCard = document.getElementById('goalCombinedCard');
        if (combinedCard) combinedCard.style.display = 'none';
        const combinedSummary = document.getElementById('goalCombinedSummary');
        if (combinedSummary) combinedSummary.textContent = '';
        const combinedTable = document.getElementById('goalCombinedTable');
        if (combinedTable) combinedTable.innerHTML = '';
        const saveBtn = document.getElementById('saveGoalReportBtn');
        if (saveBtn) saveBtn.disabled = true;
        const expEl = document.getElementById('goalSeekExplanation');
        if (expEl) { expEl.style.display = 'none'; expEl.innerHTML = ''; }
        // 每次进入页面都重置为初始状态
        const goalBodyReset = document.getElementById('goalSeekAllBody');
        if (goalBodyReset) {
            goalBodyReset.innerHTML = '<tr><td colspan="9" style="text-align:center; color:var(--text-muted); padding:24px;">请输入期望达标值后点击「一键测算达标方案（单项 + 组合）」</td></tr>';
        }
        const nameEl = document.getElementById('goalPageNsName');
        const baseEl = document.getElementById('goalPageBaseVal');
        const inputEl = document.getElementById('goalPageTargetInput');
        if (nameEl) nameEl.textContent = '--';
        if (baseEl) baseEl.textContent = '--';
        if (inputEl) inputEl.value = '';
        const guard = document.getElementById('goalEmptyGuard');
        const main = document.getElementById('goalMainCard');
        const metaEl = document.getElementById('goalSchemeMeta');
        const btn = document.getElementById('goalGoBuilderBtn');
        const titleEl = guard?.querySelector('h3');
        const textEl = guard?.querySelector('p');
        const calcTs = calcTreeSchemeId ? treeSchemes.find(t => t.id === calcTreeSchemeId) : null;

        // 未手动选择测算方案：不自动带出当前方案
        if (!calcTs) {
            const noSchemes = treeSchemes.length === 0;
            if (metaEl) metaEl.textContent = noSchemes ? '尚未创建体系方案' : '尚未选择测算方案';
            if (guard) guard.style.display = 'block';
            if (main) main.style.display = 'none';
            if (titleEl) titleEl.textContent = noSchemes ? '当前数据集还没有体系方案' : '尚未选择测算方案';
            if (textEl) textEl.textContent = noSchemes
                ? '请先在「指标体系设计」新建体系方案并完成指标拆解，再进行目标达标反推。'
                : '请在上方「测算所用体系方案」下拉中选择一个方案，再进行目标达标反推。';
            if (btn) {
                btn.style.display = noSchemes ? '' : 'none';
                btn.textContent = '前往体系设计 →';
            }
            return;
        }

        if (btn) btn.style.display = '';
        if (activeTreeSchemeId !== calcTreeSchemeId) {
            applyTreeSchemeToEngine(calcTreeSchemeId, false);
            leafOverrides = {};
        }
        if (metaEl) {
            metaEl.textContent = `建模方式：${MODE_LABELS[calcTs.mode] || '混合'} · 更新于 ${calcTs.updatedAt || '-'}`;
        }

        const rootNode = engine.nodes[engine.northStarCol];
        const isEmpty = !rootNode || rootNode.type === 'leaf';
        if (guard) guard.style.display = isEmpty ? 'block' : 'none';
        if (main) main.style.display = isEmpty ? 'none' : 'block';
        if (isEmpty) {
            if (titleEl) titleEl.textContent = '当前北极星指标尚未配置下级拆分关系';
            if (textEl) textEl.textContent = '请先在「指标体系设计」中为北极星指标设置公式或拟合关系，然后再进行目标达标反推。';
            if (btn) btn.textContent = '前往关系编排 →';
            return;
        }

        const baseNS = engine.evaluateTree({}).northStarValue;
        if (nameEl) nameEl.textContent = engine.northStarCol || '-';
        if (baseEl) baseEl.textContent = fmtCol(baseNS, engine.northStarCol);
        if (inputEl) inputEl.value = Number((baseNS * 1.1).toFixed(2));
        renderGoalConstraints();
    }

    const goalConstraintsByScheme = {};

    function getGoalConstraintStore() {
        const key = calcTreeSchemeId || activeDatasetId || '_default';
        if (!goalConstraintsByScheme[key]) {
            goalConstraintsByScheme[key] = { locked: {}, bounds: {} };
        }
        return goalConstraintsByScheme[key];
    }

    function updateGoalConstraintsSummary() {
        const sumEl = document.getElementById('goalConstraintsSummary');
        if (!sumEl) return;
        const store = getGoalConstraintStore();
        const lockedCount = Object.values(store.locked).filter(Boolean).length;
        const boundCount = Object.values(store.bounds).filter(b => b && (b.min !== '' && b.min !== undefined || b.max !== '' && b.max !== undefined)).length;
        if (lockedCount === 0 && boundCount === 0) {
            sumEl.textContent = '默认历史区间 · 无锁定';
        } else {
            const parts = [];
            if (lockedCount > 0) parts.push(`已锁定 ${lockedCount} 项`);
            if (boundCount > 0) parts.push(`自定义区间 ${boundCount} 项`);
            sumEl.textContent = parts.join(' · ');
        }
    }

    function getActiveGoalConstraints() {
        const store = getGoalConstraintStore();
        const locked = {};
        Object.keys(store.locked).forEach(k => { if (store.locked[k]) locked[k] = true; });
        const bounds = {};
        Object.keys(store.bounds).forEach(k => {
            const b = store.bounds[k];
            if (!b) return;
            const entry = {};
            if (b.min !== '' && b.min !== undefined && Number.isFinite(Number(b.min))) entry.min = Number(b.min);
            if (b.max !== '' && b.max !== undefined && Number.isFinite(Number(b.max))) entry.max = Number(b.max);
            if (entry.min !== undefined || entry.max !== undefined) bounds[k] = entry;
        });
        return { locked, bounds };
    }

    function renderGoalConstraints() {
        const tbody = document.getElementById('goalConstraintsBody');
        if (!tbody) return;
        const leaves = engine.getLeafColumns();
        const baseVals = engine.getBaseValues();
        const store = getGoalConstraintStore();

        if (leaves.length === 0) {
            tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; color:var(--text-muted); padding:14px;">暂无底层可调指标</td></tr>';
            updateGoalConstraintsSummary();
            return;
        }

        tbody.innerHTML = leaves.map(leaf => {
            const b = engine.getLeafBounds(leaf, baseVals);
            const isLocked = !!store.locked[leaf];
            const custom = store.bounds[leaf] || {};
            const minVal = custom.min !== undefined ? custom.min : '';
            const maxVal = custom.max !== undefined ? custom.max : '';
            return `<tr>
                <td style="text-align:center;">
                    <input type="checkbox" data-gc-lock="${leaf}" ${isLocked ? 'checked' : ''}>
                </td>
                <td><b>${leaf}</b></td>
                <td class="tabular-num">${fmt(b.baseVal)}</td>
                <td class="tabular-num" style="color:var(--text-muted);">${fmt(b.lo)} ~ ${fmt(b.hi)}</td>
                <td><input type="number" step="any" class="modern-input tabular-num" style="width:110px; padding:4px 8px; font-size:12px;" data-gc-min="${leaf}" placeholder="${fmt(b.lo)}" value="${minVal}"></td>
                <td><input type="number" step="any" class="modern-input tabular-num" style="width:110px; padding:4px 8px; font-size:12px;" data-gc-max="${leaf}" placeholder="${fmt(b.hi)}" value="${maxVal}"></td>
            </tr>`;
        }).join('');

        tbody.querySelectorAll('[data-gc-lock]').forEach(cb => {
            cb.addEventListener('change', () => {
                const leaf = cb.getAttribute('data-gc-lock');
                store.locked[leaf] = cb.checked;
                updateGoalConstraintsSummary();
            });
        });
        tbody.querySelectorAll('[data-gc-min]').forEach(inp => {
            inp.addEventListener('input', () => {
                const leaf = inp.getAttribute('data-gc-min');
                store.bounds[leaf] = store.bounds[leaf] || {};
                store.bounds[leaf].min = inp.value;
                updateGoalConstraintsSummary();
            });
        });
        tbody.querySelectorAll('[data-gc-max]').forEach(inp => {
            inp.addEventListener('input', () => {
                const leaf = inp.getAttribute('data-gc-max');
                store.bounds[leaf] = store.bounds[leaf] || {};
                store.bounds[leaf].max = inp.value;
                updateGoalConstraintsSummary();
            });
        });

        const resetBtn = document.getElementById('resetGoalConstraintsBtn');
        if (resetBtn && !resetBtn._bound) {
            resetBtn._bound = true;
            resetBtn.addEventListener('click', () => {
                const cur = getGoalConstraintStore();
                cur.locked = {};
                cur.bounds = {};
                renderGoalConstraints();
                showToast('已重置为默认历史区间约束', 'info');
            });
        }
        updateGoalConstraintsSummary();
    }

    function executeAllGoalSeekPage() {
        const targetVal = parseFloat(document.getElementById('goalPageTargetInput')?.value);
        if (isNaN(targetVal)) return showToast('请输入有效的北极星目标达标值', 'warn');

        // 目标变化后，旧的组合方案失效
        lastCombinedGoalResult = null;
        const combinedCard = document.getElementById('goalCombinedCard');
        if (combinedCard) combinedCard.style.display = 'none';
        const combinedSummary = document.getElementById('goalCombinedSummary');
        if (combinedSummary) combinedSummary.textContent = '';
        const combinedTable = document.getElementById('goalCombinedTable');
        if (combinedTable) combinedTable.innerHTML = '';

        const baseNS = engine.evaluateTree({}).northStarValue;
        const gap = targetVal - baseNS;
        const gapPct = Math.abs(baseNS) > 1e-6 ? (gap / Math.abs(baseNS)) * 100 : null;
        const leaves = engine.getLeafColumns();

        const constraints = getActiveGoalConstraints();
        const results = engine.solveAllGoalSeekToTarget(targetVal, constraints);
        const tbody = document.getElementById('goalSeekAllBody');
        if (!tbody) return;

        const expEl = document.getElementById('goalSeekExplanation');
        if (expEl) {
            expEl.style.display = 'block';
            expEl.innerHTML = `
            <details class="goal-method-details" open>
                <summary>单项反推方法论 · 四步法（点击展开 / 折叠）</summary>
                <div class="goal-framework">
                    <div class="goal-step"><div class="goal-step-num">1</div><div class="goal-step-body"><b>定目标缺口</b>：用「目标值 − 当前基准值」算出需要提升的差额。<div class="goal-sub">当前基准 ${fmtCol(baseNS, engine.northStarCol)} → 目标 ${fmtCol(targetVal, engine.northStarCol)}，需提升 <b>${gap >= 0 ? '+' : ''}${fmtCol(gap, engine.northStarCol)}</b>${gapPct !== null ? `（${gap >= 0 ? '+' : ''}${gapPct.toFixed(1)}%）` : ''}。</div></div></div>
                    <div class="goal-step"><div class="goal-step-num">2</div><div class="goal-step-body"><b>筛可调参数</b>：对每个底层参数在基准值上 ±5% 扰动一次，算弹性 = 北极星相对变化 ÷ 参数相对变化，剔除弹性 ≈ 0 的参数。<div class="goal-sub">弹性 ×4.8 表示该参数每 +1%，北极星约 +4.8%；正数同向、负数反向。</div></div></div>
                    <div class="goal-step"><div class="goal-step-num">3</div><div class="goal-step-body"><b>逐个二分反推</b>：每次只调一个参数、其余参数保持基准不变；在该参数历史可行区间内，用「32 点采样定位过零区间 + 40 次二分」解方程 <code>北极星(参数)=目标值</code>，得到「需达到水平」。</div></div>
                    <div class="goal-step"><div class="goal-step-num">4</div><div class="goal-step-body"><b>排序与判定</b>：可达的排前，覆盖率 = 单项最多贡献 ÷ 目标缺口，覆盖率从高到低；覆盖率 &lt; 100% 说明单靠这一个参数不够，需看下方「多参数组合达标方案」。</div></div>
                </div>
            </details>`;
        }

        if (results.length === 0) {
            tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; color:var(--text-muted); padding:20px;">未找到影响北极星指标的可调拆分项，请先配置公式或拟合关系。</td></tr>';
            lastGoalSeekResult = { targetVal, baseNS, gap, gapPct, results: [] };
            const saveBtn = document.getElementById('saveGoalReportBtn');
            if (saveBtn) saveBtn.disabled = true;
            return;
        }

        tbody.innerHTML = results.map(r => {
            const sign = r.change >= 0 ? '+' : '';
            const pctSign = r.changePct >= 0 ? '+' : '';
            const coveragePct = r.coverage !== undefined ? r.coverage * 100 : (Math.abs(gap) > 1e-9 ? (r.achievedDelta / gap) * 100 : 0);
            const achievedSign = r.achievedDelta >= 0 ? '+' : '';
            const coverageHtml = r.reachable
                ? '<span style="color:var(--alert-red); font-weight:700;">100.0%</span>'
                : `<span style="color:var(--green-dark); font-weight:700;">${coveragePct.toFixed(1)}%</span>`;
            const statusHtml = r.reachable
                ? '<span class="pill-badge-green">可达</span>'
                : `<span class="pill-badge-warn" title="区间 ${fmt(r.bounds[0])} ~ ${fmt(r.bounds[1])}">触及边界（最多贡献 ${achievedSign}${fmtNs(r.achievedDelta)}）</span>`;
            const basis = `${r.sensitivity !== undefined ? `弹性 ×${r.sensitivity.toFixed(2)} · ` : ''}`
                + `历史区间 [${fmt(r.bounds[0])} ~ ${fmt(r.bounds[1])}] · 其他参数保持不变`;
            return `<tr>
                <td><b>${r.leafName}</b></td>
                <td>${fmt(r.baseVal)}</td>
                <td><b style="color:var(--navy-deep);">${fmt(r.solvedVal)}</b></td>
                <td>${sign}${fmt(r.change)}</td>
                <td>${pctSign}${r.changePct.toFixed(1)}%</td>
                <td>${coverageHtml}</td>
                <td>${statusHtml}</td>
                <td style="font-size:11px; color:var(--text-muted); max-width:260px; white-space:normal;">${basis}</td>
                <td>
                    <button class="aux-action-btn" style="padding:3px 8px; font-size:11px;" data-gs-apply="${r.leafName}" data-gs-val="${r.solvedVal}">应用到测算</button>
                </td>
            </tr>`;
        }).join('');

        lastGoalSeekResult = { targetVal, baseNS, gap, gapPct, results };
        const saveBtn = document.getElementById('saveGoalReportBtn');
        if (saveBtn) saveBtn.disabled = false;

        tbody.querySelectorAll('[data-gs-apply]').forEach(btn => {
            btn.addEventListener('click', () => {
                const leaf = btn.getAttribute('data-gs-apply');
                const val = parseFloat(btn.getAttribute('data-gs-val'));
                leafOverrides = { [leaf]: val };
                switchView('calc-sim');
                showToast(`已将「${leaf} = ${fmt(val)}」应用到参数联动测算`, 'success');
            });
        });
    }

    function executeCombinedGoalSeekPage() {
        const targetVal = parseFloat(document.getElementById('goalPageTargetInput')?.value);
        if (isNaN(targetVal)) return showToast('请输入有效的北极星目标达标值', 'warn');

        const constraints = getActiveGoalConstraints();
        const result = engine.solveCombinedGoalSeek(targetVal, 6, constraints);
        lastCombinedGoalResult = result;
        if (!lastGoalSeekResult || Math.abs(lastGoalSeekResult.targetVal - targetVal) > 1e-9) {
            lastGoalSeekResult = {
                targetVal,
                baseNS: result.baseNS,
                gap: result.gap,
                gapPct: Math.abs(result.baseNS) > 1e-6 ? (result.gap / Math.abs(result.baseNS)) * 100 : null,
                results: []
            };
        }
        const saveGoalBtn = document.getElementById('saveGoalReportBtn');
        if (saveGoalBtn) saveGoalBtn.disabled = false;
        const card = document.getElementById('goalCombinedCard');
        const summary = document.getElementById('goalCombinedSummary');
        const table = document.getElementById('goalCombinedTable');
        if (!card || !table) return;
        card.style.display = 'block';

        const feasibleTxt = result.feasible
            ? `组合方案可达标（剩余偏差 ${fmtNs(result.remaining)}）`
            : `组合方案仍差 ${fmtNs(result.remaining)}，当前参数区间内无法完全达标`;
        if (summary) {
            summary.textContent = `目标 ${fmtNs(result.targetNS)} · 基准 ${fmtNs(result.baseNS)} · 组合后 ${fmtNs(result.achievedNS)} · ${feasibleTxt}`;
        }

        if (result.steps.length === 0) {
            table.innerHTML = '<tbody><tr><td colspan="7" style="text-align:center; color:var(--text-muted); padding:20px;">未找到可组合的底层参数，请检查目标值或指标树结构。</td></tr></tbody>';
            const emptyProcessEl = document.getElementById('goalCombinedProcess');
            if (emptyProcessEl) { emptyProcessEl.style.display = 'none'; emptyProcessEl.innerHTML = ''; }
            return;
        }

        let html = '<thead><tr><th>指标</th><th>基准值</th><th>建议值</th><th>调整幅度</th><th>百分比</th><th>对目标贡献</th><th>可行区间</th></tr></thead><tbody>';
        result.steps.forEach(s => {
            const sign = s.change >= 0 ? '+' : '';
            const pSign = s.changePct !== null && s.changePct >= 0 ? '+' : '';
            const sem = semanticDeltaClass(s.leafName, s.change);
            const color = sem === 'good' ? 'var(--alert-red)' : (sem === 'bad' ? 'var(--green-dark)' : 'var(--text-muted)');
            const contribColor = s.contribution >= 0 ? 'var(--alert-red)' : 'var(--green-dark)';
            html += `<tr>
                <td><b>${s.leafName}</b></td>
                <td class="tabular-num">${fmt(s.baseVal)}</td>
                <td class="tabular-num"><b style="color:var(--navy-deep);">${fmt(s.solvedVal)}</b></td>
                <td class="tabular-num" style="color:${color};">${sign}${fmt(s.change)}</td>
                <td class="tabular-num" style="color:${color};">${s.changePct !== null ? `${pSign}${s.changePct.toFixed(1)}%` : '-'}</td>
                <td class="tabular-num" style="color:${contribColor};">${s.contribution >= 0 ? '+' : ''}${fmtNs(s.contribution)}</td>
                <td class="tabular-num" style="font-size:11px; color:var(--text-muted);">${fmt(s.bounds[0])} ~ ${fmt(s.bounds[1])}</td>
            </tr>`;
        });
        html += '</tbody>';
        table.innerHTML = html;

        const processEl = document.getElementById('goalCombinedProcess');
        if (processEl) {
            processEl.style.display = 'block';
            let p = '';

            // 1. 方法论：纯步骤说明（不含数据，可折叠）
            p += `<details class="goal-method-details" open>`;
            p += `<summary>组合达标方法论 · 五步法（点击展开 / 折叠）</summary>`;
            p += `<div class="goal-framework">`;
            p += `<div class="goal-step"><div class="goal-step-num">1</div><div class="goal-step-body"><b>算最大潜在贡献</b>：对每个参数取历史可行区间边界，计算「最多能拉动北极星多少」。斜率 = 参数每 +1 个单位北极星变化多少，可调空间 = 边界值 − 基准值。</div></div>`;
            p += `<div class="goal-step"><div class="goal-step-num">2</div><div class="goal-step-body"><b>选参与组合的参数</b>：按最大潜在贡献从大到小排序，挑出影响最大的前 6 个。</div></div>`;
            p += `<div class="goal-step"><div class="goal-step-num">3</div><div class="goal-step-body"><b>按剩余潜力分摊缺口</b>：把当前剩余缺口，按各参数「剩余可贡献潜力」的占比分配，潜力大的承担更多。</div></div>`;
            p += `<div class="goal-step"><div class="goal-step-num">4</div><div class="goal-step-body"><b>逐轮迭代校正</b>：每轮调整后重新计算北极星，得到新的剩余缺口，再按新占比继续分配，直到剩余缺口小于容差。</div></div>`;
            p += `<div class="goal-step"><div class="goal-step-num">5</div><div class="goal-step-body"><b>二分补足剩余缺口</b>：比例分配后若仍有少量剩余，选贡献最大的参数，在可行区间内用二分法把剩余缺口补到目标。</div></div>`;
            p += `</div>`;
            p += `</details>`;

            // 2. 计算过程明细（与方法论分开，展示每一步的实际数值）
            p += `<div class="goal-process-title">计算过程明细</div>`;
            if (result.selection && result.selection.length > 0) {
                p += `<div class="goal-table-label">① 参与组合的参数筛选（对应步骤 1-2）</div>`;
                p += `<table class="studio-table"><thead><tr><th>参数</th><th>基准值</th><th>可行区间</th><th>最大潜在贡献</th></tr></thead><tbody>`;
                result.selection.forEach(s => {
                    p += `<tr><td>${s.leafName}</td><td class="tabular-num">${fmt(s.baseVal)}</td>`
                        + `<td class="tabular-num" style="font-size:11px;">${fmt(s.lo)} ~ ${fmt(s.hi)}</td>`
                        + `<td class="tabular-num">${s.potential >= 0 ? '+' : ''}${fmtNs(s.potential)}</td></tr>`;
                });
                p += `</tbody></table>`;
                p += `<div class="goal-table-note">最大潜在贡献 = 弹性 × 可调空间；按它从大到小排序后取前 6 个参与组合。</div>`;
            }
            if (result.iterations && result.iterations.length > 0) {
                p += `<div class="goal-table-label">② 逐轮迭代（对应步骤 3-4）</div>`;
                p += `<div style="max-height:300px; overflow:auto;"><table class="studio-table"><thead><tr><th>轮次</th><th>调整前</th><th>剩余缺口</th><th>本轮调整</th><th>调整后</th><th>剩余偏差</th></tr></thead><tbody>`;
                result.iterations.forEach(it => {
                    const acts = it.allocations
                        .filter(a => Math.abs(a.afterVal - a.beforeVal) > 1e-6)
                        .map(a => `${a.leafName} ${a.afterVal - a.beforeVal >= 0 ? '+' : ''}${fmt(a.afterVal - a.beforeVal)}`)
                        .join('<br>');
                    p += `<tr><td>第 ${it.round} 轮</td><td class="tabular-num">${fmtNs(it.beforeNS)}</td>`
                        + `<td class="tabular-num">${fmtNs(it.remainingBefore)}</td>`
                        + `<td style="font-size:11px; line-height:1.5;">${acts || '—'}</td>`
                        + `<td class="tabular-num">${fmtNs(it.afterNS)}</td>`
                        + `<td class="tabular-num">${fmtNs(it.remainingAfter)}</td></tr>`;
                });
                p += `</tbody></table></div>`;
                p += `<div class="goal-table-note">每轮把「剩余缺口」按剩余潜力占比分给各参数，重算北极星后得到新的「剩余偏差」。</div>`;
            }
            if (result.fallbackSteps && result.fallbackSteps.length > 0) {
                p += `<div class="goal-table-label">③ 二分补足（对应步骤 5）</div>`;
                p += `<table class="studio-table"><thead><tr><th>参数</th><th>补足前</th><th>剩余缺口</th><th>调整后</th><th>最终偏差</th></tr></thead><tbody>`;
                result.fallbackSteps.forEach(s => {
                    p += `<tr><td>${s.leafName}</td><td class="tabular-num">${fmtNs(s.beforeNS)}</td>`
                        + `<td class="tabular-num">${fmtNs(s.remainingBefore)}</td>`
                        + `<td class="tabular-num">${fmtNs(s.afterNS)}</td>`
                        + `<td class="tabular-num">${fmtNs(s.remainingAfter)}</td></tr>`;
                });
                p += `</tbody></table>`;
            }

            // 3. 结论
            p += `<div style="font-size:11.5px; color:var(--text-secondary); line-height:1.8; margin-top:10px;">`
                + `<b>结论：</b>当前基准 ${fmtNs(result.baseNS)}，目标 ${fmtNs(result.targetNS)}，目标缺口 ${fmtNs(result.gap)}；`
                + `按上述 ${result.steps.length} 项组合调整后为 ${fmtNs(result.achievedNS)}，`
                + (result.feasible ? '已达到目标。' : `仍差 ${fmtNs(result.remaining)}，现有可行区间内无法完全达标，需要放宽参数边界或增加新的调整杠杆。`)
                + `</div>`;
            processEl.innerHTML = p;
        }
    }

    function applyCombinedGoalToSim() {
        if (!lastCombinedGoalResult || Object.keys(lastCombinedGoalResult.overrides || {}).length === 0) {
            return showToast('请先生成组合达标方案', 'warn');
        }
        leafOverrides = { ...lastCombinedGoalResult.overrides };
        switchView('calc-sim');
        showToast(`已将 ${Object.keys(leafOverrides).length} 项组合参数应用到参数联动测算`, 'success');
    }

    let _rpIdSeq = 0;
    function nextReportId(prefix = 'rp') {
        return `${prefix}_${Date.now()}_${++_rpIdSeq}`;
    }

    function buildGoalSeekReportMarkdown(g, c) {
        const nsName = engine.northStarCol;
        const sign = g.gap >= 0 ? '+' : '';
        const sortedSteps = (c && c.steps) ? [...c.steps].sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution)) : [];

        let md = `# 目标达标反推报告 · ${nsName}\n\n`;

        // 一、核心结论（具体到优化哪几项、优化多少）
        md += `## 一、核心结论\n\n`;
        md += `当前 ${nsName} **${fmtNs(g.baseNS)}**，目标 **${fmtNs(g.targetVal)}**，距离目标还差 **${fmtNsDelta(g.gap)}**${g.gapPct !== null ? `（${sign}${g.gapPct.toFixed(1)}%）` : ''}。\n\n`;
        if (sortedSteps.length > 0) {
            const actionsDesc = sortedSteps.map(s => {
                const dir = s.change >= 0 ? '提升' : '降低';
                const pct = Math.abs(s.changePct || 0).toFixed(1);
                const absTxt = fmtCol(Math.abs(s.change), s.leafName);
                const sem = semanticDeltaClass(s.leafName, s.change);
                const tok = sem === 'good' ? 'good' : (sem === 'bad' ? 'bad' : 'muted');
                return `${s.leafName} ::${tok}[${dir} ${absTxt}（${s.change >= 0 ? '+' : '-'}${pct}%）]`;
            }).join('、');
            md += `为达成目标，需优化 **${sortedSteps.length} 项指标**：${actionsDesc}。\n\n`;
            md += c.feasible
                ? `按此组合调整后，${nsName} 可达到 **${fmtNs(c.achievedNS)}**，**可以达到目标**。\n\n`
                : `在现有可行区间内，组合调整最多达到 **${fmtNs(c.achievedNS)}**，仍差 **${fmtNsDelta(c.remaining)}**，**无法完全达标**，需要放宽参数边界或下调目标。\n\n`;
        } else {
            md += `建议参考下方单项反推结果，评估达标可行性。\n\n`;
        }

        // 二、达成目标需要做什么（重点）
        if (sortedSteps.length > 0) {
            md += `## 二、达成目标需要做什么\n\n`;
            md += `为达成目标，建议按以下优先级优化指标：\n\n`;
            md += `| 优先级 | 指标 | 当前水平 | 需调整到 | 调整幅度 | 变动比例 | 对目标贡献 |\n|---|---|---|---|---|---|---|\n`;
            sortedSteps.forEach((s, i) => {
                const sSign = s.change >= 0 ? '+' : '';
                const pSign = s.changePct !== null && s.changePct >= 0 ? '+' : '';
                const sem = semanticDeltaClass(s.leafName, s.change);
                const tok = sem === 'good' ? 'good' : (sem === 'bad' ? 'bad' : 'muted');
                const contribSem = nsDeltaSemantic(s.contribution);
                md += `| ${i + 1} | ${s.leafName} | ${fmt(s.baseVal)} | ${fmt(s.solvedVal)} | ::${tok}[${sSign}${fmt(s.change)}] | ::${tok}[${s.changePct !== null ? `${pSign}${s.changePct.toFixed(1)}%` : '-'}] | ::${contribSem}[${fmtNsDelta(s.contribution)}] |\n`;
            });
            md += `\n`;
        }

        // 三、单项反推参考（全部指标）
        if (g.results && g.results.length > 0) {
            const reachable = g.results.filter(r => r.reachable);
            md += `## 三、单项反推参考\n\n`;
            md += `共 ${g.results.length} 个可调项，其中 **${reachable.length} 个单项可达**，其余触及边界（需要组合调整）。\n\n`;
            md += `| 指标 | 当前基准值 | 单项需达到 | 调整幅度 | 变动比例 | 可行性 |\n|---|---|---|---|---|---|\n`;
            g.results.forEach(r => {
                const s = r.change >= 0 ? '+' : '';
                const ps = r.changePct >= 0 ? '+' : '';
                const sem = semanticDeltaClass(r.leafName, r.change);
                const tok = sem === 'good' ? 'good' : (sem === 'bad' ? 'bad' : 'muted');
                md += `| ${r.leafName} | ${fmt(r.baseVal)} | ${fmt(r.solvedVal)} | ::${tok}[${s}${fmt(r.change)}] | ::${tok}[${ps}${r.changePct.toFixed(1)}%] | ${r.reachable ? '可达' : `触及边界（覆盖 ${(r.coverage !== undefined ? r.coverage * 100 : 0).toFixed(1)}%）`} |\n`;
            });
            md += `\n`;
        }

        md += `\n> 颜色说明：红色 = 利好，绿色 = 利空。\n`;
        return md;
    }

    function saveGoalSeekReport() {
        const g = lastGoalSeekResult;
        if (!g) return showToast('请先执行目标达标反推', 'warn');
        const nsName = engine.northStarCol;
        const sign = g.gap >= 0 ? '+' : '';
        const md = buildGoalSeekReportMarkdown(g, lastCombinedGoalResult);
        const now = new Date().toLocaleString('zh-CN', { hour12: false });
        const targetLabel = g.gapPct !== null ? `${sign}${g.gapPct.toFixed(1)}%` : fmtNs(g.targetVal);
        savedReports.unshift({
            id: nextReportId('rp'),
            name: `目标达标反推 · ${nsName} ${targetLabel}`,
            createdAt: now,
            type: 'goal',
            treeSchemeId: calcTreeSchemeId || null,
            treeSchemeName: getSchemeNameById(calcTreeSchemeId),
            backtrack: { targetVal: g.targetVal },
            markdown: md
        });
        persistReportState();
        renderSavedReportList();
        showToast('已保存目标达标反推报告，可在「经营测算报告」页查看', 'success');
    }

    function getPeriodLabels() {
        const seen = new Set();
        const labels = [];
        engine.rawData.forEach(r => {
            const t = String(r[engine.timeCol] ?? '').trim();
            if (t && !seen.has(t)) { seen.add(t); labels.push(t); }
        });
        return labels;
    }

    function renderCalcPeriodView() {
        ensureDefaultCalcScheme();
        renderAllTreeSchemeSelectors();
        const guard = document.getElementById('periodEmptyGuard');
        const main = document.getElementById('periodMainContent');
        const metaEl = document.getElementById('periodSchemeMeta');
        const btn = document.getElementById('periodGoBuilderBtn');
        const titleEl = guard?.querySelector('h3');
        const textEl = guard?.querySelector('p');
        const calcTs = calcTreeSchemeId ? treeSchemes.find(t => t.id === calcTreeSchemeId) : null;

        if (!calcTs) {
            if (metaEl) metaEl.textContent = treeSchemes.length ? '尚未选择测算方案' : '尚未创建体系方案';
            if (guard) guard.style.display = 'block';
            if (main) main.style.display = 'none';
            if (titleEl) titleEl.textContent = '尚未选择测算方案';
            if (textEl) textEl.textContent = '请先在左上角「测算所用体系方案」中选择一套已完成拆解的方案。';
            if (btn) btn.style.display = '';
            return;
        }
        if (activeTreeSchemeId !== calcTreeSchemeId) {
            applyTreeSchemeToEngine(calcTreeSchemeId, false);
            leafOverrides = {};
        }
        const rootNode = engine.nodes[engine.northStarCol];
        if (!rootNode || rootNode.type === 'leaf') {
            if (metaEl) metaEl.textContent = '当前北极星尚未配置下级拆分';
            if (guard) guard.style.display = 'block';
            if (main) main.style.display = 'none';
            if (titleEl) titleEl.textContent = '当前北极星指标尚未配置下级拆分关系';
            if (textEl) textEl.textContent = '请先在「指标体系设计」中完成公式或拟合关系配置。';
            if (btn) btn.style.display = '';
            return;
        }
        if (guard) guard.style.display = 'none';
        if (main) main.style.display = 'block';
        if (metaEl) metaEl.textContent = `建模方式：${MODE_LABELS[calcTs.mode] || '混合'} · 更新于 ${calcTs.updatedAt || '-'}`;

        const periods = getPeriodLabels();
        if (periods.length < 2) {
            if (titleEl) titleEl.textContent = '当前数据集周期数量不足';
            if (textEl) textEl.textContent = '至少需要 2 个时间周期才能进行周期变动对比。';
            if (guard) guard.style.display = 'block';
            if (main) main.style.display = 'none';
            return;
        }
        const len = Math.max(1, Math.floor(periods.length / 2));
        const fill = (id, selected) => {
            const el = document.getElementById(id);
            if (!el) return;
            el.innerHTML = periods.map((p, i) => `<option value="${i}" ${i === selected ? 'selected' : ''}>${p}</option>`).join('');
        };
        fill('periodBaseStart', 0);
        fill('periodBaseEnd', len - 1);
        fill('periodCompStart', periods.length - len);
        fill('periodCompEnd', periods.length - 1);
        lastPeriodCompareResult = null;
        const saveBtn = document.getElementById('savePeriodCompareReportBtn');
        if (saveBtn) saveBtn.disabled = true;
        runPeriodCompare();
    }

    function evaluatePeriodRange(startIdx, endIdx, periods) {
        const labels = new Set(periods.slice(startIdx, endIdx + 1));
        const rows = engine.rawData.filter(r => labels.has(String(r[engine.timeCol] ?? '').trim()));
        if (rows.length === 0) throw new Error('所选周期范围内没有数据');
        const tmp = new window.UnifiedCausalEngine();
        tmp.loadDataset(engine.allHeaders.slice(), rows, engine.timeCol, engine.timeGrain);
        tmp.metricMeta = JSON.parse(JSON.stringify(engine.metricMeta || {}));
        tmp.northStarCol = engine.northStarCol;
        tmp.nodes = {};
        engine.columns.forEach(c => {
            const n = engine.nodes[c.name];
            tmp.nodes[c.name] = n ? JSON.parse(JSON.stringify(n)) : { type: 'leaf' };
        });
        return {
            res: tmp.evaluateTree({}),
            rowsCount: rows.length,
            startLabel: periods[startIdx],
            endLabel: periods[endIdx],
            rangeLabel: startIdx === endIdx ? periods[startIdx] : `${periods[startIdx]}~${periods[endIdx]}`
        };
    }

    function runPeriodCompare() {
        const periods = getPeriodLabels();
        const bStart = Number(document.getElementById('periodBaseStart')?.value);
        const bEnd = Number(document.getElementById('periodBaseEnd')?.value);
        const cStart = Number(document.getElementById('periodCompStart')?.value);
        const cEnd = Number(document.getElementById('periodCompEnd')?.value);
        if ([bStart, bEnd, cStart, cEnd].some(v => !isFinite(v) || v < 0 || v >= periods.length)) {
            return showToast('请选择完整的基准周期和对比周期', 'warn');
        }
        if (bStart > bEnd) return showToast('基准周期的开始不能晚于结束', 'warn');
        if (cStart > cEnd) return showToast('对比周期的开始不能晚于结束', 'warn');

        let base, comp;
        try {
            base = evaluatePeriodRange(bStart, bEnd, periods);
            comp = evaluatePeriodRange(cStart, cEnd, periods);
        } catch (e) {
            return showToast(`周期变动对比失败：${e.message}`, 'error');
        }

        const baseNS = base.res.northStarValue;
        const compNS = comp.res.northStarValue;
        const delta = compNS - baseNS;
        const pct = Math.abs(baseNS) > 1e-6 ? (delta / Math.abs(baseNS)) * 100 : null;
        const reachable = engine.getReachableCols(engine.northStarCol);
        const baseValues = base.res.values;
        const compValues = comp.res.values;

        const nameEl = document.getElementById('periodBannerName');
        if (nameEl) nameEl.textContent = `${engine.northStarCol} · 周期变动对比`;
        const descEl = document.getElementById('periodBannerDesc');
        if (descEl) descEl.textContent = `基准 ${base.startLabel} ~ ${base.endLabel}（${base.rowsCount} 期） vs 对比 ${comp.startLabel} ~ ${comp.endLabel}（${comp.rowsCount} 期）`;

        const kpiBase = document.getElementById('periodKpiBase');
        const kpiComp = document.getElementById('periodKpiComp');
        const kpiDelta = document.getElementById('periodKpiDelta');
        const sign = delta >= 0 ? '+' : '';
        if (kpiBase) kpiBase.textContent = fmtCol(baseNS, engine.northStarCol);
        if (kpiComp) kpiComp.textContent = fmtCol(compNS, engine.northStarCol);
        if (kpiDelta) {
            kpiDelta.textContent = `${sign}${fmtCol(delta, engine.northStarCol)}${pct !== null ? `（${sign}${pct.toFixed(1)}%）` : ''}`;
            const sem = semanticDeltaClass(engine.northStarCol, delta);
            kpiDelta.style.color = sem === 'good' ? 'var(--alert-red)' : (sem === 'bad' ? 'var(--green-dark)' : 'var(--text-muted)');
        }

        const leaves = engine.getLeafColumns();
        const baseOv = {}, compOv = {};
        leaves.forEach(l => {
            baseOv[l] = typeof baseValues[l] === 'number' ? baseValues[l] : 0;
            compOv[l] = typeof compValues[l] === 'number' ? compValues[l] : 0;
        });
        const periodAttr = engine.computeAttributionBetween(baseOv, compOv);
        periodAttr.factors.sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
        renderWaterfallChart({
            attr: periodAttr,
            chartKey: 'periodWaterfall',
            domId: 'periodWaterfallChart',
            summaryId: 'periodWaterfallSummary',
            baseLabel: '基准周期',
            finalLabel: '对比周期',
            baseLeafValues: baseOv,
            finalLeafValues: compOv
        });
        const periodSummaryEl = document.getElementById('periodWaterfallSummary');
        if (periodSummaryEl && periodAttr.factors.length > 0) {
            const top = periodAttr.factors[0];
            periodSummaryEl.textContent += `；影响最大：${top.name}（${top.value >= 0 ? '利好' : '利空'}，${top.value >= 0 ? '+' : ''}${fmt(top.value)}）`;
        }

        renderStep3TreeCards(baseValues, compValues, 'periodTreeCards');

        lastPeriodCompareResult = {
            baseLabel: base.rangeLabel,
            compLabel: comp.rangeLabel,
            baseNS, compNS, delta, pct, reachable, baseValues, compValues,
            baseLeafValues: baseOv,
            compLeafValues: compOv,
            attrFactors: periodAttr.factors,
            baseRows: base.rowsCount, compRows: comp.rowsCount
        };
        const saveBtn = document.getElementById('savePeriodCompareReportBtn');
        if (saveBtn) saveBtn.disabled = false;
    }

    function buildPeriodCompareReportMarkdown(r) {
        const nsName = engine.northStarCol;

        const levelNames = ['顶层', '一级分类', '二级分类', '三级分类', '四级分类'];
        const levels = buildTreeLevels(engine.northStarCol);
        const levelOf = {};
        levels.forEach((cols, lvlIdx) => {
            cols.forEach(col => { levelOf[col] = levelNames[lvlIdx] || `${lvlIdx}级分类`; });
        });

        const drivers = (r.attrFactors || []).map(f => {
            const b = typeof r.baseLeafValues[f.name] === 'number' ? r.baseLeafValues[f.name] : 0;
            const c = typeof r.compLeafValues[f.name] === 'number' ? r.compLeafValues[f.name] : 0;
            const d = c - b;
            const p = Math.abs(b) > 1e-6 ? (d / Math.abs(b)) * 100 : null;
            return {
                name: f.name,
                level: levelOf[f.name] || '底层输入',
                b, c, d, p,
                value: f.value,
                contribPct: Math.abs(r.baseNS) > 1e-6 ? (f.value / Math.abs(r.baseNS)) * 100 : null,
                move: d > 1e-9 ? '上升' : (d < -1e-9 ? '下降' : '持平')
            };
        });
        const byPct = (a, b) => Math.abs(b.contribPct || 0) - Math.abs(a.contribPct || 0);
        const favorable = drivers.filter(f => f.value >= 0).sort(byPct);
        const adverse = drivers.filter(f => f.value < 0).sort(byPct);
        const sign = r.delta >= 0 ? '+' : '';
        const dirWord = r.delta >= 0 ? '上升' : '下降';
        const deltaToken = nsDeltaSemantic(r.delta);
        const deltaText = `::${deltaToken}[${sign}${fmtNs(r.delta)}${r.pct !== null ? `（${sign}${r.pct.toFixed(1)}%）` : ''}]`;

        let conclusion = `${nsName}${dirWord} ${deltaText}。`;
        if (favorable[0]) conclusion += ` 最大利好因素是「${favorable[0].name}」，贡献 ::good[${fmtNsDelta(favorable[0].value)}]；`;
        if (adverse[0]) conclusion += ` 最大利空因素是「${adverse[0].name}」，影响 ::bad[${fmtNsDelta(adverse[0].value)}]。`;
        if (favorable.length === 0 && adverse.length === 0) conclusion += ' 两个周期底层参数没有明显变化。';

        const driverTable = (list, token) => {
            if (list.length === 0) return '无。\n\n';
            let t = `| 指标 | 层级 | 指标变化 | 对${nsName}贡献 | 贡献占比 |\n|---|---|---|---|---|\n`;
            list.slice(0, 10).forEach(f => {
                const moveTxt = `${f.move} ${f.d >= 0 ? '+' : ''}${fmt(f.d)}${f.p !== null ? `（${f.d >= 0 ? '+' : ''}${f.p.toFixed(1)}%）` : ''}`;
                const cSign = f.value >= 0 ? '+' : '';
                const cpTxt = f.contribPct !== null ? `${cSign}${f.contribPct.toFixed(1)}%` : '-';
                t += `| ${f.name} | ${f.level} | ${moveTxt} | ::${token}[${fmtNsDelta(f.value)}] | ::${token}[${cpTxt}] |\n`;
            });
            return t + '\n';
        };

        let md = `# 周期变动对比报告\n\n`
            + `- 指标：${nsName}\n`
            + `- 基准周期：${r.baseLabel}（${r.baseRows} 期）\n`
            + `- 对比周期：${r.compLabel}（${r.compRows} 期）\n`
            + `- 基准值：${fmtNs(r.baseNS)}\n`
            + `- 对比值：${fmtNs(r.compNS)}\n`
            + `- 变动：${sign}${fmtNs(r.delta)}${r.pct !== null ? `（${sign}${r.pct.toFixed(1)}%）` : ''}\n\n`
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
                const b = typeof r.baseValues[col] === 'number' ? r.baseValues[col] : 0;
                const c = typeof r.compValues[col] === 'number' ? r.compValues[col] : 0;
                const d = c - b;
                const p = Math.abs(b) > 1e-6 ? (d / Math.abs(b)) * 100 : null;
                const sem = semanticDeltaClass(col, d);
                const tok = sem === 'good' ? 'good' : (sem === 'bad' ? 'bad' : 'muted');
                const dTxt = `${d >= 0 ? '+' : ''}${fmtCol(d, col)}`;
                const pTxt = p !== null ? `${d >= 0 ? '+' : ''}${p.toFixed(1)}%` : '-';
                const lvlToken = `::lvl${Math.min(lvlIdx, 4)}[${lvlLabel}]`;
                md += `| ${lvlToken} | ${col} | ${fmtCol(b, col)} | ${fmtCol(c, col)} | ::${tok}[${dTxt}] | ::${tok}[${pTxt}] |\n`;
            });
        });

        md += `\n> 颜色说明：红色 = 利好，绿色 = 利空；贡献占比 = 该指标贡献 ÷ 基准${nsName}值。\n`;
        return md;
    }

    function savePeriodCompareReport() {
        const r = lastPeriodCompareResult;
        if (!r) return showToast('请先计算周期变动对比', 'warn');
        const md = buildPeriodCompareReportMarkdown(r);
        const now = new Date().toLocaleString('zh-CN', { hour12: false });
        savedReports.unshift({
            id: nextReportId('rp'),
            name: `周期变动对比 ${r.baseLabel} → ${r.compLabel}`,
            createdAt: now,
            type: 'period',
            treeSchemeId: calcTreeSchemeId || null,
            treeSchemeName: getSchemeNameById(calcTreeSchemeId),
            backtrack: { baseLabel: r.baseLabel, compLabel: r.compLabel },
            markdown: md
        });
        persistReportState();
        renderSavedReportList();
        showToast('已保存周期变动对比报告，可在「经营测算报告」页查看', 'success');
    }

    function persistSchemes() {
        const ds = datasets.find(d => d.id === activeDatasetId);
        if (ds) {
            ds.schemes = JSON.parse(JSON.stringify(schemes));
            persistDatasets();
        }
    }

    // 当前测算方案下的情景（不同体系方案之间互不串用）
    function getCalcScopedSchemes() {
        if (!calcTreeSchemeId) return [];
        return schemes.filter(s => s.treeSchemeId === calcTreeSchemeId);
    }

    function saveScheme() {
        const scoped = getCalcScopedSchemes();
        const name = `情景 ${scoped.length + 1}`;
        const result = engine.evaluateTree(leafOverrides);
        schemes.push({
            id: 'sc_' + Date.now(),
            name,
            treeSchemeId: calcTreeSchemeId || activeTreeSchemeId,
            overrides: { ...leafOverrides },
            result,
            createdAt: Date.now(),
            savedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false })
        });
        persistSchemes();
        renderSchemeList();
        showToast(`已保存为「${name}」，点击可回载参数`, 'success');
    }

    function deleteScheme(id) {
        schemes = schemes.filter(s => s.id !== id);
        persistSchemes();
        renderSchemeList();
        if (currentView === 'calc-compare') renderCalcCompareView();
    }

    function renderSchemeList() {
        const wrap = document.getElementById('schemeListWrap');
        if (!wrap) return;
        const scoped = getCalcScopedSchemes();
        if (scoped.length === 0) {
            wrap.innerHTML = `
                <div class="scheme-list-empty">
                    <div class="scheme-list-empty-title">暂无情景方案</div>
                    <div class="scheme-list-empty-sub">调整参数后点击「保存当前情景」，即可在此回载与对比</div>
                </div>`;
            return;
        }
        wrap.innerHTML = scoped.map(s => {
            const liveVal = engine.columns.length > 0 ? engine.evaluateTree(s.overrides || {}).northStarValue : (s.result?.northStarValue || 0);
            return `
                <div class="scheme-list-item" data-load="${s.id}" title="点击回载「${s.name}」的参数（保存于 ${s.savedAt}）">
                    <span class="scheme-list-name">${s.name}</span>
                    <span class="scheme-list-kpi tabular-num">${fmtNs(liveVal)}</span>
                    <button class="mini-icon-btn danger" data-del="${s.id}">删除</button>
                </div>
            `;
        }).join('');
        wrap.querySelectorAll('[data-load]').forEach(row => {
            row.addEventListener('click', e => {
                if (e.target.closest('[data-del]')) return;
                const sc = schemes.find(x => x.id === row.getAttribute('data-load'));
                if (!sc) return;
                leafOverrides = { ...(sc.overrides || {}) };
                renderCalcSimView();
                showToast(`已回载「${sc.name}」参数`, 'info');
            });
        });
        wrap.querySelectorAll('[data-del]').forEach(btn => {
            btn.addEventListener('click', async e => {
                e.stopPropagation();
                if (await appConfirm('确定删除该情景吗？', '删除测算情景')) deleteScheme(btn.getAttribute('data-del'));
            });
        });
    }

    function persistReportState() {
        const ds = datasets.find(d => d.id === activeDatasetId);
        if (ds) {
            ds.savedReports = JSON.parse(JSON.stringify(savedReports));
            persistDatasets();
        }
    }

    // 生成当前情景对比快照（用于报告列表点击查看）
    function openReportDetail(id) {
        const r = getAllSavedReports().find(x => x.id === id);
        if (!r) return showToast('报告不存在或已删除', 'warn');
        currentReportDetail = r;
        activeReportMarkdown = r.markdown || '';
        activeReportName = r.name || '';
        switchView('calc-report-detail');
    }

    function renderCalcReportDetailView() {
        const r = currentReportDetail;
        if (!r) {
            switchView('calc-compare');
            return;
        }
        const typeLabel = r.type === 'period' ? '周期变动对比' : (r.type === 'goal' ? '目标达标反推' : (r.type === 'autopilot' ? '一键自动分析' : '参数联动测算'));
        const typeEl = document.getElementById('reportDetailType');
        if (typeEl) typeEl.textContent = typeLabel;
        const titleEl = document.getElementById('reportDetailTitle');
        if (titleEl) titleEl.textContent = r.name || '经营测算报告';
        const metaEl = document.getElementById('reportDetailMeta');
        if (metaEl) metaEl.textContent = `应用指标体系：${r._schemeName || r.treeSchemeName || '-'} · 所属数据集：${r._dsName || '-'} · 保存时间：${r.createdAt || '-'}`;
        const content = document.getElementById('reportDetailContent');
        if (content) {
            content.innerHTML = aiAgent.simpleMarkdownToHtml(r.markdown || '');
            content.dataset.rawMd = r.markdown || '';
        }
        activeReportMarkdown = r.markdown || null;
        activeReportName = r.name || '';
    }

    // 从报告详情回溯到对应测算页，并恢复当时的筛选状态
    function backtrackReport() {
        const r = currentReportDetail;
        if (!r) return;
        if (r._dsId && r._dsId !== activeDatasetId) {
            activateDataset(r._dsId);
        }
        if (r.treeSchemeId && treeSchemes.some(t => t.id === r.treeSchemeId)) {
            calcTreeSchemeId = r.treeSchemeId;
            applyTreeSchemeToEngine(r.treeSchemeId, false);
        } else if (!calcTreeSchemeId && activeTreeSchemeId) {
            calcTreeSchemeId = activeTreeSchemeId;
            applyTreeSchemeToEngine(activeTreeSchemeId, false);
        }
        leafOverrides = {};
        const bt = r.backtrack || {};

        if (r.type === 'period') {
            switchView('calc-period');
            const periods = getPeriodLabels();
            const setSel = (id, label) => {
                const el = document.getElementById(id);
                if (!el || !label) return;
                const idx = periods.indexOf(String(label).trim());
                if (idx >= 0) el.value = idx;
            };
            if (bt.baseLabel) {
                const parts = String(bt.baseLabel).split('~');
                setSel('periodBaseStart', parts[0]);
                setSel('periodBaseEnd', parts[parts.length - 1]);
            }
            if (bt.compLabel) {
                const parts = String(bt.compLabel).split('~');
                setSel('periodCompStart', parts[0]);
                setSel('periodCompEnd', parts[parts.length - 1]);
            }
            runPeriodCompare();
        } else if (r.type === 'goal') {
            switchView('calc-goal');
            const input = document.getElementById('goalPageTargetInput');
            if (input && bt.targetVal !== undefined) {
                input.value = bt.targetVal;
                executeAllGoalSeekPage();
                // 同时生成多参数组合达标结果
                executeCombinedGoalSeekPage();
            }
        } else if (r.type === 'sim') {
            if (Array.isArray(bt.schemes) && bt.schemes.length) {
                schemes = bt.schemes.map((s, i) => ({
                    id: 'sc_bk_' + Date.now() + '_' + i,
                    name: s.name,
                    treeSchemeId: calcTreeSchemeId || activeTreeSchemeId,
                    overrides: { ...(s.overrides || {}) },
                    result: engine.evaluateTree(s.overrides || {}),
                    createdAt: Date.now(),
                    savedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false })
                }));
                persistSchemes();
            }
            switchView('calc-sim');
        } else {
            switchView('calc-compare');
        }
        showToast('已回溯到对应测算页面并恢复筛选状态', 'info');
    }

    // 保存参数联动测算报告
    function saveCompareReport() {
        if (!calcTreeSchemeId) return showToast('请先选择测算所用的体系方案', 'warn');
        const scoped = getCalcScopedSchemes();
        if (scoped.length === 0) return showToast('请先保存至少一个测算情景，再保存测算报告', 'warn');
        const md = aiAgent.generateExecutiveReport(engine, leafOverrides, scoped);
        const now = new Date().toLocaleString('zh-CN', { hour12: false });
        const schemeName = getSchemeNameById(calcTreeSchemeId) || '未命名体系';
        const rep = {
            id: nextReportId('rp'),
            name: `参数联动测算 · ${schemeName} · ${scoped.length}个情景`,
            createdAt: now,
            type: 'sim',
            treeSchemeId: calcTreeSchemeId || null,
            treeSchemeName: getSchemeNameById(calcTreeSchemeId),
            backtrack: { schemes: scoped.map(s => ({ name: s.name, overrides: { ...(s.overrides || {}) } })) },
            markdown: md
        };
        savedReports.unshift(rep);
        persistReportState();
        renderSavedReportList();
        showToast(`已保存「${rep.name}」，可在「经营测算报告」页查看`, 'success');
    }

    // 按方案 id 查找体系方案名称（跨数据集）
    function getSchemeNameById(schemeId) {
        if (!schemeId) return '';
        for (const ds of datasets) {
            const ts = (ds.treeSchemes || []).find(t => t.id === schemeId);
            if (ts) return ts.name;
        }
        return '';
    }

    // 汇总所有数据集下的报告（自动清理已删除体系方案遗留的孤儿报告）
    function getAllSavedReports() {
        const all = [];
        let pruned = false;
        datasets.forEach(ds => {
            const tsList = Array.isArray(ds.treeSchemes) ? ds.treeSchemes : [];
            const validIds = new Set(tsList.map(t => t.id));
            const validNames = new Set(tsList.map(t => t.name));
            const rawReports = Array.isArray(ds.savedReports) ? ds.savedReports : [];
            const kept = rawReports.filter(r => {
                if (r.treeSchemeId) return validIds.has(r.treeSchemeId);
                if (r.treeSchemeName) return validNames.has(r.treeSchemeName);
                return tsList.length > 0;
            });
            if (kept.length !== rawReports.length) {
                ds.savedReports = kept;
                if (ds.id === activeDatasetId) savedReports = kept;
                pruned = true;
            }
            kept.forEach(r => {
                const schemeName = getSchemeNameById(r.treeSchemeId) || r.treeSchemeName;
                all.push({
                    ...r,
                    _dsId: ds.id,
                    _dsName: ds.name || '未命名数据集',
                    _schemeName: schemeName || (tsList.length === 1 ? tsList[0].name : '') || '—'
                });
            });
        });
        if (pruned) persistDatasets();
        all.sort((a, b) => timeValue(b.createdAt) - timeValue(a.createdAt));
        return all;
    }

    function renderSavedReportList() {
        const box = document.getElementById('savedReportList');
        if (!box) return;
        const allReports = getAllSavedReports();
        const typeLabel = (t) => t === 'period' ? '周期变动对比' : (t === 'goal' ? '目标达标反推' : (t === 'autopilot' ? '一键自动分析' : '参数联动测算'));
        const typeBadgeClass = (t) => t === 'period' ? 'pill-badge-teal' : (t === 'goal' ? 'pill-badge-purple' : (t === 'autopilot' ? 'pill-badge-amber' : 'pill-badge-blue'));

        // 指标体系筛选下拉框（去重，保留当前选中）
        const filterSel = document.getElementById('reportSchemeFilter');
        if (filterSel) {
            const current = filterSel.value || '__all__';
            const schemes = [];
            allReports.forEach(r => { if (r._schemeName && !schemes.includes(r._schemeName)) schemes.push(r._schemeName); });
            filterSel.innerHTML = '<option value="__all__">全部指标体系</option>'
                + schemes.map(n => `<option value="${n}">${n}</option>`).join('');
            if (schemes.includes(current)) filterSel.value = current;
            else filterSel.value = '__all__';
        }

        const schemeFilter = filterSel?.value || '__all__';
        const filtered = allReports.filter(r => schemeFilter === '__all__' || r._schemeName === schemeFilter);

        if (filtered.length === 0) {
            box.innerHTML = '<div class="saved-report-empty">暂无符合条件的报告。请在上方选择一种测算方式，完成测算后点击「保存测算报告」。</div>';
            return;
        }
        box.innerHTML = `
            <div class="studio-table-wrap" style="max-height:560px; overflow:auto;">
                <table class="studio-table" id="savedReportTable">
                    <thead>
                        <tr>
                            <th>报告名称</th>
                            <th>测算类型</th>
                            <th>应用指标体系</th>
                            <th>所属数据集</th>
                            <th>保存时间</th>
                            <th style="width:150px;">操作</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${filtered.map(r => `
                            <tr>
                                <td style="font-weight:700;">${r.name}</td>
                                <td><span class="${typeBadgeClass(r.type)}" style="font-size:10px;">${typeLabel(r.type)}</span></td>
                                <td>${r._schemeName}</td>
                                <td>${r._dsName}</td>
                                <td class="tabular-num" style="color:var(--text-muted);">${r.createdAt || '-'}</td>
                                <td>
                                    <div style="display:flex; gap:6px;">
                                        <button class="aux-action-btn" data-report-view="${r.id}" style="padding:3px 9px; font-size:11px;">查看</button>
                                        <button class="aux-action-btn" data-report-rename="${r.id}" style="padding:3px 9px; font-size:11px;">重命名</button>
                                        <button class="reset-btn" data-report-del="${r.id}" style="padding:3px 9px; font-size:11px;">删除</button>
                                    </div>
                                </td>
                            </tr>
                        `).join('')}
                    </tbody>
                </table>
            </div>
        `;

        box.querySelectorAll('[data-report-view]').forEach(btn => {
            btn.addEventListener('click', () => {
                openReportDetail(btn.getAttribute('data-report-view'));
            });
        });
        box.querySelectorAll('[data-report-del]').forEach(btn => {
            btn.addEventListener('click', async () => {
                const id = btn.getAttribute('data-report-del');
                if (!(await appConfirm('确定删除该对比报告吗？', '删除报告'))) return;
                let removed = false;
                datasets.forEach(ds => {
                    if (Array.isArray(ds.savedReports)) {
                        const before = ds.savedReports.length;
                        ds.savedReports = ds.savedReports.filter(x => x.id !== id);
                        if (ds.savedReports.length !== before) removed = true;
                    }
                });
                if (removed) {
                    persistDatasets();
                    if (activeDatasetId) {
                        const ds = datasets.find(d => d.id === activeDatasetId);
                        savedReports = (ds && Array.isArray(ds.savedReports)) ? ds.savedReports : [];
                    }
                    showToast('已删除对比报告', 'info');
                } else {
                    showToast('报告不存在或已删除', 'warn');
                }
                renderSavedReportList();
            });
        });
        box.querySelectorAll('[data-report-rename]').forEach(btn => {
            btn.addEventListener('click', async () => {
                const id = btn.getAttribute('data-report-rename');
                let target = null;
                datasets.forEach(ds => {
                    if (Array.isArray(ds.savedReports)) {
                        const r = ds.savedReports.find(x => x.id === id);
                        if (r) target = r;
                    }
                });
                if (!target) return showToast('报告不存在或已删除', 'warn');
                const newName = await appPrompt('请输入新的报告名称：', target.name || '', '重命名报告');
                if (newName === null) return;
                const trimmed = (newName || '').trim();
                if (!trimmed) return showToast('名称不能为空', 'warn');
                target.name = trimmed;
                persistDatasets();
                if (activeDatasetId) {
                    const ds = datasets.find(d => d.id === activeDatasetId);
                    savedReports = (ds && Array.isArray(ds.savedReports)) ? ds.savedReports : [];
                }
                renderSavedReportList();
                showToast('已重命名报告', 'success');
            });
        });
    }

    function renderCalcCompareView() {
        if (engine.columns.length === 0 || !engine.northStarCol) return;
        activeReportMarkdown = null;
        activeReportName = '';
        renderSavedReportList();
    }

    function openReportModal() {
        if (engine.columns.length === 0 || !engine.northStarCol) {
            return showToast('请先导入数据并搭建指标体系后再生成报告。', 'warn');
        }
        const md = aiAgent.generateExecutiveReport(engine, leafOverrides, schemes);
        const box = document.getElementById('reportPreviewContent');
        if (box) box.innerHTML = aiAgent.simpleMarkdownToHtml(md);
        toggleModal('reportExportModal', true);
    }

    function printExecutiveReport() {
        const md = activeReportMarkdown || aiAgent.generateExecutiveReport(engine, leafOverrides, schemes);
        const htmlBody = aiAgent.simpleMarkdownToHtml(md);
        const reportName = activeReportName || `${engine.northStarCol} - 经营测算报告`;
        const win = window.open('', '_blank', 'width=860,height=720');
        if (!win) return showToast('浏览器拦截了弹窗，请允许弹窗后重试', 'warn');
        win.document.write(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>${reportName}</title><style>
            body { font-family: system-ui, 'Noto Sans SC', sans-serif; color: #1a1a1a; padding: 32px 40px; line-height: 1.7; font-size: 13px; }
            h1 { color: #1a3c5e; border-bottom: 2px solid #1a3c5e; padding-bottom: 8px; }
            h2 { color: #1a3c5e; margin-top: 20px; border-bottom: 1px solid #dee2e6; padding-bottom: 4px; }
            table { width: 100%; border-collapse: collapse; margin: 12px 0; }
            th, td { border: 1px solid #dee2e6; padding: 7px 10px; text-align: left; }
            th { background: #eef4fa; color: #1a3c5e; }
            blockquote { margin: 8px 0; padding: 8px 12px; background: #eef4fa; border-left: 3px solid #1a3c5e; }
            code { background: #f1f3f5; padding: 2px 5px; border-radius: 3px; }
        </style></head><body>${htmlBody}</body></html>`);
        win.document.close();
        win.focus();
        setTimeout(() => win.print(), 200);
    }

    // =========================================================================
    // 4. AI 配置 & 右侧分析助手
    // =========================================================================
    // 统一刷新所有图表尺寸（窗口宽度、右侧助手展开/收起等布局变化后调用）
    function resizeAllCharts() {
        ['compass', 'trend', 'dist', 'backtest', 'waterfall', 'periodWaterfall', 'sensitivity', 'fitCand_curve', 'fitCand_scatter'].forEach(k => {
            const chart = chartInstances[k];
            if (!chart) return;
            try { chart.resize(); } catch (e) { /* ignore */ }
        });
    }

    function toggleAiPanel(collapse) {
        const shell = document.querySelector('.agent-shell');
        const toggleBtn = document.getElementById('toggleAiBtn');
        if (!shell) return;
        const isMobile = window.innerWidth <= 960;
        if (isMobile) {
            shell.classList.remove('ai-collapsed');
            const pane = document.querySelector('.assistant-pane');
            if (pane) pane.scrollIntoView({ behavior: 'smooth', block: 'start' });
            return;
        }
        const shouldCollapse = collapse !== undefined ? collapse : !shell.classList.contains('ai-collapsed');
        shell.classList.toggle('ai-collapsed', shouldCollapse);
        if (toggleBtn) toggleBtn.style.display = shouldCollapse ? 'inline-flex' : 'none';
        // 主区域宽度变化后，让 ECharts 重新计算画布尺寸
        setTimeout(resizeAllCharts, 60);
    }

    function getAssistantExtraCtx() {
        const curTs = treeSchemes.find(t => t.id === activeTreeSchemeId);
        const calcTs = treeSchemes.find(t => t.id === calcTreeSchemeId);
        const activeDs = datasets.find(d => d.id === activeDatasetId);
        const datasetsSummary = datasets.map(d => ({
            name: d.name,
            rows: Array.isArray(d.rows) ? d.rows.length : 0,
            metrics: Math.max(0, (d.headers || []).length - 1),
            timeGrain: d.timeGrain || 'month',
            schemeCount: Array.isArray(d.treeSchemes) ? d.treeSchemes.length : 0,
            active: d.id === activeDatasetId
        }));
        const treeSchemesSummary = [];
        datasets.forEach(d => {
            (d.treeSchemes || []).forEach(ts => {
                treeSchemesSummary.push({
                    name: ts.name,
                    datasetName: d.name,
                    northStarCol: ts.northStarCol || d.northStarCol || '',
                    mode: ts.mode || 'hybrid',
                    active: d.id === activeDatasetId && ts.id === activeTreeSchemeId
                });
            });
        });
        const scopedScenarios = calcTreeSchemeId
            ? schemes.filter(s => (s.treeSchemeId || '') === calcTreeSchemeId)
            : [];
        const reports = getAllSavedReports().slice(0, 10).map(r => ({
            name: r.name, type: r.type || 'sim', createdAt: r.createdAt || '',
            datasetName: r._dsName || '', schemeName: r._schemeName || ''
        }));
        let goal = null;
        if (lastGoalSeekResult) {
            const results = lastGoalSeekResult.results || [];
            goal = {
                targetVal: lastGoalSeekResult.targetVal,
                baseNS: lastGoalSeekResult.baseNS,
                gap: lastGoalSeekResult.gap,
                gapPct: lastGoalSeekResult.gapPct,
                resultsCount: results.length,
                reachableCount: results.filter(r => r.reachable).length
            };
        }
        let combinedGoal = null;
        if (lastCombinedGoalResult) {
            const c = lastCombinedGoalResult;
            combinedGoal = {
                targetNS: c.targetNS,
                achievedNS: c.achievedNS,
                remaining: c.remaining,
                feasible: c.feasible,
                steps: (c.steps || []).slice(0, 8).map(s => ({
                    leafName: s.leafName, change: s.change, changePct: s.changePct, contribution: s.contribution
                }))
            };
        }
        let periodCompare = null;
        if (lastPeriodCompareResult) {
            const p = lastPeriodCompareResult;
            const factors = p.attrFactors || [];
            const pos = factors.filter(f => f.value >= 0).sort((a, b) => b.value - a.value)[0];
            const neg = factors.filter(f => f.value < 0).sort((a, b) => a.value - b.value)[0];
            periodCompare = {
                baseLabel: p.baseLabel, compLabel: p.compLabel,
                baseNS: p.baseNS, compNS: p.compNS, delta: p.delta, pct: p.pct,
                topFavorable: pos ? { name: pos.name, value: pos.value } : null,
                topAdverse: neg ? { name: neg.name, value: neg.value } : null
            };
        }
        return {
            currentView,
            treeMode: currentTreeMode,
            activeTreeStep,
            activeTreeSchemeName: curTs ? curTs.name : '',
            treeSchemesCount: treeSchemes.length,
            datasetName: activeDs ? activeDs.name : '',
            datasetCount: datasets.length,
            datasetsSummary,
            treeSchemesSummary,
            calcSchemeName: calcTs ? calcTs.name : '',
            calcSchemeMode: calcTs ? (MODE_LABELS[calcTs.mode] || '混合') : '',
            sandboxSchemesCount: scopedScenarios.length,
            sandboxSchemes: scopedScenarios.slice(0, 15).map(s => ({
                name: s.name, updatedAt: s.updatedAt || s.savedAt || '',
                overrideCount: Object.keys(s.overrides || {}).length
            })),
            reportsCount: getAllSavedReports().length,
            reports,
            goal,
            combinedGoal,
            periodCompare,
            resolvedContext: lastResolvedContext,
            datasets: datasets.slice(0, 20).map(d => ({
                name: d.name, rowCount: (d.rows || []).length,
                schemeCount: (d.treeSchemes || []).length, timeCol: d.timeCol || ''
            })),
            treeSchemes: treeSchemes.slice(0, 20).map(t => ({
                name: t.name, datasetName: (datasets.find(d => (d.treeSchemes || []).some(x => x.id === t.id)) || {}).name || '',
                mode: MODE_LABELS[t.mode] || '混合', northStar: t.northStarCol || '', updatedAt: t.updatedAt || ''
            }))
        };
    }

    function exportChat() {
        const body = document.getElementById('aiChatBody');
        if (!body) return;
        const bubbles = Array.from(body.querySelectorAll('.ai-msg-user, .ai-msg-bot'));
        if (bubbles.length === 0) return showToast('当前没有可导出的对话内容', 'warn');

        const moduleNames = aiAgent.getModules().map(m => m.name);
        const clean = (text) => {
            let s = String(text || '').trim();
            // 去掉内部颜色标记，只保留正文
            s = s.replace(/::(?:good|bad|warn|muted|lvl\d)\[(.*?)\]/g, '$1');
            // LaTeX 转成可读纯文本
            s = s.replace(/\\\[|\\\]|\\\(|\\\)/g, '');
            s = s.replace(/\\times/g, '×').replace(/\\div/g, '÷').replace(/\\cdot/g, '·').replace(/\\frac\{([^}]*)\}\{([^}]*)\}/g, '($1/$2)');
            // 去掉行尾多余空格、压缩过多空行
            s = s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
            return s;
        };

        let md = '# 智能助手对话记录\n\n';
        md += `> 导出时间：${new Date().toLocaleString('zh-CN', { hour12: false })} · 共 ${bubbles.length} 条消息\n\n`;
        md += '---\n\n';

        bubbles.forEach(b => {
            const isUser = b.classList.contains('ai-msg-user');
            // 机器人消息优先用保存的原始 Markdown（保留表格、标题、列表等结构）
            let text = clean(isUser ? (b.innerText || b.textContent || '') : (b.dataset.md || b.innerText || b.textContent || ''));
            if (isUser && moduleNames.includes(text)) {
                text = `切换到「${text}」模块`;
            }
            const role = isUser ? '我' : '智能助手';
            md += `## ${role}\n\n${text}\n\n---\n\n`;
        });

        const ts = new Date();
        const pad = n => String(n).padStart(2, '0');
        const stamp = `${ts.getFullYear()}${pad(ts.getMonth() + 1)}${pad(ts.getDate())}_${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}`;
        downloadFile(`智能助手对话_${stamp}.md`, md, 'text/markdown;charset=utf-8');
        showToast('已导出对话记录', 'success');
    }

    function initAiDrawer() {
        document.getElementById('toggleAiBtn')?.addEventListener('click', () => toggleAiPanel(false));
        document.getElementById('aiEdgeToggle')?.addEventListener('click', () => toggleAiPanel());
        document.getElementById('clearAiChatBtn')?.addEventListener('click', () => {
            aiAgent.clearChat('aiChatBody');
            if (typeof setAiBusy === 'function') setAiBusy(false);
        });
        document.getElementById('exportChatBtn')?.addEventListener('click', () => exportChat());

        // 助手面板左右拖动调整宽度
        const resizeHandle = document.getElementById('assistantResizeHandle');
        const shellEl = document.querySelector('.agent-shell');
        if (resizeHandle && shellEl) {
            const currentWidth = () => parseFloat(getComputedStyle(shellEl).getPropertyValue('--assistant-w')) || 340;
            resizeHandle.addEventListener('mousedown', (e) => {
                e.preventDefault();
                const startX = e.clientX;
                const startW = currentWidth();
                resizeHandle.classList.add('active');
                const onMove = (ev) => {
                    // 向左拖 = 变宽；向右拖 = 变窄
                    const nextW = Math.min(720, Math.max(320, startW - (ev.clientX - startX)));
                    shellEl.style.setProperty('--assistant-w', nextW + 'px');
                };
                const onUp = () => {
                    resizeHandle.classList.remove('active');
                    document.removeEventListener('mousemove', onMove);
                    document.removeEventListener('mouseup', onUp);
                };
                document.addEventListener('mousemove', onMove);
                document.addEventListener('mouseup', onUp);
            });
        }

        // 窄屏桌面（960px ~ 1400px）自动收起右侧分析助手，留出主区空间；手机端（< 960px）保持展示在底部
        if (window.innerWidth >= 960 && window.innerWidth < 1400) {
            toggleAiPanel(true);
        }

        const modGrid = document.getElementById('agentModulesGrid');
        const modHint = document.getElementById('agentModuleHint');
        const activateAgentModule = (modId) => {
            const modCfg = aiAgent.setActiveModule(modId);
            if (modGrid) modGrid.querySelectorAll('[data-agentmod]').forEach(b => b.classList.toggle('active', b.getAttribute('data-agentmod') === modId));
            if (modHint && modCfg) modHint.textContent = modCfg.hint;
            return modCfg;
        };
        if (modGrid) {
            modGrid.querySelectorAll('[data-agentmod]').forEach(btn => {
                btn.addEventListener('click', () => {
                    const modId = btn.getAttribute('data-agentmod');
                    lastResolvedContext = null;
                    activateAgentModule(modId);
                    aiAgent.runModuleAnalysis(modId, engine, leafOverrides, 'aiChatBody', getAssistantExtraCtx());
                });
            });
        }

        // 快捷动作 = 基于当前数据集与指标体系，直接生成对应测算结果并跳转到对应功能页
        const ensureLatestDatasetAndScheme = () => {
            if (!Array.isArray(datasets) || datasets.length === 0) return;
            const curDs = activeDatasetId ? datasets.find(d => d.id === activeDatasetId) : null;
            if (!curDs) {
                const latestDs = [...datasets].sort((a, b) => timeValue(b.updatedAt) - timeValue(a.updatedAt))[0];
                if (latestDs) activateDataset(latestDs.id);
            }
            const curTs = calcTreeSchemeId && treeSchemes.find(t => t.id === calcTreeSchemeId);
            const sortedTs = [...treeSchemes].sort((a, b) => timeValue(b.updatedAt) - timeValue(a.updatedAt));
            const targetTsId = (curTs && curTs.id) || activeTreeSchemeId || (sortedTs[0]?.id) || null;
            if (targetTsId && targetTsId !== calcTreeSchemeId) {
                calcTreeSchemeId = targetTsId;
                applyTreeSchemeToEngine(targetTsId, false);
                leafOverrides = {};
                renderAllTreeSchemeSelectors();
            }
        };
        const VIEW_LABELS = {
            'calc-period': '周期变动对比',
            'calc-sim': '参数联动测算',
            'calc-goal': '目标达标反推',
            'calc-compare': '经营测算报告'
        };
        const quickGenerate = (fn, label, detailDesc, targetView = 'calc-compare', afterSwitch = null) => {
            ensureLatestDatasetAndScheme();
            const ok = fn();
            renderSavedReportList();
            switchView(targetView);
            if (ok && typeof afterSwitch === 'function') afterSwitch();
            showToast(ok ? `已完成「${label}」并跳转至${VIEW_LABELS[targetView] || '对应页面'}` : '生成失败，请确认已载入数据和指标体系', ok ? 'success' : 'warn');
            const dsObj = datasets.find(d => d.id === activeDatasetId);
            const schemeName = getSchemeNameById(calcTreeSchemeId || activeTreeSchemeId) || engine.northStarCol || '-';
            const latestRep = savedReports[0];
            if (ok) {
                aiAgent.typewriteMarkdown('aiChatBody',
                    `### 已完成「${label}」并保存报告\n\n` +
                    `> 基于当前数据集「**${dsObj ? dsObj.name : (engine.northStarCol || '-')}**」与指标体系「**${schemeName}**」执行。\n\n` +
                    `• **生成报告**：${latestRep ? `「**${latestRep.name}**」` : label}（已同步归档至报告中心）\n` +
                    `• **执行内容**：${detailDesc}\n\n` +
                    `已为您切换至「**${VIEW_LABELS[targetView] || '经营测算报告'}**」页，可直接交互调整或查看归档报告。`
                );
            } else {
                aiAgent.typewriteMarkdown('aiChatBody',
                    `### 「${label}」执行未完成\n\n请确认已载入数据集（至少 2 期用于周期对比）并选定已拆解的指标体系方案。`
                );
            }
        };
        document.getElementById('aiQuickPeriod')?.addEventListener('click', () => {
            activateAgentModule('calc');
            quickGenerate(generatePeriodCompareReportNow, '周期对比', '自动选取最近两期作为基准期与对比期，完成瀑布图变动归因并生成周期对比报告。', 'calc-period');
        });
        document.getElementById('aiQuickReport')?.addEventListener('click', () => {
            activateAgentModule('calc');
            quickGenerate(generateScenarioReportNow, '变动归因', '基于关键底层指标生成多组对照推演情景，完成二阶 Shapley 归因对比并保存报告。', 'calc-sim');
        });
        document.getElementById('aiQuickGoal')?.addEventListener('click', () => {
            activateAgentModule('calc');
            quickGenerate(generateGoalSeekReportNow, '目标反推', '以北极星基准值提升 5% 为目标，同步求解单项反推与多参数组合达标方案并生成报告。', 'calc-goal', () => {
                const baseNS = engine.evaluateTree({}).northStarValue;
                const input = document.getElementById('goalPageTargetInput');
                if (input && Number.isFinite(baseNS)) input.value = Number((baseNS * 1.05).toFixed(2));
                if (typeof executeAllGoalSeekPage === 'function') executeAllGoalSeekPage();
                if (typeof executeCombinedGoalSeekPage === 'function') executeCombinedGoalSeekPage();
            });
        });
        document.getElementById('aiQuickAutoTree')?.addEventListener('click', () => {
            activateAgentModule('tree');
            ensureLatestDatasetAndScheme();
            switchView('tree-design');
            if (typeof switchTreeStep === 'function') switchTreeStep(4, true);
            lastResolvedContext = { explicit: false, datasetName: (datasets.find(d => d.id === activeDatasetId)?.name || engine.northStarCol || '-'), schemeName: getSchemeNameById(calcTreeSchemeId || activeTreeSchemeId) };
            aiAgent.handleUserQuestion('帮我自动建树', engine, leafOverrides, 'aiChatBody', getAssistantExtraCtx());
        });
        function renderAgentSkillsDrawer() {
            const listEl = document.getElementById('agentSkillsList');
            if (!listEl || typeof aiAgent.getToolDefinitions !== 'function') return;
            const tools = aiAgent.getToolDefinitions(engine);
            listEl.innerHTML = tools.map(t => {
                const fn = t.function || {};
                const desc = String(fn.description || '').split('。')[0];
                return `<div class="agent-skill-item"><code>${fn.name}</code><span>${desc}</span></div>`;
            }).join('');
        }
        renderAgentSkillsDrawer();
        const skillsDrawer = document.getElementById('agentSkillsDrawer');
        skillsDrawer?.addEventListener('toggle', () => {
            renderAgentSkillsDrawer();
        });
        document.addEventListener('click', (e) => {
            if (skillsDrawer && skillsDrawer.open && !skillsDrawer.contains(e.target)) {
                skillsDrawer.open = false;
            }
        });
        // 桌面端默认已展开副驾时，同步顶栏按钮显隐状态
        if (window.innerWidth > 960 && !document.querySelector('.agent-shell')?.classList.contains('ai-collapsed')) {
            const tb = document.getElementById('toggleAiBtn');
            if (tb) tb.style.display = 'none';
        }

        document.getElementById('aiQuickMultiAgent')?.addEventListener('click', async () => {
            activateAgentModule('workflow');
            ensureLatestDatasetAndScheme();
            if (!engine || !engine.columns || engine.columns.length === 0) {
                showToast('请先载入或导入一个数据集', 'warn');
                return;
            }
            const chatBody = document.getElementById('aiChatBody');
            if (chatBody) {
                const userDiv = document.createElement('div');
                userDiv.className = 'ai-msg-user';
                userDiv.textContent = '🤖 启动多智能体协同决策（跨领域识别 → 建模验真 → 反推 → 反思审计）';
                chatBody.appendChild(userDiv);
            }
            const pipeCard = document.createElement('div');
            pipeCard.className = 'ai-msg-bot ma-pipeline-card';
            const stageMap = {};
            const renderPipe = () => {
                const rows = [1, 2, 3, 4].map(step => {
                    const st = stageMap[step] || { step, agentName: ['🔍 数据体检 Agent', '🌲 语义建模与验真 Agent', '⚡ 推演与反推决策 Agent', '🛡️ 反思与审计 Agent'][step - 1], status: 'pending', summary: '等待接力…' };
                    const badge = st.status === 'done' ? '<span class="ma-badge done">完成</span>' : (st.status === 'running' ? '<span class="ma-badge running">推理中</span>' : '<span class="ma-badge pending">待命</span>');
                    return `<div class="ma-stage-row ${st.status}"><div class="ma-stage-head"><span>${st.agentName}</span>${badge}</div><div class="ma-stage-sum">${st.summary}</div></div>`;
                }).join('');
                pipeCard.innerHTML = `<div class="ma-pipe-title">多智能体协同工作流</div>${rows}<div class="ma-pipe-result"></div>`;
                if (chatBody) chatBody.scrollTop = chatBody.scrollHeight;
            };
            if (chatBody) chatBody.appendChild(pipeCard);
            renderPipe();

            try {
                const hasExistingTree = !!(engine.northStarCol && engine.nodes[engine.northStarCol] && engine.nodes[engine.northStarCol].type !== 'leaf');
                const res = await aiAgent.runMultiAgentPipeline(engine, leafOverrides, {
                    skipTreeBuild: hasExistingTree,
                    constraints: typeof getActiveGoalConstraints === 'function' ? getActiveGoalConstraints() : null,
                    onProgress: (st) => {
                        stageMap[st.step] = st;
                        renderPipe();
                    }
                });
                if (!hasExistingTree && typeof saveTreeSchemeFromEngine === 'function') {
                    saveTreeSchemeFromEngine(`智能体构建 · ${res.domain}`, true);
                }
                const resultEl = pipeCard.querySelector('.ma-pipe-result');
                if (resultEl) {
                    resultEl.innerHTML = aiAgent.simpleMarkdownToHtml(res.markdown);
                    if (res.combined && res.combined.overrides && Object.keys(res.combined.overrides).length > 0) {
                        const applyWrap = document.createElement('div');
                        applyWrap.style.cssText = 'margin-top:10px; display:flex; gap:8px; flex-wrap:wrap;';
                        applyWrap.innerHTML = `<button type="button" class="ai-copilot-btn" style="padding:6px 12px; font-size:12px;">⚡ 应用协同方案到参数联动测算</button>`;
                        applyWrap.querySelector('button')?.addEventListener('click', () => {
                            leafOverrides = { ...res.combined.overrides };
                            switchView('calc-sim');
                            renderCalcSimView();
                            showToast('已将多智能体协同方案应用到参数联动测算', 'success');
                        });
                        resultEl.appendChild(applyWrap);
                    }
                }
                const now = new Date().toLocaleString('zh-CN', { hour12: false });
                savedReports.unshift({
                    id: 'rp_ma_' + Date.now(),
                    name: `多智能体协同决策 · ${res.domain} (${res.northStarCol})`,
                    createdAt: now,
                    type: 'multi_agent',
                    treeSchemeId: calcTreeSchemeId || activeTreeSchemeId,
                    treeSchemeName: getSchemeNameById(calcTreeSchemeId || activeTreeSchemeId),
                    markdown: res.markdown
                });
                persistReportState();
                renderSavedReportList();
                if (chatBody) chatBody.scrollTop = chatBody.scrollHeight;
                showToast('多智能体协同决策完成，报告已归档', 'success');
            } catch (err) {
                showToast(`多智能体执行失败：${err.message}`, 'error');
            }
        });
        document.getElementById('aiQuickAutopilot')?.addEventListener('click', () => {
            activateAgentModule('workflow');
            ensureLatestDatasetAndScheme();
            autoGenerateDupontReports();
            switchView('calc-compare');
            showToast('已生成并保存三类经营测算报告', 'success');
            const dsObj = datasets.find(d => d.id === activeDatasetId);
            const schemeName = getSchemeNameById(calcTreeSchemeId || activeTreeSchemeId) || engine.northStarCol || '-';
            aiAgent.typewriteMarkdown('aiChatBody',
                `### 已完成「⚡ 一键报告」全套生成\n\n` +
                `> 未指定具体数据集或体系，已默认按最新数据集「**${dsObj ? dsObj.name : (engine.northStarCol || '-')}**」与最新指标体系「**${schemeName}**」执行。\n\n` +
                `• **已生成报告**：周期变动对比报告、参数联动测算报告、目标达标反推报告（共 3 份）\n\n` +
                `已切换至「**经营测算报告**」中心，可逐一查看详情或导出 PDF。`
            );
        });

        const sendTopbarQuestion = () => {
            const topInput = document.getElementById('topbarAiQuickInput');
            const q = topInput ? topInput.value.trim() : '';
            document.querySelector('.agent-shell')?.classList.remove('ai-collapsed');
            if (!q) {
                document.getElementById('aiQuickMultiAgent')?.click();
                return;
            }
            topInput.value = '';
            const mainInput = document.getElementById('aiInput');
            if (mainInput) mainInput.value = q;
            document.getElementById('aiSendBtn')?.click();
        };
        document.getElementById('topbarAiQuickBtn')?.addEventListener('click', sendTopbarQuestion);
        document.getElementById('topbarAiQuickInput')?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                sendTopbarQuestion();
            }
        });

        const sendBtn = document.getElementById('aiSendBtn');
        const stopBtn = document.getElementById('aiStopBtn');
        const setAiBusy = (busy) => {
            if (sendBtn) sendBtn.style.display = busy ? 'none' : '';
            if (stopBtn) stopBtn.style.display = busy ? 'inline-flex' : 'none';
        };
        stopBtn?.addEventListener('click', () => {
            aiAgent.stopGeneration();
            setAiBusy(false);
        });

        const sendQuestion = (overrideText) => {
            const input = document.getElementById('aiInput');
            const q = (typeof overrideText === 'string' ? overrideText : input?.value || '').trim();
            if (!q) return;
            if (typeof overrideText !== 'string' && input) input.value = '';
            lastResolvedContext = resolveTargetContextFromQuestion(q);
            aiAgent.handleUserQuestion(q, engine, leafOverrides, 'aiChatBody', { ...getAssistantExtraCtx(), onBusyChange: setAiBusy });
        };
        document.getElementById('aiChatBody')?.addEventListener('click', (e) => {
            const actBtn = e.target.closest('[data-msg-act]');
            if (actBtn) {
                const act = actBtn.getAttribute('data-msg-act');
                const bubble = actBtn.closest('.ai-msg-bot');
                if (!bubble) return;
                if (act === 'copy') {
                    const text = bubble.dataset.md || bubble.innerText || '';
                    const doneCopy = () => {
                        const prevHtml = actBtn.innerHTML;
                        actBtn.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 8.4 6.4 11.5 12.8 4.8"/></svg>';
                        actBtn.classList.add('active');
                        setTimeout(() => {
                            actBtn.innerHTML = prevHtml;
                            actBtn.classList.remove('active');
                        }, 1600);
                        showToast('已复制回复内容', 'success');
                    };
                    if (navigator.clipboard && navigator.clipboard.writeText) {
                        navigator.clipboard.writeText(text).then(doneCopy).catch(() => {});
                    } else {
                        const ta = document.createElement('textarea');
                        ta.value = text;
                        ta.style.position = 'fixed';
                        ta.style.opacity = '0';
                        document.body.appendChild(ta);
                        ta.select();
                        try { document.execCommand('copy'); doneCopy(); } catch (_) {}
                        document.body.removeChild(ta);
                    }
                    return;
                }
                if (act === 'up' || act === 'down') {
                    if (bubble.dataset.vote === act) {
                        showToast('已记录您的评价', 'info');
                        return;
                    }
                    bubble.dataset.vote = act;
                    bubble.querySelectorAll('[data-msg-act="up"], [data-msg-act="down"]').forEach(b => {
                        b.classList.toggle('active', b.getAttribute('data-msg-act') === act);
                    });
                    const kbId = bubble.dataset.kbId;
                    if (kbId && aiAgent && aiAgent.knowledge && typeof aiAgent.knowledge.rate === 'function') {
                        aiAgent.knowledge.rate(kbId, act === 'up' ? 1 : -1);
                    }
                    showToast(act === 'up' ? '感谢认可，已记录正向反馈' : '感谢反馈，将持续优化回答质量', act === 'up' ? 'success' : 'info');
                    return;
                }
            }
            const chip = e.target.closest('[data-ai-prompt]');
            if (!chip) return;
            const prompt = chip.getAttribute('data-ai-prompt');
            if (prompt) sendQuestion(prompt);
        });
        document.getElementById('aiSendBtn')?.addEventListener('click', () => sendQuestion());
        document.getElementById('aiInput')?.addEventListener('keydown', e => {
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                sendQuestion();
            }
        });

        initAiConfigPage();
        registerAgentActions();
    }

    // 解析目标值：支持「提升/降低 5%」「达到 15亿」「目标 1000万」
    function parseTargetValue(question, baseNS) {
        const q = String(question || '');
        const pctMatch = q.match(/([+-]?\d+(?:\.\d+)?)\s*[%％]|百分之\s*([\d.]+)/);
        const absMatch = q.match(/([+-]?\d+(?:\.\d+)?)\s*(亿|万)/);
        if (pctMatch) {
            let p = parseFloat(pctMatch[1] !== undefined ? pctMatch[1] : pctMatch[2]);
            let dir = 1;
            if (p < 0) dir = -1;
            else if (/降低|下调|减少|降到|降|减/.test(q)) dir = -1;
            p = Math.abs(p);
            return baseNS * (1 + dir * p / 100);
        }
        if (absMatch) {
            let n = parseFloat(absMatch[1]);
            if (absMatch[2] === '亿') n *= 100000000;
            else if (absMatch[2] === '万') n *= 10000;
            return n;
        }
        return null;
    }

    // 一键自动分析：把数据体检、结构诊断、敏感度、目标反推、组合达标串成完整流程
    function buildAutoPilotMarkdown(engine, extraCtx = {}) {
        const nsName = engine.northStarCol;
        const baseNS = engine.evaluateTree({}).northStarValue;
        const n = engine.rawData.length;
        const profile = engine.getDatasetProfile ? engine.getDatasetProfile() : null;

        let md = `# 一键自动分析 · ${nsName}\n\n`;
        md += `> 样本 **${n}** 期${profile && profile.startPeriod ? `（${profile.startPeriod} ~ ${profile.endPeriod}）` : ''} · 指标 **${engine.columns.length}** 个`;
        if (extraCtx.calcSchemeName) md += ` · 测算方案「${extraCtx.calcSchemeName}」`;
        else if (extraCtx.activeTreeSchemeName) md += ` · 体系方案「${extraCtx.activeTreeSchemeName}」`;
        md += `\n\n`;

        // 1. 数据体检
        const missingCols = engine.columns.filter(c => (c.missingCount || 0) > 0);
        const constCols = engine.columns.filter(c => Math.abs(c.dataMax - c.dataMin) < 1e-9);
        md += `## 一、数据体检\n\n`;
        md += `- 样本量：**${n}** 期（${n >= 12 ? '充足，支持拟合' : (n >= 6 ? '中等，建议优先简单模型' : '偏少，复杂拟合易过拟合')}）\n`;
        md += `- 缺失值：${missingCols.length === 0 ? '::good[无（完整度 100%）]' : missingCols.map(c => `\`${c.name}\` 缺 ${c.missingCount}`).join('、')}\n`;
        md += `- 无波动列：${constCols.length === 0 ? '无' : constCols.map(c => `\`${c.name}\``).join('、')}\n`;
        const highCorr = [];
        for (let i = 0; i < engine.columns.length; i++) {
            const c1 = engine.columns[i].name;
            const corrs = engine.computeCorrelations(c1);
            corrs.forEach(item => { if (item.absR >= 0.95 && c1 < item.name) highCorr.push({ a: c1, b: item.name, r: item.r }); });
        }
        md += `- 高度相关对（|r|≥0.95）：${highCorr.length === 0 ? '无' : highCorr.slice(0, 4).map(p => `\`${p.a}\`↔\`${p.b}\``).join('、')}\n\n`;

        // 2. 指标体系诊断
        const reachable = engine.getReachableCols(nsName);
        const formulaNodes = [], fittedNodes = [], leafNodes = [];
        reachable.forEach(col => {
            const node = engine.nodes[col];
            if (!node || node.type === 'leaf') { if (col !== nsName) leafNodes.push(col); }
            else if (node.type === 'formula') formulaNodes.push(col);
            else if (node.type === 'fitted') fittedNodes.push(col);
        });
        const bt = engine.evaluateBacktest ? engine.evaluateBacktest() : { validCount: 0 };
        md += `## 二、指标体系诊断\n\n`;
        md += `- 关联节点 **${reachable.length}** 个：公式 ${formulaNodes.length}、拟合 ${fittedNodes.length}、底层输入 ${leafNodes.length}\n`;
        if (bt.validCount > 0) {
            const mapeTok = bt.mape > 10 ? 'warn' : 'good';
            md += `- 逐期回测：MAPE ::${mapeTok}[**${bt.mape.toFixed(2)}%**]，整体 R² **${(bt.r2 * 100).toFixed(1)}%**\n`;
        }
        if (fittedNodes.length > 0) {
            md += `- 拟合节点质量：\n`;
            fittedNodes.forEach(col => {
                const fit = engine.nodes[col].fit;
                if (!fit) return;
                md += `  - \`${col}\`：R² ${(fit.r2 * 100).toFixed(1)}%${fit.testR2 !== undefined && fit.testR2 !== null ? `，测试 R² ${(fit.testR2 * 100).toFixed(1)}%` : ''}\n`;
            });
        } else if (reachable.length > 0) {
            md += `- 当前为纯公式结构，无拟合节点，结果由公式闭环决定。\n`;
        }
        md += `\n`;

        // 3. 敏感度排行
        const baseVals = engine.getBaseValues();
        const leaves = engine.getLeafColumns();
        const impacts = leaves.map(leaf => {
            const cur = baseVals[leaf];
            const dv = Math.abs(cur) > 1e-4 ? cur * 0.1 : 1;
            const newNS = engine.evaluateTree({ [leaf]: cur + dv }).northStarValue;
            return { name: leaf, delta: newNS - baseNS };
        }).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
        md += `## 三、敏感度排行（各底层参数上调 10%）\n\n`;
        md += `| 排名 | 参数 | ${nsName}变动 |\n|---|---|---|\n`;
        impacts.slice(0, 8).forEach((im, i) => {
            const s = im.delta >= 0 ? '+' : '';
            const tok = nsDeltaSemantic(im.delta);
            md += `| ${i + 1} | ${im.name} | ::${tok}[${s}${fmtNs(im.delta)}] |\n`;
        });
        md += `\n`;

        // 4. 目标反推 + 组合达标（默认提升 5%）
        const target = baseNS * 1.05;
        const goalResults = engine.solveAllGoalSeekToTarget(target);
        const combined = engine.solveCombinedGoalSeek(target);
        md += `## 四、目标达标反推（默认提升 5%）\n\n`;
        md += `基准 **${fmtNs(baseNS)}** → 目标 **${fmtNs(target)}**（需 +${fmtNs(target - baseNS)}）。\n\n`;
        const reachableCnt = goalResults.filter(r => r.reachable).length;
        md += `- 单项反推：${goalResults.length} 个可调项，**${reachableCnt}** 个在区间内可达；\n`;
        md += `- 组合达标：${combined.feasible ? `::good[**可达标**（组合后 ${fmtNs(combined.achievedNS)}）]` : `::warn[仍差 ${fmtNs(combined.remaining)}，需放宽边界或增加杠杆]`}。\n\n`;
        if (combined.steps && combined.steps.length > 0) {
            md += `组合达标建议动作：\n\n| 指标 | 建议调整 | 比例 | 对目标贡献 |\n|---|---|---|---|\n`;
            combined.steps.forEach(s => {
                md += `| ${s.leafName} | ${s.change >= 0 ? '+' : ''}${fmt(s.change)} | ${s.changePct !== null ? `${s.changePct >= 0 ? '+' : ''}${s.changePct.toFixed(1)}%` : '-'} | ${s.contribution >= 0 ? '+' : ''}${fmtNs(s.contribution)} |\n`;
            });
            md += `\n`;
        }

        // 5. 结论与建议
        md += `## 五、结论与建议\n\n`;
        if (impacts.length > 0) {
            const topPos = impacts[0];
            const topNeg = impacts.find(x => x.delta < 0);
            md += `- 最大正向驱动：**${topPos.name}**（上调 10% 带来 ${topPos.delta >= 0 ? '+' : ''}${fmt(topPos.delta)}）\n`;
            if (topNeg) md += `- 最大负向拖累：**${topNeg.name}**（上调 10% 影响 ${fmt(topNeg.delta)}）\n`;
        }
        if (bt.validCount > 0 && bt.mape > 10) md += `- 模型回测 MAPE 偏高（${bt.mape.toFixed(1)}%），建议补充样本或调整拟合特征。\n`;
        else if (bt.validCount > 0) md += `- 模型回测精度可接受（MAPE ${bt.mape.toFixed(2)}%），结果可用于测算参考。\n`;
        if (combined.steps && combined.steps.length > 0) md += `- 若追求约 5% 提升，优先落实组合达标中贡献靠前的动作，其余作为配套微调。\n`;

        md += `\n> 颜色说明：红色 = 利好，绿色 = 利空。\n`;
        return { md, target, baseNS, combined, goalResults };
    }

    let lastResolvedContext = null;

    // 自然语言识别问题中指定的数据集或指标体系方案，并自动切换上下文
    function resolveTargetContextFromQuestion(question) {
        const q = String(question || '').trim();
        if (!q || !Array.isArray(datasets) || datasets.length === 0) return null;
        const norm = (s) => String(s || '').replace(/[（(][^）)]*[）)]/g, '').replace(/[·\s]/g, '').toLowerCase();
        const qNorm = norm(q);

        // 1. 优先精确/模糊匹配指标体系方案名称（长度降序避免短名误匹配）
        const allSchemes = [];
        datasets.forEach(ds => {
            (ds.treeSchemes || []).forEach(ts => {
                if (ts && ts.name) allSchemes.push({ ds, ts, name: ts.name, n: norm(ts.name) });
            });
        });
        allSchemes.sort((a, b) => b.name.length - a.name.length);
        const hitScheme = allSchemes.find(x => q.includes(x.name) || (x.n.length >= 3 && qNorm.includes(x.n)));
        if (hitScheme) {
            if (hitScheme.ds.id !== activeDatasetId) activateDataset(hitScheme.ds.id);
            applyTreeSchemeToEngine(hitScheme.ts.id, false);
            calcTreeSchemeId = hitScheme.ts.id;
            leafOverrides = {};
            renderAllTreeSchemeSelectors();
            return { explicit: true, datasetName: hitScheme.ds.name, schemeName: hitScheme.ts.name };
        }

        // 2. 其次匹配数据集名称（含去掉括号后缀的简称，如「航线效益构成」「杜邦分析」）
        const dsCands = datasets.map(ds => ({ ds, name: ds.name || '', n: norm(ds.name) }))
            .sort((a, b) => b.name.length - a.name.length);
        const hitDs = dsCands.find(x => (x.name && q.includes(x.name)) || (x.n.length >= 3 && qNorm.includes(x.n)));
        if (hitDs) {
            if (hitDs.ds.id !== activeDatasetId) activateDataset(hitDs.ds.id);
            const sortedTs = [...(hitDs.ds.treeSchemes || [])].sort((a, b) => timeValue(b.updatedAt) - timeValue(a.updatedAt));
            const targetTsId = activeTreeSchemeId || (sortedTs[0]?.id) || null;
            if (targetTsId) {
                applyTreeSchemeToEngine(targetTsId, false);
                calcTreeSchemeId = targetTsId;
                leafOverrides = {};
                renderAllTreeSchemeSelectors();
            }
            return { explicit: true, datasetName: hitDs.ds.name, schemeName: getSchemeNameById(calcTreeSchemeId) };
        }

        // 2.5 若问题提到某具体指标列名且当前数据集不含该列，自动切换到含该列的最新数据集
        const curCols = new Set((engine.columns || []).map(c => c.name));
        const sortedDatasets = [...datasets].sort((a, b) => timeValue(b.updatedAt) - timeValue(a.updatedAt));
        const colMatches = [];
        sortedDatasets.forEach(ds => {
            (ds.headers || []).forEach(h => {
                if (h && h !== ds.timeCol && q.includes(h)) colMatches.push({ ds, col: h });
            });
        });
        colMatches.sort((a, b) => b.col.length - a.col.length);
        const topColHit = colMatches[0];
        if (topColHit && !curCols.has(topColHit.col)) {
            activateDataset(topColHit.ds.id);
            const sortedTs = [...(topColHit.ds.treeSchemes || [])].sort((a, b) => timeValue(b.updatedAt) - timeValue(a.updatedAt));
            const targetTsId = activeTreeSchemeId || (sortedTs[0]?.id) || null;
            if (targetTsId) {
                applyTreeSchemeToEngine(targetTsId, false);
                calcTreeSchemeId = targetTsId;
                leafOverrides = {};
                renderAllTreeSchemeSelectors();
            }
            return { explicit: true, datasetName: topColHit.ds.name, schemeName: getSchemeNameById(calcTreeSchemeId) };
        }

        // 3. 未指定数据集/体系时，兜底选用最新更新的数据集与最新指标体系
        const latestDs = [...datasets].sort((a, b) => timeValue(b.updatedAt) - timeValue(a.updatedAt))[0] || datasets.find(d => d.id === activeDatasetId);
        if (latestDs && latestDs.id !== activeDatasetId) activateDataset(latestDs.id);
        const curDs = datasets.find(d => d.id === activeDatasetId);
        if (curDs) {
            const sortedTs = [...(curDs.treeSchemes || [])].sort((a, b) => timeValue(b.updatedAt) - timeValue(a.updatedAt));
            const latestTsId = sortedTs[0]?.id || activeTreeSchemeId || null;
            if (latestTsId && latestTsId !== calcTreeSchemeId) {
                applyTreeSchemeToEngine(latestTsId, false);
                calcTreeSchemeId = latestTsId;
                leafOverrides = {};
                renderAllTreeSchemeSelectors();
            }
        }
        return {
            explicit: false,
            datasetName: curDs ? curDs.name : (engine.northStarCol || '-'),
            schemeName: getSchemeNameById(calcTreeSchemeId || activeTreeSchemeId)
        };
    }

    // 执行型智能体：把自然语言指令映射为真实动作
    function registerAgentActions() {
        // 0. 一键自动分析：串起完整自动化流程，并保存报告
        aiAgent.registerActionHandler('runAutoPilot', (engine, _ov, extraCtx) => {
            if (!engine || !engine.columns || engine.columns.length === 0 || !engine.northStarCol) {
                return `### 一键自动分析\n\n当前尚未载入数据。请先在「数据集列表」导入数据、并在「指标体系设计」完成指标拆解后再执行。`;
            }
            const usedSchemeId = calcTreeSchemeId || activeTreeSchemeId || null;
            if (usedSchemeId && usedSchemeId !== activeTreeSchemeId) {
                applyTreeSchemeToEngine(usedSchemeId, false);
            }
            const usedSchemeName = getSchemeNameById(usedSchemeId);
            const curDs = datasets.find(d => d.id === activeDatasetId);
            const ctxNote = lastResolvedContext && !lastResolvedContext.explicit
                ? `> 未指定具体数据集或体系方案，已默认按最新数据集「**${curDs ? curDs.name : engine.northStarCol}**」与最新指标体系「**${usedSchemeName || engine.northStarCol}**」执行。\n\n`
                : (lastResolvedContext && lastResolvedContext.explicit
                    ? `> 已按指定指标体系「**${usedSchemeName || engine.northStarCol}**」（数据集：${curDs ? curDs.name : engine.northStarCol}）执行分析。\n\n`
                    : '');
            // 统一调用完整版三类报告生成器，保证与手动点击「保存测算报告」内容 100% 一致
            const pOk = generatePeriodCompareReportNow();
            const sOk = generateScenarioReportNow();
            const gOk = generateGoalSeekReportNow();
            renderSavedReportList();
            switchView('calc-compare');
            const { md } = buildAutoPilotMarkdown(engine, extraCtx);
            const cnt = [pOk, sOk, gOk].filter(Boolean).length;
            return ctxNote + md + `\n\n> 已同步生成 **${cnt} 份完整版经营测算报告**（周期变动对比 / 参数联动测算 / 目标达标反推）并归档到「经营测算报告」页，点击「查看」即可阅读全量明细与导出 PDF。`;
        });

        // 1. 调参：直接修改 leafOverrides 并跳到参数联动页
        aiAgent.registerActionHandler('adjustParam', (engine, _ov, action) => {
            if (!calcTreeSchemeId) {
                return `### 调参执行\n\n当前尚未选择「测算所用体系方案」，暂时无法计算北极星变化。\n\n请先在「参数联动测算」左上角选择方案，或告诉我方案名称。`;
            }
            const baseVals = engine.getBaseValues();
            const baseVal = baseVals[action.col];
            if (baseVal === undefined || isNaN(baseVal)) {
                return `### 调参执行\n\n未找到底层参数 \`${action.col}\`，请确认指标名称是否正确。`;
            }
            const cur = leafOverrides[action.col] !== undefined ? leafOverrides[action.col] : baseVal;
            let newVal;
            if (action.mode === 'pct') newVal = baseVal * (1 + action.dir * action.value / 100);
            else if (action.mode === 'set') newVal = action.value;
            else newVal = baseVal + action.dir * action.value;
            newVal = Number(newVal.toFixed(2));

            const beforeNS = engine.evaluateTree(leafOverrides).northStarValue;
            leafOverrides = { ...leafOverrides, [action.col]: newVal };
            const res = engine.evaluateTree(leafOverrides);
            const attr = engine.computeAttribution(leafOverrides);
            const delta = res.northStarValue - beforeNS;
            const sign = delta >= 0 ? '+' : '';
            const tok = nsDeltaSemantic(delta);
            const changeDesc = action.mode === 'pct'
                ? `${action.dir > 0 ? '+' : '-'}${action.value}%`
                : `${newVal - baseVal >= 0 ? '+' : ''}${fmt(newVal - baseVal)}`;

            switchView('calc-sim');
            renderCalcSimView();

            let md = `### 已执行调参\n\n`;
            md += `已把 \`${action.col}\` 由 **${fmt(cur)}** 调整为 **${fmt(newVal)}**（${changeDesc}）。\n\n`;
            md += `- ${engine.northStarCol}：${fmt(beforeNS)} → **${fmt(res.northStarValue)}**（::${tok}[${sign}${fmt(delta)}]）\n`;
            const factors = (attr.factors || []).sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
            if (factors.length > 0) {
                md += `- 本次变动主要驱动因素：\n`;
                factors.slice(0, 5).forEach(f => {
                    const fs = f.value >= 0 ? '+' : '';
                    md += `  - \`${f.name}\`：::${f.value >= 0 ? 'good' : 'bad'}[${fs}${fmtNs(f.value)}]\n`;
                });
            }
            md += `\n已跳转到「参数联动测算」页，可继续调参，或点击「保存为测算情景」留存。`;
            return md;
        });

        // 2. 目标达标反推（单项）
        aiAgent.registerActionHandler('runGoalSeek', (engine, _ov, extraCtx, question) => {
            if (!calcTreeSchemeId) {
                return `### 目标达标反推\n\n请先选择「测算所用体系方案」。`;
            }
            const baseNS = engine.evaluateTree({}).northStarValue;
            const targetVal = (extraCtx && Number.isFinite(Number(extraCtx.targetVal)))
                ? Number(extraCtx.targetVal)
                : parseTargetValue(question, baseNS);
            if (targetVal === null) {
                return `### 目标达标反推\n\n请告诉我目标，例如「目标提升 5%」或「目标达到 15 亿」。`;
            }
            const input = document.getElementById('goalPageTargetInput');
            switchView('calc-goal');
            if (input) input.value = targetVal;
            executeAllGoalSeekPage();
            const g = lastGoalSeekResult;
            if (!g || !Array.isArray(g.results) || g.results.length === 0) {
                return `### 目标达标反推\n\n未找到影响北极星指标的可调拆分项，请先完成指标树配置。`;
            }
            const reachable = g.results.filter(r => r.reachable);
            const gapSign = g.gap >= 0 ? '+' : '';
            let md = `### 目标达标反推已执行\n\n`;
            md += `基准 **${fmtNs(baseNS)}** → 目标 **${fmtNs(targetVal)}**（需 ${gapSign}${fmtNs(g.gap)}${g.gapPct !== null ? `，${gapSign}${g.gapPct.toFixed(1)}%` : ''}）。\n\n`;
            md += `共测算 **${g.results.length}** 个可调项，其中 **${reachable.length}** 个在历史区间内可达。\n\n`;
            md += `| 指标 | 需达到水平 | 调整幅度 | 覆盖率 | 可行性 |\n|---|---|---|---|---|\n`;
            g.results.slice(0, 6).forEach(r => {
                const cov = r.coverage !== undefined ? `${(r.coverage * 100).toFixed(1)}%` : '-';
                md += `| ${r.leafName} | ${fmt(r.solvedVal)} | ${r.change >= 0 ? '+' : ''}${fmt(r.change)}（${r.changePct >= 0 ? '+' : ''}${r.changePct.toFixed(1)}%） | ${cov} | ${r.reachable ? '可达' : '触及边界'} |\n`;
            });
            md += `\n完整结果已在「目标达标反推」页展示，可点击「保存测算报告」。若单项覆盖率不足 100%，请说「生成组合达标方案」。`;
            return md;
        });

        // 3. 多参数组合达标
        aiAgent.registerActionHandler('runCombinedGoal', (engine, _ov, extraCtx, question) => {
            if (!calcTreeSchemeId) {
                return `### 组合达标\n\n请先选择「测算所用体系方案」。`;
            }
            const baseNS = engine.evaluateTree({}).northStarValue;
            const targetVal = (extraCtx && Number.isFinite(Number(extraCtx.targetVal)))
                ? Number(extraCtx.targetVal)
                : parseTargetValue(question, baseNS);
            if (targetVal === null) {
                return `### 组合达标\n\n请告诉我目标，例如「目标提升 5%，生成组合达标方案」。`;
            }
            const input = document.getElementById('goalPageTargetInput');
            switchView('calc-goal');
            if (input) input.value = targetVal;
            executeAllGoalSeekPage();
            executeCombinedGoalSeekPage();
            const c = lastCombinedGoalResult;
            if (!c) {
                return `### 组合达标\n\n未生成组合方案，请确认指标树已配置且存在可调参数。`;
            }
            let md = `### 多参数组合达标已执行\n\n`;
            md += `目标 **${fmtNs(c.targetNS)}**，组合后 **${fmtNs(c.achievedNS)}**（${c.feasible ? '可达标' : `仍差 ${fmtNs(c.remaining)}`}）。\n\n`;
            if (c.steps && c.steps.length > 0) {
                md += `| 指标 | 建议调整 | 比例 | 对目标贡献 |\n|---|---|---|---|\n`;
                c.steps.forEach(s => {
                    md += `| ${s.leafName} | ${s.change >= 0 ? '+' : ''}${fmt(s.change)} | ${s.changePct !== null ? `${s.changePct >= 0 ? '+' : ''}${s.changePct.toFixed(1)}%` : '-'} | ${s.contribution >= 0 ? '+' : ''}${fmtNs(s.contribution)} |\n`;
                });
            }
            md += `\n完整过程与理论依据已在「目标达标反推」页展示，可点击「应用组合到测算」或「保存测算报告」。`;
            return md;
        });

        // 4. 生成并保存报告（统一走完整版报告生成链路）
        aiAgent.registerActionHandler('generateReport', (engine, _ov, extraCtx) => {
            if (!calcTreeSchemeId) {
                return `### 生成报告\n\n请先选择「测算所用体系方案」并完成测算。`;
            }
            const scoped = getCalcScopedSchemes();
            if (scoped.length === 0) {
                generateScenarioReportNow();
            } else {
                saveCompareReport();
            }
            renderSavedReportList();
            switchView('calc-compare');
            const latestRep = savedReports[0];
            return `### 已生成并保存完整版报告\n\n已保存「**${latestRep ? latestRep.name : '参数联动测算报告'}**」，并跳转到「经营测算报告」页，可在列表中查看全量明细或导出 PDF。`;
        });

        // 5. 智能自动建树（离线数学探测：恒等式 + 相关性拟合）
        aiAgent.registerActionHandler('autoBuildTree', (eng) => {
            if (!eng || !eng.columns || eng.columns.length < 2) {
                return `### 智能建树\n\n请先在「数据集列表」导入数据后再执行自动建树。`;
            }
            const res = eng.autoSuggestTree(eng.northStarCol);
            if (res.formulasAdded.length === 0 && res.fitsAdded.length === 0) {
                return `### 智能建树\n\n未探测到显著的数值恒等式或强相关因子（|r| >= 0.35），建议前往「指标体系设计」手动配置关系。`;
            }
            eng.nodes = res.nodes;
            const now = new Date().toLocaleString('zh-CN', { hour12: false });
            const newTs = {
                id: 'ts_' + Date.now(),
                name: `${eng.northStarCol}·智能建树_${treeSchemes.length + 1}`,
                mode: res.fitsAdded.length > 0 && res.formulasAdded.length === 0 ? 'fitted' : (res.fitsAdded.length > 0 ? 'hybrid' : 'formula'),
                northStarCol: eng.northStarCol,
                nodes: JSON.parse(JSON.stringify(eng.nodes)),
                updatedAt: now
            };
            treeSchemes.unshift(newTs);
            activeTreeSchemeId = newTs.id;
            syncActiveDatasetState();
            renderAllTreeSchemeSelectors();
            switchView('tree-design');
            if (typeof switchTreeStep === 'function') switchTreeStep(4, true);
            const curDs = datasets.find(d => d.id === activeDatasetId);
            const ctxNote = lastResolvedContext && !lastResolvedContext.explicit
                ? `> 未指定具体数据集，已默认按最新数据集「**${curDs ? curDs.name : eng.northStarCol}**」执行智能建树。\n\n`
                : '';
            let md = ctxNote + `### 已自动搭建「${eng.northStarCol}」指标树草案\n\n`;
            if (res.formulasAdded.length > 0) {
                md += `**识别到的精确公式节点（${res.formulasAdded.length} 个）**：\n`;
                res.formulasAdded.forEach(x => { md += `• \`${x.col} = ${x.formula}\`\n`; });
            }
            if (res.fitsAdded.length > 0) {
                md += `**自动生成的拟合节点（${res.fitsAdded.length} 个）**：\n`;
                res.fitsAdded.forEach(x => { md += `• **${x.col}**：${x.equationStr}（R² = ${(x.r2 * 100).toFixed(1)}%）\n`; });
            }
            const bt = typeof eng.evaluateBacktest === 'function' ? eng.evaluateBacktest() : { validCount: 0 };
            if (bt.validCount > 0) md += `\n**逐期回测校验**：${bt.validCount} 期 R² = **${(bt.r2 * 100).toFixed(1)}%**，MAPE = **${bt.mape.toFixed(2)}%**。`;
            md += `\n\n已同步切换至「指标体系设计」，可直接微调或查看经营罗盘。`;
            return md;
        });
    }

    const LLM_VENDORS = [
        { id: 'custom', name: '自定义网关', baseUrl: '', model: '' },
        { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
        { id: 'qwen', name: '通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
        { id: 'zhipu', name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
        { id: 'kimi', name: 'Kimi（月之暗面）', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
        { id: 'volcengine', name: '火山方舟（豆包）', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: '' },
        { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' }
    ];

    function detectLlmVendor(baseUrl) {
        const b = (baseUrl || '').trim().toLowerCase().replace(/\/+$/, '');
        const hit = LLM_VENDORS.find(v => v.id !== 'custom' && v.baseUrl && b.startsWith(v.baseUrl.toLowerCase()));
        return hit ? hit.id : 'custom';
    }

    function applyLlmVendor(vendorId) {
        const v = LLM_VENDORS.find(x => x.id === vendorId);
        if (!v) return;
        const baseInput = document.getElementById('aiCfgBaseUrl');
        const modelInput = document.getElementById('aiCfgModel');
        const keyInput = document.getElementById('aiCfgApiKey');
        if (v.id === 'custom') {
            if (baseInput) baseInput.placeholder = 'https://your-api-endpoint/v1';
            if (modelInput) modelInput.placeholder = '例如：your-model-name';
            if (keyInput) keyInput.placeholder = 'sk-...';
            return;
        }
        if (baseInput) baseInput.value = v.baseUrl;
        if (modelInput) {
            modelInput.value = v.model || '';
            modelInput.placeholder = v.model ? '例如：' + v.model : '例如：ep-xxx（推理接入点 ID）';
        }
        if (keyInput) keyInput.placeholder = 'sk-...（或对应平台密钥）';
    }

    function refreshAiKbCount() {
        const el = document.getElementById('aiKbCountText');
        if (!el) return;
        const cnt = aiAgent.knowledge ? aiAgent.knowledge.getAll().length : 0;
        el.textContent = `当前已沉淀 ${cnt} 条问答规则，离线时自动检索复用`;
    }

    function openLlmConfigView() {
        const cfg = aiAgent.getConfig();
        const vendorSel = document.getElementById('aiCfgVendor');
        if (vendorSel) vendorSel.value = detectLlmVendor(cfg.base_url);
        document.getElementById('aiCfgBaseUrl').value = cfg.base_url || '';
        document.getElementById('aiCfgApiKey').value = cfg.api_key || '';
        document.getElementById('aiCfgModel').value = cfg.model || '';
        document.getElementById('aiCfgTemperature').value = cfg.temperature !== undefined ? cfg.temperature : 0.2;
        document.getElementById('aiCfgReasoning').value = cfg.reasoning_effort || '';
        document.getElementById('aiCfgTimeout').value = cfg.timeout_seconds || 60;
        const testBox = document.getElementById('aiTestResultBox');
        if (testBox) { testBox.className = 'ai-test-result'; testBox.textContent = ''; }
        refreshAiKbCount();
        renderAiStatus();
    }

    function initAiConfigPage() {
        document.getElementById('openLlmConfigBtn2')?.addEventListener('click', (e) => { e.stopPropagation(); switchView('ai-config'); });
        document.getElementById('aiStatusRow')?.addEventListener('click', () => switchView('ai-config'));
        document.getElementById('aiStatusText')?.addEventListener('click', (e) => { e.stopPropagation(); switchView('ai-config'); });

        document.getElementById('aiCfgVendor')?.addEventListener('change', (e) => applyLlmVendor(e.target.value));

        document.querySelectorAll('[data-vendor-pick]').forEach(row => {
            row.addEventListener('click', () => {
                const v = row.getAttribute('data-vendor-pick');
                const sel = document.getElementById('aiCfgVendor');
                if (sel) sel.value = v;
                applyLlmVendor(v);
                showToast(`已填入 ${row.cells[0]?.textContent || v} 默认接口与模型`, 'info');
            });
        });

        document.getElementById('toggleAiKeyVisBtn')?.addEventListener('click', () => {
            const inp = document.getElementById('aiCfgApiKey');
            const btn = document.getElementById('toggleAiKeyVisBtn');
            if (!inp || !btn) return;
            const isPwd = inp.type === 'password';
            inp.type = isPwd ? 'text' : 'password';
            btn.textContent = isPwd ? '隐藏' : '显示';
        });

        document.getElementById('testAiConfigBtn')?.addEventListener('click', async () => {
            const base = (document.getElementById('aiCfgBaseUrl')?.value || '').trim().replace(/\/+$/, '');
            const apiKey = (document.getElementById('aiCfgApiKey')?.value || '').trim();
            const model = (document.getElementById('aiCfgModel')?.value || '').trim();
            const testBox = document.getElementById('aiTestResultBox');
            if (!base || !apiKey || !model) {
                if (testBox) {
                    testBox.className = 'ai-test-result err';
                    testBox.textContent = '请先填写接口地址（Base URL）、API Key 和模型名称后再测试。';
                }
                return;
            }
            if (testBox) {
                testBox.className = 'ai-test-result loading';
                testBox.textContent = `正在测试连接 ${model} ...`;
            }
            const t0 = Date.now();
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 15000);
            try {
                const resp = await fetch(`${base}/chat/completions`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
                    body: JSON.stringify({ model, messages: [{ role: 'user', content: '请只回复 OK' }], temperature: 0, max_tokens: 16 }),
                    signal: controller.signal
                }).finally(() => clearTimeout(timer));
                const ms = Date.now() - t0;
                if (!resp.ok) {
                    const errTxt = await resp.text().catch(() => '');
                    throw new Error(`HTTP ${resp.status}${errTxt ? '：' + errTxt.slice(0, 140) : ''}`);
                }
                const data = await resp.json();
                const reply = data.choices?.[0]?.message?.content?.trim() || 'OK';
                if (testBox) {
                    testBox.className = 'ai-test-result ok';
                    testBox.textContent = `连接成功（耗时 ${ms} ms）· 模型返回：「${reply.slice(0, 40)}」`;
                }
            } catch (err) {
                if (testBox) {
                    testBox.className = 'ai-test-result err';
                    testBox.textContent = `连接失败：${err.name === 'AbortError' ? '请求超时（15s）' : err.message}`;
                }
            }
        });

        function renderKbViewerList() {
            const listEl = document.getElementById('kbViewerList');
            const subEl = document.getElementById('kbViewerSub');
            if (!listEl) return;
            const q = (document.getElementById('kbSearchInput')?.value || '').trim().toLowerCase();
            const mod = document.getElementById('kbModuleFilter')?.value || '';
            const dom = document.getElementById('kbDomainFilter')?.value || '';
            const all = aiAgent.knowledge ? aiAgent.knowledge.getAll() : [];
            const filtered = all.filter(e => {
                if (mod && e.module !== mod) return false;
                if (dom && (e.domain || '未分类') !== dom) return false;
                if (!q) return true;
                const hay = [
                    e.question || '',
                    e.answer || '',
                    e.domain || '',
                    e.category || '',
                    ...(e.tags || []),
                    ...(e.formulas || [])
                ].join(' ').toLowerCase();
                return hay.includes(q);
            });
            if (subEl) subEl.textContent = `共 ${all.length} 条结构化规则${filtered.length !== all.length ? ` · 当前筛选 ${filtered.length} 条` : ''}（覆盖 7 大领域，离线按相似度自动检索复用）`;
            if (filtered.length === 0) {
                listEl.innerHTML = '<div style="text-align:center; color:var(--text-muted); padding:32px 12px;">暂无匹配的问答规则</div>';
                return;
            }
            const modLabels = { data: '数据助手', tree: '指标体系', calc: '经营测算', report: '报告助手', workflow: '流程领航', general: '通用问答' };
            const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            listEl.innerHTML = filtered.map(e => {
                const modName = modLabels[e.module] || e.module || '通用';
                const domName = e.domain || '平台指南';
                const catName = e.category || '';
                const formulas = Array.isArray(e.formulas) && e.formulas.length
                    ? `<div style="margin:4px 0 6px; padding:4px 8px; background:#eef2ff; border-radius:6px; font-size:11.5px; color:#3730a3; font-family:ui-monospace,Consolas,monospace;">📐 ${e.formulas.map(esc).join(' ｜ ')}</div>`
                    : '';
                const ansPreview = String(e.answer || '').slice(0, 260) + (String(e.answer || '').length > 260 ? '...' : '');
                return `
                    <div style="border:1px solid #e2e8f0; border-radius:8px; padding:10px 12px; background:#f8fafc;">
                        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:6px; flex-wrap:wrap;">
                            <div style="display:flex; align-items:center; gap:6px; min-width:0; flex-wrap:wrap;">
                                <span class="pill-badge-green" style="flex-shrink:0;">${esc(domName)}</span>
                                ${catName ? `<span class="pill-badge-blue" style="flex-shrink:0; opacity:0.85;">${esc(catName)}</span>` : ''}
                                <span class="pill-badge-blue" style="flex-shrink:0;">${esc(modName)}</span>
                                <strong style="font-size:13px; color:var(--navy-deep);">${esc(e.question || '未命名问答')}</strong>
                            </div>
                            <div style="display:flex; align-items:center; gap:8px; flex-shrink:0;">
                                <span style="font-size:11px; color:var(--text-muted);">${esc(e.updatedAt || e.createdAt || '')}</span>
                                <button type="button" class="reset-btn" data-kb-del="${esc(e.id)}" style="padding:2px 8px; font-size:11px;">删除</button>
                            </div>
                        </div>
                        ${formulas}
                        <details>
                            <summary style="font-size:12px; color:#475569; cursor:pointer; user-select:none;">${esc(ansPreview)}</summary>
                            <pre style="margin:8px 0 0; padding:8px 10px; background:#ffffff; border:1px solid #e2e8f0; border-radius:6px; font-size:11.5px; white-space:pre-wrap; word-break:break-word; max-height:220px; overflow:auto;">${esc(e.answer || '')}</pre>
                        </details>
                    </div>`;
            }).join('');
            listEl.querySelectorAll('[data-kb-del]').forEach(btn => {
                btn.addEventListener('click', () => {
                    const id = btn.getAttribute('data-kb-del');
                    if (aiAgent.knowledge.remove(id)) {
                        refreshAiKbCount();
                        renderKbViewerList();
                        showToast('已删除该条问答库规则', 'info');
                    }
                });
            });
        }

        document.getElementById('viewAiKbBtn')?.addEventListener('click', () => {
            renderKbViewerList();
            toggleModal('kbViewerModal', true);
        });
        document.getElementById('closeKbViewerBtn')?.addEventListener('click', () => toggleModal('kbViewerModal', false));
        document.getElementById('closeKbViewerBtn2')?.addEventListener('click', () => toggleModal('kbViewerModal', false));
        document.getElementById('kbSearchInput')?.addEventListener('input', renderKbViewerList);
        document.getElementById('kbDomainFilter')?.addEventListener('change', renderKbViewerList);
        document.getElementById('kbModuleFilter')?.addEventListener('change', renderKbViewerList);
        document.getElementById('clearAllKbInModalBtn')?.addEventListener('click', async () => {
            const cnt = aiAgent.knowledge ? aiAgent.knowledge.getAll().length : 0;
            if (cnt === 0) return showToast('本地规则问答库当前为空', 'info');
            if (!(await appConfirm(`确定清空全部 ${cnt} 条问答库规则吗？`, '清空问答库'))) return;
            aiAgent.knowledge.clear();
            refreshAiKbCount();
            renderKbViewerList();
            showToast('已清空本地规则问答库', 'info');
        });

        document.getElementById('saveAiConfigBtn')?.addEventListener('click', () => {
            const cfg = {
                base_url: document.getElementById('aiCfgBaseUrl').value.trim(),
                api_key: document.getElementById('aiCfgApiKey').value.trim(),
                model: document.getElementById('aiCfgModel').value.trim(),
                temperature: Number(document.getElementById('aiCfgTemperature').value) || 0.2,
                reasoning_effort: document.getElementById('aiCfgReasoning')?.value || '',
                timeout_seconds: Number(document.getElementById('aiCfgTimeout')?.value) || 60
            };
            aiAgent.saveConfig(cfg);
            // 同步到后端数据库（用于后端代理调用，API Key 存服务器）
            if (cloudBackendReady) {
                fetch(CLOUD_BASE + '/api/llm-config', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ vendor: document.getElementById('aiCfgVendor')?.value || 'custom', base_url: cfg.base_url, api_key: cfg.api_key, model: cfg.model, temperature: cfg.temperature, reasoning_effort: cfg.reasoning_effort, timeout_seconds: cfg.timeout_seconds })
                }).catch(() => {});
            }
            renderAiStatus();
            showToast(aiAgent.isConfigured() ? '已保存大模型接口配置' : '已清空配置，当前为本地规则模式', 'success');
        });

        document.getElementById('clearAiConfigBtn')?.addEventListener('click', () => {
            aiAgent.saveConfig({ base_url: '', api_key: '', model: '', temperature: 0.2, reasoning_effort: '', timeout_seconds: 60 });
            if (cloudBackendReady) {
                fetch(CLOUD_BASE + '/api/llm-config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ vendor: 'custom', base_url: '', api_key: '', model: '', temperature: 0.2, reasoning_effort: '', timeout_seconds: 60 }) }).catch(() => {});
            }
            openLlmConfigView();
            showToast('已恢复本地规则模式', 'info');
        });

        initFaqPage();
        openLlmConfigView();
    }

    function initFaqPage() {
        const searchEl = document.getElementById('faqSearchInput');
        if (searchEl) {
            searchEl.addEventListener('input', () => {
                const q = searchEl.value.trim().toLowerCase();
                document.querySelectorAll('#view-faq [data-faq-item]').forEach(el => {
                    const hit = !q || el.textContent.toLowerCase().includes(q);
                    el.style.display = hit ? '' : 'none';
                    if (hit && q && el.tagName === 'DETAILS') el.open = true;
                });
            });
        }
    }

    function renderAiStatus() {
        const configured = aiAgent.isConfigured();
        const cfg = configured ? aiAgent.getConfig() : null;
        const statusText = document.getElementById('aiStatusText');
        const cfgBtn = document.getElementById('openLlmConfigBtn2');
        const banner = document.getElementById('aiConfigBanner');
        const pageBadge = document.getElementById('aiConfigPageBadge');
        if (statusText) {
            statusText.classList.toggle('is-online', configured);
            statusText.classList.toggle('is-local', !configured);
            statusText.textContent = configured
                ? (cfg?.model ? `大模型 · ${cfg.model}` : '大模型在线')
                : '本地规则模式';
            statusText.title = configured
                ? `已接入大模型（${cfg?.model || '已配置'}），点击管理模型配置`
                : '当前为本地规则模式，点击去配置大模型';
        }
        if (cfgBtn) cfgBtn.textContent = configured ? '切换 / 设置 →' : '配置大模型 →';
        if (pageBadge) {
            pageBadge.textContent = configured ? '当前：大模型在线模式' : '当前：本地规则模式';
            pageBadge.className = configured ? 'pill-badge-green' : 'pill-badge-blue';
        }
        if (banner) {
            banner.style.display = 'none';
        }
    }

    // =========================================================================
    // 指标体系画布
    // =========================================================================
    function initTreeCanvas() {
        document.querySelectorAll('#compassOrientGroup [data-orient]').forEach(btn => {
            btn.addEventListener('click', () => {
                compassOrient = btn.getAttribute('data-orient') || 'LR';
                document.querySelectorAll('#compassOrientGroup [data-orient]').forEach(b => b.classList.toggle('active', b === btn));
                renderCompassView();
            });
        });
        document.getElementById('compassResetLayoutBtn')?.addEventListener('click', renderCompassView);
        window.addEventListener('resize', resizeAllCharts);
    }

    function exportActiveDatasetPackage() {
        const ds = datasets.find(d => d.id === activeDatasetId);
        if (!ds) return showToast('暂无可导出的数据集', 'warn');
        const pkg = { version: 'zhice_pkg_v2', exportedAt: new Date().toISOString(), dataset: ds };
        downloadFile(`${ds.name}_智策体系包.json`, JSON.stringify(pkg, null, 2), 'application/json;charset=utf-8');
        showToast(`已导出「${ds.name}」体系包`, 'success');
    }

    function importDatasetPackage(file) {
        const reader = new FileReader();
        reader.onload = ev => {
            try {
                const pkg = JSON.parse(ev.target.result);
                const ds = pkg && pkg.dataset ? pkg.dataset : pkg;
                if (!ds || !Array.isArray(ds.headers) || !Array.isArray(ds.rows) || ds.rows.length === 0) {
                    throw new Error('无效的体系包格式');
                }
                const newDs = { ...ds, id: 'ds_' + Date.now(), updatedAt: new Date().toLocaleString('zh-CN', { hour12: false }) };
                datasets.unshift(newDs);
                activateDataset(newDs.id);
                showToast(`已导入体系包「${newDs.name}」`, 'success');
            } catch (err) {
                showToast(`体系包导入失败：${err.message}`, 'error');
            }
        };
        reader.readAsText(file, 'UTF-8');
    }

    function updateActiveDatasetData(file) {
        const ds = datasets.find(d => d.id === activeDatasetId);
        if (!ds) return;
        const oldTimeCol = engine.timeCol;
        const oldGrain = engine.timeGrain;

        const applyUpdated = (headers, rows) => {
            try {
                engine.loadDataset(headers, rows, headers.includes(oldTimeCol) ? oldTimeCol : undefined, oldGrain);
                const colNames = new Set(engine.columns.map(c => c.name));
                (ds.treeSchemes || []).forEach(ts => {
                    const updatedNodes = {};
                    Object.keys(ts.nodes || {}).forEach(col => {
                        if (!colNames.has(col)) return;
                        const n = ts.nodes[col];
                        if (n.type === 'formula') {
                            const deps = engine.extractFormulaDeps(n.formula);
                            if (deps.length > 0 && deps.every(d => colNames.has(d))) {
                                updatedNodes[col] = { type: 'formula', formula: n.formula, polarity: n.polarity };
                            }
                        } else if (n.type === 'fitted' && n.fit && Array.isArray(n.fit.featureCols) && n.fit.featureCols.every(f => colNames.has(f))) {
                            try {
                                const newFit = n.fit.fitType && n.fit.fitType !== 'linear' && n.fit.featureCols.length === 1
                                    ? engine.fitAuto(col, n.fit.featureCols)
                                    : engine.fitWithType(col, n.fit.featureCols, n.fit.fitType || 'linear');
                                updatedNodes[col] = { type: 'fitted', fit: newFit, polarity: n.polarity };
                            } catch (e) {}
                        } else if (n.polarity) {
                            updatedNodes[col] = { type: 'leaf', polarity: n.polarity };
                        }
                    });
                    ts.nodes = updatedNodes;
                    ts.updatedAt = new Date().toLocaleString('zh-CN', { hour12: false });
                });
                ds.headers = headers;
                ds.rows = rows;
                leafOverrides = {};
                activateDataset(ds.id);
                showToast(`已更新数据（${rows.length} 期）并重算体系方案`, 'success');
            } catch (err) {
                showToast(`更新数据失败：${err.message}`, 'error');
            }
        };

        const name = file.name.toLowerCase();
        const reader = new FileReader();
        if (name.endsWith('.xlsx') || name.endsWith('.xls')) {
            reader.onload = ev => {
                try {
                    const parsed = engine.parseExcel(ev.target.result);
                    applyUpdated(parsed.headers, parsed.rows);
                } catch (err) { showToast(`Excel 解析失败：${err.message}`, 'error'); }
            };
            reader.readAsArrayBuffer(file);
        } else {
            reader.onload = ev => {
                try {
                    const parsed = engine.parseCSV(ev.target.result);
                    applyUpdated(parsed.headers, parsed.rows);
                } catch (err) { showToast(`数据解析失败：${err.message}`, 'error'); }
            };
            reader.readAsText(file, 'UTF-8');
        }
    }

    function initModalDismissHandlers() {
        document.querySelectorAll('.modal-overlay').forEach(overlay => {
            if (overlay.id === 'datasetNameModal' || overlay.id === 'datasetRenameModal' || overlay.id === 'importConfirmModal' || overlay.id === 'appDialogModal') return;
            overlay.addEventListener('click', e => {
                if (e.target === overlay) {
                    overlay.classList.remove('active');
                    if (overlay.id === 'treeCanvasModal' && chartInstances.treeCanvas) {
                        chartInstances.treeCanvas.dispose();
                        delete chartInstances.treeCanvas;
                    }
                }
            });
        });
        document.addEventListener('keydown', e => {
            if (e.key !== 'Escape') return;
            document.querySelectorAll('.modal-overlay.active').forEach(overlay => {
                if (overlay.id === 'datasetNameModal' || overlay.id === 'datasetRenameModal' || overlay.id === 'importConfirmModal' || overlay.id === 'appDialogModal') return;
                overlay.classList.remove('active');
                if (overlay.id === 'treeCanvasModal' && chartInstances.treeCanvas) {
                    chartInstances.treeCanvas.dispose();
                    delete chartInstances.treeCanvas;
                }
            });
        });
    }

    // =========================================================================
    // 启动入口
    // =========================================================================
    document.addEventListener('DOMContentLoaded', () => {
        initLanding();
        initNavigation();
        initDatasetModule();
        initTreeModule();
        initCalcModule();
        initAiDrawer();
        initMetricLibrary();
        initTrendCompare();
        initTreeCanvas();
        loadSavedDatasets();
        initDatasetNameModal();
        initDatasetRenameModal();
        initImportConfirmModal();
        initModalDismissHandlers();
        switchView('ds-list');
    });

})();
