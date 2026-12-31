import { isTopicForbidden } from './companion-cognition.mjs';
import { redactSensitiveText } from './trace.mjs';

export const topicKey = value => typeof value === 'string'
  ? value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase() : '';

export function interestVisible(value, memory = {}) {
  const text = topicKey(value);
  if (!text || redactSensitiveText(text) !== text || /\[\[|<\/?(?:system|tool|think)\b/i.test(text)
      || /(?:^|[^a-z0-9])[a-z]:[\\/]|(?:^|\s)\/(?:home|users)\/|(?:手机号|电话|qq号|微信号|密码|密钥)\s*[:=]/i.test(text)) return false;
  const terms = [memory.forbiddenTopics, memory.doNotMention].flat().map(x => x === true ? true : topicKey(x));
  return !isTopicForbidden(text, { forbiddenTopics: terms });
}

function matchesTopic(text, topic) {
  if (text === topic) return true;
  if (topic.length < 2 || !text.includes(topic)) return false;
  if (!/^[a-z0-9 ]+$/.test(topic)) return true;
  // Short English keywords must not match the middle of an unrelated word.
  return new RegExp('(?:^|[^a-z0-9])' + topic + '(?:$|[^a-z0-9])').test(text);
}

export function automaticFilter({ config, records, topics, now }) {
  const avoid = new Set([
    ...records.filter(x => x.state === 'paused').map(x => topicKey(x.topic)),
    ...topics.filter(x => x.localOnly || Date.parse(x.cooldownUntil) > now).map(x => topicKey(x.topic)),
  ]);
  return value => {
    if (config.explore?.enabled === false || !interestVisible(value, config.memory)) return false;
    const text = topicKey(value);
    for (const topic of avoid) if (matchesTopic(text, topic)) return false;
    return true;
  };
}
