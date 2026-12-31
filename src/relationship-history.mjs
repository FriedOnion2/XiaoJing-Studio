import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteFile } from './config.mjs';
import { reconsiderMemoryItems, sharedTopic } from './companion-cognition.mjs';
import { selectionFor } from './memory-selection.mjs';

const types = new Set(['first_time', 'solved_together', 'failed_together', 'emotional_support',
  'conflict_repair', 'shared_joke', 'promise_kept', 'habit_formed', 'preference_adapted']);
const imaginary = /梦境|做梦|梦见|梦到|梦里|想象|幻想|假如|假设|虚构|脑补|dream|imagined|fiction/i;
const rules = [
  ['listen', /(?:安慰我|难过|低落|伤心).*先听我说|先听我说.*别急着给建议/, '先听我说完，别急着给建议。'],
  ['ending', /别(?:老|总|再|总是)?用反问(?:句)?结尾/, '别用反问结尾。'],
  ['punctuation', /别(?:老|总|再|总是)?用感叹号/, '避免使用感叹号。'],
  ['phrase', /(?:不喜欢你|别|不要)(?:老|总|再|总是)?说[「“]?辛苦啦/, '避免说「辛苦啦」。'],
];
const clean = s => typeof s === 'string' ? s.trim().replace(/\s+/g, ' ').slice(0, 180) : '';
const grounded = ids => Array.isArray(ids) && ids.length && ids.every(id => clean(id) && !imaginary.test(id));

export function createRelationshipHistory({ dataDir, filePath = path.join(dataDir, 'relationship-history.json'), verifyEvidence } = {}) {
  function list() {
    if (!fs.existsSync(filePath)) return { events: [], adaptations: [] };
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(data.events) || !Array.isArray(data.adaptations)) throw Error('关系史格式错误');
    return data;
  }
  const save = data => atomicWriteFile(filePath, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  function append(data, type, summary, evidenceIds, tags) {
    const event = { id: randomUUID(), type, summary, evidenceIds, createdAt: new Date().toISOString(), tags };
    data.events.push(event);
    return event;
  }
  // General events require an independently verified source. Chat feedback below comes
  // directly from an owner message, never a model-generated reflection or diary.
  function recordEvent({ type, summary, evidenceIds, tags = [], sourceKind = '' }) {
    if (!types.has(type) || !clean(summary) || !grounded(evidenceIds) || !Array.isArray(tags)
        || imaginary.test([summary, ...tags, sourceKind].join(' ')) || !evidenceIds.every(id => verifyEvidence?.(id) === true)) return null;
    const data = list();
    const event = append(data, type, clean(summary), evidenceIds, tags.map(clean));
    save(data);
    return event;
  }
  function recordUserFeedbackAdaptation(text, { evidenceId } = {}) {
    if (!grounded([evidenceId]) || imaginary.test(text) || /转述|他说|她说|举例|如果/.test(text)) return null;
    const matches = rules.filter(([, re]) => re.test(text));
    if (!matches.length) return null;
    const data = list();
    let result;
    for (const [key, , rule] of matches) {
      const old = data.adaptations.find(a => a.key === key);
      if (old) { result = old; continue; }
      result = { id: randomUUID(), key, rule, enabled: true, evidenceIds: [evidenceId],
        feedback: clean(text), createdAt: new Date().toISOString() };
      data.adaptations.push(result);
      append(data, 'preference_adapted', rule, [evidenceId], [key]);
    }
    save(data);
    return result;
  }
  function update(id, patch) {
    const data = list();
    const item = [...data.events, ...data.adaptations].find(x => x.id === id);
    if (!item) return false;
    const field = item.type ? 'summary' : 'rule';
    if (field in patch) {
      if (!clean(patch[field]) || imaginary.test(patch[field])) return false;
      item[field] = clean(patch[field]);
    } else if (item.type || typeof patch.enabled !== 'boolean') return false;
    if (!item.type && typeof patch.enabled === 'boolean') item.enabled = patch.enabled;
    save(data);
    return true;
  }
  function removeWhere(test, dryRun = false) {
    const data = list();
    let count = 0;
    for (const key of ['events', 'adaptations']) {
      const kept = data[key].filter(item => !test(item));
      count += data[key].length - kept.length;
      data[key] = kept;
    }
    if (count && !dryRun) save(data);
    return count;
  }
  function forgetTopic(topic, { evidenceIds = [], dryRun = false } = {}) {
    const kw = topic.trim().toLowerCase();
    if (kw.length < 2) return 0;
    const ids = new Set(evidenceIds);
    const matches = x => [x.summary, x.rule, x.text, x.feedback, ...(x.tags || [])]
      .some(value => String(value || '').toLowerCase().includes(kw));
    const { adaptations, events } = list();
    for (const x of [...adaptations, ...events]) if (matches(x)) x.evidenceIds?.forEach(id => ids.add(id));
    return removeWhere(x => matches(x) || x.evidenceIds?.some(id => ids.has(id)), dryRun);
  }
  function buildRelationshipPromptBlock(opts = {}) {
    const { channel, isOwnerPrivate, queryText = '' } = opts;
    if (opts.isGroup || opts.viewer?.groupId || !(channel === 'direct' || (channel === 'qq_private' && isOwnerPrivate))) return '';
    let data;
    try { data = list(); } catch { return ''; }
    const { events, adaptations } = data;
    const visible = (x, text) => grounded(x.evidenceIds) && !imaginary.test(text)
      && reconsiderMemoryItems([{ ...x, text }], opts)[0].decision === 'mention';
    const active = adaptations.filter(a => a.enabled && (a.key !== 'listen' || /难受|低落|难过|伤心|安慰|委屈|心烦|不开心/.test(queryText)
      || ['down', 'frustrated'].includes(opts.affect?.userMood)) && visible(a, a.rule)).slice(-4).map(a => a.rule);
    const memories = events.filter(e => types.has(e.type) && e.type !== 'preference_adapted');
    const pick = selectionFor(queryText, memories.map(e => ({ text: e.summary, tags: e.tags })), sharedTopic);
    const open = /^(?:小鲸)?(?:你)?(?:还记得吗|记得吗|还记不记得|我们(?:的)?共同经历|说说我们的共同经历)[呢呀啊？?。！!\s]*$/.test(queryText.trim());
    const past = memories.filter(e => {
      const tagged = (e.tags || []).some(t => t.length >= 2 && queryText.includes(t));
      const text = [e.summary, ...(e.tags || [])].join(' ');
      return pick.permitted(text) && (open || tagged || (/记得|回忆|上次|我们一起|共同经历/.test(queryText) && pick.matches(text)))
        && visible(e, e.summary);
    }).slice(-2).map(e => e.summary);
    return [active.length && '【行为约定】' + active.join(' '), past.length && '【共同记忆】' + past.join('；')].filter(Boolean).join('\n');
  }
  function observeOwnerMessage(text, evidenceId) {
    try { return capture(text, evidenceId); }
    catch (error) { console.warn('无法保存关系史', error.code || error.name); }
  }
  function capture(text, evidenceId) {
    if (!grounded([evidenceId]) || imaginary.test(text) || /[?？]|如果|能不能/.test(text)) return;
    recordUserFeedbackAdaptation(text, { evidenceId });
    const match = [
      ['solved_together', /^我们(?:俩)?(?:终于)?一起(?:解决了|修好了|搞定了)/],
      ['first_time', /^这是我们第一次一起/],
      ['emotional_support', /^谢谢你(?:刚才|今天|那天)?(?:陪我|听我说|安慰我)/],
      ['conflict_repair', /^我们终于和好了/],
      ['failed_together', /^我们(?:俩)?一起尝试.*(?:失败了|没成功)/],
      ['shared_joke', /^这是我们(?:俩)?的(?:老梗|专属笑话)/],
      ['promise_kept', /^你(?:真的|终于)?兑现了(?:对我的)?承诺/],
      ['habit_formed', /^我们(?:俩)?已经养成了.*习惯/],
    ].find(([, re]) => re.test(text));
    if (!match) return;
    const data = list();
    if (data.events.some(e => e.evidenceIds.includes(evidenceId))) return;
    append(data, match[0], clean(text), [evidenceId], []);
    save(data);
  }
  return { list, observeOwnerMessage, recordEvent, recordUserFeedbackAdaptation, update, remove: id => removeWhere(x => x.id === id),
    forgetTopic, buildRelationshipPromptBlock };
}
