// AudioWorklet-процессор шумового шлюза.
// Детектор — RMS (sqrt от сглаженного квадрата моно-суммы каналов).
// Гистерезис 6 дБ, attack 20 мс, release 300 мс.
// Параметры:
//   threshold (дБ)  — порог открытия
//   enabled (0/1)   — bypass

class NoiseGateProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'threshold', defaultValue: -40, minValue: -100, maxValue: 0, automationRate: 'k-rate' },
      { name: 'enabled', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
    ];
  }

  constructor() {
    super();
    const sr = sampleRate;
    this.rmsCoeff     = 1 - Math.exp(-1 / (0.020 * sr)); // 20 мс — RMS-сглаживание
    this.attackCoeff  = 1 - Math.exp(-1 / (0.020 * sr)); // 20 мс — открытие
    this.releaseCoeff = 1 - Math.exp(-1 / (0.300 * sr)); // 300 мс — закрытие

    this.rmsSq  = 0;
    this.gain   = 0;
    this.isOpen = false;
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !input.length || !output || !output.length) return true;

    const input0 = input[0];
    const output0 = output[0];
    if (!input0 || !output0) return true;

    const input1 = input.length > 1 ? input[1] : null;
    const output1 = output.length > 1 ? output[1] : null;

    const enabled = parameters.enabled[0] > 0.5;

    // Bypass
    if (!enabled) {
      output0.set(input0);
      if (output1 && input1) output1.set(input1);
      this.gain = 1;
      this.isOpen = true;
      return true;
    }

    const thresholdDb = parameters.threshold[0];
    const thresholdLinear = Math.pow(10, thresholdDb / 20);
    const closeThreshold = thresholdLinear * 0.5; // −6 дБ гистерезис

    for (let i = 0; i < input0.length; i++) {
      const s0 = input0[i];
      const s1 = input1 ? input1[i] : s0;
      const mono = input1 ? (s0 + s1) * 0.5 : s0;
      const sq = mono * mono;

      // RMS-follower: сглаживаем квадрат, берём корень
      this.rmsSq += (sq - this.rmsSq) * this.rmsCoeff;
      const rms = Math.sqrt(this.rmsSq);

      // Открытие/закрытие с гистерезисом
      if (this.isOpen) {
        if (rms < closeThreshold) this.isOpen = false;
      } else {
        if (rms > thresholdLinear) this.isOpen = true;
      }

      // Сглаживание гейна (attack / release)
      const target = this.isOpen ? 1 : 0;
      const coeff = target > this.gain ? this.attackCoeff : this.releaseCoeff;
      this.gain += (target - this.gain) * coeff;

      output0[i] = s0 * this.gain;
      if (output1) output1[i] = s1 * this.gain;
    }

    return true;
  }
}

registerProcessor('noise-gate', NoiseGateProcessor);