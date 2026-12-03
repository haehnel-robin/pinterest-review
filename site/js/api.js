// Talking to the helper Worker (which talks to Pinterest).

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class WorkerApi {
  constructor(base) {
    this.base = String(base || '').trim().replace(/\/+$/, '');
  }

  get isDemo() {
    return this.base === 'demo';
  }

  async get(path, params = {}, { signal, retries = 4 } = {}) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== '') q.set(k, v);
    const url = `${this.base}${path}${q.toString() ? '?' + q : ''}`;
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(url, { signal });
      } catch (err) {
        if (signal && signal.aborted) throw err;
        if (attempt < retries) {
          await sleep(1500 * (attempt + 1));
          continue;
        }
        throw new Error('Could not reach the helper Worker. Check the Worker URL in Settings.');
      }
      const body = await res.json().catch(() => ({}));
      if (res.ok) return body;
      if ((res.status === 429 || res.status === 504) && attempt < retries) {
        await sleep(((body.retryAfter || 5) + attempt * 5) * 1000);
        continue;
      }
      const err = new Error(body.error || `Request failed (HTTP ${res.status})`);
      err.status = res.status;
      throw err;
    }
  }

  health() {
    if (this.isDemo) return Promise.resolve({ ok: true, pinterestApi: false, demo: true });
    return this.get('/', {}, { retries: 0 });
  }

  imageProxyUrl(url) {
    return this.base && !this.isDemo ? `${this.base}/img?u=${encodeURIComponent(url)}` : null;
  }
}

/**
 * Load every pin of a board. Pinterest hands them out page by page, so this
 * calls the Worker repeatedly and reports progress.
 */
export async function loadBoard(api, link, { includeSections = false, onProgress = () => {}, signal } = {}) {
  if (api.isDemo) return demoBoard(onProgress);

  const meta = await api.get('/api/board', { url: link }, { signal });
  const pins = [];
  const ids = new Set();
  const sigs = new Set(); // the same picture saved twice only shows up once
  const add = (list, sectionTitle = null) => {
    for (const p of list) {
      if (ids.has(p.id) || (p.sig && sigs.has(p.sig))) continue;
      ids.add(p.id);
      if (p.sig) sigs.add(p.sig);
      if (sectionTitle) p.st = sectionTitle;
      pins.push(p);
    }
  };

  let complete = true;
  let error = null;
  try {
    // 1) pins directly on the board
    let bookmark = null;
    let pages = 0;
    do {
      const r = await api.get(
        '/api/pins',
        { board_id: meta.id, path: meta.path, size: 100, bookmark, filter_sections: '1' },
        { signal }
      );
      add(r.pins);
      bookmark = r.bookmark;
      onProgress({ loaded: pins.length, total: meta.pinCount, meta });
      if (bookmark) await sleep(350);
    } while (bookmark && ++pages < 400);

    // 2) optionally, pins inside sections ("folders")
    if (includeSections && meta.sectionCount) {
      const sections = [];
      let sb = null;
      do {
        const r = await api.get('/api/sections', { board_id: meta.id, path: meta.path, bookmark: sb }, { signal });
        sections.push(...r.sections);
        sb = r.bookmark;
      } while (sb);
      for (const s of sections) {
        let b = null;
        let n = 0;
        do {
          await sleep(350);
          const r = await api.get('/api/pins', { section_id: s.id, path: meta.path, size: 100, bookmark: b }, { signal });
          add(r.pins, s.title);
          b = r.bookmark;
          onProgress({ loaded: pins.length, total: meta.pinCount, meta, section: s.title });
        } while (b && ++n < 200);
      }
    }
  } catch (err) {
    if (signal && signal.aborted) throw err;
    if (!pins.length) throw err;
    // Keep what we have – a partial board is still useful.
    complete = false;
    error = err.message;
  }

  return { meta, pins, complete, error, includeSections, loadedAt: Date.now() };
}

/* ---------------- demo board (no Worker needed) ---------------- */

function demoBoard(onProgress) {
  const pins = [];
  const hues = [8, 25, 42, 160, 190, 210, 260, 290, 330];
  for (let i = 0; i < 180; i++) {
    const w = 600;
    const h = [450, 600, 750, 900, 1050][i % 5];
    const hue = hues[i % hues.length];
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},55%,72%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360},45%,38%)"/></linearGradient></defs>
<rect width="100%" height="100%" fill="url(#g)"/>
<circle cx="${(i * 97) % w}" cy="${(i * 53) % h}" r="${80 + (i % 4) * 30}" fill="hsla(${(hue + 180) % 360},60%,85%,.55)"/>
<text x="50%" y="52%" font-family="Georgia,serif" font-size="90" fill="#fff" text-anchor="middle">#${i + 1}</text></svg>`;
    const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    pins.push({ id: String(100000 + i), w, h, s: url, m: url, l: url, o: url, t: `Demo study ${i + 1}`, c: `hsl(${hue},55%,60%)` });
  }
  const meta = { id: 'demo', name: 'Demo board', username: 'demo', slug: 'demo', url: '#', path: '/demo/demo/', pinCount: pins.length, sectionCount: 0 };
  onProgress({ loaded: pins.length, total: pins.length, meta });
  return { meta, pins, complete: true, error: null, includeSections: false, loadedAt: Date.now() };
}
