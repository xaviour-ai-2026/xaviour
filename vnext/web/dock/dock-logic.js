/* Xaviour Dock & Focus · pure preference and dock logic (no DOM, no network). Loaded by the page as a classic script
   (global DockLogic) and by node tests via require. Preferences are per browser (localStorage) and never hold mail
   content. Categories (the Calm Dock approved 9 Nov 2026): Today is what needs you and what needs your judgment; Catch up
   is what is only worth knowing; Waiting and Tidy are the backend's own spaces; People is the same cards by person. */
(function (root) {
  'use strict';
  const CAT_IDS = ['today', 'catchup', 'waiting', 'people', 'tidy'];
  // Stored orders from before the Calm names keep their place: the old second slot (Decide, then Review) is Catch up.
  const LEGACY = {decide: 'catchup', review: 'catchup'};
  const STORAGE_KEY = 'xaviour.dock.settings.v1';
  const TEXT_SIZES = {standard: 1, large: 1.12, larger: 1.25};
  const DEFAULTS = Object.freeze({
    v: 1,
    dock: {order: CAT_IDS.slice(), hidden: [], badges: true},
    display: {text: 'standard', reduceMotion: false, contrast: false},
    view: {density: 'comfortable', ai: true, deftab: 'conversation', name: ''}
  });
  const bool = (v, d) => typeof v === 'boolean' ? v : d;
  const oneOf = (v, list, d) => list.includes(v) ? v : d;
  const obj = v => v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  // What the user asked to be called (typed once in Settings, kept on this device): letters, spaces, hyphens and
  // apostrophes only, at most 30 characters. Sign-in gives Xaviour an email address, never a name.
  const nameOf = v => typeof v === 'string' ? v.replace(/[^\p{L}\p{M} '’-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 30) : '';

  // Order: keep known ids in the stored sequence, drop unknown/duplicates, append any missing ones at the end.
  function normalizeOrder(order){
    const seen = new Set(), out = [];
    (Array.isArray(order) ? order : []).map(id => LEGACY[id] || id).forEach(id => { if (CAT_IDS.includes(id) && !seen.has(id)) { seen.add(id); out.push(id); } });
    CAT_IDS.forEach(id => { if (!seen.has(id)) out.push(id); });
    return out;
  }
  // Hidden: known ids only, and never all of them — the dock always keeps at least one category.
  function normalizeHidden(hidden, order){
    const h = [...new Set((Array.isArray(hidden) ? hidden : []).map(id => LEGACY[id] || id).filter(id => order.includes(id)))];
    return h.length >= order.length ? h.filter(id => id !== order[0]) : h;
  }
  // Any stored value (missing, partial, old, corrupted) becomes a complete, valid preferences object.
  function normalize(raw){
    const r = obj(raw), d = DEFAULTS, k = obj(r.dock), x = obj(r.display), w = obj(r.view), order = normalizeOrder(k.order);
    return {
      v: 1,
      dock: {order, hidden: normalizeHidden(k.hidden, order), badges: bool(k.badges, d.dock.badges)},
      display: {text: oneOf(x.text, Object.keys(TEXT_SIZES), d.display.text), reduceMotion: bool(x.reduceMotion, d.display.reduceMotion), contrast: bool(x.contrast, d.display.contrast)},
      view: {density: oneOf(w.density, ['comfortable', 'compact'], d.view.density), ai: bool(w.ai, d.view.ai), deftab: oneOf(w.deftab, ['conversation', 'storyline', 'context'], d.view.deftab), name: nameOf(w.name)}
    };
  }
  function load(storage){
    try { const s = storage && storage.getItem(STORAGE_KEY); return normalize(s ? JSON.parse(s) : null); }
    catch (e) { return normalize(null); }                       // corrupted JSON or blocked storage → defaults
  }
  function save(storage, settings){
    try { storage.setItem(STORAGE_KEY, JSON.stringify(normalize(settings))); return true; }
    catch (e) { return false; }                                  // private mode / quota: the UI keeps working unsaved
  }
  // Immutable update by dotted path, e.g. set(s, 'display.text', 'large'). Result is re-normalised.
  function set(settings, path, value){
    const s = JSON.parse(JSON.stringify(normalize(settings))), keys = path.split('.');
    let o = s; keys.slice(0, -1).forEach(key => { o = o[key]; });
    o[keys[keys.length - 1]] = value;
    return normalize(s);
  }

  // ---- dock ---------------------------------------------------------------------------------------------------------
  const visibleOrder = dock => dock.order.filter(id => !dock.hidden.includes(id));
  function moveCat(dock, id, delta){                             // ▲/▼ in settings: swap with neighbour, clamped
    const order = dock.order.slice(), i = order.indexOf(id), j = i + delta;
    if (i >= 0 && j >= 0 && j < order.length) [order[i], order[j]] = [order[j], order[i]];
    return Object.assign({}, dock, {order});
  }
  function dropBefore(dock, dragId, beforeId){                   // drag in the dock: put dragId just before beforeId
    if (dragId === beforeId || !dock.order.includes(dragId) || !dock.order.includes(beforeId)) return Object.assign({}, dock);
    const order = dock.order.filter(x => x !== dragId);
    order.splice(order.indexOf(beforeId), 0, dragId);
    return Object.assign({}, dock, {order});
  }
  function toggleHidden(dock, id){                               // refuses to hide the last visible category
    const hidden = dock.hidden.includes(id) ? dock.hidden.filter(x => x !== id) : dock.hidden.concat(id);
    return hidden.length >= dock.order.length ? Object.assign({}, dock, {refused: true}) : Object.assign({}, dock, {hidden});
  }
  const currentCat = (dock, cat) => visibleOrder(dock).includes(cat) ? cat : visibleOrder(dock)[0];
  const catForKey = (dock, key) => /^[1-9]$/.test(String(key)) ? visibleOrder(dock)[+key - 1] || null : null;

  // ---- which cards belong to which category: the server's own placement (candidateSection) ----------------------
  // Today = what needs you now, then what needs your judgment (nothing that asks something of you is moved out of
  // sight); Catch up = what is only worth knowing; Waiting as placed; Handled is counted and grouped, never a Today card.
  // People = every open card about a person (not organisations, not Handled), grouped by that person, newest group first.
  const SECTIONS = {today: ['NOW', 'DECIDE'], catchup: ['WORTH_KNOWING'], waiting: ['WAITING']};
  function cardsFor(cards, cat){
    if (cat === 'people') return peopleCards(cards);
    const secs = SECTIONS[cat] || [];
    return (Array.isArray(cards) ? cards : []).filter(c => secs.includes(c.candidateSection))
      .sort((a, b) => secs.indexOf(a.candidateSection) - secs.indexOf(b.candidateSection));   // stable: server order within
  }
  function peopleCards(cards){
    const open = (Array.isArray(cards) ? cards : []).filter(c => c.party && c.party.kind === 'person' && c.candidateSection !== 'HANDLED');
    const first = new Map(); open.forEach((c, i) => { const k = c.party.ref || c.party.display; if (!first.has(k)) first.set(k, i); });
    return open.map((c, i) => [c, i]).sort((a, b) => first.get(a[0].party.ref || a[0].party.display) - first.get(b[0].party.ref || b[0].party.display) || a[1] - b[1]).map(x => x[0]);
  }
  const countOf = (cards, section) => (Array.isArray(cards) ? cards : []).filter(c => c.candidateSection === section).length;

  // ---- display ------------------------------------------------------------------------------------------------------
  function bodyClasses(s){
    const c = [];
    if (s.view.density === 'compact') c.push('compact');
    if (!s.view.ai) c.push('no-ai');
    if (!s.dock.badges) c.push('no-badges');
    if (s.display.reduceMotion) c.push('rm');
    if (s.display.contrast) c.push('hc');
    if (s.display.text !== 'standard') c.push('text-' + s.display.text);
    return c;
  }
  const ALL_BODY_CLASSES = ['compact', 'no-ai', 'no-badges', 'rm', 'hc'].concat(Object.keys(TEXT_SIZES).map(t => 'text-' + t));

  const api = {CAT_IDS, STORAGE_KEY, TEXT_SIZES, DEFAULTS, ALL_BODY_CLASSES, normalize, normalizeOrder, load, save, set,
    visibleOrder, moveCat, dropBefore, toggleHidden, currentCat, catForKey, SECTIONS, cardsFor, countOf, bodyClasses};
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DockLogic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
