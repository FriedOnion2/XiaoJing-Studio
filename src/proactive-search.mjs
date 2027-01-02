import { isTransientNetworkError, waitForRetry } from './network-retry.mjs';
/**
 * 主动联网检索编排器（模型自主触发 + 知识盲区兜底，最多 1 轮，防死循环）。
 *
 * 触发机制：
 *   1. 模型自主指令：模型遇到答不上来的事，单独输出 [[SEARCH: 词]] / [[BILI: 词]] / [[READ_URL: 网址]]；
 *   2. 盲区兜底（非流式通道如 QQ）：若模型忘记发指令而直接说“不知道/查不到/没法上网”，自动反查一次并补答。
 */
import { wantsAgentTask, wantsAgentFollowup } from './agent-toolbox.mjs';
import { gateChatMemory, reconsiderContextBlocks } from './companion-cognition.mjs';
import { assembleContextBlocks, gatedMemoryBlocks } from './context-budget.mjs';
import { gatherAutoOnlineContext } from './auto-grounding.mjs';
import { parseBox2d } from './image-crop.mjs';
import { searchPublicImages } from './outbound-image.mjs';

const DIRECTIVE_GLOBAL_RE = /\[\[\s*(SEARCH|BILI|WATCH_BILI|WATCH_VIDEO|READ_URL|BROWSE|EGO|MCP|RECALL|RECALL_ARCHIVE|FIND_SOURCE|FIND_IMAGE|SEND_QQ_GROUP|SELF_CHECK|SELF_HEAL|APPROVE_HEAL|ROLLBACK_HEAL)\s*[:：]\s*((?:(?!\]\])[\s\S])+?)\s*\]\]/gi;
const DIRECTIVE_STRIP_RE = /\[\[\s*(?:SEARCH|BILI|WATCH_BILI|WATCH_VIDEO|READ_URL|BROWSE|EGO|MCP|RECALL|RECALL_ARCHIVE|FIND_SOURCE|FIND_IMAGE|SEND_QQ_GROUP|SELF_CHECK|SELF_HEAL|APPROVE_HEAL|ROLLBACK_HEAL)\s*[:：](?:(?!\]\])[\s\S])*(?:\]\]|\]?$)/gi;
const STREAM_DIRECTIVE_STRIP_RE = /\[\[\s*(?:SEARCH|BILI|WATCH_BILI|WATCH_VIDEO|READ_URL|BROWSE|EGO|MCP|RECALL|RECALL_ARCHIVE|FIND_SOURCE|FIND_IMAGE|SEND_QQ_GROUP|SELF_CHECK|SELF_HEAL|APPROVE_HEAL|ROLLBACK_HEAL|SEND_IMAGE|STICKER|MOOD|INTENT|MEMO|VOICE|BUBBLE)\s*[:：]?(?:(?!\]\])[\s\S])*(?:\]\]|\]?$)/gi;

const KNOWLEDGE_GAP_RE = /不太清楚|不清楚|不知道|没听说过|不太了解|知识(?:库)?截止|查不到|没法上网|无法联网|无法获取实时|看不到实时|我查不了|实时信息我/;
const PURE_GREETING_RE = /^(?:早安|早上好|午安|晚安|你好|哈喽|hello|hi|在吗|在不在|哈哈+|嗯+|好呀|好的|谢谢|拜拜|摸摸|抱抱)[！!。.~～?\s]*$/i;

export function resolveProactiveSearchLimits(cfg = {}) {
  const source = cfg.explore || cfg.proactiveSearch || cfg.proactive || cfg;
  const maxRounds = Math.max(1, Math.min(36, Number(source.maxRounds ?? source.maxProactiveRounds) || 18));
  const maxDirectivesPerRound = Math.max(1, Math.min(12, Number(source.maxDirectivesPerRound) || 6));
  const maxTotalLookups = Math.max(maxRounds, Math.min(96, Number(source.maxTotalLookups) || 48));
  return { maxRounds, maxDirectivesPerRound, maxTotalLookups };
}

function parseFindSourcePayload(raw) {
  const s = String(raw || '').trim();
  if (!s || /^(?:原图|full|latest|auto)$/i.test(s)) return { box2d: null, watermark: '' };
  if (s.startsWith('{')) {
    try {
      const j = JSON.parse(s);
      if (j && typeof j === 'object') {
        return {
          box2d: parseBox2d(j.box_2d || j.box2d || j.box),
          watermark: String(j.watermark || j.wm || '').trim().slice(0, 80),
        };
      }
    } catch {}
  }
  const boxMatch = /(?:box(?:_?2d)?\s*[=:]\s*|^\s*)(\[?\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*\d+\s*\]?)/i.exec(s);
  const wmMatch = /(?:watermark|wm)\s*[=:]\s*(.+)$/i.exec(s) || /\|\s*(.+)$/.exec(s);
  const box2d = boxMatch ? parseBox2d(boxMatch[1]) : null;
  let watermark = wmMatch ? wmMatch[1].trim() : '';
  if (!box2d && !wmMatch) watermark = s;
  return { box2d, watermark: watermark.replace(/^["']|["']$/g, '').slice(0, 80) };
}

export function parseProactiveDirectives(text, maxCount = 2) {
  const src = String(text || '');
  const out = [];
  const seen = new Set();
  for (const m of src.matchAll(DIRECTIVE_GLOBAL_RE)) {
    const kindRaw = m[1].toUpperCase();
    const rawPayload = String(m[2] || '').trim();
    const payload = kindRaw === 'MCP' ? rawPayload.slice(0, 600) : (kindRaw === 'SEND_QQ_GROUP' ? rawPayload.slice(0, 420) : rawPayload.slice(0, 140));
    if (!payload) continue;
    let item;
    if (kindRaw === 'BILI') item = { kind: 'bili_search', keyword: payload };
    else if (kindRaw === 'SEND_QQ_GROUP') {
      const gm = /^(\d{5,15})\s*[|｜:：]\s*([\s\S]+)$/.exec(payload);
      const groupId = gm ? gm[1].trim() : '';
      const text = (gm ? gm[2] : payload).trim();
      if (!text) continue;
      item = { kind: 'send_qq_group', groupId, text };
    } else if (kindRaw === 'WATCH_BILI') {
      const bv = /(BV[0-9A-Za-z]{10})/.exec(payload);
      if (!bv) continue;
      item = { kind: 'bili_video', bvid: bv[1] };
    } else if (kindRaw === 'WATCH_VIDEO') {
      item = { kind: 'watch_video', target: rawPayload.slice(0, 320) };
    } else if (kindRaw === 'MCP') {
      const mm = /^([A-Za-z0-9_-]+)[./:]([A-Za-z0-9_.-]+)(?:\s+([\s\S]+))?$/.exec(payload);
      if (!mm) continue;
      let args = {};
      if (mm[3]) {
        try {
          const parsedArgs = JSON.parse(mm[3]);
          if (!parsedArgs || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) continue;
          args = parsedArgs;
        } catch {
          continue;
        }
      }
      item = { kind: 'mcp_tool', serverId: mm[1], toolName: mm[2], args };
    } else if (kindRaw === 'RECALL') {
      item = { kind: 'recall_memory', query: payload };
    } else if (kindRaw === 'FIND_IMAGE') {
      item = { kind: 'find_image', query: payload };
    } else if (kindRaw === 'FIND_SOURCE') {
      item = { kind: 'find_source', ...parseFindSourcePayload(rawPayload) };
    } else if (kindRaw === 'SELF_CHECK') {
      item = { kind: 'self_check', query: rawPayload.slice(0, 220) };
    } else if (kindRaw === 'SELF_HEAL') {
      item = { kind: 'self_heal', goal: rawPayload.slice(0, 320) };
    } else if (kindRaw === 'APPROVE_HEAL') {
      item = { kind: 'approve_heal', id: payload };
    } else if (kindRaw === 'ROLLBACK_HEAL') {
      item = { kind: 'rollback_heal', snapshotId: payload };
    } else if (kindRaw === 'RECALL_ARCHIVE') item = { kind: 'archive_search', query: payload };
    else if ((kindRaw === 'BROWSE' || kindRaw === 'EGO') && /^https?:\/\//i.test(payload)) item = { kind: 'browser_browse', url: payload };
    else if (kindRaw === 'READ_URL' && /^https?:\/\//i.test(payload)) item = { kind: 'web_url', url: payload };
    else item = { kind: 'web_search', query: payload };
    const key = directiveKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= maxCount) break;
  }
  return out;
}

export function parseProactiveDirective(text) {
  return parseProactiveDirectives(text, 1)[0] || null;
}

export function stripProactiveDirectives(text) {
  return String(text || '').replace(DIRECTIVE_STRIP_RE, '').replace(/\n{3,}/g, '\n\n').trim();
}

export function detectKnowledgeGapFallback(replyText, userText) {
  const reply = String(replyText || '').trim();
  const user = String(userText || '').trim();
  if (!reply || !user || reply.length > 260) return null;
  if (!KNOWLEDGE_GAP_RE.test(reply)) return null;
  if (/(?:看不到|没看到|没收到)[^。！？\n]{0,16}(?:图|头像|截图)|图没送到|截个图发出来/.test(reply)) return null;
  const cleanUser = user
    .replace(/@\d{5,15}/g, ' ')
    .replace(/@\S+/g, ' ')
    .replace(/\[(?:图片|表情)\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleanUser.length < 4 || PURE_GREETING_RE.test(cleanUser)) return null;
  if (/^(?:评价一下|点评一下|看看)?(?:你(?:刚)?换的)?(?:新头像|头像|这张图|刚才那张图|截图)|(?:我的|你的)(?:新)?头像/.test(cleanUser)) return null;
  return { kind: 'web_search', query: cleanUser.slice(0, 100), fallback: true };
}

export async function executeProactiveLookup({
  directive,
  webExplorer = null,
  biliExplorer = null,
  egoExplorer = null,
  visionEngine = null,
  imageSourceFinder = null,
  latestImages = [],
  mcpClient = null,
  memoryVault = null,
  allowArchive = false,
  allowBrowser = false,
  allowMcp = true,
  allowGroupSend = false,
  sendGroupMessage = null,
  allowSelfHeal = false,
  selfEvolution = null,
  videoWatcher = null,
  memoryEngine = null,
  memoryViewer = null,
  memoryGateContext = null,
  queryText = '',
  fetchImpl = globalThis.fetch,
  lookupImpl = undefined,
  traceHub = null,
  channel = 'qq',
  correlationId = '',
}) {
  if (!directive) return { text: '', info: null };
  if (directive.kind === 'recall_memory') {
    if (!memoryEngine?.recall || channel === 'qq_group') return { text: '', info: null };
    try {
      const viewer = memoryViewer || { includeGlobal: true, privateKeys: ['direct', 'pet'] };
      const raw = await memoryEngine.recall({ query: directive.query, viewer, maxChars: 2400, limit: 10,
        reconsolidate: false, deferHeatRecord: Boolean(memoryGateContext) });
      const gate = memoryGateContext && gateChatMemory(raw, {}, { ...memoryGateContext, lookupText: directive.query });
      // Leave space for the lookup heading in the cumulative 1200-char block.
      const rec = gate ? assembleContextBlocks(gatedMemoryBlocks(gate), { maxChars: 980 }) : raw;
      const count = rec?.recallIds?.length ?? rec?.items?.length ?? 0;
      const body = rec?.text
        ? `【你刚主动翻查长期记忆库「${directive.query}」的结果（命中 ${count} 条）】\n${rec.text}`
        : `【你刚主动翻查长期记忆库「${directive.query}」】未找到直接匹配记录。`;
      return { text: body, info: { engine: 'self_recall_memory', count } };
    } catch (err) {
      return { text: `【自主翻查记忆库失败】${String(err?.message || err).slice(0, 100)}`, info: { engine: 'self_recall_err', count: 0 } };
    }
  }
  if (directive.kind === 'find_image') {
    const res = await searchPublicImages(directive.query, { webExplorer, biliExplorer, fetchImpl, lookupImpl });
    traceHub?.record({
      correlationId,
      channel,
      stage: 'recall',
      summary: `小鲸主动搜图（${directive.query.slice(0, 24)}）：找到 ${res.images.length} 张候选图`,
    });
    if (!res.images.length) {
      return { text: `【公开配图检索结果为空】未搜到「${directive.query}」可直接发送的清晰公开图片，请换更具体的英文/中文关键词再搜，或如实说明没找到合适图片。`, info: { engine: 'find_image', count: 0 } };
    }
    const lines = res.images.map((im, i) => `${i + 1}. [${im.source}] ${im.title || '图片'}\n   可发图地址：${im.url}`);
    return {
      text: `【公开配图候选（如需直接发图给对方，请从下方挑选真实地址输出 [[SEND_IMAGE: 地址]]）】\n${lines.join('\n')}`,
      info: { engine: 'find_image', count: res.images.length },
    };
  }
  if (directive.kind === 'find_source') {
    if (!imageSourceFinder || !Array.isArray(latestImages) || !latestImages.length) {
      return { text: '【以图搜图未执行：当前对话近期没有可用图片，请请对方附上或引用图片后再查。】', info: { engine: 'find_source_missing', count: 0 } };
    }
    const res = await imageSourceFinder.findSource({
      ...latestImages[0],
      box2d: directive.box2d || null,
      watermark: directive.watermark || '',
      channel,
      correlationId,
    });
    return {
      text: res?.contextText || '【以图搜图未返回有效结果】',
      info: { engine: `find_source:${res?.sourceMode || 'original'}`, count: res?.results?.length || 0 },
    };
  }
  if (directive.kind === 'archive_search') {
    if (!allowArchive || !memoryVault || channel === 'qq_group') return { text: '', info: null };
    const { text, count } = await memoryVault.searchArchive({ query: directive.query });
    const safe = memoryGateContext ? reconsiderContextBlocks({ text }, memoryGateContext).text : text;
    return { text: safe, info: { engine: 'archive', count: safe ? count : 0 } };
  }
  if (directive.kind === 'send_qq_group') {
    if (!allowGroupSend || typeof sendGroupMessage !== 'function' || channel === 'qq_group') {
      return { text: '', info: null };
    }
    try {
      const res = await sendGroupMessage({
        groupId: directive.groupId || '',
        text: directive.text || '',
        correlationId,
      });
      if (res?.ok) {
        return {
          text: `【QQ 群主动发言已成功发出（群 ${res.groupId}，共 ${res.chars} 字）】发送内容：「${res.text || directive.text}」。请自然简短地回复老爹已替他在群里发出，本轮不要再重复输出 SEND_QQ_GROUP 指令。`,
          info: { engine: 'qq_group_send', count: 1 },
        };
      }
      return {
        text: `【QQ 群主动发言未成功】原因：${res?.error || res?.reason || 'unknown'}。请如实告诉老爹未发出的具体原因，不要编造已发送。`,
        info: { engine: 'qq_group_send_fail', count: 0 },
      };
    } catch (err) {
      return {
        text: `【QQ 群主动发言调用失败】${String(err?.message || err).slice(0, 120)}。请如实告诉老爹群通道暂时没连上或发送报错，不要编造已发送。`,
        info: { engine: 'qq_group_send_err', count: 0 },
      };
    }
  }
  if (directive.kind === 'watch_video') {
    if (!allowBrowser || !videoWatcher || channel === 'qq_group') return { text: '', info: null };
    const bv = /(BV[0-9A-Za-z]{10})/.exec(directive.target || '');
    if (bv && biliExplorer?.fetchVideoRichContext) {
      const res = await biliExplorer.fetchVideoRichContext(bv[1], { visionEngine, channel, correlationId, allowAuthenticated: true });
      return { text: res?.summaryText || `【B站视频】${res?.video?.title || bv[1]}`, info: { engine: `bili_watch:${res?.video?.watchMode || 'rich'}`, count: 1 } };
    }
    try {
      const r = await videoWatcher.watchLocalVideo(directive.target, { channel, correlationId });
      if (!r?.ok) return { text: '【本地看视频未提取到画面或音轨】请确认本机已装 ffmpeg 或文件格式有效。', info: { engine: 'video_watch_empty', count: 0 } };
      const body = [
        `【本地视频完整观影记录】（时长 ${Math.floor((r.durationSec || 0) / 60)}分${(r.durationSec || 0) % 60}秒）`,
        r.visualSummary ? `画面主线（3×3高清分镜）：${r.visualSummary}` : '',
        r.transcript ? `完整口播转写（8096 ASR）：\n${r.transcript.slice(0, 1400)}` : '',
      ].filter(Boolean).join('\n');
      return { text: body, info: { engine: 'video_watch_local', count: 1 } };
    } catch (err) {
      return { text: `【本地看视频失败】${String(err?.message || err).slice(0, 120)}`, info: { engine: 'video_watch_err', count: 0 } };
    }
  }
  if (directive.kind === 'self_check') {
    if (!allowSelfHeal || !selfEvolution?.runSelfCheck || channel === 'qq_group') return { text: '', info: null };
    try {
      const res = selfEvolution.runSelfCheck({ query: directive.query });
      return {
        text: `${res.report}\n（以上为只读真实核查结果，请直接基于证据如实作答，不要再重复喊口号或说查不了本机代码。）`,
        info: { engine: 'self_check', count: (res.codeHits?.length || 0) + (res.logHits?.length || 0) + 1 },
      };
    } catch (err) {
      return { text: `【本机自检失败】${String(err?.message || err).slice(0, 140)}`, info: { engine: 'self_check_err', count: 0 } };
    }
  }
  if (directive.kind === 'self_heal') {
    if (!allowSelfHeal || !selfEvolution?.runSelfHeal || channel === 'qq_group') return { text: '', info: null };
    try {
      const res = await selfEvolution.runSelfHeal({ goal: directive.goal, trigger: channel, autoApply: true, runSandboxTests: true });
      if (res?.autoApplied) {
        return {
          text: `【自我修复已自动合入并通过全量沙盒测试】标题：「${res.proposal?.title || directive.goal}」，修改文件：${(res.eligibility?.files || []).join('、')}（共 ${res.eligibility?.changedLines || 0} 行），快照 ID：${res.snapshot?.id || '--'}，已向启动器发送自动重启信号。请自然向老爹汇报修复要点与快照 ID，并告知随时可回滚，本轮不要重复输出 SELF_HEAL。`,
          info: { engine: 'self_heal_auto', count: 1 },
        };
      }
      if (res?.ok && res?.proposal) {
        const diffPreview = String(res.proposal.diffText || '').slice(0, 700);
        return {
          text: `【自我修复提案已生成（待老爹批准）】提案 ID：${res.proposal.id}，标题：「${res.proposal.title}」，原因：${res.proposal.reason || '--'}。未自动合入原因：${(res.eligibility?.reasons || []).join('；') || '需人工确认'}。\n精简 Diff：\n${diffPreview}\n请自然向老爹汇报提案 ID 与改动内容，说明需他批准后才落盘。`,
          info: { engine: 'self_heal_pending', count: 1 },
        };
      }
      return {
        text: `【自我修复验证未通过】${res?.verification?.error || '沙盒检查失败'}。请如实告知老爹未能通过沙盒检验、未改动任何文件。`,
        info: { engine: 'self_heal_failed', count: 0 },
      };
    } catch (err) {
      return { text: `【自我修复执行异常】${String(err?.message || err).slice(0, 140)}`, info: { engine: 'self_heal_err', count: 0 } };
    }
  }
  if (directive.kind === 'approve_heal') {
    if (!allowSelfHeal || !selfEvolution?.approveProposal || channel === 'qq_group') return { text: '', info: null };
    try {
      const res = await selfEvolution.approveProposal(directive.id, { runSandboxTests: true, autoRestart: true });
      return {
        text: `【修复提案已批准并合入】提案 ${directive.id} 已通过沙盒复检并落盘，快照 ID：${res.snapshot?.id || '--'}，已发送自动重启信号。请自然回复老爹已合入并即将生效。`,
        info: { engine: 'self_heal_approve', count: 1 },
      };
    } catch (err) {
      return { text: `【批准修复失败】${String(err?.message || err).slice(0, 140)}`, info: { engine: 'self_heal_approve_err', count: 0 } };
    }
  }
  if (directive.kind === 'rollback_heal') {
    if (!allowSelfHeal || !selfEvolution?.rollbackSnapshot || channel === 'qq_group') return { text: '', info: null };
    try {
      const targetSnap = /^(?:latest|last|最近|上一个)$/i.test(directive.snapshotId) ? '' : directive.snapshotId;
      const res = selfEvolution.rollbackSnapshot(targetSnap, { autoRestart: true });
      return {
        text: `【快照已回滚】已将快照 ${res.snapshot?.id || targetSnap || '最新'} 还原并发送自动重启信号。请自然告知老爹已安全回退。`,
        info: { engine: 'self_heal_rollback', count: 1 },
      };
    } catch (err) {
      return { text: `【回滚快照失败】${String(err?.message || err).slice(0, 140)}`, info: { engine: 'self_heal_rollback_err', count: 0 } };
    }
  }
  if (directive.kind === 'mcp_tool') {
    if (!mcpClient || !allowMcp) return { text: '', info: null };
    try {
      const res = await mcpClient.callTool({
        serverId: directive.serverId,
        toolName: directive.toolName,
        args: directive.args,
        isGroup: channel === 'qq_group',
        isOwner: Boolean(allowMcp) && channel !== 'qq_group',
        channel,
        correlationId,
      });
      return { text: `【MCP 工具 ${directive.serverId}.${directive.toolName} 返回】\n${res.text}`, info: { engine: `mcp:${directive.serverId}`, count: 1 } };
    } catch (err) {
      return { text: `【MCP 工具 ${directive.serverId}.${directive.toolName} 调用失败】${String(err?.message || err).slice(0, 120)}`, info: { engine: 'mcp_err', count: 0 } };
    }
  }
  if (directive.kind === 'browser_browse') {
    if (!allowBrowser || channel === 'qq_group') return { text: '', info: null };
    if (egoExplorer?.exploreInteractive) {
      try {
        const egoRes = await egoExplorer.exploreInteractive({ url: directive.url, scrollSteps: 4, followOneLink: true, captureScreenshot: true });
        if (egoRes?.needsHuman) {
          return { text: `【专属浏览器遇人工验证门禁】${egoRes.reason}（${egoRes.url}），不要编造页面内容。`, info: { engine: 'ego_needs_human', count: 0 } };
        }
        if (egoRes?.ok && egoRes.digest) {
          let visText = '';
          if (egoRes.digest.screenshotPath && visionEngine?.describeImages) {
            try {
              const vis = await visionEngine.describeImages({ localFiles: [egoRes.digest.screenshotPath], prompt: '请用纯文本简洁概括这张网页截图的主要视觉信息、文字和界面内容（180字内）。', channel, correlationId });
              if (vis?.ok && vis.description) visText = `\n页面截图视觉内容：${vis.description}`;
            } catch {}
          }
          traceHub?.record({ correlationId, channel, stage: 'recall', summary: `小鲸主动调用专属浏览器：${egoRes.digest.title.slice(0, 28)}` });
          return { text: `【专属浏览器打开结果】\n${egoRes.digest.compactText}${visText}`, info: { engine: 'ego_browser', count: 1 } };
        }
      } catch {}
    }
    if (webExplorer?.readPage) {
      const page = await webExplorer.readPage({ url: directive.url, renderJs: true, maxChars: 6500, allowAuthenticated: Boolean(allowBrowser) });
      traceHub?.record({ correlationId, channel, stage: 'recall', summary: `小鲸主动渲染抓取网页：${String(page?.title || directive.url).slice(0, 28)}` });
      return { text: `【渲染抓屏结果】\n标题：${page.title}\n网址：${page.url}\n正文：${page.text}`, info: { engine: `web_read:${page.mode}`, count: 1 } };
    }
    return { text: '', info: null };
  }
  const fakeText = directive.kind === 'bili_video'
    ? directive.bvid
    : directive.kind === 'bili_search'
      ? `B站 ${directive.keyword}`
      : directive.kind === 'web_url'
        ? directive.url
        : directive.query;
  const res = await gatherAutoOnlineContext({
    text: fakeText,
    forceSearch: directive.kind === 'web_search',
    webExplorer,
    biliExplorer,
    egoExplorer,
    visionEngine,
    allowBrowser,
    traceHub,
    channel,
    correlationId,
  });
  const tag = directive.fallback ? '知识盲区兜底联网' : '小鲸主动发起联网';
  traceHub?.record({
    correlationId,
    channel,
    stage: 'recall',
    summary: `${tag}（${directive.kind}: ${(directive.query || directive.keyword || directive.bvid || directive.url || '').slice(0, 32)}）命中 ${res.info?.count ?? 0} 条`,
  });
  return res;
}

function createStreamDirectiveGuard(onDelta) {
  let buffered = '';
  // 普通文字立即发出；从可能的指令起点开始留到回合结束，再统一剥离。
  let holding = false;
  return {
    onDelta(delta) {
      buffered += delta;
      if (holding) return;
      const start = buffered.indexOf('[[');
      const safeEnd = start >= 0 ? start : buffered.length - Number(buffered.endsWith('['));
      if (safeEnd) onDelta?.(buffered.slice(0, safeEnd));
      buffered = buffered.slice(safeEnd);
      holding = start >= 0;
    },
    flushIfUnreleased() {
      const safe = buffered.replace(STREAM_DIRECTIVE_STRIP_RE, '');
      if (safe) onDelta?.(safe);
      buffered = '';
    },
  };
}

function directiveKey(d) {
  if (d.kind === 'mcp_tool') {
    return `${d.kind}:${d.serverId || ''}.${d.toolName || ''}:${JSON.stringify(d.args || {})}`;
  }
  if (d.kind === 'bili_video') {
    return `${d.kind}:${String(d.bvid || '').trim()}`;
  }
  if (d.kind === 'watch_video') {
    return `${d.kind}:${String(d.target || '').trim().toLowerCase()}`;
  }
  if (d.kind === 'find_source') {
    return `${d.kind}:${d.box2d ? d.box2d.join(',') : 'full'}:${String(d.watermark || '').trim().toLowerCase()}`;
  }
  if (d.kind === 'send_qq_group') {
    return `${d.kind}:${String(d.groupId || 'default')}:${String(d.text || '').trim()}`;
  }
  if (d.kind === 'self_check') {
    return `${d.kind}:${String(d.query || '').trim().toLowerCase()}`;
  }
  if (d.kind === 'self_heal') {
    return `${d.kind}:${String(d.goal || '').trim().toLowerCase()}`;
  }
  if (d.kind === 'approve_heal') {
    return `${d.kind}:${String(d.id || '').trim()}`;
  }
  if (d.kind === 'rollback_heal') {
    return `${d.kind}:${String(d.snapshotId || 'latest').trim()}`;
  }
  return `${d.kind}:${String(d.query || d.keyword || d.url || '').trim().toLowerCase()}`;
}

function buildCumulativeContext(blocks, maxChars = 14000) {
  const clean = blocks.filter(Boolean);
  if (!clean.length) return '';
  let out = '';
  for (let i = clean.length - 1; i >= 0; i -= 1) {
    const piece = clean[i].slice(0, 1200);
    const next = out ? `${piece}\n\n${out}` : piece;
    if (next.length > maxChars && out) break;
    out = next.slice(0, maxChars);
  }
  return out;
}

export async function runChatWithProactiveSearch({
  agentToolbox,
  recallUsage,
  llmEngine,
  personaEngine,
  webExplorer = null,
  biliExplorer = null,
  egoExplorer = null,
  visionEngine = null,
  imageSourceFinder = null,
  latestImages = [],
  mcpClient = null,
  memoryVault = null,
  allowArchive = false,
  allowBrowser = false,
  allowMcp = null,
  allowGroupSend = false,
  sendGroupMessage = null,
  allowedGroupIds = [],
  allowSelfHeal = false,
  selfEvolution = null,
  videoWatcher = null,
  memoryEngine = null,
  memoryViewer = null,
  memoryGateContext = null,
  queryText = '',
  traceHub = null,
  channel = 'direct',
  personaChannel = 'direct',
  isOwner,
  role = 'chat',
  proactiveRole = '',
  providerId = '',
  memoryBlock = '',
  initialOnline = { text: '', info: null },
  messages = [],
  userText = '',
  stream = false,
  allowProactive = true,
  maxRounds = 18,
  maxDirectivesPerRound = 6,
  maxTotalLookups = 48,
  correlationId = '',
  fetchImpl = globalThis.fetch,
  lookupImpl = undefined,
  onDelta = null,
  onProactiveSearch = null,
  onProgressText = null, signal,
}) {
  const isGroupCtx = personaChannel === 'qq_group' || channel === 'qq_group';
  const privateAgent = isOwner !== false && (channel === 'direct' || (channel === 'qq' && personaChannel === 'qq_private'));
  const legacyOnlyIntent = /(?:发到群|群里发|群里说|转达给群|自修|自我修复|回滚快照|审批提案|查.*冷档案|看.*本地视频)/i.test(String(userText || ''));
  const isExplicitWork = Boolean(agentToolbox && !isGroupCtx && privateAgent && (
    wantsAgentTask(userText)
    || wantsAgentFollowup(userText, messages)
    || agentToolbox.hasMatchingSkill?.(userText)
  ));
  const mountToolbox = isExplicitWork || (privateAgent && !isGroupCtx && !legacyOnlyIntent && agentToolbox?.isFreeMode?.());
  if (mountToolbox) {
    const promptPack = personaEngine.buildSystemPrompt({
      channel: personaChannel, useAgentTools: true, memoryBlock, extraContext: initialOnline?.text || '', queryText: queryText || userText,
    });
    const shortText = String(userText || '').trim();
    const compactToolPrompt = !isExplicitWork && shortText.length > 0 && [...shortText].length <= 25 &&
      !/工具|文件|创作|搜索|代码|项目|提醒|论文|书桌|任务|日程|闹钟|技能|模型|渲染|游戏|脚本|程序|网页|网站|联网|新闻|天气|视频|资料|图片|表情包|记忆|笔记|报告|链接|浏览|打开|运行|执行|分析|调研|整理|生成|制作|保存|下载|帮我|继续|查|搜|写|画|读|改|做个|发给|blender|godot|zotero|mcp|https?|[.][a-z]{1,6}\b/i.test(shortText);
    let toolCallRound = 0;
    // Buffer intermediate calls, including on the direct SSE route.
    const result = await agentToolbox.runToolLoop({
      messages, intentText: wantsAgentFollowup(userText, messages)
        ? [userText, ...messages.slice(-5, -1).filter(m => m.role === 'user').map(m => m.content)].join('\n') : userText,
      compactToolPrompt, allowBrowser, isOwner, scope: channel === 'direct' ? 'direct' : 'qq_owner_private', memoryGateContext, recallUsage,
      systemPrompt: promptPack.prompt,
      onProgressText, ...(channel === 'qq' ? { turnSignal: signal } : { signal }),
      llmChat: opts => {
        const useWorkRole = isExplicitWork || toolCallRound > 0;
        toolCallRound += 1;
        return llmEngine.chat({ ...opts, signal: opts.signal ?? signal, channel, role: useWorkRole ? 'thinking' : role, providerId: useWorkRole ? '' : providerId, correlationId });
      },
    });
    return { result, promptPack, onlineInfo: initialOnline?.info || null, proactiveTriggered: false,
      roundsUsed: result.steps, lookupsUsed: 0, directive: null, directives: [] };
  }
  const archiveEnabled = Boolean(allowArchive && memoryVault && !isGroupCtx);
  const browserEnabled = Boolean(allowBrowser && !isGroupCtx && (egoExplorer || webExplorer));
  const mcpEnabled = Boolean(mcpClient && (allowMcp == null ? !isGroupCtx : allowMcp));
  const mcpOwner = !isGroupCtx && (allowMcp == null ? true : Boolean(allowMcp));
  const mcpToolsText = mcpEnabled ? (mcpClient.buildMcpPromptSection?.({ isGroup: isGroupCtx, isOwner: mcpOwner }) || '') : '';
  const findSourceEnabled = Boolean(imageSourceFinder && Array.isArray(latestImages) && latestImages.length > 0);
  const groupSendEnabled = Boolean(allowGroupSend && typeof sendGroupMessage === 'function' && !isGroupCtx);
  const selfHealEnabled = Boolean(allowSelfHeal && selfEvolution && !isGroupCtx);
  const canDirectiveProbe = Boolean(allowProactive && (webExplorer || biliExplorer || archiveEnabled || browserEnabled || mcpToolsText || findSourceEnabled || groupSendEnabled || selfHealEnabled));
  const limits = resolveProactiveSearchLimits({ maxRounds, maxDirectivesPerRound, maxTotalLookups });
  const { maxRounds: roundLimit, maxDirectivesPerRound: perRoundLimit, maxTotalLookups: totalLookupLimit } = limits;
  const evidenceBlocks = [];
  if (initialOnline?.text) evidenceBlocks.push(initialOnline.text);

  const seenKeys = new Set();
  const allDirectives = [];
  const engines = new Set();
  let totalHits = Number(initialOnline?.info?.count) || 0;
  if (initialOnline?.info?.engine) engines.add(initialOnline.info.engine);

  let currentExtra = initialOnline?.text || '';
  let roundsUsed = 0;
  let delivered = false;

  while (true) {
    const promptPack = personaEngine.buildSystemPrompt({
      channel: personaChannel,
      memoryBlock,
      extraContext: currentExtra,
      queryText: queryText || userText,
      allowArchiveDirective: archiveEnabled,
      allowBrowserDirective: browserEnabled,
      allowFindSourceDirective: findSourceEnabled,
      allowGroupSendDirective: groupSendEnabled,
      allowedGroupIds: groupSendEnabled ? allowedGroupIds : [],
      allowSelfHealDirective: selfHealEnabled,
      mcpToolsText,
    });
    const canAskMore = canDirectiveProbe && roundsUsed < roundLimit && allDirectives.length < totalLookupLimit;
    const generate = async () => {
      signal?.throwIfAborted();
      let active = true;
      const guard = stream ? createStreamDirectiveGuard(delta => {
        if (signal?.aborted || !onDelta) return;
        delivered = true;
        onDelta(delta);
      }) : null;
      try {
        const request = {
          channel, signal, role: (roundsUsed > 0 && proactiveRole) ? proactiveRole : role,
          providerId, system: promptPack.prompt, messages, stream, correlationId,
          onDelta: guard ? delta => { if (active) guard.onDelta(delta); } : null,
        };
        const reply = await llmEngine.chat(request);
        signal?.throwIfAborted();
        recallUsage?.observe(request, reply);
        return { reply, guard };
      } finally { active = false; }
    };

    let recovered = false;
    const { reply, guard } = await generate().catch(async error => {
      signal?.throwIfAborted();
      if (!evidenceBlocks.length || delivered || !isTransientNetworkError(error)) throw error;
      await waitForRetry(0, signal);
      recovered = true;
      return generate();
    });
    signal?.throwIfAborted();

    // A recovery is terminal. Never dispatch directives from the recovered answer.
    let directives = canAskMore && !recovered ? parseProactiveDirectives(reply.text, perRoundLimit) : [];
    if (!directives.length && canAskMore && roundsUsed === 0 && !initialOnline?.text && !stream) {
      const fb = detectKnowledgeGapFallback(reply.text, userText);
      if (fb) directives = [fb];
    }

    if (!archiveEnabled) directives = directives.filter((d) => d.kind !== 'archive_search');
    if (!browserEnabled) directives = directives.filter((d) => d.kind !== 'browser_browse');
    if (!mcpEnabled) directives = directives.filter((d) => d.kind !== 'mcp_tool');
    if (!findSourceEnabled) directives = directives.filter((d) => d.kind !== 'find_source');
    if (!groupSendEnabled) directives = directives.filter((d) => d.kind !== 'send_qq_group');
    const remainingLookups = Math.max(0, totalLookupLimit - allDirectives.length);
    const fresh = directives.filter((d) => !seenKeys.has(directiveKey(d))).slice(0, remainingLookups);
    if (!fresh.length) {
      // 若模型重复发了已查过的指令，不再空转，直接给一轮收口提示（若本来就没指令则直接返回）
      if (directives.length > 0 && canAskMore) {
        const merged = buildCumulativeContext(evidenceBlocks);
        currentExtra = `${merged}\n【检索收口提示】刚才请求的关键词已经查过，请直接根据以上累计资料用自然口吻正式回答，不要再输出检索指令。`;
        roundsUsed = roundLimit;
        continue;
      }
      guard?.flushIfUnreleased();
      return {
        result: { ...reply, text: stripProactiveDirectives(reply.text) },
        promptPack,
        onlineInfo: engines.size
          ? { engine: [...engines].join('+'), count: totalHits, rounds: roundsUsed, lookups: allDirectives.length }
          : (initialOnline?.info || null),
        proactiveTriggered: roundsUsed > 0,
        roundsUsed,
        lookupsUsed: allDirectives.length,
        directive: allDirectives[0] || null,
        directives: allDirectives,
      };
    }

    roundsUsed += 1;
    for (const d of fresh) {
      seenKeys.add(directiveKey(d));
      allDirectives.push(d);
    }

    onProactiveSearch?.({
      ...fresh[0],
      round: roundsUsed,
      maxRounds: roundLimit,
      lookupsUsed: allDirectives.length,
      maxTotalLookups: totalLookupLimit,
      directives: fresh,
    });

    const lookups = await Promise.all(fresh.map((d) => executeProactiveLookup({
      directive: d,
      memoryVault,
      allowArchive: archiveEnabled,
      allowBrowser: browserEnabled,
      allowMcp: mcpEnabled,
      allowGroupSend: groupSendEnabled,
      sendGroupMessage,
      allowSelfHeal: selfHealEnabled,
      selfEvolution,
      videoWatcher,
      memoryEngine,
      memoryViewer,
      memoryGateContext,
      queryText: queryText || userText,
      webExplorer,
      biliExplorer,
      egoExplorer,
      visionEngine,
      imageSourceFinder,
      latestImages,
      mcpClient,
      fetchImpl,
      lookupImpl,
      traceHub,
      channel: isGroupCtx ? 'qq_group' : channel,
      correlationId,
    })));

    for (const lk of lookups) {
      if (lk.text) evidenceBlocks.push(`【第 ${roundsUsed} 轮检索】\n${lk.text}`);
      if (lk.info?.engine) engines.add(lk.info.engine);
      totalHits += Number(lk.info?.count) || 0;
    }

    const cumulative = buildCumulativeContext(evidenceBlocks);
    const reachedLimit = roundsUsed >= roundLimit || allDirectives.length >= totalLookupLimit;
    const progressTag = `检索进度 ${roundsUsed}/${roundLimit} 轮 · 累计 ${allDirectives.length}/${totalLookupLimit} 次`;
    if (reachedLimit) {
      currentExtra = cumulative
        ? `${cumulative}\n【${progressTag} · 已达上限】请直接结合以上累计查到的全部真实资料，用自然口吻完整回答，本轮禁止再输出任何 [[SEARCH:...]] / [[BILI:...]] / [[READ_URL:...]] 指令。`
        : `【${progressTag} · 结果为空】多轮联网后未找到确切资料，请坦诚自然地说没查到准确信息，不要编造，也不要再输出任何检索指令。`;
    } else {
      currentExtra = cumulative
        ? `${cumulative}\n【${progressTag}】如果以上资料已经够用，请直接用自然口吻正式回复（不要再输出指令）；如果还缺关键细节（例如点进链接读正文 [[READ_URL: ...]]，或换精准词深挖），可继续只输出 1～${perRoundLimit} 行新的检索指令（勿重复已查过的词）。`
        : `【${progressTag} · 本轮结果为空】可以换更准确/简短的关键词或英文原名继续搜（每轮最多 ${perRoundLimit} 行），或判断查不到就直接坦诚自然回复。`;
    }
  }
}
