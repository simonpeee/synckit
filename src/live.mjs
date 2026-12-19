import { lightSampler } from './analyze.mjs'
import { detectFlashes, matchPulses, toneMeter, toneOnsets } from './detector.mjs'

// Keep recent signal levels only. Live analysis never builds or decodes a video.
export function liveReading(frames, tones, nowMs) {
  const flashes = detectFlashes(frames)
  const recent = flashes.slice(-5)
  const match = matchPulses(recent, tones)
  const fresh = match && nowMs - match.lastMs < 3200
  return {
    flashes: flashes.length,
    tones: tones.length,
    estimate: fresh ? match : null
  }
}

export function monitor(video, audio, stream, frequency, update) {
  const input = audio.createMediaStreamSource(stream)
  const analyser = audio.createAnalyser()
  analyser.fftSize = 8192
  input.connect(analyser)
  const sampleLight = lightSampler(video)
  const rate = audio.sampleRate
  const samples = new Float32Array(analyser.fftSize)
  const meter = toneMeter(rate, frequency)
  const levels = []
  const frames = []
  let cursor = Math.round(audio.currentTime * rate)
  let lastUpdate = -Infinity
  let callback

  function captureFrame(now, metadata) {
    // Put frame timestamps on the same clock as the microphone samples.
    // Camera capture time is optional. Preview presentation is the fallback.
    const stamp = metadata.captureTime ?? metadata.presentationTime ?? now
    const timeMs = audio.currentTime * 1000 + stamp - performance.now()
    frames.push({ timeMs, light: sampleLight() })
    while (frames.length && frames[0].timeMs < timeMs - 9500) frames.shift()
    callback = video.requestVideoFrameCallback(captureFrame)
  }
  callback = video.requestVideoFrameCallback(captureFrame)

  function reset() {
    levels.length = frames.length = 0
    cursor = Math.round(audio.currentTime * rate)
    lastUpdate = -Infinity
    update(liveReading([], [], 0))
  }

  function poll() {
    const end = Math.round(audio.currentTime * rate)
    const first = end - samples.length
    // Restart after a scheduling gap instead of joining nonadjacent samples.
    if (cursor < first || end < cursor) return reset()
    analyser.getFloatTimeDomainData(samples)
    while (cursor + meter.size <= end) {
      levels.push(meter.level(samples, cursor - first))
      cursor += meter.size
    }
    const nowMs = end * 1000 / rate
    if (nowMs - lastUpdate < 150) return
    lastUpdate = nowMs
    const limit = Math.ceil(9500 / meter.stepMs)
    if (levels.length > limit) levels.splice(0, levels.length - limit)
    const origin = (cursor - levels.length * meter.size) * 1000 / rate
    const tones = toneOnsets(levels, meter.stepMs).map(ms => ms + origin)
    update(liveReading(frames, tones, nowMs))
  }
  const timer = setInterval(poll, 30)
  return {
    reset,
    stop() {
      clearInterval(timer)
      video.cancelVideoFrameCallback(callback)
      input.disconnect()
      analyser.disconnect()
    }
  }
}
