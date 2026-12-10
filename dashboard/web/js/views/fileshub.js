import { renderNodeHub } from './nodehub.js';
import { renderFiles } from './files.js';
import { renderStorage } from './storage.js';

// The Files hub: the file manager and the network shares of one node at a time, over the
// shared hub layout with its node picker. #/files?node=<id> (the manager, whose own root and
// path follow in the query) and #/files/shares?node=<id>.
export const renderFilesHub = (el, ctx) => renderNodeHub(el, { ...ctx, base: '#/files', title: 'Files',
  sub: 'Home folders and network shares on any machine',
  sections: [
    ['files', 'Files', (b, c) => renderFiles(b, { ...c, filesURL: c.sectionURL })],
    ['shares', 'Network shares', renderStorage],
  ] });
