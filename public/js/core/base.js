// Screens can be served under /screen/… (the one path Cloudflare Access lets through, see
// docs/cloudflare-tunnel.md). Everything a page fetches must then stay under that prefix.
export const BASE = location.pathname === '/screen' || location.pathname.startsWith('/screen/') ? '/screen' : '';

/** Prefix same-origin absolute paths ("/media/x.jpg") with the base; leave everything else alone. */
export const withBase = (u) => (typeof u === 'string' && u.startsWith('/') && !u.startsWith('//') ? BASE + u : u);
