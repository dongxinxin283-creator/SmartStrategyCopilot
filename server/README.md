# 智策 Copilot · 后端数据库接口

零依赖后端（Node 24 内置 `node:sqlite` + `node:http`），用于把前端的数据集、指标体系、测算情景、报告**持久化到服务器**，方便后续接入。

## 启动

```bash
cd "智策 Copilot－应用成果"
node server/server.js
```

- 默认监听 `http://127.0.0.1:8080`（仅本机，安全）
- 如需内网共享：`HOST=0.0.0.0 node server/server.js`
- 改端口：`PORT=3000 node server/server.js`
- 数据默认存到 `server/data/zhice.db`（可用 `DATA_DIR=...` 指定）

启动后浏览器访问 `http://127.0.0.1:8080` 即是完整前端应用（静态托管）。

## 数据表结构

| 表 | 用途 | 关键字段 |
|---|---|---|
| `datasets` | 数据集 | id, name, headers(JSON), rows(JSON), time_col, north_star_col, column_meta(JSON), nodes(JSON) |
| `tree_schemes` | 指标体系 | id, dataset_id, name, mode, north_star_col, nodes(JSON) |
| `schemes` | 测算情景 | id, dataset_id, tree_scheme_id, overrides(JSON), result(JSON) |
| `reports` | 报告 | id, dataset_id, name, markdown, compare(JSON) |
| `workspace` | 工作区整体快照 | active_dataset_id, datasets(JSON) |
| `files` | 上传的原始文件元数据 | name, size, path, mime（文件本体存 `data/uploads/`） |
| `llm_config` | 大模型接口配置 | vendor, base_url, api_key, model, temperature |
| `analysis_runs` | 分析任务历史 | dataset_id, name, kind, result_summary(JSON) |

JSON 字段内部结构与前端 `localStorage` 里的数据集完全一致，可直接对接。

## 首次启动自动 seed 内置案例

`server.js` 启动时会调用 `seed.js`，把 3 个内置案例（杜邦分析 / 航线效益构成 / 航线效益拟合）写入数据库；已有数据则跳过。也可手动执行：

```bash
node server/seed.js
# 或 POST /api/seed
```

## REST API

### 健康检查
```
GET /api/health   →  { "ok": true, "db": "..." }
```

### 数据集
```
GET    /api/datasets          # 列表
GET    /api/datasets/:id      # 单个（含 rows）
POST   /api/datasets          # 新建/覆盖（按 id upsert）
DELETE /api/datasets/:id
```

### 指标体系 / 测算情景 / 报告（结构一致）
```
GET    /api/tree-schemes?dataset_id=xxx
POST   /api/tree-schemes
DELETE /api/tree-schemes/:id

GET    /api/schemes?dataset_id=xxx
POST   /api/schemes
DELETE /api/schemes/:id

GET    /api/reports?dataset_id=xxx
POST   /api/reports
DELETE /api/reports/:id
```

### 大模型配置 + 代理调用（前端已在用）
```
GET  /api/llm-config    # 读取后端保存的大模型配置
POST /api/llm-config    # 保存配置（vendor/base_url/api_key/model/temperature）
POST /api/llm/chat      # 后端代理调用 MaaS（Key 不出服务器），入参 { messages }
```

### 上传文件 + 分析任务记录
```
GET  /api/files              # 已上传文件列表
POST /api/files              # 上传原始文件（{ name, content: base64, mime }），存 data/uploads/
GET  /api/analysis-runs      # 分析任务历史
POST /api/analysis-runs      # 写入一条分析记录（{ datasetId, name, kind, summary }）
```

### 工作区整体同步（前端已在用）
```
GET  /api/state   →  { "activeDatasetId": "...", "datasets": [...], "updatedAt": "..." }
POST /api/state   →  写入 { activeDatasetId, datasets, updatedAt } 完整快照
```
前端 [js/app.js](../js/app.js) 已内置：后端可达时**自动同步**到该接口（顶栏显示「云端已连接」+「同步到库」按钮），不可达时自动回退本地 `localStorage`。

**离线/在线冲突处理**：本地与服务器各存一个 `updatedAt` 时间戳，加载时**谁新用谁**，并把较新的一方自动同步到另一方，避免静默丢数据。

### 示例：保存一个数据集
```bash
curl -X POST http://127.0.0.1:8080/api/datasets \
  -H "Content-Type: application/json" \
  -d '{"id":"ds_1","name":"航线效益构成（脱敏）","headers":["日期","航线效益"],"rows":[{"日期":"2026-01-01","航线效益":6359.57}],"timeCol":"日期","timeGrain":"day","northStarCol":"航线效益","columnMeta":{},"nodes":{}}'
```

## 前端如何对接（已实现）

前端 [js/app.js](../js/app.js) 已内置 `storage` 适配逻辑，无需手动改造：

- 启动时 `GET /api/health` 探测后端；
- 后端可达 → 自动从 `GET /api/state` 加载工作区，每次保存自动 `POST /api/state` 同步；
- 后端不可达 → 自动回退本地 `localStorage`（双击 `index.html` 照常可用）；
- 顶栏「云端已连接 / 本地模式」状态 pill +「同步到库」按钮可手动触发。

## 后续：接入外部业务数据库（预留）

当前接口已经足够支撑「存储导入数据 + 指标体系 + 报告」。后续若要**从真实业务库取数**，建议在 `server/server.js` 里新增数据源连接器，例如：

```
GET /api/datasource/preview?source=finance_benefit&date_start=...&date_end=...
```

后端用对应的数据库驱动（如 `mysql2` / `pg` / `mssql`）查询业务表，把结果转成前端 `headers + rows` 结构返回，前端「导入」时直接消费即可——数据源连接信息只存在后端环境变量，不进前端、不泄漏。

> 接入真实业务库时，建议：① 只用脱敏/聚合口径；② 连接串走环境变量；③ 加查询白名单与速率限制。
