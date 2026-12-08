// The space (per-user data) the controller is working in. Only used behind Cloudflare Access;
// on a LAN there is a single space and this stays empty.
const KEY = 'lp.space';
let current = '';
try { current = localStorage.getItem(KEY) || ''; } catch {}

export const getSpace = () => current;
export function setSpace(id) {
  current = id || '';
  try { if (current) localStorage.setItem(KEY, current); else localStorage.removeItem(KEY); } catch {}
}
