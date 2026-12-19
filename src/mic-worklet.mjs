// Capture on the audio rendering thread so camera drawing cannot skip a tone.
// The output is left silent. Never play microphone audio back to the speakers.
class MicrophoneReader extends AudioWorkletProcessor {
  constructor() {
    super()
    this.block = new Float32Array(1024)
    this.used = 0
  }

  process(inputs) {
    const channel = inputs[0]?.[0]
    if (!channel) {
      this.used = 0
      return true
    }
    let from = 0
    while (from < channel.length) {
      const count = Math.min(channel.length - from, this.block.length - this.used)
      this.block.set(channel.subarray(from, from + count), this.used)
      this.used += count
      from += count
      if (this.used === this.block.length) {
        this.port.postMessage({ samples: this.block, end: currentFrame + from })
        this.used = 0
      }
    }
    return true
  }
}

registerProcessor('microphone-reader', MicrophoneReader)
