/* 流式 ZIP 写入器（Store 不压缩，支持 ZIP64）
 *
 * 目的：批量几十 G 时不再把所有成品堆在内存里。
 *   - 支持 File System Access API 时，边处理边写进用户选定的文件；
 *   - 不支持时退化成 Blob 分片（由浏览器管理，必要时落盘）。
 *
 * 完全按 ZIP 规范实现：本地头 / 中央目录 / EOCD，超过 4 GB 或
 * 条目数超过 65535 时自动写 ZIP64 记录。
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const d = date || new Date();
  const year = Math.max(1980, d.getFullYear());
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() / 2) & 0x1f);
  const day = (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { time: time & 0xffff, date: day & 0xffff };
}

const encoder = new TextEncoder();

function writeU16(buf, off, value) {
  buf[off] = value & 0xff;
  buf[off + 1] = (value >>> 8) & 0xff;
}
function writeU32(buf, off, value) {
  buf[off] = value & 0xff;
  buf[off + 1] = (value >>> 8) & 0xff;
  buf[off + 2] = (value >>> 16) & 0xff;
  buf[off + 3] = (value >>> 24) & 0xff;
}
function writeU64(buf, off, value) {
  const big = BigInt(value);
  for (let i = 0; i < 8; i += 1) {
    buf[off + i] = Number((big >> BigInt(i * 8)) & 0xffn);
  }
}

/**
 * @param {{write:(chunk:Uint8Array|Blob)=>Promise<any>, close:()=>Promise<any>}} sink
 * @param {{forceZip64?:boolean}} options
 */
export class ZipWriter {
  constructor(sink, options = {}) {
    this.sink = sink;
    this.offset = 0;
    this.entries = [];
    this.forceZip64 = !!options.forceZip64;
    // 批量转换会并发跑多个文件，而 ZIP 的偏移量必须严格串行推进
    this.chain = Promise.resolve();
  }

  async write(bytes) {
    this.offset += bytes.length;
    await this.sink.write(bytes);
  }

  /** 加入一个文件；内部串行化，保证多任务并发调用时偏移量不会写乱 */
  add(name, data, date) {
    const task = this.chain.then(() => this._add(name, data, date));
    this.chain = task.catch(() => {});
    return task;
  }

  async _add(name, data, date) {
    const safeName = String(name || 'file');
    const nameBytes = encoder.encode(safeName);
    const size = data.length;
    const crc = crc32(data);
    const zip64 = this.forceZip64 || size >= 0xffffffff || this.offset >= 0xffffffff;
    const startOffset = this.offset;
    const { time, date: dosDate } = dosDateTime(date);
    const flags = /[^\x00-\x7f]/.test(safeName) ? 0x0800 : 0; // bit 11 = UTF-8 名称

    const localExtra = zip64 ? 20 : 0;
    const local = new Uint8Array(30 + nameBytes.length + localExtra);
    writeU32(local, 0, 0x04034b50);
    writeU16(local, 4, zip64 ? 45 : 20);
    writeU16(local, 6, flags);
    writeU16(local, 8, 0);         // 存储，不压缩
    writeU16(local, 10, time);
    writeU16(local, 12, dosDate);
    writeU32(local, 14, crc);
    writeU32(local, 18, zip64 ? 0xffffffff : size);
    writeU32(local, 22, zip64 ? 0xffffffff : size);
    writeU16(local, 26, nameBytes.length);
    writeU16(local, 28, localExtra);
    local.set(nameBytes, 30);
    if (zip64) {
      writeU16(local, 30 + nameBytes.length, 0x0001);
      writeU16(local, 30 + nameBytes.length + 2, 16);
      writeU64(local, 30 + nameBytes.length + 4, size);
      writeU64(local, 30 + nameBytes.length + 12, size);
    }

    await this.write(local);
    await this.write(data);

    this.entries.push({ nameBytes, crc, size, flags, time, date: dosDate, offset: startOffset, zip64 });
    return size;
  }

  async close() {
    await this.chain; // 等所有正在写的条目落盘
    const centralParts = [];
    let centralSize = 0;

    for (const entry of this.entries) {
      const zip64 = this.forceZip64 || entry.zip64 || entry.size >= 0xffffffff || entry.offset >= 0xffffffff;
      const extraLen = zip64 ? 28 : 0;
      const head = new Uint8Array(46 + entry.nameBytes.length + extraLen);
      writeU32(head, 0, 0x02014b50);
      writeU16(head, 4, 45);           // version made by
      writeU16(head, 6, zip64 ? 45 : 20); // version needed
      writeU16(head, 8, entry.flags);
      writeU16(head, 10, 0);
      writeU16(head, 12, entry.time);
      writeU16(head, 14, entry.date);
      writeU32(head, 16, entry.crc);
      writeU32(head, 20, zip64 ? 0xffffffff : entry.size);
      writeU32(head, 24, zip64 ? 0xffffffff : entry.size);
      writeU16(head, 28, entry.nameBytes.length);
      writeU16(head, 30, extraLen);
      writeU16(head, 32, 0);
      writeU16(head, 34, 0);
      writeU16(head, 36, 0);
      writeU32(head, 38, 0);
      writeU32(head, 42, zip64 ? 0xffffffff : entry.offset);
      head.set(entry.nameBytes, 46);
      if (zip64) {
        let p = 46 + entry.nameBytes.length;
        writeU16(head, p, 0x0001);
        writeU16(head, p + 2, 24);
        writeU64(head, p + 4, entry.size);
        writeU64(head, p + 12, entry.size);
        writeU64(head, p + 20, entry.offset);
      }
      centralParts.push(head);
      centralSize += head.length;
    }

    const centralOffset = this.offset;
    for (const part of centralParts) await this.write(part);

    const needZip64 = this.forceZip64
      || this.entries.length >= 0xffff
      || centralOffset >= 0xffffffff
      || centralSize >= 0xffffffff;

    if (needZip64) {
      const eocd64 = new Uint8Array(56);
      writeU32(eocd64, 0, 0x06064b50);
      writeU64(eocd64, 4, 44);
      writeU16(eocd64, 12, 45);
      writeU16(eocd64, 14, 45);
      writeU32(eocd64, 16, 0);
      writeU32(eocd64, 20, 0);
      writeU64(eocd64, 24, this.entries.length);
      writeU64(eocd64, 32, this.entries.length);
      writeU64(eocd64, 40, centralSize);
      writeU64(eocd64, 48, centralOffset);
      await this.write(eocd64);

      const locator = new Uint8Array(20);
      writeU32(locator, 0, 0x07064b50);
      writeU32(locator, 4, 0);
      writeU64(locator, 8, centralOffset + centralSize);
      writeU32(locator, 16, 1);
      await this.write(locator);
    }

    const eocd = new Uint8Array(22);
    const entriesCount = Math.min(this.entries.length, 0xffff);
    writeU32(eocd, 0, 0x06054b50);
    writeU16(eocd, 4, 0);
    writeU16(eocd, 6, 0);
    writeU16(eocd, 8, needZip64 ? 0xffff : entriesCount);
    writeU16(eocd, 10, needZip64 ? 0xffff : entriesCount);
    writeU32(eocd, 12, needZip64 ? 0xffffffff : centralSize);
    writeU32(eocd, 16, needZip64 ? 0xffffffff : centralOffset);
    writeU16(eocd, 20, 0);
    await this.write(eocd);

    await this.sink.close();
    return { entries: this.entries.length, bytes: this.offset };
  }
}

/**
 * 选择输出目标：
 *   有 File System Access API 就边处理边写盘，否则退回 Blob 分片。
 *   必须在用户点击的同一个任务里调用（需要用户激活）。
 * @param {string} suggestedName
 * @param {'zip'|'rar'} format
 */
export async function pickArchiveTarget(suggestedName, format = 'zip') {
  const isRar = format === 'rar';
  const ext = isRar ? 'rar' : 'zip';
  const mime = isRar ? 'application/vnd.rar' : 'application/zip';
  const description = isRar ? 'RAR 压缩包' : 'ZIP 压缩包';

  if (typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function') {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName,
        types: [{ description, accept: { [mime]: ['.' + ext] } }],
      });
      const writable = await handle.createWritable();
      return {
        mode: 'file',
        sink: {
          write: (chunk) => writable.write(chunk),
          close: () => writable.close(),
        },
      };
    } catch (err) {
      if (err && err.name === 'AbortError') return null; // 用户取消
      // 其它错误（权限 / 不支持）继续走 Blob 方案
    }
  }

  const parts = [];
  return {
    mode: 'blob',
    parts,
    sink: {
      write: async (chunk) => { parts.push(new Blob([chunk])); },
      close: async () => {},
    },
    toBlob: () => new Blob(parts, { type: mime }),
  };
}

export async function pickZipTarget(suggestedName) {
  return pickArchiveTarget(suggestedName, 'zip');
}
