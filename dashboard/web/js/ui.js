// Small DOM helpers: no framework, no build step.

// h('div.card', {onclick}, child, 'text', [more children])
export function h(tag, attrs, ...children) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className += (el.className ? ' ' : '') + v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k in el && k !== 'list' && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function svg(tag, attrs = {}) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

export function clear(el, ...children) {
  el.replaceChildren();
  append(el, children);
  return el;
}

// Line icons, 24×24, drawn in the stroke colour so they follow the text around them.
const ICONS = {
    'server': 'M3 4h18v7H3zM3 13h18v7H3zM7 7.5h.01M7 16.5h.01',
    'grid': 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
    'plus': 'M12 5v14M5 12h14',
    'menu': 'M4 6h16M4 12h16M4 18h16',
    'logout': 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
    'refresh': 'M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5',
    'download': 'M12 3v12M7 10l5 5 5-5M5 21h14',
    'upload': 'M12 21V9M7 14l5-5 5 5M5 3h14',
    'plug': 'M9 2v6M15 2v6M6 8h12v3a6 6 0 0 1-12 0zM12 17v5',
    'cluster': 'M10 3h4v4h-4zM3 17h4v4H3zM17 17h4v4h-4zM12 7v5M5 17v-5h14v5',
    'history': 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 3',
    'more': 'M4 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0M11 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0M18 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0',
    'x': 'M18 6 6 18M6 6l12 12',
    'chevron-right': 'M9 6l6 6-6 6',
    'chevron-left': 'M15 6l-6 6 6 6',
    'chevron-down': 'M6 9l6 6 6-6',
    'chevron-up': 'M6 15l6-6 6 6',
    'arrow-up': 'M12 19V5M5 12l7-7 7 7',
    'arrow-down': 'M12 5v14M19 12l-7 7-7-7',
    'home': 'M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z',
    'drive': 'M3 13h18M6 5h12l3 8v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5zM7 16h.01M11 16h.01',
    'pin': 'M12 16v6M9 3h6l-1 5 3 3v2H7v-2l3-3z',
    'folder': 'M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z',
    'folder-plus': 'M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1zM12 10v6M9 13h6',
    'file': 'M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8zM14 3v5h5',
    'file-plus': 'M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8zM14 3v5h5M12 11v6M9 14h6',
    'file-text': 'M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8zM14 3v5h5M9 9h1M9 13h6M9 17h6',
    'file-code': 'M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8zM14 3v5h5M10 12l-2 2.5 2 2.5M14 12l2 2.5-2 2.5',
    'pdf': 'M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8zM14 3v5h5M9 18v-5h1.5a1.5 1.5 0 0 1 0 3H9',
    'image': 'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM21 15l-5-5L5 20M7.0 8.5a1.5 1.5 0 1 0 3.0 0a1.5 1.5 0 1 0 -3.0 0',
    'film': 'M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM7 3v18M17 3v18M3 8h4M3 12h18M3 16h4M17 8h4M17 16h4',
    'music': 'M9 18V5l12-2v13M3 18a3 3 0 1 0 6 0a3 3 0 1 0 -6 0M15 16a3 3 0 1 0 6 0a3 3 0 1 0 -6 0',
    'archive': 'M3 4h18v4H3zM5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4',
    'link': 'M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7',
    'key': 'M3.0 15.5a4.5 4.5 0 1 0 9.0 0a4.5 4.5 0 1 0 -9.0 0M10.7 12.3 20 3M16 7l3 3M18.5 4.5l2 2',
    'trash': 'M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1L5 6M10 11v6M14 11v6',
    'copy': 'M9 9h11a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H10a1 1 0 0 1-1-1zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1',
    'scissors': 'M3 6a3 3 0 1 0 6 0a3 3 0 1 0 -6 0M3 18a3 3 0 1 0 6 0a3 3 0 1 0 -6 0M20 4 8.1 15.9M14.5 14.5 20 20M8.1 8.1 12 12',
    'clipboard': 'M9 3h6a1 1 0 0 1 1 1v2H8V4a1 1 0 0 1 1-1zM16 4h2a1 1 0 0 1 1 1v15a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h2',
    'cpu': 'M6 6h12v12H6zM9 9h6v6H9zM9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4',
    'external': 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
    'box': 'M21 8 12 3 3 8v8l9 5 9-5zM3 8l9 5 9-5M12 13v8',
    'pencil': 'M17 3l4 4L8 20H4v-4zM14 6l4 4',
    'eye': 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM9 12a3 3 0 1 0 6 0a3 3 0 1 0 -6 0',
    'eye-off': 'M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.2M6.6 6.6C3.9 8.4 2 12 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2',
    'list': 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
    'search': 'M4 11a7 7 0 1 0 14 0a7 7 0 1 0 -14 0M21 21l-5-5',
    'power': 'M12 3v9M6.3 6.3a8 8 0 1 0 11.4 0',
    'sliders': 'M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1M15 4v4M9 10v4M17 16v4',
    'store': 'M4 9h16l-1.5-5h-13zM5 9v11h14V9M9.5 20v-6h5v6',
    'move': 'M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1zM9 13h6M12.5 10.5 15 13l-2.5 2.5',
};

export function icon(name, size = 18) {
  const s = svg('svg', { class: 'icon', width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
  s.append(svg('path', { d: ICONS[name] || '' }));
  return s;
}

export function toast(msg, error = false) {
  const t = h('div.toast', { class: error ? 'error' : '', role: error ? 'alert' : 'status' }, msg);
  document.getElementById('toasts').append(t);
  setTimeout(() => t.remove(), error ? 9000 : 4500);
}

// With `dirty` (a function, true while there are unsaved changes) the backdrop doesn't close the
// dialog, and Escape or a dismiss button asks before discarding the changes.
export function modal(title, body, actions = [], { dirty } = {}) {
  return new Promise((resolve) => {
    const close = (v) => {
      back.remove();
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('beforeunload', onUnload);
      resolve(v);
    };
    let asking = false;
    const dismiss = async (v) => {
      if (dirty?.()) {
        if (asking) return;
        asking = true;
        const discard = await confirmAction('Discard changes?', "Your changes haven't been saved.", 'Discard');
        asking = false;
        if (!discard) return;
      }
      close(v);
    };
    const top = () => [...document.querySelectorAll('.modal-back')].at(-1) === back;
    const onKey = (e) => { if (e.key === 'Escape' && top()) dismiss(null); };
    const onUnload = (e) => { if (dirty?.()) e.preventDefault(); };
    const box = h('div.modal', { role: 'dialog', 'aria-modal': 'true' },
      h('h2', title), body,
      actions.length ? h('div.actions', actions.map((a) =>
        h('button.btn', { class: a.class || '', type: a.submit ? 'submit' : 'button', onclick: async (e) => {
          if (a.onclick) {
            const btn = e.currentTarget;
            btn.disabled = true; btn.classList.add('busy');
            try {
              const v = await a.onclick();
              if (v !== false) close(v === undefined ? a.value : v);
            } finally { btn.disabled = false; btn.classList.remove('busy'); }
          } else if (a.value == null || a.value === false) dismiss(a.value);
          else close(a.value);
        } }, a.label))) : null);
    if (body?.dataset?.wide) box.classList.add('wide');
    // Only a click that starts and ends on the backdrop closes the dialog, so a text selection
    // dragged out of it doesn't.
    let downOnBack = false;
    const back = h('div.modal-back', {
      onpointerdown: (e) => { downOnBack = e.target === back; },
      onclick: (e) => { if (e.target === back && downOnBack && !dirty) close(null); },
    }, box);
    document.addEventListener('keydown', onKey);
    if (dirty) window.addEventListener('beforeunload', onUnload);
    document.body.append(back);
    (box.querySelector('input, select') || box.querySelector('.btn.primary, .btn'))?.focus();
  });
}

export function confirmAction(title, message, label = 'Continue', danger = true) {
  return modal(title, h('p.muted', message), [
    { label: 'Cancel', value: false },
    { label, value: true, class: danger ? 'danger solid' : 'primary' },
  ]);
}

// A dialog with output that refreshes while something runs. fetch resolves to
// { text, running, status } (status: an element or text shown above the output).
export async function showLiveLog(title, fetch, { every = 2000, empty = 'No output.' } = {}) {
  const pre = h('pre.output', { style: { maxHeight: '60vh' } }, 'Loading');
  const head = h('div.live-status');
  let t, open = true, first = true;
  const tick = async () => {
    let running = false;
    try {
      const r = await fetch();
      const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
      pre.textContent = r.text || (r.running ? 'Waiting for output' : empty);
      if (atBottom || first) pre.scrollTop = pre.scrollHeight;
      first = false;
      clear(head, r.status || null);
      running = r.running;
    } catch (e) { pre.textContent = e.message; }
    if (open && running) t = setTimeout(tick, every);
  };
  tick();
  await modal(title, h('div.stack', { 'data-wide': '1' }, head, pre), [{ label: 'Close', value: true, class: 'primary' }]);
  open = false; clearTimeout(t);
}

// Runs an async action on a button with a spinner, toasting the result.
export async function busy(btn, fn, okMsg) {
  btn.disabled = true; btn.classList.add('busy');
  try {
    const r = await fn();
    const msg = okMsg ?? r?.output;
    if (msg) toast(msg);
    return r;
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false; btn.classList.remove('busy');
  }
}

export function switchEl(checked, onchange, label) {
  const input = h('input', { type: 'checkbox', role: 'switch', 'aria-label': label });
  input.checked = checked;
  input.addEventListener('change', () => onchange(input.checked, input));
  return h('label.switch', input, h('span'));
}

// ---- Building blocks every view uses, so cards look and read the same everywhere ----------

// A card: one header (title, a status next to it, actions on the right), a one-line intro,
// the longer explanation folded away under "How it works", then the body.
// opts: { title, status, actions, intro, help, helpOpen, cls, foot }; actions may be an array.
export function card(opts, ...body) {
  const { title, status, actions, intro, help, helpOpen, cls, foot } = opts || {};
  const head = title || status || actions
    ? h('div.card-head', title ? h('h2', title) : null, status || null, h('span.spacer'),
      actions ? h('div.card-actions', actions) : null)
    : null;
  return h('div.card', { class: cls || '' }, head,
    intro ? h('p.card-intro', intro) : null,
    help ? helpFold(help, { open: helpOpen }) : null,
    body, foot ? h('p.card-foot', foot) : null);
}

// The longer explanation of a card or dialog, collapsed by default.
export function helpFold(content, { summary = 'How it works', open = false } = {}) {
  return h('details.help', { open: !!open }, h('summary', summary), h('div.help-body', content));
}

// A heading inside a card ("Apps", "Schedule and storage").
export const subhead = (text) => h('h3.subhead', text);

// A key/value list from [label, value] pairs; empty pairs are left out.
export function kv(pairs, cls = '') {
  return h('dl.kv', { class: cls }, pairs.filter(Boolean).map(([k, v]) => [h('dt', k), h('dd', v ?? '—')]));
}

export const loadingCard = (text = 'Loading') => h('div.card.empty', text);
export const emptyState = (text, action) => h('div.empty', text, action ? [' ', action] : null);
export const errorNotice = (e) => h('div.notice.warn', e?.message || String(e));

// A row with a switch, a title and a description, and optional extras on the right
// (status, Logs link). onchange(on, input) as for switchEl.
export function toggleRow({ checked, onchange, title, desc, extra, label }) {
  return h('div.feature-row', switchEl(checked, onchange, label || (typeof title === 'string' ? title : '')),
    h('div.text', typeof title === 'string' ? h('strong', title) : title, desc ? h('div.desc', desc) : null), extra || null);
}

// A segmented switch: items [[id, label], …]; onPick(id). Returns the .seg element.
export function segmented(items, cur, onPick, label = 'Sections') {
  return h('div.seg', { role: 'tablist', 'aria-label': label }, items.map(([id, text]) =>
    h('button.seg-btn', { type: 'button', role: 'tab', 'aria-selected': String(id === cur), class: id === cur ? 'active' : '',
      onclick: () => onPick(id) }, text)));
}

// A table, or an empty state when there are no rows. head: column titles.
export function table(head, rows, empty = 'Nothing here yet.', cls = '') {
  return rows.length
    ? h('div.table-wrap', h('table', { class: cls }, h('thead', h('tr', head.map((x) => h('th', x)))), h('tbody', rows)))
    : emptyState(empty);
}

// "5 min ago", "3 h ago", "2 d ago".
export function ago(unix) {
  const d = (Date.now() / 1000 - unix);
  if (d < 3600) return `${Math.max(0, Math.round(d / 60))} min ago`;
  if (d < 86400) return `${Math.round(d / 3600)} h ago`;
  return `${Math.round(d / 86400)} d ago`;
}

// ---- A schedule form (how often, weekday, day of month, time), for updates and backups ----

export const WEEKDAYS = [['mon', 'Monday'], ['tue', 'Tuesday'], ['wed', 'Wednesday'], ['thu', 'Thursday'], ['fri', 'Friday'], ['sat', 'Saturday'], ['sun', 'Sunday']];

// systemd OnCalendar ("Sun *-*-* 03:30:00") → form values.
export function parseSchedule(calendar) {
  const s = { freq: 'weekly', weekday: 'sun', day: '1', time: '04:00' };
  const cal = calendar || '';
  const t = cal.match(/(\d{2}:\d{2}):\d{2}$/);
  if (t) s.time = t[1];
  const wd = cal.match(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) /);
  const md = cal.match(/^\*-\*-(\d{2}) /);
  if (wd) { s.freq = 'weekly'; s.weekday = wd[1].toLowerCase(); }
  else if (md) { s.freq = 'monthly'; s.day = String(Number(md[1])); }
  else if (cal) s.freq = 'daily';
  return s;
}

// The fields of a schedule. cur: { freq, weekday, day, time }; withOff adds "Off".
// Returns { fields: [elements for a .form-grid], value(): { freq, weekday, day, time } }.
export function scheduleFields(cur, { withOff = false } = {}) {
  const freqs = [...(withOff ? [['off', 'Off']] : []), ['daily', 'Daily'], ['weekly', 'Weekly'], ['monthly', 'Monthly']];
  const freq = h('select', freqs.map(([v, l]) => h('option', { value: v }, l)));
  const weekday = h('select', WEEKDAYS.map(([v, l]) => h('option', { value: v }, l)));
  const day = h('select', Array.from({ length: 31 }, (_, i) => h('option', { value: String(i + 1) }, String(i + 1))));
  const time = h('input', { type: 'time', required: true });
  freq.value = cur.freq; weekday.value = cur.weekday || 'sun'; day.value = cur.day || '1'; time.value = cur.time || '04:00';
  const wdField = h('label.field', 'Weekday', weekday);
  const dayField = h('label.field', 'Day of month', day);
  const timeField = h('label.field', 'Time (24-hour)', time);
  const sync = () => {
    wdField.classList.toggle('hidden', freq.value !== 'weekly');
    dayField.classList.toggle('hidden', freq.value !== 'monthly');
    timeField.classList.toggle('hidden', freq.value === 'off');
  };
  freq.addEventListener('change', sync);
  sync();
  return {
    fields: [h('label.field', 'How often', freq), wdField, dayField, timeField],
    value: () => ({ freq: freq.value, weekday: weekday.value, day: day.value, time: time.value }),
  };
}

export function meter(pct, label) {
  const p = Math.max(0, Math.min(100, pct || 0));
  return h('div.meter', { class: p >= 90 ? 'crit' : p >= 75 ? 'warn' : '', role: 'meter',
    'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(p), 'aria-label': label },
    h('span', { style: { width: p + '%' } }));
}

// A running channel switch (a summary's channelSwitch, or a channel status's progress) as a
// line of text and a percentage: rpm-ostree fetches the image's layers, then stages it.
export function switchProgress(p) {
  const name = (p?.about || '').split(',')[0] || p?.channel || 'the new image';
  const pct = p?.step === 'staging' ? 100 : p?.total ? p.done / p.total * 100 : 0;
  const text = p?.step === 'staging' ? `Getting ${name} ready`
    : p?.total ? `Downloading ${name} · ${Math.round(pct)}%`
    : `Starting the download of ${name}`;
  return { name, pct, text };
}

// A progress bar (the meter's look, without its warn/crit colours).
export function progressBar(pct, label) {
  const p = Math.max(0, Math.min(100, pct || 0));
  return h('div.meter.progress', { role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100,
    'aria-valuenow': Math.round(p), 'aria-label': label }, h('span', { style: { width: p + '%' } }));
}

// Single-series sparkline; the tile's title names it, so no legend.
export function sparkline(values, max = 100) {
  const w = 200, hgt = 36, n = 60;
  const s = svg('svg', { class: 'spark', viewBox: `0 0 ${w} ${hgt}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  if (values.length < 2) return s;
  // Spread whatever history there is (up to n samples) across the full width.
  const pts = values.slice(-n).map((v, i, a) =>
    [(i / (a.length - 1)) * w, hgt - 2 - (Math.min(v, max) / max) * (hgt - 4)]);
  const d = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
  s.append(svg('path', { class: 'area', d: `${d} L${pts.at(-1)[0]} ${hgt} L${pts[0][0]} ${hgt} Z` }));
  s.append(svg('path', { class: 'line', d, 'vector-effect': 'non-scaling-stroke' }));
  return s;
}

export function bytes(n, digits = 1) {
  if (n == null || isNaN(n)) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(i === 0 ? 0 : digits) + ' ' + u[i];
}

export function rate(n) { return bytes(n) + '/s'; }

export function duration(sec) {
  sec = Math.floor(sec || 0);
  const d = Math.floor(sec / 86400), hr = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
  if (d) return `${d}d ${hr}h`;
  if (hr) return `${hr}h ${m}m`;
  return `${m}m`;
}

export function when(unix) {
  if (!unix) return 'never';
  const d = new Date(unix * 1000);
  const diff = (Date.now() - d) / 1000;
  const rel = Math.abs(diff) < 60 ? 'just now'
    : Math.abs(diff) < 3600 ? `${Math.round(Math.abs(diff) / 60)} min`
    : Math.abs(diff) < 86400 ? `${Math.round(Math.abs(diff) / 3600)} h`
    : `${Math.round(Math.abs(diff) / 86400)} d`;
  const label = rel === 'just now' ? rel : diff > 0 ? `${rel} ago` : `in ${rel}`;
  return `${d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} (${label})`;
}

// An OS update the node's autoupdate schedule installs on its own, so nothing to act on.
export const autoPending = (s) => !!(s?.autoUpdate && s.updateAvailable && !s.updateStaged && !s.updating);

// A schedule's next run, short: "in 3 h" within a day, "Sun 3:30 AM" within a week,
// otherwise "Nov 1, 3:30 AM".
export function nextRun(unix) {
  if (!unix) return 'on schedule';
  const d = new Date(unix * 1000);
  const diff = unix - Date.now() / 1000;
  if (diff < 60) return 'soon';
  if (diff < 3600) return `in ${Math.round(diff / 60)} min`;
  if (diff < 86400) return `in ${Math.round(diff / 3600)} h`;
  const time = { hour: 'numeric', minute: '2-digit' };
  return diff < 7 * 86400
    ? d.toLocaleString([], { weekday: 'short', ...time })
    : d.toLocaleString([], { month: 'short', day: 'numeric', ...time });
}

// An image version as the OS names it: "44.20261012" → "44 (2026-10-12)", like PRETTY_NAME.
export function release(v) {
  const m = /^(\d+)\.(\d{4})(\d{2})(\d{2})$/.exec(v || '');
  return m ? `${m[1]} (${m[2]}-${m[3]}-${m[4]})` : v;
}

export function pct(n) { return (n ?? 0).toFixed(0) + '%'; }

// Popover menus. One is open at a time; it closes on outside click, Escape, or choosing an item.
let openMenu = null;
export const menuOpen = () => !!openMenu;

function closeMenu() {
  if (!openMenu) return;
  openMenu.pop.remove();
  openMenu.btn?.setAttribute('aria-expanded', 'false');
  document.removeEventListener('mousedown', openMenu.outside, true);
  document.removeEventListener('keydown', openMenu.keys, true);
  window.removeEventListener('scroll', closeMenu, true);
  openMenu = null;
}

// Opens a menu of items next to a button (btn) or at a point (x, y, for right-clicks).
function showMenu(items, label, { btn = null, x = 0, y = 0 } = {}) {
  closeMenu();
  // { sep: true } separates groups; one with nothing visible on either side is dropped.
  const list = items.filter((i) => i && !i.hidden)
    .filter((i, n, a) => !i.sep || (n > 0 && n < a.length - 1 && !a[n - 1].sep));
  if (!list.length) return;
  const back = document.activeElement;
  // When some items have icons, the others keep their text in line with them.
  const withIcons = list.some((i) => i.icon);
  // A disabled item stays in the list, grayed out, with its reason (`disabled`, if a string)
  // as the tooltip.
  const pop = h('div.menu', { role: 'menu', 'aria-label': label }, list.map((i) => i.sep ? h('div.menu-sep', { role: 'separator' }) :
    h('button.menu-item', { type: 'button', role: 'menuitem', class: i.danger ? 'danger' : '', disabled: !!i.disabled,
      title: typeof i.disabled === 'string' ? i.disabled : null,
      onclick: (ev) => { ev.stopPropagation(); closeMenu(); i.onclick(); } },
      i.icon ? icon(i.icon, 15) : withIcons ? h('span.icon-space') : null, i.label)));
  document.body.append(pop);
  const w = pop.offsetWidth, ht = pop.offsetHeight;
  if (btn) {
    const r = btn.getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(r.right - w, innerWidth - w - 8)) + 'px';
    pop.style.top = (r.bottom + ht + 8 > innerHeight ? r.top - ht - 4 : r.bottom + 4) + 'px';
  } else {
    pop.style.left = Math.max(8, Math.min(x, innerWidth - w - 8)) + 'px';
    pop.style.top = Math.max(8, y + ht + 8 > innerHeight ? y - ht : y) + 'px';
  }
  const outside = (ev) => { if (!pop.contains(ev.target) && (!btn || !btn.contains(ev.target))) closeMenu(); };
  const keys = (ev) => {
    const els = [...pop.querySelectorAll('.menu-item:not(:disabled)')];
    const i = els.indexOf(document.activeElement);
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeMenu(); (btn || back)?.focus?.(); }
    else if (ev.key === 'ArrowDown') { ev.preventDefault(); els[(i + 1) % els.length]?.focus(); }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); els[(i - 1 + els.length) % els.length]?.focus(); }
    else if (ev.key === 'Tab') closeMenu();
  };
  openMenu = { btn, pop, outside, keys };
  btn?.setAttribute('aria-expanded', 'true');
  document.addEventListener('mousedown', outside, true);
  document.addEventListener('keydown', keys, true);
  window.addEventListener('scroll', closeMenu, true);
  pop.querySelector('.menu-item:not(:disabled)')?.focus();
}

// "⋯" button with a popover of actions: [{label, onclick, icon?, danger?, hidden?, disabled?}, …].
export function menu(items, label = 'More actions') {
  const btn = h('button.btn.small.icon-btn', { type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', title: label, 'aria-label': label }, icon('more', 16));
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (openMenu?.btn === btn) { closeMenu(); return; }
    showMenu(typeof items === 'function' ? items() : items, label, { btn });
  });
  return btn;
}

// The same menu at the pointer, for a right-click.
export function openMenuAt(items, x, y, label = 'Actions') {
  showMenu(items, label, { x, y });
}

// A button that opens a menu, with its own label (e.g. "New ▾").
export function menuButton(content, items, { cls = '', label = 'More actions' } = {}) {
  const btn = h('button.btn', { type: 'button', class: cls, 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, content, icon('chevron-down', 14));
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (openMenu?.btn === btn) { closeMenu(); return; }
    showMenu(typeof items === 'function' ? items() : items, label, { btn });
  });
  return btn;
}

// Monospace editor: Tab inserts two spaces.
export function codeArea(value, rows) {
  const ta = h('textarea.code', { rows, spellcheck: false, autocapitalize: 'off', autocomplete: 'off' });
  ta.value = value;
  ta.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
    e.preventDefault();
    ta.setRangeText('  ', ta.selectionStart, ta.selectionEnd, 'end');
  });
  return ta;
}

// Is a modal dialog open? Views pause their auto-refresh while one is.
export const modalOpen = () => !!document.querySelector('.modal-back');
