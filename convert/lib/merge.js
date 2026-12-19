/* 音视频合并
 *
 * 场景：A 只有画面（没有音轨），B 只有声音（没有画面），合成一个带声音的视频。
 * 做法：静音播放 A 并逐帧画到 canvas，同时把 B 的音频送进同一条 MediaStream，
 *       用 MediaRecorder 实时录制成一个文件。时间轴以 A 为准。
 */

import {
  $, appendMeta, bindDrop, clearNode, download, fillSelect, fmtBytes, fmtTime,
  pickMime, setBusy, showError, toast,
} from './ui.js';

const FORMATS = [
  { mime: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', label: 'MP4 · H.264 + AAC（推荐）' },
  { mime: 'video/webm;codecs=vp9,opus', label: 'WebM · VP9 + Opus' },
  { mime: 'video/webm;codecs=vp8,opus', label: 'WebM · VP8 + Opus' },
];

const AUDIO_BPS = 192000;

function extFor(mime) {
  return mime.includes('mp4') ? 'mp4' : 'webm';
}

async function readVideoMeta(file) {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.preload = 'metadata';
  video.muted = true;
  video.playsInline = true;
  video.src = url;
  try {
    await new Promise((resolve, reject) => {
      const ok = () => { cleanup(); resolve(); };
      const bad = () => { cleanup(); reject(new Error('浏览器无法解码这个画面文件')); };
      const cleanup = () => {
        video.removeEventListener('loadedmetadata', ok);
        video.removeEventListener('error', bad);
      };
      video.addEventListener('loadedmetadata', ok);
      video.addEventListener('error', bad);
      setTimeout(() => { cleanup(); reject(new Error('读取画面文件超时')); }, 15000);
    });
    return {
      url,
      video,
      width: video.videoWidth,
      height: video.videoHeight,
      duration: Number.isFinite(video.duration) ? video.duration : 0,
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

export function initMerge() {
  const root = document.getElementById('panel-video');
  if (!root) return;

  const ui = {
    dropVideo: $('#drop-merge-video', root),
    inputVideo: $('#file-merge-video', root),
    dropAudio: $('#drop-merge-audio', root),
    inputAudio: $('#file-merge-audio', root),
    info: $('#merge-info', root),
    videoName: $('#merge-video-name', root),
    audioName: $('#merge-audio-name', root),
    clear: $('#merge-clear', root),
    settings: $('#merge-settings', root),
    format: $('#merge-format', root),
    formatHint: $('#merge-format-hint', root),
    quality: $('#merge-quality', root),
    run: $('#run-merge', root),
    status: $('#status-merge', root),
    progress: $('#progress-merge', root),
    bar: $('#progress-merge > i', root),
    notice: $('#notice-merge', root),
    result: $('#result-merge', root),
    resultTitle: $('#result-merge-title', root),
    resultMeta: $('#result-merge-meta', root),
    download: $('#download-merge', root),
  };
  if (!ui.dropVideo || !ui.run) return;

  let videoFile = null;
  let audioFile = null;
  let videoMeta = null;
  let output = null;
  let busy = false;

  const supported = FORMATS.filter((f) => pickMime([f.mime]) === f.mime);
  if (!supported.length) {
    showError(ui.notice, new Error('当前浏览器不支持 MediaRecorder 视频录制，换 Chrome / Edge 试试'));
  }
  fillSelect(ui.format, supported.map((f) => ({ id: f.mime, label: f.label })));
  ui.formatHint.textContent = supported.length
    ? 'MP4 兼容性最好；WebM 在部分播放器里打不开。'
    : '';

  function syncUi() {
    const ready = !!(videoFile && audioFile);
    ui.run.disabled = !ready || busy || !supported.length;
    ui.info.hidden = !(videoFile || audioFile);
    ui.settings.hidden = !ready;
    ui.videoName.textContent = videoFile ? `画面：${videoFile.name}` : '画面：未选择';
    ui.audioName.textContent = audioFile ? `声音：${audioFile.name}` : '声音：未选择';
  }

  function resetAll() {
    if (videoMeta) URL.revokeObjectURL(videoMeta.url);
    videoMeta = null;
    videoFile = null;
    audioFile = null;
    output = null;
    ui.result.hidden = true;
    ui.status.textContent = '';
    ui.bar.style.width = '0%';
    ui.progress.hidden = true;
    clearNode(ui.notice);
    syncUi();
  }

  async function pickVideo(file) {
    clearNode(ui.notice);
    ui.status.textContent = '正在读取画面…';
    try {
      if (videoMeta) URL.revokeObjectURL(videoMeta.url);
      videoMeta = await readVideoMeta(file);
      if (!videoMeta.width || !videoMeta.height) throw new Error('这个文件没有画面轨道');
      videoFile = file;
      ui.status.textContent = '';
      syncUi();
    } catch (err) {
      videoMeta = null;
      videoFile = null;
      ui.status.textContent = '';
      showError(ui.notice, err);
      syncUi();
    }
  }

  function pickAudio(file) {
    audioFile = file;
    syncUi();
  }

  bindDrop(ui.inputVideo, ui.dropVideo, pickVideo);
  bindDrop(ui.inputAudio, ui.dropAudio, pickAudio);
  ui.clear.addEventListener('click', resetAll);

  ui.download.addEventListener('click', () => {
    if (output) download(output.blob, output.filename);
  });

  ui.run.addEventListener('click', async () => {
    if (!videoMeta || !audioFile || busy) return;
    busy = true;
    setBusy(ui.run, true, '合并中…');
    clearNode(ui.notice);
    ui.result.hidden = true;
    ui.progress.hidden = false;
    ui.bar.style.width = '0%';
    ui.status.textContent = '准备中…';

    const mime = ui.format.value;
    const bitrate = Number(ui.quality.value) || 4000000;
    const fileBase = (videoFile ? videoFile.name : 'merge').replace(/\.[^.]+$/, '');

    let ac = null;
    let sourceNode = null;
    let recorder = null;
    let stream = null;
    let raf = 0;

    try {
      // 音频先解码（顺便验证能不能读）
      ui.status.textContent = '正在解码音频…';
      const audioBytes = new Uint8Array(await audioFile.arrayBuffer());
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      ac = new AudioCtx();
      if (ac.state === 'suspended') { try { await ac.resume(); } catch { /* ignore */ } }
      let audioBuffer;
      try {
        audioBuffer = await ac.decodeAudioData(audioBytes.slice().buffer);
      } catch {
        throw new Error('声音文件解码失败（可能没有音轨，或编码不被支持）');
      }

      const video = videoMeta.video;
      const width = Math.min(1920, videoMeta.width);
      const height = Math.round(width * (videoMeta.height / videoMeta.width) / 2) * 2;

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');

      stream = canvas.captureStream(30);

      const dest = ac.createMediaStreamDestination();
      sourceNode = ac.createBufferSource();
      sourceNode.buffer = audioBuffer;
      sourceNode.connect(dest);
      const audioTrack = dest.stream.getAudioTracks()[0];
      if (audioTrack) stream.addTrack(audioTrack);

      const chunks = [];
      recorder = new MediaRecorder(stream, {
        mimeType: mime,
        videoBitsPerSecond: bitrate,
        audioBitsPerSecond: AUDIO_BPS,
      });
      recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };

      const duration = videoMeta.duration || audioBuffer.duration || 0;
      const draw = () => {
        if (!video.paused && !video.ended) {
          ctx.drawImage(video, 0, 0, width, height);
        }
        raf = requestAnimationFrame(draw);
      };

      video.muted = true;
      video.currentTime = 0;
      // 先把第一帧画上去，避免录制开头是空白画面
      try { ctx.drawImage(video, 0, 0, width, height); } catch { /* 还没有可画的帧 */ }

      const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
      recorder.start(250);
      await video.play();
      sourceNode.start(0); // 等画面真的开始播再起声音，减少音画错位
      draw();

      ui.status.textContent = `合并中 0% · 实时录制，请勿切走标签页`;
      const tick = () => {
        if (!videoMeta) return;
        if (video.ended) {
          ui.status.textContent = '正在收尾…';
          return;
        }
        const p = duration ? Math.min(1, video.currentTime / duration) : 0;
        ui.bar.style.width = Math.round(p * 100) + '%';
        ui.status.textContent = `合并中 ${Math.round(p * 100)}% · 实时录制，请勿切走标签页`;
        setTimeout(tick, 250);
      };
      tick();

      await new Promise((resolve) => {
        video.onended = resolve;
        // 兜底：卡住时按最长时长收尾
        setTimeout(resolve, Math.max(5000, duration * 1000 + 8000));
      });

      await new Promise((r) => setTimeout(r, 350));
      if (recorder.state !== 'inactive') recorder.stop();
      await stopped;

      video.pause();
      const blob = new Blob(chunks, { type: mime });
      if (!blob.size) throw new Error('没有录到任何数据（浏览器可能不支持这个输出格式）');

      const filename = `${fileBase}-合并.${extFor(mime)}`;
      output = { blob, filename };
      appendMeta(ui.resultMeta, [
        ['输出', `${width}×${height} · ${extFor(mime).toUpperCase()}`],
        ['时长', fmtTime(videoMeta.duration || 0)],
        ['码率', `${Math.round(bitrate / 100000) / 10} Mbps 画面 + ${Math.round(AUDIO_BPS / 1000)} kbps 声音`],
        ['体积', fmtBytes(blob.size)],
      ]);
      ui.resultTitle.textContent = filename;
      ui.result.hidden = false;
      ui.bar.style.width = '100%';
      ui.status.textContent = '完成';
      toast('合并完成 · ' + fmtBytes(blob.size), 'ok');
    } catch (err) {
      console.error(err);
      showError(ui.notice, err);
      ui.status.textContent = '';
    } finally {
      cancelAnimationFrame(raf);
      if (sourceNode) { try { sourceNode.stop(); } catch { /* ignore */ } }
      if (stream) stream.getTracks().forEach((t) => t.stop());
      if (videoMeta && videoMeta.video) {
        try { videoMeta.video.pause(); } catch { /* ignore */ }
      }
      if (ac) { try { await ac.close(); } catch { /* ignore */ } }
      busy = false;
      setBusy(ui.run, false);
      ui.progress.hidden = true;
      syncUi();
    }
  });

  syncUi();
}
