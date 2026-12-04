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

  window.XJCommon = { esc, showToast, api, fetchOverview };
})();
