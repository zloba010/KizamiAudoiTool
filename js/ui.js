const $ = (id) => document.getElementById(id);

const EQ_BANDS = 10;

export function setupEffectsScreen(engine) {
  const dropzone = $('dropzone');
  const fileInput = $('file-input');
  const btnChoose = $('btn-choose');
  const editor = $('editor');
  const fileName = $('file-name');
  const btnPlay = $('btn-play');
  const time = $('time');
  const status = $('status');
  const btnExport = $('btn-export');
  const btnReset = $('btn-reset');
  const waveformWrap = $('waveform-wrap');
  const waveformCanvas = $('waveform');
  const playhead = $('playhead');

  let currentFile = null;

  // --- Dropzone ---
  btnChoose.addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.click();
  });
  dropzone.addEventListener('click', (e) => {
    if (e.target === dropzone) fileInput.click();
  });
  fileInput.addEventListener('change', (e) => {
    if (e.target.files[0]) handleFile(e.target.files[0]);
  });
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('drag');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag');
    const f = e.dataTransfer.files[0];
    if (f) handleFile(f);
  });

  async function handleFile(file) {
    const isAudio = file.type.startsWith('audio/') ||
      /\.(mp3|wav|ogg|flac|m4a|aac|opus|wma|aiff)$/i.test(file.name);
    if (!isAudio) {
      setStatus('Это не аудиофайл', true);
      return;
    }
    setStatus('Декодирование…');
    try {
      await engine.loadFile(file);
      currentFile = file;
      fileName.textContent = file.name;
      dropzone.hidden = true;
      editor.hidden = false;
      playhead.style.left = '0%';
      updateTime(0);
      btnPlay.textContent = '▶';
      setStatus('');
      // Рисуем волновую форму после того, как редактор стал видим
      requestAnimationFrame(() => {
        drawWaveform(waveformCanvas, engine.audioBuffer.get());
      });
    } catch (err) {
      console.error(err);
      setStatus('Не удалось декодировать файл', true);
    }
  }

  function updateTime(p) {
    const cur = engine.duration * p;
    time.textContent = `${fmt(cur)} / ${fmt(engine.duration)}`;
  }

  function fmt(sec) {
    if (!isFinite(sec)) return '0:00';
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  // --- Playhead + время в RAF ---
  engine.onTick((p) => {
    updateTime(p);
    playhead.style.left = `${p * 100}%`;
    if (!engine._playing) btnPlay.textContent = '▶';
  });

  // --- Play / Pause ---
  btnPlay.addEventListener('click', async () => {
    await engine.ensureContext();
    if (engine._playing) {
      engine.pause();
      btnPlay.textContent = '▶';
    } else {
      await engine.play();
      btnPlay.textContent = '❚❚';
    }
  });

  // --- Клик по волновой форме = перемотка ---
  waveformWrap.addEventListener('click', (e) => {
    if (!engine.duration) return;
    const rect = waveformWrap.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const p = Math.max(0, Math.min(1, x / rect.width));
    engine.seekTo(p * engine.duration);
  });

  // --- Перерисовка волновой формы при ресайзе ---
  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (engine.audioBuffer) {
        drawWaveform(waveformCanvas, engine.audioBuffer.get());
      }
    }, 200);
  });

  // --- Привязка range-слайдеров ---
  function bindRange(id, outId, fmtFn, onChange) {
    const el = $(id);
    const out = $(outId);
    el.addEventListener('input', () => {
      const v = parseFloat(el.value);
      out.textContent = fmtFn(v);
      onChange(v);
    });
  }

  bindRange('bass', 'out-bass',
    (v) => `${v > 0 ? '+' : ''}${v} дБ`,
    (v) => engine.setParam('bass', v));
  bindRange('reverb', 'out-reverb',
    (v) => `${v}%`,
    (v) => engine.setParam('reverbWet', v / 100));
  bindRange('pitch', 'out-pitch',
    (v) => `${v > 0 ? '+' : ''}${v}`,
    (v) => engine.setParam('pitch', v));

  // --- 10 полос эквалайзера ---
  for (let i = 0; i < EQ_BANDS; i++) {
    const el = $(`eq-${i}`);
    if (!el) continue;
    el.addEventListener('input', () => {
      engine.setParam(`eq${i}`, parseFloat(el.value));
    });
  }

  // --- Сброс ---
  btnReset.addEventListener('click', () => {
    engine.resetParams();
    $('bass').value = 0; $('out-bass').textContent = '0 дБ';
    $('reverb').value = 20; $('out-reverb').textContent = '20%';
    $('pitch').value = 0; $('out-pitch').textContent = '0';
    for (let i = 0; i < EQ_BANDS; i++) {
      const el = $(`eq-${i}`);
      if (el) el.value = 0;
    }
  });

  // --- Экспорт ---
  btnExport.addEventListener('click', async () => {
    if (!currentFile) return;
    btnExport.disabled = true;
    setStatus('Обработка…');
    try {
      await engine.ensureContext();
      const blob = await engine.export();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = currentFile.name.replace(/\.[^.]+$/, '') + '_kizamia.wav';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setStatus('Готово. Файл скачан.');
    } catch (err) {
      console.error(err);
      setStatus('Ошибка экспорта: ' + err.message, true);
    } finally {
      btnExport.disabled = false;
    }
  });

  function setStatus(msg, isError = false) {
    status.textContent = msg;
    status.classList.toggle('error', isError);
  }
}

/**
 * Рисует волновую форму AudioBuffer на canvas.
 * Использует оба канала (если стерео) — берёт min/max по сэмплам
 * и усредняет по пикселям.
 */
function drawWaveform(canvas, audioBuffer) {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.floor(rect.width));
  const h = Math.max(1, Math.floor(rect.height));

  canvas.width = w * dpr;
  canvas.height = h * dpr;

  const ctx = canvas.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.scale(dpr, dpr);

  const numChannels = audioBuffer.numberOfChannels;
  const data0 = audioBuffer.getChannelData(0);
  const data1 = numChannels > 1 ? audioBuffer.getChannelData(1) : null;

  const step = Math.max(1, Math.floor(data0.length / w));
  const amp = h / 2;

  // Фоновая полоса-центр
  ctx.fillStyle = 'rgba(255,255,255,0.03)';
  ctx.fillRect(0, amp - 1, w, 2);

  ctx.fillStyle = '#7c5cff';
  for (let i = 0; i < w; i++) {
    let min = 1, max = -1;
    const start = i * step;
    const end = Math.min(start + step, data0.length);
    for (let j = start; j < end; j++) {
      const s0 = data0[j];
      if (s0 < min) min = s0;
      if (s0 > max) max = s0;
      if (data1) {
        const s1 = data1[j];
        if (s1 < min) min = s1;
        if (s1 > max) max = s1;
      }
    }
    const y1 = (1 + min) * amp;
    const y2 = (1 + max) * amp;
    const height = Math.max(1, y2 - y1);
    ctx.fillRect(i, y1, 1, height);
  }
}