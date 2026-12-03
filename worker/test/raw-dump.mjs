// Debug helper: print the raw fields Pinterest returns for a board's first pins.
import worker, { pinterestResource } from '../src/index.js';
const link = process.argv[2] || 'https://pin.it/7d5FV7lGt';
const res = await worker.fetch(new Request('https://w.test/api/board?url=' + encodeURIComponent(link)), { ALLOWED_ORIGINS: '*' }, {});
const b = await res.json();
for (const key of ['react_grid_pin', 'partner_react_grid_pin', 'grid_item']) {
  const r = await pinterestResource('BoardFeedResource', {
    board_id: b.id, board_url: b.path, currentFilter: -1, field_set_key: key, filter_section_pins: true,
    layout: 'default', page_size: 5, redux_normalize_feed: true,
  }, b.path);
  const p = r.data[0];
  console.log('=== field_set_key', key, 'keys:', Object.keys(p).join(','));
  const flat = JSON.stringify(p);
  console.log('numeric-looking ids:', [...new Set(flat.match(/"[a-z_]*id"\s*:\s*"?\d{8,}"?/gi) || [])].slice(0, 30).join(' | '));
  console.log('node_id', p.node_id, p.node_id && Buffer.from(p.node_id, 'base64').toString());
  console.log(flat.slice(0, 3000));
}
process.exit(0);
