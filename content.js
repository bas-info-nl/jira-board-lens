// Jira Board Lens — content script for Jira Cloud boards.
//
// Two things:
//  1. A "Lens" focus view: a full-screen, decluttered version of the board
//     (key, summary, assignee initials, age) with stats and filters on top.
//  2. Small age badges next to issue keys on the real board.
//
// All data comes from Jira's own REST API on the same site, using your
// existing login. Nothing leaves the browser.
//
// "Age" = time since the issue entered its current status *category*
// (To Do / In Progress / Done), from Jira's statuscategorychangedate field.
// Moving between two In Progress statuses (e.g. "In Progress" → "Review")
// does not reset it.

(() => {
  'use strict';

  const DEFAULTS = { warnDays: 3, staleDays: 7, showDone: false, decorateBoard: true };
  const KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;
  const DAY = 864e5;
  const MAX_ISSUES = 1000;

  let settings = { ...DEFAULTS };
  let boardId = null;
  let data = null; // { boardId, name, type, scope, columns, issues: Map, loadedAt, error }
  let loadPromise = null;
  let overlay = null;
  let fab = null;
  const view = { filter: 'all', assignee: '', sort: 'rank' };

  // ---------------------------------------------------------------- settings

  chrome.storage.sync.get(DEFAULTS, (stored) => {
    settings = { ...DEFAULTS, ...stored };
    recompute();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    for (const [k, v] of Object.entries(changes)) settings[k] = v.newValue;
    recompute();
  });

  // ---------------------------------------------------------------- helpers

  // Firefox runs content-script fetch() as the extension; content.fetch runs it
  // as the page, so Jira sees a normal same-origin request with your cookies.
  /* global content */
  const pageFetch =
    typeof content !== 'undefined' && content && typeof content.fetch === 'function'
      ? content.fetch.bind(content)
      : fetch;

  async function api(path) {
    const res = await pageFetch(new URL(path, location.origin).href, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} — ${path.split('?')[0]}`);
    return res.json();
  }

  // Jira returns offsets like +0100; make them ISO (+01:00) before parsing.
  const parseDate = (s) => (s ? Date.parse(String(s).replace(/([+-]\d{2})(\d{2})$/, '$1:$2')) : NaN);

  const ageDays = (it) => (Number.isFinite(it.since) ? (Date.now() - it.since) / DAY : 0);
  const fmtDays = (d) => (d < 1 ? '<1d' : `${Math.floor(d)}d`);

  function levelOf(it) {
    if (it.category === 'done') return 'done';
    if (it.category !== 'indeterminate') return 'todo'; // waiting in To Do is not "stale"
    const age = ageDays(it);
    if (age >= settings.staleDays) return 'stale';
    if (age >= settings.warnDays) return 'warn';
    return 'ok';
  }

  function tip(it) {
    const cat = { new: 'To Do', indeterminate: 'In Progress', done: 'Done' }[it.category] || 'this category';
    const since = Number.isFinite(it.since) ? new Date(it.since).toLocaleDateString() : '?';
    const idle = Number.isFinite(it.updated) ? fmtDays((Date.now() - it.updated) / DAY) : '?';
    return `${it.statusName} · in ${cat} since ${since} · last updated ${idle} ago${it.flagged ? ' · flagged' : ''}`;
  }

  function initials(name) {
    if (!name) return '–';
    return name.split(/\s+/).filter(Boolean).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
  }

  function h(tag, attrs = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid instanceof Node ? kid : String(kid));
    }
    return el;
  }

  function boardIdFromUrl() {
    const m = location.pathname.match(/\/boards\/(\d+)/) || location.search.match(/[?&]rapidView=(\d+)/);
    return m ? m[1] : null;
  }

  // ---------------------------------------------------------------- data

  let flagFieldIds = null;
  async function flaggedFieldIds() {
    if (flagFieldIds) return flagFieldIds;
    try {
      const fields = await api('/rest/api/3/field');
      flagFieldIds = fields.filter((f) => /^flagged$/i.test(f.name)).map((f) => f.id);
    } catch {
      flagFieldIds = [];
    }
    return flagFieldIds;
  }

  async function fetchIssues(path, fields) {
    const out = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let startAt = 0; out.length < MAX_ISSUES; ) {
      const page = await api(
        `${path}${sep}startAt=${startAt}&maxResults=100&fields=${encodeURIComponent(fields.join(','))}`
      );
      const batch = page.issues || [];
      out.push(...batch);
      startAt += batch.length;
      if (!batch.length || startAt >= (page.total ?? 0)) break;
    }
    return out;
  }

  function normalize(raw, flagIds) {
    const f = raw.fields || {};
    return {
      key: raw.key,
      summary: f.summary || '',
      statusId: f.status ? String(f.status.id) : '',
      statusName: f.status?.name || '',
      category: f.status?.statusCategory?.key || '',
      assignee: f.assignee?.displayName || '',
      since: parseDate(f.statuscategorychangedate) || parseDate(f.created),
      updated: parseDate(f.updated),
      flagged: flagIds.some((id) => (Array.isArray(f[id]) ? f[id].length > 0 : Boolean(f[id]))),
    };
  }

  async function loadBoard(id) {
    const [board, config, flagIds] = await Promise.all([
      api(`/rest/agile/1.0/board/${id}`),
      api(`/rest/agile/1.0/board/${id}/configuration`),
      flaggedFieldIds(),
    ]);
    const fields = ['summary', 'status', 'assignee', 'created', 'updated', 'statuscategorychangedate', ...flagIds];

    let raw = [];
    let scope = '';
    if (board.type === 'scrum') {
      const sprints = (await api(`/rest/agile/1.0/board/${id}/sprint?state=active`)).values || [];
      for (const sp of sprints) raw.push(...(await fetchIssues(`/rest/agile/1.0/sprint/${sp.id}/issue`, fields)));
      scope = sprints.map((s) => s.name).join(', ');
    }
    if (!scope) {
      const jql = 'statusCategory != Done OR updated >= -14d';
      raw = await fetchIssues(`/rest/agile/1.0/board/${id}/issue?jql=${encodeURIComponent(jql)}`, fields);
      scope = board.type === 'scrum' ? 'No active sprint — board issues' : 'Open issues + done in the last 14 days';
    }

    const columns = (config.columnConfig?.columns || []).map((c) => ({
      name: c.name,
      statusIds: new Set((c.statuses || []).map((s) => String(s.id))),
    }));
    const issues = new Map();
    for (const r of raw) if (!issues.has(r.key)) issues.set(r.key, normalize(r, flagIds));

    return { name: board.name, type: board.type, scope, columns, issues, loadedAt: Date.now(), error: null };
  }

  function ensureData(force = false) {
    if (!boardId) return Promise.resolve(null);
    if (!force && data && data.boardId === boardId) return Promise.resolve(data);
    if (loadPromise) return loadPromise;
    const id = boardId;
    loadPromise = loadBoard(id)
      .then((d) => {
        if (id === boardId) data = { ...d, boardId: id };
      })
      .catch((err) => {
        if (id === boardId) data = { boardId: id, error: err.message, issues: new Map(), columns: [] };
      })
      .finally(() => {
        loadPromise = null;
        recompute();
      });
    return loadPromise;
  }

  function recompute() {
    if (overlay) renderOverlay();
    scheduleDecorate();
  }

  // ---------------------------------------------------------------- focus view

  function openOverlay() {
    if (overlay || !boardId) return;
    overlay = h('div', { class: 'jbl-overlay', role: 'dialog', 'aria-label': 'Board Lens' });
    document.body.append(overlay);
    document.documentElement.classList.add('jbl-open');
    renderOverlay();
    ensureData();
  }

  function closeOverlay() {
    if (!overlay) return;
    overlay.remove();
    overlay = null;
    document.documentElement.classList.remove('jbl-open');
  }

  function renderOverlay() {
    if (!overlay) return;
    overlay.replaceChildren();

    const closeBtn = h('button', { class: 'jbl-btn', title: 'Close (Esc)', onclick: closeOverlay }, '✕');
    const refreshBtn = h('button', { class: 'jbl-btn', title: 'Reload from Jira', onclick: () => ensureData(true) }, '↻');

    if (!data || data.boardId !== boardId) {
      overlay.append(h('div', { class: 'jbl-head' }, h('div', { class: 'jbl-title' }, 'Loading board…'), closeBtn));
      return;
    }
    if (data.error) {
      overlay.append(
        h('div', { class: 'jbl-head' }, h('div', { class: 'jbl-title' }, 'Could not load this board'), refreshBtn, closeBtn),
        h('div', { class: 'jbl-error' }, data.error)
      );
      return;
    }

    const all = [...data.issues.values()].map((it) => ({ ...it, level: levelOf(it), age: ageDays(it) }));
    const active = all.filter((i) => i.category === 'indeterminate');
    const stale = active.filter((i) => i.level === 'stale').length;
    const warn = active.filter((i) => i.level === 'warn').length;
    const flagged = all.filter((i) => i.flagged && i.category !== 'done').length;
    const ages = active.map((i) => i.age).sort((a, b) => a - b);
    const median = ages.length ? ages[Math.floor(ages.length / 2)] : 0;

    const chip = (label, value, filter, cls = '') =>
      h(
        'button',
        {
          class: `jbl-chip ${cls}${view.filter === filter ? ' jbl-chip-on' : ''}`,
          onclick: () => {
            view.filter = view.filter === filter ? 'all' : filter;
            renderOverlay();
          },
        },
        h('span', { class: 'jbl-chip-value' }, value),
        label
      );

    const assignees = [...new Set(all.map((i) => i.assignee || 'Unassigned'))].sort();
    const assigneeSelect = h(
      'select',
      {
        class: 'jbl-select',
        onchange: (e) => {
          view.assignee = e.target.value;
          renderOverlay();
        },
      },
      h('option', { value: '', selected: view.assignee === '' }, 'Everyone'),
      assignees.map((a) => h('option', { value: a, selected: view.assignee === a }, a))
    );
    const sortSelect = h(
      'select',
      {
        class: 'jbl-select',
        onchange: (e) => {
          view.sort = e.target.value;
          renderOverlay();
        },
      },
      h('option', { value: 'rank', selected: view.sort === 'rank' }, 'Board order'),
      h('option', { value: 'age', selected: view.sort === 'age' }, 'Oldest first')
    );

    overlay.append(
      h(
        'div',
        { class: 'jbl-head' },
        h('div', { class: 'jbl-title' }, data.name, h('span', { class: 'jbl-scope' }, data.scope)),
        h(
          'div',
          { class: 'jbl-chips' },
          chip('in progress', active.length, 'all'),
          chip(`stale ≥${settings.staleDays}d`, stale, 'stale', 'jbl-chip-stale'),
          chip(`aging ≥${settings.warnDays}d`, warn, 'warn', 'jbl-chip-warn'),
          chip('flagged', flagged, 'flagged', 'jbl-chip-flag'),
          h('span', { class: 'jbl-chip jbl-chip-static' }, h('span', { class: 'jbl-chip-value' }, fmtDays(median)), 'median age')
        ),
        assigneeSelect,
        sortSelect,
        refreshBtn,
        closeBtn
      )
    );

    const matches = (i) =>
      (!view.assignee || (i.assignee || 'Unassigned') === view.assignee) &&
      (view.filter === 'all' ||
        (view.filter === 'stale' && i.level === 'stale') ||
        (view.filter === 'warn' && i.level === 'warn') ||
        (view.filter === 'flagged' && i.flagged));
    const visible = all.filter(matches);

    const columns = data.columns.map((c) => ({ name: c.name, items: visible.filter((i) => c.statusIds.has(i.statusId)) }));
    const mapped = new Set(data.columns.flatMap((c) => [...c.statusIds]));
    const other = visible.filter((i) => !mapped.has(i.statusId));
    if (other.length) columns.push({ name: 'Not on a column', items: other });

    const board = h('div', { class: 'jbl-board' });
    for (const col of columns) {
      const items = view.sort === 'age' ? [...col.items].sort((a, b) => b.age - a.age) : col.items;
      const allDone = items.length > 0 && items.every((i) => i.category === 'done');
      const collapsed = allDone && !settings.showDone;
      board.append(
        h(
          'section',
          { class: `jbl-col${collapsed ? ' jbl-col-collapsed' : ''}` },
          h('header', { class: 'jbl-col-head' }, h('span', {}, col.name), h('span', { class: 'jbl-count' }, items.length)),
          collapsed
            ? h('div', { class: 'jbl-col-note' }, 'Done items hidden (see options)')
            : h('div', { class: 'jbl-cards' }, items.map(card))
        )
      );
    }
    overlay.append(board);
  }

  function card(i) {
    return h(
      'div',
      { class: `jbl-card jbl-${i.level}${i.flagged ? ' jbl-flagged' : ''}` },
      h(
        'div',
        { class: 'jbl-card-top' },
        h('a', { class: 'jbl-key', href: `/browse/${i.key}`, target: '_blank', rel: 'noopener' }, i.key),
        i.flagged ? h('span', { class: 'jbl-flag', title: 'Flagged' }, '⚑') : null,
        h('span', { class: `jbl-age jbl-age-${i.level}`, title: tip(i) }, fmtDays(i.age)),
        h('span', { class: 'jbl-avatar', title: i.assignee || 'Unassigned' }, initials(i.assignee))
      ),
      h('div', { class: 'jbl-summary', title: i.summary }, i.summary)
    );
  }

  // ---------------------------------------------------------------- badges on the real board

  let decorateTimer = null;
  function scheduleDecorate() {
    clearTimeout(decorateTimer);
    decorateTimer = setTimeout(decorate, 300);
  }

  function removeBadges() {
    document.querySelectorAll('.jbl-badge').forEach((b) => b.remove());
  }

  function decorate() {
    if (!settings.decorateBoard || !data || data.boardId !== boardId || !data.issues.size) {
      removeBadges();
      return;
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) =>
        KEY_RE.test(n.nodeValue.trim()) && !n.parentElement?.closest('.jbl-overlay, .jbl-badge, .jbl-fab')
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_SKIP,
    });
    const hits = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) hits.push(n);

    for (const n of hits) {
      const it = data.issues.get(n.nodeValue.trim());
      const el = n.parentElement;
      if (!it || !el) continue;
      const level = levelOf(it);
      const text = (it.flagged ? '⚑ ' : '') + fmtDays(ageDays(it));
      let badge = el.nextElementSibling;
      if (!badge || !badge.classList.contains('jbl-badge')) {
        badge = h('span', { class: 'jbl-badge' });
        el.after(badge);
      }
      const cls = `jbl-badge jbl-age-${level}`;
      if (badge.className !== cls) badge.className = cls;
      if (badge.textContent !== text) badge.textContent = text;
      const t = tip(it);
      if (badge.title !== t) badge.title = t;
    }
  }

  const isOurs = (node) => {
    const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    return Boolean(el && el.closest('.jbl-overlay, .jbl-badge, .jbl-fab'));
  };
  new MutationObserver((mutations) => {
    if (!boardId || mutations.every((m) => isOurs(m.target))) return;
    scheduleDecorate();
  }).observe(document.body, { childList: true, subtree: true, characterData: true });

  // ---------------------------------------------------------------- routing + keys

  function checkRoute() {
    const id = boardIdFromUrl();
    if (id === boardId) return;
    boardId = id;
    if (!id) {
      closeOverlay();
      fab?.remove();
      fab = null;
      removeBadges();
      return;
    }
    if (!fab) {
      fab = h(
        'button',
        { class: 'jbl-fab', title: 'Board Lens (Alt+Shift+L)', onclick: () => (overlay ? closeOverlay() : openOverlay()) },
        'Lens'
      );
      document.body.append(fab);
    }
    if (overlay) renderOverlay();
    ensureData();
  }

  document.addEventListener(
    'keydown',
    (e) => {
      if (e.altKey && e.shiftKey && e.code === 'KeyL' && boardId) {
        e.preventDefault();
        overlay ? closeOverlay() : openOverlay();
      } else if (e.key === 'Escape' && overlay) {
        e.stopPropagation();
        closeOverlay();
      }
    },
    true
  );

  setInterval(checkRoute, 1000); // Jira is a single-page app; watch for board changes
  setInterval(() => boardId && !document.hidden && ensureData(true), 5 * 60e3);
  checkRoute();
})();
