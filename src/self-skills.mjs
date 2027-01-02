/**
 * 第二层 · 沙盒自建技能箱（Self-Skills Store，零外部依赖）。
 *
 * 定位：
 *   - 允许小鲸在 `data/self-skills/` 下自主沉淀专用提示词技能/检索工作流/查表规范；
 *   - 所有新技能必须经过 `scanCodeSafety` 静态安全扫描，默认状态为 `pending`（待老爹一键批准启用）；
 *   - 已启用（`enabled`）的技能在聊天命中关键词时自动按预算（≤900字）注入上下文。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';
import { scanCodeSafety } from './evolution-guard.mjs';
import { checkDeskScript } from './desk-script.mjs';

function cleanKeywords(list) {
  const arr = Array.isArray(list) ? list : String(list || '').split(/[,，、;\s]+/);
  return [...new Set(arr.map((s) => String(s || '').trim()).filter((s) => s.length >= 2).slice(0, 12))];
}

export function createSelfSkillsStore({ dataDir, configStore, traceHub = null, xiaojingDesk = null, onStatus, onChange }) {
  const skillsDir = path.join(dataDir, 'self-skills');
  const indexFile = path.join(skillsDir, 'skills.json');

  function readAll() {
    try {
      if (!fs.existsSync(indexFile)) return [];
      const raw = JSON.parse(fs.readFileSync(indexFile, 'utf8').replace(/^\uFEFF/, ''));
      return Array.isArray(raw) ? raw.map(s => ({
        useCount: 0, lastUsedAt: null, lastVerifiedAt: null, hitCount: 0, lastHitAt: null, ...s,
      })) : [];
    } catch {
      return [];
    }
  }

  function saveAll(list, { notify = true } = {}) {
    fs.mkdirSync(skillsDir, { recursive: true });
    atomicWriteFile(indexFile, JSON.stringify(list, null, 2), { mode: 0o644 });
    if (notify) onChange?.();
  }

  function listSkills() {
    return readAll().sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }

  function searchSkills(query, { includeExecutable = true, status = 'enabled', limit = 6 } = {}) {
    const q = String(query || '').trim().toLowerCase();
    const words = [...new Set(q.split(/[\s,，、。！？]+/).filter(Boolean))].slice(0, 24);
    return listSkills().filter(s => (includeExecutable || s.kind !== 'executable')
      && (!status || status === 'all' || s.status === status)).map(s => {
      function scoreField(value, weight) {
        const field = String(value || '').toLowerCase().trim();
        if (!field || !q) return 0;
        if (field === q) return weight * 3;
        if (q.includes(field)) return weight * 2;
        return words.some(w => field.includes(w)) ? weight : 0;
      }
      const score = scoreField(s.name, 10) + scoreField(s.description, 4)
        + Math.max(0, ...(s.triggerKeywords || []).map(k => scoreField(k, 7)))
        + scoreField(s.instructions, 2) + scoreField(s.searchTemplate, 1);
      const { id, name, kind, status, description, triggerKeywords, useCount, lastUsedAt, lastVerifiedAt, hitCount, lastHitAt } = s;
      return { id, name, kind, status, description, triggerKeywords, useCount, lastUsedAt, lastVerifiedAt, hitCount, lastHitAt, score };
    }).filter(s => !q || s.score).sort((a, b) => b.score - a.score || b.useCount - a.useCount)
      .slice(0, Math.max(0, Math.min(100, Number(limit) || 0)));
  }

  function inspectSkill(idOrName) {
    const all = readAll();
    const skill = all.find(s => s.id === idOrName) ?? all.find(s => s.name === idOrName);
    if (!skill) throw Error('未找到技能');
    const { scriptCode = '', ...meta } = skill;
    return { ...meta, inputDescription: skill.inputDescription || (scriptCode ? 'input 为 JSON 对象，默认 {}' : ''),
      codeSummary: scriptCode.slice(0, 500) + (scriptCode.length > 500 ? '…' : '') };
  }

  function proposeSkill({
    name, review, reason,
    description = '',
    triggerKeywords = [],
    instructions = '',
    searchTemplate = '',
    author = 'xiaojing',
    autoEnable = false,
    kind = 'prompt',
    scriptLang = 'node',
    scriptCode = '', inputDescription = '',
  }) {
    const cleanName = String(name || '').trim().slice(0, 48);
    const cleanDesc = String(description || '').trim().slice(0, 200);
    const cleanInst = String(instructions || '').trim().slice(0, 1200);
    const cleanTpl = String(searchTemplate || '').trim().slice(0, 160);
    const keywords = cleanKeywords(triggerKeywords);

    if (!['prompt', 'executable'].includes(kind)) throw Error('未知技能类型');
    if (kind === 'executable') checkDeskScript(scriptLang, scriptCode);
    if (!cleanName || (kind === 'prompt' && cleanInst.length < 15)) {
      throw new Error('技能名称不能为空且技能说明至少需要 15 字');
    }

    inputDescription = String(inputDescription || '').trim().slice(0, 400);
    const safety = scanCodeSafety(`${cleanName}\n${cleanDesc}\n${cleanInst}\n${cleanTpl}\n${inputDescription}`, { isSkill: true });
    if (!safety.ok) {
      throw new Error(`技能安全扫描未通过：${safety.issues.join('；')}`);
    }

    const all = readAll();
    const now = new Date().toISOString();
    const existing = all.find((s) => s.name === cleanName);
    if (existing && (review || existing.review)) throw Error('禁止覆盖实验审批技能或同名技能');
    const requiresApproval = kind === 'executable' && configStore?.load().autonomous?.scriptAutoApproved === false;
    const nextStatus = (!requiresApproval && autoEnable === true && existing?.status !== 'rejected' && existing?.status !== 'disabled')
      ? 'enabled'
      : 'pending';
    const skill = {
      id: existing?.id || `sk-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      name: cleanName,
      ...(review && { review, reason }),
      kind,
      ...(kind === 'executable' ? { scriptLang, scriptCode, inputDescription } : {}),
      useCount: existing?.useCount || 0,
      lastUsedAt: existing?.lastUsedAt || null,
      hitCount: existing?.hitCount || 0,
      lastHitAt: existing?.lastHitAt || null,
      lastVerifiedAt: existing?.scriptCode === scriptCode && existing?.scriptLang === scriptLang ? existing.lastVerifiedAt : null,
      description: cleanDesc,
      triggerKeywords: keywords,
      instructions: cleanInst,
      searchTemplate: cleanTpl,
      author,
      status: nextStatus,
      safetyReport: { ok: true, checkedAt: now },
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };

    const next = existing ? all.map((s) => (s.id === skill.id ? skill : s)) : [skill, ...all];
    saveAll(next);
    traceHub?.record({
      channel: 'system',
      stage: 'info',
      summary: nextStatus === 'enabled'
        ? `小鲸自主设计自建技能「${cleanName}」（已通过安全扫描并自动启用）`
        : `小鲸提交自建技能提案「${cleanName}」（待老爹批准启用）`,
      meta: { skillId: skill.id, status: nextStatus, keywords },
    });
    return skill;
  }

  function setSkillStatus(id, status) {
    const allowed = new Set(['pending', 'enabled', 'disabled', 'rejected']);
    if (!allowed.has(status)) throw new Error(`无效技能状态：${status}`);
    const all = readAll();
    const idx = all.findIndex((s) => s.id === id);
    if (idx < 0) throw new Error(`未找到技能：${id}`);
    if (status === 'enabled') {
      const s = all[idx];
      if (s.kind === 'executable') checkDeskScript(s.scriptLang, s.scriptCode);
      const safety = scanCodeSafety(`${s.name}\n${s.description}\n${s.instructions}\n${s.searchTemplate}\n${s.inputDescription || ''}`, { isSkill: true });
      if (!safety.ok) throw new Error(`启用前安全复检失败：${safety.issues.join('；')}`);
    }
    all[idx] = { ...all[idx], status, manuallyApproved: status === 'enabled', updatedAt: new Date().toISOString() };
    saveAll(all);
    if (all[idx].review) onStatus?.(id, status === 'enabled' ? 'applied' : status);
    traceHub?.record({
      channel: 'system',
      stage: 'info',
      summary: `自建技能「${all[idx].name}」状态已更新为 ${status}`,
    });
    return all[idx];
  }

  async function executeSkill(idOrName, { input = {}, desk = xiaojingDesk } = {}, testing = false) {
    const all = readAll();
    const skill = all.find(s => s.id === idOrName) ?? all.find(s => s.name === idOrName);
    if (!skill) throw Error('未找到技能');
    if (skill.status !== 'enabled') throw Error('技能未启用');
    if (skill.kind !== 'executable') throw Error('提示词技能不可执行');
    if (!skill.manuallyApproved && configStore?.load().autonomous?.scriptAutoApproved === false) {
      throw Error('当前档位需要手动批准可执行技能');
    }
    if (!desk?.runScript) throw Error('缺少小鲸书桌');
    checkDeskScript(skill.scriptLang, skill.scriptCode);
    const result = await desk.runScript({ lang: skill.scriptLang, code: skill.scriptCode, input });
    if (result?.ok === true) {
      const latest = readAll();
      const current = latest.find(s => s.id === skill.id);
      if (current && current.scriptCode === skill.scriptCode && current.scriptLang === skill.scriptLang) {
        current.lastVerifiedAt = new Date().toISOString();
        if (!testing) {
          current.useCount++;
          current.lastUsedAt = current.lastVerifiedAt;
        }
        saveAll(latest);
      }
    }
    return result;
  }

  function deleteSkill(id) {
    const all = readAll();
    const target = all.find((s) => s.id === id);
    if (!target) throw new Error(`未找到技能：${id}`);
    saveAll(all.filter((s) => s.id !== id));
    onStatus?.(id, 'deleted');
    traceHub?.record({ channel: 'system', stage: 'info', summary: `已删除自建技能「${target.name}」` });
    return { ok: true, deletedId: id };
  }

  function buildSkillContextForText(userText, { maxChars = 900, includeExecutable = true } = {}) {
    const raw = String(userText || '').toLowerCase();
    const budget = Math.max(0, Math.trunc(Number(maxChars) || 0));
    if (!raw || !budget) return { text: '', matched: [] };
    const skills = readAll();
    const needsApproval = includeExecutable && skills.some(s => s.kind === 'executable' && s.status === 'enabled')
      && configStore?.load()?.autonomous?.scriptAutoApproved === false;
    const matched = skills.filter(s => s.status === 'enabled' &&
      (s.kind !== 'executable' || (includeExecutable && (s.manuallyApproved || !needsApproval))) &&
      (s.triggerKeywords?.some(kw => raw.includes(kw.toLowerCase())) ||
       (s.kind === 'executable' && raw.includes(s.name.toLowerCase()))))
      .sort((a, b) => Number(b.kind === 'executable') - Number(a.kind === 'executable')).slice(0, 2);
    if (!matched.length) return { text: '', matched: [] };
    let text = '【本轮命中的小鲸自建技能】';
    const injected = [];
    const now = new Date().toISOString();
    let hasPromptHit = false;
    for (const skill of matched) {
      if (skill.kind === 'executable') {
        if (text.length + 1 >= budget) break;
        const line = skill.lastVerifiedAt
          ? '• 你有一个已验证的可执行技能 `' + skill.name + '`，可直接用 `skill_run` 调用它。'
          : '• 已启用可执行技能「' + skill.name + '」，先用 skill_inspect 查看输入，再用 skill_test 验证。';
        text += '\n' + line;
      } else {
        const prefix = `\n• 技能「${skill.name}」：`;
        if (!skill.instructions || text.length + prefix.length >= budget) continue;
        const template = skill.searchTemplate ? `\n参考检索词模板：${skill.searchTemplate}` : '';
        text += prefix + skill.instructions + template;
        skill.hitCount += 1;
        skill.lastHitAt = now;
        hasPromptHit = true;
      }
      injected.push({ id: skill.id, name: skill.name, kind: skill.kind });
    }
    if (hasPromptHit) {
      try { saveAll(skills, { notify: false }); }
      catch (error) {
        traceHub?.record({ channel: 'system', stage: 'info', level: 'warn', summary: '技能命中计数写入失败', meta: { error: error.code } });
      }
    }
    return { text: injected.length ? text.slice(0, budget) : '', matched: injected };
  }

  return {
    listSkills,
    searchSkills, inspectSkill,
    runSkill: (id, options) => executeSkill(id, options),
    testSkill: (id, options) => executeSkill(id, options, true),
    proposeSkill,
    setSkillStatus,
    deleteSkill,
    buildSkillContextForText,
  };
}
