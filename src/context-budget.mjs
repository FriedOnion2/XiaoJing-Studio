const rank = { critical: 0, high: 1, medium: 2, low: 3 };

export function assembleContextBlocks(blocks, { maxChars = 8000 } = {}) {
  const keptIds = [], clippedIds = [], droppedIds = [], parts = [];
  let totalChars = 0;
  const order = b => rank[b.priority] ?? rank.medium;
  for (const block of [...blocks].sort((a, b) => order(a) - order(b))) {
    const { id, priority } = block;
    let text = String(block.text || '').trim();
    const separator = parts.length ? 2 : 0;
    const room = Math.floor(maxChars) - totalChars - separator;
    if (!text || (priority !== 'critical' && text.length > room && room < 5)) {
      droppedIds.push(id);
      continue;
    }
    // Critical blocks are a floor even when the caller sets a smaller cap.
    if (priority !== 'critical' && text.length > room) {
      const half = Math.floor((room - 1) / 2);
      text = text.slice(0, room - 1 - half).replace(/[\uD800-\uDBFF]$/, '') + '…'
        + text.slice(-half).replace(/^[\uDC00-\uDFFF]/, '');
      clippedIds.push(id);
    }
    parts.push(text);
    keptIds.push(id);
    totalChars += separator + text.length;
  }
  return { text: parts.join('\n\n'), totalChars, keptIds, clippedIds, droppedIds };
}

export function contextBlocks(groups) {
  return Object.entries(groups).flatMap(([priority, group]) =>
    Object.entries(group).filter(([, text]) => text).map(([id, text]) => ({ id, text, priority })));
}
export function gatedMemoryBlocks({ guidance, gated, decisions }) {
  const { interestSelf, browseDigest, vaultBridge, crossDigest, ...main } = gated;
  return contextBlocks({
    critical: { guidance },
    high: main,
    medium: { recall: [...new Set(decisions.map(d => d.text).filter(Boolean))].join('\n'), crossDigest },
    low: { interestSelf, browseDigest, vaultBridge },
  });
}
