import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';
import { normalizeHumanReply } from './guards.mjs';
import { gatherAutoOnlineContext } from './auto-grounding.mjs';
import { runChatWithProactiveSearch } from './proactive-search.mjs';
import { hasImageSourceIntent } from './image-source.mjs';
import { prepareOutboundImages } from './outbound-image.mjs';

export function createDirectChatService({
  configStore, traceHub, personaEngine, memoryEngine, budgetLedger, llmEngine, memoryVault,
  memoryLifecycle, webExplorer, biliExplorer, visionEngine, selfSkills, ttsClient, humanVerify,
  egoExplorer, interestLoop, imageSourceFinder, mcpClient, dataDir,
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
    const cfg = configStore.load();
    const corrId = traceHub.newCorrelationId('direct');
    const ownerPrivateKeys = ['direct', 'pet', ...(cfg.qq?.ownerQQ ? [`private:${cfg.qq.ownerQQ}`] : [])];
    const recalled = await memoryEngine.recall({
      query: userText,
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
    const mergedOnline = {
      text: [directImageContext, directSourceContext, online.text].filter(Boolean).join('\n\n'),
      info: online.info,
    };
    const webContext = mergedOnline.text;
    const webSearchInfo = online.info;
    const skillCtx = selfSkills.buildSkillContextForText(userText);
    const semanticObs = memoryVault.loadSemanticObservations({ maxChars: cfg.memory?.semanticCoreChars ?? 750 });
    const crossDigest = memoryLifecycle.buildCrossChannelDigest({ excludeChannel: 'direct' });
    const interestSelf = interestLoop.getInterestSummaryText();
    const browseDigest = humanVerify.buildBrowseAndVerifyDigest();
    const openLoopsBlock = memoryLifecycle.buildOpenLoopsBlock();
    const combinedMemory = [semanticObs.text, interestSelf, browseDigest, openLoopsBlock, crossDigest, recalled.text, skillCtx.text].filter(Boolean).join('\n\n');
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
      const imgOut = await prepareOutboundImages(result.text, { dataDir });
      const imgFailNote = (imgOut.targets.length > 0 && !imgOut.images.length && imgOut.errors.length)
        ? `（图片加载失败：${imgOut.errors.map((e) => e.error).join('；').slice(0, 80)}）`
        : '';
      const baseClean = normalizeHumanReply(imgOut.cleanText) || imgOut.cleanText;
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
        try { audio = await ttsClient.synthesize(cleanReply); } catch {}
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
