import { h, clear, icon, modal, codeArea, segmented, errorNotice, loadingCard, progressBar, bytes, ago } from '../ui.js';
import * as api from '../api.js';
import { stackJobLine, openStackEditor } from './stackeditor.js';
import { appURL } from './apps.js';
import { portHost } from './docker.js';
import { pickFolder } from './folderpicker.js';

// The App store (internal/catalog, downloaded by internal/storefetch) as a grid of cards, for one machine at
// a time, since each machine says which GPUs it has and what's installed there already. The
// first card is for your own compose file; installed apps link to their app page.
// #/store?node=<id>&q=<text>&cat=<category>
export function renderCatalog(el, { nodes, menuButton, query }) {
  const online = () => nodes().filter((n) => n.online && !n.absent);
  let nodeId = query.get('node') || '';
  let cat = query.get('cat') || '';
  let data = null;
  let stopped = false;

  const filter = h('input.filter-input', { type: 'search', placeholder: 'Search apps', 'aria-label': 'Search apps',
    value: query.get('q') || '', oninput: () => { keepAddress(); drawGrid(); } });
  const nodeSel = h('select', { 'aria-label': 'Machine to install on', style: { width: 'auto' },
    onchange: () => { nodeId = nodeSel.value; keepAddress(); load(); } });
  const cats = h('div');
  const hw = h('div');
  const grid = h('div.catalog-grid');
  const source = h('div.catalog-source');

  function keepAddress() {
    const q = new URLSearchParams();
    if (nodeId) q.set('node', nodeId);
    if (filter.value.trim()) q.set('q', filter.value.trim());
    if (cat) q.set('cat', cat);
    history.replaceState(null, '', `#/store${q.size ? `?${q}` : ''}`);
  }

  function drawNodes() {
    const list = online();
    if (!list.some((n) => n.id === nodeId)) nodeId = list[0]?.id || '';
    clear(nodeSel, list.map((n) => h('option', { value: n.id }, n.name)));
    nodeSel.value = nodeId;
    nodeSel.parentElement?.classList.toggle('hidden', list.length < 2);
  }

  const node = () => nodes().find((n) => n.id === nodeId);

  async function load() {
    clear(grid, loadingCard('Loading apps'));
    clear(hw);
    data = null;
    if (!nodeId) { clear(grid, errorNotice('No machine is online.')); return; }
    const want = nodeId;
    try {
      const d = await api.node(nodeId).get('/apps/catalog');
      if (stopped || want !== nodeId) return;
      data = d;
    } catch (e) {
      if (stopped || want !== nodeId) return;
      clear(grid, errorNotice(e.status === 404
        ? `${node()?.name || 'This machine'} runs an older dashboard without the App store. Update it first.`
        : e));
      return;
    }
    drawCats(); drawHW(); drawGrid(); drawSource(data.source);
  }

  // This machine's store, in the words the Updates page uses: a state, when it was last
  // checked, Check now. Where it came from (branch, version) is in the state's tooltip.
  function drawSource(st, checking = false) {
    if (!st) { clear(source); return; }
    const when = (t) => (Date.now() / 1000 - t < 60 ? 'just now' : ago(t));
    const busyNow = checking || st.checking;
    const detail = st.from === 'download'
      ? `Downloaded ${when(st.updated)}${st.branch ? ` from the ${st.branch} branch` : ''}${st.commit ? `, version ${st.commit.slice(0, 7)}` : ''}. The store updates apart from the OS.`
      : 'The App store that came with the OS. A newer one is downloaded when this machine can reach the store.';
    let state;
    if (busyNow) state = h('span.status.idle', 'Checking');
    else if (st.error) state = h('span.status.crit', { title: st.error }, 'Check failed');
    else if (st.from === 'download') state = h('span.status.good', { title: detail }, 'Store up to date');
    else state = h('span.status.idle', { title: detail }, 'Built-in store');
    const btn = h('button.btn', { type: 'button', disabled: busyNow, onclick: async () => {
      drawSource(st, true);
      const want = nodeId;
      try {
        const r = await api.node(want).post('/apps/store/check', {});
        if (stopped || want !== nodeId) return;
        if (r.changed) { load(); return; }
        drawSource(r.store);
      } catch (e) {
        if (stopped || want !== nodeId) return;
        drawSource({ ...st, error: e.message });
      }
    } }, icon('refresh', 15), 'Check now');
    clear(source,
      h('div.store-state', state,
        st.checked && !busyNow ? h('span.faint', `checked ${when(st.checked)}`) : null),
      btn);
  }

  function drawCats() {
    const all = [...new Set(data.apps.map((a) => a.category))].sort();
    if (cat && !all.includes(cat)) cat = '';
    clear(cats, segmented([['', 'All'], ...all.map((c) => [c, c])], cat, (c) => { cat = c; keepAddress(); drawCats(); drawGrid(); }, 'Category'));
  }

  // What the node has for video apps, in one line.
  function drawHW() {
    const gpus = data.hardware.gpus || [];
    const usable = gpus.filter((g) => g.usable);
    const where = node()?.name || 'this machine';
    const items = [];
    if (usable.length) {
      items.push(h('span', icon('cpu', 15), h('strong', usable.map((g) => g.name).join(', ')),
        ` on ${where}: apps marked GPU are set up to use it.`));
    } else {
      items.push(h('span', icon('cpu', 15), `No GPU found on ${where}: video apps use the CPU.`));
    }
    for (const g of gpus.filter((x) => !x.usable)) items.push(h('span.faint', `${g.name}: ${g.problem}.`));
    clear(hw, h('div.notice.catalog-hw', items));
  }

  function drawGrid() {
    if (!data) return;
    const q = filter.value.trim().toLowerCase();
    const apps = data.apps.filter((a) => (!cat || a.category === cat) &&
      (!q || `${a.name} ${a.description} ${a.category}`.toLowerCase().includes(q)));
    clear(grid, !cat ? ownCard() : null, apps.map((a) => appCard(a)), apps.length ? null : h('div.card.empty', 'No app matches.'));
  }

  // Your own compose file, for anything the store doesn't have.
  function ownCard() {
    return h('div.catalog-card.own',
      h('button.catalog-card-main', { type: 'button', onclick: async () => {
        await openStackEditor({ api: api.node(nodeId), root: data.root || '~/docker', onDone: () => load() });
      } },
      h('div.catalog-card-head',
        h('span.catalog-icon.generic', icon('file-code', 24)),
        h('div.catalog-title', h('strong', 'Add your own app'), h('span.faint', 'Compose file'))),
      h('p.catalog-desc', 'Not in the store? Paste or write a compose.yml and run it like any other app.')));
  }

  function appCard(a) {
    const inst = data.installed[a.id] || [];
    const store = data.store || {};
    const update = inst.some((name) => ['update', 'edited'].includes(store[name]?.state));
    const gpu = a.gpu && data.hardware.gpus.some((g) => g.usable && a.gpu.vendors.includes(g.vendor));
    return h('div.catalog-card', { class: inst.length ? 'installed' : '' },
      h('button.catalog-card-main', { type: 'button', onclick: () => installDialog(a), 'aria-label': `Install ${a.name}` },
        h('div.catalog-card-head',
          h('img.catalog-icon', { src: `appicons/${a.icon}`, alt: '', loading: 'lazy', width: 44, height: 44 }),
          h('div.catalog-title', h('strong', a.name), h('span.faint', a.category)),
          h('div.catalog-badges', gpu ? h('span.badge', { title: a.gpu.use }, 'GPU') : null)),
        h('p.catalog-desc', a.description)),
      // Installed here already: straight to it. A second copy is still one click on the card.
      inst.length ? h('div.catalog-card-foot',
        h('span.status.good', 'Installed'),
        update ? h('span.badge.update', { title: 'The App store has a newer version of this app. Go to the app to compare and pick.' }, 'Update') : null,
        inst.map((name) => h('a.btn.small', { href: appURL(nodeId, name), title: `Go to ${name}` }, inst.length > 1 ? name : 'Go to app', icon('chevron-right', 13))))
        : null);
  }

  async function installDialog(a) {
    const n = node();
    const nodeApi = api.node(n.id);
    const r = await openInstall(a, n, nodeApi, data);
    if (!r) return;
    load();
    installProgress(a, n, nodeApi, r);
  }

  clear(el,
    h('div.page-head',
      h('div.row', menuButton(), h('div',
        h('h1', 'App store'),
        h('div.sub', 'Ready-made apps, set up for your hardware. Pick one to install it.'))),
      h('div.page-actions.catalog-head-actions', source, h('label.field.inline-field', 'Install on', nodeSel))),
    h('div.stack',
      hw,
      h('div.row.apps-tools', filter, cats),
      grid));
  drawNodes();
  load();

  const onNodes = () => {
    const before = nodeId;
    drawNodes();
    if (nodeId !== before) load();
  };
  document.addEventListener('nodes', onNodes);
  return () => { stopped = true; document.removeEventListener('nodes', onNodes); };
}

// A free stack name for the app: its ID, or ID-2, ID-3… when that's taken.
function freeName(id, taken) {
  const base = id.replace(/[^a-z0-9_-]/g, '');
  if (!taken.includes(base)) return base;
  for (let i = 2; ; i++) if (!taken.includes(`${base}-${i}`)) return `${base}-${i}`;
}

// The install dialog. Resolves with the install answer ({job, notes, …}) or null.
async function openInstall(a, n, nodeApi, data) {
  const err = h('pre.output.error-output.hidden');
  const nameInput = h('input', { type: 'text', value: freeName(a.id, data.stacks || []), spellcheck: false, autocapitalize: 'off' });
  const pathHint = h('div.faint.mono', { style: { fontSize: '12px' } });
  const showPath = () => { pathHint.textContent = `${data.root}/${nameInput.value || '<name>'}/`; };
  nameInput.addEventListener('input', showPath);
  showPath();

  // Shares mounted on the node, offered for folder options.
  const shares = h('datalist', { id: `shares-${a.id}` });
  let mounts = [];
  nodeApi.get('/storage/mounts').then((r) => {
    mounts = r.mounts || [];
    shares.append(...mounts.map((m) => h('option', { value: m.mountPoint }, `${m.name}${m.cluster ? ' (cluster share)' : ''}`)));
  }).catch(() => {});
  const home = (data.root || '').replace(/\/docker\/?$/, '');

  const inputs = {};
  const field = (o) => {
    let input;
    if (o.kind === 'port') {
      input = h('input', { type: 'text', value: o.default || '', placeholder: 'port or 127.0.0.1:port',
        spellcheck: false, autocapitalize: 'off' });
    } else if (o.kind === 'folder') {
      input = h('input', { type: 'text', value: o.default || '', list: shares.id, spellcheck: false, autocapitalize: 'off' });
      const browse = h('button.btn', { type: 'button', title: 'Pick a folder on the machine or a network share', onclick: async () => {
        const v = await pickFolder(nodeApi, { title: o.label, home, mounts, current: input.value.trim(), inside: o.default?.startsWith('./') ? o.default : '' });
        if (v) { input.value = v; staleCompose(); }
      } }, icon('folder', 15), 'Browse');
      inputs[o.id] = input;
      input.addEventListener('input', () => staleCompose());
      return h('div.field.catalog-folder', h('label', { for: `opt-${a.id}-${o.id}` }, o.label),
        h('div.input-row', (input.id = `opt-${a.id}-${o.id}`, input), browse), o.help ? h('span.faint.field-help', o.help) : null);
    } else if (o.kind === 'secret' || o.kind === 'key') {
      input = h('input', { type: 'password', placeholder: o.kind === 'key' || o.required ? 'Paste it here' : 'Generated if left empty',
        autocomplete: 'new-password', required: !!o.required && !o.requiredWhen });
    } else {
      // An address list that starts as just localhost also gets the address this machine is
      // reached at, so the app opens from the link on its page right away.
      const host = portHost(n);
      const v = o.default === 'localhost' && host && host !== 'localhost' && /^[A-Za-z0-9.:-]+$/.test(host)
        ? `localhost ${host}` : o.default || '';
      input = h('input', { type: 'text', value: v, spellcheck: false, autocapitalize: 'off', required: !!o.required });
    }
    inputs[o.id] = input;
    input.addEventListener('input', () => staleCompose());
    const hint = o.kind === 'port' ? 'Port, or address:port to bind only that address (like 127.0.0.1:8222).' : '';
    const help = [o.help, hint].filter(Boolean).join(' ');
    return h('label.field', o.label, input, help ? h('span.faint.field-help', help) : null);
  };

  // GPU: the node's usable ones the app supports, the first (best) picked.
  let gpuSel = null;
  let gpuBox = null;
  if (a.gpu) {
    const gpus = data.hardware.gpus || [];
    const fit = gpus.filter((g) => g.usable && a.gpu.vendors.includes(g.vendor));
    gpuSel = h('select', { 'aria-label': 'GPU' },
      fit.map((g, i) => h('option', { value: g.id }, `${g.name}${i === 0 ? ' (recommended)' : ''}`)),
      h('option', { value: '' }, 'None: use the CPU'),
      gpus.filter((g) => !g.usable).map((g) => h('option', { value: g.id, disabled: true }, `${g.name}: ${g.problem}`)));
    gpuSel.value = fit[0]?.id || '';
    gpuSel.addEventListener('change', () => staleCompose());
    gpuBox = h('label.field', 'Hardware acceleration', gpuSel,
      h('span.faint.field-help', fit.length ? a.gpu.use : `No GPU ${a.name} can use was found on ${n.name}, so it runs on the CPU.`));
  }

  const opts = a.options || [];
  const basic = opts.filter((o) => !o.advanced);
  const adv = opts.filter((o) => o.advanced);

  // The compose file it will write, editable before installing.
  const compose = codeArea('', 16);
  const env = codeArea('', 4);
  let edited = false, rendered = false;
  compose.addEventListener('input', () => { edited = true; });
  env.addEventListener('input', () => { edited = true; });
  const composeNote = h('div.faint', { style: { fontSize: '12.5px' } });
  const envLabel = h('div.muted', { style: { fontSize: '12.5px' } }, '.env (kept private to the owner)');
  const composeBox = h('details.catalog-compose',
    h('summary.muted', 'Edit the compose file before installing'),
    composeNote, compose, envLabel, env);
  const body_ = () => ({ app: a.id, name: nameInput.value.trim(), gpu: gpuSel ? gpuSel.value : '',
    options: Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.value])) });
  async function renderCompose() {
    try {
      const r = await nodeApi.post('/apps/render', body_());
      compose.value = r.compose; env.value = r.env || '';
      envLabel.classList.toggle('hidden', !env.value); env.classList.toggle('hidden', !env.value);
      edited = false; rendered = true;
      composeNote.textContent = 'Changes here are used as they are. Changing the options above starts over from the template.';
    } catch (e) { composeNote.textContent = e.message; }
  }
  function staleCompose() { if (composeBox.open) renderCompose(); else rendered = false; }
  composeBox.addEventListener('toggle', () => { if (composeBox.open && !rendered) renderCompose(); });

  const have = data.installed?.[a.id] || [];
  const body = h('div.stack', { 'data-wide': '1' },
    have.length ? h('div.notice', `${a.name} is already on ${n.name} as ${have.join(', ')}. Installing again adds a second copy with its own name, port and folder. `,
      h('a', { href: appURL(n.id, have[0]) }, `Go to ${have[0]}`)) : null,
    h('div.catalog-dialog-head',
      h('img.catalog-icon.big', { src: `appicons/${a.icon}`, alt: '', width: 56, height: 56 }),
      h('div',
        h('p', { style: { margin: 0 } }, a.description),
        a.website ? h('a.faint', { href: a.website, target: '_blank', rel: 'noopener noreferrer', style: { fontSize: '12.5px' } }, a.website.replace(/^https?:\/\//, '')) : null)),
    h('div.form-grid.catalog-form',
      h('label.field', 'Name', nameInput, pathHint),
      basic.map(field)),
    gpuBox,
    shares,
    h('details.catalog-advanced', h('summary.muted', 'Advanced'),
      adv.length ? h('div.form-grid.catalog-form', adv.map(field)) : null,
      composeBox),
    err);

  // Options that are only required when another option has a value (e.g. VPN keys).
  const whenHolds = (expr) => expr.split(',').every((c) => {
    c = c.trim();
    if (!c) return true;
    const ne = c.match(/^([^!=]+)!=(.*)$/);
    if (ne) return (inputs[ne[1].trim()]?.value.trim() || '') !== ne[2].trim();
    const eq = c.match(/^([^=]+)=(.*)$/);
    if (eq) return (inputs[eq[1].trim()]?.value.trim() || '') === eq[2].trim();
    return !!inputs[c]?.value.trim();
  });
  for (const o of opts) {
    if (!o.requiredWhen) continue;
    const inp = inputs[o.id];
    if (!inp) continue;
    const sync = () => { inp.required = whenHolds(o.requiredWhen); };
    for (const c of o.requiredWhen.split(',')) {
      const id = c.trim().split(/[!=]/)[0].trim();
      if (inputs[id]) inputs[id].addEventListener('input', sync);
    }
    sync();
  }

  return modal(`Install ${a.name} on ${n.name}`, body, [
    { label: 'Cancel', value: null },
    { label: 'Install', class: 'primary', onclick: async () => {
      err.classList.add('hidden');
      const b = body_();
      if (composeBox.open && rendered && edited) { b.compose = compose.value; b.env = env.value; }
      try {
        return await nodeApi.post('/apps/install', b);
      } catch (e) {
        err.textContent = e.message;
        err.classList.remove('hidden');
        err.scrollIntoView({ block: 'nearest' });
        return false;
      }
    } },
  ]);
}

// The web addresses an installed app answers on: its main web port, and other web UIs
// (the *arr stack's apps) by their option's label.
function appLinks(a, n, ports) {
  const host = portHost(n);
  if (!host) return [];
  const scheme = a.webScheme || 'http';
  if (a.webFixed) return [[a.name, `${scheme}://${host}:${a.webFixed}`]];
  const byId = Object.fromEntries((a.options || []).map((o) => [o.id, o]));
  const localOnly = (p) => p.host === '127.0.0.1' || p.host === '::1';
  return (ports || []).filter((p) => p.option && !localOnly(p) && (p.option === a.webPort || byId[p.option]?.link))
    .map((p) => [p.option === a.webPort && !byId[p.option]?.link ? a.name : byId[p.option].label.replace(/ port$/i, ''),
      `${scheme}://${host}:${p.port}`]);
}

const STEPS = [['saved', 'Saved'], ['pulling', 'Downloading'], ['starting', 'Starting'], ['checking', 'Checking']];

// Follows an install from the first download to its containers settling, in one dialog
// with its log, so nothing closes underneath. Closing it doesn't stop anything: the
// app's row on the Apps page keeps showing what happens.
function installProgress(a, n, nodeApi, r) {
  const name = r.job?.stack;
  const steps = h('ol.stepper');
  const status = h('div.stack', { style: { gap: '8px' } });
  const pre = h('pre.output.install-log');
  const details = h('details', h('summary.muted', 'Details'), pre);
  let closeBtn = null;
  let open = true, t;
  const links = appLinks(a, n, r.ports);
  const linkRow = () => h('div.install-links',
    links.map(([label, url]) => h('a.btn.small.primary', { href: url, target: '_blank', rel: 'noopener noreferrer' }, icon('external', 14), `Open ${label}`)),
    name ? h('a.btn.small', { href: appURL(n.id, name), onclick: () => closeBtn?.click() }, 'Go to the app page') : null);
  const notes = () => r.notes ? h('div.notice', { style: { whiteSpace: 'pre-wrap' } }, h('strong', 'Next steps'), '\n', r.notes) : null;

  function draw(job, text) {
    const phase = job ? job.phase : 'failed';
    const finished = !!job?.finishedAt || !job;
    const at = phase === 'done' ? STEPS.length : Math.max(1, STEPS.findIndex(([k]) => k === phase));
    const failed = phase === 'failed';
    clear(steps, STEPS.map(([, label], i) => {
      let cls = i < at || (phase === 'done') ? 'done' : i === at ? 'active' : '';
      if (failed && i === at) cls = 'failed';
      return h('li', { class: cls }, h('span.dot-step'), h('span', label));
    }));
    const p = job?.pull;
    const items = [];
    if (phase === 'pulling' && p) {
      const pct = p.total > 0 ? p.done / p.total * 100 : 0;
      items.push(h('div.row', h('span', p.image ? `Downloading ${p.image}` : 'Downloading images'), h('span.spacer'),
        h('span.faint', `${Math.min(p.imagesDone + 1, p.images)} of ${p.images} image${p.images === 1 ? '' : 's'}`)));
      items.push(progressBar(pct, 'Downloaded'));
      items.push(h('div.faint', { style: { fontSize: '12.5px' } }, p.total ? `${bytes(p.done)} of ${bytes(p.total)}` : 'Starting the download',
        p.layers ? ` · ${p.layersDone} of ${p.layers} layers` : ''));
    } else if (!finished) {
      items.push(h('div.row', h('span.spinner.small', { 'aria-hidden': 'true' }), h('span', stackJobLine(job))));
      if (job.lastLine) items.push(h('div.faint.mono', { style: { fontSize: '12px', overflow: 'hidden', textOverflow: 'clip', whiteSpace: 'nowrap' } }, job.lastLine));
    } else if (failed) {
      items.push(h('div.notice.crit', job ? `${a.name} couldn't start: ${job.error}` : `Saved, but ${a.name} couldn't start: ${r.startError}`));
      if (name) items.push(h('div.install-links', h('a.btn.small', { href: appURL(n.id, name), onclick: () => closeBtn?.click() }, 'Go to the app page')));
      details.open = true;
    } else if (job.warning) {
      items.push(h('div.notice.warn', `${a.name} started, but ${job.warning}. The details below say more.`));
      items.push(linkRow(), notes());
    } else {
      items.push(h('div.notice', { style: { background: 'color-mix(in srgb, var(--good) 14%, transparent)' } }, `${a.name} is running on ${n.name}.`));
      items.push(linkRow(), notes());
    }
    clear(status, items);
    if (text != null) {
      const atEnd = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
      pre.textContent = text || 'Nothing yet.';
      if (atEnd) pre.scrollTop = pre.scrollHeight;
    }
    if (closeBtn) {
      closeBtn.textContent = finished ? 'Done' : 'Hide';
      closeBtn.title = finished ? '' : 'It keeps installing in the background';
    }
  }

  async function tick() {
    if (!open) return;
    try {
      const l = await nodeApi.get(`/docker/stacks/${encodeURIComponent(name)}/log`);
      if (!open) return;
      draw(l.job, l.text);
      if (l.job?.finishedAt) return;
    } catch { /* a blip: try again */ }
    t = setTimeout(tick, 1000);
  }

  const body = h('div.stack.install-progress', { 'data-wide': '1' },
    h('div.catalog-dialog-head',
      h('img.catalog-icon.big', { src: `appicons/${a.icon}`, alt: '', width: 56, height: 56 }),
      h('div.stack', { style: { flex: 1, gap: '10px' } }, steps, status)),
    details);
  const shown = modal(`Installing ${a.name} on ${n.name}`, body, [{ label: 'Hide', value: true, class: 'primary' }]);
  closeBtn = body.closest('.modal')?.querySelector('.actions .btn') || null;
  shown.then(() => { open = false; clearTimeout(t); });
  if (r.startError || !name) draw(null, null); else { draw(r.job, null); tick(); }
}
