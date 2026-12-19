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
    flashTimes: flashes,
    toneTimes: tones,
    estimate: fresh ? match : null
  }
}

export function monitor(video, audio, stream, frequency, update, draw) {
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
  let reading = liveReading([], [], 0)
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
    reading = liveReading([], [], 0)
    update(reading)
    draw(frames, levels, 0, meter.stepMs, 0, reading)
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
    const limit = Math.ceil(9500 / meter.stepMs)
    if (levels.length > limit) levels.splice(0, levels.length - limit)
    const origin = (cursor - levels.length * meter.size) * 1000 / rate
    if (nowMs - lastUpdate >= 150) {
      lastUpdate = nowMs
      const tones = toneOnsets(levels, meter.stepMs).map(ms => ms + origin)
      reading = liveReading(frames, tones, nowMs)
      update(reading)
    }
    draw(frames, levels, origin, meter.stepMs, nowMs, reading)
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

// One clock for both traces. Silence and rejected frequencies sit at the floor.
const windowMs = 4000
export function toneDb(level) {
  return Math.min(0, 20 * Math.log10(Math.max(.0001, level)))
}

export function signalGraph(canvas) {
  const ctx = canvas.getContext('2d')
  const styles = getComputedStyle(canvas)
  const flash = styles.getPropertyValue('--flash').trim()
  const sound = styles.getPropertyValue('--sound').trim()

  return (frames, levels, origin, stepMs, nowMs, reading) => {
    const width = canvas.clientWidth, height = canvas.clientHeight
    if (!width || !height) return
    const scale = window.devicePixelRatio || 1
    const w = Math.round(width * scale), h = Math.round(height * scale)
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }
    ctx.setTransform(scale, 0, 0, scale, 0, 0)
    ctx.clearRect(0, 0, width, height)
    const left = 30, right = width - 30, top = 10, bottom = height - 25
    const x = ms => right - (nowMs - ms) / windowMs * (right - left)
    const y = fraction => bottom - fraction * (bottom - top)
    const lightY = frame => y(frame.light / 255)
    const levelY = level => y(1 + toneDb(level) / 80)

    ctx.lineWidth = 1
    ctx.font = '12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
    ctx.textBaseline = 'middle'
    ctx.beginPath()
    for (let i = 0; i <= 4; i++) {
      const row = y(i / 4), col = x(nowMs - i * 1000)
      ctx.moveTo(left, row)
      ctx.lineTo(right, row)
      ctx.moveTo(col, top)
      ctx.lineTo(col, bottom)
      ctx.textAlign = 'right'
      ctx.fillStyle = flash
      ctx.fillText(i * 25, left - 6, row)
      ctx.textAlign = 'left'
      ctx.fillStyle = sound
      ctx.fillText(i * 20 - 80, right + 6, row)
      ctx.textAlign = 'center'
      ctx.fillStyle = '#636476'
      ctx.fillText(i === 0 ? 'Now' : '−' + i + 's', col, bottom + 16)
    }
    ctx.strokeStyle = '#e7e7f0'
    ctx.stroke()

    ctx.save()
    ctx.beginPath()
    ctx.rect(left, top - 5, right - left, bottom - top + 10)
    ctx.clip()
    ctx.lineJoin = 'round'
    ctx.lineWidth = 2
    function trace(points, first, timeAt, valueY, color) {
      if (first >= points.length) return
      ctx.beginPath()
      for (let i = first; i < points.length; i++) {
        ctx.lineTo(x(timeAt(i)), valueY(points[i]))
      }
      ctx.strokeStyle = color
      ctx.stroke()
      ctx.lineTo(x(timeAt(points.length - 1)), bottom)
      ctx.lineTo(x(timeAt(first)), bottom)
      ctx.fillStyle = color + '12'
      ctx.fill()
    }
    const startMs = nowMs - windowMs
    const firstFrame = frames.findIndex(frame => frame.timeMs >= startMs)
    if (firstFrame >= 0) trace(frames, Math.max(0, firstFrame - 1), i => frames[i].timeMs, lightY, flash)
    const firstLevel = Math.max(0, Math.floor((startMs - origin) / stepMs))
    trace(levels, firstLevel, i => origin + i * stepMs, levelY, sound)

    // Mark confirmed onsets at their measured times, even though the detector
    // cannot confirm a pulse until its trailing edge arrives.
    function mark(ms, row, color) {
      ctx.beginPath()
      ctx.arc(x(ms), row, 3.7, 0, 2 * Math.PI)
      ctx.fillStyle = color
      ctx.fill()
      ctx.strokeStyle = 'white'
      ctx.lineWidth = 1.5
      ctx.stroke()
    }
    for (const ms of reading.flashTimes) {
      if (ms < startMs) continue
      const frame = frames.find(item => item.timeMs === ms)
      if (frame) mark(ms, lightY(frame), flash)
    }
    for (const ms of reading.toneTimes) {
      if (ms < startMs) continue
      const level = levels[Math.round((ms - origin) / stepMs)]
      if (level !== undefined) mark(ms, levelY(level), sound)
    }
    ctx.restore()
  }
}
