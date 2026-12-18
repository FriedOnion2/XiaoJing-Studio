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

| 模块 | 当前能力（无需任何本地模型） |
| :--- | :--- |
| **多模型直连与容灾** | 原生支持 **OpenAI 兼容**（DeepSeek / Qwen / OpenRouter / 中转）、**Google Gemini 原生**、**Anthropic Claude 原生**；支持按 **主聊天 / 思考增强 / 视觉识图 / 记忆整理 / 自进化与写技能** 拆分独立模型槽位；主通道遇 `429`/限额自动跨模型家族切备选，冷却后自动回切 |
| **HippoRAG 2 双层记忆** | 基于 `node:sqlite` WAL 的四层连续记忆与 **ACT-R 召回 + 局部 3-hop PPR 多跳图谱联想**（进程内热缓存、实体规范化、离线 OpenIE 三元组与增量 BGE 同义词边）；内置**记忆代谢**（低信任语义去重、超龄零召回自动归档、高信任免疫）、**记忆演化时间线**与**热图谱→冷档案私域桥接**；默认关键词模式即开即用，可选一键接入云端或本地 Embedding |
| **桌面浮窗与伴随陪伴** | 支持独立透明置顶浮窗（`Alt+X` 鼠标穿透）与自由导入 **PNG / JPG / WebP / GIF / MP4 / WebM** 待机/说话立绘；内置**语音朗读**（浏览器原生 `speechSynthesis` / 云端 `/v1/audio/speech` / 本地 `voxd`）、**「一起看」**（屏幕视觉 + 系统音频伴随，私有截屏即阅即焚）、**自然语言定时提醒**与**自适应表情包库** |
| **先理解后联网与以图找源** | 确定性 URL / BV / `b23` 短链直取 + 模型自主多轮检索（Bing / DuckDuckGo / Wikipedia / arXiv / OpenAlex / GitHub / Bangumi）+ Spill 落盘省 ≥75% 上下文；支持**以图找源**（裁剪 + 原图双兜底 + Google Lens）、**主动找图配图**与同图识图缓存复用 |
| **去 AI 味与三层自进化** | `IDENTITY.md` KV-Cache 稳定前缀 + 出站清洗 Markdown/客服套话；支持夜间认知复盘（L1）、沙盒自建技能 `Self-Skills`（L2，独立模型槽位）、带红线校验/沙盒全测与自动回滚的 Self-PR & **受控自我修复**（L3，低风险解析白名单限额自动合入、其余人工审批，配合启动器看门狗热重启与启动失败自动回滚） |
| **全链路可观测与安全** | 仅绑定 `127.0.0.1` + Host 回环校验 + 随机令牌鉴权；`secrets.local.json` (`0600`) 密钥隔离；私域与群聊记忆严格隔离；实时 SSE 追踪账本记录每步调用与完整上游诊断 |

---

## 进阶与可选扩展（按需启用）

QQ、本地语音、本地向量/整理模型、Ego 浏览器、B 站探索等功能均为**可选扩展**（未启用时控制台自动折叠且不报错）。完整接入指南请参阅 **[进阶与可选扩展指南 (docs/EXTENSIONS.md)](docs/EXTENSIONS.md)**：

- **云端 / 本地语义向量（`memory_embed`）与整理模型**：支持 SiliconFlow `BAAI/bge-m3` / OpenAI / Gemini 一键预设、Ollama 或本地 `8098` 向量服务，支持换维度安全清理重建；记忆整理可配云端 API 或按需拉起本机 `8097`
- **语音合成扩展**：浏览器原生朗读 / 云端 `/v1/audio/speech` / 本机 `voxd` (`8765`)
- **QQ 群聊与私聊接入**：直连 **NapCatQQ / LLOneBot / Lagrange / SnowLuma**（OneBot v11），支持真实 `at` 段与纯文本精准 `@机器人昵称` 识别（排除 `@他人` 防误触）、群静默滑窗与成员印象卡、引用消息上下文召回、表情包/配图发送，以及主人私聊触发白名单群主动发言（严守群聊出站隐私闸）
- **Ego 专属浏览器、B 站探索与 MCP**：多步截图识图、Google Lens、B 站弹幕/口播字幕与私信轮询（附 `scripts/bili-qr-login.mjs` 扫码工具）、人工协助验证中心（绝不绕过人机验证）以及标准 Stdio / HTTP MCP Server 挂载
- **Antigravity CLI (`agy`)**：本机已登录 `agy` 时初始化自动识别保留，不影响既有工作环境

---

## 常用环境变量（可选）

- `XIAOJING_PORT`：服务监听端口（默认 `3210`）
- `XIAOJING_APP_DIR`：自定义 Windows 启动器加载的应用根目录
- `XY_HOME`：自定义人格与自主目录（包含 `core/IDENTITY.md` 等）
- `XY_VAULT`：自定义冷档案记忆库目录（`memory.db`）
- `XIAOJING_API_KEY`：默认 OpenAI 兼容通道密钥（也可直接在控制台安全写入 `data/secrets.local.json`）

---

## 目录结构

```text
XiaoJing-Studio/
├── .github/workflows/release.yml   # Windows Runner 自动测试 + 编译 WebView2 Release
├── docs/EXTENSIONS.md              # 可选扩展进阶指南（QQ / voxd / BGE-M3 / Ego / MCP）
├── launcher/                       # Windows WinForms + WebView2 桌面外壳与打包脚本
├── scripts/                        # 辅助工具脚本（如 B 站扫码登录 bili-qr-login.mjs）
├── src/                            # 零第三方依赖 ESM 核心源码（服务/routes/记忆图谱/伴随/探索/自进化）
├── ui/                             # 深海暗色控制台与透明置顶浮窗前端（原生 HTML/CSS/JS）
├── tests/                          # 隔离临时目录离线自动化测试套件（79 项，npm test）
└── package.json
```
