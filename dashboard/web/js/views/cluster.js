import { h, clear, icon, confirmAction, toast, modal, menu, modalOpen, menuOpen, card, kv, table, loadingCard, errorNotice } from '../ui.js';
import * as api from '../api.js';
import { shareDialog } from './storage.js';

// Settings for the whole fleet, not one node: the virtual IP and its members, and shares
// mounted on several nodes.

const SHARE_STATES = {
  mounted: ['good', 'Mounted'], waiting: ['idle', 'Mounts on use'], mounting: ['warn', 'Mounting'],
  failed: ['crit', 'Failed'], off: ['idle', 'Not mounted'], offline: ['crit', 'Offline'],
};
const source = (m) => m.type === 'smb' ? `//${m.server}/${m.path}` : `${m.server.includes(':') ? `[${m.server}]` : m.server}:${m.path}`;

function ago(unix) {
  if (!unix) return 'never';
  const d = Date.now() / 1000 - unix;
  if (d < 90) return `${Math.max(0, Math.round(d))} s ago`;
  if (d < 3600) return `${Math.round(d / 60)} min ago`;
  if (d < 172800) return `${Math.round(d / 3600)} h ago`;
  return `${Math.round(d / 86400)} days ago`;
}

export function renderCluster(el, { menuButton }) {
  const content = h('div.stack', loadingCard());
  clear(el,
    h('div.page-head', h('div.row', menuButton(), h('div', h('h1', 'Cluster'),
      h('div.sub', 'Settings for all your machines together: one address and shared storage.')))),
    content);
  let timer, stopped = false, cl = null;

  async function load() {
    clearTimeout(timer);
    try {
      const r = await api.get('/api/cluster');
      if (stopped) return;
      cl = r;
      if (!modalOpen() && !menuOpen()) draw();
    } catch (e) { clear(content, errorNotice(e)); }
    if (!stopped) timer = setTimeout(load, 10000);
  }

  const nodeName = (id) => cl.nodes.find((n) => n.id === id)?.name || cl.members.find((m) => m.nodeId === id)?.name || id;
  const ro = () => cl.readOnly;

  // ---- Virtual IP ----

  async function vipDialog() {
    const v = cl.state.vip;
    const on = h('input', { type: 'checkbox', checked: v.enabled || !v.address });
    const addr = h('input', { type: 'text', value: v.address || '', placeholder: '192.168.1.50', spellcheck: false, style: { width: '170px' } });
    const prefix = h('input', { type: 'number', min: 8, max: 30, value: v.prefix || 24, style: { width: '80px' } });
    const failback = h('input', { type: 'checkbox', checked: v.address ? !!v.failback : true });
    let members = (v.members || []).map((m) => m.nodeId);
    if (!members.length) members = ['local'];
    const list = h('ol.member-list');
    const add = h('select', { 'aria-label': 'Add a member' });
    const drawList = () => {
      clear(list, members.map((id, i) => h('li',
        h('span.member-name', nodeName(id), id === 'local' ? h('span.badge.gap-left', 'main machine') : null),
        h('span.faint', `priority ${Math.max(150 - 10 * i, 1)}`),
        h('span.spacer'),
        h('button.btn.small.ghost', { type: 'button', disabled: i === 0, 'aria-label': `Move ${nodeName(id)} up`, onclick: () => { [members[i - 1], members[i]] = [members[i], members[i - 1]]; drawList(); } }, icon('arrow-up', 14)),
        h('button.btn.small.ghost', { type: 'button', disabled: i === members.length - 1, 'aria-label': `Move ${nodeName(id)} down`, onclick: () => { [members[i + 1], members[i]] = [members[i], members[i + 1]]; drawList(); } }, icon('arrow-down', 14)),
        h('button.btn.small.ghost', { type: 'button', 'aria-label': `Remove ${nodeName(id)}`, onclick: () => { members.splice(i, 1); drawList(); } }, icon('x', 14)))));
      const rest = cl.nodes.filter((n) => !members.includes(n.id));
      clear(add, h('option', { value: '' }, rest.length ? 'Add a member' : 'Every node is a member'), rest.map((n) => h('option', { value: n.id }, n.name)));
      add.disabled = !rest.length;
    };
    add.addEventListener('change', () => { if (add.value) { members.push(add.value); drawList(); } });
    drawList();
    const err = h('div.error-text');
    const body = h('div.stack', { 'data-wide': '1' },
      h('label.check-row', on, h('span', h('strong', 'Use a virtual IP'),
        h('div.faint.hint', 'An extra address on your LAN. Pick a free one in the same subnet as every member.'))),
      h('div.form-grid', h('label.field', 'Address', addr), h('label.field', 'Prefix', prefix)),
      h('div.field', h('span', 'Members, highest priority first'), list, add),
      h('p.faint', 'The first member that\'s up holds the address. The main machine doesn\'t have to be one: then the address and the dashboard on it live only on the other members.'),
      h('label.check-row', failback, h('span', h('strong', 'Move back to the first member by itself'),
        h('div.faint.hint', 'Off: the address stays where it is until you move it ("Move virtual IP here").'))),
      err);
    const r = await modal(v.address ? 'Virtual IP' : 'Set up the virtual IP', body, [
      { label: 'Cancel', value: null },
      { label: 'Save', class: 'primary', onclick: async () => {
        err.textContent = '';
        const b = { enabled: on.checked, address: addr.value.trim(), prefix: Number(prefix.value), members, failback: failback.checked };
        if (b.enabled && (!b.address || members.length < 2)) { err.textContent = 'Enter an address and pick at least two members.'; return false; }
        try { return await api.post('/api/cluster/vip', b); } catch (e) { err.textContent = e.message; return false; }
      } }]);
    if (!r) return;
    toast(on.checked ? 'Virtual IP set up. The dashboard\'s certificate may have changed: browsers and MCP clients warn once more.' : 'Virtual IP turned off.');
    if (r.output === 'restart') setTimeout(() => location.reload(), 5000);
    else setTimeout(load, 1500);
  }

  async function moveVIP(m) {
    if (!await confirmAction(`Move the virtual IP to ${m.name}`,
      `Every member but ${m.name} gives the address up, and ${m.name} takes it. `
      + 'The dashboard on the virtual IP is away for a few seconds.', 'Move it', false)) return;
    toast(`Moving the virtual IP to ${m.name}`);
    try { const r = await api.post('/api/cluster/switchover', { to: m.nodeId }); toast(r.output || 'Moved.'); }
    catch (e) { toast(e.message, true); }
    load();
  }

  function vipCard() {
    const v = cl.state.vip;
    const holder = cl.members.find((m) => m.nodeId === cl.holder);
    const status = !v.address ? h('span.badge', 'not set up') : !v.enabled ? h('span.badge', 'off')
      : h('span.status', { class: holder ? 'good' : 'crit' }, holder ? `held by ${holder.name}` : 'nobody holds it');
    const rows = cl.members.map((m) => {
      const vs = m.vip;
      let st;
      if (!m.online) st = h('span.status.crit', { title: m.error || '' }, 'Offline');
      else if (vs?.holds) st = h('span.status.good', 'Holds it');
      else if (vs?.releasing) st = h('span.status.warn', 'Giving it up');
      else if (vs && !vs.active) st = h('span.status.crit', 'keepalived isn\'t running');
      else if (vs?.error) st = h('span.status.warn', { title: vs.error }, 'Problem');
      else st = h('span.status.idle', 'Standby');
      const copied = m.nodeId === 'local' ? h('span.faint', 'main machine') : !m.sync ? h('span.faint', '—')
        : m.sync.error ? h('span.error-text', { title: m.sync.error }, 'copy failed') : h('span.faint', ago(m.sync.at));
      return h('tr',
        h('td', h('strong', m.name), m.nodeId === 'local' ? h('span.badge.gap-left', 'main machine') : null,
          vs?.error && m.online ? h('div.sub.error-text', vs.error) : null),
        h('td.num-cell', m.priority),
        h('td', st),
        h('td', copied),
        h('td.actions', v.enabled && !vs?.holds && m.online && !ro()
          ? h('button.btn.small', { onclick: () => moveVIP(m), title: `Move the virtual IP to ${m.name}` }, 'Move virtual IP here') : null));
    });
    return card({
      title: 'Virtual IP',
      status,
      actions: h('button.btn', { class: v.address ? '' : 'primary', disabled: ro(), onclick: vipDialog }, v.address ? 'Edit' : 'Set up'),
      intro: 'One address on your LAN for the dashboard, held by whichever member is up.',
      help: [h('p', 'If the member holding it, or its dashboard, stops, the next member takes it within a few seconds.'),
        h('p', 'A member that isn\'t the main machine serves the dashboard there with the paired machines, API tokens and cluster settings it was last sent. Changes made there aren\'t kept.')],
    },
    v.address ? kv([['Address', h('span.mono', `${v.address}/${v.prefix}`)],
      ['Failback', v.failback ? 'Moves back to the first member by itself' : 'Stays where it is until moved']]) : null,
    cl.members.length ? table(['Member', 'Priority', 'Status', 'Copy of the main machine\'s state', ''], rows) : null);
  }

  // ---- Shared storage ----

  function nodesPicker(sel = []) {
    const all = h('input', { type: 'radio', name: 'share-nodes', checked: !sel.length });
    const some = h('input', { type: 'radio', name: 'share-nodes', checked: !!sel.length });
    const boxes = cl.nodes.map((n) => h('label.check-row', h('input', { type: 'checkbox', value: n.id, checked: sel.includes(n.id) }), h('span', n.name)));
    const list = h('div.share-node-list', { class: sel.length ? '' : 'hidden' }, boxes);
    const sync = () => list.classList.toggle('hidden', !some.checked);
    all.addEventListener('change', sync);
    some.addEventListener('change', sync);
    return {
      el: h('div.field', h('span', 'Mount it on'),
        h('label.check-row', all, h('span', h('strong', 'Every machine'), h('span.muted', ' · machines paired later get it too'))),
        h('label.check-row', some, h('span', h('strong', 'Chosen machines'))), list),
      body: () => ({ nodes: some.checked ? boxes.map((b) => b.querySelector('input')).filter((i) => i.checked).map((i) => i.value) : [] }),
    };
  }

  async function shareEdit(sh) {
    const picker = nodesPicker(sh?.nodes || []);
    let people = [];
    try { people = (await api.get('/api/n/local/users')).users || []; } catch { /* the main node's users only help pick an owner */ }
    const v = await shareDialog({ m: sh, title: sh ? `Edit cluster share ${sh.name}` : 'Add cluster share', people,
      exports: (server) => api.get(`/api/n/local/storage/exports?server=${encodeURIComponent(server)}`),
      test: (b) => api.post('/api/n/local/storage/test-mount', b),
      saveLabel: sh ? 'Save' : 'Add and mount everywhere',
      extra: picker,
      save: async (b) => {
        if (b.nodes && b.nodes.length === 0 && picker.el.querySelectorAll('input[type=radio]')[1].checked) throw new Error('Pick at least one node.');
        const r = await api.post(sh ? `/api/cluster/shares/${encodeURIComponent(sh.name)}` : '/api/cluster/shares', b);
        const bad = (r.nodes || []).filter((n) => n.state === 'failed' || n.state === 'offline');
        toast(bad.length ? `${b.name} saved; it couldn't be mounted on ${bad.map((n) => n.name).join(', ')} yet.` : `${b.name} is mounted on ${(r.nodes || []).length} machine(s).`, bad.length > 0);
      } });
    if (v) load();
  }

  async function shareRemove(sh) {
    if (!await confirmAction(`Remove ${sh.name}`, `/var/mnt/${sh.name} is unmounted on every machine and the share is deleted from the cluster, with its stored password. The files on ${sh.server} aren't touched. Containers that use the folder see an empty folder afterwards.`, 'Remove')) return;
    try { await api.del(`/api/cluster/shares/${encodeURIComponent(sh.name)}`); toast(`${sh.name} removed.`); } catch (e) { toast(e.message, true); }
    load();
  }

  function sharesCard() {
    const rows = cl.state.shares.map((sh) => {
      const per = cl.shares[sh.name] || [];
      return h('tr',
        h('td', h('strong', sh.name), h('div.sub.mono', `/var/mnt/${sh.name}`)),
        h('td', h('span.mono', source(sh)), h('div.sub', [sh.type.toUpperCase(), sh.readOnly ? 'read-only' : null, sh.dockerWaits ? 'Docker waits' : null].filter(Boolean).join(' · '))),
        h('td', sh.nodes.length ? sh.nodes.map(nodeName).join(', ') : 'every node'),
        h('td', per.length ? h('div.node-chips', per.map((n) => {
          const [cls, label] = SHARE_STATES[n.state] || ['idle', n.state || 'unknown'];
          return h('span.status', { class: cls, title: n.error || '' }, `${n.name}: ${label}`);
        })) : h('span.faint', 'checking'),
        per.filter((n) => n.error).map((n) => h('div.sub.error-text.pre-wrap', `${n.name}: ${n.error}`))),
        h('td.actions', menu([
          { label: 'Edit', disabled: ro(), onclick: () => shareEdit(sh) },
          { label: 'Try again on every machine', disabled: ro(), onclick: async () => {
            try { await api.post(`/api/cluster/shares/${encodeURIComponent(sh.name)}/retry`); toast('Checked every node.'); } catch (e) { toast(e.message, true); }
            load();
          } },
          { label: 'Copy compose line', onclick: async () => {
            try { await navigator.clipboard.writeText(`- /var/mnt/${sh.name}:/${sh.name}`); toast('Copied.'); } catch { toast('Couldn\'t copy', true); }
          } },
          { label: 'Remove', danger: true, disabled: ro(), onclick: () => shareRemove(sh) },
        ], `Actions for ${sh.name}`)));
    });
    return card({
      title: 'Shared storage',
      actions: h('button.btn.primary', { disabled: ro(), onclick: () => shareEdit(null) }, 'Add share'),
      intro: ['NFS and SMB shares mounted at the same ', h('code', '/var/mnt/<name>'), ' on every machine, or the ones you pick.'],
      help: [h('p', 'A compose file that uses it, like ', h('code', '- /var/mnt/media:/media'),
        ', then works on any of them, so an app can move between machines without carrying its data.'),
      h('p', 'Each machine tests the share before mounting it, and a machine that\'s off gets it when it\'s back. On each machine it shows under Files → Network shares as Managed by Cluster.')],
    }, table(['Name', 'Share', 'Machines', 'Status', ''], rows, 'No cluster shares yet.'));
  }

  function draw() {
    clear(content,
      ro() ? h('div.notice.warn', 'This machine is standing in for the main machine. You can look at the cluster here; change it on the main machine.') : null,
      vipCard(), sharesCard());
  }

  load();
  return () => { stopped = true; clearTimeout(timer); };
}
