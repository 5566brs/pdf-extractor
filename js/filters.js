// Stream filters. Flate uses the browser's DecompressionStream (no dependency).

async function pipeInflate(bytes, format) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  let err = null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
  } catch (e) {
    err = e; // truncated/corrupt tail - keep whatever decoded cleanly
  }
  if (!total && err) throw err;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

export async function flateDecode(bytes) {
  // Skip leading whitespace some writers emit before the zlib header.
  let start = 0;
  while (start < bytes.length && (bytes[start] === 10 || bytes[start] === 13 || bytes[start] === 32 || bytes[start] === 9)) start++;
  const body = start ? bytes.subarray(start) : bytes;
  const attempts = [[body, 'deflate'], [body, 'deflate-raw']];
  if (body.length > 1) attempts.push([body.subarray(1), 'deflate-raw']);
  let firstErr = null;
  for (const [data, fmt] of attempts) {
    try { return await pipeInflate(data, fmt); }
    catch (e) { firstErr = firstErr || e; }
  }
  throw new Error('FlateDecode failed: ' + (firstErr && firstErr.message));
}

export function lzwDecode(input, earlyChange = 1) {
  const out = [];
  const dict = [];
  const reset = () => {
    dict.length = 0;
    for (let i = 0; i < 256; i++) dict.push([i]);
    dict.push(null, null); // 256 = clear, 257 = EOD
  };
  reset();
  let codeWidth = 9;
  let prev = null;
  let bitBuf = 0, bitCount = 0, pos = 0;

  for (;;) {
    while (bitCount < codeWidth) {
      if (pos >= input.length) { bitCount = -1; break; }
      bitBuf = (bitBuf << 8) | input[pos++];
      bitCount += 8;
    }
    if (bitCount < 0) break;
    const code = (bitBuf >> (bitCount - codeWidth)) & ((1 << codeWidth) - 1);
    bitCount -= codeWidth;

    if (code === 256) { reset(); codeWidth = 9; prev = null; continue; }
    if (code === 257) break;

    let entry;
    if (code < dict.length && dict[code]) entry = dict[code];
    else if (prev) entry = prev.concat(prev[0]);
    else break;

    for (const b of entry) out.push(b);
    if (prev) dict.push(prev.concat(entry[0]));
    prev = entry;

    const limit = dict.length + (earlyChange ? 1 : 0);
    if (limit >= 512 && codeWidth === 9) codeWidth = 10;
    else if (limit >= 1024 && codeWidth === 10) codeWidth = 11;
    else if (limit >= 2048 && codeWidth === 11) codeWidth = 12;
  }
  return new Uint8Array(out);
}

export function asciiHexDecode(input) {
  const out = [];
  let digits = '';
  for (let i = 0; i < input.length; i++) {
    const ch = String.fromCharCode(input[i]);
    if (ch === '>') break;
    if (!/[0-9a-fA-F]/.test(ch)) continue;
    digits += ch;
    if (digits.length === 2) { out.push(parseInt(digits, 16)); digits = ''; }
  }
  if (digits.length === 1) out.push(parseInt(digits + '0', 16));
  return new Uint8Array(out);
}

export function ascii85Decode(input) {
  const out = [];
  let tuple = [];
  let i = 0;
  if (input[0] === 0x3c && input[1] === 0x7e) i = 2; // <~
  for (; i < input.length; i++) {
    const c = input[i];
    if (c === 0x7e) break; // ~>
    if (c === 32 || c === 10 || c === 13 || c === 9 || c === 0 || c === 12) continue;
    if (c === 0x7a && tuple.length === 0) { out.push(0, 0, 0, 0); continue; } // 'z'
    if (c < 0x21 || c > 0x75) continue;
    tuple.push(c - 0x21);
    if (tuple.length === 5) {
      let v = 0;
      for (const t of tuple) v = v * 85 + t;
      out.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
      tuple = [];
    }
  }
  if (tuple.length > 1) {
    const n = tuple.length;
    for (let k = n; k < 5; k++) tuple.push(84);
    let v = 0;
    for (const t of tuple) v = v * 85 + t;
    const bytes = [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
    for (let k = 0; k < n - 1; k++) out.push(bytes[k]);
  }
  return new Uint8Array(out);
}

export function runLengthDecode(input) {
  const out = [];
  let i = 0;
  while (i < input.length) {
    const n = input[i++];
    if (n === 128) break;
    if (n < 128) {
      for (let k = 0; k <= n && i < input.length; k++) out.push(input[i++]);
    } else {
      const b = input[i++];
      for (let k = 0; k < 257 - n; k++) out.push(b);
    }
  }
  return new Uint8Array(out);
}

// PNG (10-15) and TIFF (2) predictors, used by xref/object streams and images.
export function applyPredictor(data, predictor, colors, bpc, columns) {
  if (!predictor || predictor <= 1) return data;
  const bpp = Math.ceil((colors * bpc) / 8);
  const rowLen = Math.ceil((colors * bpc * columns) / 8);

  if (predictor === 2) {
    if (bpc === 8) {
      const rows = Math.floor(data.length / rowLen);
      for (let r = 0; r < rows; r++) {
        const off = r * rowLen;
        for (let i = colors; i < rowLen; i++) data[off + i] = (data[off + i] + data[off + i - colors]) & 0xff;
      }
    }
    return data;
  }

  const nRows = Math.floor(data.length / (rowLen + 1));
  const out = new Uint8Array(nRows * rowLen);
  let prevRow = new Uint8Array(rowLen);
  for (let r = 0; r < nRows; r++) {
    const ft = data[r * (rowLen + 1)];
    const src = data.subarray(r * (rowLen + 1) + 1, r * (rowLen + 1) + 1 + rowLen);
    const row = out.subarray(r * rowLen, (r + 1) * rowLen);
    row.set(src);
    switch (ft) {
      case 0: break;
      case 1:
        for (let i = bpp; i < rowLen; i++) row[i] = (row[i] + row[i - bpp]) & 0xff;
        break;
      case 2:
        for (let i = 0; i < rowLen; i++) row[i] = (row[i] + prevRow[i]) & 0xff;
        break;
      case 3:
        for (let i = 0; i < rowLen; i++) {
          const left = i >= bpp ? row[i - bpp] : 0;
          row[i] = (row[i] + ((left + prevRow[i]) >> 1)) & 0xff;
        }
        break;
      case 4:
        for (let i = 0; i < rowLen; i++) {
          const a = i >= bpp ? row[i - bpp] : 0;
          const b = prevRow[i];
          const c = i >= bpp ? prevRow[i - bpp] : 0;
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          const pred = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
          row[i] = (row[i] + pred) & 0xff;
        }
        break;
      default: break;
    }
    prevRow = row;
  }
  return out;
}

// Filters that produce an encoded image rather than raw bytes - left untouched.
export const IMAGE_FILTERS = new Set(['DCTDecode', 'DCT', 'JPXDecode', 'JBIG2Decode', 'CCITTFaxDecode', 'CCF']);

export const FILTER_ALIASES = {
  Fl: 'FlateDecode', LZW: 'LZWDecode', AHx: 'ASCIIHexDecode',
  A85: 'ASCII85Decode', RL: 'RunLengthDecode', CCF: 'CCITTFaxDecode', DCT: 'DCTDecode',
};
