const $ = (id) => document.getElementById(id);

/* ─────────── DSP-режим (фазовое вычитание) ─────────── */

/**
 * Улучшенное фазовое вычитание с filtfilt (прямой + обратный фильтр)
 * для фазовой точности. Удаляет центр (вокал), сохраняя бас.
 */
async function separateDSP(audioBuffer, target) {
  const sampleRate = audioBuffer.sampleRate;
  const numChannels = audioBuffer.numberOfChannels;
  if (numChannels < 2) {
    throw new Error('Для DSP-режима нужен стереофайл. AI-режим работает и с моно.');
  }

  const left = audioBuffer.getChannelData(0);
  const right = audioBuffer.getChannelData(1);
  const length = audioBuffer.length;

  // 1. Вычисляем разницу (L - R) — это "боковой" сигнал, в котором нет центра
  const diff = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    diff[i] = (left[i] - right[i]) * 0.5;
  }

  // 2. Применяем high-pass фильтр (filtfilt) к разнице, чтобы сохранить бас
  //    (бас часто тоже в центре, но его потеря делает минус "тонким")
  const cutoff = 150; // Гц
  const filtered = filtfiltHighpass(diff, sampleRate, cutoff);

  // 3. Инструментал = отфильтрованная разница
  //    Вокал = оригинал - инструментал (только для справки; DSP не даёт чистый вокал)
  const result = new AudioBuffer({
    length,
    numberOfChannels: 2,
    sampleRate
  });

  if (target === 'instrumental') {
    // Записываем инструментал в оба канала
    result.copyToChannel(filtered, 0);
    result.copyToChannel(filtered, 1);
  } else {
    // "Только вокал" через DSP: (L + R)/2 - filtered (приблизительно)
    const mid = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      mid[i] = (left[i] + right[i]) * 0.5;
    }
    const vocal = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      vocal[i] = mid[i] - filtered[i];
    }
    result.copyToChannel(vocal, 0);
    result.copyToChannel(vocal, 1);
  }

  return result;
}

/**
 * Фильтр высоких частот с применением filtfilt (прямой и обратный проход)
 * для устранения фазового сдвига. Реализация на основе биквадратного фильтра.
 */
function filtfiltHighpass(data, sampleRate, cutoff) {
  // Коэффициенты биквадратного high-pass (RBJ)
  const w0 = 2 * Math.PI * cutoff / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const Q = 0.707; // Butterworth
  const alpha = sinW0 / (2 * Q);

  const b0 = (1 + cosW0) / 2;
  const b1 = -(1 + cosW0);
  const b2 = (1 + cosW0) / 2;
  const a0 = 1 + alpha;
  const a1 = -2 * cosW0;
  const a2 = 1 - alpha;

  const B0 = b0 / a0, B1 = b1 / a0, B2 = b2 / a0;
  const A1 = a1 / a0, A2 = a2 / a0;

  // Прямой проход
  const forward = new Float32Array(data.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < data.length; i++) {
    const x = data[i];
    const y = B0 * x + B1 * x1 + B2 * x2 - A1 * y1 - A2 * y2;
    forward[i] = y;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
  }

  // Обратный проход (по развёрнутому сигналу)
  const result = new Float32Array(data.length);
  x1 = 0; x2 = 0; y1 = 0; y2 = 0;
  for (let i = data.length - 1; i >= 0; i--) {
    const x = forward[i];
    const y = B0 * x + B1 * x1 + B2 * x2 - A1 * y1 - A2 * y2;
    result[i] = y;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
  }

  return result;
}

/* ─────────── AI-режим (ONNX Runtime Web + web-audio-separation) ─────────── */

let separatorCache = new Map();

async function separateAI(audioBuffer, modelName, target, onProgress) {
  // Динамический импорт, чтобы не грузить тяжёлые зависимости, если AI не выбран
  const { createSeparator } = await import('web-audio-separation');

  // Создаём временный WAV из AudioBuffer, чтобы передать в separator
  const wavBlob = audioBufferToWavBlob(audioBuffer);
  const objectUrl = URL.createObjectURL(wavBlob);

  try {
    let separator = separatorCache.get(modelName);
    if (!separator) {
      separator = createSeparator(modelName);
      separatorCache.set(modelName, separator);
    }

    onProgress?.('Загрузка модели…');
    await separator.loadModel();

    onProgress?.('Разделение…');
    const stemUrls = await separator.separate(objectUrl);

    // stemUrls — массив Object URL. Порядок зависит от модели.
    // Для MDX-моделей обычно: [instrumental, vocals] или [vocals, instrumental].
    // Определяем по порядку: в web-audio-separation для UVR-MDX-NET-Voc_FT
    // первый — вокал, второй — инструментал. Для KARA_2 — наоборот (первый инструментал).
    let vocalUrl, instrumentalUrl;
    if (modelName === 'UVR_MDXNET_KARA_2') {
      instrumentalUrl = stemUrls[0];
      vocalUrl = stemUrls[1];
    } else {
      // UVR-MDX-NET-Voc_FT, Kim_Vocal_2 — первый вокал, второй инструментал
      vocalUrl = stemUrls[0];
      instrumentalUrl = stemUrls[1];
    }

    return { vocalUrl, instrumentalUrl };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/* ─────────── Утилиты ─────────── */

function audioBufferToWavBlob(buffer) {
  const numChannels = buffer.numberOfChannels;
  const sampleRate = buffer.sampleRate;
  const bitDepth = 16;
  const bytesPerSample = bitDepth / 8;
  const blockAlign = numChannels * bytesPerSample;
  const samples = buffer.length;
  const dataSize = samples * blockAlign;
  const ab = new ArrayBuffer(44 + dataSize);
  const view = new DataView(ab);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  const channels = [];
  for (let i = 0; i < numChannels; i++) channels.push(buffer.getChannelData(i));

  let offset = 44;
  for (let i = 0; i < samples; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const s = Math.max(-1, Math.min(1, channels[ch][i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
  }
  return new Blob([ab], { type: 'audio/wav' });
}

async function decodeFile(file) {
  const arrayBuffer = await file.arrayBuffer();
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  try {
    return await ctx.decodeAudioData(arrayBuffer.slice(0));
  } finally {
    ctx.close();
  }
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ─────────── UI ─────────── */

export function setupVocalScreen() {
  const dropzone = $('vocal-dropzone');
  const fileInput = $('vocal-file-input');
  const btnChoose = $('vocal-btn-choose');
  const fileNameEl = $('vocal-file-name');
  const panel = $('vocal-panel');
  const originalAudio = $('vocal-original-audio');
  const btnProcess = $('vocal-btn-process');
  const statusEl = $('vocal-status');
  const resultsEl = $('vocal-results');
  const vocalsCard = $('vocal-result-vocals-card');
  const instrumentalCard = $('vocal-result-instrumental-card');
  const vocalsAudio = $('vocal-result-vocals');
  const instrumentalAudio = $('vocal-result-instrumental');
  const downloadVocalsBtn = $('vocal-download-vocals');
  const downloadInstrumentalBtn = $('vocal-download-instrumental');
  const aiModelRow = $('vocal-ai-model-row');
  const aiModelSelect = $('vocal-ai-model');

  if (!dropzone) return;

  let currentFile = null;
  let currentAudioBuffer = null;
  let currentVocalUrl = null;
  let currentInstrumentalUrl = null;

  // Выбор режима
  document.querySelectorAll('input[name="vocal-mode"]').forEach(radio => {
    radio.addEventListener('change', () => {
      const mode = document.querySelector('input[name="vocal-mode"]:checked').value;
      aiModelRow.hidden = mode !== 'ai';
    });
  });

  // Dropzone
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
      /\.(mp3|wav|ogg|flac|m4a|aac|opus)$/i.test(file.name);
    if (!isAudio) {
      statusEl.textContent = 'Это не аудиофайл';
      statusEl.classList.add('error');
      return;
    }

    currentFile = file;
    fileNameEl.textContent = file.name;
    dropzone.hidden = true;
    panel.hidden = false;

    // Сбрасываем предыдущие результаты
    resetResults();

    // Устанавливаем исходник в плеер
    if (originalAudio.src) URL.revokeObjectURL(originalAudio.src);
    originalAudio.src = URL.createObjectURL(file);
    originalAudio.load();

    statusEl.textContent = 'Декодирование…';
    statusEl.classList.remove('error');

    try {
      currentAudioBuffer = await decodeFile(file);
      statusEl.textContent = 'Готово к обработке.';
    } catch (err) {
      console.error(err);
      statusEl.textContent = 'Не удалось декодировать файл.';
      statusEl.classList.add('error');
    }
  }

  function resetResults() {
    resultsEl.hidden = true;
    vocalsCard.hidden = true;
    instrumentalCard.hidden = true;
    if (currentVocalUrl) { URL.revokeObjectURL(currentVocalUrl); currentVocalUrl = null; }
    if (currentInstrumentalUrl) { URL.revokeObjectURL(currentInstrumentalUrl); currentInstrumentalUrl = null; }
    vocalsAudio.src = '';
    instrumentalAudio.src = '';
  }

  btnProcess.addEventListener('click', async () => {
    if (!currentAudioBuffer) {
      statusEl.textContent = 'Сначала загрузите аудиофайл.';
      statusEl.classList.add('error');
      return;
    }

    const mode = document.querySelector('input[name="vocal-mode"]:checked').value;
    const target = document.querySelector('input[name="vocal-target"]:checked').value;
    const modelName = aiModelSelect.value;

    btnProcess.disabled = true;
    resetResults();
    statusEl.textContent = 'Обработка…';
    statusEl.classList.remove('error');

    try {
      if (mode === 'dsp') {
        const resultBuffer = await separateDSP(currentAudioBuffer, target);
        const blob = audioBufferToWavBlob(resultBuffer);
        const url = URL.createObjectURL(blob);

        if (target === 'instrumental') {
          showResult('instrumental', url);
        } else {
          showResult('vocals', url);
        }
        statusEl.textContent = 'Готово (DSP).';
      } else {
        // AI-режим
        const onProgress = (msg) => { statusEl.textContent = msg; };
        const { vocalUrl, instrumentalUrl } = await separateAI(
          currentAudioBuffer,
          modelName,
          target,
          onProgress
        );

        if (vocalUrl) showResult('vocals', vocalUrl);
        if (instrumentalUrl) showResult('instrumental', instrumentalUrl);
        statusEl.textContent = 'Готово (AI).';
      }
      resultsEl.hidden = false;
    } catch (err) {
      console.error(err);
      statusEl.textContent = 'Ошибка: ' + (err.message || 'не удалось обработать');
      statusEl.classList.add('error');
    } finally {
      btnProcess.disabled = false;
    }
  });

  function showResult(type, url) {
    if (type === 'vocals') {
      currentVocalUrl = url;
      vocalsAudio.src = url;
      vocalsCard.hidden = false;
    } else {
      currentInstrumentalUrl = url;
      instrumentalAudio.src = url;
      instrumentalCard.hidden = false;
    }
  }

  downloadVocalsBtn.addEventListener('click', () => {
    if (!currentVocalUrl) return;
    fetch(currentVocalUrl).then(r => r.blob()).then(blob => {
      const base = (currentFile?.name || 'audio').replace(/\.[^.]+$/, '');
      downloadBlob(blob, `${base}_vocals.wav`);
    });
  });

  downloadInstrumentalBtn.addEventListener('click', () => {
    if (!currentInstrumentalUrl) return;
    fetch(currentInstrumentalUrl).then(r => r.blob()).then(blob => {
      const base = (currentFile?.name || 'audio').replace(/\.[^.]+$/, '');
      downloadBlob(blob, `${base}_instrumental.wav`);
    });
  });
}