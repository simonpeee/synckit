import { lightSampler } from './analyze.mjs?v=0.85'
import { penSampler } from './pen.mjs?v=0.85'
import { detectFlashes, matchPulses, median, toneMeter, toneOnsets, updateSnapshot } from './detector.mjs?v=0.59'

const defaultFps = 60

export async function openCapture(devices, { live, camera, audio, signal }) {
  const video = {
    facingMode: { ideal: 'environment' },
    width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: defaultFps },
    ...(live && { aspectRatio: { ideal: 16 / 9 } })
  }
  if (live && camera) {
    const preferred = { ...video }
    if (camera.deviceId) preferred.deviceId = { exact: camera.deviceId }
    // A phone may report rotated track dimensions. Request the same sensor
    // format in landscape coordinates, independent of how the phone is held.
    if (camera.width && camera.height) {
      const width = Math.max(camera.width, camera.height)
      const height = Math.min(camera.width, camera.height)
      preferred.width = { ideal: width }
      preferred.height = { ideal: height }
      preferred.aspectRatio = { ideal: width / height }
    }
    if (camera.frameRate) preferred.frameRate = { ideal: camera.frameRate }
    try {
      return await devices.getUserMedia({ video: preferred, audio })
    } catch (error) {
      // A disconnected camera or a changed device ID can invalidate the selection.
      if (signal?.aborted || !camera.deviceId ||
          !['NotFoundError', 'OverconstrainedError'].includes(error.name)) throw error
    }
  }
  return devices.getUserMedia({ video, audio })
}

// Camera capabilities are available after permission. Keep the original stream
// and its framing preferences if the fastest format can't be negotiated.
export async function configureCapture(track, signal) {
  let capabilities = {}
  try { capabilities = track.getCapabilities?.() ?? {} } catch { /* Optional on older browsers. */ }
  let constraints = {}
  try { constraints = track.getConstraints?.() ?? {} } catch { /* Use the initial target. */ }
  const rate = constraints.frameRate
  const capture = { capabilities, requestedFps: Number.isFinite(rate) ? rate : rate?.ideal ?? defaultFps }
  const max = capabilities.frameRate?.max
  if (!Number.isFinite(max) || max <= 0 || !track.applyConstraints || signal?.aborted) return capture
  if (trackSettings(track).frameRate === max) return capture
  capture.requestedFps = max
  try {
    await track.applyConstraints({ ...constraints, frameRate: { exact: max } })
  } catch (error) {
    // The advertised maximum may only be attainable at a different resolution.
    if (error?.name === 'OverconstrainedError' && !signal?.aborted) {
      try {
        await track.applyConstraints({ ...constraints, frameRate: { ideal: max } })
        return capture
      } catch { /* The original track remains usable. */ }
    }
    capture.rejected = true
  }
  return capture
}

// Scale the picture uniformly and keep the flash area in view when cropping.
// These coordinates affect display only. Detection uses the original frame.
export function previewLayout(videoWidth, videoHeight, viewWidth, viewHeight, region, fill, focus) {
  const scale = fill
    ? Math.max(viewWidth / videoWidth, viewHeight / videoHeight) * (focus?.zoom ?? 1)
    : Math.min(viewWidth / videoWidth, viewHeight / videoHeight)
  const width = videoWidth * scale, height = videoHeight * scale
  function offset(view, image, center) {
    if (image <= view) return (view - image) / 2
    return Math.max(view - image, Math.min(0, view / 2 - image * center))
  }
  return {
    width, height,
    left: offset(viewWidth, width, focus?.x ?? region.x + region.width / 2),
    top: offset(viewHeight, height, focus?.y ?? region.y + region.height / 2)
  }
}

// Invert the same transform for the editor's full-frame snapshot.
export function previewCrop(videoWidth, videoHeight, region, focus) {
  const { width, height, left, top } = previewLayout(videoWidth, videoHeight, 16, 9, region, true, focus)
  return { x: -left / width, y: -top / height, width: 16 / width, height: 9 / height }
}

const bufferMs = 9500

export function correctedDelay(measuredMs, offsetMs) {
  return Math.round((measuredMs - offsetMs) * 10) / 10 || 0
}

export function matchSummary(matches) {
  const delays = matches.map(match => match.delay)
  const center = median(delays)
  const deviations = delays.map(delay => Math.abs(delay - center))
  // Keep a minimum tolerance for frame jitter even if most delays are identical.
  const tolerance = Math.max(20, 3 * median(deviations))
  const outliers = deviations.map(deviation => deviation > tolerance)
  const included = delays.filter((_, i) => !outliers[i])
  return {
    average: included.reduce((sum, ms) => sum + ms, 0) / included.length,
    outliers,
    min: Math.min(...delays),
    max: Math.max(...delays)
  }
}

export class LiveSession {
  constructor(target = 0) {
    this.target = target
    this.reset()
  }

  reset() {
    this.totals = { flashes: 0, tones: 0, matched: 0 }
    this.matches = []
    this.clearWindow()
  }

  clearWindow() {
    this.pendingPlots = []
    this.flashTimes = []
    this.toneTimes = []
    this.lastScan = this.lastFlash = this.lastTone = -Infinity
    this.flashUntil = this.toneUntil = -Infinity
  }

  read(frames, tones, nowMs, flashSensitivity, samples) {
    // Scans overlap. Allow for the longest pulse and its trailing edge, but
    // ignore old onsets exposed by a changing threshold or a clipped buffer.
    const earliest = this.lastScan - 500
    function append(times, candidates) {
      const before = times.length
      for (const ms of candidates) {
        // A real pulse lasts at least 65 ms including the required quiet gap.
        if (ms >= earliest && (!times.length || ms - times.at(-1) >= 65)) times.push(ms)
      }
      const added = times.length - before
      while (times.length && times[0] < nowMs - bufferMs) times.shift()
      return added
    }
    const newFlashes = append(this.flashTimes, detectFlashes(frames, flashSensitivity))
    const newTones = append(this.toneTimes, tones)
    this.totals.flashes += newFlashes
    this.totals.tones += newTones
    // Hold each badge briefly from confirmation, not from the earlier onset.
    if (newFlashes) this.flashUntil = nowMs + 500
    if (newTones) this.toneUntil = nowMs + 500
    this.lastScan = nowMs

    const match = matchPulses(this.flashTimes.slice(-5), this.toneTimes)
    for (const pair of match?.pairs ?? []) {
      if (this.target && this.totals.matched >= this.target) break
      const { flash, tone } = pair
      if (flash <= this.lastFlash || tone <= this.lastTone) continue
      if (samples) {
        const plot = { ...pair, frequency: samples.frequency, minimumDb: samples.minimumDb }
        this.matches.push(plot)
        this.pendingPlots.push(plot)
      }
      this.totals.matched++
      this.lastFlash = flash
      this.lastTone = tone
    }
    // Fill in the decay while capture continues. Never delay the final stop.
    if (this.pendingPlots.length) {
      for (const plot of this.pendingPlots) updateSnapshot(plot, frames, samples)
      this.pendingPlots = this.pendingPlots.filter(plot => nowMs < Math.max(plot.flash, plot.tone) + 750)
    }
    return {
      ...this.totals,
      flashActive: nowMs < this.flashUntil,
      toneActive: nowMs < this.toneUntil,
      flashTimes: this.flashTimes,
      toneTimes: this.toneTimes,
      estimate: match && nowMs - match.lastMs < 3200 ? match : null
    }
  }
}

export function micLevel(samples, start, size) {
  let energy = 0
  for (let i = start; i < start + size; i++) energy += samples[i] * samples[i]
  return Math.sqrt(energy / size)
}

// A browser can expose these APIs but reject reads for a live MediaStream.
// Optional metadata must never interrupt capture or the other diagnostics.
export function trackSettings(track) {
  try {
    return track?.getSettings?.() ?? {}
  } catch {
    return {}
  }
}

export function playbackCounts(video) {
  try {
    const quality = video.getVideoPlaybackQuality?.()
    if (Number.isFinite(quality?.totalVideoFrames) && Number.isFinite(quality.droppedVideoFrames)) {
      return { total: quality.totalVideoFrames, dropped: quality.droppedVideoFrames }
    }
  } catch { /* Frame timestamps are still usable without playback counters. */ }
  return null
}

// Use the same timestamp for the detector and diagnostics. Keep only the last
// two seconds of timing data, independent of the signal analysis buffers.
export class FrameTiming {
  samples = []
  missed = null
  presented = null

  record(now, metadata) {
    const { captureTime, presentationTime, presentedFrames } = metadata
    const source = Number.isFinite(captureTime) ? 'captureTime'
      : Number.isFinite(presentationTime) ? 'presentationTime' : 'callback'
    const stamp = source === 'callback' ? now : metadata[source]
    const delay = source === 'captureTime' && Number.isFinite(presentationTime)
      ? presentationTime - captureTime : null
    const previous = this.samples.at(-1)
    if (previous && (previous.source !== source || stamp <= previous.stamp)) this.samples.length = 0
    if (Number.isFinite(presentedFrames)) {
      this.missed ??= 0
      if (this.presented !== null) this.missed += Math.max(0, presentedFrames - this.presented - 1)
      this.presented = presentedFrames
    }
    this.samples.push({ now, source, stamp, delay })
    this.trim(now)
    return stamp
  }

  trim(now) {
    while (this.samples.length && this.samples[0].now < now - 2000) this.samples.shift()
  }

  read(now) {
    this.trim(now)
    const frames = this.samples
    const stats = { source: frames.at(-1)?.source, missed: this.missed }
    const delays = frames.filter(frame => Number.isFinite(frame.delay) && frame.delay >= 0)
    if (delays.length) stats.previewMs = delays.reduce((sum, frame) => sum + frame.delay, 0) / delays.length
    if (frames.length < 2) return stats
    const interval = (frames.at(-1).stamp - frames[0].stamp) / (frames.length - 1)
    stats.fps = 1000 / interval
    let variance = 0
    for (let i = 1; i < frames.length; i++) {
      variance += (frames[i].stamp - frames[i - 1].stamp - interval) ** 2
    }
    if (frames.length > 2) stats.jitterMs = Math.sqrt(variance / (frames.length - 1))
    return stats
  }
}

export function monitor(video, audio, stream, frequency, update, draw, region, sensitivity = {}, session = new LiveSession()) {
  const [mic] = stream.getAudioTracks()
  if (!mic || mic.readyState === 'ended') throw Error('No microphone track')
  const input = audio.createMediaStreamSource(new MediaStream([mic]))
  const analyser = audio.createAnalyser()
  analyser.fftSize = 8192
  // Keep the graph rendering even in browsers that suspend unconnected analysers.
  const mute = audio.createGain()
  mute.gain.value = 0
  input.connect(analyser).connect(mute).connect(audio.destination)
  const sampleLight = session.pen ? penSampler(region) : lightSampler(video, region)
  const rate = audio.sampleRate
  const samples = new Float32Array(analyser.fftSize)
  let toneSensitivity = sensitivity.tone
  let minimumDb = sensitivity.minimumDb
  const size = Math.round(rate / 1000)
  let meter = session.pen ? { size, stepMs: size * 1000 / rate } : toneMeter(rate, frequency, toneSensitivity, minimumDb)
  const levels = []
  const micLevels = []
  const frames = []
  let cursor = Math.round(audio.currentTime * rate)
  let lastUpdate = -Infinity
  let reading
  let callback
  let stopped = false
  let processor
  let triedWorklet = false
  let lastPacket = -Infinity
  let lastSignal = performance.now()
  let peak = 0
  let timing = new FrameTiming()
  let baseline = playbackCounts(video)

  function captureFrame(now, metadata) {
    // Put frame timestamps on the same clock as the microphone samples.
    // Camera capture time is optional. Preview presentation is the fallback.
    const stamp = timing.record(now, metadata)
    const timeMs = audio.currentTime * 1000 + stamp - performance.now()
    if (session.pen) {
      const tip = sampleLight(video)
      frames.push({ timeMs, ...tip, light: tip ? tip.y * 255 / 239 : 0 })
    } else frames.push({ timeMs, light: sampleLight() })
    while (frames.length && frames[0].timeMs < timeMs - bufferMs) frames.shift()
    callback = video.requestVideoFrameCallback(captureFrame)
  }
  callback = video.requestVideoFrameCallback(captureFrame)

  function clearWindow(resetTotals = false) {
    if (resetTotals) {
      timing = new FrameTiming()
      baseline = playbackCounts(video)
      session.reset()
    }
    else session.clearWindow()
    levels.length = micLevels.length = frames.length = 0
    cursor = Math.round(audio.currentTime * rate)
    lastUpdate = -Infinity
    lastSignal = performance.now()
    peak = 0
    reading = session.read([], [], 0)
    update(reading)
    draw(frames, micLevels, 0, meter.stepMs, 0, reading)
  }

  function consume(data, end) {
    const first = end - data.length
    if (cursor < first) return clearWindow()
    if (toneSensitivity !== sensitivity.tone || minimumDb !== sensitivity.minimumDb) {
      toneSensitivity = sensitivity.tone
      minimumDb = sensitivity.minimumDb
      if (!session.pen) meter = toneMeter(rate, frequency, toneSensitivity, minimumDb)
    }
    while (cursor + meter.size <= end) {
      const rms = micLevel(data, cursor - first, meter.size)
      peak = Math.max(peak, rms)
      micLevels.push(rms)
      if (!session.pen) levels.push(meter.level(data, cursor - first))
      cursor += meter.size
    }
    const limit = Math.ceil(bufferMs / meter.stepMs)
    if (micLevels.length > limit) {
      micLevels.splice(0, micLevels.length - limit)
      if (!session.pen) levels.splice(0, levels.length - limit)
    }
  }

  // Keep the lower-latency analyser path for working microphones. Try the
  // rendering thread separately if the analyser returns only digital silence.
  function tryWorklet() {
    triedWorklet = true
    if (!audio.audioWorklet) return
    audio.audioWorklet.addModule(new URL('./mic-worklet.mjs?v=0.59', import.meta.url)).then(() => {
      if (stopped) return
      const buffer = new Float32Array(4096)
      let end = 0
      processor = new AudioWorkletNode(audio, 'microphone-reader')
      processor.port.onmessage = ({ data }) => {
        if (stopped) return
        if (end !== data.end - data.samples.length) buffer.fill(0)
        end = data.end
        buffer.copyWithin(0, data.samples.length)
        buffer.set(data.samples, buffer.length - data.samples.length)
        lastPacket = performance.now()
        consume(buffer, end)
      }
      // The processor only writes to its message port. Its output is silent.
      input.connect(processor).connect(audio.destination)
    }).catch(() => { /* The connected analyser provides the same PCM windows. */ })
  }

  function poll() {
    const now = performance.now()
    const nowMs = audio.currentTime * 1000
    if (now - lastPacket > 100) {
      analyser.getFloatTimeDomainData(samples)
      consume(samples, Math.round(audio.currentTime * rate))
    }
    const origin = (cursor - micLevels.length * meter.size) * 1000 / rate
    if (now - lastUpdate >= 75) {
      lastUpdate = now
      const tones = session.pen ? [] : toneOnsets(levels, meter.stepMs, toneSensitivity).map(ms => ms + origin)
      reading = session.read(frames, tones, nowMs, sensitivity.flash, {
        levels: micLevels, origin, stepMs: meter.stepMs, minimumDb, frequency
      })
      if (peak > 0) lastSignal = now
      if (!triedWorklet && now - lastSignal > 3000) tryWorklet()
      // Hold the displayed peak briefly so a short beep is easy to read.
      reading.micDb = toneDb(Math.max(peak, ...micLevels.slice(-100)))
      reading.silent = mic.muted || !mic.enabled || now - lastSignal > 4200
      peak = 0
      update(reading)
      if (stopped) return
    }
    draw(frames, micLevels, origin, meter.stepMs, nowMs, reading)
  }
  clearWindow()
  const timer = setInterval(poll, 30)
  return {
    clearWindow,
    reset: () => clearWindow(true),
    setFrequency(next) {
      if (session.pen || next === frequency) return
      frequency = next
      meter = toneMeter(rate, frequency, toneSensitivity, minimumDb)
      // Levels from the previous pitch cannot be used to match this one.
      clearWindow()
    },
    diagnostics() {
      const now = performance.now()
      const quality = playbackCounts(video)
      baseline ??= quality
      const latency = trackSettings(mic).latency
      return {
        ...timing.read(now),
        dropped: quality && quality.total > baseline.total
          ? Math.max(0, quality.dropped - baseline.dropped) : null,
        micMs: Number.isFinite(latency) ? latency * 1000 : null,
        audioClock: now - lastPacket > 100 ? 'AudioContext.currentTime' : 'AudioWorklet.currentFrame',
        rate
      }
    },
    stop() {
      stopped = true
      clearInterval(timer)
      video.cancelVideoFrameCallback(callback)
      input.disconnect()
      analyser.disconnect()
      processor?.port.close()
      processor?.disconnect()
      mute.disconnect()
    }
  }
}

// One clock for both traces. The line shows microphone RMS, the dots show tones.
export function toneDb(level) {
  return Math.min(0, 20 * Math.log10(Math.max(.0001, level)))
}

export function signalGraph(canvas, sensitivity, offsetMs = 0, halfSpanMs = 0) {
  const windowMs = halfSpanMs ? 2 * halfSpanMs : 4000
  const ctx = canvas.getContext('2d')
  const styles = getComputedStyle(canvas)
  return (frames, levels, origin, stepMs, nowMs, reading) => {
    const flash = styles.getPropertyValue('--flash').trim()
    const sound = styles.getPropertyValue('--sound').trim()
    const threshold = styles.getPropertyValue('--threshold').trim()
    const muted = styles.getPropertyValue('--muted').trim()
    const grid = styles.getPropertyValue('--grid').trim()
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
      const row = y(i / 4), col = x(nowMs - i * windowMs / 4)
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
      ctx.fillStyle = muted
      const label = halfSpanMs ? (2 - i) * halfSpanMs / 2 : i === 0 ? 'Now' : '−' + i + 's'
      ctx.fillText(label, col, bottom + 16)
    }
    ctx.strokeStyle = grid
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
    // Shift the audio timeline only. Sample indices still use capture time.
    const audioOrigin = origin - offsetMs
    const firstLevel = Math.max(0, Math.floor((startMs - audioOrigin) / stepMs))
    trace(levels, firstLevel, i => audioOrigin + i * stepMs, levelY, sound)

    const thresholdY = y(1 + sensitivity.minimumDb / 80)
    ctx.beginPath()
    ctx.strokeStyle = threshold
    ctx.lineWidth = 1.5
    ctx.setLineDash([5, 4])
    ctx.moveTo(left, thresholdY)
    ctx.lineTo(right, thresholdY)
    ctx.stroke()
    ctx.setLineDash([])

    // Mark the measured leading edge, even when confirmation arrives later.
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
      const frame = frames.find(item => item.timeMs >= ms)
      if (frame) mark(ms, lightY(frame), flash)
    }
    for (const ms of reading.toneTimes) {
      const correctedMs = ms - offsetMs
      if (correctedMs < startMs || correctedMs > nowMs) continue
      const level = levels[Math.round((ms - origin) / stepMs)]
      if (level !== undefined) mark(correctedMs, levelY(level), sound)
    }
    ctx.restore()
  }
}
