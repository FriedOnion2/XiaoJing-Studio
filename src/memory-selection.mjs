// Use the current utterance and the fields actually returned by recall. No
// vectors, model requests or inferred personal preferences are stored here.
const normalize = value => String(value || '').normalize('NFKC').toLowerCase();
const compact = value => normalize(value).replace(/[\p{P}\p{S}\s]/gu, '');
const recallWords = /记得|记不记得|还记不|之前|上次|上回|以前|原来|回忆|当时|那次|那天|来着|再说|再讲|重复|重述|复述|回顾|提过|说过/;
const decline = /(?:(?<![分特区辨甄个])别|不用|不要|不想|不愿|不必|先不|不再|不)(?:再|去|多|跟我|和我)?(?:提|说|讲|聊|问|谈|回顾|回想|回忆|重复|翻旧账)|(?:现在|今天|暂时|最近|这会儿?).{0,5}(?:不想|不要|不喜欢)|^(?:我)?(?:先|暂时|已经)?不(?:再)?(?:喝|吃|要|喜欢).+了$/;
const greeting = /^(?:早安?|早上好|早啊|早呀|午安|晚上好|晚安|晚安啦|你好|嗨|在吗|在不在|抱抱我?|摸摸|先睡了|睡啦|早点睡|好梦|明天见|拜拜|谢谢)(?:啊|啦|呢|呀|哦|吧|哈|了)*$/;
const feeling = /^(?:唉|哎)?(?:我)?(?:今天|现在|刚刚|这会儿?|刚才)?(?:我)?(?:真的?|有点儿?|有些|很|太|好|挺|特别|实在|稍微|有一?点点?){0,3}(?:累|疲惫|困|乏|难受|烦|难过|小?开心|低落|没精神|想休息|想歇会儿?)(?:坏|死|透|爆|极)?(?:了|啊|呀|哦|呢|啦|嘛)*(?:(?:我)?(?:想|先)?(?:歇会儿?|休息一?下|睡会儿?|抱抱我?)(?:吧|啦|呀)?)?$/;
export function presentFeeling(query) {
  const plain = compact(query).replace(/^小鲸|小鲸$/g, '');
  return plain.length <= 36 && (feeling.test(plain) || greeting.test(plain));
}

export function justMentioned(item, recent) {
  if (!Array.isArray(recent)) return false;
  const phrases = [item.text, item.body, item.line, item.quote].map(compact).filter(v => v.length >= 7);
  return phrases.length && recent.slice(-6).some(m =>
    m.role === 'assistant' && phrases.some(v => compact(m.content).includes(v)));
}

// Exclude conversation scaffolding from lexical matches. Matching "我们上次"
// is insufficient evidence that two memories describe the same thing.
const filler = /小鲸|老爹|咱们|我们|你们|大家|一起|共同|记得|以前|还记|上次|上回|下次|之前|过去|那天|当时|原来|最近|今天|昨天|明天|现在|刚刚|以后|后来|说过|提过|说说|讲讲|聊聊|那件|这件|什么|哪种|哪个|怎么|如何|哪里|哪儿|时候|来着|的话|那个|这个|还是|好像|想要|有点|喜欢|偏好|可以|一下|再说|再讲|一次|一遍|了|的|吗|呢|吧|呀|啊|我|你|她|他|它/gu;
function terms(text) {
  const words = normalize(text).replace(filler, ' ').match(/[\p{Script=Han}]{2,}|[a-z0-9_]{2,}/gu) || [];
  const result = new Set();
  for (const word of words) {
    if (/^[a-z0-9_]/.test(word)) result.add(word);
    else for (let i = 0; i + 1 < word.length; i++) result.add(word.slice(i, i + 2));
    if (result.size >= 96) break;
  }
  return [...result].slice(0, 96);
}

function content(item) {
  // Rendered lines also carry dates, trust labels and identifiers. Match
  // their factual fields when present so metadata cannot select a memory.
  return [item.title, item.topic, item.body, item.text, item.quote, item.payload?.text,
    ...(Array.isArray(item.tags) ? item.tags : [])].filter(Boolean).join(' ') || item.line || '';
}

export function selectionFor(query, items = [], sharedTopic = () => false) {
  const parts = normalize(query).split(/[，,。！？!?；;\n]|(?:但是|不过|改聊|只说)/).map(s => s.trim()).filter(Boolean);
  const refused = parts.filter(s => decline.test(s));
  const wanted = parts.filter(s => !decline.test(s) && !presentFeeling(s)).join(' ');
  const words = terms(wanted).filter(w => !['颜色', '色调', '色彩'].includes(w));
  const skip = terms(refused.join(' '));
  const colorQuestion = /(?:什么|哪种|哪一?个|哪一?款|什么样的)(?:颜?色|色调|色彩)/.test(wanted);
  // 蓝山咖啡、白天或青海湖本身不能回答颜色问题。
  const colors = /[红橙黄绿青蓝紫黑白灰粉棕褐金银靛碧黛绯](?:色|的|[，。！、,.\s]|$)|[深浅淡亮暗湖墨天][红橙黄绿青蓝紫黑白灰粉棕褐]|颜色|色调|色彩|琥珀色|暖色|冷色|米色|咖啡色/;
  const namedObject = colorQuestion && terms(wanted.replace(/最爱|偏爱|平时|通常|一般|喜欢|常用|选了?|用了?|原先|印象里|有没有|是不是|知道|还记得|记不记得|哪一个|哪一款|什么样的|哪种|颜色|色调|色彩|那种|最|比较|自己|本人/g, ' ')).length > 0;
  // Category questions often name the field while the memory contains only
  // the value. Constrain these matches to the relevant question.
  const category = [
    [/共同经历|一起经历|一起做过|一起干过/, /一起|共同|我们俩|咱俩/],
    [/(?:喜欢什么|有什[么麽]偏好|爱好是什么|喜欢啥)(?:来着)?[吗呢呀啊啦]*$/, /偏好|喜欢|爱好|最爱/],
    [/颜色|色彩|色调|哪种色/, colors],
    [/喝什么|什么饮[料品]|喝哪种|什么茶/, /饮料|饮品|茶|咖啡|牛奶|果汁|汽水|可乐|豆浆|矿泉水/],
  ].filter(([ask]) => ask.test(wanted));
  const wantsSelf = /你(?:自己|本人)?(?:最|更)?(?:喜欢|偏爱|爱喝|爱吃|偏好|有什么偏好)/.test(wanted);
  const wantsOwner = /我(?:原来|以前|平时|最|更)?(?:喜欢|偏爱|爱喝|爱吃|偏好|有什么偏好)/.test(wanted);
  const preference = /偏好|喜欢|爱好|偏爱|最爱|爱喝|爱吃/;
  const named = value => {
    const text = normalize(value);
    return words.some(w => text.includes(w)) || sharedTopic(wanted, text);
  };
  // If an object is named, its category must not introduce unrelated objects
  // of the same color or type. Keep the fallback for "我喜欢什么颜色？".
  const hasNamed = items.some(item => named(content(item)));
  const byCategory = value => category.some(([, values]) => values.test(normalize(value)));
  const preferPreferences = (wantsSelf || wantsOwner) && items.some(item => {
    const text = content(item);
    return byCategory(text) && preference.test(text);
  });
  const matches = value => {
    if (namedObject) return named(value) && colors.test(value);
    return named(value) || (!hasNamed && byCategory(value) && (!preferPreferences || preference.test(value)));
  };
  const direct = items.some(item => matches(content(item)));
  const focused = direct || namedObject || (recallWords.test(wanted) && words.length > 0);
  const quiet = presentFeeling(query) || Boolean(parts.length && !wanted) || Boolean(refused.length && !direct);
  const permitted = value => !quiet && !skip.some(w => normalize(value).includes(w))
    && !refused.some(part => sharedTopic(part, normalize(value)));
  const relevant = value => permitted(value) && (!focused || matches(value));
  const allows = item => {
    const value = content(item);
    // Pinning keeps a memory available for retrieval. It does not make it
    // responsive to a new subject when the retriever found no supporting signal.
    if (item.anchorOnly && !direct && String(query || '').trim()) return false;
    if (wantsSelf && !wantsOwner && (item.speaker === 'owner' || item.evidenceType === 'owner_utterance')) return false;
    if (wantsOwner && !wantsSelf && (item.speaker === 'assistant' || item.evidenceType === 'assistant_reply')) return false;
    return relevant(value) || (!direct && !namedObject && item.semanticMatch === true && permitted(value));
  };
  return { quiet, focused, relevant, permitted, allows, matches, changedSubject: Boolean(refused.length && direct) };
}
