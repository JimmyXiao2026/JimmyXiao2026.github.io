/* 音频标签读写：FLAC / MP3(ID3v2) / OGG(Vorbis comment) / WAV(ID3 块)
 *
 * 只做音频转换用得上的字段：标题、艺术家、专辑、封面。
 * 写 FLAC 时会保留原有 STREAMINFO 与音频帧，只替换注释块和图片块。
 */

const utf8 = new TextEncoder();
const utf8d = new TextDecoder('utf-8');

/* ------------------------------------------------------------------ 工具 */

function readU32BE(b, o) {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}
function readU24BE(b, o) {
  return (b[o] << 16) | (b[o + 1] << 8) | b[o + 2];
}
function readU32LE(b, o) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}
function writeU32BE(b, o, v) {
  b[o] = (v >>> 24) & 0xff;
  b[o + 1] = (v >>> 16) & 0xff;
  b[o + 2] = (v >>> 8) & 0xff;
  b[o + 3] = v & 0xff;
}
function writeU32LE(b, o, v) {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
}
function ascii(b, o, n) {
  return String.fromCharCode(...b.subarray(o, o + n));
}
function concat(parts) {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

/* ------------------------------------------------------------------ 指纹 */

export function sniffFormat(bytes, name = '') {
  if (!bytes || bytes.length < 12) return '';
  if (ascii(bytes, 0, 4) === 'fLaC') return 'flac';
  if (ascii(bytes, 0, 4) === 'OggS') return 'ogg';
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WAVE') return 'wav';
  if (ascii(bytes, 0, 3) === 'ID3') return 'mp3';
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'mp3';
  if (ascii(bytes, 4, 4) === 'ftyp') return 'm4a';
  const ext = (name || '').split('.').pop().toLowerCase();
  if (['flac', 'mp3', 'ogg', 'oga', 'opus', 'wav', 'm4a', 'aac'].includes(ext)) return ext;
  return '';
}

/* ------------------------------------------------------------------ 读标签 */

function decodeText(b) {
  // 去掉结尾的 NUL
  let end = b.length;
  while (end > 0 && b[end - 1] === 0) end -= 1;
  return utf8d.decode(b.subarray(0, end)).trim();
}

function readFlacPictureBlock(data) {
  const view = data;
  let o = 0;
  const type = readU32BE(view, o); o += 4;
  const mimeLen = readU32BE(view, o); o += 4;
  const mime = ascii(view, o, mimeLen); o += mimeLen;
  const descLen = readU32BE(view, o); o += 4 + descLen;
  const width = readU32BE(view, o); o += 4;
  const height = readU32BE(view, o); o += 4;
  const depth = readU32BE(view, o); o += 4;
  o += 4; // colors
  const dataLen = readU32BE(view, o); o += 4;
  if (!dataLen || o + dataLen > view.length) return null;
  return { type, mime: mime || 'image/jpeg', width, height, depth, bytes: view.slice(o, o + dataLen) };
}

function parseVorbisComments(data) {
  const out = {};
  const all = {};
  let o = 0;
  if (o + 4 > data.length) return { tags: out, comments: [], all };
  const vendorLen = readU32LE(data, o); o += 4 + vendorLen;
  if (o + 4 > data.length) return { tags: out, comments: [], all };
  const count = readU32LE(data, o); o += 4;
  const comments = [];
  for (let i = 0; i < count && o + 4 <= data.length; i += 1) {
    const len = readU32LE(data, o); o += 4;
    if (o + len > data.length) break;
    const text = utf8d.decode(data.subarray(o, o + len));
    o += len;
    comments.push(text);
    const eq = text.indexOf('=');
    if (eq > 0) {
      const key = text.slice(0, eq).toUpperCase();
      const value = text.slice(eq + 1);
      if (!out[key]) out[key] = value;
      (all[key] = all[key] || []).push(value);
    }
  }
  return { tags: out, comments, all };
}

function readFlacTags(bytes) {
  let o = 4;
  const result = {
    tags: {}, comments: [], kv: {}, picture: null, pictures: [],
    sampleRate: 0, channels: 0, bits: 0, lossless: true,
  };
  while (o + 4 <= bytes.length) {
    const header = bytes[o];
    const type = header & 0x7f;
    const last = (header & 0x80) !== 0;
    const len = readU24BE(bytes, o + 1);
    const data = bytes.subarray(o + 4, o + 4 + len);
    if (type === 0 && data.length >= 18) {
      const b = data;
      const rate = (b[10] << 12) | (b[11] << 4) | (b[12] >> 4);
      result.sampleRate = rate;
      result.channels = ((b[12] >> 1) & 0x07) + 1;
      result.bits = (((b[12] & 0x01) << 4) | (b[13] >> 4)) + 1;
    } else if (type === 4) {
      const parsed = parseVorbisComments(data);
      result.tags = parsed.tags || {};
      result.comments = parsed.comments || [];
      result.kv = normalizeKv(parsed.all);
    } else if (type === 6) {
      const pic = readFlacPictureBlock(data);
      if (pic) result.pictures.push(pic);
    }
    o += 4 + len;
    if (last) break;
  }
  result.picture = result.pictures.find((p) => p.type === 3) || result.pictures[0] || null;
  return result;
}

function syncsafe(b, o) {
  return ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
}

function readId3FrameText(data) {
  if (!data.length) return '';
  const enc = data[0];
  const body = data.subarray(1);
  if (enc === 0) return decodeText(body).replace(/\0/g, ' ').trim();
  if (enc === 1 || enc === 2) {
    // UTF-16 with BOM
    try {
      return new TextDecoder(enc === 1 ? 'utf-16' : 'utf-16le').decode(body).replace(/\0/g, ' ').trim();
    } catch {
      return '';
    }
  }
  return decodeText(body).replace(/\0/g, ' ').trim();
}

/* ID3 文本帧 ↔ 通用字段名，跨容器转换时用来搬运 */
const ID3_TO_KV = {
  TIT2: 'TITLE', TPE1: 'ARTIST', TALB: 'ALBUM', TPE2: 'ALBUMARTIST',
  TCOM: 'COMPOSER', TCON: 'GENRE', TDRC: 'DATE', TYER: 'DATE', TRCK: 'TRACKNUMBER',
  TPOS: 'DISCNUMBER', TCOP: 'COPYRIGHT', TPUB: 'ORGANIZATION', TBPM: 'BPM',
  TSRC: 'ISRC', TLAN: 'LANGUAGE', TPE3: 'CONDUCTOR', TEXT: 'LYRICIST',
  TIT1: 'GROUPING', TIT3: 'SUBTITLE', TMOO: 'MOOD', TENC: 'ENCODEDBY',
  TSSE: 'ENCODERSETTINGS', TKEY: 'KEY', TPE4: 'REMIXER', TOPE: 'ORIGINALARTIST',
};

/* MP4 ilst 原子 ↔ 通用字段名 */
const MP4_TO_KV = {
  '\u00a9nam': 'TITLE', '\u00a9ART': 'ARTIST', '\u00a9alb': 'ALBUM', aART: 'ALBUMARTIST',
  '\u00a9gen': 'GENRE', '\u00a9day': 'DATE', '\u00a9cmt': 'COMMENT', '\u00a9wrt': 'COMPOSER',
  '\u00a9too': 'ENCODEDBY', '\u00a9lyr': 'LYRICS', trkn: 'TRACKNUMBER', disk: 'DISCNUMBER',
  cprt: 'COPYRIGHT', '\u00a9grp': 'GROUPING', desc: 'SUBTITLE', tmpo: 'BPM',
};

/** Vorbis comment 的 {KEY:[values]} 归一成 {KEY: 首个值}，图片字段不算元数据 */
function normalizeKv(all) {
  const kv = {};
  for (const [key, value] of Object.entries(all || {})) {
    if (key === 'METADATA_BLOCK_PICTURE' || key === 'COVERART') continue;
    const val = Array.isArray(value) ? value[0] : value;
    if (val !== undefined && val !== null && String(val) !== '') kv[key] = String(val);
  }
  return kv;
}

/** 三个固定编辑字段的旧式大写结构 */
function kvToTags(kv) {
  const tags = {};
  if (kv && kv.TITLE) tags.TITLE = kv.TITLE;
  if (kv && kv.ARTIST) tags.ARTIST = kv.ARTIST;
  if (kv && kv.ALBUM) tags.ALBUM = kv.ALBUM;
  return tags;
}

/** 元数据的「底座」：原样保留原始容器里的全部条目 */
function buildMeta(format, info) {
  let kind = '';
  if (format === 'flac') kind = 'vorbis';
  else if (format === 'ogg') kind = 'vorbis';
  else if (format === 'mp3') kind = 'id3';
  else if (format === 'wav') kind = info.frames && info.frames.length ? 'id3' : '';
  else if (format === 'm4a' || format === 'aac') kind = 'mp4';
  const kv = info.kv || {};
  const extras = Object.keys(kv).filter((k) => !['TITLE', 'ARTIST', 'ALBUM'].includes(k));
  return {
    kind,
    version: info.version || 3,
    frames: info.frames || [],
    comments: info.comments || [],
    items: info.items || [],
    kv,
    extras,
  };
}
function readId3LangFrame(data) {
  if (data.length < 5) return { lang: 'eng', desc: '', text: '' };
  const enc = data[0];
  const lang = ascii(data, 1, 3);
  const rest = data.subarray(4);
  let cut = 0;
  if (enc === 1 || enc === 2) {
    while (cut + 1 < rest.length && !(rest[cut] === 0 && rest[cut + 1] === 0)) cut += 2;
    const desc = readId3FrameText(new Uint8Array([enc, ...rest.subarray(0, cut)]));
    const text = readId3FrameText(new Uint8Array([enc, ...rest.subarray(Math.min(cut + 2, rest.length))]));
    return { lang, desc, text };
  }
  while (cut < rest.length && rest[cut] !== 0) cut += 1;
  const desc = readId3FrameText(new Uint8Array([enc, ...rest.subarray(0, cut)]));
  const text = readId3FrameText(new Uint8Array([enc, ...rest.subarray(Math.min(cut + 1, rest.length))]));
  return { lang, desc, text };
}

function readId3(bytes) {
  const out = { tags: {}, kv: {}, frames: [], version: 3, picture: null, pictures: [] };
  if (ascii(bytes, 0, 3) !== 'ID3') return out;
  const version = bytes[3];
  out.version = version >= 4 ? 4 : 3;
  const size = syncsafe(bytes, 6);
  let o = 10;
  if (bytes[5] & 0x40) {
    // 扩展头
    const extSize = version === 4 ? syncsafe(bytes, o) : readU32BE(bytes, o);
    o += extSize;
  }
  const end = Math.min(bytes.length, 10 + size);
  while (o + 10 <= end) {
    const id = ascii(bytes, o, 4);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const frameSize = version === 4 ? syncsafe(bytes, o + 4) : readU32BE(bytes, o + 4);
    if (frameSize <= 0 || o + 10 + frameSize > end) break;
    const data = bytes.subarray(o + 10, o + 10 + frameSize);

    if (id === 'APIC') {
      const enc = data[0];
      let p = 1;
      let mimeEnd = p;
      while (mimeEnd < data.length && data[mimeEnd] !== 0) mimeEnd += 1;
      const mime = ascii(data, p, mimeEnd - p);
      p = mimeEnd + 1;
      const picType = data[p];
      p += 1;
      // 跳过描述（按编码不同，双字节结束符）
      if (enc === 1 || enc === 2) {
        while (p + 1 < data.length && !(data[p] === 0 && data[p + 1] === 0)) p += 2;
        p += 2;
      } else {
        while (p < data.length && data[p] !== 0) p += 1;
        p += 1;
      }
      const picBytes = data.slice(p);
      if (picBytes.length > 8) {
        out.pictures.push({ mime: mime || 'image/jpeg', bytes: picBytes, type: picType });
      }
    } else {
      // 其余帧（TXXX、PRIV、GEOB、CHAP…）整帧原样留着，写出时照抄
      out.frames.push({ id, raw: bytes.slice(o, o + 10 + frameSize) });
      if (id === 'TXXX') {
        const enc = data[0];
        const body = data.subarray(1);
        let cut = 0;
        if (enc === 1 || enc === 2) {
          while (cut + 1 < body.length && !(body[cut] === 0 && body[cut + 1] === 0)) cut += 2;
        } else {
          while (cut < body.length && body[cut] !== 0) cut += 1;
        }
        const width = (enc === 1 || enc === 2) ? 2 : 1;
        const desc = readId3FrameText(new Uint8Array([enc, ...body.subarray(0, cut)]));
        const value = readId3FrameText(new Uint8Array([enc, ...body.subarray(Math.min(cut + width, body.length))]));
        if (value) out.kv['TXXX:' + (desc || '')] = value;
      } else if (id === 'COMM' || id === 'USLT') {
        const { desc, text } = readId3LangFrame(data);
        const key = id === 'COMM' ? 'COMMENT' : 'LYRICS';
        if (text && !desc) out.kv[key] = text;
      } else if (ID3_TO_KV[id] && !out.kv[ID3_TO_KV[id]]) {
        const text = readId3FrameText(data);
        if (text) out.kv[ID3_TO_KV[id]] = text;
      }
    }
    o += 10 + frameSize;
  }
  out.picture = out.pictures.find((pic) => pic.type === 3) || out.pictures[0] || null;
  return out;
}

function iterOggPackets(bytes, maxPackets) {
  const packets = [];
  let o = 0;
  let parts = [];
  let total = 0;

  while (o + 27 <= bytes.length && packets.length < maxPackets) {
    if (ascii(bytes, o, 4) !== 'OggS') break;
    const segCount = bytes[o + 26];
    const table = bytes.subarray(o + 27, o + 27 + segCount);
    let dataOff = o + 27 + segCount;

    for (let s = 0; s < segCount; s += 1) {
      const lace = table[s];
      if (dataOff + lace > bytes.length) return packets;
      parts.push(bytes.subarray(dataOff, dataOff + lace));
      total += lace;
      dataOff += lace;
      if (lace < 255) {
        const packet = new Uint8Array(total);
        let off = 0;
        for (const part of parts) { packet.set(part, off); off += part.length; }
        packets.push(packet);
        parts = [];
        total = 0;
        if (packets.length >= maxPackets) break;
      }
    }
    o = dataOff;
  }
  return packets;
}

function readOggTags(bytes) {
  const out = { tags: {}, picture: null, pictures: [], sampleRate: 48000, channels: 2 };
  const packets = iterOggPackets(bytes, 3);

  if (packets[0] && ascii(packets[0], 0, 8) === 'OpusHead') {
    out.channels = packets[0][9] || 2;
  }

  let all = {};
  const comment = packets[1];
  if (comment) {
    let parsed = null;
    if (ascii(comment, 0, 8) === 'OpusTags') {
      parsed = parseVorbisComments(comment.subarray(8));
    } else if (ascii(comment, 0, 7) === '\x03vorbis') {
      parsed = parseVorbisComments(comment.subarray(7));
    }
    if (parsed) {
      out.tags = parsed.tags || {};
      out.comments = parsed.comments || [];
      all = parsed.all || {};
      out.kv = normalizeKv(all);
    }
  }

  const picList = all.METADATA_BLOCK_PICTURE || (out.tags.METADATA_BLOCK_PICTURE ? [out.tags.METADATA_BLOCK_PICTURE] : []);
  for (const picB64 of picList) {
    try {
      const bin = atob(picB64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
      const pic = readFlacPictureBlock(arr);
      if (pic) out.pictures.push(pic);
    } catch { /* ignore */ }
  }
  out.picture = out.pictures.find((p) => p.type === 3) || out.pictures[0] || null;
  return out;
}

const RIFF_INFO_TO_KV = {
  INAM: 'TITLE', IART: 'ARTIST', IPRD: 'ALBUM', ICRD: 'DATE', IGNR: 'GENRE',
  ICMT: 'COMMENT', ISFT: 'ENCODEDBY', IENG: 'ENGINEER', ICOP: 'COPYRIGHT',
  ITRK: 'TRACKNUMBER', ISBJ: 'SUBTITLE',
};

function readWavTags(bytes) {
  const out = {
    tags: {}, kv: {}, frames: [], version: 3, picture: null, pictures: [],
    sampleRate: 0, channels: 0, bits: 0,
  };
  let o = 12;
  while (o + 8 <= bytes.length) {
    const id = ascii(bytes, o, 4);
    const size = readU32LE(bytes, o + 4);
    const data = bytes.subarray(o + 8, o + 8 + size);
    if (id === 'fmt ' && data.length >= 16) {
      out.channels = data[2] | (data[3] << 8);
      out.sampleRate = readU32LE(data, 4);
      out.bits = data[14] | (data[15] << 8);
    } else if (id === 'id3 ' || id === 'ID3 ') {
      const id3 = readId3(data);
      out.kv = { ...id3.kv, ...out.kv };
      out.frames = out.frames.concat(id3.frames);
      out.version = id3.version;
      out.pictures = out.pictures.concat(id3.pictures);
      out.picture = out.pictures.find((p) => p.type === 3) || out.pictures[0] || null;
    } else if (id === 'LIST' && ascii(data, 0, 4) === 'INFO') {
      let p = 4;
      while (p + 8 <= data.length) {
        const key = ascii(data, p, 4);
        const len = readU32LE(data, p + 4);
        const value = decodeText(data.subarray(p + 8, p + 8 + len));
        p += 8 + len + (len % 2);
        const kvKey = RIFF_INFO_TO_KV[key];
        if (kvKey && value && !out.kv[kvKey]) out.kv[kvKey] = value;
      }
    }
    o += 8 + size + (size % 2);
  }
  out.tags = kvToTags(out.kv);
  return out;
}

function readMp4Tags(bytes) {
  const out = { tags: {}, kv: {}, items: [], picture: null, pictures: [], sampleRate: 0, channels: 0 };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  function atoms(start, end) {
    const list = [];
    let o = start;
    while (o + 8 <= end) {
      let size = view.getUint32(o);
      const type = ascii(bytes, o + 4, 4);
      let header = 8;
      if (size === 1) {
        // 64 位长度
        size = Number(view.getBigUint64(o + 8));
        header = 16;
      } else if (size === 0) {
        size = end - o;
      }
      if (size < header || o + size > end) break;
      list.push({ type, start: o + header, end: o + size, boxStart: o });
      o += size;
    }
    return list;
  }

  function find(path, start, end) {
    let current = [{ start, end, type: '' }];
    for (const name of path) {
      const next = [];
      for (const box of current) {
        // meta 是 full box，前面多 4 字节 version/flags
        const offset = box.type === 'meta' ? 4 : 0;
        for (const atom of atoms(box.start + offset, box.end)) {
          if (atom.type === name) next.push(atom);
        }
      }
      if (!next.length) return [];
      current = next;
    }
    return current;
  }

  const moov = find(['moov'], 0, bytes.length)[0];
  if (!moov) return out;

  // 采样率：从 mdhd 里读
  const mdhd = find(['trak', 'mdia', 'mdhd'], moov.start, moov.end)[0];
  if (mdhd) {
    const version = bytes[mdhd.start];
    const rateOff = mdhd.start + (version === 1 ? 20 : 12);
    if (rateOff + 4 <= mdhd.end) {
      out.sampleRate = view.getUint32(rateOff) >>> 16;
    }
  }
  const hdlr = find(['trak', 'mdia', 'hdlr'], moov.start, moov.end)[0];
  if (hdlr && ascii(bytes, hdlr.start + 8, 4) === 'soun') out.isAudio = true;

  // 元数据：udta/meta/ilst（meta 前面有 4 字节 version/flags）
  const ilst = find(['udta', 'meta', 'ilst'], moov.start, moov.end)[0];
  if (!ilst) return out;

  for (const item of atoms(ilst.start, ilst.end)) {
    // 每个 item 整段原样存一份（含它自己的 data 子块），写出时照抄，避免丢字段
    out.items.push(bytes.slice(item.boxStart, item.end));
    if (item.type === 'covr') {
      // covr 里可以塞多张图，每个 data 子块一张
      for (const data of atoms(item.start, item.end).filter((a) => a.type === 'data')) {
        const payload = bytes.subarray(data.start + 8, data.end);
        const dataType = view.getUint32(data.start);
        if (payload.length > 8) {
          out.pictures.push({
            type: 3,
            mime: dataType === 14 ? 'image/png' : 'image/jpeg',
            bytes: payload.slice(),
            width: 0,
            height: 0,
          });
        }
      }
      continue;
    }
    const data = atoms(item.start, item.end).find((a) => a.type === 'data');
    if (!data) continue;
    const payload = bytes.subarray(data.start + 8, data.end);
    const kvKey = MP4_TO_KV[item.type];
    if (!kvKey) continue;
    if (item.type === 'trkn' || item.type === 'disk') {
      if (payload.length >= 4) {
        const num = (payload[2] << 8) | payload[3];
        const total = payload.length >= 6 ? (payload[4] << 8) | payload[5] : 0;
        if (num) out.kv[kvKey] = total ? `${num}/${total}` : String(num);
      }
      continue;
    }
    const text = decodeText(payload);
    if (text) out.kv[kvKey] = text;
  }
  out.tags = kvToTags(out.kv);
  out.picture = out.pictures[0] || null;
  return out;
}

/**
 * 读取音频标签与基本参数。
 * @returns {{title:string, artist:string, album:string, cover:object|null,
 *            sampleRate:number, channels:number, bits:number, lossless:boolean, format:string}}
 */
export function readAudioTags(bytes, name = '') {
  const format = sniffFormat(bytes, name);
  let info = { tags: {}, picture: null, sampleRate: 0, channels: 0, bits: 0 };
  try {
    if (format === 'flac') info = readFlacTags(bytes);
    else if (format === 'mp3') info = readId3(bytes);
    else if (format === 'ogg') info = readOggTags(bytes);
    else if (format === 'wav') info = readWavTags(bytes);
    else if (format === 'm4a' || format === 'aac') info = readMp4Tags(bytes);
  } catch { /* 读不出来就当没有标签 */ }

  const tags = info.tags || {};
  const kv = info.kv || normalizeKv({});
  const pictures = (info.pictures || (info.picture ? [info.picture] : []))
    .filter((pic) => pic && pic.bytes && pic.bytes.length)
    .map((pic) => ({
      type: typeof pic.type === 'number' ? pic.type : 3,
      bytes: pic.bytes,
      mime: pic.mime || 'image/jpeg',
      width: pic.width || 0,
      height: pic.height || 0,
    }));
  return {
    format,
    title: tags.TITLE || tags.title || kv.TITLE || '',
    artist: tags.ARTIST || tags.artist || kv.ARTIST || '',
    album: tags.ALBUM || tags.album || kv.ALBUM || '',
    pictures,
    cover: pictures.find((p) => p.type === 3) || pictures[0] || null,
    sampleRate: info.sampleRate || 0,
    channels: info.channels || 0,
    bits: info.bits || 0,
    lossless: format === 'flac' || format === 'wav',
    meta: buildMeta(format, info),
  };
}

/* ------------------------------------------------------------------ 写标签 */

export function makeFlacPicture(cover) {
  const mime = utf8.encode(cover.mime || 'image/jpeg');
  const desc = utf8.encode(cover.description || '');
  const data = cover.bytes;
  const head = new Uint8Array(32 + mime.length + desc.length);
  let o = 0;
  writeU32BE(head, o, cover.type || 3); o += 4;
  writeU32BE(head, o, mime.length); o += 4;
  head.set(mime, o); o += mime.length;
  writeU32BE(head, o, desc.length); o += 4;
  head.set(desc, o); o += desc.length;
  writeU32BE(head, o, cover.width || 0); o += 4;
  writeU32BE(head, o, cover.height || 0); o += 4;
  writeU32BE(head, o, cover.depth || 24); o += 4;
  writeU32BE(head, o, 0); o += 4;
  writeU32BE(head, o, data.length); o += 4;
  return concat([head, data]);
}

const EDITABLE_KEYS = ['TITLE', 'ARTIST', 'ALBUM'];

/**
 * 组装要写进 Vorbis comment 的条目。
 * 来源本来就是 Vorbis（FLAC/OGG）时整段原样带回，只把 TITLE/ARTIST/ALBUM 换成编辑后的值；
 * 来源是别的格式时，把读到的 kv 全搬运过来。
 */
export function buildVorbisComments(tags) {
  const meta = (tags && tags.meta) || {};
  const edited = {
    TITLE: tags && tags.title ? String(tags.title) : '',
    ARTIST: tags && tags.artist ? String(tags.artist) : '',
    ALBUM: tags && tags.album ? String(tags.album) : '',
  };
  const base = [];
  if (meta.kind === 'vorbis' && meta.comments && meta.comments.length) {
    base.push(...meta.comments);
  } else if (meta.kv) {
    for (const [key, value] of Object.entries(meta.kv)) {
      if (value === undefined || value === null || String(value) === '') continue;
      // ID3 的 TXXX:描述 → Vorbis 的自定义键
      const outKey = key.startsWith('TXXX:') && key.length > 5 ? key.slice(5) : key;
      base.push(outKey + '=' + String(value));
    }
  }

  const out = [];
  const seen = new Set();
  for (const line of base) {
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).toUpperCase();
    // 图片字段单独走 FLAC picture 块 / METADATA_BLOCK_PICTURE，避免重复
    if (key === 'METADATA_BLOCK_PICTURE' || key === 'COVERART' || key === 'COVERARTMIME') continue;
    if (EDITABLE_KEYS.includes(key)) {
      if (seen.has(key)) continue;
      seen.add(key);
      if (edited[key]) out.push(key + '=' + edited[key]);
      continue;
    }
    out.push(line);
  }
  for (const key of EDITABLE_KEYS) {
    if (!seen.has(key) && edited[key]) out.push(key + '=' + edited[key]);
  }
  for (const extra of (tags && tags.extraComments) || []) out.push(extra);
  return out;
}

function makeVorbisComment(tags) {
  const vendor = utf8.encode('JimmyXiao Format Converter');
  const comments = buildVorbisComments(tags);

  const parts = [new Uint8Array(4)];
  writeU32LE(parts[0], 0, vendor.length);
  parts.push(vendor);
  const countBuf = new Uint8Array(4);
  writeU32LE(countBuf, 0, comments.length);
  parts.push(countBuf);
  for (const c of comments) {
    const bytes = utf8.encode(c);
    const len = new Uint8Array(4);
    writeU32LE(len, 0, bytes.length);
    parts.push(len, bytes);
  }
  return concat(parts);
}

/** 重写 FLAC 的注释块与图片块，音频帧原样保留（无损透传） */
export function writeFlacTags(flacBytes, tags) {
  if (ascii(flacBytes, 0, 4) !== 'fLaC') throw new Error('不是 FLAC 文件');

  const kept = [];
  let o = 4;
  while (o + 4 <= flacBytes.length) {
    const header = flacBytes[o];
    const type = header & 0x7f;
    const len = readU24BE(flacBytes, o + 1);
    const block = flacBytes.subarray(o + 4, o + 4 + len);
    if (type !== 4 && type !== 6) kept.push({ type, data: block });
    o += 4 + len;
    if (header & 0x80) break;
  }
  const audio = flacBytes.subarray(o);

  const blocks = kept.slice();
  blocks.push({ type: 4, data: makeVorbisComment(tags) });
  for (const pic of picturesOf(tags)) {
    blocks.push({ type: 6, data: makeFlacPicture(pic) });
  }

  const parts = [utf8.encode('fLaC')];
  blocks.forEach((block, index) => {
    const header = new Uint8Array(4);
    header[0] = (index === blocks.length - 1 ? 0x80 : 0) | (block.type & 0x7f);
    const len = block.data.length;
    header[1] = (len >>> 16) & 0xff;
    header[2] = (len >>> 8) & 0xff;
    header[3] = len & 0xff;
    parts.push(header, block.data);
  });
  parts.push(audio);
  return concat(parts);
}

/** 统一取图片列表：优先 pictures，其次旧的单张 cover */
export function picturesOf(tags) {
  if (!tags) return [];
  if (Array.isArray(tags.pictures)) {
    return tags.pictures.filter((p) => p && p.bytes && p.bytes.length);
  }
  return tags.cover && tags.cover.bytes ? [tags.cover] : [];
}

/* 通用字段名 → ID3 帧（跨容器搬运用，三个可编辑字段另算） */
const KV_TO_ID3 = {
  ALBUMARTIST: 'TPE2', COMPOSER: 'TCOM', GENRE: 'TCON', TRACKNUMBER: 'TRCK',
  DISCNUMBER: 'TPOS', COPYRIGHT: 'TCOP', ORGANIZATION: 'TPUB', BPM: 'TBPM',
  ISRC: 'TSRC', LANGUAGE: 'TLAN', CONDUCTOR: 'TPE3', LYRICIST: 'TEXT',
  GROUPING: 'TIT1', SUBTITLE: 'TIT3', MOOD: 'TMOO', ENCODEDBY: 'TENC',
  ENCODERSETTINGS: 'TSSE', KEY: 'TKEY', REMIXER: 'TPE4', ORIGINALARTIST: 'TOPE',
};

function id3Frame(id, body, version) {
  const head = new Uint8Array(10);
  for (let i = 0; i < 4; i += 1) head[i] = id.charCodeAt(i) & 0xff;
  const size = body.length;
  if (version === 4) {
    head[4] = (size >>> 21) & 0x7f;
    head[5] = (size >>> 14) & 0x7f;
    head[6] = (size >>> 7) & 0x7f;
    head[7] = size & 0x7f;
  } else {
    writeU32BE(head, 4, size);
  }
  return concat([head, body]);
}

/** 文本帧内容：UTF-16LE + BOM，v2.3 / v2.4 都认 */
function id3TextBody(value) {
  const text = String(value);
  const body = new Uint8Array(3 + text.length * 2);
  body[0] = 0x01;
  body[1] = 0xff;
  body[2] = 0xfe;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    body[3 + i * 2] = code & 0xff;
    body[4 + i * 2] = (code >>> 8) & 0xff;
  }
  return body;
}

/** COMM / USLT：编码 1 + 语言 + 空描述 + 正文 */
function id3LangBody(text, lang = 'eng') {
  const enc = id3TextBody(text);
  const body = new Uint8Array(4 + 2 + enc.length);
  body[0] = 0x01;
  body[1] = lang.charCodeAt(0) || 0x65;
  body[2] = lang.charCodeAt(1) || 0x6e;
  body[3] = lang.charCodeAt(2) || 0x67;
  body[4] = 0x00;
  body[5] = 0x00;
  body.set(enc, 6);
  return body;
}

function id3ApicBody(pic) {
  const mime = utf8.encode(pic.mime || 'image/jpeg');
  const body = new Uint8Array(1 + mime.length + 1 + 1 + 1 + pic.bytes.length);
  let o = 0;
  body[o] = 0x00; o += 1;
  body.set(mime, o); o += mime.length;
  body[o] = 0x00; o += 1;
  body[o] = pic.type || 3; o += 1; // 3 正面 / 4 封底 / 8 艺人 / 18 插图
  body[o] = 0x00; o += 1; // empty description
  body.set(pic.bytes, o);
  return body;
}

/** 用 kv 生成帧（来源不是 ID3 时用） */
function kvToId3Frames(kv, version) {
  const frames = [];
  for (const [key, value] of Object.entries(kv || {})) {
    if (!value || EDITABLE_KEYS.includes(key)) continue;
    const text = String(value);
    if (key === 'DATE') {
      frames.push(id3Frame(version === 4 ? 'TDRC' : 'TYER', id3TextBody(text), version));
    } else if (key === 'COMMENT') {
      frames.push(id3Frame('COMM', id3LangBody(text), version));
    } else if (key === 'LYRICS') {
      frames.push(id3Frame('USLT', id3LangBody(text), version));
    } else if (key.startsWith('TXXX:') && key.length > 5) {
      const desc = key.slice(5);
      const descBytes = id3TextBody(desc);
      const body = concat([descBytes.subarray(0, descBytes.length - 2), new Uint8Array([0, 0]), id3TextBody(text)]);
      frames.push(id3Frame('TXXX', body, version));
    } else if (KV_TO_ID3[key]) {
      frames.push(id3Frame(KV_TO_ID3[key], id3TextBody(text), version));
    }
  }
  return frames;
}

/**
 * 构造 ID3v2 标签。
 * 来源本身是 ID3 时，除 TIT2/TPE1/TALB/APIC 外的所有帧（含 TXXX/PRIV/CHAP 等）按原字节照抄，
 * 并沿用原来的 2.3 / 2.4 版本号；来源是别的格式时按 kv 映射过来。
 */
export function buildId3v23(tags) {
  const meta = (tags && tags.meta) || {};
  const fromId3 = meta.kind === 'id3' && Array.isArray(meta.frames) && meta.frames.length;
  const version = fromId3 && meta.version === 4 ? 4 : 3;
  const replaceIds = new Set(['TIT2', 'TPE1', 'TALB', 'APIC']);
  const parts = [];

  if (fromId3) {
    for (const frame of meta.frames) {
      if (replaceIds.has(frame.id)) continue;
      parts.push(frame.raw);
    }
  } else if (meta.kv) {
    for (const frame of kvToId3Frames(meta.kv, version)) parts.push(frame);
  }

  const texts = [
    ['TIT2', tags.title || ''],
    ['TPE1', tags.artist || ''],
    ['TALB', tags.album || ''],
  ];
  for (const [id, value] of texts) {
    if (value) parts.push(id3Frame(id, id3TextBody(value), version));
  }
  for (const pic of picturesOf(tags)) {
    parts.push(id3Frame('APIC', id3ApicBody(pic), version));
  }

  const bodyBytes = concat(parts);
  const header = new Uint8Array(10);
  header.set([0x49, 0x44, 0x33, version, 0x00, 0x00], 0);
  const size = bodyBytes.length;
  header[6] = (size >>> 21) & 0x7f;
  header[7] = (size >>> 14) & 0x7f;
  header[8] = (size >>> 7) & 0x7f;
  header[9] = size & 0x7f;
  return concat([header, bodyBytes]);
}

/** 去掉文件开头已有的 ID3v2 标签 */
export function stripId3(bytes) {
  if (ascii(bytes, 0, 3) !== 'ID3') return bytes;
  const size = syncsafe(bytes, 6);
  const hasFooter = (bytes[5] & 0x10) !== 0;
  return bytes.subarray(10 + size + (hasFooter ? 10 : 0));
}

/** 去掉文件末尾的 ID3v1（TAG 128 字节），避免新旧标签打架 */
export function stripId3v1(bytes) {
  if (bytes.length < 128) return bytes;
  const tail = ascii(bytes, bytes.length - 128, 3);
  if (tail !== 'TAG') return bytes;
  return bytes.subarray(0, bytes.length - 128);
}

/** MP3：去掉旧标签，写入新标签 */
export function writeMp3Tags(mp3Bytes, tags) {
  return concat([buildId3v23(tags), stripId3v1(stripId3(mp3Bytes))]);
}

/** WAV：先移除旧的 id3 块，再在末尾追加新块并更新 RIFF 长度 */
export function writeWavTags(wavBytes, tags) {
  const id3 = buildId3v23(tags);
  const chunk = new Uint8Array(8 + id3.length + (id3.length % 2));
  chunk.set([0x69, 0x64, 0x33, 0x20], 0); // 'id3 '
  writeU32LE(chunk, 4, id3.length);
  chunk.set(id3, 8);

  // 重建 RIFF：其他块原样保留，只丢旧的 id3/ID3 块
  const pieces = [wavBytes.subarray(0, 12)];
  let o = 12;
  while (o + 8 <= wavBytes.length) {
    const id = ascii(wavBytes, o, 4);
    const size = readU32LE(wavBytes, o + 4);
    const end = Math.min(wavBytes.length, o + 8 + size + (size % 2));
    if (id !== 'id3 ' && id !== 'ID3 ') pieces.push(wavBytes.subarray(o, end));
    o = end;
  }
  pieces.push(chunk);
  const out = concat(pieces);
  writeU32LE(out, 4, out.length - 8);
  return out;
}

/* ------------------------------------------------------------------ MP4 / M4A */

function u32be(n) {
  const b = new Uint8Array(4);
  writeU32BE(b, 0, n);
  return b;
}

function mp4Box(type, payload) {
  const out = new Uint8Array(8 + payload.length);
  writeU32BE(out, 0, out.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function mp4DataAtom(typeCode, payload) {
  return mp4Box('data', concat([u32be(typeCode), u32be(0), payload]));
}

function mp4Boxes(bytes, start, end) {
  const list = [];
  let o = start;
  while (o + 8 <= end) {
    let size = readU32BE(bytes, o);
    const type = ascii(bytes, o + 4, 4);
    let header = 8;
    if (size === 1) {
      if (o + 16 > end) break;
      size = Number((BigInt(readU32BE(bytes, o + 8)) << 32n) | BigInt(readU32BE(bytes, o + 12)));
      header = 16;
    } else if (size === 0) {
      size = end - o;
    }
    if (size < header || o + size > end) break;
    list.push({ type, start: o, end: o + size, headerLen: header });
    o += size;
  }
  return list;
}

/* 通用字段名 → MP4 ilst 原子 */
const KV_TO_MP4 = {
  ALBUMARTIST: 'aART', GENRE: '\u00a9gen', DATE: '\u00a9day', COMMENT: '\u00a9cmt',
  COMPOSER: '\u00a9wrt', ENCODEDBY: '\u00a9too', LYRICS: '\u00a9lyr', COPYRIGHT: 'cprt',
  GROUPING: '\u00a9grp', SUBTITLE: 'desc',
};

/** 来源不是 MP4 时，把 kv 里能映射的字段做成 ilst 项 */
function mp4ItemsFromKv(kv) {
  const items = [];
  const pair = (value) => {
    const parts = String(value).split('/');
    const num = parseInt(parts[0], 10) || 0;
    const total = parseInt(parts[1], 10) || 0;
    return new Uint8Array([0, 0, (num >> 8) & 0xff, num & 0xff, (total >> 8) & 0xff, total & 0xff, 0, 0]);
  };
  for (const [key, value] of Object.entries(kv || {})) {
    if (!value || EDITABLE_KEYS.includes(key)) continue;
    if (key === 'TRACKNUMBER') items.push(mp4Box('trkn', mp4DataAtom(0, pair(value))));
    else if (key === 'DISCNUMBER') items.push(mp4Box('disk', mp4DataAtom(0, pair(value))));
    else if (KV_TO_MP4[key]) items.push(mp4Box(KV_TO_MP4[key], mp4DataAtom(1, utf8.encode(String(value)))));
  }
  return items;
}

/**
 * 往 M4A 里写 iTunes 元数据（title / artist / album / 封面）。
 * 只在 moov 位于文件末尾时使用（mp4-muxer 的 fastStart:false），
 * 这样改动只影响 mdat 之后的字节，不会破坏 stco 里的采样偏移。
 */
export function writeMp4Tags(mp4Bytes, tags) {
  const boxes = mp4Boxes(mp4Bytes, 0, mp4Bytes.length);
  const moov = boxes.find((b) => b.type === 'moov');
  if (!moov) return mp4Bytes;

  const srcMeta = (tags && tags.meta) || {};
  const replaceTypes = new Set(['\u00a9nam', '\u00a9ART', '\u00a9alb', 'covr']);
  const items = [];
  if (srcMeta.kind === 'mp4' && Array.isArray(srcMeta.items) && srcMeta.items.length) {
    // 原文件里的 ilst 项整段照抄，只剔除要重写的四个
    for (const raw of srcMeta.items) {
      if (raw.length < 8) continue;
      if (replaceTypes.has(ascii(raw, 4, 4))) continue;
      items.push(raw);
    }
  } else if (srcMeta.kv) {
    for (const raw of mp4ItemsFromKv(srcMeta.kv)) items.push(raw);
  }

  const text = (type, value) => {
    if (value) items.push(mp4Box(type, mp4DataAtom(1, utf8.encode(value))));
  };
  text('\u00a9nam', tags.title);
  text('\u00a9ART', tags.artist);
  text('\u00a9alb', tags.album);

  const pics = picturesOf(tags);
  if (pics.length) {
    const parts = pics.map((pic) => mp4DataAtom(pic.mime === 'image/png' ? 14 : 13, pic.bytes));
    items.push(mp4Box('covr', concat(parts)));
  }
  if (!items.length) return mp4Bytes;

  const hdlr = mp4Box('hdlr', concat([
    u32be(0),
    utf8.encode('mdir'),
    new Uint8Array(12),
    new Uint8Array(1),
  ]));
  const ilst = mp4Box('ilst', concat(items));
  const meta = mp4Box('meta', concat([u32be(0), hdlr, ilst]));
  const udta = mp4Box('udta', meta);

  const children = mp4Boxes(mp4Bytes, moov.start + moov.headerLen, moov.end)
    .filter((b) => b.type !== 'udta');
  const newMoov = mp4Box('moov', concat([
    ...children.map((b) => mp4Bytes.subarray(b.start, b.end)),
    udta,
  ]));

  return concat([
    mp4Bytes.subarray(0, moov.start),
    newMoov,
    mp4Bytes.subarray(moov.end),
  ]);
}

export { makeVorbisComment, parseVorbisComments };
