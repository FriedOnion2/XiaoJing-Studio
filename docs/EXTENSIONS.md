# 进阶与可选扩展指南 · XiaoJing Studio

> 本指南汇总所有**非必需、按需开启**的本地或外部扩展能力。核心云端聊天、SQLite 连续记忆、多引擎联网搜索与三层自我迭代**无需安装以下任何扩展**即可开箱运行。

---

## 1. 语义向量检索 (`memory_embed`)

默认安装未检测到本地 `127.0.0.1:8098` 向量服务时，会自动处于 **关键词检索模式（`keyword_actr`）**，零报错且响应毫秒级。如需开启语义混合召回，可在 **「⚡ 模型与额度」→「🧭 记忆向量 Embedding」** 中任选一种方式：

1. **云端 Embedding 一键预设（推荐 · 免本地 GPU）**
   - **SiliconFlow**：`https://api.siliconflow.cn/v1` · 模型 `BAAI/bge-m3`（1024 维）
   - **OpenAI**：`https://api.openai.com/v1` · 模型 `text-embedding-3-small`（1536 维）
   - **Google Gemini**：`https://generativelanguage.googleapis.com/v1beta/openai` · 模型 `text-embedding-004`（768 维）
   - 贴入对应 API Key 点保存，再点 **「🧪 测连通」** 验证维度。
2. **本地 Ollama / llama.cpp (`8098`)**
   - **Ollama**：点 `🏠 Ollama (bge-m3)` 预设（`http://127.0.0.1:11434/v1`，需先 `ollama pull bge-m3`）。
   - **llama-server (BGE-M3)**：监听 `http://127.0.0.1:8098`，切换接入方式为 `本机 BGE-M3 (8098)` 即可。
3. **更换 Embedding 模型或维度**
   - 前往 **「🧠 记忆连续性」** 点击 **「🧹 清理旧维度并重建」**，会自动清除旧维度的残留向量并按新模型维度重新补算，**绝不会修改或删除任何记忆原文**。

---

## 2. 语音朗读与 TTS (`browser` / `openai-speech` / `voxd`)

在 **「📡 QQ 与自主通道」→「语音朗读与合成」** 中提供三种模式：
- **浏览器原生 (`browser`)**：零配置、零算力，调用系统 `speechSynthesis` 朗读并同步触发立绘舞台说话动画。
- **云端 `/v1/audio/speech` (`openai-speech`)**：兼容 OpenAI / 中转 TTS 接口，音频按内容 SHA-1 缓存到 `data/voice-cache/`。
- **本机 `voxd` (`voxd`)**：直连 `http://127.0.0.1:8765`，支持指定角色音色与离线合成。

---

## 3. QQ OneBot v11 接入 (NapCat / LLOneBot / Lagrange / SnowLuma)

1. 自行部署任意兼容 **OneBot v11** 的协议端（推荐 [NapCatQQ](https://github.com/NapNeko/NapCatQQ) / LLOneBot / Lagrange），开启正向 WebSocket（如 `ws://127.0.0.1:3001`）与 HTTP API（如 `http://127.0.0.1:3000`）。
2. 在 **「📡 QQ 与自主通道」** 展开 **「可选扩展：QQ OneBot 接入配置」**，填入 WS/HTTP 地址、Token、主人 QQ 号与允许的群号列表，保存后点击 **「启动独立 QQ 桥」**。
3. 内置安全护栏与群聊能力：
   - 群聊优先响应真实 OneBot `at` 消息段，同时支持纯文本精准 `@机器人昵称/别名`（自动兼容去首尾 emoji，消息含真实 `@他人` 时严格排除防误触）；
   - 支持群静默滑窗与成员印象卡、引用消息上下文召回、同图识图缓存复用、以及主人私聊触发白名单群主动发言；
   - 群聊出站强制拦截真名、本地盘符路径与 API Key，并严格隔离私域记忆与冷档案。

---

## 4. Ego 专属浏览器、B 站只读探索与自主循环

- **Ego Lite / 本地 Chrome / Edge 无头渲染**：配置后支持多步滚屏、SPA 页面截图识图、Google Lens 以图找源，以及遇 CAPTCHA/登录墙时暂停并交由 **「🔐 协助验证」** 人工处理（绝不绕过人机验证）。
- **B 站只读探索**：无需登录即可搜索、查 BV 详情、抓弹幕/口播字幕与热门榜；如需看自己动态、解析 B 站私信分享卡或给绑定主人发私信，可使用 `node scripts/bili-qr-login.mjs` 扫码获取只读凭据。
- **MCP Server 工具扩展**：在 **「🌐 自由探索与 B 站」** 底部可挂载标准 Stdio / HTTP MCP Server，默认仅对桌面端与主人私聊开放。

---

## 5. 官方 Antigravity CLI (`agy`)

若本机已通过官方渠道安装并登录 `agy` CLI，程序启动初始化配置时会自动探测并将其保留为可用通道；未安装时默认自动引导使用任意云端 API Key，无需额外折腾。
