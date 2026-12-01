import { h, clear, icon, toast, modal, autoPending, menu, confirmAction } from './ui.js';
import * as api from './api.js';
import { renderHome } from './views/home.js';
import { renderApps } from './views/apps.js';
import { renderCatalog } from './views/catalog.js';
import { renderNodes, nodeState } from './views/fleet.js';
import { renderUpdatesHub } from './views/updatehub.js';
import { renderStorageHub } from './views/storagehub.js';
import { renderPrefs } from './views/prefs.js';
import { renderOverview } from './views/overview.js';
import { renderUpdates } from './views/updates.js';
import { renderDockerApps, renderDockerImages, renderDockerVolumes, renderDockerSettings } from './views/docker.js';
import { renderTerminal } from './views/terminal.js';
import { renderFiles } from './views/files.js';
import { renderStorage } from './views/storage.js';
import { renderNetwork } from './views/network.js';
import { renderSettings } from './views/settings.js';
import { renderRollout } from './views/rollout.js';
import { renderUsers } from './views/users.js';
import { renderLogs } from './views/logs.js';
import { renderActivity } from './views/changes.js';
import { renderIntegrations } from './views/integrations.js';
import { renderCluster } from './views/cluster.js';
import { renderBackups, renderExport } from './views/backup.js';
import { renderGroup } from './views/group.js';

const TABS = [
  ['overview', 'Overview', renderOverview],
  ['updates', 'Updates', renderUpdates],
  ['docker', 'Docker', renderGroup([['apps', 'Apps', renderDockerApps], ['backups', 'Backups', renderBackups],
    ['images', 'Images', renderDockerImages], ['volumes', 'Volumes & networks', renderDockerVolumes], ['settings', 'Settings', renderDockerSettings]])],
  ['files', 'Files', renderGroup([['files', 'Files', renderFiles], ['shares', 'Network shares', renderStorage]])],
  ['network', 'Network', renderNetwork],
  ['system', 'System', renderGroup([['general', 'General', renderSettings], ['users', 'Users', renderUsers],
    ['logs', 'Logs', renderLogs], ['export', 'Export & import', renderExport]])],
  ['terminal', 'Terminal', renderTerminal],
];

// Pages that moved, so old links and bookmarks still land in the right place. Keys are a tab
// or tab/sub-tab; '#/activity' is the sidebar page, filtered to the node.
const ALIASES = {
  storage: 'files/shares', logs: 'system/logs', users: 'system/users',
  settings: 'system/general', 'system/settings': 'system/general',
  features: 'updates', 'system/features': 'updates',
  backup: 'docker/backups', 'backup/backups': 'docker/backups', 'backup/export': 'system/export',
  activity: '#/activity', 'system/activity': '#/activity',
};

const root = document.getElementById('root');
const state = { me: null, nodes: [], rollout: null, cleanup: null, nodesTimer: null };

// Theme: auto (OS), light or dark. Kept per browser; storage may be unavailable.
function applyTheme(t) {
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
}
function savedTheme() { try { return localStorage.getItem('theme') || 'auto'; } catch { return 'auto'; } }
applyTheme(savedTheme());

api.setUnauthorizedHandler(() => { if (state.me) { state.me = null; showLogin(); } });

async function boot() {
  try {
    state.me = await api.get('/auth/me');
    api.setCSRF(state.me.csrf);
    showApp();
  } catch {
    showLogin();
  }
}

function showLogin() {
  stopView();
  clearInterval(state.nodesTimer);
  const user = h('input', { type: 'text', autocomplete: 'username', required: true, autocapitalize: 'off', spellcheck: false });
  const pass = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const err = h('div.error-text');
  const btn = h('button.btn.primary', { type: 'submit' }, 'Log in');
  const form = h('form.card', {
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      btn.disabled = true; btn.classList.add('busy');
      try {
        const r = await api.post('/auth/login', { username: user.value.trim(), password: pass.value });
        api.setCSRF(r.csrf);
        state.me = await api.get('/auth/me');
        showApp();
      } catch (ex) {
        err.textContent = ex.message;
        pass.value = '';
        pass.focus();
      } finally { btn.disabled = false; btn.classList.remove('busy'); }
    },
  },
  h('div.brand', icon('server', 22), 'Homelab Dashboard'),
  h('p.muted', { style: { margin: 0 } }, 'Log in with your Linux username and password.'),
  h('label.field', 'Username', user),
  h('label.field', 'Password', pass),
  err, btn);
  clear(root, h('div.login', form));
  user.focus();
}

let shell;

function showApp() {
  const nav = h('nav.side-nodes');
  const main = h('main.main');
  const themeSel = themeSelect();
  const app = h('div.app',
    h('aside.sidebar',
      h('div.brand', icon('server', 22), 'Homelab'),
      h('div.side-label', 'Global'),
      h('a.side-link', { href: '#/', 'data-route': 'home' }, icon('home', 16), h('span.name', 'Home')),
      h('a.side-link', { href: '#/apps', 'data-route': 'apps' }, icon('grid', 16), h('span.name', 'Apps')),
      h('a.side-link', { href: '#/nodes', 'data-route': 'nodes' }, icon('server', 16), h('span.name', 'Nodes')),
      h('a.side-link', { href: '#/storage', 'data-route': 'storage' }, icon('folder', 16), h('span.name', 'Storage & backups')),
      h('a.side-link', { href: '#/updates', 'data-route': 'updates' }, icon('download', 16), h('span.name', 'Updates')),
      h('a.side-link', { href: '#/settings', 'data-route': 'settings' }, icon('pencil', 16), h('span.name', 'Settings')),
      h('a.side-link', { href: '#/cluster', 'data-route': 'cluster' }, icon('cluster', 16), h('span.name', 'Cluster')),
      h('a.side-link', { href: '#/integrations', 'data-route': 'integrations' }, icon('plug', 16), h('span.name', 'Integrations')),
      h('a.side-link', { href: '#/activity', 'data-route': 'activity' }, icon('history', 16), h('span.name', 'Activity')),
      h('div.side-label', 'Nodes'),
      nav,
      h('div.side-foot',
        h('button.profile-btn', { onclick: profileDialog, title: 'Profile picture (Gravatar)' },
          state.avatarEl = avatar(state.me.user, state.me.gravatar),
          h('span', h('span.muted', { style: { display: 'block', fontSize: '11.5px' } }, 'Signed in as'), h('strong', state.me.user))),
        h('div.row', h('span.muted', 'Theme'), themeSel),
        h('div.row', h('span.faint', `dashboard ${state.me.version}`),
          h('button.btn.small.ghost', { onclick: logout, title: 'Log out' }, icon('logout', 14), 'Log out')))),
    // Phones: the sidebar slides over the page; tapping outside it closes it.
    h('div.nav-scrim', { 'aria-hidden': 'true' }),
    main);
  app.addEventListener('click', (e) => { if (e.target.closest('.side-link, .nav-scrim')) app.classList.remove('nav-open'); });
  shell = { app, nav, main };
  // A standby holding the virtual IP while the main node is down.
  shell.banner = state.me.standbyFor ? h('div.standby-banner', { role: 'status' }) : null;
  drawBanner();
  clear(root, shell.banner, app);
  refreshNodes();
  clearInterval(state.nodesTimer);
  state.nodesTimer = setInterval(refreshNodes, 15000);
  route();
}

// Theme selector element for account settings
function themeSelect() {
  const sel = h('select', { 'aria-label': 'Theme', style: { width: 'auto', padding: '2px 6px' },
    onchange: () => { try { localStorage.setItem('theme', sel.value); } catch {} applyTheme(sel.value); } },
    ['auto', 'light', 'dark'].map((t) => h('option', { value: t }, t[0].toUpperCase() + t.slice(1))));
  sel.value = savedTheme();
  return sel;
}

// Gravatar picture, or the user's initials when there's none (d=404 makes Gravatar fail
// instead of serving its default image, so the fallback shows).
function avatar(user, hash, size = 32) {
  const initials = h('span.avatar', { 'aria-hidden': 'true', style: { width: size + 'px', height: size + 'px' } },
    (user || '?').slice(0, 2).toUpperCase());
  if (!hash) return initials;
  const img = h('img.avatar', { alt: '', width: size, height: size, referrerpolicy: 'no-referrer',
    src: `https://www.gravatar.com/avatar/${hash}?s=${size * 2}&d=404` });
  img.addEventListener('error', () => img.replaceWith(initials));
  return img;
}

async function profileDialog() {
  const email = h('input', { type: 'email', placeholder: 'you@example.com', autocomplete: 'email' });
  const err = h('div.error-text');
  const body = h('div.stack',
    h('div.row', avatar(state.me.user, state.me.gravatar, 56), h('div', h('strong', state.me.user),
      h('div.muted', state.me.gravatar ? 'Picture from Gravatar' : 'No Gravatar set'))),
    h('label.field', 'Gravatar email', email),
    h('p.faint', { style: { margin: 0, fontSize: '12.5px' } },
      'Only a hash of the address is stored. Your browser loads the picture from gravatar.com. Leave empty to remove it.'),
    err);
  await modal('Profile', body, [
    { label: 'Cancel', value: false },
    { label: 'Save', class: 'primary', onclick: async () => {
      try {
        const r = await api.post('/api/profile', { email: email.value });
        state.me.gravatar = r.gravatar;
        const next = avatar(state.me.user, r.gravatar);
        state.avatarEl.replaceWith(next);
        state.avatarEl = next;
        toast(r.gravatar ? 'Profile picture set.' : 'Profile picture removed.');
        return true;
      } catch (e) { err.textContent = e.message; return false; }
    } },
  ]);
}

async function logout() {
  try { await api.post('/auth/logout'); } catch {}
  state.me = null;
  showLogin();
}

function nodeStatus(n) {
  // The same words the Nodes and Updates pages use, from views/fleet.js.
  const [cls, text] = nodeState(n);
  return [cls, text];
}

async function refreshNodes() {
  try {
    const [nodes, r] = await Promise.all([api.get('/api/nodes'), api.get('/api/rollout')]);
    state.nodes = nodes;
    state.rollout = r.job;
  } catch (e) {
    // The update page shows its own reconnect notice while the main node reboots.
    // Don't show connection errors (offline nodes, network issues) as toasts.
    const msg = String(e.message || '');
    const isConnectionError = !e.status || msg.includes('connect:') || msg.includes('route to host') || msg.includes('connection refused') || msg.includes('no route to host');
    if (e.status !== 401 && !location.hash.startsWith('#/update') && !isConnectionError) {
      toast(msg, true);
    }
    return;
  }
  renderNav();
  drawHead();
  drawBanner();
  document.dispatchEvent(new CustomEvent('nodes', { detail: state.nodes }));
}

// A member holding the virtual IP while the main node is away: which nodes don't answer.
function drawBanner() {
  if (!shell?.banner) return;
  const main = state.me.standbyFor;
  const off = state.nodes.filter((n) => !n.online && !(n.absent && n.up)).map((n) => n.name);
  const mainUp = state.nodes.some((n) => n.absent && n.up);
  clear(shell.banner,
    h('strong', `Standing in for ${main}.`),
    ` ${state.me.hostname} holds the virtual IP and shows ${main}'s dashboard here`,
    mainUp ? `, though ${main} is up again (move the virtual IP back under Cluster). ` : '. ',
    off.length ? h('strong', `Offline: ${off.join(', ')}. `) : null,
    // Worth saying plainly: the apps below are this machine's, not the main node's.
    `Apps and files on these pages are ${state.me.hostname}'s own. `,
    `Changes to nodes, API tokens and cluster settings made here aren't kept; make them on ${main}.`);
}

function renderNav() {
  if (!shell) return;
  const cur = parseRoute();
  clear(shell.nav, state.nodes.map((n) => {
    const [cls, label] = nodeStatus(n);
    return h('a.side-link', { href: n.absent ? '#/' : `#/n/${n.id}/overview`, class: cur.id === n.id ? 'active' : '', title: n.absent ? n.error : `${n.name}: ${label}` },
      h('span.dot', { class: cls, 'aria-label': label }), h('span.name', n.name),
      n.summary?.updateAvailable && !autoPending(n.summary) ? h('span.badge.update', { title: 'OS update available' }, '') : null);
  }));
  shell.app.querySelector('[data-route=home]').classList.toggle('active', !cur.id && !cur.update && !cur.integrations && !cur.cluster && !cur.activity && !cur.apps && !cur.nodes && !cur.storageHub && !cur.updatesHub && !cur.settings);
  shell.app.querySelector('[data-route=apps]').classList.toggle('active', !!cur.apps);
  shell.app.querySelector('[data-route=nodes]').classList.toggle('active', !!cur.nodes);
  shell.app.querySelector('[data-route=storage]').classList.toggle('active', !!cur.storageHub);
  shell.app.querySelector('[data-route=updates]').classList.toggle('active', !!cur.updatesHub);
  shell.app.querySelector('[data-route=settings]').classList.toggle('active', !!cur.settings);
  shell.app.querySelector('[data-route=cluster]').classList.toggle('active', !!cur.cluster);
  shell.app.querySelector('[data-route=integrations]').classList.toggle('active', !!cur.integrations);
  shell.app.querySelector('[data-route=activity]').classList.toggle('active', !!cur.activity);
}

function findNode(id) {
  return state.nodes.find((x) => x.id === id) || { id, name: id === 'local' ? state.me.hostname : id, online: true, local: id === 'local' };
}

// The node's title line; redrawn when the node list refreshes.
function drawHead() {
  const r = parseRoute();
  if (!r.id || !shell.head?.isConnected) return;
  const n = findNode(r.id);
  const [cls, label] = nodeStatus(n);
  clear(shell.head,
    h('h1', n.name),
    h('div.sub.row', h('span.status', { class: cls }, label),
      n.summary?.info?.prettyName ? h('span', `· ${n.summary.info.prettyName}`) : null,
      n.summary?.channel ? h('a.badge', { class: n.summary.channel === 'stable' ? '' : 'warn', href: `#/n/${encodeURIComponent(n.id)}/updates`,
        title: 'Release channel' }, n.summary.channel) : null,
      n.standIn ? h('span.badge.warn', `standing in for ${state.me.standbyFor}`)
      : n.local ? h('span.badge', 'main node') : h('span.faint', `· ${n.address || ''}`)));
}

// The node's ⋯ menu in its title bar: reboot and shut down.
function nodeMenu(n) {
  if (n.absent) return null;
  const nodeApi = api.node(n.id);
  const power = (label, action, msg) => async () => {
    if (!await confirmAction(`${label} ${n.name}`, msg, label)) return;
    try { await nodeApi.post(`/power/${action}`); toast(`${n.name}: ${label.toLowerCase()} started.`); } catch (e) { toast(e.message, true); }
  };
  return h('div.page-actions', menu([
    { label: 'Reboot…', icon: 'refresh', onclick: power('Reboot', 'reboot', `Reboot ${n.name} now? Containers with a restart policy come back up after it.`) },
    { label: 'Shut down…', icon: 'power', danger: true, onclick: power('Shut down', 'poweroff', `Shut ${n.name} down? You'll need physical or hypervisor access to turn it back on.`) },
  ], `Actions for ${n.name}`));
}

function parseRoute() {
  if (/^#\/update\b/.test(location.hash)) return { id: null, update: true };
  if (/^#\/updates\b/.test(location.hash)) return { id: null, updatesHub: true };
  if (/^#\/storage\b/.test(location.hash)) {
    const m = location.hash.match(/^#\/storage\/([^?]+)/);
    return { id: null, storageHub: true, query: new URLSearchParams(location.hash.split('?')[1] || ''), sub: m ? m[1] : 'backups' };
  }
  if (/^#\/nodes\b/.test(location.hash)) return { id: null, nodes: true };
  if (/^#\/apps\/install\b/.test(location.hash)) return { id: null, apps: true, install: true, query: new URLSearchParams(location.hash.split('?')[1] || '') };
  if (/^#\/apps\b/.test(location.hash)) return { id: null, apps: true, query: new URLSearchParams(location.hash.split('?')[1] || '') };
  if (/^#\/settings\b/.test(location.hash)) {
    const m = location.hash.match(/^#\/settings\/([^?]*)/);
    return { id: null, settings: true, query: new URLSearchParams(location.hash.split('?')[1] || ''), sub: m ? decodeURIComponent(m[1]) : '' };
  }
  if (/^#\/integrations\b/.test(location.hash)) return { id: null, integrations: true };
  if (/^#\/cluster\b/.test(location.hash)) return { id: null, cluster: true };
  const query = new URLSearchParams(location.hash.split('?')[1] || '');
  if (/^#\/activity\b/.test(location.hash)) return { id: null, activity: true, query };
  const m = location.hash.match(/^#\/n\/([^/?]+)\/?([a-z]*)\/?([a-z-]*)/);
  if (!m) return { id: null };
  const r = { id: decodeURIComponent(m[1]), tab: m[2] || 'overview', sub: m[3] || '', query };
  const to = ALIASES[`${r.tab}/${r.sub}`] || ALIASES[r.tab];
  if (to?.startsWith('#/')) {
    // A page that left the node tabs: keep the node as a filter.
    query.set('node', r.id);
    r.moved = `${to}?${query}`;
    r.away = true;
  } else if (to) {
    [r.tab, r.sub = ''] = to.split('/');
    r.moved = `#/n/${m[1]}/${to}${query.size ? `?${query}` : ''}`;
  }
  return r;
}

function stopView() {
  if (state.cleanup) { try { state.cleanup(); } catch {} }
  state.cleanup = null;
}

function menuButton() {
  return h('button.btn.small.menu-btn', { onclick: () => shell.app.classList.toggle('nav-open'), 'aria-label': 'Menu' }, icon('menu', 16));
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && shell?.app.classList.contains('nav-open')) shell.app.classList.remove('nav-open');
});

function route() {
  if (!state.me || !shell) return;
  stopView();
  renderNav();
  const r = parseRoute();
  const main = shell.main;
  if (r.update) {
    state.cleanup = renderRollout(main, { menuButton, refreshNodes });
    return;
  }
  if (r.updatesHub) {
    state.cleanup = renderUpdatesHub(main, { nodes: () => state.nodes, rollout: () => state.rollout, refreshNodes, menuButton });
    return;
  }
  if (r.storageHub) {
    state.cleanup = renderStorageHub(main, { nodes: () => state.nodes, menuButton, query: r.query, sub: r.sub });
    return;
  }
  if (r.nodes) {
    state.cleanup = renderNodes(main, { nodes: () => state.nodes, refreshNodes, menuButton });
    return;
  }
  if (r.install) {
    state.cleanup = renderCatalog(main, { nodes: () => state.nodes, menuButton, query: r.query });
    return;
  }
  if (r.apps) {
    state.cleanup = renderApps(main, { nodes: () => state.nodes, refreshNodes, menuButton, query: r.query });
    return;
  }
  if (r.settings) {
    state.cleanup = renderPrefs(main, { menuButton, nodes: () => state.nodes, query: r.query, sub: r.sub, me: state.me,
      avatar: avatar, profileDialog, themeSelect, logout });
    return;
  }
  if (r.integrations) {
    state.cleanup = renderIntegrations(main, { menuButton });
    return;
  }
  if (r.cluster) {
    state.cleanup = renderCluster(main, { menuButton });
    return;
  }
  if (r.activity) {
    state.cleanup = renderActivity(main, { menuButton, nodes: () => state.nodes, query: r.query });
    return;
  }
  if (r.away) { location.replace(r.moved); return; }
  if (!r.id) {
    state.cleanup = renderHome(main, { nodes: () => state.nodes, rollout: () => state.rollout, refreshNodes, menuButton });
    return;
  }
  if (r.moved) history.replaceState(null, '', r.moved); // no hashchange: render it here
  const n = findNode(r.id);
  const tab = TABS.find((t) => t[0] === r.tab) || TABS[0];
  const body = h('div');
  clear(main,
    h('div.page-head', h('div.row', menuButton(), shell.head = h('div')), nodeMenu(n)),
    h('div.tabs', { role: 'tablist' }, TABS.map(([id, name]) =>
      h('a.tab', { href: `#/n/${encodeURIComponent(r.id)}/${id}`, role: 'tab', class: id === tab[0] ? 'active' : '',
        'aria-selected': String(id === tab[0]) }, name))),
    body);
  drawHead();
  // On a phone the tab strip scrolls sideways; keep the current tab in view.
  main.querySelector('.tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  state.cleanup = tab[2](body, { api: api.node(r.id), node: n, getNode: () => findNode(r.id), me: state.me, refreshNodes,
    query: r.query, tab: tab[0], sub: r.sub });
}

window.addEventListener('hashchange', route);
boot();
