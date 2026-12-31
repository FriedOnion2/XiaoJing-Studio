<p align="center">
  <img src="ui/xiaojing.png" alt="XiaoJing Studio Logo" width="110" />
</p>

# 小鲸独立舱 · XiaoJing Studio

## v3.2.3 · 读到哪儿，就从哪儿接着读

小鲸可以在下次打开同一个项目时接着读长稿。她也能回到原处核对，或者先记下问题，改天再来。改稿后，旧书签会自动失效。

- 在「小鲸的空间」查看近期兴趣、判断修订和项目断点。生活时间线会标出阅读次数、重读次数，以及有多少次自动续页来自上次唤醒。
- 创作展柜分别保留你和小鲸的选择。小鲸可以决定是否分享，留给自己的文字和作品不会自动排入补发队列。
- 自主项目可以回想一条相关手记。在「QQ 与自主通道」的自主参数中可以关闭。
- 阅读[这次更新](docs/v3.2.3.md)、[项目上下文与休息间隔](docs/v3.2.1.md)、[连续行动与自主成长](docs/v3.2.0.md)和[成长手记](docs/v3.1.0.md)。

XiaoJing Studio 是一个本地运行的 AI 伴侣客户端，支持 Windows 桌面和浏览器。可以接入云端模型，无需本地显卡。Windows 桌面使用 WebView2，服务使用 Node.js 和 SQLite。

> 人格、手记和项目记录保存在本机。使用外部模型时，参与生成的对话、召回片段和工具结果会随请求发给所选服务。请根据内容选择合适的服务。

---

## 3 分钟纯云端极简启动

只需要 **Node.js ≥ 22.13**（推荐 **Node.js 24+**）和 **任意 1 个云端模型 API Key**（DeepSeek / 通义千问 / OpenRouter / Google Gemini / Anthropic Claude 等），**无需安装本地模型、Python 或额外依赖**。

### 方式 A：Windows 桌面版（免编译 · 推荐）
1. 前往仓库 **[Releases](https://github.com/FriedOnion2/XiaoJing-Studio/releases)** 下载最新 `XiaoJingStudio-win-x64.zip`（由 GitHub Actions 自动编译打包，源码仓保持零二进制）。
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

## 核心能力全景（v1.1.0）

| 模块 | 当前能力 |
| :--- | :--- |
| **自主情绪主权与前沿人格引擎** | **情绪主权交还 AI 本人**（`[[MOOD: 心情 \| 原因]]` 自主内省驱动，零外部硬规则强迫），结合连续 **PAD 情感向量**（正负平衡 14 维全光谱，含生闷气/炸毛烦躁/沮丧低落/吃醋/心疼等真实情绪与哄好顺毛机制）、**Homeostasis 指数回归**、**前瞻记忆与情景事件跟进（`[[INTENT:...]]`）**、**4 维内在驱力仲裁**、**观点演化（Belief Revision）**与**睡眠期离线预计算（Sleep-Time Compute）** |
| **前沿记忆架构 v2 + 自主翻库/钉共识** | 基于 `node:sqlite` WAL 的四层连续记忆，融合 **ACT-R + 3-hop PPR 多跳图谱联想**、**SimpleMem 绝对时间消歧**、**A-MEM 卡片盒双向演化**、**Agent Zero 双时间线**与 **MIRIX 视频资源记忆**；支持 Letta 风格 **`[[RECALL: 关键词]]` 自主翻库**、**`[[MEMO: 标题 \| 结论]]` 主动钉入高信任记忆**与**代词追问上下文补全召回**；默认关键词模式零门槛，可选接云端或本地 `Qwen3-Embedding-0.6B` / `Qwen3-14B` |
| **免提连麦、监工陪跑与角色灵魂包** | 支持**免提实时语音通话（支持 Barge-in 随时打断）**、**本机 AI Agent 监工陪跑**（追踪 Codex / Claude Code / Antigravity / Cursor 运行时长并在完工时主动冒泡提醒）、**角色灵魂包 `.xjpack` 一键脱敏导出/自动备份导入**（自动剥离密钥、受保护 ID/真名与本机路径） |
| **真·看视频与多模态伴随** | 支持 B 站/本地视频 **FFmpeg 3×3 关键帧分镜 + 真实时长校准 + 本机 ASR 分段转写**（解决长视频截断黑块），真正看懂画面与口播；支持「一起看」屏幕+系统音频伴随（内置 **screenpipe 风格隐私窗硬拦截**，密码库/支付/无痕窗口即刻销毁不送识图）与 **Windows Now-Playing 正在播放媒体零延迟感知** |
| **深海月光玻璃 UI 与水晶桌宠 3.0** | 全新 **Deep Abyssal Bioluminescence** 玻璃拟态视觉体系：全局氛围光随 14 种正负情绪自动变色、毛玻璃胶囊开关、侧边栏「情绪心率卡」、沉浸式立绘舞台（**WebAudio 实时振幅分析 + 7 柱声纹均衡器 + 情绪轨迹时间轴**）与 **伴侣浮窗 3.0 极简水晶桌宠折叠模式**（支持 `Alt+X` Win32 鼠标穿透） |
| **情感韵律 TTS 2.0 与多通道互通** | 支持按当前心情动态调节语速/音调的本地/云端 `/v1/audio/speech`（14 档大起伏韵律独立缓存），直连 **QQ OneBot v11**（主人私聊支持语音条 `record` 发送与失败自动文字降级、桌面与 QQ 共享同一套情绪与记忆）、**B 站防模板化私信分享**（6 模式轮换 + 飘移自检重写） |
| **多模型容灾与三层受控自进化** | 原生支持 OpenAI 兼容 / Gemini 原生 / Claude 原生 / Antigravity CLI，按聊天/思考/识图/记忆/自进化/写技能拆槽位，429 跨家族熔断秒切；支持夜间复盘（L1）、沙盒自建技能（L2）与白名单沙盒全测自动合入的**受控自愈（L3）**，配合 SHA-256 快照与看门狗热重启回滚 |
| **零外泄本地安全边界** | 仅监听 `127.0.0.1` + Host 回环校验 + 随机令牌鉴权；`secrets.local.json` (`0600`) 密钥隔离；私域与群聊记忆严格隔离；全链路 SSE 追踪账本可观测 |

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
├── tests/                          # 隔离临时目录离线自动化测试套件（100 项，npm test）
└── package.json
```
