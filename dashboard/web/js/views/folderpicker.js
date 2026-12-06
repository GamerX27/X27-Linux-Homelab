import { h, clear, icon, modal } from '../ui.js';

// A folder picker for the install dialog: browse the user's home folder or a network share
// on the node (through the Files API), or keep the folder inside the app's own folder.
// Resolves to a path for the option ("./media" or "/var/mnt/nas/movies"), or null.
//   home: the user's home folder on the node (/home/me); mounts: from /storage/mounts.
export async function pickFolder(nodeApi, { title, home, mounts = [], current = '', inside = '' }) {
  // A place is where browsing starts: the home folder or a share (the Files API's ?root=).
  const places = [{ id: '', label: 'Home', base: home, icon: 'home' },
    ...mounts.map((m) => ({ id: m.name, label: m.name, base: m.mountPoint, icon: 'folder', sub: m.cluster ? 'cluster share' : 'network share' }))];
  // Start where the current value points, if it's in one of them.
  let place = places[0], at = '';
  for (const p of [...places].sort((a, b) => b.base.length - a.base.length)) {
    if (current === p.base || current.startsWith(p.base + '/')) { place = p; at = current.slice(p.base.length + 1); break; }
  }
  let chosen = null;

  const placesEl = h('div.fp-places');
  const crumbs = h('nav.crumbs', { 'aria-label': 'Folder' });
  const list = h('div.picker-list.fp-list');
  const err = h('div.error-text');
  const pathEl = h('div.mono.fp-path');
  const newName = h('input', { type: 'text', placeholder: 'New folder name', spellcheck: false, autocapitalize: 'off' });
  const api = (p) => place.id ? `${p}${p.includes('?') ? '&' : '?'}root=${encodeURIComponent(place.id)}` : p;
  const full = () => at ? `${place.base}/${at}` : place.base;
  const join = (a, b) => a ? `${a}/${b}` : b;

  function drawPlaces() {
    clear(placesEl,
      inside ? h('button.fp-place', { type: 'button', class: chosen === inside ? 'active' : '', onclick: () => finish(inside) },
        icon('box', 16), h('div', h('strong', 'Inside the app'), h('div.faint', inside))) : null,
      places.map((p) => h('button.fp-place', { type: 'button', class: p === place ? 'active' : '', onclick: () => { place = p; go(''); } },
        icon(p.icon, 16), h('div', h('strong', p.label), h('div.faint', p.sub || p.base)))));
  }

  async function go(p) {
    err.textContent = '';
    try {
      const r = await nodeApi.get(api(`/files/list?path=${encodeURIComponent(p)}`));
      at = p;
      const parts = at ? at.split('/') : [];
      clear(crumbs, h('button.crumb', { type: 'button', onclick: () => go('') }, place.label),
        parts.map((x, i) => [h('span.crumb-sep', { 'aria-hidden': 'true' }, icon('chevron-right', 14)),
          i === parts.length - 1 ? h('strong.crumb-here', x) : h('button.crumb', { type: 'button', onclick: () => go(parts.slice(0, i + 1).join('/')) }, x)]));
      const dirs = (r.entries || []).filter((e) => (e.type === 'dir' || e.linkDir) && !e.name.startsWith('.'))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
      clear(list,
        at ? h('button.picker-row', { type: 'button', onclick: () => go(at.split('/').slice(0, -1).join('/')) }, icon('arrow-up', 15), 'Up') : null,
        dirs.length ? dirs.map((e) => h('button.picker-row', { type: 'button', onclick: () => go(join(at, e.name)) },
          h('span.file-icon.kind-folder', icon('folder', 15)), e.name)) : h('div.faint.picker-empty', 'No folders inside.'));
    } catch (e) {
      err.textContent = e.message;
      clear(list);
    }
    pathEl.textContent = full();
    drawPlaces();
  }

  async function mkdir() {
    const n = newName.value.trim();
    if (!n) { newName.focus(); return; }
    try {
      await nodeApi.post(api('/files/mkdir'), { path: join(at, n) });
      newName.value = '';
      await go(join(at, n));
    } catch (e) { err.textContent = e.message; }
  }
  newName.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); mkdir(); } });

  const body = h('div.stack', { 'data-wide': '1' },
    h('div.fp',
      placesEl,
      h('div.stack.fp-main', crumbs, list,
        h('div.input-row', newName, h('button.btn', { type: 'button', onclick: mkdir }, icon('plus', 14), 'New folder')),
        err)),
    h('div.row.fp-foot', h('span.faint', 'Selected:'), pathEl));
  // Picking "Inside the app" closes the dialog the way the primary button does.
  function finish(v) { chosen = v; body.closest('.modal')?.querySelector('.actions .btn.primary')?.click(); }
  go(at);
  const v = await modal(title, body, [
    { label: 'Cancel', value: null },
    { label: 'Use this folder', class: 'primary', onclick: () => chosen ?? full() },
  ]);
  return v || null;
}
