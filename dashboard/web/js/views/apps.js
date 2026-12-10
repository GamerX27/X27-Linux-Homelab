import { h, clear, icon, toast, confirmAction, busy, segmented, menuOpen, modalOpen } from '../ui.js';
import * as api from '../api.js';
import { portHost, webLink } from './docker.js';
import { openStackEditor, stackJobRunning, stackJobLine } from './stackeditor.js';
import { storeBadge } from './storesync.js';

// The Apps page: every app on every machine in one flat list. One row per app (a compose
// project); the containers, logs and settings are on the app's own page (#/app/<node>/<name>).
// Containers started outside compose are one "Other containers" row per machine.
// The address keeps the filters: #/apps?q=<text>&show=<all|running|stopped|problems|updates>&node=<id>.

const SHOW = [['all', 'All'], ['running', 'Running'], ['stopped', 'Stopped'], ['problems', 'Problems'], ['updates', 'Updates']];
export const OTHER = '_other'; // the app page of a machine's containers outside compose
export const appURL = (nodeId, name) => `#/app/${encodeURIComponent(nodeId)}/${encodeURIComponent(name)}`;

const PROJECT = 'com.docker.compose.project';
const cname = (c) => c.Names?.[0]?.replace(/^\//, '') || c.Id.slice(0, 12);

// What's wrong with a container, in a few words; empty when nothing is.
function trouble(c) {
  if (c.State === 'restarting') return 'keeps restarting';
  if (c.State === 'dead') return 'dead';
  const m = c.State === 'exited' && /^Exited \((\d+)\)/.exec(c.Status || '');
  return m && m[1] !== '0' ? `exited with code ${m[1]}` : '';
}

// Newer images, or a store update that waits for the user.
const hasUpdate = (r) => r.updates.length > 0 || r.store?.state === 'edited';

// One machine's apps as rows: { key, node, name, app, kind, state, cls, label, detail, updates, ports, stack }.
export function rowsOf(node, d) {
  const cs = d.containers || [];
  const stacks = d.stacks?.stacks || [];
  const jobs = d.stacks?.jobs || [];
  const upJob = d.updates?.job && !d.updates.job.finishedAt ? d.updates.job : null;
  const outdated = new Set((d.updates?.images || []).filter((i) => i.state === 'update').map((i) => i.image));
  const known = new Set(stacks.map((s) => s.name));
  const rows = stacks.map((s) => {
    const mine = cs.filter((c) => c.Labels?.[PROJECT] === s.name);
    const bad = mine.map(trouble).find(Boolean);
    const sj = jobs.find((j) => j.stack === s.name);
    const updates = [...new Set(mine.filter((c) => outdated.has(c.Image)).map(cname))];
    let state, label, detail = '';
    if (stackJobRunning(sj)) { state = 'busy'; label = stackJobLine(sj); }
    else if (upJob && (upJob.current === s.name || upJob.pending?.includes(s.name))) { state = 'busy'; label = upJob.current === s.name ? 'Updating' : 'Waiting to update'; }
    else if (bad) { state = 'problem'; label = 'Problem'; detail = bad; }
    else if (!s.total) { state = 'stopped'; label = 'Not started'; }
    else if (s.running === s.total) { state = 'running'; label = 'Running'; }
    else if (s.running) { state = 'problem'; label = `${s.running} of ${s.total} running`; }
    else { state = 'stopped'; label = 'Stopped'; }
    const store = d.stacks?.store?.[s.name];
    return { key: `${node.id}/${s.name}`, node, name: s.name, app: s.app, stack: s, updates, store, ports: s.ports, state, label, detail,
      kind: s.movedTo ? `moved to ${s.movedTo}` : !s.filesExist ? 'started outside the dashboard' : !s.inRoot ? 'outside ~/docker' : '' };
  });
  const other = cs.filter((c) => !known.has(c.Labels?.[PROJECT] || ''));
  if (other.length) {
    const up = other.filter((c) => c.State === 'running').length;
    const bad = other.map(trouble).find(Boolean);
    rows.push({ key: `${node.id}/${OTHER}`, node, name: OTHER, other: true, updates: [...new Set(other.filter((c) => outdated.has(c.Image)).map(cname))],
      ports: other.flatMap((c) => c.Ports || []),
      state: bad ? 'problem' : up ? 'running' : 'stopped', label: bad ? 'Problem' : `${up} of ${other.length} running`, detail: bad || '',
      kind: `${other.length} container${other.length > 1 ? 's' : ''} started with docker run` });
  }
  return rows;
}

const STATE_OF = { running: 'running', stopped: 'stopped', problems: 'problem' }; // filter → row state
export const STATE_CLS = { running: 'good', stopped: 'idle', problem: 'crit', busy: 'warn' };

export function renderApps(el, { nodes, refreshNodes, menuButton, query }) {
  let show = SHOW.some(([id]) => id === query.get('show')) ? query.get('show') : query.get('updates') === '1' ? 'updates' : 'all';
  let only = query.get('node') || '';
  const data = new Map(); // node id → { stacks, containers, updates } or { error }
  let timer, stopped = false;

  const search = h('input.filter-input', { type: 'search', placeholder: 'Search apps', 'aria-label': 'Search apps',
    value: query.get('q') || '', oninput: () => { keepAddress(); draw(); } });
  const nodeSel = h('select', { 'aria-label': 'Machine', style: { width: 'auto' }, onchange: () => { only = nodeSel.value; keepAddress(); draw(); } });
  const chips = h('div');
  const list = h('div');
  const notices = h('div.stack');

  const shown = () => nodes().filter((n) => !n.absent);
  const many = () => shown().length > 1;

  function keepAddress() {
    const q = new URLSearchParams();
    if (search.value.trim()) q.set('q', search.value.trim());
    if (show !== 'all') q.set('show', show);
    if (only) q.set('node', only);
    history.replaceState(null, '', `#/apps${q.size ? `?${q}` : ''}`);
  }

  async function load() {
    clearTimeout(timer);
    await Promise.all(shown().filter((n) => n.online).map(async (n) => {
      const a = api.node(n.id);
      try {
        const [stacks, containers, updates] = await Promise.all([a.get('/docker/stacks'), a.get('/docker/containers'), a.get('/docker/updates')]);
        data.set(n.id, { stacks, containers, updates });
      } catch (e) { data.set(n.id, { error: e.message }); }
    }));
    if (stopped) return;
    if (!menuOpen() && !modalOpen()) draw();
    const busyNow = [...data.values()].some((d) => (d.stacks?.jobs || []).some(stackJobRunning) || (d.updates?.job && !d.updates.job.finishedAt));
    timer = setTimeout(load, busyNow ? 2000 : 5000);
  }

  function allRows() {
    return shown().flatMap((n) => (n.online && data.get(n.id) && !data.get(n.id).error ? rowsOf(n, data.get(n.id)) : []));
  }

  const matches = (r) => {
    const q = search.value.trim().toLowerCase();
    if (only && r.node.id !== only) return false;
    if (q && ![r.other ? 'other containers' : r.name, r.app, r.node.name, r.kind].some((f) => String(f || '').toLowerCase().includes(q))) return false;
    if (show === 'updates') return hasUpdate(r);
    return show === 'all' || r.state === STATE_OF[show];
  };

  async function startApp(r, btn) {
    if (await busy(btn, () => api.node(r.node.id).post(`/docker/stacks/${encodeURIComponent(r.name)}/start`, { background: true }).then(() => true), '')) toast(`Starting ${r.name}.`);
    load();
  }

  async function updateApp(r, btn) {
    const what = r.updates.join(', ');
    if (!await confirmAction(`Update ${r.name}`, `Download the newer version of ${what} and restart it? Your data is kept.`, 'Update', false)) return;
    if (await busy(btn, () => api.node(r.node.id).post(`/docker/stacks/${encodeURIComponent(r.name)}/update`).then(() => true), '')) toast(`Updating ${r.name}.`);
    load();
  }

  function rowEl(r) {
    const host = portHost(r.node);
    const open = webLink(r.ports, host);
    const href = appURL(r.node.id, r.name);
    const action = r.other || r.state === 'busy' ? null
      : r.updates.length && r.stack?.filesExist ? h('button.btn.small.primary', { onclick: (e) => { e.preventDefault(); updateApp(r, e.currentTarget); } }, 'Update')
      : r.state === 'stopped' && r.stack?.filesExist ? h('button.btn.small', { onclick: (e) => { e.preventDefault(); startApp(r, e.currentTarget); } }, 'Start')
      : null;
    return h('a.app-row', { href, class: `is-${r.state}` },
      r.app ? h('img.app-row-icon', { src: `appicons/${encodeURIComponent(r.app)}.svg`, alt: '', width: 28, height: 28, onerror: (e) => e.target.replaceWith(icon('box', 20)) })
        : h('span.app-row-icon.generic', icon('box', 18)),
      h('div.app-row-name',
        h('strong', r.other ? 'Other containers' : r.name),
        h('div.faint', [many() ? r.node.name : null, r.kind || null].filter(Boolean).join(' · ') || ' ')),
      h('div.app-row-state',
        h('span.status', { class: STATE_CLS[r.state] }, r.state === 'busy' ? [h('span.spinner.small', { 'aria-hidden': 'true' }), ' ', r.label] : r.label),
        r.detail ? h('div.faint', r.detail) : null,
        r.updates.length || storeBadge(r.store) ? h('div.row.app-row-badges',
          r.updates.length ? h('span.badge.update', r.updates.length > 1 ? `${r.updates.length} updates` : 'Update available') : null,
          storeBadge(r.store)) : null),
      h('div.app-row-actions',
        action,
        open && r.state !== 'stopped' ? h('button.btn.small', { title: open, onclick: (e) => { e.preventDefault(); window.open(open, '_blank', 'noopener'); } },
          'Open', icon('external', 13)) : null,
        h('span.app-row-chev', icon('chevron-right', 16))));
  }

  function draw() {
    const rows = allRows();
    const count = (id) => rows.filter((r) => id === 'all' || (id === 'updates' ? hasUpdate(r) : r.state === STATE_OF[id])).length;
    clear(chips, segmented(SHOW.filter(([id]) => id === 'all' || id === show || count(id)).map(([id, label]) =>
      [id, id === 'all' ? label : `${label} (${count(id)})`]), show, (id) => { show = id; keepAddress(); draw(); }, 'Show'));
    const cur = nodeSel.value || only;
    clear(nodeSel, h('option', { value: '' }, 'All machines'), shown().map((n) => h('option', { value: n.id }, n.name)));
    nodeSel.value = cur;
    nodeSel.classList.toggle('hidden', !many());

    // Machines whose apps can't be listed right now.
    clear(notices, shown().filter((n) => !only || n.id === only).map((n) => {
      if (!n.online) return h('div.notice.warn', `${n.name} is offline, so its apps aren't listed.`);
      const d = data.get(n.id);
      return d?.error ? h('div.notice.warn', `${n.name}: ${d.error}`) : null;
    }).filter(Boolean));

    const loading = shown().some((n) => n.online && !data.has(n.id));
    const visible = rows.filter(matches).sort((a, b) => (!!a.other - !!b.other) || a.name.localeCompare(b.name) || a.node.name.localeCompare(b.node.name));
    if (visible.length) clear(list, h('div.app-list.card.flush', visible.map(rowEl)));
    else if (loading) clear(list, h('div.card.empty', 'Loading apps'));
    else if (!rows.length) clear(list, h('div.card.empty', 'No apps yet. ',
      h('a.btn.small.primary', { href: '#/store' }, 'Open the App store'), ' or ',
      h('button.btn.small', { onclick: addOwn }, 'add your own')));
    else clear(list, h('div.card.empty', 'No app matches. ', h('button.btn.small', { onclick: () => {
      search.value = ''; show = 'all'; only = ''; nodeSel.value = ''; keepAddress(); draw();
    } }, 'Show all')));
  }

  // Your own compose file: on which machine, then the editor.
  async function addOwn() {
    const online = shown().filter((n) => n.online);
    if (!online.length) { toast('No machine is online.', true); return; }
    const n = online.find((x) => x.id === only) || online.find((x) => x.local) || online[0];
    const a = api.node(n.id);
    let root = '~/docker';
    try { root = (await a.get('/docker/stacks')).root || root; } catch {}
    await openStackEditor({ api: a, root, onDone: () => load() });
  }

  const advanced = (path, label) => h('a', { href: `#/apps/${path}${only ? `?node=${encodeURIComponent(only)}` : ''}` }, label);
  clear(el,
    h('div.page-head',
      h('div.row', menuButton(), h('div', h('h1', 'Apps'), h('div.sub', 'Everything running on your machines'))),
      h('div.page-actions',
        h('button.btn', { onclick: addOwn, title: 'Write or paste your own compose.yml' }, icon('file-code', 15), 'Add your own'),
        h('a.btn.primary', { href: `#/store${only ? `?node=${encodeURIComponent(only)}` : ''}` }, icon('store', 15), 'App store'))),
    h('div.stack',
      h('div.row.apps-tools', search, chips, h('span.spacer'), nodeSel),
      notices,
      list,
      h('div.row.advanced-links.faint', 'Advanced:', advanced('backups', 'Backups'), advanced('images', 'Images'),
        advanced('volumes', 'Volumes & networks'), advanced('engine', 'Docker settings'))));
  draw();
  load();

  let ids = shown().map((n) => `${n.id}:${n.online}`).join(',');
  const onNodes = () => {
    const now = shown().map((n) => `${n.id}:${n.online}`).join(',');
    if (now !== ids) { ids = now; load(); }
    else if (!menuOpen() && !modalOpen()) draw();
  };
  document.addEventListener('nodes', onNodes);
  return () => { stopped = true; clearTimeout(timer); document.removeEventListener('nodes', onNodes); };
}

