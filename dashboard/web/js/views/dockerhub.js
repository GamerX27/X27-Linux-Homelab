import { h, clear, icon, modal, toast, segmented, menuOpen } from '../ui.js';
import * as api from '../api.js';
import { renderNodeApps, renderDockerImages, renderDockerVolumes, renderDockerSettings } from './docker.js';
import { renderBackups } from './backup.js';
import { renderNodeHub } from './nodehub.js';
import { nodeState } from './fleet.js';
import { openStackEditor } from './stackeditor.js';

const HUB = '#/docker';

// The Docker hub's sections. Stacks is the hub's own page (every node at once); the others are
// one node at a time, over the shared hub layout.
const DOCKER_SECTIONS = [['apps', 'Stacks', null], ['backups', 'Backups', renderBackups],
  ['images', 'Images', renderDockerImages], ['volumes', 'Volumes & networks', renderDockerVolumes],
  ['engine', 'Engine', renderDockerSettings]];

// The Docker page: every stack and container on every node, one section per node, each section
// the node's own view (stacks, containers, updates, moves and HA), all sharing one filter. A
// compose file is written or edited from here too, so nobody has to visit a node first.
// The address keeps the filter: #/docker?q=<text>&updates=1&node=<id>. The other sections
// (#/docker/backups and so on) are one node at a time, like the Files and System hubs.
export function renderDockerHub(el, { nodes, refreshNodes, menuButton, query, section, me }) {
  if (section && DOCKER_SECTIONS.some(([id]) => id === section) && section !== 'apps') {
    return renderNodeHub(el, { base: HUB, title: 'Docker', sub: 'Compose stacks and their containers on every node',
      sections: DOCKER_SECTIONS, nodes, menuButton, query, section, me, refreshNodes });
  }
  const filter = h('input.filter-input', { type: 'search', placeholder: 'Filter stacks, containers or images…',
    'aria-label': 'Filter', value: query.get('q') || '', oninput: () => onFilter() });
  let onlyUpdates = query.get('updates') === '1';
  let only = query.get('node') || '';
  const chips = h('div');
  const nodeSel = h('select', { 'aria-label': 'Node', style: { width: 'auto' }, onchange: () => { only = nodeSel.value; keepAddress(); build(); } });
  const list = h('div.stack');
  const empty = h('div.card.empty.hidden', 'Nothing matches.');
  const folded = new Set(); // node IDs whose section the user closed
  let sections = [], ids = '';

  function keepAddress() {
    const q = new URLSearchParams();
    if (filter.value.trim()) q.set('q', filter.value.trim());
    if (onlyUpdates) q.set('updates', '1');
    if (only) q.set('node', only);
    history.replaceState(null, '', `${HUB}${q.size ? `?${q}` : ''}`);
  }

  function drawChips() {
    const total = nodes().reduce((a, n) => a + (n.online && n.summary ? n.summary.containerUpdates || 0 : 0), 0);
    clear(chips, segmented([['all', 'All stacks'], ['updates', total ? `Updates (${total})` : 'Updates']], onlyUpdates ? 'updates' : 'all', (id) => {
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

  // An offline node has no apps to match, so it steps aside while there is a filter.
  function onFilter() {
    keepAddress();
    sections.forEach((s) => { if (s.offline) s.redraw(); });
    showEmpty();
  }

  function build() {
    sections.forEach((s) => s.stop?.());
    const shown = nodes().filter((n) => !n.absent && (!only || n.id === only));
    ids = shown.map((n) => `${n.id}:${n.online}`).join(',');
    sections = shown.map((n) => {
      const [cls, text] = nodeState(n);
      const body = h('div.apps-node-body');
      const open = () => !folded.has(n.id);
      // The button is for the keyboard and screen readers; a click anywhere on the header folds
      // the section too, so it carries no handler of its own.
      const chev = h('button.chev', { class: open() ? 'open' : '', 'aria-expanded': String(open()),
        'aria-label': `${open() ? 'Collapse' : 'Expand'} ${n.name}` }, icon('chevron-right', 14));
      const toggle = () => {
        if (open()) folded.add(n.id); else folded.delete(n.id);
        sec.classList.toggle('folded', !open());
        chev.classList.toggle('open', open());
        chev.setAttribute('aria-expanded', String(open()));
        chev.setAttribute('aria-label', `${open() ? 'Collapse' : 'Expand'} ${n.name}`);
        showEmpty();
      };
      const sec = h('section.apps-node', { class: open() ? '' : 'folded' },
        h('div.apps-node-head', { onclick: (e) => { if (!e.target.closest('a')) toggle(); } },
          chev,
          h('a.apps-node-name', { href: `#/n/${encodeURIComponent(n.id)}/overview` }, n.name),
          h('span.status', { class: cls }, text)),
        body);
      const s = { el: sec, redraw: () => {}, offline: !n.online };
      if (!n.online) {
        clear(body, h('div.notice', n.error || 'Not reachable.'));
        s.redraw = () => sec.classList.toggle('hidden', !!(filter.value.trim() || onlyUpdates));
        s.redraw();
        return s;
      }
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
      s.redraw = () => filter.dispatchEvent(new Event('input'));
      return s;
    });
    clear(list, sections.map((s) => s.el), empty);
    showEmpty();
  }

  // The section pills: the other sections are one node at a time, so a narrowed Stacks (one
  // node chosen) passes that node on; otherwise the hub picks the remembered one.
  const pills = segmented(DOCKER_SECTIONS.map(([id, label]) => [id, label]), 'apps', (id) => {
    if (id === 'apps') return; // already here; keep the filter
    location.hash = `${HUB}/${id}${only ? `?node=${encodeURIComponent(only)}` : ''}`;
  });

  clear(el,
    h('div.page-head',
      h('div.row', menuButton(), h('div', h('h1', 'Docker'), h('div.sub', 'Compose stacks and their containers on every node'))),
      h('div.page-actions',
        h('button.btn', { onclick: () => composeDialog(nodes(), only, build) }, icon('file-code', 15), 'Custom compose…'),
        h('button.btn.primary', { onclick: () => installApp(nodes(), only) }, icon('plus', 15), 'Install app'))),
    h('div.stack',
      h('div.row.apps-tools', pills, filter, chips, h('span.spacer'), nodeSel),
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

// A compose file on any node: pick the node and a stack (or a new one), then the stack editor.
// The list of stacks is that node's, so nothing has to be typed from memory.
async function composeDialog(all, only, onSaved) {
  const online = all.filter((n) => n.online && !n.absent);
  if (!online.length) { toast('No node is online.', true); return; }
  const nodeSel = h('select', { 'aria-label': 'Node' }, online.map((n) => h('option', { value: n.id }, n.name)));
  nodeSel.value = only && online.some((n) => n.id === only) ? only : online[0].id;
  const stackSel = h('select', { 'aria-label': 'Stack' }, h('option', { value: '' }, 'New stack…'));
  const hint = h('div.faint', { style: { fontSize: '12.5px' } }, 'Loading stacks…');
  let root = '~/docker';
  const loadStacks = async () => {
    const want = nodeSel.value;
    stackSel.disabled = true;
    clear(stackSel, h('option', { value: '' }, 'New stack…'));
    hint.textContent = 'Loading stacks…';
    try {
      const r = await api.node(want).get('/docker/stacks');
      if (want !== nodeSel.value) return;
      root = r.root || root;
      const mine = (r.stacks || []).filter((s) => s.inRoot && s.filesExist);
      stackSel.append(...mine.map((s) => h('option', { value: s.name }, s.name)));
      hint.textContent = mine.length ? `${mine.length} compose file${mine.length > 1 ? 's' : ''} in ${root}` : `No compose files in ${root} yet.`;
    } catch (e) { hint.textContent = e.message; }
    stackSel.disabled = false;
  };
  nodeSel.addEventListener('change', loadStacks);
  loadStacks();
  const pick = await modal('Compose', h('div.stack',
    h('p.muted', { style: { margin: 0 } }, 'Write a new compose file or edit an existing one, on any node.'),
    h('label.field', 'Node', nodeSel),
    h('label.field', 'Stack', stackSel),
    hint), [
    { label: 'Cancel', value: null },
    { label: 'Open editor', class: 'primary', onclick: () => ({ id: nodeSel.value, name: stackSel.value, root }) },
  ]);
  if (!pick) return;
  await openStackEditor({ api: api.node(pick.id), root: pick.root, name: pick.name || undefined, onDone: onSaved });
}

// Install app: which node it goes on, then that node's catalog (it knows the node's GPUs).
async function installApp(all, only) {
  const online = all.filter((n) => n.online && !n.absent);
  if (!online.length) { toast('No node is online.', true); return; }
  const go = (id) => { location.hash = `${HUB}/install?node=${encodeURIComponent(id)}`; };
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
