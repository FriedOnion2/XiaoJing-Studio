/**
 * 小鲸伴侣增强交互：
 *   1. 语音输入 (Web Speech ASR) + 语音打断 (Barge-in)
 *   2. 迷你伴侣模式 + 立绘情绪徽章联动
 *   3. 表情包库上传/管理 + 精准自然语言提醒管理
 *   4. 记忆演化时间线与信任域筛选面板
 */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => (window.XJCommon?.esc ? window.XJCommon.esc(s) : String(s ?? ''));
  const toast = (m, err = false) => window.XJCommon?.showToast?.(m, err);
  const api = (u, o = {}) => window.XJCommon.api(u, o);

  const modes = $('autonomyModes');
  async function loadLevel(level) {
    const buttons = modes.querySelectorAll('button');
    buttons.forEach(b => { b.disabled = true; });
    try {
      const data = await api('/api/autonomy/level', level ? { method: 'POST', body: { level } } : {});
      const { autonomous: a, qq, explore, legacy } = data.effective;
      buttons.forEach(b => {
        const active = !legacy && data.level === b.dataset.level;
        b.setAttribute('aria-pressed', String(active));
        b.className = active ? 'btn btn-primary' : 'btn btn-ghost';
      });
      $('levelSummary').textContent = [
        legacy ? '沿用原配置' : '', '唤醒基准 ' + a.intervalMinutes + ' 分钟',
        '外发间隔 ≥ ' + a.minPushIntervalMinutes + ' 分钟', '每日 ≤ ' + a.maxDailyQqPush + ' 次',
        '工具 ' + a.maxSteps + ' 步', explore.enabled && explore.chatWebSearchDefault ? '智能联网开' : '', qq.groupAmbientJoinEnabled
          ? '每群每小时 ≤ ' + qq.groupAmbientMaxPerHour + ' 次，间隔 ≥ ' + qq.groupAmbientMinGapMinutes + ' 分钟'
          : '群冒泡关',
      ].filter(Boolean).join(' · ');
      if (level) {
        $('autoInterval').value = a.intervalMinutes;
        $('chkAutoUseLlm').checked = a.useLlmOnWake;
        toast('自由度已保存');
      }
    } catch (e) { toast(e.message, true); }
    finally { buttons.forEach(b => { b.disabled = false; }); }
  }

  let previewVersion = 0;
  function deskItems(id, items, label, preview) {
    const target = $(id);
    target.textContent = items.length ? '' : '暂无内容';
    for (const item of items) {
      const b = document.createElement('button');
      b.className = 'btn btn-ghost btn-sm';
      b.textContent = label(item);
      b.onclick = async () => {
        const version = ++previewVersion;
        const pane = $('deskPreview');
        pane.textContent = '读取中…';
        try {
          const content = await preview(item);
          if (version !== previewVersion) return;
          if (content instanceof Element) pane.replaceChildren(content);
          else pane.textContent = content || '（空）';
        } catch (e) { if (version === previewVersion) pane.textContent = e.message; }
      };
      target.append(b);
    }
  }
  async function previewFile({ path }) {
    const query = new URLSearchParams({ path });
    if (!/\.(png|jpe?g|webp|gif|svg|wav|mp3|html?)$/i.test(path))
      return (await api('/api/desk/file?' + query)).content;
    const html = /\.html?$/i.test(path);
    const audio = /\.(wav|mp3)$/i.test(path);
    const view = document.createElement(html ? 'iframe' : audio ? 'audio' : 'img');
    view.title = path;
    view.style.cssText = 'display:block;max-width:100%;max-height:310px;margin:auto;border:0';
    if (html) {
      view.setAttribute('sandbox', '');
      view.width = '100%';
      view.height = '300';
    } else if (audio) view.controls = true;
    else view.alt = path;
    view.onerror = () => toast('无法预览 ' + path, true);
    query.set('token', window.__XJ_TOKEN__);
    view.src = '/api/desk/raw?' + query;
    return view;
  }
  async function loadDesk() {
    if ($('reloadDesk').disabled) return;
    $('reloadDesk').disabled = true;
    try {
      const { projects, files } = await api('/api/desk');
      previewVersion++;
      $('deskPreview').textContent = '';
      deskItems('deskProjects', projects, p => p.title + ' · ' + p.status, p =>
        [p.title, p.goal, ...p.notes.map(n => n.text), p.nextStep && '下一步 ' + p.nextStep, ...p.artifacts].filter(Boolean).join('\n'));
      deskItems('deskFiles', files, f => f.path, previewFile);
    } catch (e) { toast(e.message, true); }
    finally { $('reloadDesk').disabled = false; }
  }
  if (modes) {
    modes.onclick = e => { if (e.target.dataset.level) void loadLevel(e.target.dataset.level); };
    $('deskPanel').ontoggle = e => { if (e.target.open) void loadDesk(); };
    $('reloadDesk').onclick = loadDesk;
    void loadLevel();
  }

  // Open Ocean. User-authored text stays in text nodes, including Markdown.
  function node(tag, value = '') {
    const el = document.createElement(tag);
    el.textContent = value;
    return el;
  }
  function renderSafeMarkdown(container, markdownText) {
    container.replaceChildren();
    container.className = 'md-body';
    const text = value => document.createTextNode(value);
    function inline(parent, line) {
      const markers = /`([^`]+)`|\*\*(.+?)\*\*|\[([^\[\]]+)\]\((https?:\/\/[^\s()]+)\)/gi;
      let offset = 0;
      for (const match of line.matchAll(markers)) {
        const [raw, code, bold, label, href] = match;
        if (match.index > offset) parent.append(text(line.slice(offset, match.index)));
        offset = match.index + raw.length;
        const el = document.createElement(code ? 'code' : bold ? 'strong' : 'a');
        if (href) {
          try { el.href = new URL(href).href; }
          catch { parent.append(text(raw)); continue; }
          el.target = '_blank';
          el.rel = 'noopener noreferrer';
        }
        el.append(text(code ?? bold ?? label));
        parent.append(el);
      }
      if (offset < line.length) parent.append(text(line.slice(offset)));
    }

    const lines = String(markdownText ?? '').split(/\r\n?|\n/);
    let group, previous;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) { previous = null; continue; }
      const fence = line.match(/^\s*```\s*([\w.+-]*)\s*$/);
      if (fence) {
        const start = ++i;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) i++;
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        if (fence[1]) code.className = 'language-' + fence[1];
        code.append(text(lines.slice(start, i).join('\n')));
        pre.append(code);
        container.append(pre);
        previous = null;
        continue;
      }
      const marker = line.match(/^\s*(?:(#{1,3})\s+|(>)\s?|([-*])\s+|(\d+)\.\s+)/);
      const [, heading, quote, bullet, number] = marker || [];
      const tag = heading ? 'h' + heading.length : quote ? 'blockquote' : bullet ? 'ul' : number ? 'ol' : 'p';
      if (heading || previous !== tag) {
        group = document.createElement(tag);
        if (number) group.start = Number(number);
        container.append(group);
      } else if (!bullet && !number) group.append(document.createElement('br'));
      previous = tag;
      const target = bullet || number ? document.createElement('li') : group;
      if (target !== group) group.append(target);
      inline(target, line.slice(marker?.[0].length ?? 0));
    }
    return container;
  }
  function card(title, meta, ...details) {
    const item = node('article');
    item.append(node('small', meta), node('h4', title));
    for (const line of details.filter(Boolean)) {
      if (!Array.isArray(line)) { item.append(node('p', line)); continue; }
      const row = node('p');
      row.className = 'activity-counts';
      for (const part of line) row.append(node('span', part));
      item.append(row);
    }
    return item;
  }
  function list(id, rows, empty, render) {
    const target = $(id);
    target.replaceChildren(...rows.map(render));
    if (!rows.length) target.textContent = empty;
  }
  const stamp = at => new Date(at).toLocaleString('zh-CN', {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  const postDate = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  let galleryVersion = 0;
  let selectedArtifactPath = null;
  function renderSpace({ space }) {
    document.body.dataset.accent = space.themeAccent;
    window.setSpacePortrait?.(space.preferredMoodAsset);
    $('spaceStatus').textContent = space.statusLine || '小鲸的个人空间';
    $('spaceBio').textContent = space.bio || '还没有写下简介';
    const posts = [...space.blogPosts].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    list('spacePosts', posts, '还没有发表随笔', p => {
      const post = card(p.title, [postDate.format(new Date(p.createdAt)), p.mood].filter(Boolean).join(' · '));
      if (p.body) post.append(renderSafeMarkdown(node('div'), p.body));
      return post;
    });
    const pane = $('spacePreview');
    if (!space.pinnedArtifacts.includes(selectedArtifactPath)) {
      selectedArtifactPath = null;
      galleryVersion++;
      pane.replaceChildren();
    }
    list('spaceGallery', space.pinnedArtifacts, '还没有从书桌置顶作品', path => {
      const button = node('button');
      button.title = path;
      button.setAttribute('aria-pressed', String(path === selectedArtifactPath));
      button.append(node('small', path.split('.').pop().toUpperCase()), node('strong', path.split('/').pop()));
      button.onclick = async () => {
        selectedArtifactPath = path;
        const version = ++galleryVersion;
        for (const other of $('spaceGallery').children) other.setAttribute('aria-pressed', String(other === button));
        pane.textContent = '正在打开…';
        try {
          const content = await previewFile({ path });
          if (version !== galleryVersion) return;
          if (/\.(md|markdown)$/i.test(path)) pane.replaceChildren(renderSafeMarkdown(node('div'), content));
          else pane.replaceChildren(typeof content === 'string' ? node('pre', content) : content);
        } catch (e) { if (version === galleryVersion) pane.textContent = e.message; }
      };
      return button;
    });
  }
  function renderGrowth({ interests, nextInterest, reflections }) {
    const root = $('growthReview');
    const states = { exploring: '关注中', liked: '曾表示喜欢', paused: '暂时搁置' };
    const changes = { question: '提问', connect: '联想', pause: '搁置', revisit: '重访', like: '喜欢', change: '改变想法', create: '关联作品' };
    const origins = { timer: '定时唤醒', manual: '手动唤醒', unknown: '来源未记录' };
    const checks = { unchanged: '与记录时一致', changed: '同名文件已改动', unavailable: '原稿无法核验' };
    const topics = node('div'), notes = node('div');
    topics.append(node('h4', '兴趣变化'));
    notes.append(node('h4', '最近判断'));
    if (!interests.length) topics.append(node('p', '还没有自选兴趣记录'));
    if (!reflections.length) notes.append(node('p', '还没有成长手记'));

    function pageButton(title, load) {
      const button = node('button', title);
      button.type = 'button';
      button.className = 'btn btn-ghost btn-sm';
      button.onclick = async () => {
        button.disabled = true;
        button.textContent = '正在读取…';
        try {
          const next = await load();
          if (next) next.focus();
          button.remove();
        } catch (error) {
          button.textContent = '重试';
          button.disabled = false;
          toast(error.message, true);
        }
      };
      return button;
    }

    function topicCard({ topic, state, activeDays, latest, timerDays }) {
      const meta = [states[state], activeDays > 0 && '记过 ' + activeDays + ' 天',
        timerDays > 0 && '其中 ' + timerDays + ' 天有定时唤醒记录'].filter(Boolean);
      const item = card(topic, meta.join(' · '),
        [latest?.at && stamp(latest.at), changes[latest?.action], latest?.detail, latest?.related].filter(Boolean).join(' · '));
      const fold = node('details');
      fold.className = 'interest-history';
      fold.append(node('summary', '回看变化与联系'));
      let opened = false;
      const readPage = async (offset = 0) => {
        const page = await api('/api/life/interests?' + new URLSearchParams({ topic, offset }));
        if (!offset && page.links?.length) fold.append(node('p', '提到的联系 · ' + page.links.join('、')));
        const rows = node('ol');
        rows.tabIndex = -1;
        for (const e of page.events) {
          const row = node('li');
          row.append(node('small', postDate.format(new Date(e.at)) + ' · ' + origins[e.origin]),
            node('p', [changes[e.action], e.detail, e.related].filter(Boolean).join(' · ')));
          if (e.artifact) row.append(node('p', e.artifact.path + ' · ' + (checks[e.artifact.status] || '未核验')));
          rows.append(row);
        }
        if (!page.events.length) rows.append(node('li', '暂时没有可显示的记录'));
        fold.append(rows);
        if (page.next != null) fold.append(pageButton('更早的记录', () => readPage(page.next)));
        return rows;
      };
      fold.ontoggle = async () => {
        if (!fold.open || opened) return;
        opened = true;
        try { await readPage(); }
        catch (error) {
          opened = false;
          fold.open = false;
          toast(error.message, true);
        }
      };
      item.append(fold);
      return item;
    }

    function addTopics(items, next) {
      const cards = items.map(topicCard);
      topics.append(...cards);
      if (next != null) topics.append(pageButton('更早的主题', async () => {
        const page = await api('/api/life/interests?offset=' + next);
        return addTopics(page.items, page.next);
      }));
      if (cards.length) cards[0].tabIndex = -1;
      return cards[0];
    }
    addTopics(interests, nextInterest);
    for (const r of reflections) {
      const result = r.state === 'withdraw' ? '判断已撤回' : r.judgment || '仍在思考';
      notes.append(card(r.question, [stamp(r.updated), r.revisions && '修订 ' + r.revisions + ' 次'].filter(Boolean).join(' · '),
        result, r.uses ? '手记中的尝试 · 有效 ' + r.worked + ' · 无效 ' + r.failed + ' · 未定 ' + (r.uses - r.worked - r.failed) : '',
        r.rechecks && '复核 ' + r.rechecks + ' 次，按每次尝试的最新判断统计',
        r.lastChecked && '最近核对 · ' + stamp(r.lastChecked)));
    }
    root.replaceChildren(topics, notes);
  }
  function renderReviews({ projects }) {
    list('creativeProjects', projects, '还没有创作版本，完成第一版后会出现在这里。', p => {
      const label = v => (v.version === p.bestVersion ? '★ ' : '') + v.version;
      const preference = (who, choice) => choice && [who, choice.version, choice.reason].filter(Boolean).join(' · ');
      const item = card(p.title, p.kind + ' · ' + p.versions.map(label).join(' → '),
        preference('小鲸的选择', p.selfChoice), preference('你的选择', p.ownerChoice),
        preference('历史选择', p.legacyChoice || (p.manualBest && !p.selfChoice && !p.ownerChoice && { version: p.bestVersion, reason: p.bestReason })),
        !p.manualBest && p.bestReason);
      const grid = node('div');
      grid.className = 'review-versions';
      for (const v of p.versions) {
        const best = v.version === p.bestVersion;
        const panel = node('div');
        if (best) panel.className = 'best';
        panel.append(node('small', stamp(v.createdAt) + (v.verified ? ' · 已校验' : ' · 未校验')),
          node('h4', label(v) + ' · ' + (v.score == null ? '待自评' : v.score + ' / 10')), node('p', v.artifactPath));
        for (const line of [v.visualCritique, v.strengths.length && '优点 · ' + v.strengths.join('、'),
          v.flaws.length && '不足 · ' + v.flaws.join('、'), v.nextFix && '下一版 · ' + v.nextFix]) {
          if (line) panel.append(node('p', line));
        }
        const mine = v.version === p.ownerChoice?.version;
        const reason = node('input');
        reason.type = 'text';
        reason.maxLength = 240;
        reason.placeholder = '喜欢的理由（选填）';
        reason.setAttribute('aria-label', v.version + ' 喜欢的理由');
        reason.value = mine ? p.ownerChoice.reason : '';
        const select = node('button', mine ? '已选这版' : '选为我的偏好');
        select.className = 'btn btn-ghost';
        select.disabled = mine;
        reason.oninput = () => {
          if (!mine) return;
          select.disabled = reason.value.trim() === p.ownerChoice.reason;
          select.textContent = select.disabled ? '已选这版' : '更新理由';
        };
        select.onclick = async () => {
          select.disabled = true;
          try {
            await api('/api/creative/projects/' + encodeURIComponent(p.projectId) + '/select-best',
              { method: 'POST', body: { version: v.version, reason: reason.value.trim() } });
            await refresh('reviews');
          } catch (e) { select.disabled = false; toast(e.message, true); }
        };
        const preview = node('button', '预览');
        preview.className = 'btn btn-ghost';
        const pane = node('div');
        preview.onclick = async () => {
          preview.disabled = true;
          try {
            const content = await previewFile({ path: v.artifactPath });
            pane.replaceChildren(typeof content === 'string' ? node('pre', content) : content);
          } catch (e) { pane.textContent = e.message; }
          finally { preview.disabled = false; }
        };
        panel.append(reason, select, preview, pane);
        grid.append(panel);
      }
      item.append(grid);
      return item;
    });
  }
  function renderGoals({ goals, views = {} }) {
    const labels = { active: '进行中', completed: '已完成', abandoned: '已停止', paused: '已暂停' };
    list('lifeGoals', goals, '还没有长期目标', g => {
      const cp = g.checkpoint;
      const view = views[g.id];
      const files = cp?.artifacts || [];
      const recent = view?.recent || files.slice(-3).reverse().map(path => ({ path }));
      const item = card(view?.title || g.title, labels[g.status] || g.status,
        g.description, (view ? view.step : cp?.stepSummary) || g.progressNotes?.at(-1),
        cp?.obstacle && '遇到的问题 · ' + cp.obstacle, cp?.tried && '尝试过 · ' + cp.tried,
        cp?.nextAction && '下一步 · ' + cp.nextAction,
        ...recent.map(file => [file.path, file.status].filter(Boolean).join(' · ')));
      if (files.length > recent.length || cp?.activity || (view && cp?.stepSummary && !view.step)) {
        const details = node('details');
        details.className = 'interest-history';
        details.append(node('summary', '查看操作记录' + (files.length ? '与全部 ' + files.length + ' 个文件' : '')));
        const activity = cp.activity || (!view?.step && cp.stepSummary);
        if (activity) details.append(node('p', '工具操作 · ' + activity));
        for (const file of files.slice().reverse()) details.append(node('p', file));
        item.append(details);
      }
      return item;
    });
  }
  function countsLine(title, counts, labels) {
    const parts = Object.entries(labels).filter(([k]) => counts?.[k] > 0)
      .map(([k, label]) => label + ' ' + counts[k]);
    return parts.length ? [title, ...parts] : '';
  }
  function toolIssues(u) {
    if (!u?.toolFailures) return '';
    const execution = u.toolFailures - (u.malformedCalls || 0) - (u.unknownTools || 0)
      - (u.restrictedTools || 0) - (u.invalidArguments || 0);
    return countsLine('工具问题', { ...u, execution }, { malformedCalls: '格式错误', incompleteCalls: '其中未闭合', unknownTools: '名称未知',
      restrictedTools: '未开放', invalidArguments: '参数格式错误', execution: '执行失败' });
  }
  function readingCounts(u) {
    if (!u) return '';
    const resumed = n => n ? '（含跨轮 ' + n + '）' : '';
    return ['工具 ' + u.used + ' / ' + u.limit, '阅读 ' + u.deskReads,
      u.autoContinued != null && '自动续页 ' + u.autoContinued + resumed(u.resumedReads),
      u.manualContinued && '按坐标续读 ' + u.manualContinued + resumed(u.manualResumed),
      '重读 ' + u.repeatedPages, u.explicitRereads && '指定重读 ' + u.explicitRereads,
      u.repeatedInReview && '复核中再读同页 ' + u.repeatedInReview,
      u.unchangedViews && '同结果查询 ' + u.unchangedViews, '发现变更 ' + u.changedFiles,
      u.explicitCompletions && '主动结项 ' + u.explicitCompletions,
      u.undeliveredResults && '未送达结果 ' + u.undeliveredResults,
      u.undeliveredReads && (u.undeliveredResults ? '其中' : '') + '未送达正文 ' + u.undeliveredReads].filter(Boolean);
  }
  function renderLife({ entries }) {
    const today = new Date().toDateString();
    list('lifeTimeline', entries, '还没有自主活动记录', e => card(
      e.chosenGoal || e.status || e.summary, (new Date(e.at).toDateString() === today ? '今天 · ' : '') + stamp(e.at),
      e.chosenGoal && (e.status || e.summary?.split(' · ').slice(1, e.toolUsage ? 2 : undefined).join(' · ')),
      readingCounts(e.toolUsage),
      toolIssues(e.toolUsage),
      countsLine('成长手记', e.toolUsage?.growth, { hints: '提示', reads: '查阅', questions: '提问', reflections: '反思',
        attempts: '尝试', rechecks: '复核', withdrawals: '撤回', duplicates: '重复未计', rejected: '操作未成功' }),
      countsLine('兴趣记录', e.toolUsage?.interests, { hints: '提示', reads: '查阅', written: '记录', duplicates: '重复未计', rejected: '操作未成功' }),
      e.artifacts?.join(' · '), e.nextPlan && e.nextPlan !== e.chosenGoal && '计划中 · ' + e.nextPlan, e.shareReason));
  }
  function renderRequests({ requests }) {
    const labels = { pending: '待处理', approved: '已批准', rejected: '已拒绝' };
    list('capabilityRequests', requests, '没有能力申请', r => {
      const item = card(r.name, labels[r.status] + ' · ' + r.suggestedType, r.reason);
      if (r.status !== 'pending') return item;
      const actions = node('div');
      actions.className = 'row gap-8';
      for (const decision of ['approve', 'reject']) {
        const approve = decision === 'approve';
        const btn = node('button', approve ? '批准' : '拒绝');
        btn.className = 'btn btn-sm ' + (approve ? 'btn-primary' : 'btn-ghost');
        btn.onclick = async () => {
          for (const b of actions.children) b.disabled = true;
          try {
            await api('/api/capabilities/requests/resolve', { method: 'POST', body: { id: r.id, decision } });
            toast(approve ? '已批准申请，服务仍需单独配置' : '已拒绝申请');
          } catch (e) { toast(e.message, true); }
          finally {
            for (const b of actions.children) b.disabled = false;
            await refresh('requests');
          }
        };
        actions.append(btn);
      }
      item.append(actions);
      return item;
    });
  }
  const states = { queued: '排队中', running: '进行中', waiting_input: '等你补充', paused_budget: '步数用尽',
    checkpointed: '已暂停', verifying: '验收中', completed: '已完成', delivery_failed: '交付失败', failed: '未完成', cancelled: '已取消' };
  function renderProgress({ tasks, studioHealth }) {
    $('studioLights').replaceChildren(...['Blender', 'Godot', 'Zotero'].map(name => {
      const health = studioHealth[name.toLowerCase()];
      const lamp = node('span', name + (health?.available ? ' 可用' : ' 未检测到'));
      lamp.className = health?.available ? 'ready' : '';
      if (health?.lastSuccessAt) lamp.title = '最近成功 · ' + stamp(health.lastSuccessAt);
      return lamp;
    }));
    const current = tasks.filter(t => !['completed', 'cancelled'].includes(t.status));
    const recent = tasks.filter(t => t.status === 'completed').slice(0, 5);
    list('taskProgress', current.concat(recent), '暂时没有后台任务', t => {
      const last = t.artifactChecks.at(-1);
      const item = card(t.displayTitle || t.title, (t.kind === 'owner_task' ? '主人任务' : '自主项目') + ' · ' + t.stepsDone + ' / ' + t.maxSteps + ' 步',
        t.lastTool && '最近工具 · ' + t.lastTool,
        last && '最新产物 · ' + last.path + (last.ok ? ' ✓' : ' · ' + last.error),
        t.nextStep && '下一步 · ' + t.nextStep, t.lastError, t.deliveryStatus === 'failed' && 'QQ 发送失败',
        t.deliveryStatus === 'partial' && 'QQ 部分送达');
      const badge = node('span', t.kind === 'autonomous_project' && !t.projectPaused && t.status === 'checkpointed'
        ? '已存断点' : states[t.status]);
      badge.className = 'task-state ' + t.status;
      item.prepend(badge);
      const project = t.kind === 'autonomous_project';
      const actions = [];
      if (['paused_budget', 'checkpointed', 'failed'].includes(t.status)) actions.push('resume');
      if (t.status === 'running' || (project && !t.projectPaused && ['queued', 'checkpointed', 'paused_budget'].includes(t.status)))
        actions.push('pause');
      for (const action of actions) {
        const pause = action === 'pause';
        const btn = node('button', pause ? '暂停' : '继续');
        btn.className = 'btn btn-ghost btn-sm';
        btn.onclick = async () => {
          btn.disabled = true;
          try {
            await api('/api/tasks/' + encodeURIComponent(t.id) + '/' + action, { method: 'POST', body: {} });
            await refresh('space');
          } catch (error) { toast(error.message, true); btn.disabled = false; }
        };
        item.append(btn);
      }
      return item;
    });
  }
  function renderToday({ entries, timeZone }) {
    list('todayTrail', entries, '今天还没有活动记录', e =>
      card(e.summary, new Date(e.at).toLocaleTimeString('zh-CN', { timeZone, hour: '2-digit', minute: '2-digit' }),
        e.evidenceAnchors.join(' · ')));
  }
  function renderPortrait({ selfPortrait }) {
    const { beliefs = [], skills = [] } = selfPortrait;
    const cards = beliefs.slice(0, 3).map(b => card(b.statement, '稳定认知 · ' + b.evidenceCount + ' 条证据'));
    if (skills.length) cards.push(card('已确认技能 · ' + skills.length + ' 项',
      skills.slice(0, 3).map(s => s.subject || s.statement).join('、')));
    list('cognitivePortrait', cards, '还在积累跨事件证据，暂无稳定偏好。', item => item);
  }
  function renderLab({ failures = [], experiments = [], failureClusters = [], memoryPerf }) {
    const states = { hypothesis: '待离线评估', repro_defined: '待复现', sandbox_tested: '已测试', baseline_compared: '已对比',
      canary_active: '灰度中', promoted: '已晋升', rolled_back: '已回滚' };
    const summary = node('div');
    summary.className = 'lab-metrics';
    const labels = { policy_blocked: '策略拦截', rate_limit_429: '限流', forbidden_403: '权限拒绝', tool_error: '工具故障' };
    const top = failureClusters.filter(c => c.category !== 'policy_blocked').slice(0, 3)
      .map(c => [c.source, labels[c.category] || c.category].filter(Boolean).join('/') + ' ' + c.count + ' 次');
    const blocked = failureClusters.filter(c => c.category === 'policy_blocked').reduce((total, c) => total + c.count, 0);
    summary.append(node('p', '高频失败 · ' + (top.join('、') || '暂无') + ' · 策略拦截 ' + blocked + ' 次'));
    const draftButton = node('button', '从高频故障生成实验');
    draftButton.type = 'button';
    draftButton.className = 'btn btn-ghost';
    draftButton.onclick = async () => {
      if (draftButton.disabled) return;
      draftButton.disabled = true;
      try {
        const { experiments } = await api('/api/evolution/lab/auto-draft', { method: 'POST', body: {} });
        toast(experiments.length ? `已生成 ${experiments.length} 个待评估实验` : '暂无符合条件的新实验');
        await refresh('lab');
      } catch (error) {
        draftButton.disabled = false;
        toast(error.message, true);
      }
    };
    summary.append(draftButton);
    if (memoryPerf) {
      const { incrementalUpdates, cacheHits, lastProjectionMs } = memoryPerf;
      const duration = Number.isFinite(lastProjectionMs) ? Number(lastProjectionMs.toFixed(2)) : '—';
      summary.append(node('p', `增量更新 ${incrementalUpdates} 次 · 缓存命中 ${cacheHits} 次 · 最近投影 ${duration} ms`));
    }
    if (!experiments.length) summary.append(node('p', '已记录 ' + failures.length + ' 起失败，暂无实验。'));
    $('evolutionSummary').replaceChildren(summary, ...experiments.map((e, index) => {
      const meta = [index ? '实验' : '最近实验', states[e.status] || e.status, e.deploymentState];
      const item = card(e.hypothesis, meta.filter(Boolean).join(' · '), e.rollbackReason);
      if (['canary_active', 'promoted'].includes(e.status) && e.deploymentState === 'experiment_only') {
        const button = node('button', '转为待审批提案');
        button.type = 'button';
        button.className = 'btn btn-ghost';
        button.onclick = async () => {
          if (button.disabled) return;
          button.disabled = true;
          try {
            await api('/api/evolution/lab/' + encodeURIComponent(e.id) + '/propose', { method: 'POST' });
            toast('已转为待审批提案');
            await refresh('lab');
          } catch (error) {
            button.disabled = false;
            toast(error.message, true);
          }
        };
        item.append(button);
      }
      return item;
    }));
  }
  const panels = {
    cognition: ['/api/cognitive/world', 'cognitivePortrait', renderPortrait],
    lab: ['/api/evolution/lab', 'evolutionSummary', renderLab],
    progress: ['/api/tasks/ledger', 'taskProgress', renderProgress],
    today: ['/api/life/today', 'todayTrail', renderToday],
    growth: ['/api/life/growth', 'growthReview', renderGrowth],
    reviews: ['/api/creative/projects', 'creativeProjects', renderReviews],
    profile: ['/api/space', 'spaceStatus', renderSpace],
    goals: ['/api/life-goals', 'lifeGoals', renderGoals],
    journal: ['/api/life-journal', 'lifeTimeline', renderLife],
    requests: ['/api/capabilities/requests', 'capabilityRequests', renderRequests],
    catalog: ['/api/mcp/catalog', 'mcpCatalog', ({ catalog }) =>
      list('mcpCatalog', catalog, '暂无推荐', c => card(c.name, c.transport, c.guidance, c.tools.map(t => t.name).join(' · ')))],
  };
  const versions = {};
  async function refresh(tab) {
    const keys = tab === 'space' ? ['profile', 'growth', 'reviews', 'goals', 'journal', 'progress', 'today', 'cognition', 'lab'] : tab === 'models' ? ['requests', 'catalog'] : [tab];
    await Promise.all(keys.map(async key => {
      const [url, id, render] = panels[key];
      if (!$(id)) return;
      const version = versions[key] = (versions[key] || 0) + 1;
      try {
        const data = await api(url);
        if (versions[key] === version) render(data);
      } catch (e) {
        if (versions[key] === version) $(id).textContent = '加载失败 · ' + e.message;
      }
    }));
  }
  if ($('tab-space')) {
    window.XJOcean = { refresh };
    if ($('taskProgress')) window.setInterval?.(() => {
      if (document.hidden || !$('tab-space').getClientRects().length || $('taskProgress').contains(document.activeElement)) return;
      void refresh('progress');
      void refresh('today');
    }, 4000);
    $('reloadSpace').onclick = () => refresh('space');
    $('btnRefreshOverview').addEventListener('click', () => refresh('profile'));
    void refresh('profile');
  }

  function stopSpeakingNow() {
    try { window.speechSynthesis?.cancel?.(); } catch {}
    document.querySelectorAll('audio').forEach((a) => { try { a.pause(); a.currentTime = 0; } catch {} });
  }

  function inferMoodBadge(text) {
    const t = String(text || '');
    if (/哈哈|嘿嘿|笑死|开心|太棒|好玩|可爱/.test(t)) return '😄 开心';
    if (/无语|吐槽|离谱|服了|白折腾|头大/.test(t)) return '😑 吐槽';
    if (/担心|难过|抱抱|委屈|辛苦/.test(t)) return '🥺 关心';
    if (/提醒|注意|结论|首先|方案|排查/.test(t)) return '🧐 认真';
    return '🐋 陪聊中';
  }

  window.addEventListener('xj:assistant-reply', (e) => {
    const badge = $('stageMoodBadge');
    if (badge && !$("stageFrame")?.dataset.mood) badge.textContent = inferMoodBadge(e.detail?.text || '');
  });

  // ── 0. 伴侣浮窗 & 一起看状态同步 ──
  let watchTogetherActive = false;
  async function syncWatchButton() {
    const btn = $('btnWatchTogether');
    if (!btn) return;
    try {
      const d = await api('/api/watch-together/status');
      watchTogetherActive = Boolean(d?.status?.active);
      btn.textContent = watchTogetherActive ? `⏹ 陪看中(${d.status.modeLabel || '开'})` : '🎬 陪我看';
      btn.classList.toggle('btn-primary', watchTogetherActive);
      btn.classList.toggle('btn-ghost', !watchTogetherActive);
    } catch {}
  }
  window.addEventListener('xj:watch-state', () => { void syncWatchButton(); });
  setTimeout(() => { void syncWatchButton(); }, 500);

  // ── 1. 语音输入 + 打断 ──
  const voice = window.__xjVoiceController;
  let single = null;
  function toggleVoiceInput() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { toast('当前浏览器不支持语音识别', true); return; }
    if (single) { try { single.stop(); } catch {} return; }
    if (voice.active) { toast('请先结束连续通话'); return; }
    let submitted = false;
    let interrupting = voice.state === 'speaking' || voice.state === 'thinking';
    if (interrupting) voice.interrupt();
    else stopSpeakingNow();
    const recognition = new SR();
    voice.active = single = recognition;
    recognition.lang = 'zh-CN';
    recognition.interimResults = true;
    recognition.continuous = false;
    const btn = $('btnVoiceInput');
    recognition.onstart = () => { if (btn) btn.textContent = '⏹️ 停止录音'; };
    recognition.onresult = (ev) => {
      if (voice.active !== recognition || submitted) return;
      let text = '';
      for (let i = 0; i < ev.results.length; i += 1) text += ev.results[i][0]?.transcript || '';
      interrupting ||= voice.state === 'speaking' || voice.state === 'thinking';
      if (interrupting) {
        submitted = Boolean(text.trim() && ev.results[ev.results.length - 1]?.isFinal);
        voice.receive(text.trim(), submitted);
      } else {
        const input = $('chatInput');
        if (input && text.trim()) input.value = text.trim();
      }
    };
    recognition.onerror = (ev) => { toast(`语音识别中止：${ev.error || '未知'}`, true); };
    recognition.onend = () => { if (voice.active !== recognition) return; voice.active = single = null; if (btn) btn.textContent = '🎤 语音'; };
    try { recognition.start(); } catch (err) { recognition.onend(); toast(`启动语音识别失败：${err.message}`, true); }
  }

  // ── 2. 记忆演化时间线 ──
  async function refreshMemoryTimeline() {
    const box = $('memTimelineList');
    if (!box) return;
    try {
      const trust = $('memTimelineTrust')?.value || 'all';
      const data = await api(`/api/memory/timeline?trust=${encodeURIComponent(trust)}&limit=60`);
      const s = data.summary || {};
      if ($('memTimelineSummary')) {
        $('memTimelineSummary').textContent = `总计 ${s.total || 0} · 高信任 ${s.high || 0} · 低信任只读 ${s.low || 0} · 已替代 ${s.superseded || 0}`;
      }
      const items = data.items || [];
      box.innerHTML = items.length ? items.map((it) => {
        const trustPill = it.trustLevel === 'high'
          ? '<span class="pill pill-ok">高信任</span>'
          : '<span class="pill pill-warn">低信任只读</span>';
        const sub = `${it.sourceChannel || it.visibility} · ${it.status}${it.supersededBy ? ' · 已被替代' : ''} · ${String(it.updatedAt || it.occurredAt || '').replace('T', ' ').slice(0, 16)}`;
        return `<div class="mem-item">
          <div class="row between wrap gap-8">
            <div><strong>${esc(it.title || it.id)}</strong> ${trustPill}</div>
            <div class="row gap-8">
              ${it.status === 'forgotten' ? '<span class="pill pill-muted">已永久遗忘</span>' : (it.status === 'active'
                ? `<button class="btn btn-ghost btn-sm" data-tl-act="archive" data-id="${esc(it.id)}">归档</button><button class="btn btn-danger-ghost btn-sm" data-tl-act="forget" data-id="${esc(it.id)}">遗忘</button>`
                : `<button class="btn btn-ghost btn-sm" data-tl-act="restore" data-id="${esc(it.id)}">恢复</button><button class="btn btn-danger-ghost btn-sm" data-tl-act="forget" data-id="${esc(it.id)}">遗忘</button>`)}
            </div>
          </div>
          <div class="muted">${esc(sub)}</div>
          <div>${esc(String(it.text || '').slice(0, 180))}</div>
        </div>`;
      }).join('') : '<div class="muted">当前筛选下暂无演化记录。</div>';
    } catch (err) {
      box.innerHTML = `<div class="muted">加载时间线失败：${esc(err.message)}</div>`;
    }
  }

  // ── 3. 表情包库 & 定时提醒 ──
  async function refreshStickers() {
    const box = $('stickerList');
    if (!box) return;
    try {
      const data = await api('/api/stickers');
      const items = data.items || [];
      box.innerHTML = items.length ? items.map((it) => `
        <div class="mem-item row between wrap gap-8" style="align-items:center;">
          <div class="row gap-8" style="align-items:center;">
            <img src="/api/stickers/file/${encodeURIComponent(it.file)}?token=${encodeURIComponent(window.__XJ_TOKEN__ || '')}" style="width:42px;height:42px;object-fit:cover;border-radius:6px;" />
            <div><strong>${esc(it.name)}</strong><div class="muted">${esc((it.tags || []).join(' · '))}</div></div>
          </div>
          <button class="btn btn-danger-ghost btn-sm" data-stk-del="${esc(it.id)}">删除</button>
        </div>`).join('') : '<div class="muted">暂无表情包，上传图片后小鲸聊天时可按情绪自动配图。</div>';
    } catch {}
  }

  async function refreshReminders() {
    const box = $('reminderList');
    if (!box) return;
    try {
      const data = await api('/api/reminders');
      const items = data.items || [];
      box.innerHTML = items.length ? items.map((it) => {
        const dueLabel = it.dueAt ? new Date(it.dueAt).toLocaleString('zh-CN', { hour12: false }) : '';
        const stText = it.status === 'pending' ? '待触发' : it.status === 'failed' ? '投递失败' : it.status === 'sending' ? '发送中' : '已提醒';
        const stCls = it.status === 'pending' ? 'pill-ok' : it.status === 'failed' ? 'pill-err' : 'pill-muted';
        return `
        <div class="mem-item row between wrap gap-8" style="align-items:center;">
          <div>
            <strong>${esc(it.text)}</strong>
            <span class="pill ${stCls}">${stText}</span>
            <div class="muted">触发时间：${esc(dueLabel)}${it.error ? ` · ${esc(it.error)}` : ''}</div>
          </div>
          <button class="btn btn-danger-ghost btn-sm" data-rem-del="${esc(it.id)}">删除</button>
        </div>`;
      }).join('') : '<div class="muted">暂无定时提醒；也可直接在私聊说「30分钟后提醒我喝水」。</div>';
    } catch {}
  }

  // ── 4. B 站账号 UID 配置与扫码登录 ──
  let biliQrTimer = null;
  let biliQrEpoch = 0;
  function stopBiliQrPoll() {
    biliQrEpoch += 1;
    if (biliQrTimer) { clearTimeout(biliQrTimer); biliQrTimer = null; }
  }
  function renderBiliAccount(acc) {
    if (!acc) return;
    const pill = $('biliAccStatusPill');
    if (pill) {
      pill.textContent = acc.hasCredentials ? '已登录（可发私信）' : '未登录（需扫码）';
      pill.className = `pill ${acc.hasCredentials ? 'pill-ok' : 'pill-warn'}`;
    }
    if ($('biliOwnerMidInput') && document.activeElement !== $('biliOwnerMidInput')) $('biliOwnerMidInput').value = acc.ownerMid || '';
    if ($('biliOwnerNameInput') && document.activeElement !== $('biliOwnerNameInput')) $('biliOwnerNameInput').value = acc.ownerName || '';
    if ($('biliSelfMidInput') && document.activeElement !== $('biliSelfMidInput')) $('biliSelfMidInput').value = acc.selfMid || '';
    if ($('biliSelfNameInput') && document.activeElement !== $('biliSelfNameInput')) $('biliSelfNameInput').value = acc.selfName || '';
    if ($('biliAccMeta')) {
      const t = acc.savedAt ? `上次扫码更新：${new Date(acc.savedAt).toLocaleString('zh-CN', { hour12: false })}` : '尚未扫码登录';
      $('biliAccMeta').textContent = `${t} · 修改 UID 或重新扫码后立即生效`;
    }
  }
  async function refreshBiliAccount() {
    if (!$('biliAccStatusPill')) return;
    try {
      const d = await api('/api/bili/account');
      renderBiliAccount(d.account);
    } catch {}
  }
  setTimeout(() => { void refreshBiliAccount(); }, 500);
  async function startBiliQrFlow() {
    stopBiliQrPoll();
    const myEpoch = biliQrEpoch;
    const statusEl = $('biliQrStatus');
    const imgEl = $('biliQrImg');
    const btn = $('btnBiliStartQr');
    if (btn) btn.disabled = true;
    if (statusEl) statusEl.textContent = '正在向 B 站申请新二维码…';
    try {
      const d = await api('/api/bili/qr/start', { method: 'POST', body: {} });
      if (myEpoch !== biliQrEpoch) return;
      if (imgEl && d.qrImageDataUrl) {
        imgEl.src = d.qrImageDataUrl;
        imgEl.classList.remove('hidden');
      }
      if (statusEl) statusEl.textContent = d.qrImageDataUrl ? '请用手机 B 站扫码登录小鲸账号（3 分钟有效）' : `二维码图片拉取失败，可手动访问：${d.qrUrl}`;
      const key = d.qrcodeKey;
      let ticks = 0;
      const pollOnce = async () => {
        if (myEpoch !== biliQrEpoch) return;
        ticks += 1;
        if (ticks > 95) {
          stopBiliQrPoll();
          if (statusEl) statusEl.textContent = '二维码已超时，请点「生成 / 刷新扫码二维码」重刷';
          return;
        }
        try {
          const p = await api(`/api/bili/qr/poll?key=${encodeURIComponent(key)}`);
          if (myEpoch !== biliQrEpoch) return;
          if (statusEl && p.message) statusEl.textContent = p.message;
          if (p.state === 'confirmed') {
            stopBiliQrPoll();
            if (imgEl) imgEl.classList.add('hidden');
            renderBiliAccount(p.account);
            toast('B 站扫码登录成功，凭据已即时生效！');
            return;
          }
          if (p.state === 'expired' || p.state === 'error') {
            stopBiliQrPoll();
            return;
          }
        } catch (err) {
          if (myEpoch !== biliQrEpoch) return;
          if (statusEl) statusEl.textContent = `扫码轮询报错：${err.message}（可点上方重新生成二维码）`;
          toast(`B 站扫码失败：${err.message}`, true);
          stopBiliQrPoll();
          return;
        }
        biliQrTimer = setTimeout(pollOnce, 2000);
      };
      biliQrTimer = setTimeout(pollOnce, 2000);
    } catch (err) {
      if (statusEl) statusEl.textContent = `生成二维码失败：${err.message}`;
      toast(err.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  document.addEventListener('change', async (e) => {
    const t = e.target;
    if (t?.id === 'memTimelineTrust') void refreshMemoryTimeline();
    if (t?.id === 'stickerFileInput' && t.files?.[0]) {
      const file = t.files[0];
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const tags = $('stickerTagsInput')?.value?.trim() || '';
          toast('正在导入表情包并自动打标签…');
          await api('/api/stickers', { method: 'POST', body: { dataUrl: reader.result, name: file.name.replace(/\.[^.]+$/, ''), tags, public: $('stickerPublic')?.checked === true } });
          if ($('stickerPublic')) $('stickerPublic').checked = false;
          if ($('stickerTagsInput')) $('stickerTagsInput').value = '';
          toast('表情包已入库');
          void refreshStickers();
        } catch (err) { toast(`上传失败：${err.message}`, true); }
        finally { t.value = ''; }
      };
      reader.readAsDataURL(file);
    }
  });

  document.addEventListener('click', async (e) => {
    const t = e.target;
    if (!(t instanceof HTMLElement)) return;
    if (t.id === 'btnVoiceInput') { toggleVoiceInput(); return; }
    if (t.closest('#btnOverlayToggle')) {
      if (window.chrome?.webview?.postMessage) {
        window.chrome.webview.postMessage('overlay-toggle');
      } else {
        window.open('/overlay.html', 'xiaojing_overlay', 'width=410,height=540,resizable=yes');
      }
      return;
    }
    if (t.id === 'btnWatchTogether') {
      try {
        if (watchTogetherActive) {
          await api('/api/watch-together/stop', { method: 'POST', body: {} });
          toast('已关闭「一起看 / 陪玩」陪伴模式');
        } else {
          await api('/api/watch-together/start', { method: 'POST', body: { mode: 'watch' } });
          toast('已开启「一起看」陪伴模式（可点「🪟 伴侣浮窗」置顶半透明陪聊）');
        }
        await syncWatchButton();
      } catch (err) { toast(err.message, true); }
      return;
    }
    if (t.id === 'btnRefreshTimeline' || t.closest('[data-tab="memory"]')) { setTimeout(() => { void refreshMemoryTimeline(); }, 120); }
    if (t.closest('[data-tab="channels"]')) { setTimeout(() => { void refreshStickers(); void refreshReminders(); void refreshBiliAccount(); }, 120); }
    if (t.id === 'btnBiliSaveAccount') {
      try {
        const d = await api('/api/bili/account', {
          method: 'POST',
          body: {
            ownerMid: $('biliOwnerMidInput')?.value?.trim() ?? '',
            ownerName: $('biliOwnerNameInput')?.value?.trim() ?? '',
            selfMid: $('biliSelfMidInput')?.value?.trim() ?? '',
            selfName: $('biliSelfNameInput')?.value?.trim() ?? '',
          },
        });
        renderBiliAccount(d.account);
        toast('B 站 UID 配置已保存并立即生效');
      } catch (err) { toast(err.message, true); }
      return;
    }
    if (t.id === 'btnBiliStartQr') { void startBiliQrFlow(); return; }
    if (t.id === 'btnBiliImportCookie') {
      const raw = $('biliCookieImportInput')?.value?.trim() || '';
      if (!raw) { toast('请先粘贴包含 SESSDATA 和 bili_jct 的 Cookie 字符串', true); return; }
      try {
        const d = await api('/api/bili/account/cookie', { method: 'POST', body: { cookie: raw } });
        if ($('biliCookieImportInput')) $('biliCookieImportInput').value = '';
        renderBiliAccount(d.account);
        toast('B 站 Cookie 导入成功，已立即生效！');
      } catch (err) { toast(err.message, true); }
      return;
    }
    if (t.id === 'btnBiliLogout') {
      try {
        stopBiliQrPoll();
        const d = await api('/api/bili/account/logout', { method: 'POST', body: {} });
        renderBiliAccount(d.account);
        $('biliQrImg')?.classList.add('hidden');
        toast('已清除 B 站登录凭据');
      } catch (err) { toast(err.message, true); }
      return;
    }
    if (t.id === 'btnUploadSticker') { $('stickerFileInput')?.click(); return; }
    if (t.id === 'btnAddReminder') {
      const rawText = $('reminderQuickInput')?.value?.trim() || '';
      if (!rawText) { toast('请输入如：30分钟后提醒我喝水', true); return; }
      try {
        await api('/api/reminders', { method: 'POST', body: { rawText } });
        if ($('reminderQuickInput')) $('reminderQuickInput').value = '';
        toast('已设定精准定时提醒');
        void refreshReminders();
      } catch (err) { toast(err.message, true); }
      return;
    }
    const tlBtn = t.closest('[data-tl-act]');
    if (tlBtn) {
      try {
        await api('/api/memory/action', { method: 'POST', body: { id: tlBtn.dataset.id, action: tlBtn.dataset.tlAct } });
        toast('已更新记忆状态');
        void refreshMemoryTimeline();
      } catch (err) { toast(err.message, true); }
      return;
    }
    const stkDel = t.closest('[data-stk-del]');
    if (stkDel) {
      await api('/api/stickers/delete', { method: 'POST', body: { id: stkDel.dataset.stkDel } });
      void refreshStickers();
      return;
    }
    const remDel = t.closest('[data-rem-del]');
    if (remDel) {
      await api('/api/reminders/delete', { method: 'POST', body: { id: remDel.dataset.remDel } });
      void refreshReminders();
    }
  });
})();
