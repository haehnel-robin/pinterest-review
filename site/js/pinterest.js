// Official Pinterest API v5 (through the Worker). Optional feature.

export class PinterestClient {
  constructor(workerBase, token) {
    this.base = workerBase.replace(/\/+$/, '');
    this.token = token;
  }

  async req(method, path, body) {
    const res = await fetch(`${this.base}/pinterest/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch { /* not JSON */ }
    if (!res.ok) {
      const err = new Error(data.message || data.error || `Pinterest API error (HTTP ${res.status})`);
      err.status = res.status;
      err.code = data.code;
      throw err;
    }
    return data;
  }

  me() {
    return this.req('GET', 'user_account');
  }

  async boards() {
    const all = [];
    let bookmark = '';
    for (let i = 0; i < 20; i++) {
      const q = new URLSearchParams({ page_size: '250' });
      if (bookmark) q.set('bookmark', bookmark);
      const r = await this.req('GET', `boards?${q}`);
      all.push(...(r.items || []));
      bookmark = r.bookmark;
      if (!bookmark) break;
    }
    return all;
  }

  /** All pins on one of the user's boards (numeric IDs + image URLs). */
  async boardPins(boardId, onPage = () => {}) {
    const all = [];
    let bookmark = '';
    for (let i = 0; i < 100; i++) {
      const q = new URLSearchParams({ page_size: '250' });
      if (bookmark) q.set('bookmark', bookmark);
      const r = await this.req('GET', `boards/${boardId}/pins?${q}`);
      all.push(...(r.items || []));
      onPage(all.length);
      bookmark = r.bookmark;
      if (!bookmark) break;
    }
    return all;
  }

  createBoard(name, privacy = 'SECRET', description = '') {
    return this.req('POST', 'boards', { name, privacy, description });
  }

  getPin(pinId) {
    return this.req('GET', `pins/${pinId}`);
  }

  savePin(pinId, boardId) {
    return this.req('POST', `pins/${pinId}/save`, { board_id: boardId });
  }

  deletePin(pinId) {
    return this.req('DELETE', `pins/${pinId}`);
  }
}

/** Image signature (hash in the pinimg URL) – identical for every size of one picture. */
export function imageSignature(url) {
  const m = /\/([0-9a-f]{32})\.\w+(?:\?.*)?$/i.exec(String(url || ''));
  return m ? m[1].toLowerCase() : null;
}

/** Signatures of all image URLs in an API v5 pin object. */
export function apiPinSignatures(pin) {
  const out = new Set();
  const images = (pin && pin.media && pin.media.images) || {};
  for (const v of Object.values(images)) {
    const sig = imageSignature(v && v.url);
    if (sig) out.add(sig);
  }
  return out;
}
