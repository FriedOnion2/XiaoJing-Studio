import { createHash } from 'node:crypto';

function source(desk, path) {
  const text = desk.readFile(path, { maxChars: 512 * 1024 });
  return { text, version: createHash('sha256').update(text).digest('hex') };
}

function coordinate(n, fallback) {
  if (n == null) return fallback;
  if (!Number.isSafeInteger(+n) || +n < 1) throw Error('行号和列号从 1 开始');
  return +n;
}

const valid = n => Number.isSafeInteger(n) && n > 0 && n <= 524289;
function explicitRange(args) {
  if (args.startLine == null && args.startColumn == null && args.endLine == null) return null;
  return { startLine: coordinate(args.startLine, 1), startColumn: coordinate(args.startColumn, 1),
    ...(args.endLine != null && { endLine: Math.min(524289, coordinate(args.endLine)) }) };
}

// Detect accidental position edits independently of file content changes.
function positionStamp({ path, version, startLine, startColumn, next, range }) {
  return createHash('sha256').update(JSON.stringify([path, version, startLine, startColumn,
    next?.startLine, next?.startColumn, next?.endLine, range?.startLine, range?.startColumn, range?.endLine])).digest('hex');
}

// Return exactly the contiguous text that fits in the serialized tool response.
function pageOf(text, path, args, limit, continued = false) {
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  const startLine = coordinate(args.startLine, 1);
  const startColumn = coordinate(args.startColumn, 1);
  const endLine = Math.min(coordinate(args.endLine, starts.length), starts.length);
  const from = starts[startLine - 1] + startColumn - 1;
  if (startLine > endLine || from >= (starts[startLine] ?? text.length + 1) || /[\uDC00-\uDFFF]/.test(text.charAt(from)))
    throw Error('阅读位置越界，请核对文件和行列号');
  const until = starts[endLine] ?? text.length;
  const page = { path, startLine, startColumn, totalLines: starts.length, next: null };
  const preview = args.endLine == null && args.startLine == null && text.length > limit
    ? { tailPreview: '中段已省略，仅预览文末 ' + Array.from(text.slice(-96)).slice(-40).join('') } : {};
  const flags = continued ? { continuedFromBookmark: true } : preview;
  const reserved = JSON.stringify({ name: 'desk_read', ok: true, result: '', ...flags, page: { ...page,
    next: { path, startLine: 999999, startColumn: 999999, endLine: 999999 } } }).length;
  if (reserved + 16 > limit) throw Error('路径过长，请单独读取此文件');
  let hi = Math.min(until, from + limit - reserved), lo = from;
  while (lo < hi) {
    const mid = Math.ceil((hi + lo) / 2);
    if (JSON.stringify(text.slice(from, mid)).length - 2 <= limit - reserved) lo = mid;
    else hi = mid - 1;
  }
  let to = lo;
  if (to < until) {
    if (/[\uDC00-\uDFFF]/.test(text.charAt(to)) || (text[to - 1] === '\r' && text[to] === '\n')) to--;
    const boundary = text.lastIndexOf('\n', to - 1) + 1;
    if (boundary > (from + to) / 2) to = boundary;
  }
  if (to < text.length) {
    let line = startLine;
    while (line < starts.length && starts[line] <= to) line++;
    page.next = { path, startLine: line, startColumn: to - starts[line - 1] + 1 };
    if (to < until && endLine < starts.length) page.next.endLine = endLine;
  }
  return { result: text.slice(from, to), page, from, to, flags, partial: to < until };
}

export function createDeskReading(desk, bookmarks = []) {
  const saved = new Map(mergeBookmarks(bookmarks).map(b => [b.path, b]));
  const recent = new Map(), seen = new Set(), reviewed = new Set();
  const counts = { deskReads: 0, repeatedPages: 0, explicitRereads: 0, repeatedInReview: 0,
    changedFiles: 0, autoContinued: 0, resumedReads: 0,
    manualContinued: 0, manualResumed: 0 };
  let repeatStreak = 0, backToReviewedPage = false;

  function advance() {
    repeatStreak = 0;
    backToReviewedPage = false;
    reviewed.clear();
  }

  function read(args, limit, options = {}) {
    const { text, version } = source(desk, args.path);
    const path = args.path.replaceAll('\\', '/').split('/').filter(p => p && p !== '.').join('/');
    const previous = recent.get(path) ?? saved.get(path);
    const requested = explicitRange(args);
    // page.next can point beyond a *completed* range. Only replay a range if it was split.
    const resume = options.autoContinue === true && args.reread !== true && previous?.version === version
      && previous.next && (!requested || (previous.range && JSON.stringify(previous.range) === JSON.stringify(requested)));
    let part;
    if (resume) {
      try { part = pageOf(text, path, previous.next, limit, true); }
      catch (err) {
        if (recent.has(path)) throw err;
        // A saved coordinate can be damaged even when the file itself is unchanged.
      }
    }
    const { result, page, from, to, flags, partial } = part ?? pageOf(text, path, args, limit);
    if (part) {
      counts.autoContinued++;
      if (!recent.has(path)) counts.resumedReads++;
    } else if (requested && args.reread !== true && previous?.version === version &&
        previous.next?.startLine === page.startLine && previous.next.startColumn === page.startColumn) {
      counts.manualContinued++;
      if (!recent.has(path)) counts.manualResumed++;
    }
    const key = JSON.stringify([path, version, from, to]);
    counts.deskReads++;
    if (previous && previous.version !== version) counts.changedFiles++;
    if (seen.has(key)) {
      counts.repeatedPages++;
      if (args.reread === true) counts.explicitRereads++;
      // A second pass through different pages is a review. Guard only when
      // this pass comes back to a page it has already covered.
      backToReviewedPage = reviewed.has(key);
      if (backToReviewedPage) counts.repeatedInReview++;
      reviewed.add(key);
      repeatStreak++;
    } else {
      seen.add(key);
      advance();
    }
    recent.delete(path);
    const range = partial && (requested || (part && previous.range));
    const mark = { ...page, version, ...(range && { range }) };
    recent.set(path, { ...mark, stamp: positionStamp(mark) });
    return { result, page, ...flags };
  }

  return {
    read, counts,
    restore(entries) {
      for (const mark of mergeBookmarks(entries)) saved.set(mark.path, mark);
    },
    get repeatStreak() { return repeatStreak; },
    get backToReviewedPage() { return backToReviewedPage; },
    advance,
    bookmarks: () => mergeBookmarks([...recent.values()]),
  };
}

export function mergeBookmarks(...groups) {
  const pages = new Map();
  for (const item of groups.filter(Array.isArray).flatMap(list => list.slice(-4))) {
    const { path, version, startLine, startColumn, next } = item || {};
    if (typeof path !== 'string' || !path || path.length > 300 || /[\x00-\x1f<>:|?*"]/.test(path)
        || !valid(startLine) || !valid(startColumn) || typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)) continue;
    if (next && (!valid(next.startLine) || !valid(next.startColumn)
        || next.startLine < startLine || (next.startLine === startLine && next.startColumn <= startColumn)
        || (next.endLine != null && (!valid(next.endLine) || next.endLine < next.startLine)))) continue;
    const mark = { path, version, startLine, startColumn, next: next ? { path,
      startLine: next.startLine, startColumn: next.startColumn, ...(valid(next.endLine) && { endLine: next.endLine }) } : null };
    if (item.stamp !== undefined) {
      const r = item.range;
      if (r && next && valid(r.startLine) && valid(r.startColumn) && r.startLine <= startLine &&
          (r.startLine < startLine || r.startColumn <= startColumn) &&
          (r.endLine == null || (valid(r.endLine) && r.endLine >= next.startLine))) {
        mark.range = { startLine: r.startLine, startColumn: r.startColumn, ...(r.endLine != null && { endLine: r.endLine }) };
      }
      if (positionStamp(mark) !== item.stamp) continue;
      mark.stamp = item.stamp;
    }
    pages.delete(path);
    pages.set(path, mark);
  }
  return [...pages.values()].slice(-4);
}

// One batch may jump to several places in one file. Unseen starts are
// separate from the latest confirmed bookmark kept for automatic continuation.
export function unseenStarts(...groups) {
  const pages = new Map();
  for (const group of groups.filter(Array.isArray)) {
    for (const item of group.slice(-5)) {
      const [b] = mergeBookmarks([item]);
      if (b?.stamp) pages.set(JSON.stringify([b.path, b.version, b.startLine, b.startColumn]), b);
    }
  }
  return [...pages.values()].slice(-5);
}

export function readingBrief(desk, items, unseen) {
  const confirmed = mergeBookmarks(items);
  const pending = unseenStarts(unseen);
  const versions = new Map();
  const lines = [...confirmed, ...pending].map(({ path, version, next, startLine, startColumn }, index) => {
    const file = JSON.stringify(path);
    if (!versions.has(path)) {
      try { versions.set(path, source(desk, path).version); }
      catch { versions.set(path, null); }
    }
    if (!versions.get(path)) return file + ' 当前无法核验，旧位置不可用。';
    if (versions.get(path) !== version) return file + ' 已变更，旧书签作废，请重新核对。';
    if (index >= confirmed.length) return file + ' 未变，正文未送达，从' + startLine + '行' + startColumn + '列开始，按需重读。';
    return file + ' 未变，上次返回从' + startLine + '行' + startColumn + '列开始的片段。'
      + (next ? '可续读 ' + JSON.stringify(next) : '片段到达文件末尾。');
  });
  return [...new Set(lines)].join('\n');
}
