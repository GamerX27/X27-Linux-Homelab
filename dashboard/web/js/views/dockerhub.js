import { renderDockerImages, renderDockerVolumes, renderDockerSettings } from './docker.js';
import { renderBackups } from './backup.js';
import { renderNodeHub } from './nodehub.js';
import { renderApps } from './apps.js';

// #/apps is the Apps list (every app on every machine). The Docker pages most people never
// need sit under it as "Advanced", one machine at a time: #/apps/<section>?node=<id>.
const ADVANCED = [['backups', 'Backups', renderBackups], ['images', 'Images', renderDockerImages],
  ['volumes', 'Volumes & networks', renderDockerVolumes], ['engine', 'Docker settings', renderDockerSettings]];

export function renderDockerHub(el, ctx) {
  if (ADVANCED.some(([id]) => id === ctx.section)) {
    return renderNodeHub(el, { ...ctx, base: '#/apps', suffixFirst: true, back: ['#/apps', 'Apps'],
      title: 'Docker', sub: 'Backups, images, volumes and Docker\'s own settings', sections: ADVANCED });
  }
  return renderApps(el, ctx);
}
