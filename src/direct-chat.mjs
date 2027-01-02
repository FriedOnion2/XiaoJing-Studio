import { assembleContextBlocks, contextBlocks, gatedMemoryBlocks } from './context-budget.mjs';
import { createRecallUsage } from './recall-usage.mjs';
import { detectPostRecallTrigger, runPostDraftRecall } from './post-recall.mjs';
import { stripBubbleMarkers } from './conversation-turn.mjs';
import { createTurnTrace } from './trace.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';
import { normalizeHumanReply } from './guards.mjs';
import { gatherAutoOnlineContext, smartSearchHint } from './auto-grounding.mjs';
import { runChatWithProactiveSearch } from './proactive-search.mjs';
import { hasImageSourceIntent } from './image-source.mjs';
import { prepareOutboundImages } from './outbound-image.mjs';
import { extractStickerDirectives } from './sticker-store.mjs';
import { parseIntentDirectives, parseMoodDirectives, parseMemoDirectives } from './persona-autonomy.mjs';
import { expandCoreferenceRecallQuery } from './memory.mjs';
import { createRelationshipHistory } from './relationship-history.mjs';
import { gateChatMemory, reconsiderMemoryContext } from './companion-cognition.mjs';
import { parseForgetDirective, executeTargetedForget } from './dream-and-forget.mjs';
import { createVersionChecker, hasVersionQueryIntent } from './version-check.mjs';

export function createDirectChatService({
  agentToolbox, outboxDrafts, cognitiveWorld,
  configStore, traceHub, personaEngine, memoryEngine, budgetLedger, llmEngine, memoryVault,
  memoryLifecycle, webExplorer, biliExplorer, visionEngine, selfSkills, ttsClient, humanVerify,
  egoExplorer, interestLoop, imageSourceFinder, mcpClient, stickerStore = null, reminderService = null, screenWatcher = null, qqService = null, selfEvolution = null, videoWatcher = null, personaAutonomy = null, onOwnerReply = null, watchTogether, dataDir,
}) {
  const relationship = createRelationshipHistory({ dataDir });
  const chatHistoryFile = path.join(dataDir, 'direct-chat-history.json');
  const versionChecker = createVersionChecker();
  let directHistoryEpoch = 0;
  let lastDirectImages = { urls: [], at: 0 };

  function readDirectHistory() {
    try {
      const arr = JSON.parse(fs.readFileSync(chatHistoryFile, 'utf8'));
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  function writeDirectHistory(messages) {
    atomicWriteFile(chatHistoryFile, `${JSON.stringify(messages.slice(-120), null, 2)}\n`, { mode: 0o600 });
  }

  function clearHistory() {
    directHistoryEpoch += 1;
    writeDirectHistory([]);
    memoryLifecycle.clearConversation('direct');
  }

  async function send({ body, images, userText, turnHistoryEpoch, openStream, signal }) {
    const watch = watchTogether?.getStatus?.();
    const watching = watch?.active;
    const sameSession = () => watching && watchTogether.getStatus().sessionEpoch === watch.sessionEpoch;
    const voiceInput = body.voiceInput === true;
    if (voiceInput) watchTogether?.abortVision?.();
    const priorEvents = watching ? watchTogether.getTimelineContext() : [];
    watchTogether?.noteOwnerText(userText, voiceInput);
    try { onOwnerReply?.('direct'); } catch {}
    try { personaAutonomy?.markOwnerInbound?.({ text: userText, channel: 'direct' }); } catch {}
    const cfg = configStore.load();
    const corrId = traceHub.newCorrelationId('direct');
    const forgetTarget = parseForgetDirective(userText);
    if (forgetTarget) {
      const fRes = executeTargetedForget({
        topic: forgetTarget,
        dataDir,
        memoryEngine,
        ownerQQ: cfg.qq?.ownerQQ || '',
        traceHub,
      });
      const emit = openStream();
      const total = (fRes.forgottenMemories || 0) + (fRes.purgedShortTerm || 0) + (fRes.purgedStaging || 0) + (fRes.purgedThoughts || 0) + (fRes.purgedDiaries || 0) + (fRes.relationshipCleaned || 0);
      const reply = fRes.partial
        ? `关于「${fRes.topic}」的记忆我试着清了一遍，但有 ${fRes.failedIds.length} 条没清掉（已逻辑隐藏 ${fRes.forgottenMemories}/${fRes.matchedMemories} 条，清理短期/暂存/念头/日记/关系史共 ${total - fRes.forgottenMemories} 条）。`
        : (total > 0
          ? `好哒，关于「${fRes.topic}」的记忆已经按逻辑遗忘清干净啦（主库 ${fRes.forgottenMemories} 条 · 短期/暂存/念头/日记/关系史 ${total - fRes.forgottenMemories} 条），这条指令本身我也不会写进记忆里。`
          : `我翻了一圈，记忆里本来就没留关于「${fRes.topic}」的内容啦，放心～`);
      emit('delta', { delta: reply });
      emit('done', { text: reply, forgetResult: fRes, skippedMemoryWrite: true });
      return;
    }
    const timing = createTurnTrace(traceHub, 'direct', corrId);
    const ownerPrivateKeys = ['direct', 'pet', ...(cfg.qq?.ownerQQ ? [`private:${cfg.qq.ownerQQ}`] : [])];
    const earlyDirectHist = memoryLifecycle?.getConversationContext?.('direct', { keepRecent: 4 })?.messages || readDirectHistory().slice(-4);
    const directRecallQuery = expandCoreferenceRecallQuery(userText, earlyDirectHist);
    let versionBlock = '';
    const [recalled, online] = await timing.context(
      () => memoryEngine.recall({
        deferHeatRecord: true,
        query: directRecallQuery,
        viewer: { includeGlobal: true, privateKeys: ownerPrivateKeys },
        maxChars: cfg.memory?.maxCharsPrivate ?? 2200,
        limit: cfg.memory?.recallLimit ?? 8,
      }),
      () => (body.withWebSearch || cfg.explore?.enabled !== false)
        ? gatherAutoOnlineContext({
          text: userText,
          forceSearch: Boolean(body.withWebSearch),
          webExplorer,
          biliExplorer,
          egoExplorer,
          visionEngine: cfg.vision?.enabled !== false && cfg.vision?.enableInBili !== false ? visionEngine : null,
          allowBrowser: true,
          traceHub,
          channel: 'direct',
          correlationId: corrId,
        })
        : { text: '', info: null },
    );
    if (hasVersionQueryIntent(userText)) {
      const vInfo = await versionChecker.checkForUpdates({ force: /刷新|重查|最新/.test(userText) }).catch(() => null);
      if (vInfo) {
        const verCtx = `【本机版本与 GitHub 更新实查（可信事实）】${vInfo.summary}${vInfo.releaseUrl ? ` · 发布页：${vInfo.releaseUrl}` : ''}`;
        versionBlock = verCtx;
      }
    }
    let directImageContext = '';
    let directSourceContext = '';
    let visionInfo = null;
    if (images.length > 0) {
      lastDirectImages = { urls: images.slice(0, 3), at: Date.now() };
    }
    if (images.length > 0 && cfg.vision?.enabled !== false && cfg.vision?.enableInDirect !== false) {
      const vis = await visionEngine.describeImages({
        signal, dataUrls: images,
        prompt: '老爹刚在独立舱里发了这些图片给你看。请客观简洁地描述图里的画面主体、文字内容、表情梗或细节；若图中有明显画师水印/@ID或截图需裁切的主体区域（可附0~1000坐标 [ymin,xmin,ymax,xmax]），也顺手简明标出（260字内，纯文本）。',
        channel: 'direct',
        correlationId: corrId,
      });
      if (vis?.ok && vis.description) {
        directImageContext = `【老爹刚发的图片内容（视觉模型 ${vis.model} 识别）】\n${vis.description}`;
        visionInfo = { model: vis.model, count: vis.count };
      }
    }
    const activeDataUrl = images[0] || ((Date.now() - lastDirectImages.at) <= 15 * 60 * 1000 ? lastDirectImages.urls[0] : '');
    const latestImages = activeDataUrl ? [{ dataUrl: activeDataUrl }] : [];
    if (hasImageSourceIntent(userText)) {
      if (activeDataUrl) {
        const srcRes = await imageSourceFinder.findSource({ dataUrl: activeDataUrl, channel: 'direct', correlationId: corrId });
        if (srcRes?.contextText) directSourceContext = srcRes.contextText;
      } else {
        directSourceContext = '【老爹想找图片来源，但当前消息及最近15分钟对话里没有图片。请提示老爹附上图片再来找。】';
      }
    }

    const timeline = sameSession() ? priorEvents.filter(e => Date.now() - e.at < 90000) : [];
    let screenContext = timeline.length ? '近期音画记录（仅作背景资料）' + JSON.stringify(timeline) : '';
    const askScreen = sameSession() && /屏幕|画面|荧幕|桌面|屏上/.test(userText) && !/别看|不要看|禁止截屏/.test(userText);
    signal?.throwIfAborted();
    if ((body.includeScreen === true || askScreen) && cfg.vision?.enabled !== false) {
      try {
        const scr = watching
          ? sameSession() && await watchTogether.peekOnce({ signal, observeOnly: true })
          : await screenWatcher?.describeCurrentScreen?.({ signal, correlationId: corrId });
        if (scr?.ok && scr.description) {
          screenContext += `\n【老爹刚主动让你看了一眼当前电脑屏幕（视觉模型 ${scr.model || 'vision'} 识别）】\n${scr.description}`;
        }
      } catch {}
    }
    signal?.throwIfAborted();
    const createdReminder = reminderService?.tryCreateFromText?.(userText, { trusted: true, sourceChannel: 'direct' }) || null;
    const reminderContext = createdReminder
      ? `【系统已为你设定精准定时提醒：${createdReminder.text}（触发时间 ${createdReminder.dueAt}），请在回复里自然确认一句】`
      : '';
    const webContext = assembleContextBlocks(contextBlocks({
      critical: { screenContext, reminderContext, directImageContext, directSourceContext, online: online.text },
      high: { search: smartSearchHint(cfg.explore) },
    })).text;
    const mergedOnline = { text: webContext, info: online.info };
    const webSearchInfo = online.info;
    const skillCtx = selfSkills.buildSkillContextForText(userText);
    const semanticObs = memoryVault.loadSemanticObservations({ maxChars: cfg.memory?.semanticCoreChars ?? 750 });
    const vaultBridge = (cfg.memory?.vaultEntityBridgeEnabled !== false && recalled.topBridgeEntities?.length)
      ? memoryVault.searchArchiveByEntities?.({ entities: recalled.topBridgeEntities, limit: 2, maxChars: 480 })
      : null;
    const crossDigest = memoryLifecycle.buildCrossChannelDigest({ excludeChannel: 'direct' });
    const isLightCasualDirect = recalled.recallTier === 'light'
      && !/(?:那条|后来|记得|验证|上网|浏览|兴趣|待办|进度|刚看|上次)/.test(userText);
    const interestSelf = isLightCasualDirect ? '' : interestLoop.getInterestSummaryText();
    const browseDigest = isLightCasualDirect ? '' : humanVerify.buildBrowseAndVerifyDigest();
    const rawOpenLoopsBlock = memoryLifecycle.buildOpenLoopsBlock();
    const curMood = personaAutonomy?.load?.()?.mood || '';
    const gatedMem = reconsiderMemoryContext({
      queryText: userText,
      mood: curMood,
      openLoopsBlock: rawOpenLoopsBlock,
      channel: 'direct',
    });
    const autonomyBlock = personaAutonomy?.buildPromptBlock?.({ queryText: userText, includePrivate: true, focusStances: true }) || '';
    const nowPlaying = screenWatcher?.peekNowPlayingMediaCached?.() || null;
    const nowPlayingBlock = nowPlaying?.title
      ? `【老爹电脑正在播放】${nowPlaying.title}${nowPlaying.artist ? ` - ${nowPlaying.artist}` : ''}${nowPlaying.status ? ` (${nowPlaying.status})` : ''}（仅作自然背景线索，话题相关时可顺口聊，不要刻意复读）`
      : '';
    const stickerHint = stickerStore?.buildStickerPromptHint?.() || '';
    const gate = gateChatMemory(recalled, {
      autonomyBlock, semanticObs, interestSelf, browseDigest, openLoops: gatedMem.openLoopsBlock, crossDigest, vaultBridge,
    }, {
      queryText: userText, mood: curMood, recentMessages: earlyDirectHist,
      viewer: { includeGlobal: true, privateKeys: ownerPrivateKeys }, forbiddenTopics: cfg.memory?.forbiddenTopics, doNotMention: cfg.memory?.doNotMention,
    });
    const drafts = outboxDrafts?.conversationHint(userText, gate.context);
    const budget = assembleContextBlocks([
      ...contextBlocks({
        critical: { versionBlock },
        high: { drafts: drafts?.hint, relationship: relationship.buildRelationshipPromptBlock({ ...gate.context, channel: 'direct' }) },
        medium: { skill: skillCtx.text },
        low: { nowPlayingBlock, stickerHint },
      }),
      ...gatedMemoryBlocks(gate),
      { id: 'cognition', priority: 'medium', text: excludeEvidence =>
        cognitiveWorld?.buildCognitionBrief({ query: userText, context: gate.context, excludeEvidence }) },
    ], { maxChars: 8000 - webContext.length - (webContext ? 2 : 0) });
    const combinedMemory = budget.text;
    const promptPack = personaEngine.buildSystemPrompt({
      channel: 'direct',
      memoryBlock: combinedMemory,
      extraContext: webContext,
      queryText: userText,
      allowArchiveDirective: true,
    });

    const history = readDirectHistory();
    const keepRecent = cfg.llm?.historyTurns || 16;
    const { messages } = memoryLifecycle.getConversationContext('direct', { keepRecent });
    const recent = messages.length ? messages : history.slice(-keepRecent).map((m) => ({ role: m.role, content: m.content }));

    const emit = openStream();
    emit('meta', {
      correlationId: corrId,
      revision: promptPack.revision,
      breakdown: promptPack.breakdown,
      recalledCount: recalled.items.length,
      recallMode: recalled.mode,
      webSearch: webSearchInfo,
    });

    const chatMessages = [...gate.filterHistory(recent), { role: 'user', content: userText }];
    let streamed = false;
    try {
      const recallUsage = createRecallUsage(recalled, gate, budget);
      const chatOut = await timing.measure('llmMs', () => runChatWithProactiveSearch({
        signal, agentToolbox, recallUsage,
        llmEngine,
        personaEngine,
        memoryVault,
        allowArchive: true,
        allowBrowser: true,
        allowGroupSend: Boolean(qqService?.sendGroupMessage && Array.isArray(cfg.qq?.allowedGroups) && cfg.qq.allowedGroups.length > 0),
        sendGroupMessage: qqService?.sendGroupMessage || null,
        allowedGroupIds: (cfg.qq?.allowedGroups || []).map((g) => String(g || '').trim()).filter((g) => /^\d{5,15}$/.test(g)),
        allowSelfHeal: Boolean(selfEvolution && cfg.evolution?.enabled !== false),
        selfEvolution,
        videoWatcher,
        memoryEngine,
        memoryGateContext: gate.context,
        memoryViewer: { includeGlobal: true, privateKeys: ownerPrivateKeys },
        webExplorer,
        biliExplorer,
        egoExplorer,
        visionEngine,
        imageSourceFinder,
        latestImages,
        mcpClient,
        traceHub,
        channel: 'direct',
        personaChannel: 'direct',
        role: body.deepThinking ? 'thinking' : 'chat',
        proactiveRole: (!body.deepThinking && cfg.thinking?.applyToProactiveSearch) ? 'thinking' : '',
        providerId: body.deepThinking ? '' : (body.providerId || ''),
        memoryBlock: combinedMemory,
        initialOnline: mergedOnline,
        messages: chatMessages,
        userText,
        stream: true,
        allowProactive: cfg.explore?.enabled !== false,
        maxRounds: cfg.explore?.maxProactiveRounds ?? 12,
        maxDirectivesPerRound: cfg.explore?.maxDirectivesPerRound ?? 4,
        maxTotalLookups: cfg.explore?.maxTotalLookups ?? 24,
        correlationId: corrId,
        onDelta: delta => {
          const part = String(delta || '').replace(/\*\*/g, '');
          if (part.trim()) streamed = true;
          emit('delta', { delta: part });
        },
        onProactiveSearch: (directive) => emit('meta', {
          correlationId: corrId,
          proactiveSearch: directive,
        }),
      }));
      signal?.throwIfAborted();
      const result = chatOut.result;
      const stkOut = extractStickerDirectives(result.text);
      const imgOut = await prepareOutboundImages(stkOut.cleanText, { dataDir, deskRoot: cfg.desk?.rootDir || path.join(dataDir, 'xiaojing-desk') });
      if (stickerStore && stkOut.tags.length) {
        for (const tag of stkOut.tags.slice(0, 1)) {
          const hit = stickerStore.matchSticker(tag);
          if (hit?.buffer) {
            imgOut.images.push({
              dataUrl: `data:${hit.mime};base64,${hit.buffer.toString('base64')}`,
              fileName: hit.name || hit.file,
              mime: hit.mime,
            });
          }
        }
      }
      const imgFailNote = (imgOut.targets.length > 0 && !imgOut.images.length && imgOut.errors.length)
        ? `（图片加载失败：${imgOut.errors.map((e) => e.error).join('；').slice(0, 80)}）`
        : '';
      const preMatchedIntentIds = (personaAutonomy?.matchTriggeredIntents?.({ queryText: userText, markFired: false }) || [])
        .slice(0, 3)
        .map((x) => x.id)
        .filter(Boolean);
      const parsedDirectIntents = parseIntentDirectives(imgOut.cleanText);
      const parsedDirectMemos = parseMemoDirectives(parsedDirectIntents.cleanedText);
      const parsedDirectMood = parseMoodDirectives(parsedDirectMemos.cleanedText);
      const draftText = stripBubbleMarkers(parsedDirectMood.cleanedText);
      const revisedText = detectPostRecallTrigger(userText, draftText) ? await runPostDraftRecall({
        userText, draftText, memoryEngine,
        firstRecallIds: recallUsage.ids(), viewer: gate.context.viewer,
        gateContext: { ...gate.context, channel: 'direct' }, messages: chatMessages,
        systemPrompt: promptPack.prompt, isCancelled: () => signal?.aborted || directHistoryEpoch !== turnHistoryEpoch,
        llmChat: opts => llmEngine.chat({ ...opts, signal, channel: 'direct', correlationId: corrId,
          providerId: body.deepThinking ? '' : (body.providerId || '') }),
      }) : draftText;
      signal?.throwIfAborted();
      if (preMatchedIntentIds.length) {
        personaAutonomy?.markIntentFired?.(preMatchedIntentIds);
      }
      for (const it of parsedDirectIntents.intents) {
        personaAutonomy?.addProspectiveIntent?.({ ...it, source: 'direct_chat' });
      }
      for (const mm of parsedDirectMemos.memos) {
        personaAutonomy?.pinSelfMemo?.({ ...mm, source: 'direct_chat' });
      }
      if (personaAutonomy?.commitOwnerTurn) {
        personaAutonomy.commitOwnerTurn({
          text: userText,
          replyText: revisedText,
          moodDirective: parsedDirectMood.moodDirective,
          channel: 'direct',
        });
      } else {
        personaAutonomy?.observeOwnerMessage?.({ text: userText, channel: 'direct', selfDriven: true });
        if (parsedDirectMood.moodDirective) {
          personaAutonomy?.applySelfMood?.({ ...parsedDirectMood.moodDirective, source: 'direct_chat' });
        }
      }
      const baseClean = normalizeHumanReply(revisedText) || revisedText;
      const cleanReply = imgFailNote
        ? `${baseClean ? `${baseClean}\n` : ''}${imgFailNote}`
        : (baseClean || (imgOut.images.length ? `[发送了 ${imgOut.images.length} 张图片]` : ''));
      if (!streamed && cleanReply) emit('delta', { delta: cleanReply });
      const outImages = imgOut.images.map((im) => ({ dataUrl: im.dataUrl, name: im.fileName, mime: im.mime }));
      const nowIso = new Date().toISOString();
      if (directHistoryEpoch === turnHistoryEpoch) {
        if (budget.keptIds.includes('drafts')) drafts.acknowledge(cleanReply);
        const latestHistory = readDirectHistory();
        const userId = `u-${Date.now()}`;
        latestHistory.push({ id: userId, role: 'user', content: userText, at: nowIso });
        latestHistory.push({
          id: `a-${Date.now()}`,
          role: 'assistant',
          content: cleanReply,
          ...(outImages.length ? { images: outImages } : {}),
          at: nowIso,
          model: result.model,
          requestId: result.requestId,
          latencyMs: result.latencyMs,
          usage: result.usage,
          revision: promptPack.revision,
        });
        writeDirectHistory(latestHistory);
        for (const img of imgOut.images) outboxDrafts?.acknowledgeImage?.(img.path,
          cfg.desk?.rootDir || path.join(dataDir, 'xiaojing-desk'), 'desktop', { owner: cfg.qq?.ownerQQ, bytes: img.buffer });
        if (body.remember !== false) relationship.observeOwnerMessage(userText, userId);
        memoryLifecycle.appendConversationTurn('direct', { userContent: userText, assistantContent: cleanReply, keepRecent, ownerChannel: 'direct' });
      }

      if (body.remember !== false) {
        memoryLifecycle.ingestChatTurn({ title: '独立舱对话', userText, replyText: cleanReply });
      }

      if (sameSession()) watchTogether.timeline.record('assistant', cleanReply);
      let audio = null;
      if (body.withVoice && (cfg.tts?.mode === 'browser' || cfg.tts?.enabled)) {
        try {
          const prosody = personaAutonomy?.getProsody?.() || {};
          audio = body.sentenceSpeech === true
            ? { sentences: true, clientSide: cfg.tts?.mode === 'browser' }
            : await timing.measure('ttsMs', () => ttsClient.synthesize(cleanReply, { ...prosody, signal }));
        } catch {}
      }

      emit('done', {
        text: cleanReply,
        images: outImages,
        reasoning: result.reasoning || '',
        model: result.model,
        providerName: result.providerName,
        requestId: result.requestId,
        latencyMs: result.latencyMs,
        usage: result.usage,
        revision: promptPack.revision,
        audio,
        budget: budgetLedger.checkGate('direct'),
      });
    } catch (error) {
      emit('error', {
        message: String(error?.message || error),
        diagnostics: error?.diagnostics || null,
      });
    } finally { timing.finish(); }
  }

  return { readDirectHistory, clearHistory, captureEpoch: () => directHistoryEpoch, send };
}
