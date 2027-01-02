const rank = { critical: 0, high: 1, medium: 2, low: 3 };

export function evidenceKeys({ id, memoryId, projectId, skillId, evidenceRef, evidenceRefs } = {}) {
  const keys = [id, memoryId && 'memory:' + memoryId, projectId && 'project:' + projectId,
    skillId && 'skill:' + skillId, evidenceRef, ...(Array.isArray(evidenceRefs) ? evidenceRefs : [])];
  return [...new Set(keys.filter(key => typeof key === 'string' && key.trim()).map(key => {
    const ref = key.trim();
    if (ref.startsWith('memory:')) return ref.slice(7);
    if (ref.startsWith('project:')) return ref.replace(/:v\d+$/, '');
    return ref;
  }))];
}

export function assembleContextBlocks(blocks, { maxChars = 8000, jsonString = false } = {}) {
  const keptIds = [], clippedIds = [], droppedIds = [], parts = [], recallIds = [];
  const usedEvidence = new Set();
  let totalChars = 0;
  const order = b => rank[b.priority] ?? rank.medium;
  for (const block of [...blocks].sort((a, b) => order(a) - order(b))) {
    const { id, priority } = block;
    const value = typeof block.text === 'function' ? block.text(usedEvidence) : block.text;
    let text = String(value || '').trim();
    const separator = parts.length ? 2 : 0;
    const room = Math.floor(maxChars) - totalChars - separator;
    // Tool output has an additional JSON encoding budget (notably for
    // quotes, control characters and line breaks). Keep those blocks whole.
    if (!text || block.evidenceKeys?.some(key => usedEvidence.has(key))
        || (jsonString && JSON.stringify([...parts, text].join('\n\n')).length - 2 > maxChars)
        || (priority !== 'critical' && text.length > room && (room < 5 || block.atomic))) {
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
    if (block.recallId) recallIds.push(block.recallId);
    for (const key of block.evidenceKeys || []) usedEvidence.add(key);
    totalChars += separator + text.length;
  }
  return { text: parts.join('\n\n'), totalChars, keptIds, clippedIds, droppedIds, recallIds };
}

export function contextBlocks(groups) {
  return Object.entries(groups).flatMap(([priority, group]) =>
    Object.entries(group).filter(([, text]) => text).map(([id, text]) => ({ id, text, priority })));
}
export function gatedMemoryBlocks({ guidance, gated, decisions }, priority = 'medium') {
  const { interestSelf, browseDigest, vaultBridge, crossDigest, ...main } = gated;
  const seen = new Set();
  const memories = [];
  // Cutting a sentence in half can remove a negation. Skip the whole item
  // and leave the remaining space available to shorter items.
  for (const d of decisions) {
    const text = d.text?.trim();
    const refs = d.decision === 'mention' ? evidenceKeys(d) : [];
    if (!text || seen.has(text)) continue;
    seen.add(text);
    memories.push({ id: 'recall' + memories.length, priority, text, atomic: true,
      evidenceKeys: refs, recallId: d.decision === 'mention' ? d.id : undefined });
  }
  return [
    ...contextBlocks({ critical: { guidance }, high: main }),
    ...memories,
    ...contextBlocks({ medium: { crossDigest }, low: { interestSelf, browseDigest, vaultBridge } }),
  ];
}
