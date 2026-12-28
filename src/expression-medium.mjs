export function shanghaiHour(now = new Date()) {
  const [hour, minute] = now.toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit',
  }).split(':').map(Number);
  return hour + minute / 60;
}

export function chooseExpressionMedium({
  mood = '', text = '', channel, isProactive = false, hour = shanghaiHour(),
  dailyProactiveVoiceCount = 0, config = {},
} = {}) {
  const qq = config.qq || {};
  const limit = Number(qq.proactiveVoiceDailyLimit ?? 2);
  if (!isProactive || !['qq_owner_private', 'qq_private'].includes(channel)
      || qq.proactiveVoiceEnabled === false || !(dailyProactiveVoiceCount < limit)
      || !(hour >= 7.5 && hour < 23) || config.tts?.enabled === false || config.tts?.mode === 'browser') return 'text';
  if (!/兴奋|雀跃|心疼|安慰|撒娇|害羞|开心|happy|excited|gentle|cheerful/.test(mood)
      || /不开心|难过|生气/.test(mood)) return 'text';
  const msg = String(text).trim();
  if ([...msg].length > 60 || /[\r\n`{}<>[\]#\\]|https?:|www\.|[\w-]+\.[a-z]{2,}|\/\w|[①②③]|\d+[、.)）]|第一步|首先|代码|日志|报错|命令|配置|接口|脚本|数据库|服务器|安装|执行|调试|部署|API|SQL|git |npm |bug/i.test(msg)) return 'text';
  // 普通语速约每秒五个汉字，英文单词按两个音节估算。
  const units = msg.replace(/[a-z]+/gi, '字字').replace(/[^\p{L}\p{N}]/gu, '').length;
  return units >= 15 && units <= 60 ? 'voice' : 'text';
}
