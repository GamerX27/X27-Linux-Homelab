import { h, clear, icon, menuOpen, autoPending, nextRun } from '../ui.js';
import * as api from '../api.js';
import { updateDialog, containerUpdateNodes, confirmContainerUpdates, runContainerUpdates } from './fleet.js';
import { rowsOf, STATE_CLS, appURL } from './apps.js';
import { portHost, webLink } from './docker.js';
import { storeBadge } from './storesync.js';

const plural = (n, word, many = word + 's') => `${n} ${n === 1 ? word : many}`;
const names = (list) => list.map((n) => n.name).join(', ');

// What needs the user, most urgent first: [{ cls, title, sub, actions }]. Empty when all is well.
function attention(list, job, refreshNodes, rows, many) {
  const items = [];
  const online = list.filter((n) => n.online && n.summary);
  const offline = list.filter((n) => !n.online && !(n.absent && n.up));
  if (offline.length) {
    items.push({ cls: 'crit', title: `${plural(offline.length, 'machine')} offline`, sub: names(offline),
      actions: [h('a.btn.small', { href: '#/machines' }, 'Machines')] });
  }

  // Apps in a bad state, whatever the OS and image updates say about them.
  const bad = rows.filter((r) => r.state === 'problem');
  if (bad.length) {
    items.push({ cls: 'crit', title: `${plural(bad.length, 'app with a problem', 'apps with problems')}`,
      sub: bad.map((r) => [r.other ? 'Other containers' : r.name, many ? `on ${r.node.name}` : '', r.detail].filter(Boolean).join(' ')).join(' · '),
      actions: [h('a.btn.small', { href: '#/apps?show=problems' }, 'Review')] });
  }

  const image = online.filter((n) => n.summary.version);
  if (job?.state === 'running') {
    const done = (job.nodes || []).filter((n) => ['done', 'uptodate', 'failed'].includes(n.step)).length;
    items.push({ cls: 'warn', title: 'Updating the OS', sub: `${done} of ${plural(job.nodes.length, 'machine')} finished`,
      actions: [h('a.btn.small.primary', { href: '#/update' }, 'View progress')] });
  } else {
    const eol = image.filter((n) => n.summary.channelOutdated && !n.summary.updateStaged && !n.summary.channelSwitch);
    if (eol.length) {
      items.push({ cls: 'crit', title: `${plural(eol.length, 'machine')} on an end-of-life OS`, sub: `${names(eol)} get no more updates until they move`,
        actions: [h('a.btn.small', { href: '#/updates' }, 'Updates')] });
    }
    const staged = image.filter((n) => n.summary.updateStaged && !n.summary.updating);
    const manual = image.filter((n) => n.summary.updateAvailable && !n.summary.updating && !autoPending(n.summary));
    if (staged.length || manual.length) {
      const all = [...new Set([...staged, ...manual])];
      items.push({ cls: 'warn', title: `OS update for ${plural(all.length, 'machine')}`,
        sub: staged.length ? `${names(staged)}: downloaded, reboot to finish` + (manual.length ? ` · ${names(manual)}: available` : '') : names(manual),
        actions: [h('button.btn.small.primary', { onclick: () => updateDialog(all) }, 'Update')] });
    }
  }

  const ctBusy = online.filter((n) => n.summary.containersUpdating);
  const ct = containerUpdateNodes(list).filter((n) => !n.summary.containersUpdating);
  if (ctBusy.length) {
    items.push({ cls: 'warn', title: 'Updating apps', sub: names(ctBusy), actions: [h('a.btn.small', { href: '#/updates' }, 'Progress')] });
  }
  if (ct.length) {
    const total = ct.reduce((a, n) => a + n.summary.containerUpdates, 0);
    const what = ct.flatMap((n) => {
      const apps = [...new Set((n.summary.containerUpdateImages || []).flatMap((i) => i.projects?.length ? i.projects : i.containers || []))];
      return apps.length ? apps.map((a) => `${a} on ${n.name}`) : [`${n.name}`];
    });
    items.push({ cls: 'warn', title: `${plural(total, 'app update')}`, sub: what.join(' · '),
      actions: [
        h('a.btn.small', { href: '#/apps?updates=1' }, 'Review'),
        h('button.btn.small.primary', { onclick: async () => {
          if (!await confirmContainerUpdates(ct)) return;
          runContainerUpdates(ct, refreshNodes);
          location.hash = '#/updates';
        } }, total > 1 ? 'Update all' : 'Update'),
      ] });
  }
  return items;
}

// What's fine, shown when nothing needs the user.
function allGood(list) {
  const image = list.filter((n) => n.online && n.summary?.version);
  const auto = image.filter((n) => autoPending(n.summary));
  const next = Math.min(...auto.map((n) => n.summary.autoUpdateNext || Infinity));
  return h('div.attention-item',
    h('span.status.good'),
    h('div.what',
      h('strong', 'Everything is up to date'),
      h('div.faint', auto.length ? `A new OS image installs on schedule ${nextRun(Number.isFinite(next) ? next : 0)}`
        : `${plural(list.length, 'machine')} online, apps and OS current`)));
}

export function renderHome(el, { nodes, rollout, refreshNodes, menuButton }) {
  const sub = h('div.sub');
  const needs = h('div');
  const appsHead = h('div');
  const tiles = h('div');
  const data = new Map(); // node id → { stacks, containers, updates } or { error }, as on the Apps page
  let timer, stopped = false;

  const shown = () => nodes().filter((n) => !n.absent);
  const many = () => shown().length > 1;
  const allRows = () => shown().flatMap((n) => (n.online && data.get(n.id) && !data.get(n.id).error ? rowsOf(n, data.get(n.id)) : []));

  async function loadApps() {
    clearTimeout(timer);
    await Promise.all(shown().filter((n) => n.online).map(async (n) => {
      const a = api.node(n.id);
      try {
        const [stacks, containers, updates] = await Promise.all([a.get('/docker/stacks'), a.get('/docker/containers'), a.get('/docker/updates')]);
        data.set(n.id, { stacks, containers, updates });
      } catch (e) { data.set(n.id, { error: e.message }); }
    }));
    if (stopped) return;
    if (!menuOpen()) draw();
    timer = setTimeout(loadApps, 10000);
  }

  function tileEl(r) {
    const open = webLink(r.ports, portHost(r.node));
    return h('div.home-tile', { class: `is-${r.state}` },
      h('a.home-tile-main', { href: appURL(r.node.id, r.name), 'aria-label': `Open the app page of ${r.name}` },
        r.app ? h('img.app-row-icon', { src: `appicons/${encodeURIComponent(r.app)}.svg`, alt: '', width: 32, height: 32, onerror: (e) => e.target.replaceWith(icon('box', 20)) })
          : h('span.app-row-icon.generic', icon('box', 20)),
        h('div.home-tile-title',
          h('strong', r.name),
          h('div.faint', many() ? r.node.name : '\u00a0'))),
      h('div.home-tile-foot',
        h('span.status', { class: STATE_CLS[r.state] }, r.label),
        r.updates.length ? h('span.badge.update', r.updates.length > 1 ? `${r.updates.length} updates` : 'Update') : null,
        storeBadge(r.store),
        h('span.spacer'),
        open && r.state === 'running' ? h('a.btn.small', { href: open, target: '_blank', rel: 'noopener', title: open }, 'Open', icon('external', 13)) : null));
  }

  function draw() {
    const list = shown();
    const rows = allRows();
    const apps = rows.filter((r) => !r.other);
    sub.textContent = list.length ? `${plural(list.length, 'machine')} · ${plural(apps.length, 'app')}` : 'Loading';
    const items = list.length ? attention(list, rollout(), refreshNodes, rows, many()) : [];
    clear(needs, h('div.card.flush.attention',
      items.length ? [h('div.attention-head', 'Needs your attention', h('span.badge.warn', String(items.length))),
        items.map((i) => h('div.attention-item',
          h('span.status', { class: i.cls }),
          h('div.what',
            h('strong', i.title),
            i.sub ? h('div.faint', i.sub) : null),
          h('div.row.actions', i.actions))),
      ] : list.length ? allGood(list) : h('div.attention-item', h('span.faint', 'Loading'))));

    clear(appsHead, h('div.row.home-apps-head', h('h2', 'Your apps'), h('span.spacer'),
      h('a.link-btn.small', { href: '#/apps' }, 'All apps', icon('chevron-right', 14))));

    const loading = shown().some((n) => n.online && !data.has(n.id));
    if (apps.length) {
      clear(tiles, h('div.home-tiles', apps.slice().sort((a, b) => a.name.localeCompare(b.name)).map(tileEl)));
    } else if (loading) {
      clear(tiles, h('div.card.empty', 'Loading apps'));
    } else {
      clear(tiles, h('div.card.empty', 'No apps yet. ',
        h('a.btn.small.primary', { href: '#/store' }, 'Open the App store')));
    }
  }

  clear(el,
    h('div.page-head', h('div.row', menuButton(), h('div', h('h1', 'Home'), sub))),
    h('div.stack', needs, appsHead, tiles));
  draw();
  loadApps();
  // The apps load once the machines are known; a machine coming or going loads them again.
  let ids = shown().map((n) => `${n.id}:${n.online}`).join(',');
  const onNodes = () => {
    const now = shown().map((n) => `${n.id}:${n.online}`).join(',');
    if (now !== ids) { ids = now; loadApps(); }
    else if (!menuOpen()) draw();
  };
  document.addEventListener('nodes', onNodes);
  return () => { stopped = true; clearTimeout(timer); document.removeEventListener('nodes', onNodes); };
}
