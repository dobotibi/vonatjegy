// MÁV-jegy PDF → jegyadatok. A telefonon fut, semmit nem küld sehova.
const PAGE_H = 842;
const FOOTER_Y = 60;
const DOB = /^\d{4}\.\d{2}\.\d{2}\.$/;

const iso = (d, t) => `${d.replace(/\.$/, '').replaceAll('.', '-')}T${t}`;
const join = items => items.sort((a, b) => a.x - b.x).map(i => i.s).join(' ').replace(/\s+/g, ' ').trim();

function toLines(items) {
  const rows = [];
  for (const i of [...items].sort((a, b) => b.y - a.y)) {
    const row = rows.at(-1);
    if (row && row.y - i.y < 2.5) row.items.push(i);
    else rows.push({ y: i.y, items: [i] });
  }
  return rows.map(r => ({ y: r.y, text: join(r.items) }));
}

function parseHolder(items, topY) {
  const dob = items.find(i => i.y > topY && i.x < 200 && DOB.test(i.s));
  if (!dob) return null;
  return join(items.filter(i => i.x < 280 && i.y > dob.y + 6 && i.y < dob.y + 20)) || null;
}

function parseTimetable(items, headY) {
  const rows = items.filter(i => i.y < headY - 5);
  const cell = (y, from, to) => join(rows.filter(i => Math.abs(i.y - y) < 3 && i.x >= from && i.x < to));
  const times = rows.filter(i => i.x > 400 && i.x < 460 && /^\d\d:\d\d$/.test(i.s)).sort((a, b) => b.y - a.y);
  const dates = rows.filter(i => i.x < 110 && DOB.test(i.s));
  const legs = [];
  for (let k = 0; k + 1 < times.length; k += 2) {
    const [a, b] = [times[k], times[k + 1]];
    const date = dates.find(d => d.y <= a.y + 3 && d.y >= b.y - 3) ?? dates[0];
    legs.push({
      date: date.s, from: cell(a.y, 110, 400), dep: a.s,
      to: cell(b.y, 110, 400), arr: b.s,
      train: cell(a.y, 460, 520), cls: rows.find(i => i.x > 520 && i.y <= a.y + 3 && i.y >= b.y - 3)?.s ?? '',
    });
  }
  return legs;
}

export function parseItems(items) {
  const lines = toLines(items);
  const civ = lines.map(l => l.text.match(/^CIV (\S+)/)?.[1]).find(Boolean);
  const heads = lines.filter(l => /\*\d+ db$/.test(l.text));
  if (!civ || !heads.length) return null;

  const endY = lines.find(l => l.text.startsWith('Ára összesen'))?.y ?? 0;
  const seats = [];
  let kind = null, fare = null, validTo = null;
  heads.forEach((h, n) => {
    const name = h.text.replace(/\s*\*\d+ db$/, '');
    const body = lines.filter(l => l.y < h.y && l.y > (heads[n + 1]?.y ?? endY)).map(l => l.text);
    if (name === 'Helyjegy') {
      const train = body.findIndex(t => /\) -> .+\)$/.test(t)) + 1;
      const seat = body.map(t => t.match(/^Hely: ([\d, ]+?)\s*(\D*)$/)).find(Boolean);
      seats.push({
        train: body[train],
        car: body.map(t => t.match(/^Kocsi: (\S+)/)?.[1]).find(Boolean),
        nums: seat ? seat[1].split(/[,\s]+/).filter(Boolean) : [],
        pos: seat?.[2].trim() ?? '',
      });
    } else {
      kind ??= name;
      fare ??= body[1];
      const v = body.map(t => t.match(/^Érvényes: .+ - (\d{4}\.\d{2}\.\d{2}\.) (\d\d:\d\d)$/)).find(Boolean);
      if (v) validTo = iso(v[1], v[2]);
    }
  });

  const timetable = lines.find(l => l.text === '-> HOVÁ');
  const legs = timetable ? parseTimetable(items, timetable.y) : [];
  if (!legs.length) return null;
  const last = legs.at(-1);
  return {
    civ, legs, seats, kind: kind ?? 'Helyjegy', fare: fare ?? 'Helyjegy',
    name: parseHolder(items, heads[0].y),
    departs: iso(legs[0].date, legs[0].dep),
    validTo: validTo ?? iso(last.date, '23:59'),
  };
}

// A PDF egyetlen 1 bites képe a vonalkód. Az eredeti képpontokat vesszük át, nem kódoljuk újra.
function trimBarcode({ width, height, data }) {
  const stride = (width + 7) >> 3;
  const dark = (x, y) => !(data[y * stride + (x >> 3)] & (0x80 >> (x & 7)));
  let [l, t, r, b] = [width, height, -1, -1];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (dark(x, y)) {
    l = Math.min(l, x); r = Math.max(r, x); t = Math.min(t, y); b = Math.max(b, y);
  }
  const w = r - l + 1, h = b - t + 1;
  const px = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px[y * w + x] = dark(l + x, t + y) ? 1 : 0;
  return { w, h, px };
}

export async function readTicket(pdfjs, bytes) {
  const task = pdfjs.getDocument({ data: bytes.slice(), isOffscreenCanvasSupported: false, verbosity: 0 });
  const doc = await task.promise;
  const items = [];
  let barcode = null;
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    for (const i of (await page.getTextContent()).items) {
      const y = i.transform[5];
      if (i.str.trim() && y > FOOTER_Y) items.push({ s: i.str.trim(), x: i.transform[4], y: y - (n - 1) * PAGE_H });
    }
    const ops = await page.getOperatorList();
    for (let k = 0; k < ops.fnArray.length && !barcode; k++) {
      if (ops.fnArray[k] !== pdfjs.OPS.paintImageXObject) continue;
      const id = ops.argsArray[k][0];
      const img = await new Promise(done => (id.startsWith('g_') ? page.commonObjs : page.objs).get(id, done));
      if (img?.kind === pdfjs.ImageKind.GRAYSCALE_1BPP) barcode = trimBarcode(img);
    }
  }
  await task.destroy();
  const ticket = parseItems(items);
  return ticket && barcode ? { ...ticket, barcode } : null;
}
