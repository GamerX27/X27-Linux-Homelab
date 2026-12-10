import { h, clear, icon, segmented, menuOpen, modalOpen } from '../ui.js';
import * as api from '../api.js';

// One hub layout for every page that works on a single node: a page head, a row of section
// pills with the section's tools and the node picker (always on the far right), and the
// section's body. The sections are the views the node tabs used to hold, called with the same
// context a tab gives them. The chosen node is remembered once for the whole browser, so every
// hub opens on the same node; the ?node= in the address always wins.
// base: '#/files'; sections: [[id, label, render], …]; the first is the default section.
// suffixFirst: the first section has its own suffix too (when the base is another page).
// back: [href, label] for a link above the title.
export function renderNodeHub(el, { base, title, sub, sections, nodes, menuButton, section, me, refreshNodes, headActions, suffixFirst, back }) {
  const secId = sections.some(([id]) => id === section) ? section : sections[0][0];
  const remembered = () => { try { return localStorage.getItem('hub-node'); } catch { return null; } };
  let innerCleanup = null;
  let sig = null;
  let stopped = false;

  // The address as it is right now: the page keeps it up to date (Files writes the folder
  // into it as you browse), so a redraw reads it fresh instead of using where the page opened.
  const liveQuery = () => new URLSearchParams(location.hash.split('?')[1] || '');

  // A section's address: the first section is the hub itself, the others get a suffix. extra
  // carries the section's own query ('&path=…'), already without its leading '?'.
  const sectionURL = (id, nodeId, extra = '') =>
    `${base}${id === sections[0][0] && !suffixFirst ? '' : `/${id}`}?node=${encodeURIComponent(nodeId)}${extra}`;

  // Which node the page shows: the address, then the remembered one, then the local node. The
  // node list may still be loading when the page opens (it arrives after the first render), so
  // a node from the address or memory is taken as it is; only a loaded list can veto it.
  const pick = (query, list) => {
    const fromURL = query.get('node');
    if (fromURL && (!list.length || list.some((n) => n.id === fromURL))) return fromURL;
    const r = remembered();
    if (r && (!list.length || list.some((n) => n.id === r))) return r;
    return (list.find((n) => n.local) || list[0])?.id || 'local';
  };
  // The nodes in the picker with their online state, plus the shown node's: redraw when this
  // changes, and only then, so a quiet refresh doesn't throw away a selection or a shell.
  const signature = (list, nodeId) => `${list.map((n) => `${n.id}:${n.online}`).join(',')}|${list.find((n) => n.id === nodeId)?.online ?? '?'}`;

  function draw() {
    if (innerCleanup) { try { innerCleanup(); } catch {} innerCleanup = null; }
    const query = liveQuery();
    const list = nodes().filter((n) => !n.absent);
    const nodeId = pick(query, list);
    sig = signature(list, nodeId);
    // Another node means another home folder, journal and engine, so the extra query is dropped.
    const go = (id) => {
      try { localStorage.setItem('hub-node', id); } catch {}
      location.hash = sectionURL(secId, id);
    };
    const tools = h('div.group-tools');
    const nodeSel = h('select', { 'aria-label': 'Machine', style: { width: 'auto' }, onchange: () => go(nodeSel.value) },
      list.length ? list.map((n) => h('option', { value: n.id }, n.name))
        : [h('option', { value: nodeId }, nodeId === 'local' ? me?.hostname || nodeId : nodeId)]);
    nodeSel.value = nodeId;
    // With one machine there's nothing to pick.
    if (list.length <= 1) nodeSel.classList.add('hidden');
    const body = h('div');
    clear(el,
      h('div.page-head', h('div.row', menuButton(), h('div', back ? h('a.back-link', { href: back[0] }, icon('chevron-left', 14), back[1]) : null, h('h1', title), h('div.sub', sub))), headActions || null),
      h('div.stack',
        h('div.row.hub-row',
          segmented(sections.map(([id, label]) => [id, label]), secId, (id) => { location.hash = sectionURL(id, nodeId); }),
          h('span.spacer'), tools, nodeSel),
        body));
    const node = list.find((n) => n.id === nodeId)
      || { id: nodeId, name: nodeId === 'local' ? me?.hostname || nodeId : nodeId, online: true, local: nodeId === 'local' };
    if (!node.online) { clear(body, h('div.notice', `${node.name} is offline.`)); return; }
    // The same context a node tab gives its view, plus the hub's own address builder.
    innerCleanup = sections.find(([id]) => id === secId)[2](body, {
      api: api.node(nodeId), node, getNode: () => nodes().find((x) => x.id === nodeId) || node,
      me, refreshNodes, query, tools, sub: secId, tab: secId,
      sectionURL: (q) => sectionURL(secId, nodeId, q ? `&${q.slice(1)}` : ''),
    });
  }

  const onNodes = () => {
    if (stopped || menuOpen() || modalOpen()) return;
    const list = nodes().filter((n) => !n.absent);
    if (signature(list, pick(liveQuery(), list)) !== sig) draw();
  };
  document.addEventListener('nodes', onNodes);
  draw();
  return () => {
    stopped = true;
    document.removeEventListener('nodes', onNodes);
    if (innerCleanup) { try { innerCleanup(); } catch {} }
  };
}
