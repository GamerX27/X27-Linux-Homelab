import { h, clear, menuOpen, nextRun, release, table } from '../ui.js';
import { updatesPanel, osState } from './fleet.js';

// OS and container updates for all nodes, and each node's OS image, channel and schedule.
export function renderUpdatesHub(el, { nodes, rollout, refreshNodes, menuButton }) {
  const panel = h('div');
  const os = h('div');
  const draw = () => {
    const list = nodes();
    clear(panel, list.length ? updatesPanel(list, rollout(), refreshNodes, draw) : null);
    const rows = list.filter((n) => !n.absent).map((n) => {
      const s = n.summary;
      const [cls, , status] = osState(n);
      return h('tr.click', { tabindex: 0, onclick: () => { location.hash = `#/n/${encodeURIComponent(n.id)}/updates`; },
        onkeydown: (e) => { if (e.key === 'Enter') location.hash = `#/n/${encodeURIComponent(n.id)}/updates`; } },
      h('td', h('strong', n.name)),
      h('td.mono', s?.version ? release(s.version) : '—'),
      h('td', s?.channel ? h('span.badge', { class: s.channel === 'stable' ? '' : 'warn' }, s.channel) : h('span.faint', '—')),
      h('td', s ? (s.autoUpdate ? `On · ${nextRun(s.autoUpdateNext)}` : h('span.faint', 'Off')) : '—'),
      h('td', h('span.status', { class: cls }, status)));
    });
    clear(os, h('div.card.flush', h('div.attention-head', 'OS image per machine'),
      table(['Machine', 'Running', 'Channel', 'Installs on its own', 'Status'], rows, 'Loading')));
  };
  clear(el,
    h('div.page-head', h('div.row', menuButton(), h('div', h('h1', 'Updates'), h('div.sub', 'The OS image and the apps\' container images')))),
    h('div.stack', panel, os));
  draw();
  const onNodes = () => { if (!menuOpen()) draw(); };
  document.addEventListener('nodes', onNodes);
  return () => document.removeEventListener('nodes', onNodes);
}
