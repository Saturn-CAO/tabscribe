// 流式线性插值重采样器：把设备采样率（如 48k）的 Float32 单声道转成 16k。
export class StreamingResampler {
  private inRate = 48000;
  private outRate = 16000;
  private step = 3;
  private carry = new Float32Array(0); // 未消费的尾部输入（至少保留 1 个样本用于插值）
  private t = 0; // 下一个输出样本在 carry 中的浮点位置

  reset(inRate: number, outRate = 16000): void {
    this.inRate = inRate > 0 ? inRate : 48000;
    this.outRate = outRate;
    this.step = this.inRate / this.outRate;
    this.carry = new Float32Array(0);
    this.t = 0;
  }

  process(input: Float32Array): Float32Array {
    if (input.length === 0) return new Float32Array(0);
    const data = new Float32Array(this.carry.length + input.length);
    data.set(this.carry, 0);
    data.set(input, this.carry.length);

    const lastIndex = data.length - 1;
    if (lastIndex <= 0) {
      this.carry = data;
      return new Float32Array(0);
    }

    const maxOut = Math.ceil((lastIndex - this.t) / this.step) + 1;
    const out = new Float32Array(Math.max(0, maxOut));
    let n = 0;
    let t = this.t;
    while (t <= lastIndex) {
      const i0 = Math.floor(t);
      const frac = t - i0;
      const s0 = data[i0];
      const s1 = i0 + 1 <= lastIndex ? data[i0 + 1] : s0;
      if (n >= out.length) break;
      out[n++] = s0 + (s1 - s0) * frac;
      t += this.step;
    }

    this.carry = data.slice(lastIndex);
    this.t = t - lastIndex;
    return n === out.length ? out : out.subarray(0, n);
  }
}
