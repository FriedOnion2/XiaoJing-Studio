/**
 * 外部 API 多协议适配器（零第三方依赖：OpenAI 兼容 / Google Gemini 原生 / Anthropic）。
 */
import { redactSensitiveText } from './trace.mjs';
import { readResponseBytesLimited } from './http-utils.mjs';
export async function readSseFrames(res, { maxFrameBytes = 1024 * 1024, onFrame } = {}) {
  const reader = res?.body?.getReader?.();
  if (!reader) return;
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  const emitLine = (rawLine) => {
    const line = String(rawLine || '').trim();
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data && data !== '[DONE]') onFrame?.(data);
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      if (Buffer.byteLength(buffer, 'utf8') > maxFrameBytes) {
        throw new Error(`SSE 单帧超出大小上限 (${maxFrameBytes} 字节)`);
      }
      const lines = buffer.split(/\r?\n/);
      buffer = done ? '' : (lines.pop() || '');
      for (const rawLine of lines) emitLine(rawLine);
      if (done) break;
    }
  } catch (err) {
    try { await reader.cancel(); } catch {}
    throw err;
  } finally {
    try { reader.releaseLock?.(); } catch {}
  }
}


export function normalizeProtocol(protocol, baseURL = '') {
  const p = String(protocol || '').trim().toLowerCase();
  if (p === 'openai' || p === 'openai-chat' || p === 'openai_chat') return 'openai-chat';
  if (p === 'openai-embed' || p === 'embedding') return 'openai-embed';
  if (p === 'gemini' || p === 'gemini-native' || p === 'gemini_native') return 'gemini-native';
  if (p === 'anthropic' || p === 'claude') return 'anthropic';
  if (p === 'agy' || p === 'agy-cli') return 'agy-cli';
  const u = String(baseURL || '').toLowerCase();
  if (/^agy-cli:/i.test(u)) return 'agy-cli';
  if (u.includes('generativelanguage.googleapis.com')) return 'gemini-native';
  if (u.includes('api.anthropic.com')) return 'anthropic';
  return 'openai-chat';
}

export function joinEndpoint(baseURL, suffix, { ensureVersionPrefix = false } = {}) {
  const clean = String(baseURL || '').trim().replace(/\/+$/, '');
  const s = suffix.startsWith('/') ? suffix : `/${suffix}`;
  if (!clean) return s;
  if (ensureVersionPrefix && !/\/v\d+(?:alpha|beta)?(?:\/|$)/i.test(clean)) return `${clean}/v1${s}`;
  return `${clean}${s}`;
}

export function stripReasoningTags(rawText) {
  const src = String(rawText ?? '');
  const thoughts = [];
  const withoutClosed = src.replace(/<think>([\s\S]*?)<\/think>/gi, (_, inner) => {
    const t = String(inner || '').trim();
    if (t) thoughts.push(t);
    return '';
  });
  // 处理流式或截断导致未闭合的 <think>
  const openIdx = withoutClosed.search(/<think>/i);
  let cleanText = withoutClosed;
  if (openIdx >= 0) {
    const tail = withoutClosed.slice(openIdx + 7).trim();
    if (tail) thoughts.push(tail);
    cleanText = withoutClosed.slice(0, openIdx);
  }
  return { text: cleanText.trim(), reasoning: thoughts.join('\n\n').trim() };
}

export function extractErrorDiagnostics(status, headers, rawBody) {
  const requestId = headers?.get?.('x-request-id')
    || headers?.get?.('request-id')
    || headers?.get?.('openai-request-id')
    || headers?.get?.('cf-ray')
    || '';
  let parsed = null;
  try { parsed = JSON.parse(rawBody); } catch {}
  const errObj = parsed?.error || parsed || {};
  return {
    httpStatus: status,
    requestId: String(requestId || ''),
    errorType: String(errObj?.type || errObj?.status || ''),
    errorCode: String(errObj?.code ?? ''),
    errorMessage: redactSensitiveText(String(errObj?.message || rawBody || `HTTP ${status}`)).slice(0, 500),
  };
}

function buildOpenAiContent(m) {
  if (!Array.isArray(m.images) || !m.images.length) return m.content ?? '';
  const parts = [];
  if (m.content) parts.push({ type: 'text', text: String(m.content) });
  for (const img of m.images) {
    const url = img.dataUrl || `data:${img.mime || 'image/png'};base64,${img.base64}`;
    parts.push({ type: 'image_url', image_url: { url } });
  }
  return parts;
}

export async function callOpenAiChat({
  provider, apiKey, system, messages, temperature, maxTokens, stream, onDelta, signal, fetchImpl,
}) {
  const base = String(provider.baseURL || '').replace(/\/+$/, '');
  const fullMessages = [];
  if (system) fullMessages.push({ role: 'system', content: system });
  for (const m of messages || []) {
    if (!m || !m.role) continue;
    fullMessages.push({ role: m.role, content: buildOpenAiContent(m) });
  }
  const payload = {
    model: provider.model,
    messages: fullMessages,
    temperature,
    max_tokens: maxTokens,
    stream: Boolean(stream),
  };
  if (provider.reasoningEffort) payload.reasoning_effort = String(provider.reasoningEffort);
  if (stream) payload.stream_options = { include_usage: true };

  const headers = { 'content-type': 'application/json', ...(provider.extraHeaders || {}) };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const res = await fetchImpl(joinEndpoint(base, '/chat/completions'), {
    method: 'POST', headers, body: JSON.stringify(payload), signal,
  });
  if (!res.ok) {
    const diag = extractErrorDiagnostics(res.status, res.headers, await res.text().catch(() => ''));
    const err = new Error(`模型请求失败 HTTP ${diag.httpStatus}${diag.requestId ? ` [req:${diag.requestId}]` : ''}：${diag.errorMessage}`);
    err.diagnostics = diag;
    throw err;
  }

  const requestId = res.headers?.get?.('x-request-id') || res.headers?.get?.('openai-request-id') || '';
  let content = '';
  let reasoning = '';
  let usage = { prompt_tokens: 0, completion_tokens: 0 };

  if (stream && res.body) {
    await readSseFrames(res, { onFrame: (data) => { try { const chunk=JSON.parse(data); const d=chunk?.choices?.[0]?.delta||{}; if(typeof d.reasoning_content==='string') reasoning+=d.reasoning_content; if(typeof d.content==='string'&&d.content){content+=d.content;if(typeof onDelta==='function')onDelta(d.content)} if(chunk?.usage)usage=chunk.usage } catch {} } });  } else {
    const data = await res.json();
    const msg = data?.choices?.[0]?.message || {};
    content = String(msg.content ?? '');
    if (typeof msg.reasoning_content === 'string') reasoning = msg.reasoning_content;
    if (data?.usage) usage = data.usage;
  }
  return { text: content, reasoning: reasoning.trim(), requestId, usage };
}

function buildGeminiParts(m) {
  const parts = [];
  if (m.content) parts.push({ text: String(m.content) });
  for (const img of (m.images || [])) {
    const b64 = img.base64 || String(img.dataUrl || '').replace(/^data:[^;]+;base64,/, '');
    if (b64) parts.push({ inlineData: { mimeType: img.mime || 'image/png', data: b64 } });
  }
  return parts.length ? parts : [{ text: '' }];
}

export async function callGeminiChat({
  provider, apiKey, system, messages, temperature, maxTokens, stream, onDelta, signal, fetchImpl,
}) {
  const base = String(provider.baseURL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  const model = String(provider.model || 'gemini-2.5-flash').replace(/^models\//, '');
  const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  const payload = {
    contents: (messages || []).filter((m) => m?.role).map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: buildGeminiParts(m),
    })),
    generationConfig: { temperature, maxOutputTokens: maxTokens },
  };
  if (system) payload.systemInstruction = { parts: [{ text: String(system) }] };
  if (Number(provider.thinkingBudget) > 0) {
    payload.generationConfig.thinkingConfig = { thinkingBudget: Number(provider.thinkingBudget) };
  }
  const headers = { 'content-type': 'application/json', ...(provider.extraHeaders || {}) };
  if (apiKey) headers['x-goog-api-key'] = apiKey;

  const res = await fetchImpl(`${base}/models/${encodeURIComponent(model)}:${action}`, {
    method: 'POST', headers, body: JSON.stringify(payload), signal,
  });
  if (!res.ok) {
    const diag = extractErrorDiagnostics(res.status, res.headers, await res.text().catch(() => ''));
    const err = new Error(`Gemini 请求失败 HTTP ${diag.httpStatus}：${diag.errorMessage}`);
    err.diagnostics = diag;
    throw err;
  }

  let content = '';
  let reasoning = '';
  let usage = { prompt_tokens: 0, completion_tokens: 0 };
  const consume = (obj) => {
    for (const p of (obj?.candidates?.[0]?.content?.parts || [])) {
      if (typeof p?.text !== 'string' || !p.text) continue;
      if (p.thought) reasoning += p.text;
      else {
        content += p.text;
        if (stream && typeof onDelta === 'function') onDelta(p.text);
      }
    }
    if (obj?.usageMetadata) {
      usage = {
        prompt_tokens: Number(obj.usageMetadata.promptTokenCount || 0),
        completion_tokens: Number(obj.usageMetadata.candidatesTokenCount || 0),
      };
    }
  };

  if (stream && res.body) {
    await readSseFrames(res, { onFrame: (data) => { try { consume(JSON.parse(data)); } catch {} } });  } else {
    consume(await res.json());
  }
  return { text: content, reasoning: reasoning.trim(), requestId: '', usage };
}

function buildAnthropicContent(m) {
  if (!Array.isArray(m.images) || !m.images.length) return String(m.content ?? '');
  const blocks = [];
  for (const img of m.images) {
    const b64 = img.base64 || String(img.dataUrl || '').replace(/^data:[^;]+;base64,/, '');
    if (b64) blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mime || 'image/png', data: b64 } });
  }
  if (m.content) blocks.push({ type: 'text', text: String(m.content) });
  return blocks;
}

export async function callAnthropicChat({
  provider, apiKey, system, messages, temperature, maxTokens, stream, onDelta, signal, fetchImpl,
}) {
  const base = String(provider.baseURL || 'https://api.anthropic.com/v1').replace(/\/+$/, '');
  const payload = {
    model: provider.model,
    max_tokens: maxTokens || 1600,
    messages: (messages || []).filter((m) => m?.role && m.role !== 'system').map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: buildAnthropicContent(m),
    })),
    stream: Boolean(stream),
  };
  if (system) payload.system = String(system);
  if (Number(provider.thinkingBudget) >= 1024) {
    payload.thinking = { type: 'enabled', budget_tokens: Number(provider.thinkingBudget) };
  } else if (temperature != null) {
    payload.temperature = temperature;
  }
  const headers = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    ...(provider.extraHeaders || {}),
  };
  if (apiKey) headers['x-api-key'] = apiKey;

  const res = await fetchImpl(joinEndpoint(base, '/messages', { ensureVersionPrefix: true }), {
    method: 'POST', headers, body: JSON.stringify(payload), signal,
  });
  if (!res.ok) {
    const diag = extractErrorDiagnostics(res.status, res.headers, await res.text().catch(() => ''));
    const err = new Error(`Anthropic 请求失败 HTTP ${diag.httpStatus}：${diag.errorMessage}`);
    err.diagnostics = diag;
    throw err;
  }

  const requestId = res.headers?.get?.('request-id') || '';
  let content = '';
  let reasoning = '';
  let usage = { prompt_tokens: 0, completion_tokens: 0 };

  if (stream && res.body) {
    await readSseFrames(res, {
      onFrame: (data) => {
        try {
          const ev = JSON.parse(data);
          if (ev.type === 'content_block_delta') {
            if (ev.delta?.type === 'thinking_delta' && ev.delta.thinking) reasoning += ev.delta.thinking;
            if (ev.delta?.type === 'text_delta' && ev.delta.text) {
              content += ev.delta.text;
              if (typeof onDelta === 'function') onDelta(ev.delta.text);
            }
          } else if (ev.type === 'message_start' && ev.message?.usage) {
            usage.prompt_tokens = Number(ev.message.usage.input_tokens || 0);
          } else if (ev.type === 'message_delta' && ev.usage) {
            usage.completion_tokens = Number(ev.usage.output_tokens || 0);
          }
        } catch {}
      },
    });
  } else {
    const data = await res.json();
    for (const blk of (data?.content || [])) {
      if (blk?.type === 'thinking' && blk.thinking) reasoning += blk.thinking;
      if (blk?.type === 'text' && blk.text) content += blk.text;
    }
    if (data?.usage) {
      usage = { prompt_tokens: Number(data.usage.input_tokens || 0), completion_tokens: Number(data.usage.output_tokens || 0) };
    }
  }
  return { text: content, reasoning: reasoning.trim(), requestId, usage };
}

export async function callHttpAdapter(opts) {
  const protocol = normalizeProtocol(opts.provider?.protocol || opts.provider?.transport, opts.provider?.baseURL);
  if (protocol === 'gemini-native') return callGeminiChat(opts);
  if (protocol === 'anthropic') return callAnthropicChat(opts);
  return callOpenAiChat(opts);
}

export async function probeHttpProviderModels(provider, apiKey = '', { fetchImpl = globalThis.fetch } = {}) {
  const protocol = normalizeProtocol(provider?.protocol || provider?.transport, provider?.baseURL);
  const base = String(provider?.baseURL || (protocol === 'gemini-native'
    ? 'https://generativelanguage.googleapis.com/v1beta'
    : protocol === 'anthropic'
      ? 'https://api.anthropic.com/v1'
      : '')).replace(/\/+$/, '');
  const startedAt = Date.now();
  const headers = { ...(provider?.extraHeaders || {}) };
  let url = '';
  if (protocol === 'gemini-native') {
    if (apiKey) headers['x-goog-api-key'] = apiKey;
    url = `${base}/models`;
  } else if (protocol === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (apiKey) headers['x-api-key'] = apiKey;
    url = joinEndpoint(base, '/models', { ensureVersionPrefix: true });
  } else {
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    url = joinEndpoint(base, '/models');
  }
  try {
    const res = await fetchImpl(url, { method: 'GET', headers, signal: AbortSignal.timeout(8000) });
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      const diag = extractErrorDiagnostics(res.status, res.headers, await res.text().catch(() => ''));
      return { ok: false, protocol, latencyMs, ...diag };
    }
    const body = await res.json().catch(() => ({}));
    const rawList = Array.isArray(body?.data) ? body.data.map((m) => m.id)
      : Array.isArray(body?.models) ? body.models.map((m) => String(m.name || '').replace(/^models\//, '')) : [];
    const models = rawList.filter(Boolean).slice(0, 80);
    const target = String(provider?.model || '').replace(/^models\//, '');
    return {
      ok: true,
      protocol,
      latencyMs,
      modelCount: rawList.length,
      configuredModelFound: Boolean(target && models.includes(target)),
      sampleModels: models.slice(0, 60),
    };
  } catch (error) {
    return {
      ok: false,
      protocol,
      latencyMs: Date.now() - startedAt,
      errorMessage: redactSensitiveText(error?.message || String(error)),
    };
  }
}

export async function callEmbeddingAdapter({
  baseURL, apiKey = '', model = 'BAAI/bge-m3', inputs = [], timeoutMs = 6000, fetchImpl = globalThis.fetch,
}) {
  const url = joinEndpoint(baseURL, '/embeddings', { ensureVersionPrefix: true });
  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model, input: inputs }),
    signal: AbortSignal.timeout(Math.max(2000, Number(timeoutMs) || 6000)),
  });
  if (!res.ok) {
    const diag = extractErrorDiagnostics(res.status, res.headers, await res.text().catch(() => ''));
    const err = new Error(`Embedding 请求失败 HTTP ${diag.httpStatus}：${diag.errorMessage}`);
    err.diagnostics = diag;
    throw err;
  }
  const body = await res.json();
  const list = Array.isArray(body?.data) ? body.data : [];
  const vectors = list.map((d) => (Array.isArray(d?.embedding) ? d.embedding : null));
  const dims = vectors[0]?.length || 0;
  return { vectors, model: String(body?.model || model), dimensions: dims };
}

export async function callSpeechAdapter({
  baseURL, apiKey = '', model = 'tts-1', voice = 'alloy', input = '', format = 'mp3',
  emotion = '', rate = '', pitch = '', signal, timeoutMs = 45000, fetchImpl = globalThis.fetch,
}) {
  const url = joinEndpoint(baseURL, '/audio/speech', { ensureVersionPrefix: true });
  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(String(baseURL || ''));
  const payload = { model, input, voice, response_format: format };
  const rateText = String(rate).trim();
  const speed = rateText.endsWith('%') ? 1 + Number(rateText.slice(0, -1)) / 100 : Number(rateText);
  if (rateText && Number.isFinite(speed)) payload.speed = Math.min(1.35, Math.max(0.75, speed));
  if (isLocal) {
    if (emotion) payload.emotion = String(emotion).slice(0, 24);
    if (rate) payload.rate = String(rate).slice(0, 12);
    if (pitch) payload.pitch = String(pitch).slice(0, 12);
  }
  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(Math.max(2000, Number(timeoutMs) || 45000))]),
  });
  if (!res.ok) {
    const diag = extractErrorDiagnostics(res.status, res.headers, await res.text().catch(() => ''));
    const err = new Error(`云端 TTS 请求失败 HTTP ${diag.httpStatus}：${diag.errorMessage}`);
    err.diagnostics = diag;
    throw err;
  }
  const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
  const buf = await readResponseBytesLimited(res, 16 * 1024 * 1024);
  const ext = ct.includes('wav') || format === 'wav' ? '.wav' : '.mp3';
  return { buf, ext, contentType: ext === '.wav' ? 'audio/wav' : 'audio/mpeg' };
}
