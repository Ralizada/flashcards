// Recall — spaced-repetition flashcards (FSRS-5). Data lives on each device (IndexedDB);
// optional sync through an encrypted file in a private GitHub repo, like Crypto Tracker.
'use strict';
const APP_VERSION = '1.2.0';
{
/* ---------- basics ---------- */
const $ = s => document.querySelector(s);
const app = $('#app');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const MIN = 6e4, DAY = 864e5;
const DEFAULTS = {retention:0.9, steps:[1,10], relearn:[10], maxRev:200, newPerDay:20, rollover:4, maxIvl:36500, fuzz:true};
let settings = {...DEFAULTS};
const decks = new Map();      // deckId -> deck
const cards = new Map();      // deckId -> Map(cardId -> card)
let ready = false;
const view = {name:'home'};
let toastT;
function toast(msg, ms = 2600){ const t = $('#toast'); t.textContent = msg; t.style.display = 'block'; clearTimeout(toastT); toastT = setTimeout(() => t.style.display = 'none', ms); }
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(16).slice(2) + Date.now().toString(16)).replace(/-/g, '');
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- local storage (IndexedDB) ---------- */
const IDB = (() => {
  let p;
  const open = () => p || (p = new Promise((res, rej) => {
    const r = indexedDB.open('recall', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('img'); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const tx = async (store, mode, fn) => { const d = await open(); return new Promise((res, rej) => {
    const t = d.transaction(store, mode); const q = fn(t.objectStore(store));
    t.oncomplete = () => res(q ? q.result : undefined); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
  }); };
  return {
    get: (st, k) => tx(st, 'readonly', s => s.get(k)),
    set: (st, k, v) => tx(st, 'readwrite', s => s.put(v, k)),
    keys: st => tx(st, 'readonly', s => s.getAllKeys()),
    clear: st => tx(st, 'readwrite', s => s.clear()),
  };
})();
const freshDB = () => ({v:1, decks:{}, cards:{}, settings:{_u:0}, deleted:{}});
let DB = freshDB();
function rebuild(){
  decks.clear(); cards.clear();
  for (const [id, d] of Object.entries(DB.decks)){ decks.set(id, {...d, id}); cards.set(id, new Map()); }
  for (const [id, c] of Object.entries(DB.cards)){ const m = cards.get(c.deck); if (m) m.set(id, {...c, id}); }
  const {_u, ...s} = DB.settings || {};
  settings = {...DEFAULTS, ...s};
}
let persistT = 0, storeOk = true;
function persistNow(){ clearTimeout(persistT); persistT = 0; return IDB.set('kv', 'db', DB).catch(e => { if (storeOk){ storeOk = false; toast('This device refused to save data: ' + (e?.message || e), 6000); } }); }
function dirty(){ clearTimeout(persistT); persistT = setTimeout(persistNow, 400); scheduleSync(); }

/* ---------- sanitising card html ---------- */
const PURIFY = {FORBID_TAGS:['style','form','input','button','textarea','select','option','iframe','object','embed','script','link','meta','video','audio','svg','math'], FORBID_ATTR:['style','color','bgcolor','face','size','width','height','id']};
function clean(html){
  if (window.DOMPurify) return DOMPurify.sanitize(String(html ?? ''), PURIFY);
  return esc(new DOMParser().parseFromString(String(html ?? ''), 'text/html').body.textContent);
}
function stripImgSrc(html){ const d = new DOMParser().parseFromString(html, 'text/html'); d.querySelectorAll('img[data-img]').forEach(i => i.removeAttribute('src')); return d.body.innerHTML; }
const textCache = new WeakMap();
function plain(html){ return new DOMParser().parseFromString(String(html ?? ''), 'text/html').body.textContent.replace(/\s+/g, ' ').trim(); }
function cardText(c){ let t = textCache.get(c); if (!t){ t = [plain(c.front), plain(c.back)]; textCache.set(c, t); } return t; }
const toHtml = s => { s = String(s ?? '').trim(); return /<[a-z][\s\S]*>/i.test(s) ? clean(s) : esc(s).replace(/\r?\n/g, '<br>'); };
const isBlank = h => !plain(h) && !/<img/i.test(h);
const trimHtml = h => h.replace(/^(\s|<br\s*\/?>|&nbsp;)+|(\s|<br\s*\/?>|&nbsp;)+$/gi, '');

/* ---------- day boundaries ---------- */
function dayStart(t = Date.now()){ const d = new Date(t); const s = new Date(d.getFullYear(), d.getMonth(), d.getDate(), settings.rollover); if (s > d) s.setDate(s.getDate() - 1); return s.getTime(); }
function addDays(ts, n){ const d = new Date(ts); d.setDate(d.getDate() + n); return d.getTime(); }
const dayEnd = t => addDays(dayStart(t), 1);
const dateKey = t => { const d = new Date(dayStart(t)); return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0'); };

/* ---------- FSRS-5 scheduler ---------- */
const W = [0.40255,1.18385,3.173,15.69105,7.1949,0.5345,1.4604,0.0046,1.54575,0.1192,1.01925,1.9395,0.11,0.29605,2.2698,0.2315,2.9898,0.51655,0.6621];
const DECAY = -0.5, FACTOR = 19/81;
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const Rt = (t, s) => Math.pow(1 + FACTOR * t / s, DECAY);
const initS = g => Math.max(W[g-1], 0.1);
const initD = g => clamp(W[4] - Math.exp(W[5] * (g - 1)) + 1, 1, 10);
const nextD = (d, g) => { const d1 = d + (-W[6] * (g - 3)) * (10 - d) / 9; return clamp(W[7] * initD(4) + (1 - W[7]) * d1, 1, 10); };
const recallS = (d, s, r, g) => s * (1 + Math.exp(W[8]) * (11 - d) * Math.pow(s, -W[9]) * (Math.exp((1 - r) * W[10]) - 1) * (g === 2 ? W[15] : 1) * (g === 4 ? W[16] : 1));
const forgetS = (d, s, r) => Math.min(s, W[11] * Math.pow(d, -W[12]) * (Math.pow(s + 1, W[13]) - 1) * Math.exp((1 - r) * W[14]));
const shortS = (s, g) => s * Math.exp(W[17] * (g - 3 + W[18]));
const nextIvl = s => clamp(Math.round(s / FACTOR * (Math.pow(settings.retention, 1 / DECAY) - 1)), 1, settings.maxIvl);
function fuzz(i){ if (!settings.fuzz || i < 3) return i; const d = Math.max(1, Math.round(i * 0.05)); return clamp(i + Math.floor(Math.random() * (2 * d + 1)) - d, 2, settings.maxIvl); }
function setIvl(n, i, now){ n.ivl = clamp(i, 1, settings.maxIvl); n.due = addDays(dayStart(now), n.ivl); }
function grad(n, now){ n.state = 2; n.step = 0; setIvl(n, fuzz(nextIvl(n.s)), now); }
function learn(n, arr, step, g, now, state){
  if (!arr.length || g === 4) return grad(n, now);
  n.state = state; n.ivl = 0;
  if (g === 1){ n.step = 0; n.due = now + arr[0] * MIN; }
  else if (g === 2){ n.step = step; const m = step === 0 ? (arr.length > 1 ? (arr[0] + arr[1]) / 2 : arr[0] * 1.5) : arr[step]; n.due = now + m * MIN; }
  else { const ns = step + 1; if (ns >= arr.length) return grad(n, now); n.step = ns; n.due = now + arr[ns] * MIN; }
}
function outcome(c, g, now){
  const n = {...c}; const st = c.state || 0;
  const el = c.last ? Math.max(0, (now - c.last) / DAY) : 0;
  n.reps = (c.reps || 0) + 1; n.last = now;
  if (st === 0){ n.d = initD(g); n.s = initS(g); n.first = now; learn(n, settings.steps, 0, g, now, 1); }
  else if (st === 1 || st === 3){
    const arr = st === 1 ? settings.steps : settings.relearn;
    if (el < 1) n.s = shortS(c.s, g);
    else { const r = Rt(el, c.s); n.s = g === 1 ? forgetS(c.d, c.s, r) : recallS(c.d, c.s, r, g); }
    n.d = nextD(c.d, g);
    learn(n, arr, Math.min(c.step || 0, arr.length - 1), g, now, st);
  } else {
    const r = Rt(el, c.s); n.d = nextD(c.d, g);
    if (g === 1){ n.s = forgetS(c.d, c.s, r); n.lapses = (c.lapses || 0) + 1; learn(n, settings.relearn, 0, 1, now, 3); }
    else { n.s = recallS(c.d, c.s, r, g); grad(n, now); }
  }
  n.s = Math.max(0.01, n.s);
  return n;
}
function preview(c, now){
  const o = {}; for (const g of [1,2,3,4]) o[g] = outcome(c, g, now);
  const rv = g => o[g].state === 2;
  if (rv(2) && rv(3) && o[2].ivl > o[3].ivl) setIvl(o[2], o[3].ivl, now);
  if (rv(2) && rv(3) && (c.state || 0) === 2 && o[3].ivl <= o[2].ivl) setIvl(o[3], o[2].ivl + 1, now);
  if (rv(3) && rv(4) && o[4].ivl <= o[3].ivl) setIvl(o[4], o[3].ivl + 1, now);
  return o;
}
function fmtDur(ms){ const m = ms / MIN; if (m < 1) return '<1m'; if (m < 60) return Math.round(m) + 'm'; const h = m / 60; if (h < 24) return Math.round(h) + 'h'; const d = h / 24; if (d < 30) return Math.round(d) + 'd'; if (d < 365) return +(d / 30).toFixed(1) + 'mo'; return +(d / 365).toFixed(1) + 'y'; }
const ivlLabel = (n, now) => n.state === 2 ? fmtDur(n.ivl * DAY) : fmtDur(n.due - now);

/* ---------- queue ---------- */
function gather(ids, now){
  const ds = dayStart(now), de = dayEnd(now), key = dateKey(now);
  const L = [], LA = [], R = [], N = [];
  for (const id of ids){
    const deck = decks.get(id), m = cards.get(id); if (!deck || !m) continue;
    let newDone = 0, revDone = 0; const nl = [], rl = [];
    for (const c of m.values()){
      if (c.first >= ds) newDone++;
      if (c.log) for (const l of c.log) if (l.t >= ds && l.st === 2) revDone++;
      if (c.susp) continue;
      const st = c.state || 0;
      if (st === 0) nl.push(c);
      else if (st === 2){ if (c.due < de) rl.push(c); }
      else if (c.due <= now) L.push([id, c]); else if (c.due < de) LA.push([id, c]);
    }
    nl.sort((a, b) => (a.ord || 0) - (b.ord || 0)); rl.sort((a, b) => a.due - b.due);
    const extra = deck.extra && deck.extra.day === key ? deck.extra.n : 0;
    const nAvail = Math.max(0, (deck.newPerDay ?? settings.newPerDay) + extra - newDone);
    N.push(...nl.slice(0, nAvail).map(c => [id, c]));
    R.push(...rl.slice(0, Math.max(0, settings.maxRev - revDone)).map(c => [id, c]));
  }
  const byDue = (a, b) => a[1].due - b[1].due;
  L.sort(byDue); LA.sort(byDue);
  return {L, LA, R, N};
}
function counts(ids, now = Date.now()){ const g = gather(ids, now); return {n:g.N.length, l:g.L.length + g.LA.length, r:g.R.length}; }
function pickNext(ids, now, lastId){
  const g = gather(ids, now);
  const pref = list => list.find(([, c]) => c.id !== lastId) || list[0];
  const other = g.R.length + g.N.length;
  if (g.L.length){ const p = pref(g.L); if (p[1].id !== lastId || !other) return p; }
  if (other){
    const useNew = g.N.length && (!g.R.length || Math.random() < g.N.length / other);
    return pref(useNew ? g.N : g.R);
  }
  if (g.L.length) return g.L[0];
  if (g.LA.length){ const p = g.LA[0]; if (p[1].due - now <= 20 * MIN) return p; return {wait:p[1].due}; }
  return null;
}

/* ---------- data operations ---------- */
function saveCard(deckId, card){
  const {id, ...b} = card; b.deck = deckId; b.u = Date.now();
  DB.cards[id] = JSON.parse(JSON.stringify(b));
  let m = cards.get(deckId); if (!m) cards.set(deckId, m = new Map());
  m.set(id, {...b, id}); dirty();
}
function removeCard(deckId, id){
  delete DB.cards[id]; DB.deleted['c:' + id] = Date.now();
  cards.get(deckId)?.delete(id); dirty();
}
function saveDeck(id, body){
  const {id: _x, ...b} = body; b.u = Date.now();
  DB.decks[id] = JSON.parse(JSON.stringify(b));
  decks.set(id, {...b, id}); if (!cards.has(id)) cards.set(id, new Map()); dirty();
}
function deleteDeck(id){
  const now = Date.now();
  for (const cid of cards.get(id)?.keys() || []){ delete DB.cards[cid]; DB.deleted['c:' + cid] = now; }
  delete DB.decks[id]; DB.deleted['d:' + id] = now;
  decks.delete(id); cards.delete(id); dirty();
}
function createDeck(name){
  name = String(name || '').trim(); if (!name) return null;
  const id = newId(); saveDeck(id, {name, newPerDay:settings.newPerDay, created:Date.now()}); return id;
}
// Saves a new order. Only the moved deck is rewritten when possible, so edits made on another device aren't overwritten.
function reorderDecks(movedId, ids){
  ids = ids.filter(id => decks.has(id)); const i = ids.indexOf(movedId); if (i < 0) return;
  const p = j => decks.get(ids[j])?.pos;
  const known = ids.every(id => id === movedId || Number.isFinite(decks.get(id).pos));
  const pos = i === 0 ? p(1) - 1 : i === ids.length - 1 ? p(i - 1) + 1 : (p(i - 1) + p(i + 1)) / 2;
  if (known && Number.isFinite(pos) && (i === 0 || pos > p(i - 1)) && (i === ids.length - 1 || pos < p(i + 1))) saveDeck(movedId, {...decks.get(movedId), pos});
  else ids.forEach((id, k) => { if (decks.get(id).pos !== k) saveDeck(id, {...decks.get(id), pos:k}); });
}
const getCard = (d, id) => cards.get(d)?.get(id);
const deckByName = name => [...decks.values()].find(d => d.name.toLowerCase() === name.trim().toLowerCase());
// Your own order first (pos, set by dragging); decks never dragged come after, by name.
const deckPos = d => Number.isFinite(d.pos) ? d.pos : 1e12;
const sortedDecks = () => [...decks.values()].sort((a, b) => deckPos(a) - deckPos(b) || a.name.localeCompare(b.name, undefined, {numeric:true, sensitivity:'base'}));

/* ---------- images (kept on the device, synced encrypted) ---------- */
const imgUrls = new Map(), imgLoading = new Map();
async function imgUrl(id){
  if (imgUrls.has(id)) return imgUrls.get(id);
  if (imgLoading.has(id)) return imgLoading.get(id);
  const p = (async () => {
    let rec = null; try { rec = await IDB.get('img', id); } catch {}
    if (!rec && cloudReady()){ try { rec = await downloadImage(id); } catch {} }
    if (!rec) return null;
    const u = URL.createObjectURL(rec.blob); imgUrls.set(id, u); return u;
  })();
  imgLoading.set(id, p); const u = await p; imgLoading.delete(id); return u;
}
function hydrate(root){
  root?.querySelectorAll('img[data-img]').forEach(async im => {
    if (im.getAttribute('src')) return;
    const u = await imgUrl(im.dataset.img);
    if (u) im.src = u; else im.alt = '[image not on this device yet — sync to fetch it]';
  });
}
async function shrink(file){
  if (/gif|svg/.test(file.type)) return file;
  let bmp = null; try { bmp = await createImageBitmap(file); } catch {}
  if (!bmp){
    bmp = await new Promise(res => { const u = URL.createObjectURL(file); const im = new Image(); im.onload = () => res(im); im.onerror = () => res(null); im.src = u; });
    if (!bmp) return /^image\/(jpeg|png|webp)$/.test(file.type) ? file : null;
  }
  const w = bmp.width, h = bmp.height, k = Math.min(1, 1600 / Math.max(w, h));
  if (k === 1 && file.size < 400e3 && /^image\/(jpeg|png|webp)$/.test(file.type)) return file;
  const cv = document.createElement('canvas'); cv.width = Math.round(w * k); cv.height = Math.round(h * k);
  const cx = cv.getContext('2d'); cx.fillStyle = '#fff'; cx.fillRect(0, 0, cv.width, cv.height); cx.drawImage(bmp, 0, 0, cv.width, cv.height);
  return new Promise(r => cv.toBlob(r, 'image/jpeg', 0.85));
}
async function addImages(files){
  files = [...files].filter(f => f.type.startsWith('image/') || /\.(heic|heif)$/i.test(f.name)); if (!files.length) return;
  for (const f of files){
    try {
      const blob = await shrink(f); if (!blob){ toast('That image format can’t be read here. Try JPEG or PNG.', 4000); continue; }
      const id = newId();
      await IDB.set('img', id, {blob, type:blob.type || f.type, up:false});
      const url = URL.createObjectURL(blob); imgUrls.set(id, url);
      restoreRange();
      document.execCommand('insertHTML', false, '<img data-img="' + id + '" src="' + url + '" alt="">');
      scheduleSync();
    } catch (e){ toast('Couldn’t add the image: ' + (e?.message || 'unknown error'), 5000); }
  }
}

/* ---------- sync: encrypted file in a private GitHub repo ---------- */
/* The whole collection is encrypted on the device (AES-256-GCM, key from your passphrase via PBKDF2)
   and stored as one file in a private repo; each image is its own encrypted file. GitHub only sees ciphertext.
   The token and passphrase stay on each device. Merging is per card, so edits from two devices are both kept. */
const SYNC_KEY = 'recall.sync.v1', SYNC_FILE = 'flashcards-data.json', IMG_DIR = 'flashcards-img';
const SYNC = Object.assign({repo:'', token:'', pass:'', remember:true, salt:null, at:null, status:'', busy:false},
  (() => { try { return JSON.parse(localStorage.getItem(SYNC_KEY)) || {}; } catch { return {}; } })());
SYNC.busy = false; SYNC.err = '';
let sessionPass = SYNC.pass || '';
function saveSyncCfg(){
  const {repo, token, remember, salt, at} = SYNC;
  try { localStorage.setItem(SYNC_KEY, JSON.stringify({repo, token, remember, salt, at, pass: remember ? sessionPass : ''})); } catch {}
}
const cloudConfigured = () => !!(SYNC.repo && SYNC.token);
const cloudReady = () => cloudConfigured() && !!sessionPass;
const b64e = buf => { const b = new Uint8Array(buf); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(s); };
const b64d = str => Uint8Array.from(atob(str.replace(/\s/g, '')), c => c.charCodeAt(0));
const keyCache = {};
async function deriveKey(pass, saltB64){
  const id = pass + '|' + saltB64; if (keyCache[id]) return keyCache[id];
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  return keyCache[id] = await crypto.subtle.deriveKey({name:'PBKDF2', salt:b64d(saltB64), iterations:310000, hash:'SHA-256'}, base, {name:'AES-GCM', length:256}, false, ['encrypt','decrypt']);
}
async function encBytes(bytes, salt){ const iv = crypto.getRandomValues(new Uint8Array(12)); const ct = await crypto.subtle.encrypt({name:'AES-GCM', iv}, await deriveKey(sessionPass, salt), bytes); return {iv:b64e(iv), ct:b64e(ct)}; }
async function decBytes(env){
  try { return new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM', iv:b64d(env.iv)}, await deriveKey(sessionPass, env.salt), b64d(env.ct))); }
  catch { throw new Error('Wrong passphrase (the synced data could not be decrypted). Nothing was uploaded.'); }
}
const ghUrl = path => `https://api.github.com/repos/${SYNC.repo}/contents/${path}`;
const ghHeaders = (accept, body) => ({Authorization:'Bearer ' + SYNC.token, Accept:accept, ...(body ? {'Content-Type':'application/json'} : {})});
function ghErr(r){
  if (r.status === 401) return new Error('GitHub token rejected (expired or mistyped).');
  if (r.status === 403) return new Error("The token doesn't have access. Give it Contents: Read and write on this repo.");
  return new Error('GitHub error ' + r.status);
}
// Returns {bytes, sha} or null when the file doesn't exist yet.
async function ghGet(path, checkRepo){
  const r = await fetch(ghUrl(path) + '?t=' + Date.now(), {cache:'no-store', headers:ghHeaders('application/vnd.github.object+json')});
  if (r.status === 404){
    if (checkRepo){
      const rr = await fetch(`https://api.github.com/repos/${SYNC.repo}`, {cache:'no-store', headers:{Authorization:'Bearer ' + SYNC.token}});
      if (rr.status === 404) throw new Error(`Repo ${SYNC.repo} not found, or the token can't access it.`);
      if (rr.status === 401) throw new Error('GitHub token rejected (expired or mistyped).');
    }
    return null;
  }
  if (!r.ok) throw ghErr(r);
  const meta = await r.json();
  if (meta.encoding === 'base64' && meta.content) return {bytes:b64d(meta.content), sha:meta.sha};
  const rr = await fetch(ghUrl(path) + '?t=' + Date.now(), {cache:'no-store', headers:ghHeaders('application/vnd.github.raw+json')});   // files over 1 MB
  if (!rr.ok) throw ghErr(rr);
  return {bytes:new Uint8Array(await rr.arrayBuffer()), sha:meta.sha};
}
async function ghPut(path, text, sha){
  const r = await fetch(ghUrl(path), {method:'PUT', cache:'no-store', headers:ghHeaders('application/vnd.github+json', true),
    body:JSON.stringify({message:'sync ' + new Date().toISOString(), content:btoa(text), ...(sha ? {sha} : {})})});
  if (r.status === 409 || r.status === 422){ const e = new Error('conflict'); e.conflict = true; throw e; }
  if (!r.ok) throw ghErr(r);
  return r.json();
}
async function downloadImage(id){
  const f = await ghGet(IMG_DIR + '/' + id + '.json'); if (!f) return null;
  const env = JSON.parse(new TextDecoder().decode(f.bytes));
  const rec = {blob:new Blob([await decBytes(env)], {type:env.type || 'image/jpeg'}), type:env.type, up:true};
  await IDB.set('img', id, rec); return rec;
}
async function uploadImages(salt){
  let keys = []; try { keys = await IDB.keys('img'); } catch { return; }
  for (const id of keys){
    const rec = await IDB.get('img', id); if (!rec || rec.up) continue;
    const env = {app:'recall-img', v:1, salt, type:rec.type, ...(await encBytes(new Uint8Array(await rec.blob.arrayBuffer()), salt))};
    try { await ghPut(IMG_DIR + '/' + id + '.json', JSON.stringify(env)); } catch (e){ if (!e.conflict) throw e; }   // conflict = already uploaded
    rec.up = true; await IDB.set('img', id, rec);
  }
}
async function prefetchImages(){
  let have; try { have = new Set(await IDB.keys('img')); } catch { return; }
  const want = new Set();
  for (const c of Object.values(DB.cards)) for (const m of (c.front + ' ' + c.back).matchAll(/data-img="([0-9a-zA-Z]+)"/g)) if (!have.has(m[1])) want.add(m[1]);
  const list = [...want]; let k = 0;
  await Promise.all(Array.from({length:3}, async () => { while (k < list.length){ const id = list[k++]; try { await downloadImage(id); } catch {} } }));
}
// Record-level merge: newest version of each card/deck wins; deletions win over older versions.
function mergeDB(L, R){
  let push = false;
  const del = {...(R.deleted || {})};
  for (const [k, v] of Object.entries(L.deleted || {})) if (!(del[k] >= v)){ del[k] = v; push = true; }
  const mergeRecs = (la = {}, ra = {}, pre) => {
    const out = {};
    for (const id of new Set([...Object.keys(la), ...Object.keys(ra)])){
      const a = la[id], b = ra[id];
      const pick = !a ? b : !b ? a : ((b.u || 0) > (a.u || 0) ? b : a);
      if (pick === a && (!b || (a.u || 0) > (b.u || 0))) push = true;
      if (del[pre + id] >= (pick.u || 0)){ if (b) push = true; continue; }
      out[id] = pick;
    }
    return out;
  };
  const dk = mergeRecs(L.decks, R.decks, 'd:');
  const cd = mergeRecs(L.cards, R.cards, 'c:');
  for (const [id, c] of Object.entries(cd)) if (!dk[c.deck]){ delete cd[id]; if (R.cards?.[id]) push = true; }
  const ls = L.settings || {}, rs = R.settings || {};
  const st = (rs._u || 0) >= (ls._u || 0) ? rs : ls; if (st === ls && (ls._u || 0) > (rs._u || 0)) push = true;
  return {db:{v:1, decks:dk, cards:cd, settings:{...st}, deleted:del}, push};
}
let syncT = 0;
function scheduleSync(){
  setSync();
  if (!cloudReady()) return;
  clearTimeout(syncT); syncT = setTimeout(() => cloudSync(true).catch(() => {}), 4000);
}
async function cloudSync(quiet = false){
  if (!cloudConfigured()) return;
  if (!sessionPass){ if (quiet) return; if (!await askPass()) return; }
  if (SYNC.busy){ SYNC.again = true; return; }
  clearTimeout(syncT); syncT = 0;
  SYNC.busy = true; SYNC.err = ''; setSync();
  try {
    for (let attempt = 0; attempt < 4; attempt++){
      const remote = await ghGet(SYNC_FILE, true);
      let salt = null, sha = null, push = true;
      if (remote){
        const env = JSON.parse(new TextDecoder().decode(remote.bytes));
        const rdb = JSON.parse(new TextDecoder().decode(await decBytes(env)));   // throws on wrong passphrase → never overwrite
        salt = env.salt; sha = remote.sha;
        SYNC.remote = {at:env.at, decks:Object.keys(rdb.decks || {}).length, cards:Object.keys(rdb.cards || {}).length};
        const m = mergeDB(DB, rdb); DB = m.db; push = m.push; rebuild(); await persistNow(); onData();
      }
      salt = salt || SYNC.salt || b64e(crypto.getRandomValues(new Uint8Array(16))); SYNC.salt = salt;
      await uploadImages(salt);
      if (!push) break;
      const env = {app:'recall', v:1, kdf:'PBKDF2-SHA256-310000', salt, ...(await encBytes(new TextEncoder().encode(JSON.stringify(DB)), salt)), at:new Date().toISOString()};
      try { await ghPut(SYNC_FILE, JSON.stringify(env), sha); SYNC.remote = {at:env.at, decks:Object.keys(DB.decks).length, cards:Object.keys(DB.cards).length}; break; }
      catch (e){ if (!e.conflict || attempt === 3) throw e; await sleep(800); }   // changed elsewhere meanwhile: pull again
    }
    SYNC.at = Date.now();
    prefetchImages().catch(() => {});
  } catch (e){
    SYNC.err = e.message || String(e); if (!quiet) toast('Sync: ' + SYNC.err, 6000); throw e;
  } finally {
    SYNC.busy = false; saveSyncCfg(); setSync();
    if (view.name === 'settings') rSettings();
    if (SYNC.again){ SYNC.again = false; scheduleSync(); }
  }
}
function setSync(){
  const el = $('#sync'); if (!el) return; const t = el.querySelector('span');
  const set = (s, txt) => { el.dataset.s = s; t.textContent = txt; el.title = txt; };
  if (!cloudConfigured()) set('local', 'On this device');
  else if (SYNC.busy) set('busy', 'Syncing…');
  else if (SYNC.err) set('err', 'Sync error');
  else if (!sessionPass) set('err', 'Passphrase needed');
  else if (syncT) set('busy', 'Changes to sync');
  else if (SYNC.at) set('ok', 'Synced ' + new Date(SYNC.at).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}));
  else set('busy', 'Not synced yet');
}
function cloudDisconnect(){ Object.assign(SYNC, {repo:'', token:'', salt:null, at:null, err:''}); sessionPass = ''; saveSyncCfg(); setSync(); }

/* ---------- views ---------- */
let rafT = 0;
function onData(){
  if (rafT) return;
  rafT = requestAnimationFrame(() => {
    rafT = 0; setSync();
    const v = view.name;
    if (drag) return;   // redrawn when the deck is dropped
    if (v === 'home' || v === 'stats') render();
    else if (v === 'browse') renderBrowseList();
    else if (v === 'study') studyOnData();
  });
}
function go(name, extra = {}){ Object.assign(view, {name}, extra); render(); window.scrollTo(0, 0); }
function render(){
  document.body.dataset.view = view.name;
  document.querySelectorAll('[data-v]').forEach(b => b.setAttribute('aria-current', b.dataset.v === view.name && !(view.name === 'edit' && view.edit?.id)));
  if (!ready){ app.innerHTML = '<div class="loading"><h1>Loading your decks…</h1></div>'; return; }
  ({home:rHome, study:rStudy, browse:rBrowse, edit:rEdit, import:rImport, export:rExport, stats:rStats, settings:rSettings}[view.name] || rHome)();
}
const pill = (n, cls, label) => '<span class="pill ' + cls + (n ? '' : ' z') + '" title="' + n + ' ' + label + '"><b>' + n + '</b><small>' + label + '</small></span>';
const pills = c => pill(c.r, 'due', 'due') + pill(c.l, 'learn', 'learning') + pill(c.n, 'new', 'new');
const svg = d => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + '</svg>';
const ICON = {grip:svg('<path d="M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01" stroke-width="2.8"/>'), back:svg('<path d="M15 18l-6-6 6-6"/>'), undo:svg('<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>'), edit:svg('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>')};

function rHome(){
  const ds = sortedDecks(); const now = Date.now();
  const on = ds.filter(d => !d.off);
  let tn = 0, tl = 0, tr = 0, tomorrow = 0;
  const de = dayEnd(now), de2 = addDays(de, 1);
  const rows = ds.map(d => {
    const c = d.off ? {n:0, l:0, r:0} : counts([d.id], now); tn += c.n; tl += c.l; tr += c.r;
    const m = cards.get(d.id) || new Map(); let learned = 0;
    for (const x of m.values()){ if (x.state === 2) learned++; if (!d.off && x.state === 2 && !x.susp && x.due >= de && x.due < de2) tomorrow++; }
    const tot = m.size, any = c.n + c.l + c.r, pct = tot ? Math.round(learned / tot * 100) : 0;
    return '<li class="deck' + (d.off ? ' off' : '') + '" data-id="' + d.id + '"><button class="dgrip" aria-label="Move ' + esc(d.name) + ', use the arrow keys or drag" title="Drag to reorder"' + (ds.length > 1 ? '' : ' disabled') + '>' + ICON.grip + '</button><button class="deckmain" data-act="browse" data-id="' + d.id + '" title="See the cards in this deck"><span class="dname">' + esc(d.name) + '</span><span class="dsub">' + tot + ' card' + (tot === 1 ? '' : 's') + (tot ? ', ' + pct + '% learned' : '') + '</span><span class="dbar"><i style="width:' + pct + '%"></i></span></button>' +
      (d.off ? '<span class="offnote">Not studying</span>' : '<span class="pills">' + pills(c) + '</span><button class="dgo' + (any ? ' primary' : '') + '" data-act="study" data-id="' + d.id + '"' + (any ? '' : ' disabled') + '>' + (any ? 'Study' : 'Done') + '</button>') +
      '<button class="switch" role="switch" aria-checked="' + !d.off + '" aria-label="Study ' + esc(d.name) + '" title="' + (d.off ? 'Turn studying on' : 'Turn studying off') + '" data-act="toggleDeck" data-id="' + d.id + '"><i></i></button></li>';
  }).join('');
  const total = tn + tl + tr;
  const head = total ? total + ' card' + (total === 1 ? '' : 's') + ' to study today' : ds.length ? (on.length ? 'You’re all caught up' : 'All your decks are off') : 'Make your first deck';
  const lead = total ? 'Reviews come first, then new cards. Rate each answer honestly and the schedule adapts to you.'
    : ds.length && !on.length ? 'Switch a deck on below to start studying it again.'
    : ds.length ? (tomorrow ? tomorrow + ' review' + (tomorrow === 1 ? '' : 's') + ' coming up tomorrow. Add new cards or raise a deck’s daily limit to keep going.' : 'Nothing is due. Add some cards, or import a CSV.')
    : 'Name a deck below, or import a CSV with a front and a back column.';
  app.innerHTML =
    '<section class="hero"><div class="htext"><h1>' + head + '</h1><p class="lead">' + lead + '</p>' + (total ? '<div class="pills">' + pills({n:tn, l:tl, r:tr}) + '</div>' : '') +
      '<div class="eact">' + (total ? '<button class="primary" data-act="studyAll">Start studying</button>' : ds.length ? '<button class="primary" data-act="add">Add a card</button>' : '<button class="primary" data-act="import">Import a CSV</button>') + '</div></div>' +
      '<div class="stack" aria-hidden="true"><i></i><i></i><div class="icard"><b>' + total + '</b><span>' + (total ? 'due today' : 'left today') + '</span></div></div></section>' +
    '<section class="sheet"><div class="shead"><h2>Decks</h2><div class="eact"><button data-act="import">Import CSV</button><button data-act="export"' + (ds.length ? '' : ' disabled') + '>Export</button></div></div>' +
    (ds.length ? '<ul class="decks">' + rows + '</ul>' : '<p class="empty">No decks yet.</p>') +
    '<form id="newDeck" class="newdeck"><input id="newDeckName" placeholder="New deck name" aria-label="New deck name" autocomplete="off"><button>Add deck</button></form></section>';
}

/* reorder decks: drag the grip (mouse or finger), or arrow keys on it */
let drag = null;
function dragFrame(){
  if (!drag) return;
  const {li, ul} = drag;
  if (drag.y < 100) scrollBy(0, -9); else if (drag.y > innerHeight - 130) scrollBy(0, 9);
  const top = clamp(drag.y - drag.grab - ul.getBoundingClientRect().top, 0, ul.offsetHeight - li.offsetHeight);
  // Neighbours move around the dragged row (moving the row itself would drop the pointer capture).
  const slide = (el, dy) => { if (!matchMedia('(prefers-reduced-motion:reduce)').matches) el.animate?.([{transform:'translateY(' + dy + 'px)'}, {transform:'none'}], {duration:160, easing:'ease-out'}); };
  for (let p; (p = li.previousElementSibling) && top < p.offsetTop + p.offsetHeight / 2;){ li.after(p); slide(p, -li.offsetHeight); }
  for (let n; (n = li.nextElementSibling) && top + li.offsetHeight > n.offsetTop + n.offsetHeight / 2;){ li.before(n); slide(n, li.offsetHeight); }
  li.style.transform = 'translateY(' + (top - li.offsetTop) + 'px)';
  drag.raf = requestAnimationFrame(dragFrame);
}
function endDrag(save){
  if (!drag) return;
  const {li, ul, before} = drag; cancelAnimationFrame(drag.raf); drag = null;
  const ids = [...ul.children].map(x => x.dataset.id);
  if (save && ids.join() !== before) reorderDecks(li.dataset.id, ids);
  if (view.name === 'home') render();
}
app.addEventListener('pointerdown', e => {
  const g = e.target.closest('.dgrip'); if (!g || g.disabled || e.button || drag) return;
  const li = g.closest('.deck'), ul = li.parentElement;
  try { g.setPointerCapture(e.pointerId); } catch {}
  drag = {li, ul, pid:e.pointerId, y:e.clientY, grab:e.clientY - li.getBoundingClientRect().top, before:[...ul.children].map(x => x.dataset.id).join()};
  li.classList.add('dragging'); dragFrame();
});
document.addEventListener('pointermove', e => { if (drag && e.pointerId === drag.pid) drag.y = e.clientY; });
document.addEventListener('pointerup', e => { if (drag && e.pointerId === drag.pid){ cancelAnimationFrame(drag.raf); drag.y = e.clientY; dragFrame(); endDrag(true); } });
document.addEventListener('pointercancel', e => { if (drag && e.pointerId === drag.pid) endDrag(false); });
app.addEventListener('keydown', e => {
  const g = e.target.closest?.('.dgrip'); if (!g) return;
  if (e.key === 'Escape') return endDrag(false);
  if (drag || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
  e.preventDefault();
  const id = g.closest('.deck').dataset.id, ids = sortedDecks().map(d => d.id), i = ids.indexOf(id), j = i + (e.key === 'ArrowUp' ? -1 : 1);
  if (j < 0 || j >= ids.length) return;
  ids.splice(i, 1); ids.splice(j, 0, id); reorderDecks(id, ids); render();
  app.querySelector('.deck[data-id="' + id + '"] .dgrip')?.focus();
});

/* study */
let waitT = 0;
function startStudy(ids){
  ids = ids.filter(id => decks.has(id));
  if (!ids.length) return;
  go('study', {study:{ids, cur:null, shown:false, opts:null, undo:[], count:0, lastId:null}});
}
function pickInto(st){
  const r = pickNext(st.ids, Date.now(), st.lastId);
  st.shown = false; st.opts = null; st.wait = null;
  if (r && r.wait){ st.cur = null; st.wait = r.wait; }
  else if (r) st.cur = {deckId:r[0], id:r[1].id, u:r[1].u || 0};
  else st.cur = null;
}
function rStudy(){
  const st = view.study; if (!st) return go('home');
  clearTimeout(waitT);
  if (!st.cur) pickInto(st);
  const c = counts(st.ids);
  const left = c.n + c.l + c.r, pct = st.count + left ? st.count / (st.count + left) * 100 : 100;
  const name = st.ids.length === 1 ? decks.get(st.ids[0])?.name : 'All decks';
  const bar = '<div class="sbar"><button class="ghost icon" data-act="home" aria-label="Back to decks">' + ICON.back + '</button>' +
    '<div class="sprog"><div class="stitle"><span class="dn"></span><span class="pills" id="scnt">' + pills(c) + '</span></div><div class="pbar"><i id="spb" style="width:' + pct + '%"></i></div></div>' +
    '<button class="ghost icon" data-act="undo" aria-label="Undo last rating" title="Undo (Z)"' + (st.undo.length ? '' : ' disabled') + '>' + ICON.undo + '</button>' +
    (st.cur ? '<button class="ghost icon" data-act="editCur" aria-label="Edit this card" title="Edit (E)">' + ICON.edit + '</button>' : '') + '</div>';
  if (!st.cur){
    let msg = 'Nothing left to study right now.';
    if (st.wait){ msg = 'Your next learning card is back in ' + fmtDur(st.wait - Date.now()) + '.'; waitT = setTimeout(() => { if (view.name === 'study' && !view.study.cur) render(); }, Math.max(1000, st.wait - Date.now() + 500)); }
    app.innerHTML = '<div class="study">' + bar + '<div class="stage"><section class="icard done"><h1>' + (st.count ? 'Session done' : 'All caught up') + '</h1><p class="muted">' + (st.count ? st.count + ' card' + (st.count > 1 ? 's' : '') + ' reviewed. ' : '') + esc(msg) + '</p><div class="eact"><button class="primary" data-act="home">Back to decks</button><button data-act="moreNew">Learn 10 more new cards</button></div></section></div></div>';
    app.querySelector('.dn').textContent = name || '';
    return;
  }
  const card = getCard(st.cur.deckId, st.cur.id);
  if (!card){ st.cur = null; return rStudy(); }
  const now = Date.now();
  if (st.shown && !st.opts){ st.opts = preview(card, now); st.at = now; }
  const names = {1:'Again', 2:'Hard', 3:'Good', 4:'Easy'};
  const ans = st.shown
    ? '<div class="rates">' + [1,2,3,4].map(g => '<button class="rate r' + g + '" data-act="rate" data-g="' + g + '" title="' + names[g] + ' (' + g + ')"><span class="rn">' + names[g] + '</span><span class="ri">' + ivlLabel(st.opts[g], st.at) + '</span></button>').join('') + '</div>'
    : '<button class="primary show" data-act="show">Show answer <kbd>Space</kbd></button>';
  app.innerHTML = '<div class="study">' + bar + '<div class="stage"><article class="icard"' + (st.shown ? ' data-act="hide"' : ' data-act="show" role="button" tabindex="0" aria-label="Show answer"') + '><div class="face front card-html"></div>' +
    (st.shown ? '<div class="ans"><div class="face back card-html"></div></div><p class="tap">Tap the card again to hide the answer</p>' : '<p class="tap">Tap the card to see the answer</p>') + '</article></div><div class="answer">' + ans + '</div></div>';
  app.querySelector('.dn').textContent = (st.ids.length > 1 ? decks.get(st.cur.deckId)?.name : name) || '';
  const f = app.querySelector('.front'); f.innerHTML = clean(card.front); hydrate(f); if (cardText(card)[0].length > 160) f.classList.add('long');
  if (st.shown){ const b = app.querySelector('.back'); b.innerHTML = clean(card.back); hydrate(b); if (cardText(card)[1].length > 160) b.classList.add('long'); }
}
function studyOnData(){
  const st = view.study; if (!st) return;
  if (st.cur){
    const c = getCard(st.cur.deckId, st.cur.id);
    if (!c || (c.u || 0) !== st.cur.u){ st.cur = null; return render(); }   // reviewed or edited on another device
    const el = $('#scnt'); if (el){ const k = counts(st.ids); el.innerHTML = pills(k); const left = k.n + k.l + k.r; $('#spb').style.width = (st.count + left ? st.count / (st.count + left) * 100 : 100) + '%'; }
  } else render();
}
function rate(g){
  const st = view.study; if (!st?.cur || !st.shown || !st.opts) return;
  const deckId = st.cur.deckId;
  const c = getCard(deckId, st.cur.id); if (!c) return;
  const n = {...st.opts[g]};
  n.log = [...(c.log || []), {t:st.at, g, st:c.state || 0, iv:n.ivl}].slice(-30);
  st.undo.push({deckId, prev:c}); if (st.undo.length > 50) st.undo.shift();
  st.count++; st.lastId = c.id; st.cur = null;
  saveCard(deckId, n);
  render();
}
function undo(){
  const st = view.study; const u = st?.undo.pop(); if (!u) return;
  saveCard(u.deckId, u.prev);
  st.cur = {deckId:u.deckId, id:u.prev.id, u:getCard(u.deckId, u.prev.id).u}; st.shown = false; st.opts = null; st.count = Math.max(0, st.count - 1); st.lastId = null;
  render(); toast('Undone');
}

/* editor */
let saved = null;
document.addEventListener('selectionchange', () => {
  const s = getSelection(); if (!s.rangeCount) return;
  const r = s.getRangeAt(0); const n = r.commonAncestorContainer;
  const el = (n.nodeType === 1 ? n : n.parentElement)?.closest?.('.rte');
  if (el) saved = {el, r:r.cloneRange()};
});
function restoreRange(){
  if (saved && document.contains(saved.el)){ saved.el.focus({preventScroll:true}); const s = getSelection(); s.removeAllRanges(); s.addRange(saved.r); return saved.el; }
  const el = $('#edBack') || $('#edFront'); el?.focus(); return el;
}
function getDraft(){
  return {front:$('#edFront')?.innerHTML ?? '', back:$('#edBack')?.innerHTML ?? '', tags:$('#edTags')?.value ?? '', deckId:$('#edDeck')?.value ?? ''};
}
function openEditor(deckId, id, ret){
  if (!decks.size){ toast('Create a deck first'); return go('home'); }
  if (!deckId || !decks.has(deckId)) deckId = (view.br && decks.has(view.br.deck) && view.br.deck) || sortedDecks()[0].id;
  go('edit', {edit:{deckId, id, ret:ret || {name:view.name === 'edit' ? 'home' : view.name}, draft:null}});
}
function rEdit(){
  const e = view.edit; if (!e) return go('home');
  const card = e.id ? getCard(e.deckId, e.id) : null;
  if (e.id && !card){ toast('That card was deleted'); return go(e.ret.name); }
  const d = e.draft || {front:card?.front || '', back:card?.back || '', tags:(card?.tags || []).join(' '), deckId:e.deckId};
  const opts = sortedDecks().map(k => '<option value="' + k.id + '"' + (k.id === d.deckId ? ' selected' : '') + '>' + esc(k.name) + '</option>').join('');
  const tb = [['bold','<b>B</b>','Bold'],['italic','<i>I</i>','Italic'],['underline','<u>U</u>','Underline'],['strikeThrough','<s>S</s>','Strikethrough'],['big','Aa','Large text'],['mark','<span style="background:var(--mark);padding:0 3px">Mark</span>','Highlight'],['red','<span class="sw" style="background:var(--red)"></span>','Red text'],['blue','<span class="sw" style="background:var(--blue)"></span>','Blue text'],['green','<span class="sw" style="background:var(--green)"></span>','Green text'],['insertUnorderedList','• List','Bulleted list'],['insertOrderedList','1. List','Numbered list'],['code','&lt;/&gt;','Code'],['img','Image','Insert image'],['clear','Clear','Clear formatting']]
    .map(([c, l, t]) => '<button type="button" data-cmd="' + c + '" title="' + t + '" aria-label="' + t + '">' + l + '</button>').join('');
  const fmtDate = t => t ? new Date(t).toLocaleString(undefined, {dateStyle:'medium', timeStyle:'short'}) : '–';
  const stName = ['New','Learning','Review','Relearning'];
  app.innerHTML = '<section class="panel">' +
    '<h1>' + (e.id ? 'Edit card' : 'Add card') + '</h1>' +
    '<div class="grid2"><label>Deck<select id="edDeck">' + opts + '</select></label><label>Tags<input id="edTags" placeholder="Space separated" autocomplete="off"></label></div>' +
    '<div class="tb" id="tb">' + tb + '</div>' +
    '<div class="faces"><div><span class="flabel">Front</span><div class="rte icard card-html" id="edFront" contenteditable="true" data-ph="Question, word or prompt"></div></div>' +
    '<div><span class="flabel">Back</span><div class="rte icard card-html" id="edBack" contenteditable="true" data-ph="Answer. You can paste or drop pictures here."></div></div></div>' +
    '<input type="file" id="imgIn" accept="image/*" hidden>' +
    '<div class="eact"><button class="primary" data-act="saveCard">Save card <kbd>Ctrl ↵</kbd></button>' + (e.id ? '' : '<button data-act="saveAdd">Save and add another</button>') + '<button class="ghost" data-act="cancelEdit">Cancel</button><span class="sp"></span>' +
    (e.id ? '<button data-act="suspCard">' + (card.susp ? 'Unsuspend' : 'Suspend') + '</button><button data-act="resetCard">Reset progress</button><button class="danger" data-act="delCard">Delete</button>' : '') + '</div>' +
    (e.id ? '<div class="meta"><span>' + stName[card.state || 0] + (card.susp ? ' · suspended' : '') + '</span><span>Due ' + (card.state ? fmtDate(card.due) : 'when introduced') + '</span><span>Stability ' + (card.s ? card.s.toFixed(1) + ' d' : '–') + '</span><span>Difficulty ' + (card.d ? card.d.toFixed(1) + '/10' : '–') + '</span><span>Reviews ' + (card.reps || 0) + '</span><span>Lapses ' + (card.lapses || 0) + '</span><span>Last ' + fmtDate(card.last) + '</span></div>' : '') +
    '</section>';
  $('#edTags').value = d.tags;
  $('#edFront').innerHTML = clean(d.front); $('#edBack').innerHTML = clean(d.back);
  hydrate($('#edFront')); hydrate($('#edBack'));
  e.draft = null; saved = null;
  if (!e.id) $('#edFront').focus();
}
function wrap(tag, cls){
  const s = getSelection(); if (!s.rangeCount || s.isCollapsed) return toast('Select some text first');
  const r = s.getRangeAt(0); const el = document.createElement(tag); if (cls) el.className = cls;
  el.appendChild(r.extractContents()); r.insertNode(el);
  s.removeAllRanges(); const nr = document.createRange(); nr.selectNodeContents(el); s.addRange(nr);
}
function runCmd(cmd){
  if (cmd === 'img') return $('#imgIn').click();
  const ed = restoreRange(); if (!ed) return;
  const s = getSelection();
  if (['bold','italic','underline','strikeThrough','insertUnorderedList','insertOrderedList'].includes(cmd)) document.execCommand(cmd);
  else if (cmd === 'mark') wrap('mark');
  else if (cmd === 'code') wrap('code');
  else if (cmd === 'big') wrap('span', 'big');
  else if (['red','blue','green'].includes(cmd)) wrap('span', 'c-' + cmd);
  else if (cmd === 'clear'){
    if (s.isCollapsed) return toast('Select some text first');
    const r = s.getRangeAt(0); const t = r.toString(); r.deleteContents(); r.insertNode(document.createTextNode(t));
  }
}
function saveEditor(again){
  const e = view.edit; const d = getDraft();
  const front = trimHtml(stripImgSrc(clean(d.front))), back = trimHtml(stripImgSrc(clean(d.back)));
  if (isBlank(front)) return toast('The front is empty');
  if (!decks.has(d.deckId)) return toast('Pick a deck');
  const tags = d.tags.split(/[\s,]+/).filter(Boolean);
  if (e.id){
    const old = getCard(e.deckId, e.id); if (!old){ toast('That card was deleted'); return go(e.ret.name); }
    if (d.deckId !== e.deckId) cards.get(e.deckId)?.delete(e.id);   // moved: same card id, new deck
    saveCard(d.deckId, {...old, front, back, tags});
    if (view.study?.cur?.id === e.id) Object.assign(view.study.cur, {deckId:d.deckId, u:getCard(d.deckId, e.id).u});
    toast('Saved'); go(e.ret.name);
  } else {
    const now = Date.now();
    saveCard(d.deckId, {id:newId(), front, back, tags, state:0, created:now, ord:now, reps:0, lapses:0, susp:false});
    if (again){ view.edit = {deckId:d.deckId, id:null, ret:e.ret, draft:{front:'', back:'', tags:d.tags, deckId:d.deckId}}; rEdit(); toast('Card added'); }
    else { toast('Card added'); go(e.ret.name); }
  }
}

/* browse */
let browseT = 0;
function rBrowse(){
  const br = view.br || (view.br = {deck:'all', q:'', limit:100});
  if (br.deck !== 'all' && !decks.has(br.deck)) br.deck = 'all';
  const deck = br.deck === 'all' ? null : decks.get(br.deck);
  const opts = '<option value="all">All decks</option>' + sortedDecks().map(k => '<option value="' + k.id + '"' + (k.id === br.deck ? ' selected' : '') + '>' + esc(k.name) + '</option>').join('');
  const any = deck && !deck.off && Object.values(counts([deck.id])).some(Boolean);
  app.innerHTML = '<section class="panel" style="max-width:none">' +
    '<div class="tools"><label>Deck<select id="brDeck">' + opts + '</select></label><label>Search<input id="brQ" type="search" placeholder="Search front, back or tags" autocomplete="off"></label><button class="primary" data-act="add">Add card</button></div>' +
    (deck ? '<div class="tools"><label>Deck name<input id="dkName"></label><label style="max-width:170px">New cards per day<input id="dkNew" type="number" min="0" max="9999" inputmode="numeric"></label><button data-act="saveDeck">Save deck</button>' + (any ? '<button data-act="studyDeck">Study</button>' : '') + '<button data-act="exportDeck">Export</button><button class="danger" data-act="delDeck">Delete deck</button></div>' : '') +
    '<div id="blist"></div></section>';
  $('#brQ').value = br.q;
  if (deck){ $('#dkName').value = deck.name; $('#dkNew').value = deck.newPerDay ?? settings.newPerDay; }
  renderBrowseList();
}
function renderBrowseList(){
  const el = $('#blist'); if (!el) return;
  const br = view.br; const q = br.q.trim().toLowerCase(); const now = Date.now();
  const ids = br.deck === 'all' ? [...decks.keys()] : [br.deck];
  let list = [];
  for (const d of ids) for (const c of (cards.get(d)?.values() || [])) list.push([d, c]);
  if (q) list = list.filter(([, c]) => { const [f, b] = cardText(c); return (f + ' ' + b + ' ' + (c.tags || []).join(' ')).toLowerCase().includes(q); });
  list.sort((a, b) => (a[1].ord || 0) - (b[1].ord || 0));
  const total = list.length; const shown = list.slice(0, br.limit);
  const status = c => c.susp ? ['Suspended',''] : !c.state ? ['New',''] : c.state === 2 ? (c.due < dayEnd(now) ? ['Due','due'] : ['In ' + fmtDur(c.due - now),'']) : ['Learning', c.due <= now ? 'due' : ''];
  el.innerHTML = '<p class="muted">' + total + ' card' + (total === 1 ? '' : 's') + '</p><div class="blist">' + shown.map(([d, c]) => {
    const [f, b] = cardText(c); const [s, k] = status(c);
    return '<button class="crow" data-act="editCard" data-deck="' + d + '" data-id="' + esc(c.id) + '"><span class="cf">' + esc(f || (/<img/i.test(c.front) ? '[image]' : '–')) + '</span><span class="cb muted">' + esc(b || (/<img/i.test(c.back) ? '[image]' : '')) + '</span><span class="cs ' + k + '">' + s + '</span></button>';
  }).join('') + '</div>' + (total > shown.length ? '<p><button data-act="more">Show more (' + (total - shown.length) + ' left)</button></p>' : '') +
  (!total ? '<div class="empty"><p class="muted">' + (q ? 'No cards match.' : 'No cards here yet.') + '</p></div>' : '');
}

/* import */
function rImport(){
  const im = view.imp || (view.imp = {});
  if (!im.rows){
    app.innerHTML = '<section class="panel"><h1>Import cards</h1><p>Load a CSV with one card per row: a front column, a back column, and optionally tags and deck columns. Comma, semicolon and tab separated files all work. Files exported from Recall also bring back their review progress.</p>' +
      '<label class="drop">Choose a CSV file<input type="file" id="csvFile" accept=".csv,.tsv,.txt,text/csv,text/plain,text/tab-separated-values"></label>' +
      '<label>Or paste the rows<textarea id="csvText" rows="6" placeholder="front,back&#10;bonjour,hello"></textarea></label><div class="eact"><button class="primary" data-act="parseCsv">Preview</button></div></section>';
    return;
  }
  const head = im.header ? im.rows[0] : im.rows[0].map((_, i) => 'Column ' + (i + 1));
  const colOpts = (sel, none) => (none ? '<option value="-1">None</option>' : '') + head.map((h, i) => '<option value="' + i + '"' + (i === sel ? ' selected' : '') + '>' + esc(h || 'Column ' + (i + 1)) + '</option>').join('');
  const body = im.header ? im.rows.slice(1) : im.rows;
  const deckOpts = '<option value="__new"' + (im.target === '__new' ? ' selected' : '') + '>New deck…</option>' + sortedDecks().map(k => '<option value="' + k.id + '"' + (k.id === im.target ? ' selected' : '') + '>' + esc(k.name) + '</option>').join('');
  const prevRows = body.slice(0, 5).map(r => '<tr><td>' + esc(plain(r[im.f] ?? '')).slice(0, 120) + '</td><td>' + esc(plain(r[im.b] ?? '')).slice(0, 120) + '</td>' + (im.t >= 0 ? '<td>' + esc(r[im.t] ?? '') + '</td>' : '') + (im.d >= 0 ? '<td>' + esc(r[im.d] ?? '') + '</td>' : '') + '</tr>').join('');
  app.innerHTML = '<section class="panel"><h1>Import ' + body.length + ' cards</h1><p class="muted">From ' + esc(im.name || 'pasted text') + '</p>' +
    '<label class="chk"><input type="checkbox" id="impHeader"' + (im.header ? ' checked' : '') + '> First row is a header</label>' +
    '<div class="grid2"><label>Front column<select id="impF">' + colOpts(im.f) + '</select></label><label>Back column<select id="impB">' + colOpts(im.b) + '</select></label><label>Tags column<select id="impT">' + colOpts(im.t, 1) + '</select></label><label>Deck column<select id="impD">' + colOpts(im.d, 1) + '</select></label></div>' +
    (im.d >= 0 ? '<p class="muted">Each card goes to the deck named in its deck column; missing decks are created.</p>' :
      '<div class="grid2"><label>Into deck<select id="impTarget">' + deckOpts + '</select></label>' + (im.target === '__new' ? '<label>New deck name<input id="impName" autocomplete="off"></label>' : '') + '</div>') +
    '<label class="chk"><input type="checkbox" id="impDup"' + (im.dup ? ' checked' : '') + '> Skip cards whose front already exists in the deck</label>' +
    (im.canProg ? '<label class="chk"><input type="checkbox" id="impProg"' + (im.prog ? ' checked' : '') + '> Restore review progress from this file</label>' : '') +
    '<div class="scroll"><table class="prev"><thead><tr><th>Front</th><th>Back</th>' + (im.t >= 0 ? '<th>Tags</th>' : '') + (im.d >= 0 ? '<th>Deck</th>' : '') + '</tr></thead><tbody>' + prevRows + '</tbody></table></div>' +
    '<div class="bar" id="impBar" hidden><i></i></div><p id="impMsg" class="muted"></p>' +
    '<div class="eact"><button class="primary" data-act="doImport">Import cards</button><button class="ghost" data-act="resetImport">Choose another file</button></div></section>';
  const nm = $('#impName'); if (nm) nm.value = im.newName || '';
}
function parseCsv(text, name){
  if (!window.Papa) return toast('The CSV reader didn’t load. Reload the app.');
  const r = Papa.parse(String(text).replace(/^\uFEFF/, ''), {skipEmptyLines:'greedy'});
  const rows = r.data.filter(x => Array.isArray(x) && x.some(v => String(v).trim()));
  if (!rows.length) return toast('No rows found');
  const low = rows[0].map(h => String(h).trim().toLowerCase());
  const find = names => low.findIndex(h => names.includes(h));
  const header = ['front','back','question','answer','term','definition','tags','deck','recto','verso','word','meaning'].some(n => low.includes(n));
  const f = header ? find(['front','question','term','q','recto','word','prompt']) : -1;
  const b = header ? find(['back','answer','definition','a','verso','meaning','response']) : -1;
  const stem = (name || '').replace(/\.[^.]+$/, '');
  view.imp = {rows, name, header, f: f >= 0 ? f : 0, b: b >= 0 ? b : Math.min(1, rows[0].length - 1),
    t: header ? find(['tags','tag']) : -1, d: header ? find(['deck','deck name']) : -1,
    canProg: header && low.includes('stability') && low.includes('due'), prog:true, dup:true,
    target: (stem && deckByName(stem)?.id) || '__new', newName: stem || 'Imported deck'};
  rImport();
}
async function doImport(){
  const im = view.imp; if (!im?.rows || im.busy) return;
  if ($('#impName')) im.newName = $('#impName').value;
  const body = im.header ? im.rows.slice(1) : im.rows;
  const low = im.header ? im.rows[0].map(h => String(h).trim().toLowerCase()) : [];
  const col = n => low.indexOf(n);
  const prog = im.canProg && im.prog;
  const deckIdFor = new Map();
  const resolveDeck = name => {
    const k = name.trim().toLowerCase() || 'imported deck';
    if (deckIdFor.has(k)) return deckIdFor.get(k);
    const id = deckByName(name || 'Imported deck')?.id || createDeck(name || 'Imported deck');
    deckIdFor.set(k, id); return id;
  };
  let fixed = null;
  if (im.d < 0){
    if (im.target === '__new'){ const nm = (im.newName || '').trim(); if (!nm) return toast('Name the new deck'); fixed = resolveDeck(nm); }
    else if (decks.has(im.target)) fixed = im.target; else return toast('Pick a deck');
  }
  const seen = new Map();
  const fronts = id => { if (!seen.has(id)) seen.set(id, new Set([...(cards.get(id)?.values() || [])].map(c => cardText(c)[0].toLowerCase()))); return seen.get(id); };
  const now = Date.now(); const items = []; let skipped = 0;
  body.forEach((r, i) => {
    const front = trimHtml(toHtml(r[im.f])); if (isBlank(front)){ skipped++; return; }
    const deckId = fixed || resolveDeck(String(r[im.d] ?? ''));
    const fk = plain(front).toLowerCase();
    if (im.dup && fronts(deckId).has(fk)){ skipped++; return; }
    fronts(deckId).add(fk);
    const c = {id:newId(), front, back:trimHtml(toHtml(r[im.b])), tags: im.t >= 0 ? String(r[im.t] ?? '').split(/[\s,;]+/).filter(Boolean) : [], state:0, created:now, ord:now + i, reps:0, lapses:0, susp:false};
    if (prog){
      const v = n => r[col(n)]; const num = n => +v(n);
      const st = num('state'), s = num('stability'), d = num('difficulty'), due = Date.parse(v('due'));
      if ([1,2,3].includes(st) && s > 0 && d >= 1 && due){
        Object.assign(c, {state:st, s, d, due, ivl:num('interval') || 0, reps:num('reps') || 0, lapses:num('lapses') || 0, step:num('step') || 0, last:Date.parse(v('last_review')) || 0, first:Date.parse(v('first_review')) || 0});
      }
      if (String(v('suspended')).toLowerCase() === 'true') c.susp = true;
    }
    items.push([deckId, c]);
  });
  if (!items.length) return toast('Nothing to import' + (skipped ? ' (' + skipped + ' skipped)' : ''));
  im.busy = true;
  const bar = $('#impBar'), msg = $('#impMsg'); bar.hidden = false;
  for (let k = 0; k < items.length; k++){
    saveCard(items[k][0], items[k][1]);
    if (k % 200 === 199){ bar.firstChild.style.width = ((k + 1) / items.length * 100) + '%'; msg.textContent = (k + 1) + ' of ' + items.length + '…'; await sleep(0); }
  }
  await persistNow();
  im.busy = false;
  toast(items.length + ' cards imported' + (skipped ? ', ' + skipped + ' skipped' : ''), 5000);
  view.imp = {};
  view.br = {deck: fixed || (deckIdFor.size === 1 ? items[0][0] : 'all'), q:'', limit:100};
  go('browse');
}

/* export */
async function shareFile(name, text, mime){
  const file = new File([text], name, {type:mime});
  if (navigator.canShare && navigator.canShare({files:[file]})){
    try { await navigator.share({files:[file], title:name}); return; } catch (e){ if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name;
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
function rExport(){
  const ex = view.exp || (view.exp = {deck:'all', prog:true});
  const opts = '<option value="all">All decks</option>' + sortedDecks().map(k => '<option value="' + k.id + '"' + (k.id === ex.deck ? ' selected' : '') + '>' + esc(k.name) + '</option>').join('');
  const n = (ex.deck === 'all' ? [...cards.values()] : [cards.get(ex.deck) || new Map()]).reduce((a, m) => a + m.size, 0);
  app.innerHTML = '<section class="panel"><h1>Export to CSV</h1><p>Columns: deck, front, back, tags. Formatting is kept as HTML. Pictures aren’t inside the CSV (it only references them); for a complete copy with pictures, use Settings → Export full backup.</p>' +
    '<label>Deck<select id="exDeck">' + opts + '</select></label>' +
    '<label class="chk"><input type="checkbox" id="exProg"' + (ex.prog ? ' checked' : '') + '> Include review progress (re-importing restores it)</label>' +
    '<p class="muted">' + n + ' cards</p>' +
    '<div class="eact"><button class="primary" data-act="dl"' + (n ? '' : ' disabled') + '>Save CSV</button><button data-act="copyCsv"' + (n ? '' : ' disabled') + '>Copy CSV</button></div></section>';
}
function buildCsv(){
  const ex = view.exp; const ids = ex.deck === 'all' ? sortedDecks().map(d => d.id) : [ex.deck];
  const fields = ['deck','front','back','tags'].concat(ex.prog ? ['state','due','stability','difficulty','interval','reps','lapses','step','last_review','first_review','suspended'] : []);
  const iso = t => t ? new Date(t).toISOString() : '';
  const data = [];
  for (const id of ids){
    const name = decks.get(id)?.name || '';
    const list = [...(cards.get(id)?.values() || [])].sort((a, b) => (a.ord || 0) - (b.ord || 0));
    for (const c of list){
      const row = [name, c.front, c.back, (c.tags || []).join(' ')];
      if (ex.prog) row.push(c.state || 0, c.state ? iso(c.due) : '', c.s ?? '', c.d ?? '', c.ivl ?? '', c.reps || 0, c.lapses || 0, c.step || 0, iso(c.last), iso(c.first), c.susp ? 'true' : 'false');
      data.push(row);
    }
  }
  return Papa.unparse({fields, data});
}
const fileName = (base, ext) => base.replace(/[^\p{L}\p{N} _-]+/gu, '').trim().replace(/\s+/g, '-') + '-' + dateKey(Date.now()) + '.' + ext;

/* stats */
function rStats(){
  const now = Date.now(), ds = dayStart(now), key = d => dateKey(d);
  let total = 0, nw = 0, lrn = 0, rev = 0, mature = 0, susp = 0, today = 0, pass = 0, tries = 0;
  const per = new Map(), fc = Array(14).fill(0);
  const since30 = addDays(ds, -29);
  for (const [did, m] of cards) for (const c of m.values()){
    total++;
    if (c.susp) susp++; else if (!c.state) nw++; else if (c.state === 2){ rev++; if (c.ivl >= 21) mature++; const i = Math.max(0, Math.round((dayStart(c.due) - ds) / DAY)); if (i < 14 && !decks.get(did)?.off) fc[i]++; } else lrn++;
    for (const l of c.log || []){
      if (l.t >= ds) today++;
      if (l.t >= since30){ const k = key(l.t); per.set(k, (per.get(k) || 0) + 1); if (l.st === 2){ tries++; if (l.g > 1) pass++; } }
    }
  }
  const days = Array.from({length:30}, (_, i) => key(addDays(ds, i - 29)));
  const vals = days.map(d => per.get(d) || 0); const mx = Math.max(1, ...vals); const fmx = Math.max(1, ...fc);
  let streak = 0; for (let i = 29; i >= 0; i--){ if (vals[i]) streak++; else if (i === 29) continue; else break; }
  const pct = (a, b) => b ? Math.round(a / b * 100) + '%' : '–';
  const seg = (n, c) => n ? '<i style="width:' + (n / total * 100) + '%;background:' + c + '"></i>' : '';
  app.innerHTML = '<section><h1 style="margin-bottom:18px">' + (tries ? pct(pass, tries) + ' recalled on review' : 'Your progress') + '</h1>' +
    '<div class="kpis"><div><b>' + today + '</b><span>Reviews today</span></div><div><b>' + streak + '</b><span>Day streak</span></div><div><b>' + pct(pass, tries) + '</b><span>True retention, 30 days (target ' + Math.round(settings.retention * 100) + '%)</span></div><div><b>' + total + '</b><span>Cards in ' + decks.size + ' decks</span></div></div>' +
    '<div class="chart"><h2>Reviews, last 30 days</h2><div class="bars">' + vals.map((v, i) => '<i title="' + days[i] + ': ' + v + '" style="height:' + (v / mx * 100) + '%"' + (i === 29 ? ' class="hi"' : '') + '></i>').join('') + '</div><div class="axis"><span>' + days[0] + '</span><span>max ' + mx + '/day</span><span>Today</span></div></div>' +
    '<div class="chart"><h2>Reviews due, next 14 days</h2><div class="bars">' + fc.map((v, i) => '<i title="' + v + ' due" style="height:' + (v / fmx * 100) + '%"' + (i === 0 ? ' class="hi"' : '') + '></i>').join('') + '</div><div class="axis"><span>Today (incl. overdue): ' + fc[0] + '</span><span>max ' + fmx + '/day</span></div></div>' +
    '<div class="chart"><h2>Cards by state</h2>' + (total ? '<div class="states">' + seg(nw, 'var(--line)') + seg(lrn, 'var(--amber)') + seg(rev - mature, 'var(--blue)') + seg(mature, 'var(--green)') + seg(susp, 'var(--ink2)') + '</div>' : '<p class="muted">No cards yet.</p>') +
    '<div class="slegend"><span style="--c:var(--line)">New ' + nw + '</span><span style="--c:var(--amber)">Learning ' + lrn + '</span><span style="--c:var(--blue)">Young ' + (rev - mature) + '</span><span style="--c:var(--green)">Mature (21 d+) ' + mature + '</span><span style="--c:var(--ink2)">Suspended ' + susp + '</span></div></div></section>';
}

/* settings */
function rSettings(){
  const s = settings;
  const on = cloudConfigured();
  app.innerHTML = '<section class="panel"><h1>Settings</h1>' +
    '<div class="card2"><h2>Sync between devices</h2>' +
    (on
      ? '<p>Connected to <b id="cRepoTxt"></b>. Syncs when the app opens, when you come back to it, and a few seconds after each change.</p>' +
        (SYNC.err ? '<p class="c-red" style="color:var(--red)" id="cErr"></p>' : '<p class="muted">' + (SYNC.at ? 'Last synced ' + new Date(SYNC.at).toLocaleString() : 'Not synced yet') + '</p>') +
        (SYNC.remote ? '<p class="muted">Copy on GitHub: ' + SYNC.remote.decks + ' deck' + (SYNC.remote.decks === 1 ? '' : 's') + ', ' + SYNC.remote.cards + ' cards, last saved ' + new Date(SYNC.remote.at).toLocaleString() + ' by one of your devices.</p>' : '') +
        '<div class="eact">' + (sessionPass ? '<button class="primary" data-act="syncNow">Sync now</button>' : '<button class="primary" data-act="enterPass">Enter passphrase</button>') + '<button class="ghost" data-act="cloudOff">Disconnect this device</button></div>'
      : '<p class="muted">Keeps your phone and PC in sync through an <b>encrypted</b> file in a private GitHub repo. Cards, progress, settings and pictures are encrypted on this device with your passphrase before upload, so GitHub can’t read them. Setup steps are in the README.</p>' +
        '<label>Private data repo<input id="cRepo" placeholder="Ralizada/flashcards-data" autocapitalize="off" autocorrect="off" spellcheck="false"></label>' +
        '<label>GitHub token (fine-grained, Contents: read &amp; write on that repo only)<input id="cToken" type="password" autocapitalize="off" autocomplete="off"></label>' +
        '<label>Passphrase (same on every device; write it down, it can’t be recovered)<input id="cPass" type="password" autocomplete="new-password"></label>' +
        '<label class="chk"><input type="checkbox" id="cRemember" checked> Remember the passphrase on this device</label>' +
        '<div class="eact"><button class="primary" data-act="cloudOn">Connect &amp; sync</button></div>') +
    '</div>' +
    '<div class="card2"><h2>Scheduling</h2>' +
    '<p>Reviews are scheduled with <b>FSRS-5</b>, the Free Spaced Repetition Scheduler. It models each card’s memory stability and difficulty and brings the card back when your chance of recalling it drops to your target retention.</p>' +
    '<label>Target retention: <span id="retV">' + Math.round(s.retention * 100) + '%</span><input type="range" id="stRet" min="0.70" max="0.97" step="0.01"></label>' +
    '<p class="muted">90% is a good default. Higher means fewer forgotten cards but many more reviews; lower means fewer reviews but more forgetting.</p>' +
    '<div class="grid2"><label>Learning steps (minutes)<input id="stSteps" autocomplete="off"></label><label>Relearning steps (minutes)<input id="stRel" autocomplete="off"></label>' +
    '<label>New cards per day (default for new decks)<input id="stNew" type="number" min="0" inputmode="numeric"></label><label>Maximum reviews per day, per deck<input id="stRev" type="number" min="0" inputmode="numeric"></label>' +
    '<label>Next day starts at (hour)<input id="stRoll" type="number" min="0" max="23" inputmode="numeric"></label><label>Maximum interval (days)<input id="stMax" type="number" min="1" inputmode="numeric"></label></div>' +
    '<label class="chk"><input type="checkbox" id="stFuzz"' + (s.fuzz ? ' checked' : '') + '> Spread reviews by adding small random variation to intervals</label>' +
    '<div class="eact"><button class="primary" data-act="saveSettings">Save scheduling</button><button class="ghost" data-act="resetSettings">Restore defaults</button></div></div>' +
    '<div class="card2"><h2>Data on this device</h2><p class="muted">Everything is stored on this device (plus the encrypted synced copy, if sync is on). On iPhone, the Home Screen app keeps its own data, separate from Safari, so set it up from inside the installed app.</p>' +
    '<div class="eact"><button data-act="backup">Export full backup (.json)</button><button data-act="restore">Restore backup</button><input type="file" id="bkIn" accept=".json,application/json" hidden><button class="danger" data-act="wipe">Erase this device</button></div></div>' +
    '<div class="card2"><p class="muted">Recall v' + APP_VERSION + ' · ' + Object.keys(DB.cards).length + ' cards · ' + Object.keys(DB.decks).length + ' decks</p><div class="eact"><button class="ghost" data-act="update">Check for app update</button></div></div>' +
    '</section>';
  if (on){ $('#cRepoTxt').textContent = SYNC.repo; const ce = $('#cErr'); if (ce) ce.textContent = 'Sync error: ' + SYNC.err; }
  $('#stRet').value = s.retention; $('#stSteps').value = s.steps.join(' '); $('#stRel').value = s.relearn.join(' ');
  $('#stNew').value = s.newPerDay; $('#stRev').value = s.maxRev; $('#stRoll').value = s.rollover; $('#stMax').value = s.maxIvl;
}
const parseSteps = v => String(v).split(/[\s,]+/).map(Number).filter(x => x > 0 && x < 1440 * 7).slice(0, 10);
async function exportBackup(){
  const imgs = {};
  try { for (const id of await IDB.keys('img')){ const r = await IDB.get('img', id); if (r) imgs[id] = {type:r.type, b64:b64e(await r.blob.arrayBuffer())}; } } catch {}
  await shareFile(fileName('recall-backup', 'json'), JSON.stringify({app:'recall', v:1, at:new Date().toISOString(), db:DB, imgs}), 'application/json');
}
async function restoreBackup(file){
  let b; try { b = JSON.parse(await file.text()); } catch { return toast('That file isn’t a Recall backup'); }
  if (b?.app !== 'recall' || !b.db) return toast('That file isn’t a Recall backup');
  if (!await ask('Restore this backup?', 'Its cards are merged into this device: for each card, the most recently changed version is kept.', 'Restore')) return;
  for (const [id, r] of Object.entries(b.imgs || {})){ try { if (!await IDB.get('img', id)) await IDB.set('img', id, {blob:new Blob([b64d(r.b64)], {type:r.type}), type:r.type, up:false}); } catch {} }
  DB = mergeDB(DB, {...freshDB(), ...b.db}).db; rebuild(); await persistNow(); scheduleSync();
  toast('Backup restored'); go('home');
}
async function forceUpdate(){
  toast('Updating…', 10000);
  try {
    await persistNow();
    if (navigator.serviceWorker) for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
    if (window.caches) for (const k of await caches.keys()) await caches.delete(k);
  } catch {}
  location.replace(location.pathname + '?v=' + Date.now());   // data is kept: only the app files are refreshed
}

/* ---------- dialogs ---------- */
function ask(title, text, ok, danger, input){
  return new Promise(res => {
    const d = document.createElement('div'); d.className = 'modal';
    d.innerHTML = '<form class="mbox" role="dialog" aria-modal="true"><h2></h2><p></p>' + (input ? '<input type="password" autocomplete="current-password">' : '') + '<div class="mact"><button type="button" class="ghost" data-r="0">Cancel</button><button type="submit" class="' + (danger ? 'danger' : 'primary') + '" data-r="1"></button></div></form>';
    d.querySelector('h2').textContent = title; d.querySelector('p').textContent = text; d.querySelector('[data-r="1"]').textContent = ok;
    const inp = d.querySelector('input');
    const close = v => { d.remove(); document.removeEventListener('keydown', k); res(v); };
    const k = e => { if (e.key === 'Escape') close(false); };
    d.querySelector('form').addEventListener('submit', e => { e.preventDefault(); close(inp ? inp.value : true); });
    d.addEventListener('click', e => { if (e.target.closest('[data-r="0"]') || e.target === d) close(false); });
    document.addEventListener('keydown', k); document.body.append(d); (inp || d.querySelector('[data-r="1"]')).focus();
  });
}
async function askPass(){
  const p = await ask('Sync passphrase', 'Enter the passphrase you chose when you set up sync.', 'Unlock', false, true);
  if (!p) return false;
  sessionPass = p; saveSyncCfg(); setSync(); return true;
}

/* ---------- events ---------- */
const acts = {
  home: () => go('home'),
  study: b => startStudy([b.dataset.id]),
  studyAll: () => startStudy(sortedDecks().filter(d => !d.off).map(d => d.id)),
  studyDeck: () => startStudy([view.br.deck]),
  browse: b => { view.br = {deck:b.dataset.id, q:'', limit:100}; go('browse'); },
  browseAll: () => { view.br = view.br || {deck:'all', q:'', limit:100}; go('browse'); },
  add: () => openEditor(view.br?.deck !== 'all' ? view.br?.deck : null, null, {name:['browse','study','home'].includes(view.name) ? view.name : 'home'}),
  import: () => { view.imp = {}; go('import'); },
  export: () => { view.exp = {deck:view.br?.deck && view.br.deck !== 'all' ? view.br.deck : 'all', prog:true}; go('export'); },
  exportDeck: () => { view.exp = {deck:view.br.deck, prog:true}; go('export'); },
  stats: () => go('stats'),
  settings: () => go('settings'),
  show: (b, e) => { if (e?.target.closest('a')) return; view.study.shown = true; render(); },
  hide: (b, e) => {
    if (e && (e.target.closest('a') || (!getSelection().isCollapsed && b.contains(getSelection().anchorNode)))) return;   // following a link or selecting text
    view.study.shown = false; view.study.opts = null; render();
  },
  toggleDeck: b => {
    const d = decks.get(b.dataset.id); if (!d) return;
    saveDeck(d.id, {...d, off:!d.off}); render();
    app.querySelector('.deck[data-id="' + d.id + '"] .switch')?.focus({preventScroll:true});
  },
  rate: b => rate(+b.dataset.g),
  undo: () => undo(),
  editCur: () => { const c = view.study.cur; if (c) openEditor(c.deckId, c.id, {name:'study'}); },
  moreNew: () => { const key = dateKey(Date.now()); for (const id of view.study.ids){ const d = decks.get(id); if (!d) continue; const cur = d.extra?.day === key ? d.extra.n : 0; saveDeck(id, {...d, extra:{day:key, n:cur + 10}}); } view.study.cur = null; view.study.lastId = null; render(); },
  editCard: b => openEditor(b.dataset.deck, b.dataset.id, {name:'browse'}),
  more: () => { view.br.limit += 200; renderBrowseList(); },
  saveCard: () => saveEditor(false),
  saveAdd: () => saveEditor(true),
  cancelEdit: () => go(view.edit.ret.name),
  suspCard: () => { const e = view.edit; const c = getCard(e.deckId, e.id); if (!c) return; saveCard(e.deckId, {...c, susp:!c.susp}); toast(c.susp ? 'Unsuspended' : 'Suspended — it won’t be shown in study'); view.edit.draft = getDraft(); rEdit(); },
  resetCard: async () => { const e = view.edit; if (!await ask('Reset progress?', 'This card becomes new again and forgets its review history.', 'Reset')) return; const c = getCard(e.deckId, e.id); if (!c) return; saveCard(e.deckId, {id:c.id, front:c.front, back:c.back, tags:c.tags || [], state:0, created:c.created || Date.now(), ord:c.ord || Date.now(), reps:0, lapses:0, susp:!!c.susp}); toast('Progress reset'); view.edit.draft = getDraft(); rEdit(); },
  delCard: async () => { const e = view.edit; if (!await ask('Delete this card?', 'It will be removed from every synced device. This can’t be undone.', 'Delete card', true)) return; removeCard(e.deckId, e.id); if (view.study?.cur?.id === e.id) view.study.cur = null; toast('Card deleted'); go(e.ret.name); },
  saveDeck: () => { const d = decks.get(view.br.deck); if (!d) return; const name = $('#dkName').value.trim(); if (!name) return toast('Name can’t be empty'); const n = Math.max(0, Math.floor(+$('#dkNew').value || 0)); saveDeck(d.id, {...d, name, newPerDay:n}); toast('Deck saved'); rBrowse(); },
  delDeck: async () => {
    const d = decks.get(view.br.deck); if (!d) return; const n = cards.get(d.id)?.size || 0;
    if (!await ask('Delete “' + d.name + '”?', 'This deletes the deck and its ' + n + ' cards on every synced device. This can’t be undone. Export it first if you may want it back.', 'Delete deck', true)) return;
    deleteDeck(d.id); toast('Deck deleted'); view.br = {deck:'all', q:'', limit:100}; go('home');
  },
  parseCsv: () => { const t = $('#csvText').value; if (!t.trim()) return toast('Paste some rows or choose a file'); parseCsv(t, ''); },
  doImport: () => doImport(),
  resetImport: () => { view.imp = {}; rImport(); },
  dl: () => shareFile(fileName(view.exp.deck === 'all' ? 'flashcards' : decks.get(view.exp.deck)?.name || 'deck', 'csv'), '\ufeff' + buildCsv(), 'text/csv'),
  copyCsv: async () => { try { await navigator.clipboard.writeText(buildCsv()); toast('CSV copied — paste it into a file or spreadsheet'); } catch { toast('Copy was blocked by the browser'); } },
  saveSettings: () => {
    const n = {
      retention: clamp(+$('#stRet').value || 0.9, 0.7, 0.97), steps: parseSteps($('#stSteps').value), relearn: parseSteps($('#stRel').value),
      newPerDay: Math.max(0, Math.floor(+$('#stNew').value || 0)), maxRev: Math.max(0, Math.floor(+$('#stRev').value || 0)),
      rollover: clamp(Math.floor(+$('#stRoll').value || 0), 0, 23), maxIvl: Math.max(1, Math.floor(+$('#stMax').value || 36500)), fuzz: $('#stFuzz').checked
    };
    DB.settings = {...n, _u:Date.now()}; settings = {...DEFAULTS, ...n}; dirty();
    toast('Settings saved'); rSettings();
  },
  resetSettings: () => { settings = {...DEFAULTS}; rSettings(); toast('Defaults restored — press Save to keep them'); },
  syncNow: () => { if (!cloudConfigured()) return go('settings'); cloudSync(false).then(() => toast('Synced'), () => {}); },
  enterPass: async () => { if (await askPass()) cloudSync(false).catch(() => {}); rSettings(); },
  cloudOn: async () => {
    const repo = $('#cRepo').value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\/$/, ''), token = $('#cToken').value.trim(), pass = $('#cPass').value;
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return toast('Repo must look like username/flashcards-data', 4000);
    if (!token) return toast('Paste your GitHub token');
    if (pass.length < 8) return toast('Choose a passphrase of at least 8 characters, and write it down', 5000);
    Object.assign(SYNC, {repo, token, remember:$('#cRemember').checked, salt:null, at:null}); sessionPass = pass; saveSyncCfg();
    try { await cloudSync(false); toast('Sync is on'); }
    catch (e){ if (/Wrong passphrase|not found|rejected|access/.test(e.message)){ cloudDisconnect(); toast('Not connected: ' + e.message, 7000); } }
    rSettings();
  },
  cloudOff: async () => { if (!await ask('Disconnect this device?', 'Your cards stay on this device and in the synced file on GitHub. This device just stops syncing.', 'Disconnect')) return; cloudDisconnect(); rSettings(); },
  backup: () => exportBackup(),
  restore: () => $('#bkIn').click(),
  wipe: async () => {
    if (!await ask('Erase this device?', 'This deletes every deck, card and picture stored by Recall on this device and disconnects sync here. Your synced copy on GitHub is kept.', 'Erase everything', true)) return;
    cloudDisconnect(); DB = freshDB(); rebuild(); try { await IDB.clear('img'); } catch {} await persistNow(); toast('This device was erased'); go('home');
  },
  update: () => forceUpdate()
};
document.addEventListener('click', e => {
  const b = e.target.closest('[data-act]'); if (!b || b.disabled || !ready) return;
  acts[b.dataset.act]?.(b, e);
});
app.addEventListener('submit', e => {
  e.preventDefault();
  if (e.target.id === 'newDeck'){ const id = createDeck($('#newDeckName').value); if (id){ toast('Deck created'); render(); } }
});
app.addEventListener('mousedown', e => { if (e.target.closest('#tb')) e.preventDefault(); });
app.addEventListener('click', e => { const b = e.target.closest('#tb [data-cmd]'); if (b) runCmd(b.dataset.cmd); });
app.addEventListener('paste', e => {
  const ed = e.target.closest?.('.rte'); if (!ed) return;
  const files = [...(e.clipboardData?.files || [])];
  if (files.some(f => f.type.startsWith('image/'))){ e.preventDefault(); addImages(files); return; }
  const html = e.clipboardData?.getData('text/html');
  if (html){ e.preventDefault(); document.execCommand('insertHTML', false, clean(html.replace(/<!--[\s\S]*?-->/g, ''))); }
});
app.addEventListener('drop', e => { if (!e.target.closest?.('.rte')) return; const f = e.dataTransfer?.files; if (f?.length){ e.preventDefault(); addImages(f); } });
app.addEventListener('dragover', e => { if (e.target.closest?.('.rte')) e.preventDefault(); });
app.addEventListener('change', async e => {
  const t = e.target, im = view.imp;
  if (t.id === 'imgIn'){ await addImages(t.files); t.value = ''; return; }
  if (t.id === 'bkIn'){ const f = t.files[0]; t.value = ''; if (f) restoreBackup(f); return; }
  if (t.id === 'csvFile' && t.files[0]){ const f = t.files[0]; parseCsv(await f.text(), f.name); return; }
  if (t.id === 'brDeck'){ view.br = {deck:t.value, q:view.br.q, limit:100}; rBrowse(); return; }
  if (t.id === 'exDeck'){ view.exp.deck = t.value; rExport(); return; }
  if (t.id === 'exProg'){ view.exp.prog = t.checked; return; }
  if (im && t.id && t.id.startsWith('imp')){
    if ($('#impName')) im.newName = $('#impName').value;
    if (t.id === 'impHeader') im.header = t.checked;
    if (t.id === 'impF') im.f = +t.value; if (t.id === 'impB') im.b = +t.value;
    if (t.id === 'impT') im.t = +t.value; if (t.id === 'impD') im.d = +t.value;
    if (t.id === 'impTarget') im.target = t.value; if (t.id === 'impDup') im.dup = t.checked; if (t.id === 'impProg') im.prog = t.checked;
    if (t.id !== 'impName') rImport();
  }
});
app.addEventListener('input', e => {
  if (e.target.id === 'brQ'){ view.br.q = e.target.value; view.br.limit = 100; clearTimeout(browseT); browseT = setTimeout(renderBrowseList, 150); }
  if (e.target.id === 'stRet') $('#retV').textContent = Math.round(e.target.value * 100) + '%';
});
document.addEventListener('keydown', e => {
  const tag = e.target.tagName; const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable;
  if (view.name === 'edit' && (e.metaKey || e.ctrlKey) && e.key === 'Enter'){ e.preventDefault(); saveEditor(false); return; }
  if (view.name !== 'study' || typing || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('.modal')) return;
  const st = view.study; if (!st) return;
  if (e.key === ' ' || e.key === 'Enter'){ if (!st.cur || e.target.closest?.('button')) return;   // a focused button does its own thing
    e.preventDefault(); if (!st.shown){ st.shown = true; render(); } else rate(3); }
  else if (/^[1-4]$/.test(e.key) && st.shown) rate(+e.key);
  else if (e.key === 'h' && st.shown) acts.hide();
  else if (e.key === 'z' || e.key === 'u') undo();
  else if (e.key === 'e' && st.cur) acts.editCur();
  else if (e.key === 'Escape') go('home');
});

/* ---------- boot ---------- */
async function init(){
  try { const d = await IDB.get('kv', 'db'); if (d) DB = {...freshDB(), ...d}; }
  catch (e){ storeOk = false; toast('This browser blocked local storage, so changes won’t be kept on this device.', 7000); }
  rebuild(); ready = true; render(); setSync();
  try { navigator.storage?.persist?.(); } catch {}
  if ('serviceWorker' in navigator && location.protocol !== 'file:'){
    navigator.serviceWorker.register('sw.js', {updateViaCache:'none'}).then(reg => {
      reg.update().catch(() => {});
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
    }).catch(() => {});
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloaded && view.name !== 'edit' && view.name !== 'import'){ reloaded = true; persistNow().then(() => location.reload()); } });
  }
  if (cloudConfigured()) cloudSync(false).catch(() => {});
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible'){ if (cloudReady()) cloudSync(true).catch(() => {}); if (view.name === 'home' || view.name === 'study') onData(); }
    else { persistNow(); if (cloudReady() && syncT) cloudSync(true).catch(() => {}); }
  });
  window.addEventListener('pagehide', () => persistNow());
  // A desktop window that stays on screen never becomes "hidden", so also pull when it regains focus and every 2 minutes.
  let lastPull = Date.now();
  const pull = () => { if (cloudReady() && !SYNC.busy && Date.now() - lastPull > 15000){ lastPull = Date.now(); cloudSync(true).catch(() => {}); } };
  window.addEventListener('focus', pull);
  setInterval(() => { if (document.visibilityState === 'visible'){ lastPull = 0; pull(); } }, 120000);
}
document.addEventListener('DOMContentLoaded', init);
}
