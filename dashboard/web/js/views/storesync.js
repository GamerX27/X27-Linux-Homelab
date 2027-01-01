// App store updates for installed store apps (the backend is internal/storesync).
// An app whose compose file wasn't edited is updated by itself when the dashboard starts;
// the app page then says so, with Undo. An app the user edited shows "Store update", with a
// side-by-side view of their file and the store's, to use the store version or keep theirs.
import { h, clear, modal, toast, ago, busy, confirmAction } from '../ui.js';

// The badge for the Apps list and the app page header, or null.
export function storeBadge(st) {
  if (st?.state !== 'edited') return null;
  return h('span.badge.update', { title: 'The App store has a newer version of this app. You changed its compose file, so it waits for you.' }, 'Store update');
}

// The "From the App store" card on the app page, or null when there's nothing to say.
export function storeCard({ api, name, st, onDone }) {
  if (!st) return null;
  const path = `/docker/stacks/${encodeURIComponent(name)}/store`;
  const run = (op, okMsg) => async (e) => {
    const r = await busy(e.currentTarget, () => api.post(`${path}/${op}`), '');
    if (!r) return;
    if (r.startError) toast(`${okMsg} Restarting it failed: ${r.startError}`, true);
    else toast(r.restarted ? `${okMsg} Restarting it now.` : okMsg);
    onDone?.();
  };
  if (st.state === 'edited') {
    return h('div.card.store-card',
      h('div.store-card-text',
        h('h2', 'Store update'),
        h('p.muted', 'The App store has a newer version of this app. You changed its compose file, so nothing was changed by itself. Compare the two and pick one.')),
      h('div.store-card-actions',
        h('button.btn.primary', { onclick: () => compareDialog({ api, name, onDone }) }, 'Compare'),
        h('button.btn', { onclick: run('keep', 'Kept your compose file.') }, 'Keep mine')));
  }
  if (st.state === 'gone') {
    return h('div.card.store-card',
      h('div.store-card-text',
        h('h2', 'No longer in the App store'),
        h('p.muted', `${st.app} was taken out of the App store. It keeps working as it is; it just won't get store updates.`)));
  }
  if (st.undo && st.updated && Date.now() / 1000 - st.updated < 14 * 86400) {
    return h('div.card.store-card',
      h('div.store-card-text',
        h('h2', 'Updated from the App store'),
        h('p.muted', `The App store's newer version was applied ${ago(st.updated)}. Your settings and passwords were kept, and the old files were backed up.`)),
      h('div.store-card-actions',
        h('button.btn', { onclick: () => changesDialog({ api, name }) }, 'What changed'),
        h('button.btn', { onclick: async (e) => {
          const btn = e.currentTarget;
          if (!await confirmAction(`Undo the update: ${name}`, st.undoData
            ? 'Put back the compose file, .env and database from before the App store update? Everything done in the app since then is lost: files added since stay on disk, but the app no longer knows them. The newer database is kept in the app\'s database folder. The app stops while this happens.'
            : 'Put back the compose file and .env from before the App store update? A running app restarts on them.', 'Undo', !!st.undoData)) return;
          run('undo', 'Put back the files from before the update.')({ currentTarget: btn });
        } }, 'Undo')));
  }
  return null;
}

// Lines in a and b as a list of [op, left, right], op one of = - +, from the longest
// common subsequence. Compose files are small, so the plain table is fine.
function diffLines(a, b) {
  const n = a.length, m = b.length;
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  }
  const out = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { out.push(['=', a[i++], b[j++]]); }
    else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) { out.push(['+', null, b[j++]]); }
    else { out.push(['-', a[i++], null]); }
  }
  return out;
}

// Side-by-side rows: a run of removed lines next to the added lines that replace them, and
// long runs of unchanged lines folded to a note.
function sideRows(ops) {
  const rows = [];
  for (let k = 0; k < ops.length;) {
    if (ops[k][0] === '=') {
      let e = k;
      while (e < ops.length && ops[e][0] === '=') e++;
      const run = ops.slice(k, e);
      const head = k === 0 ? 0 : 3, tail = e === ops.length ? 0 : 3;
      if (run.length > head + tail + 2) {
        run.slice(0, head).forEach((o) => rows.push(['=', o[1], o[2]]));
        rows.push(['fold', `${run.length - head - tail} unchanged lines`]);
        run.slice(run.length - tail).forEach((o) => rows.push(['=', o[1], o[2]]));
      } else run.forEach((o) => rows.push(['=', o[1], o[2]]));
      k = e;
      continue;
    }
    const del = [], add = [];
    while (k < ops.length && ops[k][0] !== '=') { (ops[k][0] === '-' ? del : add).push(ops[k][0] === '-' ? ops[k][1] : ops[k][2]); k++; }
    for (let x = 0; x < Math.max(del.length, add.length); x++) rows.push(['~', del[x] ?? null, add[x] ?? null]);
  }
  return rows;
}

function sideBySide(mine, store, heads = ['Yours now', 'App store version']) {
  const ops = diffLines(mine.replace(/\n$/, '').split('\n'), store.replace(/\n$/, '').split('\n'));
  const cell = (text, cls) => h('td.diff-cell', { class: text == null ? 'diff-none' : cls }, text ?? '');
  const rows = sideRows(ops).map((r) => r[0] === 'fold'
    ? h('tr.diff-fold', h('td', { colSpan: 2 }, r[1]))
    : h('tr', cell(r[1], r[0] === '~' ? 'diff-del' : ''), cell(r[2], r[0] === '~' ? 'diff-add' : '')));
  return h('div.diff-wrap', h('table.diff.mono',
    h('thead', h('tr', h('th', heads[0]), h('th', heads[1]))),
    h('tbody', rows)));
}

// The side-by-side dialog for an edited app.
export async function compareDialog({ api, name, onDone }) {
  const path = `/docker/stacks/${encodeURIComponent(name)}/store`;
  const holder = h('div.stack', { 'data-wide': '1' }, h('p.muted', 'Loading'));
  let data = null;
  const loading = api.get(path).then((d) => {
    data = d;
    clear(holder,
      h('p.muted', 'Red lines are in your file only, green lines are in the App store version only. Using the store version keeps your settings and passwords, and backs up your file first, so it can be undone.'),
      sideBySide(d.mine || '', d.store || ''));
  }).catch((e) => clear(holder, h('div.notice.crit', e.message)));
  const done = (r, okMsg) => {
    if (r?.startError) toast(`${okMsg} Restarting it failed: ${r.startError}`, true);
    else toast(r?.restarted ? `${okMsg} Restarting it now.` : okMsg);
    onDone?.();
  };
  const shown = modal(`Store update: ${name}`, holder, [
    { label: 'Close', value: null },
    { label: 'Keep mine', onclick: async () => {
      try { done(await api.post(`${path}/keep`), 'Kept your compose file.'); } catch (e) { toast(e.message, true); return false; }
    } },
    { label: 'Use store version', class: 'primary', onclick: async () => {
      if (!data) return false;
      try { done(await api.post(`${path}/apply`), 'Using the App store version.'); } catch (e) { toast(e.message, true); return false; }
    } },
  ]);
  await loading;
  return shown;
}

// What the last store update changed: the compose file before it next to the one now.
async function changesDialog({ api, name }) {
  const holder = h('div.stack', { 'data-wide': '1' }, h('p.muted', 'Loading'));
  api.get(`/docker/stacks/${encodeURIComponent(name)}/store`).then((d) => clear(holder,
    h('p.muted', 'Red lines were taken out by the update, green lines were added. Your .env kept its values; keys new to the app were added to it.'),
    sideBySide(d.before || '', d.mine || '', ['Before the update', 'Now'])))
    .catch((e) => clear(holder, h('div.notice.crit', e.message)));
  return modal(`What the update changed: ${name}`, holder, [{ label: 'Close', value: true, class: 'primary' }]);
}

// Settings of an installed store app: the answers from the install dialog (ports, folders,
// addresses), changed later without editing files. Saving writes the app again from the
// store's template (the old files are backed up) and restarts it if it's running.
export async function openAppSettings({ api, name, onDone }) {
  const path = `/docker/stacks/${encodeURIComponent(name)}/store/settings`;
  let s;
  try { s = await api.get(path); } catch (e) { toast(e.message, true); return; }
  const inputs = {};
  const field = (o) => {
    const v = s.values[o.id] ?? '';
    const input = o.kind === 'port'
      ? h('input', { type: 'text', value: v, placeholder: 'port or 127.0.0.1:port', spellcheck: false, autocapitalize: 'off' })
      : h('input', { type: 'text', value: v, spellcheck: false, autocapitalize: 'off', required: !!o.required && !o.requiredWhen });
    inputs[o.id] = input;
    const hint = o.kind === 'port' ? 'Port, or address:port to bind only that address (like 127.0.0.1:8222).' : '';
    const help = o.kind === 'folder'
      ? `${o.help ? `${o.help} ` : ''}Changing it doesn't move what's in the old folder.`
      : [o.help, hint].filter(Boolean).join(' ');
    return h('label.field', o.label, input, help ? h('span.faint.field-help', help) : null);
  };
  const basic = s.options.filter((o) => !o.advanced);
  const adv = s.options.filter((o) => o.advanced);
  const err = h('pre.output.error-output.hidden');
  const changed = () => Object.fromEntries(Object.entries(inputs)
    .filter(([k, el]) => el.value.trim() !== String(s.values[k] ?? '')).map(([k, el]) => [k, el.value.trim()]));
  const body = h('div.stack',
    s.options.length ? null : h('p.muted', `${s.name} has nothing to change here.`),
    s.edited ? h('div.notice.warn', 'You changed this app\'s compose file by hand. Saving writes it again from the App store with these settings; your version is backed up in the app\'s folder.') : null,
    basic.length ? h('div.form-grid.catalog-form', basic.map(field)) : null,
    adv.length ? h('details.catalog-advanced', h('summary.muted', 'Advanced'), h('div.form-grid.catalog-form', adv.map(field))) : null,
    h('p.faint', { style: { fontSize: '12.5px', margin: 0 } }, 'Passwords and keys stay as they are. A running app restarts with the new settings.'),
    err);
  const r = await modal(`Settings: ${name}`, body, [
    { label: 'Cancel', value: null },
    { label: 'Save', class: 'primary', onclick: async () => {
      err.classList.add('hidden');
      const c = changed();
      if (!Object.keys(c).length) return { unchanged: true };
      try {
        return await api.post(path, { options: c });
      } catch (e) {
        err.textContent = e.message;
        err.classList.remove('hidden');
        return false;
      }
    } },
  ], { dirty: () => Object.keys(changed()).length > 0 });
  if (!r || r.unchanged) return;
  if (r.startError) toast(`Saved. Restarting it failed: ${r.startError}`, true);
  else toast(r.restarted ? 'Saved. Restarting it with the new settings.' : 'Saved. The new settings are used when it starts.');
  onDone?.();
}
