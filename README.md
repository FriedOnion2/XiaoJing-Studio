<p align="center">
  <img src="ui/xiaojing.png" alt="XiaoJing Studio Logo" width="110" />
</p>

# 小鲸独立舱 · XiaoJing Studio

**一个零第三方依赖、无需本地显卡/本地模型、3 分钟凭 1 个云端 API Key 即可开箱运行的 AI 人格独立桌面客户端。**

> 基于 **Node.js 24 原生能力**（`node:http` / `node:sqlite` / `fetch` / 原生 `WebSocket`）+ **Windows WinForms WebView2** 构建：零 `node_modules`、全部配置与记忆 100% 保存在本地，彻底脱离重型宿主进程。

---

## 3 分钟纯云端极简启动

只需要 **Node.js ≥ 22.13**（推荐 **Node.js 24+**）和 **任意 1 个云端模型 API Key**（DeepSeek / 通义千问 / OpenRouter / Google Gemini / Anthropic Claude 等），**无需安装本地模型、Python 或额外依赖**。

### 方式 A：Windows 桌面版（免编译 · 推荐）
1. 前往仓库 **[Releases](https://github.com/FriedOnion2/XiaoJing-Studio/releases)** 下载最新 `XiaoJingStudio-win-x64.zip`（由 GitHub Actions 自动编译打包，源码仓保持零二进制）。
2. 解压后确保本机已安装 [Node.js 24+](https://nodejs.org)，双击 **`XiaoJingStudio.exe`**。
3. 在弹出的**开箱引导栏**点击 DeepSeek / 通义千问 / OpenRouter / Gemini / Claude 模板，贴入 1 个 API Key 点 **「✨ 一键配置并开聊」** 即可。

### 方式 B：源码启动（Windows / macOS / Linux 通用）

```bash
# 1. 克隆仓库（零 npm install，无需第三方 node_modules）
git clone https://github.com/FriedOnion2/XiaoJing-Studio.git
cd XiaoJing-Studio

# 2. 初始化工作区与默认人格（不会覆盖已有 IDENTITY.md）
npm run setup

# 3. 运行全部离线自动化测试（零网络、零费用、临时目录隔离）
npm test

# 4. 启动本地服务并浏览器打开 http://127.0.0.1:3210
npm start
```

---

## 开箱即用核心能力（零本地算力门槛）

| 模块 | 开箱体验（无需任何本地模型） |
| :--- | :--- |
| **多模型云端直连** | 原生支持 **OpenAI 兼容**（DeepSeek / Qwen / OpenRouter / 中转）、**Google Gemini 原生**、**Anthropic Claude 原生**；支持按识图 / 思考 / 迭代 / 记忆整理拆配不同模型与 429 自动兜底 |
| **SQLite 连续记忆** | 基于 `node:sqlite` WAL 的四层记忆与 ACT-R 召回；默认 **关键词检索模式（已就绪）** 零报错运行；可选在控制台一键填入 **SiliconFlow / OpenAI / Gemini** 云端 Embedding 开启语义召回 |
| **可选立绘与原生语音** | 默认不内置个人立绘资源，右侧立绘舞台完全可选：支持一键隐藏，也支持自由导入任意 **PNG / JPG / WebP / GIF / MP4 / WebM** 作为待机/说话立绘；勾选「语音朗读」即可直接用 **浏览器原生 `speechSynthesis`** 或云端 `/v1/audio/speech` 开口说话 |
| **先理解后联网** | 确定性 URL/BV 直取 + 模型自主多轮检索（Bing / DuckDuckGo / Wikipedia / arXiv / OpenAlex / GitHub / Bangumi）+ Spill 落盘省 ≥75% 上下文 |
| **去 AI 味与三层自进化** | `IDENTITY.md` KV-Cache 稳定前缀 + 出站清洗 Markdown/客服腔；支持认知复盘（L1）、沙盒自建技能 `Self-Skills`（L2）与沙盒单测 Self-PR + 回滚（L3） |
| **全链路可观测与安全** | 仅绑定 `127.0.0.1` + 随机令牌鉴权；`secrets.local.json` (`0600`) 密钥隔离；实时 SSE 追踪账本记录每步状态与完整上游诊断 |

---

## 进阶与可选扩展（按需启用）

QQ、本地语音、本地向量服务、Ego 浏览器等功能均为**可选扩展**（未启用时控制台自动折叠且不报错）。完整接入指南请参阅 **[进阶与可选扩展指南 (docs/EXTENSIONS.md)](docs/EXTENSIONS.md)**：

- **云端 / 本地语义向量（`memory_embed`）**：SiliconFlow 免费 `BAAI/bge-m3` / OpenAI / Gemini 一键预设、Ollama / 本地 `8098`、换维度安全清理重建向量
- **语音合成扩展**：浏览器原生朗读 / 云端 `/v1/audio/speech` / 本机 `voxd` (`8765`)
- **QQ 群聊与私聊接入**：对接 **NapCatQQ / LLOneBot / Lagrange / SnowLuma**（OneBot v11），真实 `@` 校验与群私域隔离
- **Ego 专属浏览器与 B 站探索**：多步截图识图、Google Lens、人工协助验证中心与 MCP Server 挂载
- **Antigravity CLI (`agy`)**：本机已登录 `agy` 时初始化自动识别保留，不影响既有工作环境

---

## 常用环境变量（可选）

- `XIAOJING_PORT`：服务监听端口（默认 `3210`）
- `XY_HOME`：自定义人格与自主目录（包含 `core/IDENTITY.md` 等）
- `XY_VAULT`：自定义冷档案记忆库目录
- `XIAOJING_API_KEY`：默认 OpenAI 兼容通道密钥（也可直接在控制台安全写入 `data/secrets.local.json`）

---

## 目录结构

```text
XiaoJing-Studio/
├── .github/workflows/release.yml   # Windows Runner 自动测试 + 编译 WebView2 Release
├── docs/EXTENSIONS.md              # 可选扩展进阶指南（QQ / voxd / BGE-M3 / Ego / MCP）
├── launcher/XiaoJingStudio.cs      # Windows WinForms + WebView2 桌面外壳源码
├── src/                            # 零第三方依赖 ESM 核心源码（服务/记忆/探索/自进化）
├── ui/                             # 深海暗色控制台前端（原生 HTML/CSS/JS + 立绘资产）
├── tests/                          # 隔离临时目录离线自动化测试套件（npm test）
└── package.json
```
