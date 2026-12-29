import { setTimeout as sleep } from 'node:timers/promises';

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
    try { batch.resolve(batch.dispatch(batch.events)); }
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
    const previous = token(key);
    previous.controller.abort();
    tokens.set(key, { turnEpoch: previous.turnEpoch + 1, controller: new AbortController() });

    // Legacy callers without OneBot IDs expect one invocation per event.
    if (legacy && id == null && debounceMs == null) {
      flush(key);
      return dispatch([event]);
    }
    let batch = batches.get(key);
    if (batch && time >= batch.deadline) {
      flush(key);
      batch = null;
    }
    if (!batch) {
      batch = { ...Promise.withResolvers(), events: [], deadline: time + 3000, dispatch };
      batches.set(key, batch);
    }
    batch.events.push(event);
    clear(batch.timer);
    const delay = Math.min(batch.deadline - time, inboundDelay(text, hasImage, debounceMs));
    if (delay <= 0) flush(key);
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

export function planNaturalBubbles(text, { bubbleDelayMs, maxChars = 450, minSplitChars = 12, maxBubbles = 3, paragraphOnly = false } = {}) {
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
