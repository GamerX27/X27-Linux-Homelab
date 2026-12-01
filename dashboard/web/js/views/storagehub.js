import { h, clear, segmented } from '../ui.js';
import * as api from '../api.js';
import { renderBackups } from './backup.js';
import { renderStorage } from './storage.js';

const SECTIONS = [['backups', 'Backups', renderBackups], ['shares', 'Network shares', renderStorage]];

// Backups and network shares, for one node at a time: #/storage/<backups|shares>?node=<id>.
// Each part is that node's own view.
export function renderStorageHub(el, { nodes, menuButton, query, sub }) {
  const cur = SECTIONS.find(([id]) => id === sub) || SECTIONS[0];
  const list = nodes().filter((n) => !n.absent);
  const nodeId = query.get('node') && list.some((n) => n.id === query.get('node')) ? query.get('node')
    : (list.find((n) => n.local) || list[0])?.id || 'local';
  const go = (section, id) => { location.hash = `#/storage/${section}?node=${encodeURIComponent(id)}`; };
  const nodeSel = h('select', { 'aria-label': 'Node', style: { width: 'auto' }, onchange: () => go(cur[0], nodeSel.value) },
    list.map((n) => h('option', { value: n.id }, n.name)));
  nodeSel.value = nodeId;
  const tools = h('div.group-tools');
  const body = h('div');
  clear(el,
    h('div.page-head', h('div.row', menuButton(), h('div', h('h1', 'Storage & backups'), h('div.sub', 'App backups and the network shares each node mounts')))),
    h('div.stack',
      h('div.row', segmented(SECTIONS.map(([id, label]) => [id, label]), cur[0], (id) => go(id, nodeId)), nodeSel, h('span.spacer'), tools),
      body));
  const node = list.find((n) => n.id === nodeId) || { id: nodeId, name: nodeId, online: true };
  if (!node.online) { clear(body, h('div.notice', `${node.name} is offline.`)); return () => {}; }
  return cur[2](body, { api: api.node(nodeId), node, tools });
}
