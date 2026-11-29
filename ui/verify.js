/**
 * 小鲸独立舱 · 「🔐 协助验证」面板交互逻辑。
 */
(() => {
  const token = window.__XJ_TOKEN__ || '';
  const $ = (id) => document.getElementById(id);

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function showMsg(msg, isErr = false) {
    const t = $('toast');
    if (!t) return;
    t.textContent = msg;
    t.className = isErr ? 'toast error' : 'toast';
    clearTimeout(t._timer);
    t._timer = setTimeout(() => { t.classList.add('hidden'); }, isErr ? 4500 : 3200);
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      ...opts,
      headers: { 'content-type': 'application/json', 'x-xj-token': token, ...(opts.headers || {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function reasonLabel(code) {
    if (code === 'captcha') return ['验证码 / 人机验证', 'pill-warn'];
    if (code === 'login_required') return ['需要登录账号', 'pill-warn'];
    if (code === 'site_blocked') return ['站点拒绝匿名(403)', 'pill-muted'];
    return [code || '待验证', 'pill-muted'];
  }

  function statusLabel(st) {
    if (st === 'ready_to_retry') return ['已验证 · 待重读', 'pill-ok'];
    if (st === 'completed') return ['已重读完成', 'pill-ok'];
    if (st === 'dismissed') return ['已忽略', 'pill-muted'];
    return ['待老爹协助', 'pill-warn'];
  }

  function renderVerifyList(items = []) {
    const box = $('verifyList');
    if (!box) return;
    if (!items.length) {
      box.innerHTML = '<div class="muted">目前没有卡在验证码或登录墙的页面，小鲸上网一切顺畅～</div>';
      return;
    }
    box.innerHTML = items.map((it) => {
      const [rTxt, rCls] = reasonLabel(it.reasonCode);
      const [sTxt, sCls] = statusLabel(it.status);
      const isDone = it.status === 'dismissed' || it.status === 'completed';
      const srcTag = it.source === 'studio' ? '独立舱' : '夜班守护';
      return `<div class="mem-item">
        <div class="row between wrap gap-8">
          <div>
            <strong>${esc(it.title)}</strong>
            <span class="pill ${rCls}" style="margin-left:6px;">${esc(rTxt)}</span>
            <span class="pill ${sCls}" style="margin-left:4px;">${esc(sTxt)}</span>
          </div>
          <div class="row wrap gap-8">
            <button class="btn btn-primary btn-sm" data-vf-open="${esc(it.id)}" data-vf-src="${esc(it.source)}">🌐 弹出她的浏览器窗口</button>
            ${isDone ? '' : `<button class="btn btn-ghost btn-sm" data-vf-ok="${esc(it.id)}" data-vf-src="${esc(it.source)}" data-vf-act="${esc(it.reasonCode === 'login_required' ? 'login' : 'verification')}">✅ 我已完成验证</button>`}
            ${isDone ? '' : `<button class="btn btn-danger-ghost btn-sm" data-vf-skip="${esc(it.id)}" data-vf-src="${esc(it.source)}">跳过</button>`}
          </div>
        </div>
        <div class="muted mt-4" style="font-size:12px;word-break:break-all;">来源：${srcTag} · 域名：<code>${esc(it.domain)}</code> · 网址：${esc(it.url)}</div>
        ${it.reason ? `<div class="muted mt-4" style="font-size:12px;">说明：${esc(it.reason)}</div>` : ''}
      </div>`;
    }).join('');
  }

  async function refreshVerify() {
    try {
      const incBlk = $('chkVerifyIncludeBlocked')?.checked ? '1' : '0';
      const incDone = $('chkVerifyIncludeDone')?.checked ? '1' : '0';
      const data = await api(`/api/verify/list?includeBlocked=${incBlk}&includeCompleted=${incDone}`);
      const pill = $('verifyBrowserPill');
      if (pill) {
        pill.textContent = data.browserPath ? `本机浏览器就绪 (${data.browserPath.split('\\').pop()})` : '未检测到 Chrome/Edge';
        pill.className = `pill ${data.browserPath ? 'pill-ok' : 'pill-warn'}`;
      }
      const badge = $('navVerifyBadge');
      if (badge) {
        badge.textContent = String(data.pendingCount || 0);
        badge.style.display = (data.pendingCount || 0) > 0 ? 'inline-block' : 'none';
      }
      renderVerifyList(data.items || []);
    } catch (err) {
      showMsg(`加载验证清单失败：${err.message}`, true);
    }
  }

  document.addEventListener('change', (e) => {
    const t = e.target;
    if (t instanceof HTMLElement && (t.id === 'chkVerifyIncludeBlocked' || t.id === 'chkVerifyIncludeDone')) {
      void refreshVerify();
    }
  });

  document.addEventListener('click', async (e) => {
    const t = e.target;
    if (!(t instanceof HTMLElement)) return;
    if (t.closest('[data-tab="verify"]') || t.id === 'btnVerifyRefresh') {
      void refreshVerify();
      return;
    }
    if (t.id === 'btnVerifyOpenShared') {
      const url = $('verifyManualUrl')?.value?.trim() || 'https://accounts.google.com/';
      try {
        const res = await api('/api/verify/open', { method: 'POST', body: JSON.stringify({ url, shared: true }) });
        showMsg(`已打开小鲸本机常驻共享浏览器（仅存本机 data/，不上传），登录后关闭窗口即可跨站长期复用`);
      } catch (err) { showMsg(`打开失败：${err.message}`, true); }
      return;
    }
    if (t.id === 'btnVerifyOpenManual') {
      const url = $('verifyManualUrl')?.value?.trim();
      if (!url) { showMsg('请先输入 https:// 网址', true); return; }
      try {
        const res = await api('/api/verify/open', { method: 'POST', body: JSON.stringify({ url }) });
        showMsg(`已打开 ${res.host} 专属浏览器窗口，登录或过完验证后关闭窗口即可`);
      } catch (err) { showMsg(`打开失败：${err.message}`, true); }
      return;
    }
    const openId = t.getAttribute('data-vf-open');
    if (openId) {
      try {
        const res = await api('/api/verify/open', { method: 'POST', body: JSON.stringify({ id: openId, source: t.getAttribute('data-vf-src') || '' }) });
        showMsg(`已弹出 ${res.host} 专属浏览器窗口！请亲手完成验证后关闭窗口，再点「✅ 我已完成验证」`);
      } catch (err) { showMsg(`打开浏览器失败：${err.message}`, true); }
      return;
    }
    const okId = t.getAttribute('data-vf-ok');
    if (okId) {
      try {
        const res = await api('/api/verify/resolve', { method: 'POST', body: JSON.stringify({ id: okId, source: t.getAttribute('data-vf-src') || '', userAction: t.getAttribute('data-vf-act') || 'verification' }) });
        if (res?.immediateRead?.ok) {
          showMsg(`验证成功！已立刻读完《${res.immediateRead.title || '正文'}》并写入小鲸共享记忆 (${res.immediateRead.mode || 'web'})`);
        } else {
          showMsg(`已标记验证完成${res?.immediateRead?.reason ? `（${res.immediateRead.reason}）` : '，并写入记忆排队重读'}`);
        }
        await refreshVerify();
      } catch (err) { showMsg(`更新失败：${err.message}`, true); }
      return;
    }
    const skipId = t.getAttribute('data-vf-skip');
    if (skipId) {
      try {
        await api('/api/verify/dismiss', { method: 'POST', body: JSON.stringify({ id: skipId, source: t.getAttribute('data-vf-src') || '' }) });
        showMsg('已跳过该条目，不再提醒');
        await refreshVerify();
      } catch (err) { showMsg(`跳过失败：${err.message}`, true); }
    }
  });

  setTimeout(() => { void refreshVerify(); }, 700);
})();
