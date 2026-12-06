import { renderNodeHub } from './nodehub.js';
import { renderSettings } from './settings.js';
import { renderNetwork } from './network.js';
import { renderUsers } from './users.js';
import { renderLogs } from './journal.js';
import { renderTerminal } from './terminal.js';
import { renderExport } from './backup.js';

// The System hub: the settings, network, users, journal, shell and export pages of one node at
// a time, over the shared hub layout with its node picker. #/system?node=<id> for General;
// the others add their suffix, and Logs keeps its ?unit= in the query.
export const renderSystemHub = (el, ctx) => renderNodeHub(el, { ...ctx, base: '#/system', title: 'System',
  sub: 'Settings, network, users, logs and a shell on any node',
  sections: [
    ['general', 'General', renderSettings],
    ['network', 'Network', renderNetwork],
    ['users', 'Users', renderUsers],
    ['logs', 'Logs', renderLogs],
    ['terminal', 'Terminal', renderTerminal],
    ['export', 'Export & import', renderExport],
  ] });
