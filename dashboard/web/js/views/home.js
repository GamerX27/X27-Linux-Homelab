import { h, clear, icon, menuOpen, autoPending, nextRun } from '../ui.js';
import { nodeTable, updateDialog, containerUpdateNodes, confirmContainerUpdates, runContainerUpdates } from './fleet.js';

const plural = (n, word, many = word + 's') => `${n} ${n === 1 ? word : many}`;
const names = (list) => list.map((n) => n.name).join(', ');

// What needs the user, most urgent first: [{ cls, title, sub, actions }]. Empty when all is well.
function attention(list, job, refreshNodes) {
  const items = [];
  const online = list.filter((n) => n.online && n.summary);
  const offline = list.filter((n) => !n.online && !(n.absent && n.up));
  if (offline.length) {
    items.push({ cls: 'crit', title: `${plural(offline.length, 'node')} offline`, sub: names(offline),
      actions: [h('a.btn.small', { href: '#/nodes' }, 'Nodes')] });
  }

  const image = online.filter((n) => n.summary.version);
  if (job?.state === 'running') {
    const done = (job.nodes || []).filter((n) => ['done', 'uptodate', 'failed'].includes(n.step)).length;
    items.push({ cls: 'warn', title: 'Updating the OS', sub: `${done} of ${plural(job.nodes.length, 'node')} finished`,
      actions: [h('a.btn.small.primary', { href: '#/update' }, 'View progress')] });
  } else {
    const eol = image.filter((n) => n.summary.channelOutdated && !n.summary.updateStaged && !n.summary.channelSwitch);
    if (eol.length) {
      items.push({ cls: 'crit', title: `${plural(eol.length, 'node')} on an end-of-life OS`, sub: `${names(eol)} get no more updates until they move`,
        actions: [h('a.btn.small', { href: '#/updates' }, 'Updates')] });
    }
    const staged = image.filter((n) => n.summary.updateStaged && !n.summary.updating);
    const manual = image.filter((n) => n.summary.updateAvailable && !n.summary.updating && !autoPending(n.summary));
    if (staged.length || manual.length) {
      const all = [...new Set([...staged, ...manual])];
      items.push({ cls: 'warn', title: `OS update for ${plural(all.length, 'node')}`,
        sub: staged.length ? `${names(staged)}: downloaded, reboot to finish` + (manual.length ? ` · ${names(manual)}: available` : '') : names(manual),
        actions: [h('button.btn.small.primary', { onclick: () => updateDialog(all) }, 'Update…')] });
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
        h('a.btn.small', { href: '#/docker?updates=1' }, 'Review'),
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
        : `${plural(list.length, 'node')} online, apps and OS current`)));
}

export function renderHome(el, { nodes, rollout, refreshNodes, menuButton }) {
  const sub = h('div.sub');
  const needs = h('div');
  const table = h('div');
  const draw = () => {
    const list = nodes();
    const apps = list.reduce((a, n) => a + (n.online && n.summary ? n.summary.running || 0 : 0), 0);
    sub.textContent = list.length ? `${plural(list.length, 'node')} · ${plural(apps, 'container')} running` : 'Loading…';
    const items = list.length ? attention(list, rollout(), refreshNodes) : [];
    clear(needs, h('div.card.flush.attention',
      items.length ? [h('div.attention-head', 'Needs your attention', h('span.badge.warn', String(items.length))),
        items.map((i) => h('div.attention-item',
          h('span.status', { class: i.cls }),
          h('div.what',
            h('strong', i.title),
            i.sub ? h('div.faint', i.sub) : null),
          h('div.row.actions', i.actions))),
      ] : list.length ? allGood(list) : h('div.attention-item', h('span.faint', 'Loading…'))));
    clear(table, h('div.card.flush',
      h('div.attention-head', 'Nodes', h('span.spacer'), h('a.link-btn.small', { href: '#/nodes' }, 'Manage nodes', icon('chevron-right', 14))),
      nodeTable(list, { refreshNodes })));
  };
  clear(el,
    h('div.page-head', h('div.row', menuButton(), h('div', h('h1', 'Home'), sub))),
    h('div.stack', needs, table));
  draw();
  const onNodes = () => { if (!menuOpen()) draw(); };
  document.addEventListener('nodes', onNodes);
  return () => document.removeEventListener('nodes', onNodes);
}
