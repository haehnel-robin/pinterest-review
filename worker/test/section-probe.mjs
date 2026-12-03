// Debug helper: try option variants for BoardSectionPinsResource.
import worker, { pinterestResource } from '../src/index.js';
const env = { ALLOWED_ORIGINS: '*' };
const link = process.argv[2] || 'https://pin.it/7d5FV7lGt';
const b = await (await worker.fetch(new Request('https://w.test/api/board?url=' + encodeURIComponent(link)), env, {})).json();
const s = await (await worker.fetch(new Request(`https://w.test/api/sections?board_id=${b.id}&path=${encodeURIComponent(b.path)}`), env, {})).json();
const sec = s.sections[1];
console.log('section', sec);
const base = { currentFilter: -1, field_set_key: 'react_grid_pin', is_own_profile_pins: true, page_size: 25, redux_normalize_feed: true, section_id: sec.id, orbac_subject_id: '' };
const variants = {
  py3pin: base,
  ownFalse: { ...base, is_own_profile_pins: false },
  size100: { ...base, page_size: 100 },
  minimal: { section_id: sec.id, page_size: 25 },
  noOrbac: { currentFilter: -1, field_set_key: 'react_grid_pin', page_size: 25, redux_normalize_feed: true, section_id: sec.id },
};
for (const [name, opts] of Object.entries(variants)) {
  for (const src of [b.path, `${b.path}${sec.slug}/`]) {
    try {
      const r = await pinterestResource('BoardSectionPinsResource', opts, src);
      console.log('OK  ', name, src, (r.data || []).length, 'bookmark', String(r.bookmark).slice(0, 12));
    } catch (e) {
      console.log('FAIL', name, src, e.message);
    }
    await new Promise((r) => setTimeout(r, 600));
  }
}
process.exit(0);
