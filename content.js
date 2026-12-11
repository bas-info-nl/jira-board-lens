// Jira Board Lens — content script for Jira Cloud boards.
//
// Two things:
//  1. A "Lens" focus view: a full-screen, decluttered version of the board
//     (type, key, summary, assignee initials, age) with stats and filters on
//     top. Sub-tasks fold into their parent. Click a card to focus it and move
//     it to another column.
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
  const ASK_FIX_VERSION = /^(story|bug)$/i; // issue types that get the fix version prompt when moved to done

  let settings = { ...DEFAULTS };
  let boardId = null;
  let data = null; // { boardId, name, type, scope, columns, issues: Map, fields, flagIds, loadedAt, error }
  let loadPromise = null;
  let overlay = null;
  let fab = null;
  let dialog = null; // open fix-version prompt: { cancel }
  const view = { filter: 'all', assignee: '', sort: 'rank', focused: null, expanded: new Set(), sprintId: null, burndown: false };
  let drag = null; // { key, rerender } while a card is being dragged; re-renders wait until it ends
  const transitions = new Map(); // issue key -> { loading, promise } | { list } | { error }
  const moving = new Set(); // issue keys with a move in flight
  const notes = new Map(); // issue key -> { text, error }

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

  async function api(path, { method = 'GET', body } = {}) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['X-Atlassian-Token'] = 'no-check';
    }
    const res = await pageFetch(new URL(path, location.origin).href, {
      method,
      credentials: 'same-origin',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      let detail = '';
      try {
        const j = await res.json();
        detail = [...(j.errorMessages || []), ...Object.values(j.errors || {})].join(' ');
      } catch {
        // no JSON error body
      }
      throw new Error(detail || `${res.status} ${res.statusText} — ${path.split('?')[0]}`);
    }
    return res.status === 204 ? null : res.json();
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

  const SVG_NS = 'http://www.w3.org/2000/svg';
  function svg(tag, attrs = {}, ...kids) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) if (v != null && v !== false) el.setAttribute(k, String(v));
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
    return el;
  }

  function boardIdFromUrl() {
    const m = location.pathname.match(/\/boards\/(\d+)/) || location.search.match(/[?&]rapidView=(\d+)/);
    return m ? m[1] : null;
  }

  const projectOf = (key) => key.replace(/-\d+$/, '');

  // ---------------------------------------------------------------- data

  // Custom field ids differ per site: look up "Flagged" and the story point fields by name.
  let fieldMetaCache = null;
  async function fieldMeta() {
    if (fieldMetaCache) return fieldMetaCache;
    try {
      const fields = await api('/rest/api/3/field');
      fieldMetaCache = {
        flagIds: fields.filter((f) => /^flagged$/i.test(f.name)).map((f) => f.id),
        points: fields.filter((f) => /^story points?( estimate)?$/i.test(f.name)).map((f) => ({ id: f.id, name: f.name })),
      };
    } catch {
      fieldMetaCache = { flagIds: [], points: [] };
    }
    return fieldMetaCache;
  }

  // Which estimate to burn down, in order of preference: the board's own
  // estimation field, any Story Points field, then original estimate (hours).
  function estimateCandidates(config, meta) {
    const out = [];
    const add = (id, name) => id && !out.some((c) => c.id === id) && out.push(estimateUnit(id, name));
    const est = config.estimation?.field;
    if (config.estimation?.type === 'field' && est) add(est.fieldId, est.displayName);
    for (const p of meta.points) add(p.id, p.name);
    add('timeoriginalestimate', 'Original estimate');
    return out;
  }
  const estimateUnit = (id, name) =>
    /^time(original)?estimate$/.test(id)
      ? { id, name: name || 'Original estimate', unit: 'h', scale: 1 / 3600 }
      : { id, name: name || 'Story points', unit: 'pts', scale: 1 };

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

  function normalize(raw, flagIds, estimateIds = [], sprintIds = []) {
    const f = raw.fields || {};
    const estimates = {};
    for (const id of estimateIds) if (typeof f[id] === 'number') estimates[id] = f[id];
    return {
      estimates,
      sprintIds,
      key: raw.key,
      summary: f.summary || '',
      statusId: f.status ? String(f.status.id) : '',
      statusName: f.status?.name || '',
      category: f.status?.statusCategory?.key || '',
      assignee: f.assignee?.displayName || '',
      typeName: f.issuetype?.name || '',
      typeIcon: f.issuetype?.iconUrl || '',
      isSubtask: Boolean(f.issuetype?.subtask),
      parentKey: f.parent?.key || '',
      fixVersions: (f.fixVersions || []).map((v) => v.name),
      since: parseDate(f.statuscategorychangedate) || parseDate(f.created),
      updated: parseDate(f.updated),
      flagged: flagIds.some((id) => (Array.isArray(f[id]) ? f[id].length > 0 : Boolean(f[id]))),
    };
  }

  // A Kanban board with the backlog turned on keeps its first column off the
  // board (it lives on the backlog page), so the lens leaves it out too.
  async function kanbanBacklogOn(id, firstColumn) {
    try {
      const res = await api(`/rest/agile/1.0/board/${id}/features`);
      const f = (res.features || []).find((x) => /backlog/i.test(x.boardFeature || x.feature || ''));
      if (f) return f.state === 'ENABLED';
    } catch {
      // features endpoint not available; fall back to the column name
    }
    return /^backlog$/i.test(firstColumn.name);
  }

  async function loadBoard(id) {
    const [board, config, meta] = await Promise.all([
      api(`/rest/agile/1.0/board/${id}`),
      api(`/rest/agile/1.0/board/${id}/configuration`),
      fieldMeta(),
    ]);
    const { flagIds } = meta;
    const estimators = estimateCandidates(config, meta);
    const estimateIds = estimators.map((e) => e.id);
    const fields = [
      'summary', 'status', 'assignee', 'issuetype', 'parent', 'fixVersions',
      'created', 'updated', 'statuscategorychangedate', ...flagIds, ...estimateIds,
    ];

    const raw = []; // [rawIssue, sprintId | null]
    let sprints = [];
    let scope = '';
    if (board.type === 'scrum') {
      const active = (await api(`/rest/agile/1.0/board/${id}/sprint?state=active`)).values || [];
      for (const sp of active) {
        for (const r of await fetchIssues(`/rest/agile/1.0/sprint/${sp.id}/issue`, fields)) raw.push([r, sp.id]);
      }
      sprints = active.map((s) => ({
        id: s.id,
        name: s.name,
        goal: (s.goal || '').trim(),
        start: parseDate(s.startDate || s.activatedDate),
        end: parseDate(s.endDate),
      }));
      scope = sprints.map((s) => s.name).join(', ');
    }
    if (!scope) {
      const jql = 'statusCategory != Done OR updated >= -14d';
      for (const r of await fetchIssues(`/rest/agile/1.0/board/${id}/issue?jql=${encodeURIComponent(jql)}`, fields)) raw.push([r, null]);
      scope = board.type === 'scrum' ? 'No active sprint — board issues' : 'Open issues + done in the last 14 days';
    }

    let columns = (config.columnConfig?.columns || []).map((c) => ({
      name: c.name,
      statusIds: new Set((c.statuses || []).map((s) => String(s.id))),
    }));
    if (board.type === 'kanban' && columns.length > 1 && (await kanbanBacklogOn(id, columns[0]))) {
      columns = columns.slice(1);
    }
    const issues = new Map();
    for (const [r, sprintId] of raw) {
      const prev = issues.get(r.key);
      if (prev) {
        if (sprintId != null) prev.sprintIds.push(sprintId);
      } else {
        issues.set(r.key, normalize(r, flagIds, estimateIds, sprintId == null ? [] : [sprintId]));
      }
    }

    return {
      name: board.name, type: board.type, scope, columns, issues, sprints, estimators,
      fields, flagIds, estimateIds, loadedAt: Date.now(), error: null,
    };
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

  async function refreshIssue(key) {
    const d = data;
    const raw = await api(`/rest/api/3/issue/${encodeURIComponent(key)}?fields=${encodeURIComponent(d.fields.join(','))}`);
    const prev = d.issues.get(key);
    if (d === data) d.issues.set(key, normalize(raw, d.flagIds, d.estimateIds, prev ? prev.sprintIds : []));
  }

  function recompute() {
    if (overlay) renderOverlay();
    scheduleDecorate();
  }

  // ---------------------------------------------------------------- moving issues

  // Resolves to the transition list (or [] on error). Cached per issue.
  function loadTransitions(key) {
    const cached = transitions.get(key);
    if (cached) return cached.promise || Promise.resolve(cached.list || []);
    const promise = api(`/rest/api/3/issue/${encodeURIComponent(key)}/transitions`)
      .then((r) => {
        transitions.set(key, { list: r.transitions || [] });
        return r.transitions || [];
      })
      .catch((err) => {
        transitions.set(key, { error: err.message });
        return [];
      })
      .finally(() => {
        renderOverlay();
        markDropTargets();
      });
    transitions.set(key, { loading: true, promise });
    return promise;
  }

  async function moveIssue(key, col, tr) {
    const it = data?.issues.get(key);
    if (!it || !tr || moving.has(key)) return;
    notes.delete(key);

    // Ask for a fix version before the move: many workflows make Done read-only.
    let version = null;
    if (tr.to?.statusCategory?.key === 'done' && ASK_FIX_VERSION.test(it.typeName)) {
      version = await askFixVersion(it);
      if (version === undefined) return; // cancelled
    }

    moving.add(key);
    renderOverlay();
    let versionSet = false;
    try {
      if (version) {
        await api(`/rest/api/3/issue/${encodeURIComponent(key)}`, {
          method: 'PUT',
          body: { update: { fixVersions: [{ add: { id: version.id } }] } },
        });
        versionSet = true;
      }
      await api(`/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, {
        method: 'POST',
        body: { transition: { id: tr.id } },
      });
      notes.set(key, { text: `Moved to ${col.name}${version ? ` · fix version ${version.name}` : ''}` });
    } catch (err) {
      const prefix = versionSet ? `Fix version ${version.name} was set, but the move failed: ` : 'Move failed: ';
      notes.set(key, { text: prefix + err.message, error: true });
    }
    try {
      await refreshIssue(key);
    } catch {
      // keep the old data; the next reload fixes it
    }
    moving.delete(key);
    transitions.delete(key);
    if (view.focused === key) loadTransitions(key);
    recompute();
  }

  // Resolves to a version { id, name }, null for "no fix version", or undefined when cancelled.
  function askFixVersion(it) {
    return new Promise((resolve) => {
      let versions = [];
      const select = h('select', { class: 'jbl-select', disabled: true }, h('option', { value: '' }, 'Loading versions…'));
      const error = h('div', { class: 'jbl-note jbl-note-error' });
      const finish = (v) => {
        backdrop.remove();
        dialog = null;
        resolve(v);
      };
      const confirm = () => finish(select.value ? versions.find((v) => v.id === select.value) || null : null);
      const backdrop = h(
        'div',
        { class: 'jbl-modal-backdrop', onclick: (e) => e.target === backdrop && finish(undefined) },
        h(
          'div',
          { class: 'jbl-modal', role: 'dialog', 'aria-label': 'Fix version' },
          h('div', { class: 'jbl-modal-title' }, `Move ${it.key} to done`),
          h('p', {}, 'Which fix version should this be part of? Leave empty for none.'),
          it.fixVersions.length ? h('p', { class: 'jbl-muted' }, `Already in: ${it.fixVersions.join(', ')}`) : null,
          select,
          error,
          h(
            'div',
            { class: 'jbl-modal-actions' },
            h('button', { class: 'jbl-btn', onclick: () => finish(undefined) }, 'Cancel'),
            h('button', { class: 'jbl-btn jbl-btn-primary', onclick: confirm }, 'Move')
          )
        )
      );
      select.addEventListener('keydown', (e) => e.key === 'Enter' && confirm());
      dialog = { cancel: () => finish(undefined) };
      document.body.append(backdrop);

      const option = (v) => h('option', { value: v.id }, v.name);
      api(`/rest/api/3/project/${encodeURIComponent(projectOf(it.key))}/versions`)
        .then((list) => {
          versions = (list || []).filter((v) => !v.archived).map((v) => ({ id: String(v.id), name: v.name, released: Boolean(v.released) }));
          const unreleased = versions.filter((v) => !v.released);
          const released = versions.filter((v) => v.released).reverse();
          select.replaceChildren(
            h('option', { value: '' }, '— None —'),
            unreleased.length ? h('optgroup', { label: 'Unreleased' }, unreleased.map(option)) : null,
            released.length ? h('optgroup', { label: 'Released' }, released.map(option)) : null
          );
        })
        .catch((err) => {
          select.replaceChildren(h('option', { value: '' }, '— None —'));
          error.textContent = `Could not load versions: ${err.message}`;
        })
        .finally(() => {
          select.disabled = false;
          select.focus();
        });
    });
  }

  // ---------------------------------------------------------------- focus view

  function openOverlay() {
    if (overlay || !boardId) return;
    overlay = h('div', { class: 'jbl-overlay', role: 'dialog', 'aria-label': 'Board Lens' });
    document.body.append(overlay);
    document.documentElement.classList.add('jbl-open');
    positionOverlay();
    updateTab();
    renderOverlay();
    ensureData();
  }

  function closeOverlay() {
    if (!overlay) return;
    dialog?.cancel();
    overlay.remove();
    overlay = null;
    document.documentElement.classList.remove('jbl-open');
    updateTab();
  }

  const toggleLens = () => (overlay ? closeOverlay() : openOverlay());

  // With a Lens tab, the lens fills the board area below the tab bar, so the
  // tabs and sidebar stay usable. Without one it covers the whole window.
  function positionOverlay() {
    if (!overlay) return;
    const docked = Boolean(tab?.isConnected);
    overlay.classList.toggle('jbl-docked', docked);
    if (!docked) {
      overlay.style.top = overlay.style.left = '';
      return;
    }
    const bar = tab.parentElement.getBoundingClientRect();
    const main = document.querySelector('main, [role="main"]');
    const left = main ? main.getBoundingClientRect().left : bar.left;
    overlay.style.top = `${Math.max(0, Math.round(bar.bottom))}px`;
    overlay.style.left = `${Math.max(0, Math.round(left))}px`;
  }

  // ---------------------------------------------------------------- Lens tab next to "Active sprints"

  let tab = null;
  let boardTab = null; // Jira's own "Active sprints" tab item; looks unselected while the lens is open
  const BOARD_TAB = /^(active sprints?|board|kanban board)$/i;
  const tabLists = new WeakSet();
  const selectedIn = (el) => el.matches('[aria-selected="true"], [aria-current="page"]') || Boolean(el.querySelector('[aria-selected="true"], [aria-current="page"]'));

  // Finds the board's tab in a horizontal row of tabs: { item, list, template }.
  // `template` is another, unselected tab in the same row, cloned for Jira's look.
  function findBoardTab() {
    // Jira's project navigation: <li id="horizontal-nav-tabs-BOARD">, same in every language.
    const board = document.getElementById('horizontal-nav-tabs-BOARD');
    if (board?.parentElement) {
      const template = [...board.parentElement.children].find(
        (c) => c !== board && /^horizontal-nav-tabs-/.test(c.id) && !selectedIn(c) && c.getClientRects().length
      );
      if (template) return { item: board, list: board.parentElement, template };
    }
    // Older layouts: find the tab by its label.
    const candidates = [...document.querySelectorAll('[role="tab"], a[href*="/boards/"], [aria-current="page"]')].filter(
      (el) => !el.closest(OURS) && BOARD_TAB.test(el.textContent.trim()) && el.getClientRects().length
    );
    for (const el of candidates) {
      let item = el;
      while (item.parentElement && item.parentElement !== document.body && item.parentElement.childElementCount === 1) item = item.parentElement;
      const list = item.parentElement;
      if (!list || list === document.body) continue;
      const top = item.getBoundingClientRect().top;
      const row = [...list.children].filter((c) => {
        if (c === item || c.classList.contains('jbl-tab')) return false;
        const r = c.getBoundingClientRect();
        return r.width > 0 && Math.abs(r.top - top) < 4 && c.textContent.trim();
      });
      const template = row.find((c) => !selectedIn(c));
      if (template) return { item, list, template };
    }
    return null;
  }

  function makeTab(template) {
    const t = template.cloneNode(true);
    t.querySelectorAll('[data-tab-menu], [aria-haspopup]').forEach((el) => el.remove()); // the tab's "More actions" menu
    for (const el of [t, ...t.querySelectorAll('*')]) {
      for (const a of ['id', 'aria-selected', 'aria-current', 'aria-controls', 'data-testid', 'draggable', 'data-drop-target-for-element']) {
        el.removeAttribute(a);
      }
      if (el.tagName === 'A') el.setAttribute('href', '#');
    }
    // Swap the template's icon for a magnifier, drawn in the same box so it lines up.
    const icons = [...t.querySelectorAll('svg, img')];
    if (icons.length) {
      const old = icons.shift();
      const lens = svg('svg', { fill: 'none', viewBox: '-4 -4 24 24', role: 'presentation', width: old.getAttribute('width'), height: old.getAttribute('height') },
        svg('circle', { cx: 6.5, cy: 6.5, r: 4.75, stroke: 'currentcolor', 'stroke-width': 1.5 }),
        svg('path', { d: 'M10 10l4.5 4.5', stroke: 'currentcolor', 'stroke-width': 1.5, 'stroke-linecap': 'round' }));
      if (old.getAttribute('class')) lens.setAttribute('class', old.getAttribute('class')); // Jira sizes icons by class
      old.replaceWith(lens);
      icons.forEach((el) => el.remove());
    }
    const texts = [];
    const walker = document.createTreeWalker(t, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.nodeValue.trim()) texts.push(n);
    if (texts.length) {
      texts[0].nodeValue = 'Lens';
      texts.slice(1).forEach((n) => (n.nodeValue = ''));
    } else {
      t.textContent = 'Lens';
    }
    t.classList.add('jbl-tab');
    t.title = 'Board Lens (Alt+Shift+L)';
    t.addEventListener(
      'click',
      (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleLens();
      },
      true
    );
    return t;
  }

  function ensureTab() {
    if (!boardId) {
      tab?.remove();
      tab = null;
      setFab(false);
      return;
    }
    if (!tab?.isConnected) {
      const found = findBoardTab();
      tab = found ? makeTab(found.template) : null;
      boardTab?.classList.remove('jbl-tab-muted');
      boardTab = found ? found.item : null;
      if (found) {
        found.item.after(tab);
        // Clicking any other tab (including "Active sprints" itself) leaves the lens.
        if (!tabLists.has(found.list)) {
          tabLists.add(found.list);
          found.list.addEventListener('click', (e) => !e.target.closest('.jbl-tab') && closeOverlay(), true);
        }
      }
    }
    setFab(!tab);
    updateTab();
    positionOverlay();
  }

  function updateTab() {
    if (!tab) return;
    boardTab?.classList.toggle('jbl-tab-muted', Boolean(overlay));
    tab.classList.toggle('jbl-tab-on', Boolean(overlay));
    tab.setAttribute('aria-pressed', String(Boolean(overlay)));
  }

  function setFab(show) {
    if (show && !fab) {
      fab = h('button', { class: 'jbl-fab', title: 'Board Lens (Alt+Shift+L)', onclick: toggleLens }, 'Lens');
      document.body.append(fab);
    } else if (!show && fab) {
      fab.remove();
      fab = null;
    }
  }

  // Focusing one issue closes everything else that was opened.
  function toggleFocus(key) {
    if (view.focused === key) {
      view.focused = null;
    } else {
      const it = data?.issues.get(key);
      const parent = it?.isSubtask && data.issues.has(it.parentKey) ? it.parentKey : null;
      view.focused = key;
      view.expanded = new Set(parent ? [parent] : view.expanded.has(key) ? [key] : []);
      loadTransitions(key);
    }
    renderOverlay();
  }

  // Replacing the dragged element would cancel the drag, so wait until it ends.
  function renderOverlay() {
    if (drag) drag.rerender = true;
    else renderOverlayNow();
  }

  function renderOverlayNow() {
    if (!overlay) return;

    // Keep scroll positions across re-renders.
    const prevBoard = overlay.querySelector('.jbl-board');
    const scroll = prevBoard && {
      left: prevBoard.scrollLeft,
      cols: new Map([...overlay.querySelectorAll('.jbl-cards')].map((c) => [c.dataset.col, c.scrollTop])),
    };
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
    // Sub-tasks fold into their parent when the parent is on the board too.
    const byKey = new Map(all.map((i) => [i.key, i]));
    const children = new Map();
    const top = [];
    for (const i of all) {
      if (i.isSubtask && byKey.has(i.parentKey)) {
        if (!children.has(i.parentKey)) children.set(i.parentKey, []);
        children.get(i.parentKey).push(i);
      } else {
        top.push(i);
      }
    }
    const kidsOf = (i) => children.get(i.key) || [];

    // Chip numbers count cards on the board, so they match what a chip's filter shows.
    // A card counts when it, or one of its sub-tasks, matches.
    const mapped = new Set(data.columns.flatMap((c) => [...c.statusIds]));
    const cards = top.filter((i) => mapped.has(i.statusId));
    const countCards = (pred) => cards.filter((i) => pred(i) || kidsOf(i).some(pred)).length;
    const active = cards.filter((i) => i.category === 'indeterminate');
    const stale = countCards((i) => i.level === 'stale');
    const warn = countCards((i) => i.level === 'warn');
    const flagged = countCards((i) => i.flagged && i.category !== 'done');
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

    const sprint = data.sprints?.find((s) => s.id === view.sprintId) || data.sprints?.[0] || null;
    const bd = sprint ? burndown(sprint, all) : null;

    overlay.append(
      h(
        'div',
        { class: 'jbl-head' },
        h(
          'div',
          { class: 'jbl-title' },
          h('div', { class: 'jbl-title-line' }, data.name, h('span', { class: 'jbl-scope' }, data.scope)),
          sprint?.goal ? h('div', { class: 'jbl-goal', title: sprint.goal }, h('span', { class: 'jbl-goal-label' }, 'Goal'), sprint.goal) : null
        ),
        bd ? sprintProgress(bd) : null,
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
    if (bd && view.burndown) overlay.append(burndownPanel(bd));


    const filtering = view.filter !== 'all' || Boolean(view.assignee);
    const matches = (i) =>
      (!view.assignee || (i.assignee || 'Unassigned') === view.assignee) &&
      (view.filter === 'all' ||
        (view.filter === 'stale' && i.level === 'stale') ||
        (view.filter === 'warn' && i.level === 'warn') ||
        (view.filter === 'flagged' && i.flagged));
    const visible = top.filter((i) => matches(i) || kidsOf(i).some(matches));

    // Only the board's own columns: issues in unmapped statuses aren't on the real board either.
    const board = h('div', { class: 'jbl-board' });
    for (const col of data.columns) {
      const colItems = visible.filter((i) => col.statusIds.has(i.statusId));
      const items = view.sort === 'age' ? [...colItems].sort((a, b) => b.age - a.age) : colItems;
      const allDone = items.length > 0 && items.every((i) => i.category === 'done');
      const collapsed = allDone && !settings.showDone;
      board.append(
        h(
          'section',
          { class: `jbl-col${collapsed ? ' jbl-col-collapsed' : ''}`, 'data-col': col.name, ...dropHandlers(col) },
          h('header', { class: 'jbl-col-head' }, h('span', {}, col.name), h('span', { class: 'jbl-count' }, items.length)),
          collapsed
            ? h('div', { class: 'jbl-col-note' }, 'Done items hidden (see options)')
            : h('div', { class: 'jbl-cards', 'data-col': col.name }, items.map((i) => card(i, kidsOf(i), filtering ? matches : null)))
        )
      );
    }
    // Fade the rest only while the focused issue is actually visible (not filtered out or in a hidden done column).
    board.classList.toggle('jbl-has-focus', Boolean(board.querySelector('.jbl-focused')));
    overlay.append(board);

    if (scroll) {
      board.scrollLeft = scroll.left;
      board.querySelectorAll('.jbl-cards').forEach((c) => (c.scrollTop = scroll.cols.get(c.dataset.col) || 0));
    }
  }

  const typeIcon = (i) =>
    i.typeIcon ? h('img', { class: 'jbl-type', src: i.typeIcon, alt: i.typeName, title: i.typeName, width: 16, height: 16 }) : null;
  const keyLink = (i, cls = 'jbl-key') => h('a', { class: cls, href: `/browse/${i.key}`, target: '_blank', rel: 'noopener' }, i.key);
  const ageBadge = (i) => h('span', { class: `jbl-age jbl-age-${i.level}`, title: tip(i) }, fmtDays(i.age));
  const avatar = (i) => h('span', { class: 'jbl-avatar', title: i.assignee || 'Unassigned' }, initials(i.assignee));

  // Click/Enter anywhere on a card (except links, buttons and the details panel) toggles focus.
  const focusHandlers = (key) => ({
    tabindex: 0,
    draggable: 'true',
    ondragstart: (e) => {
      e.stopPropagation(); // a sub-task row is dragged, not its parent card
      e.dataTransfer.setData('text/plain', key);
      e.dataTransfer.effectAllowed = 'move';
      startDrag(key, e.currentTarget);
    },
    ondragend: endDrag,
    onclick: (e) => {
      e.stopPropagation();
      if (e.target.closest('a, button, select, input, .jbl-details')) return;
      toggleFocus(key);
    },
    onkeydown: (e) => {
      if (e.key === 'Enter' && e.target === e.currentTarget) {
        e.stopPropagation();
        toggleFocus(key);
      }
    },
  });

  function card(i, kids, matches) {
    const focused = view.focused === i.key;
    return h(
      'div',
      {
        class: `jbl-card jbl-${i.level}${i.flagged ? ' jbl-flagged' : ''}${focused ? ' jbl-focused' : ''}`,
        ...focusHandlers(i.key),
      },
      h(
        'div',
        { class: 'jbl-card-top' },
        typeIcon(i),
        keyLink(i),
        i.flagged ? h('span', { class: 'jbl-flag', title: 'Flagged' }, '⚑') : null,
        ageBadge(i),
        avatar(i)
      ),
      h('div', { class: `jbl-summary${focused ? ' jbl-summary-full' : ''}`, title: i.summary }, i.summary),
      focused ? details(i) : null,
      kids.length ? subtasks(i, kids, matches) : null
    );
  }

  function subtasks(parent, kids, matches) {
    const open = view.expanded.has(parent.key);
    const done = kids.filter((k) => k.category === 'done').length;
    const hits = matches ? kids.filter(matches).length : 0;
    const toggle = h(
      'button',
      {
        class: 'jbl-sub-toggle',
        'aria-expanded': String(open),
        onclick: (e) => {
          e.stopPropagation();
          if (open) view.expanded.delete(parent.key);
          else view.expanded.add(parent.key);
          renderOverlay();
        },
      },
      `${open ? '▾' : '▸'} ${kids.length} sub-task${kids.length === 1 ? '' : 's'} · ${done} done`,
      hits ? h('span', { class: 'jbl-sub-hits' }, `${hits} match${hits === 1 ? '' : 'es'}`) : null
    );
    return h('div', { class: 'jbl-subs' }, toggle, open ? kids.map(subtaskRow) : null);
  }

  function subtaskRow(s) {
    const focused = view.focused === s.key;
    return h(
      'div',
      { class: `jbl-sub jbl-sub-${s.level}${focused ? ' jbl-focused' : ''}`, ...focusHandlers(s.key) },
      h(
        'div',
        { class: 'jbl-card-top' },
        typeIcon(s),
        keyLink(s),
        h('span', { class: 'jbl-status', title: s.statusName }, s.statusName),
        s.flagged ? h('span', { class: 'jbl-flag', title: 'Flagged' }, '⚑') : null,
        ageBadge(s),
        avatar(s)
      ),
      h('div', { class: `jbl-summary${focused ? ' jbl-summary-full' : ''}`, title: s.summary }, s.summary),
      focused ? details(s) : null
    );
  }

  function details(i) {
    const note = notes.get(i.key);
    const meta = [i.typeName, i.statusName, i.assignee || 'Unassigned'];
    if (i.fixVersions.length) meta.push(`Fix: ${i.fixVersions.join(', ')}`);
    return h(
      'div',
      { class: 'jbl-details' },
      h('div', { class: 'jbl-meta' }, meta.filter(Boolean).join(' · ')),
      moveControls(i),
      note ? h('div', { class: `jbl-note${note.error ? ' jbl-note-error' : ''}` }, note.text) : null
    );
  }

  function moveControls(i) {
    if (moving.has(i.key)) return h('div', { class: 'jbl-move jbl-muted' }, 'Moving…');
    const t = transitions.get(i.key);
    if (!t || t.loading) return h('div', { class: 'jbl-move jbl-muted' }, 'Loading transitions…');
    if (t.error) return h('div', { class: 'jbl-move jbl-note-error' }, `Could not load transitions: ${t.error}`);
    const here = data.columns.find((c) => c.statusIds.has(i.statusId));
    return h(
      'div',
      { class: 'jbl-move' },
      h('span', { class: 'jbl-muted' }, 'Move to'),
      data.columns
        .filter((c) => c !== here)
        .map((c) => {
          const tr = t.list.find((x) => c.statusIds.has(String(x.to?.id)));
          return h(
            'button',
            {
              class: 'jbl-btn jbl-move-btn',
              disabled: !tr,
              title: tr ? `${tr.name} → ${tr.to.name}` : 'No transition to this column from the current status',
              onclick: () => moveIssue(i.key, c, tr),
            },
            c.name
          );
        })
    );
  }

  // ---------------------------------------------------------------- drag and drop

  function startDrag(key, el) {
    const it = data?.issues.get(key);
    if (!it) return;
    drag = { key, rerender: false, from: data.columns.find((c) => c.statusIds.has(it.statusId)) || null };
    el.classList.add('jbl-dragging');
    overlay?.querySelector('.jbl-board')?.classList.add('jbl-drag-active');
    markDropTargets();
    loadTransitions(key); // marks the columns again once the transitions are known
  }

  function endDrag() {
    if (!drag) return;
    const { rerender } = drag;
    drag = null;
    const classes = ['jbl-dragging', 'jbl-drag-active', 'jbl-drop-ok', 'jbl-drop-no', 'jbl-drop-over'];
    overlay?.querySelectorAll(classes.map((c) => `.${c}`).join(',')).forEach((el) => el.classList.remove(...classes));
    if (rerender) renderOverlayNow();
  }

  // 'home' (its own column), 'ok', 'no', or 'unknown' while transitions are loading.
  function dropState(col) {
    if (!drag || !col) return 'no';
    if (col === drag.from) return 'home';
    const t = transitions.get(drag.key);
    if (!t || t.loading) return 'unknown';
    if (!t.list) return 'no';
    return t.list.some((x) => col.statusIds.has(String(x.to?.id))) ? 'ok' : 'no';
  }

  function markDropTargets() {
    if (!drag || !overlay) return;
    for (const sec of overlay.querySelectorAll('.jbl-col')) {
      const state = dropState(data.columns.find((c) => c.name === sec.dataset.col));
      sec.classList.toggle('jbl-drop-ok', state === 'ok');
      sec.classList.toggle('jbl-drop-no', state === 'no');
    }
  }

  const dropHandlers = (col) => ({
    ondragover: (e) => {
      const state = dropState(col);
      if (state !== 'ok' && state !== 'unknown') return; // not calling preventDefault = "can't drop here"
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      e.currentTarget.classList.add('jbl-drop-over');
    },
    ondragleave: (e) => {
      if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.classList.remove('jbl-drop-over');
    },
    ondrop: async (e) => {
      e.preventDefault();
      if (!drag) return;
      const { key } = drag;
      endDrag();
      const list = await loadTransitions(key);
      const tr = list.find((x) => col.statusIds.has(String(x.to?.id)));
      if (tr) {
        moveIssue(key, col, tr);
      } else {
        notes.set(key, { text: `No transition to ${col.name} from the current status`, error: true });
        if (view.focused !== key) toggleFocus(key);
        else renderOverlay();
      }
    },
  });

  // ---------------------------------------------------------------- sprint progress + burndown

  const pct = (p) => `${Math.round(p * 100)}%`;
  const fmtNum = (v) => String(Math.round(v * 10) / 10);
  const fmtVal = (v, est) => `${fmtNum(v)} ${est.unit}`;
  const fmtDate = (t, opts = { day: 'numeric', month: 'short' }) => new Date(t).toLocaleDateString(undefined, opts);
  const clamp01 = (v) => Math.min(1, Math.max(0, v));

  // Approximation from the sprint's *current* issues: everything starts as
  // remaining work and burns down when the issue reaches done.
  function burndown(sprint, all) {
    const { start, end } = sprint;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
    const issues = all.filter((i) => i.sprintIds.includes(sprint.id));
    const found = data.estimators.find((e) => issues.some((i) => i.estimates[e.id] > 0));
    const est = found || { name: 'Issue count', unit: 'issues', scale: 1 };
    const value = found ? (i) => (i.estimates[found.id] || 0) * found.scale : () => 1;

    const now = Date.now();
    const until = Math.min(Math.max(now, start), end);
    const total = issues.reduce((s, i) => s + value(i), 0);
    const burned = issues
      .filter((i) => i.category === 'done' && value(i) > 0)
      .map((i) => ({ t: Math.min(Math.max(Number.isFinite(i.since) ? i.since : start, start), until), v: value(i) }))
      .sort((a, b) => a.t - b.t);
    const done = burned.reduce((s, b) => s + b.v, 0);

    const points = [{ t: start, v: total }];
    let rem = total;
    for (const b of burned) points.push({ t: b.t, v: (rem -= b.v) });
    points.push({ t: until, v: rem });

    const days = Math.max(1, Math.round((end - start) / DAY));
    return {
      sprint, est, total, done, now, until, points, days,
      remaining: total - done,
      day: Math.min(days, Math.max(1, Math.ceil((now - start) / DAY))),
      timePct: clamp01((now - start) / (end - start)),
      workPct: total ? done / total : 0,
    };
  }

  function remainingAt(bd, t) {
    let v = bd.points[0].v;
    for (const p of bd.points) if (p.t <= t) v = p.v;
    return v;
  }

  function sprintProgress(bd) {
    return h(
      'button',
      {
        class: `jbl-progress${view.burndown ? ' jbl-progress-on' : ''}`,
        title: view.burndown ? 'Hide burndown' : 'Show burndown',
        'aria-expanded': String(view.burndown),
        onclick: () => {
          view.burndown = !view.burndown;
          renderOverlay();
        },
      },
      h(
        'div',
        { class: 'jbl-progress-text' },
        h('div', {}, `Day ${bd.day} of ${bd.days}`, h('span', { class: 'jbl-muted' }, ` · ${pct(bd.timePct)} of time`)),
        h('div', {}, `${pct(bd.workPct)} done`, h('span', { class: 'jbl-muted' }, ` · ${fmtNum(bd.done)} of ${fmtVal(bd.total, bd.est)}`))
      ),
      burndownSvg(bd, { width: 120, height: 34, mini: true }).el
    );
  }

  function burndownSvg(bd, { width, height, mini = false }) {
    const m = mini ? { l: 2, r: 4, t: 4, b: 4 } : { l: 40, r: 14, t: 12, b: 26 };
    const W = width - m.l - m.r;
    const H = height - m.t - m.b;
    const { start, end } = bd.sprint;
    const max = Math.max(bd.total, 1);
    const x = (t) => m.l + ((Math.min(Math.max(t, start), end) - start) / (end - start)) * W;
    const inv = (px) => start + ((px - m.l) / W) * (end - start);
    const y = (v) => m.t + (1 - v / max) * H;

    // Step line: flat until an issue reaches done, then a drop.
    let d = `M${x(bd.points[0].t)},${y(bd.points[0].v)}`;
    for (const p of bd.points.slice(1)) d += ` H${x(p.t)} V${y(p.v)}`;
    const last = bd.points[bd.points.length - 1];

    const el = svg('svg', {
      class: mini ? 'jbl-spark' : 'jbl-chart',
      width, height, viewBox: `0 0 ${width} ${height}`, role: 'img',
      'aria-label': `Burndown: ${fmtVal(bd.remaining, bd.est)} remaining of ${fmtVal(bd.total, bd.est)}, day ${bd.day} of ${bd.days}`,
    });
    if (!mini) {
      for (const v of [0, max / 2, max]) {
        el.append(
          svg('line', { class: 'jbl-grid', x1: m.l, x2: m.l + W, y1: y(v), y2: y(v) }),
          svg('text', { class: 'jbl-axis', x: m.l - 6, y: y(v) + 3, 'text-anchor': 'end' }, fmtNum(v))
        );
      }
      const base = height - 8;
      el.append(
        svg('text', { class: 'jbl-axis', x: m.l, y: base }, fmtDate(start)),
        svg('text', { class: 'jbl-axis', x: m.l + W, y: base, 'text-anchor': 'end' }, fmtDate(end))
      );
      const tx = x(bd.now);
      if (bd.now > start && bd.now < end) {
        el.append(svg('line', { class: 'jbl-today', x1: tx, x2: tx, y1: m.t, y2: m.t + H }));
        if (tx - m.l > 50 && m.l + W - tx > 50) el.append(svg('text', { class: 'jbl-axis', x: tx, y: base, 'text-anchor': 'middle' }, 'Today'));
      }
    }
    el.append(
      svg('line', { class: 'jbl-ideal', x1: x(start), y1: y(bd.total), x2: x(end), y2: y(0) }),
      svg('path', { class: 'jbl-actual', d }),
      svg('circle', { class: 'jbl-actual-dot', cx: x(last.t), cy: y(last.v), r: mini ? 2.5 : 4 })
    );
    return { el, x, inv, m, W, H };
  }

  function burndownPanel(bd) {
    const { start, end } = bd.sprint;
    const width = 640;
    const chart = burndownSvg(bd, { width, height: 200 });
    const cross = svg('line', { class: 'jbl-cross', y1: chart.m.t, y2: chart.m.t + chart.H, visibility: 'hidden' });
    chart.el.append(cross);
    const tipEl = h('div', { class: 'jbl-tip', hidden: true });

    chart.el.addEventListener('mousemove', (e) => {
      const px = Math.min(Math.max(e.clientX - chart.el.getBoundingClientRect().left, chart.m.l), chart.m.l + chart.W);
      const t = Math.min(chart.inv(px), bd.until);
      const cx = chart.x(t);
      cross.setAttribute('x1', cx);
      cross.setAttribute('x2', cx);
      cross.setAttribute('visibility', 'visible');
      const ideal = bd.total * (1 - (t - start) / (end - start));
      tipEl.replaceChildren(
        h('div', { class: 'jbl-tip-date' }, fmtDate(t, { weekday: 'short', day: 'numeric', month: 'short' })),
        h('div', {}, `Remaining ${fmtVal(remainingAt(bd, t), bd.est)}`),
        h('div', { class: 'jbl-muted' }, `Ideal ${fmtVal(ideal, bd.est)}`)
      );
      tipEl.hidden = false;
      tipEl.style.left = `${cx}px`;
      tipEl.style.top = `${chart.m.t}px`;
      tipEl.style.transform = cx > width - 160 ? 'translateX(calc(-100% - 10px))' : 'translateX(10px)';
    });
    chart.el.addEventListener('mouseleave', () => {
      cross.setAttribute('visibility', 'hidden');
      tipEl.hidden = true;
    });

    const sprintSelect =
      data.sprints.length > 1
        ? h(
            'select',
            {
              class: 'jbl-select',
              onchange: (e) => {
                view.sprintId = Number(e.target.value);
                renderOverlay();
              },
            },
            data.sprints.map((s) => h('option', { value: s.id, selected: s.id === bd.sprint.id }, s.name))
          )
        : null;

    return h(
      'div',
      { class: 'jbl-burndown' },
      h(
        'div',
        { class: 'jbl-burndown-head' },
        h('div', { class: 'jbl-burndown-title' }, `Remaining ${bd.est.name.toLowerCase()} · ${bd.sprint.name}`),
        sprintSelect,
        h(
          'div',
          { class: 'jbl-legend' },
          h('span', { class: 'jbl-legend-item' }, h('span', { class: 'jbl-swatch jbl-swatch-actual' }), 'Remaining'),
          h('span', { class: 'jbl-legend-item' }, h('span', { class: 'jbl-swatch jbl-swatch-ideal' }), 'Ideal')
        )
      ),
      h('div', { class: 'jbl-chart-wrap' }, chart.el, tipEl),
      h(
        'div',
        { class: 'jbl-caveat' },
        "Based on the sprint's current issues and the day each reached done. Scope added or removed during the sprint and reopened issues aren't shown, so this can differ from Jira's burndown report."
      )
    );
  }

  // ---------------------------------------------------------------- badges on the real board

  let decorateTimer = null;
  function scheduleDecorate() {
    clearTimeout(decorateTimer);
    decorateTimer = setTimeout(() => {
      ensureTab();
      decorate();
    }, 300);
  }

  function removeBadges() {
    document.querySelectorAll('.jbl-badge').forEach((b) => b.remove());
  }

  const OURS = '.jbl-overlay, .jbl-badge, .jbl-fab, .jbl-tab, .jbl-modal-backdrop';

  function decorate() {
    if (!settings.decorateBoard || !data || data.boardId !== boardId || !data.issues.size) {
      removeBadges();
      return;
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) =>
        KEY_RE.test(n.nodeValue.trim()) && !n.parentElement?.closest(OURS) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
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
    return Boolean(el && el.closest(OURS));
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
    view.focused = null;
    view.expanded = new Set();
    view.sprintId = null;
    transitions.clear();
    notes.clear();
    if (!id) {
      closeOverlay();
      ensureTab();
      removeBadges();
      return;
    }
    ensureTab();
    if (overlay) renderOverlay();
    ensureData();
  }

  document.addEventListener(
    'keydown',
    (e) => {
      if (e.altKey && e.shiftKey && e.code === 'KeyL' && boardId) {
        e.preventDefault();
        toggleLens();
      } else if (e.key === 'Escape' && overlay) {
        // Esc peels off one layer at a time: prompt, then focus, then the lens.
        e.stopPropagation();
        if (dialog) dialog.cancel();
        else if (view.focused) {
          view.focused = null;
          renderOverlay();
        } else closeOverlay();
      }
    },
    true
  );

  setInterval(checkRoute, 1000); // Jira is a single-page app; watch for board changes
  window.addEventListener('resize', positionOverlay);
  setInterval(() => boardId && !document.hidden && !moving.size && ensureData(true), 5 * 60e3);
  checkRoute();
})();
