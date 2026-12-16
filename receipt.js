/* Double D Grocery — receipt reading that runs on the phone.
   The photo goes to n8n (more accurate) when an n8n address is set; otherwise it's read here with Tesseract. */
(function (g) {
  const norm = s => String(s || '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const r2 = n => Math.round(n * 100) / 100;
  const num = s => parseFloat(String(s).replace(/\s/g, '').replace(',', '.'));
  const PRICE = '-?\\$?\\s?\\d{1,4}[.,]\\s?\\d{2}-?';

  /* ---- text of a receipt -> { store, date, total, items[] } ---- */
  const STORES = [[/coles/i, 'Coles in-store'], [/woolworths|woolies/i, 'Woolworths'], [/\baldi\b/i, 'Aldi'], [/\biga\b/i, 'IGA'], [/cabbage\s*patch/i, 'Cabbage Patch (Deagon)'], [/butcher|meats?\b/i, 'Butcher']];
  const SKIP = /^\W*(?:\d+\s+)?(sub\s*-?\s*total|total|eft|eftpos|visa|master\s*card|amex|debit|credit|change|gst|tax|rounding|fly\s*buys|everyday rewards|card|cash|balance|you saved|saving|amount|purchase|abn|ph\b|phone|receipt|invoice|store|served|serve|register|reg\b|date|time|aud|approved|auth|ref\b|description|thank)/i;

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
      const paid = l.match(/^(?:eft|eftpos|visa|master\s*card|card)\b.*?(\d{1,4}[.,]\d{2})\b/i);
      if (paid) { if (!out.total) out.total = num(paid[1]); done = true; continue; }
      if (/^\W*total\b/i.test(l)) done = true;       // a total it can't read: use the card payment line instead
      if (done) continue;

      // "2 @ $3.10 EACH  6.20"  or  "0.845 kg NET @ $2.90/kg  2.45"
      const q = l.match(/^(?:qty\s*)?(\d+(?:[.,]\d{1,3})?)\s*(kg)?\s*(?:net\s*)?(?:@|x|at)\s*\$?\s?(\d{1,4}[.,]\d{2})\s*(?:\/?\s*(?:each|ea|k+g)\b)?\.?\s*(?:\$?\s?(\d{1,4}[.,]\d{2}))?\s*[A-Z*#%]?$/i);
      if (q) {
        const qty = num(q[1]), kg = !!q[2], total = q[4] ? num(q[4]) : r2(qty * num(q[3]));
        if (pending) { last = { raw: pending, name: pending, qty, unit: kg ? 'kg' : 'ea', total }; out.items.push(last); pending = ''; }
        else if (last) { last.qty = qty; last.unit = kg ? 'kg' : 'ea'; }
        continue;
      }
      if (SKIP.test(l)) { pending = ''; continue; }
      const m = l.match(endPrice);
      if (m && /[a-z]{2}/i.test(m[1])) {
        const neg = /-/.test(m[2]), v = num(m[2].replace(/[-$]/g, ''));
        if (neg || /\b(discount|promo|multi\s*save|price reduced)\b/i.test(m[1])) { if (last) last.total = Math.max(0, r2(last.total - v)); pending = ''; continue; }
        const raw = m[1].replace(/^[^a-z0-9]+/i, '').trim();
        last = { raw, name: raw, qty: 1, unit: 'ea', total: v }; out.items.push(last); pending = '';
      } else pending = /[a-z]{3}/i.test(l) && l.length < 60 ? l.replace(/^[^a-z0-9]+/i, '') : '';
    }
    return out;
  };

  /* ---- shortened receipt name -> a product you already buy, or null when unsure ---- */
  const SIZE = /^\d+(?:g|kg|mg|ml|l|pk|pack|ea|m)?$/;
  const FILLER = new Set(['approved', 'pack', 'multipack', 'per', 'the', 'and', 'with', 'loose']);
  const words = s => norm(s).replace(/(\d)\s+(g|kg|ml|l|pk|pack)\b/g, '$1$2').split(' ').filter(w => w && !SIZE.test(w) && !FILLER.has(w));
  const bones = w => w[0] + w.slice(1).replace(/[aeiou]/g, '');
  const same = (a, b) => a === b || (a.length > 2 && b.startsWith(a)) || (b.length > 2 && a.startsWith(b) && a.length - b.length < 3) ||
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
    const best = scored[0], id = k => k.w.slice().sort().join(' ');
    if (best.hit < best.k.w.length && scored.some(x => x.hit >= best.hit && id(x.k) !== id(best.k))) return null;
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
  g.readOnDevice = async function (canvases, onProgress) {
    const T = await loadTesseract();
    const w = await T.createWorker('eng', 1, { logger: m => m.status === 'recognizing text' && onProgress && onProgress(m.progress) });
    try {
      await w.setParameters({ tessedit_pageseg_mode: '6' });
      let text = ''; for (const c of canvases) text += (await w.recognize(c)).data.text + '\n';
      return text;
    } finally { await w.terminate(); }
  };
})(typeof window !== 'undefined' ? window : globalThis);
