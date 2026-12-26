const $ = (id) => document.getElementById(id);

const NOISE_GATE_URL = new URL('./noise-gate-processor.js', import.meta.url).href;

/* ─────────── DSP-константы (единый источник правды) ─────────── */

const HP_FREQ_ON  = 60;     // Гц — когда шумоподавление включено
const HP_FREQ_OFF = 20;     // Гц — почти прозрачно (bypass)
const HP_Q        = 0.7;

const COMP_THRESHOLD = -20;   // дБ
const COMP_RATIO     = 3;     // 3:1
const COMP_KNEE      = 10;    // дБ
const COMP_ATTACK    = 0.010; // с
const COMP_RELEASE   = 0.200; // с
const COMP_MAKEUP    = 3.0;   // ~+9.5 дБ

const NORM_TARGET_DB = -1;    // дБFS пиковая цель
const NORM_MIN_PEAK  = 0.003; // −50 dBFS — ниже считаем тишиной
const NORM_MAX_GAIN  = 4.0;   // +12 дБ максимум

const RECORDER_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/ogg;codecs=opus',
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  ''
];

/* ─────────── Утилиты ─────────── */

function pickMimeType() {
  if (typeof MediaRecorder === 'undefined') return '';
  for (const mime of RECORDER_MIME_CANDIDATES) {
    if (mime === '') return '';
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return '';
}

function mimeToExt(mime) {
  if (!mime) return 'webm';
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('ogg')) return 'ogg';
  if (mime.includes('mp4')) return 'm4a';
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3';
  return 'webm';
}

function extLabel(ext) {
  return { webm: 'WebM', ogg: 'OGG', m4a: 'M4A', mp3: 'MP3', wav: 'WAV' }[ext] || ext.toUpperCase();
}

function makeFileName(ext) {
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `recording_${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}_${p(now.getHours())}-${p(now.getMinutes())}-${p(now.getSeconds())}.${ext}`;
}

function fmtTime(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/* ─────────── Кодировщики ─────────── */

let lamePromise = null;

function loadLame() {
  if (lamePromise) return lamePromise;
  lamePromise = new Promise((resolve, reject) => {
    if (window.lamejs) return resolve(window.lamejs);
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/lamejs@1.2.1/lame.min.js';
    script.onload = () => {
      if (window.lamejs) resolve(window.lamejs);
      else reject(new Error('MP3-энкодер не инициализирован'));
    };
    script.onerror = () => reject(new Error('Не удалось загрузить MP3-энкодер'));
    document.head.appendChild(script);
  });
  return lamePromise;
}

async function decodeBlob(blob) {
  const arrayBuffer = await blob.arrayBuffer();
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  try {
    return await ctx.decodeAudioData(arrayBuffer);
  } finally {
    ctx.close();
  }
}

function float32ToInt16(float32) {
  const int16 = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
  }
  return int16;
}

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

/**
 * Пиковая нормализация к targetDb (по умолчанию −1 dBFS).
 * - Усиление ограничено NORM_MAX_GAIN (+12 дБ) — не «вытягиваем» шум.
 * - Записи с пиком ниже NORM_MIN_PEAK (−50 dBFS) считаем тишиной и не трогаем.
 * - Без жёсткого клиппинга: применяем gain, затем мягко ограничиваем по targetLinear.
 */
function normalizeAudioBuffer(buffer, targetDb = NORM_TARGET_DB) {
  const targetLinear = Math.pow(10, targetDb / 20);

  let peak = 0;
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < data.length; i++) {
      const a = Math.abs(data[i]);
      if (a > peak) peak = a;
    }
  }

  if (peak < NORM_MIN_PEAK) return buffer;

  const desiredGain = targetLinear / peak;
  const gain = Math.min(desiredGain, NORM_MAX_GAIN);

  if (Math.abs(gain - 1) < 0.05) return buffer;

  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < data.length; i++) {
      let v = data[i] * gain;
      if (v > targetLinear) v = targetLinear;
      else if (v < -targetLinear) v = -targetLinear;
      data[i] = v;
    }
  }
  return buffer;
}

async function blobToWav(blob, normalize = false) {
  const audioBuffer = await decodeBlob(blob);
  if (normalize) normalizeAudioBuffer(audioBuffer, NORM_TARGET_DB);
  return audioBufferToWavBlob(audioBuffer);
}

async function blobToMp3(blob, normalize = false) {
  const audioBuffer = await decodeBlob(blob);
  if (normalize) normalizeAudioBuffer(audioBuffer, NORM_TARGET_DB);
  const lame = await loadLame();
  const channels = Math.min(2, audioBuffer.numberOfChannels);
  const encoder = new lame.Mp3Encoder(channels, audioBuffer.sampleRate, 128);
  const left = float32ToInt16(audioBuffer.getChannelData(0));
  const right = channels > 1 ? float32ToInt16(audioBuffer.getChannelData(1)) : null;
  const blockSize = 1152;
  const mp3Data = [];

  if (channels > 1) {
    for (let i = 0; i < left.length; i += blockSize) {
      const l = left.subarray(i, i + blockSize);
      const r = right.subarray(i, i + blockSize);
      const buf = encoder.encodeBuffer(l, r);
      if (buf.length > 0) mp3Data.push(new Int8Array(buf));
    }
  } else {
    for (let i = 0; i < left.length; i += blockSize) {
      const l = left.subarray(i, i + blockSize);
      const buf = encoder.encodeBuffer(l);
      if (buf.length > 0) mp3Data.push(new Int8Array(buf));
    }
  }
  const flush = encoder.flush();
  if (flush.length > 0) mp3Data.push(new Int8Array(flush));
  return new Blob(mp3Data, { type: 'audio/mpeg' });
}

/* ─────────── Движок записи ─────────── */

class RecorderEngine {
  constructor() {
    this.stream = null;
    this.mediaRecorder = null;
    this.chunks = [];
    this.state = 'idle'; // idle | recording | paused

    this.audioContext = null;
    this.source = null;
    this.highpass = null;
    this.gate = null;
    this.compressor = null;
    this.makeupGain = null;
    this.analyser = null;
    this.destination = null;

    this.startTime = 0;
    this.pausedAt = 0;
    this.pausedTotal = 0;
    this.rafId = null;

    this.onTick = null;
    this.onLevel = null;
    this.mimeType = '';

    // Все три инструмента выключены по умолчанию — «чистый» сигнал
    this.settings = {
      noiseReduction: false,
      noiseThreshold: -40,
      compressor: false,
      normalize: false,
    };

    this._registeredContexts = new WeakSet();
  }

  setSettings(settings) {
    this.settings = { ...this.settings, ...settings };
    if (this.highpass) {
      this.highpass.frequency.value = this.settings.noiseReduction ? HP_FREQ_ON : HP_FREQ_OFF;
    }
    if (this.gate) {
      this.gate.parameters.get('enabled').value = this.settings.noiseReduction ? 1 : 0;
      this.gate.parameters.get('threshold').value = this.settings.noiseThreshold;
    }
    if (this.compressor) {
      this.compressor.threshold.value = this.settings.compressor ? COMP_THRESHOLD : 0;
      this.compressor.knee.value      = this.settings.compressor ? COMP_KNEE : 0;
      this.compressor.ratio.value     = this.settings.compressor ? COMP_RATIO : 1;
      this.compressor.attack.value    = COMP_ATTACK;
      this.compressor.release.value   = COMP_RELEASE;
    }
    if (this.makeupGain) {
      this.makeupGain.gain.value = this.settings.compressor ? COMP_MAKEUP : 1.0;
    }
  }

  _getElapsedMs() {
    if (this.state === 'idle') return 0;
    if (this.state === 'paused') {
      return Math.max(0, this.pausedAt - this.startTime - this.pausedTotal);
    }
    return Math.max(0, Date.now() - this.startTime - this.pausedTotal);
  }

  async _ensureWorkletRegistered() {
    if (this._registeredContexts.has(this.audioContext)) return;
    await this.audioContext.audioWorklet.addModule(NOISE_GATE_URL);
    this._registeredContexts.add(this.audioContext);
  }

  async start(deviceId) {
    if (this.state !== 'idle') return;

    // Флаги браузерной обработки. Auto gain — off, чтобы не конфликтовать с нашим компрессором.
    const baseConstraints = {
      noiseSuppression: true,
      echoCancellation: false,
      autoGainControl: false,
    };

    const tryGet = async (id) => {
      const audio = id ? { ...baseConstraints, deviceId: { exact: id } } : baseConstraints;
      return navigator.mediaDevices.getUserMedia({ audio });
    };

    let stream;
    try {
      stream = await tryGet(deviceId);
    } catch (err) {
      if (deviceId && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
        stream = await tryGet(null);
      } else {
        throw err;
      }
    }

    this.stream = stream;

    const Ctx = window.AudioContext || window.webkitAudioContext;
    this.audioContext = new Ctx();
    if (this.audioContext.state === 'suspended') {
      await this.audioContext.resume();
    }

    this.source = this.audioContext.createMediaStreamSource(this.stream);

    // 1. Фильтр НЧ
    this.highpass = this.audioContext.createBiquadFilter();
    this.highpass.type = 'highpass';
    this.highpass.frequency.value = this.settings.noiseReduction ? HP_FREQ_ON : HP_FREQ_OFF;
    this.highpass.Q.value = HP_Q;

    this.source.connect(this.highpass);

    // 2. Шумовой шлюз (AudioWorklet). При отсутствии audioWorklet — пропускаем.
    this.gate = null;
    if (this.audioContext.audioWorklet) {
      try {
        await this._ensureWorkletRegistered();
        this.gate = new AudioWorkletNode(this.audioContext, 'noise-gate', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        this.gate.parameters.get('threshold').value = this.settings.noiseThreshold;
        this.gate.parameters.get('enabled').value = this.settings.noiseReduction ? 1 : 0;
        this.highpass.connect(this.gate);
      } catch (err) {
        console.warn('Noise gate worklet не загрузился, работаем без него:', err);
        this.gate = null;
      }
    }

    // 3. Компрессор
    this.compressor = this.audioContext.createDynamicsCompressor();
    this.compressor.threshold.value = this.settings.compressor ? COMP_THRESHOLD : 0;
    this.compressor.knee.value      = this.settings.compressor ? COMP_KNEE : 0;
    this.compressor.ratio.value     = this.settings.compressor ? COMP_RATIO : 1;
    this.compressor.attack.value    = COMP_ATTACK;
    this.compressor.release.value   = COMP_RELEASE;

    // 4. Makeup-гейн (после компрессора)
    this.makeupGain = this.audioContext.createGain();
    this.makeupGain.gain.value = this.settings.compressor ? COMP_MAKEUP : 1.0;

    // 5. Анализатор (для визуализации)
    this.analyser = this.audioContext.createAnalyser();
    this.analyser.fftSize = 1024;
    this.analyser.smoothingTimeConstant = 0.6;

    // 6. Назначение для MediaRecorder
    this.destination = this.audioContext.createMediaStreamDestination();

    // Сборка цепочки: source → highpass → [gate] → compressor → makeup → analyser → destination
    if (this.gate) {
      this.gate.connect(this.compressor);
    } else {
      this.highpass.connect(this.compressor);
    }
    this.compressor.connect(this.makeupGain);
    this.makeupGain.connect(this.analyser);
    this.analyser.connect(this.destination);

    // MediaRecorder
    const requested = pickMimeType();
    const options = requested ? { mimeType: requested } : {};
    this.mediaRecorder = new MediaRecorder(this.destination.stream, options);
    this.mimeType = this.mediaRecorder.mimeType || requested || '';

    this.chunks = [];
    this.mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data);
    };

    this.mediaRecorder.start();

    this.startTime = Date.now();
    this.pausedTotal = 0;
    this.pausedAt = 0;
    this.state = 'recording';
    this._startRaf();
  }

  pause() {
    if (this.state !== 'recording' || !this.mediaRecorder) return;
    this.mediaRecorder.pause();
    this.state = 'paused';
    this.pausedAt = Date.now();
    this.onTick?.(this._getElapsedMs());
  }

  resume() {
    if (this.state !== 'paused' || !this.mediaRecorder) return;
    this.mediaRecorder.resume();
    this.pausedTotal += Date.now() - this.pausedAt;
    this.pausedAt = 0;
    this.state = 'recording';
  }

  async stop() {
    if (!this.mediaRecorder || this.state === 'idle') return null;

    return new Promise((resolve) => {
      const finalDurationMs = this._getElapsedMs();

      this.mediaRecorder.onstop = () => {
        const blob = new Blob(this.chunks, { type: this.mimeType || 'audio/webm' });
        this.chunks = [];
        this._cleanup();
        this.state = 'idle';
        this._stopRaf();
        resolve({ blob, durationMs: finalDurationMs, mimeType: this.mimeType });
      };

      try {
        this.mediaRecorder.stop();
      } catch (e) {
        this._cleanup();
        this.state = 'idle';
        this._stopRaf();
        resolve({ blob: null, durationMs: finalDurationMs, mimeType: this.mimeType });
      }
    });
  }

  _cleanup() {
    const disconnect = (node) => { if (node) { try { node.disconnect(); } catch (_) {} } };

    disconnect(this.source);
    disconnect(this.highpass);
    disconnect(this.gate);
    disconnect(this.compressor);
    disconnect(this.makeupGain);
    disconnect(this.analyser);
    disconnect(this.destination);

    this.source = null;
    this.highpass = null;
    this.gate = null;
    this.compressor = null;
    this.makeupGain = null;
    this.analyser = null;
    this.destination = null;

    if (this.stream) {
      this.stream.getTracks().forEach(t => { try { t.stop(); } catch (_) {} });
      this.stream = null;
    }
    if (this.audioContext) {
      try { this.audioContext.close(); } catch (_) {}
      this.audioContext = null;
    }
    this.mediaRecorder = null;
  }

  _startRaf() {
    if (!this.analyser) return;
    const buffer = new Float32Array(this.analyser.fftSize);

    const loop = () => {
      if (this.state === 'idle') return;
      this.onTick?.(this._getElapsedMs());
      if (this.state === 'recording' && this.analyser) {
        this.analyser.getFloatTimeDomainData(buffer);
        let sum = 0, peak = 0;
        for (let i = 0; i < buffer.length; i++) {
          const v = buffer[i];
          sum += v * v;
          const a = Math.abs(v);
          if (a > peak) peak = a;
        }
        const rms = Math.sqrt(sum / buffer.length);
        this.onLevel?.(rms, peak, buffer);
      }
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  _stopRaf() {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = null;
  }
}

/* ─────────── UI ─────────── */

let currentPlaying = null;

export function setupRecorderScreen() {
  const micSelect = $('mic-select');
  const btnRefreshMics = $('btn-refresh-mics');
  const micStatus = $('mic-status');
  const waveformCanvas = $('recorder-waveform');
  const meterFill = $('recorder-meter-fill');
  const timeEl = $('recorder-time');
  const btnStart = $('btn-rec-start');
  const btnPause = $('btn-rec-pause');
  const btnStop = $('btn-rec-stop');
  const listEl = $('recordings-list');
  const emptyEl = $('recordings-empty');
  const countEl = $('recordings-count');

  const noiseReductionCb = $('opt-noise-reduction');
  const noiseThresholdSlider = $('opt-noise-threshold');
  const outNoiseThreshold = $('out-noise-threshold');
  const compressorCb = $('opt-compressor');
  const normalizeCb = $('opt-normalize');

  if (!micSelect) return;

  const engine = new RecorderEngine();
  const recordings = [];

  /* — Проверка возможностей браузера — */

  if (typeof MediaRecorder === 'undefined') {
    micStatus.textContent = 'Ваш браузер не поддерживает запись с микрофона.';
    micStatus.classList.add('error');
    btnStart.disabled = true;
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    micStatus.textContent = 'Запись доступна только по HTTPS или на localhost.';
    micStatus.classList.add('error');
    btnStart.disabled = true;
    return;
  }

  /* — Настройки — */

  function syncSettingsToEngine() {
    engine.setSettings({
      noiseReduction: noiseReductionCb.checked,
      noiseThreshold: parseFloat(noiseThresholdSlider.value),
      compressor: compressorCb.checked,
      normalize: normalizeCb.checked,
    });
  }

  function updateThresholdUI() {
    const v = parseFloat(noiseThresholdSlider.value);
    outNoiseThreshold.textContent = `${v} дБ`;
    noiseThresholdSlider.disabled = !noiseReductionCb.checked;
  }

  noiseReductionCb.addEventListener('change', () => {
    updateThresholdUI();
    syncSettingsToEngine();
  });
  noiseThresholdSlider.addEventListener('input', () => {
    updateThresholdUI();
    syncSettingsToEngine();
  });
  compressorCb.addEventListener('change', syncSettingsToEngine);
  normalizeCb.addEventListener('change', syncSettingsToEngine);

  function setSettingsDisabled(disabled) {
    noiseReductionCb.disabled = disabled;
    noiseThresholdSlider.disabled = disabled || !noiseReductionCb.checked;
    compressorCb.disabled = disabled;
    normalizeCb.disabled = disabled;
  }

  updateThresholdUI();
  syncSettingsToEngine();

  /* — Список устройств — */

  async function refreshDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      micStatus.textContent = 'Устройства недоступны в этом браузере.';
      micStatus.classList.add('error');
      return;
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices.filter(d => d.kind === 'audioinput');
      const prev = micSelect.value;
      micSelect.innerHTML = '';
      if (inputs.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'Микрофон не найден';
        micSelect.appendChild(opt);
        micStatus.textContent = 'Подключите микрофон и обновите список.';
        micStatus.classList.add('error');
        return;
      }
      inputs.forEach((d, i) => {
        const opt = document.createElement('option');
        opt.value = d.deviceId;
        opt.textContent = d.label || `Микрофон ${i + 1}`;
        micSelect.appendChild(opt);
      });
      if (prev && [...micSelect.options].some(o => o.value === prev)) {
        micSelect.value = prev;
      }
      micStatus.textContent = '';
      micStatus.classList.remove('error');
    } catch (err) {
      console.error(err);
      micStatus.textContent = 'Не удалось получить список устройств.';
      micStatus.classList.add('error');
    }
  }

  btnRefreshMics?.addEventListener('click', refreshDevices);
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', refreshDevices);
  }

  /* — Визуализация — */

  const canvasCtx = waveformCanvas.getContext('2d');

  function drawWaveform(buffer) {
    const dpr = window.devicePixelRatio || 1;
    const rect = waveformCanvas.getBoundingClientRect();
    const w = Math.max(1, Math.floor(rect.width));
    const h = Math.max(1, Math.floor(rect.height));
    if (waveformCanvas.width !== w * dpr || waveformCanvas.height !== h * dpr) {
      waveformCanvas.width = w * dpr;
      waveformCanvas.height = h * dpr;
    }
    canvasCtx.setTransform(1, 0, 0, 1, 0, 0);
    canvasCtx.scale(dpr, dpr);
    canvasCtx.clearRect(0, 0, w, h);

    canvasCtx.fillStyle = 'rgba(255,255,255,0.05)';
    canvasCtx.fillRect(0, h / 2 - 1, w, 2);

    const barWidth = 3;
    const gap = 2;
    const barCount = Math.floor(w / (barWidth + gap));
    if (barCount < 1) return;

    const step = Math.max(1, Math.floor(buffer.length / barCount));

    for (let i = 0; i < barCount; i++) {
      const start = i * step;
      const end = Math.min(start + step, buffer.length);
      let max = 0;
      for (let j = start; j < end; j++) {
        const v = Math.abs(buffer[j]);
        if (v > max) max = v;
      }
      const barHeight = Math.min(h, max * h);
      const x = i * (barWidth + gap);
      const y = (h - barHeight) / 2;
      canvasCtx.fillStyle = '#7c5cff';
      canvasCtx.fillRect(x, y, barWidth, barHeight);
    }
  }

  function clearWaveform() {
    const dpr = window.devicePixelRatio || 1;
    const rect = waveformCanvas.getBoundingClientRect();
    const w = Math.max(1, Math.floor(rect.width));
    const h = Math.max(1, Math.floor(rect.height));
    waveformCanvas.width = w * dpr;
    waveformCanvas.height = h * dpr;
    canvasCtx.setTransform(1, 0, 0, 1, 0, 0);
    canvasCtx.scale(dpr, dpr);
    canvasCtx.clearRect(0, 0, w, h);
    canvasCtx.fillStyle = 'rgba(255,255,255,0.05)';
    canvasCtx.fillRect(0, h / 2 - 1, w, 2);
  }

  function setLevel(rms, peak) {
    const db = rms > 0 ? 20 * Math.log10(rms) : -100;
    const level = Math.max(0, Math.min(1, (db + 60) / 60));
    meterFill.style.width = `${level * 100}%`;
    if (peak >= 0.99) meterFill.classList.add('over');
    else meterFill.classList.remove('over');
  }

  function resetLevel() {
    meterFill.style.width = '0%';
    meterFill.classList.remove('over');
  }

  engine.onTick = (ms) => { timeEl.textContent = fmtTime(ms); };
  engine.onLevel = (rms, peak, buffer) => {
    setLevel(rms, peak);
    drawWaveform(buffer);
  };

  /* — Управление записью — */

  btnStart.addEventListener('click', async () => {
    btnStart.disabled = true;
    micStatus.textContent = 'Запрос доступа к микрофону…';
    micStatus.classList.remove('error');

    syncSettingsToEngine();
    setSettingsDisabled(true);

    try {
      await engine.start(micSelect.value || undefined);
      btnPause.disabled = false;
      btnStop.disabled = false;
      micSelect.disabled = true;
      btnRefreshMics.disabled = true;
      micStatus.textContent = '';
      refreshDevices();
    } catch (err) {
      console.error(err);
      btnStart.disabled = false;
      setSettingsDisabled(false);
      let msg = 'Не удалось начать запись.';
      if (err.name === 'NotAllowedError' || err.name === 'SecurityError') {
        msg = 'Доступ к микрофону запрещён. Разрешите доступ в настройках браузера и попробуйте снова.';
      } else if (err.name === 'NotFoundError' || err.name === 'OverconstrainedError') {
        msg = 'Микрофон не найден. Подключите устройство и обновите список.';
      } else if (err.name === 'NotReadableError') {
        msg = 'Микрофон занят другим приложением.';
      } else if (err.message) {
        msg = 'Ошибка: ' + err.message;
      }
      micStatus.textContent = msg;
      micStatus.classList.add('error');
    }
  });

  btnPause.addEventListener('click', () => {
    if (engine.state === 'recording') {
      engine.pause();
      btnPause.textContent = '▶ Продолжить';
      btnPause.classList.add('active');
    } else if (engine.state === 'paused') {
      engine.resume();
      btnPause.textContent = '⏸ Пауза';
      btnPause.classList.remove('active');
    }
  });

  btnStop.addEventListener('click', async () => {
    btnStop.disabled = true;
    btnPause.disabled = true;
    btnStart.disabled = true;

    try {
      const result = await engine.stop();
      resetLevel();
      clearWaveform();
      timeEl.textContent = '00:00';
      btnPause.textContent = '⏸ Пауза';
      btnPause.classList.remove('active');
      micSelect.disabled = false;
      btnRefreshMics.disabled = false;
      btnStart.disabled = false;
      setSettingsDisabled(false);

      if (result && result.blob && result.blob.size > 0) {
        addRecording(result);
      } else if (result) {
        micStatus.textContent = 'Запись слишком короткая — файл не сохранён.';
        micStatus.classList.add('error');
      }
    } catch (err) {
      console.error(err);
      micStatus.textContent = 'Ошибка при остановке записи.';
      micStatus.classList.add('error');
      btnStart.disabled = false;
      setSettingsDisabled(false);
    }
  });

  /* — Записи — */

  function addRecording({ blob, durationMs, mimeType }) {
    const ext = mimeToExt(mimeType);
    const name = makeFileName(ext);
    const url = URL.createObjectURL(blob);
    const recording = {
      id: 'rec_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
      name,
      ext,
      blob,
      url,
      durationSec: durationMs / 1000,
      mimeType,
    };
    recordings.unshift(recording);
    emptyEl.hidden = true;
    countEl.textContent = String(recordings.length);
    listEl.prepend(buildCard(recording));
  }

  function buildCard(recording) {
    const card = document.createElement('div');
    card.className = 'recording-card';
    card.dataset.id = recording.id;

    const audio = new Audio(recording.url);
    audio.preload = 'metadata';

    card.innerHTML = `
      <div class="recording-header">
        <span class="recording-name" title="${recording.name}">${recording.name}</span>
        <span class="recording-duration">${fmtTime(recording.durationSec * 1000)}</span>
      </div>
      <div class="recording-player">
        <button class="recording-play" aria-label="Воспроизвести">▶</button>
        <input type="range" class="recording-progress" min="0" max="1000" value="0" aria-label="Прогресс">
        <span class="recording-time">0:00 / ${fmtTime(recording.durationSec * 1000)}</span>
        <select class="recording-speed" title="Скорость">
          <option value="0.75">0.75×</option>
          <option value="1" selected>1×</option>
          <option value="1.25">1.25×</option>
        </select>
      </div>
      <div class="recording-actions">
        <select class="recording-format" title="Формат скачивания">
          <option value="original">Оригинал (${extLabel(recording.ext)})</option>
          <option value="wav">WAV</option>
          <option value="mp3">MP3</option>
        </select>
        <button class="recording-download">⤓ Скачать</button>
        <button class="recording-delete">🗑 Удалить</button>
      </div>
    `;

    const playBtn = card.querySelector('.recording-play');
    const progress = card.querySelector('.recording-progress');
    const timeLabel = card.querySelector('.recording-time');
    const speedSel = card.querySelector('.recording-speed');
    const formatSel = card.querySelector('.recording-format');
    const downloadBtn = card.querySelector('.recording-download');
    const deleteBtn = card.querySelector('.recording-delete');

    function getDuration() {
      if (isFinite(audio.duration) && audio.duration > 0) return audio.duration;
      return recording.durationSec;
    }

    playBtn.addEventListener('click', () => {
      if (audio.paused) {
        if (currentPlaying && currentPlaying.audio !== audio) {
          try { currentPlaying.audio.pause(); } catch (_) {}
        }
        audio.play().catch(err => console.error(err));
        currentPlaying = { audio };
      } else {
        audio.pause();
      }
    });

    audio.addEventListener('play', () => { playBtn.textContent = '❚❚'; });
    audio.addEventListener('pause', () => { playBtn.textContent = '▶'; });
    audio.addEventListener('ended', () => {
      playBtn.textContent = '▶';
      progress.value = 0;
      timeLabel.textContent = `0:00 / ${fmtTime(getDuration() * 1000)}`;
    });
    audio.addEventListener('loadedmetadata', () => {
      timeLabel.textContent = `0:00 / ${fmtTime(getDuration() * 1000)}`;
    });
    audio.addEventListener('timeupdate', () => {
      const dur = getDuration();
      if (dur > 0) {
        progress.value = Math.round((audio.currentTime / dur) * 1000);
        timeLabel.textContent = `${fmtTime(audio.currentTime * 1000)} / ${fmtTime(dur * 1000)}`;
      }
    });

    progress.addEventListener('input', () => {
      const dur = getDuration();
      if (dur > 0) audio.currentTime = (progress.value / 1000) * dur;
    });

    speedSel.addEventListener('change', () => {
      audio.playbackRate = parseFloat(speedSel.value);
    });

    downloadBtn.addEventListener('click', async () => {
      const fmt = formatSel.value;
      downloadBtn.disabled = true;
      const originalText = downloadBtn.textContent;
      downloadBtn.textContent = '…';
      try {
        let blob, ext;
        if (fmt === 'original') {
          blob = recording.blob;
          ext = recording.ext;
        } else if (fmt === 'wav') {
          blob = await blobToWav(recording.blob, normalizeCb.checked);
          ext = 'wav';
        } else if (fmt === 'mp3') {
          blob = await blobToMp3(recording.blob, normalizeCb.checked);
          ext = 'mp3';
        }
        const filename = recording.name.replace(/\.[^.]+$/, '') + '.' + ext;
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch (err) {
        console.error(err);
        alert('Не удалось скачать: ' + err.message);
      } finally {
        downloadBtn.disabled = false;
        downloadBtn.textContent = originalText;
      }
    });

    deleteBtn.addEventListener('click', () => {
      try { audio.pause(); } catch (_) {}
      audio.src = '';
      if (currentPlaying && currentPlaying.audio === audio) currentPlaying = null;
      URL.revokeObjectURL(recording.url);
      const idx = recordings.findIndex(r => r.id === recording.id);
      if (idx >= 0) recordings.splice(idx, 1);
      card.remove();
      countEl.textContent = String(recordings.length);
      if (recordings.length === 0) emptyEl.hidden = false;
    });

    return card;
  }

  /* — Стартовое состояние — */

  refreshDevices();
  clearWaveform();
  emptyEl.hidden = recordings.length > 0;
  countEl.textContent = String(recordings.length);

  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (engine.state === 'idle') clearWaveform();
    }, 200);
  });
}