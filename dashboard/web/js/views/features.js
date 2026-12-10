import { h, clear, when, busy, confirmAction, toast, modal, bytes, card, kv, toggleRow, table, errorNotice,
  loadingCard, parseSchedule, scheduleFields } from '../ui.js';

// What used to be the Features page, as cards that live next to what they're about:
// automatic updates and Gotify on Updates, NetBird and SSH on Network, the user boot
// services on Users, the Docker engine on Docker → Engine, and the rest on System → General.

// Services that have a home on another page; System → General lists the others.
export const CLAIMED_SERVICES = ['ssh', 'netbird', 'docker', 'docker-group', 'fish-default-shell'];

const logsLink = (node, unit) => h('a.btn.small.ghost', { href: `#/n/${encodeURIComponent(node.id)}/logs?unit=${encodeURIComponent(unit)}` }, 'Logs');

// Cards built from GET /features, redrawn after every change. parts:
//   { autoupdate: true, gotify: true } — the update schedule and Gotify messages
//   { services: [ids] | { except: [ids] }, title, intro, help } — a card of service switches
// Returns a .stack that fills in once the features have loaded.
export function featureCards(api, node, parts) {
  const el = h('div.stack', loadingCard());
  async function load() {
    try { draw(await api.get('/features')); } catch (e) { clear(el, errorNotice(e)); }
  }
  function draw(f) {
    const a = f.autoupdate || {};
    clear(el,
      parts.autoupdate ? autoupdateCard(api, a, load) : null,
      parts.gotify ? gotifyCard(api, a, load) : null,
      parts.services ? servicesCard(api, node, f.services || [], parts, load) : null);
    if (!el.children.length) el.classList.add('hidden');
  }
  load();
  return el;
}

// systemd's Result for the last check: "success" means it ran, not that it updated.
const result = (r) => r === 'success' ? 'ok' : r;

function autoupdateCard(api, a, reload) {
  if (!a.available) return card({ title: 'Automatic updates' }, h('div.notice', 'autoupdate isn\'t installed on this machine.'));
  const sched = scheduleFields(parseSchedule(a.calendar));
  const save = h('button.btn.primary', { onclick: async () => {
    if (await busy(save, () => api.post('/features/autoupdate', sched.value()), 'Schedule saved.')) reload();
  } }, a.enabled ? 'Save schedule' : 'Turn on');
  const off = a.enabled ? h('button.btn.danger', { onclick: async () => {
    if (await busy(off, () => api.post('/features/autoupdate', { off: true }), 'Automatic updates off.')) reload();
  } }, 'Turn off') : null;
  const last = a.lastResult ? h('span.status', { class: a.lastResult === 'success' ? 'good' : 'crit', style: { marginLeft: '8px' } }, result(a.lastResult)) : null;
  return card({
    title: 'Automatic updates',
    status: a.enabled ? h('span.status.good', 'On') : h('span.status.idle', 'Off'),
    intro: 'Installs a newer image at the scheduled time and reboots.',
    help: [h('p', 'At the scheduled time, the machine checks for a newer image. If there is one, it installs it and reboots; if not, nothing happens.'),
      h('p', 'On the machine itself, ', h('code', 'autoupdate on '), ' does the same.')],
  },
  a.enabled ? kv([['Schedule', a.schedule || a.calendar], ['Next check', when(a.nextRun)], ['Last check', [when(a.lastRun), last]]])
    : a.lastRun ? kv([['Last check', [when(a.lastRun), ` · ${result(a.lastResult)}`]]]) : null,
  h('div.form-grid', sched.fields, h('div.row', save, off)));
}

function gotifyCard(api, a, reload) {
  if (!a.available) return null;
  const slot = h('div.card-slot');
  const opts = {
    title: 'Gotify messages',
    status: a.gotify ? h('span.status.good', 'On') : h('span.status.idle', 'Off'),
    intro: ['Messages from this machine to your ', h('a', { href: 'https://gotify.net', target: '_blank', rel: 'noopener' }, 'Gotify'),
      ' server when an update is installed or fails, and when a scheduled backup fails.'],
    help: h('p', 'An installed update is reported just before the reboot, with the old and new image, the image name, and the packages upgraded, added and removed.'),
  };

  // The form: setting up, or changing a stored server (an empty token keeps the stored one).
  const form = (editing) => {
    const url = h('input', { type: 'url', placeholder: 'https://gotify.example.com', value: a.gotifyUrl || '', required: true });
    const token = h('input', { type: 'password', autocomplete: 'off', spellcheck: false,
      placeholder: editing ? 'Leave empty to keep the current token' : 'e.g. AbC1dEf2GhI3jKl' });
    const peek = h('button.btn.ghost.small', { type: 'button', onclick: () => {
      const show = token.type === 'password';
      token.type = show ? 'text' : 'password';
      peek.textContent = show ? 'Hide' : 'Show';
    } }, 'Show');
    const save = h('button.btn.primary', { type: 'submit' }, editing ? 'Save' : 'Set up');
    const cancel = editing ? h('button.btn', { type: 'button', onclick: () => draw(false) }, 'Cancel') : null;
    return h('form.stack', { onsubmit: async (e) => {
      e.preventDefault();
      if (await busy(save, () => api.post('/features/gotify', { url: url.value.trim(), token: token.value.trim() }),
        'Saved. A test message was sent.')) reload();
    } },
      h('div.form-grid',
        h('label.field', 'Server URL', url),
        h('label.field', 'App token', h('div.input-row', token, peek))),
      h('p.faint.hint', 'In Gotify, open ', h('strong', 'Apps'), ', create an application (e.g. "',
        location.hostname, '") and copy its token. A test message is sent first; nothing is saved unless it arrives.'),
      h('div.row', save, cancel));
  };

  const summary = () => {
    const masked = '•'.repeat(15);
    const tokenEl = h('code.token', masked);
    let token = null;
    const fetchToken = async () => token ??= (await api.get('/features/gotify/token')).token;
    const show = h('button.btn.ghost.small', { onclick: async () => {
      if (tokenEl.textContent !== masked) { tokenEl.textContent = masked; show.textContent = 'Show'; return; }
      try { tokenEl.textContent = await fetchToken(); show.textContent = 'Hide'; } catch (e) { toast(e.message, true); }
    } }, 'Show');
    const copy = h('button.btn.ghost.small', { onclick: async () => {
      try { await navigator.clipboard.writeText(await fetchToken()); toast('Token copied.'); }
      catch (e) { toast(e.message || 'Couldn\'t copy', true); }
    } }, 'Copy');
    const test = h('button.btn', { onclick: () => busy(test, () => api.post('/features/gotify/test'), 'Test message sent.') }, 'Send test message');
    const off = h('button.btn.danger', { onclick: async () => {
      if (!await confirmAction('Turn off Gotify messages', 'The server URL and app token are deleted from this machine.', 'Turn off')) return;
      if (await busy(off, () => api.post('/features/gotify/off'), 'Gotify off.')) reload();
    } }, 'Turn off');
    return [
      kv([['Server', h('a', { href: a.gotifyUrl, target: '_blank', rel: 'noopener' }, a.gotifyUrl)],
        ['App token', h('span.token-row', tokenEl, show, copy)],
        ['Messages', 'Update installed (before the reboot) · Update failed · Scheduled backup failed']]),
      h('div.row', test, h('button.btn', { onclick: () => draw(true) }, 'Edit'), off),
    ];
  };

  // One element in the page; switching between the form and the summary redraws inside it.
  const draw = (editing) => clear(slot, card(opts, a.gotify && !editing ? summary() : form(editing)));
  draw(false);
  return slot;
}

// A service's switch, with its unit, state and a Logs link.
export function serviceRow(api, node, s, reload) {
  return toggleRow({
    checked: s.enabled,
    label: s.name,
    title: h('div.row', h('strong', s.name), h('code.faint', s.unit)),
    desc: s.description,
    extra: [h('span.status', { class: s.active === 'active' ? 'good' : s.active === 'failed' ? 'crit' : 'idle' }, s.active), logsLink(node, s.unit)],
    onchange: async (on, input) => {
      if (!on && s.warning && !await confirmAction(`Turn off ${s.name}`, s.warning, 'Turn off')) { input.checked = true; return; }
      input.disabled = true;
      try {
        await api.post(`/features/services/${s.id}`, { enabled: on });
        toast(`${s.name} ${on ? 'on' : 'off'}.`);
      } catch (e) { toast(e.message, true); input.checked = !on; }
      input.disabled = false;
      reload();
    },
  });
}

function servicesCard(api, node, all, parts, reload) {
  const want = parts.services;
  const list = Array.isArray(want) ? all.filter((s) => want.includes(s.id)) : all.filter((s) => !(want.except || []).includes(s.id));
  if (!list.length && Array.isArray(want)) return null; // not on this node (e.g. no QEMU agent on bare metal)
  return card({ title: parts.title || 'Services', intro: parts.intro, help: parts.help },
    list.length ? list.map((s) => serviceRow(api, node, s, reload)) : h('div.faint', 'No services found.'));
}

// ---- NetBird: the service switch, connecting and disconnecting, and the peers ------------

// Returns { el, stop }; it polls while it's on the page.
export function netbirdCard(api, node) {
  const el = h('div.card-slot', card({ title: 'NetBird VPN' }, h('div.faint', 'Loading')));
  let timer, stopped = false;

  async function load() {
    clearTimeout(timer);
    let s;
    try { s = await api.get('/netbird'); } catch (e) { s = { message: e.message }; }
    if (stopped) return;
    if (!document.querySelector('.modal-back')) draw(s);
    timer = setTimeout(load, s.loginUrl || s.state === 'connecting' ? 3000 : 20000);
  }

  function connectDialog(s, withKey) {
    const key = h('input', { type: 'password', autocomplete: 'off', spellcheck: false, placeholder: 'e.g. A1B2C3D4-' });
    const mgmt = h('input', { type: 'url', placeholder: 'Leave empty for netbird.io, or your own server', value: s.management?.replace(/:443$/, '') || '' });
    const err = h('div.error-text');
    const body = h('div.stack',
      withKey ? h('p.muted', 'In the NetBird dashboard: ', h('strong', 'Setup Keys'),
        ' → create a key, then paste it here. It\'s passed to NetBird in a root-only file and not stored by the dashboard.')
        : h('p.muted', 'You get a link to open in your browser. Log in there, and this machine joins your network.'),
      withKey ? h('label.field', 'Setup key', key) : null,
      h('label.field', 'Management server (optional)', mgmt), err);
    return modal(withKey ? 'Connect with a setup key' : 'Log in with a browser', body, [
      { label: 'Cancel', value: null },
      { label: withKey ? 'Connect' : 'Get login link', class: 'primary', onclick: async () => {
        try {
          if (withKey) {
            await api.post('/netbird/up', { setupKey: key.value, managementUrl: mgmt.value.trim() });
            toast('NetBird connected.');
          } else {
            const r = await api.post('/netbird/login', { managementUrl: mgmt.value.trim() });
            if (r.output) window.open(r.output, '_blank', 'noopener');
            else toast('NetBird connected.');
          }
          return true;
        } catch (e) { err.textContent = e.message; return false; }
      } }]).then(() => load());
  }

  function draw(s) {
    const state = { connected: ['good', 'Connected'], 'needs-login': ['warn', 'Needs login'], connecting: ['warn', 'Connecting'],
      stopped: ['idle', 'Off'] }[s.state] || ['idle', s.state || 'Unknown'];
    const opts = {
      title: 'NetBird VPN',
      status: h('span.status', { class: state[0] }, state[1]),
      actions: logsLink(node, 'netbird.service'),
      intro: 'A mesh VPN client: reach this machine from anywhere you run NetBird.',
    };
    if (!s.installed) { swap(card(opts, h('div.notice', s.message || 'NetBird isn\'t installed on this machine.'))); return; }
    const sw = toggleRow({ checked: s.enabled || s.running, title: 'NetBird service', desc: 'Stays connected across reboots and updates.',
      onchange: async (on, input) => {
        if (!on && !await confirmAction('Turn off NetBird', 'If you reach this server over NetBird, turning it off cuts that connection.', 'Turn off')) { input.checked = true; return; }
        input.disabled = true;
        try { await api.post('/netbird/service', { enabled: on }); toast(`NetBird ${on ? 'on' : 'off'}.`); }
        catch (e) { toast(e.message, true); input.checked = !on; }
        input.disabled = false;
        load();
      } });
    const down = h('button.btn.danger', { onclick: async () => {
      if (!await confirmAction('Disconnect NetBird', 'This machine leaves the NetBird network until you connect again. If you reach it over NetBird, you lose that connection.', 'Disconnect')) return;
      if (await busy(down, () => api.post('/netbird/down'), 'Disconnected.')) load();
    } }, 'Disconnect');
    const actions = s.running ? h('div.row.card-section',
      !s.connected ? h('button.btn.primary', { onclick: () => connectDialog(s, true) }, 'Connect with setup key') : null,
      !s.connected ? h('button.btn', { onclick: () => connectDialog(s, false) }, 'Log in with browser') : null,
      s.connected || s.state === 'connecting' ? down : null) : null;
    const peers = (s.peers || []);
    swap(card(opts, sw,
      s.loginUrl ? h('div.notice.warn.card-section', 'Waiting for the browser login: ',
        h('a', { href: s.loginUrl, target: '_blank', rel: 'noopener' }, 'open the login link')) : null,
      s.message ? h('pre.output.card-section', s.message) : null,
      s.connected ? h('div.card-section', kv([['NetBird IP', h('span.mono', s.ip)], ['Name', h('span.mono', s.fqdn || '—')],
        ['Server', [s.management, s.signalConnected ? null : h('span.status.warn', { style: { marginLeft: '8px' } }, 'signal down')]],
        ['Peers', `${s.peersConnected} of ${s.peersTotal} connected`], ['Version', s.version || '—']])) : null,
      actions,
      s.connected && peers.length ? h('div.card-section', table(['Peer', 'IP', 'Status', 'Connection', 'Latency', 'Traffic in / out'],
        peers.map((p) => h('tr', h('td.mono', p.fqdn), h('td.mono', p.ip),
          h('td', h('span.status', { class: p.status === 'Connected' ? 'good' : 'idle' }, p.status)),
          h('td', p.connection || '—'), h('td.num-cell', p.latencyMs ? `${p.latencyMs} ms` : '—'),
          h('td.num-cell.muted', `${bytes(p.received)} / ${bytes(p.sent)}`))))) : null));
  }

  const swap = (next) => clear(el, next);
  load();
  return { el, stop: () => { stopped = true; clearTimeout(timer); } };
}
