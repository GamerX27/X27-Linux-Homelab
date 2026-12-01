import { h, clear, icon, modal, toast, segmented, menuOpen } from '../ui.js';
import * as api from '../api.js';
import { renderNodeApps } from './docker.js';
import { nodeState } from './fleet.js';

// Every app on every node, one section per node. Each section is that node's own Apps view
// (stacks, containers, updates, moves and HA), sharing one filter. The address keeps the
// filter: #/apps?q=<text>&updates=1&node=<id>.
export function renderApps(el, { nodes, refreshNodes, menuButton, query }) {
  const filter = h('input.filter-input', { type: 'search', placeholder: 'Filter apps, containers or images…',
    'aria-label': 'Filter apps', value: query.get('q') || '', oninput: () => { keepAddress(); showEmpty(); } });
  let onlyUpdates = query.get('updates') === '1';
  let only = query.get('node') || '';
  const chips = h('div');
  const nodeSel = h('select', { 'aria-label': 'Node', style: { width: 'auto' }, onchange: () => { only = nodeSel.value; keepAddress(); build(); } });
  const list = h('div.stack');
  const empty = h('div.card.empty.hidden', 'Nothing matches.');
  let sections = [], ids = '';

  function keepAddress() {
    const q = new URLSearchParams();
    if (filter.value.trim()) q.set('q', filter.value.trim());
    if (onlyUpdates) q.set('updates', '1');
    if (only) q.set('node', only);
    history.replaceState(null, '', `#/apps${q.size ? `?${q}` : ''}`);
  }

  function drawChips() {
    const total = nodes().reduce((a, n) => a + (n.online && n.summary ? n.summary.containerUpdates || 0 : 0), 0);
    clear(chips, segmented([['all', 'All apps'], ['updates', total ? `Updates (${total})` : 'Updates']], onlyUpdates ? 'updates' : 'all', (id) => {
      onlyUpdates = id === 'updates';
      keepAddress(); drawChips();
      sections.forEach((s) => s.redraw());
    }, 'Show'));
    const cur = nodeSel.value || only;
    clear(nodeSel, h('option', { value: '' }, 'All nodes'),
      nodes().filter((n) => !n.absent).map((n) => h('option', { value: n.id }, n.name)));
    nodeSel.value = cur;
  }

  function showEmpty() {
    // Sections hide themselves when nothing in them matches; say so when none is left.
    requestAnimationFrame(() => empty.classList.toggle('hidden', sections.some((s) => !s.el.classList.contains('hidden'))));
  }

  function build() {
    sections.forEach((s) => s.stop?.());
    const shown = nodes().filter((n) => !n.absent && (!only || n.id === only));
    ids = shown.map((n) => `${n.id}:${n.online}`).join(',');
    sections = shown.map((n) => {
      const [cls, text] = nodeState(n);
      const body = h('div');
      const sec = h('section.apps-node',
        h('div.apps-node-head',
          h('a.apps-node-name', { href: `#/n/${encodeURIComponent(n.id)}/overview` }, n.name),
          h('span.status', { class: cls }, text)),
        body);
      const s = { el: sec, redraw: () => {} };
      if (!n.online) {
        clear(body, h('div.notice', n.error || 'Not reachable.'));
        s.redraw = () => sec.classList.toggle('hidden', !!(filter.value.trim() || onlyUpdates));
        s.redraw();
        return s;
      }
      let redraw = () => {};
      s.stop = renderNodeApps(body, {
        api: api.node(n.id), node: n, getNode: () => nodes().find((x) => x.id === n.id) || n, refreshNodes,
        view: {
          filter,
          onlyUpdates: () => onlyUpdates,
          hideStandby: true, // each HA app shows once, on the member that runs it
          onCount: (visible) => {
            sec.classList.toggle('hidden', visible === 0 && !!(filter.value.trim() || onlyUpdates));
            showEmpty();
          },
        },
      });
      // The node's view redraws on the filter's input event; the Updates chip sends one too.
      redraw = () => filter.dispatchEvent(new Event('input'));
      s.redraw = redraw;
      return s;
    });
    clear(list, sections.map((s) => s.el), empty);
    showEmpty();
  }

  clear(el,
    h('div.page-head',
      h('div.row', menuButton(), h('div', h('h1', 'Apps'), h('div.sub', 'Every app on every node'))),
      h('button.btn.primary', { onclick: () => pickNode(nodes(), only) }, icon('plus', 15), 'Install app')),
    h('div.stack',
      h('div.row.apps-tools', filter, chips, h('span.spacer'), nodeSel),
      list));
  drawChips();
  build();

  const onNodes = () => {
    if (menuOpen()) return;
    drawChips();
    // A node came or went, or went off- or online: rebuild. Otherwise each section refreshes itself.
    const now = nodes().filter((n) => !n.absent && (!only || n.id === only)).map((n) => `${n.id}:${n.online}`).join(',');
    if (now !== ids) build();
  };
  document.addEventListener('nodes', onNodes);
  return () => { document.removeEventListener('nodes', onNodes); sections.forEach((s) => s.stop?.()); };
}

// Install app: which node it goes on, then that node's catalog (it knows the node's GPUs).
async function pickNode(all, only) {
  const online = all.filter((n) => n.online && !n.absent);
  if (!online.length) { toast('No node is online.', true); return; }
  const go = (id) => { location.hash = `#/apps/install?node=${encodeURIComponent(id)}`; };
  if (only && online.some((n) => n.id === only)) return go(only);
  if (online.length === 1) return go(online[0].id);
  let chosen = null;
  const body = h('div.stack',
    h('p.muted', { style: { margin: 0 } }, 'Which node should the app run on?'),
    h('div.node-pick', online.map((n) => h('button.node-pick-btn', { type: 'button', onclick: (e) => {
      chosen = n.id;
      // Close the dialog the way Cancel does; the choice is read after it closes.
      e.currentTarget.closest('.modal').querySelector('.actions .btn').click();
    } },
      icon('server', 18),
      h('div', h('strong', n.name), h('div.faint', n.id === 'local' ? 'main node' : (n.address || '').replace(/:\d+$/, '') || 'online'))))));
  await modal('Install an app', body, [{ label: 'Cancel', value: null }]);
  if (chosen) go(chosen);
}
