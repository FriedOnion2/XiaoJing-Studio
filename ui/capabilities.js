/**
 * 小鲸独立舱 · 四大能力（识图 / 思考 / 迭代 / 记忆管理）外部 API 分开导入与记忆增量导入前端逻辑。
 */
(() => {
  'use strict';
  const TOKEN = window.__XJ_TOKEN__ || '';
  const $ = (id) => document.getElementById(id);

  const ROLE_SPECS = [
    { role: 'vision', title: '👁️ 识图专用 (主)', desc: '覆盖 QQ 收图、对话舱贴图、B 站多帧雪碧图、网页与 Ego 截图', modes: ['inherit', 'external', 'provider', 'agy-cli'] },
    { role: 'vision_fallback', title: '👁️ 识图备用降级', desc: '主识图接口失败或超时时自动无缝切换', modes: ['inherit', 'external', 'provider', 'agy-cli'] },
    { role: 'thinking', title: '🧠 思考专用', desc: '自主唤醒、兴趣闭环精炼、对话舱「深度思考」与可选联网规划', modes: ['inherit', 'external', 'provider'] },
    { role: 'evolution', title: '🧬 自我迭代专用', desc: 'L1 认知复盘与 L3 Self-PR 代码补丁生成', modes: ['inherit', 'provider', 'external'] },
    { role: 'evolution_skill', title: '🧩 写技能专用', desc: 'L2 沙盒自建技能设计专用模型（独立于常规迭代）', modes: ['provider', 'inherit', 'external'] },
    { role: 'memory_llm', title: '🗂️ 记忆整理 LLM', desc: '48h 暂存区睡眠期去重、提炼与事实摘要压缩', modes: ['inherit', 'external', 'provider'] },
    { role: 'memory_embed', title: '🧭 记忆向量 Embedding（可选扩展）', desc: '默认关键词检索已就绪；可一键选硅基流动 / OpenAI / Gemini 云端 Embedding 开启语义召回', modes: ['keyword', 'external', 'bge-local'], embedOnly: true },
  ];

  const EMBED_PRESETS = [
    { id: 'siliconflow', label: '☁️ SiliconFlow (免费 bge-m3)', mode: 'external', baseURL: 'https://api.siliconflow.cn/v1', model: 'BAAI/bge-m3', dimensions: 1024 },
    { id: 'openai', label: '☁️ OpenAI (3-small)', mode: 'external', baseURL: 'https://api.openai.com/v1', model: 'text-embedding-3-small', dimensions: 1536 },
    { id: 'gemini', label: '☁️ Gemini (text-embedding-004)', mode: 'external', baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'text-embedding-004', dimensions: 768 },
    { id: 'ollama', label: '🏠 Ollama (bge-m3)', mode: 'external', baseURL: 'http://127.0.0.1:11434/v1', model: 'bge-m3', dimensions: 1024 },
    { id: 'keyword', label: '🔤 仅关键词模式', mode: 'keyword', baseURL: '', model: '', dimensions: 0 },
  ];

  const MODE_LABELS = {
    'agy-cli': 'Antigravity 官方 CLI',
    external: '独立外部 API',
    provider: '引用下方通道',
    inherit: '跟随默认对话通道',
    keyword: '关键词检索模式（免向量服务）',
    'bge-local': '本机 BGE-M3 (8098 · 可选)',
  };

  function esc(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function toast(msg, err = false) {
    const el = $('toast');
    if (!el) return;
    el.textContent = String(msg || '');
    el.className = err ? 'toast error' : 'toast';
    clearTimeout(el._xjCapTimer);
    el._xjCapTimer = setTimeout(() => el.classList.add('hidden'), err ? 4500 : 3000);
  }

  async function api(url, opts = {}) {
    if (window.XJCommon?.api) return window.XJCommon.api(url, opts);
    const headers = { 'content-type': 'application/json', 'x-xj-token': TOKEN, ...(opts.headers || {}) };
    const body = opts.body && typeof opts.body === 'object' ? JSON.stringify(opts.body) : opts.body;
    const res = await fetch(url, { ...opts, headers, ...(body !== undefined ? { body } : {}) });
    let data; try { data = await res.json(); } catch { throw new Error('服务器返回非 JSON 响应'); }
    if (!res.ok || data.ok === false) throw new Error(data.error || 'HTTP ' + res.status); return data;
  }

  function renderCard(spec, slot, providers, cfg) {
    const mode = slot?.mode || spec.modes[0];
    const modeOpts = spec.modes.map((m) => `<option value="${m}" ${m === mode ? 'selected' : ''}>${MODE_LABELS[m] || m}</option>`).join('');
    const selectedProvId = (spec.role === 'evolution' && cfg.evolution?.providerId)
      || (spec.role === 'evolution_skill' && (cfg.evolution?.skillProviderId || cfg.evolution?.providerId))
      || (spec.role === 'thinking' && cfg.thinking?.providerId)
      || (spec.role === 'vision' && cfg.vision?.providerId)
      || (spec.role === 'vision_fallback' && cfg.vision?.fallbackProviderId)
      || (spec.role === 'memory_llm' && cfg.memory?.llm?.providerId)
      || '';
    const provOpts = window.XJCommon?.buildProviderOptionsHtml
      ? window.XJCommon.buildProviderOptionsHtml(providers, selectedProvId)
      : providers.map((p) => `<option value="${esc(p.id)}" ${selectedProvId === p.id ? 'selected' : ''}>${esc(p.name)} (${esc(p.model)})</option>`).join('');
    const proto = slot?.protocol || (spec.embedOnly ? 'openai-embed' : 'openai-chat');
    const protoOpts = spec.embedOnly
      ? '<option value="openai-embed" selected>OpenAI /v1/embeddings</option>'
      : ['openai-chat', 'gemini-native', 'anthropic'].map((x) => `<option value="${x}" ${x === proto ? 'selected' : ''}>${x}</option>`).join('');

    const badge = mode === 'keyword'
      ? '<span class="pill pill-ok">关键词模式 · 已就绪</span>'
      : mode === 'external'
        ? (slot?.hasKey || /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(slot?.baseURL || '')
          ? `<span class="pill pill-ok">外部 API · ${esc(slot?.maskedKey || '本地')}</span>`
          : '<span class="pill pill-warn">外部 API · 待填密钥</span>')
        : `<span class="pill pill-muted">${esc(MODE_LABELS[mode] || mode)}</span>`;

    let extras = '';
    if (spec.role === 'thinking') {
      const t = cfg.thinking || {};
      extras = `<div class="row wrap gap-12 mt-8">
        <label class="check-label"><input type="checkbox" data-cap-opt="applyToAutonomous" ${t.applyToAutonomous !== false ? 'checked' : ''} /> 自主唤醒</label>
        <label class="check-label"><input type="checkbox" data-cap-opt="applyToInterest" ${t.applyToInterest !== false ? 'checked' : ''} /> 兴趣提炼</label>
        <label class="check-label"><input type="checkbox" data-cap-opt="applyToProactiveSearch" ${t.applyToProactiveSearch ? 'checked' : ''} /> 多轮联网</label>
        <label class="check-label"><input type="checkbox" data-cap-opt="applyToQq" ${t.applyToQq ? 'checked' : ''} /> QQ回复</label>
      </div>`;
    } else if (spec.role === 'memory_llm') {
      extras = `<div class="row wrap gap-12 mt-8">
        <label class="check-label"><input type="checkbox" data-cap-opt="autoConsolidateWithLlm" ${cfg.memory?.llm?.autoConsolidateWithLlm ? 'checked' : ''} /> 睡眠期整合启用此 LLM</label>
      </div>`;
    } else if (spec.role === 'memory_embed') {
      extras = `<div class="row wrap gap-8 mt-8">
        ${EMBED_PRESETS.map((p) => `<button type="button" class="btn btn-ghost btn-sm" data-embed-preset="${p.id}">${p.label}</button>`).join('')}
      </div>`;
    }

    return `<div class="provider-card" data-cap-role="${spec.role}">
      <div class="row between wrap gap-8">
        <div><strong>${spec.title}</strong><div class="muted">${spec.desc}</div></div>
        ${badge}
      </div>
      <div class="form-grid mt-8">
        <label>接入方式<select data-cap-field="mode">${modeOpts}</select></label>
        ${mode === 'provider'
          ? `<label>绑定通道<select data-cap-field="providerId">${provOpts}</select></label>`
          : `<label>接口协议<select data-cap-field="protocol">${protoOpts}</select></label>`}
        <label>Base URL<input type="text" data-cap-field="baseURL" value="${esc(slot?.baseURL || '')}" placeholder="${spec.embedOnly ? 'https://api.siliconflow.cn/v1' : 'https://api.example.com/v1'}" /></label>
        <label>模型名<input type="text" data-cap-field="model" ${spec.embedOnly ? '' : 'list="xjLiveModelsDatalist"'} value="${esc(slot?.model || '')}" placeholder="${spec.embedOnly ? 'BAAI/bge-m3' : '选择或输入实时可用模型 ID'}" /></label>
        ${mode === 'external' || spec.embedOnly
          ? `<label class="${spec.embedOnly ? '' : 'span-2'}">独立 API Key（留空保持不变）<input type="password" data-cap-field="apiKey" placeholder="仅写入本模块 role:${spec.role} 密钥槽位" /></label>`
          : ''}
        ${spec.embedOnly
          ? `<label>向量维度（0=自动）<input type="number" min="0" step="1" data-cap-field="dimensions" value="${Number(slot?.dimensions || 0)}" placeholder="0" /></label>`
          : ''}
      </div>
      ${extras}
      <div class="row wrap gap-8 mt-8">
        <button class="btn btn-primary btn-sm" data-cap-act="save">保存</button>
        <button class="btn btn-ghost btn-sm" data-cap-act="test">测连通</button>
        <button class="btn btn-ghost btn-sm" data-cap-act="ping">实发验证</button>
        <button class="btn btn-ghost btn-sm" data-cap-act="toggle-import">📥 片段导入</button>
        <button class="btn btn-ghost btn-sm" data-cap-act="export">导出模板</button>
        <button class="btn btn-danger-ghost btn-sm" data-cap-act="reset">重置</button>
      </div>
      <div class="hidden mt-8" data-cap-import-box>
        <textarea rows="3" style="width:100%;" data-cap-snippet placeholder="粘贴仅属于「${spec.title}」的 JSON 或 .env (BASE_URL= / API_KEY= / MODEL= / PROTOCOL=)，不会覆盖其他模块"></textarea>
        <div class="row wrap gap-8 mt-8">
          <input type="file" accept=".json,.env,.txt" data-cap-file style="font-size:12px;" />
          <button class="btn btn-primary btn-sm" data-cap-act="do-import">确认导入此能力</button>
        </div>
      </div>
    </div>`;
  }

  let capState = { slots: {}, cfg: {}, providers: [], memoryStats: {} };

  function renderMemoryVectorBadge() {
    const pill = $('memVectorStatusPill');
    if (!pill) return;
    const emb = capState.slots?.memory_embed || {};
    const vms = capState.memoryStats?.vectorModels || [];
    if (!vms.length) {
      if (emb.mode === 'keyword' || emb.mode === 'bge-local') {
        pill.textContent = '关键词检索模式（已就绪 · 可选接云端 Embedding 开启语义召回）';
        pill.className = 'pill pill-ok';
      } else {
        pill.textContent = `向量服务：${emb.model || 'Embedding'}（库内暂无向量）`;
        pill.className = 'pill pill-muted';
      }
      return;
    }
    const desc = vms.map((v) => `${v.model}(${v.dimensions}维)×${v.count}`).join(' / ');
    if (emb.mode === 'keyword') {
      pill.textContent = `关键词检索模式（库内另有历史向量：${desc}）`;
      pill.className = 'pill pill-muted';
      return;
    }
    const normEmbModel = (m) => String(m || '').trim().toLowerCase().replace(/^.*[/\\]/, '').replace(/(?:-f16|-q8_0|-q4_k_m)?\.gguf$/i, '');
    const sameEmbModel = (dbModel, cfgModel) => {
      const a = String(dbModel || '').trim();
      const b = String(cfgModel || '').trim();
      if (!b || a === b) return true;
      if (emb.mode === 'bge-local' && /bge[-_]?m3/i.test(normEmbModel(a)) && /bge[-_]?m3/i.test(normEmbModel(b))) return true;
      return normEmbModel(a) === normEmbModel(b);
    };
    const dimCfg = Number(emb.dimensions || 0);
    const mismatch = vms.length > 1 || vms.some((v) => !sameEmbModel(v.model, emb.model)) || (dimCfg > 0 && vms.some((v) => v.dimensions !== dimCfg));
    pill.textContent = mismatch ? `⚠️ 向量维度/模型差异：${desc} ≠ ${emb.model || '--'}（建议清理重建）` : `向量索引：${desc}`;
    pill.className = `pill ${mismatch ? 'pill-warn' : 'pill-ok'}`;
  }

  function renderAllCards() {
    const grid = $('capabilitiesGrid');
    if (!grid) return;
    grid.innerHTML = ROLE_SPECS.map((sp) => renderCard(sp, capState.slots[sp.role] || {}, capState.providers, capState.cfg)).join('');
    renderMemoryVectorBadge();
  }

  async function refreshCapabilities() {
    try {
      const [ov, caps] = await Promise.all([(window.XJCommon?.fetchOverview ? window.XJCommon.fetchOverview() : api('/api/overview')), api('/api/capabilities/overview')]);
      capState = {
        slots: caps.slots || {},
        cfg: ov.config || {},
        providers: ov.config?.llm?.providers || [],
        memoryStats: ov.memory || {},
      };
      renderAllCards();
    } catch (err) {
      toast(`加载独立能力配置失败：${err.message}`, true);
    }
  }

  function buildPatchFromCard(role, card) {
    const val = (f) => card.querySelector(`[data-cap-field="${f}"]`)?.value?.trim() || '';
    const opt = (k) => Boolean(card.querySelector(`[data-cap-opt="${k}"]`)?.checked);
    const mode = val('mode');
    const providerId = val('providerId');
    const protocol = val('protocol');
    const baseURL = val('baseURL');
    const model = val('model');
    const apiKey = val('apiKey');

    const cfgPatch = {};
    if (role === 'vision') cfgPatch.vision = { mode, providerId, protocol, baseURL, model };
    else if (role === 'vision_fallback') cfgPatch.vision = { fallbackMode: mode, fallbackProviderId: providerId, fallbackProtocol: protocol, fallbackBaseURL: baseURL, fallbackModel: model };
    else if (role === 'thinking') {
      cfgPatch.thinking = {
        mode, providerId, protocol, baseURL, model,
        applyToAutonomous: opt('applyToAutonomous'),
        applyToInterest: opt('applyToInterest'),
        applyToProactiveSearch: opt('applyToProactiveSearch'),
        applyToQq: opt('applyToQq'),
      };
    } else if (role === 'evolution') cfgPatch.evolution = { mode, providerId, protocol, baseURL, model };
    else if (role === 'evolution_skill') cfgPatch.evolution = { skillProviderId: providerId, skillModel: model };
    else if (role === 'memory_llm') {
      cfgPatch.memory = { llm: { mode, providerId, protocol, baseURL, model, autoConsolidateWithLlm: opt('autoConsolidateWithLlm') } };
    } else if (role === 'memory_embed') {
      const dims = Number(card.querySelector('[data-cap-field="dimensions"]')?.value || 0);
      cfgPatch.memory = {
        bgeEnabled: mode === 'bge-local',
        embedding: { mode, enabled: mode !== 'keyword', protocol: 'openai-embed', baseURL, model, dimensions: dims },
      };
    }
    return { cfgPatch, apiKey };
  }

  document.addEventListener('change', async (e) => {
    const t = e.target;
    if (!(t instanceof HTMLElement)) return;
    if (t.matches('[data-cap-field="mode"]')) {
      const card = t.closest('[data-cap-role]');
      const role = card?.getAttribute('data-cap-role');
      if (!role) return;
      capState.slots[role] = { ...(capState.slots[role] || {}), mode: t.value };
      renderAllCards();
      return;
    }
    if (t.matches('[data-cap-file]') && t instanceof HTMLInputElement && t.files?.[0]) {
      const card = t.closest('[data-cap-role]');
      const area = card?.querySelector('[data-cap-snippet]');
      if (area) area.value = await t.files[0].text();
      return;
    }
    if (t.id === 'memImportFile' && t instanceof HTMLInputElement && t.files?.[0]) {
      const box = $('memImportText');
      if (box) box.value = await t.files[0].text();
    }
  });

  document.addEventListener('click', async (e) => {
    const t = e.target;
    if (!(t instanceof HTMLElement)) return;
    if (t.closest('[data-tab="models"]') || t.closest('[data-tab="memory"]') || t.id === 'btnRefreshOverview') {
      setTimeout(() => { void refreshCapabilities(); }, 100);
    }
    if (t.id === 'btnRefreshLiveModels') {
      t.setAttribute('disabled', 'true');
      try {
        const live = await window.XJCommon.fetchLiveModels({ force: true });
        renderAllCards();
        if (live?.agyOk === false && live?.agyError) {
          toast(`实时拉取异常（${live.agyError}），当前展示缓存/本地 ${live.models?.length || 0} 个模型`, true);
        } else {
          toast(`已拉取 ${live.models?.length || 0} 个可用模型并同步到全部选择框`);
        }
      } catch (err) { toast(`拉取模型失败：${err.message}`, true); }
      finally { t.removeAttribute('disabled'); }
      return;
    }

    const embedPresetBtn = t.closest('[data-embed-preset]');
    if (embedPresetBtn) {
      const preset = EMBED_PRESETS.find((x) => x.id === embedPresetBtn.getAttribute('data-embed-preset'));
      if (!preset) return;
      if (preset.mode === 'keyword') {
        try {
          await api('/api/config', { method: 'POST', body: { memory: { bgeEnabled: false, embedding: { mode: 'keyword', enabled: false } } } });
          toast('已切换为关键词检索模式（免向量服务）');
          await refreshCapabilities();
        } catch (err) { toast(err.message, true); }
        return;
      }
      capState.slots.memory_embed = { ...(capState.slots.memory_embed || {}), mode: preset.mode, protocol: 'openai-embed', baseURL: preset.baseURL, model: preset.model, dimensions: preset.dimensions };
      renderAllCards();
      const card = document.querySelector('[data-cap-role="memory_embed"]');
      card?.querySelector('[data-cap-field="apiKey"]')?.focus();
      toast(`已填入 ${preset.label} 预设，贴入 API Key 后点「保存」即可开启语义记忆`);
      return;
    }

    const capBtn = t.closest('[data-cap-act]');
    if (capBtn) {
      const card = capBtn.closest('[data-cap-role]');
      const role = card?.getAttribute('data-cap-role') || '';
      const act = capBtn.getAttribute('data-cap-act');
      try {
        if (act === 'toggle-import') {
          card?.querySelector('[data-cap-import-box]')?.classList.toggle('hidden');
        } else if (act === 'save') {
          const { cfgPatch, apiKey } = buildPatchFromCard(role, card);
          await api('/api/config', { method: 'POST', body: cfgPatch });
          if (apiKey) await api('/api/secrets', { method: 'POST', body: { key: `role:${role}`, value: apiKey } });
          toast(`已保存「${role}」配置`);
          await refreshCapabilities();
        } else if (act === 'do-import') {
          const rawText = card?.querySelector('[data-cap-snippet]')?.value?.trim() || '';
          if (!rawText) return toast('请先粘贴或选择配置文件', true);
          const res = await api('/api/capabilities/import', { method: 'POST', body: { role, rawText } });
          toast(`已独立导入「${role}」(${res.imported?.model || res.imported?.baseURL || 'OK'})`);
          await refreshCapabilities();
        } else if (act === 'test' || act === 'ping') {
          toast(`正在检测「${role}」${act === 'ping' ? '真实调用' : '连通性'}…`);
          const res = await api('/api/capabilities/test', { method: 'POST', body: { role, livePing: act === 'ping' } });
          const p = res.probe || {};
          if (p.ok) {
            const extra = p.keywordOnly ? '关键词检索就绪' : (p.dimensions ? `${p.dimensions}维` : (p.sampleReply || p.liveReply || `${p.modelCount ?? ''}模型`));
            toast(`✅ ${role} 正常 (${p.model || '--'} · ${extra})`);
          } else {
            toast(`❌ ${role} 失败：${p.errorMessage || p.error || p.reason || '未知错误'}`, true);
          }
        } else if (act === 'export') {
          const res = await api(`/api/capabilities/export?role=${encodeURIComponent(role)}`);
          const box = card?.querySelector('[data-cap-import-box]');
          const area = card?.querySelector('[data-cap-snippet]');
          box?.classList.remove('hidden');
          if (area) area.value = JSON.stringify(res.template, null, 2);
          toast(`已生成「${role}」脱敏模板（可直接复制迁移）`);
        } else if (act === 'reset') {
          await api('/api/capabilities/reset', { method: 'POST', body: { role } });
          toast(`已将「${role}」恢复为默认方式`);
          await refreshCapabilities();
        }
      } catch (err) { toast(err.message, true); }
      return;
    }

    if (t.id === 'btnMemImportPreview' || t.id === 'btnMemImportCommit') {
      const dryRun = t.id === 'btnMemImportPreview';
      const rawText = $('memImportText')?.value?.trim() || '';
      if (!rawText) return toast('请先粘贴或选择 JSON / Markdown 记忆内容', true);
      try {
        const res = await api('/api/memory/import', {
          method: 'POST',
          body: {
            rawText,
            visibility: $('memImportVis')?.value || 'private',
            scopeKey: $('memImportScope')?.value?.trim() || 'pet',
            dryRun,
          },
        });
        if (dryRun) {
          const prev = (res.preview || []).map((x, i) => `${i + 1}. [${x.visibility}:${x.scopeKey}] ${x.title}：${x.text.slice(0, 60)}`).join('\n');
          if ($('memImportOutput')) $('memImportOutput').textContent = `解析 ${res.parsedCount} 条 · 准备写入 ${res.readyCount} 条 · 去重跳过 ${res.skippedDuplicates} 条\n\n${prev}`;
          toast(`预览完成：待写入 ${res.readyCount} 条`);
        } else {
          if ($('memImportOutput')) $('memImportOutput').textContent = `✅ 成功导入 ${res.importedCount} 条记忆（跳过重复 ${res.skippedDuplicates} 条 · 自动补算向量 ${res.vectorsUpdated} 条）`;
          toast(`已增量导入 ${res.importedCount} 条记忆`);
          $('btnRefreshMemory')?.click();
          void refreshCapabilities();
        }
      } catch (err) { toast(err.message, true); }
      return;
    }

    if (t.id === 'btnMemRebuildVectors' || t.id === 'btnMemPurgeRebuildVectors') {
      const purgeMismatch = t.id === 'btnMemPurgeRebuildVectors';
      if (purgeMismatch && !confirm('将清理与当前 Embedding 模型/维度不匹配的旧向量并按新维度重建索引（记忆原文绝不丢失），确认继续？')) return;
      try {
        toast(purgeMismatch ? '正在清理旧维度向量并按当前配置重建…' : '正在按当前向量配置补算/重建索引…');
        const res = await api('/api/memory/rebuild-vectors', { method: 'POST', body: { limit: purgeMismatch ? 200 : 40, forceRebuild: true, purgeMismatch } });
        const r = res.result || {};
        toast(r.ok ? `向量更新完成：清理 ${r.deleted || 0} 条，检查 ${r.checked} 条，写入 ${r.updated} 条 (${r.model}${r.dimensions ? `/${r.dimensions}维` : ''})` : `向量更新跳过：${r.reason === 'keyword_mode' ? '当前为关键词模式，请先选云端预设' : (r.reason || '未在线')}`, !r.ok);
        void refreshCapabilities();
      } catch (err) { toast(err.message, true); }
    }
  });

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('xj:live-models', () => {
      const grid = $('capabilitiesGrid');
      if (!grid || (document.activeElement && grid.contains(document.activeElement))) return;
      if (capState.providers?.length) renderAllCards();
    });
  }

  setTimeout(() => { void refreshCapabilities(); }, 300);
})();
