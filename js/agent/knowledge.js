/**
 * 智策 Copilot · AI 知识库（大模型问答 → 本地规则闭环）
 * 大模型在线回答自动入库；本地/离线模式先检索相似问答复用，实现能力持续升级。
 */
(function (global) {
    'use strict';
    const KEY = 'zhice_ai_knowledge_v1';
    const MAX_ENTRIES = 300;

    function now() {
        return new Date().toLocaleString('zh-CN', { hour12: false });
    }

    function tokenize(text) {
        // 提取英文/数字词 + 中文 2-gram 词组 + 单字，过滤停用词，兼顾精确与模糊匹配
        const raw = String(text || '');
        const seg = raw.toLowerCase().split(/[^a-z0-9\u4e00-\u9fa5]+/).filter(Boolean);
        const tokens = new Set();
        const stop = new Set(['怎么', '如何', '什么', '为什么', '哪些', '一下', '这个', '那个', '当前', '现在', '请问', '帮我', '可以', '是否', '的', '了', '吗', '呢', '啊', '怎', '么', '如', '何', '什', '请', '问', '帮', '我', '一', '下', '当', '前', '这', '那', '个', '有', '是', '在', '和', '与', '吧', '呀']);
        seg.forEach(w => {
            if (/^[a-z0-9]+$/.test(w)) {
                if (w.length >= 2 && !stop.has(w)) tokens.add(w);
            } else {
                const chars = Array.from(w).filter(ch => !stop.has(ch));
                chars.forEach(ch => tokens.add(ch));
                for (let i = 0; i < chars.length - 1; i++) {
                    tokens.add(chars[i] + chars[i + 1]);
                }
            }
        });
        return Array.from(tokens);
    }

    function extractSummaryKeywords(question, answer) {
        const set = new Set(tokenize(question));
        const ans = String(answer || '');
        // 从大模型回答的标题与加粗关键词中归纳核心概念词（最多补充 24 个）
        const highlights = [];
        for (const m of ans.matchAll(/^#{1,4}\s+([^\n]+)/gm)) highlights.push(m[1]);
        for (const m of ans.matchAll(/\*\*([^*\n]{2,18})\*\*/g)) highlights.push(m[1]);
        let added = 0;
        for (const h of highlights) {
            for (const tk of tokenize(h)) {
                if (tk.length >= 2 && !set.has(tk)) {
                    set.add(tk);
                    added++;
                    if (added >= 24) break;
                }
            }
            if (added >= 24) break;
        }
        return Array.from(set);
    }

    function fuzzyScore(qTokens, entryTokens, rawQ, entryQ) {
        if (!qTokens.length || !entryTokens.length) return 0;
        const sa = new Set(qTokens), sb = new Set(entryTokens);
        let weightedInter = 0, weightedA = 0, weightedB = 0;
        sa.forEach(t => {
            const w = t.length >= 2 ? 2.5 : 1;
            weightedA += w;
            if (sb.has(t)) weightedInter += w;
        });
        sb.forEach(t => { weightedB += (t.length >= 2 ? 2.5 : 1); });
        // 以提问覆盖率与双向 Jaccard 加权结合，避免长回答关键字过多稀释命中率
        const qCoverage = weightedA > 0 ? weightedInter / weightedA : 0;
        const jac = (weightedA + weightedB - weightedInter) > 0 ? weightedInter / (weightedA + weightedB - weightedInter) : 0;
        let score = qCoverage * 0.65 + jac * 0.35;
        const eq = String(entryQ || '').trim().toLowerCase();
        if (rawQ && eq && (eq.includes(rawQ) || rawQ.includes(eq)) && Math.min(rawQ.length, eq.length) >= 3) {
            score = Math.max(score, 0.85);
        }
        return Math.min(1, score);
    }

    const DEFAULT_PRESETS = [
        { id: 'kb_preset_01', question: '智策 Copilot 是什么？能解决什么经营分析痛点？', module: 'workflow', keywords: ['智策','copilot','工作台','平台','介绍','亮点','痛点','北极星','因果树'], source: 'preset', answer: '### 关于「智策 Copilot」\n\n**智策 Copilot** 是面向企业经营决策的**企业经营因果推演中枢**，以**北极星指标**为核心，打通「数据治理 → 因果建模 → 推演归因 → 目标反推 → 经营报告」全链路闭环：\n1. **打破黑盒**：把分散报表拆成可追溯的 DAG 因果树；\n2. **联动准确**：公式与非线性拟合混合求值，告别手工 Excel 漏算错算；\n3. **双引擎 AI**：本地数学/规则引擎保底线（断网 100% 可用），在线大模型提上限。' },
        { id: 'kb_preset_02', question: '工作台的标准使用流程是什么？分几步？', module: 'workflow', keywords: ['流程','步骤','怎么用','新手','入门','指引'], source: 'preset', answer: '### 标准四步分析闭环\n\n1. **数据集管理**：导入 Excel/CSV，核对时间列与数值分布，配置业务方向（正向/负向）与统计口径（汇总/均值）；\n2. **指标体系设计**：选定北极星指标，通过公式、拟合或混合模式搭建指标树并做逐期回测；\n3. **经营测算**：开展参数联动（What-if）、周期变动对比与目标达标反推；\n4. **经营报告**：一键保存三类结构化报告并支持打印或导出 PDF。' },
        { id: 'kb_preset_03', question: 'AI 助手支持哪些直接执行指令？怎么用最快？', module: 'workflow', keywords: ['ai','指令','自动','建树','调参','报告','怎么用','执行'], source: 'preset', answer: '### AI 助手可执行指令速查\n\n无论在线还是离线模式，均可直接发送指令驱动引擎：\n• **智能建树**：「帮我自动建树」（或点顶部「🌲 智能建树」）\n• **直接调参**：「把营业收入提高 10%」「把燃油成本降低 5%」\n• **目标反推**：「目标提升 5%」「组合达标提升 8%」\n• **一键分析与出报告**：「一键自动分析」「对XX体系一键生成报告」\n• **深度诊断**：「有哪些风险异常」「提升突破口」「历史极值与趋势」' },
        { id: 'kb_preset_04', question: '提问或生成报告时，如何指定数据集或指标体系？不指定会怎样？', module: 'workflow', keywords: ['指定','数据集','指标体系','最新','默认','切换'], source: 'preset', answer: '### 指定对象与默认兜底规则\n\n• **明确指定**：在问题或指令中直接写出数据集或体系名称（如「对航线效益分解体系一键生成报告」「杜邦分析有哪些风险」），系统会自动切换至该对象执行；\n• **未指定对象**：系统会先简要输出工作区全局资产概览，再默认按当前数据集**最新更新的指标体系**展开细致分析。' },
        { id: 'kb_preset_05', question: '平台内置了哪三个演示案例？分别适合体验什么？', module: 'workflow', keywords: ['案例','演示','杜邦','航线效益','示例'], source: 'preset', answer: '### 内置三大演示案例\n\n1. **杜邦分析·净资产收益率**（纯公式 · 8 期）：展示财务比率嵌套拆解与 100% 闭环校验；\n2. **航线效益构成（脱敏）**（纯公式 · 699 期）：展示收入与成本四层因果树及大规模周期对比；\n3. **航线效益拟合（脱敏）**（公式 + 拟合 · 23 期）：展示数据拟合与公式混合建模闭环。\n\n在首页底部点击「加载案例」或对应卡片即可一键体验。' },
        { id: 'kb_preset_06', question: '本地规则问答库是如何工作的？如何实现模糊查询复用？', module: 'workflow', keywords: ['问答库','知识库','模糊','检索','复用','学习'], source: 'preset', answer: '### 问答库与模糊检索机制\n\n• **自动沉淀**：在线大模型模式下的每次问答，都会自动归纳问题关键词、Markdown 标题与核心概念词存入本地问答库；\n• **离线模糊复用**：切回本地模式后，通过中文 2-gram 词组（2.5x 权重）与单字加权模糊匹配，命中相似问题直接输出完整解答；在「AI 配置 → 查看问答库」可搜索与管理。' },
        { id: 'kb_preset_07', question: '如何导入业务数据？支持哪些文件格式与列要求？', module: 'data', keywords: ['导入','数据','excel','csv','格式','时间列','模板'], source: 'preset', answer: '### 数据导入格式要求\n\n• **支持格式**：`.xlsx`、`.xls`、`.csv`（在「数据集列表 → 下载模板」可导出 5 种时间粒度示范表）；\n• **结构要求**：需包含 1 个时间维度列（支持日期、周、月、季、年）和至少 2 个有效数值指标列；\n• **时间粒度**：导入确认时可核对时间范围与需要纳入分析的指标列。' },
        { id: 'kb_preset_08', question: 'Excel 日期变成数字序列号或时间行倒序怎么处理？', module: 'data', keywords: ['日期','序列号','倒序','时间','排序','1900'], source: 'preset', answer: '### 日期识别与排序规则\n\n1. **日期序列号还原**：解析 Excel 时已开启 `cellDates`，并对 1900 日期系统的纯数字序列号（如 45866）自动转为标准 `YYYY-MM-DD` 格式；\n2. **自动升序排列**：若原始表格最新日期在第一行（降序），加载时会自动按时间升序重排，保障趋势图与周期对比顺序正确。' },
        { id: 'kb_preset_09', question: '导入表格中的空白单元格（空值）是如何处理的？', module: 'data', keywords: ['空值','空白','缺失','补0','稀疏'], source: 'preset', answer: '### 空值与稀疏指标处理\n\n• 当某列有效数值占比达到 **50% 以上** 时，系统将其识别为可计算指标；\n• 其中的空白单元格在业务场景下默认按 **`0`** 补充（表示本期未发生该项收入或成本）；\n• 若某列零值占比超过 30%，数据体检时会自动给出稀疏提醒。' },
        { id: 'kb_preset_10', question: '为什么要区分「汇总（sum）」和「均值（mean）」口径？比率型北极星怎么配？', module: 'data', keywords: ['汇总','均值','sum','mean','口径','比率','北极星'], source: 'preset', answer: '### 汇总（sum）与均值（mean）口径说明\n\n• **汇总口径**：适合收入、成本、箱量等流量型指标（按周期累加）；\n• **均值口径**：适合净利率、ROE、单价、满载率、周转率等比率/效率指标（按周期平均）；\n• **混合建模尺度对齐**：引擎会自动将汇总口径特征折算为单期均值输入拟合模型，再将单期预测还原为全期合计数。' },
        { id: 'kb_preset_11', question: '界面和报告里的「红色」和「绿色」代表什么业务含义？', module: 'data', keywords: ['红','绿','颜色','利好','利空','业务方向','正向','负向'], source: 'preset', answer: '### 红绿颜色与业务方向语义\n\n• 平台遵循国内经营分析与资本市场惯例：**红色 = 利好 / 改善**，**绿色 = 利空 / 恶化**，灰色 = 无变化；\n• 系统结合指标口径中的「业务方向（正向 / 负向 / 中性）」自动判定：收入、利润上涨标红（利好）；成本、费用、损耗下降同样标红（利好），上涨标绿（利空）。' },
        { id: 'kb_preset_12', question: '数据质量体检会检查哪些问题？', module: 'data', keywords: ['体检','质量','波动','离散系数','共线性','异常'], source: 'preset', answer: '### 数据质量体检维度\n\n1. **样本规模**：期数、时间跨度、有效指标数与缺失情况；\n2. **稀疏/零值预警**：识别零值占比 > 30% 的指标；\n3. **剧烈波动识别**：计算标准差与均值之比（离散系数 CV > 45% 提示收窄反推边界）；\n4. **强共线性对**：排查皮尔逊相关系数 |r| >= 0.95 的高度共线指标对，辅助拟合选因子。' },
        { id: 'kb_preset_13', question: '趋势对比功能怎么同时看不同量纲的指标？', module: 'data', keywords: ['趋势','对比','量纲','指数化','双轴','折线图'], source: 'preset', answer: '### 多指标趋势对比\n\n在「数据概览 → 趋势对比」中，支持同时勾选多个指标并自由选择起止时间范围：\n• 提供**基准期指数化**视图（以首期为 100 观察相对涨跌幅），消除「亿元」与「百分比」之间的量纲差异；\n• 支持 Y 轴缩放与拖拽，便于精细对比波动拐点。' },
        { id: 'kb_preset_14', question: '纯公式、纯拟合、混合建模四种模式应该如何选择？', module: 'tree', keywords: ['模式','纯公式','纯拟合','混合','先公式','先拟合','选型'], source: 'preset', answer: '### 四种建模模式选型指南\n\n1. **纯公式**：存在严格财务/业务恒等式（如 `总收入 - 总成本`）时首选，回测误差趋近于 0；\n2. **先公式后拟合**：主干用公式保证闭环，局部难定义驱动（如业务量）用拟合；\n3. **先拟合后公式**：先从数据挖掘规律，再用公式补充约束；\n4. **纯拟合**：探索期缺少显式公式时使用。' },
        { id: 'kb_preset_15', question: '指标树公式怎么写？支持公式节点和拟合节点互相引用吗？', module: 'tree', keywords: ['公式','语法','引用','混合','记忆化','四则'], source: 'preset', answer: '### 公式编写与混合求值机制\n\n• **写法**：直接写中文指标名 + 四则运算符（`+` `-` `*` `/`）与括号，引擎按列名长度降序替换变量，不会把「总收入」误拆成「收入」；\n• **无缝融合**：支持公式引用拟合、拟合引用公式，底层通过 `evaluateTree` 记忆化递归自底向上统一求值。' },
        { id: 'kb_preset_16', question: '系统如何防止指标体系出现循环依赖？', module: 'tree', keywords: ['循环依赖','dag','有向无环','校验','报错'], source: 'preset', answer: '### 循环依赖（DAG）防护机制\n\n每次保存公式或采纳拟合方程前，引擎会调用 `wouldCreateCycle` 执行深度优先图遍历校验；一旦发现 A 依赖 B、B 又直接或间接依赖 A，立即拦截并提示，确保指标树始终为严格的有向无环图（DAG）。' },
        { id: 'kb_preset_17', question: '「🌲 智能建树」是怎么自动搭建指标树的？会覆盖已有方案吗？', module: 'tree', keywords: ['智能建树','自动建树','恒等式','探测','覆盖'], source: 'preset', answer: '### 离线「智能建树」原理\n\n1. **恒等式探测**：优先扫描历史数据，识别误差 < 0.01% 的严格加减乘除关系构建公式节点（最多递归 2 层）；\n2. **相关性拟合**：无精确公式时按皮尔逊相关系数选取强相关因子，调用 `fitAuto` 构建最优拟合节点；\n3. **安全不覆盖**：每次自动建树均新建一套 `XX·智能建树_N` 方案，绝不覆盖已有方案。' },
        { id: 'kb_preset_18', question: '数据拟合支持哪些函数形式？单变量和多变量有何区别？', module: 'tree', keywords: ['拟合','函数','线性','多项式','幂律','指数','对数','asinh'], source: 'preset', answer: '### 支持的拟合函数形式\n\n• **单变量（8 种）**：线性、二次多项式、三次多项式、反双曲正弦（asinh）、带符号平方根、幂律、指数、对数；\n• **多变量（6 种）**：多元线性、岭回归、二次多项式、幂律、指数、平方根及交互项。\n\n选择「自动推荐」时，系统会在同一原始空间内对比所有合法候选模型并标出最优项。' },
        { id: 'kb_preset_19', question: '拟合如何防止过拟合？80/20 切分与 AICc 有什么用？', module: 'tree', keywords: ['过拟合','训练集','测试集','aicc','泛化','切分'], source: 'preset', answer: '### 防过拟合与模型择优机制\n\n• 当有效历史样本 >= 8 期时，默认按 **80% 训练集 / 20% 测试集**切分，优先依据**测试集 RMSE** 推荐泛化能力最强的模型；\n• 当样本量较少时，采用带小样本修正的 **AICc** 准则（对过多参数施加惩罚），防止盲目选高次多项式导致过拟合。' },
        { id: 'kb_preset_20', question: '怎么看懂拟合指标 R²、调整 R²、RMSE、MAPE 和逐期回测？', module: 'tree', keywords: ['r2','rmse','mape','aicc','回测','闭环','精度'], source: 'preset', answer: '### 评估指标与逐期回测判读\n\n• **R² / 调整 R²**：越接近 100% 解释度越高；\n• **RMSE**：与目标同量纲的均方根误差，越小越好；\n• **MAPE**：平均绝对百分比误差，`< 5%` 为高精度，`< 15%` 为可用；\n• **逐期回测**：将每期底层叶子实测值代入**整棵北极星指标树**检验全链路误差（纯公式体系最大相对误差 < 0.01% 即判定为「✅ 已闭环」）。' },
        { id: 'kb_preset_21', question: '「指标库」有什么用？里面的指标是从哪里来的？', module: 'tree', keywords: ['指标库','公式库','复用','来源','检索'], source: 'preset', answer: '### 指标库功能说明\n\n指标库会自动扫描所有数据集与体系方案中已配置的「公式节点」和「拟合节点」，汇总展示指标名称、公式/方程、业务方向、统计口径、R² 及来源方案，支持按关键词搜索和节点类型筛选，便于口径沉淀与跨方案复用。' },
        { id: 'kb_preset_22', question: '参数联动测算怎么用？如何保存和对比多个情景？', module: 'calc', keywords: ['参数联动','沙盘','情景','对比','what-if'], source: 'preset', answer: '### 参数联动测算与多情景对比\n\n1. 在「参数联动测算」左上角选定测算所用体系方案；\n2. 拖动底层叶子滑块或使用全局 ±% 快速调参，右侧实时联动整棵树与瀑布图归因；\n3. 点击「保存为测算情景」可留存多个方案（如乐观/悲观/基准），点击「方案对比」可同屏对比各方案 KPI 差异与参数调整明细。' },
        { id: 'kb_preset_23', question: '二阶 Shapley 归因是什么？为什么不会受拆解顺序影响？', module: 'calc', keywords: ['shapley','归因','瀑布图','顺序','交叉项','贡献'], source: 'preset', answer: '### 二阶 Shapley 近似归因原理\n\n当指标树中存在乘法（如 `单价 * 箱量`）或非线性拟合时，按不同顺序调整因子会产生交叉项归因偏差。\n\n系统采用**正序边际贡献与逆序边际贡献取均值**（二阶 Shapley 近似），保证所有因子的贡献之和严格等于北极星总变动量，彻底消除顺序依赖。' },
        { id: 'kb_preset_24', question: '周期变动对比怎么用？为什么要求基准和对比来自同一数据集？', module: 'calc', keywords: ['周期','对比','基准期','对比期','利好','利空'], source: 'preset', answer: '### 周期变动对比说明\n\n选择同一数据集的基准周期与对比周期后，系统调用 `computeAttributionBetween` 拆解两个周期之间每个底层因子的真实变动贡献，并以瀑布图 + 利好/利空清单呈现。\n\n要求同一数据集是为了确保指标列名、统计粒度与树结构完全一致，保证归因精确可比。' },
        { id: 'kb_preset_25', question: '目标反推显示「触及边界」和「覆盖率」是什么意思？', module: 'calc', keywords: ['目标','反推','触及边界','覆盖率','可行区间'], source: 'preset', answer: '### 单项目标反推与「触及边界」\n\n单项反推是在「其余参数不变、仅调当前单一参数」且不超过历史合理上下界的前提下求解目标值。若某个参数调到区间极限仍无法填补全部目标缺口，就会显示「触及边界」并给出最大贡献覆盖率（此时需结合多参数组合达标）。' },
        { id: 'kb_preset_26', question: '「多参数组合达标」是如何分配各个参数调整幅度的？', module: 'calc', keywords: ['组合达标','多参数','分配','二分','潜力','突破口'], source: 'preset', answer: '### 多参数组合达标求解逻辑\n\n1. 计算所有底层因子在可行区间内的「最大潜在贡献」；\n2. 选取影响力靠前的核心因子，按剩余潜在贡献比例迭代分配目标缺口；\n3. 结合边界截断与贪心/二分法兜底收敛，输出按贡献排序的可执行调整清单。' },
        { id: 'kb_preset_27', question: '敏感度与弹性系数怎么看？如何找提升北极星的最高杠杆？', module: 'calc', keywords: ['敏感度','弹性','杠杆','提升','突破口','排行'], source: 'preset', answer: '### 敏感度与弹性系数判读\n\n• **敏感度**：单个参数微调（如 +10%）带动的北极星绝对变动量；\n• **弹性系数**：北极星相对变化率 ÷ 参数相对变化率（无量纲，跨单位可比）。\n\n弹性绝对值越大的因子撬动效率越高（正向因子宜重点提升，负向成本因子宜重点压降）。' },
        { id: 'kb_preset_28', question: '杜邦分析（净资产收益率）的核心拆解与提升路径是什么？', module: 'calc', keywords: ['杜邦','净资产收益率','roe','销售净利率','周转率','权益乘数'], source: 'preset', answer: '### 杜邦分析（ROE）核心拆解与优化\n\n• **顶层公式**：`净资产收益率 = 销售净利率 * 资产周转率 * 权益乘数`\n• **三大抓手**：\n  1. **提盈利（销售净利率）**：扩大高毛利营业收入、压降营业成本与期间费用；\n  2. **提效率（资产周转率）**：加快应收/存货周转、盘活低效资产；\n  3. **优结构（权益乘数）**：在财务风险可控前提下合理运用杠杆。' },
        { id: 'kb_preset_29', question: '三类经营测算报告包含什么内容？如何导出 PDF？', module: 'report', keywords: ['报告','pdf','导出','打印','归档','明细'], source: 'preset', answer: '### 经营测算报告与 PDF 导出\n\n「参数联动测算」「周期变动对比」「目标达标反推」均可一键保存为结构化报告，汇总到「经营测算报告」中心。\n\n报告包含核心结论、驱动因素贡献表、层级明细或组合达标过程，支持重命名、详情预览、复制全文、导出 Markdown 以及一键**打印 / 另存 PDF**。' },
        { id: 'kb_preset_30', question: '大模型如何配置？支持哪些厂商？怎么测试连接？', module: 'general', keywords: ['大模型','llm','deepseek','通义千问','智谱','kimi','火山方舟','openai','测试连接'], source: 'preset', answer: '### 大模型接口配置指南\n\n• 支持 **DeepSeek、通义千问、智谱 GLM、Kimi、火山方舟、OpenAI** 及任意 OpenAI 兼容网关；\n• 在「AI 配置」可点击右侧厂商表格一键填入 Base URL 与默认模型，粘贴 API Key 后点「**测试连接**」即可实时检查连通性与响应耗时（ms）。' },
        { id: 'kb_preset_31', question: '纯前端打开和启动本地后端有什么区别？数据存放在哪里？', module: 'general', keywords: ['后端','sqlite','localstorage','8080','持久化','部署','离线'], source: 'preset', answer: '### 纯前端模式 vs 本地后端模式\n\n• **纯前端模式**（双击 `index.html`）：100% 离线运行，数据存在浏览器 `localStorage`（受约 5MB 单源上限约束）；\n• **本地后端模式**（运行 `start.bat` 访问 `http://127.0.0.1:8080`）：数据双向同步至零依赖 Node 24 + SQLite 数据库（`server/data/zhice.db`），突破 5MB 容量限制且刷新/重启不丢失。' },
        { id: 'kb_preset_32', question: '项目如何保障业务数据脱敏与 API Key 安全？', module: 'general', keywords: ['安全','脱敏','隐私','api key','代理','白名单','314'], source: 'preset', answer: '### 数据脱敏与安全防护\n\n1. **业务数据脱敏**：内置航线数据金额/箱量已按 314.15 倍等比例缩放，重箱 FD 再缩 3.1415 倍，并按公式重算保证严格闭环；\n2. **后端安全隔离**：服务默认仅监听本机 `127.0.0.1`，静态托管已设置路径白名单拦截 `server/` 目录禁止下载数据库；在线大模型请求经由后端 `/api/llm/chat` 代理转发，Key 不暴露到前端请求头。' },
        { id: 'kb_preset_33', question: '财务洞察：怎么做现金转换周期 CCC、本量利 CVP 和 PVM 价量差异分析？', module: 'calc', keywords: ['ccc','现金转换周期','dso','dio','dpo','cvp','本量利','pvm','价量差异','毛利率','杜邦'], source: 'preset', answer: '### 财务洞察核心方法论\n\n1. **CCC 现金转换周期**：`CCC = DSO(应收天数) + DIO(存货天数) - DPO(应付天数)`，天数越长资金占用成本越高，重点排查应收账龄与呆滞库存；\n2. **CVP 本量利分析**：`盈亏平衡销量 = 固定成本 ÷ (单价 - 单位变动成本)`，用于测算安全边际与降价促销底线；\n3. **PVM 价量差异分解**：把收入/毛利变动拆成**价格效应、销量效应、结构效应**三部分，避免只看总营收掩盖“以价换量”的毛利侵蚀。' },
        { id: 'kb_preset_34', question: '客户分析：如何做 CLV 生命周期价值、RFM 分层与客户流失归因？', module: 'calc', keywords: ['clv','ltv','rfm','客户分层','复购率','流失预警','nps','净推荐值','留存'], source: 'preset', answer: '### 客户分析核心方法论\n\n1. **CLV 与获客健康度**：`CLV = 客单价 × 复购频次 × 生命周期 × 毛利率`，健康商业模型通常要求 `CLV / CAC ≥ 3`；\n2. **RFM 分层**：按最近消费(R)、消费频次(F)、消费金额(M)识别高价值客户与沉睡预警客户；\n3. **流失归因**：在指标树中可将`留存率/复购率`设为拟合节点，关联`响应时长/服务频次/退货率`定位影响留存的核心杠杆。' },
        { id: 'kb_preset_35', question: '营销与定价：怎么做多渠道营销 ROI、价格弹性与促销低谷分析？', module: 'tree', keywords: ['营销roi','获客成本','cac','价格弹性','折扣','促销低谷','渠道毛利','转化漏斗'], source: 'preset', answer: '### 营销与定价核心方法论\n\n1. **多渠道营销 ROI**：`渠道净贡献 = 渠道GMV × 毛利率 - 投放费用`，避免只看曝光或GMV忽略毛利与退货；\n2. **价格弹性与折扣损益**：降价需核算`盈亏平衡增量 = 原毛利 ÷ 新单位毛利 - 1`，防止无节制折扣侵蚀利润；\n3. **非线性拟合应用**：营销投放往往存在边际递减效应，建议在指标树中对`转化率/新增客户`选用 `log`、`power` 或机器学习拟合。' },
        { id: 'kb_preset_36', question: '库存管理：ABC-XYZ 分类、EOQ 经济订货量与安全库存怎么算？', module: 'calc', keywords: ['库存','abc','xyz','eoq','经济订货量','安全库存','周转率','动销率','呆滞库存','缺货率'], source: 'preset', answer: '### 库存管理核心方法论\n\n1. **ABC-XYZ 矩阵**：ABC 按年消耗金额划分价值等级，XYZ 按需求波动系数(CV)划分稳定性，对 AX 类高频核心品严控缺货、对 CZ 类低值波动品严控呆滞；\n2. **库存周转天数**：`DIO = 365 ÷ (营业成本 ÷ 平均库存)`，结合`动销率`与`库龄结构`定位资金沉淀；\n3. **EOQ 平衡**：在订货成本与持有成本之间寻找总成本最低的订货批量，并用安全库存缓冲交期波动。' },
        { id: 'kb_preset_37', question: '采购供应：Kraljic 矩阵、OTIF 履约率与 BOM 成本敏感性怎么分析？', module: 'calc', keywords: ['采购','kraljic','otif','准时足量','bom','物料成本','紧急采购','溢价','供应商'], source: 'preset', answer: '### 采购供应核心方法论\n\n1. **Kraljic 采购定位**：按“供应风险 × 利润影响”将物料分为战略、杠杆、瓶颈、一般四类，采取差异化谈判策略；\n2. **OTIF（准时足量履约率）**：`OTIF = 准时且足量交付订单数 ÷ 总订单数`，是衡量供应链可靠性的核心指标；\n3. **BOM 成本敏感性**：将产品总成本拆解为各关键物料单价 × 用量，利用智策单因子敏度与 Goal-Seek 识别降本杠杆最高的物料。' },
        { id: 'kb_preset_38', question: '生产制造：OEE 设备综合效率和质量成本 COQ 怎么拆解？', module: 'tree', keywords: ['oee','设备综合效率','可用率','性能率','良品率','coq','质量成本','制造','产线'], source: 'preset', answer: '### 生产制造核心方法论\n\n1. **OEE 黄金公式**：`OEE = 时间开动率(可用率) × 性能开动率(速度) × 合格品率(质量)`，世界级制造标杆通常为 85% 以上；\n2. **质量成本 COQ**：拆解为预防成本、鉴定成本、内部损失(报废返工)与外部损失(售后索赔)，优化方向是用适度预防投入换取损失成本大幅下降；\n3. **混合建模建议**：可用公式连接 `产线净收益 = 产量 × (单价 - 单位变动成本) - 质量损失`，并对`良品率`做数据拟合。' },
        { id: 'kb_preset_39', question: '运营战略与门店管理：BCG 矩阵、预测准确率与人效怎么看？', module: 'calc', keywords: ['bcg','门店','销售预测','mape','人效','人均产值','人均利润','九宫格','离职率'], source: 'preset', answer: '### 运营战略与组织人效方法论\n\n1. **运营与门店**：通过`客流量 × 进店转化率 × 连带率 × 客单价`拆解单店营收，结合预测误差 `MAPE` 评估排班与备货准确度；\n2. **人效核心公式**：`人均利润 = (营业收入 - 营业成本 - 费用) ÷ 平均在职人数`，配合`元均薪酬产出比`评估组织效率；\n3. **人才九宫格与流失归因**：结合绩效与潜力分层，关注核心骨干离职对团队产出与隐性替换成本的冲击。' }
    ];

    class KnowledgeBase {
        constructor() {
            this.entries = this._load();
            const existingIds = new Set(this.entries.map(e => e.id));
            const t = now();
            let added = false;
            DEFAULT_PRESETS.forEach(p => {
                if (!existingIds.has(p.id)) {
                    this.entries.push({ ...p, keywords: extractSummaryKeywords(p.question, p.answer), createdAt: t, updatedAt: t });
                    added = true;
                }
            });
            if (added) this._persist();
        }
        _load() {
            try {
                const raw = localStorage.getItem(KEY);
                const arr = raw ? JSON.parse(raw) : [];
                return Array.isArray(arr) ? arr : [];
            } catch (e) { return []; }
        }
        _persist() {
            try {
                localStorage.setItem(KEY, JSON.stringify(this.entries));
            } catch (e) { /* ignore */ }
        }
        _cloudReady() {
            return !!(global.__cloudBackendReady || (typeof window !== 'undefined' && window.__cloudBackendReady));
        }
        // 从云端拉取并合并（按 id 去重，双向补齐）
        async syncFromCloud() {
            if (!this._cloudReady()) return false;
            try {
                const resp = await fetch('/api/knowledge');
                if (!resp.ok) return false;
                const list = await resp.json();
                const ids = new Set(this.entries.map(e => e.id));
                let added = 0;
                (Array.isArray(list) ? list : []).forEach(e => {
                    if (!ids.has(e.id)) { this.entries.push(e); added++; }
                });
                if (added > 0) {
                    this.entries.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
                    if (this.entries.length > MAX_ENTRIES) this.entries = this.entries.slice(0, MAX_ENTRIES);
                    this._persist();
                }
                return true;
            } catch (e) { return false; }
        }
        // 把当前知识库全量同步到云端（fire-and-forget）
        syncToCloud() {
            if (!this._cloudReady()) return;
            fetch('/api/knowledge', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ entries: this.entries })
            }).catch(() => {});
        }
        add(item) {
            const qText = String(item.question || '').trim();
            const qMod = item.module || 'general';
            const kw = item.keywords || extractSummaryKeywords(qText, item.answer);
            // 若同模块已有高度相似（>=0.78）或同名条目，则原地迭代升级而非重复堆砌
            const existing = this.entries.find(e => {
                if ((e.module || 'general') !== qMod) return false;
                if (qText && String(e.question || '').trim().toLowerCase() === qText.toLowerCase()) return true;
                return fuzzyScore(tokenize(qText), e.keywords || [], qText.toLowerCase(), e.question) >= 0.78;
            });
            if (existing) {
                existing.answer = item.answer || existing.answer;
                existing.keywords = Array.from(new Set([...(existing.keywords || []), ...kw]));
                existing.northStarCol = item.northStarCol || existing.northStarCol || '';
                existing.version = (existing.version || 1) + 1;
                existing.updatedAt = now();
                existing.source = item.source || existing.source || 'llm';
                this._persist();
                this.syncToCloud();
                return existing;
            }
            const entry = {
                id: 'kb_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
                question: qText,
                answer: item.answer || '',
                module: qMod,
                northStarCol: item.northStarCol || '',
                intent: item.intent || '',
                keywords: kw,
                source: item.source || 'llm',
                version: 1,
                hitCount: 0,
                helpfulCount: 0,
                unhelpfulCount: 0,
                createdAt: now(),
                updatedAt: now()
            };
            this.entries.unshift(entry);
            if (this.entries.length > MAX_ENTRIES) this.entries = this.entries.slice(0, MAX_ENTRIES);
            this._persist();
            this.syncToCloud();
            return entry;
        }
        markHit(id) {
            const e = this.entries.find(x => x.id === id);
            if (!e) return;
            e.hitCount = (e.hitCount || 0) + 1;
            e.lastHitAt = now();
            this._persist();
        }
        rate(id, delta) {
            const e = this.entries.find(x => x.id === id);
            if (!e) return null;
            if (delta > 0) e.helpfulCount = (e.helpfulCount || 0) + 1;
            else if (delta < 0) e.unhelpfulCount = (e.unhelpfulCount || 0) + 1;
            this._persist();
            return e;
        }
        getStats() {
            const total = this.entries.length;
            const totalHits = this.entries.reduce((s, e) => s + (e.hitCount || 0), 0);
            const upgradedCount = this.entries.reduce((s, e) => s + Math.max(0, (e.version || 1) - 1), 0);
            const helpfulTotal = this.entries.reduce((s, e) => s + (e.helpfulCount || 0), 0);
            return { total, totalHits, upgradedCount, helpfulTotal };
        }
        query(question, opts = {}) {
            const minScore = opts.minScore !== undefined ? opts.minScore : 0.4;
            const module = opts.module;
            const rawQ = String(question || '').trim().toLowerCase();
            const q = tokenize(question);
            let best = null, bestRank = minScore, bestSim = 0;
            for (const e of this.entries) {
                if (['流程领航', '数据助手', '指标体系', '经营测算', '报告助手'].includes(String(e.question || '').trim())) continue;
                if (module && e.module && e.module !== module) continue;
                // 连续负反馈且无正反馈的条目自动降权过滤
                if ((e.unhelpfulCount || 0) >= 2 && (e.helpfulCount || 0) === 0) continue;
                const sim = (rawQ && String(e.question || '').trim().toLowerCase() === rawQ)
                    ? 1
                    : fuzzyScore(q, e.keywords || [], rawQ, e.question);
                if (sim < minScore) continue;
                const boost = 1 + Math.min(0.25, (e.hitCount || 0) * 0.03 + (e.helpfulCount || 0) * 0.08) - Math.min(0.3, (e.unhelpfulCount || 0) * 0.15);
                const rank = sim * boost;
                if (rank > bestRank || (sim === 1 && bestSim < 1)) {
                    bestRank = rank;
                    bestSim = sim;
                    best = e;
                }
            }
            return best ? { entry: best, score: bestSim } : null;
        }
        getAll() { return this.entries.slice(); }
        remove(id) {
            const before = this.entries.length;
            this.entries = this.entries.filter(e => e.id !== id);
            if (this.entries.length !== before) {
                this._persist();
                if (this._cloudReady()) {
                    fetch('/api/knowledge/' + encodeURIComponent(id), { method: 'DELETE' }).catch(() => {});
                }
            }
            return this.entries.length !== before;
        }
        clear() {
            this.entries = [];
            this._persist();
            if (this._cloudReady()) {
                fetch('/api/knowledge/clear', { method: 'POST' }).catch(() => {});
            }
        }
    }

    global.KnowledgeBase = KnowledgeBase;
})(typeof window !== 'undefined' ? window : globalThis);
