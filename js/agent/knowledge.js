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
        { id: 'kb_preset_39', question: '运营战略与门店管理：BCG 矩阵、预测准确率与人效怎么看？', module: 'calc', domain: '通用经营方法论', category: '公式拆解', tags: ['门店', '人效', 'BCG'], formulas: ['单店营收 = 客流量 × 进店转化率 × 连带率 × 客单价', '人均利润 = (营业收入 - 营业成本 - 费用) ÷ 平均在职人数'], keywords: ['bcg','门店','销售预测','mape','人效','人均产值','人均利润','九宫格','离职率'], source: 'preset', answer: '### 运营战略与组织人效方法论\n\n1. **运营与门店**：通过`客流量 × 进店转化率 × 连带率 × 客单价`拆解单店营收，结合预测误差 `MAPE` 评估排班与备货准确度；\n2. **人效核心公式**：`人均利润 = (营业收入 - 营业成本 - 费用) ÷ 平均在职人数`，配合`元均薪酬产出比`评估组织效率；\n3. **人才九宫格与流失归因**：结合绩效与潜力分层，关注核心骨干离职对团队产出与隐性替换成本的冲击。' },
        { id: 'kb_preset_40', question: '商业银行净息差（NIM）、生息资产收益率与不良贷款率（NPL）怎么拆解？', module: 'tree', domain: '金融与商业', category: '指标口径', tags: ['银行', '净息差', '风控'], formulas: ['净利息收入 = 生息资产平均余额 × 净息差(NIM)', '风险调整后收益(RAROC) = (净利息收入 + 中收 - 营业费用 - 预期损失) ÷ 经济资本'], keywords: ['银行','净息差','nim','不良贷款率','npl','拨备覆盖率','生息资产','raroc','存款成本'], source: 'preset', answer: '### 商业银行核心经营与风控拆解\n\n1. **盈利核心**：`净利息收入 = 生息资产规模 × (生息资产收益率 - 付息负债成本率)`；\n2. **资产质量**：关注`不良贷款率(NPL)`与`拨备覆盖率`，信用成本上升会直接吞噬拨备前利润；\n3. **建模建议**：可用公式搭建「净利息收入 + 手续费净收入 - 业务及管理费 - 信用减值损失 = 税前利润」，并对`不良生成率`做宏观/行业因子拟合。' },
        { id: 'kb_preset_41', question: '保险业务综合成本率（COR）与承保利润如何测算？', module: 'calc', domain: '金融与商业', category: '公式拆解', tags: ['保险', '赔付率', '承保利润'], formulas: ['综合成本率(COR) = 满期赔付率 + 综合费用率', '承保利润 = 已赚保费 × (1 - 综合成本率)'], keywords: ['保险','综合成本率','cor','赔付率','费用率','已赚保费','承保利润','退保率','续保率'], source: 'preset', answer: '### 保险业务核心测算模型\n\n1. **盈亏生命线**：`综合成本率(COR) = 满期赔付率 + 综合费用率`，低于 `100%` 代表实现承保盈利；\n2. **利润拆解**：`承保利润 = 已赚保费 × (1 - COR)`，总利润再叠加投资收益；\n3. **推演应用**：在智策中可锁定赔付率刚性区间，反推「手续费及佣金率」压降空间以实现 COR 达标。' },
        { id: 'kb_preset_42', question: 'SaaS 与订阅制业务的核心指标（ARR、NRR、LTV/CAC）怎么联动？', module: 'tree', domain: '金融与商业', category: '公式拆解', tags: ['SaaS', '订阅制', 'NRR'], formulas: ['期末ARR = 期初ARR + 新增ARR + 增购ARR - 流失ARR - 缩减ARR', 'NRR = (期初ARR + 增购 - 流失 - 缩减) ÷ 期初ARR'], keywords: ['saas','arr','mrr','nrr','净留存率','ltv','cac','订阅','增购','流失'], source: 'preset', answer: '### SaaS 订阅制增长飞轮模型\n\n1. **净留存率（NRR）**：衡量老客户盘子的内生增长能力，优秀企业级 SaaS 通常 `NRR > 110%`；\n2. **单位经济效益**：`LTV = (客单价ARPA × 毛利率) ÷ 客户流失率`，需满足 `LTV / CAC ≥ 3` 且回本周期 < 12 个月；\n3. **智能建树提示**：用公式连接 ARR 四大变动项，将`增购率`与`流失率`设为拟合节点关联产品活跃度。' },
        { id: 'kb_preset_43', question: '零售与电商全渠道模型（GMV、坪效、动销率、退货率）怎么搭建？', module: 'tree', domain: '金融与商业', category: '公式拆解', tags: ['零售', '电商', 'GMV'], formulas: ['GMV = 流量(UV) × 转化率 × 客单价', '净毛利 = GMV × (1 - 退货率) × 毛利率 - 履约与营销费用'], keywords: ['零售','电商','gmv','坪效','动销率','连带率','退货率','客单价','转化率'], source: 'preset', answer: '### 零售与电商全渠道拆解\n\n1. **线上漏斗**：`净销售额 = 访客数 × 支付转化率 × 客单价 × (1 - 退货率)`；\n2. **线下门店**：`坪效 = 门店销售额 ÷ 营业面积`，核心抓手为`进店率 × 成交率 × 连带率`；\n3. **常见误区**：高促销拉高 GMV 但同步抬升退货率与广告费率，建议以**净贡献毛利**作为北极星指标。' },
        { id: 'kb_preset_44', question: '现金流与营运资金安全（FCF、速动比率、利息保障倍数）怎么看？', module: 'calc', domain: '金融与商业', category: '风控合规', tags: ['现金流', 'FCF', '偿债能力'], formulas: ['自由现金流(FCF) = 经营活动现金流净额 - 资本性支出(CapEx)', '利息保障倍数 = 息税前利润(EBIT) ÷ 利息费用'], keywords: ['现金流','fcf','自由现金流','速动比率','流动比率','利息保障倍数','营运资金','偿债'], source: 'preset', answer: '### 企业现金流与偿债安全评估\n\n1. **造血能力**：`自由现金流(FCF) = 经营性现金流净额 - 资本开支`，持续为正代表企业具备内生扩张与分红底气；\n2. **短期偿债**：`速动比率 = (流动资产 - 存货) ÷ 流动负债`，通常以 `≥ 1` 为安全线；\n3. **预警应用**：在周期对比中同步监控利润增长与经营性现金流，防范“账面盈利但现金失血”。' },
        { id: 'kb_preset_45', question: '医院运营效率与 DRG 病组盈亏平衡（床位周转、药占比、住院日）怎么算？', module: 'tree', domain: '医疗与健康', category: '指标口径', tags: ['医院', 'DRG', '床位周转'], formulas: ['床位周转次数 = 出院人数 ÷ 平均开放床位数', 'DRG单病组结余 = DRG医保支付标准 - 实际次均住院费用'], keywords: ['医院','drg','dip','床位周转率','平均住院日','药占比','耗占比','次均费用','医保'], source: 'preset', answer: '### 医院运营与 DRG/DIP 控费模型\n\n1. **资源周转**：缩短`平均住院日`可直接提升`床位周转率`，在床位固定下放大有效服务人次；\n2. **成本结构**：重点监控`药占比`、`耗占比`与`检查检验占比`，`DRG结余 = 支付标准 - (药品 + 耗材 + 检查 + 医疗服务成本)`；\n3. **混合建模**：医保支付标准与成本项用公式闭环，住院日缩短对成本的非线性节约可用 GBDT/多项式拟合。' },
        { id: 'kb_preset_46', question: '门诊与互联网医疗服务漏斗（复诊率、候诊时长、医生人效）怎么分析？', module: 'calc', domain: '医疗与健康', category: '拟合选型', tags: ['门诊', '复诊率', '候诊时长'], formulas: ['门诊收入 = 接诊人次 × 门诊次均费用', '医生日均接诊量 = 有效接诊工时 ÷ 单次平均问诊时长'], keywords: ['门诊','复诊率','候诊时长','接诊量','互联网医疗','挂号','随访','患者满意度'], source: 'preset', answer: '### 门诊与互联网医疗服务效率模型\n\n1. **服务漏斗**：`有效营收 = 挂号人次 × 到诊率 × (首诊 + 复诊) × 次均费用`；\n2. **体验与留存非线性拟合**：`候诊时长`超过阈值（如 30 分钟）会导致`患者满意度`与`复诊率`陡峭下滑，适合用 **GBDT 或分段多项式**捕捉拐点；\n3. **反推应用**：可设定「复诊率提升 5%」目标，反推候诊时长压缩与随访触达频次的最佳组合。' },
        { id: 'kb_preset_47', question: '健康体检与康养机构经营模型（到检率、加项率、设备利用率）怎么拆解？', module: 'tree', domain: '医疗与健康', category: '公式拆解', tags: ['体检', '康养', '加项率'], formulas: ['体检营收 = 预约人数 × 到检率 × (基础套餐价 + 客均加项金额)'], keywords: ['体检','康养','到检率','加项率','设备利用率','会员续费','检后管理'], source: 'preset', answer: '### 体检与康养机构经营拆解\n\n1. **量价公式**：`体检总收入 = 预约人次 × 到检率 × (套餐单价 + 加项均价)`；\n2. **产能瓶颈**：大型影像设备（CT/MRI）的`有效开机率`与`人均检查耗时`决定了高峰期接待上限；\n3. **增长杠杆**：通过检后阳性追踪与慢病管理提升`加项率`和`年度复购率`，通常比盲目扩门店边际利润更高。' },
        { id: 'kb_preset_48', question: '职业教育与在线课程运营（试听转化率、完课率、续费率、满班率）怎么看？', module: 'tree', domain: '教育与文创', category: '指标口径', tags: ['教育', '完课率', '续费率'], formulas: ['课程净营收 = 线索量 × 试听转化率 × 客单价 × (1 - 退费率) + 在读学员 × 续费率 × 续费单价'], keywords: ['教育','课程','试听','转化率','完课率','续费率','退费率','满班率','助教'], source: 'preset', answer: '### 教育与在线课程全链路模型\n\n1. **核心漏斗**：前端看`线索 → 试听 → 付费转化率`，后端看`完课率 → 续费率 → 退费率`；\n2. **关键驱动关系**：`完课率`与`助教答疑响应时长`往往是`续费率`与`转介绍率`的最强先导指标（建议做拟合节点）；\n3. **盈利关键**：小班课/线下班需重点监控`满班率`，满班率过低会导致师资固定成本摊销急剧上升。' },
        { id: 'kb_preset_49', question: '文化创意与数字内容变现（内容 ROI、付费渗透率、ARPPU）如何评估？', module: 'calc', domain: '教育与文创', category: '公式拆解', tags: ['文创', '内容ROI', 'ARPPU'], formulas: ['内容净收益 = 曝光量 × 点击率 × 付费渗透率 × ARPPU - 制作与宣发成本', '内容ROI = 累计版权及衍生收入 ÷ 制作宣发总投入'], keywords: ['文创','内容','roi','付费渗透率','arppu','ip','版权','长尾','宣发'], source: 'preset', answer: '### 文创与数字内容变现模型\n\n1. **变现公式**：`直接营收 = 活跃用户(MAU) × 付费率 × ARPPU`，叠加 IP 授权与衍生品长尾收益；\n2. **成本风险**：制作成本多为前期沉没固定成本，需通过 CVP 本量利测算`盈亏平衡付费用户数`；\n3. **拟合提示**：宣发投放对流量的拉动存在明显边际递减，推荐使用对数（log）或幂律（power）拟合。' },
        { id: 'kb_preset_50', question: '文旅景区与演艺场馆收益管理（入园人次、二次消费、承载饱和度）怎么分析？', module: 'tree', domain: '教育与文创', category: '拟合选型', tags: ['文旅', '二次消费', '饱和度'], formulas: ['景区总营收 = 入园人次 × (门票均价 + 客均二次消费)', '二次消费占比 = (餐饮 + 住宿 + 文创 + 演艺) ÷ 总营收'], keywords: ['文旅','景区','演艺','入园人次','二次消费','承载量','饱和度','客单价','淡旺季'], source: 'preset', answer: '### 文旅景区与场馆收益管理\n\n1. **收入结构转型**：成熟景区应重点提升`二次消费占比`（文创、沉浸式演艺、餐饮住宿），摆脱单一门票依赖；\n2. **拥堵非线性拐点**：`客流饱和度`超过 85% 时，游客体验下降反而会压低`二次消费转化率`，适合用二次多项式或 GBDT 拟合；\n3. **高频时效**：文旅数据建议按**日度/节假日粒度**导入，便于捕捉周末与天气波动规律。' },
        { id: 'kb_preset_51', question: '航运航线单箱效益与航速-油耗非线性拟合怎么建模？', module: 'tree', domain: '航运与双碳', category: '混合建模', tags: ['航运', '单箱效益', '油耗拟合'], formulas: ['航线毛利 = 重箱量 × 单箱运价 - (燃油成本 + 港口使费 + 集装箱及驳船费 + 固定船期成本)', '主机日油耗 ≈ k × 航速³'], keywords: ['航运','航线','单箱','运价','重箱','空箱','航速','油耗','三次方','满载率'], source: 'preset', answer: '### 航运航线效益与航速-油耗建模\n\n1. **财务主干（纯公式）**：`航线收益 = 重箱量 × 加权单箱运价 + 滞期/附加费 - 燃油费 - 港使费 - 变动箱管费 - 固定租金`；\n2. **物理非线性（拟合节点）**：船舶主机油耗近似与**航速的三次方**成正比，建议将`燃油单耗`设为多项式或幂律拟合节点，自变量选`平均航速`与`载重吨/满载率`；\n3. **决策应用**：通过目标反推测算“降速省油 vs 准班率/运力周转”的最优经济航速。' },
        { id: 'kb_preset_52', question: '航运双碳与 CII 碳强度评级、EEOI 及降速减碳经济性怎么测算？', module: 'calc', domain: '航运与双碳', category: '指标口径', tags: ['双碳', 'CII', 'EEOI', '碳税'], formulas: ['碳排放量 = Σ(各燃料消耗吨数 × 对应碳排放因子)', 'EEOI = 总CO₂排放量 ÷ (载货量 × 航行海里)'], keywords: ['双碳','cii','eeoi','碳强度','碳排放','岸电','生物燃料','eu ets','碳税','减碳'], source: 'preset', answer: '### 航运双碳（CII / EEOI）与减碳经济性\n\n1. **核心排放公式**：`总碳排 = 重油消耗 × 3.114 + 轻油消耗 × 3.206`（按 IMO 标准排放因子）；\n2. **强度指标**：`CII = 年总CO₂排放 ÷ (船舶DWT × 年航行海里)`，决定船舶 A-E 评级；`EEOI` 则反映实际载货运输碳效率；\n3. **绿色经济平衡**：在指标树中可将`碳配额成本（如 EU ETS）`纳入总成本，联动评估「主机降速」「靠泊接岸电」「掺烧生物燃料」的综合净收益。' },
        { id: 'kb_preset_53', question: '港口码头与多式联运效率（泊位周转、桥吊效率、集疏运准点率）怎么拆解？', module: 'tree', domain: '航运与双碳', category: '指标口径', tags: ['港口', '桥吊效率', '多式联运'], formulas: ['单船在泊时间 = 装卸总箱量 ÷ (投入桥吊数 × 桥吊台时效率) + 辅助作业时间'], keywords: ['港口','码头','泊位','桥吊','台时效率','多式联运','堆存期','集疏运','周转'], source: 'preset', answer: '### 港口与多式联运效率模型\n\n1. **装卸效率**：`桥吊台时效率（Moves/Hour）`与`泊位利用率`直接决定船舶在泊等待成本与码头吞吐上限；\n2. **场站周转**：`重箱平均堆存期`过长会占用堆场容量并降低翻箱效率；\n3. **优化路径**：将`在泊总成本`与`装卸效率/准点率`联动，识别是设备故障、拖车调度还是海关放行导致的瓶颈。' },
        { id: 'kb_preset_54', question: '离散与流程制造单件成本拆解（材料定额、人工工时、良率损耗）怎么建树？', module: 'tree', domain: '生产与供应链', category: '公式拆解', tags: ['制造', '单件成本', '良率'], formulas: ['单件总成本 = (单件材料定额成本 + 直接人工 + 变动制造费用) ÷ 综合良率 + 固定制造费用分摊'], keywords: ['单件成本','材料定额','工时','制造费用','良率','废品率','离散制造','流程制造','bom'], source: 'preset', answer: '### 制造业单件完全成本与良率杠杆\n\n1. **良率放大效应**：`合格品单件成本 = 投入总成本 ÷ (投产量 × 综合良率)`，良率每损失 1%，材料与工时成本会被同步放大；\n2. **标准成本差异**：可拆解为`材料价格差异`、`材料用量差异`、`人工效率差异`与`产能利用率差异`；\n3. **反推实战**：在 Goal-Seek 中对比“压降原料采购价 3%”与“提升良率 1.5%”对单件毛利的真实贡献。' },
        { id: 'kb_preset_55', question: '双碳工厂与能源管理（单位产值能耗、峰谷电价排产、绿电占比）怎么优化？', module: 'calc', domain: '生产与供应链', category: '指标口径', tags: ['能耗', '峰谷电价', '绿电'], formulas: ['综合能源成本 = 峰时用电量×峰价 + 平时用电量×平价 + 谷时用电量×谷价 + 燃气/蒸汽费用', '单位产值能耗 = 综合能耗(tce) ÷ 工业总产值'], keywords: ['能耗','峰谷电价','排产','绿电','光伏','余热回收','双碳工厂','tce','度电成本'], source: 'preset', answer: '### 工厂能源成本与双碳优化模型\n\n1. **分时电价杠杆**：高耗能工序向`谷电/平电时段`迁移，可在不减少产量的前提下直接压降 15%~30% 电费；\n2. **绿电与碳排**：提高厂区屋顶光伏自发自用率与绿电采购比例，既降度电成本又降低产品碳足迹；\n3. **数据粒度**：能源优化建议导入**小时级或班次级**数据以精准捕捉峰谷切换效果。' },
        { id: 'kb_preset_56', question: '物流履约与冷链运输（满载率、空驶率、单票成本、温控损耗）怎么分析？', module: 'tree', domain: '生产与供应链', category: '公式拆解', tags: ['物流', '冷链', '满载率'], formulas: ['单票履约成本 = (干线运费 + 支线配送费 + 仓内操作费) ÷ 妥投单量 + 货损赔付均摊'], keywords: ['物流','冷链','满载率','空驶率','单票成本','温控','损耗率','准时达','妥投'], source: 'preset', answer: '### 物流履约与冷链成本模型\n\n1. **干线效率**：`单公里分摊成本 = 单车发车成本 ÷ (核载吨位 × 满载率)`，同时紧盯`返程空驶率`；\n2. **冷链质控**：`温控达标率`直接决定生鲜/医药货损率，可用拟合节点量化温差波动对损耗率的非线性冲击；\n3. **平衡点**：高时效履约会抬升班次密度并拉低满载率，可用多情景对比寻找“准时率 vs 单票成本”帕累托最优。' },
        { id: 'kb_preset_57', question: '什么时候该用机器学习拟合（GBDT / 岭回归 / 多项式）？如何避免黑盒误用？', module: 'tree', domain: '通用经营方法论', category: '拟合选型', tags: ['GBDT', '岭回归', '拟合选型'], formulas: ['优先顺序：严格会计恒等式 > 单调可解释参数拟合(OLS/岭回归/幂律) > 非线性分段拟合(GBDT)'], keywords: ['机器学习','gbdt','岭回归','多项式','黑盒','拟合选型','过拟合','样本量'], source: 'preset', answer: '### 算法选型与防黑盒误用原则\n\n1. **能用公式绝不用拟合**：收入=单价×销量这类确定性关系必须用公式节点，保证 0 误差闭环；\n2. **样本量 < 15 期**：优先用简单线性、岭回归或带 AICc 惩罚的候选模型，切忌强行上高次多项式或复杂树模型；\n3. **存在明显阈值/拐点**（如候诊超时流失、饱和度拥堵、航速三次方功耗）且样本较充足时，启用 **GBDT** 或二次多项式，并用 80/20 测试集 RMSE 把关。' },
        { id: 'kb_preset_58', question: '多重共线性（VIF > 10）会带来什么问题？系统如何处理？', module: 'data', domain: '通用经营方法论', category: '指标口径', tags: ['VIF', '共线性', '特征选择'], formulas: ['VIF_j = 1 ÷ (1 - R_j²)'], keywords: ['共线性','vif','膨胀因子','相关性','特征选择','岭回归','符号反转'], source: 'preset', answer: '### 多重共线性（VIF）诊断与处理\n\n1. **危害**：当两个自变量高度相关（如同时放入“总箱量”和“重箱量”，|r| ≥ 0.95 或 VIF > 10）时，普通 OLS 回归系数会剧烈抖动甚至出现**正负号反转**，导致归因与调参失真；\n2. **平台处理**：数据体检与 `computeFeatureVIF` 会自动标出共线对与高 VIF 特征，建议**删去冗余衍生列**，或选用带 L2 正则化的**岭回归（Ridge）**稳定系数。' },
        { id: 'kb_preset_59', question: '目标反推（Goal-Seek）与多智能体协同决策（4 Agent Pipeline）各自适用什么场景？', module: 'workflow', domain: '平台指南', category: '归因与反推', tags: ['Goal-Seek', '多智能体', '协同决策'], formulas: ['多智能体接力：数据体检Agent → 跨领域建树与数学验真Agent → 组合反推Agent → 反思审计Agent'], keywords: ['目标反推','goal-seek','多智能体','pipeline','4个agent','反思审计','适用场景'], source: 'preset', answer: '### 目标反推 vs 多智能体协同决策\n\n1. **目标反推（Goal-Seek）**：适用于**指标树已建好、目标明确**（如“净利润提升 8%”），需要快速算出单个或一组参数的可行调整幅度与边界约束；\n2. **多智能体协同决策**：适用于**刚导入新表或需要全链路无人驾驶**：4 个专业 Agent 自动接力完成「数据体检 → 跨领域语义建树与公式数学验真 → 组合达标反推 → 反思审计与可信度评级」，一步输出可落地的决策方案。' },
        { id: 'kb_preset_60', question: '高频时效性数据（日度/小时级）与低频月度数据在建模和归因上有什么区别？', module: 'data', domain: '通用经营方法论', category: '指标口径', tags: ['高频数据', '时效性', '日度', '小时级'], formulas: ['周期对比建议：同星期/同时段可比窗口对比，剔除日历脉冲噪声'], keywords: ['高频','时效性','日度','小时级','月度','季节性','周期波动','噪声'], source: 'preset', answer: '### 高频时效性数据建模与归因要点\n\n1. **离散系数（CV）往往更大**：日度/小时级数据受工作日、周末、节假日或班次切换影响大，反推时建议适当收窄上下界或结合移动窗口观察；\n2. **对比基准选择**：做周期变动对比时，优先选择**同比上周同日**或**同类型工作日**，避免把周末效应误判为经营恶化；\n3. **口径注意**：高频数据做跨日累加选 `汇总（sum）`，看单日效率/单价/良率选 `均值（mean）`。' }
    ];

    function inferPresetMeta(p) {
        if (p.domain && p.category) return { domain: p.domain, category: p.category, tags: p.tags || [], formulas: p.formulas || [] };
        const id = p.id || '';
        const q = String(p.question || '');
        let domain = p.domain || '平台指南';
        let category = p.category || '操作指引';
        if (id === 'kb_preset_28' || id === 'kb_preset_33' || /杜邦|roe|ccc|cvp|pvm|银行|保险|现金流/i.test(q)) {
            domain = '金融与商业';
            category = '公式拆解';
        } else if (id === 'kb_preset_34' || id === 'kb_preset_35') {
            domain = '通用经营方法论';
            category = '公式拆解';
        } else if (id === 'kb_preset_36' || id === 'kb_preset_37' || id === 'kb_preset_38') {
            domain = '生产与供应链';
            category = '公式拆解';
        } else if (p.module === 'data') {
            category = '指标口径';
        } else if (p.module === 'tree') {
            category = '建模规范';
        } else if (p.module === 'calc' || p.module === 'report') {
            category = '归因与反推';
        } else if (p.module === 'general') {
            category = /安全|脱敏/.test(q) ? '风控合规' : '操作指引';
        }
        return { domain, category, tags: p.tags || [], formulas: p.formulas || [] };
    }

    class KnowledgeBase {
        constructor() {
            this.entries = this._load();
            const existingMap = new Map(this.entries.map(e => [e.id, e]));
            const t = now();
            let changed = false;
            DEFAULT_PRESETS.forEach(p => {
                const meta = inferPresetMeta(p);
                const kw = extractSummaryKeywords(p.question, [p.answer, ...(meta.tags || []), ...(meta.formulas || [])].join(' '));
                const existing = existingMap.get(p.id);
                if (!existing) {
                    this.entries.push({ ...p, ...meta, keywords: kw, createdAt: t, updatedAt: t });
                    changed = true;
                } else if (!existing.domain || !existing.category) {
                    existing.domain = existing.domain || meta.domain;
                    existing.category = existing.category || meta.category;
                    existing.tags = (existing.tags && existing.tags.length) ? existing.tags : meta.tags;
                    existing.formulas = (existing.formulas && existing.formulas.length) ? existing.formulas : meta.formulas;
                    existing.keywords = Array.from(new Set([...(existing.keywords || []), ...kw]));
                    changed = true;
                }
            });
            if (changed) this._persist();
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
                domain: item.domain || '通用经营方法论',
                category: item.category || '沉淀问答',
                tags: Array.isArray(item.tags) ? item.tags : [],
                formulas: Array.isArray(item.formulas) ? item.formulas : [],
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
        getDomainStats() {
            const byDomain = {};
            const byCategory = {};
            for (const e of this.entries) {
                const d = e.domain || '未分类';
                const c = e.category || '其他';
                byDomain[d] = (byDomain[d] || 0) + 1;
                byCategory[c] = (byCategory[c] || 0) + 1;
            }
            return { total: this.entries.length, byDomain, byCategory };
        }
        query(question, opts = {}) {
            const minScore = opts.minScore !== undefined ? opts.minScore : 0.4;
            const module = opts.module;
            const domain = opts.domain;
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
                const domainBoost = (domain && e.domain === domain) ? 1.12 : 1;
                const boost = domainBoost * (1 + Math.min(0.25, (e.hitCount || 0) * 0.03 + (e.helpfulCount || 0) * 0.08) - Math.min(0.3, (e.unhelpfulCount || 0) * 0.15));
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
