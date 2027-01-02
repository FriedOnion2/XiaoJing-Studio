import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function element(tag) {
  return {
    tag, children: [], addEventListener() {}, setAttribute(k, v) { this[k] = v; },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    get textContent() { return this.children.map(n => n.textContent).join(''); },
    set textContent(value) { this.children = value ? [{ textContent: value }] : []; },
    set innerHTML(_) { throw Error('HTML sink'); },
  };
}
function find(root, tag) {
  return (root.children || []).flatMap(n => n.tag === tag ? [n] : find(n, tag));
}
async function mount(body, lab = {}) {
  const ids = ['tab-space', 'reloadSpace', 'btnRefreshOverview', 'spaceStatus', 'spaceBio',
    'spacePosts', 'spacePreview', 'spaceGallery', 'evolutionSummary', 'toast'];
  const dom = Object.fromEntries(ids.map(id => [id, element('div')]));
  const document = { body: { dataset: {} }, addEventListener() {}, getElementById: id => dom[id],
    createElement: element, createTextNode: textContent => ({ textContent }) };
  const space = { blogPosts: [{ createdAt: '2026-01-01', body }], pinnedArtifacts: ['a.md', 'b.MARKDOWN', 'c.txt'] };
  const window = { __XJ_TOKEN__: 'fixture', addEventListener() {} };
  const calls = [];
  async function fetch(url, options) {
    calls.push({ url, ...options });
    if (options.method === 'POST') lab.experiments[0].deploymentState = 'patch_staged';
    return { ok: true, json: async () => structuredClone({ space, content: body, ...lab }) };
  }
  for (const file of ['common', 'companion']) {
    runInNewContext(readFileSync(new URL('../../ui/' + file + '.js', import.meta.url), 'utf8'),
      { window, document, URL, URLSearchParams, fetch, setTimeout() {}, clearTimeout() {} });
  }
  await window.XJOcean.refresh('space');
  return { ...dom, calls };
}

export async function registerV302Tests(test) {
  await test('v302 随笔和置顶 Markdown 渲染，普通文本保留原文', async () => {
    const body = ['# 一', '## 二', '### 三', '**粗体** `代码`', '换行', '> 引用', '- 甲', '* 乙',
      '1. 丙', '2. 丁', '```js', '**原样**', 'x', '```', '[链接](https://example.org/a) [另](http://example.org/)'].join('\n');
    const { spacePosts, spaceGallery, spacePreview } = await mount(body);
    for (const [tag, expected] of Object.entries({ h1: '一', h2: '二', h3: '三', strong: '粗体',
      code: '代码', blockquote: '引用', ul: '甲乙', ol: '丙丁', pre: '**原样**\nx' })) {
      assert.equal(find(spacePosts, tag)[0]?.textContent, expected, tag);
    }
    assert.equal(find(spacePosts, 'br').length, 1);
    assert.equal(find(spacePosts, 'li').length, 4);
    assert.equal(find(spacePosts, 'code')[1].className, 'language-js');
    const links = find(spacePosts, 'a');
    assert.deepEqual(links.map(a => a.href), ['https://example.org/a', 'http://example.org/']);
    for (const a of links) {
      assert.equal(a.target, '_blank');
      assert.equal(a.rel, 'noopener noreferrer');
    }
    for (const button of spaceGallery.children) {
      await button.onclick();
      if (button.title === 'c.txt') assert.equal(find(spacePreview, 'pre')[0].textContent, body);
      else assert.equal(find(spacePreview, 'strong')[0].textContent, '粗体');
    }
  });
  await test('v302 HTML 与危险协议仅作为文本', async () => {
    const body = '<script>alert(1)</script> <img src=x onerror=alert(1)> [点我](javascript:alert(1)) [x](data:text/html,x)';
    const { spacePosts, spaceGallery, spacePreview } = await mount(body);
    await spaceGallery.children[0].onclick();
    for (const root of [spacePosts, spacePreview]) {
      assert.ok(root.textContent.includes(body));
      for (const tag of ['script', 'img', 'a']) assert.equal(find(root, tag).length, 0);
    }
  });
  await test('v302 实验室指标、提案权限、令牌与提交后刷新', async () => {
    const experiments = ['promoted', 'canary_active', 'rolled_back', 'promoted'].map((status, i) => ({
      id: 'lab-' + i, status, deploymentState: i === 3 ? 'applied' : 'experiment_only',
    }));
    const { evolutionSummary: lab, calls, toast } = await mount('', {
      experiments, failureClusters: [{ source: 'planner', count: 7 }],
      memoryPerf: { incrementalUpdates: 12, cacheHits: 23, lastProjectionMs: 4.5 },
    });
    assert.match(lab.textContent, /planner 7 次.*增量更新 12 次.*缓存命中 23 次.*最近投影 4\.5 ms/);
    const approvalButtons = () => find(lab, 'button').filter(button => button.textContent === '转为待审批提案');
    const buttons = approvalButtons();
    assert.equal(buttons.length, 2);
    assert.equal(buttons[0].textContent, '转为待审批提案');
    await Promise.all([buttons[0].onclick(), buttons[0].onclick()]);
    const posts = calls.filter(c => c.method === 'POST');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, '/api/evolution/lab/lab-0/propose');
    assert.equal(posts[0].headers['x-xj-token'], 'fixture');
    assert.equal(calls.at(-1).url, '/api/evolution/lab');
    assert.match(lab.textContent, /patch_staged/);
    assert.match(toast.textContent, /待审批/);
    assert.equal(approvalButtons().length, 1);
  });
}
