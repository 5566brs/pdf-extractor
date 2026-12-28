import { PDFDocument } from './document.js';
import { collectResources, KINDS, KIND_ORDER, mimeFor, formatBytes } from './resources.js';
import { decodeImage, rgbaToCanvas } from './image.js';
import { buildZip } from './zip.js';
import { extractText, flipVisualOrder, hasRTL, hasCp1255Artifacts, looksMisencodedHebrew, fixCp1255 } from './text.js';
import { latin1 } from './parser.js';

const PAGE_SIZE = 48;
const TEXT_KINDS = new Set(['content', 'cmap', 'metadata', 'javascript', 'form']);

const el = (id) => document.getElementById(id);
const ui = {
  dropView: el('dropView'), loadView: el('loadView'), resultView: el('resultView'),
  dropzone: el('dropzone'), fileInput: el('fileInput'), browseBtn: el('browseBtn'),
  loadStatus: el('loadStatus'), fileSlot: el('fileSlot'), fileName: el('fileName'),
  fileMeta: el('fileMeta'), resetBtn: el('resetBtn'), summary: el('summary'),
  notices: el('notices'), chips: el('chips'), search: el('search'), grid: el('grid'),
  pager: el('pager'), emptyState: el('emptyState'), zipBtn: el('zipBtn'), zipLabel: el('zipLabel'),
  detail: el('detail'), detailTitle: el('detailTitle'), detailBody: el('detailBody'),
  detailFoot: el('detailFoot'), detailClose: el('detailClose'), toast: el('toast'),
};

const state = {
  doc: null, file: null, resources: [], filtered: [],
  kind: 'all', query: '', page: 0, objectUrls: [],
  fontCache: new Map(),   // ToUnicode CMaps, parsed once per document
  textFlip: null,         // current direction choice in the detail dialog
  textCp1255: null,       // current encoding-fix choice in the detail dialog
};

/* ---------------- helpers ---------------- */

function showView(name) {
  ui.dropView.hidden = name !== 'drop';
  ui.loadView.hidden = name !== 'load';
  ui.resultView.hidden = name !== 'result';
}

let toastTimer = null;
function toast(msg, ms = 2600) {
  ui.toast.textContent = msg;
  ui.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { ui.toast.hidden = true; }, ms);
}

function icon(name) {
  const paths = {
    image: '<path d="M3 5h18v14H3z"/><circle cx="8.5" cy="10" r="1.5"/><path d="m21 16-5-5-5 5-3-3-5 5"/>',
    font: '<path d="M4 20h6"/><path d="M14 20h6"/><path d="M7 20 12 4l5 16"/><path d="M9 14h6"/>',
    paperclip: '<path d="M21 11.5 12.5 20a5 5 0 0 1-7-7l8-8a3.5 3.5 0 0 1 5 5l-8 8a2 2 0 0 1-3-3l7-7"/>',
    tag: '<path d="M20 12 12 20l-8-8V4h8z"/><circle cx="8" cy="8" r="1"/>',
    palette: '<circle cx="12" cy="12" r="9"/><circle cx="8.5" cy="9.5" r="1"/><circle cx="15.5" cy="9.5" r="1"/><circle cx="12" cy="16" r="1"/>',
    text: '<path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h10"/>',
    code: '<path d="m9 18-6-6 6-6"/><path d="m15 6 6 6-6 6"/>',
    layers: '<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 14 9 5 9-5"/>',
    structure: '<path d="M4 4h6v6H4z"/><path d="M14 14h6v6h-6z"/><path d="M10 7h4v10"/>',
    file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
    func: '<path d="M4 20c4 0 4-16 8-16"/><path d="M6 12h8"/>',
  };
  return '<svg viewBox="0 0 24 24" aria-hidden="true">' + (paths[name] || paths.file) + '</svg>';
}

const KIND_ICON = {
  image: 'image', font: 'font', attachment: 'paperclip', metadata: 'tag',
  icc: 'palette', palette: 'palette', content: 'text', javascript: 'code',
  form: 'layers', structure: 'structure', cmap: 'text', func: 'func', other: 'file',
};

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/* ---------------- loading a file ---------------- */

async function handleFile(file) {
  if (!file) return;
  state.file = file;
  showView('load');
  ui.loadStatus.textContent = 'קורא את הקובץ…';
  await new Promise((r) => setTimeout(r, 16));

  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    if (latin1(buf, 0, 5) !== '%PDF-' && !findHeaderNearStart(buf)) {
      throw new Error('הקובץ אינו נראה כקובץ PDF תקין (חסרה כותרת %PDF).');
    }
    const doc = await PDFDocument.load(buf, (msg) => { ui.loadStatus.textContent = msg; });
    ui.loadStatus.textContent = 'מסווג משאבים…';
    await new Promise((r) => setTimeout(r, 16));
    state.doc = doc;
    state.fontCache = new Map();
    state.resources = collectResources(doc);
    state.kind = 'all';
    state.query = '';
    state.page = 0;
    ui.search.value = '';
    renderAll();
    showView('result');
  } catch (e) {
    console.error(e);
    showView('drop');
document.documentElement.dataset.appReady = '1';
    toast('טעינת הקובץ נכשלה: ' + e.message, 6000);
  }
}

function findHeaderNearStart(buf) {
  const head = latin1(buf, 0, Math.min(2048, buf.length));
  return head.includes('%PDF-');
}

/* ---------------- rendering ---------------- */

function renderAll() {
  const doc = state.doc;
  ui.fileName.textContent = state.file.name;
  ui.fileMeta.textContent = formatBytes(state.file.size) +
    (doc.version ? ' · PDF ' + doc.version : '') +
    (doc.pageCount ? ' · ' + plural(doc.pageCount, 'עמוד אחד', 'עמודים') : '');
  ui.fileSlot.hidden = false;
  ui.resetBtn.hidden = false;

  const totalRaw = state.resources.reduce((s, r) => s + r.rawSize, 0);
  const images = state.resources.filter((r) => r.kind === 'image').length;
  ui.summary.innerHTML = [
    ['משאבים', state.resources.length.toLocaleString('he-IL')],
    ['תמונות', images.toLocaleString('he-IL')],
    ['אובייקטים', doc.objects.size.toLocaleString('he-IL')],
    ['נפח משאבים', formatBytes(totalRaw)],
    ['הצפנה', doc.encrypted ? (doc.decryptor ? 'פוענחה' : 'נכשלה') : 'ללא'],
  ].map(([k, v]) => '<div class="stat"><span class="k">' + k + '</span><span class="v">' + v + '</span></div>').join('');

  const notices = [];
  if (doc.encrypted && doc.decryptor) {
    notices.push(['info', 'הקובץ מוצפן (' + doc.decryptor.cfm + ', R' + doc.decryptor.R +
      ') ופוענח בהצלחה באמצעות סיסמת משתמש ריקה.']);
  }
  if (doc.encrypted && !doc.decryptor) {
    notices.push(['warn', 'הקובץ מוצפן ולא ניתן לפענוח' + (doc.encryptError ? ': ' + doc.encryptError : '') +
      '. ייתכן שנדרשת סיסמה. המשאבים יוצגו כפי שהם מאוחסנים.']);
  }
  if (doc.warnings.length) {
    notices.push(['warn', 'אזהרות בקריאת הקובץ (' + doc.warnings.length + '): ' +
      doc.warnings.slice(0, 2).join('; ')]);
  }
  if (!state.resources.length) {
    notices.push(['warn', 'לא נמצאו משאבים פנימיים בקובץ זה.']);
  }
  ui.notices.innerHTML = notices
    .map(([t, m]) => '<div class="notice ' + (t === 'info' ? 'info' : '') + '">' + escapeHtml(m) + '</div>').join('');

  renderChips();
  applyFilter();
}

function renderChips() {
  const counts = new Map();
  for (const r of state.resources) counts.set(r.kind, (counts.get(r.kind) || 0) + 1);
  const chips = [['all', 'הכול', state.resources.length]];
  for (const k of KIND_ORDER) if (counts.has(k)) chips.push([k, KINDS[k], counts.get(k)]);
  ui.chips.innerHTML = chips.map(([k, label, n]) =>
    '<button type="button" class="chip" data-kind="' + k + '" aria-pressed="' + (state.kind === k) + '">' +
    escapeHtml(label) + '<span class="n">' + n.toLocaleString('he-IL') + '</span></button>').join('');
}

function applyFilter() {
  const q = state.query.trim().toLowerCase();
  state.filtered = state.resources.filter((r) => {
    if (state.kind !== 'all' && r.kind !== state.kind) return false;
    if (!q) return true;
    if (r.name.toLowerCase().includes(q)) return true;
    if (String(r.num).includes(q)) return true;
    if (r.filters.join(' ').toLowerCase().includes(q)) return true;
    return r.details.some(([k, v]) => String(k).toLowerCase().includes(q) || String(v).toLowerCase().includes(q));
  });
  const maxPage = Math.max(0, Math.ceil(state.filtered.length / PAGE_SIZE) - 1);
  if (state.page > maxPage) state.page = maxPage;
  updateZipLabel();
  renderGrid();
}

// The ZIP always covers the whole filtered set, not just the visible page -
// so the button says exactly how many items that is.
function updateZipLabel() {
  const n = state.filtered.length;
  let what;
  if (state.query.trim()) what = n === 1 ? 'תוצאה' : 'תוצאות';
  else if (state.kind !== 'all') what = KINDS[state.kind];
  else what = n === 1 ? 'פריט' : 'פריטים';
  ui.zipLabel.textContent = 'הורדת ' + n.toLocaleString('he-IL') + ' ' + what + ' (ZIP)';
  ui.zipBtn.disabled = n === 0;
}

let observer = null;
function renderGrid() {
  if (observer) observer.disconnect();
  for (const u of state.objectUrls) URL.revokeObjectURL(u);
  state.objectUrls = [];

  const start = state.page * PAGE_SIZE;
  const items = state.filtered.slice(start, start + PAGE_SIZE);
  ui.emptyState.hidden = state.filtered.length !== 0;
  ui.grid.innerHTML = items.map(cardHtml).join('');

  observer = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      observer.unobserve(e.target);
      const r = state.resources.find((x) => x.id === e.target.dataset.id);
      if (r) renderThumb(r, e.target);
    }
  }, { rootMargin: '200px' });
  for (const node of ui.grid.querySelectorAll('.thumb[data-id]')) observer.observe(node);

  renderPager();
}

function cardHtml(r) {
  const sub = [];
  sub.push('<span class="tag">' + escapeHtml(KINDS[r.kind]) + '</span>');
  sub.push('<span>obj ' + r.num + '</span>');
  sub.push('<span>' + formatBytes(r.rawSize) + '</span>');
  const dims = r.details.find(([k]) => k === 'ממדים');
  if (dims) sub.push('<span dir="ltr">' + escapeHtml(dims[1]) + '</span>');

  const thumbInner = r.isImage
    ? '<div class="ph">' + icon('image') + '<span>טוען…</span></div>'
    : '<div class="ph">' + icon(KIND_ICON[r.kind] || 'file') + '<span>' + escapeHtml(r.ext.toUpperCase()) + '</span></div>';

  return '<article class="card">' +
    '<div class="thumb" data-id="' + r.id + '" role="button" tabindex="0" aria-label="פרטי ' + escapeHtml(r.name) + '">' + thumbInner + '</div>' +
    '<div class="card-body">' +
      '<div class="card-title" data-open="' + r.id + '" dir="auto">' + escapeHtml(r.name) + '</div>' +
      '<div class="card-sub">' + sub.join('') + '</div>' +
    '</div>' +
    '<div class="card-foot">' +
      '<button type="button" class="btn" data-dl="' + r.id + '">הורדה</button>' +
      '<button type="button" class="btn" data-open="' + r.id + '">פרטים</button>' +
    '</div>' +
  '</article>';
}

async function renderThumb(r, node) {
  if (!r.isImage) return;
  try {
    const res = await decodeImage(state.doc, r.stream, 240);
    if (res.error) {
      node.innerHTML = '<div class="ph">' + icon('image') + '<span>' + escapeHtml(shorten(res.error, 60)) + '</span></div>';
      return;
    }
    const canvas = rgbaToCanvas(res);
    upscaleTiny(canvas, 128);
    node.innerHTML = '';
    node.appendChild(canvas);
    if (res.bitmap && res.bitmap.close) res.bitmap.close();
  } catch (e) {
    node.innerHTML = '<div class="ph">' + icon('image') + '<span>שגיאת פענוח</span></div>';
  }
}

function renderPager() {
  const pages = Math.ceil(state.filtered.length / PAGE_SIZE);
  ui.pager.hidden = pages <= 1;
  if (pages <= 1) { ui.pager.innerHTML = ''; return; }
  const start = state.page * PAGE_SIZE + 1;
  const end = Math.min(state.filtered.length, (state.page + 1) * PAGE_SIZE);
  ui.pager.innerHTML =
    '<button type="button" class="btn" data-page="first" ' + (state.page === 0 ? 'disabled' : '') + '>« ראשון</button>' +
    '<button type="button" class="btn" data-page="prev" ' + (state.page === 0 ? 'disabled' : '') + '>הקודם</button>' +
    '<span class="info">' + start + '–' + end + ' מתוך ' + state.filtered.length.toLocaleString('he-IL') +
    ' (עמוד ' + (state.page + 1) + '/' + pages + ')</span>' +
    '<button type="button" class="btn" data-page="next" ' + (state.page >= pages - 1 ? 'disabled' : '') + '>הבא</button>' +
    '<button type="button" class="btn" data-page="last" ' + (state.page >= pages - 1 ? 'disabled' : '') + '>אחרון »</button>';
}

/* ---------------- payloads ---------------- */

// The bytes a user actually wants: decoded, and for raw-sample images a PNG.
async function payloadFor(r) {
  const doc = state.doc;
  if (r.isImage) {
    const last = r.filters[r.filters.length - 1];
    if (last === 'DCTDecode' || last === 'JPXDecode' || last === 'JBIG2Decode') {
      const { data } = await doc.getStreamData(r.stream, { tolerant: true });
      return { blob: new Blob([data], { type: mimeFor(r.ext) }), name: r.name };
    }
    const res = await decodeImage(doc, r.stream, 8192);
    if (res.error) {
      const { data } = await doc.getStreamData(r.stream, { tolerant: true });
      return { blob: new Blob([data], { type: 'application/octet-stream' }), name: r.name.replace(/\.png$/, '.bin') };
    }
    const canvas = rgbaToCanvas(res);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    return { blob, name: r.name.replace(/\.[^.]+$/, '') + '.png' };
  }
  const { data } = await doc.getStreamData(r.stream, { tolerant: true });
  return { blob: new Blob([data], { type: mimeFor(r.ext) }), name: r.name };
}

async function downloadResource(r) {
  try {
    const { blob, name } = await payloadFor(r);
    download(blob, name);
  } catch (e) {
    toast('ההורדה נכשלה: ' + e.message, 5000);
  }
}

/* ---------------- detail dialog ---------------- */

async function openDetail(r) {
  const doc = state.doc;
  state.textFlip = null;
  state.textCp1255 = null;
  ui.detailTitle.textContent = r.name;
  ui.detailBody.innerHTML = '<p style="color:var(--text-dim)">טוען…</p>';
  ui.detailFoot.innerHTML = '';
  if (!ui.detail.open) ui.detail.showModal();

  const rows = [
    ['סוג משאב', KINDS[r.kind]],
    ['מספר אובייקט', r.num + ' ' + r.gen + ' obj'],
    ['גודל מאוחסן', formatBytes(r.rawSize)],
    ['שרשרת מסננים', r.filters.length ? r.filters.join(' → ') : 'ללא'],
    ...r.details,
  ];

  let decoded = null;
  try {
    decoded = await doc.getStreamData(r.stream, { tolerant: true });
    rows.splice(3, 0, ['גודל לאחר פענוח', formatBytes(decoded.data.length)]);
    if (decoded.remainingFilter) rows.push(['מסנן שלא פוענח', decoded.remainingFilter]);
  } catch (e) {
    rows.push(['שגיאת פענוח', e.message]);
  }

  let previewHtml = '';
  let previewNode = null;
  if (r.isImage) {
    try {
      const res = await decodeImage(doc, r.stream, 1200);
      if (res.error) {
        previewHtml = '<div class="preview-box"><p style="color:var(--text-dim);margin:24px">' +
          escapeHtml(res.error) + '</p></div>';
      } else {
        previewNode = rgbaToCanvas(res);
        upscaleTiny(previewNode, 320);
        if (res.bitmap && res.bitmap.close) res.bitmap.close();
        if (res.note) rows.push(['הערה', res.note]);
        if (res.fullSize) {
          if (res.width !== res.srcWidth || res.height !== res.srcHeight) {
            rows.push(['שימו לב', 'מידות התמונה בפועל (' + res.width + ' × ' + res.height +
              ') שונות מאלו המוצהרות במילון ה־PDF (' + res.srcWidth + ' × ' + res.srcHeight + ')']);
          }
        } else if (res.width !== res.srcWidth || res.height !== res.srcHeight) {
          rows.push(['תצוגה מקדימה', res.width + ' × ' + res.height +
            ' px (מוקטן לתצוגה מתוך ' + res.srcWidth + ' × ' + res.srcHeight + ')']);
        }
      }
    } catch (e) {
      previewHtml = '<div class="preview-box"><p style="margin:24px">שגיאה בתצוגה: ' + escapeHtml(e.message) + '</p></div>';
    }
  }

  let textHtml = '';
  if (!r.isImage && decoded && TEXT_KINDS.has(r.kind)) {
    const label = (r.kind === 'content' || r.kind === 'form') ? 'זרם התוכן הגולמי' : 'תוכן הקובץ';
    textHtml = '<h3 class="section-title">' + label + '</h3><pre class="textpreview">' +
      escapeHtml(shorten(latin1(decoded.data, 0, Math.min(6000, decoded.data.length)), 6000)) + '</pre>';
  } else if (!r.isImage && decoded && r.kind === 'attachment' && looksTextual(decoded.data)) {
    const txt = new TextDecoder('utf-8', { fatal: false }).decode(decoded.data.subarray(0, 6000));
    textHtml = '<h3 class="section-title">תוכן הקובץ</h3><pre class="textpreview" dir="auto">' + escapeHtml(txt) + '</pre>';
  }

  // Estimated text, for content streams and form XObjects only.
  let estimate = null;
  if (!r.isImage && decoded && (r.kind === 'content' || r.kind === 'form') && !decoded.remainingFilter) {
    try {
      estimate = await extractText(state.doc, decoded.data, r.resources, state.fontCache);
    } catch (e) {
      estimate = { error: e.message };
    }
  }

  ui.detailBody.innerHTML = previewHtml +
    '<table class="props"><tbody>' +
    rows.map(([k, v]) => '<tr><th>' + escapeHtml(String(k)) + '</th><td dir="auto">' + escapeHtml(String(v)) + '</td></tr>').join('') +
    '</tbody></table>' + estimateHtml(estimate) + textHtml;

  if (estimate && estimate.text) wireTextSection(estimate);

  if (previewNode) {
    const box = document.createElement('div');
    box.className = 'preview-box';
    box.appendChild(previewNode);
    ui.detailBody.prepend(box);
  }

  ui.detailFoot.innerHTML =
    '<button type="button" class="btn btn-primary" id="dlMain">הורדת הקובץ</button>' +
    '<button type="button" class="btn" id="dlRaw">הורדת הנתונים הגולמיים</button>';
  el('dlMain').onclick = () => downloadResource(r);
  el('dlRaw').onclick = () => download(new Blob([r.stream.raw], { type: 'application/octet-stream' }),
    'obj-' + r.num + '-raw.bin');
}

// A 1x1 or 9x2 image is invisible at native size; show such images enlarged
// with hard pixel edges rather than a blurry smear.
function upscaleTiny(canvas, target) {
  const big = Math.max(canvas.width, canvas.height);
  if (big >= target / 2) return;
  const factor = Math.max(2, Math.floor(target / Math.max(1, big)));
  canvas.style.width = canvas.width * factor + 'px';
  canvas.style.height = canvas.height * factor + 'px';
  canvas.style.imageRendering = 'pixelated';
}

function estimateHtml(est) {
  if (!est) return '';
  if (est.error) {
    return '<h3 class="section-title">טקסט משוער</h3><p class="muted">חילוץ הטקסט נכשל: ' +
      escapeHtml(est.error) + '</p>';
  }
  if (!est.text) {
    return '<h3 class="section-title">טקסט משוער</h3><p class="muted">' +
      (est.glyphs ? 'לא ניתן היה לשחזר טקסט מזרם זה.' : 'הזרם אינו מכיל פקודות טקסט (ככל הנראה גרפיקה או תמונה בלבד).') +
      '</p>';
  }
  const pct = est.glyphs ? Math.round((100 * est.unmapped) / est.glyphs) : 0;
  const warn = pct > 0
    ? '<span class="warn-inline">' + pct + '% מהתווים ללא מיפוי ToUnicode ומסומנים ב־\u2BD1</span>'
    : '<span class="muted">' + est.glyphs.toLocaleString('he-IL') + ' תווים מופו במלואם</span>';
  const cpBtn = hasCp1255Artifacts(est.text)
    ? '<button type="button" class="btn btn-sm" id="cpBtn" title="גופנים מסוימים מצהירים על מיפוי לטיני במקום עברי">פענוח עברית (CP1255)</button>'
    : '';
  return '<h3 class="section-title">טקסט משוער</h3>' +
    '<div class="text-head">' + warn + cpBtn +
    '<button type="button" class="btn btn-sm" id="flipBtn">היפוך כיוון</button>' +
    '<button type="button" class="btn btn-sm" id="copyBtn">העתקה</button></div>' +
    '<p class="muted tiny">שחזור מקורב: סדר הקריאה נגזר מסדר פקודות הציור, ולא מניתוח פריסה. ההורדה מספקת תמיד את הזרם המקורי.</p>' +
    '<pre class="textpreview" id="estText" dir="auto"></pre>';
}

function wireTextSection(est) {
  const pre = el('estText');
  if (!pre) return;
  if (state.textCp1255 === null) state.textCp1255 = looksMisencodedHebrew(est.text);
  const render = () => {
    let t = state.textCp1255 ? fixCp1255(est.text) : est.text;
    return state.textFlip ? flipVisualOrder(t) : t;
  };
  if (state.textFlip === null) state.textFlip = hasRTL(state.textCp1255 ? fixCp1255(est.text) : est.text);
  const paint = () => {
    pre.textContent = shorten(render(), 20000);
    const b = el('flipBtn');
    if (b) b.setAttribute('aria-pressed', String(state.textFlip));
    const c = el('cpBtn');
    if (c) c.setAttribute('aria-pressed', String(state.textCp1255));
  };
  paint();
  const flip = el('flipBtn');
  if (flip) flip.onclick = () => { state.textFlip = !state.textFlip; paint(); };
  const cp = el('cpBtn');
  if (cp) cp.onclick = () => { state.textCp1255 = !state.textCp1255; paint(); };
  const copy = el('copyBtn');
  if (copy) {
    copy.onclick = async () => {
      const full = render();
      try {
        await navigator.clipboard.writeText(full);
        toast('הטקסט הועתק (' + full.length.toLocaleString('he-IL') + ' תווים)');
      } catch (e) {
        // clipboard API is unavailable on file:// in some browsers
        const ta = document.createElement('textarea');
        ta.value = full;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand && document.execCommand('copy');
        ta.remove();
        toast(ok ? 'הטקסט הועתק' : 'ההעתקה נכשלה; ניתן לסמן ולהעתיק ידנית', ok ? 2600 : 5000);
      }
    };
  }
}

function looksTextual(data) {
  const n = Math.min(512, data.length);
  let printable = 0;
  for (let i = 0; i < n; i++) {
    const c = data[i];
    if (c === 9 || c === 10 || c === 13 || (c >= 32 && c !== 127)) printable++;
  }
  return n > 0 && printable / n > 0.85;
}

/* ---------------- ZIP ---------------- */

async function downloadZip() {
  const list = state.filtered;
  if (!list.length) { toast('אין משאבים להורדה'); return; }
  const totalRaw = list.reduce((s, r) => s + r.rawSize, 0);
  if (list.length > 200 || totalRaw > 150e6) {
    const ok = confirm('הארכיון יכיל ' + list.length + ' פריטים (כ־' + formatBytes(totalRaw) +
      ' לפני פענוח). פעולה זו עלולה לקחת זמן ולצרוך זיכרון רב. להמשיך?');
    if (!ok) return;
  }
  ui.zipBtn.disabled = true;
  const orig = ui.zipLabel.textContent;
  try {
    const entries = [];
    const used = new Map();
    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      if (i % 10 === 0) {
        ui.zipLabel.textContent = 'מכין… ' + i + '/' + list.length;
        await new Promise((res) => setTimeout(res, 0));
      }
      try {
        const { blob, name } = await payloadFor(r);
        let finalName = KINDS[r.kind] + '/' + name;
        const n = (used.get(finalName) || 0) + 1;
        used.set(finalName, n);
        if (n > 1) finalName = finalName.replace(/(\.[^.]*)?$/, '-' + n + '$1');
        entries.push({ name: finalName, data: new Uint8Array(await blob.arrayBuffer()) });
      } catch (e) { /* skip unreadable */ }
    }
    if (!entries.length) { toast('לא ניתן היה לחלץ אף משאב'); return; }
    const zip = buildZip(entries);
    const suffix = state.kind === 'all' ? 'resources' : KINDS[state.kind];
    download(zip, state.file.name.replace(/\.pdf$/i, '') + '-' + suffix + '.zip');
    toast(entries.length + ' קבצים נארזו');
  } catch (e) {
    toast('יצירת הארכיון נכשלה: ' + e.message, 5000);
  } finally {
    ui.zipBtn.disabled = false;
    ui.zipLabel.textContent = orig;
  }
}

/* ---------------- utils ---------------- */

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function shorten(s, n) { return s.length > n ? s.slice(0, n) + '…' : s; }
function plural(n, one, many) { return n === 1 ? one : n.toLocaleString('he-IL') + ' ' + many; }

/* ---------------- events ---------------- */

ui.browseBtn.addEventListener('click', (e) => { e.stopPropagation(); ui.fileInput.click(); });
ui.dropzone.addEventListener('click', () => ui.fileInput.click());
ui.dropzone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ui.fileInput.click(); }
});
ui.fileInput.addEventListener('change', () => {
  const f = ui.fileInput.files[0];
  ui.fileInput.value = '';
  handleFile(f);
});
for (const ev of ['dragenter', 'dragover']) {
  document.addEventListener(ev, (e) => { e.preventDefault(); ui.dropzone.classList.add('dragover'); });
}
for (const ev of ['dragleave', 'drop']) {
  document.addEventListener(ev, (e) => { e.preventDefault(); ui.dropzone.classList.remove('dragover'); });
}
document.addEventListener('drop', (e) => {
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) handleFile(f);
});

ui.resetBtn.addEventListener('click', () => {
  if (observer) observer.disconnect();
  for (const u of state.objectUrls) URL.revokeObjectURL(u);
  state.objectUrls = [];
  state.doc = null; state.file = null; state.resources = []; state.filtered = [];
  ui.grid.innerHTML = '';
  ui.fileSlot.hidden = true;
  ui.resetBtn.hidden = true;
  showView('drop');
document.documentElement.dataset.appReady = '1';
  ui.fileInput.click();
});

ui.chips.addEventListener('click', (e) => {
  const chip = e.target.closest('.chip');
  if (!chip) return;
  state.kind = chip.dataset.kind;
  state.page = 0;
  renderChips();
  applyFilter();
});

let searchTimer = null;
ui.search.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.query = ui.search.value;
    state.page = 0;
    applyFilter();
  }, 180);
});

ui.grid.addEventListener('click', (e) => {
  const dl = e.target.closest('[data-dl]');
  if (dl) {
    const r = state.resources.find((x) => x.id === dl.dataset.dl);
    if (r) downloadResource(r);
    return;
  }
  const open = e.target.closest('[data-open], .thumb[data-id]');
  if (open) {
    const id = open.dataset.open || open.dataset.id;
    const r = state.resources.find((x) => x.id === id);
    if (r) openDetail(r);
  }
});
ui.grid.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const t = e.target.closest('.thumb[data-id]');
  if (!t) return;
  e.preventDefault();
  const r = state.resources.find((x) => x.id === t.dataset.id);
  if (r) openDetail(r);
});

ui.pager.addEventListener('click', (e) => {
  const b = e.target.closest('[data-page]');
  if (!b) return;
  const pages = Math.ceil(state.filtered.length / PAGE_SIZE);
  const map = { first: 0, prev: state.page - 1, next: state.page + 1, last: pages - 1 };
  state.page = Math.max(0, Math.min(pages - 1, map[b.dataset.page]));
  renderGrid();
  window.scrollTo({ top: 0, behavior: 'smooth' });
});

ui.zipBtn.addEventListener('click', downloadZip);
ui.detailClose.addEventListener('click', () => ui.detail.close());
ui.detail.addEventListener('click', (e) => { if (e.target === ui.detail) ui.detail.close(); });

showView('drop');
document.documentElement.dataset.appReady = '1';
