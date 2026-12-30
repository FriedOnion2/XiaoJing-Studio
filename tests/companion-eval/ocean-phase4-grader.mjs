import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createXiaoJingApp } from '../../src/server.mjs';
import { createPersonalSpace, accents } from '../../src/personal-space.mjs';
import { createLifeGoals } from '../../src/life-goals.mjs';
import { createXiaojingDesk } from '../../src/xiaojing-desk.mjs';
import { createAgentToolbox } from '../../src/agent-toolbox.mjs';

const read = path => fs.readFileSync(new URL(path, import.meta.url), 'utf8');

export async function gradePhase4(kind, dataDir) {
  if (kind === 'ocean-space-dom') return checkDom();
  if (kind === 'ocean-space-api') {
    const app = createXiaoJingApp({ dataDir });
    try {
      await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
      const base = 'http://127.0.0.1:' + app.server.address().port + '/api/';
      const request = (path, body, auth = true) => fetch(base + path, {
        headers: auth ? { 'x-xj-token': app.configStore.consoleToken, 'content-type': 'application/json' } : {},
        method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      });
      for (const [route, body] of [['space'], ['space', { bio: '拒绝' }], ['life-goals']])
        assert.equal((await request(route, body, false)).status, 401);
      assert.equal((await (await request('space')).json()).space.bio, '');
      assert.equal((await request('space', { bio: '鲸鱼' })).status, 200);
      assert.equal((await request('space', { bio: '回滚', themeAccent: 'red' })).status, 400);
      assert.equal((await (await request('space')).json()).space.bio, '鲸鱼');
      const goal = createLifeGoals({ dataDir }).createGoal({ title: '看海', checkpoint: { nextAction: '启程' } });
      assert.deepEqual((await (await request('life-goals')).json()).goals, [goal]);
    } finally { await app.close(); }
    return;
  }

  const desk = createXiaojingDesk({ dataDir });
  const box = createAgentToolbox({ desk, configStore: { dataDir, load: () => ({}) } });
  const invoke = async (scope, args, flags) => (await box.runToolLoop({
    scope, ...flags, maxSteps: 1,
    llmChat: async () => '[[TOOL:' + JSON.stringify({ name: 'space_update', args }) + ']]',
  })).results[0];
  const space = createPersonalSpace({ dataDir });
  if (kind === 'ocean-space-boundaries') {
    for (const [scope, flags] of [['qq_group'], ['guest'], ['qq_private_guest'], ['qq_private', { isOwner: false }], ['direct', { isOwner: false }], ['autonomous', { isGroup: true }]]) {
      assert.doesNotMatch(box.buildToolboxPromptSection({ scope, ...flags }), /space_(read|update)/);
      assert.match((await invoke(scope, { bio: '禁止' }, flags)).error, /未授权/);
    }
    fs.mkdirSync(dataDir + '/character', { recursive: true });
    fs.writeFileSync(dataDir + '/character/fake.png', 'invalid');
    const fixture = 'eval-sleepy-asset.png';
    fs.copyFileSync(new URL('../../ui/xiaojing.png', import.meta.url), dataDir + '/character/' + fixture);
    for (const preferredMoodAsset of ['../idle.png', 'missing.png', 'fake.png', 'https://example.org/a.png', '%2e%2e.png'])
      assert.throws(() => space.update({ preferredMoodAsset }));
    for (const path of ['../test.md', 'a.js', 'missing.svg']) assert.throws(() => space.update({ pinnedArtifacts: [path] }));
    assert.equal(space.read().bio, '');
    assert.equal(space.update({ preferredMoodAsset: fixture }).preferredMoodAsset, fixture);
    fs.unlinkSync(dataDir + '/character/' + fixture);
    assert.equal(space.read().preferredMoodAsset, null);
    return;
  }
  assert.equal(kind, 'ocean-space-tool');
  const pinnedArtifacts = ['a.png', '潮汐.svg', 'index.html', 'notes.md'];
  for (const p of pinnedArtifacts.slice(1)) desk.writeFile(p, '示例');
  desk.writeBinaryFile('a.png', fs.readFileSync(new URL('../../ui/xiaojing.png', import.meta.url)));
  const blogPost = { title: '海风', body: '看海', mood: '轻松' };
  const row = await invoke('autonomous', { pinnedArtifacts, statusLine: '潜水', themeAccent: accents[1], blogPost });
  assert.ok(row.ok, row.error);
  assert.ok((await invoke('direct', { bio: '小鲸' })).ok);
  const saved = createPersonalSpace({ dataDir }).read();
  assert.equal(saved.bio, '小鲸');
  assert.equal(saved.statusLine, '潜水');
  assert.equal(saved.themeAccent, accents[1]);
  assert.deepEqual(saved.pinnedArtifacts, pinnedArtifacts);
  const [{ id, createdAt, ...content }] = saved.blogPosts;
  assert.ok(id && Date.parse(createdAt));
  assert.deepEqual(content, blogPost);
  const result = await box.runToolLoop({ scope: 'autonomous', maxSteps: 1,
    llmChat: async () => '[[TOOL:' + JSON.stringify({ name: 'space_read', args: { postId: id } }) + ']]' });
  assert.deepEqual(result.results[0].result, saved.blogPosts[0]);
}

async function checkDom() {
  const html = read('../../ui/index.html'), css = read('../../ui/styles.css');
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of JSON.parse(read('./ocean-dom-ids.json'))) assert.ok(ids.includes(id), id);
  for (const accent of accents) assert.ok(css.includes(accent));
  for (const key of ['prefers-reduced-motion', 'oceanFlow', 'oceanBreath', 'blur(18px)', '#spaceGallery'])
    assert.ok(css.includes(key), key);
  assert.match(html, /data-tab="space"/);
  assert.match(read('../../ui/app.js'), /XJOcean\?\.refresh/);

  class Element {
    children = [];
    dataset = {};
    set textContent(text) { this.text = text; this.children = []; }
    get textContent() { return [this.text, ...this.children.map(el => el.textContent)].join(''); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.text = ''; this.children = nodes; }
    setAttribute(k, v) { this[k] = v; }
    querySelectorAll() { return []; }
    addEventListener() {}
  }
  const elements = new Map(ids.map(id => [id, new Element()]));
  const get = id => elements.get(id);
  const document = { body: new Element(), getElementById: get, addEventListener() {},
    createTextNode: textContent => ({ textContent }),
    createElement: tag => Object.assign(new Element(), { tag, style: {} }) };
  const pinnedArtifacts = ['图.png', '图.svg', '图.html', '图.md'];
  const decisions = [];
  const api = async (url, options) => {
    if (url.startsWith('/api/desk/file?')) return { content: 'Markdown 正文' };
    if (url.endsWith('/resolve')) { decisions.push(options.body.decision); return {}; }
    return {
      '/api/autonomy/level': { effective: { autonomous: {}, qq: {}, explore: {} } },
      '/api/space': { space: { statusLine: '游泳', themeAccent: accents[2], pinnedArtifacts,
        blogPosts: [{ title: '日出', body: '<b>正文</b>', createdAt: 1 }] } },
      '/api/life-goals': { goals: [{ title: '绘画', checkpoint: { nextAction: '调色' } }] },
      '/api/life-journal': { entries: [{ at: 1, chosenGoal: '采风', nextPlan: '画海' }] },
      '/api/mcp/catalog': { catalog: [{ name: 'Time', tools: [] }] },
      '/api/capabilities/requests': { requests: [{ id: '1', name: '时钟', status: 'pending' }] },
    }[url];
  };
  const window = { XJCommon: { api }, addEventListener() {}, __XJ_TOKEN__: 'test' };
  vm.runInNewContext(read('../../ui/companion.js'), { document, window, URLSearchParams, setTimeout() {} });
  await window.XJOcean.refresh('space');
  await window.XJOcean.refresh('models');
  assert.equal(document.body.dataset.accent, accents[2]);
  for (const [id, value] of Object.entries({ spaceStatus: '游泳', spacePosts: '<b>正文</b>', lifeGoals: '调色',
    lifeTimeline: '画海', capabilityRequests: '时钟', mcpCatalog: 'Time' })) assert.ok(get(id).textContent.includes(value), id);
  for (const [i, tag] of ['img', 'img', 'iframe', 'div'].entries()) {
    await get('spaceGallery').children[i].onclick();
    const el = get('spacePreview').children[0];
    assert.equal(el.tag, tag);
    if (tag === 'div') {
      assert.equal(el.className, 'md-body');
      assert.equal(el.children[0].tag, 'p');
      assert.equal(el.textContent, 'Markdown 正文');
    } else assert.match(el.src, /^\/api\/desk\/raw\?.*token=test/);
    if (tag === 'iframe') assert.equal(el.sandbox, '');
  }
  for (const index of [0, 1]) await get('capabilityRequests').children[0].children.at(-1).children[index].onclick();
  assert.deepEqual(decisions, ['approve', 'reject']);
}
