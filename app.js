/* VideoSlicer Web — 纯前端视频切片
 * 检测：canvas 抽帧 + 直方图差异（CPU）
 * 导出：WebCodecs VideoEncoder（GPU/软件可选）优先，回退 MediaRecorder(canvas.captureStream)
 * 全部本地处理，不上传文件。
 */
(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  const state = {
    files: [],          // {file, url, name, duration, width, height, fps}
    current: null,
    segments: [],       // {start, end}
    algo: 'scene',
    exporting: false,
    cancel: false,
  };

  const player = $('#player');
  const timeline = $('#timeline');
  const segBody = $('#segTable tbody');
  const logEl = $('#log');
  const progressBar = $('#progressBar');
  const progressText = $('#progressText');
  const cropCanvas = $('#cropCanvas');
  const cropBox = $('#cropBox');

  function log(msg) {
    const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    logEl.textContent += `[${t}] ${msg}\n`;
    logEl.scrollTop = logEl.scrollHeight;
  }
  function fmt(sec) {
    sec = Math.max(0, sec | 0);
    return `${String(sec / 60 | 0).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  }
  function setProgress(p, text) {
    progressBar.style.width = `${Math.max(0, Math.min(100, p * 100))}%`;
    if (text) progressText.textContent = text;
  }

  // ---------- 主题 ----------
  function applyTheme(dark) {
    document.body.classList.toggle('dark', dark);
    $('#themeBtn').textContent = dark ? '☀️' : '🌙';
    localStorage.setItem('vs-theme', dark ? 'dark' : 'light');
  }
  applyTheme(localStorage.getItem('vs-theme') === 'dark');
  $('#themeBtn').onclick = () => applyTheme(!document.body.classList.contains('dark'));

  // ---------- 能力检测 ----------
  const hasWebCodecs = typeof window.VideoEncoder !== 'undefined';
  const hasMR = typeof window.MediaRecorder !== 'undefined';
  $('#hwBadge').textContent = hasWebCodecs ? '✦ WebCodecs 可用' : (hasMR ? 'MediaRecorder 模式' : '能力受限');
  $('#hwBadge').className = 'badge ' + (hasWebCodecs || hasMR ? 'ok' : 'warn');
  $('#supportNote').textContent = hasWebCodecs
    ? '当前浏览器支持 WebCodecs 硬件编码'
    : '建议用 Chrome / Edge 获得硬件加速';
  if (!hasWebCodecs) log('⚠ 浏览器不支持 WebCodecs，将使用 MediaRecorder 导出（仍可用）');

  // ---------- 文件导入 ----------
  function addFiles(fileList) {
    for (const file of fileList) {
      if (!file.type.startsWith('video/') && !/\.(mp4|webm|mov|m4v|mkv)$/i.test(file.name)) continue;
      if (state.files.some(f => f.file.name === file.name && f.file.size === file.file.size)) continue;
      const url = URL.createObjectURL(file);
      state.files.push({ file, url, name: file.name, duration: 0, width: 0, height: 0, fps: 30 });
    }
    renderFileList();
    if (!state.current && state.files.length) selectFile(state.files[0]);
    log(`已添加 ${fileList.length} 个文件`);
  }
  function renderFileList() {
    const ul = $('#fileList');
    ul.innerHTML = '';
    state.files.forEach((f, i) => {
      const li = document.createElement('li');
      if (f === state.current) li.classList.add('active');
      li.innerHTML = `<span title="${f.name}">🎬 ${f.name}</span><small>${f.duration ? fmt(f.duration) : '—'}</small>`;
      li.onclick = () => selectFile(f);
      ul.appendChild(li);
    });
  }
  $('#addFiles').onchange = (e) => addFiles(Array.from(e.target.files));
  const dz = $('#dropzone');
  ['dragenter', 'dragover'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.remove('over'); }));
  dz.addEventListener('drop', e => addFiles(Array.from(e.dataTransfer.files)));
  document.addEventListener('dragover', e => e.preventDefault());
  document.addEventListener('drop', e => e.preventDefault());

  function selectFile(f) {
    state.current = f;
    state.segments = [];
    player.src = f.url;
    renderFileList();
    clearSegments();
    player.onloadedmetadata = () => {
      f.duration = player.duration;
      f.width = player.videoWidth;
      f.height = player.videoHeight;
      renderFileList();
      // 画一帧到裁切预览
      drawCropFrame();
      log(`已载入 ${f.name} · ${f.width}x${f.height} · ${f.duration.toFixed(1)}s`);
    };
    player.load();
  }

  // ---------- 场景检测（抽帧 + 直方图差异）----------
  function grabFrameAt(time, w = 64, h = 36) {
    return new Promise((resolve) => {
      const v = player;
      const prev = v.currentTime;
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      const onSeek = () => {
        v.removeEventListener('seeked', onSeek);
        ctx.drawImage(v, 0, 0, w, h);
        const data = ctx.getImageData(0, 0, w, h).data;
        resolve({ prev, data });
      };
      v.addEventListener('seeked', onSeek);
      v.currentTime = Math.min(Math.max(time, 0), Math.max(0, v.duration - 0.05));
    });
  }

  function frameDiff(a, b) {
    // 简化的亮度 + 颜色差异
    let sum = 0, n = 0;
    for (let i = 0; i < a.length; i += 4) {
      const la = (a[i] * 0.3 + a[i + 1] * 0.59 + a[i + 2] * 0.11);
      const lb = (b[i] * 0.3 + b[i + 1] * 0.59 + b[i + 2] * 0.11);
      sum += Math.abs(la - lb) + Math.abs(a[i] - b[i]) * 0.3;
      n++;
    }
    return sum / n / 255;
  }

  async function detectScene() {
    const f = state.current;
    if (!f) { log('请先选择素材'); return; }
    const algo = $('#algo').value;
    const duration = f.duration;
    let cuts = [];
    if (algo === 'fixed') {
      const sec = +$('#segSeconds').value;
      for (let t = sec; t < duration; t += sec) cuts.push(t);
      log(`固定时长 ${sec}s，生成 ${cuts.length} 个切点`);
    } else {
      const threshold = +$('#threshold').value;
      const minLen = +$('#minLen').value;
      const step = 0.5; // 每 0.5s 抽一帧
      let prev = null, lastCut = 0, frame = null;
      const total = Math.floor(duration / step);
      for (let i = 0; i < total; i++) {
        const t = i * step;
        const g = await grabFrameAt(t);
        if (prev) {
          const d = frameDiff(prev, g.data);
          if (d > threshold && t - lastCut >= minLen) {
            cuts.push(t); lastCut = t;
          }
        }
        prev = g.data; frame = g.data;
        if (i % 10 === 0) {
          setProgress(i / total, `分析中 ${(t).toFixed(1)}s / ${duration.toFixed(1)}s`);
          await new Promise(r => setTimeout(r, 0));
        }
      }
      log(`场景检测完成，灵敏度 ${threshold}，切点 ${cuts.length} 个`);
    }
    buildSegments(cuts, duration, +$('#minLen').value);
    setProgress(1, '分析完成');
  }

  function buildSegments(cuts, duration, minLen) {
    const bounds = [0, ...cuts.filter(c => c > 0 && c < duration).sort((a, b) => a - b), duration];
    const segs = [];
    for (let i = 0; i < bounds.length - 1; i++) {
      if (bounds[i + 1] - bounds[i] >= 0.2) segs.push({ start: bounds[i], end: bounds[i + 1] });
    }
    state.segments = segs;
    renderSegments();
    log(`共 ${segs.length} 个片段`);
  }
  function clearSegments() { state.segments = []; renderSegments(); }

  function renderSegments() {
    const tb = $('#segTable').querySelector('tbody');
    const tl = $('#timeline');
    tb.innerHTML = ''; tl.innerHTML = '';
    const dur = state.current?.duration || 1;
    const colors = ['#4f8cff', '#39a7a1', '#8b6bf5', '#e08b3e', '#d9567b', '#5a9e4f'];
    state.segments.forEach((s, i) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${i + 1}</td><td>${s.start.toFixed(2)}</td><td>${s.end.toFixed(2)}</td>
        <td>${(s.end - s.start).toFixed(2)}</td>
        <td><button class="btn prev">▶</button></td><td><button class="btn ghost del">✕</button></td>`;
      tr.querySelector('.prev').onclick = () => playSegment(i);
      tr.querySelector('.del').onclick = () => { state.segments.splice(i, 1); renderSegments(); };
      tb.appendChild(tr);
      const bar = document.createElement('div');
      bar.className = 'seg';
      bar.style.background = colors[i % colors.length];
      bar.style.width = ((s.end - s.start) / dur * 100) + '%';
      bar.textContent = i + 1;
      bar.title = `${s.start.toFixed(1)}s - ${s.end.toFixed(1)}s`;
      bar.onclick = () => playSegment(i);
      tl.appendChild(bar);
    });
    const ph = document.createElement('div');
    ph.className = 'playhead'; ph.id = 'playhead';
    tl.appendChild(ph);
  }
  function playSegment(i) {
    const s = state.segments[i];
    if (!s) return;
    player.currentTime = s.start;
    player.play();
    const check = () => {
      if (player.currentTime >= s.end - 0.05) player.pause();
      else if (!player.paused) setTimeout(check, 100);
    };
    setTimeout(check, 100);
  }
  player.ontimeupdate = () => {
    const ph = document.getElementById('playhead');
    if (ph && state.current?.duration) ph.style.left = (player.currentTime / state.current.duration * 100) + '%';
  };

  $('#analyzeBtn').onclick = async () => {
    $('#analyzeBtn').disabled = true;
    try { await detectScene(); } catch (e) { log('分析失败: ' + e.message); }
    $('#analyzeBtn').disabled = false;
  };
  $('#addCutBtn').onclick = () => {
    if (!state.current) return;
    const t = player.currentTime;
    buildSegments([...state.segments.slice(0, -1).map(s => s.end), t], state.current.duration, 0.2);
  };
  $('#clearCutsBtn').onclick = clearSegments;

  // ---------- 裁切预览 ----------
  function getCropRect() {
    const f = state.current;
    if (!f) return null;
    const canvas = $('#cropCanvas');
    const sw = f.width, sh = f.height;
    if (!$('#cropEnable').checked) return { x: 0, y: 0, w: sw, h: sh };
    const bottom = +$('#cropBottom').value || 0;
    let x = 0, y = 0, w = sw, h = Math.max(2, sh - bottom);
    const asp = $('#cropAspect').value;
    if (asp !== 'original') {
      const [aw, ah] = asp.split('/').map(Number);
      const target = aw / ah;
      if (w / h > target) { const nw = Math.round(h * target / 2) * 2; x += Math.round((w - nw) / 2); w = nw; }
      else { const nh = Math.round(w / target / 2) * 2; y += Math.round((h - nh) / 2); h = nh; }
    }
    return { x, y, w, h };
  }
  function drawCropFrame() {
    const f = state.current;
    if (!f) return;
    const v = document.createElement('video');
    v.src = f.url; v.muted = true;
    v.onloadeddata = () => {
      const canvas = $('#cropCanvas');
      const scale = Math.min(1, 480 / v.videoWidth);
      canvas.width = Math.round(v.videoWidth * scale);
      canvas.height = Math.round(v.videoHeight * scale);
      canvas.getContext('2d').drawImage(v, 0, 0, canvas.width, canvas.height);
      updateCropBox();
    };
  }
  function updateCropBox() {
    const f = state.current, r = getCropRect(), box = $('#cropBox');
    if (!f || !r) { box.style.display = 'none'; return; }
    const canvas = $('#cropCanvas');
    const sx = canvas.width / f.width, sy = canvas.height / f.height;
    box.style.display = $('#cropEnable').checked ? 'block' : 'none';
    box.style.left = (r.x * sx) + 'px'; box.style.top = (r.y * sy) + 'px';
    box.style.width = (r.w * sx) + 'px'; box.style.height = (r.h * sy) + 'px';
  }
  ['cropEnable','cropBottom','cropAspect'].forEach(id => $('#' + id).addEventListener('input', updateCropBox));

  // ---------- 标签切换 ----------
  document.querySelectorAll('.tab').forEach(t => t.onclick = () => {
    document.querySelectorAll('.tab').forEach(x => x.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach(x => x.classList.add('hidden'));
    t.classList.add('active');
    document.getElementById('tab-' + t.dataset.tab).classList.remove('hidden');
    if (t.dataset.tab === 'crop') drawCropFrame();
  });

  // ---------- 参数显示 ----------
  const bindRange = (id, label, fmt) => {
    const el = $('#' + id), out = $('#' + label);
    el.oninput = () => out.textContent = fmt ? fmt(el.value) : el.value;
  };
  bindRange('threshold', 'thVal'); bindRange('minLen', 'mlVal');
  bindRange('segSeconds', 'secVal'); bindRange('crf', 'crfVal');
  $('#algo').onchange = () => {
    $('#sceneParams').classList.toggle('hidden', $('#algo').value !== 'scene');
    $('#fixedParams').classList.toggle('hidden', $('#algo').value !== 'fixed');
  };

  // ---------- 导出 ----------
  function pickEncoder(width, height, fps) {
    const hw = $('#encoder').value === 'hardware';
    const codecs = hasWebCodecs
      ? (hw
        ? ['avc1.420028', 'avc1.42001f', 'vp09.00.10.08', 'av01.0.04M.08']
        : ['vp09.00.10.08', 'avc1.42001f'])
      : [];
    for (const codec of codecs) {
      if (VideoEncoder.isConfigSupported({ codec, width, height, bitrate: 4_000_000, framerate: fps })) {
        return codec;
      }
    }
    return null;
  }

  // 用 MediaRecorder 导出单段（兼容性最好，可含音频）
  async function exportSegmentMR(seg, index, rect, fps) {
    const stream = player.captureStream();
    const videoTrack = stream.getVideoTracks()[0];
    const mime = MediaRecorder.isTypeSupported('video/mp4;codecs=avc1') ? 'video/mp4' :
                 MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm';
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 4_000_000 });
    const chunks = [];
    rec.ondataavailable = e => e.data.size && chunks.push(e.data);
    const done = new Promise(res => rec.onstop = res);
    player.currentTime = seg.start;
    await new Promise(r => { player.onseeked = r; });
    player.playbackRate = 1;
    player.play();
    rec.start(100);
    await new Promise(resolve => {
      const tick = () => {
        if (player.currentTime >= seg.end - 0.02 || player.ended) { player.pause(); rec.stop(); resolve(); }
        else setTimeout(tick, 50);
      };
      setTimeout(tick, 50);
    });
    await done;
    player.pause();
    const blob = new Blob(chunks, { type: mime });
    downloadBlob(blob, `clip_${String(index + 1).padStart(3, '0')}.${mime.includes('mp4') ? 'mp4' : 'webm'}`);
  }

  function downloadBlob(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  $('#exportBtn').onclick = async () => {
    if (!state.current || !state.segments.length) { log('请先导入素材并分析出切片'); return; }
    const rect = getCropRect();
    const total = state.segments.length;
    $('#exportBtn').disabled = true;
    log(`开始导出 ${total} 个片段（裁切 ${$('#cropEnable').checked ? '开' : '关'}）`);
    // 网页版用 MediaRecorder 实时录制，逐段导出（可含音频、跨浏览器）
    for (let i = 0; i < total; i++) {
      setProgress(i / total, `导出第 ${i + 1}/${total} 段…`);
      try {
        await exportSegmentMR(state.segments[i], i, rect, 30);
        log(`✓ 第 ${i + 1} 段完成`);
      } catch (e) {
        log(`✗ 第 ${i + 1} 段失败: ${e.message}`);
      }
      await new Promise(r => setTimeout(r, 200));
    }
    setProgress(1, `导出完成 · ${total} 段`);
    log('全部完成');
    $('#exportBtn').disabled = false;
  };

  setProgress(0, '就绪');
})();
