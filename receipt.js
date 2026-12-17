/* Double D Grocery — receipt reading that runs on the phone.
   The photo goes to n8n (more accurate) when an n8n address is set; otherwise it's read here with Tesseract. */
(function (g) {
  const norm = s => String(s || '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const r2 = n => Math.round(n * 100) / 100;
  const num = s => parseFloat(String(s).replace(/\s/g, '').replace(',', '.'));
  const PRICE = '-?\\$?\\s?\\d{1,4}[.,]\\s?\\d{2}-?';

  const gap = r => Math.abs(r2(r.items.reduce((s, i) => s + i.total, 0)) - r.total);

  /* ---- text of a receipt -> { store, date, total, items[] } ---- */
  const STORES = [[/coles/i, 'Coles in-store'], [/woolworths|woolies/i, 'Woolworths'], [/\baldi\b/i, 'Aldi'], [/\biga\b/i, 'IGA'], [/cabbage\s*patch/i, 'Cabbage Patch (Deagon)'], [/butcher|meats?\b/i, 'Butcher']];
  g.storeName = t => (STORES.find(x => x[0].test(String(t || ''))) || [])[1] || '';
  const SKIP = /^\W*(?:\d+\s+)?(number of items|no\.? of items|items?\s*:|pos\s?\d|sub\s*-?\s*total|total|eft|eftpos|visa|master\s*card|amex|debit|credit|change|gst|tax|rounding|fly\s*buys|everyday rewards|card|cash|balance|you saved|saving|amount|purchase|abn|ph\b|phone|receipt|invoice|store|served|serve|register|reg\b|date|time|aud|approved|auth|ref\b|description|thank)/i;

  g.parseReceiptText = function (text, today) {
    const lines = String(text || '').split(/\r?\n/).map(l => l.replace(/[|_~]+/g, ' ').replace(/(\d)[°'’:·](\d{2})(?=\s*[A-Z*#%]?$)/, '$1.$2').replace(/\s+/g, ' ').trim()).filter(Boolean);
    const out = { store: '', date: '', total: 0, items: [] };
    for (const l of lines.slice(0, 12)) { const s = STORES.find(x => x[0].test(l)); if (s) { out.store = s[1]; break; } }

    const now = today || new Date();
    for (const m of String(text || '').matchAll(/\b(\d{1,2})[\/.\-](\d{1,2})[\/.\-](20\d{2}|\d{2})\b/g)) {
      const d = new Date(+m[3] < 100 ? 2000 + +m[3] : +m[3], m[2] - 1, +m[1], 12);
      const age = (now - d) / 86400000;
      if (d.getMonth() === m[2] - 1 && age > -1 && age < 730) { out.date = g.localISO(d); break; }
    }

    let pending = '', last = null, done = false;
    const endPrice = new RegExp('^(.*?)\\s+(' + PRICE + ')\\s*[A-Z*#%]?$');
    for (const l of lines) {
      const tot = l.match(/^\W*(?:total|amount due|balance due|total for \d+ items?)\b(?!\s*(?:sav|gst|discount)).*?(\d{1,4}[.,]\s?\d{2})\b/i);
      if (tot && !/sub\s*-?\s*total/i.test(l)) { if (!out.total) out.total = num(tot[1]); done = true; continue; }
      const paid = l.match(/^\W*(?:paid\b|eft|eftpos|visa|master\s*card|card)\b.*?(\d{1,4}[.,]\d{2})\b/i);
      if (paid) { if (!out.total) out.total = num(paid[1]); done = true; continue; }
      if (/^\W*total\b/i.test(l)) done = true;       // a total it can't read: use the card payment line instead
      if (done) continue;

      // "2 @ $3.10 EACH  6.20", "0.845 kg NET @ $2.90/kg  2.45", "1 pcs x $3.99 ea  $3.99", "0.497kg N @ $1.99/kg  $0.99"
      // @ is often misread as 0 or a circled letter, and specks can appear before the number.
      const q = l.match(/^(?:\W*(?:qty|[a-z]{1,2})?\W+)?(\d+(?:[.,]\d{1,3})?)\s*(kg|p[a-z]{1,2}s?\b)?\s*(?:n(?:et)?\b\s*)?(?:@|x|at|[0o©®¢]\s)\s*\$?\s?(\d{1,4}[.,]\d{2})\s*(?:\/?\s*(?:each|ea|k+g)\b)?\.?\s*(?:\$?\s?(\d{1,4}[.,]\d{2}))?\s*[A-Z*#%]?$/i);
      // Same kind of line, smudged: still has "$x /kg" or "$x ea" followed by the price
      const fuzzy = !q && l.match(/^(.*?\d.*?)\$?\s?(\d{1,4}[.,]\d{2})\s*(\/\s*[k1l]\S{0,2}|ea(?:ch)?\b)\W*\$?\s?(\d{1,4}[.,]\d{2})\W*$/i);
      if (fuzzy && !/[a-z]{5}/i.test(fuzzy[1])) {
        const each = num(fuzzy[2]), total = num(fuzzy[4]), kg = fuzzy[3][0] === '/', seen = (fuzzy[1].match(/\d+[.,]\d{3}/) || [])[0];
        const qty = kg ? (seen && Math.abs(num(seen) * each - total) < .02 ? num(seen) : Math.round(total / each * 1000) / 1000) : Math.max(1, Math.round(total / each));
        last = { raw: pending, name: pending || 'Unreadable item', qty, unit: kg ? 'kg' : 'ea', total }; out.items.push(last); pending = '';
        continue;
      }
      if (q) {
        const each = num(q[3]), kg = /kg/i.test(q[2] || ''); let qty = num(q[1]);
        const right = q[4] && each ? num(q[4]) / each : 0;   // what the quantity must be if both prices are right
        if (right && (kg ? right / qty > 2 || right / qty < .5 : Math.abs(right - qty) > .01 && Math.abs(right - Math.round(right)) < .01)) qty = kg ? Math.round(right * 1000) / 1000 : Math.round(right);
        const sum = r2(qty * each), total = q[4] ? num(q[4]) : sum;
        const it = { qty, unit: kg ? 'kg' : 'ea' };
        if (Math.abs(total - sum) > .011) it.alt = sum;      // the printed numbers disagree, so one was misread
        if (pending) { last = { raw: pending, name: pending, ...it, total }; out.items.push(last); pending = ''; }
        else if (last && !q[4]) Object.assign(last, { qty, unit: it.unit });
        else if (q[4]) { last = { raw: '', name: 'Unreadable item', ...it, total }; out.items.push(last); }
        continue;
      }
      if (SKIP.test(l)) { pending = ''; continue; }
      const m = l.match(endPrice);
      if (m && /[a-z]{2}/i.test(m[1])) {
        const neg = /-/.test(m[2]), v = num(m[2].replace(/[-$]/g, ''));
        if (neg || /\b(discount|promo|multi\s*save|price reduced)\b/i.test(m[1])) { if (last) last.total = Math.max(0, r2(last.total - v)); pending = ''; continue; }
        const raw = m[1].replace(/^[^a-z0-9]+/i, '').trim();
        last = { raw, name: raw, qty: 1, unit: 'ea', total: v }; out.items.push(last); pending = '';
      } else pending = /[a-z]{3}/i.test(l) && l.length < 60 ? l.replace(/^(?:[^a-z0-9]+|[a-z0-9]\s+)+/i, '') : '';
    }

    // Where a line's numbers disagree, use quantity x price if that makes the receipt add up.
    const odd = out.items.filter(i => i.alt != null).slice(0, 8);
    for (let n = 1; out.total && odd.length && gap(out) > .011 && n < 2 ** odd.length; n++) {
      const was = odd.map(i => i.total);
      odd.forEach((i, k) => { if (n >> k & 1) i.total = i.alt; });
      if (gap(out) > .011) odd.forEach((i, k) => { i.total = was[k]; });
    }
    out.items.forEach(i => { delete i.alt; if (i.name === i.name.toUpperCase()) i.name = i.name.toLowerCase().replace(/(^|[\s(\/-])([a-z])/g, (m, a, b) => a + b.toUpperCase()).replace(/(\d)(kg|g|ml|l)\b/gi, (m, a, b) => a + b.toLowerCase()); });
    return out;
  };

  /* ---- shortened receipt name -> a product you already buy, or null when unsure ---- */
  const SIZE = /^\d+(?:g|kg|mg|ml|l|pk|pack|ea|m)?$/;
  const FILLER = new Set(['approved', 'pack', 'multipack', 'per', 'the', 'and', 'with', 'loose', 'bucket', 'bag', 'prepack']);
  const words = s => norm(s).replace(/(\d)\s+(g|kg|ml|l|pk|pack)\b/g, '$1$2').split(' ').filter(w => w && !SIZE.test(w) && !FILLER.has(w));
  const bones = w => w[0] + w.slice(1).replace(/[aeiou]/g, '');
  // One wrong, missing or extra letter in a longer word (a thumb over the edge, a smudge)
  const slip = (a, b) => {
    if (Math.max(a.length, b.length) < 5 || Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1) return false;
    let i = 0, j = 0, e = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) { i++; j++; continue; }
      if (++e > 1) return false;
      if (a.length > b.length) i++; else if (a.length < b.length) j++; else { i++; j++; }
    }
    return e + (a.length - i) + (b.length - j) < 2;
  };
  const same = (a, b) => a === b || slip(a, b) || (a.length > 2 && b.startsWith(a)) || (b.length > 2 && a.startsWith(b) && a.length - b.length < 3) ||
    (a.length > 2 && a[0] === b[0] && (bones(a) === bones(b) || (a.length > 3 && bones(b).startsWith(bones(a)))));
  g.matchProduct = function (name, known) {
    const a = words(name); if (!a.length) return null;
    const scored = [];
    for (const k of known) {
      k.w = k.w || words(k.label); if (!k.w.length) continue;
      const left = k.w.slice(); let hit = 0;
      for (const w of a) { const i = left.findIndex(x => same(w, x)); if (i >= 0) { hit++; left.splice(i, 1); } }
      const cover = hit / a.length, back = hit / k.w.length;
      if (cover >= .75 && back >= .5 && (hit > 1 || (a.length === 1 && k.w.length === 1))) scored.push({ k, hit, s: cover + back });
    }
    scored.sort((x, y) => y.s - x.s || (y.k.times || 0) - (x.k.times || 0));
    if (!scored.length) return null;
    // Another product matches just as many words ("chips" in two flavours): leave it to you.
    const best = scored[0], id = k => k.w.slice().sort().join(' '),
      size = k => norm(k.label).split(' ').filter(w => /^\d+(g|kg|ml|l)$/.test(w)),
      other = k => id(k) !== id(best.k) || (size(k).length && size(best.k).length && !size(k).some(z => size(best.k).includes(z)));
    if (scored.some(x => x !== best && x.hit >= best.hit && other(x.k) && (best.hit < best.k.w.length || x.s === best.s))) return null;
    return scored[0].k;
  };

  g.localISO = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');

  /* ---- shrink the photo before sending (also strips location data) ---- */
  g.shrinkPhoto = async function (file) {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const k = Math.min(1, 2400 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); bmp.close();
    return c;
  };

  let tess;
  const loadTesseract = () => tess = tess || new Promise((ok, no) => {
    const s = document.createElement('script'); s.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/tesseract.min.js';
    s.onload = () => ok(window.Tesseract); s.onerror = () => { tess = null; no(new Error('couldn\'t load the reader — check your connection')); };
    document.head.appendChild(s);
  });
  const unsure = i => !i.raw || /[$@"{}=]|\d[.,]\d{2}/.test(i.raw) || !/[a-z]{3}/i.test(i.raw);
  // Straight-on grey copy with shadows evened out, for a second try
  const evenOut = src => {
    const w = src.width, h = src.height, c = document.createElement('canvas'); c.width = w; c.height = h;
    const x = c.getContext('2d', { willReadFrequently: true }), s = document.createElement('canvas');
    s.width = Math.max(1, Math.round(w / 40)); s.height = Math.max(1, Math.round(h / 40));
    s.getContext('2d').drawImage(src, 0, 0, s.width, s.height);
    x.imageSmoothingQuality = 'high'; x.drawImage(s, 0, 0, w, h); const bg = x.getImageData(0, 0, w, h).data;
    x.drawImage(src, 0, 0); const im = x.getImageData(0, 0, w, h), p = im.data;
    for (let i = 0; i < p.length; i += 4) {
      const g = (p[i] * 3 + p[i + 1] * 6 + p[i + 2]) / 10, b = (bg[i] * 3 + bg[i + 1] * 6 + bg[i + 2]) / 10;
      p[i] = p[i + 1] = p[i + 2] = Math.max(0, Math.min(255, (g / Math.max(b, 30) - .45) * 420));
    }
    x.putImageData(im, 0, 0); return c;
  };
  /* Reads the photo up to three ways and stops as soon as the items add up to the receipt total. */
  g.readOnDevice = async function (canvases, onProgress) {
    const T = await loadTesseract();
    let pass = 0;
    const w = await T.createWorker('eng', 1, { logger: m => m.status === 'recognizing text' && onProgress && onProgress(m.progress, pass) });
    try {
      let best = null; const seen = {};
      for (const [mode, prep] of [['4', c => c], ['4', evenOut], ['6', c => c]]) {
        pass++;
        await w.setParameters({ tessedit_pageseg_mode: mode });
        let text = ''; for (const c of canvases) text += (await w.recognize(prep(c), { rotateAuto: pass === 2 })).data.text + '\n';
        const r = g.parseReceiptText(text);
        for (const k of ['store', 'date', 'total']) r[k] = seen[k] = seen[k] || r[k];
        r.score = (r.total && r.items.length && gap(r) <= .05 ? 1000 : 0) + r.items.filter(i => !unsure(i)).length * 2 + (r.total ? 3 : 0) + (r.date ? 2 : 0) + (r.store ? 1 : 0);
        if (!best || r.score > best.score) best = r;
        if (best.score >= 1000 && !best.items.some(unsure)) break;
      }
      return { ...best, ...seen };
    } finally { await w.terminate(); }
  };
})(typeof window !== 'undefined' ? window : globalThis);
