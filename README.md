<p align="center">
  <img src="ui/xiaojing.png" alt="XiaoJing Studio Logo" width="110" />
</p>

# 小鲸独立舱 · XiaoJing Studio

## v3.4.0 · 什么时候值得提起一段记忆

“今天有点累。” 这时小鲸可以陪你歇一会儿。换成“今天有点累，还记得我们上次选了什么封面吗”，她就有理由找回那次共同的选择。

- 置顶记忆参与检索，进入对话前按话题和说话人再筛选。可以明确追问、同时问两件事，也可以让一个话题就此打住。
- 认知摘要区分对方的陈述、已有记录和小鲸自己的倾向。你的喜好与她的选择可以并存。修改或撤回经验后，旧判断停止参与自动回想。
- 人格预览展示候选和保留数量。手动测试不会增加记忆热度。对话中只统计完整送入成功请求的记忆，同一轮只计一次。
- 「小鲸的空间」展示兴趣、判断、作品与项目进度。她可以沿着已保存的断点继续，也可以暂停。自主分享默认只发文字，选了附件才会核对内容并尝试发送。

查看[本次更新和验证范围](docs/v3.4.0.md)、[经验学习](docs/v3.3.0.md)、[成长方向与验收方法](docs/growth-roadmap.md)、[续读书签](docs/v3.2.3.md)和[项目断点](docs/v3.2.0.md)。

XiaoJing Studio 是一个本地运行的 AI 伴侣客户端，支持 Windows 桌面和浏览器。可以接入云端模型，无需本地显卡。Windows 桌面使用 WebView2，服务使用 Node.js 和 SQLite。

> 人格、手记和项目记录保存在本机。使用外部模型时，参与生成的对话、召回片段和工具结果会随请求发给所选服务。请根据内容选择合适的服务。

---

## 连接云端模型

只需要 **Node.js ≥ 22.13**（推荐 **Node.js 24+**）和 **任意 1 个云端模型 API Key**（DeepSeek / 通义千问 / OpenRouter / Google Gemini / Anthropic Claude 等），**无需安装本地模型、Python 或额外依赖**。

### 方式 A：Windows 桌面版（免编译 · 推荐）
1. 前往仓库 **[Releases](https://github.com/FriedOnion2/XiaoJing-Studio/releases)** 下载最新 `XiaoJingStudio-win-x64.zip`（由 GitHub Actions 自动编译打包）。
2. 解压后确保本机已安装 [Node.js 24+](https://nodejs.org)，双击 **`XiaoJingStudio.exe`**。
3. 在弹出的**开箱引导栏**点击 DeepSeek / 通义千问 / OpenRouter / Gemini / Claude 模板，贴入 1 个 API Key 点 **「✨ 一键配置并开聊」** 即可。

### 方式 B：源码启动（Windows / macOS / Linux 通用）

```bash
# 1. 克隆仓库并安装图像处理依赖
git clone https://github.com/FriedOnion2/XiaoJing-Studio.git
cd XiaoJing-Studio
npm install --omit=dev

# 2. 初始化工作区与默认人格（不会覆盖已有 IDENTITY.md）
npm run setup

# 3. 运行全部离线自动化测试（零网络、零费用、临时目录隔离）
npm test

# 4. 启动本地服务并浏览器打开 http://127.0.0.1:3210
npm start
```

---

## 从哪里开始

| 想做的事 | 可以使用的功能 |
| --- | --- |
| 和小鲸聊天 | 独立聊天、可打断的语音通话、桌面浮窗、QQ 私聊和群聊。私聊和群聊各自使用获准的记忆范围。 |
| 了解她为什么想起某件事 | 在记忆页查看检索候选，在人格页输入相同问题比较筛选结果。支持本地关键词检索，以及可选的向量检索和知识图谱。 |
| 看她自己在做什么 | 在空间页查看兴趣变化、成长手记、创作版本、项目断点和自然唤醒记录。她可以重访旧问题，也可以改变想法。 |
| 共同创作 | 通过书桌和已授权技能制作作品。可以查看不同版本和评审依据，分别保留双方的选择。 |
| 使用视觉与声音 | 按需配置看视频、语音识别、朗读、屏幕伴随和正在播放的媒体信息。使用前检查内容将交给哪个服务。 |
| 调整模型与权限 | 可分别设置聊天、思考、视觉等通道。支持多家模型接口和本机已配置的 Antigravity CLI。工具、后台任务及自主活动按设置开放。 |

本地控制台默认监听 `127.0.0.1`，请求需要本机令牌。使用云端生成、联网检索、QQ、B 站或外接工具时，所选内容会离开本机。导出角色包或分享作品前请复查内容。

## 开发与验收

以下命令用于源码版。功能测试使用临时目录，伴侣评估单独运行。

```bash
npm test
node tests/companion-eval/runner.mjs
```

已配置 Antigravity CLI 时，可以自选以下试验。它们会调用外部服务并消耗额度，使用临时目录和虚构样本。判断试验打印原回答供人工阅读，同一问题的措辞可能不同。

```bash
node tests/selection-live.mjs --live
node tests/judgment-live.mjs --live
node tests/growth-live.mjs --live
node tests/continuity-live.mjs --live --long
```

---

## 进阶与可选扩展（按需启用）

QQ、本地情感 TTS/ASR、本地向量/整理模型、Ego 浏览器、B 站探索与 MCP 均为**可选扩展**（未启用时自动折叠且不报错）。完整指南见 **[进阶与可选扩展指南 (docs/EXTENSIONS.md)](docs/EXTENSIONS.md)**：

- **本地向量与离线整理模型**：支持 SiliconFlow / OpenAI / Gemini 或本地 `llama-server`（推荐 `Qwen3-Embedding-0.6B` on `8098` + 按需 `Qwen3-14B` on `8097`）
- **情感韵律语音（TTS）与耳麦转写（ASR）**：支持浏览器原生朗读、云端 `/v1/audio/speech` 或本地情感 TTS（如 `8095`）+ 本机 `FunASR-Nano` (`8096`)
- **QQ 群聊与私聊接入**：直连 **NapCatQQ / LLOneBot / Lagrange / SnowLuma**（OneBot v11），支持精准 `@` 识别、群静默滑窗、表情包/配图/语音条与主人私聊情绪同步
- **Ego 浏览器、B 站探索与 MCP**：多步截图识图、Google Lens 以图找源、B 站私信轮询（附 `scripts/bili-qr-login.mjs`）、人工协助验证中心与标准 Stdio / HTTP MCP Server

---

## 常用环境变量（可选）

- `XIAOJING_PORT`：服务监听端口（默认 `3210`）
- `XIAOJING_APP_DIR`：自定义 Windows 启动器加载的应用根目录
- `XY_HOME`：自定义人格与自主目录（包含 `core/IDENTITY.md` 等）
- `XY_VAULT`：自定义冷档案记忆库目录（`memory.db`）
- `XIAOJING_API_KEY`：默认 OpenAI 兼容通道密钥（也可直接在控制台写入 `data/secrets.local.json`）

---

## 目录结构

```text
XiaoJing-Studio/
├── .github/workflows/release.yml   # Windows Runner 自动测试 + 编译 WebView2 Release
├── docs/EXTENSIONS.md              # 可选扩展进阶指南（QQ / TTS / Qwen3 / Ego / MCP）
├── launcher/                       # Windows WinForms + WebView2 桌面外壳与打包脚本
├── scripts/                        # 辅助工具脚本（如 B 站扫码登录 bili-qr-login.mjs）
├── src/                            # ESM 核心源码（情绪/记忆v2/看视频/伴随/自进化）
├── ui/                             # 深海月光玻璃控制台与水晶桌宠浮窗 3.0（原生 HTML/CSS/JS）
├── tests/                          # 功能测试、伴侣评估与可选模型试验
└── package.json
```
