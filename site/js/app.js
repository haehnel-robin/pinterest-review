import {
  loadState, saveState, clearState, getBoardData, setBoardData, clearAllBoardData,
} from './store.js';
import { WorkerApi, loadBoard } from './api.js';
import { EXPORT_DEFAULTS, layoutPages, exportPdf, exportPng } from './export.js';
import { PinterestClient, imageSignature, apiPinSignatures } from './pinterest.js';

const $ = (sel, el = document) => el.querySelector(sel);
const CONFIG = window.PR_CONFIG || {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* state                                                               */
/* ------------------------------------------------------------------ */

const state = loadState();
state.settings = {
  workerUrl: CONFIG.workerUrl || '',
  batchSize: 50,
  noRepeats: true,
  includeSections: false,
  ...(state.settings || {}),
};
if (!state.settings.workerUrl && CONFIG.workerUrl) state.settings.workerUrl = CONFIG.workerUrl;
state.reviews = state.reviews || {};
state.recent = state.recent || [];
state.exportOpts = { ...EXPORT_DEFAULTS, ...(state.exportOpts || {}) };
const persist = () => saveState(state);

let api = new WorkerApi(state.settings.workerUrl);
let workerInfo = null;
let board = null; // { meta, pins, complete, link, ... }
let pinById = new Map();
let loadAbort = null;
let exportUrls = [];

function review() {
  const key = board.meta.id;
  if (!state.reviews[key]) {
    state.reviews[key] = { seen: [], kept: [], batch: [], batchNo: 0, round: 1, removed: [] };
  }
  const r = state.reviews[key];
  r.removed = r.removed || [];
  return r;
}
const keptIds = () => new Set(review().kept.map((p) => p.id));
const pinUrl = (id) => `https://www.pinterest.com/pin/${id}/`;

/* ------------------------------------------------------------------ */
/* small UI helpers                                                    */
/* ------------------------------------------------------------------ */

let toastTimer;
function toast(msg, ms = 3200) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function fmtBytes(n) {
  return n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function slugify(s) {
  return String(s || 'board').toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').slice(0, 40) || 'board';
}

/* ------------------------------------------------------------------ */
/* routing                                                             */
/* ------------------------------------------------------------------ */

const VIEWS = { '': 'setup', batch: 'review', kept: 'keep' };

function go(name) {
  if (location.hash.replace('#', '') === name) route();
  else location.hash = name;
}

function route() {
  let view = VIEWS[location.hash.replace('#', '')] || 'setup';
  if (view !== 'setup' && !board) view = 'setup';
  for (const v of ['setup', 'review', 'keep']) $(`#view-${v}`).hidden = v !== view;
  $('#bottombar').hidden = view === 'setup';
  $('#nav-review').classList.toggle('active', view === 'review');
  $('#nav-keep').classList.toggle('active', view === 'keep');
  if (view === 'setup') renderSetup();
  if (view === 'review') renderBatch();
  if (view === 'keep') renderKeep();
  window.scrollTo(0, 0);
}

/* ------------------------------------------------------------------ */
/* setup / loading                                                     */
/* ------------------------------------------------------------------ */

async function checkWorker() {
  const card = $('#no-worker');
  workerInfo = null;
  if (!state.settings.workerUrl) {
    card.hidden = false;
    return;
  }
  try {
    workerInfo = await api.health();
    card.hidden = true;
  } catch (err) {
    card.hidden = false;
    $('#setup-error').hidden = false;
    $('#setup-error').textContent = `The helper Worker at ${state.settings.workerUrl} did not answer: ${err.message}`;
  }
}

function renderSetup() {
  $('#in-batch').value = state.settings.batchSize;
  $('#in-sections').checked = state.settings.includeSections;
  const list = $('#recent-list');
  list.textContent = '';
  $('#recent-card').hidden = state.recent.length === 0;
  for (const b of state.recent) {
    const r = state.reviews[b.id];
    const li = document.createElement('li');
    li.innerHTML = `
      ${b.cover ? `<img src="${esc(b.cover)}" alt="" loading="lazy">` : '<div class="ph"></div>'}
      <div class="meta"><strong>${esc(b.name)}</strong>
        <span>${b.pinCount ?? '?'} pins${r ? ` · ${r.seen.length} seen · ${r.kept.length} kept` : ''}</span></div>
      <button class="btn small" type="button" data-open="${esc(b.id)}">Open</button>`;
    list.append(li);
  }
}

function setLoading(on, text = '') {
  $('#load-status').hidden = !on;
  $('#btn-load').disabled = on;
  $('#load-text').textContent = text;
  if (!on) $('#load-bar').style.width = '0';
}

async function openBoardFromLink(link) {
  $('#setup-error').hidden = true;
  if (!state.settings.workerUrl) {
    $('#no-worker').hidden = false;
    $('#setup-error').hidden = false;
    $('#setup-error').textContent = 'First add your helper Worker URL (see the box below), or try the demo board.';
    return;
  }
  if (!link && !api.isDemo) {
    $('#setup-error').hidden = false;
    $('#setup-error').textContent = 'Please paste a link to a Pinterest board.';
    return;
  }
  loadAbort = new AbortController();
  setLoading(true, 'Finding the board…');
  try {
    const data = await loadBoard(api, link, {
      includeSections: state.settings.includeSections,
      signal: loadAbort.signal,
      onProgress: ({ loaded, total, meta, section }) => {
        const pct = total ? Math.min(100, (loaded / total) * 100) : 30;
        $('#load-bar').style.width = `${pct}%`;
        $('#load-text').textContent = `“${meta.name}”: ${loaded}${total ? ` of ~${total}` : ''} pins${section ? ` (section “${section}”)` : ''}…`;
      },
    });
    if (!data.pins.length) throw new Error('No pins found. Is the board public and not empty?');
    data.link = link;
    await setBoardData(data.meta.id, data);
    addRecent(data);
    await activateBoard(data);
    if (!data.complete) {
      toast(`Loaded ${data.pins.length} pins, then Pinterest stopped (${data.error}). You can work with these.`, 7000);
    } else if (data.meta.pinCount && data.pins.length < data.meta.pinCount * 0.9 && !data.includeSections && data.meta.sectionCount) {
      toast(`Loaded ${data.pins.length} pins. The rest are in board sections – tick “Include pins in board sections” to add them.`, 7000);
    }
    go('batch');
  } catch (err) {
    if (err.name === 'AbortError') return;
    $('#setup-error').hidden = false;
    $('#setup-error').textContent = err.message;
  } finally {
    setLoading(false);
    loadAbort = null;
  }
}

function addRecent(data) {
  const entry = {
    id: data.meta.id,
    name: data.meta.name,
    link: data.link,
    pinCount: data.pins.length,
    cover: data.meta.cover || (data.pins[0] && data.pins[0].s),
  };
  state.recent = [entry, ...state.recent.filter((b) => b.id !== entry.id)].slice(0, 8);
  persist();
}

async function activateBoard(data) {
  board = data;
  const r = review();
  const removed = new Set(r.removed);
  board.pins = board.pins.filter((p) => !removed.has(p.id));
  pinById = new Map(board.pins.map((p) => [p.id, p]));
  state.currentBoard = data.meta.id;
  r.batch = r.batch.filter((id) => pinById.has(id));
  if (!r.batch.length) drawBatch();
  persist();
  $('#topbar-board').textContent = data.meta.name;
  updateCounts();
}

async function openRecent(id) {
  const data = await getBoardData(id);
  if (data) {
    await activateBoard(data);
    go('batch');
  } else {
    const entry = state.recent.find((b) => b.id === id);
    if (entry) {
      $('#in-board').value = entry.link || '';
      openBoardFromLink(entry.link);
    }
  }
}

/* ------------------------------------------------------------------ */
/* batches                                                             */
/* ------------------------------------------------------------------ */

function sample(list, n) {
  const a = list.slice();
  const k = Math.min(n, a.length);
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(Math.random() * (a.length - i));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a.slice(0, k);
}

function drawBatch() {
  const r = review();
  const n = Math.max(1, Number(state.settings.batchSize) || 50);
  const kept = keptIds();
  const seen = new Set(state.settings.noRepeats ? r.seen : []);
  const available = board.pins.filter((p) => !kept.has(p.id));
  let picked = sample(available.filter((p) => !seen.has(p.id)), n);

  if (picked.length < n && state.settings.noRepeats && available.length > picked.length) {
    // Everything has been shown once: start a new round and fill up the batch.
    const first = new Set(picked.map((p) => p.id));
    r.round = (r.round || 1) + 1;
    r.seen = [];
    picked = picked.concat(sample(available.filter((p) => !first.has(p.id)), n - picked.length));
    toast(`You have now seen every pin once – starting round ${r.round}.`, 4500);
  }
  r.batch = picked.map((p) => p.id);
  r.batchNo = (r.batchNo || 0) + 1;
  persist();
}

function nextBatch() {
  const r = review();
  const seen = new Set(r.seen);
  r.batch.forEach((id) => seen.add(id));
  r.seen = [...seen];
  drawBatch();
  if (location.hash !== '#batch') go('batch');
  else {
    renderBatch();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

function pinForId(id) {
  return pinById.get(id) || review().kept.find((p) => p.id === id);
}

function makeTile(pin, { kept = false, idx = 0, mode = 'batch' } = {}) {
  const el = document.createElement('div');
  el.className = 'tile' + (kept ? ' kept' : '');
  el.dataset.id = pin.id;
  el.dataset.idx = idx;
  el.tabIndex = 0;
  el.setAttribute('role', 'button');
  el.setAttribute('aria-pressed', String(kept));
  let ar = pin.w && pin.h ? pin.w / pin.h : 0.75;
  ar = Math.max(ar, 0.5); // very tall pins are cropped in the grid (full view in the viewer)
  el.style.setProperty('--ar', String(ar));
  if (pin.c) el.style.setProperty('--c', pin.c);

  const img = document.createElement('img');
  img.loading = 'lazy';
  img.decoding = 'async';
  img.alt = pin.t || 'Pin';
  img.src = pin.m;
  if (!pin.m.startsWith('data:') && pin.s !== pin.m) {
    img.srcset = `${pin.s} 236w, ${pin.m} 474w, ${pin.l} 736w`;
    img.sizes = mode === 'batch'
      ? '(min-width:1150px) 20vw, (min-width:900px) 25vw, (min-width:640px) 33vw, 50vw'
      : '(min-width:900px) 15vw, (min-width:640px) 20vw, 33vw';
  }
  img.onerror = () => el.classList.add('broken');
  el.append(img);

  if (mode === 'batch') {
    el.insertAdjacentHTML('beforeend', '<span class="tick" aria-hidden="true">✓</span><button class="zoom" type="button" aria-label="View large">⤢</button>');
  } else {
    el.insertAdjacentHTML('beforeend', '<button class="remove" type="button" aria-label="Remove from kept">✕</button>');
  }
  return el;
}

function renderBatch() {
  if (!board) return;
  const r = review();
  const grid = $('#grid');
  grid.textContent = '';
  const kept = keptIds();
  const frag = document.createDocumentFragment();
  r.batch.forEach((id, idx) => {
    const pin = pinForId(id);
    if (pin) frag.append(makeTile(pin, { kept: kept.has(id), idx, mode: 'batch' }));
  });
  grid.append(frag);
  if (!r.batch.length) {
    grid.innerHTML = '<p class="empty">No pins left to show – everything on this board is in your kept list.</p>';
  }
  updateCounts();
}

function updateCounts() {
  if (!board) return;
  const r = review();
  const kept = keptIds();
  const inBatch = r.batch.filter((id) => kept.has(id)).length;
  const total = board.pins.length;
  const seenNow = new Set([...r.seen, ...r.batch]).size;
  $('#batch-title').textContent = `Batch ${r.batchNo || 1}`;
  $('#batch-info').textContent =
    `${r.batch.length} pins · ${Math.min(seenNow, total)} of ${total} seen${r.round > 1 ? ` (round ${r.round})` : ''}`;
  $('#batch-summary').textContent = inBatch
    ? `${inBatch} kept from this batch · ${r.kept.length} kept in total`
    : 'Nothing kept from this batch yet.';
  const badge = $('#kept-count');
  badge.textContent = r.kept.length;
  badge.classList.toggle('zero', r.kept.length === 0);
  $('#grid').classList.toggle('has-kept', inBatch > 0);
  $('#btn-to-keep').classList.toggle('primary', false);
  $('#btn-to-keep').textContent = `Kept pins (${r.kept.length})`;
}

function toggleKeep(id, force) {
  const r = review();
  const i = r.kept.findIndex((p) => p.id === id);
  const want = force ?? i < 0;
  if (want && i < 0) {
    const pin = pinById.get(id);
    if (!pin) return;
    r.kept.push({ ...pin });
  } else if (!want && i >= 0) {
    r.kept.splice(i, 1);
  }
  persist();
  document.querySelectorAll(`#grid .tile[data-id="${CSS.escape(id)}"]`).forEach((t) => {
    t.classList.toggle('kept', want);
    t.setAttribute('aria-pressed', String(want));
  });
  const badge = $('#kept-count');
  badge.classList.remove('bump');
  void badge.offsetWidth;
  badge.classList.add('bump');
  updateCounts();
}

/* ------------------------------------------------------------------ */
/* kept view                                                           */
/* ------------------------------------------------------------------ */

function renderKeep() {
  if (!board) return;
  const r = review();
  const n = r.kept.length;
  $('#keep-info').textContent = n ? `${n} pin${n === 1 ? '' : 's'} from “${board.meta.name}”` : '';
  $('#keep-empty').hidden = n > 0;
  $('#keep-actions').hidden = n === 0;
  const grid = $('#keep-grid');
  grid.textContent = '';
  r.kept.forEach((pin, idx) => grid.append(makeTile(pin, { idx, mode: 'keep' })));
  if (!n) return;
  fillExportForm();
  renderPinLinks();
  renderPinterestApi();
}

function renderPinLinks() {
  const ul = $('#pin-links');
  ul.textContent = '';
  for (const p of review().kept) {
    const li = document.createElement('li');
    li.innerHTML = `<img src="${esc(p.s)}" alt="" loading="lazy"><a href="${pinUrl(p.id)}" target="_blank" rel="noopener">${esc(p.t || `Pin ${p.id}`)}</a>`;
    ul.append(li);
  }
}

/* ---------------- export ---------------- */

function fillExportForm() {
  const f = $('#form-export');
  const o = state.exportOpts;
  f.format.value = o.format;
  f.paper.value = o.paper;
  f.orientation.value = o.orientation;
  f.perPage.value = String(o.perPage);
  f.notes.value = o.notes;
  f.lines.checked = o.lines;
  f.titles.checked = o.titles;
  f.title.value = o.titleFor === board.meta.id && o.title ? o.title : `${board.meta.name} · ${today()}`;
  $('#btn-export').textContent = o.format === 'png' ? 'Create PNG' : 'Create PDF';
  renderLayoutPreview();
}

function readExportForm() {
  const f = $('#form-export');
  const o = {
    format: f.format.value,
    paper: f.paper.value,
    orientation: f.orientation.value,
    perPage: Number(f.perPage.value),
    notes: f.notes.value,
    lines: f.lines.checked,
    titles: f.titles.checked,
    title: f.title.value.trim(),
    titleFor: board.meta.id,
  };
  state.exportOpts = o;
  persist();
  return o;
}

function renderLayoutPreview() {
  const o = readExportForm();
  const kept = review().kept;
  const { W, H, pages } = layoutPages(kept, o);
  const box = $('#layout-preview');
  box.textContent = '';
  const scale = 130 / H;
  pages.slice(0, 4).forEach((page) => {
    const pg = document.createElement('div');
    pg.className = 'page';
    pg.style.width = `${W * scale}px`;
    pg.style.height = `${H * scale}px`;
    for (const it of page) {
      const im = document.createElement('div');
      im.className = 'cell-img';
      Object.assign(im.style, { left: `${it.img.x * scale}px`, top: `${it.img.y * scale}px`, width: `${it.img.w * scale}px`, height: `${it.img.h * scale}px` });
      if (it.pin.c) im.style.background = it.pin.c;
      pg.append(im);
      if (o.lines && o.notes !== 'none') {
        for (let y = it.notesTop + 7; y <= it.cell.y + it.cell.h; y += 7) {
          const ln = document.createElement('div');
          ln.className = 'cell-line';
          Object.assign(ln.style, { left: `${it.cell.x * scale}px`, top: `${y * scale}px`, width: `${it.cell.w * scale}px` });
          pg.append(ln);
        }
      }
    }
    box.append(pg);
  });
  $('#layout-count').textContent =
    `${kept.length} picture${kept.length === 1 ? '' : 's'} → ${pages.length} page${pages.length === 1 ? '' : 's'}${pages.length > 4 ? ' (first 4 shown)' : ''}`;
  $('#btn-export').textContent = o.format === 'png' ? 'Create PNG' : 'Create PDF';
}

async function runExport(ev) {
  ev.preventDefault();
  const opts = readExportForm();
  const pins = review().kept.slice();
  if (!pins.length) return;
  const btn = $('#btn-export');
  btn.disabled = true;
  $('#export-status').hidden = false;
  $('#export-result').hidden = true;
  exportUrls.forEach((u) => URL.revokeObjectURL(u));
  exportUrls = [];
  const onProgress = (done, total) => {
    $('#export-bar').style.width = `${(done / total) * 100}%`;
    $('#export-text').textContent = `Preparing pictures… ${done} / ${total}`;
  };
  const proxyUrl = api.isDemo ? null : (u) => api.imageProxyUrl(u);
  const base = `study-${slugify(board.meta.name)}-${today()}`;
  try {
    let files;
    let failed;
    if (opts.format === 'png') {
      const res = await exportPng(pins, opts, { proxyUrl, onProgress });
      failed = res.failed;
      files = res.blobs.map((b, i) => new File([b], res.blobs.length > 1 ? `${base}-${i + 1}.png` : `${base}.png`, { type: 'image/png' }));
    } else {
      $('#export-text').textContent = 'Preparing pictures…';
      const res = await exportPdf(pins, opts, { proxyUrl, onProgress });
      failed = res.failed;
      files = [new File([res.blob], `${base}.pdf`, { type: 'application/pdf' })];
    }
    showExportResult(files, failed);
  } catch (err) {
    const out = $('#export-result');
    out.hidden = false;
    out.innerHTML = `<p class="error">Export failed: ${esc(err.message)}</p>`;
  } finally {
    btn.disabled = false;
    $('#export-status').hidden = true;
  }
}

function showExportResult(files, failed) {
  const out = $('#export-result');
  out.hidden = false;
  out.textContent = '';
  const head = document.createElement('p');
  head.innerHTML = `<strong>Ready.</strong> ${files.length > 1 ? `${files.length} files` : esc(files[0].name)} (${fmtBytes(files.reduce((s, f) => s + f.size, 0))})`;
  out.append(head);
  if (failed.length) {
    const p = document.createElement('p');
    p.className = 'small';
    p.textContent = `${failed.length} picture${failed.length === 1 ? '' : 's'} could not be loaded and are shown as empty frames.`;
    out.append(p);
  }
  const row = document.createElement('div');
  row.className = 'row';
  for (const f of files) {
    const url = URL.createObjectURL(f);
    exportUrls.push(url);
    const a = document.createElement('a');
    a.className = 'btn primary';
    a.href = url;
    a.download = f.name;
    a.textContent = files.length > 1 ? `Download ${f.name.split('-').pop()}` : 'Download';
    row.append(a);
    if (f.type === 'application/pdf') {
      const open = document.createElement('a');
      open.className = 'btn';
      open.href = url;
      open.target = '_blank';
      open.rel = 'noopener';
      open.textContent = 'Open';
      row.append(open);
    }
  }
  if (navigator.canShare && navigator.canShare({ files })) {
    const share = document.createElement('button');
    share.type = 'button';
    share.className = 'btn';
    share.textContent = 'Share / Save…';
    share.onclick = async () => {
      try {
        await navigator.share({ files, title: files[0].name });
      } catch (err) {
        if (err.name !== 'AbortError') toast(`Sharing failed: ${err.message}`);
      }
    };
    row.append(share);
  }
  out.append(row);
}

/* ---------------- Pinterest API (optional) ---------------- */

function ptToken() {
  const p = state.pinterest;
  if (!p || !p.token) return null;
  if (p.exp && Date.now() > p.exp - 60_000) {
    delete state.pinterest;
    persist();
    return null;
  }
  return p.token;
}

function handleOAuthReturn() {
  if (!location.hash.includes('pinterest_')) return false;
  const h = new URLSearchParams(location.hash.slice(1));
  const token = h.get('pinterest_token');
  const error = h.get('pinterest_error');
  if (token) {
    const exp = Number(h.get('expires_in')) ? Date.now() + Number(h.get('expires_in')) * 1000 : null;
    state.pinterest = { token, exp };
    persist();
    toast('Connected to Pinterest.');
  } else if (error) {
    toast(`Pinterest login failed: ${error}`, 6000);
  }
  history.replaceState(null, '', location.pathname + location.search + '#kept');
  return true;
}

function renderPinterestApi() {
  const box = $('#pt-api');
  box.textContent = '';
  const n = review().kept.length;
  if (!workerInfo || !workerInfo.pinterestApi) {
    box.innerHTML = `<p class="pt-note">Saving straight to a Pinterest board needs Pinterest API access, which isn’t set up on your helper Worker yet (see “Pinterest API” in the README). Until then, open the pins below and save them by hand.</p>`;
    return;
  }
  if (!ptToken()) {
    box.innerHTML = `<div class="pt-box"><p class="muted small">Connect your Pinterest account to save the kept pins to a board.</p>
      <button class="btn primary" type="button" id="btn-pt-connect">Connect Pinterest</button></div>`;
    $('#btn-pt-connect').onclick = () => {
      const ret = location.origin + location.pathname;
      location.href = `${api.base}/oauth/start?return=${encodeURIComponent(ret)}`;
    };
    return;
  }

  box.innerHTML = `
    <form class="pt-box" id="form-pt">
      <p class="small" id="pt-who">Connected.</p>
      <fieldset class="seg" aria-label="Target board">
        <label><input type="radio" name="target" value="new" checked><span>New board</span></label>
        <label><input type="radio" name="target" value="existing"><span>Existing board</span></label>
      </fieldset>
      <div id="pt-new" class="stack small-gap">
        <label class="field"><span>Board name</span><input name="name" type="text" value="${esc(`Study · ${board.meta.name}`.slice(0, 50))}"></label>
        <label class="check"><input type="checkbox" name="secret" checked><span>Secret board (only you can see it)</span></label>
      </div>
      <label class="field" id="pt-existing" hidden><span>Board</span><select name="board"><option>Loading…</option></select></label>
      <label class="check" id="pt-remove-row"><input type="checkbox" name="remove"><span>Remove them from “${esc(board.meta.name)}” after saving</span></label>
      <p class="muted small" id="pt-remove-note" hidden></p>
      <button class="btn primary" type="submit">Save ${n} pin${n === 1 ? '' : 's'} to Pinterest</button>
      <div class="pt-log" id="pt-log" hidden></div>
    </form>`;

  const form = $('#form-pt');
  const client = new PinterestClient(api.base, ptToken());
  form.target.forEach((r) => (r.onchange = async () => {
    const existing = form.target.value === 'existing';
    $('#pt-new').hidden = existing;
    $('#pt-existing').hidden = !existing;
    if (existing && form.board.options.length <= 1) {
      try {
        const boards = await client.boards();
        form.board.innerHTML = boards
          .filter((b) => String(b.id) !== String(board.meta.id))
          .map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join('');
      } catch (err) {
        form.board.innerHTML = `<option value="">Could not load boards (${esc(err.message)})</option>`;
      }
    }
  }));

  client.me().then((me) => {
    state.pinterest.user = me.username;
    persist();
    $('#pt-who').textContent = `Connected as @${me.username}.`;
    const owner = String(me.username || '').toLowerCase() === String(board.meta.username || '').toLowerCase();
    form.remove.disabled = !owner;
    if (!owner) {
      $('#pt-remove-note').hidden = false;
      $('#pt-remove-note').textContent = 'Removing is only possible on your own boards.';
    }
  }).catch((err) => {
    if (err.status === 401) {
      delete state.pinterest;
      persist();
      renderPinterestApi();
    } else {
      $('#pt-who').textContent = `Connected (could not read account: ${err.message})`;
    }
  });

  form.onsubmit = (ev) => {
    ev.preventDefault();
    saveToPinterest(form, client);
  };
}

async function saveToPinterest(form, client) {
  const btn = form.querySelector('button[type=submit]');
  const logEl = $('#pt-log');
  logEl.hidden = false;
  logEl.textContent = '';
  const log = (line) => {
    logEl.textContent += line + '\n';
    logEl.scrollTop = logEl.scrollHeight;
  };
  const remove = form.remove.checked && !form.remove.disabled;
  if (remove && !confirm(`After each pin is saved, it will be deleted from “${board.meta.name}”. Continue?`)) return;
  btn.disabled = true;
  const r = review();
  try {
    let boardId;
    let boardName;
    if (form.target.value === 'new') {
      const name = form.name.value.trim() || `Study ${today()}`;
      const b = await client.createBoard(name, form.secret.checked ? 'SECRET' : 'PUBLIC', `Picked with Pin Review on ${today()}`);
      boardId = b.id;
      boardName = b.name;
      log(`Created board “${b.name}”.`);
    } else {
      boardId = form.board.value;
      boardName = form.board.selectedOptions[0]?.textContent;
      if (!boardId) throw new Error('Choose a board first.');
    }
    // Logged-out board data has no numeric pin IDs, so match kept pins to the
    // board's pins in the official API by their image signature.
    const kept = r.kept.slice();
    const idFor = new Map();
    const needLookup = kept.some((p) => !/^\d+$/.test(p.id));
    if (needLookup) {
      log(`Looking up the pins of “${board.meta.name}” in your account…`);
      let apiPins = [];
      try {
        apiPins = await client.boardPins(board.meta.id);
      } catch (err) {
        throw new Error(`Could not read “${board.meta.name}” through the API (${err.message}). Saving only works for boards in your own account.`);
      }
      const bySig = new Map();
      for (const ap of apiPins) {
        for (const sig of apiPinSignatures(ap)) {
          if (!bySig.has(sig)) bySig.set(sig, []);
          bySig.get(sig).push(String(ap.id));
        }
      }
      const used = new Set();
      for (const p of kept) {
        if (/^\d+$/.test(p.id)) {
          idFor.set(p.id, p.id);
          continue;
        }
        const sig = p.sig || imageSignature(p.l) || imageSignature(p.o);
        const candidates = (bySig.get(sig) || []).filter((id) => !used.has(id));
        if (candidates.length) {
          idFor.set(p.id, candidates[0]);
          used.add(candidates[0]);
        }
      }
      log(`Matched ${idFor.size} of ${kept.length} pins.`);
    } else {
      kept.forEach((p) => idFor.set(p.id, p.id));
    }

    let saved = 0;
    let removed = 0;
    for (const pin of kept) {
      const label = pin.t ? `“${pin.t.slice(0, 40)}”` : `pin ${kept.indexOf(pin) + 1}`;
      const apiId = idFor.get(pin.id);
      if (!apiId) {
        log(`✗ ${label}: not found on the board through the API – open it in Pinterest instead.`);
        continue;
      }
      try {
        await client.savePin(apiId, boardId);
        saved++;
        log(`✓ saved ${label}`);
      } catch (err) {
        log(`✗ ${label}: ${err.message}`);
        if (err.status === 401) throw new Error('Pinterest login expired – please connect again.');
        continue;
      }
      if (remove) {
        try {
          await client.deletePin(apiId);
          removed++;
          markRemoved(pin.id);
        } catch (err) {
          log(`  ! could not remove: ${err.message}`);
        }
      }
      await sleep(200);
    }
    log(`\nDone: ${saved} saved to “${boardName}”${remove ? `, ${removed} removed from “${board.meta.name}”` : ''}.`);
    toast(`${saved} pin${saved === 1 ? '' : 's'} saved to “${boardName}”.`);
  } catch (err) {
    log(`Stopped: ${err.message}`);
    if (/trial/i.test(err.message)) {
      log('Your Pinterest app only has “Trial access”, which may not write to your real boards. See the README.');
    }
    if (/expired|401/.test(err.message)) {
      delete state.pinterest;
      persist();
    }
  } finally {
    btn.disabled = false;
  }
}

async function markRemoved(id) {
  const r = review();
  if (!r.removed.includes(id)) r.removed.push(id);
  board.pins = board.pins.filter((p) => p.id !== id);
  pinById.delete(id);
  persist();
  await setBoardData(board.meta.id, board);
}

/* ------------------------------------------------------------------ */
/* lightbox                                                            */
/* ------------------------------------------------------------------ */

const lb = { list: [], idx: 0, mode: 'batch', open: false };

function openLightbox(mode, idx) {
  const r = review();
  lb.mode = mode;
  lb.list = mode === 'batch' ? r.batch.map(pinForId).filter(Boolean) : r.kept.slice();
  lb.idx = idx;
  lb.open = true;
  $('#lightbox').hidden = false;
  document.body.style.overflow = 'hidden';
  history.pushState({ lightbox: true }, '');
  renderLightbox();
}

function closeLightbox(fromPop = false) {
  if (!lb.open) return;
  lb.open = false;
  $('#lightbox').hidden = true;
  $('#lb-img').removeAttribute('src');
  document.body.style.overflow = '';
  if (!fromPop && history.state && history.state.lightbox) history.back();
  if (lb.mode === 'keep') renderKeep();
}

function renderLightbox() {
  const pin = lb.list[lb.idx];
  if (!pin) return closeLightbox();
  const img = $('#lb-img');
  img.src = pin.l;
  img.alt = pin.t || 'Pin';
  $('#lb-count').textContent = `${lb.idx + 1} / ${lb.list.length}`;
  $('#lb-title').textContent = pin.t || '';
  $('#lb-open').href = pinUrl(pin.id);
  $('#lb-hd').hidden = !pin.o || pin.o === pin.l;
  const isKept = keptIds().has(pin.id);
  const k = $('#lb-keep');
  k.classList.toggle('on', isKept);
  k.textContent = isKept ? '✓ Kept' : 'Keep';
  // preload neighbours
  [lb.list[lb.idx + 1], lb.list[lb.idx - 1]].forEach((p) => {
    if (p) new Image().src = p.l;
  });
}

function lbStep(d) {
  const next = lb.idx + d;
  if (next < 0 || next >= lb.list.length) return;
  lb.idx = next;
  renderLightbox();
}

function lbToggleKeep() {
  const pin = lb.list[lb.idx];
  if (!pin) return;
  if (!pinById.has(pin.id)) {
    // kept pin that is no longer on the board: only allow removing
    const r = review();
    const i = r.kept.findIndex((p) => p.id === pin.id);
    if (i >= 0) r.kept.splice(i, 1);
    else r.kept.push({ ...pin });
    persist();
    updateCounts();
  } else {
    toggleKeep(pin.id);
  }
  renderLightbox();
}

/* ------------------------------------------------------------------ */
/* settings                                                            */
/* ------------------------------------------------------------------ */

function normalizeWorkerUrl(v) {
  v = String(v || '').trim();
  if (!v) return '';
  if (v === 'demo') return v;
  if (!/^https?:\/\//i.test(v)) v = 'https://' + v;
  return v.replace(/\/+$/, '');
}

async function applyWorkerUrl(v) {
  state.settings.workerUrl = normalizeWorkerUrl(v);
  persist();
  api = new WorkerApi(state.settings.workerUrl);
  await checkWorker();
}

function openSettings() {
  $('#set-worker').value = state.settings.workerUrl;
  $('#set-batch').value = state.settings.batchSize;
  $('#set-norepeat').checked = state.settings.noRepeats;
  $('#set-board-tools').hidden = !board;
  $('#set-pt').hidden = !ptToken();
  $('#set-worker-status').textContent = workerInfo
    ? `Worker OK${workerInfo.pinterestApi ? ' · Pinterest API configured' : ''}${workerInfo.demo ? ' · demo mode' : ''}`
    : state.settings.workerUrl ? 'Worker not reachable' : '';
  $('#dlg-settings').showModal();
}

async function onSettingsClosed() {
  const dlg = $('#dlg-settings');
  if (dlg.returnValue !== 'save') return;
  state.settings.batchSize = Math.min(500, Math.max(1, Number($('#set-batch').value) || 50));
  state.settings.noRepeats = $('#set-norepeat').checked;
  persist();
  if (normalizeWorkerUrl($('#set-worker').value) !== state.settings.workerUrl) {
    await applyWorkerUrl($('#set-worker').value);
  }
  if (location.hash === '#kept') renderKeep();
  toast('Settings saved.');
}

/* ------------------------------------------------------------------ */
/* events                                                              */
/* ------------------------------------------------------------------ */

function bind() {
  window.addEventListener('hashchange', route);
  window.addEventListener('popstate', () => {
    if (lb.open) closeLightbox(true);
  });

  $('#btn-home').onclick = () => go('');
  $('#btn-settings').onclick = openSettings;
  $('#dlg-settings').addEventListener('close', onSettingsClosed);

  $('#form-board').onsubmit = (ev) => {
    ev.preventDefault();
    state.settings.batchSize = Math.min(500, Math.max(1, Number($('#in-batch').value) || 50));
    state.settings.includeSections = $('#in-sections').checked;
    persist();
    openBoardFromLink($('#in-board').value.trim());
  };
  $('#btn-cancel-load').onclick = () => loadAbort && loadAbort.abort();
  $('#form-worker').onsubmit = async (ev) => {
    ev.preventDefault();
    await applyWorkerUrl($('#in-worker-quick').value);
    if (workerInfo) toast('Worker connected.');
  };
  $('#btn-demo').onclick = async () => {
    await applyWorkerUrl('demo');
    openBoardFromLink('demo');
  };
  $('#recent-list').onclick = (ev) => {
    const b = ev.target.closest('[data-open]');
    if (b) openRecent(b.dataset.open);
  };

  // batch grid: tap = keep, ⤢ = viewer
  $('#grid').addEventListener('click', (ev) => {
    const tile = ev.target.closest('.tile');
    if (!tile) return;
    if (ev.target.closest('.zoom')) openLightbox('batch', Number(tile.dataset.idx));
    else toggleKeep(tile.dataset.id);
  });
  $('#grid').addEventListener('keydown', (ev) => {
    const tile = ev.target.closest('.tile');
    if (!tile) return;
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      toggleKeep(tile.dataset.id);
    }
  });
  $('#keep-grid').addEventListener('click', (ev) => {
    const tile = ev.target.closest('.tile');
    if (!tile) return;
    if (ev.target.closest('.remove')) {
      const r = review();
      r.kept = r.kept.filter((p) => p.id !== tile.dataset.id);
      persist();
      updateCounts();
      renderKeep();
    } else {
      openLightbox('keep', Number(tile.dataset.idx));
    }
  });

  $('#btn-untick').onclick = () => {
    const batch = new Set(review().batch);
    const r = review();
    r.kept = r.kept.filter((p) => !batch.has(p.id));
    persist();
    renderBatch();
  };
  $('#btn-next').onclick = nextBatch;
  $('#btn-next-bottom').onclick = nextBatch;
  $('#btn-to-keep').onclick = () => go('kept');
  $('#nav-review').onclick = () => go('batch');
  $('#nav-keep').onclick = () => go('kept');
  $('#btn-back-review').onclick = () => go('batch');

  // export
  const ef = $('#form-export');
  ef.addEventListener('change', renderLayoutPreview);
  ef.addEventListener('submit', runExport);

  $('#btn-copy-links').onclick = async () => {
    const text = review().kept.map((p) => pinUrl(p.id)).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      toast('Links copied.');
    } catch {
      prompt('Copy the links:', text);
    }
  };
  $('#btn-clear-kept').onclick = () => {
    if (!confirm('Clear the kept list for this board?')) return;
    review().kept = [];
    persist();
    updateCounts();
    renderKeep();
  };

  // lightbox
  $('#lb-close').onclick = () => closeLightbox();
  $('#lb-prev').onclick = () => lbStep(-1);
  $('#lb-next').onclick = () => lbStep(1);
  $('#lb-keep').onclick = lbToggleKeep;
  $('#lb-hd').onclick = () => {
    const pin = lb.list[lb.idx];
    if (pin && pin.o) $('#lb-img').src = pin.o;
    $('#lb-hd').hidden = true;
  };
  document.addEventListener('keydown', (ev) => {
    if (!lb.open) return;
    if (ev.key === 'Escape') closeLightbox();
    else if (ev.key === 'ArrowRight') lbStep(1);
    else if (ev.key === 'ArrowLeft') lbStep(-1);
    else if (ev.key.toLowerCase() === 'k' || ev.key === ' ') {
      ev.preventDefault();
      lbToggleKeep();
    }
  });
  let touchX = null;
  let touchY = null;
  const stage = $('#lb-stage');
  stage.addEventListener('touchstart', (ev) => {
    touchX = ev.touches[0].clientX;
    touchY = ev.touches[0].clientY;
  }, { passive: true });
  stage.addEventListener('touchend', (ev) => {
    if (touchX === null) return;
    const dx = ev.changedTouches[0].clientX - touchX;
    const dy = ev.changedTouches[0].clientY - touchY;
    touchX = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.3) lbStep(dx < 0 ? 1 : -1);
    else if (dy > 90 && Math.abs(dy) > Math.abs(dx) * 1.5) closeLightbox();
  });

  // settings dialog buttons
  $('#btn-reload-board').onclick = () => {
    $('#dlg-settings').close();
    if (board) {
      go('');
      $('#in-board').value = board.link || '';
      openBoardFromLink(board.link);
    }
  };
  $('#btn-reset-progress').onclick = () => {
    if (!board || !confirm('Forget which pins you have seen on this board? (Kept pins stay.)')) return;
    const r = review();
    r.seen = [];
    r.round = 1;
    r.batchNo = 0;
    drawBatch();
    $('#dlg-settings').close();
    go('batch');
    renderBatch();
  };
  $('#btn-pt-disconnect').onclick = () => {
    delete state.pinterest;
    persist();
    $('#set-pt').hidden = true;
    toast('Disconnected from Pinterest.');
  };
  $('#btn-wipe').onclick = async () => {
    if (!confirm('Delete all boards, progress and settings stored in this browser?')) return;
    clearState();
    await clearAllBoardData();
    location.hash = '';
    location.reload();
  };
}

/* ------------------------------------------------------------------ */
/* start                                                               */
/* ------------------------------------------------------------------ */

async function init() {
  const fromOAuth = handleOAuthReturn();
  bind();
  $('#in-board').value = state.recent[0]?.link && state.recent[0].link !== 'demo' ? state.recent[0].link : CONFIG.defaultBoardUrl || '';
  const workerReady = checkWorker();
  if (state.currentBoard) {
    const data = await getBoardData(state.currentBoard);
    if (data) await activateBoard(data);
  }
  if (fromOAuth) await workerReady;
  if (!location.hash && board) history.replaceState(null, '', '#batch');
  route();
  await workerReady;
  if (location.hash === '#kept' && board) renderPinterestApi();
}

init();
