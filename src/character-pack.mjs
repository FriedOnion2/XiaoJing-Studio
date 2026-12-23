/**
 * 角色灵魂包 (.xjpack) 一键导出与导入（借鉴 Anime-Agent Character Pack）：
 *   - 仅导出安全可分享的人格设定（IDENTITY.md、角色称呼、TTS 非密钥偏好、表情包元数据、情绪基线）
 *   - 严禁导出任何 API Key、token、QQ 号、本地敏感路径或私人记忆库
 */
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';

export const XJPACK_SCHEMA_VERSION = 1;

function escapeRe(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 导出 IDENTITY.md 前强制脱敏：清除密钥、受保护 QQ/ID、受保护真名与本机盘符/家目录路径 */
export function sanitizeIdentityForExport(rawMd = '', cfg = {}) {
  let out = String(rawMd || '').slice(0, 80000);
  if (!out) return '';
  out = out
    .replace(/\b(?:sk|pk|ghp|gho|AIza|xoxb|xoxp)-[A-Za-z0-9_\-]{12,}\b/g, '[REDACTED_KEY]')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]{16,}/gi, '$1[REDACTED_KEY]')
    .replace(/[A-Za-z]:\\(?:[^\s"'`<>|)\]}，。；！？、]+)/g, '<LOCAL_PATH>')
    .replace(/(?:\/Users\/|\/home\/)[^\s"'`<>|)\]}，。；！？、]+/g, '<LOCAL_PATH>');
  const ids = [cfg.qq?.ownerQQ, ...(Array.isArray(cfg.qq?.protectedIds) ? cfg.qq.protectedIds : [])]
    .map((x) => String(x || '').trim()).filter((x) => x.length >= 5);
  for (const id of new Set(ids)) {
    out = out.replace(new RegExp(escapeRe(id), 'g'), '[REDACTED_ID]');
  }
  const names = (Array.isArray(cfg.qq?.protectedNames) ? cfg.qq.protectedNames : [])
    .map((x) => String(x || '').trim()).filter((x) => x.length >= 2);
  for (const nm of new Set(names)) {
    out = out.replace(new RegExp(escapeRe(nm), 'g'), '[REDACTED_NAME]');
  }
  return out;
}

export function exportCharacterPack({ configStore, personaEngine = null, personaAutonomy = null, stickerStore = null } = {}) {
  const cfg = configStore?.load?.() || {};
  const idFile = cfg.paths?.identityFile || '';
  let identityMd = '';
  try {
    if (idFile && fs.existsSync(idFile)) {
      identityMd = sanitizeIdentityForExport(fs.readFileSync(idFile, 'utf8'), cfg);
    }
  } catch {}
  const persona = cfg.persona || {};
  const tts = cfg.tts || {};
  const autonomyState = personaAutonomy?.load?.() || null;
  const stickers = typeof stickerStore?.list === 'function'
    ? stickerStore.list().slice(0, 40).map((s) => ({ name: s.name || s.file, tags: Array.isArray(s.tags) ? s.tags.slice(0, 8) : [] }))
    : [];

  return {
    format: 'xiaojing-character-pack',
    schemaVersion: XJPACK_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    meta: {
      roleName: String(persona.roleName || '小鲸').slice(0, 32),
      ownerTitle: String(persona.ownerTitle || '老爹').slice(0, 32),
      revision: personaEngine?.inspect?.()?.revision || '',
    },
    identityMd,
    personaConfig: {
      roleName: String(persona.roleName || '小鲸').slice(0, 32),
      ownerTitle: String(persona.ownerTitle || '老爹').slice(0, 32),
      pinnedHeadings: Array.isArray(persona.pinnedHeadings) ? persona.pinnedHeadings.slice(0, 30) : [],
      excludedHeadings: Array.isArray(persona.excludedHeadings) ? persona.excludedHeadings.slice(0, 20) : [],
      includeHumanStyleProtocol: persona.includeHumanStyleProtocol !== false,
    },
    ttsPreference: {
      mode: String(tts.mode || 'browser').slice(0, 24),
      voice: String(tts.voice || 'zh-CN-XiaoyiNeural').slice(0, 64),
      character: String(tts.character || '').slice(0, 48),
      maxChars: Number(tts.maxChars) || 160,
    },
    emotionBaseline: autonomyState ? { mood: autonomyState.mood || '轻松', pad: autonomyState.pad || null } : null,
    stickersMeta: stickers,
  };
}

export function importCharacterPack(pack, { configStore, dataDir = '' } = {}) {
  if (!pack || typeof pack !== 'object' || pack.format !== 'xiaojing-character-pack') {
    throw new Error('无效的角色包格式（需要 xiaojing-character-pack .xjpack JSON）');
  }
  const cfg = configStore?.load?.() || {};
  const idFile = cfg.paths?.identityFile || (dataDir ? path.join(dataDir, 'IDENTITY.md') : '');
  let backupFile = '';
  const identityMd = typeof pack.identityMd === 'string' ? pack.identityMd.slice(0, 80000) : '';
  if (identityMd.trim() && idFile) {
    if (fs.existsSync(idFile)) {
      const bakDir = path.join(dataDir || path.dirname(idFile), '_backups');
      fs.mkdirSync(bakDir, { recursive: true });
      backupFile = path.join(bakDir, `IDENTITY-${Date.now()}.bak.md`);
      fs.copyFileSync(idFile, backupFile);
    }
    atomicWriteFile(idFile, identityMd, { mode: 0o600 });
  }

  const patch = {};
  if (pack.personaConfig && typeof pack.personaConfig === 'object') {
    const pc = pack.personaConfig;
    patch.persona = {
      ...(pc.roleName ? { roleName: String(pc.roleName).slice(0, 32) } : {}),
      ...(pc.ownerTitle ? { ownerTitle: String(pc.ownerTitle).slice(0, 32) } : {}),
      ...(Array.isArray(pc.pinnedHeadings) ? { pinnedHeadings: pc.pinnedHeadings.map((s) => String(s).slice(0, 64)).slice(0, 30) } : {}),
      ...(Array.isArray(pc.excludedHeadings) ? { excludedHeadings: pc.excludedHeadings.map((s) => String(s).slice(0, 64)).slice(0, 20) } : {}),
      ...(typeof pc.includeHumanStyleProtocol === 'boolean' ? { includeHumanStyleProtocol: pc.includeHumanStyleProtocol } : {}),
    };
  }
  if (pack.ttsPreference && typeof pack.ttsPreference === 'object') {
    const tp = pack.ttsPreference;
    patch.tts = {
      ...(tp.voice ? { voice: String(tp.voice).slice(0, 64) } : {}),
      ...(tp.character != null ? { character: String(tp.character).slice(0, 48) } : {}),
      ...(Number.isFinite(Number(tp.maxChars)) ? { maxChars: Math.max(40, Math.min(400, Number(tp.maxChars))) } : {}),
    };
  }
  if (Object.keys(patch).length && typeof configStore?.save === 'function') {
    configStore.save(patch);
  }
  return {
    ok: true,
    roleName: patch.persona?.roleName || cfg.persona?.roleName || '小鲸',
    identityUpdated: Boolean(identityMd.trim() && idFile),
    backupFile,
  };
}
