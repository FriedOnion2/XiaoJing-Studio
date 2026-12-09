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

  window.XJCommon = { esc, showToast, api, fetchOverview, fetchLiveModels, getLiveModels, syncLiveModelsDatalist, buildProviderOptionsHtml };
})();
