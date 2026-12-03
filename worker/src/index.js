/**
 * Pinterest Review – helper Worker (Cloudflare Workers, also runs in Node 18+)
 *
 * Why this exists: a static site on GitHub Pages cannot talk to Pinterest
 * directly (the browser blocks cross-origin requests). This small Worker
 * does the Pinterest requests for the site and adds the CORS headers.
 *
 * Endpoints
 *   GET  /                      health check + which features are enabled
 *   GET  /api/board?url=…       resolve a board link (pin.it short links too) → board info
 *   GET  /api/pins?…            one page of pins of a board (or of a board section)
 *   GET  /api/sections?board_id one page of sections of a board
 *   GET  /img?u=…               image proxy for i.pinimg.com (needed for PDF/PNG export)
 *   GET  /oauth/start           start "Connect Pinterest" (official API v5, optional)
 *   GET  /oauth/callback        OAuth redirect target
 *   *    /pinterest/…           allow-listed proxy to the official Pinterest API v5
 *
 * Reading public boards uses Pinterest's own website endpoints (no API key needed).
 * Those are unofficial and may change; all parsing is kept in this file so it is
 * easy to fix.
 */

const WEB = 'https://www.pinterest.com';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const RESERVED_FIRST_SEGMENTS = new Set([
  'pin', 'search', 'ideas', 'today', 'resource', 'oauth', 'login', 'settings',
  'business', '_', 'explore', 'categories', 'topics', 'discover', 'news_hub', 'shopping',
]);
const OAUTH_SCOPES = 'boards:read,boards:write,pins:read,pins:write,user_accounts:read';

export default {
  async fetch(request, env = {}, ctx) {
    const url = new URL(request.url);
    const cors = corsHeaders(request.headers.get('Origin'), env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      // Redirect-style endpoints (top-level navigation, no CORS needed)
      if (url.pathname === '/oauth/start') return await oauthStart(url, env);
      if (url.pathname === '/oauth/callback') return await oauthCallback(url, env);

      let res;
      if (url.pathname === '/' || url.pathname === '/api/health') {
        res = json({
          ok: true,
          service: 'pinterest-review-worker',
          pinterestApi: Boolean(env.PINTEREST_CLIENT_ID && env.PINTEREST_CLIENT_SECRET),
          apiBase: apiBase(env),
        });
      } else if (url.pathname === '/api/board') {
        res = await handleBoard(url);
      } else if (url.pathname === '/api/pins') {
        res = await handlePins(url);
      } else if (url.pathname === '/api/sections') {
        res = await handleSections(url);
      } else if (url.pathname === '/img') {
        res = await handleImage(url);
      } else if (url.pathname.startsWith('/pinterest/')) {
        res = await handleApiProxy(request, url, env);
      } else {
        res = json({ error: 'Not found' }, 404);
      }
      return withHeaders(res, cors);
    } catch (err) {
      const status = err && err.status ? err.status : 500;
      const body = { error: (err && err.message) || String(err) };
      if (err && err.retryAfter) body.retryAfter = err.retryAfter;
      return withHeaders(json(body, status), cors);
    }
  },
};

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

/** fetch with a timeout, so a slow Pinterest answer cannot hang a request forever */
function fetchT(url, init = {}, ms = 20000) {
  return fetch(url, { ...init, signal: AbortSignal.timeout(ms) }).catch((err) => {
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new HttpError(504, 'Pinterest did not answer in time. Please try again.');
    }
    throw err;
  });
}

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}

function withHeaders(res, headers) {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(headers)) h.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || '*')
    .split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean);
}

function isAllowedOrigin(origin, env) {
  if (!origin) return false;
  const list = allowedOrigins(env);
  return list.includes('*') || list.includes(origin.replace(/\/$/, ''));
}

function corsHeaders(origin, env) {
  const h = {
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  const list = allowedOrigins(env);
  if (list.includes('*')) h['Access-Control-Allow-Origin'] = '*';
  else if (origin && isAllowedOrigin(origin, env)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}

function apiBase(env) {
  return (env.PINTEREST_API_BASE || 'https://api.pinterest.com/v5').replace(/\/$/, '');
}

/* ------------------------------------------------------------------ */
/* board links                                                         */
/* ------------------------------------------------------------------ */

/** Follow pin.it / url_shortener redirects without downloading the final page. */
export async function resolveLink(input) {
  let raw = String(input || '').trim();
  if (!raw) throw new HttpError(400, 'Please paste a link to a Pinterest board.');
  if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw;
  let current;
  try {
    current = new URL(raw);
  } catch {
    throw new HttpError(400, 'That does not look like a link.');
  }

  for (let hop = 0; hop < 8; hop++) {
    const host = current.hostname.toLowerCase();
    const isPinterestPage = /(^|\.)pinterest\.[a-z.]+$/.test(host) && !host.startsWith('api.');
    if (isPinterestPage && !current.pathname.startsWith('/url_shortener/')) return current;

    const isShort = host === 'pin.it' || host.endsWith('.pin.it') || current.pathname.startsWith('/url_shortener/');
    if (!isShort) throw new HttpError(400, 'Only Pinterest links (pinterest.com/… or pin.it/…) are supported.');

    const res = await fetchT(current.toString(), {
      redirect: 'manual',
      headers: { 'User-Agent': UA, Accept: 'text/html,*/*' },
    });
    const loc = res.headers.get('Location');
    try { await res.body?.cancel(); } catch { /* ignore */ }
    if (!loc) throw new HttpError(400, 'Could not resolve the short link (no redirect). Try the full board link instead.');
    current = new URL(loc, current);
  }
  throw new HttpError(400, 'Too many redirects while resolving the link.');
}

/** "/user/board-slug/" → { username, slug } (also accepts section links: /user/board/section/) */
export function parseBoardPath(u) {
  const parts = u.pathname.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
  if (parts.length < 2 || RESERVED_FIRST_SEGMENTS.has(parts[0].toLowerCase())) {
    if (parts[0] === 'pin') throw new HttpError(400, 'This is a link to a single pin. Please share the whole board (open the board → Share → Copy link).');
    throw new HttpError(400, 'Could not find a board in this link. Expected something like pinterest.com/<user>/<board>/.');
  }
  if (parts[1].startsWith('_')) {
    throw new HttpError(400, 'This is a profile link, not a board link.');
  }
  return { username: parts[0], slug: parts[1], section: parts[2] && !parts[2].startsWith('_') ? parts[2] : null };
}

/* ------------------------------------------------------------------ */
/* Pinterest web resources                                             */
/* ------------------------------------------------------------------ */

export async function pinterestResource(name, options, sourceUrl) {
  const params = new URLSearchParams({
    source_url: sourceUrl,
    data: JSON.stringify({ options, context: {} }),
    _: String(Date.now()),
  });
  const res = await fetchT(`${WEB}/resource/${name}/get/?${params}`, {
    headers: {
      'User-Agent': UA,
      Accept: 'application/json, text/javascript, */*, q=0.01',
      'Accept-Language': 'en-US,en;q=0.9',
      'X-Requested-With': 'XMLHttpRequest',
      'X-Pinterest-AppState': 'active',
      'X-Pinterest-PWS-Handler': 'www/[username]/[slug].js',
      'X-Pinterest-Source-Url': sourceUrl,
      Referer: WEB + sourceUrl,
    },
  });

  if (res.status === 429) {
    throw new HttpError(429, 'Pinterest is rate-limiting requests. Waiting a moment…', {
      retryAfter: Number(res.headers.get('Retry-After')) || 10,
    });
  }
  const ctype = res.headers.get('Content-Type') || '';
  const text = await res.text();
  if (!ctype.includes('json')) {
    throw new HttpError(502, `Pinterest answered with a web page instead of data (HTTP ${res.status}). It may be blocking the Worker.`);
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(502, 'Pinterest returned invalid JSON.');
  }
  const rr = body.resource_response || {};
  if (!res.ok || rr.status === 'failure' || rr.error) {
    const msg = (rr.error && (rr.error.message || rr.error.message_detail)) || rr.message || `HTTP ${res.status}`;
    const status = res.status === 404 || rr.http_status === 404 ? 404 : 502;
    throw new HttpError(status, `Pinterest error: ${msg}`);
  }
  const bookmark = rr.bookmark ?? body.resource?.options?.bookmarks?.[0] ?? null;
  return { data: rr.data, bookmark: bookmark && bookmark !== '-end-' ? bookmark : null };
}

async function handleBoard(url) {
  const link = await resolveLink(url.searchParams.get('url'));
  const { username, slug, section } = parseBoardPath(link);
  const sourceUrl = `/${username}/${slug}/`;
  const { data } = await pinterestResource(
    'BoardResource',
    { username, slug, field_set_key: 'detailed' },
    sourceUrl
  );
  if (!data || !data.id) throw new HttpError(404, 'Board not found. Is it public?');
  return json({
    id: String(data.id),
    name: data.name || slug,
    username: (data.owner && data.owner.username) || username,
    slug,
    url: `${WEB}${data.url || sourceUrl}`,
    path: data.url || sourceUrl,
    pinCount: data.pin_count ?? null,
    sectionCount: data.section_count ?? 0,
    privacy: data.privacy || null,
    cover: data.image_cover_hd_url || data.image_cover_url || null,
    sectionSlug: section,
  });
}

/** "https://i.pinimg.com/736x/11/5e/33/115e…b8.jpg" → "115e…b8" (same for every size of one image) */
export function imageSignature(url) {
  const m = /\/([0-9a-f]{32})\.\w+(?:\?.*)?$/i.exec(String(url || ''));
  return m ? m[1].toLowerCase() : null;
}

export function normalizePin(p) {
  if (!p || typeof p !== 'object' || !p.id) return null;
  if (p.type && p.type !== 'pin') return null; // skip ads/stories/etc.
  const im = p.images || {};
  const orig = im.orig || im.originals;
  const large = im['736x'] || im['564x'] || orig || im['474x'];
  const medium = im['474x'] || im['564x'] || large;
  const small = im['236x'] || medium;
  if (!large || !large.url) return null;
  const dims = (orig && orig.width ? orig : large) || {};
  return {
    id: String(p.id),
    w: dims.width || null,
    h: dims.height || null,
    s: small.url,
    m: medium.url,
    l: large.url,
    o: (orig && orig.url) || large.url,
    t: (p.grid_title || p.title || '').trim(),
    c: p.dominant_color || '',
    sec: (p.board_section && p.board_section.id) || null,
    sig: p.image_signature || imageSignature(large.url),
  };
}

async function handlePins(url) {
  const sp = url.searchParams;
  const bookmark = sp.get('bookmark') || null;
  const size = Math.min(Math.max(Number(sp.get('size')) || 100, 10), 250);
  const sectionId = sp.get('section_id');
  let result;

  if (sectionId) {
    const options = {
      section_id: sectionId,
      currentFilter: -1,
      field_set_key: 'react_grid_pin',
      is_own_profile_pins: false,
      page_size: Math.min(size, 25), // sections reject larger pages ("Invalid parameters")
      redux_normalize_feed: true,
    };
    if (bookmark) options.bookmarks = [bookmark];
    result = await pinterestResource('BoardSectionPinsResource', options, sp.get('path') || '/');
  } else {
    const boardId = sp.get('board_id');
    const path = sp.get('path');
    if (!boardId || !path) throw new HttpError(400, 'board_id and path are required.');
    const options = {
      board_id: boardId,
      board_url: path,
      currentFilter: -1,
      field_set_key: 'react_grid_pin',
      filter_section_pins: sp.get('filter_sections') !== '0',
      layout: 'default',
      page_size: size,
      redux_normalize_feed: true,
    };
    if (bookmark) options.bookmarks = [bookmark];
    result = await pinterestResource('BoardFeedResource', options, path);
  }

  const items = Array.isArray(result.data) ? result.data : [];
  const pins = items.map(normalizePin).filter(Boolean);
  return json({ pins, bookmark: result.bookmark, raw: items.length });
}

async function handleSections(url) {
  const sp = url.searchParams;
  const boardId = sp.get('board_id');
  if (!boardId) throw new HttpError(400, 'board_id is required.');
  const options = { board_id: boardId, page_size: 100, redux_normalize_feed: true };
  const bookmark = sp.get('bookmark');
  if (bookmark) options.bookmarks = [bookmark];
  const result = await pinterestResource('BoardSectionsResource', options, sp.get('path') || '/');
  const sections = (Array.isArray(result.data) ? result.data : [])
    .filter((s) => s && s.id)
    .map((s) => ({ id: String(s.id), title: s.title || '', slug: s.slug || '', pinCount: s.pin_count ?? null }));
  return json({ sections, bookmark: result.bookmark });
}

/* ------------------------------------------------------------------ */
/* image proxy                                                         */
/* ------------------------------------------------------------------ */

async function handleImage(url) {
  const target = url.searchParams.get('u');
  let t;
  try {
    t = new URL(target);
  } catch {
    throw new HttpError(400, 'Bad image URL');
  }
  if (t.protocol !== 'https:' || !/(^|\.)pinimg\.com$/.test(t.hostname)) {
    throw new HttpError(400, 'Only i.pinimg.com images can be proxied.');
  }
  const res = await fetchT(t.toString(), {
    headers: { 'User-Agent': UA, Accept: 'image/avif,image/webp,image/*,*/*;q=0.8' },
    cf: { cacheEverything: true, cacheTtl: 7 * 86400 },
  });
  if (!res.ok) throw new HttpError(res.status, `Image request failed (HTTP ${res.status})`);
  return new Response(res.body, {
    status: 200,
    headers: {
      'Content-Type': res.headers.get('Content-Type') || 'image/jpeg',
      'Cache-Control': 'public, max-age=604800',
    },
  });
}

/* ------------------------------------------------------------------ */
/* official Pinterest API (optional): OAuth + allow-listed proxy       */
/* ------------------------------------------------------------------ */

function b64url(bytes) {
  let s = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (const b of arr) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
async function hmac(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  return b64url(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)));
}

function requireOAuthConfig(env) {
  if (!env.PINTEREST_CLIENT_ID || !env.PINTEREST_CLIENT_SECRET) {
    throw new HttpError(501, 'Pinterest API is not configured on this Worker (PINTEREST_CLIENT_ID / PINTEREST_CLIENT_SECRET missing).');
  }
}

async function oauthStart(url, env) {
  requireOAuthConfig(env);
  const ret = url.searchParams.get('return') || '';
  let retUrl;
  try {
    retUrl = new URL(ret);
  } catch {
    throw new HttpError(400, 'Missing return URL');
  }
  // Tokens must only ever be sent back to a site that is listed explicitly ("*" is not enough).
  if (!allowedOrigins(env).includes(retUrl.origin)) {
    return new Response(`Return URL origin ${retUrl.origin} is not listed in ALLOWED_ORIGINS.`, { status: 400 });
  }
  const payload = b64url(new TextEncoder().encode(JSON.stringify({
    r: retUrl.toString(),
    n: b64url(crypto.getRandomValues(new Uint8Array(12))),
    t: Date.now(),
  })));
  const state = `${payload}.${await hmac(env.PINTEREST_CLIENT_SECRET, payload)}`;
  const auth = new URL('https://www.pinterest.com/oauth/');
  auth.searchParams.set('client_id', env.PINTEREST_CLIENT_ID);
  auth.searchParams.set('redirect_uri', `${url.origin}/oauth/callback`);
  auth.searchParams.set('response_type', 'code');
  auth.searchParams.set('scope', OAUTH_SCOPES);
  auth.searchParams.set('state', state);
  return Response.redirect(auth.toString(), 302);
}

async function oauthCallback(url, env) {
  requireOAuthConfig(env);
  const state = url.searchParams.get('state') || '';
  const [payload, sig] = state.split('.');
  if (!payload || !sig || sig !== (await hmac(env.PINTEREST_CLIENT_SECRET, payload))) {
    return new Response('Invalid OAuth state.', { status: 400 });
  }
  const { r: ret, t } = JSON.parse(new TextDecoder().decode(b64urlDecode(payload)));
  if (Date.now() - t > 15 * 60 * 1000) return new Response('Login took too long, please try again.', { status: 400 });

  const back = new URL(ret);
  const err = url.searchParams.get('error');
  if (err) {
    back.hash = `pinterest_error=${encodeURIComponent(err)}`;
    return Response.redirect(back.toString(), 302);
  }

  const code = url.searchParams.get('code');
  const tokenRes = await fetchT(`${apiBase(env)}/oauth/token`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + btoa(`${env.PINTEREST_CLIENT_ID}:${env.PINTEREST_CLIENT_SECRET}`),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: `${url.origin}/oauth/callback`,
    }),
  });
  const tok = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tok.access_token) {
    back.hash = `pinterest_error=${encodeURIComponent(tok.message || `token exchange failed (HTTP ${tokenRes.status})`)}`;
    return Response.redirect(back.toString(), 302);
  }
  back.hash = new URLSearchParams({
    pinterest_token: tok.access_token,
    expires_in: String(tok.expires_in || 0),
  }).toString();
  return Response.redirect(back.toString(), 302);
}

const API_ALLOW = [
  { method: 'GET', re: /^user_account$/ },
  { method: 'GET', re: /^boards$/ },
  { method: 'POST', re: /^boards$/ },
  { method: 'GET', re: /^boards\/\d+\/pins$/ },
  { method: 'GET', re: /^pins\/\d+$/ },
  { method: 'POST', re: /^pins\/\d+\/save$/ },
  { method: 'DELETE', re: /^pins\/\d+$/ },
];

async function handleApiProxy(request, url, env) {
  const path = url.pathname.replace(/^\/pinterest\//, '').replace(/\/$/, '');
  const method = request.method.toUpperCase();
  if (!API_ALLOW.some((r) => r.method === method && r.re.test(path))) {
    throw new HttpError(403, `Not allowed: ${method} ${path}`);
  }
  const auth = request.headers.get('Authorization');
  if (!auth) throw new HttpError(401, 'Not connected to Pinterest.');
  const target = `${apiBase(env)}/${path}${url.search}`;
  const init = { method, headers: { Authorization: auth, Accept: 'application/json' } };
  if (method === 'POST') {
    init.headers['Content-Type'] = 'application/json';
    init.body = await request.text();
  }
  const res = await fetchT(target, init);
  const text = await res.text();
  return new Response(text || '{}', {
    status: res.status,
    headers: { 'Content-Type': res.headers.get('Content-Type') || 'application/json' },
  });
}
