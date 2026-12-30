import { setTimeout as sleep } from 'node:timers/promises';

export function isTaskControl(text) {
  return /^(?:小鲸[，,\s]*)?(?:请|麻烦你|快|先|立刻|立即)?(?:停一下|停下来|停止任务|取消任务|别做了|停掉任务|停止|取消|快停)[吧啦啊。！! ]*$/u.test(String(text ?? '').trim());
}

export function inboundDelay(text, hasImage = false, debounceMs) {
  const line = String(text ?? '').trim();
  if (/^(?:小鲸[，,\s]*)?(?:请|麻烦你|快|先|立刻|立即)?(?:停止|取消|马上|帮我查|紧急|快停|\/)/u.test(line)) return 0;
  if (debounceMs != null) return Math.max(0, Number(debounceMs) || 0);
  return hasImage || [...line].length <= 6 || /(?:[，、…]|还有|而且|就是|然后|等等)$/.test(line) ? 1400 : 750;
}

// Each batch shares one completion promise. Dispatch synchronously reserves the
// conversation queue slot before a new event can start another batch.
export function createPrivateTurns({ now = Date.now, debounceMs, schedule = setTimeout, clear = clearTimeout } = {}) {
  const batches = new Map();
  const tokens = new Map();
  const seen = new Map();

  function token(key) {
    if (!tokens.has(key)) tokens.set(key, { turnEpoch: 0, controller: new AbortController() });
    return tokens.get(key);
  }

  function flush(key) {
    const batch = batches.get(key);
    if (!batch) return;
    batches.delete(key);
    clear(batch.timer);
    try { batch.resolve(batch.dispatch(batch.events, batch.turn)); }
    catch (error) { batch.reject(error); }
  }

  function receive(key, event, text, hasImage, dispatch, { legacy = false } = {}) {
    const id = event.message_id;
    const time = now();
    if (id != null) {
      const fingerprint = JSON.stringify([key, String(id)]);
      if (seen.has(fingerprint) && time - seen.get(fingerprint) < 600000) return;
      seen.delete(fingerprint);
      seen.set(fingerprint, time);
      if (seen.size > 4096) seen.delete(seen.keys().next().value);
    }
    const control = isTaskControl(text);
    const immediate = legacy && id == null && debounceMs == null;
    let batch = batches.get(key);
    const previous = token(key);
    if (batch && (control || immediate || time >= batch.deadline)) {
      flush(key);
      batch = null;
    } else if (!immediate || control) {
      previous.controller.abort();
    }
    tokens.set(key, { turnEpoch: previous.turnEpoch + 1, controller: new AbortController() });
    if (immediate) return dispatch([event], token(key));
    if (!batch) {
      batch = { ...Promise.withResolvers(), events: [], deadline: time + 3000, dispatch };
      batches.set(key, batch);
    }
    batch.turn = token(key);
    batch.events.push(event);
    clear(batch.timer);
    const delay = Math.min(batch.deadline - time, inboundDelay(text, hasImage, debounceMs));
    if (control || delay <= 0) flush(key);
    else batch.timer = schedule(() => flush(key), delay);
    return batch.promise;
  }

  function reset() {
    for (const batch of batches.values()) {
      clear(batch.timer);
      batch.resolve();
    }
    batches.clear();
    for (const t of tokens.values()) t.controller.abort();
    tokens.clear();
  }
  return { receive, token, reset };
}

const marker = /\[\[\s*BUBBLE\s*\]\]/gi;

export function stripBubbleMarkers(text) {
  return String(text ?? '').replace(marker, '\n').trim();
}

export function createRhythmMemory({ historySize = 8, resetMinutes = 30, now = Date.now } = {}) {
  const sessions = new Map();
  const ttl = resetMinutes * 60000;
  function recent(key = '') {
    const entry = sessions.get(key);
    return entry && now() - entry.at < ttl ? entry.counts.slice() : [];
  }
  function record(key, count) {
    if (count === undefined) { count = key; key = ''; }
    if (!(count > 0)) return;
    const counts = [...recent(key), count].slice(-historySize);
    sessions.delete(key);
    sessions.set(key, { counts, at: now() });
    if (sessions.size > 1024) sessions.delete(sessions.keys().next().value);
  }
  return { recent, record };
}

function adaptiveBubbles(raw, { rhythmMemory, convKey, rng = Math.random, tone, mood, emotion, preserve,
  bubbleDelayMs, minSplitChars = 12, maxBubbles = 4, maxChars = 450 }) {
  const clean = stripBubbleMarkers(raw);
  if (!clean) return [];
  const protectedText = preserve || ['technical', 'serious'].includes(tone) ||
    /```|~~~|https?:\/\/|www\.|^\s*(?:[-+*]|\d+[.)])\s+/im.test(clean);
  if (protectedText) return [{ text: clean, delayMs: 0 }];

  const limit = Math.min(4, Math.max(1, Math.floor(Number(maxBubbles) || 4)));
  const size = [...clean].length;
  const explicit = raw.split(marker).map(s => s.trim()).filter(Boolean);
  let parts = [clean];
  if (explicit.length > 1) {
    parts = [...explicit.slice(0, limit - 1), explicit.slice(limit - 1).join('\n')];
  } else if (limit > 1 && size >= minSplitChars) {
    const counts = rhythmMemory?.recent(convKey) || [];
    const excited = /开心|兴奋|吐槽|雀跃|cheerful|happy|excited|哈哈|[！!？?]{2}/i.test([tone, mood, emotion, clean].join(' '));
    const calm = /平静|calm/i.test([tone, mood, emotion].join(' '));
    const bias = counts.reduce((sum, n) => sum + (n === 1 ? .025 : -.055), 0);
    const probability = .12 + Math.min(.46, size / 160) + (excited ? .24 : calm ? -.12 : 0) + bias;
    const repeated = counts.length >= 2 && counts.slice(-2).every(n => n > 1);
    if (!repeated && rng() < Math.max(.04, Math.min(.88, probability))) {
      const chunks = clean.split(/(?<=\n)|(?<=[。！？!?…])(?=[^。！？!?…\s])|(?<=[，,])(?=不过|但是|对了|然后)/u).filter(Boolean);
      const wanted = excited && chunks.length > 2 && rng() < .2 ? (rng() < .25 ? 4 : 3) : 2;
      const count = Math.min(limit, wanted, chunks.length);
      parts = Array.from({ length: count }, (_, i) => chunks.slice(
        Math.round(i * chunks.length / count), Math.round((i + 1) * chunks.length / count)).join('').trim());
    }
  }
  // Keep the existing transport cap independent of stylistic splits.
  parts = parts.flatMap(part => planNaturalBubbles(part, { maxChars, maxBubbles: 1 }).map(b => b.text));
  let remaining = 4500;
  return parts.map((part, i) => {
    const text = parts.length > 1 && [...part].length <= 32 ? part.replace(/(?<=[^。])。$/u, '') : part;
    const base = 280 + [...text].length * 48;
    const reserve = 250 * (parts.length - i - 1);
    const available = Math.min(remaining, Math.max(250, remaining - reserve));
    const delayMs = !i || bubbleDelayMs === 0 ? 0 :
      Math.min(2600, available, Math.max(250, Math.round(base * (.82 + .36 * rng()))));
    remaining -= delayMs;
    return { text, delayMs };
  });
}

export function planNaturalBubbles(text, options = {}) {
  if (options.mode === 'adaptive' && !options.paragraphOnly) return adaptiveBubbles(String(text ?? ''), options);
  const { bubbleDelayMs, maxChars = 450, minSplitChars = 12, maxBubbles = 3, paragraphOnly = false } = options;
  const clean = String(text ?? '').trim();
  if (!clean) return [];
  const limit = Math.max(2, Math.min(450, Math.floor(Number(maxChars)) || 450));
  const minChars = Math.max(12, Math.floor(Number(minSplitChars) || 12));
  const maxParts = Math.max(1, Math.min(3, Math.floor(Number(maxBubbles) || 3)));
  const parts = [];
  let start = 0;
  if (maxParts > 1 && clean.length >= minChars && clean.length <= limit) {
    const splitter = paragraphOnly
      ? /\n{2,}/gu
      : /\n+|(?<=[。！!？?…，,])(?=不过|但是|可是|其实|顺便|对了|然后)|(?<=[！!？?…])(?=[^！!？?…\s])/gu;
    for (const match of clean.matchAll(splitter)) {
      const part = clean.slice(start, match.index).trim();
      const next = match.index + match[0].length;
      if (part.length < 3 || clean.slice(next).trim().length < 4) continue;
      parts.push(part);
      start = next;
      if (parts.length === maxParts - 1) break;
    }
  }
  // Hard transport limit takes precedence over the three-bubble rhythm.
  while (clean.length - start > limit) {
    let end = start + limit;
    const tail = clean.slice(start, end);
    const boundary = tail.search(/[。！？\n][^。！？\n]*$/);
    if (boundary >= limit * 0.65) end = start + boundary + 1;
    if (/[\uD800-\uDBFF]/.test(clean[end - 1])) end--;
    parts.push(clean.slice(start, end).trim());
    start = end;
  }
  parts.push(clean.slice(start).trim());
  return parts.filter(Boolean).map((part, i) => ({
    text: part,
    delayMs: i === 0 ? 0 : (bubbleDelayMs ?? Math.min(1100, 350 + 22 * [...part].length)),
  }));
}

export async function waitForBubble(ms, token) {
  const signal = token?.controller.signal;
  if (!ms || signal?.aborted) return;
  try { await sleep(ms, undefined, { signal }); }
  catch (error) { if (!signal?.aborted) throw error; }
}
