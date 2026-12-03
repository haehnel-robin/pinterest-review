// Study-sheet / moodboard export (PDF via jsPDF, PNG via canvas).
// Pictures are laid out in a grid, scaled to fit, with free space below each for notes.

const PAPER = { a4: [210, 297], a3: [297, 420], letter: [215.9, 279.4] };
const GRID = { 1: [1, 1], 2: [1, 2], 4: [2, 2], 6: [2, 3], 9: [3, 3], 12: [3, 4] };
const NOTE_SHARE = { none: 0, small: 0.18, medium: 0.32, large: 0.45 };
const MARGIN = 12; // mm
const HEADER = 8; // mm
const GAP = 7; // mm
const LINE_SPACING = 7; // mm between ruled lines
const TITLE_H = 4.5; // mm reserved for a pin title

export const EXPORT_DEFAULTS = {
  format: 'pdf',
  paper: 'a4',
  orientation: 'portrait',
  perPage: 4,
  notes: 'small',
  lines: true,
  titles: false,
  title: '',
};

/** Compute page geometry in millimetres. */
export function layoutPages(pins, opts) {
  let [W, H] = PAPER[opts.paper] || PAPER.a4;
  if (opts.orientation === 'landscape') [W, H] = [H, W];
  let [cols, rows] = GRID[opts.perPage] || GRID[4];
  if (opts.orientation === 'landscape' && cols !== rows) [cols, rows] = [rows, cols];
  const noteShare = NOTE_SHARE[opts.notes] ?? NOTE_SHARE.small;

  const cellW = (W - 2 * MARGIN - (cols - 1) * GAP) / cols;
  const cellH = (H - 2 * MARGIN - HEADER - (rows - 1) * GAP) / rows;
  const perPage = cols * rows;
  const pages = [];

  for (let start = 0; start < pins.length; start += perPage) {
    const items = pins.slice(start, start + perPage).map((pin, i) => {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const x = MARGIN + col * (cellW + GAP);
      const y = MARGIN + HEADER + row * (cellH + GAP);
      const titleH = opts.titles && pin.t ? TITLE_H : 0;
      const maxImgH = Math.max(10, cellH * (1 - noteShare) - titleH);
      const ar = pin.w && pin.h ? pin.w / pin.h : 0.75;
      let iw = cellW;
      let ih = iw / ar;
      if (ih > maxImgH) {
        ih = maxImgH;
        iw = ih * ar;
      }
      const img = { x: x + (cellW - iw) / 2, y, w: iw, h: ih };
      const notesTop = y + ih + titleH + 2;
      return { pin, cell: { x, y, w: cellW, h: cellH }, img, titleY: y + ih + 3.4, notesTop };
    });
    pages.push(items);
  }
  return { W, H, pages, noteShare };
}

/* ---------------- image loading ---------------- */

async function fetchBlob(url, proxyUrl) {
  if (url.startsWith('data:')) return (await fetch(url)).blob();
  try {
    const r = await fetch(url, { mode: 'cors', credentials: 'omit' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.blob();
  } catch (err) {
    if (!proxyUrl) throw err;
    const r = await fetch(proxyUrl(url));
    if (!r.ok) throw new Error(`Image could not be loaded (HTTP ${r.status})`);
    return r.blob();
  }
}

function blobToImage(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => resolve({ img, release: () => URL.revokeObjectURL(url) });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Image could not be decoded'));
    };
    img.src = url;
  });
}

/** Load a pin's picture and draw it into a canvas of (at most) the given pixel box. */
async function renderPinImage(pin, boxW, boxH, proxyUrl) {
  // Use the 736px version, or the original when the box is much larger.
  const wantOriginal = Math.max(boxW, boxH) > 1100 && pin.o && pin.o !== pin.l;
  let blob;
  try {
    blob = await fetchBlob(wantOriginal ? pin.o : pin.l, proxyUrl);
  } catch (err) {
    if (!wantOriginal) throw err;
    blob = await fetchBlob(pin.l, proxyUrl);
  }
  const { img, release } = await blobToImage(blob);
  try {
    const nw = img.naturalWidth || 1;
    const nh = img.naturalHeight || 1;
    const scale = Math.min(boxW / nw, boxH / nh, 1.6); // never blow small images up a lot
    const cw = Math.max(1, Math.round(nw * scale));
    const ch = Math.max(1, Math.round(nh * scale));
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, cw, ch);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, cw, ch);
    return { canvas, ar: nw / nh };
  } finally {
    release();
  }
}

/** Fit a picture with aspect ratio `ar` into the reserved box (keeps it top-centred). */
function fitInto(box, ar) {
  let w = box.w;
  let h = w / ar;
  if (h > box.h) {
    h = box.h;
    w = h * ar;
  }
  return { x: box.x + (box.w - w) / 2, y: box.y, w, h };
}

/** Run tasks with limited concurrency, in order of completion. */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

function pdfSafe(text) {
  // Standard PDF fonts only cover Latin-1; drop everything else (emoji etc.)
  return String(text || '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '')
    .trim();
}

function truncate(text, max) {
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

/* ---------------- PDF ---------------- */

export async function exportPdf(pins, opts, { proxyUrl, onProgress = () => {} } = {}) {
  if (!window.jspdf || !window.jspdf.jsPDF) throw new Error('PDF library did not load. Check your connection and reload.');
  const { W, H, pages } = layoutPages(pins, opts);
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'mm', format: [W, H], orientation: W > H ? 'landscape' : 'portrait', compress: true });
  const DPI = 200;
  const pxPerMm = DPI / 25.4;
  const items = pages.flatMap((page, pi) => page.map((it) => ({ ...it, pi })));
  let done = 0;
  const failed = [];

  // Prepare images (limited concurrency), then draw page by page.
  const rendered = await mapLimit(items, 3, async (it) => {
    try {
      const { canvas, ar } = await renderPinImage(it.pin, it.img.w * pxPerMm, it.img.h * pxPerMm, proxyUrl);
      const data = canvas.toDataURL('image/jpeg', 0.88);
      canvas.width = canvas.height = 0;
      return { data, ar };
    } catch (err) {
      failed.push(it.pin);
      return null;
    } finally {
      onProgress(++done, items.length);
    }
  });

  const title = pdfSafe(opts.title);
  let k = 0; // index into items/rendered (same order as pages → items)
  pages.forEach((page, pi) => {
    if (pi > 0) doc.addPage([W, H], W > H ? 'landscape' : 'portrait');
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(130);
    if (title) doc.text(truncate(title, 90), MARGIN, MARGIN + 3.5);
    doc.text(`${pi + 1} / ${pages.length}`, W - MARGIN, MARGIN + 3.5, { align: 'right' });

    page.forEach((it) => {
      const r = rendered[k++];
      const box = r ? fitInto(it.img, r.ar) : it.img;
      if (r) {
        doc.addImage(r.data, 'JPEG', box.x, box.y, box.w, box.h, undefined, 'FAST');
      } else {
        doc.setDrawColor(200);
        doc.setLineWidth(0.3);
        doc.rect(box.x, box.y, box.w, box.h);
        doc.setFontSize(8);
        doc.text('image unavailable', box.x + box.w / 2, box.y + box.h / 2, { align: 'center' });
      }
      const bottom = box.y + box.h;
      if (opts.titles && it.pin.t) {
        doc.setFontSize(7.5);
        doc.setTextColor(110);
        const t = pdfSafe(it.pin.t);
        if (t) doc.text(truncate(t, Math.floor(it.cell.w * 0.9)), it.cell.x, bottom + 3.4, { maxWidth: it.cell.w });
      }
      drawNoteLinesPdf(doc, it, bottom, opts);
    });
  });

  return { blob: doc.output('blob'), failed };
}

function noteLinePositions(it, imageBottom, opts) {
  if (!opts.lines || opts.notes === 'none') return [];
  const top = imageBottom + (opts.titles && it.pin.t ? TITLE_H : 0) + 2;
  const bottom = it.cell.y + it.cell.h;
  const ys = [];
  for (let y = top + LINE_SPACING; y <= bottom + 0.01; y += LINE_SPACING) ys.push(y);
  return ys;
}

function drawNoteLinesPdf(doc, it, imageBottom, opts) {
  const ys = noteLinePositions(it, imageBottom, opts);
  if (!ys.length) return;
  doc.setDrawColor(214);
  doc.setLineWidth(0.2);
  for (const y of ys) doc.line(it.cell.x, y, it.cell.x + it.cell.w, y);
}

/* ---------------- PNG ---------------- */

const MAX_PIXELS = 14e6; // stay below iOS Safari's canvas limit (~16.7 MP)

export async function exportPng(pins, opts, { proxyUrl, onProgress = () => {} } = {}) {
  const { W, H, pages } = layoutPages(pins, opts);
  const pageArea = (dpi) => (W * dpi / 25.4) * (H * dpi / 25.4);

  // Put as many pages as possible into one image; split only if it would get too big.
  let pagesPerImage = pages.length;
  let dpi = Math.min(150, 25.4 * Math.sqrt(MAX_PIXELS / (W * H * pages.length)));
  if (dpi < 100) {
    dpi = 110;
    pagesPerImage = Math.max(1, Math.floor(MAX_PIXELS / pageArea(dpi)));
  }
  const px = (mm) => Math.round((mm * dpi) / 25.4);
  const pageGap = px(4);

  const files = [];
  const failed = [];
  let done = 0;
  const total = pins.length;

  for (let start = 0; start < pages.length; start += pagesPerImage) {
    const group = pages.slice(start, start + pagesPerImage);
    const canvas = document.createElement('canvas');
    canvas.width = px(W);
    canvas.height = px(H) * group.length + pageGap * (group.length - 1);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#e9e6e1';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    for (let g = 0; g < group.length; g++) {
      const page = group[g];
      const oy = g * (px(H) + pageGap);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, oy, px(W), px(H));
      ctx.fillStyle = '#828282';
      ctx.font = `${px(3.2)}px system-ui, -apple-system, Segoe UI, sans-serif`;
      ctx.textBaseline = 'alphabetic';
      if (opts.title) ctx.fillText(truncate(opts.title, 90), px(MARGIN), oy + px(MARGIN + 3.5));
      ctx.textAlign = 'right';
      ctx.fillText(`${start + g + 1} / ${pages.length}`, px(W - MARGIN), oy + px(MARGIN + 3.5));
      ctx.textAlign = 'left';

      const rendered = await mapLimit(page, 3, async (it) => {
        try {
          return await renderPinImage(it.pin, px(it.img.w), px(it.img.h), proxyUrl);
        } catch {
          failed.push(it.pin);
          return null;
        } finally {
          onProgress(++done, total);
        }
      });

      page.forEach((it, i) => {
        const r = rendered[i];
        const box = r ? fitInto(it.img, r.ar) : it.img;
        if (r) {
          ctx.drawImage(r.canvas, px(box.x), oy + px(box.y), px(box.w), px(box.h));
          r.canvas.width = r.canvas.height = 0;
        } else {
          ctx.strokeStyle = '#c8c8c8';
          ctx.strokeRect(px(box.x), oy + px(box.y), px(box.w), px(box.h));
        }
        const bottom = box.y + box.h;
        if (opts.titles && it.pin.t) {
          ctx.fillStyle = '#6e6e6e';
          ctx.font = `${px(2.7)}px system-ui, -apple-system, Segoe UI, sans-serif`;
          ctx.fillText(truncate(it.pin.t, 60), px(it.cell.x), oy + px(bottom + 3.4), px(it.cell.w));
        }
        const ys = noteLinePositions(it, bottom, opts);
        if (ys.length) {
          ctx.strokeStyle = '#d6d6d6';
          ctx.lineWidth = Math.max(1, px(0.2));
          ctx.beginPath();
          for (const y of ys) {
            ctx.moveTo(px(it.cell.x), oy + px(y) + 0.5);
            ctx.lineTo(px(it.cell.x + it.cell.w), oy + px(y) + 0.5);
          }
          ctx.stroke();
        }
      });
    }

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    canvas.width = canvas.height = 0;
    if (!blob) throw new Error('Your browser could not create the PNG (image too large?). Try fewer pictures per file or PDF.');
    files.push(blob);
  }
  return { blobs: files, failed };
}
