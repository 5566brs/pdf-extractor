// Walks the object graph and classifies every stream into a downloadable resource.
// A reference index (who points at this object, and under which key) drives both
// classification and the "referenced by" provenance shown for unknown streams.
import { Dict, StreamObj, Ref, Name, PDFString, isName } from './parser.js';
import { inheritedResources } from './text.js';

const FONT_EXT = { Type1C: 'cff', CIDFontType0C: 'cff', OpenType: 'otf', Type1: 'pfb', TrueType: 'ttf' };

export const KINDS = {
  image: 'תמונות',
  attachment: 'קבצים מצורפים',
  font: 'גופנים',
  cmap: 'מיפויי תווים',
  icc: 'פרופילי צבע',
  palette: 'טבלאות צבע',
  metadata: 'מטא־דאטה',
  javascript: 'JavaScript',
  content: 'תוכן עמודים',
  form: 'Form XObject',
  func: 'פונקציות',
  structure: 'מבנה הקובץ',
  other: 'אחר',
};

export const KIND_ORDER = ['image', 'attachment', 'font', 'cmap', 'icc', 'palette',
  'metadata', 'javascript', 'content', 'form', 'func', 'other', 'structure'];

function safeName(s) {
  return String(s).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').slice(0, 120) || 'file';
}

function buildRefIndex(doc) {
  const index = new Map(); // targetKey -> [{ owner, path }]
  const keyOf = (ref) => doc.byNum.get(ref.num) || (ref.num + '_' + ref.gen);
  const walk = (ownerKey, val, path, depth) => {
    if (val == null || depth > 10) return;
    if (val instanceof Ref) {
      const tk = keyOf(val);
      let list = index.get(tk);
      if (!list) { list = []; index.set(tk, list); }
      if (list.length < 4) list.push({ owner: ownerKey, path });
      return;
    }
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) walk(ownerKey, val[i], path + '[' + i + ']', depth + 1);
      return;
    }
    const d = val instanceof StreamObj ? val.dict : val;
    if (d instanceof Dict) for (const k of d.keys()) walk(ownerKey, d.get(k), path + '/' + k, depth + 1);
  };
  for (const [k, v] of doc.objects) walk(k, v, '', 0);
  return index;
}

export function collectResources(doc) {
  const refIndex = buildRefIndex(doc);
  const keyOf = (ref) => (ref instanceof Ref ? (doc.byNum.get(ref.num) || (ref.num + '_' + ref.gen)) : null);

  const attachments = new Map();
  const fonts = new Map();
  const iccs = new Map();
  const contents = new Map();
  const masks = new Map();
  const thumbs = new Set();
  const jsStreams = new Set();
  const streamResources = new Map();   // stream key -> the /Resources it draws with

  const addFilespec = (fsDict) => {
    const ef = doc.dictOf(fsDict.get('EF'));
    if (!ef) return;
    const nm = doc.resolve(fsDict.get('UF') || fsDict.get('F') || fsDict.get('DOS') || fsDict.get('Unix'));
    const ds = doc.resolve(fsDict.get('Desc'));
    for (const k of ef.keys()) {
      const key = keyOf(ef.get(k));
      if (!key) continue;
      attachments.set(key, {
        name: nm instanceof PDFString ? nm.toText() : null,
        desc: ds instanceof PDFString ? ds.toText() : null,
      });
    }
  };

  for (const [, value] of doc.objects) {
    const d = value instanceof StreamObj ? value.dict : value;
    if (!(d instanceof Dict)) continue;

    if (isName(d.get('Type'), 'Filespec') || (d.has('EF') && (d.has('F') || d.has('UF')))) addFilespec(d);

    if (isName(d.get('Type'), 'FontDescriptor')) {
      const fnRaw = doc.resolve(d.get('FontName'));
      const fontName = fnRaw instanceof Name ? fnRaw.name : 'Font';
      for (const [k, fixed] of [['FontFile', 'Type1'], ['FontFile2', 'TrueType'], ['FontFile3', null]]) {
        const key = keyOf(d.get(k));
        if (!key) continue;
        let sub = fixed;
        if (!sub) {
          const st = doc.resolve(d.get(k));
          const s = st && st.dict ? doc.resolve(st.dict.get('Subtype')) : null;
          sub = s instanceof Name ? s.name : 'Type1C';
        }
        fonts.set(key, { fontName, kind: sub });
      }
    }

    if (isName(d.get('Type'), 'Page')) {
      const c = doc.resolve(d.get('Contents'));
      const list = Array.isArray(c) ? c : [d.get('Contents')];
      const pageRes = inheritedResources(doc, d);
      for (const item of list) {
        const key = keyOf(item);
        if (!key) continue;
        contents.set(key, (contents.get(key) || 0) + 1);
        if (pageRes && !streamResources.has(key)) streamResources.set(key, pageRes);
      }
      const tk = keyOf(d.get('Thumb'));
      if (tk) thumbs.add(tk);
    }

    if (isName(d.get('Subtype'), 'Image')) {
      for (const [k, role] of [['SMask', 'מסכת שקיפות (SMask)'], ['Mask', 'מסכת חיתוך (Mask)']]) {
        const key = keyOf(d.get(k));
        if (key) masks.set(key, role);
      }
    }
    if (d.has('JS')) { const k = keyOf(d.get('JS')); if (k) jsStreams.add(k); }
  }

  // ICC profiles are referenced as [/ICCBased <stream>]
  for (const [targetKey, list] of refIndex) {
    for (const { owner, path } of list) {
      if (!/\[1\]$/.test(path)) continue;
      const ownerVal = doc.objects.get(owner);
      const arr = resolvePath(doc, ownerVal, path.slice(0, -3));
      if (Array.isArray(arr) && isName(doc.resolve(arr[0]), 'ICCBased')) {
        const st = doc.resolve(arr[1]);
        iccs.set(targetKey, st && st.dict ? doc.resolve(st.dict.get('N')) : null);
      }
    }
  }

  const resources = [];
  let idx = 0;
  for (const [key, value] of doc.objects) {
    if (!(value instanceof StreamObj)) continue;
    const dict = value.dict;
    const [num, gen] = key.split('_').map(Number);
    const type = doc.resolve(dict.get('Type'));
    const sub = doc.resolve(dict.get('Subtype'));
    const typeName = type instanceof Name ? type.name : null;
    const subName = sub instanceof Name ? sub.name : null;
    const filters = doc.filterChain(dict);
    const refs = refIndex.get(key) || [];
    const paths = refs.map((r) => r.path);
    const viaPath = (suffix) => paths.some((p) => p.endsWith(suffix));

    let kind = 'other', ext = 'bin', title = null;
    const details = [];

    if (attachments.has(key)) {
      kind = 'attachment';
      const a = attachments.get(key);
      title = a.name || ('attachment-' + num);
      ext = title.includes('.') ? title.split('.').pop() : 'bin';
      if (a.desc) details.push(['תיאור', a.desc]);
      if (subName) details.push(['סוג MIME', subName.replace(/#2F/gi, '/')]);
      const params = doc.dictOf(dict.get('Params'));
      const sz = params && doc.resolve(params.get('Size'));
      if (sz) details.push(['גודל מוצהר', sz + ' bytes']);
    } else if (subName === 'Image') {
      kind = 'image';
      const w = doc.resolve(dict.get('Width', 'W')), h = doc.resolve(dict.get('Height', 'H'));
      const last = filters[filters.length - 1];
      ext = last === 'DCTDecode' ? 'jpg' : last === 'JPXDecode' ? 'jp2' : last === 'JBIG2Decode' ? 'jbig2' : 'png';
      title = 'image-' + num + '.' + ext;
      details.push(['ממדים', w + ' × ' + h + ' px']);
      const bpc = doc.resolve(dict.get('BitsPerComponent', 'BPC'));
      if (bpc) details.push(['ביטים לרכיב', String(bpc)]);
      const cs = doc.resolve(dict.get('ColorSpace', 'CS'));
      if (doc.resolve(dict.get('ImageMask', 'IM')) === true) details.push(['סוג', 'מסכת סטנסיל (1 ביט)']);
      else if (cs) details.push(['מרחב צבע', Array.isArray(cs) ? String(doc.resolve(cs[0])).replace('/', '') : String(cs).replace('/', '')]);
      if (masks.has(key)) details.push(['תפקיד', masks.get(key)]);
      if (thumbs.has(key)) details.push(['תפקיד', 'תמונה ממוזערת של עמוד']);
      value.__w = w; value.__h = h;
    } else if (fonts.has(key) || ['Type1C', 'CIDFontType0C', 'OpenType'].includes(subName)) {
      kind = 'font';
      const f = fonts.get(key) || { fontName: 'font-' + num, kind: subName || 'Type1C' };
      ext = FONT_EXT[f.kind] || 'bin';
      title = safeName(f.fontName) + '.' + ext;
      details.push(['סוג גופן', f.kind]);
      const l1 = doc.resolve(dict.get('Length1'));
      if (l1) details.push(['אורך מקורי', l1 + ' bytes']);
    } else if (viaPath('/ToUnicode') || isName(dict.get('Type'), 'CMap') || viaPath('/Encoding')) {
      kind = 'cmap';
      ext = 'cmap';
      const owner = refs[0] && doc.objects.get(refs[0].owner);
      const od = owner instanceof StreamObj ? owner.dict : owner;
      const bf = od instanceof Dict ? doc.resolve(od.get('BaseFont')) : null;
      title = (bf instanceof Name ? safeName(bf.name) : 'cmap-' + num) + '-' + num + '.cmap';
      details.push(['תפקיד', viaPath('/ToUnicode') ? 'ToUnicode - מיפוי לטקסט' : 'קידוד גופן']);
      if (bf instanceof Name) details.push(['גופן', bf.name]);
    } else if (typeName === 'Metadata' || subName === 'XML') {
      kind = 'metadata'; ext = 'xml'; title = 'metadata-' + num + '.xml';
    } else if (iccs.has(key)) {
      kind = 'icc'; ext = 'icc'; title = 'profile-' + num + '.icc';
      const n = iccs.get(key);
      if (n) details.push(['רכיבי צבע', String(n)]);
    } else if (paths.some((p) => /\[3\]$/.test(p)) && isIndexedLookup(doc, refs)) {
      kind = 'palette'; ext = 'pal'; title = 'palette-' + num + '.pal';
      details.push(['תפקיד', 'טבלת צבעים של מרחב Indexed']);
    } else if (jsStreams.has(key) || viaPath('/JS')) {
      kind = 'javascript'; ext = 'js'; title = 'script-' + num + '.js';
    } else if (contents.has(key)) {
      kind = 'content'; ext = 'txt'; title = 'content-' + num + '.txt';
      const np = contents.get(key);
      details.push(['משמש ב', np === 1 ? 'עמוד אחד' : np + ' עמודים']);
    } else if (subName === 'Form') {
      kind = 'form'; ext = 'txt'; title = 'form-' + num + '.txt';
      const ownRes = doc.dictOf(dict.get('Resources'));
      if (ownRes) streamResources.set(key, ownRes);
      const bbox = doc.resolve(dict.get('BBox'));
      if (Array.isArray(bbox)) details.push(['BBox', bbox.map((v) => doc.resolve(v)).join(' ')]);
    } else if (dict.has('FunctionType') || viaPath('/Function')) {
      kind = 'func'; ext = 'bin'; title = 'function-' + num + '.bin';
      const ft = doc.resolve(dict.get('FunctionType'));
      if (ft !== undefined) details.push(['FunctionType', String(ft)]);
    } else if (typeName === 'ObjStm' || typeName === 'XRef') {
      kind = 'structure';
      ext = typeName === 'XRef' ? 'bin' : 'bin';
      title = typeName.toLowerCase() + '-' + num + '.bin';
      if (typeName === 'ObjStm') details.push(['אובייקטים בפנים', String(doc.resolve(dict.get('N')) || '?')]);
      else details.push(['תפקיד', 'טבלת cross-reference']);
    } else if (viaPath('/CIDToGIDMap')) {
      kind = 'other'; ext = 'bin'; title = 'cid2gid-' + num + '.bin';
      details.push(['תפקיד', 'CIDToGIDMap']);
    } else {
      kind = 'other';
      title = 'object-' + num + '.bin';
      if (typeName) details.push(['Type', typeName]);
      if (subName) details.push(['Subtype', subName]);
    }

    if (refs.length && kind !== 'content') {
      const r = refs[0];
      details.push(['מופנה מ', 'אובייקט ' + r.owner.split('_')[0] + ' ' + (r.path || '/')]);
    } else if (!refs.length && kind === 'other') {
      details.push(['מופנה מ', 'לא נמצאה הפניה']);
    }

    resources.push({
      id: 'r' + idx++,
      key, num, gen, kind, ext,
      name: safeName(title),
      stream: value,
      dict,
      rawSize: value.length,
      filters,
      details,
      isImage: kind === 'image',
      resources: streamResources.get(key) || null,
    });
  }

  resources.sort((a, b) => {
    const d = KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind);
    return d !== 0 ? d : a.num - b.num;
  });
  return resources;
}

function isIndexedLookup(doc, refs) {
  for (const r of refs) {
    const ownerVal = doc.objects.get(r.owner);
    const arr = resolvePath(doc, ownerVal, r.path.replace(/\[3\]$/, ''));
    if (Array.isArray(arr)) {
      const head = doc.resolve(arr[0]);
      if (isName(head, 'Indexed') || isName(head, 'I')) return true;
    }
  }
  return false;
}

// Follows a path like "/Resources/ColorSpace/CS0[1]" from a root object.
function resolvePath(doc, root, path) {
  let cur = root;
  const tokens = path.match(/\/[^/[]+|\[\d+\]/g) || [];
  for (const t of tokens) {
    if (cur == null) return null;
    if (t[0] === '[') {
      const i = parseInt(t.slice(1, -1), 10);
      const arr = doc.resolve(cur);
      if (!Array.isArray(arr)) return null;
      cur = arr[i];
    } else {
      const d = (cur instanceof StreamObj) ? cur.dict : doc.resolve(cur);
      const dd = (d instanceof StreamObj) ? d.dict : d;
      if (!(dd instanceof Dict)) return null;
      cur = dd.get(t.slice(1));
    }
  }
  return doc.resolve(cur);
}

export function mimeFor(ext) {
  const map = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', jp2: 'image/jp2',
    gif: 'image/gif', tif: 'image/tiff', tiff: 'image/tiff',
    xml: 'application/xml', txt: 'text/plain', js: 'text/javascript',
    icc: 'application/vnd.iccprofile', ttf: 'font/ttf', otf: 'font/otf',
    cff: 'application/font-sfnt', pfb: 'application/x-font-type1',
    csv: 'text/csv', pdf: 'application/pdf', json: 'application/json',
    html: 'text/html', zip: 'application/zip', cmap: 'text/plain',
  };
  return map[String(ext).toLowerCase()] || 'application/octet-stream';
}

export function formatBytes(n) {
  if (n === null || n === undefined) return '—';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(2) + ' MB';
}
