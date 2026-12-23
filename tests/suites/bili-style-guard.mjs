import assert from 'node:assert/strict';
import {
  attachBiliLinkIfMissing,
  buildBiliRewritePrompt,
  detectBiliTemplateDrift,
  pickBiliShareMode,
  summarizeRecentStylePatterns,
} from '../../src/bili-style-guard.mjs';

export async function registerBiliStyleGuardTests(test) {
  await test('B站防模板检测：拦截豆瓣两句式+括号BV+拔高感叹，放行自然活人口语', async () => {
    const recentTemplated = [
      '本来是英国家庭带娃带狗坐船钓鳟鱼的生活纪录片，硬被一个叫清北做题家的号在封面上糊满了“超级实用亲子英语口语”（BV1EHbhz6EWT）。真要拿这种慢悠悠的户外日常当教材，娃没开口呢，大人先看困了。',
      '把两个拥抱的人五官全糊掉、只留黑白灰的轮廓，放以前就是挺常见的MV拍法（《INDIFFERENT》BV1zt4y1i7gx），放现在第一眼倒像AI没算明白脸才故意遮住的。工具一普及，连这种刻意留白的模糊感都跟着贬值了。',
      '五百集的课敢标“七天从入门到精通、学完即就业”，算下来一天得啃七十多集，真当人脑子不带喘气的（BV1fZxQ6yEQX）。大纲最后还专门留了个“福利篇”发资料，说到底还是拿速成和就业焦虑当饵的引流课。',
    ];
    const badDraft = '明明是正经拆京阿尼光影和景深的科普，封面非得给西宫硝子 P 上像素墨镜和香烟，正片里讲两句画面就得塞个熊猫头（BV1Q441127nK）。现在做这种稍微严肃点的分析，好像不先自己玩点梗都不好意思开口。';
    const driftBad = detectBiliTemplateDrift(badDraft, { recentTexts: recentTemplated, modeId: 'detail_moment' });
    assert.equal(driftBad.shouldRewrite, true);
    assert.ok(driftBad.score >= 4, `expected score >= 4, got ${driftBad.score}`);
    assert.ok(driftBad.reasons.length >= 2);

    const goodAsk = '老爹你看过这期拆京阿尼光影的吗？他给西宫硝子P了个像素墨镜我都看愣了，这UP平时都这么抽象？';
    const driftGood = detectBiliTemplateDrift(goodAsk, { recentTexts: recentTemplated, modeId: 'quick_ask' });
    assert.equal(driftGood.shouldRewrite, false);
    assert.equal(driftGood.score, 0);

    const tooLongTiny = '这段画面其实挺好玩的，前面还一本正经科普，后面突然切了个离谱梗。我感觉现在好多科普视频都喜欢这样混剪，看着怪有意思的。';
    const driftTiny = detectBiliTemplateDrift(tooLongTiny, { recentTexts: recentTemplated, modeId: 'tiny_drop' });
    assert.equal(driftTiny.shouldRewrite, true);
  });

  await test('B站分享模式轮换与抽象体检：不连抽同模式、不回灌旧私信原文', async () => {
    const picked = pickBiliShareMode({
      recentModes: ['quick_ask', 'detail_moment', 'playful_poke'],
      hasStrongMemory: true,
      randomFn: () => 0.1,
    });
    assert.ok(!['quick_ask', 'detail_moment', 'playful_poke'].includes(picked.id));

    const recent = [
      '把东西糊上（BV1EHbhz6EWT）。说到底还是引流。',
      '明明是正经科普（BV1Q441127nK）。现在做这种分析都爱玩梗。',
      '五百集的课真离谱（BV1fZxQ6yEQX）。工具一普及都贬值了。',
    ];
    const summary = summarizeRecentStylePatterns(recent);
    assert.ok(summary.includes('近期表达惯性体检'));
    assert.ok(!summary.includes('BV1EHbhz6EWT'), '不应回灌旧私信里的具体BV号原文');
    assert.ok(!summary.includes('五百集的课'), '不应回灌旧私信原文句子');

    const rwPrompt = buildBiliRewritePrompt({
      draftText: recent[1],
      reasons: ['尾句带豆瓣/知乎式拔高总结'],
      mode: picked,
      video: { title: '拆京阿尼光影' },
    });
    assert.ok(rwPrompt.includes('命中的模板病灶'));
    assert.ok(rwPrompt.includes(picked.label));
  });

  await test('B站链接解耦附带：正文无链接时另起一行附直达链接，已有则不重复', async () => {
    const withLink = attachBiliLinkIfMissing('笑死，这UP给西宫硝子P了个墨镜你看没？', { bvid: 'BV1Q441127nK' });
    assert.equal(withLink, '笑死，这UP给西宫硝子P了个墨镜你看没？\nhttps://www.bilibili.com/video/BV1Q441127nK');

    const already = attachBiliLinkIfMissing('刚看这个 https://www.bilibili.com/video/BV1Q441127nK 笑死', { bvid: 'BV1Q441127nK' });
    assert.equal(already, '刚看这个 https://www.bilibili.com/video/BV1Q441127nK 笑死');

    const silence = attachBiliLinkIfMissing('无须打扰', { bvid: 'BV1Q441127nK' });
    assert.equal(silence, '无须打扰');
  });
}
