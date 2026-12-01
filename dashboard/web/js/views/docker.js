import { h, clear, bytes, busy, confirmAction, modal, toast, icon, pct, when, menu, menuOpen, modalOpen, showLiveLog, ago, table,
  card, loadingCard, errorNotice, emptyState } from '../ui.js';
import * as mainApi from '../api.js';
import { openStackEditor, showStackLog, STACK_ACTION, stackJobRunning, stackJobLine, stackJobResult } from './stackeditor.js';
import { backupNow } from './backup.js';
import { logView, guessLevel } from '../lineview.js';
import { moveStackDialog, showMove, runningMoves } from './move.js';
import { makeHADialog, openHAApp } from './cluster.js';
import { featureCards } from './features.js';

const PROJECT = 'com.docker.compose.project';

function stateClass(s) {
  return s === 'running' ? 'good' : s === 'restarting' || s === 'paused' ? 'warn' : s === 'dead' ? 'crit' : 'idle';
}

const cname = (c) => c.Names?.[0]?.replace(/^\//, '') || c.Id.slice(0, 12);

// What's wrong with a container, from its list state: "keeps restarting", "exited with code 1".
// A container that exited with 0 finished its job, so it isn't flagged.
function ctTrouble(c) {
  if (c.State === 'restarting') return 'keeps restarting';
  if (c.State === 'dead') return 'dead';
  const m = c.State === 'exited' && /^Exited \((\d+)\)/.exec(c.Status || '');
  if (m && m[1] !== '0') return `exited with code ${m[1]}`;
  return '';
}

// Up in some way, so it can be stopped: running, crash-looping or paused.
const ctActive = (c) => c.State === 'running' || c.State === 'restarting' || c.State === 'paused';

// Host to open published ports on: the page's own host for the main node, the node's
// address for paired nodes.
function portHost(node) {
  if (!node || node.local || node.id === 'local') return location.hostname;
  if (!node.address) return null; // not known yet: show ports without links
  const m = node.address.match(/^\[([^\]]+)\]/);
  return m ? `[${m[1]}]` : node.address.replace(/:\d+$/, '');
}

// Published ports as links (tcp) or plain text (udp); one entry per host port.
function portLinks(ports, host) {
  const seen = new Set();
  const out = [];
  for (const p of (ports || []).filter((x) => x.PublicPort && x.IP !== '127.0.0.1' && x.IP !== '::1')
    .sort((a, b) => a.PublicPort - b.PublicPort)) {
    const key = `${p.PublicPort}/${p.Type}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const label = p.PublicPort === p.PrivatePort ? `${p.PublicPort}` : `${p.PublicPort}→${p.PrivatePort}`;
    if (p.Type === 'tcp' && host) {
      const scheme = [443, 8443, 9443].includes(p.PrivatePort) ? 'https' : 'http';
      out.push(h('a.port', { href: `${scheme}://${host}:${p.PublicPort}`, target: '_blank', rel: 'noopener noreferrer',
        title: `Open ${scheme}://${host}:${p.PublicPort}`, onclick: (e) => e.stopPropagation() }, label));
    } else {
      out.push(h('span.port.udp', { title: p.Type === 'udp' ? 'UDP' : '' }, p.Type === 'udp' ? `${label}/udp` : label));
    }
  }
  return out.length ? h('div.ports', out) : null;
}

// Names of the containers whose image has an update, sorted.
const outdated = (cs, upd) => cs.filter((c) => upd.get(c.Image) === 'update').map(cname).sort();

// "a, b, c +2" for a badge; the full list goes in its title.
const shortList = (names, max = 3) => names.length > max ? `${names.slice(0, max).join(', ')} +${names.length - max}` : names.join(', ');

function showOutput(title, text) {
  if (text) modal(title, h('pre.output', text), [{ label: 'Close', value: true, class: 'primary' }]);
}

// ---- Container update jobs (GET /docker/updates → job) ---------------------------------

const PHASE = { starting: 'starting', checking: 'checking registries', pulling: 'pulling images', recreating: 'recreating containers' };

export const jobRunning = (j) => !!j && !j.finishedAt;

// "Updating web · pulling images (2 of 3)" while a job runs.
export function jobLine(j) {
  const done = j.updated + j.failed;
  const total = done + (j.current ? 1 : 0) + (j.pending?.length || 0);
  const step = PHASE[j.phase] || 'updating';
  if (!j.current) return `Updating · ${step}…`;
  return `Updating ${j.current} · ${step}…${total > 1 ? ` (${done + 1} of ${total})` : ''}`;
}

// How a finished job ended, in a few words.
export function jobSummary(j) {
  if (j.phase === 'failed') return j.updated + j.failed ? `${j.updated} updated, ${j.failed} failed` : `Update failed: ${j.error}`;
  return j.updated ? `${j.updated} updated` : 'Already up to date';
}

// The running or last update's output, refreshed while it runs.
export function showUpdateLog(api, title = 'Update log') {
  return showLiveLog(title, async () => {
    const [l, st] = await Promise.all([api.get('/docker/updates/log'), api.get('/docker/updates')]);
    return { text: l.text, running: jobRunning(st.job) };
  });
}

// Docker's sub-tabs. They share one renderer, which shows the section it's given; the
// group puts its filter, refresh and New stack next to the sub-tab pills (ctx.tools).
export const renderDockerApps = (el, ctx) => renderDocker(el, ctx, 'Apps');
// One node's apps on the Apps page, which lists every node. view: { filter (a shared filter
// input), onlyUpdates () → bool, hideStandby (leave out HA copies that run elsewhere),
// onCount (shown, total) }. Compact: the update strip shows only when there's something to
// say, and the "new stacks go in" hint is left out.
export const renderNodeApps = (el, ctx) => renderDocker(el, { ...ctx, compact: true }, 'Apps');
export const renderDockerImages = (el, ctx) => renderDocker(el, ctx, 'Images');
export const renderDockerVolumes = (el, ctx) => renderDocker(el, ctx, 'Volumes');

// An HA app as this row shows it. The API puts the cluster watcher's own state on the stack
// (haState/haDetail/haLock), so the row can say what the app is doing instead of leaving it to
// the reader to guess from the container count. An older node sends the marker alone, and the
// marker alone still says whether this is the copy that runs.
function haInfo(s) {
  if (!s?.ha) return null;
  const here = !!s.ha.here;
  const st = s.haState || '';
  const copy = s.haReplicaAt ? `copy ${ago(s.haReplicaAt)}` : '';
  const detail = [s.haDetail, s.haLock ? `lock: ${s.haLock}` : ''].filter(Boolean).join(' · ') || null;
  const runHere = 'High-availability app: it runs here because this node holds the virtual IP.';
  if (st === 'running') return { cls: 'good', label: 'HA · running here', title: runHere, detail, busy: null };
  if (st === 'starting' || st === 'stopping') {
    const what = st === 'starting' ? 'Starting…' : 'Stopping…';
    return { cls: 'warn', label: `HA · ${st}`, title: `${runHere} ${what}`, detail, busy: what };
  }
  if (st === 'waiting') return { cls: 'warn', label: 'HA · waiting', title: 'Waiting before it starts here.', detail, busy: 'Waiting…' };
  if (st === 'failed') return { cls: 'crit', label: 'HA · failed', title: detail || 'The app failed to start here.', detail, busy: 'Failed' };
  if (st === 'missing') return { cls: 'warn', label: 'HA · not on this node', title: 'This node has no copy of the app yet.', detail, busy: null };
  if (here) return { cls: 'idle', label: 'HA · stopped here', title: 'High-availability app: this node holds the virtual IP, but the app is stopped.', detail, busy: null };
  const why = 'High-availability app: this is the standby copy. It starts here if this node takes over the virtual IP.';
  return { cls: '', label: `HA · standby${copy ? ` · ${copy}` : ''}`, title: `${why}${detail ? ` ${detail}` : ''}`,
    detail, busy: null, standby: true };
}

function renderDocker(el, { api, node, getNode, refreshNodes, tools, view, compact }, section) {
  let timer, stopped = false;
  let watching = null, dismissed = null; // job IDs: the one to toast when it ends, the hidden result
  const stackWatch = new Set(); // stack job IDs started here, toasted when they end
  const stackDismissed = new Set(); // stack job IDs whose result was dismissed
  const pendingCt = new Map(); // container ID → what is being done to it ("Stopping")
  const data = {};
  const moveOf = (name) => (data.moves || []).find((m) => m.stack === name && (m.from === node.id || m.to === node.id));
  const moveLine = (m) => {
    const where = m.from === node.id ? `Moving to ${m.toName}` : `Moving in from ${m.fromName}`;
    if (m.phase === 'copying') return `${where} · ${m.total ? Math.min(99, Math.round(m.done / m.total * 100)) : 0}%`;
    return `${where} · ${{ starting: 'starting', verifying: 'checking', finishing: 'finishing' }[m.phase] || m.phase}…`;
  };
  const expanded = new Map(); // group key → open? (only once the user toggled it)
  const body = h('div.stack');
  const filter = view?.filter || h('input.filter-input', { type: 'search', placeholder: 'Filter…', 'aria-label': 'Filter', oninput: () => draw() });
  const onFilter = () => { if (data.containers) draw(); };
  if (view?.filter) view.filter.addEventListener('input', onFilter);
  const newStackBtn = h('button.btn.primary', { onclick: () =>
    openStackEditor({ api, root: data.stacks?.root || '~/docker', onDone: onSaved }) }, icon('plus', 15), 'New stack');
  const refreshBtn = h('button.btn', { onclick: () => load(), title: 'Refresh', 'aria-label': 'Refresh' }, icon('refresh', 15));
  const toolEls = [view?.filter ? null : filter, refreshBtn, section === 'Apps' ? newStackBtn : null];
  // On the Apps page the page has the filter and New app, and each node refreshes on its own.
  if (compact) clear(el, body);
  else if (tools) { clear(tools, toolEls); clear(el, body); }
  else clear(el, h('div.stack', h('div.row', h('span.spacer'), toolEls), body));

  async function load() {
    clearTimeout(timer);
    const sec = section;
    try {
      if (sec === 'Apps') {
        const [stacks, containers, updates, moves] = await Promise.all([
          api.get('/docker/stacks'), api.get('/docker/containers'), api.get('/docker/updates'), runningMoves()]);
        Object.assign(data, { stacks, containers, updates, moves });
        for (const sj of stacks.jobs || []) {
          if (!stackWatch.has(sj.id) || stackJobRunning(sj)) continue;
          stackWatch.delete(sj.id);
          toast(stackJobResult(sj), sj.phase === 'failed' || !!sj.warning); // a warning stays up longer too
          if (sj.action === 'recreate') refreshNodes?.();
        }
        const j = updates.job;
        if (jobRunning(j)) watching = j.id;
        else if (j && j.id === watching) {
          watching = null;
          toast(`Update ${j.phase === 'failed' ? 'failed' : 'finished'}: ${jobSummary(j)}.`, j.phase === 'failed');
          refreshNodes?.();
        }
      } else if (sec === 'Images') {
        const [images, containers] = await Promise.all([api.get('/docker/images'), api.get('/docker/containers')]);
        Object.assign(data, { images, containers });
      } else {
        const [volumes, networks] = await Promise.all([api.get('/docker/volumes'), api.get('/docker/networks')]);
        Object.assign(data, { volumes, networks });
      }
      if (stopped) return;
      draw();
    } catch (e) {
      if (stopped) return;
      clear(body, errorNotice(e));
    }
    schedule();
  }

  // Refresh Apps every 5 s (2 s while an update runs, 3 s while a check runs), but not
  // under an open menu or dialog.
  function schedule() {
    clearTimeout(timer);
    if (stopped) return;
    if (section !== 'Apps') return;
    timer = setTimeout(() => {
      if (menuOpen() || modalOpen()) schedule();
      else load();
    }, jobRunning(data.updates?.job) || stackJobs().some(stackJobRunning) || pendingCt.size || data.moves?.length ? 2000
      : data.updates?.checking ? 3000 : 5000);
  }

  const match = (...fields) => {
    const q = filter.value.trim().toLowerCase();
    return !q || fields.some((f) => String(f ?? '').toLowerCase().includes(q));
  };

  // Looked up on every draw: the node list may not have loaded when the tab opened, and the
  // links must point at the node the containers run on, not the main node.
  let host = portHost(node);
  function draw() {
    host = portHost(getNode?.() || node);
    if (section === 'Apps') drawApps();
    else if (section === 'Images') drawImages();
    else drawVolumes();
  }

  // ---- Apps: stacks with their containers, and image updates --------------------------

  const stackJobs = () => data.stacks?.jobs || [];
  const stackJob = (name) => stackJobs().find((j) => j.stack === name);

  function watchStack(job) {
    stackWatch.add(job.id);
    expanded.delete('s:' + job.stack); // let it open while it runs
    if (data.stacks) data.stacks.jobs = [...stackJobs().filter((j) => j.stack !== job.stack), job];
    if (!menuOpen() && !modalOpen()) draw();
  }

  // After the editor saved: follow what it started.
  function onSaved(job) {
    if (job) watchStack(job);
    load();
  }

  // Runs a stack action in the background; its progress shows on the stack's row.
  // Resolves true when it started (or, on older nodes, finished).
  async function runStack(name, action, extra = {}) {
    const a = STACK_ACTION[action];
    try {
      const r = await api.post(`/docker/stacks/${encodeURIComponent(name)}/${action}`, { ...extra, background: true });
      if (r?.job) watchStack(r.job);
      else { // an older node ran it while answering
        toast(`${name} ${a.done}.`);
        if (action === 'recreate') { showOutput(`${a.label}: ${name}`, r?.output); refreshNodes?.(); }
      }
      load();
      return true;
    } catch (e) {
      toast(`${a.label} ${name}: ${e.message}`, true);
      load();
      return false;
    }
  }

  // Starts an update job; its progress then shows in the strip and on the rows.
  async function startUpdate(btn, path, body) {
    const r = await busy(btn, () => api.post(path, body), '');
    if (r?.job) { watching = r.job.id; toast('Update started. Progress shows above.'); }
    load();
  }

  // pending: [{ label, names }] per stack / standalone group with containers to update.
  function updateStrip(pending) {
    const u = data.updates || {};
    const job = u.job, running = jobRunning(job);
    const avail = (u.images || []).filter((i) => i.state === 'update');
    const summary = pending.map((p) => `${p.label} (${p.names.join(', ')})`).join('; ');
    const check = h('button.btn.small', { disabled: u.checking || running, onclick: () =>
      busy(check, () => api.post('/docker/updates/check'), '').then(() => setTimeout(load, 1000)) },
      icon('refresh', 14), u.checking ? 'Checking…' : 'Check now');
    const all = avail.length && !running ? h('button.btn.small.primary', { onclick: async () => {
      const list = h('ul', { style: { margin: '8px 0', paddingLeft: '20px' } },
        pending.map((p) => h('li', h('strong', p.label), ': ', p.names.join(', '))));
      const msg = h('span', 'Pull the newer images and recreate these containers, one pass per stack? Containers that depend on them may restart too. Data is kept.', list);
      if (!await confirmAction('Update all', msg, 'Update all', false)) return;
      startUpdate(all, '/docker/updates/apply-all');
    } }, `Update all (${avail.length})`) : null;
    const logBtn = job ? h('button.btn.small.ghost', { onclick: () => showUpdateLog(api) }, 'Log') : null;
    const status = running ? h('span.status.warn.job-status', h('span.spinner.small', { 'aria-hidden': 'true' }), jobLine(job))
      : u.checking ? h('span.status.idle', 'Checking registries…')
      : !u.checkedAt ? h('span.status.idle', 'Images not checked yet')
      : avail.length ? h('span.status.warn', { title: summary }, `${avail.length} image update${avail.length > 1 ? 's' : ''} available`)
      : h('span.status.good', 'All images up to date');
    const checked = u.checkedAt ? when(u.checkedAt).replace(/^.*\((.*)\)$/, '$1') : '';
    const strip = h('div.update-strip', { class: running ? 'running' : '', role: 'status' }, status,
      !running && !u.checking && pending.length ? h('span.muted.update-list', { title: summary }, pending.map((p) => `${p.label}: ${shortList(p.names)}`).join(' · ')) : null,
      !running && checked ? h('span.faint', `· checked ${checked}`) : null,
      u.error ? h('span.faint', `· ${u.error}`) : null, h('span.spacer'), running ? logBtn : null, check, all);
    // The last run's result, until dismissed.
    const last = job && !running && job.id !== dismissed ? h('div.notice.update-result', { class: job.phase === 'failed' ? 'failed' : 'done' },
      h('span', { class: `status ${job.phase === 'failed' ? 'crit' : 'good'}` },
        job.phase === 'failed' ? `Last update failed: ${jobSummary(job)}` : `Last update finished: ${jobSummary(job)}`),
      h('span.faint', `· ${when(job.finishedAt).replace(/^.*\((.*)\)$/, '$1')}`),
      h('span.spacer'), logBtn,
      h('button.btn.small.ghost', { 'aria-label': 'Dismiss', title: 'Dismiss', onclick: () => { dismissed = job.id; draw(); } }, icon('x', 14))) : null;
    return [strip, last];
  }

  function drawApps() {
    const stacks = data.stacks?.stacks || [];
    const cs = data.containers || [];
    const upd = new Map((data.updates?.images || []).map((i) => [i.image, i.state]));
    const known = new Set(stacks.map((s) => s.name));
    const groups = stacks.map((s) => ({ key: 's:' + s.name, stack: s, containers: cs.filter((c) => c.Labels?.[PROJECT] === s.name) }));
    const standalone = cs.filter((c) => !known.has(c.Labels?.[PROJECT] || ''));
    if (standalone.length) groups.push({ key: 'standalone', containers: standalone });

    // The all-nodes Apps page leaves the standby copies out: the node that holds the virtual
    // IP lists the app already, and repeating it once per member says nothing new.
    const shown = (g) => !view?.hideStandby || !g.stack?.ha || g.stack.ha.here;
    const pending = groups.filter(shown)
      .map((g) => ({ label: g.stack?.name || 'standalone', names: outdated(g.containers, upd) }))
      .filter((p) => p.names.length);
    const visible = groups.filter((g) => shown(g) && match(g.stack?.name, g.stack?.dir, ...g.containers.map(cname), ...g.containers.map((c) => c.Image))
      && (!view?.onlyUpdates?.() || outdated(g.containers, upd).length));
    view?.onCount?.(visible.length, groups.length);
    const u = data.updates || {};
    const strip = !compact || jobRunning(u.job) || u.checking || u.error || pending.length || (u.job && u.job.id !== dismissed && u.job.phase === 'failed');
    clear(body,
      strip ? updateStrip(pending) : null,
      visible.length ? h('div.apps', visible.map((g) => groupEl(g, upd)))
        : h('div.card.empty', stacks.length || cs.length
          ? (!filter.value.trim() && !view?.onlyUpdates?.() && !groups.some(shown) ? 'Its apps are HA copies that run on the node holding the virtual IP.' : 'Nothing matches the filter.')
          : ['No apps yet. ', h('button.btn.small.primary', { onclick: () => newStackBtn.click() }, 'Create a stack')]),
      compact ? null : h('div.faint.hint', 'New stacks go in ', h('span.mono', data.stacks?.root || '~/docker'), '/<name>/compose.yml'));
  }

  function groupEl(g, upd) {
    const s = g.stack;
    const job = data.updates?.job, jr = jobRunning(job);
    const key = s?.name;
    const updating = jr && key && job.current === key;
    const queued = jr && key && job.pending?.includes(key);
    const names = outdated(g.containers, upd);
    const updates = names.length;
    const running = g.containers.filter((c) => c.State === 'running').length;
    const active = g.containers.filter(ctActive).length;
    const total = s ? s.total : g.containers.length;
    // An HA app's copy on a node without the virtual IP is meant to be stopped.
    const ha = haInfo(s);
    const haStandby = !!ha?.standby;
    const troubled = !haStandby && (total > 0 && running < total || g.containers.some(ctTrouble));
    const sj = key ? stackJob(key) : null;
    const working = stackJobRunning(sj);
    // A failed action, or one that left a container unwell, stays on the row until dismissed.
    const result = sj && !working && (sj.phase === 'failed' || sj.warning) && !stackDismissed.has(sj.id) ? sj : null;
    const open = expanded.has(g.key) ? expanded.get(g.key) : (!s || troubled || updates > 0 || working || !!result);
    const toggle = () => { expanded.set(g.key, !open); draw(); };

    let title, sub, status, actions = [];
    if (s) {
      title = s.name;
      sub = s.file || s.dir || '';
      const cls = ha?.busy ? ha.cls : !total || haStandby ? 'idle' : running === total ? 'good' : running ? 'warn' : 'crit';
      status = h('span.status', { class: cls, title: ha?.detail || null },
        ha?.busy || (haStandby ? 'Standby' : !total ? 'Not started' : `${running}/${total} running`));
      const act = (action, opts = {}) => async () => {
        const label = STACK_ACTION[action].label;
        if (opts.confirm && !await confirmAction(`${label}: ${s.name}`, opts.confirm, label, !!opts.danger)) return;
        runStack(s.name, action);
      };
      const mv = (data.moves || []).find((m) => m.stack === s.name && (m.from === node.id || m.to === node.id));
      const haAway = ha?.standby ? 'An HA app: it runs on the node that holds the virtual IP, and starts there on its own' : false;
      const busyWhy = working ? `${stackJobLine(sj)} Wait for it to finish.` : mv ? 'It\'s being moved. Wait for it to finish.' : false;
      let primary = null;
      if (working) {
        primary = h('button.btn.small', { title: 'Show what is happening', onclick: () => showStackLog(api, s.name) }, 'Log');
      } else if (updating || queued) {
        primary = null; // the badge says it
      } else if (updates && s.filesExist) {
        primary = h('button.btn.small.primary', { title: jr ? 'Another update is running' : `Update ${names.join(', ')}`, disabled: jr, onclick: async (e) => {
          const btn = e.currentTarget;
          if (!await confirmAction(`Update: ${s.name}`, `Pull the newer images for ${names.join(', ')} and recreate ${updates > 1 ? 'them' : 'it'}? Containers that depend on ${updates > 1 ? 'them' : 'it'} (like ones sharing its network) may restart too. Data in volumes and bind mounts is kept.`, 'Update', false)) return;
          startUpdate(btn, `/docker/stacks/${encodeURIComponent(s.name)}/update`);
        } }, `Update ${updates}`);
      } else if (active === 0 && s.filesExist && !haAway) {
        primary = h('button.btn.small', { class: result || !total ? 'primary' : '', onclick: act('start') }, 'Start');
      }
      actions = [primary, menu([
        { label: 'Start', onclick: act('start'), hidden: active > 0 || !s.filesExist, disabled: busyWhy || haAway },
        { label: 'Start all', onclick: act('start'), hidden: active === 0 || active >= total || !s.filesExist, disabled: busyWhy || haAway },
        { label: 'Stop', onclick: act('stop'), hidden: active === 0, disabled: busyWhy },
        { label: 'Restart', onclick: act('restart'), hidden: active === 0, disabled: busyWhy },
        { label: 'Pull & recreate all…', hidden: !s.filesExist, disabled: busyWhy, onclick: act('recreate', {
          confirm: `Pull the newest images for every service in ${s.name} and recreate all its containers? Data in volumes and bind mounts is kept.` }) },
        { sep: true },
        { label: 'Logs (all containers)', hidden: !total, onclick: () => showStackLogs(s.name, g.containers.map(cname)) },
        { label: 'Last action\'s log', hidden: !sj, onclick: () => showStackLog(api, s.name) },
        { label: 'Edit compose file…', hidden: !s.inRoot || haStandby, onclick: () => openStackEditor({ api, root: data.stacks?.root, name: s.name, onDone: onSaved }) },
        { sep: true },
        { label: 'Back up now', hidden: !s.inRoot, disabled: busyWhy, onclick: () => backupNow(api, [s.name], running > 0) },
        { label: 'Move to another node…', hidden: !s.inRoot || !!s.movedTo || !!s.ha, disabled: busyWhy,
          onclick: () => moveStackDialog({ node, stack: s.name, onStarted: () => load() }) },
        { label: 'Make highly available…', hidden: !s.inRoot || !!s.ha || !!s.movedTo, disabled: busyWhy,
          onclick: () => makeHADialog({ stack: s.name, node: node.id, onDone: () => load() }) },
        { label: 'High-availability settings…', hidden: !s.ha, onclick: () => openHAApp(s.name, () => load()) },
        { sep: true },
        { label: 'Remove…', danger: true, hidden: !total && !s.inRoot, disabled: busyWhy, onclick: () => removeStack(s) },
      ], `Actions for ${s.name}`)];
    } else {
      title = 'Standalone containers';
      sub = 'started with docker run';
      status = h('span.status', { class: running === total ? 'good' : running ? 'warn' : 'idle' }, `${running}/${total} running`);
    }

    const head = h('div.app-head', { onclick: (e) => { if (!e.target.closest('button, a')) toggle(); } },
      h('button.chev', { class: open ? 'open' : '', 'aria-expanded': String(open), 'aria-label': `${open ? 'Collapse' : 'Expand'} ${title}`, onclick: toggle }, icon('chevron-right', 16)),
      h('div.app-title',
        h('div.row', { style: { gap: '8px' } }, h('strong', title),
          working ? h('span.badge.updating', { title: sj.lastLine || '' }, h('span.spinner.small', { 'aria-hidden': 'true' }), stackJobLine(sj))
          : updating ? h('span.badge.updating', { title: jobLine(job) }, h('span.spinner.small', { 'aria-hidden': 'true' }), `Updating · ${PHASE[job.phase] || 'working'}…`)
          : queued ? h('span.badge', { title: 'Updates after what is updating now' }, 'Queued')
          : updates ? h('span.badge.update', { title: `Updates for ${names.join(', ')}` }, `${updates > 1 ? 'Updates' : 'Update'}: ${shortList(names)}`) : null,
          s && !s.filesExist ? h('span.badge', 'managed elsewhere') : s && !s.inRoot ? h('span.badge', 'outside ~/docker') : null,
          s?.ha ? h('button.badge.badge-btn.ha-chip', { class: ha?.cls || '', title: ha?.title || 'High-availability app', onclick: (e) => {
            e.stopPropagation(); openHAApp(s.name, () => load());
          } }, ha?.label || 'HA') : null,
          s?.movedTo ? h('span.badge.warn', { title: `This copy was moved to ${s.movedTo} and left stopped. Remove it once the new one works.` }, `moved to ${s.movedTo}`) : null,
          s && moveOf(s.name) ? h('button.badge.updating.badge-btn', { title: 'Show the move', onclick: () => showMove(moveOf(s.name).id).then(() => load()) },
            h('span.spinner.small', { 'aria-hidden': 'true' }), moveLine(moveOf(s.name))) : null),
        working && sj.lastLine ? h('div.sub.mono.job-line', { title: sj.lastLine }, sj.lastLine) : h('div.sub.mono', sub)),
      h('div.app-status', status),
      h('div.app-ports', portLinks(s ? s.ports : [], host)),
      h('div.app-actions', actions));
    return h('div.app-group', { class: `${open ? 'open' : ''}${updating || working ? ' updating' : ''}` }, head,
      open ? h('div.app-body', result ? resultEl(result, g.containers) : null, g.containers.length
        ? g.containers.sort((a, b) => cname(a).localeCompare(cname(b))).map((c) => containerEl(c, upd, updating))
        : h('div.faint', { style: { padding: '10px 14px' } }, working ? `${stackJobLine(sj)} Its containers show up here once they are created.`
          : haStandby ? 'This node keeps a copy; it starts here only if it takes over the virtual IP.'
            : 'No containers. Start the stack to create them.')) : null);
  }

  // How a stack's last action went wrong, with its log and the container's logs.
  function resultEl(j, containers) {
    const failed = j.phase === 'failed';
    const ct = j.container && containers.find((c) => cname(c) === j.container);
    return h('div.notice.update-result.stack-result', { class: failed ? 'failed' : 'warned', role: 'alert' },
      h('span', { class: `status ${failed ? 'crit' : 'warn'}` }, stackJobResult(j)),
      h('span.faint', `· ${when(j.finishedAt).replace(/^.*\((.*)\)$/, '$1')}`),
      h('span.spacer'),
      h('button.btn.small', { onclick: () => showStackLog(api, j.stack) }, 'Show log'),
      ct ? h('button.btn.small', { onclick: () => showLogs(cname(ct), ct.Id) }, `Logs: ${cname(ct)}`) : null,
      h('button.btn.small.ghost', { 'aria-label': 'Dismiss', title: 'Dismiss', onclick: () => { stackDismissed.add(j.id); draw(); } }, icon('x', 14)));
  }

  // stackUpdating: this container's stack is being updated right now.
  function containerEl(c, upd, stackUpdating) {
    const name = cname(c);
    const running = c.State === 'running';
    const active = ctActive(c);
    const hasUpdate = upd.get(c.Image) === 'update';
    const job = data.updates?.job, jr = jobRunning(job);
    const updating = (stackUpdating && hasUpdate) || (jr && job.current === name);
    const queued = !updating && jr && !c.Labels?.[PROJECT] && job.pending?.includes(name);
    const pending = pendingCt.get(c.Id);
    const ING = { start: 'Starting', stop: 'Stopping', restart: 'Restarting', recreate: 'Pulling & recreating', remove: 'Removing' };
    const act = (label, action, confirmMsg) => async () => {
      if (confirmMsg && !await confirmAction(`${label}: ${name}`, confirmMsg, label, action === 'remove')) return;
      pendingCt.set(c.Id, ING[action] || label);
      draw();
      try {
        const r = await api.post(`/docker/containers/${c.Id}/${action}`);
        toast(`${name}: ${label.toLowerCase()} done.`);
        if (action === 'recreate') { showOutput(`Pull & recreate: ${name}`, r.output); refreshNodes?.(); }
      } catch (e) { toast(`${label} ${name}: ${e.message}`, true); }
      pendingCt.delete(c.Id);
      load();
    };
    const trouble = ctTrouble(c);
    const recreateMsg = c.Labels?.[PROJECT]
      ? `Pulls the newest ${c.Image} and recreates ${name} through its stack; containers that depend on it are recreated too. Volumes and bind mounts are kept.`
      : `Pulls the newest ${c.Image} and recreates ${name} with the same ports, environment, volumes, networks and restart policy. Its data is kept.`;
    const updateBtn = hasUpdate && !updating && !queued ? h('button.btn.small.primary', { disabled: jr,
      title: jr ? 'Another update is running' : `Pull the newer ${c.Image} and recreate what uses it`,
      onclick: (e) => startUpdate(e.currentTarget, '/docker/updates/apply', { image: c.Image }) }, 'Update') : null;
    const badge = pending ? h('span.badge.updating', { style: { marginLeft: '6px' } }, h('span.spinner.small', { 'aria-hidden': 'true' }), `${pending.toLowerCase()}…`)
      : updating ? h('span.badge.updating', { style: { marginLeft: '6px' } }, h('span.spinner.small', { 'aria-hidden': 'true' }), 'updating')
      : queued ? h('span.badge.gap-left', 'queued')
      : hasUpdate ? h('span.badge.update', { style: { marginLeft: '6px' } }, 'update') : null;
    return h('div.ct-row', { class: updating ? 'has-update updating' : hasUpdate ? 'has-update' : '' },
      h('div.ct-name', h('span.dot', { class: stateClass(c.State), 'aria-hidden': 'true' }),
        h('button.link-btn', { onclick: () => showLogs(name, c.Id), title: 'Show logs' }, name)),
      h('div.ct-image.mono', { title: c.Image }, c.Image, badge),
      h('div.ct-state', h('span', { class: `status ${stateClass(c.State)}` }, c.State),
        trouble ? null : h('span.faint', ` · ${c.Status}`),
        trouble ? h('button.link-btn.ct-trouble', { title: `${c.Status}. Show its logs`, onclick: () => showLogs(name, c.Id) }, `${trouble} · logs`) : null),
      h('div.app-ports', portLinks(c.Ports, host)),
      h('div.app-actions', pending ? null : updateBtn, menu([
        { label: 'Logs', onclick: () => showLogs(name, c.Id) },
        { label: 'Stats', onclick: () => showStats(name, c.Id), hidden: !running },
        { label: 'Start', onclick: act('Start', 'start'), hidden: active },
        { label: 'Stop', onclick: act('Stop', 'stop'), hidden: !active },
        { label: 'Restart', onclick: act('Restart', 'restart'), hidden: !active },
        { label: 'Pull & recreate…', onclick: act('Pull & recreate', 'recreate', recreateMsg) },
        { sep: true },
        { label: 'Remove…', danger: true, onclick: act('Remove', 'remove', `Remove ${name}? Its volumes are kept.`) },
      ], `Actions for ${name}`)));
  }

  async function removeStack(s) {
    const del = h('input', { type: 'checkbox' });
    const warn = h('div.notice.warn.hidden', 'Everything in the folder is deleted, including bind-mounted data like ./config. This can\'t be undone.');
    del.addEventListener('change', () => warn.classList.toggle('hidden', !del.checked));
    const bodyEl = h('div.stack',
      h('p.muted', `Stops and removes ${s.name}'s containers and network. Named volumes are kept.`),
      s.inRoot ? h('label.check-row', del, h('span', 'Also delete the folder ', h('code', s.dir), ' and everything in it')) : null,
      warn);
    await modal(`Remove ${s.name}`, bodyEl, [
      { label: 'Cancel', value: false },
      { label: 'Remove', class: 'danger solid', onclick: () => runStack(s.name, 'remove', { deleteFolder: del.checked }) },
    ]);
  }

  // ---- Images, volumes and networks ----------------------------------------------------

  function pruneBtn(what, msg) {
    const b = h('button.btn.small.danger', { onclick: async () => {
      if (!await confirmAction(`Prune ${what}`, msg, 'Prune')) return;
      await busy(b, () => api.post(`/docker/prune/${what}`));
      load();
    } }, 'Prune unused…');
    return b;
  }

  function drawImages() {
    const used = new Set((data.containers || []).map((c) => c.ImageID));
    const rows = (data.images || []).filter((i) => match(i.RepoTags?.join(' '), i.Id))
      .sort((a, b) => b.Created - a.Created)
      .map((i) => h('tr',
        h('td', (i.RepoTags?.length && i.RepoTags[0] !== '<none>:<none>' ? i.RepoTags : ['<untagged>']).map((t) => h('div.mono', t)),
          h('div.sub.mono', i.Id.slice(7, 19))),
        h('td.num-cell', bytes(i.Size)),
        h('td.num-cell.muted', ago(i.Created)),
        h('td', used.has(i.Id) ? h('span.status.good', 'In use') : h('span.status.idle', 'Unused')),
        h('td.actions', menu([{ label: 'Remove', danger: true, onclick: async () => {
          if (!await confirmAction('Remove image', `Remove ${i.RepoTags?.[0] || i.Id.slice(7, 19)}?`, 'Remove')) return;
          try { await api.post('/docker/images/remove', { id: i.Id }); toast('Image removed.'); } catch (e) { toast(e.message, true); }
          load();
        } }], 'Image actions'))));
    clear(body, card({ title: `Images (${(data.images || []).length})`,
      actions: pruneBtn('images', 'Remove every image no container uses? They are pulled again when needed.') },
    table(['Image', 'Size', 'Created', 'Status', ''], rows, 'No images.')));
  }

  function drawVolumes() {
    const vols = (data.volumes || []).filter((v) => match(v.Name)).sort((a, b) => a.Name.localeCompare(b.Name))
      .map((v) => h('tr', h('td.mono', v.Name), h('td', v.Driver), h('td.mono.muted', v.Mountpoint)));
    const nets = (data.networks || []).filter((n) => match(n.Name, n.Driver)).sort((a, b) => a.Name.localeCompare(b.Name))
      .map((n) => h('tr', h('td.mono', n.Name), h('td', n.Driver), h('td', n.Scope), h('td.mono.muted', n.Id.slice(0, 12))));
    clear(body,
      card({ title: `Volumes (${(data.volumes || []).length})`,
        actions: pruneBtn('volumes', 'Remove every volume no container uses? Data in them is deleted for good.') },
      table(['Name', 'Driver', 'Mount point'], vols, 'No volumes.')),
      card({ title: `Networks (${(data.networks || []).length})`, actions: pruneBtn('networks', 'Remove all networks no container uses?') },
        table(['Name', 'Driver', 'Scope', 'ID'], nets, 'No networks.')));
  }

  // ---- Logs and stats -------------------------------------------------------------------

  // A container's output, or every container of a stack merged by time, in the log viewer.
  function showLogs(name, id) {
    return openLogs(`Logs: ${name}`, `/docker/containers/${encodeURIComponent(id)}/logs`, { file: name });
  }

  function showStackLogs(stack, names) {
    return openLogs(`Logs: ${stack}`, `/docker/stacks/${encodeURIComponent(stack)}/logs`, { file: stack, containers: names.sort() });
  }

  // Container names get steady colours, readable on the dark log background.
  const SRC_COLORS = ['#8fb8ee', '#9ad48b', '#e6b673', '#d9a0e8', '#7fd6cf', '#f0a3a3', '#c6c08a', '#a7b4f5'];
  const srcColor = (n) => SRC_COLORS[[...n].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 7) % SRC_COLORS.length];

  async function openLogs(title, path, { file, containers }) {
    const range = h('select.log-select', { 'aria-label': 'How much' },
      [['500', 'Last 500 lines'], ['2000', 'Last 2000 lines'], ['5000', 'Last 5000 lines'], ['15m', 'Last 15 min'], ['1h', 'Last hour'], ['24h', 'Last 24 h'], ['7d', 'Last 7 days']]
        .map(([v, l]) => h('option', { value: v }, l)));
    const stream = h('select.log-select', { 'aria-label': 'Output' },
      h('option', { value: '' }, 'stdout and stderr'), h('option', { value: 'stdout' }, 'stdout only'), h('option', { value: 'stderr' }, 'stderr only'));
    const level = h('select.log-select', { 'aria-label': 'Level' },
      h('option', { value: '7' }, 'All lines'), h('option', { value: '4' }, 'Warnings and errors'), h('option', { value: '3' }, 'Errors only'));
    const multi = containers?.length > 1;
    const ctSel = multi ? h('select.log-select', { 'aria-label': 'Container' },
      h('option', { value: '' }, 'All containers'), containers.map((n) => h('option', { value: n }, n))) : null;
    const view = logView({
      tools: [range, stream, level, ctSel].filter(Boolean),
      source: multi,
      tall: false,
      every: 3000,
      follow: true,
      empty: 'No output.',
      fileName: () => file,
      fetch: async ({ cursor }) => {
        const p = new URLSearchParams({ format: 'entries' });
        if (/^\d+$/.test(range.value)) p.set('tail', range.value);
        else { p.set('since', range.value); p.set('tail', '5000'); }
        if (stream.value) p.set('stream', stream.value);
        if (cursor) p.set('cursor', cursor);
        const r = await api.get(`${path}?${p}`);
        const max = Number(level.value);
        const entries = (r.entries || []).map((e) => ({
          time: e.time, src: e.container, color: srcColor(e.container || ''), stream: e.stream, message: e.message,
          level: guessLevel(e.message), title: e.stream === 'stderr' ? 'stderr' : null,
        })).filter((e) => e.level <= max && (!ctSel?.value || e.src === ctSel.value));
        return { entries, cursor: r.cursor };
      },
    });
    for (const c of [range, stream, level, ctSel].filter(Boolean)) c.addEventListener('change', view.reload);
    view.reload();
    await modal(title, h('div.stack', { 'data-wide': '1' }, view.el), [{ label: 'Close', value: true, class: 'primary' }]);
    view.stop();
  }

  async function showStats(name, id) {
    const box = h('dl.kv', 'Loading…');
    let t, open = true;
    const tick = async () => {
      try {
        const s = await api.get(`/docker/containers/${id}/stats`);
        clear(box,
          h('dt', 'CPU'), h('dd', pct(s.cpuPercent)),
          h('dt', 'Memory'), h('dd', `${bytes(s.memUsed)}${s.memLimit ? ' of ' + bytes(s.memLimit) : ''}`),
          h('dt', 'Network in / out'), h('dd', `${bytes(s.netRx)} / ${bytes(s.netTx)}`));
      } catch (e) { clear(box, e.message); }
      if (open) t = setTimeout(tick, 3000);
    };
    tick();
    await modal(`Stats: ${name}`, box, [{ label: 'Close', value: true, class: 'primary' }]);
    open = false; clearTimeout(t);
  }

  clear(body, loadingCard());
  load();
  // Redraw when the node list (and so this node's address) arrives or changes.
  const onNodes = () => { if (!menuOpen() && !modalOpen() && data.containers) draw(); };
  document.addEventListener('nodes', onNodes);
  return () => {
    stopped = true; clearTimeout(timer); document.removeEventListener('nodes', onNodes);
    if (view?.filter) view.filter.removeEventListener('input', onFilter);
  };
}

// ---- Docker → Settings: the engine itself, and where New stack finds its presets ------------

export function renderDockerSettings(el, { api, node }) {
  const presets = h('div.card-slot', loadingCard());
  clear(el, h('div.stack',
    featureCards(api, node, { services: ['docker'], title: 'Docker engine', intro: 'The service every app on this node runs in.' }),
    presets));
  // The presets are a setting of the main node, used by New stack on every node.
  const main = mainApi.node('local');
  main.get('/dashboard').then((d) => clear(presets, presetsCard(main, d))).catch((e) => clear(presets, errorNotice(e)));
  return () => {};
}

function presetsCard(main, d) {
  const repo = h('input', { type: 'url', value: d.presets || '', placeholder: d.defaultPresets, 'aria-label': 'Repository' });
  const save = h('button.btn', { onclick: () => busy(save, () => main.post('/dashboard/presets', { url: repo.value.trim() }), 'Presets repository saved.') }, 'Save');
  return card({
    title: 'Compose presets',
    intro: 'Where New stack finds its presets, on every node.',
    foot: ['A Forgejo or Gitea repository with ', h('code', 'Composes/<name>/compose.yml'), '. Empty goes back to the default.'],
  }, h('label.field', 'Repository', h('div.input-row', repo, save)));
}
