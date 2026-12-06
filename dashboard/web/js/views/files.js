import { h, clear, bytes, modal, confirmAction, toast, icon, menu, menuButton, openMenuAt, codeArea, modalOpen, menuOpen, progressBar } from '../ui.js';
import { csrfToken } from '../api.js';

// The logged-in user's home folder, or a network share's folder (?root=<share>, from the
// Storage page). Everything runs on the node as that user, so the same files are readable and
// writable as over SSH.

const join = (dir, name) => (dir ? `${dir}/${name}` : name);
const parent = (p) => p.split('/').slice(0, -1).join('/');
const isDirEntry = (e) => e.type === 'dir' || e.linkDir;

const PREVIEW = [
  [/\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i, 'image'],
  [/\.(mp4|webm)$/i, 'video'],
  [/\.(mp3|ogg|wav|flac|m4a)$/i, 'audio'],
  [/\.pdf$/i, 'pdf'],
];
const previewKind = (name) => PREVIEW.find(([re]) => re.test(name))?.[1] || null;
// Same list as files.ArchiveExts; a plain .gz/.bz2 unpacks to one file, not a folder.
const ARCHIVE = /\.(tar\.(gz|bz2|xz|zst)|tgz|tbz2?|txz|tzst|tar|zip|7z|rar|gz|bz2)$/i;
const SINGLE = /(?<!\.tar)\.(gz|bz2)$/i;
const archiveStem = (name) => name.replace(ARCHIVE, '') || name;
const FORMATS = [
  ['zip', '.zip', 'Opens anywhere, including Windows and macOS.'],
  ['tar.gz', '.tar.gz', 'Keeps Linux permissions and links. Opens on Linux and macOS.'],
  ['tar.zst', '.tar.zst', 'Like tar.gz, but faster and smaller. Best for big folders and backups.'],
];
const CONFLICTS = [['keep', 'Keep both (the new one gets a number)'], ['skip', 'Skip them, keep what\'s there'], ['overwrite', 'Replace them']];

// "about 3 min left" from how fast a job went since the last poll.
function eta(left, rate) {
  if (!(rate > 0) || !(left > 0)) return '';
  const s = left / rate;
  if (s < 60) return 'less than a minute left';
  if (s < 3600) return `about ${Math.round(s / 60)} min left`;
  return `about ${(s / 3600).toFixed(1)} h left`;
}

// What a file is, for its icon and colour.
const CODE = /\.(ya?ml|json|toml|sh|bash|zsh|fish|py|js|mjs|ts|go|rs|c|h|cpp|java|rb|php|lua|html?|css|xml|sql|conf|ini|env|service|timer|mount|socket|nix|lock)$/i;
const TEXT = /\.(txt|md|log|csv|cfg|nfo|rst)$/i;
function fileKind(e) {
  if (isDirEntry(e)) return 'folder';
  if (e.type === 'link') return 'link';
  if (ARCHIVE.test(e.name)) return 'archive';
  const p = previewKind(e.name);
  if (p) return p === 'pdf' ? 'pdf' : p;
  if (CODE.test(e.name) || /^(Dockerfile|Makefile|Containerfile)$/.test(e.name)) return 'code';
  if (TEXT.test(e.name) || e.name.startsWith('.')) return 'text';
  return 'file';
}
const KIND_ICON = { folder: 'folder', link: 'link', archive: 'archive', image: 'image', video: 'film', audio: 'music',
  pdf: 'pdf', code: 'file-code', text: 'file-text', file: 'file' };
const fileIcon = (e, size = 18) => { const k = fileKind(e); return h(`span.file-icon.kind-${k}`, { 'aria-hidden': 'true' }, icon(KIND_ICON[k], size)); };

// Images small enough to show as thumbnails (the browser loads the image itself).
const THUMB_MAX = 15 << 20;
// Thumbnail <img>s by node, place, path, change time and size, so redraws reuse them
// instead of loading them again.
const thumbs = new Map();
function thumbFor(api, place, path, e, size) {
  const key = `${place}|${path}|${e.modTime}|${size}`;
  let img = thumbs.get(key);
  if (!img) {
    img = h('img.thumb', { alt: '', loading: 'lazy', decoding: 'async', draggable: false,
      src: api.url(`/files/download?inline=1&v=${e.modTime}&path=${encodeURIComponent(path)}`) });
    img.addEventListener('error', () => img.classList.add('broken'));
    thumbs.set(key, img);
    if (thumbs.size > 400) thumbs.delete(thumbs.keys().next().value);
  }
  return img;
}

// Folders pinned to the sidebar, per node: [{ root, path }].
const pinsKey = (nodeId) => `files-pins:${nodeId}`;
function loadPins(nodeId) { try { return JSON.parse(localStorage.getItem(pinsKey(nodeId)) || '[]'); } catch { return []; } }
function savePins(nodeId, pins) { try { localStorage.setItem(pinsKey(nodeId), JSON.stringify(pins)); } catch {} }

// Cut or copied items, for paste in another folder: { node, root, dir, names, cut }.
// Kept while the page is open, across folders and tabs.
let clip = null;
// What's being dragged inside the list (dragover can't read the drag's data).
let dragging = null;
const DRAG_TYPE = 'application/x-dashboard-files';

function fmtTime(unix) {
  return unix ? new Date(unix * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
}

// "notes.txt" -> ["notes", ".txt"]; folders and dotfiles have no extension.
function splitExt(name, dir) {
  const i = name.lastIndexOf('.');
  return dir || i <= 0 ? [name, ''] : [name.slice(0, i), name.slice(i)];
}

// "-rwxr-xr-x" -> 0o755
function modeBits(s) {
  const p = (s || '').slice(-9);
  let m = 0;
  for (let i = 0; i < 9; i++) if (p[i] && p[i] !== '-' && p[i] !== 'S' && p[i] !== 'T') m |= 1 << (8 - i);
  return m;
}

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// Remember where the user was per node while the page is open.
const lastDir = new Map();

// The node's API with ?root=<share> on every call, so the whole view works in that share.
function withRoot(api, root) {
  if (!root) return api;
  const add = (p) => `${p}${p.includes('?') ? '&' : '?'}root=${encodeURIComponent(root)}`;
  return { ...api, get: (p) => api.get(add(p)), post: (p, b) => api.post(add(p), b), url: (p) => api.url(add(p)) };
}

export function renderFiles(el, { api: nodeApi, node, query, filesURL }) {
  // Where this view lives in the address: the node's Files tab by default, or the hub's
  // #/files?node=<id> when rendered from the sidebar. Takes the query string, '?' included.
  const baseURL = filesURL || ((q) => `#/n/${encodeURIComponent(node.id)}/files/files${q}`);
  const root = query?.get('root') || '';
  const api = withRoot(nodeApi, root);
  const place = `${node.id}:${root}`;
  const topLabel = root || 'Home';
  const topIcon = () => icon(root ? 'drive' : 'home', 15);
  const prefix = root ? `/var/mnt/${root}/` : '~/';
  let dir = query?.get('path') ?? lastDir.get(place) ?? '';
  // A share mounted read-only: the node refuses every change, so the actions that would make
  // one are grayed out (RO is their tooltip) and files open for viewing only.
  let readOnly = false;
  // The folder paths are relative to on the node (home, or /var/mnt/<share>), from the list.
  let base = '';
  const fullPath = (p) => (p ? `${base}/${p}` : base);
  const copyPath = async (p) => {
    try { await navigator.clipboard.writeText(fullPath(p)); toast(`Copied ${fullPath(p)}`); }
    catch { toast("Couldn't copy", true); }
  };
  const RO = 'This share is read-only';
  const touch = matchMedia('(pointer: coarse)').matches;
  let entries = [];
  let showHidden = false;
  let loading = 0;
  let stopped = false;
  let shares = [];
  let pins = loadPins(node.id);
  const selected = new Set();
  let cursor = null, anchor = null; // the keyboard's item, and where a Shift range starts
  let sort = { key: 'name', desc: false };
  let view = 'list';
  try { sort = { ...sort, ...JSON.parse(localStorage.getItem('files-sort') || '{}') }; } catch {}
  try { view = localStorage.getItem('files-view') === 'grid' ? 'grid' : 'list'; } catch {}

  const crumbs = h('nav.crumbs', { 'aria-label': 'Folder' });
  const filter = h('input.filter-input', { type: 'search', placeholder: 'Filter…', 'aria-label': 'Filter', oninput: () => {
    const q = filter.value.trim().toLowerCase();
    for (const n of selected) if (q && !n.toLowerCase().includes(q)) selected.delete(n);
    drawList();
  } });
  const fileInput = h('input', { type: 'file', multiple: true, class: 'hidden',
    onchange: () => { upload([...fileInput.files].map((file) => ({ file, sub: '' }))); fileInput.value = ''; } });
  const tools = h('div.row.files-tools');
  const listBox = h('div.card.files-card', { tabindex: '-1' });
  const uploads = h('div.uploads');
  const jobsEl = h('div.uploads.file-jobs', { 'aria-live': 'polite' });
  const sidebar = h('nav.files-places', { 'aria-label': 'Places' });

  clear(el, h('div.files-layout',
    sidebar,
    h('div.files-main',
      // The path on its own row and the toolbar on one fixed-height row below, so the list
      // doesn't move when selecting swaps the toolbar for the selection bar.
      h('div.files-bar', crumbs, fileInput),
      tools,
      jobsEl,
      uploads,
      listBox)));

  nodeApi.get('/storage/mounts').then((r) => {
    if (stopped) return;
    shares = (r.mounts || []).map((m) => ({ name: m.name, readOnly: !!m.readOnly }));
    if (root && shares.find((m) => m.name === root)?.readOnly) readOnly = true;
    drawSidebar();
    drawCrumbs();
    drawList();
  }).catch(() => {});

  // ---- Places: Home, the node's network shares, and pinned folders --------------------

  const placeURL = (r, p = '') => {
    const q = new URLSearchParams();
    if (r) q.set('root', r);
    if (p) q.set('path', p);
    return baseURL(q.size ? `?${q}` : '');
  };
  const goPlace = (r, p = '') => { if (r === root) load(p); else location.hash = placeURL(r, p); };

  function drawSidebar() {
    const item = (r, p, ic, label, extra = {}) => {
      const here = r === root && (extra.pin ? p === dir : true);
      const a = h('a.place', { href: placeURL(r, p), class: here ? 'active' : '', title: extra.title || label,
        onclick: (ev) => { if (r === root) { ev.preventDefault(); load(p); } } },
      icon(ic, 16), h('span.place-name', label), extra.badge || null, extra.after || null);
      // Same place: a drop target for moving files there.
      if (r === root && !readOnly) dropTarget(a, () => p);
      return a;
    };
    const myPins = pins.filter((x) => x.root === '' || shares.some((s) => s.name === x.root));
    // With no shares and no pins it would only say Home: leave the room to the files.
    el.querySelector('.files-layout')?.classList.toggle('no-places', !shares.length && !myPins.length);
    clear(sidebar,
      h('div.place-label', 'Places'),
      item('', '', 'home', 'Home'),
      shares.map((s) => item(s.name, '', 'drive', s.name, { title: `/var/mnt/${s.name}${s.readOnly ? ' (read-only)' : ''}`,
        badge: s.readOnly ? h('span.place-ro', { title: 'Read-only' }, 'ro') : null })),
      myPins.length ? h('div.place-label', 'Pinned') : null,
      myPins.map((x) => item(x.root, x.path, 'folder', x.path.split('/').pop() || x.root || 'Home', {
        pin: true, title: `${x.root ? `/var/mnt/${x.root}/` : '~/'}${x.path}`,
        after: h('button.place-unpin', { type: 'button', title: 'Unpin', 'aria-label': `Unpin ${x.path}`,
          onclick: (ev) => { ev.preventDefault(); ev.stopPropagation(); unpin(x.root, x.path); } }, icon('x', 13)),
      })));
  }
  const isPinned = (p) => pins.some((x) => x.root === root && x.path === p);
  function pin(p) {
    if (!isPinned(p)) { pins = [...pins, { root, path: p }]; savePins(node.id, pins); toast(`Pinned ${p.split('/').pop()} to the sidebar.`); }
    drawSidebar();
  }
  function unpin(r, p) {
    pins = pins.filter((x) => !(x.root === r && x.path === p));
    savePins(node.id, pins);
    drawSidebar();
  }

  // ---- Drag to move ---------------------------------------------------------------------
  // Items from this list dragged onto a folder, a breadcrumb or a place in the same root move
  // there (Ctrl or Alt copies). Files dragged in from the desktop still upload.

  function dropTarget(elx, pathOf) {
    elx.addEventListener('dragover', (e) => {
      if (!dragging || readOnly || !e.dataTransfer?.types.includes(DRAG_TYPE)) return;
      const to = pathOf();
      if (to === dir && !dragging.names.length) return;
      if (dragging.names.some((n) => join(dir, n) === to)) return; // not into itself
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = e.ctrlKey || e.altKey ? 'copy' : 'move';
      elx.classList.add('drop-target');
    });
    elx.addEventListener('dragleave', (e) => { if (!elx.contains(e.relatedTarget)) elx.classList.remove('drop-target'); });
    elx.addEventListener('drop', (e) => {
      if (!dragging || !e.dataTransfer?.types.includes(DRAG_TYPE)) return;
      e.preventDefault();
      e.stopPropagation();
      elx.classList.remove('drop-target');
      const names = dragging.names;
      dragging = null;
      transfer(names, pathOf(), e.ctrlKey || e.altKey);
    });
  }

  // Moves (or copies) items of this folder into another folder of the same root.
  async function transfer(names, to, copy) {
    if (readOnly) { toast(`${RO}.`, true); return; }
    if (!copy && to === dir) return;
    const what = names.length === 1 ? names[0] : plural(names.length, 'item');
    const paths = names.map((n) => join(dir, n));
    if (copy && to === dir) {
      for (const n of names) { const e = entries.find((x) => x.name === n); if (e) await duplicate(e, false); }
      load();
      return;
    }
    const r = await op(copy ? '/files/copy' : '/files/move', { paths, to }, `${copy ? 'Copied' : 'Moved'} ${what} to ${where(to)}.`);
    if (r) { if (!copy) for (const n of names) selected.delete(n); load(); }
  }

  // ---- Cut, copy and paste --------------------------------------------------------------

  const clipHere = () => clip && clip.node === node.id;
  function toClip(names, cut) {
    if (!names.length) return;
    if (cut && readOnly) { toast(`${RO}; nothing can be moved out of it.`, true); return; }
    clip = { node: node.id, root, dir, names: [...names], cut };
    toast(`${cut ? 'Cut' : 'Copied'} ${names.length === 1 ? names[0] : plural(names.length, 'item')}. Paste in another folder with Ctrl+V.`);
    drawList();
  }
  async function paste(to = dir) {
    if (!clipHere()) return;
    if (readOnly) { toast(`${RO}; nothing can be pasted into it.`, true); return; }
    if (clip.root !== root) {
      toast(`Copying between ${clip.root || 'Home'} and ${root || 'Home'} isn't possible here yet: paste into a folder of ${clip.root || 'Home'}.`, true);
      return;
    }
    const c = clip;
    if (c.cut && c.dir === to) { toast('They are already in this folder.', true); return; }
    const what = c.names.length === 1 ? c.names[0] : plural(c.names.length, 'item');
    const paths = c.names.map((n) => join(c.dir, n));
    if (!c.cut && c.dir === to) {
      for (const n of c.names) { const e = entries.find((x) => x.name === n); if (e) await duplicate(e, false); }
      load();
      return;
    }
    if (await op(c.cut ? '/files/move' : '/files/copy', { paths, to }, `${c.cut ? 'Moved' : 'Copied'} ${what} to ${where(to)}.`)) {
      if (c.cut) clip = null;
      load();
    }
  }

  // Drag and drop files or folders anywhere on the list to upload them into the current folder.
  listBox.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types.includes('Files') && !e.dataTransfer.types.includes(DRAG_TYPE)) { e.preventDefault(); listBox.classList.add('drop'); }
  });
  listBox.addEventListener('dragleave', (e) => { if (!listBox.contains(e.relatedTarget)) listBox.classList.remove('drop'); });
  listBox.addEventListener('drop', async (e) => {
    if (e.dataTransfer?.types.includes(DRAG_TYPE)) { e.preventDefault(); return; }
    e.preventDefault();
    listBox.classList.remove('drop');
    if (readOnly) { toast(`${RO}; nothing can be uploaded to it.`, true); return; }
    // Entries have to be taken during the event; reading them can happen later.
    const items = [...(e.dataTransfer?.items || [])].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
    if (!items.length) {
      const fs = [...(e.dataTransfer?.files || [])];
      if (fs.length) upload(fs.map((file) => ({ file, sub: '' })));
      return;
    }
    const out = [], emptyDirs = [];
    try {
      for (const it of items) await walkEntry(it, '', out, emptyDirs);
    } catch (err) { toast(`Couldn't read the dropped files: ${err.message || err}`, true); return; }
    if (out.length || emptyDirs.length) upload(out, emptyDirs);
  });

  async function walkEntry(entry, prefixPath, out, emptyDirs) {
    if (entry.isFile) {
      out.push({ file: await new Promise((res, rej) => entry.file(res, rej)), sub: prefixPath });
      return;
    }
    if (!entry.isDirectory) return;
    const sub = join(prefixPath, entry.name);
    const reader = entry.createReader();
    let any = false, batch;
    do {
      batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      for (const c of batch) { any = true; await walkEntry(c, sub, out, emptyDirs); }
    } while (batch.length);
    if (!any) emptyDirs.push(sub);
  }

  // ---- Selecting with the mouse ---------------------------------------------------------

  const itemEl = (t) => t?.closest?.('[data-name]');
  const entryOf = (name) => entries.find((x) => x.name === name);
  listBox.addEventListener('click', (ev) => {
    const it = itemEl(ev.target);
    if (ev.target.closest('.icon-btn, input[type=checkbox], .up-row, .sort-btn, a, button:not(.file-hit)')) return;
    if (!it) { if (selected.size && !ev.target.closest('thead')) { selected.clear(); applySelection(); } return; }
    const name = it.dataset.name;
    if (touch && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey) { openItem(entryOf(name)); return; }
    if (ev.shiftKey && anchor) selectRange(anchor, name, ev.ctrlKey || ev.metaKey);
    else if (ev.ctrlKey || ev.metaKey) { selected.has(name) ? selected.delete(name) : selected.add(name); anchor = name; }
    else { selected.clear(); selected.add(name); anchor = name; }
    cursor = name;
    applySelection();
    listBox.focus({ preventScroll: true });
  });
  listBox.addEventListener('dblclick', (ev) => {
    const it = itemEl(ev.target);
    if (!it || touch || ev.target.closest('.icon-btn, input[type=checkbox]')) return;
    openItem(entryOf(it.dataset.name));
  });
  listBox.addEventListener('contextmenu', (ev) => {
    if (ev.target.closest('input, textarea')) return;
    ev.preventDefault();
    const it = itemEl(ev.target);
    if (!it) { openMenuAt(backgroundMenu(), ev.clientX, ev.clientY, 'Folder actions'); return; }
    const name = it.dataset.name;
    if (!selected.has(name)) { selected.clear(); selected.add(name); anchor = cursor = name; applySelection(); }
    openMenuAt(selected.size > 1 ? selectionMenu() : itemMenu(entryOf(name)), ev.clientX, ev.clientY);
  });
  // A drag starts from an item: the selection if it's in it, otherwise just that item.
  listBox.addEventListener('dragstart', (ev) => {
    const it = itemEl(ev.target);
    if (!it || readOnly) { if (it) ev.preventDefault(); return; }
    const name = it.dataset.name;
    const names = selected.has(name) ? [...selected] : [name];
    dragging = { names };
    ev.dataTransfer.effectAllowed = 'copyMove';
    ev.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ node: node.id, root, dir, names }));
    ev.dataTransfer.setData('text/plain', names.map((n) => fullPath(join(dir, n))).join('\n'));
    // A small label to drag instead of the whole row: the item's icon and name, or a count.
    const first = entryOf(names[0]);
    const chip = h('div.drag-chip', first ? fileIcon(first, 16) : null,
      h('span', names.length === 1 ? names[0] : plural(names.length, 'item')));
    document.body.append(chip);
    ev.dataTransfer.setDragImage(chip, 14, 14);
    setTimeout(() => chip.remove(), 0);
  });
  listBox.addEventListener('dragend', () => { dragging = null; listBox.querySelectorAll('.drop-target').forEach((x) => x.classList.remove('drop-target')); });

  function selectRange(from, to, add) {
    const names = visible().map((e) => e.name);
    const a = names.indexOf(from), b = names.indexOf(to);
    if (a < 0 || b < 0) { selected.add(to); return; }
    if (!add) selected.clear();
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) selected.add(names[i]);
  }

  // ---- The keyboard ---------------------------------------------------------------------
  // Arrows move (Shift extends), Enter opens, Backspace goes up, F2 renames, Delete deletes,
  // Ctrl+A selects all, Ctrl+C / X / V copy, cut and paste, Esc clears. Not while typing.
  const onKey = (e) => {
    if (modalOpen() || menuOpen() || !el.isConnected) return;
    if (document.activeElement?.matches?.('textarea, select, input:not([type=checkbox])')) return;
    const mod = e.ctrlKey || e.metaKey;
    const names = visible().map((x) => x.name);
    const move = (to) => {
      if (!names.length) return;
      const n = names[Math.max(0, Math.min(names.length - 1, to))];
      if (e.shiftKey) { anchor ??= cursor ?? n; selectRange(anchor, n, false); }
      else { selected.clear(); selected.add(n); anchor = n; }
      cursor = n;
      applySelection();
      listBox.querySelector(`[data-name="${CSS.escape(n)}"]`)?.scrollIntoView({ block: 'nearest' });
    };
    const at = cursor ? names.indexOf(cursor) : -1;
    const cols = view === 'grid' ? gridColumns() : 1;
    const k = e.key;
    if (k === 'ArrowDown') { e.preventDefault(); move(at < 0 ? 0 : at + cols); }
    else if (k === 'ArrowUp' && e.altKey) { e.preventDefault(); if (dir) load(parent(dir)); }
    else if (k === 'ArrowUp') { e.preventDefault(); move(at < 0 ? 0 : at - cols); }
    else if (k === 'ArrowRight' && view === 'grid') { e.preventDefault(); move(at + 1); }
    else if (k === 'ArrowLeft' && view === 'grid') { e.preventDefault(); move(Math.max(0, at - 1)); }
    else if (k === 'Home' && names.length) { e.preventDefault(); move(0); }
    else if (k === 'End' && names.length) { e.preventDefault(); move(names.length - 1); }
    else if (k === 'Enter' && (cursor || selected.size === 1)) { e.preventDefault(); openItem(entryOf(cursor || [...selected][0])); }
    else if (k === 'Backspace' && dir) { e.preventDefault(); load(parent(dir)); }
    else if (k === 'F2' && selected.size === 1 && !readOnly) { e.preventDefault(); rename(entryOf([...selected][0])); }
    else if (k === 'Delete' && selected.size) { e.preventDefault(); if (!readOnly) delSelected(); }
    else if (k === 'Escape' && selected.size) { selected.clear(); applySelection(); }
    else if (mod && k.toLowerCase() === 'a') { e.preventDefault(); names.forEach((n) => selected.add(n)); applySelection(); }
    else if (mod && (k.toLowerCase() === 'c' || k.toLowerCase() === 'x') && selected.size && !String(getSelection())) {
      e.preventDefault(); toClip([...selected], k.toLowerCase() === 'x');
    } else if (mod && k.toLowerCase() === 'v' && clipHere()) { e.preventDefault(); paste(); }
  };
  document.addEventListener('keydown', onKey);
  function gridColumns() {
    const tiles = [...listBox.querySelectorAll('.file-tile')];
    if (tiles.length < 2) return 1;
    const top = tiles[0].offsetTop;
    const n = tiles.findIndex((t) => t.offsetTop !== top);
    return n < 0 ? tiles.length : n;
  }

  async function load(to = dir) {
    const n = ++loading;
    try {
      const r = await api.get(`/files/list?path=${encodeURIComponent(to)}`);
      if (n !== loading || stopped) return;
      if (to !== dir) { selected.clear(); filter.value = ''; cursor = anchor = null; }
      dir = to;
      lastDir.set(place, dir);
      entries = r.entries || [];
      base = r.home || base;
      pruneSelection();
      syncURL();
      drawCrumbs();
      drawSidebar();
      drawList();
    } catch (e) {
      if (n !== loading || stopped) return;
      if (to !== dir) { toast(e.message, true); return; }
      drawCrumbs();
      drawTools();
      clear(listBox, h('div.notice.warn', e.message, dir ? [' ', h('button.link-btn', { onclick: () => load('') }, root ? 'Go to the top' : 'Go home')] : null));
    }
  }

  // Keep the folder in the address so a reload or a shared link lands here. replaceState
  // doesn't fire hashchange, so the view isn't rebuilt. In the hub the address must match the
  // hub's path exactly (the shares section shares the prefix); on a node tab any address under
  // the tab's does, except the shares sub-tab's.
  function syncURL() {
    const here = filesURL ? baseURL('').split('?')[0] : `#/n/${encodeURIComponent(node.id)}/files`;
    const okHere = filesURL ? location.hash.split('?')[0] === here
      : location.hash.startsWith(here) && !location.hash.startsWith(`${here}/shares`);
    if (!okHere) return;
    history.replaceState(null, '', placeURL(root, dir));
  }

  function pruneSelection() {
    const names = new Set(entries.filter((e) => showHidden || !e.name.startsWith('.')).map((e) => e.name));
    for (const n of selected) if (!names.has(n)) selected.delete(n);
    if (cursor && !names.has(cursor)) cursor = null;
  }

  function drawCrumbs() {
    const parts = dir ? dir.split('/') : [];
    const crumb = (label, p, ic) => {
      const b = h('button.crumb', { type: 'button', onclick: () => load(p) }, ic || null, label);
      if (!readOnly) dropTarget(b, () => p);
      return b;
    };
    const sep = () => h('span.crumb-sep', { 'aria-hidden': 'true' }, icon('chevron-right', 14));
    clear(crumbs,
      parts.length ? crumb(topLabel, '', topIcon()) : h('strong.crumb-here', topIcon(), topLabel),
      parts.map((p, i) => [sep(),
        i === parts.length - 1 ? h('strong.crumb-here', p) : crumb(p, parts.slice(0, i + 1).join('/'))]),
      base ? h('button.btn.small.ghost.icon-only.copy-path', { onclick: () => copyPath(dir), title: `Copy ${fullPath(dir)}`, 'aria-label': 'Copy path' }, icon('copy', 14)) : null,
      readOnly ? h('span.badge.warn.ro-badge', { title: 'Mounted read-only: nothing on this node can change these files' }, 'read-only') : null);
  }

  const roBtn = (attrs) => ({ ...attrs, disabled: readOnly || attrs.disabled, title: readOnly ? RO : attrs.title });
  function drawTools() {
    if (selected.size) {
      const names = [...selected];
      clear(tools,
        h('strong.sel-count', `${selected.size} selected`),
        h('button.btn', { onclick: () => download(names.map((n) => join(dir, n))) }, icon('download', 15), selected.size > 1 ? 'Download .zip' : 'Download'),
        h('button.btn', roBtn({ onclick: () => copyTo(names) }), icon('copy', 15), 'Copy to…'),
        h('button.btn', roBtn({ onclick: () => moveTo(names) }), icon('move', 15), 'Move to…'),
        h('button.btn', roBtn({ onclick: () => compress(names) }), icon('archive', 15), 'Compress…'),
        h('button.btn.danger', roBtn({ onclick: delSelected }), icon('trash', 15), 'Delete…'),
        h('button.btn.ghost.icon-only', { onclick: () => { selected.clear(); applySelection(); }, title: 'Clear selection (Esc)', 'aria-label': 'Clear selection' }, icon('x', 16)));
      return;
    }
    const viewBtn = (v, ic, label) => h('button.seg-btn.icon-seg', { type: 'button', class: view === v ? 'active' : '', 'aria-pressed': String(view === v),
      title: label, 'aria-label': label, onclick: () => { view = v; try { localStorage.setItem('files-view', v); } catch {} drawList(); } }, icon(ic, 16));
    const canPaste = clipHere() && !readOnly;
    clear(tools, filter,
      h('div.seg', viewBtn('list', 'list', 'List'), viewBtn('grid', 'grid', 'Grid')),
      h('button.btn.icon-only', { onclick: () => { showHidden = !showHidden; pruneSelection(); drawList(); }, 'aria-pressed': String(showHidden),
        class: showHidden ? 'on' : '', title: showHidden ? 'Hide hidden files' : 'Show hidden files', 'aria-label': 'Hidden files' }, icon(showHidden ? 'eye' : 'eye-off', 16)),
      h('button.btn.icon-only', { onclick: () => load(), title: 'Refresh', 'aria-label': 'Refresh' }, icon('refresh', 15)),
      canPaste ? h('button.btn', { onclick: () => paste(), title: `Paste (Ctrl+V): ${clip.names.join(', ')}` }, icon('clipboard', 15), `Paste ${clip.names.length}`) : null,
      menuButton([icon('plus', 15), 'New'], [
        { label: 'Folder…', icon: 'folder-plus', onclick: newFolder },
        { label: 'File…', icon: 'file-plus', onclick: newFile },
      ], { label: 'New' }),
      h('button.btn.primary', roBtn({ onclick: () => fileInput.click() }), icon('upload', 15), 'Upload'));
    // The New menu has nothing to offer in a read-only share.
    if (readOnly) tools.querySelector('[aria-haspopup]')?.setAttribute('disabled', '');
  }

  function visible() {
    const q = filter.value.trim().toLowerCase();
    const shown = entries.filter((e) => (showHidden || !e.name.startsWith('.')) && (!q || e.name.toLowerCase().includes(q)));
    const cmpName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    const cmp = { name: cmpName, size: (a, b) => a.size - b.size || cmpName(a, b), modTime: (a, b) => a.modTime - b.modTime || cmpName(a, b) }[sort.key] || cmpName;
    return shown.sort((a, b) => {
      const da = isDirEntry(a), db = isDirEntry(b);
      if (da !== db) return da ? -1 : 1;
      const c = da && sort.key === 'size' ? cmpName(a, b) : cmp(a, b);
      return sort.desc ? -c : c;
    });
  }

  function sortHead(key, label, cls = '') {
    const on = sort.key === key;
    return h('th', { class: cls, 'aria-sort': on ? (sort.desc ? 'descending' : 'ascending') : 'none' },
      h('button.sort-btn', { class: on ? 'on' : '', onclick: () => {
        sort = { key, desc: on ? !sort.desc : false };
        localStorage.setItem('files-sort', JSON.stringify(sort));
        drawList();
      } }, label, on ? icon(sort.desc ? 'arrow-down' : 'arrow-up', 13) : null));
  }

  // What opening an item does: a folder opens, media previews, an archive shows its
  // contents, anything else opens in the editor.
  function openItem(e) {
    if (!e) return;
    const path = join(dir, e.name);
    if (isDirEntry(e)) load(path);
    else if (previewKind(e.name)) preview(e);
    else if (ARCHIVE.test(e.name)) extract(e);
    else edit(path);
  }

  const RO_OFF = () => readOnly && RO;
  function itemMenu(e) {
    if (!e) return [];
    const isDir = isDirEntry(e);
    const path = join(dir, e.name);
    const kind = !isDir && previewKind(e.name);
    const isArchive = !isDir && ARCHIVE.test(e.name);
    return [
      { label: isDir ? 'Open' : kind ? 'Preview' : isArchive ? 'Show contents' : readOnly ? 'View' : 'Edit', icon: isDir ? 'folder' : kind ? 'eye' : isArchive ? 'archive' : 'pencil', onclick: () => openItem(e) },
      { label: readOnly ? 'View as text' : 'Edit as text', icon: 'file-text', onclick: () => edit(path), hidden: isDir || !kind },
      { label: isDir ? 'Download as .tar.gz' : 'Download', icon: 'download', onclick: () => download([path]) },
      { label: 'Copy path', icon: 'link', onclick: () => copyPath(path) },
      { label: isPinned(path) ? 'Unpin from sidebar' : 'Pin to sidebar', icon: 'pin', hidden: !isDir, onclick: () => (isPinned(path) ? unpin(root, path) : pin(path)) },
      { sep: true },
      { label: 'Cut', icon: 'scissors', onclick: () => toClip([e.name], true), disabled: RO_OFF() },
      { label: 'Copy', icon: 'copy', onclick: () => toClip([e.name], false) },
      { label: `Paste into ${e.name}`, icon: 'clipboard', hidden: !isDir || !clipHere(), disabled: RO_OFF(), onclick: () => paste(path) },
      { sep: true },
      { label: 'Rename…', icon: 'pencil', onclick: () => rename(e), disabled: RO_OFF() },
      { label: 'Duplicate', icon: 'copy', onclick: () => duplicate(e), disabled: RO_OFF() },
      { label: 'Copy to…', onclick: () => copyTo([e.name]), disabled: RO_OFF() },
      { label: 'Move to…', icon: 'move', onclick: () => moveTo([e.name]), disabled: RO_OFF() },
      { label: 'Compress…', icon: 'archive', onclick: () => compress([e.name]), disabled: RO_OFF() },
      { label: 'Extract…', icon: 'archive', onclick: () => extract(e), hidden: !isArchive, disabled: RO_OFF() },
      { label: 'Permissions…', onclick: () => perms(e), hidden: e.type === 'link', disabled: RO_OFF() },
      { sep: true },
      { label: 'Delete…', icon: 'trash', danger: true, onclick: () => del(e), disabled: RO_OFF() },
    ];
  }
  function selectionMenu() {
    const names = [...selected];
    return [
      { label: `Download ${plural(names.length, 'item')} as .zip`, icon: 'download', onclick: () => download(names.map((n) => join(dir, n))) },
      { sep: true },
      { label: 'Cut', icon: 'scissors', onclick: () => toClip(names, true), disabled: RO_OFF() },
      { label: 'Copy', icon: 'copy', onclick: () => toClip(names, false) },
      { sep: true },
      { label: 'Copy to…', onclick: () => copyTo(names), disabled: RO_OFF() },
      { label: 'Move to…', icon: 'move', onclick: () => moveTo(names), disabled: RO_OFF() },
      { label: 'Compress…', icon: 'archive', onclick: () => compress(names), disabled: RO_OFF() },
      { sep: true },
      { label: `Delete ${plural(names.length, 'item')}…`, icon: 'trash', danger: true, onclick: delSelected, disabled: RO_OFF() },
    ];
  }
  function backgroundMenu() {
    return [
      { label: 'New folder…', icon: 'folder-plus', onclick: newFolder, disabled: RO_OFF() },
      { label: 'New file…', icon: 'file-plus', onclick: newFile, disabled: RO_OFF() },
      { label: 'Upload…', icon: 'upload', onclick: () => fileInput.click(), disabled: RO_OFF() },
      { label: clipHere() ? `Paste ${plural(clip.names.length, 'item')}` : 'Paste', icon: 'clipboard', disabled: !clipHere() || RO_OFF(), onclick: () => paste() },
      { sep: true },
      { label: 'Select all', onclick: () => { visible().forEach((e) => selected.add(e.name)); applySelection(); } },
      { label: 'Copy path', icon: 'link', onclick: () => copyPath(dir) },
      { label: isPinned(dir) ? 'Unpin from sidebar' : 'Pin this folder', icon: 'pin', hidden: !dir, onclick: () => (isPinned(dir) ? unpin(root, dir) : pin(dir)) },
      { label: 'Refresh', icon: 'refresh', onclick: () => load() },
    ];
  }

  // Selection changes only touch classes and checkboxes, so a double-click lands on the same
  // element as the click before it.
  function applySelection() {
    for (const it of listBox.querySelectorAll('[data-name]')) {
      const n = it.dataset.name;
      it.classList.toggle('selected', selected.has(n));
      it.classList.toggle('cursor', n === cursor);
      it.setAttribute('aria-selected', String(selected.has(n)));
      const box = it.querySelector('input.sel-box');
      if (box) box.checked = selected.has(n);
    }
    const all = listBox.querySelector('input.sel-all');
    if (all) {
      const shown = visible();
      const nSel = shown.filter((e) => selected.has(e.name)).length;
      all.checked = shown.length > 0 && nSel === shown.length;
      all.indeterminate = nSel > 0 && nSel < shown.length;
    }
    if (footSel) footSel.textContent = selected.size ? ` · ${selected.size} selected` : '';
    drawTools();
  }
  let footSel = null;

  function selBox(e) {
    return h('input.sel-box', { type: 'checkbox', checked: selected.has(e.name), 'aria-label': `Select ${e.name}`,
      onchange: (ev) => { ev.target.checked ? selected.add(e.name) : selected.delete(e.name); anchor = cursor = e.name; applySelection(); } });
  }
  const isCut = (e) => clipHere() && clip.cut && clip.root === root && clip.dir === dir && clip.names.includes(e.name);
  const showThumb = (e) => !isDirEntry(e) && previewKind(e.name) === 'image' && e.size > 0 && e.size <= THUMB_MAX;

  function drawList() {
    drawTools();
    const q = filter.value.trim();
    const shown = visible();
    const hiddenCount = entries.filter((e) => e.name.startsWith('.')).length;
    const all = h('input.sel-all', { type: 'checkbox', 'aria-label': 'Select all',
      onchange: (ev) => { for (const e of shown) ev.target.checked ? selected.add(e.name) : selected.delete(e.name); applySelection(); } });

    const itemAttrs = (e) => ({ 'data-name': e.name, draggable: readOnly ? 'false' : 'true', 'aria-selected': String(selected.has(e.name)),
      class: [selected.has(e.name) ? 'selected' : '', e.name === cursor ? 'cursor' : '', isCut(e) ? 'cut' : ''].join(' ') });
    const targetFolder = (elx, e) => { if (isDirEntry(e) && !readOnly) dropTarget(elx, () => join(dir, e.name)); return elx; };
    const rowMenu = (e) => menu(() => itemMenu(e), `Actions for ${e.name}`);

    let body;
    if (!shown.length) {
      body = h('div.empty', q ? 'Nothing matches the filter.' : entries.length ? `Only hidden files here (${hiddenCount}).`
        : readOnly ? 'This folder is empty.' : 'This folder is empty. Drop files here to upload them.');
    } else if (view === 'grid') {
      body = h('div.file-grid', { role: 'listbox', 'aria-multiselectable': 'true', 'aria-label': 'Files' }, shown.map((e) => targetFolder(
        h('div.file-tile', { ...itemAttrs(e), role: 'option', title: e.type === 'link' ? `${e.name} → ${e.target}` : e.name },
          selBox(e),
          h('div.tile-art', showThumb(e) ? thumbFor(api, place, join(dir, e.name), e, 'grid') : fileIcon(e, 40)),
          h('div.tile-name', e.name),
          h('div.tile-sub.faint', isDirEntry(e) ? 'Folder' : bytes(e.size)),
          rowMenu(e)), e)));
    } else {
      body = h('div.table-wrap', h('table.files-table',
        h('thead', h('tr', h('th.check-cell', all), sortHead('name', 'Name'), sortHead('size', 'Size'), sortHead('modTime', 'Modified', 'col-mod'),
          h('th.col-perm', 'Permissions'), h('th', ''))),
        h('tbody', shown.map((e) => targetFolder(h('tr', itemAttrs(e),
          h('td.check-cell', selBox(e)),
          h('td', h('span.file-name', { title: e.type === 'link' ? `${e.name} → ${e.target}` : e.name },
            showThumb(e) ? h('span.file-icon.thumb-wrap', thumbFor(api, place, join(dir, e.name), e, 'list')) : fileIcon(e), h('span.name-text', e.name),
            e.type === 'link' ? h('span.faint.mono.link-target', `→ ${e.target}`) : null)),
          h('td.num-cell.muted', isDirEntry(e) ? '' : bytes(e.size)),
          h('td.num-cell.muted.col-mod', fmtTime(e.modTime)),
          h('td.mono.faint.col-perm', e.mode),
          h('td.actions', rowMenu(e))), e)))));
    }
    const up = dir ? h('button.link-btn.up-row', { onclick: () => load(parent(dir)) }, icon('arrow-up', 14), 'Up to ', parent(dir) ? parent(dir).split('/').pop() : topLabel) : null;
    if (up && !readOnly) dropTarget(up, () => parent(dir));
    footSel = h('span', selected.size ? ` · ${selected.size} selected` : '');
    clear(listBox, up, body,
      h('div.faint.files-foot', plural(shown.length, 'item'), footSel,
        !showHidden && hiddenCount ? ` · ${hiddenCount} hidden` : '',
        readOnly ? ' · read-only share' : touch ? '' : ' · right-click for actions · drop files here to upload'));
    listBox.classList.toggle('grid-view', view === 'grid');
    applySelection();
  }

  function download(paths) {
    const qs = paths.map((p) => `path=${encodeURIComponent(p)}`).join('&');
    const a = h('a', { href: api.url(`/files/download?${qs}`), download: '' });
    document.body.append(a);
    a.click();
    a.remove();
  }

  async function ask(title, label, value, okLabel) {
    const input = h('input', { type: 'text', value, spellcheck: false, autocapitalize: 'off' });
    const err = h('div.error-text');
    let result = null;
    const v = await modal(title, h('div.stack', h('label.field', label, input), err), [
      { label: 'Cancel', value: null },
      { label: okLabel, class: 'primary', onclick: async () => {
        const s = input.value.trim();
        if (!s) { err.textContent = 'Enter a name.'; return false; }
        result = s;
        return true;
      } },
    ]);
    return v ? result : null;
  }

  const op = async (path, body, msg) => {
    try { const r = await api.post(path, body); if (msg) toast(msg); return r || {}; } catch (e) { toast(e.message, true); return null; }
  };

  async function newFolder() {
    const name = await ask('New folder', 'Name', '', 'Create');
    if (name && await op('/files/mkdir', { path: join(dir, name) }, `Folder ${name} created.`)) load();
  }

  async function newFile() {
    const name = await ask('New file', 'Name', '', 'Create');
    if (name && await op('/files/write', { path: join(dir, name), content: '', create: true })) { await load(); edit(join(dir, name)); }
  }

  async function rename(e) {
    const name = await ask(`Rename ${e.name}`, 'New name', e.name, 'Rename');
    if (name && name !== e.name && await op('/files/move', { path: join(dir, e.name), to: join(dir, name) }, 'Renamed.')) load();
  }

  async function duplicate(e, reload = true) {
    const taken = new Set(entries.map((x) => x.name));
    const [stem, ext] = splitExt(e.name, isDirEntry(e));
    let name = `${stem} copy${ext}`;
    for (let i = 2; taken.has(name); i++) name = `${stem} copy ${i}${ext}`;
    if (await op('/files/copy', { path: join(dir, e.name), to: join(dir, name) }, `Copied to ${name}.`) && reload) load();
  }

  const where = (p) => (p ? prefix + p : root ? `the top of ${root}` : 'your home folder');

  async function copyTo(names) {
    const to = await pickFolder(names.length === 1 ? `Copy ${names[0]}` : `Copy ${plural(names.length, 'item')}`, 'Copy here');
    if (to === null) return;
    const busyMsg = names.length > 1 || entries.some((e) => names.includes(e.name) && isDirEntry(e));
    if (busyMsg) toast('Copying…');
    if (await op('/files/copy', { paths: names.map((n) => join(dir, n)), to }, `Copied to ${where(to)}.`)) { selected.clear(); load(); }
  }

  async function moveTo(names) {
    const to = await pickFolder(names.length === 1 ? `Move ${names[0]}` : `Move ${plural(names.length, 'item')}`, 'Move here');
    if (to === null) return;
    if (to === dir) { toast('They are already in that folder.', true); return; }
    if (await op('/files/move', { paths: names.map((n) => join(dir, n)), to }, `Moved to ${where(to)}.`)) { selected.clear(); load(); }
  }

  // ---- Compress and extract ------------------------------------------------------------
  // Both run as jobs on the node: the dialog starts one and the panel above the list follows it.

  function destField(initial, onChange) {
    let to = initial;
    const text = h('span.mono.dest-path');
    const show = () => { text.textContent = where(to); };
    show();
    const btn = h('button.btn.small', { type: 'button', onclick: async () => {
      const p = await pickFolder('Choose a folder', 'Use this folder', to);
      if (p !== null) { to = p; show(); onChange?.(to); }
    } }, 'Change…');
    return { el: h('div.row.dest-row', text, btn), get: () => to };
  }

  async function compress(names) {
    const ents = names.map((n) => entries.find((x) => x.name === n)).filter(Boolean);
    const dirs = ents.filter(isDirEntry).length;
    const fileBytes = ents.filter((x) => !isDirEntry(x)).reduce((a, x) => a + (x.size || 0), 0);
    let format = localStorage.getItem('files-format') || 'zip';
    if (!FORMATS.some(([f]) => f === format)) format = 'zip';
    const stem = names.length === 1 ? splitExt(names[0], dirs > 0)[0] : (dir ? dir.split('/').pop() : 'Archive');
    const name = h('input', { type: 'text', value: stem, spellcheck: false, autocapitalize: 'off', 'aria-label': 'Archive name' });
    const extEl = h('span.ext-suffix.mono');
    const formatList = h('div.choice-list', { role: 'radiogroup', 'aria-label': 'Format' });
    const drawFormats = () => {
      extEl.textContent = FORMATS.find(([f]) => f === format)[1];
      clear(formatList, FORMATS.map(([f, ext, hint]) => h('label.choice', { class: f === format ? 'on' : '' },
        h('input', { type: 'radio', name: 'fmt', checked: f === format, onchange: () => { format = f; drawFormats(); } }),
        h('span', h('strong', ext), h('span.faint', ` ${hint}`)))));
    };
    drawFormats();
    const dest = destField(dir);
    const err = h('div.error-text');
    const what = names.length === 1 ? names[0] : plural(names.length, 'item');
    const summary = [dirs ? `${plural(dirs, 'folder')} with everything in ${dirs === 1 ? 'it' : 'them'}` : null,
      ents.length - dirs ? `${plural(ents.length - dirs, 'file')} (${bytes(fileBytes)})` : null].filter(Boolean).join(' and ');
    const v = await modal(`Compress ${what}`, h('div.stack',
      summary ? h('p.muted', `${summary[0].toUpperCase()}${summary.slice(1)}.`) : null,
      h('label.field', 'Name', h('div.name-ext', name, extEl)),
      h('div.field', h('span', 'Format'), formatList),
      h('div.field', h('span', 'Save in'), dest.el),
      err), [
      { label: 'Cancel', value: null },
      { label: 'Compress', class: 'primary', onclick: async () => {
        const n = name.value.trim();
        if (!n) { err.textContent = 'Enter a name.'; return false; }
        if (n.includes('/')) { err.textContent = 'A name can\'t contain /.'; return false; }
        try {
          localStorage.setItem('files-format', format);
          const r = await api.post('/files/compress', { paths: names.map((x) => join(dir, x)), name: n, format, to: dest.get(), background: true });
          trackJob(r.job, { what, to: dest.get() });
          return true;
        } catch (x) { err.textContent = x.message; return false; }
      } },
    ]);
    if (v) { selected.clear(); drawList(); }
  }

  async function extract(e) {
    const single = SINGLE.test(e.name);
    const path = join(dir, e.name);
    const contents = h('div.archive-list', h('div.faint.archive-msg', 'Reading the archive…'));
    const head = h('div.faint.archive-head');
    const folderName = h('input', { type: 'text', value: archiveStem(e.name), spellcheck: false, autocapitalize: 'off', 'aria-label': 'Folder name' });
    let into = single ? 'here' : 'folder';
    const dest = destField(dir, () => { into = 'to'; drawWhere(); });
    const conflict = h('select', { 'aria-label': 'If a file already exists' }, CONFLICTS.map(([v, l]) => h('option', { value: v }, l)));
    const conflictRow = h('label.field', 'If a file already exists', conflict);
    const topHint = h('div.faint.hint');
    const whereList = h('div.choice-list', { role: 'radiogroup', 'aria-label': 'Where' });
    const opt = (id, title, extra) => h('label.choice', { class: into === id ? 'on' : '' },
      h('input', { type: 'radio', name: 'into', checked: into === id, onchange: () => { into = id; drawWhere(); } }),
      h('span.choice-body', h('strong', title), extra));
    const drawWhere = () => {
      clear(whereList,
        single ? null : opt('folder', 'Into a new folder', h('div.name-ext', folderName)),
        opt('here', single ? `Here, in ${where(dir)}` : `Straight into ${where(dir)}`, topHint),
        opt('to', 'Somewhere else', dest.el));
      conflictRow.classList.toggle('hidden', into === 'folder' && !single);
    };
    drawWhere();
    const err = h('div.error-text');

    api.get(`/files/archive?path=${encodeURIComponent(path)}`).then((l) => {
      const size = l.size >= 0 ? ` · ${bytes(l.size)} unpacked` : '';
      head.textContent = l.single ? `Unpacks to one file, ${l.entries[0]?.name}.` : `${plural(l.count, 'item')}${size}`;
      if (l.top && !single) {
        const clash = entries.some((x) => x.name === l.top);
        topHint.textContent = `Everything is already in one folder, ${l.top}, so this won't scatter files.${clash ? ` There's a ${l.top} here already.` : ''}`;
        if (!clash && into === 'folder') { into = 'here'; drawWhere(); }
      }
      if (l.single) { clear(contents); contents.classList.add('hidden'); return; }
      const shown = l.entries.slice(0, 300);
      clear(contents, shown.map((x) => {
        const depth = x.name.split('/').length - 1;
        return h('div.archive-row', { style: { paddingLeft: `${8 + depth * 16}px` } },
          h(`span.file-icon.kind-${x.dir ? 'folder' : 'file'}`, { 'aria-hidden': 'true' }, icon(x.dir ? 'folder' : 'file', 15)),
          h('span.archive-name', x.name.split('/').pop()),
          h('span.faint.num-cell', x.dir || x.size < 0 ? '' : bytes(x.size)));
      }), l.count > shown.length ? h('div.faint.archive-msg', `…and ${plural(l.count - shown.length, 'more item')}`) : null);
    }).catch((x) => clear(contents, h('div.notice.warn', `Couldn't list what's inside: ${x.message}`)));

    const v = await modal(readOnly ? `Contents of ${e.name}` : `Extract ${e.name}`, h('div.stack',
      head, contents,
      readOnly ? h('div.faint', `${RO}, so nothing can be extracted into it.`) : [h('div.field', h('span', 'Where to'), whereList), conflictRow],
      err), [
      { label: readOnly ? 'Close' : 'Cancel', value: null },
      readOnly ? null : { label: 'Extract', class: 'primary', onclick: async () => {
        const name = folderName.value.trim();
        if (into === 'folder' && (!name || name.includes('/'))) { err.textContent = 'Enter a folder name without /.'; return false; }
        const to = into === 'to' ? dest.get() : dir;
        try {
          const r = await api.post('/files/extract', { path, into, to: into === 'to' ? to : '', name: into === 'folder' ? name : '',
            conflict: conflict.value, background: true });
          trackJob(r.job, { what: e.name, to });
          return true;
        } catch (x) { err.textContent = x.message; return false; }
      } },
    ].filter(Boolean));
    return v;
  }

  // Jobs started from this page (labels and where they write), and what the last poll saw.
  const jobInfo = new Map();
  const seen = new Map();
  let jobTimer = null;

  function trackJob(job, info) {
    jobInfo.set(job.id, info);
    seen.set(job.id, { phase: 'running' });
    pollJobs();
  }

  async function pollJobs() {
    clearTimeout(jobTimer);
    let list = [];
    try { list = (await nodeApi.get('/files/jobs')).jobs || []; } catch { list = null; }
    if (stopped) return;
    if (list) {
      const now = Date.now();
      // Running jobs, ones started here, and ones that ended in the last minute.
      list = list.filter((j) => (j.root || '') === root && (j.phase === 'running' || jobInfo.has(j.id) || seen.has(j.id)
        || (j.finishedAt && now - Date.parse(j.finishedAt) < 60000)));
      for (const j of list) {
        const before = seen.get(j.id);
        if (before && before.phase === 'running' && j.phase !== 'running') jobEnded(j);
        const rate = before?.at && j.done > before.done ? (j.done - before.done) / ((now - before.at) / 1000) : before?.rate;
        seen.set(j.id, { phase: j.phase, done: j.done, at: now, rate });
      }
      drawJobs(list);
    }
    if (!list || list.some((j) => j.phase === 'running')) jobTimer = setTimeout(pollJobs, 1000);
  }

  const jobWhat = (j) => jobInfo.get(j.id)?.what || j.name.split(', ').map((p) => p.split('/').pop()).join(', ');
  const jobLabel = (j) => {
    if (j.phase === 'done') return j.kind === 'compress' ? `Compressed ${jobWhat(j)} → ${(j.output || '').split('/').pop()}` : `Extracted ${jobWhat(j)}`;
    if (j.phase === 'failed') return `Couldn't ${j.kind} ${jobWhat(j)}`;
    return `${j.kind === 'compress' ? 'Compressing' : 'Extracting'} ${jobWhat(j)}`;
  };

  function jobEnded(j) {
    const info = jobInfo.get(j.id) || {};
    if (j.phase === 'done') {
      const out = j.output || '';
      const extra = [j.skipped ? `${j.skipped} skipped` : '', j.renamed ? `${j.renamed} kept as numbered copies` : '', j.replaced ? `${j.replaced} replaced` : ''].filter(Boolean).join(', ');
      toast(j.kind === 'compress' ? `Created ${out.split('/').pop()}.` : `Extracted ${jobWhat(j)}${extra ? ` (${extra})` : ''}.`);
      if (dir === parent(out) || dir === out || dir === info.to) load();
    } else if (j.phase === 'failed') toast(`${jobLabel(j)}: ${j.error}`, true);
  }

  function drawJobs(list) {
    clear(jobsEl, list.map((j) => {
      const label = jobLabel(j);
      const known = j.total > 0;
      const pct = known ? j.done / j.total * 100 : 0;
      const dismiss = h('button.btn.small.ghost', { title: 'Hide', 'aria-label': 'Hide', onclick: async () => {
        await nodeApi.post(`/files/jobs/${j.id}/cancel`).catch(() => {});
        jobInfo.delete(j.id); seen.delete(j.id); pollJobs();
      } }, icon('x', 14));
      let status, actions;
      if (j.phase === 'running') {
        const s = seen.get(j.id);
        status = known ? [`${Math.floor(pct)}% · ${bytes(j.done)} of ${bytes(j.total)}`, eta(j.total - j.done, s?.rate)].filter(Boolean).join(' · ') : 'Working…';
        actions = h('button.btn.small', { onclick: async (ev) => {
          ev.currentTarget.disabled = true;
          try { await nodeApi.post(`/files/jobs/${j.id}/cancel`); toast(`${label}: cancelled.`); } catch (x) { toast(x.message, true); }
          pollJobs();
        } }, 'Cancel');
      } else if (j.phase === 'done') {
        const out = j.output || '';
        const open = j.kind === 'extract' && !SINGLE.test(j.name)
          ? () => load(out)
          : () => { selected.clear(); selected.add(out.split('/').pop()); load(parent(out)); };
        status = 'Done';
        actions = [h('button.btn.small', { onclick: open }, j.kind === 'extract' && !SINGLE.test(j.name) ? 'Open folder' : 'Show'), dismiss];
      } else {
        status = j.phase === 'cancelled' ? 'Cancelled' : j.error;
        actions = dismiss;
      }
      return h('div.upload-row.job-row', { class: j.phase },
        h('span.job-label', h('span.file-icon.kind-archive', { 'aria-hidden': 'true' }, icon('archive', 16)), label),
        j.phase === 'running' ? h('div.job-bar', { class: known ? '' : 'indeterminate' }, progressBar(pct, label)) : h('span'),
        h('span.job-status', h('span', { class: j.phase === 'failed' ? 'error-text' : 'muted' }, status), actions));
    }));
  }

  async function del(e) {
    const isDir = e.type === 'dir';
    const msg = e.type === 'link' ? `Delete the link ${e.name}? Only the link is removed; what it points to stays.`
      : isDir ? `Delete the folder ${e.name} and everything in it? This can't be undone.`
        : `Delete ${e.name}? This can't be undone.`;
    if (!await confirmAction(`Delete ${e.name}`, msg, 'Delete')) return;
    if (await op('/files/delete', { path: join(dir, e.name) }, `${e.name} deleted.`)) { selected.delete(e.name); load(); }
  }

  async function delSelected() {
    const names = [...selected];
    if (!names.length) return;
    if (names.length === 1) { const e = entries.find((x) => x.name === names[0]); if (e) del(e); return; }
    const dirs = entries.filter((e) => names.includes(e.name) && e.type === 'dir').length;
    if (!await confirmAction(`Delete ${plural(names.length, 'item')}`,
      `Delete ${plural(names.length, 'item')}${dirs ? `, including ${plural(dirs, 'folder')} with everything in them` : ''}? This can't be undone.`, 'Delete')) return;
    if (await op('/files/delete', { paths: names.map((n) => join(dir, n)) }, `${plural(names.length, 'item')} deleted.`)) { selected.clear(); load(); }
  }

  // A small folder browser for Copy/Move. Resolves to the chosen folder, or null.
  async function pickFolder(title, okLabel, start = dir) {
    let at = start;
    const crumbsEl = h('nav.crumbs', { 'aria-label': 'Destination' });
    const listEl = h('div.picker-list');
    const err = h('div.error-text');
    const name = h('input', { type: 'text', placeholder: 'New folder name', spellcheck: false, autocapitalize: 'off' });
    const go = async (p) => {
      try {
        const r = await api.get(`/files/list?path=${encodeURIComponent(p)}`);
        at = p;
        err.textContent = '';
        const parts = at ? at.split('/') : [];
        clear(crumbsEl, h('button.crumb', { type: 'button', onclick: () => go('') }, topIcon(), topLabel),
          parts.map((x, i) => [h('span.crumb-sep', { 'aria-hidden': 'true' }, icon('chevron-right', 14)), i === parts.length - 1 ? h('strong.crumb-here', x)
            : h('button.crumb', { type: 'button', onclick: () => go(parts.slice(0, i + 1).join('/')) }, x)]));
        const dirs = (r.entries || []).filter((e) => isDirEntry(e) && (showHidden || !e.name.startsWith('.')))
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
        clear(listEl,
          at ? h('button.picker-row', { type: 'button', onclick: () => go(parent(at)) }, icon('arrow-up', 15), 'Up') : null,
          dirs.length ? dirs.map((e) => h('button.picker-row', { type: 'button', onclick: () => go(join(at, e.name)) },
            h('span.file-icon.kind-folder', icon('folder', 15)), e.name))
            : h('div.faint.picker-empty', 'No folders inside.'));
      } catch (e) {
        if (p !== '' && at === p) return go('');
        err.textContent = e.message;
      }
    };
    const mk = async () => {
      const n = name.value.trim();
      if (!n) { name.focus(); return; }
      try {
        await api.post('/files/mkdir', { path: join(at, n) });
        name.value = '';
        await go(join(at, n));
      } catch (e) { err.textContent = e.message; }
    };
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); mk(); } });
    await go(at);
    const v = await modal(title, h('div.stack', crumbsEl, listEl,
      h('div.row', name, h('button.btn', { type: 'button', onclick: mk }, icon('folder-plus', 15), 'Create folder')), err), [
      { label: 'Cancel', value: null },
      { label: okLabel, class: 'primary', onclick: () => at },
    ]);
    return typeof v === 'string' ? v : null;
  }

  async function perms(e) {
    const isDir = e.type === 'dir';
    let mode = modeBits(e.mode);
    const octal = h('input.mono', { type: 'text', value: mode.toString(8).padStart(3, '0'), maxLength: 3, size: 4,
      'aria-label': 'Octal', inputmode: 'numeric' });
    const boxes = [];
    const who = ['Owner', 'Group', 'Others'], what = ['Read', 'Write', isDir ? 'Enter' : 'Execute'];
    const grid = h('table.perm-grid',
      h('thead', h('tr', h('th', ''), what.map((w) => h('th', w)))),
      h('tbody', who.map((w, r) => h('tr', h('th', w), what.map((x, c) => {
        const bit = 1 << (8 - (r * 3 + c));
        const b = h('input', { type: 'checkbox', checked: !!(mode & bit), 'aria-label': `${w} ${x}`,
          onchange: () => { mode = b.checked ? mode | bit : mode & ~bit; octal.value = mode.toString(8).padStart(3, '0'); } });
        boxes.push([b, bit]);
        return h('td', b);
      })))));
    octal.addEventListener('input', () => {
      if (!/^[0-7]{3}$/.test(octal.value)) return;
      mode = parseInt(octal.value, 8);
      for (const [b, bit] of boxes) b.checked = !!(mode & bit);
    });
    const rec = h('input', { type: 'checkbox' });
    const err = h('div.error-text');
    await modal(`Permissions for ${e.name}`, h('div.stack', grid,
      h('label.field', 'Octal', octal),
      isDir ? h('label.check-row', rec, h('span', 'Apply to everything inside',
        h('div.faint.hint', 'Files only keep execute if they already had it.'))) : null,
      err), [
      { label: 'Cancel', value: null },
      { label: 'Apply', class: 'primary', onclick: async () => {
        if (!/^[0-7]{3}$/.test(octal.value)) { err.textContent = 'Use three octal digits, like 644.'; return false; }
        try {
          await api.post('/files/chmod', { path: join(dir, e.name), mode: octal.value, recursive: isDir && rec.checked });
          toast('Permissions changed.');
          load();
          return true;
        } catch (x) { err.textContent = x.message; return false; }
      } },
    ]);
  }

  // Images, video, audio and PDFs, with ←/→ through the others in this folder.
  async function preview(e) {
    const items = visible().filter((x) => !isDirEntry(x) && previewKind(x.name));
    let i = Math.max(0, items.findIndex((x) => x.name === e.name));
    const titleEl = h('span');
    const stage = h('div.preview-stage');
    const counter = h('span.faint');
    const prev = h('button.btn', { type: 'button', onclick: () => step(-1), 'aria-label': 'Previous' }, icon('chevron-left', 16));
    const next = h('button.btn', { type: 'button', onclick: () => step(1), 'aria-label': 'Next' }, icon('chevron-right', 16));
    const show = () => {
      const x = items[i];
      const url = api.url(`/files/download?inline=1&path=${encodeURIComponent(join(dir, x.name))}`);
      const kind = previewKind(x.name);
      titleEl.textContent = x.name;
      counter.textContent = items.length > 1 ? `${i + 1} of ${items.length} · ${bytes(x.size)}` : bytes(x.size);
      prev.disabled = next.disabled = items.length < 2;
      clear(stage,
        kind === 'image' ? h('img', { src: url, alt: x.name })
          : kind === 'video' ? h('video', { src: url, controls: true, autoplay: true })
            : kind === 'audio' ? h('audio', { src: url, controls: true, autoplay: true })
              : h('iframe', { src: url, title: x.name }));
    };
    const step = (d) => { if (items.length > 1) { i = (i + d + items.length) % items.length; show(); } };
    const keys = (ev) => {
      if (ev.target.closest?.('video, audio')) return;
      if (ev.key === 'ArrowLeft') step(-1);
      else if (ev.key === 'ArrowRight') step(1);
    };
    show();
    document.addEventListener('keydown', keys);
    await modal(titleEl, h('div.stack', { 'data-wide': '1' }, stage, h('div.row', prev, next, counter)), [
      { label: 'Download', onclick: () => { download([join(dir, items[i].name)]); return false; } },
      { label: 'Close', class: 'primary', value: null },
    ]);
    document.removeEventListener('keydown', keys);
    clear(stage);
  }

  async function edit(path) {
    let content;
    try { content = (await api.get(`/files/read?path=${encodeURIComponent(path)}`)).content; }
    catch (e) {
      if (/text file|too large/.test(e.message)) {
        if (await confirmAction("Can't open this here", e.message.replace(/; download it instead$/, '.') + ' Download it instead?', 'Download', false)) download([path]);
      } else toast(e.message, true);
      return;
    }
    const ta = codeArea(content, 24);
    ta.readOnly = readOnly;
    const err = h('div.error-text');
    let saved = content;
    const save = async () => {
      const text = ta.value;
      try { await api.post('/files/write', { path, content: text }); saved = text; err.textContent = ''; toast('Saved.'); load(); return true; }
      catch (e) { err.textContent = e.message; return false; }
    };
    ta.addEventListener('keydown', (e) => {
      if (e.key === 's' && (e.ctrlKey || e.metaKey) && !e.altKey) { e.preventDefault(); if (!readOnly) save(); }
    });
    await modal(prefix + path, h('div.stack', { 'data-wide': '1' }, ta,
      h('div.faint.hint', readOnly ? `${RO}: view only.` : 'Ctrl+S saves without closing.'), err), [
      { label: 'Close', value: false },
      { label: 'Download', onclick: () => { download([path]); return false; } },
      readOnly ? null : { label: 'Save', class: 'primary', onclick: save },
    ].filter(Boolean), { dirty: () => ta.value !== saved });
  }

  // Uploads go straight to the node through XHR so progress can be shown. Each item is a
  // File and the subfolder it goes in (for dropped folders); emptyDirs are made afterwards.
  function upload(items, emptyDirs = []) {
    const target = dir;
    let replaceAll = false;
    const finish = async () => {
      for (const d of [...emptyDirs].sort((a, b) => a.split('/').length - b.split('/').length)) {
        try { await api.post('/files/mkdir', { path: join(target, d) }); }
        catch (e) { if (!e.message.includes('already exists')) toast(e.message, true); }
      }
      load();
    };
    const next = (i) => {
      if (i >= items.length) { finish(); return; }
      const { file: f, sub } = items[i];
      const bar = h('div.meter', h('span', { style: { width: '0%' } }));
      const label = h('span.muted', '0%');
      const row = h('div.upload-row', h('span.mono', join(sub, f.name)), bar, label);
      uploads.append(row);
      const send = (overwrite) => {
        const xhr = new XMLHttpRequest();
        const qs = `path=${encodeURIComponent(join(target, sub))}&name=${encodeURIComponent(f.name)}${overwrite ? '&overwrite=1' : ''}${sub ? '&parents=1' : ''}`;
        xhr.open('POST', api.url(`/files/upload?${qs}`));
        xhr.setRequestHeader('X-CSRF-Token', csrfToken());
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.upload.onprogress = (e) => {
          if (!e.lengthComputable) return;
          const p = Math.round(e.loaded / e.total * 100);
          bar.firstChild.style.width = p + '%';
          label.textContent = `${p}% of ${bytes(e.total)}`;
        };
        const failed = (msg) => {
          label.textContent = msg;
          label.className = 'error-text';
          setTimeout(() => row.remove(), 8000);
          next(i + 1);
        };
        xhr.onload = async () => {
          let msg = '';
          try { msg = JSON.parse(xhr.responseText).error || ''; } catch {}
          if (xhr.status === 200) {
            label.textContent = 'Done';
            setTimeout(() => row.remove(), 2500);
            next(i + 1);
            return;
          }
          if (!msg.includes('already exists') || overwrite) { failed(msg || `Failed (${xhr.status})`); return; }
          if (replaceAll) { send(true); return; }
          const more = items.length - i > 1;
          const choice = await modal('Replace file', h('p.muted',
            `${join(sub, f.name)} already exists in this folder. Replace it?`), [
            { label: 'Skip', value: 'skip' },
            more ? { label: 'Replace all', value: 'all' } : null,
            { label: 'Replace', value: 'one', class: 'danger solid' },
          ].filter(Boolean));
          if (choice === 'all') replaceAll = true;
          if (choice === 'one' || choice === 'all') send(true);
          else { label.textContent = 'Skipped'; setTimeout(() => row.remove(), 2500); next(i + 1); }
        };
        xhr.onerror = () => failed('Upload failed');
        xhr.send(f);
      };
      send(false);
    };
    next(0);
  }

  drawCrumbs();
  drawTools();
  load();
  pollJobs();
  return () => { stopped = true; clearTimeout(jobTimer); document.removeEventListener('keydown', onKey); };
}
