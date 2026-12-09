/* 流式 RAR5 写入器（仅存储，100% 原样，不压缩）
 *
 * 浏览器里没有 RAR 压缩算法（RAR 是专有格式），但 RAR5 规范是公开的，
 * 存储模式（method 0）只需要写头 + 原样字节，WinRAR / 7-Zip / unrar 都能正常解。
 *
 * 和 ZipWriter 保持同一套接口：new RarWriter(sink) → add(name, bytes) → close()
 */

import { crc32 } from './zip-stream.js';

const encoder = new TextEncoder();

/* 变长整数：低 7 位一字节，最高位表示「后面还有」 */
function vint(value) {
  const out = [];
  let n = Math.max(0, Math.floor(value));
  for (;;) {
    let byte = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) byte |= 0x80;
    out.push(byte);
    if (!n) break;
  }
  return new Uint8Array(out);
}

function u32le(value) {
  return new Uint8Array([
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 24) & 0xff,
  ]);
}

function cat(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** 一个 RAR5 头：CRC32(4) + 头长度 + 类型 + 标志 + 其余字段 */
function block(type, flags, fields) {
  const body = cat([vint(type), vint(flags), ...fields]);
  const size = vint(body.length);
  const crcInput = cat([size, body]);
  return cat([u32le(crc32(crcInput)), crcInput]);
}

export class RarWriter {
  constructor(sink) {
    this.sink = sink;
    this.offset = 0;
    this.count = 0;
    this.headerWritten = false;
    this.chain = Promise.resolve();
  }

  async write(bytes) {
    this.offset += bytes.length;
    await this.sink.write(bytes);
  }

  async ensureHeader() {
    if (this.headerWritten) return;
    this.headerWritten = true;
    // RAR5 签名
    await this.write(new Uint8Array([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]));
    // 主档头：类型 1，标志 0，档案标志 0
    await this.write(block(1, 0, [vint(0)]));
  }

  add(name, data, date) {
    const task = this.chain.then(() => this._add(name, data, date));
    this.chain = task.catch(() => {});
    return task;
  }

  async _add(name, data, date) {
    await this.ensureHeader();

    const nameBytes = encoder.encode(String(name || 'file'));
    const size = data.length;
    const crc = crc32(data);
    const when = date instanceof Date ? date : new Date();
    const mtime = Math.max(0, Math.floor(when.getTime() / 1000));

    const HEAD_FLAG_DATA = 0x0002;   // 头部后面紧跟数据区
    const FILE_FLAG_MTIME = 0x0002;  // 时间用 Unix 秒
    const FILE_FLAG_CRC = 0x0004;    // 带 CRC32
    const fileFlags = FILE_FLAG_MTIME | FILE_FLAG_CRC;

    const header = block(2, HEAD_FLAG_DATA, [
      vint(size),                 // 数据区大小（存储模式 = 原大小）
      vint(fileFlags),
      vint(size),                 // 解包后大小
      vint(0x20),                 // 属性：ARCHIVE
      u32le(mtime),
      u32le(crc),
      vint(18 << 10),             // 压缩信息：版本 0、存储（method 0）、字典 256 KB
      vint(0),                    // HOST_OS：0 = Windows
      vint(nameBytes.length),
      nameBytes,
    ]);

    await this.write(header);
    await this.write(data);
    this.count += 1;
    return size;
  }

  async close() {
    await this.chain;
    if (!this.headerWritten) await this.ensureHeader();
    // 结束块：类型 5，标志 0，结束标志 0
    await this.write(block(5, 0, [vint(0)]));
    if (this.sink.close) await this.sink.close();
    return { entries: this.count, bytes: this.offset };
  }
}