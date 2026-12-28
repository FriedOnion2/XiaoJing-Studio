// Only retire an unambiguous, contradictory value of the same owner attribute.
const temporary = /今天|今晚|这周|本周|最近|这几天|暂时|暂且|这段时间|先(?:不|戒|停)/;
const context = /工作时|上班时|周末|平日|早上|晚上|在家时|的时候/;
const subject = /^(?:我|用户|老爹|主人|爸爸)?(?:平时|一直|平常|现在|目前)?/;
function preference(text) {
  const m = text.replace(subject, '').match(/^(?:彻底|已经|真的|很|最|特别|非常)*(不再|不)?(?:喜欢|爱)(?:喝|吃)?([\p{Script=Han}a-zA-Z0-9]+?)(?:了)?[。！!]?$/u);
  if (!m || /和|以及|但是|也喜欢|并且/.test(m[2])) return null;
  return { negative: !!m[1], object: m[2] };
}

export function classifyFactConflict(newStatement, candidateMemories = []) {
  const text = String(newStatement ?? '').trim();
  const move = text.replace(subject, '').match(/^(?:已经)?搬(?:家)?(?:去|到|往|来)([\u4e00-\u9fff]{2,8}?)(?:了)?(?:[，,]不在([\u4e00-\u9fff]{2,8}?)了?)?[。！!]?$/);
  const tool = text.replace(subject, '').match(/^改用(?:新)?(搜索工具|浏览器|编辑器|输入法|操作系统)([\w\u4e00-\u9fff]+)$/);
  const switched = text.replace(subject, '').match(/^(?:最近)?改喝([^，。！？]+?(?:茶|咖啡|牛奶|果汁|可乐|美式|拿铁))了[。！]?$/);
  const next = preference(text);
  const formerChoice = /^(?:之前|以前)最喜欢喝([^，。！？]+(?:茶|咖啡|牛奶|果汁|可乐|美式|拿铁))[。！]?$/;
  const changedChoice = switched && candidateMemories.some(item =>
    formerChoice.test(String(item.payload?.text || item.body || item.text || '').trim().replace(subject, '')));
  const type = changedChoice ? 'preference_shift'
    : temporary.test(text) ? 'temporary_state'
    : context.test(text) ? 'coexist'
    : move || tool ? 'correction'
    : next && /彻底|不再|现在不喜欢|以后|从此/.test(text) ? 'preference_shift' : 'supplement';
  const decisions = candidateMemories.map(item => {
    const old = String(item.payload?.text || item.body || item.text || '').trim();
    let match = false;
    if (old && !/那年|过去|曾经|上次|去年|昨天|小时候|一起|第一次|当时/.test(old)
        && !temporary.test(old) && !context.test(old) && !item.temporary && !item.payload?.temporary
        && !item.isAnchor && !item.fromAnchorSection && !item.payload?.pinned && !item.payload?.anchor
        && !item.payload?.firstMet && item.trustLevel !== 'low' && (!item.status || item.status === 'active')) {
      if (tool && type === 'correction') {
        const prior = old.replace(/^(?:以前|之前)/, '').replace(subject, '').match(/^(?:总是|常|经常)?(?:使用|用)(?:旧)?(搜索工具|浏览器|编辑器|输入法|操作系统)([\w\u4e00-\u9fff]+)$/);
        match = prior?.[1] === tool[1] && prior[2] !== tool[2];
      } else if (changedChoice) {
        // A former top choice can change without invalidating general likes or shared experiences.
        const prior = old.replace(subject, '').match(formerChoice);
        match = !!prior && prior[1] !== switched[1];
      } else if (type === 'correction') {
        const city = old.replace(subject, '').match(/^(?:居住地(?:是|为|[：:])|居住在|住在|住)([\u4e00-\u9fff]{2,8})[。！!]?$/)?.[1];
        match = !!city && !!move[2] && city === move[2] && city !== move[1];
      } else if (type === 'preference_shift') {
        const prev = preference(old);
        match = prev?.object === next.object && prev.negative !== next.negative;
      }
    }
    return { id: item.id, type: match || ['temporary_state', 'coexist'].includes(type) ? type : 'supplement',
      confidence: match ? 0.97 : 0 };
  });
  return { type, decisions, ...(type === 'temporary_state' ? { temporary: true, validFrom: new Date().toISOString() } : {}) };
}
