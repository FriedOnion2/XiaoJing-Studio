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

export function createSelfSkillsStore({ dataDir, configStore, traceHub = null, xiaojingDesk = null }) {
  const skillsDir = path.join(dataDir, 'self-skills');
  const indexFile = path.join(skillsDir, 'skills.json');

  function readAll() {
    try {
      if (!fs.existsSync(indexFile)) return [];
      const raw = JSON.parse(fs.readFileSync(indexFile, 'utf8').replace(/^\uFEFF/, ''));
      return Array.isArray(raw) ? raw : [];
    } catch {
      return [];
    }
  }

  function saveAll(list) {
    fs.mkdirSync(skillsDir, { recursive: true });
    atomicWriteFile(indexFile, JSON.stringify(list, null, 2), { mode: 0o644 });
  }

  function listSkills() {
    return readAll().sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }

  function proposeSkill({
    name,
    description = '',
    triggerKeywords = [],
    instructions = '',
    searchTemplate = '',
    author = 'xiaojing',
    autoEnable = false,
    kind = 'prompt',
    scriptLang = 'node',
    scriptCode = '',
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

    const safety = scanCodeSafety(`${cleanName}\n${cleanDesc}\n${cleanInst}\n${cleanTpl}`, { isSkill: true });
    if (!safety.ok) {
      throw new Error(`技能安全扫描未通过：${safety.issues.join('；')}`);
    }

    const all = readAll();
    const now = new Date().toISOString();
    const existing = all.find((s) => s.name === cleanName);
    const requiresApproval = kind === 'executable' && configStore?.load().autonomous?.scriptAutoApproved === false;
    const nextStatus = (!requiresApproval && autoEnable === true && existing?.status !== 'rejected' && existing?.status !== 'disabled')
      ? 'enabled'
      : 'pending';
    const skill = {
      id: existing?.id || `sk-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      name: cleanName,
      kind,
      ...(kind === 'executable' ? { scriptLang, scriptCode } : {}),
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
      const safety = scanCodeSafety(`${s.name}\n${s.description}\n${s.instructions}\n${s.searchTemplate}`, { isSkill: true });
      if (!safety.ok) throw new Error(`启用前安全复检失败：${safety.issues.join('；')}`);
    }
    all[idx] = { ...all[idx], status, manuallyApproved: status === 'enabled', updatedAt: new Date().toISOString() };
    saveAll(all);
    traceHub?.record({
      channel: 'system',
      stage: 'info',
      summary: `自建技能「${all[idx].name}」状态已更新为 ${status}`,
    });
    return all[idx];
  }

  async function runSkill(idOrName, { input = {}, desk = xiaojingDesk } = {}) {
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
    return desk.runScript({ lang: skill.scriptLang, code: skill.scriptCode, input });
  }

  function deleteSkill(id) {
    const all = readAll();
    const target = all.find((s) => s.id === id);
    if (!target) throw new Error(`未找到技能：${id}`);
    saveAll(all.filter((s) => s.id !== id));
    traceHub?.record({ channel: 'system', stage: 'info', summary: `已删除自建技能「${target.name}」` });
    return { ok: true, deletedId: id };
  }

  function buildSkillContextForText(userText, { maxChars = 900 } = {}) {
    const raw = String(userText || '').toLowerCase();
    if (!raw) return { text: '', matched: [] };
    const enabled = readAll().filter((s) => s.status === 'enabled' && s.kind !== 'executable');
    if (!enabled.length) return { text: '', matched: [] };

    const matched = enabled.filter((s) => {
      if (!s.triggerKeywords?.length) return false;
      return s.triggerKeywords.some((kw) => raw.includes(kw.toLowerCase()));
    }).slice(0, 2);

    if (!matched.length) return { text: '', matched: [] };
    const parts = matched.map((s) => {
      const tpl = s.searchTemplate ? `\n参考检索词模板：${s.searchTemplate}` : '';
      return `• 技能「${s.name}」：${s.instructions}${tpl}`;
    });
    const text = `【本轮命中的小鲸自建技能】\n${parts.join('\n')}`.slice(0, maxChars);
    return { text, matched: matched.map((s) => ({ id: s.id, name: s.name })) };
  }

  return {
    listSkills,
    runSkill,
    proposeSkill,
    setSkillStatus,
    deleteSkill,
    buildSkillContextForText,
  };
}
