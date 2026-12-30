import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createLlmEngine, isTransientNetworkError } from '../../src/llm.mjs';
import { runChatWithProactiveSearch } from '../../src/proactive-search.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';

const eof = 'Eligibility check failed: Post "https://example.invalid/check": EOF';

function searchTurn(answer, options = {}) {
  const calls = [], searches = [];
  const result = runChatWithProactiveSearch({
    personaEngine: { buildSystemPrompt: ({ extraContext }) => ({ prompt: extraContext }) },
    llmEngine: { async chat(input) {
      calls.push(input);
      if (calls.length === 1) return { text: '[[SEARCH: 蓝鲸体长]]' };
      return answer(input, calls.length);
    } },
    webExplorer: { async search({ query }) {
      searches.push(query);
      return { engine: 'fixture', results: [{ title: '蓝鲸', url: 'https://example.invalid', snippet: '检索证据甲' }] };
    } },
    ...options,
  });
  return { result, calls, searches };
}

export async function registerV210Tests(test) {
  await test('v210 CLI EOF 至多重试两次，独立出口优先于前三个同出口备选', async () => {
    for (const msg of [eof, 'EOF', 'unexpected EOF', 'ECONNRESET', 'ETIMEDOUT', 'TLS handshake', 'socket hang up'])
      assert.equal(isTransientNetworkError(Error(msg)), true, msg);
    assert.equal(isTransientNetworkError(Error('typeof')), false);
    const providers = ['gemini-4-a', 'claude-a-low', 'claude-b-low', 'claude-c-low']
      .map(model => ({ id: model, model, transport: 'agy-cli', baseURL: 'agy-cli://local' }));
    providers.push({ id: 'http', model: 'other', baseURL: 'https://example.invalid/v1' });
    const store = { load: () => ({ llm: { providers, activeProviderId: providers[0].id } }), getSecret: () => 'fixture' };
    const models = [];
    const engine = createLlmEngine(store, { record() {} }, { checkGate: () => ({}), record() {} }, {
      spawnImpl(bin, args) {
        models.push(args[args.indexOf('--model') + 1]);
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
        setImmediate(() => { child.stderr.emit('data', eof); child.emit('close', 1); });
        return child;
      },
      fetchImpl: async () => Response.json({ choices: [{ message: { content: '恢复' } }] }),
    });
    const reply = await engine.chat({ correlationId: 'test' });
    assert.equal(reply.providerId, 'http');
    assert.deepEqual(models, Array(3).fill(providers[0].model));
  });

  await test('v210 总预算在 HTTP 退避期间耗尽时不再启动重试或备选', async () => {
    const providers = ['first', 'second'].map(id => ({ id, model: id, baseURL: 'https://example.invalid/v1' }));
    const store = { load: () => ({ llm: { providers, activeProviderId: 'first', timeoutMs: 80 } }), getSecret: () => 'fixture' };
    let requests = 0;
    const engine = createLlmEngine(store, { record() {} }, { checkGate: () => ({}) }, {
      fetchImpl: async () => { requests++; throw Error('EOF'); },
    });
    await assert.rejects(engine.chat({ correlationId: 'budget' }), { name: 'TimeoutError' });
    assert.equal(requests, 1);
  });

  await test('v210 最终生成 EOF 复用原检索证据，恢复回复不再执行指令', async () => {
    const { result, calls, searches } = searchTurn((input, n) => {
      if (n === 2) throw Error(eof);
      return { text: '恢复成功\n[[SEARCH: 禁止再次搜索]]' };
    });
    const output = await result;
    assert.equal(output.result.text.trim(), '恢复成功');
    assert.equal(calls.length, 3);
    assert.match(calls[1].system, /检索证据甲/);
    assert.equal(calls[2].system, calls[1].system);
    assert.equal(searches.length, 1);
  });

  await test('v210 退避中被新消息中断，无迟到输出', async () => {
    const controller = new AbortController();
    const chunks = [];
    const { result, calls, searches } = searchTurn(() => {
      setImmediate(() => controller.abort());
      throw Error('unexpected EOF');
    }, { signal: controller.signal, stream: true, onDelta: d => chunks.push(d) });
    await assert.rejects(result, { name: 'AbortError' });
    assert.equal(calls.length, 2);
    assert.equal(searches.length, 1);
    assert.deepEqual(chunks, []);
  });

  await test('v210 流式回答已输出后不重放', async () => {
    const chunks = [];
    const { result, calls } = searchTurn(input => {
      input.onDelta('部分回答');
      throw Error('EOF');
    }, { stream: true, onDelta: d => chunks.push(d) });
    await assert.rejects(result, /EOF/);
    assert.equal(calls.length, 2);
    assert.deepEqual(chunks, ['部分回答']);
  });

  await test('v210 QQ 插话 EOF 静默，群内明确 @ 和主人私聊各采集一次', async () => {
    const dataDir = makeTempDir();
    testConfig(dataDir, { autonomyLevel: 'free', qq: {
      enabled: false, ownerQQ: '12345', allowedGroups: ['10001'], groupRequireMention: true,
    } });
    const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
    try {
      let ambient = 0;
      app.llmEngine.chat = async opts => { if (opts.textOnly) ambient++; throw Error(eof); };
      app.agentToolbox.runToolLoop = async () => { throw Error(eof); };
      const message = '鲸落有什么特别之处';
      const group = { post_type: 'message', message_type: 'group', group_id: 10001,
        user_id: 20001, self_id: 11111, message, raw_message: message };
      const failures = () => app.evolutionLab.listFailures().filter(f => f.source === 'qq_onebot');
      await app.qqService.handleOneBotEvent({ ...group, message_id: 1 });
      assert.equal(ambient, 1);
      assert.equal(failures().length, 0);
      await app.qqService.handleOneBotEvent({ ...group, message_id: 2,
        message: [{ type: 'at', data: { qq: '11111' } }, { type: 'text', data: { text: message } }] });
      await app.qqService.handleOneBotEvent({ post_type: 'message', message_type: 'private',
        user_id: 12345, self_id: 11111, message_id: 3, message, raw_message: message });
      assert.deepEqual(failures().map(f => f.evidence.replyKind).sort(), ['group_mention', 'owner_private']);
      assert.ok(failures().every(f => f.evidence.transient && f.evidence.correlationId));
    } finally { await app.close(); }
  });

  await test('v210 任务完成后交付失败由服务自动采集，保留完成状态', async () => {
    const dataDir = makeTempDir();
    testConfig(dataDir);
    const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
    try {
      const { id } = app.taskLedger.createTask({ goal: '交付', status: 'completed' });
      app.taskLedger.markDelivery(id, 'failed', 'ws_closed');
      app.taskLedger.markDelivery(id, 'delivered');
      const rows = app.evolutionLab.listFailures().filter(f => f.evidence.taskId === id);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].category, 'delivery_failed');
      assert.equal(rows[0].summary, 'ws_closed');
      assert.equal(app.taskLedger.getTask(id).status, 'completed');
    } finally { await app.close(); }
  });
}
