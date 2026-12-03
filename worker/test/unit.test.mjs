// Offline tests with a mocked Pinterest:  node --test worker/test/
import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { parseBoardPath, normalizePin, imageSignature } from '../src/index.js';

const env = { ALLOWED_ORIGINS: 'https://haehnel-robin.github.io' };
const realFetch = globalThis.fetch;

function mockFetch(handler) {
  globalThis.fetch = async (input, init = {}) => handler(new URL(typeof input === 'string' ? input : input.url), init);
}
test.afterEach(() => { globalThis.fetch = realFetch; });

const call = (path, init) =>
  worker.fetch(new Request('https://w.test' + path, { headers: { Origin: 'https://haehnel-robin.github.io' }, ...init }), env, {});

test('parseBoardPath', () => {
  assert.deepEqual(parseBoardPath(new URL('https://de.pinterest.com/robin/style-refs/?invite_code=x')), { username: 'robin', slug: 'style-refs', section: null });
  assert.equal(parseBoardPath(new URL('https://www.pinterest.com/robin/style-refs/faces/')).section, 'faces');
  assert.throws(() => parseBoardPath(new URL('https://www.pinterest.com/pin/123/')), /single pin/);
  assert.throws(() => parseBoardPath(new URL('https://www.pinterest.com/robin/')), /board/);
  assert.throws(() => parseBoardPath(new URL('https://www.pinterest.com/robin/_saved/')), /profile/);
});

test('normalizePin', () => {
  const p = normalizePin({
    id: 42, type: 'pin', grid_title: 'Hi ', dominant_color: '#fff',
    images: {
      '236x': { url: 'https://i.pinimg.com/236x/aa/bb/cc/h.jpg', width: 236, height: 300 },
      '474x': { url: 'https://i.pinimg.com/474x/aa/bb/cc/h.jpg', width: 474, height: 600 },
      '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc/h.jpg', width: 736, height: 930 },
      orig: { url: 'https://i.pinimg.com/originals/aa/bb/cc/h.png', width: 1200, height: 1517 },
    },
  });
  assert.equal(p.id, '42');
  assert.equal(p.w, 1200);
  assert.equal(p.o, 'https://i.pinimg.com/originals/aa/bb/cc/h.png');
  assert.equal(p.t, 'Hi');
  assert.equal(imageSignature('https://i.pinimg.com/736x/11/5e/33/115e338f4f0bf8d99fa87a615155d4b8.jpg'), '115e338f4f0bf8d99fa87a615155d4b8');
  assert.equal(normalizePin({ id: 'e1_x', image_signature: 'ABC', images: { '736x': { url: 'https://i.pinimg.com/736x/a.jpg' } } }).sig, 'ABC');
  assert.equal(normalizePin({ id: 1, type: 'story' }), null);
  assert.equal(normalizePin({ id: 1, images: {} }), null);
});

test('board: resolves pin.it short link and reads board info', async () => {
  const seen = [];
  mockFetch(async (u, init) => {
    seen.push(u.toString());
    if (u.hostname === 'pin.it') {
      assert.equal(init.redirect, 'manual');
      return new Response(null, { status: 301, headers: { Location: 'https://api.pinterest.com/url_shortener/abc/redirect/' } });
    }
    if (u.pathname.startsWith('/url_shortener/')) {
      return new Response(null, { status: 302, headers: { Location: 'https://www.pinterest.com/robin/style-refs/?invite_code=1&sender=2' } });
    }
    if (u.pathname === '/resource/BoardResource/get/') {
      const data = JSON.parse(u.searchParams.get('data'));
      assert.deepEqual(data.options, { username: 'robin', slug: 'style-refs', field_set_key: 'detailed' });
      assert.equal(init.headers['X-Requested-With'], 'XMLHttpRequest');
      return Response.json({ resource_response: { status: 'success', data: { id: '999', name: 'Style refs', url: '/robin/style-refs/', pin_count: 812, section_count: 3, owner: { username: 'robin' } } } });
    }
    throw new Error('unexpected ' + u);
  });
  const res = await call('/api/board?url=' + encodeURIComponent('https://pin.it/abc'));
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://haehnel-robin.github.io');
  assert.equal(body.id, '999');
  assert.equal(body.pinCount, 812);
  assert.equal(body.path, '/robin/style-refs/');
  assert.equal(seen.length, 3);
});

test('pins: paginates with bookmarks and filters non-pins', async () => {
  mockFetch(async (u) => {
    assert.equal(u.pathname, '/resource/BoardFeedResource/get/');
    const { options } = JSON.parse(u.searchParams.get('data'));
    assert.equal(options.board_id, '999');
    assert.equal(options.page_size, 100);
    const img = { url: 'https://i.pinimg.com/736x/a.jpg', width: 736, height: 1000 };
    if (!options.bookmarks) {
      return Response.json({ resource_response: { data: [{ id: '1', type: 'pin', images: { '736x': img } }, { id: 'ad', type: 'story' }], bookmark: 'BM1' } });
    }
    assert.deepEqual(options.bookmarks, ['BM1']);
    return Response.json({ resource_response: { data: [{ id: '2', type: 'pin', images: { '736x': img } }], bookmark: '-end-' } });
  });
  let r = await (await call('/api/pins?board_id=999&path=%2Frobin%2Fstyle-refs%2F')).json();
  assert.equal(r.pins.length, 1);
  assert.equal(r.bookmark, 'BM1');
  r = await (await call('/api/pins?board_id=999&path=%2Frobin%2Fstyle-refs%2F&bookmark=BM1')).json();
  assert.equal(r.pins[0].id, '2');
  assert.equal(r.bookmark, null);
});

test('pins: HTML block page and 429 are reported clearly', async () => {
  mockFetch(async () => new Response('<html>captcha</html>', { status: 403, headers: { 'Content-Type': 'text/html' } }));
  let res = await call('/api/pins?board_id=1&path=%2Fa%2Fb%2F');
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /blocking/);
  mockFetch(async () => new Response('slow down', { status: 429, headers: { 'Retry-After': '7' } }));
  res = await call('/api/pins?board_id=1&path=%2Fa%2Fb%2F');
  assert.equal(res.status, 429);
  assert.equal((await res.json()).retryAfter, 7);
});

test('image proxy only allows pinimg.com', async () => {
  mockFetch(async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/jpeg' } }));
  let res = await call('/img?u=' + encodeURIComponent('https://i.pinimg.com/736x/a.jpg'));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://haehnel-robin.github.io');
  res = await call('/img?u=' + encodeURIComponent('https://evil.example/x.jpg'));
  assert.equal(res.status, 400);
});

test('CORS: unknown origins get no allow-origin header', async () => {
  const res = await worker.fetch(new Request('https://w.test/', { headers: { Origin: 'https://evil.example' } }), env, {});
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('API proxy: allow-list and auth', async () => {
  const cfg = { ...env, PINTEREST_CLIENT_ID: 'id', PINTEREST_CLIENT_SECRET: 'secret' };
  mockFetch(async (u, init) => {
    assert.equal(u.toString(), 'https://api.pinterest.com/v5/pins/123/save');
    assert.equal(init.headers.Authorization, 'Bearer T');
    return Response.json({ id: '555' }, { status: 201 });
  });
  let res = await worker.fetch(new Request('https://w.test/pinterest/pins/123/save', { method: 'POST', headers: { Authorization: 'Bearer T' }, body: '{"board_id":"1"}' }), cfg, {});
  assert.equal(res.status, 201);
  res = await worker.fetch(new Request('https://w.test/pinterest/boards/1', { method: 'DELETE', headers: { Authorization: 'Bearer T' } }), cfg, {});
  assert.equal(res.status, 403);
});

test('OAuth: start redirects only to allowed origins; callback verifies state', async () => {
  const cfg = { ...env, PINTEREST_CLIENT_ID: 'id', PINTEREST_CLIENT_SECRET: 'secret' };
  let res = await worker.fetch(new Request('https://w.test/oauth/start?return=' + encodeURIComponent('https://evil.example/')), cfg, {});
  assert.equal(res.status, 400);
  res = await worker.fetch(new Request('https://w.test/oauth/start?return=' + encodeURIComponent('https://haehnel-robin.github.io/pinterest-review/')), cfg, {});
  assert.equal(res.status, 302);
  const auth = new URL(res.headers.get('Location'));
  assert.equal(auth.searchParams.get('redirect_uri'), 'https://w.test/oauth/callback');
  const state = auth.searchParams.get('state');

  mockFetch(async (u, init) => {
    assert.equal(u.toString(), 'https://api.pinterest.com/v5/oauth/token');
    assert.equal(init.headers.Authorization, 'Basic ' + btoa('id:secret'));
    return Response.json({ access_token: 'TOKEN', expires_in: 100 });
  });
  res = await worker.fetch(new Request(`https://w.test/oauth/callback?code=C&state=${encodeURIComponent(state)}`), cfg, {});
  assert.equal(res.status, 302);
  const back = new URL(res.headers.get('Location'));
  assert.equal(back.origin + back.pathname, 'https://haehnel-robin.github.io/pinterest-review/');
  assert.match(back.hash, /pinterest_token=TOKEN/);

  res = await worker.fetch(new Request(`https://w.test/oauth/callback?code=C&state=${encodeURIComponent(state.replace(/.$/, 'x'))}`), cfg, {});
  assert.equal(res.status, 400);
});
