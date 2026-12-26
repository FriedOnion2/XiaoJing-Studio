import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';
import { normalizeHumanReply } from './guards.mjs';
import { gatherAutoOnlineContext } from './auto-grounding.mjs';
import { runChatWithProactiveSearch } from './proactive-search.mjs';
import { hasImageSourceIntent } from './image-source.mjs';
import { prepareOutboundImages } from './outbound-image.mjs';
import { extractStickerDirectives } from './sticker-store.mjs';
import { parseIntentDirectives, parseMoodDirectives, parseMemoDirectives } from './persona-autonomy.mjs';
import { expandCoreferenceRecallQuery } from './memory.mjs';
import { reconsiderMemoryContext } from './companion-cognition.mjs';

export function createDirectChatService({
  configStore, traceHub, personaEngine, memoryEngine, budgetLedger, llmEngine, memoryVault,
  memoryLifecycle, webExplorer, biliExplorer, visionEngine, selfSkills, ttsClient, humanVerify,
  egoExplorer, interestLoop, imageSourceFinder, mcpClient, stickerStore = null, reminderService = null, screenWatcher = null, qqService = null, selfEvolution = null, videoWatcher = null, personaAutonomy = null, onOwnerReply = null, dataDir,
}) {
  const chatHistoryFile = path.join(dataDir, 'direct-chat-history.json');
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

  async function send({ body, images, userText, turnHistoryEpoch, openStream }) {
    try { onOwnerReply?.('direct'); } catch {}
    const cfg = configStore.load();
    const corrId = traceHub.newCorrelationId('direct');
    const ownerPrivateKeys = ['direct', 'pet', ...(cfg.qq?.ownerQQ ? [`private:${cfg.qq.ownerQQ}`] : [])];
    const earlyDirectHist = memoryLifecycle?.getConversationContext?.('direct', { keepRecent: 4 })?.messages || readDirectHistory().slice(-4);
    const directRecallQuery = expandCoreferenceRecallQuery(userText, earlyDirectHist);
    const recalled = await memoryEngine.recall({
      query: directRecallQuery,
      viewer: { includeGlobal: true, privateKeys: ownerPrivateKeys },
      maxChars: cfg.memory?.maxCharsPrivate ?? 2200,
      limit: cfg.memory?.recallLimit ?? 8,
    });
    let directImageContext = '';
    let directSourceContext = '';
    let visionInfo = null;
    if (images.length > 0) {
      lastDirectImages = { urls: images.slice(0, 3), at: Date.now() };
    }
    if (images.length > 0 && cfg.vision?.enabled !== false && cfg.vision?.enableInDirect !== false) {
      const vis = await visionEngine.describeImages({
        dataUrls: images,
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
    const online = (body.withWebSearch || cfg.explore?.enabled !== false)
      ? await gatherAutoOnlineContext({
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
      : { text: '', info: null };
    let screenContext = '';
    if (body.includeScreen === true && cfg.vision?.enabled !== false && screenWatcher?.describeCurrentScreen) {
      try {
        const scr = await screenWatcher.describeCurrentScreen({ correlationId: corrId });
        if (scr?.ok && scr.description) {
          screenContext = `【老爹刚主动让你看了一眼当前电脑屏幕（视觉模型 ${scr.model || 'vision'} 识别）】\n${scr.description}`;
        }
      } catch {}
    }
    const createdReminder = reminderService?.tryCreateFromText?.(userText, { trusted: true, sourceChannel: 'direct' }) || null;
    const reminderContext = createdReminder
      ? `【系统已为你设定精准定时提醒：${createdReminder.text}（触发时间 ${createdReminder.dueAt}），请在回复里自然确认一句】`
      : '';
    const mergedOnline = {
      text: [screenContext, reminderContext, directImageContext, directSourceContext, online.text].filter(Boolean).join('\n\n'),
      info: online.info,
    };
    const webContext = mergedOnline.text;
    const webSearchInfo = online.info;
    const skillCtx = selfSkills.buildSkillContextForText(userText);
    const semanticObs = memoryVault.loadSemanticObservations({ maxChars: cfg.memory?.semanticCoreChars ?? 750 });
    const vaultBridge = (cfg.memory?.vaultEntityBridgeEnabled !== false && recalled.topBridgeEntities?.length)
      ? memoryVault.searchArchiveByEntities?.({ entities: recalled.topBridgeEntities, limit: 2, maxChars: 480 })
      : null;
    const crossDigest = memoryLifecycle.buildCrossChannelDigest({ excludeChannel: 'direct' });
    const interestSelf = interestLoop.getInterestSummaryText();
    const browseDigest = humanVerify.buildBrowseAndVerifyDigest();
    const rawOpenLoopsBlock = memoryLifecycle.buildOpenLoopsBlock();
    const curMood = personaAutonomy?.load?.()?.mood || '';
    const gatedMem = reconsiderMemoryContext({
      queryText: userText,
      mood: curMood,
      recalledText: recalled.text,
      openLoopsBlock: rawOpenLoopsBlock,
      channel: 'direct',
    });
    const autonomyBlock = personaAutonomy?.buildPromptBlock?.({ queryText: userText, includePrivate: true }) || '';
    const nowPlaying = screenWatcher?.peekNowPlayingMediaCached?.() || null;
    const nowPlayingBlock = nowPlaying?.title
      ? `【老爹电脑正在播放】${nowPlaying.title}${nowPlaying.artist ? ` - ${nowPlaying.artist}` : ''}${nowPlaying.status ? ` (${nowPlaying.status})` : ''}（仅作自然背景线索，话题相关时可顺口聊，不要刻意复读）`
      : '';
    const stickerHint = stickerStore?.buildStickerPromptHint?.() || '';
    const combinedMemory = [autonomyBlock, nowPlayingBlock, semanticObs.text, interestSelf, browseDigest, gatedMem.openLoopsBlock, crossDigest, gatedMem.recalledText, vaultBridge?.text, skillCtx.text, stickerHint].filter(Boolean).join('\n\n');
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

    try {
      const chatOut = await runChatWithProactiveSearch({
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
        messages: [...recent, { role: 'user', content: userText }],
        userText,
        stream: true,
        allowProactive: cfg.explore?.enabled !== false,
        maxRounds: cfg.explore?.maxProactiveRounds ?? 12,
        maxDirectivesPerRound: cfg.explore?.maxDirectivesPerRound ?? 4,
        maxTotalLookups: cfg.explore?.maxTotalLookups ?? 24,
        correlationId: corrId,
        onDelta: (delta) => emit('delta', { delta: String(delta || '').replace(/\*\*/g, '') }),
        onProactiveSearch: (directive) => emit('meta', {
          correlationId: corrId,
          proactiveSearch: directive,
        }),
      });
      const result = chatOut.result;
      const stkOut = extractStickerDirectives(result.text);
      const imgOut = await prepareOutboundImages(stkOut.cleanText, { dataDir });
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
      const parsedDirectIntents = parseIntentDirectives(imgOut.cleanText);
      const parsedDirectMemos = parseMemoDirectives(parsedDirectIntents.cleanedText);
      const parsedDirectMood = parseMoodDirectives(parsedDirectMemos.cleanedText);
      for (const it of parsedDirectIntents.intents) {
        personaAutonomy?.addProspectiveIntent?.({ ...it, source: 'direct_chat' });
      }
      for (const mm of parsedDirectMemos.memos) {
        personaAutonomy?.pinSelfMemo?.({ ...mm, source: 'direct_chat' });
      }
      personaAutonomy?.matchTriggeredIntents?.({ queryText: userText, markFired: true });
      personaAutonomy?.observeOwnerMessage?.({ text: userText, channel: 'direct', selfDriven: true });
      if (parsedDirectMood.moodDirective) {
        personaAutonomy?.applySelfMood?.({ ...parsedDirectMood.moodDirective, source: 'direct_chat' });
      }
      const baseClean = normalizeHumanReply(parsedDirectMood.cleanedText) || parsedDirectMood.cleanedText;
      const cleanReply = imgFailNote
        ? `${baseClean ? `${baseClean}\n` : ''}${imgFailNote}`
        : (baseClean || (imgOut.images.length ? `[发送了 ${imgOut.images.length} 张图片]` : ''));
      const outImages = imgOut.images.map((im) => ({ dataUrl: im.dataUrl, name: im.fileName, mime: im.mime }));
      const nowIso = new Date().toISOString();
      if (directHistoryEpoch === turnHistoryEpoch) {
        const latestHistory = readDirectHistory();
        latestHistory.push({ id: `u-${Date.now()}`, role: 'user', content: userText, at: nowIso });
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
        memoryLifecycle.appendConversationTurn('direct', { userContent: userText, assistantContent: cleanReply, keepRecent, ownerChannel: 'direct' });
      }

      if (body.remember !== false) {
        memoryLifecycle.ingestChatTurn({ title: '独立舱对话', userText, replyText: cleanReply });
      }

      let audio = null;
      if (body.withVoice && (cfg.tts?.mode === 'browser' || cfg.tts?.enabled)) {
        try {
          const prosody = personaAutonomy?.getProsody?.() || {};
          audio = await ttsClient.synthesize(cleanReply, prosody);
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
    }
  }

  return { readDirectHistory, clearHistory, captureEpoch: () => directHistoryEpoch, send };
}
