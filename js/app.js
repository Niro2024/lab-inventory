import { CONFIG } from './config.js';
import { createDb, mockBackend, httpBackend, shelfPath } from './db.js';
import { searchItems } from './search.js';
import { isValidCas, normalizeCas } from './cas.js';
import { lookup } from './pubchem.js';
import { extractLabel, toJpeg } from './extract.js';
import { exportRows, downloadXlsx } from './export.js';
import { t, getLang, setLang } from './i18n.js';

// ---------- setup ----------
const params = new URLSearchParams(location.search);
// Demo mode when asked for, or when the page isn't served by the lab server (e.g. a static copy).
const serverUp = !params.has('mock') && await fetch('api/health').then(r => r.ok, () => false);
const MOCK = !serverUp;
const store = (() => { try { localStorage.setItem('_t', '1'); return localStorage; } catch { return null; } })();
const prefs = {
  get: k => { try { return store?.getItem(k) ?? null; } catch { return null; } },
  set: (k, v) => { try { store?.setItem(k, v); } catch { /* ignore */ } },
};

let db;
if (MOCK) {
  const backend = mockBackend(store || { getItem: () => null, setItem() {} });
  if (params.get('mock') === 'reset') {
    backend.reset();
    params.set('mock', '1');
    history.replaceState(null, '', `?${params}${location.hash}`);
  }
  db = createDb(backend);
} else {
  db = createDb(httpBackend());
}
window.__db = db; // handy for debugging and the self-tests

const state = { loc: { rooms: [], units: [], shelves: [] }, members: [], items: [] };
const me = () => prefs.get('labinv-me') || '';

async function refresh() {
  [state.loc, state.members, state.items] = await Promise.all([db.locations(), db.members(), db.items()]);
}

// ---------- tiny DOM helper ----------
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) el.append(c.nodeType ? c : String(c));
  return el;
}
const main = () => document.getElementById('main');
// replaceChildren() would print null/false as text, so drop them first
const mount = (el, ...kids) => el.replaceChildren(...kids.flat().filter(k => k !== null && k !== undefined && k !== false));
const fmtDate = s => (s ? new Date(s).toLocaleDateString(getLang() === 'he' ? 'he-IL' : 'en-GB') : '');
const fmtTime = s => (s ? new Date(s).toLocaleString(getLang() === 'he' ? 'he-IL' : 'en-GB', { dateStyle: 'short', timeStyle: 'short' }) : '');
const qty = i => (i.quantity ?? '') !== '' && i.quantity !== null ? `${i.quantity} ${i.unit || ''}`.trim() : '';
const UNITS = ['g', 'mg', 'kg', 'mL', 'L', 'µL', 'mmol', 'pcs'];
const TYPES = ['chemical', 'sample', 'device'];
const TYPE_ICON = { chemical: '🧪', sample: '✉️', device: '🔧' };
const KINDS = ['cabinet', 'fridge', 'freezer', 'flammables', 'acid', 'glovebox', 'other'];
const KIND_ICON = { cabinet: '🗄️', fridge: '🧊', freezer: '❄️', flammables: '🔥', acid: '⚗️', glovebox: '🧤', other: '📦' };

function toast(msg, kind = 'ok') {
  const el = h('div', { class: `toast ${kind}`, role: 'status' }, msg);
  document.body.append(el);
  setTimeout(() => el.remove(), 3500);
}

function requireMe() {
  if (me()) return me();
  toast(t('pickYourName'), 'err');
  document.getElementById('me-select')?.focus();
  return null;
}

// ---------- shared widgets ----------
function memberSelect({ id, value, onchange }) {
  const sel = h('select', { id, 'aria-label': t('whoAmI') },
    h('option', { value: '' }, t('chooseName')),
    state.members.map(m => h('option', { value: m.name, selected: m.name === value }, m.name)),
    h('option', { value: '__add' }, t('addMember')));
  const box = h('span', { class: 'member-picker' }, sel);
  sel.addEventListener('change', () => {
    if (sel.value !== '__add') return onchange?.(sel.value);
    sel.value = value || '';
    const inp = h('input', { placeholder: t('newMemberName'), 'aria-label': t('newMemberName') });
    const save = async () => {
      const name = inp.value.trim();
      if (!name) return;
      await db.addMember(name);
      await refresh();
      onchange?.(name);
      const fresh = memberSelect({ id, value: name, onchange });
      box.replaceWith(fresh);
    };
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') save(); });
    box.append(inp, h('button', { type: 'button', onclick: save }, t('add')));
    inp.focus();
  });
  return box;
}

function locationPicker(shelfId) {
  const { rooms, units, shelves } = state.loc;
  const cur = shelves.find(s => s.id === shelfId);
  const curUnit = cur && units.find(u => u.id === cur.unit_id);
  const room = h('select', { 'aria-label': t('room') });
  const unit = h('select', { 'aria-label': t('unit') });
  const shelf = h('select', { 'aria-label': t('shelf'), name: 'shelf' });
  const fill = (sel, list, val, label) => {
    sel.replaceChildren(h('option', { value: '' }, label), ...list.map(x => h('option', { value: x.id, selected: x.id === val },
      x.kind ? `${KIND_ICON[x.kind] || ''} ${x.name}` : x.name)));
  };
  const onRoom = (val) => { fill(unit, units.filter(u => u.room_id === room.value), val, t('unit')); onUnit(); };
  const onUnit = (val) => fill(shelf, shelves.filter(s => s.unit_id === unit.value), val, t('shelf'));
  fill(room, rooms, curUnit?.room_id, t('room'));
  room.addEventListener('change', () => onRoom());
  unit.addEventListener('change', () => onUnit());
  if (curUnit) { onRoom(curUnit.id); onUnit(cur.id); } else onRoom();
  return { el: h('div', { class: 'loc-picker' }, room, unit, shelf), value: () => shelf.value || null };
}

const typeTag = i => (i.type === 'sample' || i.type === 'device') ? h('span', { class: `tag ${i.type}` }, t(`type_${i.type}`)) : null;
const usedTag = i => i.status === 'used_up' ? h('span', { class: 'tag used' }, t(i.type === 'device' ? 'outOfUse' : 'usedUp')) : null;

function itemCard(i, { actions } = {}) {
  return h('li', { class: `card type-${i.type || 'chemical'} ${i.status === 'used_up' ? 'used' : ''}` },
    h('a', { href: `#/item/${i.id}`, class: 'card-main' },
      h('div', { class: 'card-title' }, i.name,
        typeTag(i), usedTag(i)),
      h('div', { class: 'card-meta' },
        [i.cas && `CAS ${i.cas}`, qty(i), i.purity, i.type === 'sample' && i.sender && `${t('from')} ${i.sender}`,
          i.type === 'device' && [i.manufacturer, i.model].filter(Boolean).join(' '), i.serial && `S/N ${i.serial}`].filter(Boolean).join(' · ')),
      h('div', { class: 'card-sub' }, `📍 ${shelfPath(state.loc, i.shelf_id) || t('noLocation')}`,
        ' · ', `${i.added_by || '—'}, ${fmtDate(i.created_at)}`)),
    actions ? h('div', { class: 'card-actions' }, actions) : null);
}

function moveControl(item, after) {
  const wrap = h('div', { class: 'move-box' });
  const btn = h('button', { type: 'button', class: 'secondary', onclick: () => {
    const p = locationPicker(item.shelf_id);
    wrap.replaceChildren(p.el, h('button', { type: 'button', onclick: async () => {
      const who = requireMe(); if (!who) return;
      const to = p.value(); if (!to) return toast(t('chooseShelf'), 'err');
      await db.moveItem(item.id, to, who); await refresh(); toast(t('moved')); after();
    } }, t('confirmMove')));
  } }, t('move'));
  wrap.append(btn);
  return wrap;
}

const usedUpButton = (item, after) => h('button', { type: 'button', class: 'secondary', onclick: async () => {
  const who = requireMe(); if (!who) return;
  await db.markUsedUp(item.id, who); await refresh(); toast(t('markedUsedUp')); after();
} }, t(item.type === 'device' ? 'markOutOfUse' : 'markUsedUp'));

// ---------- views ----------
function viewSearch() {
  const q = h('input', { id: 'q', type: 'search', placeholder: t('searchPlaceholder'), 'aria-label': t('search'),
    value: params.get('q') || sessionStorage.getItem('labinv-q') || '' });
  const type = h('select', { id: 'type-filter', 'aria-label': t('type') },
    h('option', { value: 'all' }, t('all')), h('option', { value: 'chemical' }, t('chemicals')), h('option', { value: 'sample' }, t('samples')), h('option', { value: 'device' }, t('devices')));
  const used = h('input', { type: 'checkbox', id: 'show-used' });
  const list = h('ul', { class: 'cards', id: 'results' });
  const count = h('p', { class: 'muted', id: 'count' });
  const run = () => {
    try { sessionStorage.setItem('labinv-q', q.value); } catch { /* ignore */ }
    const res = searchItems(q.value, state.items, { type: type.value, includeUsed: used.checked });
    count.textContent = t('nResults', res.length);
    list.replaceChildren(...res.slice(0, 200).map(i => itemCard(i)));
  };
  q.addEventListener('input', run); type.addEventListener('change', run); used.addEventListener('change', run);
  mount(main(),
    h('section', { class: 'search-bar' }, q,
      h('div', { class: 'filters' }, type, h('label', {}, used, ' ', t('showUsedUp')))),
    state.items.length ? null : h('div', { class: 'empty' }, t('emptyInventory'), ' ',
      h('a', { href: '#/locations' }, t('setUpLocations')), ' · ', h('a', { href: '#/add' }, t('addNav'))),
    count, list);
  run();
  q.focus();
}

function viewShelf(id) {
  const s = state.loc.shelves.find(x => x.id === id);
  if (!s) return main().replaceChildren(h('p', { class: 'empty' }, t('shelfNotFound')));
  const u = state.loc.units.find(x => x.id === s.unit_id);
  const items = state.items.filter(i => i.shelf_id === id && i.status !== 'used_up')
    .sort((a, b) => a.name.localeCompare(b.name));
  const rerender = () => viewShelf(id);
  main().replaceChildren(
    h('h1', {}, `${KIND_ICON[u?.kind] || ''} ${shelfPath(state.loc, id)}`),
    h('div', { class: 'quick-add' },
      TYPES.map((k, n) => h('a', { class: `button ${n ? 'secondary' : ''}`, href: `#/add?type=${k}&shelf=${id}` }, `${TYPE_ICON[k]} ${t(`addHere_${k}`)}`))),
    h('p', { class: 'muted' }, t('nOnShelf', items.length)),
    h('ul', { class: 'cards' }, items.map(i => itemCard(i, { actions: [usedUpButton(i, rerender), moveControl(i, rerender)] }))));
}

function viewItem(id) {
  const i = state.items.find(x => x.id === id);
  if (!i) return main().replaceChildren(h('p', { class: 'empty' }, t('itemNotFound')));
  const rerender = () => viewItem(id);
  const row = (k, v) => (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) ? null
    : h('div', { class: 'kv' }, h('dt', {}, t(k)), h('dd', {}, v));
  const histBox = h('ol', { class: 'history' }, h('li', { class: 'muted' }, '…'));
  db.history(id).then(evs => histBox.replaceChildren(...evs.map(e => h('li', {},
    h('strong', {}, t(`ev_${e.action}`)), ` — ${e.by || '—'}, ${fmtTime(e.at)}`,
    e.action === 'move' ? ` (${shelfPath(state.loc, e.details?.from) || '—'} → ${shelfPath(state.loc, e.details?.to)})` : ''))));
  main().replaceChildren(
    h('h1', {}, i.name, typeTag(i), usedTag(i)),
    h('div', { class: 'detail' },
      i.photo_url ? h('img', { src: i.photo_url, alt: t('photo'), class: 'photo' }) : null,
      h('dl', {},
        row('cas', i.cas && h('span', {}, i.cas, isValidCas(i.cas) ? '' : h('span', { class: 'warn' }, ` ⚠ ${t('casInvalid')}`))),
        row('formula', i.formula), row('quantity', qty(i)), row('purity', i.purity),
        row('ghs', (i.ghs || []).length ? h('span', {}, (i.ghs || []).map(g => h('span', { class: 'tag ghs' }, g))) : ''),
        row('sds', i.sds_url && h('a', { href: i.sds_url, target: '_blank', rel: 'noopener' }, t('openSafety'))),
        row('sender', i.sender), row('institution', i.institution),
        row('manufacturer', i.manufacturer), row('model', i.model), row('serial', i.serial), row('assetTag', i.asset_tag),
        row('location', h('a', { href: `#/shelf/${i.shelf_id}` }, shelfPath(state.loc, i.shelf_id) || t('noLocation'))),
        row({ sample: 'receivedBy', device: 'responsible' }[i.type] || 'addedBy', i.added_by), row('dateAdded', fmtDate(i.created_at)),
        row('synonyms', (i.synonyms || []).join(', ')), row('notes', i.notes))),
    h('div', { class: 'actions' },
      h('a', { class: 'button secondary', href: `#/edit/${i.id}` }, t('edit')),
      moveControl(i, rerender),
      i.status === 'used_up'
        ? h('button', { type: 'button', class: 'secondary', onclick: async () => {
          const who = requireMe(); if (!who) return;
          await db.restore(i.id, who); await refresh(); toast(t('restored')); rerender();
        } }, t('restore'))
        : usedUpButton(i, rerender)),
    h('h2', {}, t('history')), histBox);
}

function field(label, input, hint) {
  return h('label', { class: 'field' }, h('span', {}, t(label)), input, hint || null);
}

// One form for materials, samples and devices: the type switch at the top shows the fields that type needs.
// Values typed so far are kept when the type changes.
function viewItemForm({ editId, type: askedType } = {}) {
  const item = editId ? state.items.find(x => x.id === editId) : null;
  if (editId && !item) return main().replaceChildren(h('p', { class: 'empty' }, t('itemNotFound')));
  const v = item || {};
  let type = item?.type || (TYPES.includes(askedType) ? askedType : prefs.get('labinv-addtype')) || 'chemical';
  if (!TYPES.includes(type)) type = 'chemical';
  const f = {
    name: h('input', { name: 'name', required: true, value: v.name }),
    cas: h('input', { name: 'cas', value: v.cas, inputmode: 'numeric', placeholder: '67-63-0' }),
    formula: h('input', { name: 'formula', value: v.formula }),
    synonyms: h('input', { name: 'synonyms', value: (v.synonyms || []).join(', ') }),
    quantity: h('input', { name: 'quantity', type: 'number', step: 'any', min: '0', value: v.quantity ?? '' }),
    unit: h('select', { name: 'unit' }, UNITS.map(u => h('option', { value: u, selected: (v.unit || 'g') === u }, u))),
    purity: h('input', { name: 'purity', value: v.purity }),
    ghs: h('input', { name: 'ghs', value: (v.ghs || []).join(', ') }),
    sds_url: h('input', { name: 'sds_url', type: 'url', value: v.sds_url }),
    sender: h('input', { name: 'sender', value: v.sender, placeholder: 'Thomas' }),
    institution: h('input', { name: 'institution', value: v.institution }),
    manufacturer: h('input', { name: 'manufacturer', value: v.manufacturer }),
    model: h('input', { name: 'model', value: v.model }),
    serial: h('input', { name: 'serial', value: v.serial }),
    asset_tag: h('input', { name: 'asset_tag', value: v.asset_tag }),
    notes: h('textarea', { name: 'notes', rows: 2 }, v.notes || ''),
  };
  const casHint = h('small', { class: 'hint' });
  const checkCas = () => {
    const c = f.cas.value.trim();
    casHint.textContent = !c ? '' : isValidCas(c) ? `✓ ${t('casValid')}` : `⚠ ${t('casInvalid')}`;
    casHint.className = `hint ${c && !isValidCas(c) ? 'warn' : 'ok'}`;
  };
  f.cas.addEventListener('input', checkCas); checkCas();
  const status = h('p', { class: 'status', id: 'form-status', 'aria-live': 'polite' });
  const loc = locationPicker(v.shelf_id || params.get('shelf') || new URLSearchParams(location.hash.split('?')[1]).get('shelf'));
  let who = v.added_by || me();
  const whoSel = memberSelect({ id: 'added-by', value: who, onchange: n => { who = n; } });
  let photoFile = null, photoBlob = null;
  const preview = h('img', { class: 'photo preview', alt: '', hidden: true });

  const TEXT = ['name', 'cas', 'formula', 'purity', 'sds_url', 'sender', 'institution', 'manufacturer', 'model', 'serial', 'asset_tag', 'notes'];
  const fillFrom = (src, { overwrite } = {}) => {
    for (const k of TEXT) {
      // notes are never replaced, only filled when empty
      if (src[k] && (k === 'notes' ? !f.notes.value : overwrite || !f[k].value)) f[k].value = src[k];
    }
    if (src.quantity != null && (overwrite || !f.quantity.value)) f.quantity.value = src.quantity;
    if (src.unit && UNITS.includes(src.unit) && (overwrite || !f.quantity.value || src.quantity != null)) f.unit.value = src.unit;
    if (src.synonyms?.length && (overwrite || !f.synonyms.value)) f.synonyms.value = src.synonyms.join(', ');
    if (src.ghs?.length && (overwrite || !f.ghs.value)) f.ghs.value = src.ghs.join(', ');
    checkCas();
  };

  const pubchem = async () => {
    status.textContent = t('lookingUp');
    try {
      const r = await lookup({ name: f.name.value, cas: f.cas.value });
      if (!r) { status.textContent = t('pubchemNotFound'); return; }
      // the CAS printed on the label wins unless it fails the checksum
      const typed = f.cas.value.trim();
      const keepCas = typed && isValidCas(typed);
      fillFrom({ ...r, cas: keepCas ? '' : r.cas, name: f.name.value ? '' : r.title });
      if (typed && !keepCas && r.cas) {
        f.cas.value = r.cas; checkCas();
        status.textContent = `⚠ ${t('casCorrected', { from: typed, to: r.cas })}`;
      } else if (keepCas && r.cas && normalizeCas(typed) !== r.cas) {
        status.textContent = `⚠ ${t('casMismatch', r.cas)}`;
      } else status.textContent = `✓ ${t('pubchemFilled', { title: r.title, source: r.source })}`;
    } catch (e) { status.textContent = `${t('pubchemError')} (${e.message})`; }
  };

  const readPhoto = async ({ overwrite }) => {
    status.textContent = t('readingLabel');
    try {
      const r = await extractLabel(photoFile, { mock: MOCK, kind: type });
      fillFrom(r, { overwrite });
      status.textContent = r.name ? `✓ ${t('labelRead')}` : t('labelNotRead');
      if (type === 'chemical' && (r.name || r.cas)) await pubchem();
    } catch (e) { status.textContent = `${t('labelError')} (${e.message})`; }
  };

  const usePhoto = async e => {
    const file = e.target.files[0]; if (!file) return;
    photoFile = file;
    preview.src = URL.createObjectURL(file); preview.hidden = false;
    photoBlob = MOCK ? await toJpeg(file, 600) : await toJpeg(file);
    await readPhoto({ overwrite: !item });
    e.target.value = ''; // picking the same file again still fires change
  };
  // camera opens the phone camera; gallery (no capture) lets you pick a photo already taken
  const photo = h('input', { type: 'file', accept: 'image/*', capture: 'environment', id: 'photo', onchange: usePhoto });
  const gallery = h('input', { type: 'file', accept: 'image/*', id: 'photo-gallery', onchange: usePhoto });
  const galleryLabel = h('label', { class: 'button secondary', for: 'photo-gallery' }, `🖼️ ${t('fromGallery')}`);

  // fields shown only for some types
  const only = (types, el) => { el.dataset.types = types; return el; };
  const nameLabel = h('span', {}), whoLabel = h('span', {}), photoLabel = h('label', { class: 'button', for: 'photo' });
  const typeButtons = TYPES.map(k => h('button', { type: 'button', role: 'radio', 'data-type': k, onclick: () => setType(k, true) },
    `${TYPE_ICON[k]} ${t(`type_${k}`)}`));
  const heading = h('h1', {});
  const setType = (k, byUser) => {
    const was = type; type = k;
    if (!item) prefs.set('labinv-addtype', k);
    for (const b of typeButtons) b.setAttribute('aria-checked', String(b.dataset.type === k));
    for (const el of form.querySelectorAll('[data-types]')) el.hidden = !el.dataset.types.split(' ').includes(k);
    nameLabel.textContent = t({ chemical: 'name', sample: 'sampleDescription', device: 'deviceName' }[k]);
    f.name.placeholder = k === 'sample' ? t('sampleNameExample') : k === 'device' ? t('deviceNameExample') : '';
    whoLabel.textContent = t({ chemical: 'addedBy', sample: 'receivedBy', device: 'responsible' }[k]);
    photoLabel.textContent = `📷 ${t({ chemical: 'photoLabel', sample: 'photoSample', device: 'photoDevice' }[k])}`;
    heading.textContent = item ? t('editItem') : t('addItem');
    if (!f.quantity.value) f.unit.value = k === 'chemical' ? 'g' : 'pcs';
    // a photo taken before the type was chosen: read it again for the new type, filling only empty fields
    if (byUser && was !== k && photoFile) readPhoto({ overwrite: false });
  };

  const form = h('form', { class: 'form', id: 'item-form', onsubmit: async e => {
    e.preventDefault();
    if (!who) { toast(t('pickWhoAdded'), 'err'); return; }
    const shelf_id = loc.value();
    if (!shelf_id && !item) { toast(t('chooseShelf'), 'err'); return; }
    const split = s => s.split(',').map(x => x.trim()).filter(Boolean);
    const str = k => f[k].value.trim() || null;
    const data = { type, name: f.name.value.trim(), notes: str('notes'), added_by: who };
    if (type !== 'device') Object.assign(data, { quantity: f.quantity.value === '' ? null : Number(f.quantity.value), unit: f.unit.value });
    if (type === 'chemical') Object.assign(data, {
      cas: f.cas.value.trim() ? normalizeCas(f.cas.value) : null, formula: str('formula'), synonyms: split(f.synonyms.value),
      purity: str('purity'), ghs: split(f.ghs.value), sds_url: str('sds_url'),
    });
    if (type === 'sample') Object.assign(data, { sender: str('sender'), institution: str('institution') });
    if (type === 'device') Object.assign(data, { manufacturer: str('manufacturer'), model: str('model'), serial: str('serial'), asset_tag: str('asset_tag') });
    try {
      if (photoBlob) data.photo_url = await db.uploadPhoto(photoBlob);
      let saved;
      if (item) {
        saved = await db.editItem(item.id, data, me() || who);
        if (shelf_id && shelf_id !== item.shelf_id) await db.moveItem(item.id, shelf_id, me() || who);
      } else saved = await db.addItem({ ...data, shelf_id }, who);
      prefs.set('labinv-me', who);
      await refresh(); toast(t('saved'));
      location.hash = `#/item/${saved.id}`;
    } catch (err) { toast(`${t('saveError')}: ${err.message}`, 'err'); }
  } },
    h('div', { class: 'seg', role: 'radiogroup', 'aria-label': t('type') }, typeButtons),
    h('div', { class: 'photo-box' }, photoLabel, photo, galleryLabel, gallery, preview),
    status,
    h('label', { class: 'field' }, nameLabel, f.name),
    only('chemical', h('div', { class: 'row' }, field('cas', f.cas, casHint), field('formula', f.formula))),
    only('chemical', h('button', { type: 'button', class: 'secondary', id: 'pubchem-btn', onclick: pubchem }, `🔎 ${t('lookUpPubchem')}`)),
    only('sample', h('div', { class: 'row' }, field('sender', f.sender), field('institution', f.institution))),
    only('device', h('div', { class: 'row' }, field('manufacturer', f.manufacturer), field('model', f.model))),
    only('device', h('div', { class: 'row' }, field('serial', f.serial), field('assetTag', f.asset_tag))),
    only('chemical sample', h('div', { class: 'row' }, field('quantity', f.quantity), field('unit', f.unit),
      only('chemical', field('purity', f.purity)))),
    only('chemical', field('ghs', f.ghs)), only('chemical', field('sds', f.sds_url)), only('chemical', field('synonyms', f.synonyms)),
    field('notes', f.notes),
    h('div', { class: 'field' }, h('span', {}, t('location')), loc.el),
    h('div', { class: 'field' }, whoLabel, whoSel),
    h('p', { class: 'muted' }, `${t('dateAdded')}: ${fmtDate(v.created_at || new Date().toISOString())}`),
    h('button', { type: 'submit', id: 'save-btn' }, item ? t('saveChanges') : t('save')));
  setType(type);
  main().replaceChildren(heading, form);
}

function inlineAdd(placeholder, onAdd, extra) {
  const inp = h('input', { placeholder: t(placeholder), 'aria-label': t(placeholder) });
  const go = async () => { if (!inp.value.trim()) return; await onAdd(inp.value.trim(), extra?.value); await refresh(); viewLocations(); };
  inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
  return h('div', { class: 'inline-add' }, inp, extra || null, h('button', { type: 'button', onclick: go }, t('add')));
}

function renameable(table, obj, label) {
  const span = h('span', { class: 'name' }, label);
  const btn = h('button', { type: 'button', class: 'icon', title: t('rename'), 'aria-label': t('rename'), onclick: () => {
    const inp = h('input', { value: obj.name, 'aria-label': t('rename') });
    const save = async () => { await db.rename(table, obj.id, inp.value); await refresh(); viewLocations(); };
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') save(); });
    wrap.replaceChildren(inp, h('button', { type: 'button', onclick: save }, t('save')));
    inp.focus();
  } }, '✎');
  const wrap = h('span', { class: 'renameable' }, span, btn);
  return wrap;
}

// Remove a location added by mistake. Shown only while nothing was ever stored in it;
// the first click asks, the second removes.
function removable(table, obj) {
  const { units, shelves } = state.loc;
  const unitIds = table === 'rooms' ? units.filter(u => u.room_id === obj.id).map(u => u.id) : table === 'units' ? [obj.id] : [];
  const shelfIds = table === 'shelves' ? [obj.id] : shelves.filter(s => unitIds.includes(s.unit_id)).map(s => s.id);
  if (state.items.some(i => shelfIds.includes(i.shelf_id))) return null;
  return twoTapRemove(obj.name, () => db.removeLocation(table, obj.id), t('notEmpty'));
}

function twoTapRemove(name, run, failText) {
  const btn = h('button', { type: 'button', class: 'icon', title: t('remove'), 'aria-label': `${t('remove')} ${name}`, onclick: async () => {
    if (!btn.dataset.armed) { btn.dataset.armed = '1'; btn.textContent = t('confirmRemove'); btn.classList.add('err'); return; }
    try { await run(); toast(t('removed')); } catch (e) { toast(`${failText} (${e.message})`, 'err'); }
    await refresh(); viewLocations();
  } }, '🗑');
  return btn;
}

function viewLocations() {
  const { rooms, units, shelves } = state.loc;
  const count = sid => state.items.filter(i => i.shelf_id === sid && i.status !== 'used_up').length;
  main().replaceChildren(
    h('h1', {}, t('locations')),
    h('p', {}, h('a', { class: 'button', href: '#/labels' }, `🖨️ ${t('printLabels')}`)),
    h('ul', { class: 'tree' }, rooms.map(r => h('li', { class: 'room' },
      h('div', { class: 'tree-head' }, '🚪 ', renameable('rooms', r, r.name), removable('rooms', r)),
      h('ul', {}, units.filter(u => u.room_id === r.id).map(u => h('li', { class: 'unit' },
        h('div', { class: 'tree-head' }, `${KIND_ICON[u.kind] || ''} `, renameable('units', u, u.name), h('span', { class: 'muted' }, ` (${t(`kind_${u.kind}`)})`), removable('units', u)),
        h('ul', {}, shelves.filter(s => s.unit_id === u.id).map(s => h('li', { class: 'shelf' },
          h('a', { href: `#/shelf/${s.id}` }, s.name), h('span', { class: 'muted' }, ` · ${t('nItems', count(s.id))}`),
          ' ', renameable('shelves', s, ''), removable('shelves', s))),
        h('li', {}, inlineAdd('newShelf', name => db.addShelf(u.id, name)))))),
      h('li', {}, inlineAdd('newUnit', (name, kind) => db.addUnit(r.id, name, kind),
        h('select', { 'aria-label': t('unitKind') }, KINDS.map(k => h('option', { value: k }, `${KIND_ICON[k]} ${t(`kind_${k}`)}`)))))))),
      h('li', {}, inlineAdd('newRoom', name => db.addRoom(name)))),
    h('h2', {}, t('members')),
    h('p', { class: 'muted' }, t('membersHelp')),
    h('ul', { class: 'tree' }, state.members.map(m => h('li', {},
      h('div', { class: 'tree-head' }, '👤 ', m.name, ' ', twoTapRemove(m.name, () => db.removeMember(m.id), t('saveError')))))));
}

function qrSvg(text) {
  const qr = globalThis.qrcode(0, 'M');
  qr.addData(text); qr.make();
  return qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
}

export function shelfUrl(id) {
  // demo copies keep their own address, so their QR codes don't lead to the real lab server
  const base = (!MOCK && CONFIG.PUBLIC_URL) || (location.origin + location.pathname + (MOCK && params.has('mock') ? '?mock=1' : ''));
  return `${base}#/shelf/${id}`;
}

function viewLabels() {
  const { shelves } = state.loc;
  const chosen = new Set(shelves.map(s => s.id));
  const sheet = h('div', { class: 'sheet', id: 'label-sheet' });
  const draw = () => sheet.replaceChildren(...shelves.filter(s => chosen.has(s.id)).map(s => {
    const label = h('div', { class: 'label', 'data-url': shelfUrl(s.id) });
    label.innerHTML = qrSvg(shelfUrl(s.id));
    const [room, unit] = shelfPath(state.loc, s.id).split(' › ');
    label.append(h('div', { class: 'label-text' }, h('strong', {}, s.name), h('div', {}, unit || ''), h('div', { class: 'muted' }, room || ''),
      h('div', { class: 'scan' }, t('scanToSee'))));
    return label;
  }));
  main().replaceChildren(
    h('div', { class: 'no-print' },
      h('h1', {}, t('printLabels')),
      h('p', { class: 'muted' }, t('labelsHelp')),
      h('div', { class: 'label-picks' }, shelves.map(s => h('label', {},
        h('input', { type: 'checkbox', checked: true, onchange: e => { e.target.checked ? chosen.add(s.id) : chosen.delete(s.id); draw(); } }),
        ' ', shelfPath(state.loc, s.id)))),
      h('button', { type: 'button', onclick: () => print() }, `🖨️ ${t('print')}`)),
    sheet);
  draw();
}

// ---------- shell ----------
function renderHeader() {
  const nav = [['#/', 'search', '🔍'], ['#/add', 'addNav', '➕'], ['#/locations', 'locations', '🗄️']];
  const route = location.hash.split('?')[0] || '#/';
  mount(document.getElementById('header'),
    h('div', { class: 'top' },
      h('a', { href: '#/', class: 'brand' }, `🧪 ${t('appName')}`),
      h('div', { class: 'top-tools' },
        h('label', { class: 'me' }, h('span', {}, t('iAm')),
          memberSelect({ id: 'me-select', value: me(), onchange: n => { prefs.set('labinv-me', n); renderHeader(); } })),
        h('button', { type: 'button', class: 'secondary', id: 'lang-btn', onclick: () => { setLang(getLang() === 'he' ? 'en' : 'he'); render(); } },
          getLang() === 'he' ? 'English' : 'עברית'),
        h('button', { type: 'button', class: 'secondary', id: 'export-btn', onclick: () => downloadXlsx(exportRows(state.items, state.loc)) },
          `⬇ ${t('exportExcel')}`))),
    h('nav', {}, nav.map(([href, key, icon]) => h('a', { href, class: route === href || (href !== '#/' && route.startsWith(href)) ? 'active' : '' }, `${icon} ${t(key)}`))),
    MOCK ? h('div', { class: 'banner' }, t('demoBanner')) : null);
}

function render() {
  document.documentElement.lang = getLang();
  document.documentElement.dir = getLang() === 'he' ? 'rtl' : 'ltr';
  document.title = t('appName');
  renderHeader();
  const [path] = location.hash.replace(/^#/, '').split('?');
  const parts = path.split('/').filter(Boolean);
  window.scrollTo(0, 0);
  switch (parts[0]) {
    case 'shelf': return viewShelf(parts[1]);
    case 'item': return viewItem(parts[1]);
    case 'add': return viewItemForm({ type: new URLSearchParams(location.hash.split('?')[1]).get('type') });
    case 'edit': return viewItemForm({ editId: parts[1] });
    case 'sample': return viewItemForm({ type: 'sample' }); // older links
    case 'locations': return viewLocations();
    case 'labels': return viewLabels();
    default: return viewSearch();
  }
}

window.addEventListener('hashchange', render);
try {
  await refresh();
  render();
} catch (e) {
  main().replaceChildren(h('p', { class: 'empty err' }, `${t('loadError')}: ${e.message}`));
}
window.__ready = true;
