export function splitSpeechSentences(text, { minChars = 8, maxChars = 60 } = {}) {
  const limit = Math.max(1, Math.floor(maxChars) || 60);
  const min = Math.min(limit, Math.max(1, Math.floor(minChars) || 1));
  const chars = Array.from(String(text ?? '').trim());
  const chunks = [];
  for (let start = 0; start < chars.length;) {
    const end = Math.min(start + limit, chars.length);
    let cut = end;
    for (let i = start + min - 1; i < end; i++) {
      if (/[。！？!?；;\n…]/u.test(chars[i]) || (chars[i] === '.' && !/\d/.test(chars[i + 1]))) {
        cut = i + 1;
        while (cut < end && /[。！？!?…”’」』]/u.test(chars[cut])) cut++;
        break;
      }
      if (/[，、,：:\s]/u.test(chars[i]) && end < chars.length) cut = i + 1;
    }
    const part = chars.slice(start, cut).join('').trim();
    if (part) chunks.push(part);
    start = cut;
  }
  return chunks;
}

export async function playSentences(text, play, current, options) {
  for (const sentence of splitSpeechSentences(text, options)) {
    if (!current()) return false;
    await play(sentence);
  }
  return current();
}
