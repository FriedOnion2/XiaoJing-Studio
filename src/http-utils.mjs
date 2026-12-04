/**
 * 无业务依赖底层 HTTP 与 HTML 媒体辅助工具。
 */

export async function readResponseBytesLimited(res, maxBytes = 1_500_000) {
  if (res?.body?.getReader) {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const b = Buffer.from(value);
        total += b.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw new Error(`响应体超出大小上限 (${maxBytes} 字节)`);
        }
        chunks.push(b);
      }
      return Buffer.concat(chunks, total);
    } catch (err) {
      try { await reader.cancel(); } catch {}
      throw err;
    } finally {
      try { reader.releaseLock?.(); } catch {}
    }
  }
  let b;
  if (typeof res?.arrayBuffer === 'function') b = Buffer.from(await res.arrayBuffer());
  else if (typeof res?.text === 'function') b = Buffer.from(await res.text(), 'utf8');
  else b = Buffer.alloc(0);
  if (b.length > maxBytes) throw new Error(`响应体超出大小上限 (${maxBytes} 字节)`);
  return b;
}

export async function readResponseTextLimited(res, maxBytes = 1_500_000) {
  return (await readResponseBytesLimited(res, maxBytes)).toString('utf8');
}

function normalizeMediaUrl(raw) {
  return String(raw || '').replace(/&amp;/g, '&').trim();
}

export function extractHtmlImageUrls(html, pageUrl = '', maxCount = 2) {
  const src = String(html || '');
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    let u = normalizeMediaUrl(raw);
    if (!u || u.startsWith('data:')) return;
    try {
      if (pageUrl) u = new URL(u, pageUrl).href;
    } catch {
      return;
    }
    if (!/^https?:\/\//i.test(u) || /(?:favicon|icon|logo|avatar|sprite|badge|emoji|1x1|pixel|\.svg(?:[?#]|$))/i.test(u) || seen.has(u)) return;
    seen.add(u);
    out.push(u);
  };
  for (const m of src.matchAll(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)["']/gi)) {
    push(m[1]);
    if (out.length >= maxCount) return out;
  }
  for (const m of src.matchAll(/<img[^>]+(?:data-src|src)=["']([^"']+)["'][^>]*>/gi)) {
    if (/(?:width|height)=["']?(?:[1-4]?\d)["']?/i.test(m[0])) continue;
    push(m[1]);
    if (out.length >= maxCount) return out;
  }
  return out;
}
