import { h, clear, busy, confirmAction, toast, card, kv, loadingCard, errorNotice } from '../ui.js';
import * as mainApi from '../api.js';
import { featureCards, netbirdCard } from './features.js';

// Network: the node's IPv4 connections, how to reach its dashboard, SSH and NetBird.
export function renderNetwork(el, { api, node, refreshNodes }) {
  const connSlot = h('div.card-slot', loadingCard());
  const dashSlot = h('div.card-slot');
  const nb = netbirdCard(api, node);
  const ssh = featureCards(api, node, { services: ['ssh'], title: 'Remote access',
    intro: 'Logins over SSH. The dashboard\'s terminal works without it.' });
  const content = h('div.stack', connSlot, dashSlot, ssh, nb.el);
  let netTimer, stopped = false;
  clear(el, content);

  async function load() {
    try {
      const [n, d] = await Promise.all([api.get('/settings/network').catch(() => null), api.get('/dashboard').catch(() => null)]);
      if (stopped) return;
      clear(connSlot, networkCard(n));
      clear(dashSlot, dashboardCard(d));
    } catch (e) {
      clear(connSlot, errorNotice(e));
    }
  }

  // Waits for the main node's dashboard on its new port, then moves the page there.
  async function follow(port) {
    const url = `${location.protocol}//${location.hostname}:${port}/`;
    const note = h('div.notice.warn', `Restarting on port ${port}. This page moves to `, h('a', { href: url }, url), ' when it\'s back.');
    content.prepend(note);
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      try { await fetch(url, { mode: 'no-cors', cache: 'no-store' }); location.href = url; return; } catch { /* not up yet */ }
    }
    note.textContent = `The dashboard didn't answer on port ${port}. Check it with: dashboard status`;
  }

  // How to reach this node's dashboard: its addresses, port and certificate.
  function dashboardCard(d) {
    if (!d) return null;
    const port = h('input.port-input', { type: 'number', min: 1, max: 65535, value: d.port });
    const savePort = h('button.btn', { disabled: d.dev, onclick: async () => {
      const p = Number(port.value);
      if (p === d.port) return;
      if (!await confirmAction('Change port', `The dashboard on ${node.name} restarts on port ${p}.`
        + (node.local ? ' This page moves to the new address.' : ' The main machine reaches it there from now on.'), 'Change port', false)) return;
      const r = await busy(savePort, () => node.local ? api.post('/dashboard/port', { port: p }) : mainApi.post(`/api/nodes/${node.id}/port`, { port: p }));
      if (r && node.local) follow(p);
      else if (r) setTimeout(() => refreshNodes?.(), 4000);
    } }, 'Save');
    const copyFp = h('button.btn.ghost.small', { onclick: async () => {
      try { await navigator.clipboard.writeText(d.fingerprint); toast('Fingerprint copied.'); } catch { toast('Couldn\'t copy', true); }
    } }, 'Copy');
    return card({
      title: 'Dashboard access',
      status: h('span.badge', d.mode === 'main' ? 'main machine' : 'machine'),
      intro: 'Where this machine\'s dashboard answers, and the certificate browsers and MCP clients see.',
      foot: [d.mode === 'main' ? ['A ', h('a', { href: '#/settings/cluster' }, 'virtual IP'), ' that reaches the dashboard whichever machine is up is set up under Settings → Cluster. '] : null,
        'Same as ', h('code', 'dashboard status'), ' and ', h('code', 'dashboard port'), ' on the machine; pairing and turning the dashboard off are done there.'],
    },
    kv([
      ['Addresses', (d.addresses || []).map((ip) => h('div.mono', `https://${ip.includes(':') ? `[${ip}]` : ip}:${d.port}`))],
      ['Certificate', h('span.token-row', h('code.wrap', d.fingerprint), copyFp)],
      d.mode === 'node' ? ['Paired', d.paired ? 'Yes, with this main machine' : 'No'] : null,
    ]),
    h('div.form-grid.narrow', h('label.field', 'Port', port), h('div.row', savePort)),
    d.dev ? h('p.faint.hint', 'The dev server takes its port from --port.') : null);
  }

  // IPv4 per connection. A change is reverted by the node unless it's kept in time, so a
  // wrong address can't lock it out; the main node keeps a paired node's change itself
  // once it answers on the new address.
  function networkCard(n) {
    if (!n) return card({ title: 'Connections' }, h('div.notice', 'Network settings aren\'t available on this machine.'));
    clearInterval(netTimer);
    const ip = (a) => a.split('/')[0];
    const list = (v) => v.split(/[\s,]+/).filter(Boolean);
    const moveNote = h('div');
    let pendingNote = null;
    if (n.pending) {
      const left = h('strong');
      const tick = () => {
        const sec = n.pending.deadline - Math.floor(Date.now() / 1000);
        if (sec <= 0) { clearInterval(netTimer); load(); return; }
        left.textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
      };
      tick();
      // A paired node's change is kept by the main node, so look for that every 5 s.
      let ticks = 0;
      netTimer = setInterval(() => { tick(); if (!node.local && ++ticks % 5 === 0) load(); }, 1000);
      const keep = h('button.btn.primary', { onclick: async () => {
        if (await busy(keep, () => api.post('/settings/network/keep'), 'Network settings kept.')) load();
      } }, 'Keep');
      const revert = h('button.btn', { onclick: async () => {
        if (await busy(revert, () => api.post('/settings/network/revert'), 'Network settings reverted.')) setTimeout(load, 2000);
      } }, 'Revert now');
      pendingNote = h('div.notice.warn.pending-change',
        h('span.spacer', `The change to ${n.pending.name} goes back in `, left, ' unless you keep it.'),
        keep, revert);
    }

    const conn = (c) => {
      const mode = h('select', h('option', { value: 'auto' }, 'DHCP'), h('option', { value: 'manual' }, 'Static'));
      mode.value = c.method === 'manual' ? 'manual' : 'auto';
      const lease = c.method === 'manual' ? null : c.current;
      const addr = h('input', { type: 'text', spellcheck: false, autocapitalize: 'off', placeholder: '192.168.1.10/24',
        value: (c.method === 'manual' ? c.addresses : lease.addresses).join(', ') });
      const gw = h('input', { type: 'text', spellcheck: false, autocapitalize: 'off', placeholder: '192.168.1.1',
        value: c.method === 'manual' ? c.gateway : lease.gateway });
      const dns = h('input', { type: 'text', spellcheck: false, autocapitalize: 'off', value: c.dns.join(', '),
        placeholder: c.method === 'manual' ? '1.1.1.1, 9.9.9.9' : 'From DHCP' });
      const staticFields = [h('label.field', 'Address / prefix', addr), h('label.field', 'Gateway', gw)];
      const show = () => staticFields.forEach((f) => f.classList.toggle('hidden', mode.value !== 'manual'));
      mode.onchange = show;
      show();

      const save = h('button.btn.primary', { disabled: !!n.pending, onclick: async () => {
        const body = { method: mode.value, addresses: mode.value === 'manual' ? list(addr.value) : [],
          gateway: mode.value === 'manual' ? gw.value.trim() : '', dns: list(dns.value) };
        const here = node.local && c.current.addresses.some((a) => ip(a) === location.hostname);
        const moving = here && body.method === 'manual' && body.addresses.length && !body.addresses.some((a) => ip(a) === location.hostname);
        const lost = here && body.method === 'auto' && c.method === 'manual';
        if (!await confirmAction('Change network', `${c.device} on ${node.name} is reconfigured. If you don't keep the change within `
          + `${Math.round(n.revertAfter / 60)} minutes, it goes back to how it is now.`
          + (moving ? ` This page loses the machine; open it on the new address to keep the change.` : '')
          + (lost ? ' DHCP may give the machine another address; if this page loses it, the change goes back by itself.' : ''), 'Apply', false)) return;
        const r = await busy(save, () => node.local ? api.post(`/settings/network/${encodeURIComponent(c.uuid)}`, body)
          : mainApi.post(`/api/nodes/${encodeURIComponent(node.id)}/network/${encodeURIComponent(c.uuid)}`, body));
        if (!r) return;
        if (moving) {
          const url = `${location.protocol}//${ip(body.addresses[0])}${location.port ? `:${location.port}` : ''}/${location.hash}`;
          clear(moveNote, h('div.notice.warn.card-section', 'Applying. Open ',
            h('a', { href: url }, url), ', log in and press Keep on this page there.'));
        } else if (r.movedTo) {
          clear(moveNote, h('div.notice.card-section',
            `The main node follows ${node.name} to ${r.movedTo} and keeps the change once it answers there.`));
          setTimeout(() => refreshNodes?.(), 8000);
        }
        setTimeout(load, 3000);
      } }, 'Apply');

      const cur = c.current;
      return h('div.conn',
        h('div', h('strong.mono', c.device), h('span.faint', ` ${c.name}`)),
        kv([['Address', h('span.mono', cur.addresses.join(', ') || '—')], ['Gateway', h('span.mono', cur.gateway || '—')],
          ['DNS', h('span.mono', cur.dns.join(', ') || '—')]]),
        h('div.form-grid', h('label.field', 'IPv4', mode), ...staticFields, h('label.field', 'DNS servers', dns), h('div.row', save)));
    };

    return card({
      title: 'Connections',
      intro: 'IPv4 address and DNS per connection. A change goes back by itself unless you keep it.',
      help: [h('p', 'Set through NetworkManager. DNS servers are separated by commas; with DHCP they replace the ones the network hands out. Leave them empty to use those.'),
        h('p', `After Apply you have ${Math.round((n.revertAfter || 120) / 60)} minutes to press Keep, so a wrong address can't lock you out.`)],
    }, pendingNote,
    n.connections.length ? n.connections.map(conn) : h('div.faint', 'No network connections found.'),
    moveNote);
  }

  load();
  return () => { stopped = true; clearInterval(netTimer); nb.stop(); };
}
