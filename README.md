# 智策 Copilot

招商轮船首届「海辽杯」AI 创新大赛参赛项目 —— 面向航运经营分析场景的 AI 决策助手。

导入业务数据后，智策 Copilot 可自动生成指标体系、进行情景测算与归因分析，并由 AI 智能体用自然语言解读结果、生成分析报告。

## 功能特性

- **数据导入**：支持 Excel/CSV 导入，也内置杜邦分析、航线效益构成、航线效益拟合等示例案例
- **指标体系**：以北极星指标为核心自动构建指标树，支持拖拽调整
- **情景测算**：基于指标树做多情景 What-if 测算，对比各情景对各指标的影响
- **可视化**：ECharts 图表联动展示趋势、构成与敏感性
- **AI 智能体**：
  - 本地知识库检索（模糊匹配 + 分词）回答业务问题，离线可用
  - 配置兼容 OpenAI 接口的大模型（如 MaaS 服务）后，支持流式对话与深度解读
- **报告生成**：一键生成 Markdown 分析报告，可导出
- **数据持久化**：后端可达时自动同步到服务器 SQLite；不可达时回退本地 localStorage，双击 `index.html` 也能离线使用

## 快速开始

需要 Node.js 22.5+（推荐 24，内置 `node:sqlite`）。

**Windows 一键启动：**

```
双击 start.bat
```

脚本会自动初始化数据库、写入内置案例并打开浏览器访问 `http://127.0.0.1:8080`。

**手动启动：**

```bash
node server/seed.js     # 首次：建库 + 写入内置案例
node server/server.js   # 启动服务，默认 127.0.0.1:8080
```

也可直接双击 `index.html`，以纯前端本地模式（localStorage）使用全部分析功能。

## 目录结构

```
├── index.html          # 单页应用入口
├── start.bat           # Windows 一键启动脚本
├── css/style.css       # 样式
├── js/
│   ├── app.js          # 主应用逻辑（导入、图表、报告、UI）
│   ├── engine.js       # 指标体系与情景测算引擎
│   ├── aiAgent.js      # AI 对话与提示词编排
│   ├── agent/          # 知识库检索 + 大模型客户端
│   └── *Case.js        # 内置示例案例数据
├── lib/                # 第三方库（ECharts、SheetJS）
└── server/             # 零依赖 Node.js 后端（HTTP + SQLite）
```

## AI 配置

在页面右上角「AI 配置」中填写大模型服务的 `base_url`、`api_key`、`model`（兼容 OpenAI Chat Completions 接口），配置可保存到后端，Key 只存服务器本地数据库，不写入前端代码。

## 后端接口

详见 [server/README.md](server/README.md)。

## 说明

- 项目中的业务数据均为脱敏示例数据
- 运行时数据库 `server/data/zhice.db` 由 `server/seed.js` 自动生成，不纳入版本控制
