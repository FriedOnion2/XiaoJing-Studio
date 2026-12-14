/**
 * 记忆双层图谱的实体与三元组抽取器（零外部依赖）。
 *
 * 两种模式：
 *   1. 启发式零成本抽取（extractHeuristicGraph）：写入或补全时即可运行，提取书名号/专有名词/
 *      英文术语/标签以及中英括号别名对，严格过滤代词与聊天废词；
 *   2. 离线 LLM OpenIE 抽取（extractGraphWithLlm）：仅在睡眠期复用本机 memory_llm（如 8097 14B）
 *      抽出紧凑 (主体, 关系, 客体) 三元组，绝不在在线聊天召回阶段调用。
 */

const STOP_ENTITIES = new Set([
  '老爹', '小鲸', '对方', '主人', '群友', '我们', '你们', '他们', '自己', '大家', '有人',
  '这个', '那个', '这些', '那些', '这里', '那里', '什么', '怎么', '为什么', '哪里', '哪个',
  '今天', '昨天', '明天', '后天', '今晚', '昨晚', '今早', '刚才', '最近', '现在', '以前', '以后', '当时', '目前',
  '时候', '东西', '事情', '问题', '方法', '内容', '信息', '结果', '方面', '部分', '情况', '细节', '原因', '思路',
  '对话记录', 'qq私聊', 'qq群聊', '自由探索', '知识卡片', '维基百科', '自由的百科全书', '历史记录', '主动分享',
  '老爹说', '我回', '原话', '一手', '外源', '提炼', '总结', '记录', '测试', '参考', '资料', '链接', '文章', '视频',
  '一下', '一个', '一些', '一样', '一直', '没有', '可以', '已经', '就是', '还是', '但是', '因为', '所以', '如果',
  '然后', '觉得', '感觉', '知道', '看到', '提到', '发现', '意思', '不错', '确实', '真的', '非常', '比较', '其实',
  '可能', '应该', '需要', '开始', '完成', '继续', '进行', '使用', '通过', '关于', '以及', '或者', '而且', '不过',
  'qq', 'bili', 'bili_dm', 'bilibili', 'owner', 'initial', 'self', 'autonomous', 'local-summary', '记忆提炼',
  'wiki', 'wikipedia', 'blog', 'github', 'arxiv', 'nature', 'bangumi', 'ddg', 'bing', 'youtube', 'twitter', 'reddit',
  '自主唤醒私信老爹', '小鲸自我复盘沉淀', '逛 b 站并在 b 站私信分享给老爹', '逛b站并在b站私信分享给老爹',
  '小鲸一号机', '🐳小鲸一号机🐳', '模型', 'ai', '中国', '日本', '美国', '自然', '科学', '技术', '系统', '功能', '项目', '研究',
  'video', 'thought', 'emotion', 'human_verify', 'self-evolution', 'the', 'windows', 'linux', 'mount', 'cto',
  '收到', '收到了', '老爹帮我点过验证', '老爹验证', '老爹帮我验证并读完', '谁在招人', '虚拟', '看图', '看不懂',
  '来源', '核心', '主题', '正文要点', '背景', '结论', '建议', '备注', '说明', 'reflection', 'human',
  'guy', 'live', 'star', 'stars', 'server', 'servers', 'model', 'models', 'term', 'memo', 'data', 'page', 'note',
  'this', 'that', 'these', 'those', 'with', 'from', 'about', 'into', 'have', 'been', 'were', 'they', 'their',
  'http', 'https', 'www', 'com', 'org', 'net', 'html', 'json', 'true', 'false', 'null', 'memory', 'summary',
]);

const TITLE_BOILERPLATE_RE = /^(?:自由探索[:：]\s*|逛\s*b\s*站[^：:]*[:：]?\s*|qq私聊[^：:]*|qq群聊[^：:]*|群聊\([^)]*\)[^：:]*|对话记录[^：:]*|知识卡片[:：]?\s*|自主唤醒私信老爹[:：]?\s*|小鲸自我复盘沉淀[:：]?\s*)/i;
const PURE_DATE_OR_NUM_RE = /^(?:\d+(?:[-/.:年 月日时分秒万千百亿%]+)?\d*|v?\d+(?:\.\d+)+)$/i;
const URL_LIKE_RE = /^https?:\/\/|www\.|\.(?:com|org|net|cn|io|md|js|mjs|json|png|jpg|gif)$/i;
const NOISE_LABEL_RE = /^(?:群聊\(|🐳|整合\d+轮|聊一聊|清除页面缓存|简体|繁体|编辑|导航|跳转)/i;
export const OPAQUE_ID_RE = /^(?:bv[0-9a-z]{8,14}|arxiv:\d{4}\.\d{4,5}(?:v\d+)?|mem-[a-z0-9-]+|evt-[a-z0-9-]+)$/i;

const ISSUE_SUFFIX_RE = /\s*[（(]\s*第?\s*\d+\s*期.*$/u;
const PLURAL_PROTECT_RE = /(?:ss|us|is|os|as|ics|news|series|species|linux|windows|macos|postgres|redis)$/i;

export function normalizeEntityLabel(raw) {
  let s = String(raw ?? '')
    .normalize('NFKC')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/^[\s《》「」『』【】\[\]()（）"'`·•\-—_:：,，.。!?！？]+/, '')
    .replace(/[\s《》「」『』【】\[\]()（）"'`·•\-—_:：,，.。!?！？]+$/, '')
    .replace(ISSUE_SUFFIX_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  // 统一英文词组中的下划线为空格（如 Humpback_whale -> Humpback whale），保留纯标识符与短横线术语
  if (/^[A-Za-z][A-Za-z0-9_ ]{2,}$/.test(s) && s.includes('_') && !/^bili_|^human_|^self_|^qq_/i.test(s)) {
    s = s.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
  }
  // 去除不配对的尾括号碎片（如 "科技爱好者周刊(第 421 期" 截断残留）
  if (s.includes('(') && !s.includes(')')) s = s.slice(0, s.indexOf('(')).trim();
  if (s.includes('（') && !s.includes('）')) s = s.slice(0, s.indexOf('（')).trim();
  s = s.replace(/\s*(?:知识卡片|维基百科|词条|简介|总榜|小卡片)$/u, '').trim();
  return s;
}

export function toEntityKey(label) {
  let k = normalizeEntityLabel(label).toLowerCase();
  // 轻量英文复数归一（Models -> model, Servers -> server, Projects -> project），避开专名与不规则后缀
  if (/^[a-z][a-z0-9 \-]{3,24}$/.test(k) && !k.includes(' ') && k.endsWith('s') && !PLURAL_PROTECT_RE.test(k)) {
    if (k.endsWith('ies') && k.length >= 6) k = `${k.slice(0, -3)}y`;
    else if (!k.endsWith('es') || /(?:ses|xes|zes|ches|shes)$/.test(k)) k = k.slice(0, -1);
  }
  return k;
}

export function isValidEntity(raw) {
  const label = normalizeEntityLabel(raw);
  if (!label) return false;
  const key = label.toLowerCase();
  if (STOP_ENTITIES.has(key)) return false;
  if (URL_LIKE_RE.test(key) || PURE_DATE_OR_NUM_RE.test(key) || NOISE_LABEL_RE.test(label)) return false;
  if (/\p{Extended_Pictographic}/u.test(label)) return false;
  const hasCjk = /[\u4e00-\u9fff]/.test(label);
  const len = label.length;
  if (hasCjk) {
    if (len < 2 || len > 16) return false;
    if (/^[的我你他她它这那在有是和与及或也就都还把被让给向从到对]/u.test(label) && len <= 3) return false;
  } else {
    if (len < 3 || len > 28) return false;
    if (!/[a-z]/i.test(label)) return false;
  }
  if ((label.match(/\s/g) || []).length > 3) return false;
  return true;
}

function addEntity(map, raw, weight = 1.0) {
  const label = normalizeEntityLabel(raw);
  if (!isValidEntity(label)) return null;
  const key = toEntityKey(label);
  if (!key || STOP_ENTITIES.has(key)) return null;
  const prev = map.get(key);
  if (!prev || weight > prev.weight) {
    map.set(key, { key, label: prev?.label?.length >= label.length ? prev.label : label, weight });
  }
  return key;
}

/** 零 LLM 成本启发式抽取：标签、标题主题、书名号/引号专名、英文术语、括号中英别名对 */
export function extractHeuristicGraph({ title = '', text = '', quote = '', tags = [] } = {}) {
  const entities = new Map();
  const triples = [];
  const tripleSeen = new Set();

  const pushTriple = (sRaw, relRaw, oRaw, weight = 1.0) => {
    const sk = addEntity(entities, sRaw, 1.05);
    const ok = addEntity(entities, oRaw, 1.05);
    if (!sk || !ok || sk === ok) return;
    const rel = normalizeEntityLabel(relRaw).slice(0, 16) || '相关';
    const sig = `${sk}|${rel}|${ok}`;
    if (tripleSeen.has(sig)) return;
    tripleSeen.add(sig);
    triples.push({ srcKey: sk, dstKey: ok, relation: rel, weight });
  };

  for (const tag of (Array.isArray(tags) ? tags : [])) addEntity(entities, tag, 1.25);

  const cleanTitle = String(title ?? '').replace(TITLE_BOILERPLATE_RE, '').trim();
  if (cleanTitle) {
    for (const part of cleanTitle.split(/[|｜/／、·\-—:：]+/)) addEntity(entities, part, 1.3);
  }

  const combined = `${title || ''}\n${text || ''}\n${quote || ''}`.slice(0, 2200);

  // 1. 书名号/引号/方括号专名
  for (const m of combined.matchAll(/[《「『【]([^《》「」『』【】\n]{2,24})[》」』】]/g)) {
    const inner = m[1].replace(/^(?:自由探索|知识卡片|长期锚点|老爹画像|未完待续)[:：·\s]*/u, '');
    if (inner.includes('：') || inner.includes(':')) {
      for (const seg of inner.split(/[:：]/)) addEntity(entities, seg, 1.15);
    } else {
      addEntity(entities, inner, 1.15);
    }
  }

  // 2. 括号中英别名/缩写对：如 "个性化 PageRank（PPR）"、"雅马哈（Yamaha）"、"术力口（Vocaloid）"
  const aliasRe = /([\u4e00-\u9fffA-Za-z][\u4e00-\u9fffA-Za-z0-9\-_ ]{1,16})[（(]([\u4e00-\u9fffA-Za-z][\u4e00-\u9fffA-Za-z0-9\-_ ]{1,22})[）)]/g;
  for (const m of combined.matchAll(aliasRe)) {
    const left = normalizeEntityLabel(m[1]).replace(/^.*?[，,。！？；\s]/, '').trim();
    const right = normalizeEntityLabel(m[2]);
    if (isValidEntity(left) && isValidEntity(right) && left.toLowerCase() !== right.toLowerCase()) {
      pushTriple(left, '别名', right, 1.1);
    }
  }

  // 3. 英文/技术专名与标识（HippoRAG、Vocaloid、BGE-M3、BV号、arXiv号等）
  for (const m of combined.matchAll(/\b(?:arXiv:\d{4}\.\d{4,5}(?:v\d+)?|BV[0-9A-Za-z]{8,14}|[A-Z][A-Za-z0-9\-_]{1,22}(?:\s+\d{1,2})?|[a-z]+-[a-z0-9\-]{2,20})\b/g)) {
    addEntity(entities, m[0], 1.1);
  }

  // 4. 条目化名词定义（如 "·术曲："、"①虚拟歌手："）
  for (const m of combined.matchAll(/(?:^|[\n·•①②③④⑤⑥⑦⑧⑨⑩]\s*)([\u4e00-\u9fffA-Za-z]{2,10})[:：]/g)) {
    addEntity(entities, m[1], 1.1);
  }

  const entityList = [...entities.values()]
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 12);
  const keptKeys = new Set(entityList.map((e) => e.key));
  return {
    entities: entityList,
    triples: triples.filter((t) => keptKeys.has(t.srcKey) && keptKeys.has(t.dstKey)).slice(0, 8),
    source: 'heuristic',
  };
}

function parseJsonObjectLoose(raw) {
  const s = String(raw ?? '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  const body = fenced ? fenced[1].trim() : s;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(body.slice(start, end + 1)); } catch { return null; }
}

/** 离线 LLM OpenIE 抽取（复用睡眠期 memory_llm，失败自动降级回启发式结果） */
export async function extractGraphWithLlm(llmEngine, { title = '', text = '', quote = '', tags = [] } = {}) {
  const base = extractHeuristicGraph({ title, text, quote, tags });
  if (!llmEngine?.chat) return base;
  const snippet = [title && `标题：${title}`, text && `内容：${String(text).slice(0, 600)}`, quote && `原话：${String(quote).slice(0, 160)}`]
    .filter(Boolean).join('\n');
  if (snippet.length < 18) return base;

  const prompt = [
    '从下面这段中文记忆中抽取核心实体（专有名词、人物/角色、作品、技术概念、地点、长期偏好）和最多 5 条关系三元组。',
    '严格只输出 JSON：{"entities":["实体1","实体2"],"triples":[["主体","关系","客体"]]}',
    '规则：不要抽代词/时间词/泛词（如老爹、小鲸、这个、今天、内容、问题）；实体尽量简短（2~14字）；没有明确关系则 triples 为空数组。',
    '',
    snippet,
  ].join('\n');

  try {
    const res = await llmEngine.chat({
      channel: 'autonomous',
      role: 'memory_llm',
      system: '你是严谨的知识图谱信息抽取器，只输出合法 JSON，不输出解释文字。',
      messages: [{ role: 'user', content: prompt }],
      stream: false,
    });
    const parsed = parseJsonObjectLoose(res?.text || '');
    if (!parsed || typeof parsed !== 'object') return base;

    const entityMap = new Map(base.entities.map((e) => [e.key, { ...e }]));
    const tripleMap = new Map(base.triples.map((t) => [`${t.srcKey}|${t.relation}|${t.dstKey}`, { ...t }]));

    if (Array.isArray(parsed.entities)) {
      for (const raw of parsed.entities.slice(0, 10)) addEntity(entityMap, raw, 1.35);
    }
    if (Array.isArray(parsed.triples)) {
      for (const tri of parsed.triples.slice(0, 6)) {
        if (!Array.isArray(tri) || tri.length < 3) continue;
        const sk = addEntity(entityMap, tri[0], 1.4);
        const ok = addEntity(entityMap, tri[2], 1.4);
        const rel = normalizeEntityLabel(tri[1]).slice(0, 16);
        if (!sk || !ok || sk === ok || !rel) continue;
        const sig = `${sk}|${rel}|${ok}`;
        tripleMap.set(sig, { srcKey: sk, dstKey: ok, relation: rel, weight: 1.25 });
      }
    }

    const entityList = [...entityMap.values()].sort((a, b) => b.weight - a.weight).slice(0, 14);
    const kept = new Set(entityList.map((e) => e.key));
    return {
      entities: entityList,
      triples: [...tripleMap.values()].filter((t) => kept.has(t.srcKey) && kept.has(t.dstKey)).slice(0, 8),
      source: 'llm',
    };
  } catch {
    return base;
  }
}
