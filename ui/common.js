(() => {
  const token = window.__XJ_TOKEN__ || '';
  const pending = new Map();

  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(message, error = false) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = String(message || '');
    el.className = error ? 'toast error' : 'toast';
    clearTimeout(el._xjTimer);
    el._xjTimer = setTimeout(() => el.classList.add('hidden'), error ? 4500 : 2800);
  }

  async function api(url, options = {}) {
    const headers = {
      'content-type': 'application/json',
      'x-xj-token': token,
      ...(options.headers || {}),
    };
    let body = options.body;
    if (body && typeof body === 'object' && !(body instanceof FormData)) {
      body = JSON.stringify(body);
    }
    const response = await fetch(url, {
      ...options,
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error('服务器返回非 JSON 响应 (HTTP ' + response.status + ')');
    }
    if (!response.ok || data.ok === false) {
      throw new Error(data.error || 'HTTP ' + response.status);
    }
    return data;
  }

  function fetchOverview({ force = false } = {}) {
    if (!force && pending.has('overview')) return pending.get('overview');
    const request = api('/api/overview').finally(() => {
      if (pending.get('overview') === request) pending.delete('overview');
    });
    pending.set('overview', request);
    return request;
  }

  let liveModelsCache = null;

  function syncLiveModelsDatalist(models = []) {
    if (typeof document === 'undefined' || !document.body) return;
    let dl = document.getElementById('xjLiveModelsDatalist');
    if (!dl) {
      dl = document.createElement('datalist');
      dl.id = 'xjLiveModelsDatalist';
      document.body.appendChild(dl);
    }
    const uniq = [...new Set((models || []).map((m) => String(m || '').trim()).filter(Boolean))];
    dl.innerHTML = uniq.map((m) => `<option value="${esc(m)}"></option>`).join('');
  }

  function fetchLiveModels({ force = false } = {}) {
    if (!force && liveModelsCache) {
      syncLiveModelsDatalist(liveModelsCache.models || []);
      return Promise.resolve(liveModelsCache);
    }
    if (!force && pending.has('liveModels')) return pending.get('liveModels');
    const url = force ? '/api/llm/live-models?refresh=1' : '/api/llm/live-models';
    const request = api(url).then((data) => {
      liveModelsCache = data;
      syncLiveModelsDatalist(data.models || []);
      if (typeof window !== 'undefined' && typeof CustomEvent === 'function' && window.dispatchEvent) {
        window.dispatchEvent(new CustomEvent('xj:live-models', { detail: data }));
      }
      return data;
    }).finally(() => {
      if (pending.get('liveModels') === request) pending.delete('liveModels');
    });
    pending.set('liveModels', request);
    return request;
  }

  function getLiveModels() {
    return liveModelsCache;
  }

  function buildProviderOptionsHtml(configuredProviders = [], selectedId = '', liveData = liveModelsCache) {
    const base = Array.isArray(configuredProviders) ? configuredProviders : [];
    const extras = Array.isArray(liveData?.extraProviders) ? liveData.extraProviders : [];
    const baseIds = new Set(base.map((p) => p.id));
    const liveExtras = extras.filter((p) => p?.id && !baseIds.has(p.id));
    const renderOpt = (p) => `<option value="${esc(p.id)}" ${p.id === selectedId ? 'selected' : ''}>${esc(p.name)}${p.model && !String(p.name || '').includes(p.model) ? ` (${esc(p.model)})` : ''}</option>`;
    let html = base.map(renderOpt).join('');
    if (liveExtras.length) {
      html += `<optgroup label="⚡ 实时探测可用模型">${liveExtras.map(renderOpt).join('')}</optgroup>`;
    }
    if (selectedId && !baseIds.has(selectedId) && !liveExtras.some((p) => p.id === selectedId)) {
      const m = selectedId.startsWith('agy:') ? selectedId.slice(4) : selectedId;
      html += `<option value="${esc(selectedId)}" selected>${esc(m)}</option>`;
    }
    return html;
  }


  function watchPersona(frame, onState) {
    const el = id => document.getElementById(id);
    let timer, request;
    async function refresh() {
      if (document.hidden) return;
      request?.abort();
      const controller = request = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      try {
        const res = await fetch('/api/persona/state', {
          headers: { 'x-xj-token': token }, signal: controller.signal, cache: 'no-store',
        });
        if (!res.ok) return;
        const { ok, state, nowPlaying } = await res.json();
        if (!ok || !state?.mood || controller.signal.aborted) return;
        document.body.dataset.mood = frame.dataset.mood = state.mood;
        const trigger = String(state.moodTrigger || '').trim();
        for (const hint of document.querySelectorAll('.mood-trigger')) {
          hint.hidden = !trigger;
          hint.title = hint.textContent = trigger ? '诱因：' + trigger : '';
        }
        onState?.(state);
        el('vitalMood').textContent = state.mood;
        const badge = el('stageMoodBadge');
        if (badge) badge.textContent = state.mood;
        for (const key of ['energy', 'pleasure', 'curiosity', 'social']) {
          const bar = el('vital-' + key);
          if (!bar) continue;
          const value = key === 'energy' ? state.energy :
            key === 'pleasure' ? (Number(state.pad?.p ?? 0.22) + 0.85) / 1.85 : state.drives?.[key];
          const percent = Math.round(Math.max(0, Math.min(1, Number(value) || 0)) * 100);
          bar.value = percent;
          bar.title = percent + '%';
          if (key === 'energy') el('vitalEnergy').textContent = bar.title;
        }
        const pending = el('vitalPending');
        if (pending) {
          pending.hidden = !(state.pendingIntentsCount > 0);
          pending.textContent = '待触发意图 · ' + state.pendingIntentsCount;
        }
        const media = el('vitalMedia');
        const title = String(nowPlaying?.title || '').trim();
        media.hidden = !title;
        media.title = media.textContent = title ? [title, nowPlaying.artist].filter(Boolean).join(' · ') : '';
      } catch { /* 暂时离线时保留上次读数 */ }
      finally { clearTimeout(timeout); }
    }
    function sync() {
      clearInterval(timer);
      if (document.hidden) return request?.abort();
      void refresh();
      timer = setInterval(refresh, 25000);
    }
    document.addEventListener('visibilitychange', sync);
    sync();
    return refresh;
  }

  // 每个页面共享一条分析链。音频直连输出，分析支路失败时仍能播放。
  function createVoiceMeter(frame, speaking) {
    const sources = new WeakMap();
    const bound = new WeakSet();
    let ctx, analyser, samples, active, raf, epoch = 0;
    function stop() {
      epoch++;
      cancelAnimationFrame(raf);
      frame.style.setProperty('--voice-level', '0');
      active = null;
      speaking(false);
    }
    async function start(audio) {
      if (audio.paused) return;
      if (active && active !== audio) active.pause();
      stop();
      active = audio;
      speaking(true);
      const run = epoch;
      try {
        if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        ctx ??= new (window.AudioContext || window.webkitAudioContext)();
        if (ctx.state !== 'running') await ctx.resume();
        if (run !== epoch || ctx.state !== 'running' || audio.paused) return;
        if (!analyser) {
          analyser = ctx.createAnalyser();
          analyser.fftSize = 1024;
          samples = new Float32Array(analyser.fftSize);
        }
        if (!sources.has(audio)) {
          const source = ctx.createMediaElementSource(audio);
          sources.set(audio, source);
          source.connect(ctx.destination);
          source.connect(analyser);
        }
        let last = -Infinity;
        function tick(time) {
          if (run !== epoch) return;
          if (audio.paused || audio.ended) return stop();
          if (time - last >= 32) {
            last = time;
            try {
              analyser.getFloatTimeDomainData(samples);
              let sum = 0;
              for (const sample of samples) sum += sample * sample;
              const rms = Math.sqrt(sum / samples.length);
              frame.style.setProperty('--voice-level', Math.min(1, rms * 5).toFixed(3));
            } catch {
              frame.style.setProperty('--voice-level', '0');
              return;
            }
          }
          raf = requestAnimationFrame(tick);
        }
        raf = requestAnimationFrame(tick);
      } catch { /* 无 WebAudio 时保留 is-speaking 动画 */ }
    }
    return audio => {
      if (bound.has(audio)) return;
      bound.add(audio);
      audio.addEventListener('play', () => start(audio));
      for (const event of ['pause', 'ended', 'error', 'emptied']) {
        audio.addEventListener(event, () => {
          if (active === audio && (audio.paused || audio.ended || audio.error)) stop();
        });
      }
    };
  }

  window.XJCommon = { watchPersona, createVoiceMeter, esc, showToast, api, fetchOverview, fetchLiveModels, getLiveModels, syncLiveModelsDatalist, buildProviderOptionsHtml };
})();
