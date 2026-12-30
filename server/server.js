'use strict';
// 智策 Copilot · 后端服务（HTTP + REST API + 静态托管，零 npm 依赖）
// 默认仅监听本机 127.0.0.1，避免局域网暴露；如需内网共享，启动时设 HOST=0.0.0.0
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { db, DATA_DIR } = require('./db');

const PORT = process.env.PORT || 8080;
const HOST = process.env.HOST || '127.0.0.1';
const ROOT = path.join(__dirname, '..');

function getApiToken() {
  return (process.env.ZHICE_API_TOKEN || '').trim();
}

function checkApiAuth(req) {
  const expected = getApiToken();
  if (!expected) return true;
  const auth = String(req.headers['authorization'] || '');
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const xToken = String(req.headers['x-api-token'] || '').trim();
  return bearer === expected || xToken === expected;
}

function writeAuditLog(action, target, req, detail = {}) {
  try {
    const id = 'al_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    const actor = (req && req.headers && (req.headers['x-actor'] || req.socket?.remoteAddress)) || 'local';
    db.prepare('INSERT INTO audit_logs (id, action, target, actor, detail, created_at) VALUES (?,?,?,?,?,?)')
      .run(id, action, target || '', String(actor), JSON.stringify(detail || {}), new Date().toISOString());
  } catch (e) { /* ignore audit write error */ }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv; charset=utf-8'
};

function json(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      chunks.push(c);
      size += c.length;
      if (size > 50 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); }
    });
    req.on('end', () => {
      try {
        const s = size ? Buffer.concat(chunks).toString('utf8') : '';
        resolve(s ? JSON.parse(s) : {});
      } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  const safe = pathname === '/' ? '/index.html' : pathname;
  const rel = path.normalize(safe).replace(/^[/\\]+/, '');
  const allowed = rel === 'index.html' || rel === 'favicon.ico' || /^(css|js|lib|assets)[/\\]/.test(rel);
  if (!allowed) { res.writeHead(403); return res.end('forbidden'); }
  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  });
}

function list(table, datasetId) {
  if (datasetId) return db.prepare(`SELECT * FROM ${table} WHERE dataset_id = ?`).all(datasetId);
  return db.prepare(`SELECT * FROM ${table}`).all();
}
function getById(table, id) {
  return db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
}
function delById(table, id) {
  return db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id).changes;
}
function parseCols(row, cols) {
  if (!row) return null;
  const o = { ...row };
  (cols || []).forEach(c => { if (o[c]) { try { o[c] = JSON.parse(o[c]); } catch (e) {} } });
  return o;
}

async function handleApi(req, res, pathname) {
  const seg = pathname.split('/').filter(Boolean);
  const resource = seg[1];
  const id = decodeURIComponent(seg[2] || '');
  const q = new URL(req.url, 'http://x').searchParams;

  if (req.method === 'GET' && pathname === '/api/health') return json(res, 200, { ok: true, db: require('./db').DB_PATH, authEnabled: !!getApiToken() });

  if (pathname === '/api/audit-logs' && req.method === 'GET') {
    if (!checkApiAuth(req)) return json(res, 401, { error: '未授权：缺少或无效的 API Token' });
    const limit = Math.min(200, Math.max(1, Number(q.get('limit')) || 50));
    const rows = db.prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ?').all(limit);
    return json(res, 200, rows.map(r => parseCols(r, ['detail'])));
  }

  // 工作区整体状态同步（前端 localStorage 的完整快照：activeDatasetId + datasets）
  if (pathname === '/api/state') {
    if (req.method === 'GET') {
      const row = db.prepare('SELECT * FROM workspace WHERE id = 1').get();
      let datasets = [];
      if (row && row.datasets) { try { datasets = JSON.parse(row.datasets); } catch (e) {} }
      return json(res, 200, { activeDatasetId: row ? row.active_dataset_id : null, datasets, updatedAt: row ? row.updated_at : null });
    }
    if (req.method === 'POST') {
      const b = await readBody(req);
      db.prepare(`INSERT INTO workspace (id, active_dataset_id, datasets, updated_at) VALUES (1, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET active_dataset_id=excluded.active_dataset_id, datasets=excluded.datasets, updated_at=excluded.updated_at`)
        .run(b.activeDatasetId || null, JSON.stringify(b.datasets || []), b.updatedAt || new Date().toISOString());
      return json(res, 200, { ok: true, synced: Array.isArray(b.datasets) ? b.datasets.length : 0 });
    }
  }

  if (resource === 'datasets') {
    if (req.method === 'GET' && id) {
      const row = getById('datasets', id);
      return json(res, row ? 200 : 404, parseCols(row, ['headers','rows','column_meta','nodes']) || { error: 'not found' });
    }
    if (req.method === 'GET') {
      const rows = list('datasets').map(r => parseCols(r, ['headers','rows','column_meta','nodes']));
      return json(res, 200, rows);
    }
    if (req.method === 'POST') {
      const b = await readBody(req);
      const stmt = db.prepare(`INSERT INTO datasets (id,name,headers,rows,time_col,time_grain,north_star_col,column_meta,nodes,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, headers=excluded.headers, rows=excluded.rows,
        time_col=excluded.time_col, time_grain=excluded.time_grain, north_star_col=excluded.north_star_col,
        column_meta=excluded.column_meta, nodes=excluded.nodes, updated_at=excluded.updated_at`);
      stmt.run(b.id, b.name, JSON.stringify(b.headers || []), JSON.stringify(b.rows || []), b.timeCol || null,
        b.timeGrain || null, b.northStarCol || null, JSON.stringify(b.columnMeta || {}), JSON.stringify(b.nodes || {}),
        b.updatedAt || new Date().toISOString());
      return json(res, 200, { ok: true, id: b.id });
    }
    if (req.method === 'DELETE' && id) return json(res, 200, { deleted: delById('datasets', id) });
  }

  const map = {
    'tree-schemes': { table: 'tree_schemes', jsonCols: ['nodes'], cols: ['id','dataset_id','name','mode','north_star_col','nodes','progress_idx','updated_at'] },
    'schemes': { table: 'schemes', jsonCols: ['overrides','result'], cols: ['id','dataset_id','tree_scheme_id','name','overrides','result','saved_at'] },
    'reports': { table: 'reports', jsonCols: ['compare'], cols: ['id','dataset_id','name','markdown','compare','created_at'] }
  };
  const conf = map[resource];
  if (conf) {
    if (req.method === 'GET' && id) {
      const row = getById(conf.table, id);
      return json(res, row ? 200 : 404, parseCols(row, conf.jsonCols) || { error: 'not found' });
    }
    if (req.method === 'GET') {
      const rows = list(conf.table, q.get('dataset_id') || undefined).map(r => parseCols(r, conf.jsonCols));
      return json(res, 200, rows);
    }
    if (req.method === 'POST') {
      const b = await readBody(req);
      const cols = conf.cols;
      const placeholders = cols.map(() => '?').join(',');
      const vals = cols.map(c => conf.jsonCols.includes(c) ? JSON.stringify(b[c] ?? null) : (b[c] ?? null));
      const upd = cols.map(c => `${c}=excluded.${c}`).join(',');
      db.prepare(`INSERT INTO ${conf.table} (${cols.join(',')}) VALUES (${placeholders}) ON CONFLICT(id) DO UPDATE SET ${upd}`).run(...vals);
      return json(res, 200, { ok: true, id: b.id });
    }
    if (req.method === 'DELETE' && id) return json(res, 200, { deleted: delById(conf.table, id) });
  }

  // LLM 配置（后端存储，前端不保存密钥到服务器以外）
  if (pathname === '/api/llm-config') {
    if (req.method === 'GET') {
      const row = db.prepare('SELECT * FROM llm_config WHERE id = 1').get();
      if (!row) return json(res, 200, {});
      const authed = checkApiAuth(req);
      const maskedKey = row.api_key ? ('***' + String(row.api_key).slice(-4)) : '';
      return json(res, 200, {
        vendor: row.vendor,
        base_url: row.base_url,
        api_key: authed ? row.api_key : maskedKey,
        has_api_key: !!row.api_key,
        model: row.model,
        temperature: row.temperature,
        reasoning_effort: row.reasoning_effort,
        timeout_seconds: row.timeout_seconds
      });
    }
    if (req.method === 'POST') {
      if (!checkApiAuth(req)) return json(res, 401, { error: '未授权：缺少或无效的 API Token' });
      const b = await readBody(req);
      db.prepare(`INSERT INTO llm_config (id, vendor, base_url, api_key, model, temperature, reasoning_effort, timeout_seconds, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET vendor=excluded.vendor, base_url=excluded.base_url, api_key=excluded.api_key, model=excluded.model, temperature=excluded.temperature, reasoning_effort=excluded.reasoning_effort, timeout_seconds=excluded.timeout_seconds, updated_at=excluded.updated_at`)
        .run(b.vendor || null, b.base_url || '', b.api_key || '', b.model || '', Number(b.temperature) || 0.2, b.reasoning_effort || null, Number(b.timeout_seconds) || 60, new Date().toISOString());
      writeAuditLog('llm_config_update', 'llm_config', req, { vendor: b.vendor || null, model: b.model || '' });
      return json(res, 200, { ok: true });
    }
  }

  // LLM 代理调用（后端转发到 MaaS，避免前端暴露 API Key，支持环境变量配额限流）
  if (pathname === '/api/llm/chat' && req.method === 'POST') {
    const dailyLimit = Number(process.env.ZHICE_LLM_DAILY_LIMIT) || 0;
    if (dailyLimit > 0) {
      const todayPrefix = new Date().toISOString().slice(0, 10);
      const cntRow = db.prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'llm_proxy_call' AND created_at LIKE ?").get(todayPrefix + '%');
      if (cntRow && cntRow.cnt >= dailyLimit) {
        return json(res, 429, { error: `已达今日大模型调用配额上限（${dailyLimit} 次/日），系统仍支持离线本地规则与数学引擎推理` });
      }
    }
    const cfg = db.prepare('SELECT * FROM llm_config WHERE id = 1').get();
    if (!cfg || !cfg.base_url || !cfg.api_key) return json(res, 400, { error: '尚未配置大模型接口' });
    const b = await readBody(req);
    const base = (cfg.base_url || '').trim().replace(/\/+$/, '');
    const payload = { model: cfg.model, messages: b.messages || [], temperature: cfg.temperature ?? 0.2, stream: false };
    if (cfg.reasoning_effort) payload.reasoning_effort = cfg.reasoning_effort;
    if (Array.isArray(b.tools) && b.tools.length > 0) payload.tools = b.tools;
    if (b.tool_choice !== undefined) payload.tool_choice = b.tool_choice;
    const controller = new AbortController();
    const timeoutMs = (Number(cfg.timeout_seconds) || 60) * 1000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const upstream = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.api_key },
      body: JSON.stringify(payload),
      signal: controller.signal
    }).finally(() => clearTimeout(timer));
    if (!upstream.ok) {
      const errText = await upstream.text();
      return json(res, upstream.status, { error: 'LLM 请求失败：' + errText.slice(0, 300) });
    }
    const data = await upstream.json();
    writeAuditLog('llm_proxy_call', cfg.model || 'llm', req, { dailyLimit: Number(process.env.ZHICE_LLM_DAILY_LIMIT) || 0 });
    return json(res, 200, data);
  }

  // 上传文件（原始 xlsx/csv 存磁盘，DB 只存元数据）
  if (pathname === '/api/files') {
    if (req.method === 'POST') {
      const b = await readBody(req);
      const id = 'f_' + Date.now();
      const buf = Buffer.from(b.content || '', 'base64');
      const safeName = (b.name || 'file').replace(/[\\/:*?"<>|]/g, '_');
      const rel = 'uploads/' + id + '_' + safeName;
      fs.writeFileSync(path.join(DATA_DIR, rel), buf);
      db.prepare('INSERT INTO files (id, name, size, path, mime, uploaded_at) VALUES (?,?,?,?,?,?)')
        .run(id, b.name || '', buf.length, rel, b.mime || '', new Date().toISOString());
      return json(res, 200, { ok: true, id, path: rel });
    }
    if (req.method === 'GET') {
      return json(res, 200, db.prepare('SELECT * FROM files ORDER BY uploaded_at DESC').all());
    }
  }

  // 分析任务记录（每次测算/报告生成写入历史）
  if (pathname === '/api/analysis-runs') {
    if (req.method === 'GET') {
      return json(res, 200, db.prepare('SELECT * FROM analysis_runs ORDER BY created_at DESC').all());
    }
    if (req.method === 'POST') {
      const b = await readBody(req);
      const id = b.id || 'ar_' + Date.now();
      db.prepare('INSERT INTO analysis_runs (id, dataset_id, name, kind, result_summary, created_at) VALUES (?,?,?,?,?,?)')
        .run(id, b.datasetId || null, b.name || '', b.kind || '', JSON.stringify(b.summary || {}), b.createdAt || new Date().toISOString());
      return json(res, 200, { ok: true, id });
    }
  }

  // AI 知识库（大模型问答 → 本地规则闭环，支持本地/云端双写）
  if (pathname === '/api/knowledge') {
    if (req.method === 'GET') {
      const rows = db.prepare('SELECT * FROM knowledge ORDER BY created_at DESC').all();
      return json(res, 200, rows.map(r => ({
        id: r.id, question: r.question, answer: r.answer, module: r.module,
        keywords: (() => { try { return JSON.parse(r.keywords || '[]'); } catch (e) { return []; } })(),
        source: r.source, createdAt: r.created_at
      })));
    }
    if (req.method === 'POST') {
      const b = await readBody(req);
      const entries = Array.isArray(b.entries) ? b.entries : (Array.isArray(b) ? b : [b]);
      const stmt = db.prepare(`INSERT INTO knowledge (id, question, answer, module, keywords, source, created_at) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET question=excluded.question, answer=excluded.answer, module=excluded.module, keywords=excluded.keywords, source=excluded.source, created_at=excluded.created_at`);
      let n = 0;
      for (const e of entries) {
        stmt.run(e.id, e.question || '', e.answer || '', e.module || 'general', JSON.stringify(e.keywords || []), e.source || 'llm', e.createdAt || new Date().toISOString());
        n++;
      }
      return json(res, 200, { ok: true, synced: n });
    }
  }
  if (resource === 'knowledge' && id && req.method === 'DELETE') {
    return json(res, 200, { deleted: delById('knowledge', id) });
  }
  if (pathname === '/api/knowledge/clear' && req.method === 'POST') {
    if (!checkApiAuth(req)) return json(res, 401, { error: '未授权：缺少或无效的 API Token' });
    db.prepare('DELETE FROM knowledge').run();
    writeAuditLog('knowledge_clear', 'knowledge', req);
    return json(res, 200, { ok: true });
  }

  // 预留外部数据库 / 数仓上游接入接口（支持 ETL / 只读适配器定时推送标准数据集）
  if (pathname === '/api/external/connectors' && req.method === 'GET') {
    return json(res, 200, {
      ok: true,
      connectors: [
        { type: 'database_sync_api', label: '外部数据库/数仓推送接口', method: 'POST', endpoint: '/api/external/sync-dataset', status: 'ready' },
        { type: 'excel_csv_upload', label: '本地 Excel / CSV 文件导入', status: 'ready' },
        { type: 'builtin_cases', label: '内置脱敏演示案例', status: 'ready' }
      ],
      schema: {
        name: '数据集名称（必填）',
        timeCol: '时间维度列名（可选，默认取首列）',
        timeGrain: '时间粒度：year|quarter|month|week|day|period（可选）',
        overwrite: '是否按同名覆盖更新已有数据集（默认 true，保留已有指标体系与报告）',
        source: '来源标识，如 mysql_dw / oracle_erp（可选）',
        rows: '[{ "期间": "2025-01", "指标A": 100, ... }]（必填非空数组）'
      }
    });
  }
  if (pathname === '/api/external/sync-dataset' && req.method === 'POST') {
    if (!checkApiAuth(req)) return json(res, 401, { error: '未授权：缺少或无效的 API Token' });
    const b = await readBody(req);
    const name = String(b.name || '').trim();
    if (!name) return json(res, 400, { error: '数据集名称 name 不能为空' });
    if (!Array.isArray(b.rows) || b.rows.length === 0) return json(res, 400, { error: 'rows 必须为非空数组' });

    const headers = Array.isArray(b.headers) && b.headers.length ? b.headers : Object.keys(b.rows[0] || {});
    const timeCol = b.timeCol || headers[0] || '';
    const timeGrain = b.timeGrain || 'period';
    const nowIso = new Date().toISOString();

    const row = db.prepare('SELECT * FROM workspace WHERE id = 1').get();
    let datasets = [];
    if (row && row.datasets) { try { datasets = JSON.parse(row.datasets); } catch (e) {} }

    const overwrite = b.overwrite !== false;
    const existIdx = overwrite ? datasets.findIndex(d => (d.name || '').trim() === name) : -1;
    let targetId;
    let action;

    if (existIdx >= 0) {
      const old = datasets[existIdx];
      targetId = old.id;
      datasets[existIdx] = {
        ...old,
        headers,
        rows: b.rows,
        timeCol,
        timeGrain,
        columnMeta: b.columnMeta || old.columnMeta || {},
        externalSource: b.source || old.externalSource || 'external_db',
        updatedAt: nowIso
      };
      action = 'updated';
    } else {
      targetId = 'ds_ext_' + Date.now();
      const defaultMeta = {};
      headers.forEach(h => {
        if (h !== timeCol) defaultMeta[h] = { direction: 'positive', agg: 'sum', unit: '' };
      });
      datasets.push({
        id: targetId,
        name,
        headers,
        rows: b.rows,
        timeCol,
        timeGrain,
        columnMeta: b.columnMeta || defaultMeta,
        treeSchemes: [],
        activeTreeSchemeId: null,
        schemes: [],
        savedReports: [],
        externalSource: b.source || 'external_db',
        updatedAt: nowIso
      });
      action = 'created';
    }

    const activeId = (row && row.active_dataset_id) || targetId;
    db.prepare(`INSERT INTO workspace (id, active_dataset_id, datasets, updated_at) VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET active_dataset_id=excluded.active_dataset_id, datasets=excluded.datasets, updated_at=excluded.updated_at`)
      .run(activeId, JSON.stringify(datasets), nowIso);

    writeAuditLog('external_dataset_sync', name, req, { action, id: targetId, rowCount: b.rows.length, source: b.source || 'external_db' });
    return json(res, 200, { ok: true, action, id: targetId, name, rowCount: b.rows.length, updatedAt: nowIso });
  }

  // 标准 MCP / Skill 工具协议接口（供外部 Agent / IDE 发现与调用）
  const MCP_TOOLS = [
    {
      name: 'zhice.workspace.list_datasets',
      description: '列出当前工作区所有已保存的数据集及其业务领域、时间粒度与北极星指标',
      inputSchema: { type: 'object', properties: {} }
    },
    {
      name: 'zhice.engine.evaluate_tree',
      description: '基于指定数据集与参数覆盖值，执行因果指标树拓扑求值',
      inputSchema: {
        type: 'object',
        properties: {
          datasetId: { type: 'string', description: '数据集 ID（可选，默认取当前激活数据集）' },
          overrides: { type: 'object', description: '底层参数覆盖键值，如 {"客单价": 120}' }
        }
      }
    },
    {
      name: 'zhice.engine.compute_vif',
      description: '计算指定特征列的多重共线性方差膨胀因子 (VIF)',
      inputSchema: {
        type: 'object',
        properties: {
          datasetId: { type: 'string' },
          featureCols: { type: 'array', items: { type: 'string' } }
        },
        required: ['featureCols']
      }
    },
    {
      name: 'zhice.engine.goal_seek',
      description: '针对北极星目标值执行多因子组合达标反推（支持锁定指标与自定义边界）',
      inputSchema: {
        type: 'object',
        properties: {
          datasetId: { type: 'string' },
          targetValue: { type: 'number' },
          constraints: { type: 'object' }
        },
        required: ['targetValue']
      }
    },
    {
      name: 'zhice.audit.recent_logs',
      description: '查询最近系统操作审计日志',
      inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } }
    }
  ];

  if (pathname === '/api/mcp/tools' && req.method === 'GET') {
    return json(res, 200, { protocol: 'mcp/1.0-lite', server: 'zhice-copilot-mcp', tools: MCP_TOOLS });
  }

  if (pathname === '/api/mcp/call' && req.method === 'POST') {
    if (!checkApiAuth(req)) return json(res, 401, { error: '未授权：缺少或无效的 API Token' });
    const b = await readBody(req);
    const toolName = String(b.name || '');
    const args = b.arguments || {};
    const wsRow = db.prepare('SELECT active_dataset_id, datasets FROM workspace WHERE id = 1').get();
    let dsList = [];
    if (wsRow && wsRow.datasets) { try { dsList = JSON.parse(wsRow.datasets); } catch (e) {} }

    if (toolName === 'zhice.workspace.list_datasets') {
      return json(res, 200, {
        ok: true,
        tool: toolName,
        result: dsList.map(d => ({
          id: d.id, name: d.name, category: d.category || '', timeGrain: d.timeGrain || 'month',
          northStarCol: d.northStarCol || '', rowCount: Array.isArray(d.rows) ? d.rows.length : 0
        }))
      });
    }
    if (toolName === 'zhice.audit.recent_logs') {
      const lim = Math.min(100, Math.max(1, Number(args.limit) || 20));
      const logs = db.prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ?').all(lim).map(r => parseCols(r, ['detail']));
      return json(res, 200, { ok: true, tool: toolName, result: logs });
    }

    const targetId = args.datasetId || (wsRow && wsRow.active_dataset_id);
    const ds = dsList.find(d => d.id === targetId) || dsList[0];
    if (!ds) return json(res, 404, { error: '未找到可用数据集' });

    require('../js/engine.js');
    const Engine = global.UnifiedCausalEngine;
    const eng = new Engine();
    eng.loadDataset(ds.headers || [], ds.rows || [], ds.timeCol, ds.timeGrain);
    eng.metricMeta = JSON.parse(JSON.stringify(ds.columnMeta || {}));
    const ts = (ds.treeSchemes || []).find(t => t.id === ds.activeTreeSchemeId) || (ds.treeSchemes || [])[0];
    eng.northStarCol = (ts && ts.northStarCol) || ds.northStarCol || '';
    eng.nodes = JSON.parse(JSON.stringify((ts && ts.nodes) || ds.nodes || {}));

    if (toolName === 'zhice.engine.evaluate_tree') {
      const evalRes = eng.evaluateTree(args.overrides || {});
      return json(res, 200, { ok: true, tool: toolName, dataset: ds.name, result: evalRes });
    }
    if (toolName === 'zhice.engine.compute_vif') {
      const vifs = eng.computeFeatureVIF(args.featureCols || []);
      return json(res, 200, { ok: true, tool: toolName, dataset: ds.name, result: vifs });
    }
    if (toolName === 'zhice.engine.goal_seek') {
      const gsRes = eng.solveCombinedGoalSeek(Number(args.targetValue), 6, args.constraints || null);
      writeAuditLog('mcp_goal_seek', ds.name, req, { targetValue: args.targetValue, feasible: gsRes.feasible });
      return json(res, 200, { ok: true, tool: toolName, dataset: ds.name, result: gsRes });
    }
    return json(res, 400, { error: '未知 MCP 工具: ' + toolName });
  }

  // 手动触发内置案例 seed
  if (pathname === '/api/seed' && req.method === 'POST') {
    if (!checkApiAuth(req)) return json(res, 401, { error: '未授权：缺少或无效的 API Token' });
    const { seed } = require('./seed');
    const n = seed();
    writeAuditLog('seed_run', 'datasets', req, { seeded: n });
    return json(res, 200, { ok: true, seeded: n });
  }

  return json(res, 404, { error: 'api not found' });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const pathname = decodeURIComponent(url.pathname);
  if (pathname.startsWith('/api/')) {
    handleApi(req, res, pathname).catch(e => json(res, 500, { error: e.message }));
  } else {
    serveStatic(req, res, pathname);
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    // 首次启动自动写入内置案例（已有数据则跳过），并自愈历史 UTF-8 分块损坏
    try {
      const seedMod = require('./seed');
      const healed = seedMod.healCorruptedData();
      if (healed > 0) console.log('已自愈 ' + healed + ' 个被 UTF-8 分块损坏的内置案例');
      const n = seedMod.seed();
      if (n > 0) console.log('已 seed ' + n + ' 个内置案例');
    } catch (e) { console.log('seed 跳过:', e.message); }
    console.log('智策 Copilot 服务已启动: http://' + HOST + ':' + PORT);
    console.log('数据库文件:', require('./db').DB_PATH);
  });
}

module.exports = { server, handleApi, checkApiAuth, writeAuditLog };
