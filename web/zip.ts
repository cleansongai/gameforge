// A small, uncompressed .zip writer for "Download project".
const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (const x of b) c = TABLE[(c ^ x) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function zip(files: Map<string, string>): Blob {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [], central: Uint8Array[] = [];
  let offset = 0;
  for (const [name, text] of files) {
    const n = enc.encode(name), d = enc.encode(text), crc = crc32(d);
    const head = (sig: number, extra: number) => {
      const v = new DataView(new ArrayBuffer(extra));
      v.setUint32(0, sig, true);
      const o = sig === 0x04034b50 ? 4 : 6; // the central record has one more version field
      if (o === 6) v.setUint16(4, 20, true);
      v.setUint16(o, 20, true);
      v.setUint16(o + 2, 0x0800, true); // UTF-8 names
      v.setUint16(o + 8, 0x21, true); // 1980-01-01
      v.setUint32(o + 10, crc, true);
      v.setUint32(o + 14, d.length, true);
      v.setUint32(o + 18, d.length, true);
      v.setUint16(o + 22, n.length, true);
      return v;
    };
    const c = head(0x02014b50, 46);
    c.setUint32(42, offset, true);
    central.push(new Uint8Array(c.buffer), n);
    parts.push(new Uint8Array(head(0x04034b50, 30).buffer), n, d);
    offset += 30 + n.length + d.length;
  }
  const size = central.reduce((s, x) => s + x.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.size, true);
  end.setUint16(10, files.size, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)] as BlobPart[], { type: "application/zip" });
}
