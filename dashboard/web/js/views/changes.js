import { h, clear, icon } from '../ui.js';
import * as mainApi from '../api.js';

// Who changed what, and when: every action through the dashboard, an API token or the main
// node, plus logins. Every node's, or one node's. A page of its own in the sidebar.

const PAGE = 100;

const fmt = (ms) => new Date(ms).toLocaleString([], { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });

// "token:claude" -> a badge; web and main node are plain text.
function viaEl(via) {
  if (!via) return h('span.faint', '—');
  if (via.startsWith('token:')) return h('span.badge', { title: 'An API token (MCP)' }, icon('key', 12), via.slice(6));
  if (via === 'main node') return h('span.faint', 'main machine');
  return h('span.faint', via);
}

export function renderActivity(el, { nodes, menuButton, query }) {
  let stopped = false, entries = [], more = false, loading = false;
  // '' is every node; otherwise a node id ('local' for the main node).
  const scope = h('select.log-select', { 'aria-label': 'Machines' }, h('option', { value: '' }, 'All machines'));
  const fillScope = () => {
    const cur = scope.value;
    clear(scope, h('option', { value: '' }, 'All machines'),
      nodes().filter((n) => !n.absent).map((n) => h('option', { value: n.local ? 'local' : n.id }, n.name)));
    scope.value = [...scope.options].some((o) => o.value === cur) ? cur : '';
  };
  const failed = h('label.check-row.muted.inline-check',
    h('input', { type: 'checkbox', onchange: () => load() }), 'Only failures');
  const user = h('select.log-select', { 'aria-label': 'User' }, h('option', { value: '' }, 'Everyone'));
  const search = h('input.filter-input', { type: 'search', placeholder: 'Search actions', spellcheck: false, 'aria-label': 'Search' });
  const info = h('span.faint.log-count');
  const body = h('div');
  const users = new Set();
  fillScope();
  const wanted = query?.get('node');
  if (wanted) {
    // Before the node list has loaded, keep the asked-for node as an option.
    if (![...scope.options].some((o) => o.value === wanted)) scope.append(h('option', { value: wanted }, wanted));
    scope.value = wanted;
  }

  clear(el,
    h('div.page-head', h('div.row', menuButton(), h('div', h('h1', 'Activity'),
      h('div.sub', 'Who changed what and when, on every machine: dashboard actions, API tokens (MCP), logins and pairings.')))),
    h('div.card',
      h('div.row.log-tools', scope, user, search, failed, h('span.spacer'), info),
      body));

  function url(before) {
    const p = new URLSearchParams({ limit: String(PAGE) });
    if (user.value) p.set('user', user.value);
    if (search.value.trim()) p.set('q', search.value.trim());
    if (failed.querySelector('input').checked) p.set('failed', '1');
    if (before) p.set('before', String(before));
    if (scope.value) p.set('node', scope.value);
    return `/api/activity?${p}`;
  }

  async function load(older = false) {
    if (loading) return;
    loading = true;
    const before = older && entries.length ? entries[entries.length - 1].time : 0;
    try {
      const r = await mainApi.get(url(before));
      if (stopped) return;
      entries = older ? entries.concat(r.entries) : r.entries;
      more = r.entries.length === PAGE;
      for (const e of r.entries) if (e.user && !users.has(e.user)) {
        users.add(e.user);
        user.append(h('option', { value: e.user }, e.user));
      }
      draw(r.unreachable || []);
    } catch (e) {
      if (!stopped) clear(body, h('div.notice.warn', e.message));
    } finally { loading = false; }
  }

  function draw(unreachable) {
    const all = !scope.value;
    info.textContent = `${entries.length}${more ? '+' : ''} entr${entries.length === 1 ? 'y' : 'ies'}`;
    const rows = entries.map((e) => {
      const tr = h('tr', { class: e.ok ? '' : 'failed' },
        h('td.muted.nowrap', fmt(e.time)),
        all ? h('td', e.node) : null,
        h('td', e.user || h('span.faint', '—')),
        h('td', viaEl(e.via)),
        h('td.activity-action', h('span.mono', e.action),
          e.ok ? null : h('div.error-text', e.error || 'failed')),
        h('td', h('span.status', { class: e.ok ? 'good' : 'crit' }, e.ok ? 'OK' : 'Failed')));
      return tr;
    });
    clear(body,
      unreachable.length ? h('div.notice.warn', `Couldn't reach ${unreachable.join(', ')}; their activity is missing.`) : null,
      rows.length ? h('div.table-wrap', h('table.activity-table',
        h('thead', h('tr', h('th', 'When'), all ? h('th', 'Machine') : null, h('th', 'Who'), h('th', 'Through'), h('th', 'What'), h('th', ''))),
        h('tbody', rows)))
        : h('div.empty', 'Nothing recorded yet. Changes made from now on show up here.'),
      more ? h('div.row.load-more',
        h('button.btn', { onclick: () => load(true) }, 'Load older')) : null);
  }

  let debounce;
  search.addEventListener('input', () => { clearTimeout(debounce); debounce = setTimeout(() => load(), 350); });
  user.addEventListener('change', () => load());
  scope.addEventListener('change', () => load());
  const onNodes = () => fillScope();
  document.addEventListener('nodes', onNodes);
  load();
  return () => { stopped = true; clearTimeout(debounce); document.removeEventListener('nodes', onNodes); };
}
