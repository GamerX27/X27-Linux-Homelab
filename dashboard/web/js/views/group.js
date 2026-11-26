import { h, clear, segmented } from '../ui.js';

// A node tab made of sub-tabs: a pill row over one of the existing views, rendered with the
// same context. The sub-tab is in the address (#/n/<id>/<tab>/<sub>), so a reload or a shared
// link lands on it. The sub-view may put its filter, refresh and main button next to the
// pills, in ctx.tools.
// sections: [[id, label, render], …]; the first is the default.
export function renderGroup(sections) {
  return (el, ctx) => {
    const cur = sections.find(([id]) => id === ctx.sub) || sections[0];
    const body = h('div');
    const tools = h('div.group-tools');
    const pills = segmented(sections.map(([id, label]) => [id, label]), cur[0],
      (id) => { location.hash = `#/n/${encodeURIComponent(ctx.node.id)}/${ctx.tab}/${id}`; });
    clear(el, h('div.stack', h('div.row', pills, h('span.spacer'), tools), body));
    return cur[2](body, { ...ctx, sub: cur[0], tools });
  };
}
