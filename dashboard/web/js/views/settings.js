import { h, clear, busy, toast, card, kv, toggleRow, loadingCard, errorNotice } from '../ui.js';
import { featureCards, CLAIMED_SERVICES } from './features.js';

// System → General: the node's name, its clock, and the services that have no other home.
// Network settings are under System → Network; reboot and shut down are in the node's ⋯ menu.
export function renderSettings(el, { api, node, refreshNodes }) {
  const top = h('div.card-slot', loadingCard());
  const services = featureCards(api, node, { services: { except: CLAIMED_SERVICES }, title: 'Services',
    intro: 'Other system services you can turn on or off. SSH is under Network, Docker under Apps → Docker settings.' });
  let stopped = false;
  clear(el, h('div.stack', top, services));

  async function load() {
    try {
      const [s, zones] = await Promise.all([api.get('/settings'), api.get('/settings/timezones')]);
      if (!stopped) draw(s, zones || []);
    } catch (e) {
      clear(top, errorNotice(e));
    }
  }

  function draw(s, zones) {
    const hostname = h('input', { type: 'text', value: s.hostname, spellcheck: false });
    const saveHost = h('button.btn.primary', { onclick: async () => {
      if (await busy(saveHost, () => api.post('/settings/hostname', { hostname: hostname.value.trim() }), 'Hostname changed.')) {
        refreshNodes?.();
        load();
      }
    } }, 'Save');

    const tz = h('select', zones.map((z) => h('option', { value: z }, z)));
    tz.value = s.timezone;
    const saveTz = h('button.btn.primary', { onclick: async () => {
      if (await busy(saveTz, () => api.post('/settings/timezone', { timezone: tz.value }), 'Time zone changed.')) load();
    } }, 'Save');

    clear(top, h('div.grid.two',
      card({ title: 'Hostname', foot: 'Letters, digits and dashes. Takes effect at once; mDNS/DHCP names may take a moment to follow.' },
        h('div.form-grid', h('label.field', 'Hostname', hostname), h('div.row', saveHost))),
      card({ title: 'Date and time' },
        kv([['Node time', new Date(s.time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'medium' })],
          ['Synchronized', s.ntpSynced ? h('span.status.good', 'Yes') : h('span.status.warn', 'No')]]),
        h('div.form-grid', h('label.field', 'Time zone', tz), h('div.row', saveTz)),
        h('div.card-section', toggleRow({ checked: s.ntp, title: 'Network time (NTP)', desc: 'Keep the clock in sync automatically.',
          label: 'Network time', onchange: async (on, input) => {
            input.disabled = true;
            try { await api.post('/settings/ntp', { enabled: on }); toast(`Network time ${on ? 'on' : 'off'}.`); }
            catch (e) { toast(e.message, true); input.checked = !on; }
            input.disabled = false;
          } })))));
  }

  load();
  return () => { stopped = true; };
}
