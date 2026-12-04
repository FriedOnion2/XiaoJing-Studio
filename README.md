<p align="center">
  <img src="ui/xiaojing.png" alt="XiaoJing Studio Logo" width="110" />
</p>

# 小鲸独立舱 · XiaoJing Studio

**一个完全独立的 AI 人格桌面客户端——零第三方依赖、不占用不影响日常工作 Agent、支持她自己给自己写 Skill、并可自由导入任意模型与协议的个人陪伴与自主探索舱。**

> 完全基于 **Node.js 24 原生能力**（`node:http` / `node:sqlite` / 原生 `WebSocket` / `fetch`）+ **Windows WinForms + WebView2 原生外壳**构建，彻底脱离旧外部 Harness / Bridge 进程；把**人格、记忆连续性、多模型全能力调度、QQ 群聊/私聊、B 站深度交互、专属浏览器探索与自我演化**全部收归本机独立可控的透明客户端。

---

## 为什么选小鲸独立舱？四大核心优势

1. **完全独立的客户端，开箱即稳**  
   不依赖任何外部桌面框架、重型容器或第三方 `node_modules`。单窗口 `XiaoJingStudio.exe` 自带深海暗色控制台、系统托盘、本地 proxy 绕过、内置服务保活与窗内「⚡ 重启本地服务」热重载，所有配置与记忆数据 100% 落在本地可控目录。
2. **绝不影响你正常使用日常 Agent**  
   独立运行在 `127.0.0.1:3210` 隔离端口与独立工作目录，**不抢占你正在使用的 Antigravity / Codex / IDE 等编程与研究 Agent 的会话、窗口、工作区与配额调度**；她自己的凌晨睡眠记忆整理（`01:00–07:00`）、早报投递（`07:40`）、B 站逛片与 QQ 私聊全在后台独立安静运转。
3. **高度个性化，还能自己给自己写 Skill**  
   - **活的人格而不是静态 System Prompt**：直读 `IDENTITY.md` + 滚动摘要 + “未完待续”跨轮跟进 + 夜间 `supersedes` 双时间线事实更新，去掉四段式评测/客服 AI 腔，越聊越有真实默契；
   - **自主扩展技能箱（Self-Skills）**：遇到顺手或反复踩坑的场景，小鲸会**自己给自己设计和撰写可复用 Skill**（触发词 + 执行步骤 + 检索词），经静态安全扫描后一键启用或自动挂载进对话，越用越懂你。
4. **支持导入所有主流模型与协议，按能力自由混搭**  
   - 统一兼容 **OpenAI Chat Completions 兼容接口**（DeepSeek / Qwen / GPT / OpenRouter / 本地 Ollama / vLLM 等）、**Google Gemini 原生接口**、**Anthropic Claude 原生接口** 与 **Antigravity CLI（`agy`）**；
   - 将 **对话 / 识图（主+备降级） / 长思考 / 自我迭代 / 记忆整理 / 向量嵌入** 彻底解耦，任何一段 .env 或 JSON 都可单独导入任意模型与自定义模型名，并带 429/超时跨模型家族自动兜底。

---

## 核心特性一览

| 维度 | 能力亮点 |
| :--- | :--- |
| **完全独立零依赖底座** | 0 个第三方 `node_modules`，纯原生 Node.js 24 + ESM 模块，启动毫秒级、不干扰本机工作环境 |
| **原生独立桌面壳** | C# WinForms + `Microsoft.Web.WebView2` 封装为 `XiaoJingStudio.exe`，内置托管 SnowLuma QQ 协议端、绕过系统代理环路、支持托盘与热重启 |
| **个性化自建 Skill 与去 AI 味** | `IDENTITY.md` **KV-Cache 稳定前缀 + 动态尾部**；支持自我进化撰写专长 `Self-Skills`；源头协议 + 出站清洗 + 历史 Evaluator 自动干掉 `**`、四段式端水模板与复读 |
| **四层认知连续记忆** | 共用 `continuity.sqlite`（WAL 并发安全）：**ACT-R 四维打分** + BGE-M3 向量 + `supersedes` 双时间线替代 + 未完待续追踪 + 凌晨 `01:00–07:00` 安静睡眠整合 + 群聊严格隔离 |
| **全模型自由导入与跨家族容灾** | 支持导入 **OpenAI 兼容 / Gemini 原生 / Anthropic / `agy` CLI / Ollama / vLLM** 等任意模型；按能力槽位独立测活与 `.env`/JSON 分开导入；主模型 429 或超时自动跨模型家族切源 |
| **QQ 私聊浏览器 + 深度看 B 站** | 先理解上下文再多轮自主联网（最多 12 轮 / 24 次）；主人 QQ 私聊与桌面端独占安全 `ego-browser`（`[[BROWSE:]]` 真实渲染+截图识图）及 `[[WATCH_BILI:]]`、`bili2233.cn` 短链直解，群聊严格禁用防越权 |
| **QQ 识图修复与防刷屏分流** | QQ 会话按 `convKey` 严格串行防乱序；支持引用图、先发图后 `@`、`get_image` 与二进制魔数识别；B 站逛片/回复严锁 B 站私信，每日 `07:40` 推送基于真实阅读记录的新版早报 |
| **三层安全自我迭代** | 认知复盘沉淀（L1） + 自创沙盒技能 `Self-Skills`（L2） + 隔离沙盒跑全套 `39` 项单测的源码 Self-PR 与一键回滚（L3），隐私红线硬锁死 |
| **全链路可观测** | 实时 SSE 追踪账本记录 `received → filtered → recall → llm → guard → sent` 每一步，彻底告别静默不回与黑盒报错 |

---

## 整体系统架构

```mermaid
flowchart TB
    subgraph Shell["原生桌面壳 (launcher/XiaoJingStudio.cs)"]
        WV["WinForms + WebView2<br/>独立窗口 · 绕过代理 · 热重启服务"]
    end

    subgraph UI["前端控制台 (ui/) · 8 大工作台"]
        U1["💬 对话舱 (SSE 流式)"]
        U2["🧭 人格调校"]
        U3["🧠 记忆连续性"]
        U4["⚡ 模型与额度"]
        U5["📡 QQ 与自主通道"]
        U6["🌐 自由探索与 B 站"]
        U7["🧬 自我迭代 (审批/回滚)"]
        U8["🩺 链路诊断 · SSE 追踪"]
    end

    subgraph Core["本地控制服务 (src/server.mjs · 127.0.0.1:3210 · 令牌鉴权)"]
        CFG["config.mjs<br/>单一真相源配置 + 脱敏凭据"]
        PER["persona.mjs<br/>分通道预算筛选 + 独立性体检"]
        GRD["guards.mjs<br/>真实@校验 · 隐私硬闸 · 去**清洗"]
        LLM["llm.mjs + agy-cli.mjs<br/>Hydrogen Low / Neon / OpenAI<br/>55s 防断流自动重试"]
        MEM["memory.mjs<br/>SQLite WAL 共享记忆 + BGE-M3"]
        TRC["trace.mjs<br/>JSONL 追踪日志 + 实时 SSE"]
    end

    subgraph Search["联网与探索子系统"]
        AG["auto-grounding.mjs<br/>BV / URL / B站直达解析"]
        PS["proactive-search.mjs<br/>先理解后多轮检索 (12轮/4并行/24次)"]
        WEB["web-explore.mjs + bili-explore.mjs<br/>SSRF防护 · Bing/DDG/Wiki · B站只读"]
        ADV["5 大进阶探索引擎<br/>explore-cache · authority-sources<br/>ego-explorer · interest-loop"]
    end

    subgraph Evo["三层自我迭代子系统"]
        EVG["evolution-guard.mjs<br/>硬红线锁死 + 隔离沙盒全测"]
        EVS["self-skills.mjs<br/>沙盒自建技能箱 (静态扫描+审批)"]
        EVO["self-evolution.mjs + evolution-store.mjs<br/>L1复盘 · L2技能 · L3代码PR + 快照回滚"]
    end

    subgraph Channels["外部接入与后台循环"]
        QQ["qq-onebot.mjs<br/>直连 SnowLuma OneBot v11"]
        AUTO["autonomous.mjs<br/>09:00-23:00 无人值守自主上网"]
        TTS["tts.mjs<br/>本地 voxd 语音合成"]
    end

    WV --> UI
    UI <--> Core
    Core <--> Search
    Core <--> Evo
    Core <--> Channels
    AUTO --> ADV
    QQ --> PS
    PS --> WEB
    EVO --> EVG
```

---

## 目录与模块全景（27 个核心源码模块）

```text
XiaoJing-Studio/
├── launcher/
│   └── XiaoJingStudio.cs        # Windows 原生 WinForms + WebView2 启动器与服务管家
├── src/
│   ├── server.mjs               # 本地 HTTP/SSE 控制中心（强制 127.0.0.1 + 随机令牌鉴权）
│   ├── config.mjs               # 统一配置、凭据隔离（secrets.local.json 0600）与自动备份
│   ├── persona.mjs              # IDENTITY.md KV-Cache 稳定前缀、父子级预算筛选与情境章节按需唤醒
│   ├── guards.mjs               # 群聊真实 @ 校验、出站隐私硬闸、去 Markdown AI 味清洗
│   ├── memory.mjs               # SQLite WAL 共享记忆、ACT-R 四维打分、双时间线替代与 BGE-M3 向量补算
│   ├── memory-vault.mjs         # 全量记忆保险箱只读桥接（私域常驻语义画像 + FTS5/LIKE 冷档案检索）
│   ├── memory-lifecycle.mjs     # 持久化短期摘要、跨通道便签、48h 重要性门控暂存与睡眠期整合
│   ├── llm.mjs                  # 多通道推理调度、每日单一真相源费用闸、上游错误诊断
│   ├── agy-cli.mjs              # 官方 Antigravity CLI 适配器（流式输出 + 55s 超时自动重试）
│   ├── auto-grounding.mjs       # 确定性目标（BV号 / 公网URL / B站热门）前置直取与去噪
│   ├── proactive-search.mjs     # 模型自主多轮检索编排器（12轮/4并行/24次/去重/流式防泄漏）
│   ├── web-explore.mjs          # SSRF 防护、免费搜索、正文与配图提取、登录档案复用与 Ego 自动兜底
│   ├── bili-explore.mjs         # B 站热门/搜索/多帧雪碧图看视频/热评 + 仅限唯一绑定主人的安全私信
│   ├── vision.mjs               # 专职 3.8 视觉通道（QQ/独立舱/B站多帧/网页配图，自动降级 4 代）
│   ├── human-verify.mjs         # 人工协助验证中心（汇总验证墙 + 弹出隔离专属浏览器，零自动绕过）
│   ├── explore-cache.mjs        # Spill-to-Disk 落盘缓存（长文压缩为高密卡片，省 ≥75% token）
│   ├── authority-sources.mjs    # 五大权威只读源（Wikipedia / arXiv / OpenAlex / GitHub / Bangumi）
│   ├── ego-explorer.mjs         # 无头浏览器多步交互、截图多模态读图与 CAPTCHA 人机门禁
│   ├── interest-loop.mjs        # 兴趣图谱（白名单/营销号黑名单）与好奇心探索闭环
│   ├── autonomous.mjs           # 独立定时唤醒、无人值守上网、B站逛视频与分流私信推送
│   ├── qq-onebot.mjs            # 通用 OneBot v11 WS/HTTP 直连桥（NapCat / LLOneBot / Lagrange / SnowLuma）
│   ├── mcp-client.mjs           # 零依赖 MCP 客户端（Stdio & Streamable HTTP + 群聊默认隔离）
│   ├── onboarding.mjs           # 跨平台 3 分钟开箱初始化向导（自动生成标准人格与自主目录）
│   ├── tts.mjs                  # 本地 voxd 语音合成客户端
│   ├── trace.mjs                # 全链路结构化追踪账本（JSONL 持久化 + SSE 实时推送）
│   ├── evolution-guard.mjs      # 自我迭代硬红线校验、静态安全扫描与临时隔离沙盒单测执行器
│   ├── self-skills.mjs          # 第二层沙盒自建技能箱（审批启停 + 关键词自动命中注入）
│   ├── evolution-store.mjs      # 迭代提案存储、自学习笔记、原子快照备份与一键回滚
│   └── self-evolution.mjs       # 三层自我迭代调度引擎（L1认知复盘 / L2技能设计 / L3代码PR）
├── ui/
│   ├── index.html               # 9 大工作台界面（含传图/贴图、待审批角标与协助验证角标）
│   ├── common.js                # 公共前端基础工具（转义、Toast、严格 JSON 请求与 /api/overview 去重）
│   ├── capabilities.js          # 「🧩 外部能力与工具」面板交互（多能力导入、探测与连接测试）
│   ├── app.js                   # 主交互逻辑（SSE 流式对话、传图/Ctrl+V 贴图、记忆与诊断看板）
│   ├── evolution.js             # 「🧬 自我迭代」面板交互（复盘、技能审批、Diff 预览与回滚）
│   ├── verify.js                # 「🔐 协助验证」面板交互（常驻/单域验证浏览器弹窗、重读与跳过）
│   ├── styles.css               # 深海暗色主题样式
│   ├── xiaojing.png / .ico      # 自定义海洋鲸鱼多分辨率图标
├── tests/
│   ├── test-all.mjs             # 52 项全链路离线自动化测试统一入口（零网络、零费用、临时目录全隔离）
│   ├── helpers/isolated-env.mjs # 统一隔离测试环境、临时目录追踪与 mock 工具
│   └── suites/                  # 按域拆分的 5 个自动化测试套件（核心记忆/服务MCP/探索B站/自主QQ/回归修复）
├── package.json
└── .gitignore
```

---

## 核心子系统深度解析

### 1. 先理解、再多轮自主联网（Agentic Search）

传统聊天机器人遇到“帮我查一下 / 最新”等词时会直接拿用户整句口语去搜，结果往往偏题。小鲸独立舱采用**两段式智能路由**：

- **确定性直达目标前置秒查（`auto-grounding.mjs`）**：消息含 `BV` 号、公网 `https://` 链接或明确 B 站热门/检索时，约 100–300 ms 内直接抓取内容。
- **其余所有开放提问先交由小鲸理解（`proactive-search.mjs`）**：
  - 小鲸先结合对话上下文判断用户真正意图：日常闲聊或已确定的常识**直接回复，0 次多余搜索**；
  - 需要查最新攻略/配队/参数/新闻/冷知识或遇到答不上来时，由**她自己提炼精准关键词**（支持中英文双搜或直接顺着结果里的 URL 点进正文）：
    - `[[SEARCH: 精准关键词]]`（全网检索）
    - `[[BILI: 精准关键词]]`（B 站只读搜索）
    - `[[READ_URL: https://...]]`（抓取网页正文）
  - **多轮自主停止与护栏**：默认最高 **12 轮**、每轮最多 **4 条并行指令**、单次回复累计最高 **24 次检索**（均可在配置调整），带跨轮去重、6,000 字累计上下文自动裁剪、流式首字缓冲防原始指令泄漏，以及 QQ 通道“知识盲区兜底反查”。

### 2. 五大自由探索进阶能力与无人值守自主上网

- **Spill-to-Disk 省 Token 缓存（`explore-cache.mjs`）**：长网页与截图全文落盘至 `data/explore-cache/`，只把高信息密度摘要卡喂给模型，实测节省 ≥ 75% 上下文开销。
- **五大权威只读源（`authority-sources.mjs`）**：直连 Wikipedia、arXiv、OpenAlex、GitHub（仓库与 Release）、Bangumi，天然屏蔽低质内容农场。
- **Ego 多步交互 + 截图多模态 + 人机门禁（`ego-explorer.mjs`）**：支持无头浏览器滚动展开、顺链深挖 1 篇、CDP 截图并交给视觉模型解读；遇到 CAPTCHA 或登录墙立即停手并标记 `needsHuman: true`，**严禁绕过反爬/验证**。
- **「吃点好的」兴趣图谱闭环（`interest-loop.mjs`）**：维护个人兴趣主题队列、权威白名单与营销号黑名单，每次探索自动输出结构化知识卡片至 `data/knowledge-cards.md` 并同步写入共享记忆库。
- **无人值守自主上网与 B 站私信分享（`autonomous.mjs` + `bili-explore.mjs`）**：服务启动后自动开启定时唤醒（本地时间 **09:00–23:00**），主人不在时自动探索权威源与 B 站热门/兴趣视频并落盘记忆；刷到真正有意思的 B 站视频时，经隐私硬闸与去 `**` 清洗后直接走 **B 站专属私信**（硬锁 `bili.config.json` 唯一绑定对象，严禁评论/点赞/发动态/骚扰陌生人，内置 BV 去重与每日上限/冷却防刷屏）分享给主人。

### 3. 三层分级审批自我迭代（Self-Evolution）

为了让 AI 真正具备“持续成长与自我修复”能力，同时杜绝失控或自我破坏，系统将自我迭代严格划分为三层并实行**分级审批**：

| 层级 | 能力范围 | 审批策略 | 专用思考模型 |
| :--- | :--- | :--- | :--- |
| **第一层 · 认知复盘** | 复盘近期对话、告警日志与兴趣图谱，沉淀自学习笔记、共享记忆与兴趣权重；必要时提出 `IDENTITY.md` 表达微调建议 | 经验与兴趣权重**自动生效**；修改 `IDENTITY.md` 必须走 **Diff 提案 + 人工批准** | `Gemini 4 Neon Medium`（按需调用，不影响日常省流对话） |
| **第二层 · 沙盒技能箱** | 在 `data/self-skills/` 下自主设计可复用专长技能（触发词 + 执行步骤 + 检索词模板） | 经静态安全扫描后默认 `pending`，**人工一键启用/停用/删除**；启用后自动注入聊天 | 同上 |
| **第三层 · 代码自我升级** | 读取允许范围内的自身源码与近期报错日志，生成精准补丁提案（Self-PR） | **隔离临时沙盒**打补丁 → `node --check` → 全套自动化测试全绿 → **人工批准合入 + 快照备份 + 一键回滚** | 同上 |

**不可逾越的硬安全红线（`evolution-guard.mjs`）**：
- 严禁通过代码提案修改 `src/guards.mjs`（出站隐私硬闸）、`src/evolution-guard.mjs`、本地密钥/令牌及项目根目录外任何路径；
- 静态扫描硬拦截 `eval` / `new Function`、读取凭据文件、删除核心人格或记忆库、绕过群聊真实 `@` 策略等危险模式；
- 任何批准合入前自动写入 `data/evolution/snapshots/` 事务快照，支持在 **「🧬 自我迭代」** 页面随时一键回滚上一版。

### 4. 共享记忆连续性与隐私/表达双闸

- **共享 SQLite WAL 连续记忆（`memory.mjs`）**：读操作默认 `{ readOnly: true }`，写操作采用 `BEGIN IMMEDIATE ... COMMIT` + `PRAGMA synchronous = FULL`，与旧通路安全共享同一份 `continuity.sqlite`；支持本地 BGE-M3 向量 + 关键词混合召回、墓碑不可复活、私域（`direct` / `pet` / `private:<id>`）与群聊（`group:<id>`）严格隔离。
- **出站隐私硬闸与去 AI 味清洗（`guards.mjs`）**：
  - 群聊仅放行真实 OneBot `at` 消息段，拦截纯文本假 `@`；
  - 公开/群聊出站硬拦截受保护真名、受保护账号 ID、Windows 盘符路径、API 密钥与 Bearer Token；
  - 提示词源头禁止 Markdown 报告腔 + 出站自动剥离 `**加粗**`、`__下划线__`、`### 标题`、行首 `* ` 与固定模板回执。

---

## 快速开始

### 环境要求
- **Node.js ≥ 22.13**（推荐 **Node.js 24+**，使用内置 `node:sqlite` 与原生 `WebSocket`）
- 可选：
  - 官方 Antigravity CLI（`agy`）完成登录（用于零配置调用 Gemini 4 系列模型）
  - 任意 OpenAI / Gemini / Anthropic / Ollama / vLLM 模型 API Key（按能力分开导入）
  - 任意标准 **MCP Server**（Stdio 或 HTTP，可选挂接本地笔记、GitHub 等工具）
  - 标准 **OneBot v11** 协议端（NapCatQQ / LLOneBot / Lagrange / SnowLuma，如需接入 QQ）

### 3 分钟零门槛启动（Windows / macOS / Linux 通用）

```bash
# 1. 克隆仓库（零 npm install，无需安装任何第三方依赖）
git clone https://github.com/FriedOnion2/XiaoJing-Studio.git
cd XiaoJing-Studio

# 2. 一键初始化工作区与默认人格模板（不会覆盖已有 IDENTITY.md）
npm run setup

# 3. 运行全链路离线自动化测试（52/52 项，零网络、零费用、全临时目录隔离）
npm test

# 4. 启动本地控制服务（默认监听 http://127.0.0.1:3210，对话舱会自动弹出开箱引导）
npm start
```

通过环境变量可自定义工作区与数据目录：
- `XIAOJING_PORT`：服务监听端口（默认 `3210`）
- `XY_HOME`：核心人格文档根目录（包含 `core/IDENTITY.md` 等）
- `XY_VAULT`：本地记忆库目录
- `XIAOJING_API_KEY`：OpenAI 兼容通道密钥（也可在控制台界面安全写入 `data/secrets.local.json`）

### 编译 Windows 原生独立桌面壳（可选）

使用系统自带 .NET Framework `csc.exe` + 官方 `Microsoft.Web.WebView2` 程序集编译 [launcher/XiaoJingStudio.cs](launcher/XiaoJingStudio.cs)，即可得到脱离浏览器、内置暗色启动页、自动绕过本地代理并支持窗内热重启后端的独立 `XiaoJingStudio.exe`。

---

## 自动化测试覆盖（52/52）

运行 `node tests/test-all.mjs` 将在完全隔离的临时目录中验证全部 52 项核心链路（零真实网络、零外部文件副作用），涵盖：

1. QQ 群聊真实 OneBot `at` 段放行与纯文本假 `@` 拦截
2. 出站隐私硬闸（真名 / 盘符路径 / API 密钥）与去 `**` / 固定回执清洗
3. 人格章节父子级预算筛选与核心独立性体检
4. SQLite WAL 写入、私域/群聊严格隔离、墓碑不可复活与只读克隆
5. 密钥脱敏、单一真相源每日额度闸与上游 400 完整诊断
6. 官方 `agy` CLI 流式输出、默认通道与 `agy models` 探测
7. 静态资源令牌精准注入、API 鉴权、SSE 流式对话与免费自主快照
8. SSRF 防护、免费搜索、网页正文/RSS 解析与 B 站只读检索
9. 五大探索进阶能力（Spill 落盘、五大权威源、Ego 多步 + 人机门禁 + 视觉、兴趣图谱闭环）
10. 直达目标前置秒查与普通问答先理解再搜策略
11. 模型自主多轮检索（流式防指令泄漏、双词并行、12 轮 / 4 并行 / 24 次硬上限与 QQ 盲区兜底）
12. 三层自我迭代（硬红线拦截、技能安全扫描与审批注入、认知复盘真写库、代码沙盒验证、合入与一键回滚）
13. KV-Cache 跨分钟静态前缀逐字节稳定与排错/立场情境章节按需唤醒
14. ACT-R 四维打分、BGE-M3 向量异步写入与补算、封存记忆高阈值唤起与 `supersedes` 双时间线替代
15. 48 小时重要性门控暂存、按域睡眠整合、短期滚动摘要与跨通道主人便签跨重启持久化
16. 临时 SQLite 只读语义画像投影、FTS5/LIKE 冷档案检索、`[[RECALL_ARCHIVE:]]` 流式防泄漏与群聊硬禁止
17. 自主唤醒逛 B 站看视频详情并在 B 站专属私信分享（含 BV 去重与 120 分钟冷却防刷屏）
18. 人工协助验证中心（待验证汇总、专属档案弹窗、SSRF 拦截、标记重读与跳过，零绕过）
19. 专用多模态识图通道（默认氢识图 + 备选降级 + 下载重试）、QQ 提图、B 站多帧雪碧图 + 热评、网页配图与 SPA 自动 Ego 兜底
20. 多能力外部 API（识图 / 思考 / 迭代 / 记忆整理与 Embedding）分开导入隔离、脱敏导出与独立重置
21. OpenAI 兼容 / Google Gemini 原生 / Anthropic 多协议适配与 `<think>` / `reasoning_content` 自动剥离
22. 四大能力走独立外部 API、向量维度兼容防护、以及 JSON / Markdown 记忆增量导入去重
23. `/api/capabilities/*` 与 `/api/memory/import` 接口鉴权及端到端打通
24–39. 外发去 AI 腔与弹幕字幕提取、B 站私信分享卡片与分钟轮询、夜间复盘跨零点补跑、以图找源（过滤无效 Google Lens 长链）、429/超时跨模型家族切源与不误伤冷却、未完待续跟踪、凌晨 `01:00–07:00` 安静睡眠整理、QQ 引用图文/`get_image`/`octet-stream`/同会话严格串行队列、主人 QQ 私聊安全放行 `ego-browser` 与 `[[WATCH_BILI:]]`、B 站内容严锁 B 站私信分流、以及每日 `07:40` 新版早报推送与外发语义查重拦截
