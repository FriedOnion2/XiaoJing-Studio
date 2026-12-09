/**
 * 小鲸伴侣增强交互：
 *   1. 语音输入 (Web Speech ASR) + 语音打断 (Barge-in)
 *   2. 迷你伴侣模式 + 立绘情绪徽章联动
 *   3. 表情包库上传/管理 + 精准自然语言提醒管理
 *   4. 记忆演化时间线与信任域筛选面板
 */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => (window.XJCommon?.esc ? window.XJCommon.esc(s) : String(s ?? ''));
  const toast = (m, err = false) => window.XJCommon?.showToast?.(m, err);
  const api = (u, o = {}) => window.XJCommon.api(u, o);

  function stopSpeakingNow() {
    try { window.speechSynthesis?.cancel?.(); } catch {}
    document.querySelectorAll('audio').forEach((a) => { try { a.pause(); a.currentTime = 0; } catch {} });
  }

  function inferMoodBadge(text) {
    const t = String(text || '');
    if (/哈哈|嘿嘿|笑死|开心|太棒|好玩|可爱/.test(t)) return '😄 开心';
    if (/无语|吐槽|离谱|服了|白折腾|头大/.test(t)) return '😑 吐槽';
    if (/担心|难过|抱抱|委屈|辛苦/.test(t)) return '🥺 关心';
    if (/提醒|注意|结论|首先|方案|排查/.test(t)) return '🧐 认真';
    return '🐋 陪聊中';
  }

  window.addEventListener('xj:assistant-reply', (e) => {
    const badge = $('stageMoodBadge');
    if (badge) badge.textContent = inferMoodBadge(e.detail?.text || '');
  });

  // ── 1. 语音输入 + 打断 ──
  let recognition = null;
  let recognizing = false;
  let voiceStarting = false;
  function toggleVoiceInput() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { toast('当前浏览器内核暂不支持语音识别，请使用打字或外部语音输入法', true); return; }
    stopSpeakingNow();
    if ((recognizing || voiceStarting) && recognition) {
      try { recognition.stop(); } catch {}
      return;
    }
    voiceStarting = true;
    recognition = new SR();
    recognition.lang = 'zh-CN';
    recognition.interimResults = true;
    recognition.continuous = false;
    const btn = $('btnVoiceInput');
    recognition.onstart = () => { voiceStarting = false; recognizing = true; if (btn) btn.textContent = '⏹️ 停止录音'; };
    recognition.onresult = (ev) => {
      let text = '';
      for (let i = 0; i < ev.results.length; i += 1) text += ev.results[i][0]?.transcript || '';
      const input = $('chatInput');
      if (input && text.trim()) input.value = text.trim();
    };
    recognition.onerror = (ev) => { voiceStarting = false; toast(`语音识别中止：${ev.error || '未知'}`, true); };
    recognition.onend = () => { voiceStarting = false; recognizing = false; if (btn) btn.textContent = '🎤 语音'; };
    try { recognition.start(); } catch (err) { voiceStarting = false; toast(`启动语音识别失败：${err.message}`, true); }
  }

  // ── 2. 记忆演化时间线 ──
  async function refreshMemoryTimeline() {
    const box = $('memTimelineList');
    if (!box) return;
    try {
      const trust = $('memTimelineTrust')?.value || 'all';
      const data = await api(`/api/memory/timeline?trust=${encodeURIComponent(trust)}&limit=60`);
      const s = data.summary || {};
      if ($('memTimelineSummary')) {
        $('memTimelineSummary').textContent = `总计 ${s.total || 0} · 高信任 ${s.high || 0} · 低信任只读 ${s.low || 0} · 已替代 ${s.superseded || 0}`;
      }
      const items = data.items || [];
      box.innerHTML = items.length ? items.map((it) => {
        const trustPill = it.trustLevel === 'high'
          ? '<span class="pill pill-ok">高信任</span>'
          : '<span class="pill pill-warn">低信任只读</span>';
        const sub = `${it.sourceChannel || it.visibility} · ${it.status}${it.supersededBy ? ' · 已被替代' : ''} · ${String(it.updatedAt || it.occurredAt || '').replace('T', ' ').slice(0, 16)}`;
        return `<div class="mem-item">
          <div class="row between wrap gap-8">
            <div><strong>${esc(it.title || it.id)}</strong> ${trustPill}</div>
            <div class="row gap-8">
              ${it.status === 'forgotten' ? '<span class="pill pill-muted">已永久遗忘</span>' : (it.status === 'active'
                ? `<button class="btn btn-ghost btn-sm" data-tl-act="archive" data-id="${esc(it.id)}">归档</button><button class="btn btn-danger-ghost btn-sm" data-tl-act="forget" data-id="${esc(it.id)}">遗忘</button>`
                : `<button class="btn btn-ghost btn-sm" data-tl-act="restore" data-id="${esc(it.id)}">恢复</button><button class="btn btn-danger-ghost btn-sm" data-tl-act="forget" data-id="${esc(it.id)}">遗忘</button>`)}
            </div>
          </div>
          <div class="muted">${esc(sub)}</div>
          <div>${esc(String(it.text || '').slice(0, 180))}</div>
        </div>`;
      }).join('') : '<div class="muted">当前筛选下暂无演化记录。</div>';
    } catch (err) {
      box.innerHTML = `<div class="muted">加载时间线失败：${esc(err.message)}</div>`;
    }
  }

  // ── 3. 表情包库 & 定时提醒 ──
  async function refreshStickers() {
    const box = $('stickerList');
    if (!box) return;
    try {
      const data = await api('/api/stickers');
      const items = data.items || [];
      box.innerHTML = items.length ? items.map((it) => `
        <div class="mem-item row between wrap gap-8" style="align-items:center;">
          <div class="row gap-8" style="align-items:center;">
            <img src="/api/stickers/file/${encodeURIComponent(it.file)}?token=${encodeURIComponent(window.__XJ_TOKEN__ || '')}" style="width:42px;height:42px;object-fit:cover;border-radius:6px;" />
            <div><strong>${esc(it.name)}</strong><div class="muted">${esc((it.tags || []).join(' · '))}</div></div>
          </div>
          <button class="btn btn-danger-ghost btn-sm" data-stk-del="${esc(it.id)}">删除</button>
        </div>`).join('') : '<div class="muted">暂无表情包，上传图片后小鲸聊天时可按情绪自动配图。</div>';
    } catch {}
  }

  async function refreshReminders() {
    const box = $('reminderList');
    if (!box) return;
    try {
      const data = await api('/api/reminders');
      const items = data.items || [];
      box.innerHTML = items.length ? items.map((it) => {
        const dueLabel = it.dueAt ? new Date(it.dueAt).toLocaleString('zh-CN', { hour12: false }) : '';
        const stText = it.status === 'pending' ? '待触发' : it.status === 'failed' ? '投递失败' : it.status === 'sending' ? '发送中' : '已提醒';
        const stCls = it.status === 'pending' ? 'pill-ok' : it.status === 'failed' ? 'pill-err' : 'pill-muted';
        return `
        <div class="mem-item row between wrap gap-8" style="align-items:center;">
          <div>
            <strong>${esc(it.text)}</strong>
            <span class="pill ${stCls}">${stText}</span>
            <div class="muted">触发时间：${esc(dueLabel)}${it.error ? ` · ${esc(it.error)}` : ''}</div>
          </div>
          <button class="btn btn-danger-ghost btn-sm" data-rem-del="${esc(it.id)}">删除</button>
        </div>`;
      }).join('') : '<div class="muted">暂无定时提醒；也可直接在私聊说「30分钟后提醒我喝水」。</div>';
    } catch {}
  }

  document.addEventListener('change', async (e) => {
    const t = e.target;
    if (t?.id === 'memTimelineTrust') void refreshMemoryTimeline();
    if (t?.id === 'stickerFileInput' && t.files?.[0]) {
      const file = t.files[0];
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const tags = $('stickerTagsInput')?.value?.trim() || '';
          toast('正在导入表情包并自动打标签…');
          await api('/api/stickers', { method: 'POST', body: { dataUrl: reader.result, name: file.name.replace(/\.[^.]+$/, ''), tags } });
          if ($('stickerTagsInput')) $('stickerTagsInput').value = '';
          toast('表情包已入库');
          void refreshStickers();
        } catch (err) { toast(`上传失败：${err.message}`, true); }
        finally { t.value = ''; }
      };
      reader.readAsDataURL(file);
    }
  });

  document.addEventListener('click', async (e) => {
    const t = e.target;
    if (!(t instanceof HTMLElement)) return;
    if (t.id === 'btnVoiceInput') { toggleVoiceInput(); return; }
    if (t.id === 'btnMiniMode') {
      const on = document.body.classList.toggle('mini-mode');
      if (on && $('chkChatScreen')) $('chkChatScreen').checked = false;
      t.textContent = on ? '🖥️ 退出迷你' : '🧸 迷你模式';
      return;
    }
    if (t.id === 'btnRefreshTimeline' || t.closest('[data-tab="memory"]')) { setTimeout(() => { void refreshMemoryTimeline(); }, 120); }
    if (t.closest('[data-tab="channels"]')) { setTimeout(() => { void refreshStickers(); void refreshReminders(); }, 120); }
    if (t.id === 'btnUploadSticker') { $('stickerFileInput')?.click(); return; }
    if (t.id === 'btnAddReminder') {
      const rawText = $('reminderQuickInput')?.value?.trim() || '';
      if (!rawText) { toast('请输入如：30分钟后提醒我喝水', true); return; }
      try {
        await api('/api/reminders', { method: 'POST', body: { rawText } });
        if ($('reminderQuickInput')) $('reminderQuickInput').value = '';
        toast('已设定精准定时提醒');
        void refreshReminders();
      } catch (err) { toast(err.message, true); }
      return;
    }
    const tlBtn = t.closest('[data-tl-act]');
    if (tlBtn) {
      try {
        await api('/api/memory/action', { method: 'POST', body: { id: tlBtn.dataset.id, action: tlBtn.dataset.tlAct } });
        toast('已更新记忆状态');
        void refreshMemoryTimeline();
      } catch (err) { toast(err.message, true); }
      return;
    }
    const stkDel = t.closest('[data-stk-del]');
    if (stkDel) {
      await api('/api/stickers/delete', { method: 'POST', body: { id: stkDel.dataset.stkDel } });
      void refreshStickers();
      return;
    }
    const remDel = t.closest('[data-rem-del]');
    if (remDel) {
      await api('/api/reminders/delete', { method: 'POST', body: { id: remDel.dataset.remDel } });
      void refreshReminders();
    }
  });
})();
