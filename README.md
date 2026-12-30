# 智策 Copilot

面向跨行业经营决策场景的 **多智能体（Multi-Agent）因果推演与决策助手**。

导入任意业务表格或选用内置行业模型后，智策 Copilot 通过 **4-Agent 协同流水线**（数据体检 → 语义建模与数学验真 → 推演反推 → 反思审计）自动构建可解释的北极星指标因果树，结合统计回归与 GBDT 机器学习拟合、受约束目标反推（Goal-Seek）与多步 Tool Calling，输出可追溯的分析结论与中英文执行摘要。

- **在线体验（GitHub Pages）**：`https://dongxinxin283-creator.github.io/SmartStrategyCopilot/`

## 核心特性

- **6 大行业领域 · 21 个示范模型**：覆盖 **财务管理、商业与营销、医疗与健康、教育与文创、航运与物流、运营与供应链**，涵盖纯公式、纯拟合与混合建模三种形态，支持按日 / 按周 / 按月多时间粒度。
- **4-Agent 协同与双轮防幻觉**：
  - **🔍 数据体检 Agent**：自动扫描样本量、波动率（CV）与特征多重共线性（VIF）；
  - **🌲 语义建模与验真 Agent**：大模型语义规划 + 确定性数学引擎全量验真（公式相对误差 > 2% 自动降级拟合）；
  - **⚡ 推演与反推决策 Agent**：敏感度杠杆排序 + 支持「刚性锁定与自定义上下限」的组合 Goal-Seek，支持一键应用至参数联动沙盘；
  - **🛡️ 反思与审计 Agent**：自动审查回测 MAPE、弱拟合节点与边界风险。
- **统计回归 + 机器学习混合引擎**：内置线性/多项式/幂律/指数/对数/岭回归及纯 JS **轻量梯度提升决策树（GBDT）**，按训练集/测试集 RMSE 与 AICc 公平选优。
- **多步 Tool Calling 与 MCP 协议**：内置 6 个可执行 Skill 工具，支持复合自然语言指令多步串联；后端提供标准 `/api/mcp/tools` 与 `/api/mcp/call` 协议端点。
- **中英文报告与双模式运行**：支持一键生成中文经营报告、英文执行摘要（EN Pitch Summary）及 PDF 导出；后端可达时同步 SQLite，离线双击 `index.html` 或静态托管亦可通过 `localStorage` 完整运行。

## 快速开始

需要 Node.js 22.5+（推荐 24，内置 `node:sqlite`）。

**Windows 一键启动：**

```bash
start.bat
```

**手动启动：**

```bash
node server/seed.js     # 首次：建库 + 写入 21 个内置案例
node server/server.js   # 启动服务，默认 127.0.0.1:8080
```

**运行自动化测试：**

```bash
node --test tests/engine.test.js tests/server.test.js tests/agent.test.js
```

也可直接访问纯静态版本或双击 `index.html`，首次打开将自动加载全部 21 个内置案例。

## 目录结构

```text
├── index.html          # 单页应用入口（首页 + 三栏空间玻璃工作台）
├── start.bat           # Windows 一键启动脚本
├── css/style.css       # 空间玻璃质感样式与响应式布局
├── js/
│   ├── engine.js       # 因果推演、GBDT/统计拟合、VIF 诊断与受约束 Goal-Seek 引擎
│   ├── aiAgent.js      # 4-Agent 协同流水线、多步 Tool Calling 与英文摘要生成
│   ├── agent/          # 39 条跨行业方法论知识库 + 大模型客户端
│   ├── cases.js        # 跨行业案例工厂与 18 个多粒度示范模型
│   ├── dupontCase.js   # 杜邦分析案例
│   ├── routeCases.js   # 航运与物流脱敏案例
│   └── app.js          # 主应用控制、ECharts 图表与状态同步
├── lib/                # 第三方库（ECharts、SheetJS）
├── server/             # 零依赖 Node.js 后端（HTTP + SQLite + MCP 端点 + Token 鉴权/审计/限流）
└── tests/              # node:test 引擎、智能体与服务端自动化测试套件
```

## 安全与环境变量（服务端部署）

在页面右上角「AI 配置」中填写兼容 OpenAI Chat Completions 接口的服务配置，Key 仅存服务器本地数据库，经 `/api/llm/chat` 代理转发。服务端支持以下可选环境变量：

- `HOST=0.0.0.0` / `PORT=8080`：监听地址与端口
- `ZHICE_API_TOKEN=...`：开启管理与写入接口（含 MCP 调用、数仓同步）的 Bearer / `X-Api-Token` 鉴权
- `ZHICE_LLM_DAILY_LIMIT=100`：限制每日大模型代理调用次数上限
- `DATA_DIR=...`：自定义 SQLite 数据与上传文件存储目录
