// Link preview: GET /api/preview?url=https://example.com
// Fetches a public web page and returns its title, description, preview image and icon,
// so the Notes app can turn a pasted link into "Site title" with a hover thumbnail.
//
// Safety: only http(s); refuses private / local network addresses (checked again after every
// redirect); 6s timeout; reads at most 600 KB; returns metadata only, never the page itself.

const dns = require('dns').promises;
const net = require('net');

const ALLOWED_ORIGINS = [
  'https://olatomiwa-notes.vercel.app',
  'https://notes-notebook-phi.vercel.app',
  'http://localhost:5179',
];
const MAX_BYTES = 600 * 1024;
const TIMEOUT_MS = 6000;
const MAX_REDIRECTS = 4;

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}

async function assertPublic(u) {
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http and https links are supported');
  if (u.username || u.password) throw new Error('Links with passwords are not supported');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) throw new Error('Private address');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some(a => isPrivateIp(a.address))) throw new Error('Private address');
}

async function readLimited(res) {
  const reader = res.body.getReader();
  const chunks = []; let size = 0;
  while (size < MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); size += value.length;
    // the <head> is all we need; stop early once it's closed
    if (Buffer.concat(chunks).toString('latin1').includes('</head>')) break;
  }
  try { await reader.cancel(); } catch (e) {}
  const buf = Buffer.concat(chunks).subarray(0, MAX_BYTES);
  const ct = res.headers.get('content-type') || '';
  const charset = (/charset=([\w-]+)/i.exec(ct) || [])[1] || (/<meta[^>]+charset=["']?([\w-]+)/i.exec(buf.toString('latin1')) || [])[1] || 'utf-8';
  try { return new TextDecoder(charset.toLowerCase()).decode(buf); } catch (e) { return buf.toString('utf8'); }
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”' };
const decode = s => (s || '').replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] === '#') { const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n ? String.fromCodePoint(n) : m; }
  return ENT[e.toLowerCase()] ?? m;
}).replace(/\s+/g, ' ').trim();

function attr(tag, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return m ? (m[2] ?? m[3] ?? m[4] ?? '') : '';
}
function meta(html, keys) {
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    const k = (attr(tag, 'property') || attr(tag, 'name') || attr(tag, 'itemprop')).toLowerCase();
    if (keys.includes(k)) { const v = attr(tag, 'content'); if (v) return decode(v); }
  }
  return '';
}
function absolute(href, base) { try { const u = new URL(href, base); return /^https?:$/.test(u.protocol) ? u.href : ''; } catch (e) { return ''; } }

function parse(html, finalUrl) {
  const head = html.slice(0, html.search(/<\/head>/i) > 0 ? html.search(/<\/head>/i) : html.length);
  const host = new URL(finalUrl).hostname.replace(/^www\./, '');
  const title = meta(head, ['og:title', 'twitter:title']) || decode((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(head) || [])[1]) || host;
  const description = meta(head, ['og:description', 'twitter:description', 'description']);
  let image = absolute(meta(head, ['og:image:secure_url', 'og:image', 'og:image:url', 'twitter:image', 'twitter:image:src', 'image']), finalUrl);
  if (image.startsWith('http:')) image = '';           // the app is served over https
  const site = meta(head, ['og:site_name', 'application-name']) || host;
  let icon = '';
  for (const tag of head.match(/<link\b[^>]*>/gi) || []) {
    const rel = attr(tag, 'rel').toLowerCase();
    if (/(^|\s)(icon|shortcut icon|apple-touch-icon)(\s|$)/.test(rel)) { icon = absolute(attr(tag, 'href'), finalUrl); if (rel.includes('apple')) break; }
  }
  if (!icon) icon = new URL('/favicon.ico', finalUrl).href;
  if (icon.startsWith('http:')) icon = '';
  const clip = (s, n) => s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;
  return { url: finalUrl, title: clip(title, 140), description: clip(description, 280), image, site: clip(site, 60), icon, host };
}

module.exports = async (req, res) => {
  const origin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.includes(origin)) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const send = (code, body, cache) => {
    res.statusCode = code;
    res.setHeader('Cache-Control', cache || 'no-store');
    res.end(JSON.stringify(body));
  };
  if (req.method !== 'GET') return send(405, { error: 'Use GET' });
  // only answer the app's own pages (blocks other sites from using this as a free scraper)
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && !ALLOWED_ORIGINS.includes(origin)) return send(403, { error: 'Not allowed' });

  let target;
  try { target = new URL(new URL(req.url, 'http://x').searchParams.get('url') || ''); }
  catch (e) { return send(400, { error: 'Give a full link, like https://example.com' }); }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    let url = target, r;
    for (let hop = 0; ; hop++) {
      await assertPublic(url);
      r = await fetch(url.href, {
        redirect: 'manual', signal: ctrl.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NotesLinkPreview/1.0; +https://olatomiwa-notes.vercel.app)', Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', 'Accept-Language': 'en' },
      });
      const loc = r.headers.get('location');
      if (r.status >= 300 && r.status < 400 && loc) {
        if (hop >= MAX_REDIRECTS) throw new Error('Too many redirects');
        url = new URL(loc, url); continue;
      }
      break;
    }
    const type = r.headers.get('content-type') || '';
    const host = url.hostname.replace(/^www\./, '');
    if (!r.ok) return send(200, { url: url.href, title: host, description: '', image: '', site: host, icon: '', host, partial: true }, 'public, s-maxage=3600');
    if (type.startsWith('image/')) return send(200, { url: url.href, title: decodeURIComponent(url.pathname.split('/').pop() || host), description: '', image: url.protocol === 'https:' ? url.href : '', site: host, icon: '', host }, 'public, s-maxage=86400');
    if (!/html|xml/i.test(type)) return send(200, { url: url.href, title: decodeURIComponent(url.pathname.split('/').pop() || host), description: '', image: '', site: host, icon: '', host }, 'public, s-maxage=86400');
    const html = await readLimited(r);
    return send(200, parse(html, url.href), 'public, s-maxage=86400, stale-while-revalidate=604800');
  } catch (e) {
    const host = (() => { try { return target.hostname.replace(/^www\./, ''); } catch (x) { return ''; } })();
    const msg = e.name === 'AbortError' ? 'That site took too long to respond' : e.message === 'Private address' ? 'That link points to a private address' : 'Couldn’t read that page';
    return send(200, { url: target.href, title: host, description: '', image: '', site: host, icon: '', host, partial: true, error: msg }, 'public, s-maxage=600');
  } finally { clearTimeout(timer); }
};
