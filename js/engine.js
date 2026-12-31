/**
 * 智策 Copilot · 统一北极星因果推演与回归拟合引擎 (UnifiedCausalEngine)
 * 
 * 核心能力（零硬编码案例，完全由用户导入的数据驱动）：
 * 1. CSV / JSON 表格解析与数值列自动识别
 * 2. 多元最小二乘回归 (OLS) 自动拟合未知指标关联，计算 R² 与误差
 * 3. 支持中文/英文指标名的安全公式求值器 (+ - * / 括号)
 * 4. 混合北极星指标树求值（确定性公式节点 + 数据拟合节点联合拓扑计算）
 * 5. 因素边际贡献拆解（用于瀑布图归因）与目标倒推 (Goal-Seek)
 */

(function (global) {
    'use strict';

    class UnifiedCausalEngine {
        constructor() {
            this.rawData = [];       // [{ 时间: '2026-01', colA: 100, ... }, ...]
            this.allHeaders = [];    // 原始所有列名
            this.timeCol = '';       // 必备时间/周期列（日/周/月/季/年）
            this.timeGrain = 'month';// 时间粒度：day | week | month | quarter | year
            this.columns = [];       // [{ name, min, max, mean, median, std, latest, step, missingCount, count }]
            this.northStarCol = '';  // 选定的北极星指标列名
            this.nodes = {};         // { [colName]: { type: 'leaf' | 'formula' | 'fitted', formula?: string, fit?: object } }
            this.metricMeta = {};    // 数据集级指标口径 { [colName]: { polarity, aggType, note } }
            this.lastEvalWarnings = [];
        }

        /**
         * 解析 CSV / Excel 复制粘贴文本（自动识别逗号或 Tab 分隔符，处理 UTF-8 BOM）
         */
        parseCSV(text) {
            const cleanText = text.replace(/^\uFEFF/, '').trim();
            const lines = cleanText.split(/\r?\n/).filter(l => l.trim().length > 0);
            if (lines.length < 2) {
                throw new Error('表格至少需要包含 1 行表头和 1 行数据');
            }

            // 自动判断分隔符：若首行含 Tab 且不含逗号（或 Tab 更多），按 Excel 复制的 Tab 分隔处理
            const firstLine = lines[0];
            const tabCount = (firstLine.match(/\t/g) || []).length;
            const commaCount = (firstLine.match(/,/g) || []).length;
            const delimiter = tabCount > commaCount ? '\t' : ',';

            const splitRow = (line) => {
                if (delimiter === '\t') {
                    return line.split('\t').map(s => s.trim());
                }
                const result = [];
                let cur = '';
                let inQuotes = false;
                for (let i = 0; i < line.length; i++) {
                    const ch = line[i];
                    if (ch === '"') {
                        inQuotes = !inQuotes;
                    } else if (ch === ',' && !inQuotes) {
                        result.push(cur.trim());
                        cur = '';
                    } else {
                        cur += ch;
                    }
                }
                result.push(cur.trim());
                return result;
            };

            const headers = splitRow(lines[0]).map(h => h.replace(/^"|"$/g, '').trim());
            const rows = [];
            for (let i = 1; i < lines.length; i++) {
                const vals = splitRow(lines[i]);
                if (vals.length !== headers.length) continue;
                const rowObj = {};
                headers.forEach((h, idx) => {
                    const raw = vals[idx].replace(/^"|"$/g, '').trim();
                    const num = Number(raw);
                    rowObj[h] = (raw !== '' && !isNaN(num)) ? num : raw;
                });
                rows.push(rowObj);
            }

            if (rows.length === 0) {
                throw new Error('未能解析出有效数据行，请检查 CSV 格式');
            }
            return { headers, rows };
        }

        /**
         * 解析 JSON 文本（支持对象数组 [{...}, {...}] 或 { data: [...] }）
         */
        parseJSON(text) {
            const parsed = JSON.parse(text);
            const rows = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.data) ? parsed.data : null);
            if (!rows || rows.length === 0) {
                throw new Error('JSON 必须是包含多条记录的数组，例如 [{"时间":"1月","利润":120,...}]');
            }
            const headers = Object.keys(rows[0]);
            const normalizedRows = rows.map(r => {
                const obj = {};
                headers.forEach(h => {
                    const v = r[h];
                    const num = Number(v);
                    obj[h] = (v !== '' && v !== null && typeof v !== 'boolean' && !isNaN(num)) ? num : v;
                });
                return obj;
            });
            return { headers, rows: normalizedRows };
        }

        /**
         * 解析 Excel (.xlsx / .xls) 二进制数据（依赖本地 lib/xlsx.full.min.js）
         */
        parseExcel(arrayBuffer, targetSheetName = null) {
            if (typeof XLSX === 'undefined') {
                throw new Error('Excel 解析库未加载，请确认 lib/xlsx.full.min.js 存在');
            }
            // cellDates: true 在 read 阶段生效，把 Excel 日期单元格解析为 Date 对象（避免序列号泄漏）
            const workbook = XLSX.read(arrayBuffer, { type: 'array', cellDates: true });
            const sheetNames = workbook.SheetNames || [];
            if (sheetNames.length === 0) {
                throw new Error('Excel 文件中没有找到工作表');
            }

            const activeSheet = (targetSheetName && sheetNames.includes(targetSheetName))
                ? targetSheetName
                : sheetNames[0];
            const worksheet = workbook.Sheets[activeSheet];
            // cellDates: true 让 Excel 日期单元格解析为 Date 对象（避免序列号泄漏）
            const rawRows = XLSX.utils.sheet_to_json(worksheet, { defval: '', cellDates: true });

            if (!rawRows || rawRows.length === 0) {
                throw new Error(`工作表 "${activeSheet}" 为空，请检查数据`);
            }

            const headers = Object.keys(rawRows[0]).map(h => String(h).trim());
            const rows = rawRows.map(r => {
                const obj = {};
                headers.forEach(h => {
                    const v = r[h];
                    if (v instanceof Date) {
                        obj[h] = this._formatExcelDate(v);
                    } else if (typeof v === 'number') {
                        obj[h] = v;
                    } else {
                        const str = String(v).trim().replace(/,/g, '');
                        const num = Number(str);
                        obj[h] = (str !== '' && !isNaN(num)) ? num : String(v).trim();
                    }
                });
                return obj;
            });

            return { sheetNames, activeSheet, headers, rows };
        }

        /**
         * 将 Excel 日期对象格式化为 YYYY-MM-DD（按本地日期还原，避免 UTC 偏移导致日期减一天）。
         */
        _formatExcelDate(d) {
            const y = d.getFullYear();
            const m = String(d.getMonth() + 1).padStart(2, '0');
            const day = String(d.getDate()).padStart(2, '0');
            return `${y}-${m}-${day}`;
        }

        /**
         * 将 Excel 日期序列号转为 YYYY-MM-DD 字符串（1900 日期系统）。
         */
        _serialToDateString(serial) {
            const day = Math.round(serial);
            const ms = (day - 25569) * 86400 * 1000;
            const d = new Date(ms);
            const y = d.getUTCFullYear();
            const m = String(d.getUTCMonth() + 1).padStart(2, '0');
            const dd = String(d.getUTCDate()).padStart(2, '0');
            return `${y}-${m}-${dd}`;
        }

        /**
         * 若时间列的值是数字序列号（Excel 导出 CSV / 粘贴常见），转成可读日期。
         */
        _normalizeTimeColumn() {
            if (!this.timeCol) return;
            const values = this.rawData.map(r => r[this.timeCol]);
            if (values.length === 0) return;
            const allNumeric = values.every(v => typeof v === 'number' && !isNaN(v));
            if (!allNumeric) return;
            // Excel 序列号范围（约 1927 ~ 2119 年）
            const allInRange = values.every(v => v >= 10000 && v < 80000);
            if (!allInRange) return;
            this.rawData.forEach(r => {
                r[this.timeCol] = this._serialToDateString(r[this.timeCol]);
            });
        }

        /**
         * 按识别出的时间粒度统一时间列显示格式。
         * 月 → YYYY-MM；年 → YYYY；日 → YYYY-MM-DD；周/季保持原样。
         */
        _normalizeTimeGrainFormat() {
            if (!this.timeCol || this.rawData.length === 0) return;
            const grain = this.timeGrain;
            if (grain !== 'month' && grain !== 'year' && grain !== 'day') return;
            this.rawData.forEach(r => {
                const s = String(r[this.timeCol] ?? '').trim();
                if (!s) return;
                if (grain === 'month') {
                    const m = s.match(/^(\d{4})[-/.](\d{1,2})(?:[-/.]\d{1,2})?/);
                    if (m) r[this.timeCol] = `${m[1]}-${String(Number(m[2])).padStart(2, '0')}`;
                } else if (grain === 'year') {
                    const m = s.match(/^(\d{4})/);
                    if (m) r[this.timeCol] = m[1];
                } else if (grain === 'day') {
                    const m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
                    if (m) r[this.timeCol] = `${m[1]}-${String(Number(m[2])).padStart(2, '0')}-${String(Number(m[3])).padStart(2, '0')}`;
                }
            });
        }

        /**
         * 自动识别时间粒度（day / week / month / quarter / year）
         */
        detectTimeGrain(timeCol, rows) {
            const name = String(timeCol || '').toLowerCase();
            const samples = (rows || []).map(r => String(r[timeCol] ?? '').trim()).filter(Boolean).slice(0, 10);

            // 1. 列名明确指定时间粒度时优先（如“年月”“月份”“日期”“周次”等）
            if (/季|quarter/i.test(name)) return 'quarter';
            if (/月|month/i.test(name)) return 'month';
            if ((/周|week/i.test(name)) && !/周期|周转/.test(name)) return 'week';
            if (/日|天|date|day/i.test(name)) return 'day';
            if (/年|year/i.test(name)) return 'year';

            // 2. 按时间列的值格式识别
            if (samples.some(s => /^\d{4}[-/年]?\s*(q[1-4]|第?[1-4]季)/i.test(s))) return 'quarter';
            if (samples.some(s => /^\d{4}[-/]?(w\d{1,2}|第?\d{1,2}周)/i.test(s))) return 'week';
            if (samples.some(s => /^\d{4}[-/.]\d{1,2}$/.test(s))) return 'month';
            if (samples.some(s => /^\d{4}$/.test(s))) return 'year';
            if (samples.some(s => /^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(s))) return 'day';

            return 'month';
        }

        /**
         * 载入数据集并提取所有可用数值指标列（必备时间维度列）
         */
        loadDataset(headers, rows, explicitTimeCol = undefined, explicitTimeGrain = undefined) {
            this.allHeaders = headers;
            this.rawData = rows;
            this.columns = [];
            this.nodes = {};

            if (explicitTimeCol !== undefined && explicitTimeCol !== '' && headers.includes(explicitTimeCol)) {
                this.timeCol = explicitTimeCol;
            } else {
                const autoTime = headers.find(h => /^(时间|日期|周期|周|月份|月|季度|季|年份|年|date|time|week|month|quarter|year|period)$/i.test(h.trim()))
                    || headers.find(h => /时间|日期|周期|周|月|季|年|date|time|period/i.test(h))
                    || headers.find(h => rows.some(r => typeof r[h] === 'string' && String(r[h]).trim() !== ''))
                    || headers[0] || '';
                this.timeCol = autoTime;
            }

            if (!this.timeCol) {
                throw new Error('数据集中缺少时间维度列（支持日期、周、月、季、年）');
            }

            // 时间列若是数字序列号（Excel 导出 CSV / 粘贴时常见），转成可读日期
            this._normalizeTimeColumn();
            // 若时间列按降序排列（如最新日期在第一行），自动按时间升序排列以便趋势展示与最新期取数
            if (this.rawData.length >= 2) {
                const firstT = String(this.rawData[0][this.timeCol] ?? '').trim();
                const lastT = String(this.rawData[this.rawData.length - 1][this.timeCol] ?? '').trim();
                if (firstT && lastT && firstT > lastT) {
                    this.rawData = [...this.rawData].sort((a, b) => {
                        const sa = String(a[this.timeCol] ?? '');
                        const sb = String(b[this.timeCol] ?? '');
                        return sa.localeCompare(sb);
                    });
                    rows = this.rawData;
                }
            }
            this.timeGrain = explicitTimeGrain || this.detectTimeGrain(this.timeCol, this.rawData);
            // 按识别出的粒度统一时间列显示格式（月→YYYY-MM、年→YYYY、日→YYYY-MM-DD）
            this._normalizeTimeGrainFormat();

            headers.forEach(col => {
                if (this.timeCol && col === this.timeCol) return; // 时间列不放入指标体系
                const nums = rows.map(r => r[col]).filter(v => typeof v === 'number' && !isNaN(v));
                // 至少一半以上为有效数值才作为可计算指标
                if (nums.length >= Math.max(1, Math.floor(rows.length * 0.5))) {
                    // 数值指标列：空值用 0 补充（业务场景空值通常表示本期未发生该业务）
                    rows.forEach(r => {
                        if (typeof r[col] !== 'number' || isNaN(r[col])) r[col] = 0;
                    });
                    const filledNums = rows.map(r => r[col]);
                    const sorted = [...filledNums].sort((a, b) => a - b);
                    const min = sorted[0];
                    const max = sorted[sorted.length - 1];
                    const sum = filledNums.reduce((a, b) => a + b, 0);
                    const mean = filledNums.reduce((a, b) => a + b, 0) / filledNums.length;
                    const mid = Math.floor(sorted.length / 2);
                    const median = sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
                    const variance = filledNums.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / Math.max(1, filledNums.length - 1);
                    const std = Math.sqrt(variance);
                    const latest = filledNums[filledNums.length - 1];
                    const span = Math.max(Math.abs(max - min), Math.abs(mean) * 0.4, 1e-6);
                    const rawStep = span / 50;
                    const step = rawStep >= 10
                        ? Math.round(rawStep)
                        : (rawStep >= 1 ? Number(rawStep.toFixed(1)) : Number(rawStep.toPrecision(2)) || 1e-4);

                    this.columns.push({
                        name: col,
                        min: min - span * 0.3,
                        max: max + span * 0.3,
                        dataMin: min,
                        dataMax: max,
                        sum,
                        mean,
                        median,
                        std,
                        latest,
                        count: filledNums.length,
                        missingCount: 0,
                        step
                    });

                    this.nodes[col] = { type: 'leaf' };
                }
            });

            if (this.columns.length < 2) {
                throw new Error('除时间维度外，有效数值指标少于 2 列，无法搭建指标关系');
            }

            this.northStarCol = this.columns[0].name;
            return this.columns;
        }

        /**
         * 获取数据集基本概况与各指标分布统计
         */
        getDatasetProfile() {
            const times = this.rawData.map(r => r[this.timeCol]).filter(v => v !== undefined && v !== null && String(v).trim() !== '');
            const missingTotal = this.columns.reduce((s, c) => s + (c.missingCount || 0), 0);
            return {
                rowCount: this.rawData.length,
                colCount: this.allHeaders.length,
                metricCount: this.columns.length,
                timeCol: this.timeCol,
                timeGrain: this.timeGrain,
                startPeriod: times.length > 0 ? String(times[0]) : '-',
                endPeriod: times.length > 0 ? String(times[times.length - 1]) : '-',
                missingTotal,
                metrics: this.columns.map(c => ({
                    name: c.name,
                    count: c.count || this.rawData.length,
                    missingCount: c.missingCount || 0,
                    min: c.dataMin,
                    max: c.dataMax,
                    mean: c.mean,
                    median: c.median !== undefined ? c.median : c.mean,
                    std: c.std !== undefined ? c.std : 0,
                    latest: c.latest
                }))
            };
        }

        /**
         * 计算指定数值列的分布直方图分箱
         */
        getColumnDistribution(colName, binCount = 8) {
            const vals = this.rawData.map(r => r[colName]).filter(v => typeof v === 'number' && !isNaN(v));
            if (vals.length === 0) return { colName, bins: [] };
            const min = Math.min(...vals);
            const max = Math.max(...vals);
            if (Math.abs(max - min) < 1e-9) {
                return { colName, bins: [{ label: String(min), count: vals.length, from: min, to: max }] };
            }
            const k = Math.min(binCount, Math.max(4, Math.ceil(Math.sqrt(vals.length))));
            const width = (max - min) / k;
            const bins = Array.from({ length: k }, (_, i) => {
                const from = min + i * width;
                const to = i === k - 1 ? max : min + (i + 1) * width;
                const fmtNum = (n) => Math.abs(n) >= 100 ? Math.round(n) : Number(n.toFixed(1));
                return { label: `${fmtNum(from)}~${fmtNum(to)}`, count: 0, from, to };
            });
            vals.forEach(v => {
                let idx = Math.floor((v - min) / width);
                if (idx >= k) idx = k - 1;
                if (idx < 0) idx = 0;
                bins[idx].count++;
            });
            return { colName, bins };
        }

        /**
         * 获取某指标的统计口径：'sum'（累计汇总）或 'mean'（均值）。
         * 优先读取口径设定里显式配置的 aggType，否则按指标名启发式识别比例/均值类指标。
         */
        getAggType(colName) {
            const meta = this.metricMeta?.[colName];
            if (meta && (meta.aggType === 'sum' || meta.aggType === 'mean')) return meta.aggType;
            const node = this.nodes[colName];
            if (node && (node.aggType === 'sum' || node.aggType === 'mean')) {
                return node.aggType;
            }
            return /率|比例|占比|比重|指数|景气|单价|均价|价|费率|周转|天数|时长|时间|时效|停时|合理度|度|强度|系数|倍数|毛利|净利/.test(String(colName || '')) ? 'mean' : 'sum';
        }

        getMetricNote(colName) {
            const meta = this.metricMeta?.[colName];
            if (meta && meta.note !== undefined) return meta.note;
            const node = this.nodes[colName];
            return (node && node.note) || '';
        }

        /**
         * 获取某指标的基准值（按统计口径取累计汇总或均值）
         */
        getBaseValues() {
            const base = {};
            this.columns.forEach(c => {
                const aggType = this.getAggType(c.name);
                if (aggType === 'mean') {
                    base[c.name] = c.mean;
                } else {
                    base[c.name] = (typeof c.sum === 'number' && !isNaN(c.sum)) ? c.sum : c.latest;
                }
            });
            return base;
        }

        /**
         * 多元最小二乘回归拟合 (OLS): targetCol ~ intercept + sum(beta_i * feature_i)
         */
        fitOLS(targetCol, featureCols, rowsOverride = null) {
            if (!featureCols || featureCols.length === 0) {
                throw new Error('请至少选择 1 个影响因素');
            }
            if (featureCols.includes(targetCol)) {
                throw new Error('影响因素不能包含目标指标本身');
            }

            const sourceRows = rowsOverride || this.rawData;
            const validRows = sourceRows.filter(r =>
                typeof r[targetCol] === 'number' && !isNaN(r[targetCol]) &&
                featureCols.every(f => typeof r[f] === 'number' && !isNaN(r[f]))
            );

            const n = validRows.length;
            const p = featureCols.length;
            if (n < p + 2) {
                throw new Error(`有效历史记录仅 ${n} 条，至少需要 ${p + 2} 条才能拟合 ${p} 个因素的规律`);
            }

            const X = validRows.map(r => [1, ...featureCols.map(f => r[f])]);
            const y = validRows.map(r => r[targetCol]);

            const coeffs = this._olsCoeffs(X, y);
            const intercept = coeffs[0];
            const betas = coeffs.slice(1);

            // 拟合优度 R², 调整 R², RSE
            const yMean = y.reduce((a, b) => a + b, 0) / n;
            let ssTot = 0;
            let ssRes = 0;
            for (let i = 0; i < n; i++) {
                let yHat = intercept;
                for (let j = 0; j < p; j++) {
                    yHat += betas[j] * validRows[i][featureCols[j]];
                }
                ssTot += Math.pow(y[i] - yMean, 2);
                ssRes += Math.pow(y[i] - yHat, 2);
            }

            const r2 = ssTot > 1e-12 ? Math.max(0, 1 - ssRes / ssTot) : 1;
            const adjR2 = n > p + 1 ? Math.max(0, 1 - (1 - r2) * (n - 1) / (n - p - 1)) : r2;
            const rse = Math.sqrt(ssRes / Math.max(1, n - p - 1));

            // 计算标准化 Beta 权重
            const yStd = Math.sqrt(ssTot / Math.max(1, n - 1)) || 1;
            const featureStats = featureCols.map((f, idx) => {
                const vals = validRows.map(r => r[f]);
                const fMean = vals.reduce((a, b) => a + b, 0) / n;
                const fVar = vals.reduce((a, b) => a + Math.pow(b - fMean, 2), 0) / Math.max(1, n - 1);
                const fStd = Math.sqrt(fVar) || 1;
                const stdBeta = Math.abs(betas[idx] * (fStd / yStd));
                return {
                    name: f,
                    beta: betas[idx],
                    standardizedBeta: stdBeta
                };
            });

            // 拼装可读公式字符串
            let eq = `${targetCol} ≈ ${this._fmtNum(intercept, 2)}`;
            featureStats.forEach(fs => {
                const sign = fs.beta >= 0 ? ' + ' : ' - ';
                eq += `${sign}${this._fmtNum(Math.abs(fs.beta), 3)} × ${fs.name}`;
            });

            return {
                targetCol,
                featureCols: [...featureCols],
                fitType: 'linear',
                coeffs: [intercept, ...betas],
                intercept,
                betas,
                featureStats,
                r2,
                adjR2,
                rse,
                sampleCount: n,
                equationStr: eq
            };
        }

        /**
         * 对变换后的设计矩阵做标准化 OLS（先 Z-score 标准化特征并中心化 y，求解后再反标准化还原为原始单位系数）。
         */
        _olsCoeffs(X, y) {
            const n = X.length;
            const m = X[0].length;
            if (m <= 1) {
                const yMean = y.reduce((s, v) => s + v, 0) / n;
                return [yMean];
            }

            const means = Array(m).fill(0);
            const stds = Array(m).fill(1);
            for (let j = 1; j < m; j++) {
                let sum = 0;
                for (let i = 0; i < n; i++) sum += X[i][j];
                means[j] = sum / n;
                let sq = 0;
                for (let i = 0; i < n; i++) sq += Math.pow(X[i][j] - means[j], 2);
                const sd = Math.sqrt(sq / n);
                stds[j] = sd > 1e-12 ? sd : 1;
            }
            const yMean = y.reduce((s, v) => s + v, 0) / n;

            const XtX = Array.from({ length: m }, () => Array(m).fill(0));
            const Xty = Array(m).fill(0);
            for (let i = 0; i < n; i++) {
                const rowZ = [1];
                for (let j = 1; j < m; j++) rowZ.push((X[i][j] - means[j]) / stds[j]);
                const yi = y[i] - yMean;
                for (let j = 0; j < m; j++) {
                    Xty[j] += rowZ[j] * yi;
                    for (let k = 0; k < m; k++) {
                        XtX[j][k] += rowZ[j] * rowZ[k];
                    }
                }
            }
            for (let j = 1; j < m; j++) XtX[j][j] += 1e-10;
            const zCoeffs = this._solveLinearSystem(XtX, Xty);

            const origCoeffs = Array(m).fill(0);
            let interceptShift = 0;
            for (let j = 1; j < m; j++) {
                const b = zCoeffs[j] / stds[j];
                origCoeffs[j] = b;
                interceptShift += b * means[j];
            }
            origCoeffs[0] = yMean + zCoeffs[0] - interceptShift;
            return origCoeffs;
        }

        /**
         * 方程系数格式化：过小的非零数值改用科学计数法，避免显示成 0.000。
         */
        _fmtNum(v, digits = 3) {
            const n = Number(v);
            if (!isFinite(n)) return String(n);
            if (n === 0) return '0';
            if (Math.abs(n) < 0.001) {
                return n.toExponential(2).replace('e+', 'e');
            }
            return n.toFixed(digits);
        }

        /**
         * 生成可读公式字符串（各拟合形式）
         */
        _equationStr(targetCol, xCol, fitType, coeffs) {
            const f = (v) => this._fmtNum(v, 3);
            switch (fitType) {
                case 'linear':
                    return `${targetCol} ≈ ${f(coeffs[0])} ${coeffs[1] >= 0 ? '+' : '-'} ${f(Math.abs(coeffs[1]))} × ${xCol}`;
                case 'poly2':
                    return `${targetCol} ≈ ${f(coeffs[0])} ${coeffs[1] >= 0 ? '+' : '-'} ${f(Math.abs(coeffs[1]))}·${xCol} ${coeffs[2] >= 0 ? '+' : '-'} ${f(Math.abs(coeffs[2]))}·${xCol}²`;
                case 'poly3':
                    return `${targetCol} ≈ ${f(coeffs[0])} ${coeffs[1] >= 0 ? '+' : '-'} ${f(Math.abs(coeffs[1]))}·${xCol} ${coeffs[2] >= 0 ? '+' : '-'} ${f(Math.abs(coeffs[2]))}·${xCol}² ${coeffs[3] >= 0 ? '+' : '-'} ${f(Math.abs(coeffs[3]))}·${xCol}³`;
                case 'power':
                    return `${targetCol} ≈ ${f(Math.exp(coeffs[0]))} × ${xCol}^${f(coeffs[1])}`;
                case 'exp':
                    return `${targetCol} ≈ ${f(Math.exp(coeffs[0]))} × e^(${f(coeffs[1])}·${xCol})`;
                case 'log':
                    return `${targetCol} ≈ ${f(coeffs[0])} ${coeffs[1] >= 0 ? '+' : '-'} ${f(Math.abs(coeffs[1]))} × ln(${xCol})`;
                case 'asinh':
                    return `${targetCol} ≈ ${f(coeffs[0])} ${coeffs[1] >= 0 ? '+' : '-'} ${f(Math.abs(coeffs[1]))} × asinh(${xCol})`;
                case 'signed_sqrt':
                    return `${targetCol} ≈ ${f(coeffs[0])} ${coeffs[1] >= 0 ? '+' : '-'} ${f(Math.abs(coeffs[1]))} × √|${xCol}|`;
                case 'gbdt': {
                    const m = fit.gbdtModel;
                    if (!m) return 0;
                    let y = m.basePred || 0;
                    const trees = m.trees || [];
                    for (let i = 0; i < trees.length; i++) {
                        y += (m.learningRate || 0.22) * this._predictTree(trees[i], featureVals || {});
                    }
                    return y;
                }
                default:
                    return `${targetCol} ≈ ${f(coeffs[0])}`;
            }
        }

        /**
         * 根据拟合对象重新生成可读方程。
         * 用于兼容历史保存的旧方程字符串，并统一小系数科学计数法、省略零系数项。
         */
        formatFitEquation(fit) {
            if (!fit) return '';
            const t = fit.fitType;
            const c = fit.coeffs || [];
            const fs = fit.featureCols || [];
            const tgt = fit.targetCol || '';
            const f = (v, d = 3) => this._fmtNum(v, d);

            // 单变量乘性形式：保留完整结构（幂次/指数为 0 也有意义）
            if (fs.length === 1 && (t === 'power' || t === 'exp')) {
                return this._equationStr(tgt, fs[0], t, c);
            }
            // 单变量加性形式：省略零系数项
            if (fs.length === 1 && ['linear', 'poly2', 'poly3', 'log', 'asinh', 'signed_sqrt'].includes(t)) {
                const x = fs[0];
                const terms = [];
                const add = (coef, expr, d = 3) => {
                    if (!isFinite(coef) || Math.abs(coef) < 1e-12) return;
                    terms.push(`${coef >= 0 ? '+' : '-'} ${f(Math.abs(coef), d)}${expr}`);
                };
                if (t === 'linear') add(c[1] || 0, ` × ${x}`);
                if (t === 'poly2') { add(c[1] || 0, `·${x}`); add(c[2] || 0, `·${x}²`); }
                if (t === 'poly3') { add(c[1] || 0, `·${x}`); add(c[2] || 0, `·${x}²`); add(c[3] || 0, `·${x}³`); }
                if (t === 'log') add(c[1] || 0, ` × ln(${x})`);
                if (t === 'asinh') add(c[1] || 0, ` × asinh(${x})`);
                if (t === 'signed_sqrt') add(c[1] || 0, ` × √|${x}|`);
                const head = `${tgt} ≈ ${f(c[0] || 0, 2)}`;
                return terms.length > 0 ? `${head} ${terms.join(' ')}` : head;
            }
            if (t === 'power_multi') {
                return `${tgt} ≈ ${f(Math.exp(c[0] || 0), 3)} × ` + fs.map((x, j) =>
                    `${x}^(${f(c[j + 1] || 0, 3)})`).join(' × ');
            }
            if (t === 'exp_multi') {
                return `${tgt} ≈ ${f(Math.exp(c[0] || 0), 3)} × exp(${fs.map((x, j) =>
                    `${(c[j + 1] || 0) >= 0 ? (j === 0 ? '' : '+') : '-'}${f(Math.abs(c[j + 1] || 0), 4)}·${x}`).join(' ')})`;
            }

            // 加性形式：省略系数为 0 的项，避免出现 0.000
            const terms = [];
            const add = (coef, expr, d = 3) => {
                if (!isFinite(coef) || Math.abs(coef) < 1e-12) return;
                terms.push(`${coef >= 0 ? '+' : '-'} ${f(Math.abs(coef), d)}${expr}`);
            };
            if (t === 'linear' || t === 'ridge') {
                fs.forEach((x, j) => add(c[j + 1] || 0, ` × ${x}`));
            } else if (t === 'poly2_multi') {
                const p = fs.length;
                fs.forEach((x, j) => add(c[1 + j] || 0, `·${x}`));
                fs.forEach((x, j) => add(c[1 + p + j] || 0, `·${x}²`, 4));
            } else if (t === 'sqrt_multi') {
                fs.forEach((x, j) => add(c[1 + j] || 0, `·√|${x}|`));
            } else if (t === 'interact_multi') {
                fs.forEach((x, j) => add(c[1 + j] || 0, `·${x}`));
                if (fs.length >= 2) add(c[1 + fs.length] || 0, `·(${fs[0]}×${fs[1]})`, 4);
            } else {
                return fit.equationStr || `${tgt} ≈ ${f(c[0] || 0, 2)}`;
            }
            const head = `${tgt} ≈ ${f(c[0] || 0, 2)}`;
            return terms.length > 0 ? `${head} ${terms.join(' ')}` : head;
        }

        /**
         * 单变量指定形式拟合（linear / poly2 / poly3 / power / exp / log）。
         * R² 与 AIC 统一在原空间计算，保证各形式可公平比较。
         */
        _fitSingleVar(targetCol, xCol, fitType, rowsOverride = null) {
            const sourceRows = rowsOverride || this.rawData;
            const valid = sourceRows.filter(r =>
                typeof r[targetCol] === 'number' && !isNaN(r[targetCol]) &&
                typeof r[xCol] === 'number' && !isNaN(r[xCol])
            );
            const minSamples = fitType === 'poly3' ? 7 : (fitType === 'poly2' ? 5 : 4);
            if (valid.length < minSamples) return null;

            const xs = valid.map(r => r[xCol]);
            const ys = valid.map(r => r[targetCol]);

            let X, y;
            switch (fitType) {
                case 'linear':
                    X = xs.map(x => [1, x]); y = ys.slice(); break;
                case 'poly2':
                    X = xs.map(x => [1, x, x * x]); y = ys.slice(); break;
                case 'poly3':
                    X = xs.map(x => [1, x, x * x, x * x * x]); y = ys.slice(); break;
                case 'power':
                    if (xs.some(x => x <= 0) || ys.some(v => v <= 0)) return null;
                    X = xs.map(x => [1, Math.log(x)]); y = ys.map(v => Math.log(v)); break;
                case 'exp':
                    if (ys.some(v => v <= 0)) return null;
                    X = xs.map(x => [1, x]); y = ys.map(v => Math.log(v)); break;
                case 'log':
                    if (xs.some(x => x <= 0)) return null;
                    X = xs.map(x => [1, Math.log(x)]); y = ys.slice(); break;
                case 'asinh':
                    X = xs.map(x => [1, Math.asinh(x)]); y = ys.slice(); break;
                case 'signed_sqrt':
                    X = xs.map(x => [1, Math.sign(x) * Math.sqrt(Math.abs(x))]); y = ys.slice(); break;
                case 'gbdt': {
                    const m = fit.gbdtModel;
                    if (!m) return 0;
                    let y = m.basePred || 0;
                    const trees = m.trees || [];
                    for (let i = 0; i < trees.length; i++) {
                        y += (m.learningRate || 0.22) * this._predictTree(trees[i], featureVals || {});
                    }
                    return y;
                }
                default:
                    return null;
            }

            const coeffs = this._olsCoeffs(X, y);
            const tmpFit = { featureCols: [xCol], fitType, coeffs };

            // 原空间预测，计算 R² / RSE / AIC
            const n = valid.length;
            const yHat = valid.map(r => this.predictFitted(tmpFit, { [xCol]: r[xCol] }));
            const yMean = ys.reduce((a, b) => a + b, 0) / n;
            let ssTot = 0, ssRes = 0;
            for (let i = 0; i < n; i++) {
                ssTot += Math.pow(ys[i] - yMean, 2);
                ssRes += Math.pow(ys[i] - yHat[i], 2);
            }
            const r2 = ssTot > 1e-12 ? Math.max(0, 1 - ssRes / ssTot) : 1;
            const k = coeffs.length;
            const adjR2 = n > k ? Math.max(0, 1 - (1 - r2) * (n - 1) / (n - k)) : r2;
            // 小样本修正 AICc，避免小样本时高阶多项式过拟合
            const aic = n * Math.log(Math.max(ssRes / n, 1e-12)) + 2 * k + (n > k + 1 ? (2 * k * (k + 1)) / (n - k - 1) : 100);
            const rse = Math.sqrt(ssRes / Math.max(1, n - k));

            return {
                targetCol,
                featureCols: [xCol],
                fitType,
                coeffs,
                intercept: coeffs[0],
                betas: coeffs.slice(1),
                featureStats: [],
                r2,
                adjR2,
                rse,
                aic,
                sampleCount: n,
                equationStr: this._equationStr(targetCol, xCol, fitType, coeffs)
            };
        }

        /**
         * 说明某种单变量拟合形式为何被跳过（样本不足或数学前提不满足）。
         */
        _fitRejectReason(targetCol, xCol, fitType, rowsOverride = null) {
            const sourceRows = rowsOverride || this.rawData;
            const valid = sourceRows.filter(r =>
                typeof r[targetCol] === 'number' && !isNaN(r[targetCol]) &&
                typeof r[xCol] === 'number' && !isNaN(r[xCol])
            );
            const minSamples = fitType === 'poly3' ? 7 : (fitType === 'poly2' ? 5 : 4);
            if (valid.length < minSamples) {
                return `有效样本仅 ${valid.length} 期，该形式至少需要 ${minSamples} 期`;
            }
            const xs = valid.map(r => r[xCol]);
            const ys = valid.map(r => r[targetCol]);
            const hasNonPosX = xs.some(x => x <= 0);
            const hasNonPosY = ys.some(y => y <= 0);
            if (fitType === 'power') {
                if (hasNonPosX && hasNonPosY) return '幂律要求 X>0 且 Y>0，当前同时存在 X≤0 与 Y≤0 的样本';
                if (hasNonPosX) return '幂律要求 X>0，当前存在 X≤0 的样本';
                if (hasNonPosY) return '幂律要求 Y>0，当前存在 Y≤0 的样本';
            }
            if (fitType === 'exp' && hasNonPosY) {
                return '指数要求 Y>0，当前存在 Y≤0 的样本';
            }
            if (fitType === 'log' && hasNonPosX) {
                return '对数要求 X>0，当前存在 X≤0 的样本';
            }
            return '数据不满足该形式的数学前提';
        }

        /**
         * 指定拟合形式（线性支持多变量，其余仅单变量）。
         */
        fitWithType(targetCol, featureCols, fitType) {
            if (!fitType || fitType === 'linear') {
                return this.fitOLS(targetCol, featureCols);
            }
            if (featureCols.length !== 1) {
                throw new Error('多项式 / 幂律 / 指数 / 对数拟合仅支持 1 个影响因素，请减少选择或改用线性拟合');
            }
            const fit = this._fitSingleVar(targetCol, featureCols[0], fitType);
            if (!fit) {
                throw new Error(`数据不满足「${fitType}」拟合要求（幂律/对数要求 X>0，幂律/指数要求 Y>0）`);
            }
            return fit;
        }

        _evalFitMetrics(targetCol, featureCols, fitType, coeffs, equationStr, valid) {
            const n = valid.length;
            const tmpFit = { featureCols, fitType, coeffs };
            const ys = valid.map(r => r[targetCol]);
            const yHat = valid.map(r => {
                const fv = {};
                featureCols.forEach(f => { fv[f] = r[f]; });
                return this.predictFitted(tmpFit, fv);
            });
            if (yHat.some(v => !isFinite(v))) return null;
            const yMean = ys.reduce((a, b) => a + b, 0) / n;
            let ssTot = 0, ssRes = 0;
            for (let i = 0; i < n; i++) {
                ssTot += Math.pow(ys[i] - yMean, 2);
                ssRes += Math.pow(ys[i] - yHat[i], 2);
            }
            const r2 = ssTot > 1e-12 ? Math.max(0, 1 - ssRes / ssTot) : 1;
            const k = coeffs.length;
            const adjR2 = n > k ? Math.max(0, 1 - (1 - r2) * (n - 1) / (n - k)) : r2;
            const aic = n * Math.log(Math.max(ssRes / n, 1e-12)) + 2 * k + (n > k + 1 ? (2 * k * (k + 1)) / (n - k - 1) : 100);
            const rse = Math.sqrt(ssRes / Math.max(1, n - k));
            return {
                targetCol,
                featureCols: [...featureCols],
                fitType,
                coeffs,
                intercept: coeffs[0],
                betas: coeffs.slice(1),
                featureStats: [],
                r2,
                adjR2,
                rse,
                aic,
                sampleCount: n,
                equationStr
            };
        }

        _fitMultiVarCandidates(targetCol, featureCols, rowsOverride = null) {
            const sourceRows = rowsOverride || this.rawData;
            const valid = sourceRows.filter(r =>
                typeof r[targetCol] === 'number' && !isNaN(r[targetCol]) &&
                featureCols.every(f => typeof r[f] === 'number' && !isNaN(r[f]))
            );
            const n = valid.length;
            const p = featureCols.length;
            if (n < p + 2) {
                throw new Error(`有效样本仅 ${n} 条，至少需要 ${p + 2} 条数据进行多元拟合`);
            }
            const candidates = [];
            const rejected = [];

            // 1. 多元线性回归 OLS
            const ols = this.fitOLS(targetCol, featureCols, valid);
            candidates.push(ols);

            // 2. 岭回归 Ridge (标准化 X 后加惩罚 λ=0.08*n，再还原系数)
            try {
                const means = featureCols.map(f => valid.reduce((s, r) => s + r[f], 0) / n);
                const stds = featureCols.map((f, j) => {
                    const v = Math.sqrt(valid.reduce((s, r) => s + Math.pow(r[f] - means[j], 2), 0) / n);
                    return v > 1e-9 ? v : 1;
                });
                const yMean = valid.reduce((s, r) => s + r[targetCol], 0) / n;
                const m = p + 1;
                const XtX = Array.from({ length: m }, () => Array(m).fill(0));
                const Xty = Array(m).fill(0);
                for (let i = 0; i < n; i++) {
                    const rowZ = [1, ...featureCols.map((f, j) => (valid[i][f] - means[j]) / stds[j])];
                    const yi = valid[i][targetCol] - yMean;
                    for (let j = 0; j < m; j++) {
                        Xty[j] += rowZ[j] * yi;
                        for (let k = 0; k < m; k++) XtX[j][k] += rowZ[j] * rowZ[k];
                    }
                }
                const lambda = Math.max(0.5, 0.08 * n);
                for (let j = 1; j < m; j++) XtX[j][j] += lambda;
                const zCoeffs = this._solveLinearSystem(XtX, Xty);
                const origBetas = zCoeffs.slice(1).map((b, j) => b / stds[j]);
                const origIntercept = yMean + zCoeffs[0] - origBetas.reduce((s, b, j) => s + b * means[j], 0);
                const ridgeCoeffs = [origIntercept, ...origBetas];
                const eq = `${targetCol} ≈ ${this._fmtNum(origIntercept, 2)} ` + featureCols.map((f, j) =>
                    `${origBetas[j] >= 0 ? '+' : '-'} ${this._fmtNum(Math.abs(origBetas[j]), 3)}·${f}`
                ).join(' ');
                const rCand = this._evalFitMetrics(targetCol, featureCols, 'ridge', ridgeCoeffs, eq, valid);
                if (rCand) candidates.push(rCand);
                else rejected.push({ fitType: 'ridge', reason: '标准化求解结果不可用（预测值发散）' });
            } catch (e) {
                rejected.push({ fitType: 'ridge', reason: `正则化求解失败：${e.message}` });
            }

            // 3. 多元二次多项式（含平方项）
            if (n < 2 * p + 3) {
                rejected.push({ fitType: 'poly2_multi', reason: `训练集样本 ${n} 期，含平方项至少需要 ${2 * p + 3} 期` });
            } else {
                try {
                    const Xq = valid.map(r => [
                        1,
                        ...featureCols.map(f => r[f]),
                        ...featureCols.map(f => r[f] * r[f])
                    ]);
                    const yq = valid.map(r => r[targetCol]);
                    const qCoeffs = this._olsCoeffs(Xq, yq);
                    const terms = [];
                    featureCols.forEach((f, j) => {
                        const b1 = qCoeffs[1 + j];
                        terms.push(`${b1 >= 0 ? '+' : '-'} ${this._fmtNum(Math.abs(b1), 3)}·${f}`);
                    });
                    featureCols.forEach((f, j) => {
                        const b2 = qCoeffs[1 + p + j];
                        terms.push(`${b2 >= 0 ? '+' : '-'} ${this._fmtNum(Math.abs(b2), 4)}·${f}²`);
                    });
                    const eq = `${targetCol} ≈ ${this._fmtNum(qCoeffs[0], 2)} ${terms.join(' ')}`;
                    const qCand = this._evalFitMetrics(targetCol, featureCols, 'poly2_multi', qCoeffs, eq, valid);
                    if (qCand) candidates.push(qCand);
                    else rejected.push({ fitType: 'poly2_multi', reason: '求解结果不可用（预测值发散）' });
                } catch (e) {
                    rejected.push({ fitType: 'poly2_multi', reason: `求解失败：${e.message}` });
                }
            }

            // 4. 多元幂律弹性模型（需所有 X > 0 且 Y > 0）
            const allXPos = featureCols.every(f => valid.every(r => r[f] > 0));
            const allYPos = valid.every(r => r[targetCol] > 0);
            if (allXPos && allYPos) {
                try {
                    const Xp = valid.map(r => [1, ...featureCols.map(f => Math.log(r[f]))]);
                    const yp = valid.map(r => Math.log(r[targetCol]));
                    const pCoeffs = this._olsCoeffs(Xp, yp);
                    const eq = `${targetCol} ≈ ${this._fmtNum(Math.exp(pCoeffs[0]), 3)} × ` + featureCols.map((f, j) =>
                        `${f}^(${this._fmtNum(pCoeffs[1 + j], 3)})`
                    ).join(' × ');
                    const pCand = this._evalFitMetrics(targetCol, featureCols, 'power_multi', pCoeffs, eq, valid);
                    if (pCand) candidates.push(pCand);
                    else rejected.push({ fitType: 'power_multi', reason: '求解结果不可用（预测值发散）' });
                } catch (e) {
                    rejected.push({ fitType: 'power_multi', reason: `求解失败：${e.message}` });
                }
            } else {
                const parts = [];
                if (!allXPos) parts.push('存在 X≤0 的样本');
                if (!allYPos) parts.push('存在 Y≤0 的样本');
                rejected.push({ fitType: 'power_multi', reason: `幂律要求所有 X>0 且 Y>0，当前${parts.join('、')}` });
            }

            // 5. 多元指数回归（需 Y > 0）
            if (allYPos) {
                try {
                    const Xe = valid.map(r => [1, ...featureCols.map(f => r[f])]);
                    const ye = valid.map(r => Math.log(r[targetCol]));
                    const eCoeffs = this._olsCoeffs(Xe, ye);
                    const eq = `${targetCol} ≈ ${this._fmtNum(Math.exp(eCoeffs[0]), 3)} × exp(${featureCols.map((f, j) =>
                        `${eCoeffs[1 + j] >= 0 ? (j === 0 ? '' : '+') : '-'}${this._fmtNum(Math.abs(eCoeffs[1 + j]), 4)}·${f}`
                    ).join(' ')})`;
                    const eCand = this._evalFitMetrics(targetCol, featureCols, 'exp_multi', eCoeffs, eq, valid);
                    if (eCand) candidates.push(eCand);
                    else rejected.push({ fitType: 'exp_multi', reason: '求解结果不可用（预测值发散）' });
                } catch (e) {
                    rejected.push({ fitType: 'exp_multi', reason: `求解失败：${e.message}` });
                }
            } else {
                rejected.push({ fitType: 'exp_multi', reason: '指数要求 Y>0，当前存在 Y≤0 的样本' });
            }

            // 6. 多元平方根边际递减模型（支持任意正负/零值）
            try {
                const Xs = valid.map(r => [1, ...featureCols.map(f => Math.sign(r[f]) * Math.sqrt(Math.abs(r[f])))]);
                const ys = valid.map(r => r[targetCol]);
                const sCoeffs = this._olsCoeffs(Xs, ys);
                const eq = `${targetCol} ≈ ${this._fmtNum(sCoeffs[0], 2)} ` + featureCols.map((f, j) =>
                    `${sCoeffs[1 + j] >= 0 ? '+' : '-'} ${this._fmtNum(Math.abs(sCoeffs[1 + j]), 3)}·√|${f}|`
                ).join(' ');
                const sCand = this._evalFitMetrics(targetCol, featureCols, 'sqrt_multi', sCoeffs, eq, valid);
                if (sCand) candidates.push(sCand);
                else rejected.push({ fitType: 'sqrt_multi', reason: '求解结果不可用（预测值发散）' });
            } catch (e) {
                rejected.push({ fitType: 'sqrt_multi', reason: `求解失败：${e.message}` });
            }

            // 7. 多元交互效应回归（加入前两个主因素交互项 X1*X2，支持任意正负/零值）
            if (p < 2) {
                rejected.push({ fitType: 'interact_multi', reason: '仅选择 1 个自变量，无法构造 X₁×X₂ 交互项' });
            } else if (n < p + 3) {
                rejected.push({ fitType: 'interact_multi', reason: `训练集样本 ${n} 期，交互项至少需要 ${p + 3} 期` });
            } else {
                try {
                    const Xi = valid.map(r => [1, ...featureCols.map(f => r[f]), r[featureCols[0]] * r[featureCols[1]]]);
                    const yi = valid.map(r => r[targetCol]);
                    const iCoeffs = this._olsCoeffs(Xi, yi);
                    const bInt = iCoeffs[1 + p];
                    const eq = `${targetCol} ≈ ${this._fmtNum(iCoeffs[0], 2)} ` + featureCols.map((f, j) =>
                        `${iCoeffs[1 + j] >= 0 ? '+' : '-'} ${this._fmtNum(Math.abs(iCoeffs[1 + j]), 3)}·${f}`
                    ).join(' ') + ` ${bInt >= 0 ? '+' : '-'} ${this._fmtNum(Math.abs(bInt), 4)}·(${featureCols[0]}×${featureCols[1]})`;
                    const iCand = this._evalFitMetrics(targetCol, featureCols, 'interact_multi', iCoeffs, eq, valid);
                    if (iCand) candidates.push(iCand);
                    else rejected.push({ fitType: 'interact_multi', reason: '求解结果不可用（预测值发散）' });
                } catch (e) {
                    rejected.push({ fitType: 'interact_multi', reason: `求解失败：${e.message}` });
                }
            }

            // 8. 轻量梯度提升决策树 GBDT（非参数机器学习回归，捕捉分段阈值与高阶交互）
            if (n >= 10) {
                try {
                    const gbdtCand = this._fitGBDT(targetCol, featureCols, valid);
                    if (gbdtCand) candidates.push(gbdtCand);
                } catch (e) {
                    rejected.push({ fitType: 'gbdt', reason: `GBDT 拟合失败：${e.message}` });
                }
            }

            candidates.sort((a, b) => a.aic - b.aic);
            const best = candidates[0];
            best.candidates = candidates.map((c, idx) => ({ ...c, isRecommended: idx === 0 }));
            best.rejected = rejected;
            return best;
        }

        _buildRegressionTree(indices, rows, residuals, featureCols, depth, maxDepth, minLeafSamples, impMap) {
            const cnt = indices.length;
            const meanVal = cnt > 0 ? indices.reduce((s, i) => s + residuals[i], 0) / cnt : 0;
            if (depth >= maxDepth || cnt < minLeafSamples * 2) {
                return { leaf: true, value: meanVal };
            }
            let totalVar = 0;
            for (const i of indices) {
                const d = residuals[i] - meanVal;
                totalVar += d * d;
            }
            if (totalVar < 1e-12) return { leaf: true, value: meanVal };

            let bestGain = 0;
            let bestSplit = null;

            for (const col of featureCols) {
                const sorted = [...indices].sort((a, b) => rows[a][col] - rows[b][col]);
                let leftSum = 0;
                const totalSum = cnt * meanVal;
                for (let k = 0; k < cnt - 1; k++) {
                    const idx = sorted[k];
                    leftSum += residuals[idx];
                    const nextIdx = sorted[k + 1];
                    if (rows[idx][col] === rows[nextIdx][col]) continue;
                    const leftN = k + 1;
                    const rightN = cnt - leftN;
                    if (leftN < minLeafSamples || rightN < minLeafSamples) continue;
                    const rightSum = totalSum - leftSum;
                    const score = (leftSum * leftSum) / leftN + (rightSum * rightSum) / rightN - (totalSum * totalSum) / cnt;
                    if (score > bestGain) {
                        bestGain = score;
                        bestSplit = {
                            col,
                            threshold: (rows[idx][col] + rows[nextIdx][col]) / 2,
                            leftIndices: sorted.slice(0, leftN),
                            rightIndices: sorted.slice(leftN)
                        };
                    }
                }
            }

            if (!bestSplit || bestGain <= 1e-10) {
                return { leaf: true, value: meanVal };
            }
            impMap[bestSplit.col] = (impMap[bestSplit.col] || 0) + bestGain;
            return {
                leaf: false,
                col: bestSplit.col,
                threshold: bestSplit.threshold,
                left: this._buildRegressionTree(bestSplit.leftIndices, rows, residuals, featureCols, depth + 1, maxDepth, minLeafSamples, impMap),
                right: this._buildRegressionTree(bestSplit.rightIndices, rows, residuals, featureCols, depth + 1, maxDepth, minLeafSamples, impMap)
            };
        }

        _predictTree(node, vals) {
            let cur = node;
            while (cur && !cur.leaf) {
                const v = typeof vals[cur.col] === 'number' && !isNaN(vals[cur.col]) ? vals[cur.col] : 0;
                cur = v <= cur.threshold ? cur.left : cur.right;
            }
            return cur ? cur.value : 0;
        }

        _fitGBDT(targetCol, featureCols, valid, opts = {}) {
            const n = valid.length;
            if (n < 10) return null;
            const nEstimators = opts.nEstimators || 18;
            const maxDepth = opts.maxDepth || 2;
            const learningRate = opts.learningRate || 0.22;
            const minLeafSamples = opts.minLeafSamples || 2;

            const ys = valid.map(r => r[targetCol]);
            const basePred = ys.reduce((a, b) => a + b, 0) / n;
            const preds = new Array(n).fill(basePred);
            const indices = Array.from({ length: n }, (_, i) => i);
            const trees = [];
            const impMap = {};
            featureCols.forEach(f => { impMap[f] = 0; });

            for (let t = 0; t < nEstimators; t++) {
                const residuals = ys.map((y, i) => y - preds[i]);
                const tree = this._buildRegressionTree(indices, valid, residuals, featureCols, 0, maxDepth, minLeafSamples, impMap);
                trees.push(tree);
                for (let i = 0; i < n; i++) {
                    preds[i] += learningRate * this._predictTree(tree, valid[i]);
                }
            }

            const totalImp = Object.values(impMap).reduce((a, b) => a + b, 0);
            const featureImportance = featureCols.map(f => ({
                feature: f,
                importance: totalImp > 0 ? impMap[f] / totalImp : 1 / featureCols.length
            })).sort((a, b) => b.importance - a.importance);

            const yMean = basePred;
            let ssTot = 0, ssRes = 0, mapeSum = 0, mapeCnt = 0;
            for (let i = 0; i < n; i++) {
                ssTot += Math.pow(ys[i] - yMean, 2);
                ssRes += Math.pow(ys[i] - preds[i], 2);
                if (Math.abs(ys[i]) > 1e-6) {
                    mapeSum += Math.abs((ys[i] - preds[i]) / ys[i]) * 100;
                    mapeCnt++;
                }
            }
            const r2 = ssTot > 1e-12 ? Math.max(0, 1 - ssRes / ssTot) : 1;
            const effectiveK = Math.min(n - 2, featureCols.length * 2 + 2);
            const adjR2 = n > effectiveK + 1 ? Math.max(0, 1 - (1 - r2) * (n - 1) / (n - effectiveK - 1)) : r2;
            const rmse = Math.sqrt(ssRes / n);
            const mape = mapeCnt > 0 ? mapeSum / mapeCnt : 0;
            const aic = n * Math.log(Math.max(ssRes / n, 1e-12)) + 2 * effectiveK;

            const topImpText = featureImportance.slice(0, 3)
                .map(x => `${x.feature}(${(x.importance * 100).toFixed(0)}%)`).join('、');
            const equationStr = `GBDT(${nEstimators}棵树) · 特征重要性: ${topImpText}`;

            return {
                fitType: 'gbdt',
                targetCol,
                featureCols,
                coeffs: [],
                gbdtModel: { basePred, learningRate, trees, featureImportance },
                equationStr,
                r2,
                adjR2,
                rmse,
                mape,
                aic,
                sampleCount: n
            };
        }

        /**
         * 计算特征多重共线性诊断指标 (VIF = 1 / (1 - R²))，识别冗余共线特征。
         */
        computeFeatureVIF(featureCols, rowsOverride = null) {
            const cols = Array.isArray(featureCols) ? featureCols : [];
            if (cols.length < 2) return cols.map(f => ({ feature: f, vif: 1, highCollinearity: false }));
            const valid = (rowsOverride || this.rawData).filter(r =>
                cols.every(f => typeof r[f] === 'number' && !isNaN(r[f]))
            );
            if (valid.length < cols.length + 2) {
                return cols.map(f => ({ feature: f, vif: null, highCollinearity: false }));
            }
            return cols.map(f => {
                const others = cols.filter(o => o !== f);
                try {
                    const ols = this.fitOLS(f, others, valid);
                    const vif = ols.r2 >= 0.9999 ? 9999 : 1 / Math.max(1e-4, 1 - ols.r2);
                    return { feature: f, vif: Number(vif.toFixed(2)), highCollinearity: vif >= 10 };
                } catch (e) {
                    return { feature: f, vif: null, highCollinearity: false };
                }
            });
        }

        _attachTestMetrics(cand, trainCount, testRows, trainRatio) {
            cand.trainCount = trainCount;
            cand.testCount = testRows.length;
            cand.trainRatio = trainRatio;
            if (!testRows || testRows.length === 0) {
                cand.testR2 = null;
                cand.testRmse = null;
                cand.testMape = null;
                return cand;
            }
            const ys = testRows.map(r => r[cand.targetCol]);
            const yHat = testRows.map(r => {
                const fv = {};
                cand.featureCols.forEach(f => { fv[f] = r[f]; });
                return this.predictFitted(cand, fv);
            });
            const n = ys.length;
            const yMean = ys.reduce((a, b) => a + b, 0) / n;
            let ssTot = 0, ssRes = 0, mapeSum = 0, mapeCnt = 0;
            for (let i = 0; i < n; i++) {
                if (!isFinite(yHat[i])) {
                    cand.testR2 = -999;
                    cand.testRmse = Infinity;
                    cand.testMape = Infinity;
                    return cand;
                }
                ssTot += Math.pow(ys[i] - yMean, 2);
                ssRes += Math.pow(ys[i] - yHat[i], 2);
                if (Math.abs(ys[i]) > 1e-6) {
                    mapeSum += Math.abs((ys[i] - yHat[i]) / ys[i]) * 100;
                    mapeCnt++;
                }
            }
            cand.testR2 = ssTot > 1e-12 ? Math.max(-1, 1 - ssRes / ssTot) : 1;
            cand.testRmse = Math.sqrt(ssRes / n);
            cand.testMape = mapeCnt > 0 ? mapeSum / mapeCnt : 0;
            return cand;
        }

        /**
         * 自动拟合：支持训练集/测试集划分，先标准化拟合再反标准化，按测试集 RMSE（无测试集时按 AICc）排序推荐。
         */
        fitAuto(targetCol, featureCols, trainRatio = 0.8) {
            if (!featureCols || featureCols.length === 0) {
                throw new Error('请至少选择 1 个影响因素');
            }
            const valid = this.rawData.filter(r =>
                typeof r[targetCol] === 'number' && !isNaN(r[targetCol]) &&
                featureCols.every(f => typeof r[f] === 'number' && !isNaN(r[f]))
            );
            const ratio = (typeof trainRatio === 'number' && trainRatio > 0.3 && trainRatio < 1) ? trainRatio : 1;
            let trainRows = valid;
            let testRows = [];
            if (ratio < 1 && valid.length >= 8) {
                const splitIdx = Math.max(4, Math.min(valid.length - 2, Math.round(valid.length * ratio)));
                trainRows = valid.slice(0, splitIdx);
                testRows = valid.slice(splitIdx);
            }

            if (featureCols.length !== 1) {
                const res = this._fitMultiVarCandidates(targetCol, featureCols, trainRows);
                res.candidates.forEach(c => this._attachTestMetrics(c, trainRows.length, testRows, ratio));
                if (testRows.length > 0) {
                    res.candidates.sort((a, b) => a.testRmse - b.testRmse);
                }
                res.candidates.forEach((c, idx) => { c.isRecommended = idx === 0; });
                const top = res.candidates[0];
                return { ...top, candidates: res.candidates, rejected: res.rejected || [] };
            }

            const xCol = featureCols[0];
            const singleForms = ['linear', 'poly2', 'poly3', 'asinh', 'signed_sqrt', 'power', 'exp', 'log'];
            const rejected = [];
            const candidates = singleForms
                .map(ft => {
                    const c = this._fitSingleVar(targetCol, xCol, ft, trainRows);
                    if (!c) rejected.push({ fitType: ft, reason: this._fitRejectReason(targetCol, xCol, ft, trainRows) });
                    return c;
                })
                .filter(Boolean)
                .map(c => this._attachTestMetrics(c, trainRows.length, testRows, ratio));

            if (trainRows.length >= 10) {
                const gbdtSingle = this._fitGBDT(targetCol, [xCol], trainRows);
                if (gbdtSingle) candidates.push(this._attachTestMetrics(gbdtSingle, trainRows.length, testRows, ratio));
            }

            if (candidates.length === 0) {
                throw new Error('有效数据不足，无法拟合');
            }

            if (testRows.length > 0) {
                candidates.sort((a, b) => a.testRmse - b.testRmse);
            } else {
                // 8. 轻量梯度提升决策树 GBDT（非参数机器学习回归，捕捉分段阈值与高阶交互）
            if (n >= 10) {
                try {
                    const gbdtCand = this._fitGBDT(targetCol, featureCols, valid);
                    if (gbdtCand) candidates.push(gbdtCand);
                } catch (e) {
                    rejected.push({ fitType: 'gbdt', reason: `GBDT 拟合失败：${e.message}` });
                }
            }

            candidates.sort((a, b) => a.aic - b.aic);
            }
            const best = candidates[0];
            const labels = {
                linear: '线性',
                poly2: '二次多项式',
                poly3: '三次多项式',
                asinh: '反双曲正弦',
                signed_sqrt: '带符号平方根',
                power: '幂律',
                exp: '指数',
                log: '对数',
                gbdt: 'GBDT梯度提升树'
            };
            const bestR2 = best.r2;
            const secondBest = candidates[1];

            best.candidates = candidates.map((c, idx) => ({
                ...c,
                isRecommended: idx === 0
            }));
            best.rejected = rejected;
            best.diagnosis = testRows.length > 0
                ? `已按训练集(${trainRows.length}期)拟合、测试集(${testRows.length}期)验证，推荐「${labels[best.fitType] || best.fitType}」（测试集 R²=${(best.testR2 * 100).toFixed(1)}%，RMSE=${best.testRmse.toFixed(2)}）。`
                : `检测到「${targetCol}」与「${xCol}」呈${labels[best.fitType]}关系（R²=${(bestR2 * 100).toFixed(1)}%），推荐选用「${labels[best.fitType]}」。`;
            if (testRows.length === 0 && secondBest && Math.abs(best.r2 - secondBest.r2) < 0.03 && secondBest.fitType !== 'linear') {
                best.diagnosis += `（与${labels[secondBest.fitType]}接近）`;
            }
            return best;
        }

        /**
         * 根据拟合形式预测目标值（供 evaluateTree 与展示共用）。
         */
        predictFitted(fit, featureVals) {
            const c = fit.coeffs || [];
            const getX = (f) => {
                const v = featureVals[f];
                return (typeof v === 'number' && !isNaN(v)) ? v : 0;
            };
            switch (fit.fitType) {
                case 'linear':
                case 'ridge': {
                    let y = c[0] || 0;
                    (fit.featureCols || []).forEach((f, i) => { y += (c[i + 1] || 0) * getX(f); });
                    return y;
                }
                case 'poly2_multi': {
                    const p = (fit.featureCols || []).length;
                    let y = c[0] || 0;
                    (fit.featureCols || []).forEach((f, i) => {
                        const x = getX(f);
                        y += (c[1 + i] || 0) * x + (c[1 + p + i] || 0) * x * x;
                    });
                    return y;
                }
                case 'power_multi': {
                    let logY = c[0] || 0;
                    (fit.featureCols || []).forEach((f, i) => {
                        logY += (c[i + 1] || 0) * Math.log(Math.max(getX(f), 1e-6));
                    });
                    return Math.exp(logY);
                }
                case 'exp_multi': {
                    let logY = c[0] || 0;
                    (fit.featureCols || []).forEach((f, i) => {
                        logY += (c[i + 1] || 0) * getX(f);
                    });
                    return Math.exp(Math.min(Math.max(logY, -50), 50));
                }
                case 'sqrt_multi': {
                    let y = c[0] || 0;
                    (fit.featureCols || []).forEach((f, i) => {
                        const x = getX(f);
                        y += (c[i + 1] || 0) * Math.sign(x) * Math.sqrt(Math.abs(x));
                    });
                    return y;
                }
                case 'interact_multi': {
                    const fCols = fit.featureCols || [];
                    let y = c[0] || 0;
                    fCols.forEach((f, i) => { y += (c[i + 1] || 0) * getX(f); });
                    if (fCols.length >= 2) y += (c[1 + fCols.length] || 0) * getX(fCols[0]) * getX(fCols[1]);
                    return y;
                }
                case 'asinh': {
                    const x = getX(fit.featureCols[0]);
                    return (c[0] || 0) + (c[1] || 0) * Math.asinh(x);
                }
                case 'signed_sqrt': {
                    const x = getX(fit.featureCols[0]);
                    return (c[0] || 0) + (c[1] || 0) * Math.sign(x) * Math.sqrt(Math.abs(x));
                }
                case 'poly2': {
                    const x = getX(fit.featureCols[0]);
                    return (c[0] || 0) + (c[1] || 0) * x + (c[2] || 0) * x * x;
                }
                case 'poly3': {
                    const x = getX(fit.featureCols[0]);
                    return (c[0] || 0) + (c[1] || 0) * x + (c[2] || 0) * x * x + (c[3] || 0) * x * x * x;
                }
                case 'power': {
                    const x = getX(fit.featureCols[0]);
                    return Math.exp(c[0] || 0) * Math.pow(Math.max(x, 1e-6), c[1] || 0);
                }
                case 'exp': {
                    const x = getX(fit.featureCols[0]);
                    const expo = Math.min(Math.max((c[0] || 0) + (c[1] || 0) * x, -50), 50);
                    return Math.exp(expo);
                }
                case 'log': {
                    const x = getX(fit.featureCols[0]);
                    return (c[0] || 0) + (c[1] || 0) * Math.log(Math.max(x, 1e-6));
                }
                case 'gbdt': {
                    const m = fit.gbdtModel;
                    if (!m) return 0;
                    let y = m.basePred || 0;
                    const trees = m.trees || [];
                    for (let i = 0; i < trees.length; i++) {
                        y += (m.learningRate || 0.22) * this._predictTree(trees[i], featureVals || {});
                    }
                    return y;
                }
                default: {
                    return c[0] || 0;
                }
            }
        }

        _solveLinearSystem(A, b) {
            const n = b.length;
            const M = A.map((row, i) => [...row, b[i]]);

            for (let i = 0; i < n; i++) {
                let maxRow = i;
                for (let k = i + 1; k < n; k++) {
                    if (Math.abs(M[k][i]) > Math.abs(M[maxRow][i])) maxRow = k;
                }
                [M[i], M[maxRow]] = [M[maxRow], M[i]];

                const pivot = Math.abs(M[i][i]) < 1e-12 ? 1e-12 : M[i][i];
                for (let k = i + 1; k < n; k++) {
                    const factor = M[k][i] / pivot;
                    for (let j = i; j <= n; j++) {
                        M[k][j] -= factor * M[i][j];
                    }
                }
            }

            const x = Array(n).fill(0);
            for (let i = n - 1; i >= 0; i--) {
                let sum = M[i][n];
                for (let j = i + 1; j < n; j++) {
                    sum -= M[i][j] * x[j];
                }
                x[i] = sum / (Math.abs(M[i][i]) < 1e-12 ? 1e-12 : M[i][i]);
            }
            return x;
        }

        /**
         * 提取公式中引用到的指标名称列表
         */
        extractFormulaDeps(formula) {
            if (!formula) return [];
            const sortedCols = [...this.columns].map(c => c.name).sort((a, b) => b.length - a.length);
            const deps = [];
            let remaining = formula;
            sortedCols.forEach(name => {
                if (remaining.includes(name)) {
                    deps.push(name);
                    remaining = remaining.split(name).join(' ');
                }
            });
            return deps;
        }

        /**
         * 检查设置某节点关系是否会造成循环依赖
         */
        wouldCreateCycle(targetCol, newDeps) {
            const visited = new Set();
            const dfs = (col) => {
                if (col === targetCol) return true;
                if (visited.has(col)) return false;
                visited.add(col);
                const node = this.nodes[col];
                if (!node || node.type === 'leaf') return false;
                const deps = node.type === 'formula'
                    ? this.extractFormulaDeps(node.formula)
                    : (node.fit ? node.fit.featureCols : []);
                return deps.some(d => dfs(d));
            };
            return newDeps.some(d => dfs(d));
        }

        /**
         * 安全计算公式表达式（严格校验合法数字/科学计数法与四则运算符）
         */
        evalFormula(formula, valuesMap) {
            const sortedCols = [...this.columns].map(c => c.name).sort((a, b) => b.length - a.length);
            let expr = formula;
            sortedCols.forEach(name => {
                const raw = valuesMap[name];
                const val = (typeof raw === 'number' && isFinite(raw)) ? raw : 0;
                expr = expr.split(name).join(`(${val})`);
            });
            // 移除合法数字（含科学计数法）后，仅允许四则运算符、括号和空白
            const stripped = expr.replace(/[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, '');
            if (!/^[+\-*/().\s]*$/.test(stripped) || expr.trim() === '') {
                throw new Error('公式包含未识别的指标或不支持的字符');
            }
            // eslint-disable-next-line no-new-func
            const fn = new Function(`return (${expr});`);
            const res = fn();
            if (typeof res !== 'number' || isNaN(res) || !isFinite(res)) {
                this.lastEvalWarnings.push(`公式「${formula}」计算出现除零或无效数值，已按 0 处理`);
                return 0;
            }
            return res;
        }

        /**
         * 获取当前指标树的所有底层可调叶子节点
         */
        getLeafColumns() {
            // 只返回当前被北极星树直接或间接依赖的叶子节点（如果树还没连起来，返回所有 leaf）
            const reachable = this.getReachableCols(this.northStarCol);
            const reachableLeaves = reachable.filter(c => !this.nodes[c] || this.nodes[c].type === 'leaf');
            if (reachableLeaves.length > 0 && !(reachableLeaves.length === 1 && reachableLeaves[0] === this.northStarCol)) {
                return reachableLeaves;
            }
            return this.columns.map(c => c.name).filter(c => c !== this.northStarCol && (!this.nodes[c] || this.nodes[c].type === 'leaf'));
        }

        getReachableCols(rootCol) {
            const result = [];
            const seen = new Set();
            const walk = (col) => {
                if (seen.has(col)) return;
                seen.add(col);
                result.push(col);
                const node = this.nodes[col];
                if (!node || node.type === 'leaf') return;
                const deps = node.type === 'formula'
                    ? this.extractFormulaDeps(node.formula)
                    : (node.fit ? node.fit.featureCols : []);
                deps.forEach(d => walk(d));
            };
            if (rootCol) walk(rootCol);
            return result;
        }

        /**
         * 联合求值整棵北极星指标树（叶子 -> 拟合节点/公式节点 -> 北极星）
         */
        evaluateTree(leafOverrides = {}, opts = {}) {
            this.lastEvalWarnings = [];
            // 拟合模型按“单期样本”训练；汇总口径求值时需先把输入折算为单期值，再把结果还原为汇总值。
            const perPeriod = !!opts.perPeriod;
            const periodCount = Math.max(1, this.rawData.length || 1);
            const values = this.getBaseValues();
            Object.keys(leafOverrides).forEach(k => {
                if (!this.nodes[k] || this.nodes[k].type === 'leaf') {
                    values[k] = leafOverrides[k];
                }
            });

            const memo = {};
            const computing = new Set();

            const computeNode = (col) => {
                if (memo[col] !== undefined) return memo[col];
                if (computing.has(col)) return values[col] || 0;

                const node = this.nodes[col];
                if (!node || node.type === 'leaf') {
                    memo[col] = values[col] !== undefined ? values[col] : 0;
                    return memo[col];
                }

                computing.add(col);
                let result = 0;
                if (node.type === 'formula') {
                    const deps = this.extractFormulaDeps(node.formula);
                    const depValues = {};
                    deps.forEach(d => { depValues[d] = computeNode(d); });
                    result = this.evalFormula(node.formula, depValues);
                } else if (node.type === 'fitted' && node.fit) {
                    const featureVals = {};
                    node.fit.featureCols.forEach(f => {
                        const raw = computeNode(f);
                        // 汇总口径的输入值先折算为单期均值，避免拟合模型在汇总值上严重外推
                        featureVals[f] = (!perPeriod && this.getAggType(f) === 'sum') ? raw / periodCount : raw;
                    });
                    let predicted = this.predictFitted(node.fit, featureVals);
                    // 若目标本身是汇总口径，把单期预测结果还原为全期合计
                    if (!perPeriod && this.getAggType(col) === 'sum') predicted *= periodCount;
                    result = predicted;
                }
                computing.delete(col);
                memo[col] = result;
                values[col] = result;
                return result;
            };

            this.columns.forEach(c => computeNode(c.name));

            return {
                values,
                northStarValue: values[this.northStarCol] || 0
            };
        }

        /**
         * 因素边际贡献拆解（2-order Shapley 近似：正序与逆序边际贡献取均值，消除顺序依赖）
         */
        computeAttribution(leafOverrides = {}) {
            const baseResult = this.evaluateTree({});
            const finalResult = this.evaluateTree(leafOverrides);
            const totalDelta = finalResult.northStarValue - baseResult.northStarValue;

            const activeLeaves = this.getLeafColumns().filter(l => leafOverrides[l] !== undefined);
            if (activeLeaves.length === 0) {
                return {
                    baseNorthStar: baseResult.northStarValue,
                    finalNorthStar: finalResult.northStarValue,
                    totalDelta,
                    factors: []
                };
            }

            const runOrder = (order) => {
                const contrib = {};
                const running = {};
                let prevVal = baseResult.northStarValue;
                order.forEach(leaf => {
                    running[leaf] = leafOverrides[leaf];
                    const curVal = this.evaluateTree(running).northStarValue;
                    contrib[leaf] = curVal - prevVal;
                    prevVal = curVal;
                });
                return contrib;
            };

            const fwd = runOrder(activeLeaves);
            const rev = runOrder([...activeLeaves].reverse());

            const factors = [];
            activeLeaves.forEach(leaf => {
                const avgVal = (fwd[leaf] + rev[leaf]) / 2;
                if (Math.abs(avgVal) > 1e-4) {
                    factors.push({
                        name: leaf,
                        value: avgVal,
                        type: avgVal >= 0 ? 'positive' : 'negative'
                    });
                }
            });

            return {
                baseNorthStar: baseResult.northStarValue,
                finalNorthStar: finalResult.northStarValue,
                totalDelta,
                factors
            };
        }

        /**
         * 两组底层参数（如两个周期）之间的归因拆解：
         * 以 baseOverrides 为起点，按正序/逆序边际贡献取均值，拆解到各底层参数。
         */
        computeAttributionBetween(baseOverrides = {}, finalOverrides = {}) {
            const baseResult = this.evaluateTree(baseOverrides);
            const finalResult = this.evaluateTree(finalOverrides);
            const baseVals = this.getBaseValues();
            const leaves = this.getLeafColumns();
            const activeLeaves = leaves.filter(l => {
                const b = baseOverrides[l] !== undefined ? baseOverrides[l] : baseVals[l];
                const f = finalOverrides[l] !== undefined ? finalOverrides[l] : baseVals[l];
                return Math.abs((Number(f) || 0) - (Number(b) || 0)) > 1e-12;
            });

            const runOrder = (order) => {
                const contrib = {};
                const running = { ...baseOverrides };
                let prevVal = baseResult.northStarValue;
                order.forEach(leaf => {
                    running[leaf] = finalOverrides[leaf] !== undefined ? finalOverrides[leaf] : baseVals[leaf];
                    const curVal = this.evaluateTree(running).northStarValue;
                    contrib[leaf] = curVal - prevVal;
                    prevVal = curVal;
                });
                return contrib;
            };

            const fwd = runOrder(activeLeaves);
            const rev = runOrder([...activeLeaves].reverse());
            const factors = [];
            activeLeaves.forEach(leaf => {
                const avgVal = (fwd[leaf] + rev[leaf]) / 2;
                if (Math.abs(avgVal) > 1e-4) {
                    factors.push({ name: leaf, value: avgVal, type: avgVal >= 0 ? 'positive' : 'negative' });
                }
            });

            return {
                baseNorthStar: baseResult.northStarValue,
                finalNorthStar: finalResult.northStarValue,
                totalDelta: finalResult.northStarValue - baseResult.northStarValue,
                factors
            };
        }

        /**
         * 计算目标指标与其他数值列的皮尔逊相关系数（按绝对值降序）
         */
        computeCorrelations(targetCol) {
            const res = [];
            this.columns.forEach(c => {
                if (c.name === targetCol) return;
                const pairs = this.rawData
                    .filter(r => typeof r[targetCol] === 'number' && !isNaN(r[targetCol]) && typeof r[c.name] === 'number' && !isNaN(r[c.name]))
                    .map(r => [r[c.name], r[targetCol]]);
                const n = pairs.length;
                if (n < 3) {
                    res.push({ name: c.name, r: 0, absR: 0 });
                    return;
                }
                const mx = pairs.reduce((s, p) => s + p[0], 0) / n;
                const my = pairs.reduce((s, p) => s + p[1], 0) / n;
                let num = 0, dx = 0, dy = 0;
                pairs.forEach(([x, y]) => {
                    num += (x - mx) * (y - my);
                    dx += (x - mx) * (x - mx);
                    dy += (y - my) * (y - my);
                });
                const denom = Math.sqrt(dx * dy);
                const r = denom > 1e-12 ? num / denom : 0;
                res.push({ name: c.name, r, absR: Math.abs(r) });
            });
            res.sort((a, b) => b.absR - a.absR);
            return res;
        }

        /**
         * 全树历史回测校验：用每期真实底层输入通过混合树推演北极星，与历史真实值对比
         */
        evaluateBacktest() {
            const rootNode = this.nodes[this.northStarCol];
            if (!this.northStarCol || !rootNode || rootNode.type === 'leaf') {
                return { points: [], mape: 0, r2: 0, rmse: 0, validCount: 0 };
            }
            const leaves = this.getLeafColumns();
            if (leaves.length === 0) {
                return { points: [], mape: 0, r2: 0, rmse: 0, validCount: 0 };
            }

            const points = [];
            this.rawData.forEach((row, idx) => {
                const actual = row[this.northStarCol];
                if (typeof actual !== 'number' || isNaN(actual)) return;
                const overrides = {};
                leaves.forEach(l => {
                    // 底层叶子空值按 0 代入（业务场景中空值通常表示本期未发生该业务）
                    if (typeof row[l] === 'number' && !isNaN(row[l])) overrides[l] = row[l];
                    else overrides[l] = 0;
                });
                const predicted = this.evaluateTree(overrides, { perPeriod: true }).northStarValue;
                const label = (this.timeCol && row[this.timeCol] !== undefined && row[this.timeCol] !== '')
                    ? String(row[this.timeCol])
                    : `第${idx + 1}期`;
                points.push({ label, actual, predicted, error: predicted - actual });
            });

            const n = points.length;
            if (n === 0) return { points: [], mape: 0, r2: 0, rmse: 0, validCount: 0 };

            const meanAct = points.reduce((s, p) => s + p.actual, 0) / n;
            let ssTot = 0, ssRes = 0, apeSum = 0, apeCnt = 0;
            points.forEach(p => {
                ssTot += Math.pow(p.actual - meanAct, 2);
                ssRes += Math.pow(p.error, 2);
                if (Math.abs(p.actual) > 1e-6) {
                    apeSum += Math.abs(p.error / p.actual);
                    apeCnt++;
                }
            });
            const r2 = ssTot > 1e-12 ? Math.max(0, 1 - ssRes / ssTot) : 1;
            const rmse = Math.sqrt(ssRes / n);
            const mape = apeCnt > 0 ? (apeSum / apeCnt) * 100 : 0;
            return { points, mape, r2, rmse, validCount: n };
        }

        /**
         * 目标倒推 (Goal-Seek)：在合理边界内采用非线性混合二分迭代求解
         */
        solveGoalSeek(targetDelta, preferredLeaf = '', constraints = null) {
            const leaves = this.getLeafColumns().filter(l => !this._isLeafLocked(l, constraints));
            if (leaves.length === 0) {
                throw new Error('当前没有可调底层输入项（可能均已锁定），请先搭建指标树或解锁部分参数');
            }
            const baseVals = this.getBaseValues();
            const baseNS = this.evaluateTree({}).northStarValue;
            const targetNS = baseNS + targetDelta;

            let leafName = (preferredLeaf && leaves.includes(preferredLeaf)) ? preferredLeaf : '';
            if (!leafName) {
                let bestSlope = 0;
                leaves.forEach(leaf => {
                    const v0 = baseVals[leaf];
                    const dv = Math.abs(v0) > 1e-4 ? v0 * 0.05 : 1;
                    const ns1 = this.evaluateTree({ [leaf]: v0 + dv }).northStarValue;
                    const slope = (ns1 - baseNS) / dv;
                    if (Math.abs(slope) > Math.abs(bestSlope)) {
                        bestSlope = slope;
                        leafName = leaf;
                    }
                });
                if (!leafName || Math.abs(bestSlope) < 1e-8) {
                    throw new Error('未能找到对北极星有敏感影响的底层输入项，请检查树结构');
                }
            }

            const { baseVal, lo, hi } = this.getLeafBounds(leafName, baseVals, constraints);

            const evalAt = (x) => this.evaluateTree({ [leafName]: x }).northStarValue;
            const f = (x) => evalAt(x) - targetNS;

            // 在 [lo, hi] 采样找过零区间或最接近点
            const gridN = 32;
            let bestX = baseVal;
            let bestErr = Math.abs(f(baseVal));
            let bracket = null;
            let prevX = lo;
            let prevF = f(lo);
            if (Math.abs(prevF) < bestErr) { bestErr = Math.abs(prevF); bestX = lo; }

            for (let i = 1; i <= gridN; i++) {
                const curX = lo + (hi - lo) * (i / gridN);
                const curF = f(curX);
                if (Math.abs(curF) < bestErr) {
                    bestErr = Math.abs(curF);
                    bestX = curX;
                }
                if (!bracket && prevF * curF <= 0) {
                    bracket = [prevX, curX, prevF, curF];
                }
                prevX = curX;
                prevF = curF;
            }

            let solvedVal = bestX;
            let hitBound = false;
            if (bracket) {
                let [a, b, fa, fb] = bracket;
                for (let iter = 0; iter < 40; iter++) {
                    const mid = (a + b) / 2;
                    const fm = f(mid);
                    if (Math.abs(fm) < 1e-6 || Math.abs(b - a) < 1e-6) {
                        solvedVal = mid;
                        break;
                    }
                    if (fa * fm <= 0) {
                        b = mid;
                        fb = fm;
                    } else {
                        a = mid;
                        fa = fm;
                    }
                    solvedVal = (a + b) / 2;
                }
            } else {
                hitBound = true;
            }

            const roundSolved = (v) => Number(v.toFixed(Math.abs(v) < 10 ? 4 : 2));
            solvedVal = roundSolved(solvedVal);
            const achievedNS = evalAt(solvedVal);
            return {
                leafName,
                baseVal,
                solvedVal,
                baseNS,
                targetNS,
                achievedNS,
                achievedDelta: achievedNS - baseNS,
                hitBound,
                bounds: [roundSolved(lo), roundSolved(hi)]
            };
        }

        /**
         * 判断指标是否为成本/负向指标（优先读取节点显式配置 polarity，否则按名称启发式识别）
         */
        isNegativeMetric(colName) {
            const meta = this.metricMeta?.[colName];
            if (meta) {
                if (meta.polarity === 'negative') return true;
                if (meta.polarity === 'positive' || meta.polarity === 'neutral') return false;
            }
            const node = this.nodes[colName];
            if (node && node.polarity === 'negative') return true;
            if (node && (node.polarity === 'positive' || node.polarity === 'neutral')) return false;
            return /成本|费用|支出|油耗|损耗|亏损|调空|滞期|等货|等泊|cost|expense|fuel/i.test(String(colName || ''));
        }

        getMetricPolarity(colName) {
            const meta = this.metricMeta?.[colName];
            if (meta && (meta.polarity === 'positive' || meta.polarity === 'negative' || meta.polarity === 'neutral')) {
                return meta.polarity;
            }
            const node = this.nodes[colName];
            if (node && (node.polarity === 'positive' || node.polarity === 'negative' || node.polarity === 'neutral')) {
                return node.polarity;
            }
            return this.isNegativeMetric(colName) ? 'negative' : 'positive';
        }

        _isLeafLocked(leafName, constraints = null) {
            if (!constraints || !constraints.locked) return false;
            const locked = constraints.locked;
            if (Array.isArray(locked)) return locked.includes(leafName);
            if (locked instanceof Set) return locked.has(leafName);
            return !!locked[leafName];
        }

        /**
         * 目标值反推：直接设定北极星达标值，求解拆分项需达到的水平
         */
        solveGoalSeekToTarget(targetValue, preferredLeaf = '', constraints = null) {
            const baseNS = this.evaluateTree({}).northStarValue;
            return this.solveGoalSeek(targetValue - baseNS, preferredLeaf, constraints);
        }

        /**
         * 计算底层参数的可行区间（与基准值同口径，支持业务自定义上下限约束）。
         */
        getLeafBounds(leafName, baseVals = null, constraints = null) {
            const base = baseVals || this.getBaseValues();
            const baseVal = base[leafName] !== undefined ? base[leafName] : 0;
            const col = this.columns.find(c => c.name === leafName);
            const aggType = this.getAggType(leafName);
            const periodCount = Math.max(1, this.rawData.length || 1);
            const scale = aggType === 'mean' ? 1 : periodCount;
            let lo = col ? col.min * scale : baseVal * 0.5;
            let hi = col ? col.max * scale : baseVal * 1.5;
            if (col && col.dataMin >= 0) lo = Math.max(0, lo);
            if (hi <= lo) { lo = baseVal - 10; hi = baseVal + 10; }
            if (baseVal < lo) lo = baseVal * (baseVal > 0 ? 0.5 : 1.5);
            if (baseVal > hi) hi = baseVal * (baseVal > 0 ? 1.5 : 0.5);

            const custom = constraints && constraints.bounds && constraints.bounds[leafName];
            if (custom) {
                if (custom.min !== undefined && custom.min !== null && Number.isFinite(Number(custom.min))) {
                    lo = Number(custom.min);
                }
                if (custom.max !== undefined && custom.max !== null && Number.isFinite(Number(custom.max))) {
                    hi = Number(custom.max);
                }
                if (hi < lo) { const t = lo; lo = hi; hi = t; }
            }
            return { baseVal, lo, hi, col };
        }

        /**
         * 多参数组合达标：按“对北极星的最大潜在贡献”逐个分配缺口，
         * 每一步在可行区间内用二分法控制，避免越过目标。
         */
        solveCombinedGoalSeek(targetValue, maxLeaves = 6, constraints = null) {
            const leaves = this.getLeafColumns().filter(l => !this._isLeafLocked(l, constraints));
            const baseVals = this.getBaseValues();
            const baseNS = this.evaluateTree({}).northStarValue;
            const gap = targetValue - baseNS;
            // 收敛容差：按目标值的万分之一（约 0.01pp 量级）判定，避免因参数按“万元”取整
            // 导致的极微小残差（约 0.0001pp）反复触发多余的迭代轮次
            const tol = Math.max(1e-5, Math.abs(targetValue) * 1e-4);
            if (Math.abs(gap) < 1e-6) {
                return { baseNS, targetNS: targetValue, achievedNS: baseNS, gap, achievedDelta: 0, feasible: true, overrides: {}, steps: [] };
            }
            const desired = gap > 0 ? 1 : -1;

            // 基准点上的最大潜在贡献，选影响最大的若干参数参与组合
            const infos = leaves.map(leaf => {
                const b = this.getLeafBounds(leaf, baseVals, constraints);
                const baseVal = b.baseVal;
                const dv = Math.max(Math.abs(baseVal), Math.abs(b.hi - b.lo), 1) * 1e-4;
                const f1 = this.evaluateTree({ [leaf]: baseVal + dv }).northStarValue;
                const slope = (f1 - baseNS) / dv;
                const dir = slope * desired > 0 ? 1 : -1;
                const bound = dir > 0 ? b.hi : b.lo;
                const room = bound - baseVal;
                const potential = slope * room;
                return { leaf, baseVal, lo: b.lo, hi: b.hi, slope, dir, bound, room, potential };
            }).filter(x => isFinite(x.slope) && Math.abs(x.slope) > 1e-10 && x.dir * x.room > 1e-9 && x.potential * desired > 0)
              .sort((a, b) => Math.abs(b.potential) - Math.abs(a.potential));

            const selected = infos.slice(0, Math.max(1, maxLeaves));
            const overrides = {};
            selected.forEach(s => { overrides[s.leaf] = s.baseVal; });
            let currentNS = baseNS;
            const iterations = [];
            const fallbackSteps = [];

            // 按“剩余可贡献潜力”比例分配缺口，迭代收敛
            for (let iter = 0; iter < 15; iter++) {
                const remaining = targetValue - currentNS;
                if (Math.abs(remaining) <= tol) break;
                const dir = remaining > 0 ? 1 : -1;
                const locals = selected.map(s => {
                    const b = this.getLeafBounds(s.leaf, baseVals, constraints);
                    const cur = overrides[s.leaf] !== undefined ? overrides[s.leaf] : b.baseVal;
                    const dv = Math.max(Math.abs(cur), Math.abs(b.hi - b.lo), 1) * 1e-4;
                    const f1 = this.evaluateTree({ ...overrides, [s.leaf]: cur + dv }).northStarValue;
                    const slope = (f1 - currentNS) / dv;
                    const d = slope * dir > 0 ? 1 : -1;
                    const bound = d > 0 ? b.hi : b.lo;
                    const room = bound - cur;
                    const potential = slope * room;
                    return { ...s, lo: b.lo, hi: b.hi, cur, slope, dir: d, bound, room, potential };
                }).filter(x => isFinite(x.slope) && x.dir * x.room > 1e-9 && x.potential * dir > 0);
                const sumPotential = locals.reduce((s, x) => s + Math.abs(x.potential), 0);
                if (sumPotential <= 0) break;
                const beforeNS = currentNS;
                const allocations = locals.map(x => {
                    const share = Math.abs(x.potential) / sumPotential;
                    const desiredContribution = remaining * share;
                    let nextVal = x.cur + desiredContribution / x.slope;
                    nextVal = Math.min(x.hi, Math.max(x.lo, nextVal));
                    return {
                        leafName: x.leaf,
                        share,
                        potential: x.potential,
                        beforeVal: x.cur,
                        afterVal: Number(nextVal.toFixed(Math.abs(nextVal) < 10 ? 4 : 2)),
                        desiredContribution
                    };
                });
                allocations.forEach(a => { overrides[a.leafName] = a.afterVal; });
                currentNS = this.evaluateTree(overrides).northStarValue;
                iterations.push({
                    round: iter + 1,
                    beforeNS,
                    remainingBefore: remaining,
                    allocations,
                    afterNS: currentNS,
                    remainingAfter: targetValue - currentNS
                });
            }

            // 若比例分配仍差一点，用贪心补足剩余缺口
            let guard = 0;
            while (Math.abs(targetValue - currentNS) > tol && guard < leaves.length * 2) {
                guard++;
                const remaining = targetValue - currentNS;
                const dir = remaining > 0 ? 1 : -1;
                let best = null;
                leaves.forEach(leaf => {
                    const b = this.getLeafBounds(leaf, baseVals, constraints);
                    const cur = overrides[leaf] !== undefined ? overrides[leaf] : b.baseVal;
                    const dv = Math.max(Math.abs(cur), Math.abs(b.hi - b.lo), 1) * 1e-4;
                    const f1 = this.evaluateTree({ ...overrides, [leaf]: cur + dv }).northStarValue;
                    const slope = (f1 - currentNS) / dv;
                    const d = slope * dir > 0 ? 1 : -1;
                    const bound = d > 0 ? b.hi : b.lo;
                    const room = bound - cur;
                    const potential = slope * room;
                    if (!isFinite(slope) || d * room <= 1e-9 || potential * dir <= 0) return;
                    if (!best || Math.abs(potential) > Math.abs(best.potential)) best = { leaf, b, cur, slope, bound, room, potential };
                });
                if (!best) break;
                let moveTo = best.bound;
                if (Math.abs(best.potential) > Math.abs(remaining)) {
                    const fa = this.evaluateTree({ ...overrides, [best.leaf]: best.cur }).northStarValue - targetValue;
                    const fb = this.evaluateTree({ ...overrides, [best.leaf]: best.bound }).northStarValue - targetValue;
                    if (fa * fb <= 0) {
                        let a = best.cur, b = best.bound;
                        for (let k = 0; k < 40; k++) {
                            const mid = (a + b) / 2;
                            const fm = this.evaluateTree({ ...overrides, [best.leaf]: mid }).northStarValue - targetValue;
                            if (Math.abs(fm) < 1e-6 || Math.abs(b - a) < 1e-6) { moveTo = mid; break; }
                            if (fa * fm <= 0) b = mid; else a = mid;
                            moveTo = (a + b) / 2;
                        }
                    }
                }
                const beforeNS = currentNS;
                overrides[best.leaf] = Number(moveTo.toFixed(Math.abs(moveTo) < 10 ? 4 : 2));
                currentNS = this.evaluateTree(overrides).northStarValue;
                fallbackSteps.push({
                    leafName: best.leaf,
                    beforeNS,
                    remainingBefore: remaining,
                    movedTo: overrides[best.leaf],
                    afterNS: currentNS,
                    remainingAfter: targetValue - currentNS
                });
            }

            const achievedNS = currentNS;
            const feasible = Math.abs(achievedNS - targetValue) <= tol;
            const attr = this.computeAttribution(overrides);
            const factorMap = {};
            attr.factors.forEach(f => { factorMap[f.name] = f.value; });

            const steps = Object.keys(overrides).map(leaf => {
                const b = this.getLeafBounds(leaf, baseVals, constraints);
                const solvedVal = overrides[leaf];
                const change = solvedVal - b.baseVal;
                return {
                    leafName: leaf,
                    baseVal: b.baseVal,
                    solvedVal,
                    change,
                    changePct: Math.abs(b.baseVal) > 1e-6 ? (change / Math.abs(b.baseVal)) * 100 : null,
                    contribution: factorMap[leaf] || 0,
                    bounds: [
                        Number(b.lo.toFixed(Math.abs(b.lo) < 10 ? 4 : 2)),
                        Number(b.hi.toFixed(Math.abs(b.hi) < 10 ? 4 : 2))
                    ]
                };
            }).filter(s => Math.abs(s.change) > 1e-9).sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution));

            return {
                baseNS, targetNS: targetValue, achievedNS, gap,
                achievedDelta: achievedNS - baseNS, feasible, overrides, steps,
                remaining: targetValue - achievedNS,
                iterations, fallbackSteps,
                selection: selected.map(s => ({
                    leafName: s.leaf, baseVal: s.baseVal, lo: s.lo, hi: s.hi,
                    slope: s.slope, potential: s.potential
                }))
            };
        }

        /**
         * 批量目标反推：针对设定的北极星达标值，分别测算所有底层拆分项需要达到的水平
         */
        solveAllGoalSeekToTarget(targetValue, constraints = null) {
            const leaves = this.getLeafColumns().filter(l => !this._isLeafLocked(l, constraints));
            const baseVals = this.getBaseValues();
            const baseNS = this.evaluateTree({}).northStarValue;
            const results = [];

            leaves.forEach(leaf => {
                const v0 = baseVals[leaf];
                const dv = Math.abs(v0) > 1e-4 ? v0 * 0.05 : 1;
                const ns1 = this.evaluateTree({ [leaf]: v0 + dv }).northStarValue;
                const slope = (ns1 - baseNS) / dv;
                if (Math.abs(slope) < 1e-8) return;
                // 敏感度用「弹性」表示：北极星相对变化 ÷ 参数相对变化（无量纲，跨量纲可比）
                const elasticity = (Math.abs(baseNS) > 1e-9 && Math.abs(v0) > 1e-9)
                    ? ((ns1 - baseNS) / baseNS) / (dv / v0)
                    : slope;
                try {
                    const r = this.solveGoalSeekToTarget(targetValue, leaf, constraints);
                    const change = r.solvedVal - r.baseVal;
                    const changePct = Math.abs(r.baseVal) > 1e-6 ? (change / Math.abs(r.baseVal)) * 100 : 0;
                    results.push({
                        ...r,
                        change,
                        changePct,
                        sensitivity: elasticity,
                        reachable: !r.hitBound
                    });
                } catch (e) { /* skip */ }
            });

            const gap = targetValue - baseNS;
            results.forEach(r => {
                r.coverage = Math.abs(gap) > 1e-9 ? r.achievedDelta / gap : 0;
            });
            results.sort((a, b) => {
                if (a.reachable !== b.reachable) return a.reachable ? -1 : 1;
                // 不可达时优先展示“单项最大贡献覆盖率”更高的参数
                return (b.coverage || 0) - (a.coverage || 0) || Math.abs(a.changePct) - Math.abs(b.changePct);
            });
            return results;
        }

        /**
         * 强化版离线智能自动建树：
         * 1) 结合业务语义先验对候选因子排序；
         * 2) 探测二元/三元精确恒等式（含 ×100/×1000 等单位换算），并用前向逐步 OLS 还原多因子会计加减式（最多 6 项）；
         * 3) 无法精确表达时采用低共线性残差贪心选特征 + fitAuto 构建拟合节点，并向下递归展开（最多 3 层）。
         */
        autoSuggestTree(targetRoot = this.northStarCol) {
            const root = targetRoot || this.northStarCol;
            if (!root || !this.rawData || this.rawData.length === 0) {
                throw new Error('请先导入数据集后再自动搭建指标树');
            }
            const colNames = this.columns.map(c => c.name);
            const rows = this.rawData;
            const newNodes = {};
            colNames.forEach(c => { newNodes[c] = { type: 'leaf' }; });
            const formulasAdded = [];
            const fitsAdded = [];

            const isCloseSeries = (target, predFn, tol = 1e-4) => {
                let maxRel = 0;
                let valid = 0;
                for (let i = 0; i < rows.length; i++) {
                    const y = rows[i][target];
                    const p = predFn(rows[i]);
                    if (typeof y !== 'number' || !isFinite(y) || typeof p !== 'number' || !isFinite(p)) return false;
                    const denom = Math.max(Math.abs(y), 1);
                    const rel = Math.abs(y - p) / denom;
                    if (rel > maxRel) maxRel = rel;
                    if (maxRel > tol) return false;
                    valid++;
                }
                return valid >= Math.min(3, rows.length);
            };

            const pearsonVec = (xs, ys) => {
                const n = Math.min(xs.length, ys.length);
                if (n < 3) return 0;
                let mx = 0, my = 0;
                for (let i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
                mx /= n; my /= n;
                let num = 0, dx = 0, dy = 0;
                for (let i = 0; i < n; i++) {
                    const a = xs[i] - mx, b = ys[i] - my;
                    num += a * b; dx += a * a; dy += b * b;
                }
                return (dx > 1e-12 && dy > 1e-12) ? num / Math.sqrt(dx * dy) : 0;
            };

            const semanticScore = (target, cand) => {
                let s = 0;
                if (/净收益|净利润|结余|利润/.test(target)) {
                    if (/毛利|收入|营收/.test(cand)) s += 30;
                    if (/成本|费用|支出|营销|税|履约/.test(cand)) s += 25;
                } else if (/毛利/.test(target)) {
                    if (/GMV|收入|营收|毛利率|成本/.test(cand)) s += 30;
                } else if (/GMV|销售额|营收|营业收入/.test(target)) {
                    if (/访客|客流|流量|用户|销量|单价|客单价|转化率/.test(cand)) s += 30;
                } else if (/转化率|复购率|留存率/.test(target)) {
                    if (/营销|折扣|投入|触达|曝光|评分|满意/.test(cand)) s += 30;
                } else if (/总资产|净资产/.test(target)) {
                    if (/货币|应收|存货|固定|无形|资本|公积|利润/.test(cand)) s += 30;
                } else if (/ROE|净资产收益率/.test(target)) {
                    if (/净利率|周转率|权益乘数|净利润|净资产/.test(cand)) s += 35;
                }
                return s;
            };

            const rankCandidates = (target, excludeSet) => {
                const corrMap = {};
                this.computeCorrelations(target).forEach(c => { corrMap[c.name] = Math.abs(c.r); });
                return colNames
                    .filter(c => c !== target && !excludeSet.has(c))
                    .sort((a, b) => (semanticScore(target, b) + (corrMap[b] || 0) * 10) - (semanticScore(target, a) + (corrMap[a] || 0) * 10));
            };

            const findExactLinearFormula = (target, cands) => {
                const yVec = rows.map(r => Number(r[target]));
                if (yVec.some(v => !isFinite(v))) return null;
                const yScale = Math.max(1, ...yVec.map(v => Math.abs(v)));
                const UNIT_MULTS = [1, 10, 100, 1000, 10000, 0.1, 0.01, 0.001];

                const snapUnit = (w) => {
                    const sign = w >= 0 ? 1 : -1;
                    const aw = Math.abs(w);
                    for (const m of UNIT_MULTS) {
                        if (Math.abs(aw - m) / Math.max(m, 1e-9) <= 0.015) return sign * m;
                    }
                    return null;
                };

                const selected = [];
                let residual = yVec.slice();
                for (let step = 0; step < Math.min(6, cands.length); step++) {
                    let bestCol = null;
                    let bestAbsR = -1;
                    for (const c of cands) {
                        if (selected.includes(c)) continue;
                        const xVec = rows.map(r => Number(r[c]));
                        if (xVec.some(v => !isFinite(v))) continue;
                        const bonus = semanticScore(target, c) * 0.005;
                        const score = Math.abs(pearsonVec(residual, xVec)) + bonus;
                        if (score > bestAbsR) {
                            bestAbsR = score;
                            bestCol = c;
                        }
                    }
                    if (!bestCol) break;
                    selected.push(bestCol);
                    if (selected.length >= 2) {
                        try {
                            const fit = this.fitOLS(target, selected);
                            if (fit && fit.r2 >= 0.999 && Math.abs(fit.intercept || 0) <= yScale * 1e-3) {
                                const snapped = fit.weights.map(snapUnit);
                                if (snapped.every(v => v !== null)) {
                                    const terms = [];
                                    const usedDeps = [];
                                    snapped.forEach((coef, idx) => {
                                        const name = selected[idx];
                                        usedDeps.push(name);
                                        const absC = Math.abs(coef);
                                        const expr = absC === 1 ? name : (absC < 1 ? `${name}/${Math.round(1 / absC)}` : `${name}*${absC}`);
                                        if (terms.length === 0) terms.push(coef < 0 ? `-${expr}` : expr);
                                        else terms.push(coef < 0 ? `-${expr}` : `+${expr}`);
                                    });
                                    const formula = terms.join('');
                                    const predFn = (r) => usedDeps.reduce((acc, dep, i) => acc + snapped[i] * r[dep], 0);
                                    if (isCloseSeries(target, predFn, 2e-3)) {
                                        return { formula, deps: usedDeps };
                                    }
                                }
                            }
                            if (fit && Array.isArray(fit.predictions)) {
                                residual = yVec.map((y, i) => y - fit.predictions[i]);
                            }
                        } catch (_) { break; }
                    }
                }
                return null;
            };

            const findFormula = (target, excludeSet) => {
                const cands = rankCandidates(target, excludeSet);
                for (let i = 0; i < cands.length; i++) {
                    const a = cands[i];
                    for (let j = 0; j < cands.length; j++) {
                        if (i === j) continue;
                        const b = cands[j];
                        if (isCloseSeries(target, r => r[a] - r[b])) return { formula: `${a}-${b}`, deps: [a, b] };
                        if (i < j && isCloseSeries(target, r => r[a] + r[b])) return { formula: `${a}+${b}`, deps: [a, b] };
                        if (i < j && isCloseSeries(target, r => r[a] * r[b])) return { formula: `${a}*${b}`, deps: [a, b] };
                        if (isCloseSeries(target, r => Math.abs(r[b]) > 1e-9 ? r[a] / r[b] : NaN)) return { formula: `${a}/${b}`, deps: [a, b] };
                    }
                }
                const ranked = cands.slice(0, 12);
                for (let i = 0; i < ranked.length; i++) {
                    const a = ranked[i];
                    for (let j = i + 1; j < ranked.length; j++) {
                        const b = ranked[j];
                        for (let k = j + 1; k < ranked.length; k++) {
                            const c = ranked[k];
                            if (isCloseSeries(target, r => r[a] * r[b] * r[c])) return { formula: `${a}*${b}*${c}`, deps: [a, b, c] };
                            if (isCloseSeries(target, r => r[a] + r[b] + r[c])) return { formula: `${a}+${b}+${c}`, deps: [a, b, c] };
                        }
                    }
                }
                for (let i = 0; i < ranked.length; i++) {
                    const a = ranked[i];
                    for (let j = 0; j < ranked.length; j++) {
                        if (i === j) continue;
                        const b = ranked[j];
                        for (let k = j + 1; k < ranked.length; k++) {
                            if (k === i) continue;
                            const c = ranked[k];
                            if (isCloseSeries(target, r => r[a] - r[b] - r[c])) return { formula: `${a}-${b}-${c}`, deps: [a, b, c] };
                        }
                    }
                }
                return findExactLinearFormula(target, cands);
            };

            const selectLowCollinearFeatures = (target, excludeSet, maxFeats = 4) => {
                const cands = rankCandidates(target, excludeSet);
                const yVec = rows.map(r => Number(r[target]));
                const chosen = [];
                let residual = yVec.slice();
                for (let step = 0; step < maxFeats; step++) {
                    let best = null;
                    let bestScore = -1;
                    for (const c of cands) {
                        if (chosen.includes(c)) continue;
                        const xVec = rows.map(r => Number(r[c]));
                        if (xVec.some(v => !isFinite(v))) continue;
                        const rRes = Math.abs(pearsonVec(residual, xVec));
                        if (step === 0 && rRes < 0.35) continue;
                        if (step > 0 && rRes < 0.22) continue;
                        const collinear = chosen.some(prev => {
                            const pVec = rows.map(r => Number(r[prev]));
                            return Math.abs(pearsonVec(xVec, pVec)) >= 0.92;
                        });
                        if (collinear) continue;
                        const score = rRes + semanticScore(target, c) * 0.003;
                        if (score > bestScore) { bestScore = score; best = c; }
                    }
                    if (!best) break;
                    chosen.push(best);
                    try {
                        const fit = this.fitOLS(target, chosen);
                        if (fit && Array.isArray(fit.predictions)) {
                            residual = yVec.map((y, i) => y - fit.predictions[i]);
                        }
                    } catch (_) {}
                }
                return chosen;
            };

            const visited = new Set();
            const tryExpand = (col, depth) => {
                if (depth > 3 || visited.has(col)) return;
                visited.add(col);
                const hit = findFormula(col, visited);
                if (hit) {
                    newNodes[col] = { type: 'formula', formula: hit.formula, polarity: this.getMetricPolarity(col) };
                    formulasAdded.push({ col, formula: hit.formula });
                    hit.deps.forEach(d => tryExpand(d, depth + 1));
                    return;
                }
                if (depth <= 2) {
                    const feats = selectLowCollinearFeatures(col, visited, 4);
                    if (feats.length > 0) {
                        try {
                            const fit = this.fitAuto(col, feats);
                            if (fit && (depth === 0 || fit.r2 >= 0.78)) {
                                newNodes[col] = { type: 'fitted', fit, polarity: this.getMetricPolarity(col) };
                                fitsAdded.push({ col, fitType: fit.fitType, r2: fit.r2, equationStr: fit.equationStr });
                                feats.forEach(f => tryExpand(f, depth + 1));
                            }
                        } catch (_) {}
                    }
                }
            };
            tryExpand(root, 0);

            return { nodes: newNodes, formulasAdded, fitsAdded, northStarCol: root };
        }

        /**
         * 生成标准空白/示范模板 CSV 文本（帮助用户快速了解导入格式）
         */
        generateTemplateCSV() {
            const lines = [
                '时间,北极星总利润,业务总收入,运营总成本,业务单价,业务量,市场景气度',
                '2026-01,120,520,400,52,10,80',
                '2026-02,138,560,422,56,10,85',
                '2026-03,110,495,385,55,9,75',
                '2026-04,155,605,450,55,11,92',
                '2026-05,142,580,438,58,10,88',
                '2026-06,168,648,480,54,12,96'
            ];
            return '\uFEFF' + lines.join('\n');
        }

        /**
         * 生成标准 JSON 模板文本
         */
        generateTemplateJSON() {
            const sample = [
                { "时间": "2026-01", "北极星总利润": 120, "业务总收入": 520, "运营总成本": 400, "业务单价": 52, "业务量": 10, "市场景气度": 80 },
                { "时间": "2026-02", "北极星总利润": 138, "业务总收入": 560, "运营总成本": 422, "业务单价": 56, "业务量": 10, "市场景气度": 85 },
                { "时间": "2026-03", "北极星总利润": 110, "业务总收入": 495, "运营总成本": 385, "业务单价": 55, "业务量": 9, "市场景气度": 75 },
                { "时间": "2026-04", "北极星总利润": 155, "业务总收入": 605, "运营总成本": 450, "业务单价": 55, "业务量": 11, "市场景气度": 92 },
                { "时间": "2026-05", "北极星总利润": 142, "业务总收入": 580, "运营总成本": 438, "业务单价": 58, "业务量": 10, "市场景气度": 88 },
                { "时间": "2026-06", "北极星总利润": 168, "业务总收入": 648, "运营总成本": 480, "业务单价": 54, "业务量": 12, "市场景气度": 96 }
            ];
            return JSON.stringify(sample, null, 2);
        }
    }

    global.UnifiedCausalEngine = UnifiedCausalEngine;

})(typeof window !== 'undefined' ? window : globalThis);
