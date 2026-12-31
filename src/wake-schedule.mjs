import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';

const minute = 60000;

// A natural rest interval and a project's due date are separate. Keep the
// former across a restart and always merge the current list of goals anew.
export function createWakeSchedule(dataDir, traceHub) {
  const file = path.join(dataDir, 'autonomous-timer.json');
  const warn = summary => traceHub?.record?.({ channel: 'autonomous', stage: 'info', level: 'warn', summary });
  function forget() {
    try { fs.unlinkSync(file); }
    catch (error) { if (error.code !== 'ENOENT') warn('计时文件无法清除，下次按当前配置重算'); }
  }
  function restore(now, rules, latest) {
    try {
      const r = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (r?.version === 1 && r.rules === rules && r.latest === latest &&
          Number.isSafeInteger(r.from) && Number.isSafeInteger(r.until) && r.from <= now &&
          r.until - r.from >= 25 * minute && r.until - r.from <= 240 * minute &&
          typeof r.deferred === 'boolean' && typeof r.selfChosen === 'boolean') return r;
    } catch (err) {
      if (err.code !== 'ENOENT') warn('原定唤醒时间无法读取，已按当前设置重算');
    }
    return null;
  }
  function select({ now, cfg, quietNow, plan, active, outcomes, resuming, deferOverdue }) {
    const c = cfg.autonomous || {};
    const rules = JSON.stringify([c.intervalMinutes, c.quietHoursStart, c.quietHoursEnd,
      c.activeHoursStart, c.activeHoursEnd, c.useLlmOnWake, c.enabled, quietNow]);
    const latest = outcomes.at(-1)?.at || null;
    const lastEnd = Date.parse(latest);
    const previous = resuming && restore(now, rules, latest);
    const saved = previous && now < previous.until ? previous : null;
    const duration = plan.minutes * minute;
    // Older versions stored outcomes but no timer. Recover their remaining
    // pause for pending projects once, without postponing an explicit resume.
    const fallback = resuming && !previous && active.length > 0 && lastEnd <= now && now < lastEnd + duration;
    const from = fallback ? lastEnd : now;
    const window = saved || { version: 1, rules, latest, from, until: from + duration,
      deferred: deferOverdue || fallback, selfChosen: Boolean(plan.selfChosen) };
    const interval = window.until - window.from;
    let next = window.until;
    let project = false;
    let reason = saved ? (saved.selfChosen ? '沿用上次自定的时间' : '沿用原定休息时间') : plan.reason;
    const notBefore = new Map();
    for (const goal of active) {
      const due = Date.parse(goal.schedule.nextRunAt);
      const last = outcomes.findLast(row => row.targetTaskId === goal.id);
      const ended = Date.parse(last?.at);
      let at = due;
      // A completed rest is not a missing timer. In a new window, do not
      // charge an old attempt the new (possibly longer) interval a second time.
      if (ended >= window.from && ended >= due && ended <= now && (last.projectPending || last.outcome !== 'completed')) {
        at = Math.max(at, ended + interval);
      }
      const updated = Date.parse(goal.updatedAt || goal.createdAt);
      if (window.deferred && due <= window.from && updated <= window.from) at = Math.max(at, window.until);
      if (deferOverdue && at <= now) at = window.until;
      if (at > now && at > due) notBefore.set(goal.id, at);
      if (at < next || (at === next && at === due)) {
        next = at;
        reason = goal.title;
        project = true;
      }
    }
    if (!saved) {
      try { atomicWriteFile(file, JSON.stringify(window), { mode: 0o600 }); }
      catch { warn('本次唤醒时间仅在内存中保留'); }
    }
    return { at: Math.max(next, now), reason, project, notBefore };
  }
  return { select, forget };
}
