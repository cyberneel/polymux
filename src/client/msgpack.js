// Just enough MessagePack for Neovim's RPC (src/client/nvim.js): encode what the browser sends
// (arrays, maps, strings, ints, bools), and a streaming decoder for what nvim sends back, since a
// redraw can span several websocket frames.
// ponytail: hand-rolled over a dependency; swap in @msgpack/msgpack if it ever needs more of the spec.

const te = new TextEncoder();
const td = new TextDecoder();

export function encode(v) {
  const out = [];
  enc(v, out);
  return Uint8Array.from(out);
}

function be(out, n, bytes) { for (let i = bytes - 1; i >= 0; i--) out.push((n / 2 ** (8 * i)) & 0xff); }

function enc(v, out) {
  if (v == null) out.push(0xc0);
  else if (v === false) out.push(0xc2);
  else if (v === true) out.push(0xc3);
  else if (typeof v === 'number') {
    if (Number.isInteger(v) && v >= 0 && v <= 0xffffffff) {
      if (v < 0x80) out.push(v);
      else if (v < 0x100) out.push(0xcc, v);
      else if (v < 0x10000) { out.push(0xcd); be(out, v, 2); }
      else { out.push(0xce); be(out, v, 4); }
    } else if (Number.isInteger(v) && v >= -0x80000000 && v < 0) {
      if (v >= -32) out.push(v & 0xff);
      else if (v >= -128) out.push(0xd0, v & 0xff);
      else if (v >= -32768) { out.push(0xd1); be(out, v & 0xffff, 2); }
      else { out.push(0xd2); be(out, v >>> 0, 4); }
    } else {
      const b = new Uint8Array(8);
      new DataView(b.buffer).setFloat64(0, v);
      out.push(0xcb, ...b);
    }
  } else if (typeof v === 'string') {
    const b = te.encode(v), n = b.length;
    if (n < 32) out.push(0xa0 | n);
    else if (n < 0x100) out.push(0xd9, n);
    else if (n < 0x10000) { out.push(0xda); be(out, n, 2); }
    else { out.push(0xdb); be(out, n, 4); }
    for (const x of b) out.push(x);
  } else if (v instanceof Uint8Array) {
    const n = v.length;
    if (n < 0x100) out.push(0xc4, n);
    else if (n < 0x10000) { out.push(0xc5); be(out, n, 2); }
    else { out.push(0xc6); be(out, n, 4); }
    for (const x of v) out.push(x);
  } else if (Array.isArray(v)) {
    const n = v.length;
    if (n < 16) out.push(0x90 | n);
    else if (n < 0x10000) { out.push(0xdc); be(out, n, 2); }
    else { out.push(0xdd); be(out, n, 4); }
    for (const x of v) enc(x, out);
  } else {
    const keys = Object.keys(v), n = keys.length;
    if (n < 16) out.push(0x80 | n);
    else { out.push(0xde); be(out, n, 2); }
    for (const k of keys) { enc(k, out); enc(v[k], out); }
  }
}

const MORE = Symbol('more'); // thrown when the buffer ends mid-value

// Feed it chunks; push() returns every value completed so far and keeps the partial tail.
export class Decoder {
  constructor() { this.buf = new Uint8Array(0); this.pos = 0; }

  push(chunk) {
    const rest = this.buf.subarray(this.pos);
    let b = chunk;
    if (rest.length) { b = new Uint8Array(rest.length + chunk.length); b.set(rest); b.set(chunk, rest.length); }
    this.buf = b;
    this.pos = 0;
    this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const out = [];
    while (this.pos < b.length) {
      const start = this.pos;
      try { out.push(this.read()); } catch (e) { if (e !== MORE) throw e; this.pos = start; break; }
    }
    return out;
  }

  need(n) { if (this.pos + n > this.buf.length) throw MORE; const p = this.pos; this.pos += n; return p; }
  u8() { return this.buf[this.need(1)]; }
  u16() { return this.dv.getUint16(this.need(2)); }
  u32() { return this.dv.getUint32(this.need(4)); }

  str(n) {
    const p = this.need(n), b = this.buf;
    if (n < 16) { // short strings are most of a redraw (one per cell): skip TextDecoder when ASCII
      let s = '';
      for (let i = p; i < p + n; i++) { if (b[i] > 0x7f) return td.decode(b.subarray(p, p + n)); s += String.fromCharCode(b[i]); }
      return s;
    }
    return td.decode(b.subarray(p, p + n));
  }
  bin(n) { const p = this.need(n); return this.buf.slice(p, p + n); }
  ext(n) { const type = this.dv.getInt8(this.need(1)); return { type, data: this.bin(n) }; }
  arr(n) { const a = new Array(n); for (let i = 0; i < n; i++) a[i] = this.read(); return a; }
  map(n) { const o = {}; for (let i = 0; i < n; i++) { const k = this.read(); o[k] = this.read(); } return o; }

  read() {
    const t = this.u8(), dv = this.dv;
    if (t < 0x80) return t;
    if (t < 0x90) return this.map(t & 0x0f);
    if (t < 0xa0) return this.arr(t & 0x0f);
    if (t < 0xc0) return this.str(t & 0x1f);
    if (t >= 0xe0) return t - 0x100;
    switch (t) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xc4: return this.bin(this.u8());
      case 0xc5: return this.bin(this.u16());
      case 0xc6: return this.bin(this.u32());
      case 0xc7: return this.ext(this.u8());
      case 0xc8: return this.ext(this.u16());
      case 0xc9: return this.ext(this.u32());
      case 0xca: return dv.getFloat32(this.need(4));
      case 0xcb: return dv.getFloat64(this.need(8));
      case 0xcc: return this.u8();
      case 0xcd: return this.u16();
      case 0xce: return this.u32();
      case 0xcf: return Number(dv.getBigUint64(this.need(8)));
      case 0xd0: return dv.getInt8(this.need(1));
      case 0xd1: return dv.getInt16(this.need(2));
      case 0xd2: return dv.getInt32(this.need(4));
      case 0xd3: return Number(dv.getBigInt64(this.need(8)));
      case 0xd4: return this.ext(1);
      case 0xd5: return this.ext(2);
      case 0xd6: return this.ext(4);
      case 0xd7: return this.ext(8);
      case 0xd8: return this.ext(16);
      case 0xd9: return this.str(this.u8());
      case 0xda: return this.str(this.u16());
      case 0xdb: return this.str(this.u32());
      case 0xdc: return this.arr(this.u16());
      case 0xdd: return this.arr(this.u32());
      case 0xde: return this.map(this.u16());
      case 0xdf: return this.map(this.u32());
    }
    throw new Error(`msgpack: bad type byte 0x${t.toString(16)}`);
  }
}
