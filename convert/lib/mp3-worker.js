/* MP3 编码 Worker
 *
 * lamejs 是纯 JS、单线程的；放到 Worker 里既不会卡住界面，
 * 又能让多首歌同时在多个 CPU 核心上编码。
 */

let lameReady = false;

function loadLame(urls) {
  for (const url of urls || []) {
    try {
      importScripts(url);
      if (self.lamejs) {
        lameReady = true;
        return true;
      }
    } catch (err) {
      /* 换下一个 CDN */
    }
  }
  return false;
}

function encode(msg) {
  if (!lameReady || !self.lamejs) throw new Error('lamejs 没有加载成功');
  const { sampleRate, kbps, left, right, mono } = msg;
  const numChannels = mono ? 1 : 2;
  const encoder = new self.lamejs.Mp3Encoder(numChannels, sampleRate, kbps);
  const block = 1152;
  const length = left.length;
  const totalBlocks = Math.ceil(length / block);
  const l = new Int16Array(block);
  const r = new Int16Array(block);
  const chunks = [];

  for (let start = 0, blockIndex = 0; start < length; start += block, blockIndex += 1) {
    const n = Math.min(block, length - start);
    for (let i = 0; i < n; i += 1) {
      const v = Math.max(-1, Math.min(1, left[start + i]));
      l[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    if (!mono) {
      for (let i = 0; i < n; i += 1) {
        const v = Math.max(-1, Math.min(1, right[start + i]));
        r[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
      }
    }
    const out = mono
      ? encoder.encodeBuffer(l.subarray(0, n))
      : encoder.encodeBuffer(l.subarray(0, n), r.subarray(0, n));
    if (out.length) chunks.push(new Uint8Array(out));
    if (blockIndex % 400 === 0) {
      self.postMessage({ type: 'progress', value: blockIndex / totalBlocks });
    }
  }

  const tail = encoder.flush();
  if (tail && tail.length) chunks.push(new Uint8Array(tail));

  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  self.postMessage({ type: 'done', buffer: merged.buffer }, [merged.buffer]);
}

self.onmessage = (event) => {
  const msg = event.data || {};
  if (msg.type === 'init') {
    if (loadLame(msg.urls)) self.postMessage({ type: 'ready' });
    else self.postMessage({ type: 'error', message: 'lamejs 加载失败（首次使用需要联网）' });
    return;
  }
  if (msg.type === 'encode') {
    try {
      encode(msg);
    } catch (err) {
      self.postMessage({ type: 'error', message: String((err && err.message) || err) });
    }
  }
};
