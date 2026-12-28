// Best-effort text recovery from a content stream.
//
// This is deliberately labelled as an estimate in the UI. Three things limit it:
//   1. A font without a usable /ToUnicode CMap cannot be mapped back to text at all.
//   2. Many Hebrew producers store glyphs in visual order, so the byte order is
//      the reverse of the reading order - hence the direction toggle.
//   3. Reading order comes from the order of the drawing operators, not from a
//      real layout analysis, so columns and tables may interleave.
import { Parser, StreamObj, Dict, Name, PDFString, isName } from './parser.js';

const keywordOf = (v) => (v instanceof Name && v.name.startsWith('__kw_')) ? v.name.slice(5) : null;
const beInt = (b) => { let v = 0; for (const x of b) v = (v << 8) | x; return v >>> 0; };

function utf16be(b) {
  if (b.length === 1) return String.fromCharCode(b[0]);
  let s = '';
  for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i] << 8) | b[i + 1]);
  return s;
}

export function parseToUnicode(bytes) {
  const map = new Map();
  let codeBytes = 1;
  const p = new Parser(bytes, 0);
  let guard = 0;
  while (p.pos < bytes.length && guard++ < 400000) {
    let v;
    try { v = p.parseObject(); } catch (e) { break; }
    const kw = keywordOf(v);
    if (!kw) continue;
    if (kw === 'begincodespacerange') {
      for (;;) {
        const a = p.parseObject();
        if (a === undefined || keywordOf(a) === 'endcodespacerange') break;
        if (a instanceof PDFString && a.bytes.length) codeBytes = Math.max(codeBytes, a.bytes.length);
        if (p.pos >= bytes.length) break;
      }
    } else if (kw === 'beginbfchar') {
      for (;;) {
        const src = p.parseObject();
        if (src === undefined || keywordOf(src) === 'endbfchar') break;
        const dst = p.parseObject();
        if (src instanceof PDFString && dst instanceof PDFString) map.set(beInt(src.bytes), utf16be(dst.bytes));
        if (p.pos >= bytes.length) break;
      }
    } else if (kw === 'beginbfrange') {
      for (;;) {
        const lo = p.parseObject();
        if (lo === undefined || keywordOf(lo) === 'endbfrange') break;
        const hi = p.parseObject();
        const dst = p.parseObject();
        if (!(lo instanceof PDFString) || !(hi instanceof PDFString)) break;
        const a = beInt(lo.bytes), b = beInt(hi.bytes);
        const span = Math.min(b - a, 65535);
        if (Array.isArray(dst)) {
          for (let i = 0; i <= span && i < dst.length; i++) {
            if (dst[i] instanceof PDFString) map.set(a + i, utf16be(dst[i].bytes));
          }
        } else if (dst instanceof PDFString) {
          const base = beInt(dst.bytes);
          for (let i = 0; i <= span; i++) {
            map.set(a + i, dst.bytes.length > 2 ? utf16be(dst.bytes) : String.fromCodePoint(base + i));
          }
        }
        if (p.pos >= bytes.length) break;
      }
    }
  }
  return { map, codeBytes };
}

// /Resources may be inherited from an ancestor /Pages node.
export function inheritedResources(doc, pageDict, depth = 0) {
  if (!(pageDict instanceof Dict) || depth > 32) return null;
  const own = doc.dictOf(pageDict.get('Resources'));
  if (own) return own;
  const parent = doc.dictOf(pageDict.get('Parent'));
  return parent ? inheritedResources(doc, parent, depth + 1) : null;
}

async function fontMapFor(doc, fontDict, cache) {
  const tuRef = fontDict.get('ToUnicode');
  const st = doc.resolve(tuRef);
  const isType0 = isName(doc.resolve(fontDict.get('Subtype')), 'Type0');
  if (!(st instanceof StreamObj)) return { map: new Map(), codeBytes: isType0 ? 2 : 1, has: false };
  const key = st.ref ? st.ref.key : null;
  if (key && cache.has(key)) return cache.get(key);
  let info;
  try {
    const { data } = await doc.getStreamData(st, { tolerant: true });
    info = { ...parseToUnicode(data), has: true };
    if (isType0) info.codeBytes = Math.max(2, info.codeBytes);
  } catch (e) {
    info = { map: new Map(), codeBytes: isType0 ? 2 : 1, has: false };
  }
  if (key) cache.set(key, info);
  return info;
}

export async function buildFontMaps(doc, resources, cache = new Map()) {
  const out = new Map();
  const fonts = resources && doc.dictOf(resources.get('Font'));
  if (!fonts) return out;
  for (const name of fonts.keys()) {
    const fd = doc.dictOf(fonts.get(name));
    if (fd) out.set(name, await fontMapFor(doc, fd, cache));
  }
  return out;
}

const MIRROR = { '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<' };
const LTR_RUN = /[A-Za-z0-9@._\-+/\\:=&%#]/;

// Visual order -> reading order: reverse the line, then put runs of Latin text
// and numbers back the right way round.
export function flipLine(line) {
  const chars = [...line].reverse().map((c) => MIRROR[c] || c);
  const out = [];
  let i = 0;
  while (i < chars.length) {
    if (LTR_RUN.test(chars[i])) {
      let j = i;
      while (j < chars.length && LTR_RUN.test(chars[j])) j++;
      const run = chars.slice(i, j).reverse();
      // keep trailing spaces outside the run stable
      out.push(...run);
      i = j;
    } else {
      out.push(chars[i]);
      i++;
    }
  }
  return out.join('');
}

export function flipVisualOrder(text) {
  return text.split('\n').map(flipLine).join('\n');
}

export function hasRTL(text) {
  return /[\u0590-\u05FF\u0600-\u06FF\u0700-\u074F]/.test(text);
}

// Some Hebrew fonts carry a /ToUnicode CMap that maps each byte to the Latin-1
// character of the same value instead of to Hebrew, so "משנה" arrives as "îùðä".
// In Windows-1255 the letters alef..tav sit at 0xE0..0xFA, which is exactly the
// U+00E0..U+00FA range those maps produce.
const CP1255_LETTERS = /[\u00E0-\u00FA]/;
const REAL_HEBREW = /[\u05D0-\u05EA]/;

export function hasCp1255Artifacts(text) { return CP1255_LETTERS.test(text); }

// Only assume the misencoding when the same text also contains genuine Hebrew,
// so real Latin-1 accents (à, ç, è) are left alone.
export function looksMisencodedHebrew(text) {
  return CP1255_LETTERS.test(text) && REAL_HEBREW.test(text);
}

export function fixCp1255(text) {
  return text.replace(/[\u00E0-\u00FA]/g,
    (c) => String.fromCharCode(c.charCodeAt(0) - 0x00E0 + 0x05D0));
}

/**
 * Walk the text-showing operators of a content stream.
 * Returns { text, glyphs, unmapped, fontsWithoutToUnicode }.
 */
export async function extractText(doc, data, resources, cache) {
  const fonts = await buildFontMaps(doc, resources, cache);
  const p = new Parser(data, 0);
  let operands = [];
  let font = null;
  let out = '';
  let glyphs = 0, unmapped = 0, lastY = null;
  const missingFonts = new Set();

  const show = (str) => {
    if (!(str instanceof PDFString)) return;
    const cb = font ? font.codeBytes : 1;
    const bytes = str.bytes;
    for (let i = 0; i + cb <= bytes.length; i += cb) {
      let code = 0;
      for (let k = 0; k < cb; k++) code = (code << 8) | bytes[i + k];
      glyphs++;
      if (font && font.map.has(code)) out += font.map.get(code);
      else {
        unmapped++;
        // A simple font with no CMap is often plain Latin-1 already.
        out += cb === 1 && code >= 32 && code < 127 ? String.fromCharCode(code) : '\uFFFD';
      }
    }
  };

  let guard = 0;
  while (p.pos < data.length && guard++ < 2000000) {
    let v;
    try { v = p.parseObject(); } catch (e) { break; }
    const kw = keywordOf(v);
    if (!kw) {
      operands.push(v);
      if (operands.length > 16) operands.shift();
      continue;
    }
    switch (kw) {
      case 'Tf': {
        const nm = operands[operands.length - 2];
        if (nm instanceof Name) {
          font = fonts.get(nm.name) || null;
          if (!font || !font.has) missingFonts.add(nm.name);
        }
        break;
      }
      case 'Tj': show(operands[operands.length - 1]); break;
      case "'": out += '\n'; show(operands[operands.length - 1]); break;
      case '"': out += '\n'; show(operands[operands.length - 1]); break;
      case 'TJ': {
        const arr = operands[operands.length - 1];
        if (Array.isArray(arr)) {
          for (const e of arr) {
            if (e instanceof PDFString) show(e);
            else if (typeof e === 'number' && e < -180) out += ' ';
          }
        }
        break;
      }
      case 'Td': case 'TD': {
        const y = operands[operands.length - 1];
        if (typeof y === 'number' && y !== 0) out += '\n';
        break;
      }
      case 'T*': out += '\n'; break;
      case 'Tm': {
        const y = operands[operands.length - 1];
        if (typeof y === 'number') {
          if (lastY !== null && Math.abs(y - lastY) > 0.5) out += '\n';
          lastY = y;
        }
        break;
      }
      case 'ET': out += '\n'; break;
      default: break;
    }
    operands = [];
  }

  return {
    text: out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(),
    glyphs, unmapped,
    fontsWithoutToUnicode: [...missingFonts],
  };
}
