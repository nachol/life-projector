// WebSocket client with automatic reconnection.
import { BASE } from './base.js';
import { getSpace } from './space.js';

export class Connection extends EventTarget {
  /** @param {Function} hello  @param {{ params?: () => Record<string,string> }} [opts] extra query params for the URL */
  constructor(hello, { params } = {}) {
    super();
    this.hello = hello;
    this.params = params;
    this.ws = null;
    this.connected = false;
    this.retry = 0;
    this.queue = [];
    this.closed = false;
    this.connect();
  }

  url() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const q = new URLSearchParams(Object.entries(this.params?.() || {}).filter(([, v]) => v)).toString();
    return `${proto}//${location.host}${BASE}/ws${q ? `?${q}` : ''}`;
  }

  connect() {
    if (this.closed) return;
    const ws = new WebSocket(this.url());
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.connected = true;
      ws.send(JSON.stringify({ t: 'hello', token: localStorage.getItem('lp.token') || '', ...this.hello() }));
      for (const m of this.queue.splice(0)) ws.send(m);
      this.dispatchEvent(new CustomEvent('status', { detail: { connected: true } }));
    };
    ws.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      this.dispatchEvent(new CustomEvent('message', { detail: msg }));
      this.dispatchEvent(new CustomEvent(`msg:${msg.t}`, { detail: msg }));
    };
    ws.onclose = (e) => {
      this.connected = false;
      this.dispatchEvent(new CustomEvent('status', { detail: { connected: false, code: e.code } }));
      if (e.code === 4001) this.dispatchEvent(new CustomEvent('auth-required'));
      // Several failures in a row: the page may want to check whether its login expired.
      if (this.retry >= 2 && this.retry % 3 === 2) this.dispatchEvent(new CustomEvent('failing'));
      const delay = Math.min(8000, 500 * 2 ** this.retry++);
      setTimeout(() => this.connect(), delay);
    };
    ws.onerror = () => {};
  }

  send(msg) {
    const data = JSON.stringify(msg);
    if (this.connected && this.ws.readyState === 1) this.ws.send(data);
    else if (msg.t !== 'audio') this.queue.push(data);
  }

  on(type, fn) { this.addEventListener(`msg:${type}`, (e) => fn(e.detail)); }

  close() { this.closed = true; this.ws?.close(); }
}

export async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  const token = localStorage.getItem('lp.token');
  if (token) headers['x-access-token'] = token;
  if (getSpace()) headers['x-lp-space'] = getSpace();
  if (opts.json !== undefined) { headers['content-type'] = 'application/json'; opts.body = JSON.stringify(opts.json); }
  // redirect: 'manual' — behind Cloudflare Access an expired session answers with a redirect to
  // the login page, which fetch can't follow cross-origin. Seeing it means "log in again".
  const res = await fetch(BASE + path, { ...opts, headers, redirect: 'manual' });
  if (res.type === 'opaqueredirect') {
    reloadForLogin();
    throw new Error('session expired');
  }
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

/**
 * 'ok' | 'expired' (Access wants a new login) | 'unauthorized' (server says no) | 'down' (unreachable).
 * Only 'expired' should lead to a reload, so a server that is simply down never causes a reload loop.
 */
export async function sessionState() {
  try {
    const res = await fetch(`${BASE}/api/info`, { redirect: 'manual', cache: 'no-store' });
    if (res.type === 'opaqueredirect') return 'expired';
    if (!res.ok) return 'down';
    const info = await res.json();
    return info.access?.enabled && info.access.role === 'none' ? 'unauthorized' : 'ok';
  } catch {
    return 'down';
  }
}

/** Reload so Cloudflare Access shows its login page; at most once a minute. */
export function reloadForLogin() {
  try {
    const last = Number(sessionStorage.getItem('lp.reloadAt') || 0);
    if (Date.now() - last < 60_000) return;
    sessionStorage.setItem('lp.reloadAt', String(Date.now()));
  } catch {}
  location.reload();
}
