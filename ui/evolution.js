/**
 * 小鲸独立舱 · 「🧬 自我迭代」面板交互逻辑（三层分级审批）。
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
    t.className = `toast ${isErr ? 'toast-err' : 'toast-ok'}`;
    clearTimeout(t._timer);
    t._timer = setTimeout(() => { t.className = 'toast hidden'; }, 4200);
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

  function renderSkills(skills = []) {
    const box = $('evoSkillsList');
    if (!box) return;
    if (!skills.length) {
      box.innerHTML = '<div class="muted">暂无自建技能，输入目标让小鲸设计一个试试。</div>';
      return;
    }
    box.innerHTML = skills.map((s) => {
      const badge = s.status === 'enabled' ? 'pill-ok' : s.status === 'pending' ? 'pill-warn' : 'pill-muted';
      const label = s.status === 'enabled' ? '已启用' : s.status === 'pending' ? '待批准' : s.status === 'disabled' ? '已停用' : '已驳回';
      const toggleBtn = s.status === 'enabled'
        ? `<button class="btn btn-ghost btn-sm" data-sk-act="disabled" data-sk-id="${esc(s.id)}">停用</button>`
        : `<button class="btn btn-primary btn-sm" data-sk-act="enabled" data-sk-id="${esc(s.id)}">✅ 批准启用</button>`;
      return `<div class="mem-item">
        <div class="row between wrap gap-8">
          <strong>${esc(s.name)}</strong>
          <div class="row gap-8">
            <span class="pill ${badge}">${label}</span>
            ${toggleBtn}
            <button class="btn btn-danger-ghost btn-sm" data-sk-del="${esc(s.id)}">删除</button>
          </div>
        </div>
        <div class="muted mt-4">${esc(s.description || '')} · 触发词：${esc((s.triggerKeywords || []).join(' / ') || '无')}</div>
        <div class="mt-4" style="font-size:12px;opacity:.9;white-space:pre-wrap;">${esc(s.instructions || '')}</div>
      </div>`;
    }).join('');
  }

  function renderProposals(proposals = []) {
    const box = $('evoProposalsList');
    if (!box) return;
    if (!proposals.length) {
      box.innerHTML = '<div class="muted">暂无待审批或历史迭代提案。</div>';
      return;
    }
    box.innerHTML = proposals.slice(0, 20).map((p) => {
      const isCode = p.kind === 'code';
      const stMap = { pending: ['待老爹批准', 'pill-warn'], applied: ['已生效', 'pill-ok'], rejected: ['已驳回', 'pill-muted'], rolled_back: ['已回滚', 'pill-muted'], failed_verification: ['沙盒未通过', 'pill-err'] };
      const [stText, stCls] = stMap[p.status] || [p.status, 'pill-muted'];
      const actions = p.status === 'pending'
        ? `<button class="btn btn-primary btn-sm" data-prop-ok="${esc(p.id)}">✅ 批准合入</button>
           <button class="btn btn-danger-ghost btn-sm" data-prop-no="${esc(p.id)}">驳回</button>`
        : '';
      const testLine = p.verification
        ? `<div class="muted mt-4">沙盒验证：${p.verification.ok ? '✅ 语法与全套测试全绿' : `❌ ${esc(p.verification.error || '失败')}`}（${p.verification.durationMs || 0}ms）</div>`
        : '';
      const diffHtml = p.diffText
        ? `<pre class="code-box mt-4" style="max-height:180px;overflow:auto;white-space:pre-wrap;font-size:12px;">${esc(p.diffText)}</pre>`
        : '';
      return `<div class="mem-item">
        <div class="row between wrap gap-8">
          <div><strong>[${isCode ? '代码升级' : '人格成长'}] ${esc(p.title)}</strong></div>
          <div class="row gap-8"><span class="pill ${stCls}">${stText}</span>${actions}</div>
        </div>
        ${p.reason ? `<div class="muted mt-4">原因：${esc(p.reason)}</div>` : ''}
        ${testLine}
        ${diffHtml}
      </div>`;
    }).join('');
  }

  async function refreshEvolution() {
    try {
      const data = await api('/api/evolution/overview');
      const rt = data.resolvedTarget || {};
      const activeModel = rt.model || data.evolutionConfig?.model || '--';
      if ($('evoModelPill')) {
        $('evoModelPill').textContent = `${rt.mode === 'external' ? '外部API' : '专用思考'}：${activeModel}`;
      }
      if ($('evoModelSelect')) {
        const sel = $('evoModelSelect');
        const opts = [];
        if (rt.mode === 'external' && rt.model) {
          opts.push(`<option value="__external__" selected>外部独立 API (${esc(rt.model)})</option>`);
        }
        for (const p of (data.providers || [])) {
          opts.push(`<option value="${esc(p.id)}|${esc(p.model)}">${esc(p.name)} (${esc(p.model)})</option>`);
        }
        if (opts.length) sel.innerHTML = opts.join('');
        if (rt.mode !== 'external' && data.evolutionConfig?.providerId && data.evolutionConfig?.model) {
          const val = `${data.evolutionConfig.providerId}|${data.evolutionConfig.model}`;
          if ([...sel.options].some((o) => o.value === val)) sel.value = val;
        }
      }
      if ($('evoLearningsBox')) {
        $('evoLearningsBox').textContent = data.recentLearnings || '暂无复盘笔记，点击「一键深度复盘」开始第一次自我总结。';
      }
      renderSkills(data.skills || []);
      renderProposals(data.proposals || []);
      const pendingCount = (data.proposals || []).filter((p) => p.status === 'pending').length
        + (data.skills || []).filter((s) => s.status === 'pending').length;
      const badge = $('navEvoBadge');
      if (badge) {
        badge.textContent = String(pendingCount);
        badge.style.display = pendingCount > 0 ? 'inline-block' : 'none';
      }
    } catch (err) {
      showMsg(`加载自我迭代面板失败：${err.message}`, true);
    }
  }

  // 启动后自动拉一次待审批角标，方便老爹在任何页面都能第一时间看到待批准提案
  setTimeout(() => { void refreshEvolution(); }, 600);

  document.addEventListener('change', async (e) => {
    const t = e.target;
    if (t instanceof HTMLSelectElement && t.id === 'evoModelSelect') {
      if (t.value === '__external__') return;
      const [providerId, model] = String(t.value || '').split('|');
      if (!providerId || !model) return;
      try {
        await api('/api/config', { method: 'POST', body: JSON.stringify({ evolution: { enabled: true, mode: 'provider', providerId, model } }) });
        showMsg(`自我迭代模型已切换为 ${model}`);
        await refreshEvolution();
      } catch (err) {
        showMsg(`切换失败：${err.message}`, true);
      }
    }
  });

  document.addEventListener('click', async (e) => {
    const t = e.target;
    if (!(t instanceof HTMLElement)) return;
    if (t.closest('[data-tab="evolution"]')) {
      const pt = $('pageTitle');
      if (pt) pt.textContent = '自我迭代';
      void refreshEvolution();
      return;
    }
    if (t.id === 'btnEvoRefresh') { void refreshEvolution(); return; }
    if (t.id === 'btnEvoReflect') {
      t.setAttribute('disabled', 'true');
      showMsg('小鲸正在深度复盘近期对话与日志…');
      try {
        const res = await api('/api/evolution/reflect', { method: 'POST', body: JSON.stringify({ focus: $('evoReflectFocus')?.value || '' }) });
        showMsg(`复盘完成：自动沉淀 ${res.learningsAdded} 条经验${res.personaProposal ? '，新增人格提案' : ''}`);
        await refreshEvolution();
      } catch (err) { showMsg(`复盘失败：${err.message}`, true); }
      finally { t.removeAttribute('disabled'); }
      return;
    }
    if (t.id === 'btnEvoProposeSkill') {
      const goal = $('evoSkillGoal')?.value?.trim();
      if (!goal) { showMsg('请先输入技能目标', true); return; }
      t.setAttribute('disabled', 'true');
      showMsg('小鲸正在设计新技能并通过安全扫描…');
      try {
        await api('/api/skills/propose', { method: 'POST', body: JSON.stringify({ goal }) });
        if ($('evoSkillGoal')) $('evoSkillGoal').value = '';
        showMsg('已生成技能提案，请检查后点击「批准启用」');
        await refreshEvolution();
      } catch (err) { showMsg(`技能生成失败：${err.message}`, true); }
      finally { t.removeAttribute('disabled'); }
      return;
    }
    if (t.id === 'btnEvoProposeCode') {
      const goal = $('evoCodeGoal')?.value?.trim();
      if (!goal) { showMsg('请先描述升级目标', true); return; }
      const rawFiles = ($('evoCodeFiles')?.value || '').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
      t.setAttribute('disabled', 'true');
      showMsg('小鲸正在编写补丁并在隔离沙盒中跑全套测试…');
      try {
        const res = await api('/api/evolution/propose-code', { method: 'POST', body: JSON.stringify({ goal, targetFiles: rawFiles }) });
        showMsg(res.ok ? '沙盒测试全绿！升级包已进入待审批列表' : `沙盒未通过：${res.verification?.error || ''}`, !res.ok);
        await refreshEvolution();
      } catch (err) { showMsg(`代码提案失败：${err.message}`, true); }
      finally { t.removeAttribute('disabled'); }
      return;
    }
    if (t.id === 'btnEvoRollback') {
      try {
        const res = await api('/api/evolution/rollback', { method: 'POST', body: '{}' });
        showMsg(`已回滚快照：${res.snapshot?.title || ''}${res.needsRestart ? '（请点左下角重启本地服务）' : ''}`);
        await refreshEvolution();
      } catch (err) { showMsg(`回滚失败：${err.message}`, true); }
      return;
    }
    const skId = t.getAttribute('data-sk-id');
    const skAct = t.getAttribute('data-sk-act');
    if (skId && skAct) {
      try { await api('/api/skills/status', { method: 'POST', body: JSON.stringify({ id: skId, status: skAct }) }); showMsg('技能状态已更新'); await refreshEvolution(); }
      catch (err) { showMsg(err.message, true); }
      return;
    }
    const skDel = t.getAttribute('data-sk-del');
    if (skDel) {
      try { await api('/api/skills/delete', { method: 'POST', body: JSON.stringify({ id: skDel }) }); showMsg('已删除技能'); await refreshEvolution(); }
      catch (err) { showMsg(err.message, true); }
      return;
    }
    const okId = t.getAttribute('data-prop-ok');
    if (okId) {
      t.setAttribute('disabled', 'true');
      try {
        const res = await api('/api/evolution/approve', { method: 'POST', body: JSON.stringify({ id: okId }) });
        showMsg(res.needsRestart ? '代码升级已合入！请点左下角「⚡ 重启本地服务」生效' : '人格成长提案已合入并备份！');
        await refreshEvolution();
      } catch (err) { showMsg(`批准失败：${err.message}`, true); }
      finally { t.removeAttribute('disabled'); }
      return;
    }
    const noId = t.getAttribute('data-prop-no');
    if (noId) {
      try { await api('/api/evolution/reject', { method: 'POST', body: JSON.stringify({ id: noId }) }); showMsg('已驳回提案'); await refreshEvolution(); }
      catch (err) { showMsg(err.message, true); }
    }
  });
})();
