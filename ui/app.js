(() => {
  'use strict';

  const TOKEN = window.__XJ_TOKEN__ || '';
  const $ = (id) => document.getElementById(id);

  const TAB_TITLES = {
    chat: '对话舱',
    space: '小鲸的空间',
    persona: '人格调校',
    memory: '记忆连续性',
    models: '模型与额度',
    channels: 'QQ 与自主通道',
    explore: '自由探索与 B 站',
    evolution: '自我迭代',
    verify: '协助验证',
    diagnostics: '链路诊断 · 去DSH',
  };

  const state = {
    overview: null,
    activeTab: 'chat',
    chatSending: false,
    pendingImages: [],
    sse: null,
    traces: [],
    toastTimer: null,
    lastExplore: null,
    stage: null,
    stageSpeaking: false,
    stageImportSlot: 'idle',
    voiceCall: false,
    recognition: null,
    lastAgentFinished: new Set(),
    agentPrimed: false,
    agentPoll: null,
  };

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(msg, isError = false) {
    const el = $('toast');
    if (!el) return;
    el.textContent = String(msg || '');
    el.className = isError ? 'toast error' : 'toast';
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.add('hidden'), isError ? 4500 : 2800);
  }

  function authUrl(url) {
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}token=${encodeURIComponent(TOKEN)}`;
  }

  async function api(url, options = {}) {
    if (window.XJCommon?.api) return window.XJCommon.api(url, options);
    const body = options.body && typeof options.body === 'object' ? JSON.stringify(options.body) : options.body;
    const res = await fetch(url, { ...options, headers: { 'content-type': 'application/json', 'x-xj-token': TOKEN, ...(options.headers || {}) }, ...(body !== undefined ? { body } : {}) });
    let data; try { data = await res.json(); } catch { throw new Error('服务器返回非 JSON 响应'); }
    if (!res.ok || data.ok === false) throw new Error(data.error || 'HTTP ' + res.status); return data;
  }

  function splitCsv(val) {
    return String(val ?? '')
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function switchTab(tab) {
    if (!TAB_TITLES[tab]) return;
    state.activeTab = tab;
    $('pageTitle').textContent = TAB_TITLES[tab];
    document.querySelectorAll('#navTabs .nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    document.querySelectorAll('.tab-panel').forEach((sec) => {
      sec.classList.toggle('active', sec.id === `tab-${tab}`);
    });
    if (tab === 'space' || tab === 'models') void window.XJOcean?.refresh(tab);
    if (tab === 'persona') void loadPersonaInspect();
    if (tab === 'memory') void loadMemoryList();
    if (tab === 'diagnostics') void loadTraces();
  }

  function renderSidebarAndTopbar(ov) {
    const cfg = ov.config || {};
    const persona = ov.persona || {};
    const ind = ov.independence || {};
    const usage = ov.budget?.usage?.total || { costCNY: 0 };
    const dailyCap = ov.budget?.limits?.dailyMaxCNY || 0;
    const qq = ov.qq || {};

    $('sbRev').textContent = persona.revision || '--';
    const detachEl = $('sbDetach');
    detachEl.textContent = `${ind.detachedScore ?? 0}/${ind.totalCore ?? 0}`;
    detachEl.className = `pill ${(ind.detachedScore >= ind.totalCore && ind.totalCore > 0) ? 'pill-ok' : 'pill-warn'}`;

    $('sbCost').textContent = `¥${Number(usage.costCNY || 0).toFixed(3)}`;
    const qqEl = $('sbQq');
    qqEl.textContent = qq.running ? (qq.connected ? '在线' : '重连中') : '待机';
    qqEl.className = `pill ${qq.connected ? 'pill-ok' : qq.running ? 'pill-warn' : 'pill-muted'}`;

    const providers = cfg.llm?.providers || [];
    const activeProv = providers.find((p) => p.id === cfg.llm?.activeProviderId) || providers[0];
    $('topModelBadge').textContent = activeProv ? `模型：${activeProv.model}` : '模型：未配置';
    $('topBudgetBadge').textContent = dailyCap > 0
      ? `额度：¥${Number(usage.costCNY || 0).toFixed(2)} / ¥${dailyCap}`
      : `额度：¥${Number(usage.costCNY || 0).toFixed(2)}（不限）`;
  }

  function renderTraceRow(e) {
    const cls = e.level === 'error' ? 'trace-item error' : e.level === 'warn' ? 'trace-item warn' : 'trace-item';
    const pill = e.level === 'error' ? 'pill-err' : e.level === 'warn' ? 'pill-warn' : 'pill-ok';
    const metaStr = e.meta && Object.keys(e.meta).length ? JSON.stringify(e.meta) : '';
    return `<div class="${cls}">
      <div class="row between wrap gap-8">
        <div class="row gap-8">
          <span class="pill ${pill}">${esc(e.stage)}</span>
          <code>${esc(e.channel)}</code>
          <strong>${esc(e.summary)}</strong>
        </div>
        <span class="muted">${esc(String(e.at || '').replace('T', ' ').slice(0, 19))} · ${esc(e.correlationId || '')}</span>
      </div>
      ${metaStr ? `<div class="muted mt-8"><code>${esc(metaStr)}</code></div>` : ''}
    </div>`;
  }

  function connectTraceSse() {
    if (state.sse) { try { state.sse.close(); } catch {} }
    const pill = $('sseStatusPill');
    const es = new EventSource(authUrl('/api/traces/stream'));
    state.sse = es;
    es.onopen = () => {
      if (pill) { pill.textContent = 'SSE 实时在线'; pill.className = 'pill pill-ok'; }
    };
    es.onerror = () => {
      if (pill) { pill.textContent = 'SSE 重连中'; pill.className = 'pill pill-warn'; }
    };
    es.onmessage = (evt) => {
      try {
        const entry = JSON.parse(evt.data);
        state.traces.unshift(entry);
        if (state.traces.length > 200) state.traces.length = 200;
        if (state.activeTab === 'diagnostics') renderTraceList();
        if (entry?.meta?.spaceUpdated) void window.XJOcean?.refresh('profile');
        if (entry?.stage === 'reminder_due' && entry?.summary) {
          showToast(entry.summary);
        }
        if (entry?.stage === 'watch_comment' && entry?.summary) {
          appendChatBubble('assistant', entry.summary, `陪看 · ${entry.meta?.modeLabel || '一起看'}`);
          $('chatMessages').scrollTop = $('chatMessages').scrollHeight;
        }
        if (entry?.stage === 'watch_state') {
          window.dispatchEvent(new CustomEvent('xj:watch-state'));
        }
      } catch {}
    };
  }

  function setMediaSrc(el, url) {
    if (!el) return;
    if (!el.dataset) el.dataset = {};
    if (!url) {
      if (el.dataset.src) { el.removeAttribute?.('src'); el.dataset.src = ''; }
      return;
    }
    if (el.dataset.src !== url) {
      el.dataset.src = url;
      el.src = url;
      if (el.tagName === 'VIDEO') try { el.load?.(); } catch {}
    }
  }

  let preferredAsset = null;
  window.setSpacePortrait = name => {
    if (preferredAsset === name) return;
    preferredAsset = name;
    if (state.stage) renderStage(state.stage);
  };

  function renderStage(stage) {
    const s = stage || { enabled: state.overview?.config?.ui?.stageEnabled !== false, idle: { exists: false }, speaking: { exists: false }, hasAny: false, hasCustom: false };
    state.stage = s;
    const enabled = s.enabled !== false;
    $('chatStage')?.classList.toggle('hidden', !enabled);
    if ($('btnToggleStage')) $('btnToggleStage').textContent = enabled ? '隐藏立绘' : '显示立绘';
    $('btnClearStage')?.classList.toggle('hidden', !s.hasCustom);

    const idle = preferredAsset ? {
      exists: true, kind: /\.(mp4|webm)$/i.test(preferredAsset) ? 'video' : 'image',
      url: '/character/' + encodeURIComponent(preferredAsset),
    } : s.idle;
    state.displayIdle = idle;
    setMediaSrc($('stageIdleVideo'), idle?.kind === 'video' ? idle.url : '');
    setMediaSrc($('stageIdleImg'), idle?.kind === 'image' ? idle.url : '');
    setMediaSrc($('stageSpeakingVideo'), s.speaking?.kind === 'video' ? s.speaking.url : '');
    setMediaSrc($('stageSpeakingImg'), s.speaking?.kind === 'image' ? s.speaking.url : '');
    setStageSpeaking(state.stageSpeaking);
  }

  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  reducedMotion?.addEventListener?.('change', () => setStageSpeaking(state.stageSpeaking));

  function setStageSpeaking(speaking) {
    state.stageSpeaking = Boolean(speaking);
    $('stageFrame')?.classList.toggle('is-speaking', state.stageSpeaking);
    const s = state.stage || {};
    const useSpeak = state.stageSpeaking && s.speaking?.exists;
    const active = useSpeak ? s.speaking : (state.displayIdle?.exists ? state.displayIdle : null);
    $('stageIdleVideo')?.classList.toggle('hidden', !(active && !useSpeak && active.kind === 'video'));
    $('stageIdleImg')?.classList.toggle('hidden', !(active && !useSpeak && active.kind === 'image'));
    $('stageSpeakingVideo')?.classList.toggle('hidden', !(active && useSpeak && active.kind === 'video'));
    $('stageSpeakingImg')?.classList.toggle('hidden', !(active && useSpeak && active.kind === 'image'));
    for (const id of ['stageIdleVideo', 'stageSpeakingVideo']) {
      const video = $(id);
      if (!video?.dataset?.src) continue;
      if (reducedMotion?.matches || s.enabled === false || video.classList.contains('hidden')) video.pause?.();
      else video.play?.()?.catch(() => {});
    }
    $('stageEmptyPlaceholder')?.classList.toggle('hidden', Boolean(active));
  }

  function renderJournal({ emotionJournal }) {
    const list = $('emotionJournal');
    if (!list) return;
    const entries = Array.isArray(emotionJournal) ? emotionJournal.filter(item => item?.mood).slice(-3) : [];
    list.hidden = !entries.length;
    list.replaceChildren(...entries.map(({ mood, trigger, at }) => {
      const row = document.createElement('li');
      row.dataset.mood = mood;
      const label = document.createElement('b');
      label.textContent = mood;
      const detail = document.createElement('span');
      detail.textContent = trigger || '';
      row.title = [at, mood, trigger].filter(Boolean).join(' · ');
      row.append(label, detail);
      return row;
    }));
  }

  const refreshPersona = window.XJCommon?.watchPersona?.($('stageFrame'), renderJournal) ?? (() => {});
  const bindVoice = window.XJCommon?.createVoiceMeter?.($('stageFrame'), setStageSpeaking) ?? (audio => {
    audio.addEventListener('play', () => setStageSpeaking(true));
    for (const event of ['ended', 'pause', 'error']) audio.addEventListener(event, () => setStageSpeaking(false));
  });

  function playVoice(box, id, url) {
    let audio = $(id);
    if (!audio) {
      audio = document.createElement('audio');
      audio.id = id;
      audio.controls = true;
      audio.style.width = '100%';
      bindVoice(audio);
      $(box).replaceChildren(audio);
    }
    audio.pause();
    audio.src = authUrl(url);
    const playing = audio.play();
    playing.catch(() => {});
    return { audio, playing };
  }

  function speakInBrowser(text) {
    const clean = String(text || '').replace(/```[\s\S]*?```/g, '').trim();
    if (!clean || !('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') return false;
    try {
      $('chatAudioPlayer')?.pause();
      $('ttsTestPlayer')?.pause();
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(clean.slice(0, 220));
      const voices = window.speechSynthesis.getVoices?.() || [];
      const zh = voices.find((x) => /zh[-_]CN/i.test(x.lang)) || voices.find((x) => /zh/i.test(x.lang));
      if (zh) u.voice = zh;
      u.lang = zh?.lang || 'zh-CN';
      u.rate = 1.03;
      u.onstart = () => setStageSpeaking(true);
      u.onend = u.onerror = () => setStageSpeaking(false);
      window.speechSynthesis.speak(u);
      return true;
    } catch {
      setStageSpeaking(false);
      return false;
    }
  }

  const voice = window.__xjVoiceController = {
    active: null, listening: false, state: 'idle', gen: 0, request: null, playback: null,
    interrupt({ nextTranscript = '' } = {}) {
      voice.gen++;
      voice.state = 'interrupted';
      voice.request?.abort();
      voice.request = null;
      voice.playback?.abort();
      voice.playback = null;
      state.chatSending = false;
      $('btnSendChat').disabled = false;
      try { $('chatAudioPlayer')?.pause(); } catch {}
      try { window.speechSynthesis?.cancel(); } catch {}
      if (!nextTranscript) $('chatHint').textContent = state.voiceCall ? '正在听…' : '已打断';
      setStageSpeaking(false);
      if (nextTranscript.trim()) void sendChatMessage(nextTranscript);
    },
    receive(phrase, final) {
      if (!phrase.trim()) return;
      if (final) voice.interrupt({ nextTranscript: phrase });
      else {
        if (state.chatSending || voice.playback || state.stageSpeaking) voice.interrupt();
        voice.state = 'transcribing';
      }
    },
  };

  async function speakReply(text, clientSide) {
    const gen = voice.gen;
    const playback = voice.playback = new AbortController();
    const { signal } = playback;
    const current = () => !signal.aborted && gen === voice.gen;
    voice.state = 'speaking';
    try {
      const { playSentences } = await import('/speech.js');
      await playSentences(text.replace(/```[\s\S]*?```/g, ''), async sentence => {
        const result = clientSide ? null : await api('/api/tts/speak', {
          method: 'POST', signal, body: { text: sentence, sentenceSpeech: true },
        });
        if (!current()) return;
        await new Promise((resolve, reject) => {
          let player;
          function finish(error) {
            if (player) player.onended = player.onerror = null;
            signal.removeEventListener('abort', cancel);
            if (error) reject(error);
            else resolve();
          }
          const cancel = () => finish();
          signal.addEventListener('abort', cancel, { once: true });
          if (result?.audioUrl) {
            const { audio, playing } = playVoice('chatAudioBox', 'chatAudioPlayer', result.audioUrl);
            player = audio;
            audio.onended = cancel;
            audio.onerror = () => finish(new Error('音频播放失败'));
            playing.catch(finish);
          } else {
            const u = new SpeechSynthesisUtterance(sentence);
            u.lang = 'zh-CN';
            u.rate = 1.03;
            u.onstart = () => { if (current()) setStageSpeaking(true); };
            u.onend = cancel;
            u.onerror = () => finish(new Error('朗读中断'));
            window.speechSynthesis.speak(u);
          }
        });
      }, current);
    } catch (error) {
      if (current()) showToast(error.message, true);
    } finally {
      if (current()) {
        voice.playback = null;
        voice.state = state.voiceCall ? 'listening' : 'idle';
        setStageSpeaking(false);
      }
    }
  }

  function scheduleVoiceListen() {
    if (!state.voiceCall || !state.recognition) return;
    if (!voice.request && !voice.playback) voice.state = 'listening';
    if (voice.listening) return;
    try { state.recognition.start(); voice.listening = true; } catch (error) {
      if (error.name !== 'InvalidStateError') { toggleVoiceCall(); showToast(error.message, true); }
    }
  }

  function toggleVoiceCall() {
    const button = $('btnVoiceCall');
    if (state.voiceCall) {
      state.voiceCall = false;
      const rec = state.recognition;
      if (voice.listening) {
        try { rec.abort(); } catch { voice.active = null; voice.listening = false; }
      } else voice.active = null;
      state.recognition = null;
      voice.interrupt();
      voice.state = 'idle';
      button?.classList.remove('on'); button?.setAttribute('aria-pressed', 'false');
      return;
    }
    if (voice.active) { showToast('请先结束单次录音'); return; }
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) { showToast('当前浏览器不支持实时语音识别，请使用支持 SpeechRecognition 的浏览器。', true); return; }
    try {
      const rec = new Recognition();
      rec.lang = 'zh-CN'; rec.continuous = true; rec.interimResults = true;
      rec.onresult = (event) => {
        if (!state.voiceCall || voice.active !== rec) return;
        let phrase = '';
        for (let i = event.resultIndex || 0; i < event.results.length; i++) {
          if (!event.results[i].isFinal && event.results[i][0]?.transcript?.trim()) {
            voice.receive(event.results[i][0].transcript, false);
          }
          if (event.results[i].isFinal) phrase += event.results[i][0]?.transcript || '';
        }
        if (phrase.trim()) voice.receive(phrase.trim(), true);
      };
      rec.onerror = (event) => { if (state.voiceCall && event.error !== 'no-speech' && event.error !== 'aborted') showToast(`语音识别暂不可用：${event.error}`, true); };
      rec.onend = () => {
        if (voice.active !== rec) return;
        voice.listening = false;
        if (state.voiceCall) setTimeout(scheduleVoiceListen, 250);
        else voice.active = null;
      };
      voice.active = state.recognition = rec; state.voiceCall = true;
      $('chkChatVoice').checked = true;
      button?.classList.add('on'); button?.setAttribute('aria-pressed', 'true');
      scheduleVoiceListen();
    } catch (error) { voice.active = null; state.voiceCall = false; state.recognition = null; showToast(`无法启动语音通话：${error.message}`, true); }
  }

  function agentPillText(agent) {
    const seconds = Math.max(0, Number(agent.elapsedSec) || 0);
    const duration = seconds >= 3600 ? `${Math.floor(seconds / 3600)}h${String(Math.floor(seconds % 3600 / 60)).padStart(2, '0')}m` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`;
    return `🤖 ${agent.label || agent.id} 干活中 ${duration}`;
  }

  async function pollAgentStatus() {
    if (document.hidden) return;
    try {
      const data = await api('/api/agents/status');
      const active = Array.isArray(data.active) ? data.active : [];
      document.querySelectorAll('#agentWatchPill').forEach((pill) => {
        const agent = active[0];
        pill.hidden = !agent;
        pill.textContent = agent ? agentPillText(agent) : '';
        pill.classList.toggle('is-active', Boolean(agent));
      });
      for (const item of (data.recentFinished || [])) {
        const key = `${item.id}:${item.finishedAt}`;
        if (!state.lastAgentFinished.has(key)) {
          if (state.agentPrimed) showToast(`✅ ${item.label || item.id} 刚完工（历时 ${item.elapsedSec}s），老爹快去验收吧！`);
          state.lastAgentFinished.add(key);
        }
      }
      state.agentPrimed = true;
      while (state.lastAgentFinished.size > 40) state.lastAgentFinished.delete(state.lastAgentFinished.values().next().value);
    } catch {}
  }

  function bindStageParallax() {
    const frame = $('stageFrame');
    const hint = $('live2dCompatHint');
    if (!frame) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const liveUrl = state.overview?.config?.live2d?.url || state.overview?.config?.live2dUrl || state.overview?.config?.stage?.live2dUrl;
    if (hint && liveUrl) {
      hint.hidden = false;
      hint.textContent = '已检测到 Live2D 模型地址，正在检查运行时…';
      void mountLive2dModel(String(liveUrl), frame, hint);
    } else if (hint) {
      hint.hidden = false;
      hint.textContent = '可配置 .model3.json 地址启用 Live2D；当前使用兼容立绘模式。';
    }
    if (reduced) return;
    frame.addEventListener('pointermove', (event) => {
      const rect = frame.getBoundingClientRect();
      const x = (event.clientX - rect.left) / rect.width - .5;
      const y = (event.clientY - rect.top) / rect.height - .5;
      frame.style.setProperty('--look-x', `${x * 5}px`);
      frame.style.setProperty('--look-y', `${y * 4}px`);
      frame.style.setProperty('--tilt', `${x * 1.5}deg`);
    });
    frame.addEventListener('pointerleave', () => { frame.style.removeProperty('--look-x'); frame.style.removeProperty('--look-y'); frame.style.removeProperty('--tilt'); });
  }

  async function mountLive2dModel(url, frame, hint) {
    const PIXI = window.PIXI;
    const Live2DModel = window.Live2DModel || PIXI?.live2d?.Live2DModel;
    if (!PIXI?.Application || !Live2DModel?.from || frame.dataset.live2dMounted) {
      hint.textContent = '当前未检测到 Cubism / PIXI Live2D 运行时，已保留现有活体立绘。';
      return;
    }
    let app;
    try {
      app = new PIXI.Application({ width: frame.clientWidth, height: frame.clientHeight, backgroundAlpha: 0, antialias: true, autoDensity: true, resolution: window.devicePixelRatio || 1 });
      if (typeof app.init === 'function') await app.init({ width: frame.clientWidth, height: frame.clientHeight, backgroundAlpha: 0, antialias: true, autoDensity: true, resolution: window.devicePixelRatio || 1 });
      const canvas = app.canvas || app.view;
      if (!canvas) throw new Error('PIXI canvas unavailable');
      canvas.dataset.live2dCanvas = 'true';
      Object.assign(canvas.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', zIndex: '0', pointerEvents: 'none' });
      const model = await Live2DModel.from(url);
      const scale = Math.min(frame.clientWidth / Math.max(model.width || 1, 1), frame.clientHeight / Math.max(model.height || 1, 1)) * .92;
      model.scale?.set?.(scale);
      model.anchor?.set?.(.5, .5);
      model.x = frame.clientWidth / 2; model.y = frame.clientHeight / 2;
      app.stage.addChild(model);
      frame.prepend(canvas);
      frame.dataset.live2dMounted = 'true';
      for (const id of ['stageIdleVideo', 'stageIdleImg', 'stageSpeakingVideo', 'stageSpeakingImg', 'stageEmptyPlaceholder']) $(id)?.classList.add('hidden');
      hint.textContent = 'Live2D 模型已挂载。';
      window.addEventListener('resize', () => {
        const width = frame.clientWidth; const height = frame.clientHeight;
        try { app.renderer?.resize?.(width, height); model.x = width / 2; model.y = height / 2; } catch {}
      }, { passive: true });
    } catch {
      try { app?.destroy?.(true, { children: true, texture: true, baseTexture: true }); } catch {}
      hint.textContent = 'Live2D 加载失败，已保留现有活体立绘作为兼容模式。';
    }
  }

  // ── Tab 1: 对话舱 ──
  function renderBubbleImages(container, images = []) {
    if (!Array.isArray(images) || !images.length) return;
    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;margin-top:8px';
    for (const item of images) {
      const src = typeof item === 'string' ? item : item?.dataUrl;
      if (!src || !/^data:image\//i.test(src)) continue;
      const img = document.createElement('img');
      img.src = src;
      img.alt = item?.name || '小鲸发送的图片';
      img.style.cssText = 'max-width:260px;max-height:260px;border-radius:10px;border:1px solid rgba(255,255,255,.14);cursor:pointer;object-fit:contain;background:rgba(0,0,0,.2)';
      img.addEventListener('click', () => { window.open(src, '_blank', 'noopener'); });
      wrap.appendChild(img);
    }
    if (wrap.childElementCount > 0) container.appendChild(wrap);
  }

  function appendChatBubble(role, text, metaText = '', images = []) {
    const box = $('chatMessages');
    const hint = box.querySelector('.empty-hint');
    if (hint) hint.remove();
    const div = document.createElement('div');
    div.className = `msg ${role}`;
    const bodyEl = document.createElement('div');
    bodyEl.className = 'msg-body';
    bodyEl.textContent = text;
    div.appendChild(bodyEl);
    renderBubbleImages(div, images);
    const metaEl = document.createElement('div');
    metaEl.className = 'msg-meta';
    metaEl.textContent = metaText;
    if (!metaText) metaEl.classList.add('hidden');
    div.appendChild(metaEl);
    box.appendChild(div);
    while (box.childElementCount > 160) box.firstElementChild.remove();
    box.scrollTop = box.scrollHeight;
    return { div, bodyEl, metaEl };
  }

  async function loadChatHistory() {
    const data = await api('/api/chat/history');
    const box = $('chatMessages');
    box.innerHTML = '';
    if (!data.messages || !data.messages.length) {
      box.innerHTML = '<div class="empty-hint"><strong>今天想聊点什么？</strong><span>可以发一张图，或按下语音和小鲸聊聊。</span></div>';
      return;
    }
    for (const m of data.messages) {
      const meta = m.role === 'assistant'
        ? [m.model, m.latencyMs ? `${m.latencyMs}ms` : '', m.usage?.costCNY != null ? `¥${Number(m.usage.costCNY).toFixed(4)}` : '', m.revision ? `rev:${m.revision}` : ''].filter(Boolean).join(' · ')
        : String(m.at || '').replace('T', ' ').slice(0, 19);
      appendChatBubble(m.role === 'user' ? 'user' : 'assistant', m.content || '', meta, m.images || []);
    }
  }

  function renderPendingImages() {
    const box = $('chatImagePreview');
    if (!box) return;
    if (!state.pendingImages.length) {
      box.style.display = 'none';
      box.innerHTML = '';
      return;
    }
    box.style.display = 'flex';
    box.innerHTML = state.pendingImages.map((du, i) => (
      `<div style="position:relative;display:inline-block;">`
      + `<img src="${du}" style="height:56px;width:56px;object-fit:cover;border-radius:8px;border:1px solid #334155;" />`
      + `<button type="button" data-rm-img="${i}" style="position:absolute;top:-6px;right:-6px;width:18px;height:18px;border-radius:99px;border:none;background:#ef4444;color:#fff;font-size:11px;cursor:pointer;line-height:18px;padding:0;">×</button>`
      + `</div>`
    )).join('');
  }

  let readingImages = 0;
  function addImageFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => f && f.type && f.type.startsWith('image/'));
    for (const f of files) {
      if (state.pendingImages.length + readingImages >= 3) { showToast('单次最多附带 3 张图片', true); break; }
      if (f.size > 4 * 1024 * 1024) { showToast(`图片 ${f.name || ''} 超过 4MB，已跳过`, true); continue; }
      if (!/^image\/(?:png|jpe?g|gif|webp)$/i.test(f.type)) { showToast('不支持该图片格式', true); continue; }
      readingImages++;
      try {
        const reader = new FileReader();
        reader.onload = () => {
          readingImages--;
          if (typeof reader.result === 'string') {
            state.pendingImages.push(reader.result);
            renderPendingImages();
          }
        };
        reader.onerror = reader.onabort = () => { readingImages--; };
        reader.readAsDataURL(f);
      } catch {
        readingImages--;
        showToast('图片读取失败', true);
      }
    }
  }

  async function sendChatMessage(transcript = '') {
    if (state.chatSending) return;
    if (!transcript && readingImages) { showToast('图片正在读取，请稍候', true); return; }
    const input = $('chatInput');
    const text = transcript || input.value.trim();
    const images = transcript ? [] : state.pendingImages.slice(0, 3);
    if (!text && !images.length) return;

    if (voice.playback) voice.interrupt();
    const request = voice.request = new AbortController();
    const { signal } = request;
    voice.state = 'thinking';
    state.chatSending = true;
    if (!transcript) {
      input.value = '';
      state.pendingImages = [];
      renderPendingImages();
    }
    $('btnSendChat').disabled = true;
    $('chatHint').textContent = images.length ? '视觉模型正在看图，随后由小鲸回复…' : '小鲸正在思考并流式回复…';

    const bubbleLabel = images.length ? `${text ? `${text}\n` : ''}[附带 ${images.length} 张图片]` : text;
    appendChatBubble('user', bubbleLabel, new Date().toLocaleTimeString());
    const assistantBubble = appendChatBubble('assistant', '…', '');
    let fullText = '';

    const includeScreen = Boolean($('chkChatScreen')?.checked);
    if ($('chkChatScreen')) $('chkChatScreen').checked = false;
    try {
      const res = await fetch('/api/chat/stream', {
        signal,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-xj-token': TOKEN },
        body: JSON.stringify({
          text,
          images,
          providerId: $('chatProviderSelect').value || '',
          deepThinking: Boolean($('chkChatDeepThink')?.checked),
          remember: $('chkChatRemember').checked,
          withWebSearch: Boolean($('chkChatWebSearch')?.checked),
          voiceInput: Boolean(transcript),
          sentenceSpeech: true,
          withVoice: state.voiceCall || $('chkChatVoice').checked,
          includeScreen,
        }),
      });
      if (!res.ok || !res.body) {
        const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buf = '';
      let evName = 'message';
      let gotTerminalEvent = false;

      while (true) {
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.trimEnd();
          if (line.startsWith('event:')) {
            evName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            const payload = JSON.parse(line.slice(5).trim() || '{}');
            if (evName === 'meta') {
              const bd = payload.breakdown || {};
              $('inspectorMeta').textContent = [
                `链路ID：${payload.correlationId || '--'}`,
                `身份版本：rev:${payload.revision || '--'}`,
                `系统提示：${bd.totalChars || 0} 字（≈${bd.estimatedTokens || 0} tok）`,
                `召回记忆：${payload.recalledCount ?? 0} 条（${payload.recallMode || 'none'}）`,
                payload.webSearch ? `联网检索：${payload.webSearch.engine}（${payload.webSearch.count} 条）` : '',
                `命中章节：${(bd.includedSections || []).join('、') || '--'}`,
              ].filter(Boolean).join('\n');
            } else if (evName === 'delta') {
              fullText += payload.delta || '';
              assistantBubble.bodyEl.textContent = fullText;
              $('chatMessages').scrollTop = $('chatMessages').scrollHeight;
            } else if (evName === 'done') {
              void refreshPersona();
              gotTerminalEvent = true;
              const finalText = payload.text != null ? payload.text : fullText;
              assistantBubble.bodyEl.textContent = finalText || '(空回复)';
              if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
                window.dispatchEvent(new CustomEvent('xj:assistant-reply', { detail: { text: finalText || '' } }));
              }
              if (Array.isArray(payload.images) && payload.images.length) {
                renderBubbleImages(assistantBubble.div, payload.images);
                $('chatMessages').scrollTop = $('chatMessages').scrollHeight;
              }
              const u = payload.usage || {};
              assistantBubble.metaEl.textContent = `${payload.model || ''} · ${payload.latencyMs || 0}ms · ${u.totalTokens || 0} tok · ¥${Number(u.costCNY || 0).toFixed(4)} · rev:${payload.revision || '--'}`;
              assistantBubble.metaEl.classList.remove('hidden');
              if (payload.reasoning) {
                $('inspectorMeta').textContent += `\n\n【思考摘要】\n${String(payload.reasoning).slice(0, 800)}`;
              }
              if (payload.audio?.sentences) {
                void speakReply(finalText, payload.audio.clientSide);
              } else if (payload.audio?.audioUrl) {
                playVoice('chatAudioBox', 'chatAudioPlayer', payload.audio.audioUrl);
              } else if (payload.audio?.clientSide || ($('chkChatVoice')?.checked && state.overview?.config?.tts?.mode === 'browser')) {
                if (speakInBrowser(payload.audio?.text || payload.text || fullText)) {
                  $('chatAudioBox').textContent = '浏览器原生朗读中 (speechSynthesis)';
                }
              }
              void loadOverview({ applyForms: false });
            } else if (evName === 'error') {
              gotTerminalEvent = true;
              throw new Error(payload.message || '上游模型调用失败');
            }
          }
        }
      }
      if (!gotTerminalEvent) {
        throw new Error('回复流提前结束（未收到完成信号），请重试');
      }
      $('chatHint').textContent = '就绪 · 本地回环加密通道';
    } catch (err) {
      if (signal.aborted) return;
      if (text) input.value = [input.value, text].filter(Boolean).join(' ');
      if (!state.pendingImages.length && images.length) {
        state.pendingImages = images;
        renderPendingImages();
      }
      assistantBubble.div.className = 'msg error';
      assistantBubble.bodyEl.textContent = fullText ? `${fullText}\n\n[中断：${err.message}]` : `调用失败：${err.message}`;
      $('chatHint').textContent = '本轮失败（已保留草稿，详细诊断已记入链路账本）';
      showToast(err.message, true);
    } finally {
      if (voice.request !== request) {
        if (assistantBubble.bodyEl.textContent === '…') assistantBubble.div.remove();
        return;
      }
      voice.request = null;
      if (!voice.playback) voice.state = state.voiceCall ? 'listening' : 'idle';
      state.chatSending = false;
      $('btnSendChat').disabled = false;
      input.focus();
      if (state.voiceCall && !state.chatSending) scheduleVoiceListen();
    }
  }

  // ── Tab 2: 人格调校 ──
  function fillPersonaConfigForm(cfg) {
    const p = cfg.persona || {};
    const b = p.budgets || {};
    setFieldValueSafe('budgetDirect', b.directChatChars ?? 5200);
    setFieldValueSafe('budgetQqPrivate', b.qqPrivateChars ?? 3600);
    setFieldValueSafe('budgetQqGroup', b.qqGroupChars ?? 2800);
    setFieldValueSafe('budgetAutonomous', b.autonomousChars ?? 4200);
    setFieldValueSafe('chkHumanStyle', p.includeHumanStyleProtocol !== false);
    setFieldValueSafe('chkQunSummary', Boolean(p.includeQunSummaryInGroup));
    setFieldValueSafe('chkKnowledge', Boolean(p.includeKnowledgeInChat));
  }

  async function loadPersonaInspect() {
    const channel = $('personaChannel').value || 'direct';
    const query = $('personaSampleQuery').value.trim();
    const qs = new URLSearchParams({ channel });
    if (query) qs.set('query', query);
    const data = await api(`/api/persona/inspect?${qs.toString()}`);
    const info = data.inspect || {};
    const assembled = data.assembled || {};
    const audit = info.audit || { checks: [] };

    $('personaRevTag').textContent = `rev:${info.revision || '--'}`;
    $('personaBudgetStat').textContent = `已注入 ${info.injectedChars || 0} / 预算 ${info.budgetChars || 0} 字（原文共 ${info.totalSourceChars || 0} 字）`;
    const badge = $('personaAuditBadge');
    badge.textContent = `${audit.passed || 0}/${audit.total || 0} ${audit.ok ? '全部通过' : '需关注'}`;
    badge.className = `pill ${audit.ok ? 'pill-ok' : 'pill-warn'}`;

    $('personaAuditList').innerHTML = (audit.checks || []).map((c) => `
      <div class="check-item row between gap-8">
        <span>${c.ok ? '✅' : '⚠️'} ${esc(c.name)}</span>
        <span class="muted">${esc(c.detail)}</span>
      </div>`).join('');

    const cfg = state.overview?.config?.persona || {};
    const pinned = cfg.pinnedHeadings || [];
    const excluded = cfg.excludedHeadings || [];

    $('personaSectionsBody').innerHTML = (info.sections || []).map((s) => {
      const isPin = pinned.some((k) => s.title.includes(k));
      const isEx = excluded.some((k) => s.title.includes(k));
      const stPill = s.included ? '<span class="pill pill-ok">已注入</span>'
        : s.excluded ? '<span class="pill pill-err">已排除</span>'
        : '<span class="pill pill-muted">超预算</span>';
      return `<tr>
        <td>${'· '.repeat(Math.max(0, (s.level || 1) - 1))}${esc(s.title)}</td>
        <td>${s.chars}</td>
        <td>${stPill}</td>
        <td class="muted">${esc(s.reason)}</td>
        <td>
          <button class="btn btn-ghost btn-sm" data-sec-act="pin" data-title="${esc(s.title)}">${isPin ? '取消置顶' : '置顶'}</button>
          <button class="btn btn-danger-ghost btn-sm" data-sec-act="exclude" data-title="${esc(s.title)}">${isEx ? '恢复' : '排除'}</button>
        </td>
      </tr>`;
    }).join('');

    const bd = assembled.breakdown || {};
    $('promptBreakdownStat').textContent = `总 ${bd.totalChars || 0} 字 · ≈${bd.estimatedTokens || 0} tok（身份 ${bd.identityChars || 0} / 记忆 ${bd.memoryChars || 0}）`;
    const preview = data.memoryPreview;
    $('memorySelectionStat').textContent = query
      ? `候选 ${preview?.candidateCount || 0} 条，筛选保留 ${preview?.items?.length || 0} 条。模拟不计热度，实际对话还会考虑近期历史和模型限制。`
      : '输入测试词可以预览筛选结果。模拟预览不计入热度。';
    $('personaPromptPreview').textContent = assembled.prompt || '';
  }

  async function togglePersonaSection(action, title) {
    const p = state.overview?.config?.persona || {};
    let pinned = [...(p.pinnedHeadings || [])];
    let excluded = [...(p.excludedHeadings || [])];
    if (action === 'pin') {
      if (pinned.some((k) => title.includes(k))) pinned = pinned.filter((k) => !title.includes(k));
      else { pinned.push(title); excluded = excluded.filter((k) => !title.includes(k)); }
    } else if (action === 'exclude') {
      if (excluded.some((k) => title.includes(k))) excluded = excluded.filter((k) => !title.includes(k));
      else { excluded.push(title); pinned = pinned.filter((k) => !title.includes(k)); }
    }
    await api('/api/config', { method: 'POST', body: { persona: { pinnedHeadings: pinned, excludedHeadings: excluded } } });
    showToast('章节策略已热生效');
    await loadOverview({ applyForms: false, force: true });
    await loadPersonaInspect();
  }

  // ── Tab 3: 记忆连续性 ──
  function renderMemoryStats(st, cfg) {
    const s = st || {};
    const kb = s.bytes ? `${(s.bytes / 1024).toFixed(1)} KB` : '0 KB';
    $('memoryStatsGrid').innerHTML = [
      ['数据库状态', `${s.exists ? '已就绪' : '未初始化'} · ${s.integrity || '--'}`],
      ['文件体积', kb],
      ['事件 / 向量', `${s.events || 0} 事件 / ${s.vectors || 0} 向量`],
      ['活动 / 归档 / 墓碑', `${s.active || 0} / ${s.archived || 0} / ${s.forgotten || 0}`],
      ['当前库路径', s.path || '--'],
      ['可见度分布', Object.entries(s.byVisibility || {}).map(([k, v]) => `${k}:${v}`).join(' · ') || '空'],
    ].map(([k, v]) => `<div class="kv-box"><div class="kv-label">${esc(k)}</div><div class="kv-val">${esc(v)}</div></div>`).join('');

    if (cfg?.paths?.dshSourceContinuityDb && !$('dshSourceInput').value) {
      setFieldValueSafe('dshSourceInput', cfg.paths.dshSourceContinuityDb);
    }
  }

  async function loadMemoryList() {
    const status = $('memFilterStatus').value || 'active';
    const scope = $('memFilterScope').value || 'all';
    const data = await api(`/api/memory/list?status=${encodeURIComponent(status)}&scope=${encodeURIComponent(scope)}&limit=80`);
    renderMemoryStats(data.stats, state.overview?.config);
    const items = data.items || [];
    if (!items.length) {
      $('memoryList').innerHTML = '<div class="muted">当前筛选下暂无记忆条目。</div>';
      return;
    }
    $('memoryList').innerHTML = items.map((it) => {
      const p = it.payload || {};
      const body = p.text || p.detail || p.claim || '';
      const isPin = Boolean(p.pinned);
      const isArch = it.status === 'archived';
      return `<div class="mem-item">
        <div class="row between wrap gap-8">
          <div class="row gap-8">
            <span class="pill ${isPin ? 'pill-ok' : 'pill-muted'}">${isPin ? '📌 锚点' : esc(it.status)}</span>
            <code>${esc(it.scope?.visibility)}:${esc(it.scope?.key)}</code>
            <strong>${esc(p.title || '(无标题)')}</strong>
          </div>
          <div class="row gap-8">
            <button class="btn btn-ghost btn-sm" data-mem-id="${esc(it.id)}" data-mem-act="${isPin ? 'unpin' : 'pin'}">${isPin ? '取消置顶' : '置顶'}</button>
            <button class="btn btn-ghost btn-sm" data-mem-id="${esc(it.id)}" data-mem-act="${isArch ? 'restore' : 'archive'}">${isArch ? '恢复' : '归档'}</button>
            <button class="btn btn-danger-ghost btn-sm" data-mem-id="${esc(it.id)}" data-mem-act="forget">墓碑删除</button>
          </div>
        </div>
        <p>${esc(body)}</p>
        <div class="muted mt-8">ID: ${esc(it.id)} · 来源: ${esc(it.source?.kind || '--')} · 更新: ${esc(String(it.updatedAt || '').slice(0, 19).replace('T', ' '))}</div>
      </div>`;
    }).join('');
  }

  // ── Tab 4: 模型与额度 ──
  function renderModelsAndBudget(ov) {
    const cfg = ov.config || {};
    const b = cfg.budget || {};
    const usage = ov.budget?.usage?.total || { costCNY: 0, totalTokens: 0, calls: 0 };
    const maxCNY = Number(b.dailyMaxCNY || 0);
    const pct = maxCNY > 0 ? Math.min(100, Math.round((usage.costCNY / maxCNY) * 100)) : 0;

    $('budgetBarLabel').textContent = maxCNY > 0
      ? `今日花费 ¥${Number(usage.costCNY || 0).toFixed(4)} / ¥${maxCNY}（${usage.calls || 0} 次 · ${usage.totalTokens || 0} tok）`
      : `今日花费 ¥${Number(usage.costCNY || 0).toFixed(4)}（不限 · ${usage.calls || 0} 次）`;
    $('budgetBarPct').textContent = maxCNY > 0 ? `${pct}%` : '不限';
    $('budgetBarFill').style.width = `${pct}%`;

    setFieldValueSafe('cfgDailyMaxCNY', b.dailyMaxCNY ?? 20);
    setFieldValueSafe('cfgDailyMaxTokens', b.dailyMaxTokens ?? 0);
    setFieldValueSafe('cfgCapDirect', b.perChannelCNY?.direct ?? 0);
    setFieldValueSafe('cfgCapQq', b.perChannelCNY?.qq ?? 20);
    setFieldValueSafe('cfgCapAuto', b.perChannelCNY?.autonomous ?? 5);
    setFieldValueSafe('cfgAlertRatio', b.alertRatio ?? 0.8);

    const llm = cfg.llm || {};
    setFieldValueSafe('cfgTemp', llm.temperature ?? 0.85);
    setFieldValueSafe('cfgMaxTokens', llm.maxTokens ?? 1600);
    setFieldValueSafe('cfgTimeoutMs', llm.timeoutMs ?? 60000);
    setFieldValueSafe('cfgHistoryTurns', llm.historyTurns ?? 16);

    const providers = llm.providers || [];
    const secrets = ov.secrets?.providers || {};

    // 更新对话舱下拉框（合并实时探测到的可用模型）
    const sel = $('chatProviderSelect');
    const prevSel = sel.value;
    const liveData = window.XJCommon?.getLiveModels?.() || null;
    const liveExtraIds = new Set((liveData?.extraProviders || []).map((p) => p.id));
    const chosenId = prevSel && (providers.some((p) => p.id === prevSel) || liveExtraIds.has(prevSel))
      ? prevSel
      : (llm.activeProviderId || providers[0]?.id || '');
    sel.innerHTML = window.XJCommon?.buildProviderOptionsHtml
      ? window.XJCommon.buildProviderOptionsHtml(providers, chosenId, liveData)
      : providers.map((p) => `<option value="${esc(p.id)}">${esc(p.name)} (${esc(p.model)})</option>`).join('');
    sel.value = chosenId;

    $('providersList').innerHTML = providers.map((p) => {
      const sec = secrets[p.id] || { configured: false, masked: '', source: 'none' };
      const isActive = p.id === llm.activeProviderId;
      const isAgy = p.transport === 'agy-cli' || /^agy-cli:/i.test(p.baseURL || '');
      const statusBadge = isAgy
        ? '<span class="pill pill-ok">官方 CLI 模式（无需 API Key）</span>'
        : `<span class="pill ${sec.configured ? 'pill-ok' : 'pill-warn'}">${sec.configured ? `密钥:${esc(sec.masked)} (${esc(sec.source)})` : '未设密钥'}</span>`;
      const extraField = isAgy
        ? `<label>agy.exe 路径（留空自动探测）<input type="text" data-field="cliPath" value="${esc(p.cliPath || '')}" placeholder="留空自动查 PATH / LocalAppData\\agy\\bin" /></label>`
        : '<label>更新 API Key（留空不变）<input type="password" data-field="apiKey" placeholder="输入新 Key 后点击保存" /></label>';
      return `<div class="provider-card" data-prov-id="${esc(p.id)}">
        <div class="row between wrap gap-8">
          <div class="row gap-8">
            <strong>${esc(p.name)}</strong>
            <code>${esc(p.id)}</code>
            <code>${esc(p.protocol || p.transport || 'openai-chat')}</code>
            ${isActive ? '<span class="pill pill-ok">当前默认</span>' : ''}
            ${statusBadge}
          </div>
          <div class="row gap-8">
            ${isActive ? '' : `<button class="btn btn-ghost btn-sm" data-prov-act="activate" data-id="${esc(p.id)}">设为默认</button>`}
            <button class="btn btn-ghost btn-sm" data-prov-act="test" data-id="${esc(p.id)}">${isAgy ? '测连通 (agy models)' : '测连通 (/models)'}</button>
            <button class="btn btn-primary btn-sm" data-prov-act="save" data-id="${esc(p.id)}">保存</button>
            ${providers.length > 1 ? `<button class="btn btn-danger-ghost btn-sm" data-prov-act="delete" data-id="${esc(p.id)}">删除</button>` : ''}
          </div>
        </div>
        <div class="form-grid mt-8">
          <label>Base URL<input type="text" data-field="baseURL" value="${esc(p.baseURL || '')}" /></label>
          <label>模型名<input type="text" data-field="model" value="${esc(p.model || '')}" /></label>
          <label>输入/输出单价 (¥/1M tok)
            <div class="row gap-8">
              <input class="flex-1" type="number" step="0.1" data-field="inPrice" value="${p.inputPricePer1MCNY ?? 0}" />
              <input class="flex-1" type="number" step="0.1" data-field="outPrice" value="${p.outputPricePer1MCNY ?? 0}" />
            </div>
          </label>
          ${extraField}
        </div>
      </div>`;
    }).join('');
  }

  // ── Tab 5: QQ / 自主 / 语音 ──
  function renderChannels(ov) {
    const cfg = ov.config || {};
    const qq = ov.qq || {};
    const qqCfg = cfg.qq || {};
    const secQq = ov.secrets?.qq || {};

    const pill = $('qqRunPill');
    pill.textContent = qq.running ? (qq.connected ? '已连接 OneBot' : '连接中/重试') : '待机（未启动）';
    pill.className = `pill ${qq.connected ? 'pill-ok' : qq.running ? 'pill-warn' : 'pill-muted'}`;
    $('qqConflictBanner').classList.toggle('hidden', !qq.ports?.surfcore3100Conflict);

    const st = qq.stats || {};
    $('qqStatusGrid').innerHTML = [
      ['SnowLuma 端口', `HTTP 3000:${qq.ports?.snowlumaHttp3000 ? '开' : '关'} · WS 3001:${qq.ports?.snowlumaWs3001 ? '开' : '关'}`],
      ['旧桥冲突 (3100)', qq.ports?.surfcore3100Conflict ? '⚠️ 运行中' : '无冲突'],
      ['账号信息', qq.selfInfo ? `${qq.selfInfo.nickname} (${qq.selfInfo.userId})` : '--'],
      ['消息统计', `收 ${st.received || 0} / 过滤 ${st.filtered || 0} / 发 ${st.replied || 0} / 拦 ${st.blocked || 0}`],
    ].map(([k, v]) => `<div class="kv-box"><div class="kv-label">${esc(k)}</div><div class="kv-val">${esc(v)}</div></div>`).join('');

    setFieldValueSafe('qqWsUrl', qqCfg.wsUrl || '');
    setFieldValueSafe('qqHttpUrl', qqCfg.httpUrl || '');
    setFieldValueSafe('qqSnowlumaHome', qqCfg.snowlumaHomeDir || '');
    setFieldValueSafe('qqOwner', qqCfg.ownerQQ || '');
    setFieldValueSafe('qqAllowedGroups', (qqCfg.allowedGroups || []).join(', '));
    setFieldValueSafe('qqAllowedPrivates', (qqCfg.allowedPrivates || []).join(', '));
    setFieldValueSafe('qqProtectedNames', (qqCfg.protectedNames || []).join(', '));
    setFieldValueSafe('qqProtectedIds', (qqCfg.protectedIds || []).join(', '));
    setFieldValueSafe('chkGroupMention', qqCfg.groupRequireMention !== false);
    setFieldValueSafe('chkSplitLong', qqCfg.splitLongReplies !== false);
    $('qqWsTokenMask').textContent = secQq.wsToken?.configured ? `(${secQq.wsToken.masked})` : '(自动探测)';
    $('qqHttpTokenMask').textContent = secQq.httpToken?.configured ? `(${secQq.httpToken.masked})` : '(自动探测)';

    // Autonomous
    const auto = ov.autonomous || {};
    const autoCfg = cfg.autonomous || {};
    const autoPill = $('autoRunPill');
    autoPill.textContent = auto.running ? '定时运行中' : '待机';
    autoPill.className = `pill ${auto.running ? 'pill-ok' : 'pill-muted'}`;
    setFieldValueSafe('autoInterval', autoCfg.intervalMinutes ?? 60);
    setFieldValueSafe('autoStartH', autoCfg.activeHoursStart ?? 0);
    setFieldValueSafe('autoEndH', autoCfg.activeHoursEnd ?? 0);
    setFieldValueSafe('chkAutoUseLlm', Boolean(autoCfg.useLlmOnWake));
    setFieldValueSafe('chkGrowthRecall', autoCfg.growthRecall !== false);

    const outbox = auto.outbox || [];
    $('autoOutboxList').innerHTML = outbox.length
      ? outbox.map((x) => `<div class="outbox-item">
          <div class="row between"><span class="muted">${esc(String(x.at || '').replace('T', ' ').slice(0, 19))}</span><code>${esc(x.model || 'local')}</code></div>
          <p>${esc(x.text || '')}</p>
        </div>`).join('')
      : '<div class="muted">暂无主动消息，可点击「只读快照」或「立即思考唤醒」测试。</div>';

    // TTS
    const ttsCfg = cfg.tts || {};
    const secTts = ov.secrets?.tts || {};
    setFieldValueSafe('ttsMode', ttsCfg.mode || 'browser');
    setFieldValueSafe('ttsBaseUrl', ttsCfg.baseUrl || 'http://127.0.0.1:8765');
    setFieldValueSafe('ttsModel', ttsCfg.model || 'tts-1');
    setFieldValueSafe('ttsVoice', ttsCfg.voice || 'alloy');
    setFieldValueSafe('ttsCharacter', ttsCfg.character || '');
    setFieldValueSafe('ttsMaxChars', ttsCfg.maxChars ?? 140);
    setFieldValueSafe('chkTtsEnabled', Boolean(ttsCfg.enabled));
    if ($('ttsApiKeyMask')) $('ttsApiKeyMask').textContent = secTts.apiKey?.configured ? `(${secTts.apiKey.masked})` : '';
    const qqDetails = $('qqExtDetails');
    if (qqDetails && !qqDetails.dataset?.userToggled) {
      qqDetails.open = Boolean(qq.running || qqCfg.enabled || qqCfg.ownerQQ);
    }
  }

  // ── Tab 6: 链路诊断 & 去DSH ──
  function renderDiagnostics(ov) {
    const ind = ov.independence || { items: [] };
    $('diagDetachScore').textContent = `${ind.detachedScore ?? 0} / ${ind.totalCore ?? 0} 核心独立`;
    $('diagDetachScore').className = `pill ${(ind.detachedScore >= ind.totalCore && ind.totalCore > 0) ? 'pill-ok' : 'pill-warn'}`;
    const coreItems = (ind.items || []).filter((it) => !it.optional);
    const optItems = (ind.items || []).filter((it) => Boolean(it.optional));
    const renderItem = (it) => `
      <div class="check-item row between wrap gap-8">
        <div><strong>${it.independent ? '✅' : (it.optional ? '⚪' : '⏳')} ${esc(it.title)}</strong></div>
        <span class="muted">${esc(it.detail)}</span>
      </div>`;
    $('independenceList').innerHTML = coreItems.map(renderItem).join('');
    if ($('optionalExtensionsList')) $('optionalExtensionsList').innerHTML = optItems.map(renderItem).join('');
    if ($('optionalExtSummary')) {
      const ready = optItems.filter((x) => x.key !== 'dsh_coexist' && x.independent).length;
      const total = optItems.filter((x) => x.key !== 'dsh_coexist').length;
      $('optionalExtSummary').textContent = `(${ready}/${total} 已启用)`;
    }
  }

  function renderTraceList() {
    const ch = $('traceFilterChannel').value;
    const st = $('traceFilterStage').value;
    const filtered = state.traces.filter((e) => (!ch || e.channel === ch) && (!st || e.stage === st));
    $('traceList').innerHTML = filtered.length
      ? filtered.slice(0, 120).map(renderTraceRow).join('')
      : '<div class="muted">暂无匹配的追踪事件。</div>';
  }

  async function loadTraces() {
    const ch = $('traceFilterChannel').value;
    const st = $('traceFilterStage').value;
    const qs = new URLSearchParams();
    if (ch) qs.set('channel', ch);
    if (st) qs.set('stage', st);
    const data = await api(`/api/traces?${qs.toString()}`);
    state.traces = data.events || [];
    renderTraceList();
  }

  // ── Tab 6: 自由探索与 B 站 ──
  function renderExploreMeta(ov) {
    const exp = ov.explore || {};
    const hb = $('headlessBadge');
    if (hb) {
      if (exp.hasEgoBrowser) {
        hb.textContent = 'Ego Lite AI 浏览器：已就绪';
        hb.className = 'pill pill-ok';
      } else if (exp.hasHeadlessBrowser) {
        hb.textContent = 'Chrome/Edge 无头渲染：就绪';
        hb.className = 'pill pill-ok';
      } else {
        hb.textContent = '轻量抓正文已就绪（Ego 为可选扩展）';
        hb.className = 'pill pill-muted';
      }
    }
    const bp = $('biliStatusPill');
    if (bp) {
      const b = exp.bili || {};
      bp.textContent = b.hasCredentials ? `只读已认证${b.accountName ? ` · ${b.accountName}` : ''}` : '只读游客模式（热门/详情可用）';
      bp.className = `pill ${b.hasCredentials ? 'pill-ok' : 'pill-warn'}`;
    }
    const feeds = ov.config?.explore?.rssFeeds || [];
    const bar = $('rssPresetBar');
    if (bar) {
      bar.innerHTML = feeds.map((f) => `<button class="btn btn-ghost btn-sm" data-rss-url="${esc(f.url)}">📡 ${esc(f.name)}</button>`).join('');
    }
    renderInterestGraph(exp.interestGraph);
  }

  function renderInterestGraph(graph) {
    const box = $('interestTopicList');
    if (!box) return;
    const topics = graph?.topics || [];
    if (!topics.length) {
      box.innerHTML = '<div class="muted">暂时没有候选主题。可以留空。</div>';
      return;
    }
    box.innerHTML = topics.slice(0, 8).map((t) => `
      <div class="mem-item">
        <div class="row between wrap gap-8">
          <div class="row gap-8">
            <span class="pill ${t.status === 'done' ? 'pill-ok' : 'pill-warn'}">${t.localOnly ? '复盘建议 · 只在本地' : t.status === 'done' ? '已浏览' : '候选'}</span>
            <code>${esc(t.sourceHint || 'auto')}</code>
            <strong>${esc(t.topic)}</strong>
          </div>
          <div class="row gap-8">
            <button class="btn btn-ghost btn-sm" data-int-run="${esc(t.topic)}" data-int-src="${esc(t.sourceHint || 'auto')}">单次查询</button>
            <button class="btn btn-danger-ghost btn-sm" data-int-del="${esc(t.id)}">删</button>
          </div>
        </div>
        ${t.cardSummary ? `<p class="muted">${esc(t.cardSummary)}</p>` : ''}
      </div>`).join('');
  }

  function showExploreDigest(digest, headerNote = '') {
    if (!digest) return;
    const shotFile = digest.screenshotUrl ? digest.screenshotUrl.split('/').pop() : '';
    state.lastExplore = { title: digest.title, url: digest.url, text: digest.compactText, screenshotFilename: shotFile };
    const sb = $('spillBadge');
    if (sb) {
      sb.textContent = `落盘省Token：${digest.savedPct}% (${digest.rawChars}→${digest.digestChars}字)`;
      sb.className = 'pill pill-ok';
    }
    const shotBox = $('exploreShotPreview');
    const vBtn = $('btnVisionAnalyze');
    if (digest.screenshotUrl && shotBox) {
      shotBox.innerHTML = `<img src="${esc(authUrl(digest.screenshotUrl))}" alt="网页截图" style="max-width:100%;max-height:240px;border-radius:8px;border:1px solid var(--border);" />`;
      shotBox.classList.remove('hidden');
      vBtn?.classList.remove('hidden');
    } else {
      shotBox?.classList.add('hidden');
      vBtn?.classList.add('hidden');
    }
    $('webReaderOutput').textContent = `${headerNote ? `${headerNote}\n\n` : ''}${digest.compactText}`;
  }

  function renderBiliCards(items) {
    if (!items || !items.length) {
      $('biliResults').innerHTML = '<div class="muted">没有找到相关 B 站内容。</div>';
      return;
    }
    $('biliResults').innerHTML = items.map((v) => `
      <div class="mem-item">
        <div class="row between wrap gap-8">
          <div><strong>${esc(v.title)}</strong> <code>${esc(v.bvid)}</code></div>
          <div class="row gap-8">
            <button class="btn btn-ghost btn-sm" data-bili-detail="${esc(v.bvid)}">详情</button>
            <button class="btn btn-primary btn-sm" data-bili-chat="${esc(`看下这个 B 站视频《${v.title}》（UP：${v.author}，${v.bvid}）：\n简介：${v.desc || '无'}\n\n别光介绍内容，说说你看完最真实的看法或槽点：`)}">带入聊</button>
          </div>
        </div>
        <div class="muted mt-8">UP：${esc(v.author || '--')} · 播放：${v.play || 0} · 弹幕：${v.danmaku || 0}${v.tname ? ` · ${esc(v.tname)}` : ''}</div>
        ${v.desc ? `<p class="muted">${esc(v.desc)}</p>` : ''}
      </div>`).join('');
  }

  const dirtyFormIds = new Set();
  function isFieldProtected(id) {
    const el = $(id);
    return Boolean(el && (dirtyFormIds.has(id) || document.activeElement === el));
  }
  function setFieldValueSafe(id, value, { force = false } = {}) {
    const el = $(id);
    if (!el || (!force && isFieldProtected(id))) return;
    if (el.type === 'checkbox') el.checked = Boolean(value);
    else el.value = value ?? '';
  }
  function clearDirtyFormIds(ids = null) {
    if (ids) for (const id of ids) dirtyFormIds.delete(id);
    else dirtyFormIds.clear();
  }
  document.addEventListener?.('input', (event) => { if (event.target?.id) dirtyFormIds.add(event.target.id); });
  document.addEventListener?.('change', (event) => { if (event.target?.id) dirtyFormIds.add(event.target.id); });

  let overviewReqSeq = 0;
  function clearPanelDirty(panelId) {
    const controls = document.getElementById(panelId)?.querySelectorAll?.('input[id], textarea[id], select[id]') || [];
    for (const el of controls) dirtyFormIds.delete(el.id);
  }
  async function loadOverview({ applyForms = true, force = false } = {}) {
    const reqSeq = ++overviewReqSeq;
    const ov = await (window.XJCommon?.fetchOverview ? window.XJCommon.fetchOverview({ force }) : api('/api/overview'));
    if (reqSeq !== overviewReqSeq) return;
    const protectedValues = new Map();
    if (applyForms) for (const el of (document.querySelectorAll?.('input[id], textarea[id], select[id]') || [])) {
      if (isFieldProtected(el.id)) protectedValues.set(el.id, { value: el.value, checked: el.checked });
    }
    state.overview = ov;
    renderSidebarAndTopbar(ov);
    renderStage(ov.stage);
    if (applyForms) fillPersonaConfigForm(ov.config || {});
    renderMemoryStats(ov.memory, ov.config);
    if (applyForms) { renderModelsAndBudget(ov); renderChannels(ov); renderExploreMeta(ov); }
    renderDiagnostics(ov);
    renderOnboardingAndMcp(ov);
    for (const [id, draft] of protectedValues) { const el = $(id); if (el) { el.value = draft.value; if (el.type === 'checkbox') el.checked = draft.checked; } }
  }

  function renderOnboardingAndMcp(ov) {
    const ob = ov.onboarding || {};
    const banner = $('onboardingBanner');
    if (banner) {
      banner.style.display = ob.needsOnboarding ? 'block' : 'none';
      const parts = [];
      if (!ob.identityReady) {
        parts.push(ob.identityTooShort ? '检测到 IDENTITY.md 不足 30 字（需人工补全或确认）' : '缺少初始人格 IDENTITY.md');
      }
      if (!ob.modelReady) parts.push(ob.hasAgy ? '尚未配置可用模型' : '选一个云端模板并贴入 API Key 即可开聊');
      $('onboardingStatusHint').textContent = parts.join(' · ');
      const presets = ob.cloudPresets || [];
      const bar = $('obPresetBar');
      if (bar && presets.length && !bar.childElementCount) {
        bar.innerHTML = presets.map((p) => `<button type="button" class="btn btn-ghost btn-sm" data-ob-preset="${esc(p.id)}">${esc(p.name)}</button>`).join('');
      }
    }
    const newBar = $('newProvPresetBar');
    if (newBar && (ob.cloudPresets || []).length && !newBar.childElementCount) {
      newBar.innerHTML = ob.cloudPresets.map((p) => `<button type="button" class="btn btn-ghost btn-sm" data-newprov-preset="${esc(p.id)}">${esc(p.name)}</button>`).join('');
    }
    const mcpBox = $('mcpServersList');
    if (mcpBox) {
      const list = ov.mcpServers || [];
      mcpBox.innerHTML = list.length ? list.map((s) => `
        <div class="mem-item">
          <div class="row between wrap gap-8">
            <div><strong>${esc(s.name || s.id)}</strong> <code>${esc(s.id)}</code> · <span class="pill pill-muted">${esc(s.transport)}</span></div>
            <div class="row gap-8">
              <button class="btn btn-ghost btn-sm" data-mcp-test="${esc(s.id)}">探测工具(${(s.tools || []).length})</button>
              <button class="btn btn-danger-ghost btn-sm" data-mcp-del="${esc(s.id)}">移除</button>
            </div>
          </div>
          <div class="muted mt-4">${esc(s.transport === 'http' ? s.url : `${s.command} ${(s.args || []).join(' ')}`)}</div>
          ${(s.tools || []).length ? `<div class="muted mt-4">可用工具：${esc(s.tools.map((t) => t.name).join('、'))}</div>` : ''}
        </div>`).join('') : '<div class="muted">暂未挂载外部 MCP Server。</div>';
    }
  }

  // ── 统一错误包装与事件绑定 ──
  const on = (id, ev, fn) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener(ev, async (e) => {
      try { await fn(e); } catch (err) { showToast(err.message || String(err), true); }
    });
  };

  function bindCoreAndChatEvents() {
    $('navTabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.nav-item');
      if (btn?.dataset.tab) switchTab(btn.dataset.tab);
    });
    on('btnRefreshOverview', 'click', async () => { clearDirtyFormIds(); await loadOverview({ force: true }); showToast('全局状态已刷新'); });
    async function checkAppVersion(force = false) {
      const btn = $('btnVersionCheck');
      if (!btn) return;
      try {
        const d = await api(`/api/version${force ? '?refresh=1' : ''}`);
        btn.textContent = d.hasUpdate ? `v${d.currentVersion} → v${d.latestVersion}` : `v${d.currentVersion || '--'}`;
        btn.className = `pill ${d.hasUpdate ? 'pill-warn' : 'pill-ok'}`;
        btn.title = d.summary || '点击检查 GitHub 是否有新版本';
        if (force) showToast(d.summary || `当前 v${d.currentVersion}`);
      } catch (err) {
        if (force) showToast(`检查更新失败：${err.message}`, true);
      }
    }
    on('btnVersionCheck', 'click', () => { void checkAppVersion(true); });
    void checkAppVersion(false);
    on('btnRestartBackend', 'click', async () => {
      if (window.chrome?.webview?.postMessage) {
        showToast('正在重启本地服务并重载窗口…');
        window.chrome.webview.postMessage('restart-server');
      } else {
        showToast('请关闭窗口后重新双击桌面「小鲸独立舱」重启服务');
      }
    });

    // Chat
    on('btnSendChat', 'click', () => sendChatMessage());
    on('btnAttachImage', 'click', () => $('chatImageFile')?.click());
    on('chatImageFile', 'change', (e) => {
      addImageFiles(e.target.files);
      e.target.value = '';
    });
    on('chatImagePreview', 'click', (e) => {
      const btn = e.target.closest('[data-rm-img]');
      if (!btn) return;
      const idx = Number(btn.dataset.rmImg);
      if (Number.isInteger(idx) && idx >= 0) {
        state.pendingImages.splice(idx, 1);
        renderPendingImages();
      }
    });
    $('chatInput').addEventListener('paste', (e) => {
      const items = e.clipboardData?.items || [];
      const imgs = [];
      for (const it of items) {
        if (it.type && it.type.startsWith('image/')) {
          const f = it.getAsFile();
          if (f) imgs.push(f);
        }
      }
      if (imgs.length) addImageFiles(imgs);
    });
    $('chatInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void sendChatMessage(); }
    });
    on('btnToggleStage', 'click', async () => {
      const curEnabled = state.stage ? state.stage.enabled !== false : (state.overview?.config?.ui?.stageEnabled !== false);
      const res = await api('/api/config', { method: 'POST', body: { ui: { stageEnabled: !curEnabled } } });
      renderStage({ ...(state.stage || {}), enabled: res.config?.ui?.stageEnabled !== false });
      await loadOverview({ applyForms: false, force: true });
      showToast(!curEnabled ? '已显示立绘舞台' : '已隐藏立绘舞台');
    });
    const triggerStageImport = (slot) => {
      state.stageImportSlot = slot === 'speaking' ? 'speaking' : 'idle';
      $('stageFileInput')?.click();
    };
    on('btnImportIdleStage', 'click', () => triggerStageImport('idle'));
    on('btnImportSpeakStage', 'click', () => triggerStageImport('speaking'));
    on('stageFileInput', 'change', async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      if (file.size > 12 * 1024 * 1024) return showToast('立绘文件不能超过 12 MB', true);
      const dataUrl = await new Promise((resolve, reject) => {
        const rd = new FileReader();
        rd.onload = () => resolve(String(rd.result || ''));
        rd.onerror = () => reject(new Error('读取立绘文件失败'));
        rd.readAsDataURL(file);
      });
      const res = await api('/api/stage/import', { method: 'POST', body: { slot: state.stageImportSlot, dataUrl, fileName: file.name } });
      renderStage(res.stage);
      await window.XJOcean?.refresh('profile');
      await loadOverview({ applyForms: false, force: true });
      showToast(`已导入自定义${state.stageImportSlot === 'speaking' ? '说话' : '待机'}立绘`);
    });
    on('btnClearStage', 'click', async () => {
      if (!confirm('确认清除自定义导入的立绘文件？')) return;
      const res = await api('/api/stage/clear', { method: 'POST', body: { slot: 'all' } });
      renderStage(res.stage);
      await window.XJOcean?.refresh('profile');
      await loadOverview({ applyForms: false, force: true });
      showToast('已清除自定义立绘');
    });
    on('btnToggleInspector', 'click', () => $('chatInspector').classList.toggle('hidden'));
    on('btnClearChat', 'click', async () => {
      if (!confirm('确认清空独立客户端的本地对话历史？（不影响记忆库与 DSH）')) return;
      await api('/api/chat/clear', { method: 'POST' });
      await loadChatHistory();
      showToast('对话历史已清空');
    });


  }

  function bindPersonaAndMemoryEvents() {
    // Persona
    on('btnExportCharPack', 'click', async () => {
      try {
        const data = await api('/api/character-pack/export');
        const pack = data.pack || data;
        const blob = new Blob([JSON.stringify(pack, null, 2)], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        const name = String(pack.meta?.roleName || pack.personaConfig?.roleName || 'xiaojing').replace(/[\\/:*?"<>|]/g, '_');
        link.download = `xiaojing-${name}.xjpack.json`;
        link.click(); URL.revokeObjectURL(url); showToast('角色包已导出');
      } catch (error) { showToast(`导出失败：${error.message}`, true); }
    });
    on('btnImportCharPack', 'click', () => $('inpCharPackFile')?.click());
    on('inpCharPackFile', 'change', async (event) => {
      const file = event.target.files?.[0]; if (!file) return;
      try {
        const pack = JSON.parse(await file.text());
        const result = await api('/api/character-pack/import', { method: 'POST', body: { pack } });
        showToast(`角色包导入成功：${result.roleName || '角色'}${result.identityUpdated ? '，IDENTITY 已更新并备份' : ''}`);
        await loadOverview({ force: true }); await loadPersonaInspect();
      } catch (error) { showToast(`导入失败：${error.message}`, true); }
      finally { event.target.value = ''; }
    });
    on('personaChannel', 'change', () => loadPersonaInspect());
    on('btnInspectPersona', 'click', () => loadPersonaInspect());
    on('btnSavePersonaCfg', 'click', async () => {
      await api('/api/config', {
        method: 'POST',
        body: {
          persona: {
            budgets: {
              directChatChars: Number($('budgetDirect').value) || 5200,
              qqPrivateChars: Number($('budgetQqPrivate').value) || 3600,
              qqGroupChars: Number($('budgetQqGroup').value) || 2800,
              autonomousChars: Number($('budgetAutonomous').value) || 4200,
            },
            includeHumanStyleProtocol: $('chkHumanStyle').checked,
            includeQunSummaryInGroup: $('chkQunSummary').checked,
            includeKnowledgeInChat: $('chkKnowledge').checked,
          },
        },
      });
      clearPanelDirty('tab-models'); await loadOverview({ force: true });
      await loadPersonaInspect();
      showToast('人格预算与通道参数已保存');
    });
    $('personaSectionsBody').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-sec-act]');
      if (!btn) return;
      try { await togglePersonaSection(btn.dataset.secAct, btn.dataset.title); }
      catch (err) { showToast(err.message, true); }
    });
    on('btnLoadIdentityRaw', 'click', async () => {
      const data = await api('/api/persona/raw');
      $('identityRawEditor').value = data.content || '';
      showToast(`已载入 IDENTITY.md (rev:${data.revision})`);
    });
    on('btnSaveIdentityRaw', 'click', async () => {
      const content = $('identityRawEditor').value;
      if (!confirm('保存前会自动备份原 IDENTITY.md，确认写入修改？')) return;
      const res = await api('/api/persona/raw', { method: 'POST', body: { content } });
      showToast(`已保存 (rev:${res.saved?.revision})，体检 ${res.audit?.passed}/${res.audit?.total}`);
      await loadOverview();
      bindStageParallax();
      await loadPersonaInspect();
    });

    // Memory
    on('btnCloneDsh', 'click', async () => {
      const sourcePath = $('dshSourceInput').value.trim();
      const res = await api('/api/memory/clone-dsh', { method: 'POST', body: { sourcePath } });
      showToast(`只读克隆成功：${res.cloned?.events || 0} 条事件`);
      await loadOverview({ applyForms: false, force: true });
      await loadMemoryList();
    });
    on('btnRunRecall', 'click', async () => {
      const data = await api('/api/memory/recall', {
        method: 'POST',
        body: {
          query: $('recallQuery').value.trim(),
          channel: $('recallChannel').value,
          groupId: $('recallGroupId').value.trim(),
        },
      });
      const r = data.result || {};
      $('recallResultBox').textContent = `${r.mode || '--'} · 候选 ${r.items?.length || 0} 条 · ${r.chars || 0} 字 · 筛选前，不计热度\n\n${r.text || '(未召回到匹配记忆)'}`;
    });
    on('btnAddMemory', 'click', async () => {
      const text = $('memText').value.trim();
      if (!text) return showToast('请填写记忆内容', true);
      await api('/api/memory/add', {
        method: 'POST',
        body: {
          title: $('memTitle').value.trim(),
          text,
          visibility: $('memVisibility').value,
          scopeKey: $('memScopeKey').value.trim() || 'direct',
          pinned: $('memPinned').checked,
        },
      });
      $('memTitle').value = '';
      $('memText').value = '';
      showToast('已写入独立记忆库');
      await loadMemoryList();
    });
    on('memFilterStatus', 'change', () => loadMemoryList());
    on('memFilterScope', 'change', () => loadMemoryList());
    on('btnRefreshMemory', 'click', () => loadMemoryList());
    $('memoryList').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-mem-act]');
      if (!btn) return;
      const { memId, memAct } = btn.dataset;
      if (memAct === 'forget' && !confirm('墓碑删除不可恢复，确认永久屏蔽此记忆？')) return;
      try {
        await api('/api/memory/action', { method: 'POST', body: { id: memId, action: memAct } });
        showToast(`记忆操作完成 (${memAct})`);
        await loadMemoryList();
      } catch (err) { showToast(err.message, true); }
    });


  }

  function bindModelsAndChannelsEvents() {
    // Models & Budget
    on('btnSaveBudget', 'click', async () => {
      await api('/api/config', {
        method: 'POST',
        body: {
          budget: {
            dailyMaxCNY: Number($('cfgDailyMaxCNY').value) || 0,
            dailyMaxTokens: Number($('cfgDailyMaxTokens').value) || 0,
            alertRatio: Number($('cfgAlertRatio').value) || 0.8,
            perChannelCNY: {
              direct: Number($('cfgCapDirect').value) || 0,
              qq: Number($('cfgCapQq').value) || 0,
              autonomous: Number($('cfgCapAuto').value) || 0,
            },
          },
        },
      });
      clearPanelDirty('tab-models'); await loadOverview({ force: true });
      showToast('统一每日额度已保存');
    });
    on('btnSaveLlmParams', 'click', async () => {
      await api('/api/config', {
        method: 'POST',
        body: {
          llm: {
            temperature: Number($('cfgTemp').value),
            maxTokens: Number($('cfgMaxTokens').value) || 1600,
            timeoutMs: Number($('cfgTimeoutMs').value) || 60000,
            historyTurns: Number($('cfgHistoryTurns').value) || 16,
          },
        },
      });
      clearPanelDirty('tab-channels'); await loadOverview({ force: true });
      showToast('推理参数已保存');
    });
    on('btnAddProvider', 'click', async () => {
      const id = $('newProvId').value.trim().replace(/[^a-zA-Z0-9_-]/g, '');
      const name = $('newProvName').value.trim() || id;
      const protocol = $('newProvProtocol')?.value || 'openai-chat';
      const baseURL = $('newProvUrl').value.trim();
      const model = $('newProvModel').value.trim();
      const apiKey = $('newProvApiKey')?.value?.trim() || '';
      const supportsVision = Boolean($('newProvVision')?.checked);
      if (!id || !baseURL || !model) return showToast('请填写通道 ID、Base URL 和模型名', true);
      const list = [...(state.overview?.config?.llm?.providers || [])];
      if (list.some((p) => p.id === id)) return showToast(`通道 ID 已存在：${id}`, true);
      list.push({ id, name, transport: protocol, protocol, baseURL, model, apiKeyEnv: '', supportsVision, inputPricePer1MCNY: 0, outputPricePer1MCNY: 0 });
      await api('/api/config', { method: 'POST', body: { llm: { providers: list } } });
      if (apiKey) await api('/api/secrets', { method: 'POST', body: { key: `provider:${id}`, value: apiKey } });
      $('newProvId').value = $('newProvName').value = $('newProvUrl').value = $('newProvModel').value = '';
      if ($('newProvApiKey')) $('newProvApiKey').value = '';
      if ($('newProvVision')) $('newProvVision').checked = false;
      await loadOverview();
      showToast(`已添加模型通道：${name}`);
    });
    $('providersList').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-prov-act]');
      if (!btn) return;
      const act = btn.dataset.provAct;
      const id = btn.dataset.id;
      const card = btn.closest('.provider-card');
      const list = [...(state.overview?.config?.llm?.providers || [])];
      try {
        if (act === 'activate') {
          await api('/api/config', { method: 'POST', body: { llm: { activeProviderId: id } } });
          showToast(`已切换默认模型通道：${id}`);
        } else if (act === 'test') {
          showToast('正在只读探测 /models（不消耗生成额度）…');
          const res = await api('/api/llm/test', { method: 'POST', body: { providerId: id } });
          const p = res.probe || {};
          if (p.ok) showToast(`连通正常 (${p.latencyMs}ms · ${p.modelCount}模型 · 目标${p.configuredModelFound ? '命中' : '未列出'})`);
          else showToast(`连通失败 (${p.httpStatus || 'ERR'}): ${p.errorMessage || '未知错误'}`, true);
          return;
        } else if (act === 'save' && card) {
          const cliPathEl = card.querySelector('[data-field="cliPath"]');
          const updated = list.map((p) => p.id !== id ? p : {
            ...p,
            baseURL: card.querySelector('[data-field="baseURL"]').value.trim(),
            model: card.querySelector('[data-field="model"]').value.trim(),
            ...(cliPathEl ? { cliPath: cliPathEl.value.trim() } : {}),
            inputPricePer1MCNY: Number(card.querySelector('[data-field="inPrice"]').value) || 0,
            outputPricePer1MCNY: Number(card.querySelector('[data-field="outPrice"]').value) || 0,
          });
          await api('/api/config', { method: 'POST', body: { llm: { providers: updated } } });
          const keyEl = card.querySelector('[data-field="apiKey"]');
          const keyVal = keyEl ? keyEl.value.trim() : '';
          if (keyVal) {
            await api('/api/secrets', { method: 'POST', body: { key: `provider:${id}`, value: keyVal } });
          }
          showToast('通道配置与密钥已保存');
        } else if (act === 'delete') {
          if (!confirm(`确认删除通道 ${id}？`)) return;
          const next = list.filter((p) => p.id !== id);
          const nextActive = state.overview?.config?.llm?.activeProviderId === id ? (next[0]?.id || '') : state.overview?.config?.llm?.activeProviderId;
          await api('/api/config', { method: 'POST', body: { llm: { providers: next, activeProviderId: nextActive } } });
          showToast(`已删除通道 ${id}`);
        }
        await loadOverview();
      } catch (err) { showToast(err.message, true); }
    });

    // Channels: QQ / Autonomous / TTS
    on('btnLaunchSnowluma', 'click', async () => {
      showToast('正在拉起本机 SnowLuma，请稍候…');
      const res = await api('/api/qq/launch-snowluma', { method: 'POST' });
      await loadOverview({ applyForms: false, force: true });
      showToast(res.result?.http3000 || res.result?.ws3001 ? 'SnowLuma OneBot 已在线！' : (res.result?.note || 'SnowLuma 已拉起'));
    });
    on('btnQqSendTest', 'click', async () => {
      const res = await api('/api/qq/send-test', { method: 'POST', body: {} });
      showToast(`私聊测试消息已发出 (msgId=${res.messageId ?? '--'})`);
    });
    on('btnQqStart', 'click', async () => { await api('/api/qq/start', { method: 'POST', body: { force: false } }); await loadOverview({ applyForms: false, force: true }); showToast('独立 QQ 桥已启动'); });
    on('btnQqForceStart', 'click', async () => {
      if (!confirm('检测到旧桥冲突时强制启动可能导致重复回复，确认继续？')) return;
      await api('/api/qq/start', { method: 'POST', body: { force: true } });
      await loadOverview({ applyForms: false, force: true });
      showToast('独立 QQ 桥已强制启动');
    });
    on('btnQqStop', 'click', async () => { await api('/api/qq/stop', { method: 'POST' }); await loadOverview({ applyForms: false, force: true }); showToast('独立 QQ 桥已停止'); });
    on('btnSaveQqCfg', 'click', async () => {
      await api('/api/config', {
        method: 'POST',
        body: {
          qq: {
            wsUrl: $('qqWsUrl').value.trim(),
            httpUrl: $('qqHttpUrl').value.trim(),
            snowlumaHomeDir: $('qqSnowlumaHome').value.trim(),
            ownerQQ: $('qqOwner').value.trim(),
            allowedGroups: splitCsv($('qqAllowedGroups').value),
            allowedPrivates: splitCsv($('qqAllowedPrivates').value),
            protectedNames: splitCsv($('qqProtectedNames').value),
            protectedIds: splitCsv($('qqProtectedIds').value),
            groupRequireMention: $('chkGroupMention').checked,
            splitLongReplies: $('chkSplitLong').checked,
          },
        },
      });
      const wsTok = $('qqWsTokenInput').value.trim();
      const httpTok = $('qqHttpTokenInput').value.trim();
      if (wsTok) { await api('/api/secrets', { method: 'POST', body: { key: 'qq:wsToken', value: wsTok } }); $('qqWsTokenInput').value = ''; }
      if (httpTok) { await api('/api/secrets', { method: 'POST', body: { key: 'qq:httpToken', value: httpTok } }); $('qqHttpTokenInput').value = ''; }
      clearPanelDirty('tab-channels'); await loadOverview({ force: true });
      showToast('QQ 独立通道配置已保存');
    });

    on('btnSaveAutoCfg', 'click', async () => {
      const ivRaw = Number($('autoInterval').value);
      const startRaw = Number($('autoStartH').value);
      const endRaw = Number($('autoEndH').value);
      await api('/api/config', {
        method: 'POST',
        body: {
          autonomous: {
            intervalMinutes: Number.isFinite(ivRaw) && ivRaw >= 5 ? ivRaw : 60,
            activeHoursStart: Number.isFinite(startRaw) ? startRaw : 0,
            activeHoursEnd: Number.isFinite(endRaw) ? endRaw : 0,
            useLlmOnWake: $('chkAutoUseLlm').checked,
            growthRecall: $('chkGrowthRecall').checked,
          },
        },
      });
      clearPanelDirty('tab-channels'); await loadOverview({ force: true });
      showToast('自主循环参数已保存');
    });
    on('btnAutoStart', 'click', async () => { await api('/api/autonomous/start', { method: 'POST' }); await loadOverview({ applyForms: false, force: true }); showToast('自主定时循环已启动'); });
    on('btnAutoStop', 'click', async () => { await api('/api/autonomous/stop', { method: 'POST' }); await loadOverview({ applyForms: false, force: true }); showToast('自主定时循环已停止'); });
    on('btnWakeSnapshot', 'click', async () => { await api('/api/autonomous/wake-once', { method: 'POST', body: { withLlm: false } }); await loadOverview({ applyForms: false, force: true }); showToast('已完成一次免费本地状态快照'); });
    on('btnWakeLlm', 'click', async () => {
      showToast('正在执行一次自主思考唤醒…');
      await api('/api/autonomous/wake-once', { method: 'POST', body: { withLlm: true } });
      await loadOverview({ applyForms: false, force: true });
      showToast('自主思考唤醒已写入收件箱');
    });

    on('btnSaveTtsCfg', 'click', async () => {
      const mode = $('ttsMode')?.value || 'browser';
      await api('/api/config', {
        method: 'POST',
        body: {
          tts: {
            mode,
            baseUrl: $('ttsBaseUrl').value.trim() || (mode === 'openai-speech' ? 'https://api.openai.com/v1' : 'http://127.0.0.1:8765'),
            model: $('ttsModel')?.value?.trim() || 'tts-1',
            voice: $('ttsVoice')?.value?.trim() || 'alloy',
            character: $('ttsCharacter').value.trim(),
            maxChars: Number($('ttsMaxChars').value) || 140,
            enabled: $('chkTtsEnabled').checked,
          },
        },
      });
      const ttsKey = $('ttsApiKey')?.value?.trim() || '';
      if (ttsKey) {
        await api('/api/secrets', { method: 'POST', body: { key: 'tts:apiKey', value: ttsKey } });
        $('ttsApiKey').value = '';
      }
      clearPanelDirty('tab-channels'); await loadOverview({ force: true });
      showToast('语音配置已保存');
    });
    on('btnTestTts', 'click', async () => {
      const mode = $('ttsMode')?.value || state.overview?.config?.tts?.mode || 'browser';
      const sample = '我是小鲸，独立舱的语音已经接通啦。';
      if (mode === 'browser') {
        const ok = speakInBrowser(sample);
        $('ttsTestAudio').textContent = ok ? '正在用浏览器原生 speechSynthesis 试听…' : '当前浏览器不支持 speechSynthesis';
        showToast(ok ? '浏览器原生朗读已启动' : '当前浏览器不支持原生朗读', !ok);
        return;
      }
      showToast(`正在请求 ${mode === 'openai-speech' ? '云端 TTS' : '本地 voxd'} 合成试听…`);
      const res = await api('/api/tts/speak', { method: 'POST', body: { text: sample } });
      if (res.audioUrl) {
        playVoice('ttsTestAudio', 'ttsTestPlayer', res.audioUrl);
        showToast(res.cached ? '命中语音缓存' : '语音合成成功');
      } else if (res.clientSide) {
        speakInBrowser(res.text || sample);
      }
    });
    $('qqExtDetails')?.addEventListener('toggle', () => { $('qqExtDetails').dataset.userToggled = '1'; });


  }

  function bindExploreAndMcpEvents() {
    // Explore & Bilibili
    const doReadWeb = async (url, renderJs = $('chkRenderJs').checked) => {
      $('webReadUrl').value = url;
      $('webReaderOutput').textContent = renderJs ? '正在渲染网页正文…' : '正在抓取网页正文…';
      const data = await api('/api/explore/read', { method: 'POST', body: { url, renderJs } });
      if (data.digest) {
        const spaTip = data.looksEmptySpa ? '[提示：疑似 SPA 动态页，建议点「Ego多步+截图」重读]' : '';
        showExploreDigest(data.digest, `模式：${data.mode}${spaTip ? ` · ${spaTip}` : ''}`);
      } else {
        state.lastExplore = { title: data.title, url: data.url, text: data.text };
        $('webReaderOutput').textContent = `标题：${data.title}\n\n${data.text}`;
      }
    };
    on('btnEgoInteractive', 'click', async () => {
      const url = $('webReadUrl').value.trim();
      if (!url) return showToast('请输入 https:// 网址', true);
      $('webReaderOutput').textContent = 'Ego Lite 正在多步滚屏、展开内容并截取画面…';
      const data = await api('/api/explore/interactive', {
        method: 'POST',
        body: {
          url,
          scrollSteps: 2,
          followOneLink: Boolean($('chkFollowLink')?.checked),
          captureScreenshot: Boolean($('chkCaptureShot')?.checked),
        },
      });
      if (data.needsHuman) {
        $('webReaderOutput').textContent = `⚠️ ${data.reason}`;
        return showToast(data.reason, true);
      }
      const note = data.followed ? `Ego 多步完成（已顺链延伸阅读：${data.followed.title}）` : 'Ego 多步交互探索完成';
      showExploreDigest(data.digest, note);
      showToast('Ego 多步探索与落盘完成');
    });
    on('btnVisionAnalyze', 'click', async () => {
      const file = state.lastExplore?.screenshotFilename;
      if (!file) return showToast('请先用 Ego 截取页面图', true);
      showToast('正在请视觉模型读图…');
      const data = await api('/api/explore/vision', { method: 'POST', body: { screenshotFilename: file } });
      if (!data.ok) return showToast(data.error || '视觉读图不可用', true);
      $('webReaderOutput').textContent = `👁️ 视觉读图 (${data.mode} · ${data.model})：\n${data.analysis}\n\n---\n${state.lastExplore.text}`;
      state.lastExplore.text = `视觉读图：${data.analysis}\n${state.lastExplore.text}`;
      showToast('视觉读图完成');
    });
    on('btnAuthSearch', 'click', async () => {
      const source = $('authSourceSelect').value;
      const query = $('authQueryInput').value.trim();
      if (!query) return showToast('请输入查询词', true);
      $('authResults').innerHTML = '<div class="muted">正在查询权威数据源…</div>';
      const data = await api('/api/explore/authority', { method: 'POST', body: { source, query, limit: 6 } });
      $('authResults').innerHTML = (data.items || []).map((it) => `
        <div class="mem-item">
          <div class="row between wrap gap-8">
            <div><code>${esc(it.source)}</code> <strong>${esc(it.title)}</strong></div>
            <div class="row gap-8">
              ${it.url ? `<button class="btn btn-ghost btn-sm" data-auth-read="${esc(it.url)}">精读</button>` : ''}
              <button class="btn btn-primary btn-sm" data-auth-chat="${esc(`小鲸，查到权威资料《${it.title}》（${it.url}）：\n${it.snippet}\n\n你对这个怎么看？`)}">带入聊</button>
            </div>
          </div>
          <p class="muted">${esc(it.snippet)}</p>
        </div>`).join('') || '<div class="muted">无匹配条目。</div>';
      showToast(`权威源 [${source}] 命中 ${data.count} 条`);
    });
    $('authResults')?.addEventListener('click', async (e) => {
      const bRead = e.target.closest('button[data-auth-read]');
      const bChat = e.target.closest('button[data-auth-chat]');
      try {
        if (bRead) await doReadWeb(bRead.dataset.authRead, false);
        else if (bChat) { $('chatInput').value = bChat.dataset.authChat; switchTab('chat'); $('chatInput').focus(); }
      } catch (err) { showToast(err.message, true); }
    });
    const runCuriosity = async ({ topic = '', sourceHint = '', useLlm = false } = {}) => {
      $('curiosityOutput').textContent = '正在查找和核对资料…';
      try {
        const res = await api('/api/interest/run', { method: 'POST', body: { topic, sourceHint, useLlm, saveToMemory: true } });
        renderInterestGraph(res.graph);
        if (res.skipped) {
          const reasons = { no_choice: '这次没有选题。', disabled: '已关闭探索。', no_candidates: '暂时没有可选主题。', topic_unavailable: '本次查询已停止，主题可能已搁置或移除。' };
          $('curiosityOutput').textContent = reasons[res.reason] || '这次没有探索。';
          return;
        }
        $('curiosityOutput').textContent = `主题 ${res.topic}\n渠道 ${res.channel} · 来源参考分 ${res.confidence}\n\n${res.cardText}\n\n来源 ${res.picked?.url || '--'}\n原文缓存 ${res.digest?.cacheFile || '--'}\n记忆编号 ${res.memorySaved?.id || '未写入'}`;
        showToast(res.memorySaved?.id ? '已保存知识卡和浏览记忆' : '已保存知识卡');
      } catch (error) {
        $('curiosityOutput').textContent = '未能完成查询。' + error.message;
      }
    };
    on('btnAddInterest', 'click', async () => {
      const topic = $('interestTopicInput').value.trim();
      if (!topic) return showToast('请输入探索主题', true);
      const res = await api('/api/interest/topic', { method: 'POST', body: { topic, sourceHint: $('interestSourceSelect').value } });
      $('interestTopicInput').value = '';
      renderInterestGraph(res.graph);
      showToast('已加入公开搜索候选');
    });
    on('btnRunCuriosityFree', 'click', () => runCuriosity({ useLlm: false }));
    on('btnRunCuriosityLlm', 'click', () => runCuriosity({ useLlm: true }));
    $('interestTopicList')?.addEventListener('click', async (e) => {
      const bRun = e.target.closest('button[data-int-run]');
      const bDel = e.target.closest('button[data-int-del]');
      try {
        if (bRun) await runCuriosity({ topic: bRun.dataset.intRun, sourceHint: bRun.dataset.intSrc, useLlm: false });
        else if (bDel) {
          const res = await api('/api/interest/remove', { method: 'POST', body: { id: bDel.dataset.intDel } });
          renderInterestGraph(res.graph);
          showToast('已移除主题');
        }
      } catch (err) { showToast(err.message, true); }
    });
    const doReadRss = async (url) => {
      $('webReadUrl').value = url;
      $('webReaderOutput').textContent = '正在拉取 RSS/Atom 订阅…';
      const data = await api('/api/explore/rss', { method: 'POST', body: { url, limit: 10 } });
      const summary = (data.items || []).map((it, i) => `${i + 1}. ${it.title}\n   ${it.url}\n   ${it.snippet}`).join('\n\n');
      state.lastExplore = { title: `RSS 订阅 (${url})`, url, text: summary.slice(0, 1200) };
      $('webReaderOutput').textContent = `命中 ${data.count} 条更新：\n\n${summary || '(空)'}`;
    };
    on('btnWebSearch', 'click', async () => {
      const query = $('webSearchQuery').value.trim();
      if (!query) return showToast('请输入搜索词', true);
      $('webSearchResults').innerHTML = '<div class="muted">正在联网检索…</div>';
      const data = await api('/api/explore/search', { method: 'POST', body: { query, preferred: $('webSearchEngine').value } });
      $('webSearchResults').innerHTML = (data.results || []).map((r) => `
        <div class="mem-item">
          <div class="row between wrap gap-8">
            <strong>${esc(r.title)}</strong>
            <div class="row gap-8">
              <button class="btn btn-ghost btn-sm" data-read-url="${esc(r.url)}">读正文</button>
              <button class="btn btn-ghost btn-sm" data-read-js-url="${esc(r.url)}">JS渲染</button>
            </div>
          </div>
          <div class="muted">${esc(r.url)}</div>
          <p class="muted">${esc(r.snippet)}</p>
        </div>`).join('') || '<div class="muted">无搜索结果。</div>';
      showToast(`命中 ${data.results?.length || 0} 条 (${data.engine})`);
    });
    $('webSearchResults').addEventListener('click', async (e) => {
      const b1 = e.target.closest('button[data-read-url]');
      const b2 = e.target.closest('button[data-read-js-url]');
      try {
        if (b1) await doReadWeb(b1.dataset.readUrl, false);
        else if (b2) await doReadWeb(b2.dataset.readJsUrl, true);
      } catch (err) { showToast(err.message, true); }
    });
    on('btnReadPage', 'click', () => doReadWeb($('webReadUrl').value.trim()));
    on('btnReadRss', 'click', () => doReadRss($('webReadUrl').value.trim()));
    $('rssPresetBar').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-rss-url]');
      if (!btn) return;
      try { await doReadRss(btn.dataset.rssUrl); } catch (err) { showToast(err.message, true); }
    });
    on('btnSendExploreToChat', 'click', () => {
      if (!state.lastExplore) return showToast('请先阅读一个网页或 RSS', true);
      $('chatInput').value = `小鲸，刚看到一篇内容《${state.lastExplore.title}》（${state.lastExplore.url}），摘录如下：\n${state.lastExplore.text.slice(0, 600)}\n\n你怎么看？`;
      switchTab('chat');
      $('chatInput').focus();
    });
    on('btnSaveExploreToMem', 'click', async () => {
      if (!state.lastExplore) return showToast('请先阅读一个网页或 RSS', true);
      await api('/api/memory/add', {
        method: 'POST',
        body: {
          title: `探索笔记：${state.lastExplore.title.slice(0, 60)}`,
          text: `来源：${state.lastExplore.url}\n${state.lastExplore.text.slice(0, 600)}`,
          visibility: 'private',
          scopeKey: 'pet',
          sourceKind: 'web_explore',
        },
      });
      showToast('已记入共享记忆库');
    });

    on('btnBiliPopular', 'click', async () => {
      $('biliResults').innerHTML = '<div class="muted">正在拉取 B 站热门…</div>';
      const data = await api('/api/bili/popular?pn=1&ps=10');
      renderBiliCards(data.items);
      showToast(`已拉取 B 站热门 ${data.count} 条`);
    });
    on('btnBiliSearch', 'click', async () => {
      const kw = $('biliSearchInput').value.trim();
      if (!kw) return showToast('请输入 B 站搜索词', true);
      $('biliResults').innerHTML = '<div class="muted">正在检索 B 站视频…</div>';
      const data = await api('/api/bili/search', { method: 'POST', body: { keyword: kw } });
      renderBiliCards(data.items);
      showToast(`B 站检索命中 ${data.count} 条`);
    });
    on('btnBiliVideo', 'click', async () => {
      const raw = $('biliSearchInput').value.trim();
      const data = await api('/api/bili/video', { method: 'POST', body: { bvid: raw } });
      renderBiliCards(data.video ? [data.video] : []);
      showToast(`已读取 ${data.video?.bvid}`);
    });
    on('btnBiliDynamics', 'click', async () => {
      const data = await api('/api/bili/dynamics');
      if (!data.ok) return showToast(data.error || '无法读取动态', true);
      $('biliResults').innerHTML = (data.items || []).map((d) => `
        <div class="mem-item">
          <div class="row between"><strong>${esc(d.title || '动态')}</strong><span class="muted">${esc(d.pubText)}</span></div>
          <p>${esc(d.text)}</p>
          <div class="muted">${esc(d.url)}</div>
        </div>`).join('') || '<div class="muted">暂无空间动态。</div>';
    });
    $('biliResults').addEventListener('click', async (e) => {
      const bDet = e.target.closest('button[data-bili-detail]');
      const bChat = e.target.closest('button[data-bili-chat]');
      try {
        if (bDet) {
          const data = await api('/api/bili/video', { method: 'POST', body: { bvid: bDet.dataset.biliDetail } });
          const v = data.video;
          state.lastExplore = { title: v.title, url: v.url, text: `UP:${v.author} | 播放:${v.play} | 简介:${v.desc}` };
          $('webReaderOutput').textContent = `B站视频详情：${v.title} (${v.bvid})\nUP：${v.author}\n播放：${v.play} · 弹幕：${v.danmaku} · 收藏：${v.favorite} · 投币：${v.coin}\n\n${v.desc}`;
          showToast(`详情已显示在上方阅读器 (${v.bvid})`);
        } else if (bChat) {
          $('chatInput').value = bChat.dataset.biliChat;
          switchTab('chat');
          $('chatInput').focus();
        }
      } catch (err) { showToast(err.message, true); }
    });

    // Diagnostics & Onboarding & MCP
    on('btnObBootstrap', 'click', async () => {
      const roleName = $('obRoleName').value.trim() || '小鲸';
      const ownerTitle = $('obOwnerTitle').value.trim() || '主人';
      const out = await api('/api/onboarding/bootstrap', { method: 'POST', body: { roleName, ownerTitle } });
      await loadOverview();
      showToast(`初始工作区已就绪（生成 ${out.createdFiles?.length || 0} 份文档）`);
    });
    $('obPresetBar')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ob-preset]');
      if (!btn) return;
      const p = (state.overview?.onboarding?.cloudPresets || []).find((x) => x.id === btn.dataset.obPreset);
      if (!p) return;
      $('obPresetBar').dataset.selectedId = p.id;
      $('obProtocol').value = p.protocol;
      $('obBaseUrl').value = p.baseURL;
      $('obModel').value = p.model;
      $('obApiKey').focus();
      showToast(`已选用 ${p.name} 模板，贴入 API Key 点一键配置即可`);
    });
    $('newProvPresetBar')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-newprov-preset]');
      if (!btn) return;
      const p = (state.overview?.onboarding?.cloudPresets || []).find((x) => x.id === btn.dataset.newprovPreset);
      if (!p) return;
      $('newProvId').value = p.id;
      $('newProvName').value = p.name;
      $('newProvProtocol').value = p.protocol;
      $('newProvUrl').value = p.baseURL;
      $('newProvModel').value = p.model;
      if ($('newProvVision')) $('newProvVision').checked = Boolean(p.supportsVision);
      $('newProvApiKey')?.focus();
    });
    on('btnObQuickSetup', 'click', async () => {
      const roleName = $('obRoleName').value.trim() || '小鲸';
      const ownerTitle = $('obOwnerTitle').value.trim() || '主人';
      const protocol = $('obProtocol')?.value || 'openai-chat';
      const baseURL = $('obBaseUrl')?.value?.trim() || '';
      const model = $('obModel')?.value?.trim() || '';
      const apiKey = $('obApiKey')?.value?.trim() || '';
      const presetId = $('obPresetBar')?.dataset?.selectedId || '';
      const isLocal = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(baseURL);
      if (!baseURL || !model) return showToast('请填写 Base URL 和模型名', true);
      if (!isLocal && !apiKey) return showToast('请先贴入云端 API Key（或改选本地 Ollama）', true);
      await api('/api/onboarding/quick-setup', {
        method: 'POST',
        body: { roleName, ownerTitle, provider: { presetId, protocol, baseURL, model, apiKey } },
      });
      if ($('obApiKey')) $('obApiKey').value = '';
      await loadOverview({ force: true });
      showToast('✨ 开箱配置完成！现在可以直接开始聊天啦');
    });
    on('btnObGoModels', 'click', () => switchTab('models'));
    on('btnAddMcp', 'click', async () => {
      const id = $('mcpId').value.trim();
      const transport = $('mcpTransport').value;
      const rawTarget = $('mcpTarget').value.trim();
      if (!id || !rawTarget) return showToast('请填写 MCP ID 和命令或地址', true);
      const parseCmdArgs = (str) => {
        const out = [];
        const re = /"([^"]*)"|'([^']*)'|([^\s]+)/g;
        let m;
        while ((m = re.exec(str)) !== null) out.push(m[1] ?? m[2] ?? m[3]);
        return out;
      };
      const parts = parseCmdArgs(rawTarget);
      if (!parts.length) return showToast('请填写有效的 MCP 命令或地址', true);
      const body = transport === 'http'
        ? { id, name: id, transport: 'http', url: rawTarget }
        : { id, name: id, transport: 'stdio', command: parts[0], args: parts.slice(1) };
      await api('/api/mcp/servers', { method: 'POST', body });
      try {
        const probed = await api('/api/mcp/test', { method: 'POST', body: { id } });
        showToast(`MCP「${id}」已保存并探测到 ${probed.tools?.length || 0} 个工具`);
      } catch (e) {
        showToast(`MCP 已保存，但探测工具失败：${e.message}`, true);
      }
      await loadOverview();
    });
    $('mcpServersList')?.addEventListener('click', async (e) => {
      const tBtn = e.target.closest('button[data-mcp-test]');
      const dBtn = e.target.closest('button[data-mcp-del]');
      try {
        if (tBtn) {
          const r = await api('/api/mcp/test', { method: 'POST', body: { id: tBtn.dataset.mcpTest } });
          showToast(`探测成功：${r.tools?.length || 0} 个工具`);
          await loadOverview();
        } else if (dBtn) {
          await api('/api/mcp/servers', { method: 'POST', body: { action: 'remove', id: dBtn.dataset.mcpDel } });
          showToast('已移除 MCP 服务');
          await loadOverview();
        }
      } catch (err) { showToast(err.message, true); }
    });
    on('traceFilterChannel', 'change', () => loadTraces());
    on('traceFilterStage', 'change', () => loadTraces());
    on('btnRefreshTraces', 'click', () => loadTraces());
  }

  function bindEvents() {
    bindCoreAndChatEvents();
    bindPersonaAndMemoryEvents();
    bindModelsAndChannelsEvents();
    bindExploreAndMcpEvents();
    on('btnVoiceCall', 'click', toggleVoiceCall);
    void pollAgentStatus();
    state.agentPoll = setInterval(() => { if (!document.hidden) void pollAgentStatus(); }, 20000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) void pollAgentStatus(); });
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('xj:live-models', () => {
        if (state.overview) renderModelsAndBudget(state.overview);
      });
    }
  }
  async function boot() {
    bindEvents();
    connectTraceSse();
    try {
      await loadOverview();
      await loadChatHistory();
    } catch (err) {
      showToast(`初始化失败：${err.message}`, true);
    }
  }

  boot();
})();


