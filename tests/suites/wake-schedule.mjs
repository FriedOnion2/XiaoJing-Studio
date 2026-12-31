import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createLifeGoals } from '../../src/life-goals.mjs';
import { createAutonomousLoop } from '../../src/autonomous.mjs';

const minute = 60000;
const startTime = Date.parse('2026-04-01T03:00:00Z');

function fixture() {
  const dataDir = makeTempDir();
  const configStore = testConfig(dataDir, { explore: { enabled: false }, autonomous: {
    enabled: false, intervalMinutes: 35, useLlmOnWake: true, quietHoursStart: 1, quietHoursEnd: 7,
    autoBiliOnWake: false, pushToOwnerQQ: false, autoReflectDaily: false } });
  const state = { now: startTime, minutes: 35 };
  const clock = () => new Date(state.now);
  const goals = createLifeGoals({ dataDir, clock });
  const loop = () => createAutonomousLoop({ configStore, clock, agentToolbox: {},
    traceHub: { record() {}, newCorrelationId: () => 'schedule' },
    personaAutonomy: { computeNextWakeMinutes: ({ quietNow, baseMinutes }) => ({
      minutes: quietNow ? 90 : baseMinutes === 35 ? state.minutes : baseMinutes, reason: '不保存私人文字',
    }) } });
  function restart() {
    const l = loop();
    try { return Date.parse(l.start().nextWakeAt); } finally { l.stop(); }
  }
  return { configStore, goals, loop, restart, state, file: path.join(dataDir, 'autonomous-timer.json') };
}

export async function registerScheduleTests(test) {
  await test('重启时精力变化不平移原来的唤醒时刻，没有项目也能保留原安排', () => {
    const { restart, state, file } = fixture();
    assert.equal(restart(), startTime + 35 * minute);
    state.now += 8 * minute;
    state.minutes = 39;
    assert.equal(restart(), startTime + 35 * minute);
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /不保存私人文字/);
    state.now = startTime + 40 * minute;
    assert.equal(restart(), state.now + 39 * minute);
  });

  await test('新计划中途插入、暂停和提前恢复都不丢掉原有休息时间，旧项目仍然等候', () => {
    const { goals, loop, restart, state, file } = fixture();
    const a = goals.createGoal({ title: '不能写进排程的题目', checkpoint: { nextAction: '不记录私人计划' } });
    loop().decisions.recordOutcome({ activity: 'rest_quietly', outcome: 'skipped', nowMs: state.now });
    assert.equal(restart(), startTime + 35 * minute);
    state.now += 5 * minute;
    state.minutes = 39;
    const b = goals.createGoal({ title: '新计划', schedule: { nextRunAt: new Date(state.now + 2 * minute).toISOString() } });
    assert.equal(restart(), state.now + 2 * minute);
    goals.updateGoal(b.id, { status: 'paused' });
    assert.equal(restart(), startTime + 35 * minute);
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /不能写进|私人计划|新计划/);
    goals.updateGoal(a.id, { schedule: { nextRunAt: new Date(state.now).toISOString() } });
    assert.equal(restart(), state.now);
  });

  await test('设置变化、新一轮活动、手动关闭或计时文件损坏都不会恢复失效的时间', () => {
    const { restart, loop, state, configStore, file } = fixture();
    restart();
    state.now += 3 * minute;
    configStore.save({ autonomous: { intervalMinutes: 45 } });
    assert.equal(restart(), state.now + 45 * minute);
    state.now += 2 * minute;
    loop().decisions.recordOutcome({ activity: 'rest_quietly', outcome: 'skipped', nowMs: state.now });
    assert.equal(restart(), state.now + 45 * minute);
    const l = loop();
    l.start();
    l.stop({ forgetSchedule: true });
    assert.equal(fs.existsSync(file), false);
    fs.writeFileSync(file, '{broken');
    state.now += 3 * minute;
    assert.equal(restart(), state.now + 45 * minute);
    fs.unlinkSync(file);
    fs.mkdirSync(file);
    assert.equal(restart(), state.now + 45 * minute);
  });

  await test('跨入静默时间后按注入的上海时钟重算休息期', () => {
    const { state, restart } = fixture();
    state.now = Date.parse('2026-04-01T16:56:00Z');
    assert.equal(restart(), state.now + 35 * minute);
    state.now += 5 * minute;
    assert.equal(restart(), state.now + 90 * minute);
  });

  await test('刚超过自选休息到点时间重启，不用更长的常规节律把已到期项目重新推迟', () => {
    const { goals, loop, restart, state } = fixture();
    const a = goals.createGoal({ title: '等一等', checkpoint: { nextAction: '再核对' } });
    loop().decisions.recordOutcome({ activity: 'continue_project', outcome: 'interrupted', targetTaskId: a.id, nowMs: state.now });
    state.minutes = 25;
    assert.equal(restart(), startTime + 25 * minute);
    state.minutes = 90;
    state.now += 24 * minute;
    assert.equal(restart(), startTime + 25 * minute);
    state.now += 2 * minute;
    assert.equal(restart(), state.now);
    state.now += minute;
    assert.equal(restart(), state.now);
  });
}
