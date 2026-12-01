import { h, clear, icon, modal, toast, codeArea, segmented, errorNotice, loadingCard } from '../ui.js';
import * as api from '../api.js';
import { openStackEditor, showStackLog, stackJobLine } from './stackeditor.js';
import { portHost } from './docker.js';

// Install an app: the built-in catalog (internal/catalog) as a grid of cards, for one node at
// a time, since each node says which GPUs it has and what's installed there already.
// #/apps/install?node=<id>&q=<text>&cat=<category>
export function renderCatalog(el, { nodes, menuButton, query }) {
  const online = () => nodes().filter((n) => n.online && !n.absent);
  let nodeId = query.get('node') || '';
  let cat = query.get('cat') || '';
  let data = null;
  let stopped = false;

  const filter = h('input.filter-input', { type: 'search', placeholder: 'Search apps…', 'aria-label': 'Search apps',
    value: query.get('q') || '', oninput: () => { keepAddress(); drawGrid(); } });
  const nodeSel = h('select', { 'aria-label': 'Node to install on', style: { width: 'auto' },
    onchange: () => { nodeId = nodeSel.value; keepAddress(); load(); } });
  const cats = h('div');
  const hw = h('div');
  const grid = h('div.catalog-grid');

  function keepAddress() {
    const q = new URLSearchParams();
    if (nodeId) q.set('node', nodeId);
    if (filter.value.trim()) q.set('q', filter.value.trim());
    if (cat) q.set('cat', cat);
    history.replaceState(null, '', `#/apps/install${q.size ? `?${q}` : ''}`);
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
    clear(grid, loadingCard('Loading apps…'));
    clear(hw);
    data = null;
    if (!nodeId) { clear(grid, errorNotice('No node is online.')); return; }
    const want = nodeId;
    try {
      const d = await api.node(nodeId).get('/apps/catalog');
      if (stopped || want !== nodeId) return;
      data = d;
    } catch (e) {
      if (stopped || want !== nodeId) return;
      clear(grid, errorNotice(e.status === 404
        ? `${node()?.name || 'This node'} runs an older dashboard without the app catalog. Update it first, or use a custom compose file.`
        : e));
      grid.append(customCard());
      return;
    }
    drawCats(); drawHW(); drawGrid();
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
    const where = node()?.name || 'this node';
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
    clear(grid, apps.map((a) => appCard(a)), customCard(), apps.length ? null : h('div.card.empty', 'No app matches.'));
  }

  function appCard(a) {
    const inst = data.installed[a.id] || [];
    const gpu = a.gpu && data.hardware.gpus.some((g) => g.usable && a.gpu.vendors.includes(g.vendor));
    return h('button.catalog-card', { type: 'button', onclick: () => installDialog(a), 'aria-label': `Install ${a.name}` },
      h('div.catalog-card-head',
        h('img.catalog-icon', { src: `appicons/${a.icon}`, alt: '', loading: 'lazy', width: 44, height: 44 }),
        h('div.catalog-title', h('strong', a.name), h('span.faint', a.category)),
        h('div.catalog-badges',
          inst.length ? h('span.badge.good', { title: `Installed as ${inst.join(', ')}` }, 'Installed') : null,
          gpu ? h('span.badge', { title: a.gpu.use }, 'GPU') : null)),
      h('p.catalog-desc', a.description));
  }

  function customCard() {
    return h('button.catalog-card.custom', { type: 'button', onclick: () => custom() },
      h('div.catalog-card-head',
        h('span.catalog-icon.generic', icon('pencil', 22)),
        h('div.catalog-title', h('strong', 'Custom app'), h('span.faint', 'Compose file'))),
      h('p.catalog-desc', 'Something that isn\'t in the catalog: write or paste your own compose.yml.'));
  }

  async function custom() {
    const n = node();
    if (!n) return;
    const nodeApi = api.node(n.id);
    openStackEditor({ api: nodeApi, root: data?.root || '~/docker',
      onDone: () => toast(`Saved on ${n.name}. It shows up under Apps in a few seconds.`) });
  }

  async function installDialog(a) {
    const n = node();
    const nodeApi = api.node(n.id);
    const r = await openInstall(a, n, nodeApi, data);
    if (!r) return;
    load();
    afterInstall(a, n, nodeApi, r);
  }

  clear(el,
    h('div.page-head',
      h('div.row', menuButton(), h('div',
        h('a.back-link', { href: '#/apps' }, '← Apps'),
        h('h1', 'Install an app'),
        h('div.sub', 'Ready-made apps, set up for your hardware. Pick one to install it.'))),
      h('label.field.inline-field', 'Install on', nodeSel)),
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
  nodeApi.get('/storage/mounts').then((r) => {
    shares.append(...(r.mounts || []).map((m) => h('option', { value: m.mountPoint }, `${m.name}${m.cluster ? ' (cluster share)' : ''}`)));
  }).catch(() => {});

  const inputs = {};
  const field = (o) => {
    let input;
    if (o.kind === 'port') {
      input = h('input', { type: 'number', min: 1, max: 65535, value: o.default || '', inputmode: 'numeric' });
    } else if (o.kind === 'folder') {
      input = h('input', { type: 'text', value: o.default || '', list: shares.id, spellcheck: false, autocapitalize: 'off' });
    } else if (o.kind === 'secret') {
      input = h('input', { type: 'password', placeholder: 'Generated if left empty', autocomplete: 'new-password' });
    } else {
      input = h('input', { type: 'text', value: o.default || '', spellcheck: false });
    }
    inputs[o.id] = input;
    input.addEventListener('input', () => staleCompose());
    return h('label.field', o.label, input, o.help ? h('span.faint.field-help', o.help) : null);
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

  const body = h('div.stack', { 'data-wide': '1' },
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

// After installing: it's starting, where to open it, and the app's own next steps.
function afterInstall(a, n, nodeApi, r) {
  const name = r.job?.stack;
  const host = portHost(n);
  const port = a.webFixed || (a.webPort && r.ports?.[(a.options || []).filter((o) => o.kind === 'port').findIndex((o) => o.id === a.webPort)]?.port);
  const url = host && port ? `${a.webScheme || 'http'}://${host}:${port}` : null;
  const body = h('div.stack',
    h('div.catalog-dialog-head',
      h('img.catalog-icon.big', { src: `appicons/${a.icon}`, alt: '', width: 56, height: 56 }),
      h('div',
        r.startError
          ? h('div.notice.warn', `Saved, but it couldn't start: ${r.startError}`)
          : h('p', { style: { margin: 0 } }, `${stackJobLine(r.job)} The first start downloads the images, which can take a few minutes.`),
        url ? h('p', { style: { margin: '6px 0 0' } }, 'Then open it at ', h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, url)) : null)),
    r.notes ? h('div.notice', { style: { whiteSpace: 'pre-wrap' } }, h('strong', 'Next steps'), '\n', r.notes) : null);
  const actions = [];
  if (name) actions.push({ label: 'Show log', onclick: () => { showStackLog(nodeApi, name); } });
  if (url) actions.push({ label: `Open ${a.name}`, onclick: () => { window.open(url, '_blank', 'noopener'); return false; } });
  actions.push({ label: 'Done', value: true, class: 'primary' });
  modal(`${a.name} installed on ${n.name}`, body, actions);
}
