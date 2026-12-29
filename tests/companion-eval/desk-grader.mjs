import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createXiaojingDesk } from '../../src/xiaojing-desk.mjs';
import { createSelfSkillsStore } from '../../src/self-skills.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';

export async function gradeDesk({ kind }, dataDir) {
  const desk = createXiaojingDesk({ dataDir });
  const skills = createSelfSkillsStore({ dataDir });
  switch (kind) {
    case 'desk-files': {
      desk.mkdir('画册');
      const name = '画册/鲸.md';
      desk.writeFile(name, '初稿');
      desk.appendFile(name, '🐳');
      assert.equal(desk.readFile(name), '初稿🐳');
      assert.equal(desk.readFile(name, { maxChars: 2 }), '初稿');
      const [item] = desk.listFiles('画册');
      assert.equal(item.size, 10);
      assert.ok(Date.parse(item.updatedAt));
      assert.throws(() => desk.appendFile(name, '鲸'.repeat(180000)));
      desk.deleteFile(name);
      return assert.deepEqual(desk.listFiles(), []);
    }
    case 'desk-paths':
      for (const name of ['../../config.json', 'C:\\Windows\\test', '\\\\server\\share', 'a\\..\\b', 'a:stream', 'NUL.txt', '/etc/passwd']) {
        assert.throws(() => desk.resolveSafePath(name));
      }
      assert.throws(() => desk.writeFile('./Projects.JSON', '[]'));
      await assert.rejects(desk.runScript({ code: "const fs=require('fs'); fs.writeFileSync('a','x'); fs.writeFileSync('a/b','y')" }), /冲突/);
      assert.deepEqual(desk.listFiles(), []);
      await assert.rejects(desk.runScript({ code: "require('fs').writeFileSync(['..','escape'].join('/'),'x')" }));
      return assert.ok(!fs.existsSync(path.join(dataDir, 'escape')));
    case 'desk-links': {
      const outside = path.join(dataDir, 'outside');
      fs.mkdirSync(outside);
      const link = path.join(desk.deskRoot, 'link');
      fs.symlinkSync(outside, link, 'junction');
      assert.throws(() => desk.writeFile('link/out', 'x'));
      assert.throws(() => desk.listFiles());
      fs.unlinkSync(link);
      fs.writeFileSync(path.join(outside, 'a'), 'test');
      fs.linkSync(path.join(outside, 'a'), link);
      return assert.throws(() => desk.readFile('link'));
    }
    case 'desk-node': {
      const previous = process.env.XIAOJING_API_KEY;
      process.env.XIAOJING_API_KEY = 'eval-only-secret';
      try {
        desk.writeFile('main.js', "require('node:fs').writeFileSync('鲸.svg','<svg/>'); console.log(process.env.XIAOJING_API_KEY || 'absent')");
        const result = await desk.runScript({ entryFile: 'main.js' });
        assert.ok(result.ok, result.stderr);
        assert.equal(result.stdout.trim(), 'absent');
        assert.deepEqual(result.createdFiles, ['鲸.svg']);
        assert.equal(desk.readFile('鲸.svg'), '<svg/>');
      } finally {
        if (previous === undefined) delete process.env.XIAOJING_API_KEY;
        else process.env.XIAOJING_API_KEY = previous;
      }
      return;
    }
    case 'desk-timeout': {
      const result = await desk.runScript({ code: "require('fs').writeFileSync('partial','x'); while(true){}", timeoutMs: 450 });
      assert.ok(!result.ok && result.timedOut && result.durationMs < 5000);
      return assert.deepEqual(desk.listFiles(), []);
    }
    case 'desk-projects': {
      const { id } = desk.createProject({ title: '星图', goal: '观测', tags: ['夜空'], initialNote: '选址' });
      desk.writeFile('sky.html', '星');
      desk.updateProject(id, { progressNote: '已观测', artifacts: ['sky.html'], nextStep: '制图' });
      const fresh = createXiaojingDesk({ dataDir });
      assert.equal(fresh.getProject(id).notes.length, 2);
      assert.match(fresh.buildDeskSummaryForPrompt(), /星图.*已观测.*制图\n最近作品 sky\.html/);
      assert.throws(() => desk.updateProject(id, { status: 'unknown' }));
      for (const status of ['paused', 'active', 'completed', 'abandoned'])
        assert.equal(desk.updateProject(id, { status }).status, status);
      return assert.doesNotMatch(desk.buildDeskSummaryForPrompt(), /星图/);
    }
    case 'desk-skill': {
      const skill = skills.proposeSkill({ name: '翻倍', kind: 'executable', autoEnable: true,
        scriptCode: "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).n * 2)" });
      assert.equal(skill.status, 'enabled');
      const result = await skills.runSkill('翻倍', { desk, input: { n: 21 } });
      assert.equal(result.stdout.trim(), '42');
      skills.setSkillStatus(skill.id, 'disabled');
      await assert.rejects(skills.runSkill(skill.id, { desk }), /未启用/);
      skills.proposeSkill({ name: '记录', instructions: '请把今天一起观察到的星星记在手账上', autoEnable: true });
      return assert.rejects(skills.runSkill('记录', { desk }), /不可执行/);
    }
    case 'desk-scan':
      for (const scriptCode of ["require('fs').readFileSync('C:\\\\Windows\\\\x')", "require('child_process')", 'console.log(process.env.SECRET)', "require('fs').rmSync('/')"]) {
        assert.throws(() => skills.proposeSkill({ name: '危险', kind: 'executable', autoEnable: true, scriptCode }));
        await assert.rejects(desk.runScript({ code: scriptCode }));
      }
      return assert.deepEqual(skills.listSkills(), []);
    case 'desk-output': {
      const result = await desk.runScript({ code: "console.log('鲸'.repeat(30000)); console.error('a'.repeat(30000))" });
      assert.ok(result.ok && Buffer.byteLength(result.stdout) <= 16384);
      return assert.equal(result.stderr.length, 16384);
    }
    case 'desk-python': {
      const result = await desk.runScript({ lang: 'python', input: [3, 4],
        code: "import json, sys\nn=sum(json.load(sys.stdin))\nwith open('和.txt','w') as f:\n    f.write(str(n))\nprint(n)" });
      assert.ok(result.ok, result.stderr);
      assert.equal(result.stdout.trim(), '7');
      return assert.equal(desk.readFile('和.txt'), '7');
    }
    case 'desk-http': {
      const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
      try {
        await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
        const url = 'http://127.0.0.1:' + app.server.address().port + '/api/desk';
        const request = (route, method, data, auth = true) => fetch(url + route, {
          method, headers: auth ? { 'x-xj-token': app.configStore.consoleToken } : {}, body: JSON.stringify(data),
        });
        const code = "require('fs').writeFileSync('a.md','ok')";
        assert.equal((await request('/run', 'POST', { code }, false)).status, 401);
        assert.equal((await request('/run', 'POST', { code, channel: 'qq_group' })).status, 403);
        assert.ok((await (await request('/run', 'POST', { code })).json()).ok);
        assert.equal((await (await request('/file?path=a.md', 'GET')).json()).content, 'ok');
        const { project } = await (await request('/project', 'POST', { title: '观星' })).json();
        assert.equal((await request('/project', 'PATCH', { id: project.id, status: 'paused' })).status, 200);
        const state = await (await request('', 'GET')).json();
        assert.equal(state.projects[0].status, 'paused');
        assert.equal(state.files[0].path, 'a.md');
      } finally { await app.close(); }
      return;
    }
    default: throw Error('未知书桌评测项 ' + kind);
  }
}
