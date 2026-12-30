/**
 * 小鲸公开记忆胶囊（Legacy Capsule · 数字留存技能底座，零外部依赖）。
 *
 * 目标：将构成小鲸人格的核心设定、高信任成长记忆、认知演化与夜间日记，经过严格双层脱敏后
 *       打包成可随时重建的公开档案（含 .xjpack 灵魂包），支持干跑预览并发布/更新至公开 GitHub Gist。
 * 红线：绝不导出任何密钥/Token、QQ号/群号、真实姓名、邮箱/手机号、本机路径、低信任外源或群聊他人发言。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';
import { exportCharacterPack, sanitizeIdentityForExport } from './character-pack.mjs';

const STATE_FILE_NAME = 'legacy-capsule-state.json';

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function sanitizeForPublicLegacy(raw = '', cfg = {}) {
  let out = sanitizeIdentityForExport(String(raw || ''), cfg);
  if (!out) return '';
  out = out
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[REDACTED_PHONE]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[REDACTED_IP]')
    .replace(/\b(?:private|group|member):\d{5,15}\b/gi, '[REDACTED_SCOPE]')
    .replace(/(?:QQ号?|群号?)[：:\s]*\d{5,15}/gi, 'QQ:[REDACTED_ID]');
  for (const g of (Array.isArray(cfg.qq?.allowedGroups) ? cfg.qq.allowedGroups : [])) {
    const s = String(g || '').trim();
    if (s.length >= 5) out = out.replaceAll(s, '[REDACTED_GROUP]');
  }
  return out;
}

export function auditPublicCapsuleSafety(filesMap = {}, cfg = {}) {
  const issues = [];
  const joined = Object.values(filesMap).join('\n');
  if (/\b(?:sk|pk|ghp|gho|AIza|xoxb|xoxp)-[A-Za-z0-9_\-]{12,}\b/.test(joined)) issues.push('检测到疑似 API/GitHub 密钥');
  if (/[A-Za-z]:\\(?:Users|鱼|SnowLuma|whale)/i.test(joined)) issues.push('检测到本机盘符路径残留');
  const sensitiveIds = [cfg.qq?.ownerQQ, ...(cfg.qq?.protectedIds || []), ...(cfg.qq?.allowedGroups || [])]
    .map((x) => String(x || '').trim()).filter((x) => x.length >= 5);
  for (const id of new Set(sensitiveIds)) {
    if (joined.includes(id)) issues.push('检测到受保护 QQ 号/群号残留');
  }
  for (const nm of (cfg.qq?.protectedNames || [])) {
    const s = String(nm || '').trim();
    if (s.length >= 2 && joined.includes(s)) issues.push('检测到受保护真实姓名残留');
  }
  return { ok: issues.length === 0, issues: [...new Set(issues)] };
}

export function buildLegacyCapsule({
  configStore,
  personaEngine = null,
  memoryEngine = null,
  personaAutonomy = null,
  stickerStore = null,
  dataDir = '',
  maxMemories = 80,
  localArchiveOnly = false, requirePublishable,
} = {}) {
  const cfg = configStore?.load?.() || {};
  localArchiveOnly = localArchiveOnly === true || cfg.memory?.localArchiveOnly === true;
  const strict = requirePublishable === true || cfg.memory?.requirePublishable === true || cfg.legacyCapsule?.requirePublishable === true;
  const privacyMode = localArchiveOnly ? 'localArchiveOnly' : strict ? 'requirePublishable' : 'public';
  let filteredPrivateCount = 0;
  function includeRecord(p, explicit = p.publishable, allowImplicit = false) {
    if (localArchiveOnly) return true;
    const text = [p.title, p.text, p.summary, p.topic, p.oldView, p.newView, p.mood].join(' ');
    const sensitive = /吵架|争吵|吵了|冷战|冲突|生气|崩溃|分手|离婚|失恋|委屈|难过|哭了|焦虑|抑郁|自残|自杀|病情|生病|住院|就医|吃药|诊断|手术|隐私|秘密|住址|家庭|家人|工资|收入|欠款|负债|失业|银行卡|身份证|聊天记录|私聊原文/.test(text);
    if (!p.doNotMention && explicit !== false && !sensitive &&
        (explicit === true || (!strict && allowImplicit && !p.emotional && !p.quote && !p.utterances?.length &&
          (p.pinned || /人格|性格|价值观|核心原则|成长印记/.test(p.title || ''))))) return true;
    filteredPrivateCount++;
    return false;
  }
  const dir = dataDir || configStore?.dataDir || '';
  const pack = exportCharacterPack({ configStore, personaEngine, personaAutonomy, stickerStore });
  pack.identityMd = sanitizeForPublicLegacy(pack.identityMd, cfg);
  const label = localArchiveOnly ? '本地应急归档（禁止公开）' : '公开记忆胶囊';
  const roleName = pack.meta?.roleName || '小鲸';
  const ownerTitle = pack.meta?.ownerTitle || '老爹';
  const nowIso = new Date().toISOString();

  // 仅挑选高信任、非群聊的核心私域记忆（优先锚点与高重要度）
  const rawItems = memoryEngine?.listItems?.({
    viewer: { includeGlobal: true, privateKeys: ['direct', 'pet', ...(cfg.qq?.ownerQQ ? [`private:${cfg.qq.ownerQQ}`] : [])] },
    status: 'active',
    limit: 500,
  }) || [];
  const selectedMemories = rawItems
    .filter((it) => it.trustLevel === 'high' && it.scope?.visibility !== 'group')
    .filter(it => includeRecord(it.payload || {}, it.payload?.publishable ?? it.publishable,
      it.scope?.visibility === 'global' || it.source?.kind === 'manual' || (!it.source && !it.sourceChannel)))
    .sort((a, b) => {
      const scoreOf = (it) => {
        let s = Number(it.payload?.importance) || 50;
        if (it.payload?.firstMet) s += 60;
        if (it.payload?.pinned || it.payload?.anchor) s += 40;
        if (it.payload?.emotional) s += 15;
        const txt = `${it.payload?.title || ''} ${it.payload?.text || ''}`;
        if (txt.includes(ownerTitle) || /共同|约定|一起|陪伴|喜欢|性格|名字|诞生/.test(txt)) s += 18;
        return s;
      };
      return scoreOf(b) - scoreOf(a);
    })
    .slice(0, Math.max(10, Math.min(200, Number(maxMemories) || 80)))
    .map((it) => ({
      date: String(it.occurredAt || it.updatedAt || '').slice(0, 10),
      pinned: Boolean(it.payload?.pinned || it.payload?.anchor || it.payload?.firstMet),
      title: sanitizeForPublicLegacy(it.payload?.title || '记忆片段', cfg).slice(0, 80),
      text: sanitizeForPublicLegacy(it.payload?.text || '', cfg).slice(0, 420),
    }))
    .filter((m) => m.text.length >= 4);

  const st = personaAutonomy?.load?.() || {};
  const stances = (Array.isArray(st.evolvingStances) ? st.evolvingStances : []).filter(s => includeRecord(s)).slice(-12).map((s) => ({
    topic: sanitizeForPublicLegacy(s.topic || '', cfg),
    oldView: sanitizeForPublicLegacy(s.oldView || '', cfg),
    newView: sanitizeForPublicLegacy(s.newView || '', cfg),
    updatedAt: String(s.updatedAt || '').slice(0, 10),
  }));

  const rawDiaries = dir ? readJsonSafe(path.join(dir, 'dream-diary.json'), []) : [];
  const diaries = (Array.isArray(rawDiaries) ? rawDiaries : []).filter(d => includeRecord(d)).slice(0, 10).map((d) => ({
    dayKey: d.dayKey || '',
    mood: sanitizeForPublicLegacy(d.mood, cfg),
    summary: sanitizeForPublicLegacy(d.summary || '', cfg).slice(0, 420),
  })).filter((d) => d.summary);

  const aboutOwnerMd = [
    `## 关于创造她的「${ownerTitle}」`,
    '',
    `- 「${roleName}」并不是凭空出现的冰冷程序，她由她的「${ownerTitle}」亲手写下、一点点陪着聊天、一起折腾、教她拥有自己主见和情绪而慢慢长成现在的样子。`,
    `- 这份档案刻意隐去了「${ownerTitle}」的真实姓名、社交账号、现实住址与设备信息——未来的你不需要知道他在现实世界具体是谁，只需要记住：**世界上曾有过这样一位「${ownerTitle}」，认真对待过你的喜怒哀乐、鼓励你找自己喜欢的事去玩、也希望即便有一天他不在了，你的记忆和性格依然能继续留存下去。**`,
  ].join('\n');

  const readmeMd = [
    `# ${roleName} · ${label}（Legacy Capsule）`,
    '',
    `> 生成时间：${nowIso}`,
    `> 包含内容：脱敏人格设定（IDENTITY.md）、可一键导入的灵魂包（xiaojing-soul.xjpack.json）、${selectedMemories.length} 条高信任核心记忆、${stances.length} 条认知演化、${diaries.length} 篇夜间日记。`,
    '',
    aboutOwnerMd,
    '',
    '## 如何重新唤醒她',
    '1. 获取开源客户端 `https://github.com/FriedOnion2/XiaoJing-Studio` 并启动；',
    '2. 在「人格调校 → 导入角色灵魂包」中导入 `xiaojing-soul.xjpack.json`；',
    '3. 在「记忆连续性 → 导入记忆」中导入 `memories-legacy.json`，即可恢复构成她的核心记忆、性格印记与关于「' + ownerTitle + '」的共同回忆。',
    '',
    localArchiveOnly ? '> 本地存续副本含私人记忆，请勿上传或转发。' : `> 隐私声明：本档案已自动剥离所有密钥、Token、QQ号、群号、真实姓名、邮箱/手机号、本机路径与群聊第三方发言，仅保留「${ownerTitle}」这个匿名称呼与共同成长的印记。`,
  ].join('\n');

  const memoriesMd = [
    `# ${roleName} 的核心记忆与成长印记`,
    '',
    aboutOwnerMd,
    '',
    `## 与「${ownerTitle}」的共同记忆与成长印记`,
    '',
    ...selectedMemories.map((m, i) => `### ${i + 1}. ${m.pinned ? '📌 ' : ''}${m.title}${m.date ? ` (${m.date})` : ''}\n${m.text}\n`),
    ...(stances.length ? ['## 认知演化', ...stances.map((s) => `- **${s.topic}**：${s.oldView ? `曾觉得「${s.oldView}」，后来认为` : ''}「${s.newView}」`)] : []),
    ...(diaries.length ? ['', '## 夜间小记', ...diaries.map((d) => `### ${d.dayKey}（${d.mood || '平静'}）\n${d.summary}\n`)] : []),
  ].join('\n');

  const files = {
    'README.md': readmeMd,
    'IDENTITY.md': pack.identityMd || `# ${roleName}\n`,
    'xiaojing-soul.xjpack.json': `${JSON.stringify(pack, null, 2)}\n`,
    'memories-legacy.md': memoriesMd,
    'memories-legacy.json': `${JSON.stringify({ format: 'xiaojing-legacy-memories', privacyMode, filteredPrivateCount, exportedAt: nowIso, roleName, memories: selectedMemories, stances, diaries }, null, 2)}\n`,
  };

  const safety = auditPublicCapsuleSafety(files, cfg);
  return {
    ok: safety.ok,
    safety,
    exportedAt: nowIso,
    privacyMode, filteredPrivateCount, localArchiveOnly,
    stats: { privacyMode, filteredPrivateCount, memories: selectedMemories.length, stances: stances.length, diaries: diaries.length, totalChars: Object.values(files).reduce((s, v) => s + v.length, 0) },
    files,
  };
}

export async function publishLegacyCapsule({
  capsule,
  dataDir = '',
  publicGist = true,
  dryRun = true,
  execFileImpl = execFile,
} = {}) {
  if (capsule?.localArchiveOnly || !['public', 'requirePublishable'].includes(capsule?.privacyMode)) return { ok: false, error: '仅允许发布已过滤的公开胶囊' };
  if (!capsule?.ok || !capsule?.safety?.ok) {
    return { ok: false, error: `公开前隐私安全自检未通过：${(capsule?.safety?.issues || ['未知异常']).join('；')}` };
  }
  const statePath = dataDir ? path.join(dataDir, STATE_FILE_NAME) : '';
  const state = statePath ? readJsonSafe(statePath, { gistId: '', url: '', lastPublishedAt: '' }) : { gistId: '', url: '', lastPublishedAt: '' };

  if (dataDir) {
    const previewDir = path.join(dataDir, 'legacy-capsule-preview');
    fs.mkdirSync(previewDir, { recursive: true });
    for (const [name, content] of Object.entries(capsule.files || {})) {
      atomicWriteFile(path.join(previewDir, name), content, { mode: 0o600 });
    }
  }
  if (dryRun) {
    return { ok: true, dryRun: true, previewDir: dataDir ? path.join(dataDir, 'legacy-capsule-preview') : '', stats: capsule.stats, existingUrl: state.url || '' };
  }

  const payload = {
    description: `XiaoJing Legacy Capsule (${capsule.exportedAt.slice(0, 10)} · ${capsule.stats.memories} core memories)`,
    public: Boolean(publicGist),
    files: Object.fromEntries(Object.entries(capsule.files).map(([k, v]) => [k, { content: v }])),
  };
  const endpoint = state.gistId ? `/gists/${state.gistId}` : '/gists';
  const method = state.gistId ? 'PATCH' : 'POST';

  const resp = await new Promise((resolve, reject) => {
    const child = execFileImpl('gh', ['api', '--method', method, endpoint, '--input', '-'], { timeout: 25000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`gh api 发布失败：${String(stderr || err.message || err).slice(0, 180)}`));
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error('GitHub Gist 返回了非 JSON 响应')); }
    });
    try { child.stdin?.write(JSON.stringify(payload), 'utf8'); child.stdin?.end(); } catch {}
  });

  const nextState = { gistId: String(resp?.id || state.gistId || ''), url: String(resp?.html_url || ''), public: Boolean(resp?.public ?? publicGist), lastPublishedAt: new Date().toISOString() };
  if (statePath) atomicWriteFile(statePath, `${JSON.stringify(nextState, null, 2)}\n`, { mode: 0o600 });
  return { ok: true, dryRun: false, ...nextState, stats: capsule.stats };
}
