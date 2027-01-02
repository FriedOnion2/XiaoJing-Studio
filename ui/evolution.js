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
    if (window.XJCommon?.api) return window.XJCommon.api(url, opts);
    const headers = { 'content-type': 'application/json', 'x-xj-token': token, ...(opts.headers || {}) };
    const body = opts.body && typeof opts.body === 'object' ? JSON.stringify(opts.body) : opts.body;
    const res = await fetch(url, { ...opts, headers, ...(body !== undefined ? { body } : {}) });
    let data; try { data = await res.json(); } catch { throw new Error('服务器返回非 JSON 响应'); }
    if (!res.ok || data.ok === false) throw new Error(data.error || 'HTTP ' + res.status); return data;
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
      const usage = s.kind === 'executable' ? `执行 ${s.useCount || 0} 次` : `命中注入 ${s.hitCount || 0} 次`;
      const lastUsage = s.kind === 'executable' ? s.lastUsedAt : s.lastHitAt;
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
        <div class="muted mt-4">${esc(usage)}${lastUsage ? ` · 最近 ${esc(new Date(lastUsage).toLocaleString('zh-CN'))}` : ''}</div>
        <div class="mt-4" style="font-size:12px;opacity:.9;white-space:pre-wrap;">${esc(s.instructions || '')}</div>
      </div>`;
    }).join('');
  }

  function verificationLabel(check) {
    if (!check?.ok) return `❌ ${check?.error || '验证失败'}`;
    return check.testsExecuted === true && check.testsOk === true
      ? '✅ 语法与全套测试全绿'
      : '仅静态检查（未跑全测）';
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
        ? `<div class="muted mt-4">沙盒验证：${esc(verificationLabel(p.verification))}（${p.verification.durationMs || 0}ms）</div>`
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

  function syncEvoModeVisibility(mode) {
    $('evoProviderSelect')?.classList.toggle('hidden', mode !== 'provider');
    $('evoProtocolSelect')?.classList.toggle('hidden', mode !== 'external');
    $('evoExternalFields')?.classList.toggle('hidden', mode !== 'external');
    if ($('evoModelInput')) $('evoModelInput').disabled = mode === 'inherit';
    if ($('btnEvoProbeModels')) $('btnEvoProbeModels').disabled = mode === 'inherit';
  }

  function fillEvoDatalist(models = []) {
    const dl = $('evoModelDatalist');
    if (!dl) return;
    const uniq = [...new Set(models.filter(Boolean))];
    dl.innerHTML = uniq.map((m) => `<option value="${esc(m)}"></option>`).join('');
  }

  let evoProvidersCache = [];

  function syncEvoProviderDropdowns(ec = {}, rt = {}, srt = {}) {
    const liveData = window.XJCommon?.getLiveModels?.() || null;
    if ($('evoProviderSelect')) {
      const psel = $('evoProviderSelect');
      const curId = ec.providerId || '';
      psel.innerHTML = window.XJCommon?.buildProviderOptionsHtml
        ? window.XJCommon.buildProviderOptionsHtml(evoProvidersCache, curId, liveData)
        : evoProvidersCache.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
      if (curId) psel.value = curId;
    }
    if ($('evoSkillProviderSelect')) {
      const ssel = $('evoSkillProviderSelect');
      const curSkillId = ec.skillProviderId || ec.providerId || '';
      ssel.innerHTML = window.XJCommon?.buildProviderOptionsHtml
        ? window.XJCommon.buildProviderOptionsHtml(evoProvidersCache, curSkillId, liveData)
        : evoProvidersCache.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
      if (curSkillId) ssel.value = curSkillId;
    }
    const mergedModels = [
      ...(liveData?.models || []),
      ...evoProvidersCache.map((p) => p.model),
      rt.model,
      srt.model,
    ];
    fillEvoDatalist(mergedModels);
    if (window.XJCommon?.syncLiveModelsDatalist) window.XJCommon.syncLiveModelsDatalist(mergedModels);
  }

  let evoLastOverview = null;

  async function refreshEvolution() {
    try {
      const data = await api('/api/evolution/overview');
      evoLastOverview = data;
      const rt = data.resolvedTarget || {};
      const srt = data.skillResolvedTarget || rt;
      const ec = data.evolutionConfig || {};
      const mode = rt.mode || ec.mode || 'provider';
      const activeModel = rt.model || ec.model || '--';
      const skillModel = srt.model || ec.skillModel || activeModel;
      evoProvidersCache = Array.isArray(data.providers) ? data.providers : [];

      if ($('evoModelPill')) {
        const prefix = mode === 'external' ? '外部API' : mode === 'inherit' ? '跟随对话' : '指定模型';
        $('evoModelPill').textContent = `${prefix}：${activeModel}`;
      }
      if ($('evoSkillModelPill')) {
        $('evoSkillModelPill').textContent = `写技能：${skillModel}`;
      }
      if ($('evoModeSelect')) $('evoModeSelect').value = mode;
      if ($('evoProtocolSelect') && ec.protocol) $('evoProtocolSelect').value = ec.protocol;
      if ($('evoModelInput')) $('evoModelInput').value = mode === 'inherit' ? activeModel : (ec.model || rt.model || '');
      if ($('evoSkillModelInput')) $('evoSkillModelInput').value = ec.skillModel || srt.model || '';
      if ($('evoBaseUrlInput')) $('evoBaseUrlInput').value = ec.baseURL || (mode === 'external' ? (rt.baseURL || '') : '');
      syncEvoProviderDropdowns(ec, rt, srt);
      syncEvoModeVisibility(mode);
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

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('xj:live-models', () => {
      if (!evoLastOverview) return;
      const draftEvoPid = $('evoProviderSelect')?.value;
      const draftEvoModel = $('evoModelInput')?.value;
      const draftSkillPid = $('evoSkillProviderSelect')?.value;
      const draftSkillModel = $('evoSkillModelInput')?.value;
      syncEvoProviderDropdowns(evoLastOverview.evolutionConfig || {}, evoLastOverview.resolvedTarget || {}, evoLastOverview.skillResolvedTarget || {});
      if (draftEvoPid && $('evoProviderSelect')) $('evoProviderSelect').value = draftEvoPid;
      if (draftEvoModel && $('evoModelInput')) $('evoModelInput').value = draftEvoModel;
      if (draftSkillPid && $('evoSkillProviderSelect')) $('evoSkillProviderSelect').value = draftSkillPid;
      if (draftSkillModel && $('evoSkillModelInput')) $('evoSkillModelInput').value = draftSkillModel;
    });
  }

  document.addEventListener('change', (e) => {
    const t = e.target;
    if (t instanceof HTMLSelectElement && t.id === 'evoModeSelect') {
      syncEvoModeVisibility(t.value);
    } else if (t instanceof HTMLSelectElement && t.id === 'evoProviderSelect') {
      const hit = evoProvidersCache.find((p) => p.id === t.value);
      const liveHit = (window.XJCommon?.getLiveModels?.()?.extraProviders || []).find((p) => p.id === t.value);
      const model = hit?.model || liveHit?.model || (t.value.startsWith('agy:') ? t.value.slice(4) : '');
      if (model && $('evoModelInput')) $('evoModelInput').value = model;
    } else if (t instanceof HTMLSelectElement && t.id === 'evoSkillProviderSelect') {
      const hit = evoProvidersCache.find((p) => p.id === t.value);
      const liveHit = (window.XJCommon?.getLiveModels?.()?.extraProviders || []).find((p) => p.id === t.value);
      const model = hit?.model || liveHit?.model || (t.value.startsWith('agy:') ? t.value.slice(4) : '');
      if (model && $('evoSkillModelInput')) $('evoSkillModelInput').value = model;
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
    if (t.id === 'btnEvoRefresh') {
      void refreshEvolution();
      return;
    }
    if (t.id === 'btnEvoProbeModels' || t.id === 'btnEvoSkillProbeModels') {
      t.setAttribute('disabled', 'true');
      try {
        const isSkillBtn = t.id === 'btnEvoSkillProbeModels';
        const mode = isSkillBtn ? 'provider' : ($('evoModeSelect')?.value || 'provider');
        const providerId = isSkillBtn ? ($('evoSkillProviderSelect')?.value || '') : ($('evoProviderSelect')?.value || '');
        const live = window.XJCommon?.fetchLiveModels ? await window.XJCommon.fetchLiveModels({ force: true }) : null;
        if (mode === 'external') {
          const res = await api('/api/capabilities/test', { method: 'POST', body: JSON.stringify({ role: 'evolution' }) });
          const list = [...new Set([...(live?.models || []), ...(res.probe?.sampleModels || [])])];
          if (list.length) {
            fillEvoDatalist(list);
            window.XJCommon?.syncLiveModelsDatalist?.(list);
          }
          showMsg(res.probe?.ok ? `已实时拉取 ${list.length} 个可用模型` : `拉取失败：${res.probe?.errorMessage || '未知'}`, !res.probe?.ok);
        } else {
          const list = live?.models || [];
          if (!list.length && providerId) {
            const res = await api('/api/llm/test', { method: 'POST', body: JSON.stringify({ providerId }) });
            const probed = res.probe?.sampleModels || [];
            if (probed.length) { fillEvoDatalist(probed); window.XJCommon?.syncLiveModelsDatalist?.(probed); }
            showMsg(res.probe?.ok ? `已拉取 ${probed.length} 个可用模型` : `拉取失败：${res.probe?.errorMessage || '未知'}`, !res.probe?.ok);
          } else if (live?.agyOk === false && live?.agyError) {
            showMsg(`拉取异常（${live.agyError}），已保留 ${list.length} 个本地模型`, true);
          } else {
            showMsg(`已实时同步 ${list.length} 个可用模型，可在下拉框或输入框点选`);
          }
        }
      } catch (err) { showMsg(`拉取失败：${err.message}`, true); }
      finally { t.removeAttribute('disabled'); }
      return;
    }
    if (t.id === 'btnEvoSkillSaveModel') {
      const skillProviderId = $('evoSkillProviderSelect')?.value || '';
      const skillModel = $('evoSkillModelInput')?.value?.trim() || '';
      if (!skillModel) { showMsg('请选择或输入写技能模型名', true); return; }
      try {
        await api('/api/config', {
          method: 'POST',
          body: JSON.stringify({ evolution: { skillProviderId, skillModel } }),
        });
        showMsg(`写技能模型已切换为 ${skillModel}`);
        await refreshEvolution();
      } catch (err) { showMsg(`应用失败：${err.message}`, true); }
      return;
    }
    if (t.id === 'btnEvoSaveModel') {
      const mode = $('evoModeSelect')?.value || 'provider';
      const providerId = $('evoProviderSelect')?.value || '';
      const model = $('evoModelInput')?.value?.trim() || '';
      const protocol = $('evoProtocolSelect')?.value || 'openai-chat';
      const baseURL = $('evoBaseUrlInput')?.value?.trim() || '';
      const apiKey = $('evoApiKeyInput')?.value?.trim() || '';
      if (mode !== 'inherit' && !model) { showMsg('请输入或选择模型名', true); return; }
      if (mode === 'external' && !baseURL) { showMsg('外部独立 API 模式需要填写 Base URL', true); return; }
      try {
        await api('/api/config', {
          method: 'POST',
          body: JSON.stringify({ evolution: { enabled: true, mode, ...(providerId ? { providerId } : {}), ...(model ? { model } : {}), ...(mode === 'external' ? { protocol, baseURL } : {}) } }),
        });
        if (mode === 'external' && apiKey) {
          await api('/api/secrets', { method: 'POST', body: JSON.stringify({ key: 'role:evolution', value: apiKey }) });
          if ($('evoApiKeyInput')) $('evoApiKeyInput').value = '';
        }
        showMsg(`自我迭代模型已切换为 ${mode === 'inherit' ? '跟随日常对话' : model}`);
        await refreshEvolution();
      } catch (err) { showMsg(`应用失败：${err.message}`, true); }
      return;
    }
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
        showMsg(res.ok ? `${verificationLabel(res.verification)}，升级包已进入待审批列表` : verificationLabel(res.verification), !res.ok);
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
