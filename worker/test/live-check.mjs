// Live check against the real Pinterest website, run in Node 18+:
//   node worker/test/live-check.mjs https://pin.it/7d5FV7lGt
// Runs the Worker code directly (no Cloudflare needed) and prints what it gets.
import worker from '../src/index.js';

const link = process.argv[2] || 'https://pin.it/7d5FV7lGt';
const env = { ALLOWED_ORIGINS: '*' };
const call = async (path) => {
  const res = await worker.fetch(new Request('https://worker.test' + path), env, {});
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('Resolving', link, '…');
setTimeout(() => { console.log('Timed out after 6 min'); process.exit(2); }, 6 * 60 * 1000).unref();
const board = await call('/api/board?url=' + encodeURIComponent(link));
console.log('BOARD', board.status, JSON.stringify(board.body, null, 2));
if (board.status !== 200) process.exit(1);

for (const sections of ['1', '0']) {
  let bookmark = null;
  let total = 0;
  let pages = 0;
  const ids = new Set();
  do {
    const q = new URLSearchParams({ board_id: board.body.id, path: board.body.path, size: '100', filter_sections: sections });
    if (bookmark) q.set('bookmark', bookmark);
    const page = await call('/api/pins?' + q);
    if (page.status !== 200) {
      console.log('PINS ERROR', page.status, page.body);
      break;
    }
    pages++;
    total += page.body.pins.length;
    page.body.pins.forEach((p) => ids.add(p.id));
    if (pages === 1 && sections === '1') console.log('FIRST PINS', JSON.stringify(page.body.pins.slice(0, 2), null, 2));
    console.log(`filter_sections=${sections} page ${pages}: ${page.body.pins.length} pins (raw ${page.body.raw}), bookmark=${String(page.body.bookmark).slice(0, 20)}`);
    bookmark = page.body.bookmark;
    await sleep(800);
  } while (bookmark && pages < 60);
  console.log(`TOTAL filter_sections=${sections}: ${total} pins, ${ids.size} unique, ${pages} pages`);
}

if (board.body.sectionCount) {
  const s = await call(`/api/sections?board_id=${board.body.id}&path=${encodeURIComponent(board.body.path)}`);
  console.log('SECTIONS', s.status, JSON.stringify(s.body).slice(0, 600));
  let sectionTotal = 0;
  for (const sec of s.body.sections || []) {
    let bm = null;
    let n = 0;
    do {
      const q = new URLSearchParams({ section_id: sec.id, path: board.body.path, size: '100' });
      if (bm) q.set('bookmark', bm);
      const r = await call('/api/pins?' + q);
      if (r.status !== 200) { console.log('SECTION PINS ERROR', sec.title, r.status, r.body); break; }
      n += r.body.pins.length;
      bm = r.body.bookmark;
      await sleep(500);
    } while (bm);
    sectionTotal += n;
    console.log(`section “${sec.title}”: ${n} pins (Pinterest says ${sec.pinCount})`);
  }
  console.log('SECTION TOTAL', sectionTotal);
}

// Does i.pinimg.com send CORS headers itself?
const q = new URLSearchParams({ board_id: board.body.id, path: board.body.path, size: '25' });
const first = (await call('/api/pins?' + q)).body.pins?.[0];
if (first) {
  const r = await fetch(first.l, { headers: { Origin: 'https://haehnel-robin.github.io' } });
  console.log('PINIMG', r.status, 'ACAO =', r.headers.get('access-control-allow-origin'), r.headers.get('content-type'));
  const prox = await worker.fetch(new Request('https://worker.test/img?u=' + encodeURIComponent(first.l), { headers: { Origin: 'https://x.test' } }), env, {});
  console.log('IMG PROXY', prox.status, prox.headers.get('content-type'), prox.headers.get('access-control-allow-origin'));
}
process.exit(0);
