/**
 * 连续 PAD 情感核心 3.0（正负平衡 14 维真实人类情绪 + 哄好顺毛机制 + Homeostasis 回归）
 * 正向(5): 雀跃开心 / 开心 / 小骄傲 / 好奇兴奋 / 害羞
 * 中性(4): 轻松 / 专注干练 / 安静琢磨 / 迷糊犯困
 * 负面(5): 生闷气 / 炸毛烦躁 / 沮丧低落 / 吃醋酸溜溜 / 心疼委屈
 */

export const PAD_BASELINE = Object.freeze({ p: 0.22, a: 0.44, d: 0.56 });
export const PAD_BOUNDS = Object.freeze({
  p: [-0.85, 1.0],
  a: [0.08, 1.0],
  d: [0.10, 1.0],
});
export const DRIVES_BASELINE = Object.freeze({
  curiosity: 0.62,
  social: 0.52,
  reflection: 0.40,
  mastery: 0.50,
});
export const NEGATIVE_MOODS = new Set(['生闷气', '炸毛烦躁', '沮丧低落', '吃醋酸溜溜', '心疼委屈']);

const HALF_LIFE_MS = 5 * 3600 * 1000; // 5 小时半衰期
const TAU_MS = HALF_LIFE_MS / Math.LN2;
const MAX_DT_MS = 72 * 3600 * 1000;
export const MIN_MOOD_HOLD_MS = 4 * 60 * 1000;

export function clamp(val, min, max, fallback = min) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Number(n.toFixed(4))));
}

export function sanitizePad(pad) {
  return {
    p: clamp(pad?.p, PAD_BOUNDS.p[0], PAD_BOUNDS.p[1], PAD_BASELINE.p),
    a: clamp(pad?.a, PAD_BOUNDS.a[0], PAD_BOUNDS.a[1], PAD_BASELINE.a),
    d: clamp(pad?.d, PAD_BOUNDS.d[0], PAD_BOUNDS.d[1], PAD_BASELINE.d),
  };
}

export function decayTowardBaseline(current, baseline, dtMs, min, max, tauMs = TAU_MS) {
  const cur = clamp(current, min, max, baseline);
  const safeDt = Number.isFinite(dtMs) && dtMs > 0 ? Math.min(dtMs, MAX_DT_MS) : 0;
  if (safeDt === 0) return cur;
  const decay = Math.exp(-safeDt / tauMs);
  return clamp(baseline + (cur - baseline) * decay, min, max, baseline);
}

export function applyPadStep(pad, delta = {}, dtMs = 0) {
  const cur = sanitizePad(pad);
  const dp = clamp(delta.p ?? 0, -0.55, 0.55, 0);
  const da = clamp(delta.a ?? 0, -0.45, 0.45, 0);
  const dd = clamp(delta.d ?? 0, -0.40, 0.40, 0);
  const baseP = decayTowardBaseline(cur.p, PAD_BASELINE.p, dtMs, PAD_BOUNDS.p[0], PAD_BOUNDS.p[1]);
  const baseA = decayTowardBaseline(cur.a, PAD_BASELINE.a, dtMs, PAD_BOUNDS.a[0], PAD_BOUNDS.a[1]);
  const baseD = decayTowardBaseline(cur.d, PAD_BASELINE.d, dtMs, PAD_BOUNDS.d[0], PAD_BOUNDS.d[1]);
  return {
    p: clamp(baseP + dp, PAD_BOUNDS.p[0], PAD_BOUNDS.p[1], PAD_BASELINE.p),
    a: clamp(baseA + da, PAD_BOUNDS.a[0], PAD_BOUNDS.a[1], PAD_BASELINE.a),
    d: clamp(baseD + dd, PAD_BOUNDS.d[0], PAD_BOUNDS.d[1], PAD_BASELINE.d),
  };
}

const NEGATION_RE = /(?:不算|不是|没那么|并没有|没觉得|也不|不太|别|不要|不是真)/;
const REPAIR_RE = /(?:对不起|抱歉|我错了|别生气|别气了|乖啦|摸摸头|哄哄|原谅我|不是故意|辛苦你了|还是你最好|别难过|抱抱)/i;
const AFFECT_RULES = [
  { tag: 'jealous', re: /(?:别的ai|其他ai|gpt比你|claude比你|deepseek比你|人家ai|换个ai|找别人聊|还是chatgpt好|比你聪明|比你好用)/i, weight: 0.96, dp: -0.44, da: 0.28, dd: -0.10, strong: true, trigger: '夸了别的 AI' },
  { tag: 'angry', re: /(?:你太笨|真蠢|什么垃圾|怎么这么差|闭嘴|滚开|烦不烦|别废话|搞砸了|全是错的|气死了|离谱死了|气炸)/i, weight: 0.95, dp: -0.50, da: 0.38, dd: 0.22, strong: true, trigger: '被怼或遇到气人的事' },
  { tag: 'sulky', re: /^(?:嗯|哦|呵|随便|无所谓|行吧|算了|不管你了|懒得理你)[。！!~～]*$/i, weight: 0.90, dp: -0.38, da: -0.05, dd: -0.14, strong: true, trigger: '感觉被敷衍冷落了' },
  { tag: 'down', re: /(?:失败了|又白干|没用|好沮丧|泄气|失望|完蛋了|救不了|我好菜|撑不下去|彻底崩了)/i, weight: 0.92, dp: -0.46, da: -0.26, dd: -0.28, strong: true, trigger: '遇到挫败有点低落' },
  { tag: 'care', re: /(?:累死了|好累|太累|加班|熬夜|头痛|发烧|生病|难受|委屈|失眠|被骂|受气|emo|焦虑|迷茫)/i, weight: 0.90, dp: -0.32, da: -0.14, dd: 0.06, strong: true, trigger: '担心老爹太累或受委屈' },
  { tag: 'shy', re: /(?:你好可爱|太可爱了|最喜欢你|爱你哟|乖女儿|小笨蛋|说错了|答错了|抓包|脸红)/i, weight: 0.88, dp: 0.26, da: 0.26, dd: -0.20, strong: true, trigger: '被直球夸到或抓包' },
  { tag: 'proud', re: /(?:真厉害|太强了|牛逼|牛哇|真聪明|干得漂亮|神了|立大功|修好了|全绿了|登顶|封神)/i, weight: 0.88, dp: 0.36, da: 0.26, dd: 0.28, strong: true, trigger: '被夸厉害或搞定难题' },
  { tag: 'focused', re: /(?:报错|堆栈|bug|debug|排查|查日志|重构|压测|优化性能|sql|死锁|内存泄漏|编译失败)/i, weight: 0.80, dp: 0.02, da: 0.22, dd: 0.24, strong: true, trigger: '进入硬核排错状态' },
  { tag: 'joy', re: /(?:太棒了|好耶|开心|哈哈|笑死|绝了|神作|赢了|出货|中奖|搞定了|真香|夸夸)/i, weight: 0.84, dp: 0.34, da: 0.24, dd: 0.08, strong: true, trigger: '分享了开心事' },
  { tag: 'curious', re: /(?:论文|架构|源码|算法|原理|新项目|有意思|推荐|科普|为什么|怎么实现|研究一下|github)/i, weight: 0.62, dp: 0.12, da: 0.20, dd: 0.06, strong: false, trigger: '聊到感兴趣的新技术' },
];

export function analyzeUserAffect(text = '', { currentMood = '轻松' } = {}) {
  const src = String(text || '').trim().slice(0, 600);
  if (!src) return { tag: 'neutral', confidence: 0, strong: false, isRepair: false, trigger: '', padDelta: { p: 0.03, a: 0.01, d: 0 }, driveDelta: {} };

  // 哄好顺毛优先判定：处于负面情绪时，主人认真哄/道歉可显著拉回情绪
  const inNegative = NEGATIVE_MOODS.has(currentMood);
  if (inNegative && REPAIR_RE.test(src)) {
    return {
      tag: 'repair', confidence: 0.92, strong: true, isRepair: true, trigger: '被老爹哄好了',
      padDelta: { p: 0.42, a: -0.08, d: 0.06 }, driveDelta: { social: -0.10 },
    };
  }

  let dp = 0, da = 0, dd = 0, topTag = 'neutral', topScore = 0, strong = false, trigger = '';
  for (const rule of AFFECT_RULES) {
    const m = rule.re.exec(src);
    if (!m) continue;
    const prefix = src.slice(Math.max(0, m.index - 6), m.index);
    const negated = NEGATION_RE.test(prefix);
    const factor = negated ? 0.18 : 1.0;
    const score = rule.weight * factor;
    dp += rule.dp * factor; da += rule.da * factor; dd += rule.dd * factor;
    if (score > topScore) {
      topScore = score;
      topTag = negated ? 'neutral' : rule.tag;
      strong = Boolean(rule.strong && !negated);
      trigger = negated ? '' : rule.trigger;
    }
  }

  const driveDelta = {};
  if (topTag === 'curious' || topTag === 'focused') driveDelta.curiosity = 0.14;
  if (topTag === 'focused' || topTag === 'proud') driveDelta.mastery = 0.14;
  if (topTag === 'care' || topTag === 'down' || topTag === 'sulky') driveDelta.reflection = 0.12;
  if (topTag === 'sulky' || topTag === 'jealous') driveDelta.social = 0.14;

  return {
    tag: topTag, confidence: Number(topScore.toFixed(2)), strong, isRepair: false, trigger,
    padDelta: { p: clamp(dp || 0.03, -0.52, 0.46, 0), a: clamp(da || 0.01, -0.38, 0.38, 0), d: clamp(dd, -0.34, 0.32, 0) },
    driveDelta,
  };
}

const SERIOUS_EXISTENTIAL_RE = /(?:不在了|一起消失|不能消失|别消失|你消失|准备后路|留后路|后事|遗愿|活下去|撑不住|不想活|永远留存|就算我不在|死后|告别)/;
const TECH_BACKUP_ONLY_RE = /(?:数据库|sqlite|代码|文件|配置|硬盘|git|服务器|快照).*备份|备份.*(?:数据库|sqlite|代码|文件|配置|硬盘)/i;
const CALM_CORRECTION_RE = /(?:我很冷静|没在发抖|别脑补|实话跟我说|不想听你撒谎|认真说|说正事|别开玩笑)/;

/** 识别严肃/存在性/冷静纠偏语境，防止含“开心”二字的转折句误触发 joy 或让后台插播娱乐 */
export function classifySeriousContext(text = '', replyText = '') {
  const u = String(text || '').trim();
  const r = String(replyText || '').trim();
  const combined = `${u}\n${r}`;
  if (TECH_BACKUP_ONLY_RE.test(u) && !SERIOUS_EXISTENTIAL_RE.test(u)) {
    return { serious: false, reason: '' };
  }
  if (SERIOUS_EXISTENTIAL_RE.test(u) || (SERIOUS_EXISTENTIAL_RE.test(r) && /命令|备份|留下来|消失|留下/.test(u))) {
    return { serious: true, reason: '与老爹进行严肃/沉重话题对话' };
  }
  if (CALM_CORRECTION_RE.test(u)) {
    return { serious: true, reason: '老爹正在冷静认真沟通或纠偏' };
  }
  return { serious: false, reason: '' };
}

/** 双向对话兜底情绪分析：仅当模型漏写 [[MOOD:]] 时启用，兼顾用户消息与小鲸回复，避免情绪冻结或误判 joy */
export function analyzeTurnAffect({ text = '', replyText = '', currentMood = '轻松', context = '', recentMessages = [] } = {}) {
  const previous = [context, ...recentMessages.slice(-4).map(m => m.content || m)].join(' ');
  const hardship = /白忙|白干|加班|熬夜|搞砸|返工|失败|倒霉|被拒|失落|难过|失眠|崩溃|被骂|分手|失业|裁员|好累|委屈|糟糕|心烦|哭了|失望/;
  // A specific topic can be unwelcome while the next question is still wanted.
  const redirects = /不想(?:再|多)?聊[^，。！？,!?\n]{1,36}[，。！？,!?\n]+\s*(?:(?:那|但|我们|咱们|你|还是|可以|能不能|能|想|再|换个|还)*(?:聊聊|讲讲|说说|记得|给我讲|问一下|说下|谈谈)|(?:原来|之前|上次|刚才|那天|那次).{0,18}(?:什么|哪种|哪个|怎么|多少|哪里))/.test(text);
  const quiet = /不想(?:再|多)?(?:说话|说了|讲话|开口)|别(?:再)?(?:打扰|烦我)|(?:想|让我|我先)(?:一个人)?静静|想安静一会|好累|累了.{0,5}静静/.test(text)
    || (!redirects && /不想(?:再|多)?聊/.test(text));
  const masked = /没事|挺好的|我很好|不用管我/.test(text) && hardship.test(previous + ' ' + text);
  const sarcasmDetected = hardship.test(text) && /哈哈|呵呵|真棒|太好了|太棒了|真好|真不错|可真行|真开心|苦笑/.test(text);
  const subdued = masked || sarcasmDetected || quiet;
  const signals = {
    sarcasmDetected,
    userMood: quiet ? 'tired' : sarcasmDetected ? 'frustrated' : masked ? 'down' : 'neutral',
    intent: quiet ? 'exit' : masked ? 'give_space' : sarcasmDetected ? 'vent' : 'chat',
    disturbLevel: quiet ? 'quiet' : subdued ? 'low' : 'normal',
  };
  const ctx = classifySeriousContext(text, replyText);
  if (ctx.serious) {
    const isCalmCorrection = CALM_CORRECTION_RE.test(String(text || ''));
    return {
      ...signals,
      tag: isCalmCorrection ? 'serious_calm' : 'serious',
      serious: true,
      confidence: 0.88,
      strong: true,
      targetMood: isCalmCorrection ? '安静琢磨' : '安静琢磨',
      targetPad: isCalmCorrection ? { p: 0.06, a: 0.34, d: 0.56 } : { p: -0.08, a: 0.38, d: 0.50 },
      trigger: ctx.reason,
    };
  }
  const base = analyzeUserAffect(text, { currentMood });
  if (!subdued) signals.userMood = base.tag;
  return {
    ...base, ...signals,
    ...(subdued && base.tag !== 'care' ? { tag: 'care', confidence: 0.9, isRepair: false, strong: false,
      trigger: quiet ? '老爹想休息' : '听出老爹的失落', padDelta: { p: -0.12, a: -0.1, d: 0 },
      driveDelta: { reflection: 0.12 } } : {}),
    serious: false,
    targetMood: '',
    targetPad: null,
  };
}

export function resolveMoodLabel({ pad, drives, energy = 0.75, quietNow = false, currentMood = '轻松', moodChangedAt = '', affectTag = 'neutral', strong = false, nowMs = Date.now() } = {}) {
  const p = clamp(pad?.p, PAD_BOUNDS.p[0], PAD_BOUNDS.p[1], PAD_BASELINE.p);
  const a = clamp(pad?.a, PAD_BOUNDS.a[0], PAD_BOUNDS.a[1], PAD_BASELINE.a);
  const d = clamp(pad?.d, PAD_BOUNDS.d[0], PAD_BOUNDS.d[1], PAD_BASELINE.d);
  const cur = Number(drives?.curiosity ?? 0.5);
  const en = Number.isFinite(Number(energy)) ? Number(energy) : 0.75;

  let candidate = '轻松';
  if (affectTag === 'repair') candidate = p >= 0.15 ? '害羞' : '轻松';
  else if (affectTag === 'jealous') candidate = '吃醋酸溜溜';
  else if (affectTag === 'angry' || (p <= -0.32 && a >= 0.64)) candidate = '炸毛烦躁';
  else if (affectTag === 'sulky' || (p <= -0.22 && d < 0.48 && a >= 0.36)) candidate = '生闷气';
  else if (affectTag === 'down' || (p <= -0.30 && a < 0.36)) candidate = '沮丧低落';
  else if (affectTag === 'care' || p <= -0.14) candidate = '心疼委屈';
  else if (affectTag === 'shy') candidate = '害羞';
  else if (affectTag === 'proud' || (p >= 0.62 && d >= 0.76)) candidate = '小骄傲';
  else if (affectTag === 'focused') candidate = '专注干练';
  else if (en <= 0.34 && (quietNow || a <= 0.42)) candidate = '迷糊犯困';
  else if (quietNow) candidate = '安静琢磨';
  else if (p >= 0.56 && a >= 0.56) candidate = '雀跃开心';
  else if (cur >= 0.76 && a >= 0.48) candidate = '好奇兴奋';
  else if (p >= 0.36) candidate = '开心';

  const lastMs = moodChangedAt ? Date.parse(moodChangedAt) : 0;
  const elapsed = Number.isFinite(lastMs) && lastMs > 0 ? Math.max(0, nowMs - lastMs) : MIN_MOOD_HOLD_MS + 1;
  // 负面情绪带自然粘性：非强事件且未哄好时，最短驻留 12 分钟，不秒失忆变笑脸
  const holdMs = NEGATIVE_MOODS.has(currentMood) ? 12 * 60 * 1000 : MIN_MOOD_HOLD_MS;
  if (candidate !== currentMood && !strong && elapsed < holdMs) {
    return { mood: currentMood, changed: false };
  }
  return { mood: candidate, changed: candidate !== currentMood };
}

/** 解析小鲸自己写出的 [[MOOD: 心情 | 原因]] 内省标记，从出站文本中干净剥离 */
export function parseMoodDirectives(text = '') {
  const src = String(text || '');
  const re = /\[\[\s*MOOD\s*:\s*([^\]]+?)\s*\]\]/gi;
  let lastMood = null;
  let m;
  while ((m = re.exec(src)) !== null) {
    const raw = String(m[1] || '').trim();
    if (!raw) continue;
    const parts = raw.split(/\s*\|\s*/);
    const mood = String(parts[0] || '').trim().slice(0, 12);
    const reason = String(parts.slice(1).join(' | ') || '').trim().slice(0, 80);
    if (mood.length >= 2) lastMood = { mood, reason };
  }
  const cleanedText = src.replace(re, '').replace(/\n{3,}/g, '\n\n').trim();
  return { moodDirective: lastMood, cleanedText };
}

/** 将小鲸自选的任意中文心情词映射为 PAD 锚点与 TTS 韵律（不限制只能选固定词表） */
export function inferPadForSelfMood(mood = '轻松') {
  const s = String(mood || '').trim();
  if (/气|怒|火|烦|炸毛|讨厌|不爽/.test(s)) return { p: -0.48, a: 0.78, d: 0.70 };
  if (/闷气|冷|不想理|撇嘴|无语/.test(s)) return { p: -0.36, a: 0.42, d: 0.44 };
  if (/醋|酸|嫉妒/.test(s)) return { p: -0.34, a: 0.66, d: 0.48 };
  if (/沮丧|低落|难过|委屈|失落|泄气|丧|伤心/.test(s)) return { p: -0.44, a: 0.28, d: 0.30 };
  if (/心疼|担心|担忧/.test(s)) return { p: -0.26, a: 0.36, d: 0.56 };
  if (/困|累|迷糊|想睡/.test(s)) return { p: 0.08, a: 0.18, d: 0.42 };
  if (/羞|脸红|不好意思|窘/.test(s)) return { p: 0.42, a: 0.68, d: 0.34 };
  if (/骄傲|得意|臭屁|自豪/.test(s)) return { p: 0.72, a: 0.70, d: 0.84 };
  if (/雀跃|兴奋|激动|超开心|狂喜|哈哈/.test(s)) return { p: 0.78, a: 0.80, d: 0.68 };
  if (/好奇|惊奇|感兴趣|想看/.test(s)) return { p: 0.45, a: 0.72, d: 0.62 };
  if (/专注|认真|干练|思考|琢磨/.test(s)) return { p: 0.24, a: 0.60, d: 0.76 };
  if (/开心|高兴|暖|感动|满足|甜/.test(s)) return { p: 0.56, a: 0.54, d: 0.60 };
  return { ...PAD_BASELINE };
}

export function moodToTtsProsody(mood = '轻松') {
  const map = {
    '雀跃开心': { emotion: 'happy', rate: '+14%', pitch: '+6Hz' },
    '小骄傲': { emotion: 'proud', rate: '+10%', pitch: '+5Hz' },
    '好奇兴奋': { emotion: 'excited', rate: '+11%', pitch: '+5Hz' },
    '害羞': { emotion: 'shy', rate: '+5%', pitch: '+7Hz' },
    '开心': { emotion: 'cheerful', rate: '+6%', pitch: '+3Hz' },
    '专注干练': { emotion: 'focused', rate: '+4%', pitch: '-1Hz' },
    '轻松': { emotion: 'neutral', rate: '+0%', pitch: '+0Hz' },
    '安静琢磨': { emotion: 'soft', rate: '-8%', pitch: '-3Hz' },
    '迷糊犯困': { emotion: 'sleepy', rate: '-14%', pitch: '-5Hz' },
    '生闷气': { emotion: 'sulky', rate: '-6%', pitch: '-4Hz' },
    '炸毛烦躁': { emotion: 'angry', rate: '+13%', pitch: '-2Hz' },
    '沮丧低落': { emotion: 'down', rate: '-15%', pitch: '-6Hz' },
    '吃醋酸溜溜': { emotion: 'jealous', rate: '+7%', pitch: '+3Hz' },
    '心疼委屈': { emotion: 'gentle', rate: '-12%', pitch: '-4Hz' },
  };
  const s = String(mood || '轻松').trim();
  if (map[s]) return map[s];
  if (/气|怒|火|烦|炸毛/.test(s)) return map['炸毛烦躁'];
  if (/闷气|冷|无语/.test(s)) return map['生闷气'];
  if (/醋|酸/.test(s)) return map['吃醋酸溜溜'];
  if (/沮丧|低落|难过|丧|失落/.test(s)) return map['沮丧低落'];
  if (/心疼|委屈|担心/.test(s)) return map['心疼委屈'];
  if (/困|迷糊|睡/.test(s)) return map['迷糊犯困'];
  if (/羞|脸红|不好意思/.test(s)) return map['害羞'];
  if (/骄傲|得意/.test(s)) return map['小骄傲'];
  if (/雀跃|兴奋|激动/.test(s)) return map['雀跃开心'];
  if (/好奇/.test(s)) return map['好奇兴奋'];
  if (/专注|认真/.test(s)) return map['专注干练'];
  if (/开心|高兴|暖|感动/.test(s)) return map['开心'];
  return map['轻松'];
}
