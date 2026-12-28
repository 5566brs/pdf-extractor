// Loads a PDF: scans every indirect object, expands object streams,
// resolves references, decrypts and un-filters stream data on demand.
import {
  Parser, Dict, StreamObj, Ref, Name, PDFString, isName, nameOf, latin1,
  scanObjects, findAll, EOF_TOKEN,
} from './parser.js';
import {
  flateDecode, lzwDecode, asciiHexDecode, ascii85Decode, runLengthDecode,
  applyPredictor, IMAGE_FILTERS, FILTER_ALIASES,
} from './filters.js';
import { Decryptor } from './crypto.js';

export class PDFDocument {
  constructor(buf) {
    this.buf = buf;
    this.objects = new Map();     // "num_gen" -> parsed value
    this.byNum = new Map();       // num -> "num_gen"
    this.trailer = new Dict();
    this.decryptor = null;
    this.encrypted = false;
    this.encryptError = null;
    this.version = '';
    this.warnings = [];
    this.inObjStm = new Set();    // keys that came from an object stream (already decrypted)
  }

  static async load(buf, onProgress) {
    const doc = new PDFDocument(buf);
    const header = latin1(buf, 0, Math.min(1024, buf.length));
    const vm = header.match(/%PDF-(\d+\.\d+)/);
    doc.version = vm ? vm[1] : '';

    onProgress && onProgress('סורק אובייקטים…');
    const headers = scanObjects(buf);
    doc.rawHeaders = headers;

    // Parse each object body.
    for (const [key, info] of headers) {
      let value;
      try {
        const p = new Parser(buf, info.bodyStart);
        value = p.parseObject();
        if (value === EOF_TOKEN) value = null;
        if (value instanceof StreamObj) {
          value.ref = new Ref(info.num, info.gen);
          doc._fixStreamLength(value, headers);
        }
      } catch (e) {
        value = null;
        doc.warnings.push('אובייקט ' + info.num + ' לא נקרא: ' + e.message);
      }
      doc.objects.set(key, value);
      doc.byNum.set(info.num, key);
    }

    onProgress && onProgress('קורא trailer…');
    doc._loadTrailer();

    const enc = doc.trailer.get('Encrypt');
    if (enc) {
      doc.encrypted = true;
      try {
        const encDict = doc.resolve(enc);
        if (encDict instanceof Dict) {
          // The Encrypt dictionary itself is never encrypted.
          if (enc instanceof Ref) doc.encryptRefKey = enc.key;
          doc.decryptor = await Decryptor.create(encDict, doc.trailer.get('ID'), (o) => doc.resolve(o));
        }
      } catch (e) {
        doc.encryptError = e.message;
      }
    }

    onProgress && onProgress('מרחיב object streams…');
    await doc._expandObjectStreams();
    if (doc.decryptor) await doc._decryptMetaStrings();
    return doc;
  }

  // Strings are encrypted too. Only the few that we actually display are
  // decrypted here (file specifications and the Info dictionary), which keeps
  // this to a handful of async crypto calls instead of one per string.
  async _decryptMetaStrings() {
    const targets = [];
    for (const [key, value] of this.objects) {
      if (this.inObjStm.has(key)) continue;          // already in the clear
      const d = value instanceof StreamObj ? null : value;
      if (!(d instanceof Dict)) continue;
      const isFilespec = isName(d.get('Type'), 'Filespec') || (d.has('EF') && (d.has('F') || d.has('UF')));
      if (isFilespec) targets.push([key, d, ['F', 'UF', 'Desc', 'DOS', 'Unix', 'Mac']]);
    }
    const infoRef = this.trailer.get('Info');
    const info = this.dictOf(infoRef);
    if (info && infoRef instanceof Ref) {
      targets.push([infoRef.key, info, ['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer']]);
    }
    for (const [key, dict, keys] of targets) {
      const [num, gen] = key.split('_').map(Number);
      for (const k of keys) {
        const v = dict.get(k);
        if (!(v instanceof PDFString)) continue;
        try {
          const bytes = await this.decryptor.decrypt(v.bytes, num, gen);
          dict.set(k, new PDFString(bytes));
        } catch (e) { /* leave as-is */ }
      }
    }
  }

  _fixStreamLength(stream, headers) {
    const buf = this.buf;
    let len = stream.dict.get('Length');
    if (len instanceof Ref) {
      const info = headers.get(len.key) || headers.get(len.num + '_0');
      if (info) {
        const p = new Parser(buf, info.bodyStart);
        const v = p.parseObject();
        len = typeof v === 'number' ? v : null;
      } else len = null;
    }
    const verify = (l) => {
      if (typeof l !== 'number' || l < 0 || stream.start + l > buf.length) return false;
      let q = stream.start + l;
      let guard = 0;
      while (q < buf.length && guard++ < 4 && (buf[q] === 10 || buf[q] === 13 || buf[q] === 32 || buf[q] === 9)) q++;
      return latin1(buf, q, q + 9) === 'endstream';
    };
    if (verify(len)) { stream.length = len; return; }
    // Search for the next "endstream".
    const idx = indexOfSeq(buf, 'endstream', stream.start);
    if (idx >= 0) {
      let end = idx;
      if (end > stream.start && buf[end - 1] === 10) end--;
      if (end > stream.start && buf[end - 1] === 13) end--;
      stream.length = end - stream.start;
      if (typeof len === 'number' && len !== stream.length) {
        this.warnings.push('אורך סטרים שגוי באובייקט ' + stream.ref.num + ' (תוקן)');
      }
    } else {
      stream.length = Math.max(0, Math.min(typeof len === 'number' ? len : 0, buf.length - stream.start));
    }
  }

  _loadTrailer() {
    const merged = new Map();
    const take = (dict) => {
      if (!(dict instanceof Dict)) return;
      for (const k of ['Root', 'Encrypt', 'ID', 'Info']) {
        if (!merged.has(k) && dict.has(k)) merged.set(k, dict.get(k));
      }
    };
    // Newest trailers come last in the file; read them first.
    const positions = findAll(this.buf, 'trailer').reverse();
    for (const pos of positions) {
      try {
        const p = new Parser(this.buf, pos + 7);
        take(p.parseObject());
      } catch (e) { /* ignore */ }
    }
    // Cross-reference streams carry the same keys.
    for (const [, value] of this.objects) {
      if (value instanceof StreamObj && isName(value.dict.get('Type'), 'XRef')) take(value.dict);
    }
    if (!merged.has('Root')) {
      for (const [key, value] of this.objects) {
        const d = value instanceof StreamObj ? value.dict : value;
        if (d instanceof Dict && isName(d.get('Type'), 'Catalog')) {
          const [num, gen] = key.split('_').map(Number);
          merged.set('Root', new Ref(num, gen));
          break;
        }
      }
    }
    this.trailer = new Dict(merged);
  }

  async _expandObjectStreams() {
    const streams = [];
    for (const [key, value] of this.objects) {
      if (value instanceof StreamObj && isName(value.dict.get('Type'), 'ObjStm')) streams.push([key, value]);
    }
    for (const [, stm] of streams) {
      try {
        const { data } = await this.getStreamData(stm);
        const n = this.resolve(stm.dict.get('N')) || 0;
        const first = this.resolve(stm.dict.get('First')) || 0;
        const head = new Parser(data, 0);
        const pairs = [];
        for (let i = 0; i < n; i++) {
          const num = head.parseObject();
          const off = head.parseObject();
          if (typeof num !== 'number' || typeof off !== 'number') break;
          pairs.push([num, off]);
        }
        for (const [num, off] of pairs) {
          const key = num + '_0';
          if (this.objects.has(key)) continue; // a direct object wins
          try {
            const p = new Parser(data, first + off);
            let v = p.parseObject();
            if (v === EOF_TOKEN) v = null;
            this.objects.set(key, v);
            this.byNum.set(num, key);
            this.inObjStm.add(key);
          } catch (e) { /* skip */ }
        }
      } catch (e) {
        this.warnings.push('object stream לא נפרש: ' + e.message);
      }
    }
  }

  resolve(obj, depth = 0) {
    while (obj instanceof Ref && depth < 32) {
      const key = this.byNum.get(obj.num) || (obj.num + '_' + obj.gen);
      obj = this.objects.get(key);
      depth++;
    }
    return obj;
  }

  dictOf(obj) {
    const v = this.resolve(obj);
    if (v instanceof StreamObj) return v.dict;
    if (v instanceof Dict) return v;
    return null;
  }

  filterChain(dict) {
    let f = this.resolve(dict.get('Filter', 'F'));
    if (!f) return [];
    if (!Array.isArray(f)) f = [f];
    return f.filter((x) => this.resolve(x) instanceof Name)
      .map((x) => {
        const n = this.resolve(x).name;
        return FILTER_ALIASES[n] || n;
      });
  }

  decodeParmsList(dict, count) {
    let dp = this.resolve(dict.get('DecodeParms', 'DP'));
    if (!dp) return new Array(count).fill(null);
    if (!Array.isArray(dp)) dp = [dp];
    const out = [];
    for (let i = 0; i < count; i++) out.push(this.dictOf(dp[i]) || null);
    return out;
  }

  // Returns { data, remainingFilter, filters, decrypted }
  async getStreamData(stream, opts = {}) {
    let data = stream.raw;
    const num = stream.ref ? stream.ref.num : 0;
    const gen = stream.ref ? stream.ref.gen : 0;
    let decrypted = false;

    const key = num + '_' + gen;
    const isXRef = isName(stream.dict.get('Type'), 'XRef');
    const isMeta = isName(stream.dict.get('Type'), 'Metadata');
    const skipDecrypt = isXRef || this.inObjStm.has(key) ||
      (this.encryptRefKey && this.encryptRefKey === key) ||
      (isMeta && this.decryptor && !this.decryptor.encryptMetadata);

    if (this.decryptor && !skipDecrypt) {
      try {
        data = await this.decryptor.decrypt(data, num, gen);
        decrypted = true;
      } catch (e) {
        throw new Error('פענוח הצפנה נכשל: ' + e.message);
      }
    }

    const filters = this.filterChain(stream.dict);
    const parms = this.decodeParmsList(stream.dict, filters.length);
    let remainingFilter = null;

    for (let i = 0; i < filters.length; i++) {
      const name = filters[i];
      if (IMAGE_FILTERS.has(name)) { remainingFilter = name; break; }
      const parm = parms[i];
      try {
        switch (name) {
          case 'FlateDecode': data = await flateDecode(data); break;
          case 'LZWDecode': {
            const early = parm ? this.resolve(parm.get('EarlyChange')) : 1;
            data = lzwDecode(data, early === 0 ? 0 : 1);
            break;
          }
          case 'ASCIIHexDecode': data = asciiHexDecode(data); break;
          case 'ASCII85Decode': data = ascii85Decode(data); break;
          case 'RunLengthDecode': data = runLengthDecode(data); break;
          case 'Crypt': break;
          default:
            remainingFilter = name;
            i = filters.length;
            break;
        }
      } catch (e) {
        if (opts.tolerant) { remainingFilter = name; break; }
        throw e;
      }
      if (parm && !IMAGE_FILTERS.has(name)) {
        const pred = this.resolve(parm.get('Predictor')) || 1;
        if (pred > 1) {
          data = applyPredictor(
            data, pred,
            this.resolve(parm.get('Colors')) || 1,
            this.resolve(parm.get('BitsPerComponent')) || 8,
            this.resolve(parm.get('Columns')) || 1,
          );
        }
      }
    }
    return { data, remainingFilter, filters, decrypted };
  }

  async decryptString(str, num, gen) {
    if (!this.decryptor || !(str instanceof PDFString)) return str;
    try {
      const bytes = await this.decryptor.decrypt(str.bytes, num, gen);
      return new PDFString(bytes);
    } catch (e) { return str; }
  }

  get pageCount() {
    let n = 0;
    for (const [, v] of this.objects) {
      const d = v instanceof StreamObj ? null : v;
      if (d instanceof Dict && isName(d.get('Type'), 'Page')) n++;
    }
    if (n) return n;
    const root = this.dictOf(this.trailer.get('Root'));
    const pages = root && this.dictOf(root.get('Pages'));
    const c = pages && this.resolve(pages.get('Count'));
    return typeof c === 'number' ? c : 0;
  }
}

export function indexOfSeq(buf, str, from = 0) {
  const pat = [];
  for (let i = 0; i < str.length; i++) pat.push(str.charCodeAt(i));
  outer: for (let i = from; i + pat.length <= buf.length; i++) {
    for (let j = 0; j < pat.length; j++) if (buf[i + j] !== pat[j]) continue outer;
    return i;
  }
  return -1;
}
