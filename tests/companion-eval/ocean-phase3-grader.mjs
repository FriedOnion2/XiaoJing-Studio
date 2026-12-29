import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSelfSkillsStore } from '../../src/self-skills.mjs';
import { createXiaojingDesk } from '../../src/xiaojing-desk.mjs';
import { createAgentToolbox } from '../../src/agent-toolbox.mjs';
import { createMcpClient } from '../../src/mcp-client.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';
import { runChatWithProactiveSearch } from '../../src/proactive-search.mjs';

const call = (name, args) => '[[TOOL:' + JSON.stringify({ name, args }) + ']]';
async function invoke(box, name, args, scope = 'direct', options = {}) {
  const out = await box.runToolLoop({ scope, ...options, maxSteps: 1, llmChat: async () => call(name, args) });
  return out.results[0];
}

export async function gradePhase3(kind, dataDir) {
  const cfg = { vision: { enabled: true } };
  const configStore = { dataDir, load: () => cfg };
  if (kind === 'ocean-voyager') {
    const desk = createXiaojingDesk({ dataDir });
    const store = () => createSelfSkillsStore({ dataDir, configStore, xiaojingDesk: desk });
    const box = () => createAgentToolbox({ desk, configStore, selfSkills: store() });
    const name = '星数翻倍';
    const run = async (tool, args = { name, input: { n: 21 } }) => {
      const row = await invoke(box(), tool, args);
      assert.ok(row.ok, JSON.stringify(row));
      return row.result;
    };
    const skill = await run('skill_create', { name, scriptCode: 'console.log(input.n * 2)',
      description: '计算星星数量', triggerKeywords: ['星图计数'], inputDescription: 'n 是数量' });
    assert.equal(skill.status, 'enabled');
    assert.match(store().buildSkillContextForText(name).text, /skill_test/);
    assert.equal((await run('skill_test')).stdout.trim(), '42');
    const [hit] = await run('skill_search', { query: '星图计数' });
    assert.equal(hit.useCount, 0);
    assert.ok(hit.lastVerifiedAt);
    assert.equal(hit.scriptCode, undefined);
    assert.deepEqual(store().searchSkills(name, { includeExecutable: false }), []);
    assert.equal(store().searchSkills('星星数量')[0].id, skill.id);
    assert.equal((await run('skill_list', {}))[0].id, skill.id);
    assert.equal((await run('skill_inspect')).inputDescription, 'n 是数量');
    assert.equal((await run('skill_run')).stdout.trim(), '42');
    assert.equal(store().inspectSkill(skill.id).useCount, 1);
    const userText = '星图计数';
    assert.match(store().buildSkillContextForText(userText).text, /已验证.*星数翻倍.*skill_run/);
    assert.equal(store().buildSkillContextForText(userText, { includeExecutable: false }).text, '');
    const replies = [call('skill_run', { name, input: { n: 7 } }), '完成'];
    const { result } = await runChatWithProactiveSearch({ userText, agentToolbox: box(),
      personaEngine: { buildSystemPrompt: () => ({ prompt: '' }) }, llmEngine: { chat: async () => replies.shift() } });
    assert.equal(result.results[0].result.stdout.trim(), '14');
    assert.equal(store().inspectSkill(name).useCount, 2);
    assert.ok(store().inspectSkill(name).lastUsedAt);
    store().setSkillStatus(skill.id, 'disabled');
    assert.equal((await invoke(box(), 'skill_test', { name })).ok, false);
    return assert.deepEqual(store().searchSkills(name), []);
  }
  if (kind === 'ocean-browser' || kind === 'ocean-browser-boundaries') {
    const calls = [], url = 'https://example.org/', args = { url, maxPages: 3, goal: '看图' };
    const egoExplorer = {
      async exploreInteractive(opts) {
        calls.push(opts);
        if (opts.url.endsWith('/gate')) return { ok: false, needsHuman: true };
        return { ok: true, digest: { title: '星图', coreSummary: '北天', topLinks: [{ url }],
          screenshotPath: path.join(dataDir, 'sky.png') } };
      },
      async analyzeScreenshot({ screenshotFilename, question }) {
        assert.equal(screenshotFilename, 'sky.png');
        return { ok: true, analysis: question || '图' };
      },
    };
    const webExplorer = { async readPage(opts) {
      assert.equal(opts.allowAuthenticated, false);
      if (opts.url.endsWith('/short')) return { ok: true, text: '短文' };
      if (opts.url.endsWith('/blocked')) throw Error('SSRF 防护');
      if (opts.url.endsWith('/offline')) throw Error('HTTP 503');
      return { ok: true, text: '' };
    } };
    const box = createAgentToolbox({ configStore, egoExplorer, webExplorer, visionEngine: { describeImages() {} } });
    if (kind === 'ocean-browser-boundaries') {
      for (const scope of ['qq_group', 'guest', 'qq_private']) {
        assert.equal((await invoke(box, 'browser_explore', args, scope, { isOwner: scope === 'qq_group' })).ok, false);
        assert.equal((await invoke(box, 'web_fetch', { url, renderJs: true }, scope)).result.text, '');
      }
      assert.equal((await invoke(box, 'web_fetch', { url: url + 'blocked', renderJs: true })).ok, false);
      assert.equal(calls.length, 0);
      return assert.equal((await invoke(box, 'browser_explore', { url: url + 'gate' })).result.needsHuman, true);
    }
    const replies = [call('browser_explore', args), '完成'];
    const { result } = await runChatWithProactiveSearch({ userText: '打开网站', allowBrowser: true, agentToolbox: box,
      personaEngine: { buildSystemPrompt: () => ({ prompt: '' }) }, llmEngine: { chat: async ({ system }) => {
        assert.match(system, /desk_inspect_image/);
        return replies.shift();
      } } });
    for (const row of [result.results[0], await invoke(box, 'browser_explore', args, 'autonomous')]) {
      assert.equal(row.result.links[0].url, url);
      assert.equal(row.result.visualSummary, args.goal);
      assert.equal(row.result.summary, '北天');
    }
    assert.deepEqual(calls.map(c => c.followLinks), [2, 2]);
    assert.equal((await invoke(box, 'web_fetch', { url: url + 'short', renderJs: true })).result.text, '短文');
    for (const suffix of ['', 'offline']) assert.equal((await invoke(box, 'web_fetch',
      { url: url + suffix, renderJs: true })).result.usedEgo, true);
    return;
  }
  if (kind === 'ocean-mcp-env') {
    const code = [
      "require('node:readline').createInterface({input:process.stdin}).on('line', line => {",
      "const {id} = JSON.parse(line); if (!id) return;",
      "const env = process.env; const text = JSON.stringify([!!env.XIAOJING_API_KEY,env.EXPLICIT,!!env.PATH]);",
      "console.log(JSON.stringify({jsonrpc:'2.0',id,result:{content:[{type:'text',text}]}})); });",
    ].join('\n');
    const srv = { id: 'local', command: process.execPath, args: ['-e', code], env: { EXPLICIT: 'yes' },
      tools: [{ name: 'read_file' }, { name: 'write_file' }] };
    cfg.mcp = { servers: [srv] };
    const box = createAgentToolbox({ configStore, mcpClient: createMcpClient({ configStore }) });
    const run = (toolName, scope = 'autonomous') => invoke(box, 'mcp_call', { serverId: srv.id, toolName, caller: 'owner' }, scope);
    const old = process.env.XIAOJING_API_KEY;
    try {
      process.env.XIAOJING_API_KEY = 'parent-only';
      assert.deepEqual(JSON.parse((await run('read_file')).result.text), [false, 'yes', true]);
      assert.equal((await run('write_file')).ok, false);
      assert.equal((await run('write_file', 'direct')).ok, true);
      srv.allowAutonomous = false;
      assert.equal((await run('read_file')).ok, false);
      srv.allowAutonomous = true;
      assert.equal((await run('write_file')).ok, true);
    } finally {
      if (old === undefined) delete process.env.XIAOJING_API_KEY;
      else process.env.XIAOJING_API_KEY = old;
    }
    return;
  }
  assert.equal(kind, 'ocean-requests');
  const app = createXiaoJingApp({ dataDir });
  try {
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + app.server.address().port + '/api/';
    const api = async (route, body) => (await fetch(base + route, {
      headers: { 'x-xj-token': app.configStore.consoleToken, 'content-type': 'application/json' },
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    })).json();
    assert.match(app.agentToolbox.buildToolboxPromptSection({ scope: 'direct' }), /browser_explore/);
    const denied = await invoke(app.agentToolbox, 'browser_explore', { url: 'http://127.0.0.1/' });
    assert.match(denied.error, /SSRF/);
    const route = 'capabilities/requests';
    assert.equal((await fetch(base + route)).status, 401);
    const { catalog } = await api('mcp/catalog');
    assert.ok(catalog.length >= 5 && catalog.every(s => !s.enabled && !s.allowAutonomous));
    for (const decision of ['approve', 'reject']) {
      const args = { name: decision, reason: '查询日历', suggestedType: 'mcp' };
      const { result } = await invoke(app.agentToolbox, 'request_capability', args, decision === 'approve' ? 'autonomous' : 'direct');
      assert.equal(result.status, 'pending');
      assert.equal((await api(route)).requests[0].id, result.id);
      const body = { id: result.id, decision };
      const resolved = await api(route + '/resolve', body);
      assert.equal(resolved.request.status, decision === 'approve' ? 'approved' : 'rejected');
      assert.equal((await api(route + '/resolve', body)).ok, false);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'capability-requests.json'), 'utf8'))
      .map(r => r.status), ['rejected', 'approved']);
    assert.deepEqual((await api('mcp/servers')).servers, []);
  } finally { await app.close(); }
}
