// AudioWorklet：把输入（标签页音频）混成单声道，按块送回 Offscreen 主线程。
// 注意：AudioWorkletGlobalScope 不是 ES module，不能使用 import/export。

class TabScribePcmRecorder extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.chunkSamples = opts.chunkSamples || 2048;
    this.buf = new Float32Array(this.chunkSamples);
    this.len = 0;
    this.rate = sampleRate || 48000;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const ch0 = input[0];
    if (!ch0) return true;
    const channels = input.length;
    const n = ch0.length;
    for (let i = 0; i < n; i++) {
      let v = ch0[i];
      if (channels > 1) {
        let s = 0;
        for (let c = 0; c < channels; c++) s += input[c][i];
        v = s / channels;
      }
      this.buf[this.len++] = v;
      if (this.len >= this.chunkSamples) {
        const out = this.buf;
        this.port.postMessage({ pcm: out, sampleRate: this.rate }, [out.buffer]);
        this.buf = new Float32Array(this.chunkSamples);
        this.len = 0;
      }
    }
    return true;
  }
}

registerProcessor('tabscribe-pcm-recorder', TabScribePcmRecorder);
