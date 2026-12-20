import { detectFlashes, detectTones, matchPulses, measure, median } from './detector.mjs?v=0.38'
import { audioStart } from './timing.mjs'
import { extractAudio, decodePackets } from './audio-track.mjs?v=0.29'
import { videoTrack, decodeFrames } from './video-track.mjs?v=0.40'

// A 30-second recording can have an eight-times-longer presentation timeline.
export const maxPlaybackSeconds = 240
export const durationError = 'Trim the video to four minutes of playback or less.'

export async function decodeTones(file, signal, frequency = 1000, sensitivity, minimumDb, buffer, slowdown = 1, section) {
  const bytes = buffer ?? await file.arrayBuffer()
  const { offsetMs, trackMs, missing } = audioStart(bytes)
  if (missing) throw Error('This video has no audio track. Enable the microphone and record again, or import the original video with sound.')
  let context, audio, samples, rate
  let start = Number.isFinite(offsetMs) ? offsetMs : 0
  try {
    context = new OfflineAudioContext(1, 1, 48000)
    audio = await context.decodeAudioData(bytes)
    // Some decoders have already rendered the initial empty MP4 edit as silence.
    if (trackMs && audio.duration * 1000 > trackMs + start / 2) start = 0
  } catch (original) {
    if (signal?.aborted) throw signal.reason
    try {
      // decodeAudioData can detach the input even if decoding failed.
      const track = extractAudio(bytes.byteLength ? bytes : await file.arrayBuffer())
      if (!track) throw original
      try {
        audio = await context.decodeAudioData(track.bytes)
      } catch (error) {
        if (!globalThis.AudioDecoder || signal?.aborted) throw error
        samples = await decodePackets(track, signal)
        rate = track.sampleRate
      }
      start -= track.trimMs
    } catch (cause) {
      if (signal?.aborted) throw signal.reason
      console.warn('Audio decoding failed', original.name, cause.name)
      throw Error('The audio format could not be decoded. Try a new recording in Camera with Most Compatible selected, then import it here.', { cause })
    }
  }
  if (signal?.aborted) throw signal.reason
  samples ??= audio.getChannelData(0)
  rate ??= audio.sampleRate
  if (section) {
    const first = Math.max(0, Math.floor((section.start - start / 1000) * rate))
    const end = section.end == null ? samples.length : Math.max(0, Math.ceil((section.end - start / 1000) * rate))
    samples = samples.subarray(first, end)
    start += first * 1000 / rate
  }
  return clipTones(samples, rate, frequency, sensitivity, minimumDb, slowdown).map(ms => ms + start)
}

export function clipTones(samples, rate, frequency, sensitivity, minimumDb, slowdown) {
  // Some exports preserve pitch. Others stretch the waveform along with the picture.
  const tones = detectTones(samples, rate, frequency, sensitivity, minimumDb)
  if (slowdown === 1 || tones.length >= 3) return tones
  const restored = detectTones(samples, rate * slowdown, frequency, sensitivity, minimumDb)
  return restored.length > tones.length ? restored.map(ms => ms * slowdown) : tones
}

export const defaultRegion = Object.freeze({ x: .3, y: .35, width: .4, height: .3 })

// All positions are fractions of the complete video, independent of preview size.
export function fitRegion(area, bounds = { x: 0, y: 0, width: 1, height: 1 }, minimum = .05) {
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n))
  if (![area.x, area.y, area.width, area.height].every(Number.isFinite)) area = defaultRegion
  const width = clamp(area.width, minimum * bounds.width, bounds.width)
  const height = clamp(area.height, minimum * bounds.height, bounds.height)
  return {
    x: clamp(area.x, bounds.x, bounds.x + bounds.width - width),
    y: clamp(area.y, bounds.y, bounds.y + bounds.height - height),
    width, height
  }
}

export function lightSampler(video, region = defaultRegion) {
  const canvas = document.createElement('canvas')
  canvas.width = 32
  canvas.height = 18
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  return (source = video, turns = 0) => {
    const w = source.videoWidth ?? source.displayWidth, h = source.videoHeight ?? source.displayHeight
    let area = typeof region === 'function' ? (turns % 2 ? region(h, w) : region(w, h)) : region
    // Undo the display rotation to sample the same box on the encoded frame.
    for (let i = 0; i < turns; i++) {
      const { x, y, width, height } = area
      area = { x: y, y: 1 - x - width, width: height, height: width }
    }
    ctx.drawImage(source, w * area.x, h * area.y, w * area.width, h * area.height, 0, 0, 32, 18)
    const pixels = ctx.getImageData(0, 0, 32, 18).data
    let light = 0
    for (let i = 0; i < pixels.length; i += 4) {
      light += (pixels[i] + pixels[i + 1] * 2 + pixels[i + 2]) / pixels.length
    }
    return light
  }
}

function readFrames(video, signal, onProgress, region, fps) {
  const sampleLight = lightSampler(video, region)
  const frames = []
  return new Promise((resolve, reject) => {
    let callback
    let finished = false
    const speed = fps > 60 ? Math.max(.125, 30 / fps) : 1
    let lastFrame = performance.now()
    const watchdog = setInterval(() => {
      if (performance.now() - lastFrame > 42000) finish(Error('Video stalled. Keep this page open and try a shorter recording.'))
    }, 1000)
    function finish(error) {
      if (finished) return
      finished = true
      clearInterval(watchdog)
      if (callback !== undefined) video.cancelVideoFrameCallback(callback)
      video.onended = video.onerror = video.onloadedmetadata = null
      signal.removeEventListener('abort', abort)
      video.pause()
      if (error) reject(error)
      else resolve(frames)
    }
    const abort = () => finish(signal.reason)
    function sample(_, { mediaTime }) {
      lastFrame = performance.now()
      // Presentation timestamps keep decoding speed and UI scheduling out of the measurement.
      frames.push({ timeMs: mediaTime * 1000, light: sampleLight() })
      onProgress(mediaTime / (Number.isFinite(video.duration) ? video.duration : 15))
      if (mediaTime > maxPlaybackSeconds + .1) return finish(Error(durationError))
      callback = video.requestVideoFrameCallback(sample)
    }
    signal.addEventListener('abort', abort, { once: true })
    video.onended = () => finish()
    video.onerror = () => finish(Error('Cannot play this video. Try an H.264 MP4 with sound.'))
    video.onloadedmetadata = () => {
      if (Number.isFinite(video.duration) && video.duration > maxPlaybackSeconds + .1) finish(Error(durationError))
    }
    video.playbackRate = speed
    callback = video.requestVideoFrameCallback(sample)
    video.play().catch(() => finish(Error('Playback failed. Keep this page visible and try another video.')))
  })
}

// The same repeating test pattern has longer gaps in the slow part of an
// export. Require two consecutive steady gaps, confirmed on both clocks.
export function slowMotionRun(flashes, tones, widths) {
  let best
  for (let first = 0; first + 2 < flashes.length;) {
    const period = flashes[first + 1] - flashes[first]
    const tolerance = Math.max(25, period * .05)
    let last = first + 1
    while (last + 1 < flashes.length &&
      Math.abs(flashes[last + 1] - flashes[last] - period) <= tolerance) last++
    if (last === first + 1) {
      first++
      continue
    }
    const run = flashes.slice(first, last + 1)
    const match = matchPulses(run, tones)
    if (match && match.count >= 3 && match.count >= run.length * .6) {
      const pairs = match.pairs
      const steady = pairs.every((pair, i) => {
        if (!i) return true
        const prev = pairs[i - 1]
        const beats = Math.round((pair.flash - prev.flash) / period)
        return Math.abs(pair.tone - prev.tone - beats * period) <= tolerance * beats
      })
      if (steady && (!best || period > best.period + tolerance ||
        (Math.abs(period - best.period) <= tolerance && match.count > best.count))) {
        best = { ...match, period }
      }
    }
    first = last
  }
  if (best || !widths) return best

  // Some test patterns vary the gap between flashes. In a steady slow
  // section the flashes still have similar widths and audio offsets.
  for (let first = 0; first + 2 < flashes.length; first++) {
    let last = first + 1
    while (last < widths.length && Math.abs(widths[last] - widths[first]) <= widths[first] * .2) last++
    if (last - first < 3) continue
    const match = matchPulses(flashes.slice(first, last), tones)
    if (!match || match.count < 3 || match.count < (last - first) * .8) continue
    const delays = match.pairs.map(pair => pair.delay)
    if (Math.max(...delays) - Math.min(...delays) > 20) continue
    const width = median(widths.slice(first, last))
    if (!best || width > best.width * 1.2 || (width >= best.width * .8 && match.count > best.count)) {
      best = { ...match, width }
    }
    first = last - 1
  }
  return best
}

export function measureVideo(frames, tones, sensitivity, slowdown = 1, section) {
  if (section) {
    const startMs = section.start * 1000
    const endMs = (section.end ?? Infinity) * 1000
    frames = frames.filter(frame => frame.timeMs >= startMs && frame.timeMs < endMs)
    tones = tones.filter(ms => ms >= startMs && ms < endMs)
  }
  // Restore both clocks before filtering pulse widths and pairing onsets.
  if (slowdown === 1) return measure(frames, tones, sensitivity)
  const corrected = frames.map(({ timeMs, light }) => ({ timeMs: timeMs / slowdown, light }))
  const onsets = tones.map(ms => ms / slowdown)
  // A short real-world flash can span many frames in a slow-motion export.
  const minimumMs = Math.max(30, 65 / slowdown)
  if (!section?.auto) return measure(corrected, onsets, sensitivity, minimumMs)
  const widths = []
  const flashes = detectFlashes(corrected, sensitivity, minimumMs, widths)
  const run = slowMotionRun(flashes, onsets, widths)
  if (!run) throw new Error('No steady section found. Check clip speed and mark a section with at least three flash and tone pairs.', { cause: 'no-steady-section' })
  const first = run.pairs[0], last = run.pairs.at(-1)
  return {
    delayMs: run.delayMs, count: run.count,
    autoRange: {
      start: Math.min(first.flash, first.tone) * slowdown / 1000,
      end: Math.max(last.flash, last.tone) * slowdown / 1000
    }
  }
}

export async function analyze(file, video, signal, onProgress, frequency = 1000, region = defaultRegion, sensitivity = {}, slowdown = 1, section) {
  if (!video.requestVideoFrameCallback) throw Error('Video analysis needs a newer browser. Try an updated version of Safari.')
  if (!file.size || file.size > 120 * 1024 * 1024) throw Error('Choose a nonempty video up to 120 MB.')
  const url = URL.createObjectURL(file)
  const local = new AbortController()
  const stop = () => local.abort()
  signal.addEventListener('abort', stop)
  try {
    const bytes = await file.arrayBuffer()
    if (signal.aborted) throw signal.reason
    const track = videoTrack(bytes)
    const fps = track?.fps
    onProgress(0, fps)
    video.muted = true
    video.src = url
    let decoded
    if (track && (fps > 60 || track.duration > 30 || slowdown > 1)) {
      try {
        decoded = await decodeFrames(bytes, track, local.signal, lightSampler(video, region), onProgress)
      } catch (error) {
        if (!signal.aborted) console.warn('Using native video playback', error.name)
      }
      if (signal.aborted) throw signal.reason
    }
    // Audio decoding may detach bytes, so finish reading compressed video first.
    const [frames, tones] = await Promise.all([
      decoded ?? readFrames(video, local.signal, onProgress, region, fps),
      decodeTones(file, local.signal, frequency, sensitivity.tone, sensitivity.minimumDb, bytes, slowdown, section)
    ])
    const result = measureVideo(frames, tones, sensitivity.flash, slowdown, section)
    if (fps) return { ...result, fps, estimated: false }
    const intervals = frames.slice(1).map((frame, i) => frame.timeMs - frames[i].timeMs)
    return { ...result, fps: 1000 / median(intervals.filter(ms => ms > 0)), estimated: true }
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
    video.playbackRate = 1
    video.removeAttribute('src')
    video.load()
    URL.revokeObjectURL(url)
  }
}
