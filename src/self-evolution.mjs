/**
 * 小鲸三层自我迭代引擎（认知复盘 + 技能自扩展 + 代码 Self-PR 沙盒提案）。
 *
 * 分级审批原则：
 *   - 自动迭代（低风险）：复盘笔记 learnings.md、共享记忆沉淀、兴趣图谱主题/黑名单微调；
 *   - 沙盒测试 + 老爹一键批准（中高风险）：IDENTITY.md 成长提案、自建沙盒技能启用、客户端源码升级补丁。
 */
import fs from 'node:fs';
import path from 'node:path';
import { assertAllowedCodeTarget, verifyCodeProposalInSandbox } from './evolution-guard.mjs';
import { createEvolutionStore } from './evolution-store.mjs';
import { stripReasoningTags } from './api-adapters.mjs';
import { resolveRoleTarget } from './capability-router.mjs';

function extractJsonBlock(text) {
  const s = stripReasoningTags(text).text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  const candidate = fenced ? fenced[1].trim() : s;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('模型未返回有效 JSON 结构');
  return JSON.parse(candidate.slice(start, end + 1));
}

export function createSelfEvolutionEngine({
  appRoot,
  dataDir,
  configStore,
  personaEngine,
  memoryEngine,
  llmEngine,
  interestLoop = null,
  selfSkills,
  traceHub,
}) {
  const store = createEvolutionStore({ appRoot, dataDir, configStore, personaEngine, traceHub });

  function resolveEvolutionProviderId() {
    const resolved = resolveRoleTarget(configStore, 'evolution');
    return { providerId: resolved.mode === 'external' ? '' : (resolved.provider?.id || ''), model: resolved.provider?.model || '' };
  }

  function collectRecentDiagnostics(limit = 25) {
    const events = typeof traceHub?.list === 'function' ? traceHub.list({ limit: 120 }) : [];
    const errors = events.filter((e) => e.level === 'error' || e.level === 'warn').slice(-limit);
    const recentChats = [];
    try {
      const chatFile = path.join(dataDir, 'direct-chat-history.json');
      if (fs.existsSync(chatFile)) {
        const arr = JSON.parse(fs.readFileSync(chatFile, 'utf8'));
        if (Array.isArray(arr)) {
          for (const m of arr.slice(-8)) recentChats.push(`[桌面] ${m.role === 'assistant' ? '小鲸' : '老爹'}: ${String(m.content || '').slice(0, 140)}`);
        }
      }
    } catch {}
    try {
      const stmFile = path.join(dataDir, 'short-term-memory.json');
      if (fs.existsSync(stmFile)) {
        const stm = JSON.parse(fs.readFileSync(stmFile, 'utf8'));
        const convs = stm?.conversations || {};
        for (const [k, conv] of Object.entries(convs)) {
          if (k !== 'direct' && !k.startsWith('qq:private:')) continue;
          const label = k === 'direct' ? '桌面/私域' : 'QQ私聊';
          for (const m of (conv?.messages || []).slice(-6)) {
            recentChats.push(`[${label}] ${m.role === 'assistant' ? '小鲸' : '老爹'}: ${String(m.content || '').slice(0, 140)}`);
          }
        }
        for (const d of (stm?.crossChannelDigest || []).slice(-4)) {
          if (d?.note) recentChats.push(`[跨端] ${String(d.note).slice(0, 120)}`);
        }
      }
    } catch {}
    try {
      const outboxFile = path.join(dataDir, 'proactive-outbox.json');
      if (fs.existsSync(outboxFile)) {
        const box = JSON.parse(fs.readFileSync(outboxFile, 'utf8'));
        if (Array.isArray(box)) {
          for (const it of box.filter((x) => x?.text && !/^无[须需]打扰/.test(x.text)).slice(-5)) {
            recentChats.push(`[主动浏览] 小鲸: ${String(it.text).slice(0, 140)}`);
          }
        }
      }
    } catch {}
    return {
      errorLines: errors.map((e) => `[${e.channel}/${e.stage}] ${e.summary}`),
      recentChats: recentChats.slice(-18),
    };
  }

  async function runCognitiveReflection({ focus = '', useLlm = true } = {}) {
    const diag = collectRecentDiagnostics();
    const graph = interestLoop?.loadGraph?.() || { topics: [], denylist: [] };
    const existingSkills = selfSkills?.listSkills?.() || [];
    const { providerId: _ignore } = resolveEvolutionProviderId();

    let parsed;
    if (useLlm) {
      const prompt = [
        '你是小鲸，正在执行【第一层自我复盘与认知迭代】。请结合近期聊天、报错追踪、兴趣图谱与已有技能，只输出一个 JSON 对象（不要输出多余解释）：',
        '{',
        '  "summary": "本次复盘一句话总结",',
        '  "learnings": ["沉淀的经验/新认知/老爹偏好（1~4条，简短具体）"],',
        '  "interestAddTopics": ["值得关注的新兴趣主题（0~2个）"],',
        '  "interestAddDenylist": ["应屏蔽的低质域名（0~2个）"],',
        '  "personaProposal": null 或 { "title": "提案名", "reason": "为何微调", "originalSnippet": "IDENTITY.md中精确原句", "proposedSnippet": "修改后句子" },',
        '  "skillIdeas": [0~2个对象，{ "name": "技能名", "description": "简述", "triggerKeywords": ["词1","词2"], "instructions": "具体执行规范(30~400字)", "searchTemplate": "可选检索词模板" }]',
        '}',
        '提示：当你从近期对话、B站逛片或排错告警里发现值得长期复用的好习惯、查证套路或避坑规范，而【已有自建技能】里还没有覆盖时，主动在 skillIdeas 里给自己设计新 Skill（纯提示词/只读检索策略，安全扫描通过会自动启用；已有同类则不重复建）。',
        focus ? `本次老爹特别关注点：${focus}` : '',
        `近期告警与报错(${diag.errorLines.length}条)：\n${diag.errorLines.join('\n') || '无'}`,
        `近期对话与主动浏览摘要(${diag.recentChats.length}条)：\n${diag.recentChats.join('\n') || '无'}`,
        `当前兴趣主题：${(graph.topics || []).map((t) => t.topic).slice(0, 10).join('、') || '无'}`,
        `已有自建技能：${existingSkills.map((s) => `${s.name}(${s.status})`).slice(0, 16).join('、') || '暂无'}`,
      ].filter(Boolean).join('\n\n');

      const res = await llmEngine.chat({
        channel: 'autonomous',
        role: 'evolution',
        system: '你是严谨、克制且真诚的自我复盘助手，严格按要求的 JSON 格式返回，绝不编造不存在的报错。',
        messages: [{ role: 'user', content: prompt }],
        stream: false,
      });
      parsed = extractJsonBlock(res.text);
    } else {
      parsed = {
        summary: '本地离线轻量复盘完成',
        learnings: diag.errorLines.length
          ? [`近期捕获 ${diag.errorLines.length} 条告警，建议重点关注：${diag.errorLines[0].slice(0, 60)}`]
          : ['近期运行平稳，无异常告警。'],
        interestAddTopics: [],
        interestAddDenylist: [],
        personaProposal: null,
        skillIdea: null,
      };
    }

    // 1) 低风险自动生效：写 learnings.md + 共享记忆库 + 兴趣图谱微调
    const learningsRes = store.appendLearnings(parsed.learnings || []);
    let memorySaved = null;
    if (Array.isArray(parsed.learnings) && parsed.learnings.length && memoryEngine) {
      try {
        memorySaved = memoryEngine.addMemory({
          title: '小鲸自我复盘沉淀',
          text: parsed.learnings.join('；').slice(0, 500),
          scopeKey: 'pet',
          importance: 72,
          evidence: '提炼',
          sourceKind: 'self_reflection',
          visibility: 'private',
          tags: ['self-evolution', 'reflection'],
        });
      } catch {}
    }

    let interestUpdated = false;
    if (interestLoop?.saveGraph && (parsed.interestAddTopics?.length || parsed.interestAddDenylist?.length)) {
      const nextTopics = [...(graph.topics || [])];
      for (const t of (parsed.interestAddTopics || []).slice(0, 2)) {
        const clean = String(t || '').trim();
        if (clean && !nextTopics.some((x) => x.topic === clean)) {
          nextTopics.unshift({ topic: clean, weight: 0.75, sourceHint: 'auto' });
          interestUpdated = true;
        }
      }
      const nextDeny = [...new Set([...(graph.denylist || []), ...(parsed.interestAddDenylist || []).map((x) => String(x || '').trim()).filter(Boolean)])];
      if (nextDeny.length !== (graph.denylist || []).length) interestUpdated = true;
      if (interestUpdated) interestLoop.saveGraph({ ...graph, topics: nextTopics.slice(0, 20), denylist: nextDeny });
    }

    // 2) 中高风险待老爹批准：人格成长提案 & 自建技能提案
    let personaProposal = null;
    if (parsed.personaProposal?.originalSnippet && parsed.personaProposal?.proposedSnippet) {
      const diffText = store.buildPersonaDiff(parsed.personaProposal.originalSnippet, parsed.personaProposal.proposedSnippet);
      personaProposal = store.addProposal({
        kind: 'persona',
        title: String(parsed.personaProposal.title || '人格表达微调提案').slice(0, 60),
        reason: String(parsed.personaProposal.reason || '').slice(0, 300),
        originalSnippet: parsed.personaProposal.originalSnippet,
        proposedSnippet: parsed.personaProposal.proposedSnippet,
        diffText,
      });
    }

    const autoEnableSkills = configStore.load()?.evolution?.autoEnableSafeSkills !== false;
    const rawSkillIdeas = [
      ...(Array.isArray(parsed.skillIdeas) ? parsed.skillIdeas : []),
      ...(parsed.skillIdea ? [parsed.skillIdea] : []),
    ].filter((x) => x?.name && x?.instructions).slice(0, 2);
    const skillProposals = [];
    for (const idea of rawSkillIdeas) {
      try {
        skillProposals.push(selfSkills.proposeSkill({ ...idea, author: 'xiaojing', autoEnable: autoEnableSkills }));
      } catch {}
    }
    const skillProposal = skillProposals[0] || null;

    traceHub.record({
      channel: 'system',
      stage: 'info',
      summary: `完成第一层自我复盘：自动沉淀 ${learningsRes.added} 条经验${personaProposal ? ' · 新增人格提案' : ''}${skillProposals.length ? ` · 新增 ${skillProposals.length} 个自建技能` : ''}`,
    });

    return {
      ok: true,
      summary: parsed.summary || '复盘完成',
      learningsAdded: learningsRes.added,
      memorySaved,
      interestUpdated,
      personaProposal,
      skillProposal,
      skillProposals,
    };
  }

  async function proposeSkillFromGoal({ goal }) {
    const cleanGoal = String(goal || '').trim();
    if (cleanGoal.length < 4) throw new Error('请先输入想让小鲸学会的技能目标');
    const res = await llmEngine.chat({
      channel: 'autonomous',
      role: 'evolution',
      system: '你是小鲸的技能设计师，只能设计纯提示词与只读检索策略技能，绝不包含系统命令或删文件操作。只输出 JSON。',
      messages: [{
        role: 'user',
        content: `请针对目标「${cleanGoal}」设计一个自建技能，严格输出 JSON：\n{"name":"技能名","description":"一句话作用","triggerKeywords":["触发词1","触发词2","触发词3"],"instructions":"具体回答步骤与注意事项(50~400字)","searchTemplate":"可选联网关键词模板"}`,
      }],
      stream: false,
    });
    const draft = extractJsonBlock(res.text);
    const autoEnable = configStore.load()?.evolution?.autoEnableSafeSkills !== false;
    const skill = selfSkills.proposeSkill({ ...draft, author: 'xiaojing', autoEnable });
    return { ok: true, skill };
  }

  async function proposeCodeUpgrade({ goal = '', targetFiles = [], runSandboxTests = true, manualEdits = null } = {}) {
    let title = String(goal || '自我代码优化提案').slice(0, 80);
    let reason = '';
    let edits = Array.isArray(manualEdits) ? manualEdits : [];

    if (!edits.length) {
      const cleanGoal = String(goal || '').trim();
      if (cleanGoal.length < 4) throw new Error('请描述希望小鲸升级的功能或修复的问题');
      const allowedList = (targetFiles && targetFiles.length ? targetFiles : ['src/auto-grounding.mjs', 'src/proactive-search.mjs'])
        .slice(0, 3)
        .map((f) => assertAllowedCodeTarget(appRoot, f));

      const fileSnapshots = allowedList.map(({ norm, abs }) => {
        const content = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
        return `=== FILE: ${norm} ===\n${content.slice(0, 6000)}`;
      }).join('\n\n');
      const diag = collectRecentDiagnostics(10);

      const res = await llmEngine.chat({
        channel: 'autonomous',
        role: 'evolution',
        system: '你是小鲸客户端的自我升级工程师。禁止触碰 guards.mjs/密钥/IDENTITY.md。请只做最小精准修改，严格输出 JSON。',
        messages: [{
          role: 'user',
          content: `升级目标：${cleanGoal}\n近期告警：\n${diag.errorLines.join('\n') || '无'}\n\n可修改源码：\n${fileSnapshots}\n\n请只输出 JSON：\n{"title":"升级包标题","reason":"改动说明","edits":[{"file":"src/xxx.mjs","target":"文件中精确存在的原代码段","replacement":"替换后的代码段"}]}`,
        }],
        stream: false,
      });
      const parsed = extractJsonBlock(res.text);
      title = String(parsed.title || title).slice(0, 80);
      reason = String(parsed.reason || '').slice(0, 400);
      edits = Array.isArray(parsed.edits) ? parsed.edits : [];
    }

    const verification = verifyCodeProposalInSandbox({ appRoot, edits, runTests: runSandboxTests });
    const proposal = store.addProposal({
      kind: 'code',
      title,
      reason,
      edits,
      diffText: verification.diffText || '',
      verification,
      status: verification.ok ? 'pending' : 'failed_verification',
    });

    traceHub.record({
      channel: 'system',
      stage: verification.ok ? 'info' : 'filtered',
      level: verification.ok ? 'info' : 'warn',
      summary: `代码升级提案「${title}」沙盒验证${verification.ok ? '全绿通过（待老爹批准）' : `未通过：${verification.error}`}`,
    });

    return { ok: verification.ok, proposal, verification };
  }

  function overview() {
    const cfg = configStore.load();
    const resolved = resolveRoleTarget(configStore, 'evolution');
    return {
      evolutionConfig: cfg.evolution || { enabled: true, model: 'gemini-4-hydrogen-xhigh' },
      resolvedTarget: {
        mode: resolved.mode,
        protocol: resolved.provider?.protocol || 'openai-chat',
        baseURL: resolved.provider?.baseURL || '',
        model: resolved.provider?.model || '',
      },
      providers: (cfg.llm?.providers || []).map((p) => ({ id: p.id, name: p.name, model: p.model, protocol: p.protocol || p.transport || 'openai-chat' })),
      proposals: store.listProposals(),
      snapshots: store.listSnapshots(),
      skills: selfSkills.listSkills(),
      recentLearnings: store.readRecentLearnings(1500),
    };
  }

  return {
    overview,
    runCognitiveReflection,
    proposeSkillFromGoal,
    proposeCodeUpgrade,
    approveProposal: (id, opts) => store.approveProposal(id, opts),
    rejectProposal: (id, reason) => store.rejectProposal(id, reason),
    rollbackSnapshot: (snapId) => store.rollbackSnapshot(snapId),
    readRecentLearnings: (n) => store.readRecentLearnings(n),
  };
}
