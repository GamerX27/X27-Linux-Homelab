import { Terminal } from '../../vendor/xterm.mjs';
import { FitAddon } from '../../vendor/addon-fit.mjs';
import { h, clear } from '../ui.js';

export function renderTerminal(el, { api, node, me }) {
  const status = h('span.status.idle', 'Connecting…');
  const reconnect = h('button.btn.small.hidden', 'Reconnect');
  const wrap = h('div.term-wrap');
  clear(el, h('div.stack',
    h('div.row', status, h('span.faint', `· shell as ${me.user} on ${node.name} · keeps running for 15 min if the connection drops`), h('span.spacer'), reconnect),
    wrap));

  const term = new Terminal({
    cursorBlink: true,
    fontFamily: 'ui-monospace, "JetBrains Mono", "Cascadia Code", Menlo, Consolas, monospace',
    fontSize: 13.5,
    theme: { background: '#0f0f0e', foreground: '#e8e7e2', cursor: '#3987e5', selectionBackground: '#184f95' },
    scrollback: 5000,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(wrap);
  let ws, retry = 0, retryTimer, gone = false;
  // The shell lives on the node and outlives this connection: the same id (one per browser
  // tab and node) reattaches to it after a drop or when coming back to this tab, and
  // `since` asks only for the output not shown yet.
  const store = `term-session:${node.id}`;
  let sessionId = (() => { try { return sessionStorage.getItem(store); } catch { return null; } })();
  let shown = 0; // bytes of shell output written to this screen
  const newSession = () => {
    sessionId = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
    try { sessionStorage.setItem(store, sessionId); } catch {}
    shown = 0;
  };
  if (!sessionId) newSession();
  const sendSize = () => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
  };
  const doFit = () => { try { fit.fit(); } catch {} sendSize(); };
  const setStatus = (cls, text) => { status.className = `status ${cls}`; status.textContent = text; };

  function connect() {
    clearTimeout(retryTimer);
    reconnect.classList.add('hidden');
    setStatus('idle', retry ? 'Reconnecting…' : 'Connecting…');
    const sock = ws = new WebSocket(api.wsURL(`/terminal?session=${sessionId}&since=${shown}`));
    sock.binaryType = 'arraybuffer';
    sock.onopen = () => {
      retry = 0;
      setStatus('good', 'Connected');
      doFit();
      term.focus();
    };
    sock.onmessage = (e) => {
      if (typeof e.data === 'string') { term.write(e.data); return; }
      shown += e.data.byteLength;
      term.write(new Uint8Array(e.data));
    };
    sock.onclose = (e) => {
      if (gone || sock !== ws) return;
      if (e.reason === 'ended') {
        // The shell exited (exit, or ended on the node): the next one is a new shell.
        setStatus('idle', 'Shell exited');
        reconnect.textContent = 'New shell';
        reconnect.onclick = () => { newSession(); term.reset(); retry = 0; connect(); };
        reconnect.classList.remove('hidden');
        return;
      }
      if (e.code === 4001) {
        setStatus('warn', 'Opened in another tab');
        reconnect.textContent = 'Take it back';
        reconnect.onclick = () => { retry = 0; connect(); };
        reconnect.classList.remove('hidden');
        return;
      }
      // The connection dropped; the shell and what runs in it carry on. Try again, backing off.
      const wait = Math.min(1000 * 2 ** retry, 15000);
      retry++;
      setStatus('warn', `Connection lost · reconnecting in ${Math.round(wait / 1000)} s`);
      reconnect.textContent = 'Reconnect now';
      reconnect.onclick = () => connect();
      reconnect.classList.remove('hidden');
      retryTimer = setTimeout(connect, wait);
    };
  }
  // Coming back to a sleeping laptop or a background tab: don't wait for the backoff.
  const onVisible = () => { if (!document.hidden && ws?.readyState === WebSocket.CLOSED && retry) connect(); };
  document.addEventListener('visibilitychange', onVisible);

  const onData = term.onData((d) => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'input', data: d })); });
  const ro = new ResizeObserver(() => doFit());
  ro.observe(wrap);
  requestAnimationFrame(() => { doFit(); connect(); });

  return () => {
    gone = true;
    clearTimeout(retryTimer);
    document.removeEventListener('visibilitychange', onVisible);
    ro.disconnect();
    onData.dispose();
    if (ws) ws.close(); // the shell stays on the node; coming back reattaches
    term.dispose();
  };
}
