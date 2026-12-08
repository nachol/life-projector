// Microphone analyser: produces [level, bass, mid, high] in roughly 0..1, plus a log-spaced
// spectrum (SPECTRUM_BANDS bytes) and a waveform (WAVE_SAMPLES bytes, 128 = silence) for the
// visualizer effects. Requires a secure context (https:// or localhost).
export const SPECTRUM_BANDS = 32;
export const WAVE_SAMPLES = 64;

export class AudioAnalyser {
  constructor() {
    this.ctx = null;
    this.analyser = null;
    this.data = null;
    this.stream = null;
    this.gain = 1.5;
    this.values = [0, 0, 0, 0];
    this.peaks = [0.2, 0.2, 0.2, 0.2];
    this.spectrum = new Uint8Array(SPECTRUM_BANDS);
    this.wave = new Uint8Array(WAVE_SAMPLES).fill(128);
    this.specPeak = 0.3;
  }

  get active() { return !!this.stream; }

  async start() {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('getUserMedia no disponible (usa HTTPS) / requires HTTPS');
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.analyser.smoothingTimeConstant = 0.6;
    src.connect(this.analyser);
    this.data = new Uint8Array(this.analyser.frequencyBinCount);
    this.time = new Uint8Array(this.analyser.fftSize);
  }

  stop() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.ctx?.close();
    this.stream = null; this.ctx = null; this.analyser = null;
  }

  read() {
    if (!this.analyser) return this.values;
    this.analyser.getByteFrequencyData(this.data);
    const hz = this.ctx.sampleRate / 2 / this.data.length;
    const band = (lo, hi) => {
      let s = 0, n = 0;
      for (let i = Math.floor(lo / hz); i <= Math.min(this.data.length - 1, Math.ceil(hi / hz)); i++) { s += this.data[i]; n++; }
      return n ? s / n / 255 : 0;
    };
    const raw = [band(20, 8000), band(20, 150), band(150, 2000), band(2000, 8000)];
    // Adaptive normalisation so quiet rooms and loud parties both react.
    this.values = raw.map((v, i) => {
      this.peaks[i] = Math.max(v, this.peaks[i] * 0.995, 0.05);
      return Math.min(2, Math.pow(v / this.peaks[i], 2) * this.gain);
    });
    this.#readSpectrum(hz);
    this.#readWave();
    return this.values;
  }

  /** Log-spaced bands from 40 Hz to 16 kHz, normalised by ONE shared gain so hiss stays small. */
  #readSpectrum(hz) {
    const lo = 40, hi = Math.min(16000, this.ctx.sampleRate / 2 - hz);
    const raw = new Float32Array(SPECTRUM_BANDS);
    let max = 0;
    for (let b = 0; b < SPECTRUM_BANDS; b++) {
      const f0 = lo * Math.pow(hi / lo, b / SPECTRUM_BANDS);
      const f1 = lo * Math.pow(hi / lo, (b + 1) / SPECTRUM_BANDS);
      const i0 = Math.max(0, Math.floor(f0 / hz)), i1 = Math.min(this.data.length - 1, Math.max(i0, Math.ceil(f1 / hz) - 1));
      let m = 0;
      for (let i = i0; i <= i1; i++) m = Math.max(m, this.data[i]);
      // Gentle tilt: higher bands carry less energy in music but matter to the eye.
      raw[b] = (m / 255) * (0.85 + 0.35 * b / SPECTRUM_BANDS);
      max = Math.max(max, raw[b]);
    }
    this.specPeak = Math.max(max, this.specPeak * 0.997, 0.15);
    for (let b = 0; b < SPECTRUM_BANDS; b++) {
      const v = Math.max(0, raw[b] / this.specPeak - 0.08) / 0.92; // drop the noise floor
      this.spectrum[b] = Math.round(Math.min(1, Math.pow(v, 1.4)) * 255);
    }
  }

  /** WAVE_SAMPLES samples starting at a rising zero crossing, so the oscilloscope holds still. */
  #readWave() {
    const t = this.time;
    this.analyser.getByteTimeDomainData(t);
    const step = 8, span = WAVE_SAMPLES * step;
    let start = 0;
    for (let i = 1; i < t.length - span; i++) if (t[i - 1] < 128 && t[i] >= 128) { start = i; break; }
    let peak = 1;
    for (let i = 0; i < span; i++) peak = Math.max(peak, Math.abs(t[start + i] - 128));
    const g = Math.min(8, 100 / peak); // auto-gain so quiet rooms still draw a visible wave
    for (let k = 0; k < WAVE_SAMPLES; k++) {
      let s = 0;
      for (let j = 0; j < step; j++) s += t[start + k * step + j] - 128;
      this.wave[k] = Math.max(0, Math.min(255, Math.round(128 + (s / step) * g)));
    }
  }
}
