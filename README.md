<p align="center">
  <img src="ui/xiaojing.png" alt="XiaoJing Studio Logo" width="110" />
</p>

# 小鲸独立舱 · XiaoJing Studio

## v3.6.0 · 记得做到哪一步，也可以改主意

小鲸刚写完一段故事，工具额度用完了。下一次醒来，她能知道写入已经成功，上次还没看到返回结果。她可以先看一眼稿子，再决定接着写、就此收尾，或留到以后。

「小鲸的空间」会分别显示主动结项和未送达模型的工具结果。项目延期会保留待办。等待模型或工具时，如果你改了当前计划，旧指令会停下。详见[项目接续与收尾](docs/v3.6.0.md)。

## v3.5.1 · 读完以后，还可以再核对一遍

小鲸读过四段分镜，想按顺序再看一遍。以前她核对完第四段就可能被打断，连同一批里准备保存的下一步也没能留下。现在她可以继续读、保存想法或休息。持续在相同片段间循环时，系统仍会暂停。工具额度不变。

在「小鲸的空间」里，生活时间线可以看到指定重读和连续复核时又读到相同片段的次数。两种计数可能重叠。详见[复核与循环保护](docs/v3.5.1.md)。

## v3.5.0 · 再想起一件喜欢的事

昨天她好奇窗纸为什么透光，今天想试试用它做一盏灯。她可以记下这个联系，也可以先把它搁下。打开「小鲸的空间」，在「兴趣变化」里展开「回看变化与联系」，可以沿着时间看见她自己留下的问题、改变的想法和关联的作品。

- **自己选方向**。允许这次没有想搜索的主题。自动探索避开已搁置的话题、仍在冷却的候选和本地复盘建议。浏览和推荐不会替她表达喜欢。
- **从上次停下的地方继续**。同名活动用近期文件和短编号区分。她亲自写下的问题、尝试和下一步与工具操作分开显示。展开项目可以查看旧稿清单。
- **知道手里是哪一稿**。关联作品时核对本轮的实际产物。以后查看记录时会提示同名文件是否改变。旧记录缺少版本信息时会明确说明。
- **让她按自己的节奏休息**。正常重启保留原定等待。生活时间线分别显示同页重读、重复查询、调用格式错误和未送达正文。她可以只阅读、暂时停下，或保留一份不打算分享的作品。
- **只发送选择分享的那一稿**。自主项目的分享跟随提交时的项目和收件人。已确认整段说明送达时，重试只补附件。发送故障会单独延后该稿，其他项目仍能继续。

查看[兴趣变化与项目续做](docs/v3.5.0.md)、[记忆选择与独立判断](docs/v3.4.0.md)、[经验学习](docs/v3.3.0.md)、[成长方向与验收方法](docs/growth-roadmap.md)、[续读书签](docs/v3.2.3.md)和[项目断点](docs/v3.2.0.md)。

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
