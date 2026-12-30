import { readTicket } from './parse.js';

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, cls, ...kids) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  node.append(...kids);
  return node;
};
const icon = id => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.innerHTML = `<use href="#${id}"/>`;
  return svg;
};

/* — Tárolás: csak ezen a telefonon — */
// Minden művelet új kapcsolatot nyit: az iOS a háttérbe tett app régi kapcsolatát megszakíthatja.
const openDb = () => new Promise((ok, fail) => {
  const req = indexedDB.open('vonatjegy', 1);
  req.onupgradeneeded = () => req.result.createObjectStore('tickets', { keyPath: 'civ' });
  req.onsuccess = () => ok(req.result);
  req.onerror = () => fail(req.error);
});
const store = async (mode, run) => {
  const db = await openDb();
  const tx = db.transaction('tickets', mode);
  const req = run(tx.objectStore('tickets'));
  return new Promise((ok, fail) => {
    tx.oncomplete = () => ok(req?.result);
    tx.onerror = tx.onabort = () => fail(tx.error);
  }).finally(() => db.close());
};

/* — PDF — */
let pdfjs;
async function loadPdfjs() {
  if (!pdfjs) {
    pdfjs = await import('./vendor/pdf.min.js');
    pdfjs.GlobalWorkerOptions.workerSrc = new URL('vendor/pdf.worker.min.js', import.meta.url).href;
  }
  return pdfjs;
}

/* — Utazások — */
const tripKey = t => t.legs.map(l => `${l.date}${l.dep}${l.from}${l.to}`).join('|');

// Az utazás napja után (az érkezés napjának éjfélétől) a jegy az archívumba kerül.
function isPast(t) {
  const { date, dep, arr } = t.legs.at(-1);
  const [y, m, d] = date.split('.').map(Number);
  return new Date() >= new Date(y, m - 1, d + (arr < dep ? 2 : 1));
}

function groupTrips(tickets) {
  const trips = new Map();
  for (const t of tickets) {
    if (!trips.has(tripKey(t))) trips.set(tripKey(t), []);
    trips.get(tripKey(t)).push(t);
  }
  return [...trips.values()]
    .map(list => list.sort((a, b) => a.civ.localeCompare(b.civ)))
    .sort(([a], [b]) => isPast(a) - isPast(b) || a.departs.localeCompare(b.departs) * (isPast(a) ? -1 : 1));
}

const lower = s => s.toLocaleLowerCase('hu');
const title = s => lower(s).replace(/(^|[\s-])(\p{L})/gu, (_, gap, c) => gap + c.toLocaleUpperCase('hu'));
const holder = t => t.name ?? (/kutya/i.test(t.kind) ? 'Kutya' : t.kind);
const firstName = t => holder(t).split(' ').at(-1);
const longDate = t => new Date(t.departs).toLocaleDateString('hu', { month: 'long', day: 'numeric', weekday: 'long' });

// Átszállás nélkül minden hely ehhez a vonathoz tartozik, akkor is, ha a vonatszámot nem sikerült kiolvasni.
const seatsOn = (leg, tickets) => tickets.flatMap(t => t.seats
  .filter(s => t.legs.length === 1 || s.train?.split(' ').includes(leg.train))
  .flatMap(s => s.nums.map(num => ({ num: +num, pos: lower(s.pos), car: s.car, train: s.train, civ: t.civ }))))
  .sort((a, b) => a.num - b.num);

/* — Jegykártya — */
function legView(leg, ticket, tickets) {
  const seats = seatsOn(leg, tickets);
  const [cat, no, ...name] = (seats[0]?.train ?? leg.train).split(' ');
  const own = seats.some(s => s.civ === ticket.civ);
  const mine = car => seats.some(s => s.civ === ticket.civ && s.car === car);
  const cars = [...new Set(seats.map(s => s.car))].sort((a, b) => mine(b) - mine(a));
  const places = cars.map(car => {
    const here = seats.filter(s => s.car === car);
    const row = el('div', 'row', ...here.map(s =>
      el('div', `seat${s.civ === ticket.civ ? ' me' : ''}`, el('b', '', `${s.num}`), el('small', '', s.pos))));
    // A sor szélessége betűméretben mérve: ebből tudja a CSS, mekkora szám fér ki.
    row.style.setProperty('--w', here.reduce((w, s) => w + `${s.num}`.length * .64 + .38, -.38));
    return el('div', 'place',
      el('div', 'car', el('span', 'label', icon('i-car'), 'Kocsi'), el('b', '', car)),
      el('div', `seats${own ? ' own' : ''}`, el('span', 'label', icon('i-seat'), here.length > 1 ? 'Helyek' : 'Hely'), row));
  });
  const stop = (time, station) => {
    const node = el('time', '', time);
    node.dateTime = time;
    return el('div', 'stop', node, el('span', '', station));
  };
  return [...places, el('div', 'ride',
    stop(leg.dep, leg.from), stop(leg.arr, leg.to),
    el('span', 'label', icon('i-rail'), name.length ? `${cat} ${no} ${title(name.join(' '))}` : `${leg.train}. sz. vonat`))];
}

function passView(ticket, tickets) {
  const canvas = el('canvas');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', `${holder(ticket)} vonalkódja`);
  const legs = ticket.legs.flatMap(leg => legView(leg, ticket, tickets));
  const places = legs.filter(n => n.className === 'place');
  const dense = ticket.legs.length > 1 || places.length > 1 || places[0]?.querySelectorAll('.seat').length > 4;
  const pass = el('article', 'pass',
    el('div', 'stub', el('div', 'code', canvas), el('span', '', ticket.civ)),
    el('div', `face${dense ? ' multi' : places.length ? '' : ' free'}`,
      ...legs,
      el('div', 'who', icon(/kutya/i.test(ticket.kind) ? 'i-paw' : 'i-user'), el('span', '', holder(ticket)))));
  pass.setAttribute('aria-label', holder(ticket));
  return pass;
}

// Minden kódmodul egész számú képpont, hogy a leolvasó éles éleket lásson.
// A sorok 1,5× magasabbak a MÁV-énál: a PDF417 ajánlása legalább 3 modul.
function drawBarcode(canvas, { w, h, px }, avail) {
  const src = document.createElement('canvas');
  [src.width, src.height] = [w, h];
  const img = new ImageData(w, h);
  px.forEach((dark, i) => img.data.set(dark ? [0, 0, 0, 255] : [255, 255, 255, 255], i * 4));
  src.getContext('2d').putImageData(img, 0, 0);

  const dpr = window.devicePixelRatio;
  const modules = w / 2;
  let scale = Math.floor((avail * dpr) / modules);
  if (scale * modules < avail * dpr * .88) scale = (avail * dpr) / modules;
  const stretch = window.innerHeight < 740 ? 1.2 : 1.5;
  canvas.width = Math.round(modules * scale);
  canvas.height = Math.round((h / 2) * scale * stretch);
  canvas.style.width = `${canvas.width / dpr}px`;
  canvas.style.height = `${canvas.height / dpr}px`;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
}

/* — Képernyő — */
const deck = $('#deck');
const nav = $('nav');
let trips = [], current = 0;

const page = () => Math.round(deck.scrollLeft / (deck.firstChild.offsetWidth + 10));

function moveThumb() {
  const thumb = $('i', nav);
  if (!thumb) return;
  const tabs = [...nav.querySelectorAll('button')];
  const at = Math.min(Math.max(deck.scrollLeft / (deck.firstChild.offsetWidth + 10), 0), tabs.length - 1);
  const [a, b] = [tabs[Math.floor(at)], tabs[Math.ceil(at)]];
  const mix = at % 1;
  thumb.style.width = `${a.offsetWidth + (b.offsetWidth - a.offsetWidth) * mix}px`;
  thumb.style.transform = `translateX(${a.offsetLeft + (b.offsetLeft - a.offsetLeft) * mix}px)`;
  tabs.forEach((tab, i) => tab.toggleAttribute('aria-current', i === Math.round(at)));
  nav.scrollLeft = a.offsetLeft - (nav.clientWidth - a.offsetWidth) / 2;
}

function layout() {
  const trip = trips[current];
  if (!trip) return;
  const canvases = [...deck.querySelectorAll('canvas')];
  canvases.forEach((c, i) => drawBarcode(c, trip[i].barcode, deck.firstChild.offsetWidth - 12));
  // Utasonként más a kód magassága. A legmagasabbhoz igazítunk, hogy lapozáskor semmi ne ugorjon.
  const tallest = Math.max(...canvases.map(c => parseFloat(c.style.height)));
  canvases.forEach(c => { c.parentNode.style.height = `${tallest}px`; });
  moveThumb();
}

function render() {
  const trip = trips[current];
  $('#show-archive').hidden = !trips.length;
  $('#trip').hidden = !trip;
  $('#empty').hidden = !!trip;
  if (!trip) return;

  const dest = t => t[0].legs.at(-1).to;
  $('.title h1').replaceChildren(dest(trip), ...(trips.length > 1 ? [icon('i-down')] : []));
  $('#trip').classList.toggle('past', isPast(trip[0]));
  $('.title p').textContent = longDate(trip[0]) + (isPast(trip[0]) ? ', archív' : '');
  const select = $('.title select');
  select.hidden = trips.length < 2;
  const options = trips.map((t, i) => new Option(`${dest(t)}, ${longDate(t[0])} ${t[0].legs[0].dep}`, i, false, i === current));
  const archive = el('optgroup', '', ...options.filter((_, i) => isPast(trips[i][0])));
  archive.label = 'Archívum';
  select.replaceChildren(...options.filter((_, i) => !isPast(trips[i][0])), ...(archive.children.length ? [archive] : []));

  deck.replaceChildren(...trip.map(t => passView(t, trip)));
  nav.hidden = trip.length < 2;
  nav.replaceChildren(el('i'), ...trip.map((t, i) => {
    const tab = el('button', '', firstName(t));
    tab.onclick = () => deck.scrollTo({
      left: i * (deck.firstChild.offsetWidth + 10),
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    });
    return tab;
  }));
  deck.scrollLeft = 0;
  layout();
  stayAwake();
}

// Az iOS indításkor néha nem adja oda elsőre a tárolót. Ilyenkor újrapróbáljuk, hogy ne maradjon üres a képernyő.
const readAll = (tries = 5) => store('readonly', s => s.getAll()).catch(async e => {
  if (!tries) throw e;
  await new Promise(r => setTimeout(r, 300));
  return readAll(tries - 1);
});

async function refresh(showKey) {
  trips = groupTrips(await readAll());
  if (trips.length) navigator.storage?.persist?.(); // kérjük az iOS-t, hogy helyhiánynál se törölje a jegyeket
  // Magától csak a még hátralévő utazás nyílik meg, az archívumot te választod ki.
  current = showKey ? trips.findIndex(t => tripKey(t[0]) === showKey) : trips.findIndex(t => !isPast(t[0]));
  render();
}

let toastTimer;
function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 5000);
}

const fromBase64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

/* — Betű: a Söhne nem tehető ki a nyilvános oldalra. Saját fájlból töltöd be, és csak a telefonon marad. — */
async function loadFonts(fonts) {
  const faces = Object.entries(fonts).map(([weight, data]) => new FontFace('Sohne', fromBase64(data), { weight }));
  await Promise.all(faces.map(f => f.load()));
  faces.forEach(f => document.fonts.add(f));
  moveThumb();
}
async function addFonts(file) {
  const text = await file.text();
  await loadFonts(JSON.parse(text));
  localStorage.fonts = text;
  toast('A Söhne betű bekerült az appba.');
}

async function savePdf(pdf) {
  const ticket = await readTicket(await loadPdfjs(), pdf).catch(() => null);
  if (ticket) await store('readwrite', s => s.put({ ...ticket, pdf }));
  return ticket;
}

async function addFiles(files) {
  const failed = [];
  let added;
  for (const file of files) {
    if (file.name.endsWith('.json')) { await addFonts(file).catch(() => failed.push(file.name)); continue; }
    const ticket = await savePdf(new Uint8Array(await file.arrayBuffer()));
    if (ticket) added = ticket;
    else failed.push(file.name);
  }
  if (added) {
    await refresh(tripKey(added));
    if (isPast(added)) toast('Ez az utazás már elmúlt, az archívumba került.');
  }
  if (failed.length) toast(`Nem sikerült beolvasni: ${failed.join(', ')}`);
}

/* — Gmail: a saját Google-szkripted adja át az új jegyleveleket — */
const PAIR = /^(https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec)#(\w{32,})$/;
const ask = async (pair, id) => {
  const [, url, key] = pair.match(PAIR);
  const res = await fetch(url, { method: 'POST', body: JSON.stringify({ key, id }) });
  return res.json();
};
const markPaired = () => document.documentElement.classList.toggle('paired', !!localStorage.pair);

let syncing = false, lastSync = 0;
async function syncGmail(manual) {
  if (!localStorage.pair || syncing || (!manual && Date.now() - lastSync < 60000)) return;
  syncing = true;
  lastSync = Date.now();
  if (manual) toast('Keresem az új jegyeket…');
  const seen = new Set(JSON.parse(localStorage.seenMails ?? '[]'));
  const added = [];
  let ok = true;
  try {
    const { ids, error } = await ask(localStorage.pair);
    if (error) throw new Error(error);
    for (const id of ids.filter(i => !seen.has(i))) {
      const { pdfs } = await ask(localStorage.pair, id);
      for (const pdf of pdfs) added.push(await savePdf(fromBase64(pdf)));
      seen.add(id);
      localStorage.seenMails = JSON.stringify([...seen]);
    }
  } catch {
    ok = false;
  }
  syncing = false;
  const tickets = added.filter(Boolean);
  if (tickets.length) {
    // Ha épp egy jegyet mutatsz, a kártya a helyén marad, az új utazás a menübe kerül.
    const open = trips[current], at = open && page();
    await refresh(open && tripKey(open[0]));
    if (open) deck.scrollLeft = at * (deck.firstChild.offsetWidth + 10);
    toast(`${tickets.length} jegy érkezett a Gmailből.`);
  } else if (manual) {
    toast(ok ? 'Nincs új jegy.' : 'A Gmailt most nem érem el. Próbáld újra később.');
  }
  if (tickets.length < added.length) toast(`${added.length - tickets.length} jegyet nem sikerült beolvasni, nézd meg a levélben.`);
}

/* — Események — */
const input = $('#files');
document.querySelectorAll('[data-add]').forEach(b => { b.onclick = () => { $('#add').close(); input.click(); }; });
document.querySelectorAll('[data-close]').forEach(b => { b.onclick = () => b.closest('dialog').close(); });
document.querySelectorAll('.sheet').forEach(d => { d.addEventListener('click', e => { if (e.target === d) d.close(); }); });
$('#show-add').onclick = () => $('#add').showModal();
$('.sync').onclick = () => { $('#add').close(); syncGmail(true); };
document.querySelectorAll('.connect').forEach(b => { b.onclick = () => { $('#add').close(); $('#pair').showModal(); }; });
$('#save-pair').onclick = async () => {
  const code = $('#pair input').value.trim();
  const check = PAIR.test(code) && await ask(code).catch(() => null);
  if (!check?.ids) {
    $('#pair p').textContent = 'Ez a kód nem jó, vagy nincs internet. Másold be újra az egészet.';
    return;
  }
  localStorage.pair = code;
  markPaired();
  $('#pair').close();
  syncGmail(true);
};
input.onchange = async () => { await addFiles([...input.files]); input.value = ''; };
$('#show-archive').onclick = () => { current = 0; render(); };
$('.title select').onchange = e => { current = +e.target.value; render(); };
deck.addEventListener('scroll', moveThumb, { passive: true });
addEventListener('resize', layout);

const original = $('#original');
$('#show-original').onclick = async () => {
  const canvas = el('canvas');
  $('.paper').replaceChildren(canvas);
  original.showModal();
  const lib = await loadPdfjs();
  const task = lib.getDocument({ data: trips[current][page()].pdf.slice(), verbosity: 0 });
  const sheet = await (await task.promise).getPage(1);
  const viewport = sheet.getViewport({ scale: 3 });
  [canvas.width, canvas.height] = [viewport.width, viewport.height];
  await sheet.render({ canvas, viewport }).promise;
  await task.destroy();
};
$('#close').onclick = () => original.close();
$('#remove').onclick = async () => {
  if (!confirm('Törlöd az utazás összes jegyét erről a telefonról?')) return;
  for (const t of trips[current]) await store('readwrite', s => s.delete(t.civ));
  original.close();
  await refresh();
};

let lock;
async function stayAwake() {
  if (document.visibilityState !== 'visible' || !trips.length || (lock && !lock.released)) return;
  lock = await navigator.wakeLock?.request('screen').catch(() => null);
}
let shownOn = new Date().toDateString();
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && shownOn !== new Date().toDateString()) {
    shownOn = new Date().toDateString();
    refresh();
  }
  if (document.visibilityState === 'visible') syncGmail();
  stayAwake();
});

// iPhone-on a böngészőfül és a főképernyős app külön tárol, ezért a fülben a telepítést kérjük.
document.documentElement.classList.toggle('in-tab', navigator.standalone === false);

navigator.serviceWorker?.register('sw.js').then(reg => reg.update()).catch(() => {}); // offline nincs mit frissíteni
markPaired();
if (localStorage.fonts) loadFonts(JSON.parse(localStorage.fonts)).catch(() => {});
refresh().then(() => syncGmail());
