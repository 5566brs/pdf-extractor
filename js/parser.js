// Minimal PDF object model + tokenizer/parser.
// Works directly on a Uint8Array of the whole file.

export const WS = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) WS[c] = 1;

export const DELIM = new Uint8Array(256);
for (const c of [0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]) DELIM[c] = 1;

export function latin1(buf, start, end) {
  let s = '';
  const CH = 0x1000;
  for (let i = start; i < end; i += CH) {
    s += String.fromCharCode.apply(null, buf.subarray(i, Math.min(i + CH, end)));
  }
  return s;
}

export class Name {
  constructor(name) { this.name = name; }
  toString() { return '/' + this.name; }
}
const nameCache = new Map();
export function nameOf(n) {
  let v = nameCache.get(n);
  if (!v) { v = new Name(n); nameCache.set(n, v); }
  return v;
}
export function isName(o, n) {
  return o instanceof Name && (n === undefined || o.name === n);
}

export class Ref {
  constructor(num, gen) { this.num = num; this.gen = gen; }
  get key() { return this.num + '_' + this.gen; }
  toString() { return this.num + ' ' + this.gen + ' R'; }
}

export class PDFString {
  constructor(bytes) { this.bytes = bytes; }
  // PDF text string: UTF-16BE with BOM, UTF-8 with BOM (PDF 2.0), else PDFDocEncoding ~ latin1
  toText() {
    const b = this.bytes;
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
      let s = '';
      for (let i = 2; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i] << 8) | b[i + 1]);
      return s;
    }
    if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
      return new TextDecoder('utf-8').decode(b.subarray(3));
    }
    return latin1(b, 0, b.length);
  }
}

export class Dict {
  constructor(map) { this.map = map || new Map(); }
  get(...keys) {
    for (const k of keys) if (this.map.has(k)) return this.map.get(k);
    return undefined;
  }
  has(k) { return this.map.has(k); }
  set(k, v) { this.map.set(k, v); }
  keys() { return [...this.map.keys()]; }
}

export class StreamObj {
  constructor(dict, buf, start, length) {
    this.dict = dict;
    this.buf = buf;
    this.start = start;
    this.length = length;      // raw (still encoded) byte length
    this.ref = null;           // filled in by the document loader
  }
  get raw() { return this.buf.subarray(this.start, this.start + this.length); }
}

const END_ARRAY = Symbol(']');
const END_DICT = Symbol('>>');
export const EOF_TOKEN = Symbol('eof');
export { END_ARRAY, END_DICT };

export class Parser {
  constructor(buf, pos = 0) { this.buf = buf; this.pos = pos; }

  skipWS() {
    const b = this.buf;
    while (this.pos < b.length) {
      const c = b[this.pos];
      if (WS[c]) { this.pos++; continue; }
      if (c === 0x25) { // % comment
        while (this.pos < b.length && b[this.pos] !== 10 && b[this.pos] !== 13) this.pos++;
        continue;
      }
      break;
    }
  }

  readKeyword() {
    const b = this.buf;
    const s = this.pos;
    while (this.pos < b.length && !WS[b[this.pos]] && !DELIM[b[this.pos]]) this.pos++;
    return latin1(b, s, this.pos);
  }

  parseName() {
    const b = this.buf;
    this.pos++; // '/'
    let s = '';
    while (this.pos < b.length && !WS[b[this.pos]] && !DELIM[b[this.pos]]) {
      let c = b[this.pos++];
      if (c === 0x23 && this.pos + 1 < b.length) {
        const hex = parseInt(latin1(b, this.pos, this.pos + 2), 16);
        if (!isNaN(hex)) { c = hex; this.pos += 2; }
      }
      s += String.fromCharCode(c);
    }
    return nameOf(s);
  }

  parseLiteralString() {
    const b = this.buf;
    this.pos++; // '('
    const out = [];
    let depth = 1;
    while (this.pos < b.length) {
      let c = b[this.pos++];
      if (c === 0x5c) { // backslash
        const e = b[this.pos++];
        switch (e) {
          case 0x6e: out.push(10); break;
          case 0x72: out.push(13); break;
          case 0x74: out.push(9); break;
          case 0x62: out.push(8); break;
          case 0x66: out.push(12); break;
          case 0x28: out.push(0x28); break;
          case 0x29: out.push(0x29); break;
          case 0x5c: out.push(0x5c); break;
          case 13: if (b[this.pos] === 10) this.pos++; break; // line continuation
          case 10: break;
          default:
            if (e >= 0x30 && e <= 0x37) { // octal
              let v = e - 0x30;
              for (let k = 0; k < 2; k++) {
                const d = b[this.pos];
                if (d >= 0x30 && d <= 0x37) { v = v * 8 + (d - 0x30); this.pos++; } else break;
              }
              out.push(v & 0xff);
            } else if (e !== undefined) out.push(e);
        }
        continue;
      }
      if (c === 0x28) { depth++; out.push(c); continue; }
      if (c === 0x29) { depth--; if (depth === 0) break; out.push(c); continue; }
      out.push(c);
    }
    return new PDFString(new Uint8Array(out));
  }

  parseHexString() {
    const b = this.buf;
    this.pos++; // '<'
    const out = [];
    let digits = '';
    while (this.pos < b.length) {
      const c = b[this.pos++];
      if (c === 0x3e) break;
      const ch = String.fromCharCode(c);
      if (/[0-9a-fA-F]/.test(ch)) {
        digits += ch;
        if (digits.length === 2) { out.push(parseInt(digits, 16)); digits = ''; }
      }
    }
    if (digits.length === 1) out.push(parseInt(digits + '0', 16));
    return new PDFString(new Uint8Array(out));
  }

  parseArray() {
    this.pos++; // '['
    const arr = [];
    for (;;) {
      const v = this.parseObject();
      if (v === END_ARRAY || v === EOF_TOKEN) break;
      if (v === END_DICT) continue;
      arr.push(v);
    }
    return arr;
  }

  parseDict() {
    this.pos += 2; // '<<'
    const map = new Map();
    for (;;) {
      this.skipWS();
      if (this.pos >= this.buf.length) break;
      if (this.buf[this.pos] === 0x3e && this.buf[this.pos + 1] === 0x3e) { this.pos += 2; break; }
      if (this.buf[this.pos] !== 0x2f) {
        // junk inside dict: try to resync
        const v = this.parseObject();
        if (v === END_DICT || v === EOF_TOKEN) break;
        continue;
      }
      const key = this.parseName().name;
      const val = this.parseObject();
      if (val === END_DICT || val === EOF_TOKEN) { map.set(key, null); break; }
      if (val === END_ARRAY) continue;
      map.set(key, val);
    }
    const dict = new Dict(map);

    // stream?
    const save = this.pos;
    this.skipWS();
    if (latin1(this.buf, this.pos, this.pos + 6) === 'stream') {
      this.pos += 6;
      if (this.buf[this.pos] === 13) this.pos++;
      if (this.buf[this.pos] === 10) this.pos++;
      return new StreamObj(dict, this.buf, this.pos, -1); // length resolved later
    }
    this.pos = save;
    return dict;
  }

  parseObject() {
    this.skipWS();
    const b = this.buf;
    if (this.pos >= b.length) return EOF_TOKEN;
    const c = b[this.pos];

    if (c === 0x2f) return this.parseName();
    if (c === 0x28) return this.parseLiteralString();
    if (c === 0x5b) return this.parseArray();
    if (c === 0x5d) { this.pos++; return END_ARRAY; }
    if (c === 0x3c) {
      if (b[this.pos + 1] === 0x3c) return this.parseDict();
      return this.parseHexString();
    }
    if (c === 0x3e) {
      if (b[this.pos + 1] === 0x3e) { this.pos += 2; return END_DICT; }
      this.pos++; return null;
    }
    if (c === 0x7b || c === 0x7d) { this.pos++; return null; } // PostScript calculator braces

    if ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e) {
      const s = this.pos;
      this.pos++;
      while (this.pos < b.length) {
        const d = b[this.pos];
        if ((d >= 0x30 && d <= 0x39) || d === 0x2e || d === 0x2d || d === 0x2b || d === 0x45 || d === 0x65) this.pos++;
        else break;
      }
      const txt = latin1(b, s, this.pos);
      const num = parseFloat(txt.replace(/(\d)-.*$/, '$1')) || (txt === '-' || txt === '.' ? 0 : parseFloat(txt));
      const value = isNaN(num) ? 0 : num;

      // Possible "num gen R" reference
      if (Number.isInteger(value) && value >= 0 && !/[.eE]/.test(txt)) {
        const save = this.pos;
        this.skipWS();
        const s2 = this.pos;
        while (this.pos < b.length && b[this.pos] >= 0x30 && b[this.pos] <= 0x39) this.pos++;
        if (this.pos > s2) {
          const gen = parseInt(latin1(b, s2, this.pos), 10);
          this.skipWS();
          if (b[this.pos] === 0x52 && (this.pos + 1 >= b.length || WS[b[this.pos + 1]] || DELIM[b[this.pos + 1]])) {
            this.pos++;
            return new Ref(value, gen);
          }
        }
        this.pos = save;
      }
      return value;
    }

    const kw = this.readKeyword();
    if (kw === 'true') return true;
    if (kw === 'false') return false;
    if (kw === 'null') return null;
    if (kw === '') { this.pos++; return null; } // unknown delimiter, skip
    return nameOf('__kw_' + kw); // keyword like endobj / startxref
  }
}

// Brute-force scan for "N G obj" headers. Robust against damaged xref tables.
export function scanObjects(buf) {
  const found = new Map();
  const n = buf.length;
  for (let i = 0; i + 2 < n; i++) {
    if (buf[i] !== 0x6f || buf[i + 1] !== 0x62 || buf[i + 2] !== 0x6a) continue; // 'obj'
    const after = i + 3 < n ? buf[i + 3] : 32;
    if (!WS[after] && !DELIM[after]) continue;
    let p = i - 1;
    if (p < 0 || !WS[buf[p]]) continue;
    while (p >= 0 && WS[buf[p]]) p--;
    const genEnd = p;
    while (p >= 0 && buf[p] >= 0x30 && buf[p] <= 0x39) p--;
    if (p === genEnd) continue;
    const gen = parseInt(latin1(buf, p + 1, genEnd + 1), 10);
    if (!WS[buf[p]]) continue;
    while (p >= 0 && WS[buf[p]]) p--;
    const numEnd = p;
    while (p >= 0 && buf[p] >= 0x30 && buf[p] <= 0x39) p--;
    if (p === numEnd) continue;
    const num = parseInt(latin1(buf, p + 1, numEnd + 1), 10);
    if (p >= 0 && !WS[buf[p]] && !DELIM[buf[p]]) continue;
    // later definitions win (incremental updates)
    found.set(num + '_' + gen, { num, gen, offset: p + 1, bodyStart: i + 3 });
  }
  return found;
}

export function findAll(buf, needle) {
  const pat = [];
  for (let i = 0; i < needle.length; i++) pat.push(needle.charCodeAt(i));
  const out = [];
  outer: for (let i = 0; i + pat.length <= buf.length; i++) {
    for (let j = 0; j < pat.length; j++) if (buf[i + j] !== pat[j]) continue outer;
    out.push(i);
  }
  return out;
}
