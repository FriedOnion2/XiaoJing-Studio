/**
 * 精准自然语言定时提醒引擎（仅限高信任主人私域创建）。
 *
 * 持久化：<dataDir>/reminders.json
 * 安全边界：严禁群聊或外部低信任来源创建/修改定时提醒。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function parseCnOrArabicInt(raw) {
  const s = String(raw || '').trim();
  if (!s) return NaN;
  if (/^\d+$/.test(s)) return Number(s);
  const map = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (s === '十') return 10;
  if (s.includes('十')) {
    const [hi, lo] = s.split('十');
    const tens = hi === '' ? 1 : map[hi];
    const ones = lo === '' ? 0 : map[lo];
    if (tens == null || ones == null) return NaN;
    return tens * 10 + ones;
  }
  if (s.length === 1 && map[s] != null) return map[s];
  return NaN;
}

export function parseChineseReminder(text, nowMs = Date.now()) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (!raw || raw.length > 180) return null;
  if (!/(?:提醒我|叫我|喊我|闹钟)/.test(raw)) return null;

  let dueMs = 0;
  let content = '';
  const NUM = '(?:\\d+|[零〇一二两三四五六七八九十]{1,3})';

  const halfHour = /半(?:个)?小时(?:之)?后\s*(?:提醒我|叫我|喊我)(.+)?/.exec(raw);
  const rel = new RegExp(`(?:^|[^\\d])(${NUM})\\s*(?:个)?(分钟|分|小时|钟头|天)(?:之)?后\\s*(?:提醒我|叫我|喊我)(.+)?`).exec(raw);
  const clock = new RegExp(`(今天|今晚|明天|明早|明晚|后天)?\\s*(早上|上午|中午|下午|晚上|今晚|明早|明晚)?\\s*(${NUM})\\s*(?:[:：点时])\\s*(半|${NUM})?\\s*分?\\s*(?:提醒我|叫我|喊我)(.+)?`).exec(raw);

  if (halfHour) {
    dueMs = nowMs + 30 * 60 * 1000;
    content = String(halfHour[1] || '').trim();
  } else if (rel) {
    const n = parseCnOrArabicInt(rel[1]);
    const unit = rel[2];
    const mult = unit === '天' ? 86400000 : (unit === '小时' || unit === '钟头') ? 3600000 : 60000;
    const maxN = unit === '天' ? 365 : (unit === '小时' || unit === '钟头') ? 720 : 10080;
    if (Number.isFinite(n) && n >= 1 && n <= maxN) {
      dueMs = nowMs + n * mult;
      content = String(rel[3] || '').trim();
    }
  } else if (clock) {
    const dayWord = clock[1] || '';
    const period = clock[2] || dayWord;
    let hour = parseCnOrArabicInt(clock[3]);
    const minRaw = clock[4] || '';
    const minute = minRaw === '半' ? 30 : (minRaw ? parseCnOrArabicInt(minRaw) : 0);
    if (Number.isFinite(hour) && Number.isFinite(minute) && hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      if (/(下午|晚上|今晚|明晚)/.test(period) && hour >= 1 && hour < 12) hour += 12;
      if (period === '中午' && hour >= 1 && hour < 11) hour += 12;
      const d = new Date(nowMs);
      d.setSeconds(0, 0);
      d.setHours(hour, minute, 0, 0);
      if (dayWord === '明天' || dayWord === '明早' || dayWord === '明晚') d.setDate(d.getDate() + 1);
      else if (dayWord === '后天') d.setDate(d.getDate() + 2);
      else if (dayWord === '今天' || dayWord === '今晚') {
        if (d.getTime() <= nowMs) return null;
      } else if (d.getTime() <= nowMs) {
        d.setDate(d.getDate() + 1);
      }
      dueMs = d.getTime();
      content = String(clock[5] || '').trim();
    }
  }

  if (!dueMs || dueMs <= nowMs) return null;
  const cleanContent = content.replace(/^[，,：:\s]+/, '').replace(/[。！!？?]+$/, '').trim().slice(0, 120) || '到时间啦';
  return {
    dueAt: new Date(dueMs).toISOString(),
    dueMs,
    text: cleanContent,
  };
}

export function createReminderService({
  dataDir,
  qqService = null,
  traceHub = null,
  intervalMs = 15_000,
} = {}) {
  const file = path.join(dataDir, 'reminders.json');
  let timer = null;
  let ticking = false;

  function loadAll() {
    const raw = readJsonSafe(file, { version: 1, items: [] });
    return Array.isArray(raw?.items) ? raw.items : [];
  }

  function saveAll(items) {
    atomicWriteFile(file, JSON.stringify({ version: 1, items: items.slice(0, 150) }, null, 2));
  }

  function listReminders() {
    return loadAll().sort((a, b) => Date.parse(a.dueAt || 0) - Date.parse(b.dueAt || 0));
  }

  function addReminder({ text, dueAt, sourceChannel = 'direct', trusted = false } = {}) {
    if (!trusted) throw new Error('安全拦截：仅高信任主人私域允许创建定时提醒');
    const cleanText = String(text || '').trim().slice(0, 140);
    const dueMs = Date.parse(String(dueAt || ''));
    if (!cleanText || !Number.isFinite(dueMs)) throw new Error('提醒内容或触发时间无效');
    const item = {
      id: `rem-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      text: cleanText,
      dueAt: new Date(dueMs).toISOString(),
      sourceChannel: String(sourceChannel || 'direct'),
      status: 'pending',
      createdAt: new Date().toISOString(),
      firedAt: null,
    };
    const items = [item, ...loadAll()];
    saveAll(items);
    traceHub?.record({ channel: 'system', stage: 'info', summary: `已设定定时提醒：${cleanText}（${item.dueAt.replace('T', ' ').slice(0, 16)}）` });
    return item;
  }

  function tryCreateFromText(rawText, { trusted = false, sourceChannel = 'direct', nowMs = Date.now() } = {}) {
    if (!trusted) return null;
    const parsed = parseChineseReminder(rawText, nowMs);
    if (!parsed) return null;
    return addReminder({ text: parsed.text, dueAt: parsed.dueAt, sourceChannel, trusted: true });
  }

  function deleteReminder(id) {
    const cleanId = String(id || '').trim();
    const cur = loadAll();
    const next = cur.filter((it) => it.id !== cleanId);
    saveAll(next);
    return { ok: true, deleted: next.length < cur.length, id: cleanId };
  }

  async function tickDue(nowMs = Date.now()) {
    if (ticking) return [];
    ticking = true;
    try {
      const items = loadAll();
      const claimed = [];
      const claimedAt = new Date(nowMs).toISOString();
      for (const it of items) {
        if (it.status !== 'pending') continue;
        if (Date.parse(it.dueAt || 0) > nowMs) continue;
        it.status = 'sending';
        it.claimedAt = claimedAt;
        claimed.push({ ...it });
      }
      if (!claimed.length) return [];
      saveAll(items);

      const results = [];
      for (const it of claimed) {
        const msg = `⏰ 到点啦！之前交代我的提醒：${it.text}`;
        traceHub?.record({
          channel: 'autonomous',
          stage: 'reminder_due',
          summary: msg,
          meta: { reminderId: it.id, text: it.text, dueAt: it.dueAt },
        });
        let sendError = '';
        if (qqService?.sendOwnerMessage) {
          try {
            await qqService.sendOwnerMessage(msg);
          } catch (err) {
            sendError = String(err?.message || err).slice(0, 140);
          }
        }
        const latest = loadAll();
        const target = latest.find((x) => x.id === it.id);
        if (target) {
          target.status = sendError ? 'failed' : 'fired';
          target.firedAt = new Date().toISOString();
          if (sendError) target.error = sendError;
          else delete target.error;
          saveAll(latest);
          results.push({ ...target });
        } else {
          results.push({ ...it, status: sendError ? 'failed' : 'fired', ...(sendError ? { error: sendError } : {}) });
        }
      }
      return results;
    } finally {
      ticking = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { void tickDue().catch(() => {}); }, Math.max(5000, Number(intervalMs) || 15000));
    timer.unref?.();
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  return {
    listReminders,
    addReminder,
    tryCreateFromText,
    deleteReminder,
    tickDue,
    start,
    stop,
  };
}
