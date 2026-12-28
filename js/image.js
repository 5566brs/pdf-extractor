// Turns an image XObject into RGBA pixels for preview / PNG export.
// Large images are box-filtered straight from the packed samples, so a
// 23-megapixel scan never needs a 23-megapixel RGBA buffer.
import { Name, PDFString, StreamObj } from './parser.js';
import { ccittFaxDecode } from './ccitt.js';

export const MAX_PIXELS = 80e6; // refuse to decode beyond this

function csInfo(doc, cs, depth = 0) {
  cs = doc.resolve(cs);
  if (!cs || depth > 8) return { kind: 'gray', ncomp: 1 };
  if (cs instanceof Name) {
    switch (cs.name) {
      case 'DeviceGray': case 'CalGray': case 'G': return { kind: 'gray', ncomp: 1 };
      case 'DeviceRGB': case 'CalRGB': case 'RGB': return { kind: 'rgb', ncomp: 3 };
      case 'DeviceCMYK': case 'CMYK': return { kind: 'cmyk', ncomp: 4 };
      case 'Pattern': return { kind: 'gray', ncomp: 1 };
      default: return { kind: 'gray', ncomp: 1 };
    }
  }
  if (Array.isArray(cs) && cs.length) {
    const head = doc.resolve(cs[0]);
    const n = head instanceof Name ? head.name : '';
    if (n === 'ICCBased') {
      const s = doc.resolve(cs[1]);
      const N = s && s.dict ? doc.resolve(s.dict.get('N')) : 3;
      if (N === 4) return { kind: 'cmyk', ncomp: 4 };
      if (N === 1) return { kind: 'gray', ncomp: 1 };
      return { kind: 'rgb', ncomp: 3 };
    }
    if (n === 'Indexed' || n === 'I') {
      const base = csInfo(doc, cs[1], depth + 1);
      const hival = doc.resolve(cs[2]) || 0;
      let lookup = doc.resolve(cs[3]);
      let table = null;
      if (lookup instanceof PDFString) table = lookup.bytes;
      else if (lookup instanceof StreamObj) table = lookup.__decoded || null;
      return { kind: 'indexed', ncomp: 1, base, hival, table, lookupStream: lookup instanceof StreamObj ? lookup : null };
    }
    if (n === 'Separation') return { kind: 'sep', ncomp: 1 };
    if (n === 'DeviceN') {
      const names = doc.resolve(cs[1]);
      return { kind: 'sep', ncomp: Array.isArray(names) ? names.length : 1 };
    }
    if (n === 'CalRGB') return { kind: 'rgb', ncomp: 3 };
    if (n === 'CalGray') return { kind: 'gray', ncomp: 1 };
    if (n === 'Lab') return { kind: 'lab', ncomp: 3 };
    if (n === 'DeviceGray') return { kind: 'gray', ncomp: 1 };
    if (n === 'DeviceRGB') return { kind: 'rgb', ncomp: 3 };
    if (n === 'DeviceCMYK') return { kind: 'cmyk', ncomp: 4 };
    if (n === 'Pattern') return { kind: 'gray', ncomp: 1 };
  }
  return { kind: 'gray', ncomp: 1 };
}

// Reads packed samples of arbitrary bit depth, one row at a time.
function makeRowReader(data, width, ncomp, bpc) {
  const rowBytes = Math.ceil((width * ncomp * bpc) / 8);
  const max = (1 << bpc) - 1;
  return {
    rowBytes,
    max: bpc === 16 ? 255 : max,
    read(y, out) { // out: Int32Array(width*ncomp), raw sample values
      const off = y * rowBytes;
      if (bpc === 8) {
        for (let i = 0, n = width * ncomp; i < n; i++) out[i] = data[off + i] || 0;
      } else if (bpc === 16) {
        for (let i = 0, n = width * ncomp; i < n; i++) out[i] = data[off + i * 2] || 0; // high byte
      } else {
        let bit = 0;
        for (let i = 0, n = width * ncomp; i < n; i++) {
          let v = 0;
          for (let k = 0; k < bpc; k++) {
            const byte = data[off + (bit >> 3)] || 0;
            v = (v << 1) | ((byte >> (7 - (bit & 7))) & 1);
            bit++;
          }
          out[i] = v;
        }
      }
    },
  };
}

/**
 * Decode an image XObject into RGBA at (at most) maxDim on the long side.
 * Returns { width, height, srcWidth, srcHeight, rgba, note } or { error }.
 */
export async function decodeImage(doc, stream, maxDim = 512) {
  const dict = stream.dict;
  const width = doc.resolve(dict.get('Width', 'W')) | 0;
  const height = doc.resolve(dict.get('Height', 'H')) | 0;
  if (!width || !height) return { error: 'ממדים חסרים' };
  if (width * height > MAX_PIXELS) return { error: 'תמונה גדולה מדי לתצוגה (' + width + '×' + height + ')' };

  const isMask = doc.resolve(dict.get('ImageMask', 'IM')) === true;
  let bpc = doc.resolve(dict.get('BitsPerComponent', 'BPC')) || (isMask ? 1 : 8);
  if (isMask) bpc = 1;

  let { data, remainingFilter } = await doc.getStreamData(stream, { tolerant: true });

  // Encoded formats the browser can decode by itself.
  if (remainingFilter === 'DCTDecode' || remainingFilter === 'JPXDecode') {
    const mime = remainingFilter === 'DCTDecode' ? 'image/jpeg' : 'image/jp2';
    try {
      const bmp = await createImageBitmap(new Blob([data], { type: mime }));
      return {
        bitmap: bmp, width: bmp.width, height: bmp.height,
        srcWidth: width, srcHeight: height, encoded: remainingFilter, fullSize: true,
      };
    } catch (e) {
      return {
        error: remainingFilter === 'JPXDecode'
          ? 'JPEG 2000 - הדפדפן אינו יודע להציג; ניתן להוריד את הקובץ'
          : 'JPEG בפורמט שהדפדפן אינו תומך בו (כנראה CMYK)',
        srcWidth: width, srcHeight: height, encoded: remainingFilter,
      };
    }
  }
  if (remainingFilter === 'CCITTFaxDecode') {
    const chain = doc.filterChain(dict);
    const parms = doc.decodeParmsList(dict, chain.length)[chain.indexOf('CCITTFaxDecode')];
    const P = (k, dflt) => {
      const v = parms ? doc.resolve(parms.get(k)) : undefined;
      return v === undefined || v === null ? dflt : v;
    };
    try {
      const res = ccittFaxDecode(data, {
        columns: P('Columns', 1728), rows: P('Rows', height), k: P('K', 0),
        encodedByteAlign: P('EncodedByteAlign', false), blackIs1: P('BlackIs1', false),
      });
      data = res.data;
      remainingFilter = null;
      bpc = 1;
    } catch (e) {
      return { error: 'פענוח CCITT נכשל: ' + e.message, srcWidth: width, srcHeight: height, encoded: 'CCITTFaxDecode' };
    }
  }
  if (remainingFilter === 'JBIG2Decode') {
    return { error: 'JBIG2 אינו נתמך לתצוגה; ניתן להוריד את הנתונים', srcWidth: width, srcHeight: height, encoded: 'JBIG2Decode' };
  }
  if (remainingFilter) {
    return { error: 'מסנן לא נתמך: ' + remainingFilter, srcWidth: width, srcHeight: height, encoded: remainingFilter };
  }

  const cs = isMask ? { kind: 'mask', ncomp: 1 } : csInfo(doc, dict.get('ColorSpace', 'CS'));
  if (cs.kind === 'indexed' && !cs.table && cs.lookupStream) {
    try { cs.table = (await doc.getStreamData(cs.lookupStream, { tolerant: true })).data; }
    catch (e) { cs.table = new Uint8Array(0); }
  }
  const ncomp = cs.ncomp;

  let decode = doc.resolve(dict.get('Decode', 'D'));
  if (!Array.isArray(decode) || decode.length < ncomp * 2) decode = null;
  else decode = decode.map((v) => doc.resolve(v));

  const scale = Math.max(1, Math.ceil(Math.max(width, height) / maxDim));
  const outW = Math.max(1, Math.round(width / scale));
  const outH = Math.max(1, Math.round(height / scale));

  const reader = makeRowReader(data, width, ncomp, bpc);
  const needRows = Math.ceil(data.length / Math.max(1, reader.rowBytes));
  const usableRows = Math.min(height, Math.max(1, needRows));

  const acc = new Float64Array(outW * outH * 4);
  const cnt = new Uint32Array(outW * outH);
  const samples = new Int32Array(width * ncomp);
  const maxVal = bpc === 16 ? 255 : (1 << bpc) - 1;
  const rowRGBA = new Uint8ClampedArray(width * 4);

  const palette = cs.kind === 'indexed' ? (cs.table || new Uint8Array(0)) : null;
  const baseN = cs.kind === 'indexed' ? cs.base.ncomp : 0;
  const baseKind = cs.kind === 'indexed' ? cs.base.kind : '';

  for (let sy = 0; sy < usableRows; sy++) {
    reader.read(sy, samples);
    // --- samples -> RGBA for this row
    for (let x = 0; x < width; x++) {
      const si = x * ncomp;
      let r = 0, g = 0, b = 0, a = 255;
      if (cs.kind === 'mask') {
        let v = samples[si];
        if (decode && decode[0] === 1) v = 1 - v;
        // sample 0 paints, 1 is transparent
        r = g = b = 0;
        a = v === 0 ? 255 : 0;
      } else {
        let c0 = samples[si];
        if (cs.kind === 'indexed') {
          if (decode) {
            const dmin = decode[0], dmax = decode[1];
            c0 = Math.round(dmin + (c0 * (dmax - dmin)) / maxVal);
          }
          const pi = c0 * baseN;
          if (baseKind === 'rgb') { r = palette[pi] || 0; g = palette[pi + 1] || 0; b = palette[pi + 2] || 0; }
          else if (baseKind === 'cmyk') {
            const C = (palette[pi] || 0) / 255, M = (palette[pi + 1] || 0) / 255,
              Y = (palette[pi + 2] || 0) / 255, K = (palette[pi + 3] || 0) / 255;
            r = 255 * (1 - Math.min(1, C + K)); g = 255 * (1 - Math.min(1, M + K)); b = 255 * (1 - Math.min(1, Y + K));
          } else { r = g = b = palette[pi] || 0; }
        } else {
          const nf = (i) => {
            let v = samples[si + i] / maxVal;
            if (decode) { const lo = decode[i * 2], hi = decode[i * 2 + 1]; v = lo + v * (hi - lo); }
            return v;
          };
          if (cs.kind === 'gray') { const v = nf(0) * 255; r = g = b = v; }
          else if (cs.kind === 'rgb') { r = nf(0) * 255; g = nf(1) * 255; b = nf(2) * 255; }
          else if (cs.kind === 'cmyk') {
            const C = nf(0), M = nf(1), Y = nf(2), K = nf(3);
            r = 255 * (1 - Math.min(1, C + K)); g = 255 * (1 - Math.min(1, M + K)); b = 255 * (1 - Math.min(1, Y + K));
          } else if (cs.kind === 'sep') {
            let t = 0;
            for (let i = 0; i < ncomp; i++) t = Math.max(t, nf(i));
            r = g = b = 255 * (1 - t);
          } else if (cs.kind === 'lab') {
            const L = nf(0) * 100;
            const v = (L / 100) * 255; r = g = b = v;
          } else { const v = nf(0) * 255; r = g = b = v; }
        }
      }
      const o = x * 4;
      rowRGBA[o] = r; rowRGBA[o + 1] = g; rowRGBA[o + 2] = b; rowRGBA[o + 3] = a;
    }
    // --- box accumulate into the output grid
    const oy = Math.min(outH - 1, Math.floor((sy * outH) / height));
    for (let x = 0; x < width; x++) {
      const ox = Math.min(outW - 1, Math.floor((x * outW) / width));
      const o = (oy * outW + ox) * 4;
      const i = x * 4;
      acc[o] += rowRGBA[i]; acc[o + 1] += rowRGBA[i + 1];
      acc[o + 2] += rowRGBA[i + 2]; acc[o + 3] += rowRGBA[i + 3];
      cnt[oy * outW + ox]++;
    }
  }

  const rgba = new Uint8ClampedArray(outW * outH * 4);
  for (let i = 0; i < outW * outH; i++) {
    const n = cnt[i] || 1;
    rgba[i * 4] = acc[i * 4] / n;
    rgba[i * 4 + 1] = acc[i * 4 + 1] / n;
    rgba[i * 4 + 2] = acc[i * 4 + 2] / n;
    rgba[i * 4 + 3] = acc[i * 4 + 3] / n;
  }

  const result = {
    rgba, width: outW, height: outH, srcWidth: width, srcHeight: height,
    note: usableRows < height ? 'נתוני התמונה קטועים (' + usableRows + ' מתוך ' + height + ' שורות)' : null,
  };

  // Soft mask -> alpha channel
  const smaskRef = dict.get('SMask');
  const smask = smaskRef ? doc.resolve(smaskRef) : null;
  if (smask instanceof StreamObj) {
    try {
      const m = await decodeImage(doc, smask, Math.max(outW, outH));
      if (m && m.rgba) {
        for (let y = 0; y < outH; y++) {
          const my = Math.min(m.height - 1, Math.floor((y * m.height) / outH));
          for (let x = 0; x < outW; x++) {
            const mx = Math.min(m.width - 1, Math.floor((x * m.width) / outW));
            rgba[(y * outW + x) * 4 + 3] = m.rgba[(my * m.width + mx) * 4]; // grey level = alpha
          }
        }
        result.hasAlpha = true;
      }
    } catch (e) { /* preview without alpha */ }
  }
  return result;
}

export function rgbaToCanvas(res) {
  const c = document.createElement('canvas');
  c.width = res.width; c.height = res.height;
  const ctx = c.getContext('2d');
  if (res.bitmap) ctx.drawImage(res.bitmap, 0, 0);
  else ctx.putImageData(new ImageData(res.rgba, res.width, res.height), 0, 0);
  return c;
}
