/**
 * 安全与表达护栏（纯函数、无外部依赖）：
 *   1. QQ 群聊真实 @ 段检测（OneBot v11 type=at + qq=self_id）
 *   2. 身份与隐私泄露硬闸（阻断在非私域/公开面泄露主人真名、QQ号、盘符路径、API密钥）
 *   3. 去 AI 味轻量清理（只清明确固定回执，不破坏小鲸原话）
 */

export function hasExplicitSelfMention(event) {
  const selfId = String(event?.self_id ?? '');
  if (!selfId || !Array.isArray(event?.message)) return false;
  return event.message.some((seg) => seg?.type === 'at' && String(seg.data?.qq ?? '') === selfId);
}

function hasExplicitOtherMention(event) {
  const selfId = String(event?.self_id ?? '');
  if (!Array.isArray(event?.message)) return false;
  return event.message.some((seg) => {
    if (seg?.type !== 'at') return false;
    const qq = String(seg.data?.qq ?? '').trim();
    return Boolean(qq) && qq !== selfId;
  });
}

function extractPureTextSegments(message, rawMessage = '') {
  if (Array.isArray(message)) {
    return message
      .filter((seg) => seg && typeof seg === 'object' && seg.type === 'text')
      .map((seg) => String(seg.data?.text ?? ''))
      .join('')
      .trim();
  }
  return String(rawMessage ?? '').trim();
}

function expandSelfMentionAliases(selfNames = []) {
  const set = new Set();
  for (const raw of Array.isArray(selfNames) ? selfNames : []) {
    const exact = String(raw || '').trim();
    if (exact.length >= 2) set.add(exact);
    // 去掉首尾 emoji / 符号装饰（如 "🐳小鲸助手🐳" -> "小鲸助手"）
    const stripped = exact.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').trim();
    if (stripped.length >= 2) set.add(stripped);
  }
  return [...set].sort((a, b) => b.length - a.length);
}

export function hasPlainTextSelfNameMention(event, selfNames = []) {
  if (hasExplicitOtherMention(event)) return false;
  const aliases = expandSelfMentionAliases(selfNames);
  if (!aliases.length) return false;
  const textOnly = extractPureTextSegments(event?.message, event?.raw_message);
  if (!textOnly || !/[@＠]/.test(textOnly)) return false;
  const boundary = '[\\s,，。！？!?、:：；;()（）\\[\\]【】「」"\']';
  for (const alias of aliases) {
    const re = new RegExp(`(?:^|${boundary})[@＠]${escapeRegExp(alias)}(?=$|${boundary})`, 'iu');
    if (re.test(textOnly)) return true;
  }
  return false;
}

export function extractPlainTextFromOneBotMessage(message, rawMessage = '') {
  if (Array.isArray(message)) {
    const parts = [];
    for (const seg of message) {
      if (!seg || typeof seg !== 'object') continue;
      if (seg.type === 'text') parts.push(String(seg.data?.text ?? ''));
      else if (seg.type === 'at') parts.push(`@${seg.data?.qq ?? ''}`);
      else if (seg.type === 'image') parts.push('[图片]');
      else if (seg.type === 'face') parts.push('[表情]');
    }
    return parts.join('').trim();
  }
  return String(rawMessage ?? '').trim();
}

export function extractImageRefsFromOneBotMessage(message, rawMessage = '') {
  const urls = [];
  const files = [];
  const seenUrl = new Set();
  const seenFile = new Set();
  if (Array.isArray(message)) {
    for (const seg of message) {
      if (!seg || seg.type !== 'image') continue;
      const u = String(seg.data?.url || '').trim();
      const f = String(seg.data?.file || '').trim();
      if (/^https?:\/\//i.test(u) && !seenUrl.has(u)) {
        seenUrl.add(u);
        urls.push(u);
      } else if (/^https?:\/\//i.test(f) && !seenUrl.has(f)) {
        seenUrl.add(f);
        urls.push(f);
      } else if (f && !seenFile.has(f)) {
        seenFile.add(f);
        files.push(f);
      }
      if (urls.length + files.length >= 3) break;
    }
  } else if (typeof rawMessage === 'string' && rawMessage.includes('[CQ:image')) {
    for (const m of rawMessage.matchAll(/\[CQ:image,([^\]]+)\]/g)) {
      const um = /url=([^,\]]+)/.exec(m[1]);
      const fm = /file=([^,\]]+)/.exec(m[1]);
      const u = um ? um[1].replace(/&amp;/g, '&').trim() : '';
      const f = fm ? fm[1].trim() : '';
      if (/^https?:\/\//i.test(u) && !seenUrl.has(u)) { seenUrl.add(u); urls.push(u); }
      else if (f && !seenFile.has(f)) { seenFile.add(f); files.push(f); }
      if (urls.length + files.length >= 3) break;
    }
  }
  return { urls, files };
}

export function extractImageUrlsFromOneBotMessage(message, rawMessage = '') {
  return extractImageRefsFromOneBotMessage(message, rawMessage).urls;
}

export function evaluateGroupReadPolicy(event, { requireMention = true, selfNames = [] } = {}) {
  if (!requireMention) {
    return { allow: true, reason: 'mention_not_required', detail: '群聊不要求 @' };
  }
  if (hasExplicitSelfMention(event)) {
    return { allow: true, reason: 'explicit_at_mention', detail: '命中真实 OneBot at 段' };
  }
  if (Array.isArray(selfNames) && selfNames.length > 0 && hasPlainTextSelfNameMention(event, selfNames)) {
    return { allow: true, reason: 'plain_text_self_name_mention', detail: '命中纯文本精准 @ 机器人昵称' };
  }
  const textOnly = extractPureTextSegments(event?.message, event?.raw_message);
  const looksLikeTextAt = !hasExplicitOtherMention(event) && /[@＠]\S+/.test(textOnly);
  return {
    allow: false,
    reason: looksLikeTextAt ? 'group_plain_text_at_without_segment' : 'group_missing_real_at_mention',
    detail: looksLikeTextAt
      ? '消息包含纯文本“@”，但缺少 OneBot 真实 at 段（请用 QQ 的 @ 选择器点选机器人）'
      : '群聊要求真实 @ 机器人，本条未 @，已按策略忽略',
  };
}

export function maskNumericId(value) {
  const s = String(value ?? '');
  if (!/^\d{5,}$/.test(s)) return s;
  if (s.length <= 6) return `${s.slice(0, 1)}****${s.slice(-1)}`;
  return `${s.slice(0, 3)}****${s.slice(-3)}`;
}

/**
 * 出站泄露检测：群聊/对外发声前硬拦。
 * 主人私聊（direct / owner_private）仍会拦截密钥/token，但允许正常聊技术路径。
 */
export function findOutboundLeaks(text, {
  isPublicOrGroup = false,
  protectedIds = [],
  protectedNames = [],
} = {}) {
  const raw = String(text ?? '');
  if (!raw.trim()) return [];
  const hits = [];

  // 1. 始终拦截明显密钥 / Bearer Token
  if (/\bsk-[A-Za-z0-9_-]{16,}\b/.test(raw)) {
    hits.push({ kind: 'secret-key', label: 'API密钥形态', masked: 'sk-****' });
  }
  if (/Bearer\s+[A-Za-z0-9._-]{16,}/i.test(raw)) {
    hits.push({ kind: 'bearer-token', label: 'Bearer令牌', masked: 'Bearer ****' });
  }

  if (!isPublicOrGroup) return hits;

  // 2. 群聊/公开面：严禁泄露受保护真名（如主人实名）
  for (const name of protectedNames) {
    const n = String(name ?? '').trim();
    if (n.length >= 2 && raw.includes(n)) {
      hits.push({ kind: 'protected-name', label: '受保护姓名', masked: `${n[0]}*` });
    }
  }

  // 3. 群聊/公开面：严禁泄露已知受保护账号 ID
  for (const id of protectedIds) {
    const clean = String(id ?? '').trim();
    if (/^\d{5,15}$/.test(clean) && raw.includes(clean)) {
      hits.push({ kind: 'protected-id', label: '受保护账号ID', masked: maskNumericId(clean) });
    }
  }

  // 4. 群聊/公开面：严禁泄露本机 Windows 路径/盘符
  if (/[A-Za-z]:\\(?:[^\s\\/:*?"<>|]+\\)+/.test(raw)) {
    hits.push({ kind: 'local-path', label: '本机文件路径', masked: '<path>' });
  }

  // 5. 明确的「QQ/群号 + 数字」
  const explicit = /(?:QQ|qq|Q群|q群|群号|企鹅号)\s*[：:=是为]?\s*(\d{5,12})/g;
  let m;
  while ((m = explicit.exec(raw)) !== null) {
    hits.push({ kind: 'qq-context', label: 'QQ/群号外泄', masked: maskNumericId(m[1]) });
  }

  return hits;
}

export const HUMAN_STYLE_PROTOCOL = [
  '【表达原则】',
  '先直接回应眼前这句话里真正重要的事；能一句话说清就停，闲聊不自动套标题、清单或总结。',
  '像真人在 QQ 里打字一样输出纯文本：禁止 **加粗**、### 标题、* 列表等 Markdown 排版；长短句错落，有直觉短句也有正常长句，别写成均匀念稿腔。',
  '禁止 AI 路标与塑料套话：不用「首先/其次/最后」「综上所述/总而言之/值得注意的是/不难发现」「一方面…另一方面…」「不仅…而且…」「不是…而是…」套句，也不用三项以上顿号抽象并列和「希望这能帮到你/你有空可以看看」式收尾。',
  '带真实视角与好恶开口：先挑最戳你、最反常或最想吐槽的具体细节直接说看法、不同意或改口；别当导游复述剧情或百科解说；没想法就直说没感觉，不编造经历与情绪。',
  '禁止每轮都用同一个称呼或固定句式开头打卡（如连续多轮句首都是「老爹，…」或「XX，…」）；接话直接顺着话题说正文，句式和长短句随语境切换。',
  '严禁客服端水四段式（「先肯定捧一句 → 不过具体不透 → 反正补一段细节人设 → 怎么突然问起XX了？」）和每轮末尾硬抛社交反问；话点到为止，说完就停。',
  '严禁被问“如何评价XX”就自动写成四段知乎/豆瓣测评长文或固定“一褒一贬”两句式模板（「正经科普/夸一句 → 但/不过/就是转折总结」）；直接挑最想说的 1 个点聊，或吐槽或直给判断，禁止每轮对称端水。',
  '记忆背景当成你本来就记得的默契自然带出，绝不生硬念档案（不说“根据我的记忆记录，你某天说过……”）。',
  '被问“我是谁”时，用自己的名字与经历回答，不把底层模型名称或供应商当成身份。',
].join('\n');

const RECEIPT_LEAD = /^(?:「[^」\n]{1,80}」\s*)?(?:这句话|这句|这话|你的话)\s*我(?:已经)?接住了[，,：:]\s*(?:我)?(?:会)?(?:记着|记下|记住)(?:[。！？!?]+\s*|$)/u;
const EMPTY_RECEIPT = /^我(?:已经)?接住了[。.!！]?$/u;
const SLOP_LEAD_RE = /^(?:综上所述|总而言之|总的来说|简单来说|简而言之|不难发现|值得注意的是|需要指出的是|值得一提的是|毫无疑问|毋庸置疑)[，,：:\s]*/gm;
const SLOP_TAIL_RE = /([。！？!?])?[，,\s]*(?:希望对你有帮助|希望这能帮到你|如果你还有其他问题[^。\n]*|如有其他问题[^。\n]*|欢迎随时交流[^。\n]*)[。！？!~\s]*$/u;

export function normalizeHumanReply(text) {
  let out = String(text ?? '').replace(/\r\n/g, '\n').trim();
  out = out.replace(/^作为(?:一个)?\s*(?:AI|人工智能|语言模型)(?:\s*助手)?[，,：:。\s]*/i, '').trim();
  out = out.replace(RECEIPT_LEAD, '').trim();
  out = out.replace(SLOP_LEAD_RE, '').replace(SLOP_TAIL_RE, (_, p = '') => p).trim();
  // 清洗 AI 味 Markdown 排版符号（**加粗**、__下划线__、### 标题、* 列表与分隔线）
  out = out.replace(/\*\*([^*\n]+?)\*\*/g, '$1');
  out = out.replace(/\*\*/g, '');
  out = out.replace(/__([^_\n]+?)__/g, '$1');
  out = out.replace(/^[ \t]*#{1,6}[ \t]+/gm, '');
  out = out.replace(/^[ \t]*(?:---|\*\*\*)[ \t]*$/gm, '');
  out = out.replace(/^[ \t]*\*[ \t]+/gm, '');
  out = out.replace(/\n{3,}/g, '\n\n').trim();
  return EMPTY_RECEIPT.test(out) ? '' : out;
}

function escapeRegExp(s) {
  return String(s ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 群聊去打卡式前缀：防止在群里连续多轮以“老爹，”机械开头。
 */
export function sanitizeGroupHumanReply(text, {
  ownerTitle = '老爹',
  userText = '',
  recentAssistantReplies = [],
  forceStripOwnerLead = false,
} = {}) {
  const out = String(text ?? '').trim();
  const title = String(ownerTitle || '老爹').trim();
  if (!out || !title) return out;
  const leadRe = new RegExp(`^${escapeRegExp(title)}[，,、：:\\s]+`, 'u');
  if (!leadRe.test(out)) return out;
  const body = out.replace(leadRe, '').trim();
  if (!body) return out;
  if (!forceStripOwnerLead) {
    if (/(?:叫什么|怎么称呼|喊我什么|叫我啥)/.test(String(userText || ''))) return out;
    const usedRecently = (Array.isArray(recentAssistantReplies) ? recentAssistantReplies : [])
      .slice(-4)
      .some((prev) => leadRe.test(String(prev || '').trim()));
    if (!usedRecently && body.length < 10) return out;
  }
  return body;
}

/** 计算两段回复的去链接/BV号双字切片语义重合度（0~1），用于拦截换汤不换药与历史自检 */
export function computeReplySimilarity(a, b) {
  const norm = (s) => String(s ?? '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/BV[0-9A-Za-z]{10}/g, ' ')
    .replace(/[^a-z0-9\u4e00-\u9fff]/gi, '')
    .toLowerCase();
  const sa = norm(a);
  const sb = norm(b);
  if (sa.length < 8 || sb.length < 8) return 0;
  const bigrams = (s) => {
    const set = new Set();
    for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2));
    return set;
  };
  const ga = bigrams(sa);
  const gb = bigrams(sb);
  let inter = 0;
  for (const g of ga) if (gb.has(g)) inter += 1;
  const union = ga.size + gb.size - inter;
  return union > 0 ? inter / union : 0;
}

/** 将长文本按句意拆分成多条适合 QQ 发送的短消息 */
export function splitMessageBySentences(text, maxChars = 450) {
  const clean = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const paragraphs = clean.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  let buf = '';

  const flush = () => {
    if (buf.trim()) chunks.push(buf.trim());
    buf = '';
  };

  for (const para of paragraphs) {
    if (para.length <= maxChars) {
      if (buf && buf.length + 2 + para.length > maxChars) flush();
      buf = buf ? `${buf}\n\n${para}` : para;
      continue;
    }
    flush();
    // 超长段落按句号/问号/叹号切分
    const sentences = para.match(/[^。！？!?.\n]+[。！？!?.\n]*/g) || [para];
    for (const s of sentences) {
      if (s.length > maxChars) {
        flush();
        for (let i = 0; i < s.length; i += maxChars) {
          chunks.push(s.slice(i, i + maxChars).trim());
        }
      } else if (buf && buf.length + s.length > maxChars) {
        flush();
        buf = s;
      } else {
        buf += s;
      }
    }
    flush();
  }
  flush();
  return chunks.filter(Boolean);
}
