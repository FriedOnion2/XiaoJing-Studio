# 开源项目参考备忘（暂不实装，留作后续迭代参考）

> 记录日期：2026-12-26

## 1. AgentPaw (`rainruined/AgentPaw`)
- **定位**：Windows 桌面开发伴侣宠，专门盯 Claude Code / Codex / OpenCode 等本机编程 Agent。
- **可借鉴点**：把本机 Agent 的 Token 消耗、配额余量、久坐休息提醒自然揉进角色互动里。
- **与小鲸现状对接点**：`src/agent-watcher.mjs` 已有任务监听骨架，未来若需扩展可叠加配额/久坐提醒。

## 2. AILIS (`haowenGuo/AILIS`)
- **定位**：3D VRM 虚拟形象 + 长期记忆 + 通用 Agent Harness。
- **可借鉴点**：将“情感陪伴”与“受控执行本机文件整理/调研/写代码”统一在同一宿主壳下。
- **与小鲸现状对接点**：未来若需要放开受控本机任务执行（如文档整理/定向调研），可参考其沙盒 Harness 边界。

## 3. AniCompanion (`catsmice/AniCompanion`)
- **定位**：桌面 3D VRM 虚拟伙伴，深度联动本机开发 Agent。
- **可借鉴点**：语音口型同步 + 根据后台 Agent 状态（思考/写代码/报错/跑通）实时切换角色微表情与动作。
- **与小鲸现状对接点**：未来升级立绘/Live2D/VRM 舞台时可参考其状态驱动表情机。
