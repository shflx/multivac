/* global AudioWorkletProcessor, registerProcessor, sampleRate */
class SpeechPcmProcessor extends AudioWorkletProcessor {
  constructor({ processorOptions: { targetRate, maxSamples } }) {
    super();
    this.targetRate = targetRate;
    this.maxSamples = maxSamples;
    this.samples = new Int16Array(2048);
    this.used = 0;
    this.count = 0;
    this.weight = 0;
    this.sum = 0;
    this.done = false;
    this.port.onmessage = () => this.finish();
  }

  flush() {
    const samples = this.samples;
    this.port.postMessage({ samples, used: this.used }, [samples.buffer]);
    this.used = 0;
    this.samples = new Int16Array(2048);
  }

  finish() {
    if (this.done) return;
    this.done = true;
    if (this.used) this.flush();
    this.port.postMessage({ done: true });
  }

  process(inputs) {
    if (this.done) return false;
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    // 对每个输出周期内的输入求加权平均，保留跨帧的分数采样位置。
    for (const value of channel) {
      let remaining = this.targetRate;
      while (remaining > 0) {
        const weight = Math.min(remaining, sampleRate - this.weight);
        this.sum += value * weight;
        this.weight += weight;
        remaining -= weight;
        if (this.weight === sampleRate) {
          const sample = Math.max(-1, Math.min(1, this.sum / sampleRate));
          this.samples[this.used++] = Math.round(sample * (sample < 0 ? 32768 : 32767));
          this.weight = 0;
          this.sum = 0;
          if (this.used === this.samples.length) this.flush();
          if (++this.count === this.maxSamples) {
            this.finish();
            return false;
          }
        }
      }
    }
    return true;
  }
}

registerProcessor('multivac-speech-pcm', SpeechPcmProcessor);
