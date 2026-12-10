import { h, clear, icon, toast, modal, autoPending, menu, confirmAction } from './ui.js';
import * as api from './api.js';
import { renderHome } from './views/home.js';
import { renderDockerHub } from './views/dockerhub.js';
import { renderAppPage } from './views/docker.js';
import { renderCatalog } from './views/catalog.js';
import { renderNodes, nodeState, addNodeDialog } from './views/fleet.js';
import { renderUpdatesHub } from './views/updatehub.js';
import { renderFilesHub } from './views/fileshub.js';
import { renderPrefs } from './views/prefs.js';
import { renderOverview } from './views/overview.js';
import { renderUpdates } from './views/updates.js';
import { renderRollout } from './views/rollout.js';
import { renderSettings } from './views/settings.js';
import { renderNetwork } from './views/network.js';
import { renderUsers } from './views/users.js';
import { renderLogs } from './views/journal.js';
import { renderTerminal } from './views/terminal.js';
import { renderExport } from './views/backup.js';

// The machine page: everything about one machine, and nothing else. Apps, files and updates
// for every machine have their own places in the sidebar.
const TABS = [
  ['overview', 'Overview', renderOverview],
  ['updates', 'Updates', renderUpdates],
  ['general', 'General', renderSettings],
  ['network', 'Network', renderNetwork],
  ['users', 'Users', renderUsers],
  ['logs', 'Logs', renderLogs],
  ['terminal', 'Terminal', renderTerminal],
  ['export', 'Export & import', renderExport],
];

// Old machine tabs, so old links and bookmarks still land somewhere. Keys are a tab or
// tab/sub-tab. A value starting with '#/' is a page outside the machine page, which gets the
// machine as ?node=<id>; anything else is a tab here.
const ALIASES = {
  docker: '#/apps', 'docker/apps': '#/apps', 'docker/backups': '#/apps/backups', 'docker/images': '#/apps/images',
  'docker/volumes': '#/apps/volumes', 'docker/settings': '#/apps/engine',
  files: '#/files', 'files/files': '#/files', 'files/shares': '#/files/shares', storage: '#/files/shares',
  system: 'general', 'system/general': 'general', 'system/settings': 'general', settings: 'general',
  'system/network': 'network', 'system/users': 'users', 'system/logs': 'logs', 'system/terminal': 'terminal',
  'system/export': 'export', 'backup/export': 'export',
  backup: '#/apps/backups', 'backup/backups': '#/apps/backups',
  features: 'updates', 'system/features': 'updates',
  activity: '#/settings/changes', 'system/activity': '#/settings/changes',
};

// Pages that changed address. The longest prefix comes first.
const MOVED = [['#/docker/install', '#/store'], ['#/apps/install', '#/store'], ['#/docker', '#/apps'],
  ['#/nodes', '#/machines'], ['#/cluster', '#/settings/cluster'],
  ['#/integrations', '#/settings/integrations'], ['#/activity', '#/settings/changes'],
  ['#/storage/shares', '#/files/shares'], ['#/storage/backups', '#/apps/backups'], ['#/storage', '#/apps/backups']];

const root = document.getElementById('root');
const state = { me: null, nodes: [], rollout: null, cleanup: null, nodesTimer: null,
  hold: { login: false, nodes: false } };

// Theme: auto (OS), light or dark. Kept per browser; storage may be unavailable.
function applyTheme(t) {
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
}
function savedTheme() { try { return localStorage.getItem('theme') || 'auto'; } catch { return 'auto'; } }
applyTheme(savedTheme());

// The update page asks the app to sit out the main node's reboot: a member holding the
// virtual IP answers without knowing the session (login) or the update (node list), and
// neither may take the page over until the main node is back.
function setHold(login, nodes) {
  state.hold.login = !!login;
  state.hold.nodes = !!nodes;
}

api.setUnauthorizedHandler(() => {
  if (state.hold.login) return; // the update page is waiting out the main node's reboot
  if (state.me) { state.me = null; showLogin(); }
});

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
  const main = h('main.main');
  // One link per thing you'd come to do. A machine is a filter on these pages, not a place;
  // the Machines page is where one machine's own settings live.
  const link = (route, href, ic, name) => h('a.side-link', { href, 'data-route': route },
    icon(ic, 16), h('span.name', name), h('span.side-count', { 'data-count': route }));
  const app = h('div.app',
    h('aside.sidebar',
      h('div.brand', icon('server', 22), 'Homelab'),
      h('nav.side-main', { 'aria-label': 'Main' },
        link('home', '#/', 'home', 'Home'),
        link('apps', '#/apps', 'box', 'Apps'),
        link('store', '#/store', 'store', 'App store'),
        link('files', '#/files', 'folder', 'Files'),
        link('updates', '#/updates', 'download', 'Updates'),
        link('machines', '#/machines', 'server', 'Machines'),
        link('settings', '#/settings', 'sliders', 'Settings')),
      h('div.side-foot',
        h('button.profile-btn', { onclick: () => { location.hash = '#/settings/account'; }, title: 'Account settings' },
          state.avatarEl = avatar(state.me.user, state.me.gravatar),
          h('span', h('span.muted', { style: { display: 'block', fontSize: '11.5px' } }, 'Signed in as'), h('strong', state.me.user))),
        h('div.row', h('span.faint', `dashboard ${state.me.version}`),
          h('button.btn.small.ghost', { onclick: logout, title: 'Log out' }, icon('logout', 14), 'Log out')))),
    // Phones: the sidebar slides over the page; tapping outside it closes it.
    h('div.nav-scrim', { 'aria-hidden': 'true' }),
    main);
  app.addEventListener('click', (e) => { if (e.target.closest('.side-link, .nav-scrim')) app.classList.remove('nav-open'); });
  shell = { app, main };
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
  // While the update page waits for the main node, a stand-in would answer with its own
  // nodes: keep the real list until the main node is back.
  if (state.hold.nodes) return;
  try {
    const [nodes, r] = await Promise.all([api.get('/api/nodes'), api.get('/api/rollout')]);
    state.nodes = nodes;
    state.rollout = r.job;
  } catch (e) {
    // The update page shows its own reconnect notice while the main node reboots.
    // Don't show connection errors (offline nodes, network issues) as toasts.
    const msg = String(e.message || '');
    const isConnectionError = !e.status || msg.includes('connect:') || msg.includes('route to host') || msg.includes('connection refused');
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
    mainUp ? `, though ${main} is up again (move the virtual IP back under Settings → Cluster). ` : '. ',
    off.length ? h('strong', `Offline: ${off.join(', ')}. `) : null,
    // Worth saying plainly: the apps below are this machine's, not the main node's.
    `Apps and files on these pages are ${state.me.hostname}'s own. `,
    `Changes to nodes, API tokens and cluster settings made here aren't kept; make them on ${main}.`);
}

// The sidebar: which link is the current page, and small counts where something waits for
// the user (OS and app updates, machines that don't answer).
function renderNav() {
  if (!shell) return;
  const cur = parseRoute();
  const page = cur.update || cur.updatesHub ? 'updates' : cur.id || cur.machines ? 'machines'
    : cur.store ? 'store' : cur.dockerHub || cur.appPage ? 'apps' : cur.filesHub ? 'files' : cur.settings ? 'settings' : 'home';
  shell.app.querySelectorAll('.side-main [data-route]').forEach((a) => {
    a.classList.toggle('active', a.dataset.route === page);
    if (a.dataset.route === page) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  const list = state.nodes.filter((n) => !n.absent);
  const online = list.filter((n) => n.online && n.summary);
  const counts = {
    updates: online.filter((n) => n.summary.updateAvailable && !autoPending(n.summary)).length
      + online.reduce((a, n) => a + (n.summary.containerUpdates || 0), 0),
    machines: list.filter((n) => !n.online).length,
  };
  shell.app.querySelectorAll('.side-count').forEach((c) => {
    const k = c.dataset.count, v = counts[k] || 0;
    c.textContent = v ? String(v) : '';
    c.classList.toggle('crit', k === 'machines' && v > 0);
    c.title = !v ? '' : k === 'machines' ? `${v} offline` : `${v} waiting`;
  });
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
      : n.local ? h('span.badge', 'main machine') : h('span.faint', `· ${n.address || ''}`)));
}

// The node's ⋯ menu in its title bar: reboot and shut down.
function nodeMenu(n) {
  if (n.absent) return null;
  const nodeApi = api.node(n.id);
  const power = (label, action, msg) => async () => {
    if (!await confirmAction(`${label} ${n.name}`, msg, label)) return;
    try { await nodeApi.post(`/power/${action}`); toast(`${n.name}: ${label.toLowerCase()} started.`); } catch (e) { toast(e.message, true); }
  };
  const alone = state.nodes.filter((x) => !x.absent).length <= 1;
  return h('div.page-actions', menu([
    alone && n.local ? { label: 'Add machine', icon: 'plus', onclick: () => addNodeDialog(refreshNodes) } : null,
    { label: 'Reboot', icon: 'refresh', onclick: power('Reboot', 'reboot', `Reboot ${n.name} now? Containers with a restart policy come back up after it.`) },
    { label: 'Shut down', icon: 'power', danger: true, onclick: power('Shut down', 'poweroff', `Shut ${n.name} down? You'll need physical or hypervisor access to turn it back on.`) },
  ], `Actions for ${n.name}`));
}

function parseRoute() {
  const hash = location.hash;
  const query = new URLSearchParams(hash.split('?')[1] || '');
  if (/^#\/update(?:[?/]|$)/.test(hash)) return { id: null, update: true };
  if (/^#\/updates\b/.test(hash)) return { id: null, updatesHub: true };
  const hub = (re, flags) => {
    const m = hash.match(re);
    return m ? { id: null, query, section: m[1] || '', ...flags } : null;
  };
  const r = hub(/^#\/files\b(?:\/([a-z-]+))?/, { filesHub: true })
    || hub(/^#\/store\b()/, { store: true })
    || hub(/^#\/apps\b(?:\/([a-z-]+))?/, { dockerHub: true })
    || hub(/^#\/machines\b()/, { machines: true })
    || hub(/^#\/system\b(?:\/([a-z-]+))?/, { systemHub: true });
  if (r) return r;
  const app = hash.match(/^#\/app\/([^/?]+)\/([^/?]+)/);
  if (app) return { id: null, appPage: true, node: decodeURIComponent(app[1]), stack: decodeURIComponent(app[2]), query };
  if (/^#\/settings\b/.test(hash)) {
    const m = hash.match(/^#\/settings\/([^?]*)/);
    return { id: null, settings: true, query, sub: m ? decodeURIComponent(m[1]) : '' };
  }
  const m = hash.match(/^#\/n\/([^/?]+)\/?([a-z]*)\/?([a-z-]*)/);
  if (!m) return { id: null };
  const n = { id: decodeURIComponent(m[1]), tab: m[2] || 'overview', sub: m[3] || '', query };
  const to = ALIASES[`${n.tab}/${n.sub}`] || ALIASES[n.tab];
  if (to?.startsWith('#/')) {
    // A page outside the machine page: keep the machine as a filter.
    query.set('node', n.id);
    n.moved = `${to}?${query}`;
    n.away = true;
  } else if (to) {
    [n.tab, n.sub = ''] = to.split('/');
    n.moved = `#/n/${m[1]}/${to}${query.size ? `?${query}` : ''}`;
  }
  return n;
}

// The machine a page should open on when the address doesn't say: the one picked last, else
// the main node.
function defaultNode() {
  let r = null;
  try { r = localStorage.getItem('hub-node'); } catch {}
  const list = state.nodes.filter((n) => !n.absent);
  if (r && (!list.length || list.some((n) => n.id === r))) return r;
  return (list.find((n) => n.local) || list[0])?.id || 'local';
}

function stopView() {
  if (state.cleanup) { try { state.cleanup(); } catch {} }
  state.cleanup = null;
  setHold(false, false);
}

function menuButton() {
  return h('button.btn.small.menu-btn', { onclick: () => shell.app.classList.toggle('nav-open'), 'aria-label': 'Menu' }, icon('menu', 16));
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && shell?.app.classList.contains('nav-open')) shell.app.classList.remove('nav-open');
});

function route() {
  if (!state.me || !shell) return;
  // Keep old addresses working: the page renders where it moved to, not on the old path.
  for (const [from, to] of MOVED) {
    const rest = location.hash.slice(from.length);
    if (location.hash.startsWith(from) && (rest === '' || !/^[a-z]/.test(rest))) {
      history.replaceState(null, '', to + rest);
      break;
    }
  }
  stopView();
  renderNav();
  const r = parseRoute();
  const main = shell.main;
  if (r.update) {
    state.cleanup = renderRollout(main, { menuButton, refreshNodes, hold: setHold });
    return;
  }
  if (r.updatesHub) {
    state.cleanup = renderUpdatesHub(main, { nodes: () => state.nodes, rollout: () => state.rollout, refreshNodes, menuButton });
    return;
  }
  if (r.filesHub) {
    state.cleanup = renderFilesHub(main, { nodes: () => state.nodes, menuButton, query: r.query, section: r.section, me: state.me, refreshNodes });
    return;
  }
  if (r.systemHub) {
    // The System hub's sections are tabs on the machine page now.
    const id = r.query.get('node') || defaultNode();
    r.query.delete('node');
    const tab = TABS.some(([t]) => t === r.section) ? r.section : 'general';
    location.replace(`#/n/${encodeURIComponent(id)}/${tab}${r.query.size ? `?${r.query}` : ''}`);
    return;
  }
  if (r.machines) {
    // One machine: its page is the Machines page.
    const list = state.nodes.filter((n) => !n.absent);
    if (list.length === 1) { location.replace(`#/n/${encodeURIComponent(list[0].id)}/overview`); return; }
    state.cleanup = renderNodes(main, { nodes: () => state.nodes, refreshNodes, menuButton });
    return;
  }
  if (r.store) {
    state.cleanup = renderCatalog(main, { nodes: () => state.nodes, menuButton, query: r.query });
    return;
  }
  if (r.dockerHub) {
    state.cleanup = renderDockerHub(main, { nodes: () => state.nodes, refreshNodes, menuButton, query: r.query, section: r.section, me: state.me });
    return;
  }
  if (r.appPage) {
    const n = findNode(r.node);
    if (n.online === false) { clear(main, h('div.page-head', h('div.row', menuButton(), h('h1', r.stack))), h('div.notice.warn', `${n.name} is offline.`)); return; }
    state.cleanup = renderAppPage(main, { api: api.node(r.node), node: n, getNode: () => findNode(r.node), refreshNodes, stack: r.stack, menuButton });
    return;
  }
  if (r.settings) {
    state.cleanup = renderPrefs(main, { menuButton, nodes: () => state.nodes, query: r.query, sub: r.sub, me: state.me,
      avatar: avatar, profileDialog, themeSelect, logout });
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
  const nodeParam = encodeURIComponent(r.id);
  try { localStorage.setItem('hub-node', r.id); } catch {}
  const many = state.nodes.filter((x) => !x.absent).length > 1;
  clear(main,
    many ? h('a.back-link', { href: '#/machines' }, icon('chevron-left', 14), 'Machines') : null,
    h('div.page-head', h('div.row', menuButton(), shell.head = h('div')), nodeMenu(n)),
    h('div.tabs', { role: 'tablist' }, TABS.map(([id, name]) =>
      h('a.tab', { href: `#/n/${nodeParam}/${id}`, role: 'tab', class: id === tab[0] ? 'active' : '',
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
