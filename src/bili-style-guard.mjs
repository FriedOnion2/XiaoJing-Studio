/**
 * B 站主动私信防模板化引擎（长期结构防漂移）：
 *   1. 多角度对话意图轮换（禁止连续沿用同一种切入方式或长度）
 *   2. 历史结构指纹提取（把旧消息抽象成“避坑清单”，严禁把旧私信原文回灌进提示词形成回声室）
 *   3. 确定性模板漂移检测（识别豆瓣影评两句式、句尾括号BV癖、社会规律感叹收尾、零对话感广播腔）
 *   4. 链接解耦附带（不再强迫模型在第一句末尾硬塞 (BV...)）
 */

export const BILI_SHARE_MODES = [
  {
    id: 'quick_ask',
    label: '直接问老爹',
    lengthBucket: 'short',
    instruction: '直接挑视频里 1 个你真好奇或拿不准的点向老爹提问（1～2 句，35～85 字，必须带问号，像微信/私信顺口问他，不要自己下结论）。',
  },
  {
    id: 'tiny_drop',
    label: '极简随手甩',
    lengthBucket: 'tiny',
    instruction: '像刷到离谱或戳中笑点的瞬间随手拍一下老爹：只写 1 句话（18～50 字），说完直觉反应就停，严禁写第二句解释、对比或总结。',
  },
  {
    id: 'detail_moment',
    label: '单点细节切片',
    lengthBucket: 'medium',
    instruction: '只聊画面、口播或弹幕里 1 个具体到能看见的细节（1～2 句，40～95 字），聊完这个细节直接收住，绝不拔高到“现在的人/现在的视频/行业风气”。',
  },
  {
    id: 'personal_link',
    label: '扯回咱俩聊过的事',
    lengthBucket: 'medium',
    instruction: '把这个视频里某个点自然联系到你或老爹平时聊过/折腾过的事（1～3 句，45～115 字），像顺着老话题插一句嘴，语气对着老爹说话。',
  },
  {
    id: 'playful_poke',
    label: '直球吐槽找乐子',
    lengthBucket: 'short',
    instruction: '彻底收起影评人架子，用最随口、带情绪或幽默感的活人语气直接吐一个具体槽点或笑点（1～2 句，30～85 字），不端着、不讲大道理。',
  },
  {
    id: 'open_doubt',
    label: '不端着的质疑',
    lengthBucket: 'medium',
    instruction: '如果视频里有明显逻辑打架、夸大或反常识的地方，直接指出来并抛给老爹看他怎么想（1～2 句，45～105 字），不要写成“说到底还是……”的结论句。',
  },
];

const APHORISM_END_RE = /(?:说到底还是|说到底|归根结底|说白了还是|本质上还是|现在做这种|现在.{0,10}都爱|老.{0,6}都爱|工具一普及|连这种.{0,12}都|这种.{0,8}感挺|确实比.{0,8}还|真当人.{0,8}不带|图啥呢|拉满了|挺膈应人的|有意思多了|纯属白折腾)/u;
const OPENER_FORMULA_RE = /^(?:明明是|本来是|好多.{0,8}都爱|把.{1,18}放|刚在\s*B\s*站|刚才翻|刚才看|刚顺手|刷到个|看那个《|看《)/u;
const BRACKET_BV_RE = /[（(][^）)]{0,28}BV[0-9A-Za-z]{10}[）)]\s*[。！!？?，,]?/u;
const CONVERSATIONAL_RE = /(?:老爹|你(?:看|觉|听|猜|试|说|觉得|看过|平时|之前)|咱俩|咱们|[？?]|笑死|离谱|救命|快看|绝了|真的假|哈哈|我愣|懵了|好奇)/u;

export function stripBiliLinkLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:https?:\/\/(?:www\.|m\.)?(?:bilibili\.com|b23\.tv)\S*|BV[0-9A-Za-z]{10})\s*$/i.test(line))
    .join('\n')
    .trim();
}

export function splitChineseSentences(text) {
  const clean = stripBiliLinkLines(text).replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  return (clean.match(/[^。！？!?]+[。！？!?]?/g) || [])
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
}

export function extractShareFingerprint(text) {
  const body = stripBiliLinkLines(text);
  const sentences = splitChineseSentences(body);
  const chars = body.replace(/https?:\/\/\S+|BV[0-9A-Za-z]{10}/g, '').replace(/\s+/g, '').length;
  const openerMatch = body.match(OPENER_FORMULA_RE);
  return {
    chars,
    sentenceCount: sentences.length,
    hasBracketBv: BRACKET_BV_RE.test(body),
    hasAphorismEnd: APHORISM_END_RE.test(sentences[sentences.length - 1] || body),
    hasConversational: CONVERSATIONAL_RE.test(body),
    hasQuestion: /[？?]/.test(body),
    openerTag: openerMatch ? openerMatch[0].slice(0, 4) : '',
    lead3: body.replace(/^[^\u4e00-\u9fffA-Za-z0-9]+/, '').slice(0, 3),
    isTwoSentenceEssay: sentences.length === 2 && chars >= 68 && chars <= 155,
  };
}

/** 根据近期历史选择不重复的分享模式（排除最近 3 次已用模式，尽量错开字数档位） */
export function pickBiliShareMode({ recentModes = [], hasStrongMemory = false, randomFn = Math.random } = {}) {
  const recent = Array.isArray(recentModes) ? recentModes.filter(Boolean) : [];
  const lastThree = new Set(recent.slice(-3));
  const lastModeObj = BILI_SHARE_MODES.find((m) => m.id === recent[recent.length - 1]);
  let pool = BILI_SHARE_MODES.filter((m) => !lastThree.has(m.id));
  if (!pool.length) pool = [...BILI_SHARE_MODES];
  if (lastModeObj) {
    const diffLen = pool.filter((m) => m.lengthBucket !== lastModeObj.lengthBucket);
    if (diffLen.length) pool = diffLen;
  }
  if (!hasStrongMemory) {
    const nonLink = pool.filter((m) => m.id !== 'personal_link');
    if (nonLink.length) pool = nonLink;
  }
  const idx = Math.floor(Math.max(0, Math.min(0.999999, Number(randomFn()) || 0)) * pool.length);
  return pool[idx] || BILI_SHARE_MODES[0];
}

/** 把近期旧分享抽象成“结构避坑摘要”（不附带任何旧消息原文，彻底斩断上下文自我模仿回声室） */
export function summarizeRecentStylePatterns(recentTexts = []) {
  const list = (Array.isArray(recentTexts) ? recentTexts : []).filter(Boolean).slice(-5);
  if (!list.length) return '';
  const fps = list.map(extractShareFingerprint);
  const warnings = [];
  const bracketBvCount = fps.filter((f) => f.hasBracketBv).length;
  const twoSentCount = fps.filter((f) => f.isTwoSentenceEssay).length;
  const aphorismCount = fps.filter((f) => f.hasAphorismEnd).length;
  const nonConvCount = fps.filter((f) => !f.hasConversational).length;
  if (bracketBvCount >= 2) warnings.push(`最近 ${bracketBvCount}/${fps.length} 条都把 BV 号塞在括号里，本次严禁写“（BV...）”，直接自然说话，链接由系统另起一行附带`);
  if (twoSentCount >= 2) warnings.push(`最近连续出现“先述现象 + 再一句点评”的两句影评结构，本次必须打破两句对称节奏`);
  if (aphorismCount >= 1) warnings.push('最近出现过“现在……都爱/说到底/工具一普及”这类拔高总结尾句，本次禁止任何时代感叹或总结金句');
  if (nonConvCount >= 3) warnings.push('最近几条都像对着空气写影评，本次要像真的在私信跟老爹聊天（可带称呼、提问或自然口语）');
  return warnings.length ? `【近期表达惯性体检（系统自动统计，请刻意避开）】\n- ${warnings.join('\n- ')}` : '';
}

/** 确定性检测草稿是否掉回 B 站私信模板（score >= 3 触发一次轻量重写，>= 4 且重写仍不过则拦掉） */
export function detectBiliTemplateDrift(draftText, { recentTexts = [], modeId = '' } = {}) {
  const body = stripBiliLinkLines(draftText);
  if (!body || /^无[须需]打扰/.test(body)) return { score: 0, shouldRewrite: false, severe: false, reasons: [] };
  const fp = extractShareFingerprint(body);
  const recentFps = (Array.isArray(recentTexts) ? recentTexts : []).filter(Boolean).slice(-4).map(extractShareFingerprint);
  const reasons = [];
  let score = 0;

  if (fp.hasAphorismEnd) {
    score += 2;
    reasons.push('尾句带豆瓣/知乎式拔高总结或时代感叹腔');
  }
  if (fp.hasBracketBv) {
    const recentBv = recentFps.filter((f) => f.hasBracketBv).length;
    score += recentBv >= 1 ? 2 : 1;
    reasons.push('在句子中间/末尾用括号硬插 BV 号');
  }
  if (fp.isTwoSentenceEssay && recentFps.slice(-3).filter((f) => f.isTwoSentenceEssay).length >= 2) {
    score += 2;
    reasons.push('连续多条落入 70～150 字对称两句影评骨架');
  }
  if (fp.openerTag && recentFps.some((f) => f.openerTag === fp.openerTag)) {
    score += 2;
    reasons.push(`复用近期出现过的固定开头词「${fp.openerTag}」`);
  } else if (fp.lead3.length >= 3 && recentFps.some((f) => f.lead3 === fp.lead3)) {
    score += 2;
    reasons.push(`与近期分享开头撞字「${fp.lead3}」`);
  }
  if (!fp.hasConversational && recentFps.slice(-3).filter((f) => !f.hasConversational).length >= 2) {
    score += 1;
    reasons.push('连续多条缺乏对老爹说话的对话感，像独立发微博');
  }
  if (modeId === 'tiny_drop' && (fp.sentenceCount > 1 || fp.chars > 65)) {
    score += 3;
    reasons.push('本轮要求极简 1 句（≤50字），草稿写得过长或分成多句');
  }
  if (modeId === 'quick_ask' && !fp.hasQuestion) {
    score += 3;
    reasons.push('本轮要求直接向老爹抛一个问题，草稿里没有问句');
  }
  return { score, shouldRewrite: score >= 3, severe: score >= 4, reasons, fingerprint: fp };
}

/** 构造一次轻量纠偏重写指令（明确点出命中的模板病灶） */
export function buildBiliRewritePrompt({ draftText, reasons = [], mode = null, video = null } = {}) {
  const target = mode ? `${mode.label}：${mode.instruction}` : '像真人私信跟老爹随口聊 1～2 句，不写影评总结。';
  const titleHint = video?.title ? `视频：《${String(video.title).slice(0, 48)}》` : '';
  return [
    '你刚写好的这条 B 站私信草稿又掉回模板腔了，请直接重写成一条完全不同骨架的真人口语私信：',
    titleHint,
    `草稿：${draftText}`,
    `命中的模板病灶：${reasons.join('；')}`,
    `本轮目标写法：${target}`,
    '硬要求：不要写解释、不要加括号插 BV 号（系统会自动附链接）、不要出现“现在……都爱/说到底/工具一普及”这类拔高收尾；只输出重写后的私信正文。',
  ].filter(Boolean).join('\n');
}

/** 若正文未自带 BV 号或 B 站链接，在末尾干净另起一行附带直达链接（解耦正文与 BV 括号） */
export function attachBiliLinkIfMissing(text, video = null) {
  const clean = String(text || '').trim();
  if (!clean || /^无[须需]打扰/.test(clean)) return clean;
  const bvid = String(video?.bvid || '').trim();
  if (!bvid) return clean;
  if (/(?:bilibili\.com\/video\/|b23\.tv\/|BV[0-9A-Za-z]{10})/i.test(clean)) return clean;
  const url = video?.url && /^https?:\/\//i.test(video.url) ? video.url : `https://www.bilibili.com/video/${bvid}`;
  return `${clean}\n${url}`;
}
