import { h, clear, icon, meter, modal, confirmAction, toast, pct, menu, menuOpen, autoPending, nextRun, release, switchProgress, helpFold, table } from '../ui.js';
import * as api from '../api.js';
import { startUpdate } from './rollout.js';
import { jobRunning, jobLine, jobSummary } from './docker.js';

// Pairing passwords: 20 characters from this alphabet, shown in groups of four.
const PAIR_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

function checkPairPassword(raw) {
  const s = raw.toUpperCase().replace(/[\s-]/g, '');
  const bad = [...new Set([...s].filter((c) => !PAIR_ALPHABET.includes(c)))];
  if (bad.length) {
    const hint = bad.map((c) => ({ O: 'O isn\'t used, it may be D or Q', 0: '0 isn\'t used, it may be D or Q', I: 'I isn\'t used, it may be J or 7',
      L: 'L isn\'t used, it may be 7', 1: '1 isn\'t used, it may be 7 or J' }[c] || `"${c}" can't be in a pairing password`));
    return `Check the password: ${hint.join('; ')}. Only 2-9 and A-Z without I, L and O are used.`;
  }
  if (s.length !== 20) return `The password has ${s.length} characters; it should have 20 (five groups of four).`;
  return '';
}

export function addNodeDialog(onDone) {
  const addr = h('input', { type: 'text', placeholder: '192.168.1.20 or machine.lan:9090', autocomplete: 'off', spellcheck: false });
  const pw = h('input', { type: 'text', placeholder: 'XXXX-XXXX-XXXX-XXXX-XXXX', autocomplete: 'off', spellcheck: false,
    class: 'mono', style: { textTransform: 'uppercase' } });
  const name = h('input', { type: 'text', placeholder: 'Defaults to its hostname', autocomplete: 'off' });
  const err = h('div.error-text');
  pw.addEventListener('blur', () => { err.textContent = pw.value.trim() ? checkPairPassword(pw.value) : ''; });
  const body = h('div.stack',
    h('div.notice', 'On the other server, run ', h('code', 'dashboard enable node'),
      ' (or ', h('code', 'dashboard pair'), ' if it already is one). It prints a one-time pairing password.'),
    h('label.field', 'Address', addr),
    h('label.field', 'Pairing password', pw),
    h('label.field', 'Name (optional)', name),
    err);
  return modal('Add machine', body, [
    { label: 'Cancel', value: null },
    { label: 'Pair', class: 'primary', onclick: async () => {
      err.textContent = checkPairPassword(pw.value);
      if (err.textContent) return false;
      try {
        const n = await api.post('/api/nodes', { address: addr.value, password: pw.value, name: name.value });
        await modal('Machine paired', h('div.stack',
          h('p', `${n.name} (${n.address}) is paired.`),
          h('p.muted', 'Check that this certificate fingerprint matches what ', h('code', 'dashboard status'), ' shows on the machine:'),
          h('code.wrap', n.fingerprint)), [{ label: 'Done', value: true, class: 'primary' }]);
        onDone?.();
        return n;
      } catch (e) { err.textContent = e.message; return false; }
    } },
  ]);
}

// ---- Nodes ---------------------------------------------------------------------------------

// Rename, port and remove for a paired node (not the main node): its ⋯ menu on the Nodes page
// and on its own page.
export function nodeActions(n, refreshNodes) {
  if (n.local || n.absent) return [];
  return [
    { label: 'Rename', onclick: async () => {
      const input = h('input', { type: 'text', value: n.name });
      const v = await modal('Rename machine', h('label.field', 'Name', input), [
        { label: 'Cancel', value: null },
        { label: 'Save', class: 'primary', onclick: async () => {
          try { await api.post(`/api/nodes/${n.id}/rename`, { name: input.value }); } catch (ex) { toast(ex.message, true); return false; }
          return true;
        } }]);
      if (v) refreshNodes();
    } },
    { label: 'Change port', onclick: () => nodePortDialog(n, refreshNodes) },
    { sep: true },
    { label: 'Remove', danger: true, onclick: async () => {
      if (!await confirmAction('Remove machine', `Remove ${n.name}? It forgets this main machine's token; pair again with a new password from `
        + '`dashboard pair` on the machine.', 'Remove')) return;
      try { await api.del(`/api/nodes/${n.id}`); toast(`${n.name} removed.`); location.hash = '#/machines'; refreshNodes(); } catch (ex) { toast(ex.message, true); }
    } },
  ];
}

// A node's OS state in one place, so the Nodes and Updates pages, the sidebar and the node's
// own header never disagree: [class, text, short]. `text` is for a status chip, `short` for a
// table cell. The order matters — a channel switch is a download in progress, not an OS that
// has reached its end of life.
export function osState(n) {
  const s = n.summary;
  if (n.absent && n.up) return ['warn', 'Up, not managed here', 'Up, not managed here'];
  if (!n.online) return ['crit', 'Offline', 'Offline'];
  // It answered late and this is its last summary that did arrive on time.
  if (n.stale) return ['warn', 'Online · slow to answer', 'Slow to answer'];
  if (!s) return ['idle', 'Online', '—']; // it answered, but hasn't said what it runs yet
  if (s.updating) return ['warn', 'Updating OS', 'Updating'];
  if (s.channelSwitch) return ['warn', `Downloading ${switchProgress(s.channelSwitch).name}`, `Downloading ${switchProgress(s.channelSwitch).name}`];
  if (s.updateStaged) return ['warn', 'Reboot to finish the update', 'Reboot to finish'];
  if (s.channelOutdated) return ['crit', 'OS end of life', 'End of life'];
  if (autoPending(s)) return ['good', `Online · updates ${nextRun(s.autoUpdateNext)}`, `Installs ${nextRun(s.autoUpdateNext)}`];
  if (s.updateAvailable) return ['warn', 'OS update available', `${release(s.updateVersion) || 'Newer image'} available`];
  // Without rpm-ostree there's no image to update; the node just runs its packages.
  if (!s.version) return ['idle', 'Online', 'Package-based install'];
  return ['good', 'Online', 'Up to date'];
}

// The node's state in a few words, for a status chip. See osState.
export function nodeState(n) {
  const [cls, text] = osState(n);
  return [cls, text];
}

const usage = (p) => h('div.usage', meter(p, ''), h('span', pct(p)));

// The nodes as a table. Home shows it as is; the Nodes page (manage) adds each node's ⋯ menu.
export function nodeTable(list, { refreshNodes, manage = false }) {
  const rows = list.map((n) => {
    const s = n.summary;
    const [cls, text] = nodeState(n);
    const open = n.absent ? null : `#/n/${encodeURIComponent(n.id)}/overview`;
    const up = n.online && s;
    const memPct = up && s.memTotal ? s.memUsed / s.memTotal * 100 : 0;
    const items = manage ? nodeActions(n, refreshNodes) : [];
    return h('tr.node-row', { class: open ? 'click' : '', tabindex: open ? 0 : null,
      onclick: (e) => { if (open && !e.target.closest('button, a, .menu')) location.hash = open; },
      onkeydown: (e) => { if (open && e.key === 'Enter' && e.target === e.currentTarget) location.hash = open; } },
    h('td',
      h('div.row.tight', h('strong', n.name),
        n.standIn ? h('span.badge.warn', { title: 'Holds the virtual IP and shows the main machine\'s dashboard while it\'s away' }, 'standing in')
        : n.local || n.absent ? h('span.badge', 'main') : null,
        s?.channel && s.channel !== 'stable' ? h('span.badge.warn', { title: 'Release channel' }, s.channel) : null),
      h('div.faint.small', n.local ? 'this machine' : n.address || 'main machine')),
    h('td', h('span.status', { class: cls, title: up ? null : n.error || null }, text)),
    h('td.usage-cell', up ? usage(s.cpuPercent) : h('span.faint', '—')),
    h('td.usage-cell', up ? usage(memPct) : h('span.faint', '—')),
    h('td', up ? h('div.row.tight',
      h('span', { class: s.containers && s.running < s.containers ? 'warn-text' : '' }, `${s.running}/${s.containers} running`),
      s.containersUpdating ? h('a.badge.updating', { href: `#/apps?node=${encodeURIComponent(n.id)}` }, 'updating')
      : s.containerUpdates ? h('a.badge.update', { href: `#/apps?node=${encodeURIComponent(n.id)}` },
        `${s.containerUpdates} update${s.containerUpdates > 1 ? 's' : ''}`) : null) : h('span.faint', '—')),
    h('td.actions', items.length ? menu(items, `Actions for ${n.name}`) : open ? icon('chevron-right', 16) : null));
  });
  return table(['Name', 'Status', 'CPU', 'Memory', 'Apps', ''], rows, 'Loading', 'node-table');
}

// A paired node's dashboard port: the node restarts on it and the main node follows.
async function nodePortDialog(n, refreshNodes) {
  const cur = Number(n.address.match(/:(\d+)$/)?.[1] || 9090);
  const port = h('input', { type: 'number', min: 1, max: 65535, value: cur });
  const err = h('div.error-text');
  const v = await modal(`Port of ${n.name}`, h('div.stack',
    h('p.muted', 'The machine\'s dashboard restarts on the new port, and this main machine reaches it there from now on. '
      + 'Like ', h('code', 'dashboard port'), ' on the machine.'),
    h('label.field', 'Port', port), err), [
    { label: 'Cancel', value: null },
    { label: 'Change port', class: 'primary', onclick: async () => {
      try { await api.post(`/api/nodes/${n.id}/port`, { port: Number(port.value) }); }
      catch (e) { err.textContent = e.message; return false; }
      return true;
    } }]);
  if (v) { toast(`${n.name} restarts on port ${port.value}.`); setTimeout(refreshNodes, 4000); }
}

// Switches several nodes to another channel. Each one downloads its image now and applies
// it at its next reboot; nothing reboots here.
async function channelDialog(nodes, refreshNodes) {
  // The list comes from the `channel` command on a node, so it's never out of date here.
  let opts;
  try { opts = (await api.get(`/api/n/${nodes[0].id}/os/channel`)).channels; } catch (e) { toast(e.message, true); return; }
  if (!opts?.length) { toast('The channel command isn\'t available on these machines.', true); return; }
  const sel = h('select', opts.map((c) => h('option', { value: c.name }, `${c.name} · ${c.about}`)));
  const boxes = nodes.map((n) => h('label.check-row', h('input', { type: 'checkbox', value: n.id }),
    h('span', h('strong', n.name), h('span.muted', ` · now ${n.summary.channel || 'unknown'}`))));
  const err = h('div.error-text');
  const out = h('ul.progress-list');
  return modal('Switch channel', h('div.stack',
    h('p.muted', 'The chosen machines download the other channel\'s image now and run it after their next reboot. '
      + 'Data, containers and settings stay. Reboot them from their Updates tab, or roll back there before the next update to undo it.'),
    h('label.field', 'Channel', sel),
    h('div.stack.tight', boxes), out, err),
  [{ label: 'Close', value: false }, { label: 'Switch', class: 'primary', onclick: async () => {
    const ids = boxes.map((b) => b.querySelector('input')).filter((i) => i.checked).map((i) => i.value);
    if (!ids.length) { err.textContent = 'Choose at least one machine.'; return false; }
    err.textContent = '';
    clear(out);
    await Promise.all(ids.map(async (id) => {
      const n = nodes.find((x) => x.id === id);
      const li = h('li', h('span.status.idle', n.name), h('span.muted', 'Starting'));
      out.append(li);
      try {
        await api.post(`/api/n/${id}/os/channel`, { channel: sel.value });
        clear(li, h('span.status.good', n.name), h('span.muted', `Downloading ${sel.value}; reboot to apply`));
      } catch (e) { clear(li, h('span.status.crit', n.name), h('span.muted', e.message)); }
    }));
    refreshNodes();
    return false; // stay open to show the results
  } }]);
}

// ---- Global updates ----------------------------------------------------------------------

// Check progress survives redraws (the node list refreshes every 15 s) and leaving the page.
// OS updates themselves run on the main node and are followed on the update page.
const progress = { os: new Map(), ct: new Map(), busy: { os: false, ct: false } };
// The Updates page redraws through this while it's open; Home starts updates that show there.
let redrawUpdates = () => {};
const setProgress = (kind, id, cls, msg, log) => { progress[kind].set(id, { cls, msg, log }); redrawUpdates(); };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollUntil(fn, everyMs, maxMs) {
  const end = Date.now() + maxMs;
  while (Date.now() < end) {
    try { if (await fn()) return true; } catch { /* node busy or rebooting */ }
    await sleep(everyMs);
  }
  return false;
}

function progressList(map, nodesById) {
  if (!map.size) return null;
  // Only nodes in the list now: after the virtual IP moved, this page may be another node's.
  const rows = [...map].filter(([id]) => nodesById.has(id));
  if (!rows.length) return null;
  return h('ul.progress-list', rows.map(([id, p]) => h('li',
    h('span', { class: `status ${p.cls}` }, nodesById.get(id)?.name || id),
    h('span.muted', p.msg),
    p.log ? h('button.link-btn', { onclick: () => modal(`Log: ${nodesById.get(id)?.name || id}`, h('pre.output', p.log),
      [{ label: 'Close', value: true, class: 'primary' }]) }, 'Log') : null)));
}

// ---- Container updates on several nodes ----------------------------------------------------

export function containerUpdateNodes(nodes) {
  return nodes.filter((n) => n.online && n.summary?.containerUpdates > 0);
}

export function confirmContainerUpdates(ctNodes) {
  const total = ctNodes.reduce((a, n) => a + n.summary.containerUpdates, 0);
  return confirmAction('Update containers',
    `Pull the newer images and recreate what uses them on ${ctNodes.map((n) => `${n.name} (${n.summary.containerUpdates})`).join(', ')}? Containers with unchanged images aren't touched; data is kept.`,
    `Update ${total} image${total > 1 ? 's' : ''}`, false);
}

// Updates every node's containers at once; progress shows on the Updates page.
export async function runContainerUpdates(ctNodes, refreshNodes) {
  const set = setProgress;
  progress.busy.ct = true; progress.ct.clear();
  await Promise.all(ctNodes.map(async (n) => {
    set('ct', n.id, 'idle', 'Updating');
    try {
      const base = `/api/n/${n.id}/docker/updates`;
      const r = await api.post(`${base}/apply-all`);
      if (!r.job) { // an older node answers when it's done
        set('ct', n.id, r.failed ? 'crit' : 'good', r.failed ? `${r.updated} updated, ${r.failed} failed` : r.updated ? `${r.updated} updated` : 'Already up to date', r.output);
        return;
      }
      let j = r.job;
      const finished = await pollUntil(async () => {
        const st = await api.get(base);
        if (st.job?.id !== r.job.id) return false;
        j = st.job;
        if (jobRunning(j)) set('ct', n.id, 'idle', jobLine(j));
        return !jobRunning(j);
      }, 2000, 60 * 60000);
      const log = (await api.get(`${base}/log`).catch(() => ({}))).text;
      if (!finished) set('ct', n.id, 'warn', 'Still updating, see Docker', log);
      else set('ct', n.id, j.phase === 'failed' ? 'crit' : 'good', jobSummary(j), log);
    } catch (e) { set('ct', n.id, 'crit', e.message); }
  }));
  progress.busy.ct = false;
  refreshNodes();
}

// Asks which nodes to update, then starts the update and opens its page.
export async function updateDialog(candidates) {
  const boxes = candidates.map((n) => {
    const box = h('input', { type: 'checkbox', checked: true, value: n.id });
    const to = n.summary.updateStaged && !n.summary.updateAvailable ? 'downloaded update' : release(n.summary.updateVersion) || 'newer image';
    return h('label.check-row', box, h('span', h('strong', n.name), n.local ? ' (main machine, goes last)' : '',
      autoPending(n.summary) ? ` (installs on its own ${nextRun(n.summary.autoUpdateNext)})` : '',
      h('span.muted', ` · ${release(n.summary.version) || '?'} → ${to}`)));
  });
  const err = h('div.error-text');
  return modal('Update OS', h('div.stack',
    h('p.muted', 'The machines download the new image at the same time. Then they reboot one at a time, and each '
      + 'one has to come back on the new image before the next one goes. If a machine fails, the update stops there. Containers restart with their machine.'),
    h('div.stack.tight', boxes),
    err),
  [{ label: 'Cancel', value: false }, { label: 'Update', class: 'primary', onclick: async () => {
    const ids = boxes.map((b) => b.querySelector('input')).filter((i) => i.checked).map((i) => i.value);
    if (!ids.length) { err.textContent = 'Choose at least one machine.'; return false; }
    try { await startUpdate(ids); } catch (e) { err.textContent = e.message; return false; }
    return true;
  } }]);
}

export function updatesPanel(nodes, job, refreshNodes, redraw) {
  const online = nodes.filter((n) => n.online && n.summary);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  redrawUpdates = redraw;
  const set = setProgress;

  // OS
  const osImage = online.filter((n) => n.summary.version);
  const osUpdating = online.filter((n) => n.summary.updating);
  const osCandidates = osImage.filter((n) => (n.summary.updateAvailable || n.summary.updateStaged) && !n.summary.updating);
  // Nodes whose autoupdate schedule installs the update anyway aren't something to act on.
  const osAuto = osCandidates.filter((n) => autoPending(n.summary));
  const osManual = osCandidates.length - osAuto.length;
  const firstAuto = Math.min(...osAuto.map((n) => n.summary.autoUpdateNext || Infinity));
  const running = job?.state === 'running';
  // On an end-of-life tag of their channel (stable on Fedora 44 after it moved to 45): no more
  // updates until they move. Once the move is staged they're ordinary update candidates, and
  // Update… reboots them one at a time.
  const osSwitching = osImage.filter((n) => n.summary.channelSwitch);
  const osEol = osImage.filter((n) => n.summary.channelOutdated && !n.summary.updateStaged && !n.summary.updating && !n.summary.channelSwitch);

  const osCheck = h('button.btn.small', { disabled: progress.busy.os, onclick: async () => {
    progress.busy.os = true; progress.os.clear();
    await Promise.all(osImage.map(async (n) => {
      set('os', n.id, 'idle', 'Checking');
      try {
        await api.post(`/api/n/${n.id}/os/check`);
        let st;
        await pollUntil(async () => { st = await api.get(`/api/n/${n.id}/os`); return !st.check?.checking; }, 2000, 5 * 60000);
        const c = st?.check || {};
        if (c.error) set('os', n.id, 'crit', 'Check failed', c.error);
        else if (c.available) set('os', n.id, 'warn', `${release(c.version) || 'Newer image'} available`);
        else if (n.summary.channelOutdated) set('os', n.id, 'crit', 'End of life: no more updates until it moves');
        else set('os', n.id, 'good', 'Up to date');
      } catch (e) { set('os', n.id, 'crit', e.message); }
    }));
    progress.busy.os = false;
    refreshNodes();
  } }, icon('refresh', 14), 'Check all machines');

  const osUpdate = running || job ? h('a.btn.small', { href: '#/update', class: running ? 'primary' : '' }, running ? 'View progress' : 'Last update')
    : null;
  const osStart = !running && osCandidates.length ? h('button.btn.small', { class: osManual ? 'primary' : '', onclick: () => updateDialog(osCandidates) },
    osManual ? `Update (${osCandidates.length})` : 'Update now') : null;

  const osMove = !running && osEol.length ? h('button.btn.small.primary', { disabled: progress.busy.os, onclick: async () => {
    if (!await confirmAction(`Move ${osEol.length} machine${osEol.length > 1 ? 's' : ''} to the current release`,
      `${osEol.map((n) => n.name).join(', ')} run${osEol.length > 1 ? '' : 's'} an end-of-life OS version. ${osEol.length > 1 ? 'Each downloads its' : 'It downloads its'} channel's current image now; `
      + `nothing reboots yet. Then Update reboots ${osEol.length > 1 ? 'them one at a time (the main machine last)' : 'it'}. Data, containers and settings stay.`,
      'Download now', false)) return;
    progress.busy.os = true; progress.os.clear();
    await Promise.all(osEol.map(async (n) => {
      set('os', n.id, 'idle', 'Downloading the current release');
      try {
        await api.post(`/api/n/${n.id}/os/channel`, { channel: n.summary.channel });
        await pollUntil(async () => !(await api.get(`/api/n/${n.id}/os/channel`)).switching, 3000, 30 * 60000);
        const c = await api.get(`/api/n/${n.id}/os/channel`);
        if (c.staged && c.staged !== c.booted) set('os', n.id, 'good', 'Ready, applies at the next reboot');
        else set('os', n.id, 'crit', 'Download failed, see its Updates tab', (await api.get(`/api/n/${n.id}/os/channel/log`).catch(() => ({}))).text);
      } catch (e) { set('os', n.id, 'crit', e.message); }
    }));
    progress.busy.os = false;
    refreshNodes();
  } }, `Move to current release (${osEol.length})`) : null;

  const done = (job?.nodes || []).filter((n) => ['done', 'uptodate', 'failed'].includes(n.step)).length;
  const osSummary = running ? h('span.status.warn', `Updating: ${done} of ${job.nodes.length} machine${job.nodes.length > 1 ? 's' : ''} finished`)
    : !osImage.length ? h('span.status.idle', 'No image-based machines online')
    : osUpdating.length ? h('span.status.warn', `Updating ${osUpdating.map((n) => n.name).join(', ')}`)
    : osSwitching.length ? h('span.status.warn', `Downloading ${switchProgress(osSwitching[0].summary.channelSwitch).name} on `
      + `${osSwitching.map((n) => `${n.name} (${Math.round(switchProgress(n.summary.channelSwitch).pct)}%)`).join(', ')}`)
    : osEol.length ? h('span.status.crit', `${osEol.length} of ${osImage.length} machine${osImage.length > 1 ? 's' : ''} ${osEol.length > 1 ? 'run' : 'runs'} an end-of-life OS version and get${osEol.length > 1 ? '' : 's'} no more updates`)
    : osManual ? h('span.status.warn', `${osManual} of ${osImage.length} machine${osImage.length > 1 ? 's' : ''} ${osManual > 1 ? 'have' : 'has'} an update`,
      osAuto.length ? h('span.muted', ` · ${osAuto.length} machine${osAuto.length > 1 ? 's' : ''} update${osAuto.length > 1 ? '' : 's'} on schedule`) : null)
    : osAuto.length ? h('span.status.good', `${osAuto.length === osImage.length ? 'All' : `${osAuto.length} of ${osImage.length}`} node${osAuto.length > 1 ? 's' : ''} `
      + `update${osAuto.length > 1 ? '' : 's'} on schedule · next ${nextRun(Number.isFinite(firstAuto) ? firstAuto : 0)}`)
    : h('span.status.good', 'All machines up to date');

  // Containers
  const ctNodes = online.filter((n) => n.summary.containerUpdates > 0);
  const ctTotal = ctNodes.reduce((a, n) => a + n.summary.containerUpdates, 0);

  const ctCheck = h('button.btn.small', { disabled: progress.busy.ct, onclick: async () => {
    progress.busy.ct = true; progress.ct.clear();
    await Promise.all(online.map(async (n) => {
      set('ct', n.id, 'idle', 'Checking registries');
      try {
        await api.post(`/api/n/${n.id}/docker/updates/check`);
        let st;
        await sleep(1000);
        await pollUntil(async () => { st = await api.get(`/api/n/${n.id}/docker/updates`); return !st.checking; }, 2000, 10 * 60000);
        const k = (st?.images || []).filter((i) => i.state === 'update').length;
        set('ct', n.id, k ? 'warn' : 'good', k ? `${k} update${k > 1 ? 's' : ''} available` : 'All images up to date');
      } catch (e) { set('ct', n.id, 'crit', e.message); }
    }));
    progress.busy.ct = false;
    refreshNodes();
  } }, icon('refresh', 14), 'Check all machines');

  const ctUpdate = ctNodes.length ? h('button.btn.small.primary', { disabled: progress.busy.ct, onclick: async () => {
    if (await confirmContainerUpdates(ctNodes)) runContainerUpdates(ctNodes, refreshNodes);
  } }, `Update all (${ctTotal})`) : null;

  // What has the updates: per node, the stacks (or standalone containers) and their images.
  const ctList = ctNodes.length ? h('ul.ct-updates', ctNodes.map((n) => {
    const groups = new Map();
    for (const i of n.summary.containerUpdateImages || []) {
      const label = i.projects?.length ? i.projects.join(', ') : 'Standalone';
      const g = groups.get(label) || { names: [], images: [] };
      g.names.push(...(i.containers || []));
      g.images.push(i.image);
      groups.set(label, g);
    }
    return h('li',
      h('a.ct-updates-node', { href: `#/apps?node=${encodeURIComponent(n.id)}` }, n.name, icon('chevron-right', 14)),
      groups.size ? h('ul', [...groups].sort(([a], [b]) => (a === 'Standalone') - (b === 'Standalone') || a.localeCompare(b))
        .map(([label, g]) => h('li',
          h('div', h('strong', label), g.names.length ? h('span.muted', ` · ${g.names.join(', ')}`) : null),
          g.images.map((img) => h('div.ct-updates-images.mono.faint', { title: img }, img)))))
        // A node on an older dashboard only reports the count.
        : h('div.muted', `${n.summary.containerUpdates} image update${n.summary.containerUpdates > 1 ? 's' : ''}`));
  })) : null;

  const ctSummary = ctTotal ? h('span.status.warn', `${ctTotal} image update${ctTotal > 1 ? 's' : ''} on ${ctNodes.length} of ${online.length} node${online.length > 1 ? 's' : ''}`)
    : h('span.status.good', 'All containers up to date');

  const osChannel = osImage.length ? h('button.btn.small', { disabled: running, onclick: () => channelDialog(osImage.filter((n) => !n.summary.channelSwitch), refreshNodes) },
    osSwitching.length ? `Switching (${osSwitching.length})` : 'Switch channel') : null;
  const channels = [...new Set(osImage.map((n) => n.summary.channel).filter(Boolean))];

  // The main action stays a button; the rest go in the card's ⋯ menu. The buttons above keep
  // their handlers, so a menu item just clicks one (a disabled one doesn't fire).
  const via = (btn, label) => btn ? { label, disabled: btn.disabled, onclick: () => btn.click() } : null;
  const osMenu = menu([
    via(osCheck, 'Check all machines'),
    !running && job ? { label: 'Last update', onclick: () => { location.hash = '#/update'; } } : null,
    via(osChannel, osSwitching.length ? `Switching (${osSwitching.length})` : 'Switch channel'),
  ], 'More OS update actions');
  return h('div.grid.two.update-cards',
    h('div.card.update-card',
      h('div.card-head', h('h2', 'OS updates'), h('span.spacer'), h('div.card-actions', running ? osUpdate : null, osMove, osStart, osMenu)),
      osSummary,
      helpFold(h('p', 'Downloads on all nodes at once, then reboots them one at a time. Each one has to come back on the new image before the next one goes; the main node goes last.',
        channels.length ? ` Channel${channels.length > 1 ? 's' : ''}: ${channels.join(', ')}.` : '')),
      progressList(progress.os, byId)),
    h('div.card.update-card',
      h('div.card-head', h('h2', 'Container updates'), h('span.spacer'), h('div.card-actions', ctCheck, ctUpdate)),
      ctSummary,
      ctList,
      helpFold(h('p', 'Pulls newer images and recreates only what uses them. Data in volumes and bind mounts is kept.')),
      progressList(progress.ct, byId)));
}

// The Machines page: every machine with its ⋯ menu, and Add machine.
export function renderNodes(el, { nodes, refreshNodes, menuButton }) {
  const sub = h('div.sub');
  const body = h('div');
  const draw = () => {
    const list = nodes();
    const offline = list.filter((n) => !n.online).length;
    sub.textContent = `${list.length} machine${list.length === 1 ? '' : 's'}` + (offline ? ` · ${offline} offline` : '');
    clear(body, h('div.card.flush', nodeTable(list, { refreshNodes, manage: true })));
  };
  clear(el,
    h('div.page-head',
      h('div.row', menuButton(), h('div', h('h1', 'Machines'), sub)),
      h('button.btn.primary', { onclick: () => addNodeDialog(refreshNodes) }, icon('plus', 15), 'Add machine')),
    body);
  draw();
  const onNodes = () => { if (!menuOpen()) draw(); };
  document.addEventListener('nodes', onNodes);
  return () => document.removeEventListener('nodes', onNodes);
}
