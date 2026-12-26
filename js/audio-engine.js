import * as Tone from 'tone';
import { SoundTouchNode, processOffline } from 'https://esm.sh/@soundtouchjs/audio-worklet@2.1.1';

// Низкий бас: строго 30–60 Hz (пеакинг, 1 октава)
const BASS_FREQ = 45;
const BASS_Q = 1.414;

// 10-полосный эквалайзер: все полосы ≥ 80 Hz, чтобы не пересекаться с басом
const EQ_FREQS = [80, 160, 320, 640, 1250, 2500, 5000, 8000, 12000, 16000];
const EQ_Q = 1.414;

const PROCESSOR_URL = new URL('./soundtouch-processor.js', import.meta.url).href;

export class AudioEngine {
  constructor() {
    this.audioBuffer = null;
    this.player = null;
    this.nodes = {};
    this.chain = null;
    this.params = {
      bass: 0, reverbWet: 0.2, pitch: 0,
      eq0: 0, eq1: 0, eq2: 0, eq3: 0, eq4: 0,
      eq5: 0, eq6: 0, eq7: 0, eq8: 0, eq9: 0
    };
    this.duration = 0;
    this._playing = false;
    this._pausedAt = 0;
    this._startedAt = 0;
    this._baseOffset = 0;
    this._raf = null;
    this._onTick = null;
    this._workletRegistered = false;
    this._playGen = 0;
  }

  _ensureNativeContext() {
    const raw = Tone.getContext().rawContext;
    const NativeCtor = window.AudioContext || window.webkitAudioContext;
    if (raw instanceof NativeCtor) return;

    const nativeCtx = new NativeCtor();
    const toneCtx = new Tone.Context(nativeCtx);
    Tone.setContext(toneCtx, true);
    this._workletRegistered = false;
  }

  async ensureContext() {
    this._ensureNativeContext();
    if (Tone.context.state !== 'running') await Tone.start();
  }

  async _ensureWorkletRegistered() {
    if (this._workletRegistered) return;
    const rawCtx = Tone.getContext().rawContext;
    await SoundTouchNode.register(rawCtx, PROCESSOR_URL);
    this._workletRegistered = true;
  }

  async loadFile(file) {
    this._ensureNativeContext();
    await this.ensureContext();

    const ab = await file.arrayBuffer();
    const raw = Tone.getContext().rawContext;
    const decoded = await raw.decodeAudioData(ab.slice(0));

    this.audioBuffer = new Tone.ToneAudioBuffer(decoded);
    this.duration = decoded.duration;
    this._pausedAt = 0;
    this._playing = false;
    this._playGen++;
    this._disposePlayer();
    this._disposeChain();
    await this._buildChain();
    this._buildPlayer();
  }

  async _buildChain() {
    await this._ensureWorkletRegistered();
    const rawCtx = Tone.getContext().rawContext;

    const bass = new Tone.Filter({
      type: 'peaking',
      frequency: BASS_FREQ,
      Q: BASS_Q,
      gain: this.params.bass
    });

    // 10 полос эквалайзера
    const eqBands = EQ_FREQS.map((freq, i) => new Tone.Filter({
      type: 'peaking',
      frequency: freq,
      Q: EQ_Q,
      gain: this.params[`eq${i}`]
    }));

    const reverb = new Tone.Reverb({ decay: 2.5, wet: this.params.reverbWet });

    const pitch = new SoundTouchNode({ context: rawCtx });
    pitch.pitchSemitones.value = this.params.pitch;
    pitch.playbackRate.value = 1.0;

    // Цепочка: bass → eq0 → ... → eq9 → reverb → pitch → destination
    let prev = bass;
    for (const eq of eqBands) {
      prev.connect(eq);
      prev = eq;
    }
    prev.connect(reverb);
    reverb.connect(pitch);
    pitch.connect(rawCtx.destination);

    await reverb.generate();

    this.nodes = { bass, eqBands, reverb, pitch };
    this.chain = { input: bass };
  }

  _buildPlayer() {
    this.player = new Tone.Player(this.audioBuffer).connect(this.chain.input);
    // onstop намеренно не устанавливаем: естественный конец ловим в RAF-цикле,
    // чтобы не было гонки с player.stop() при seek/pause.
  }

  _disposePlayer() {
    if (this.player) {
      try { this.player.stop(); } catch (_) {}
      this.player.dispose();
      this.player = null;
    }
  }

  _disposeChain() {
    if (this.nodes.eqBands) {
      this.nodes.eqBands.forEach(eq => eq.dispose());
    }
    if (this.nodes.bass) this.nodes.bass.dispose();
    if (this.nodes.reverb) this.nodes.reverb.dispose();
    if (this.nodes.pitch) this.nodes.pitch.dispose();
    this.nodes = {};
    this.chain = null;
  }

  async play() {
    const gen = ++this._playGen;
    await this.ensureContext();
    if (gen !== this._playGen) return;
    if (!this.player || this._playing) return;
    if (this._pausedAt >= this.duration - 0.05) this._pausedAt = 0;
    this.player.start(0, this._pausedAt);
    this._playing = true;
    this._startedAt = performance.now();
    this._baseOffset = this._pausedAt;
    this._startRaf();
  }

  pause() {
    if (!this.player || !this._playing) return;
    this._playGen++;
    this._pausedAt = this._currentPosition();
    this._playing = false;
    try { this.player.stop(); } catch (_) {}
    this._stopRaf();
    this._onTick?.(this._pausedAt / this.duration);
  }

  seekTo(time) {
    if (!this.audioBuffer) return;
    const wasPlaying = this._playing;
    if (wasPlaying) this.pause();
    this._pausedAt = Math.max(0, Math.min(this.duration, time));
    this._onTick?.(this._pausedAt / this.duration);
    if (wasPlaying) this.play();
  }

  _currentPosition() {
    if (this._playing) {
      return Math.min(this.duration,
        this._baseOffset + (performance.now() - this._startedAt) / 1000);
    }
    return this._pausedAt;
  }

  setParam(name, value) {
    this.params[name] = value;
    const n = this.nodes;
    if (!n.bass) return;

    if (name === 'bass') {
      n.bass.gain.value = value;
    } else if (name === 'reverbWet') {
      n.reverb.wet.value = value;
    } else if (name === 'pitch') {
      n.pitch.pitchSemitones.value = value;
    } else if (name.startsWith('eq')) {
      const idx = parseInt(name.slice(2), 10);
      if (n.eqBands && n.eqBands[idx]) {
        n.eqBands[idx].gain.value = value;
      }
    }
  }

  resetParams() {
    this.params = {
      bass: 0, reverbWet: 0.2, pitch: 0,
      eq0: 0, eq1: 0, eq2: 0, eq3: 0, eq4: 0,
      eq5: 0, eq6: 0, eq7: 0, eq8: 0, eq9: 0
    };
    Object.entries(this.params).forEach(([k, v]) => this.setParam(k, v));
  }

  onTick(cb) { this._onTick = cb; }

  _startRaf() {
    const loop = () => {
      if (!this._playing) return;
      const pos = this._currentPosition();
      this._onTick?.(pos / this.duration);
      if (pos >= this.duration - 0.02) {
        this._playing = false;
        this._pausedAt = this.duration;
        this._stopRaf();
        try { this.player.stop(); } catch (_) {}
        this._onTick?.(1);
        return;
      }
      this._raf = requestAnimationFrame(loop);
    };
    this._raf = requestAnimationFrame(loop);
  }

  _stopRaf() {
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = null;
  }

  async export() {
    if (!this.audioBuffer) throw new Error('Аудио не загружено');
    await this.ensureContext();
    const p = this.params;
    const tail = p.reverbWet > 0.001 ? 2.5 : 0.1;
    const duration = this.duration + tail;

    // Шаг 1: рендерим бас + эквалайзер + реверб (как в онлайн-цепочке до pitch)
    const rendered = await Tone.Offline(async () => {
      const bass = new Tone.Filter({
        type: 'peaking',
        frequency: BASS_FREQ,
        Q: BASS_Q,
        gain: p.bass
      });

      let prev = bass;
      for (let i = 0; i < EQ_FREQS.length; i++) {
        const eq = new Tone.Filter({
          type: 'peaking',
          frequency: EQ_FREQS[i],
          Q: EQ_Q,
          gain: p[`eq${i}`]
        });
        prev.connect(eq);
        prev = eq;
      }

      const reverb = new Tone.Reverb({ decay: 2.5, wet: p.reverbWet });
      prev.connect(reverb);
      reverb.toDestination();
      await reverb.generate();

      const player = new Tone.Player(new Tone.ToneAudioBuffer(this.audioBuffer.get()));
      player.connect(bass);
      player.start(0);
    }, duration);

    // Шаг 2: применяем pitch через SoundTouch (offline, на буфер)
    let finalBuffer = rendered.get();
    if (p.pitch !== 0) {
      finalBuffer = await processOffline({
        input: finalBuffer,
        processorUrl: PROCESSOR_URL,
        pitchSemitones: p.pitch,
        playbackRate: 1.0
      });
    }

    return audioBufferToWav(finalBuffer);
  }
}

function audioBufferToWav(buffer) {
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