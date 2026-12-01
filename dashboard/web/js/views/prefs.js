import { h, clear, card } from '../ui.js';
import { renderCluster } from './cluster.js';
import { renderIntegrations } from './integrations.js';
import { renderActivity } from './changes.js';

// Settings: the pages that aren't about one node or app, behind one menu on the left.
// #/settings/<cluster|integrations|changes|account>. Each part is the existing page; its own
// title shows as the section's heading.
const SECTIONS = [
  ['cluster', 'Cluster', 'Virtual IP, highly available apps and shared storage'],
  ['integrations', 'Integrations', 'AI clients and API tokens'],
  ['changes', 'Activity', 'Who changed what, on every node'],
  ['account', 'Account', 'Profile picture, theme and logging out'],
];

export function renderPrefs(el, ctx) {
  const cur = SECTIONS.find(([id]) => id === ctx.sub) || SECTIONS[0];
  const pane = h('div.settings-pane');
  clear(el,
    h('div.page-head', h('div.row', ctx.menuButton(), h('div', h('h1', 'Settings')))),
    h('div.settings-layout',
      h('nav.settings-nav', { 'aria-label': 'Settings' }, SECTIONS.map(([id, label, about]) =>
        h('a', { href: `#/settings/${id}${id === 'changes' && ctx.query.size ? `?${ctx.query}` : ''}`, class: id === cur[0] ? 'active' : '', title: about }, label))),
      pane));
  const noMenu = () => null;
  if (cur[0] === 'cluster') return renderCluster(pane, { menuButton: noMenu });
  if (cur[0] === 'integrations') return renderIntegrations(pane, { menuButton: noMenu });
  if (cur[0] === 'changes') return renderActivity(pane, { menuButton: noMenu, nodes: ctx.nodes, query: ctx.query });
  return renderAccount(pane, ctx);
}

function renderAccount(el, { me, avatar, profileDialog, themeSelect, logout }) {
  clear(el,
    h('div.page-head', h('div', h('h1', 'Account'), h('div.sub', `Signed in as ${me.user}`))),
    h('div.stack',
      card({ title: 'Profile picture', actions: h('button.btn', { onclick: profileDialog }, 'Change…') },
        h('div.row', avatar(me.user, me.gravatar, 48), h('span.muted', me.gravatar ? 'From Gravatar' : 'No picture; your initials show instead'))),
      card({ title: 'Theme' }, h('div.row', h('span.muted', 'Light, dark, or follow the system'), h('span.spacer'), themeSelect())),
      card({ title: 'Session', actions: h('button.btn.danger', { onclick: logout }, 'Log out') },
        h('span.muted', `Dashboard ${me.version}`))));
  return () => {};
}
