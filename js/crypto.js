// Standard security handler (R2-R6). Only the empty user password is attempted,
// which covers the common "owner password / permissions only" case.
import { isName, PDFString, Name } from './parser.js';

/* ---------- MD5 ---------- */
const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
const MD5_K = new Int32Array(64);
for (let i = 0; i < 64; i++) MD5_K[i] = (Math.abs(Math.sin(i + 1)) * 4294967296) | 0;

export function md5(bytes) {
  const len = bytes.length;
  const withPad = ((len + 8) >> 6) + 1;
  const blocks = new Uint8Array(withPad * 64);
  blocks.set(bytes);
  blocks[len] = 0x80;
  const bitLen = len * 8;
  const dv = new DataView(blocks.buffer);
  dv.setUint32(withPad * 64 - 8, bitLen >>> 0, true);
  dv.setUint32(withPad * 64 - 4, Math.floor(bitLen / 4294967296), true);

  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Int32Array(16);
  for (let i = 0; i < withPad; i++) {
    for (let j = 0; j < 16; j++) M[j] = dv.getInt32(i * 64 + j * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let j = 0; j < 64; j++) {
      let F, g;
      if (j < 16) { F = (B & C) | (~B & D); g = j; }
      else if (j < 32) { F = (D & B) | (~D & C); g = (5 * j + 1) & 15; }
      else if (j < 48) { F = B ^ C ^ D; g = (3 * j + 5) & 15; }
      else { F = C ^ (B | ~D); g = (7 * j) & 15; }
      F = (F + A + MD5_K[j] + M[g]) | 0;
      A = D; D = C; C = B;
      const s = MD5_S[j];
      B = (B + ((F << s) | (F >>> (32 - s)))) | 0;
    }
    a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
  }
  const out = new Uint8Array(16);
  new DataView(out.buffer).setInt32(0, a0, true);
  new DataView(out.buffer).setInt32(4, b0, true);
  new DataView(out.buffer).setInt32(8, c0, true);
  new DataView(out.buffer).setInt32(12, d0, true);
  return out;
}

/* ---------- RC4 ---------- */
export function rc4(key, data) {
  const S = new Uint8Array(256);
  for (let i = 0; i < 256; i++) S[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + S[i] + key[i % key.length]) & 0xff;
    const t = S[i]; S[i] = S[j]; S[j] = t;
  }
  const out = new Uint8Array(data.length);
  let i = 0; j = 0;
  for (let k = 0; k < data.length; k++) {
    i = (i + 1) & 0xff;
    j = (j + S[i]) & 0xff;
    const t = S[i]; S[i] = S[j]; S[j] = t;
    out[k] = data[k] ^ S[(S[i] + S[j]) & 0xff];
  }
  return out;
}

/* ---------- AES helpers (WebCrypto) ---------- */
const subtle = globalThis.crypto.subtle;

async function importKey(raw, usages) {
  return subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, usages);
}

// CBC decrypt without PKCS#7 padding, by appending a synthetic valid padding block.
async function cbcDecryptNoPad(keyBytes, iv, ct) {
  if (ct.length === 0) return new Uint8Array(0);
  const key = await importKey(keyBytes, ['encrypt', 'decrypt']);
  const lastBlock = ct.subarray(ct.length - 16);
  const padBlock = new Uint8Array(await subtle.encrypt({ name: 'AES-CBC', iv: lastBlock }, key, new Uint8Array(0)));
  const full = new Uint8Array(ct.length + 16);
  full.set(ct); full.set(padBlock.subarray(0, 16), ct.length);
  const plain = new Uint8Array(await subtle.decrypt({ name: 'AES-CBC', iv }, key, full));
  return plain.subarray(0, ct.length);
}

async function cbcEncryptNoPad(keyBytes, iv, data) {
  const key = await importKey(keyBytes, ['encrypt']);
  const out = new Uint8Array(await subtle.encrypt({ name: 'AES-CBC', iv }, key, data));
  return out.subarray(0, data.length); // drop the appended padding block
}

async function aesCbcDecryptPadded(keyBytes, data) {
  if (data.length <= 16) return new Uint8Array(0);
  const iv = data.subarray(0, 16);
  let ct = data.subarray(16);
  const rem = ct.length % 16;
  if (rem) ct = ct.subarray(0, ct.length - rem);
  if (!ct.length) return new Uint8Array(0);
  const key = await importKey(keyBytes, ['encrypt', 'decrypt']);
  try {
    return new Uint8Array(await subtle.decrypt({ name: 'AES-CBC', iv }, key, ct));
  } catch (e) {
    // Bad/absent padding: fall back to no-pad decryption.
    return await cbcDecryptNoPad(keyBytes, iv, ct);
  }
}

async function sha(bits, data) {
  const algo = bits === 256 ? 'SHA-256' : bits === 384 ? 'SHA-384' : 'SHA-512';
  return new Uint8Array(await subtle.digest(algo, data));
}

function cat(...arrs) {
  let n = 0;
  for (const a of arrs) n += a.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}

// ISO 32000-2 algorithm 2.B hash (revision 6).
async function hash2B(password, salt, udata, revision) {
  let K = await sha(256, cat(password, salt, udata));
  if (revision === 5) return K;
  let i = 0;
  for (;;) {
    const seq = cat(password, K, udata);
    const K1 = new Uint8Array(seq.length * 64);
    for (let r = 0; r < 64; r++) K1.set(seq, r * seq.length);
    const E = await cbcEncryptNoPad(K.subarray(0, 16), K.subarray(16, 32), K1);
    let sum = 0;
    for (let k = 0; k < 16; k++) sum += E[k];
    const mod = sum % 3;
    K = await sha(mod === 0 ? 256 : mod === 1 ? 384 : 512, E);
    i++;
    if (i >= 64 && E[E.length - 1] <= i - 32) break;
    if (i > 500) break; // safety
  }
  return K.subarray(0, 32);
}

const PAD = new Uint8Array([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56,
  0xff, 0xfa, 0x01, 0x08, 0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80,
  0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a]);

export class Decryptor {
  constructor(opts) { Object.assign(this, opts); }

  static async create(encryptDict, idArray, resolve) {
    const d = encryptDict;
    const filter = resolve(d.get('Filter'));
    if (!isName(filter, 'Standard')) {
      throw new Error('מסמך מוצפן עם מנגנון לא נתמך: ' + (filter ? String(filter) : 'לא ידוע'));
    }
    const V = resolve(d.get('V')) || 0;
    const R = resolve(d.get('R')) || 2;
    const O = resolve(d.get('O'));
    const U = resolve(d.get('U'));
    const P = resolve(d.get('P')) | 0;
    const lengthBits = resolve(d.get('Length')) || 40;
    let encryptMetadata = resolve(d.get('EncryptMetadata'));
    if (encryptMetadata === undefined || encryptMetadata === null) encryptMetadata = true;

    const oBytes = O instanceof PDFString ? O.bytes : new Uint8Array(32);
    const uBytes = U instanceof PDFString ? U.bytes : new Uint8Array(32);

    let idBytes = new Uint8Array(0);
    const id0 = idArray && resolve(idArray[0]);
    if (id0 instanceof PDFString) idBytes = id0.bytes;

    // Which crypt filter applies to streams / strings
    let cfm = V >= 4 ? 'V2' : 'V2';
    if (V >= 4) {
      const CF = resolve(d.get('CF'));
      const stmF = resolve(d.get('StmF'));
      const fname = stmF instanceof Name ? stmF.name : 'Identity';
      if (fname === 'Identity') cfm = 'Identity';
      else if (CF) {
        const cf = resolve(CF.get(fname));
        if (cf) {
          const m = resolve(cf.get('CFM'));
          if (m instanceof Name) cfm = m.name;
        }
      }
    }

    let key;
    if (R >= 5) {
      const ue = resolve(d.get('UE'));
      const ueBytes = ue instanceof PDFString ? ue.bytes : new Uint8Array(32);
      const validationSalt = uBytes.subarray(32, 40);
      const keySalt = uBytes.subarray(40, 48);
      const pw = new Uint8Array(0); // empty user password
      const check = await hash2B(pw, validationSalt, new Uint8Array(0), R);
      let ok = true;
      for (let i = 0; i < 32; i++) if (check[i] !== uBytes[i]) { ok = false; break; }
      const intermediate = await hash2B(pw, keySalt, new Uint8Array(0), R);
      key = await cbcDecryptNoPad(intermediate, new Uint8Array(16), ueBytes.subarray(0, 32));
      if (!ok) {
        // Not the empty user password - still try the derived key.
        // eslint-disable-next-line no-console
        console.warn('user password check failed; attempting derived key');
      }
      cfm = cfm === 'Identity' ? 'Identity' : 'AESV3';
    } else {
      const n = R === 2 ? 5 : Math.max(5, Math.min(16, lengthBits >> 3));
      const pbuf = [PAD, oBytes.subarray(0, 32)];
      const pb = new Uint8Array(4);
      new DataView(pb.buffer).setInt32(0, P, true);
      pbuf.push(pb, idBytes);
      if (R >= 4 && !encryptMetadata) pbuf.push(new Uint8Array([0xff, 0xff, 0xff, 0xff]));
      let h = md5(cat(...pbuf));
      if (R >= 3) for (let i = 0; i < 50; i++) h = md5(h.subarray(0, n));
      key = h.subarray(0, n);
    }

    return new Decryptor({ key, cfm, R, V, encryptMetadata });
  }

  objectKey(num, gen, aes) {
    if (this.R >= 5) return this.key;
    const extra = aes ? new Uint8Array([0x73, 0x41, 0x6c, 0x54]) : new Uint8Array(0);
    const buf = new Uint8Array(this.key.length + 5 + extra.length);
    buf.set(this.key, 0);
    buf[this.key.length] = num & 0xff;
    buf[this.key.length + 1] = (num >> 8) & 0xff;
    buf[this.key.length + 2] = (num >> 16) & 0xff;
    buf[this.key.length + 3] = gen & 0xff;
    buf[this.key.length + 4] = (gen >> 8) & 0xff;
    buf.set(extra, this.key.length + 5);
    const h = md5(buf);
    return h.subarray(0, Math.min(this.key.length + 5, 16));
  }

  async decrypt(data, num, gen) {
    if (this.cfm === 'Identity') return data;
    if (this.cfm === 'AESV2' || this.cfm === 'AESV3') {
      const k = this.objectKey(num, gen, true);
      return await aesCbcDecryptPadded(k, data);
    }
    return rc4(this.objectKey(num, gen, false), data);
  }
}
