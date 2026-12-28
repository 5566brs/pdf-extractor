// CCITT Group 3/4 fax decoder (ITU-T T.4 / T.6), as used by CCITTFaxDecode.
// Returns packed 1-bit-per-pixel rows following the PDF convention:
// 0 = black unless blackIs1 is set.

const WHITE_CODES = [
  [8,0x35,0],[6,0x07,1],[4,0x07,2],[4,0x08,3],[4,0x0B,4],[4,0x0C,5],[4,0x0E,6],[4,0x0F,7],
  [5,0x13,8],[5,0x14,9],[5,0x07,10],[5,0x08,11],[6,0x08,12],[6,0x03,13],[6,0x34,14],[6,0x35,15],
  [6,0x2A,16],[6,0x2B,17],[7,0x27,18],[7,0x0C,19],[7,0x08,20],[7,0x17,21],[7,0x03,22],[7,0x04,23],
  [7,0x28,24],[7,0x2B,25],[7,0x13,26],[7,0x24,27],[7,0x18,28],[8,0x02,29],[8,0x03,30],[8,0x1A,31],
  [8,0x1B,32],[8,0x12,33],[8,0x13,34],[8,0x14,35],[8,0x15,36],[8,0x16,37],[8,0x17,38],[8,0x28,39],
  [8,0x29,40],[8,0x2A,41],[8,0x2B,42],[8,0x2C,43],[8,0x2D,44],[8,0x04,45],[8,0x05,46],[8,0x0A,47],
  [8,0x0B,48],[8,0x52,49],[8,0x53,50],[8,0x54,51],[8,0x55,52],[8,0x24,53],[8,0x25,54],[8,0x58,55],
  [8,0x59,56],[8,0x5A,57],[8,0x5B,58],[8,0x4A,59],[8,0x4B,60],[8,0x32,61],[8,0x33,62],[8,0x34,63],
  [5,0x1B,64],[5,0x12,128],[6,0x17,192],[7,0x37,256],[8,0x36,320],[8,0x37,384],[8,0x64,448],[8,0x65,512],
  [8,0x68,576],[8,0x67,640],[9,0xCC,704],[9,0xCD,768],[9,0xD2,832],[9,0xD3,896],[9,0xD4,960],[9,0xD5,1024],
  [9,0xD6,1088],[9,0xD7,1152],[9,0xD8,1216],[9,0xD9,1280],[9,0xDA,1344],[9,0xDB,1408],[9,0x98,1472],
  [9,0x99,1536],[9,0x9A,1600],[6,0x18,1664],[9,0x9B,1728],
];

const BLACK_CODES = [
  [10,0x37,0],[3,0x02,1],[2,0x03,2],[2,0x02,3],[3,0x03,4],[4,0x03,5],[4,0x02,6],[5,0x03,7],
  [6,0x05,8],[6,0x04,9],[7,0x04,10],[7,0x05,11],[7,0x07,12],[8,0x04,13],[8,0x07,14],[9,0x18,15],
  [10,0x17,16],[10,0x18,17],[10,0x08,18],[11,0x67,19],[11,0x68,20],[11,0x6C,21],[11,0x37,22],[11,0x28,23],
  [11,0x17,24],[11,0x18,25],[12,0xCA,26],[12,0xCB,27],[12,0xCC,28],[12,0xCD,29],[12,0x68,30],[12,0x69,31],
  [12,0x6A,32],[12,0x6B,33],[12,0xD2,34],[12,0xD3,35],[12,0xD4,36],[12,0xD5,37],[12,0xD6,38],[12,0xD7,39],
  [12,0x6C,40],[12,0x6D,41],[12,0xDA,42],[12,0xDB,43],[12,0x54,44],[12,0x55,45],[12,0x56,46],[12,0x57,47],
  [12,0x64,48],[12,0x65,49],[12,0x52,50],[12,0x53,51],[12,0x24,52],[12,0x37,53],[12,0x38,54],[12,0x27,55],
  [12,0x28,56],[12,0x58,57],[12,0x59,58],[12,0x2B,59],[12,0x2C,60],[12,0x5A,61],[12,0x66,62],[12,0x67,63],
  [10,0x0F,64],[12,0xC8,128],[12,0xC9,192],[12,0x5B,256],[12,0x33,320],[12,0x34,384],[12,0x35,448],
  [13,0x6C,512],[13,0x6D,576],[13,0x4A,640],[13,0x4B,704],[13,0x4C,768],[13,0x4D,832],[13,0x72,896],
  [13,0x73,960],[13,0x74,1024],[13,0x75,1088],[13,0x76,1152],[13,0x77,1216],[13,0x52,1280],[13,0x53,1344],
  [13,0x54,1408],[13,0x55,1472],[13,0x5A,1536],[13,0x5B,1600],[13,0x64,1664],[13,0x65,1728],
];

// Extended make-up codes, shared by both colours.
const EXT_CODES = [
  [11,0x08,1792],[11,0x0C,1856],[11,0x0D,1920],[12,0x12,1984],[12,0x13,2048],[12,0x14,2112],
  [12,0x15,2176],[12,0x16,2240],[12,0x17,2304],[12,0x1C,2368],[12,0x1D,2432],[12,0x1E,2496],[12,0x1F,2560],
];

function buildTree(codes) {
  const root = {};
  for (const [len, code, run] of codes) {
    let node = root;
    for (let i = len - 1; i >= 0; i--) {
      const bit = (code >> i) & 1;
      if (i === 0) node[bit] = { run };
      else { node[bit] = node[bit] || {}; node = node[bit]; }
    }
  }
  return root;
}
const WHITE_TREE = buildTree(WHITE_CODES.concat(EXT_CODES));
const BLACK_TREE = buildTree(BLACK_CODES.concat(EXT_CODES));

class BitReader {
  constructor(data) { this.data = data; this.pos = 0; this.bit = 0; }
  read1() {
    if (this.pos >= this.data.length) return -1;
    const v = (this.data[this.pos] >> (7 - this.bit)) & 1;
    if (++this.bit === 8) { this.bit = 0; this.pos++; }
    return v;
  }
  peek(n) {
    const savePos = this.pos, saveBit = this.bit;
    let v = 0;
    for (let i = 0; i < n; i++) {
      const b = this.read1();
      v = (v << 1) | (b < 0 ? 0 : b);
    }
    this.pos = savePos; this.bit = saveBit;
    return v;
  }
  skip(n) { for (let i = 0; i < n; i++) this.read1(); }
  align() { if (this.bit) { this.bit = 0; this.pos++; } }
  get eof() { return this.pos >= this.data.length; }
}

function readRun(reader, white) {
  let total = 0;
  for (;;) {
    let node = white ? WHITE_TREE : BLACK_TREE;
    let depth = 0;
    while (node && node.run === undefined) {
      const b = reader.read1();
      if (b < 0) return total > 0 ? total : -1;
      node = node[b];
      if (++depth > 14) return -1;
    }
    if (!node) return -1;
    total += node.run;
    if (node.run < 64) return total;      // terminating code
    if (node.run >= 64 && node.run % 64 === 0) continue; // make-up: another code follows
    return total;
  }
}

function skipEOL(reader) {
  // EOL is 000000000001, optionally preceded by fill bits.
  let skipped = false;
  for (;;) {
    if (reader.peek(12) === 1) { reader.skip(12); skipped = true; continue; }
    break;
  }
  return skipped;
}

export function ccittFaxDecode(data, params) {
  const columns = params.columns || 1728;
  const rows = params.rows || 0;
  const K = params.k || 0;
  const byteAlign = !!params.encodedByteAlign;
  const blackIs1 = !!params.blackIs1;

  const rowBytes = (columns + 7) >> 3;
  const out = [];
  const reader = new BitReader(data);

  let ref = [columns, columns];
  let rowCount = 0;
  const maxRows = rows > 0 ? rows : 1 << 20;

  while (rowCount < maxRows && !reader.eof) {
    if (byteAlign && K >= 0) reader.align();
    skipEOL(reader);
    if (reader.eof) break;

    let is2D = K < 0;
    if (K > 0) {
      const b = reader.read1();
      if (b < 0) break;
      is2D = b === 0;
    }

    const cur = [];
    let a0 = -1;
    let color = 0; // 0 = white
    let guard = 0;

    while (a0 < columns) {
      if (guard++ > columns * 4) break;

      if (!is2D) {
        const run = readRun(reader, color === 0);
        if (run < 0) { a0 = columns; break; }
        const start = a0 < 0 ? 0 : a0;
        const a1 = Math.min(start + run, columns);
        cur.push(a1);
        a0 = a1;
        color ^= 1;
        continue;
      }

      // locate b1/b2 on the reference line
      let i = 0;
      while (i < ref.length && ref[i] <= a0) i++;
      // b1 must have the opposite colour of the current colour:
      // transitions at even indices turn black, odd indices turn white.
      while (i < ref.length && (i & 1) !== (color === 0 ? 0 : 1)) i++;
      const b1 = i < ref.length ? ref[i] : columns;
      const b2 = i + 1 < ref.length ? ref[i + 1] : columns;

      // decode the mode code
      let mode = null;
      if (reader.peek(1) === 1) { reader.skip(1); mode = 'V0'; }
      else if (reader.peek(3) === 0b011) { reader.skip(3); mode = 'VR1'; }
      else if (reader.peek(3) === 0b010) { reader.skip(3); mode = 'VL1'; }
      else if (reader.peek(3) === 0b001) { reader.skip(3); mode = 'H'; }
      else if (reader.peek(4) === 0b0001) { reader.skip(4); mode = 'P'; }
      else if (reader.peek(6) === 0b000011) { reader.skip(6); mode = 'VR2'; }
      else if (reader.peek(6) === 0b000010) { reader.skip(6); mode = 'VL2'; }
      else if (reader.peek(7) === 0b0000011) { reader.skip(7); mode = 'VR3'; }
      else if (reader.peek(7) === 0b0000010) { reader.skip(7); mode = 'VL3'; }
      else { a0 = columns; break; } // EOL / EOFB / corrupt

      if (mode === 'P') {
        a0 = b2;
        continue;
      }
      if (mode === 'H') {
        const start = a0 < 0 ? 0 : a0;
        const r1 = readRun(reader, color === 0);
        if (r1 < 0) { a0 = columns; break; }
        const r2 = readRun(reader, color !== 0);
        if (r2 < 0) { a0 = columns; break; }
        const a1 = Math.min(start + r1, columns);
        const a2 = Math.min(a1 + r2, columns);
        cur.push(a1, a2);
        a0 = a2;
        continue;
      }
      const delta = { V0: 0, VR1: 1, VR2: 2, VR3: 3, VL1: -1, VL2: -2, VL3: -3 }[mode];
      const a1 = Math.max(0, Math.min(b1 + delta, columns));
      cur.push(a1);
      a0 = a1;
      color ^= 1;
    }

    // paint the row: starts white, flips at every transition
    const row = new Uint8Array(rowBytes);
    let pos = 0, c = 0;
    for (const t of cur) {
      const end = Math.min(t, columns);
      if (c) for (let x = pos; x < end; x++) row[x >> 3] |= 0x80 >> (x & 7);
      pos = end; c ^= 1;
      if (pos >= columns) break;
    }
    if (c && pos < columns) for (let x = pos; x < columns; x++) row[x >> 3] |= 0x80 >> (x & 7);

    out.push(row);
    rowCount++;
    ref = cur.length ? cur.concat([columns, columns]) : [columns, columns];

    if (byteAlign && K < 0) reader.align();
    if (rows <= 0 && reader.eof) break;
  }

  const result = new Uint8Array(out.length * rowBytes);
  out.forEach((r, i) => result.set(r, i * rowBytes));
  // Internally 1 = black; PDF expects 0 = black unless BlackIs1.
  if (!blackIs1) for (let i = 0; i < result.length; i++) result[i] = ~result[i] & 0xff;
  return { data: result, rows: out.length };
}
