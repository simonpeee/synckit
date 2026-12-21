import { detectTones, measure, median } from './detector.mjs?v=0.59'
import { audioStart } from './timing.mjs?v=0.85'
import { extractAudio, decodePackets } from './audio-track.mjs?v=0.85'
import { videoTrack, decodeFrames, presentationTimes } from './video-track.mjs?v=0.85'

// A 30-second recording can have an eight-times-longer presentation timeline.
export const maxPlaybackSeconds = 240
const maxVideoMB = 200
export function videoSizeError(size) {
  if (!size || size > maxVideoMB * 1024 * 1024) return 'Choose a nonempty video up to ' + maxVideoMB + ' MB.'
}

export const durationError = 'Trim the video to four minutes of playback or less.'

// MOV decoders can remove AAC priming before applying the movie edit. Decode
// the unedited packets and verify the length before shifting any samples.
async function editedAudio(track, context, signal) {
  const { sampleRate, trimMs, editDurationMs } = track
  const count = track.samples.length * 1024
  const first = Math.round(trimMs * sampleRate / 1000)
  const length = Math.round(editDurationMs * sampleRate / 1000)
  const padding = count - first - length
  // Only handle leading priming with less than one packet of trailing padding.
  if (first <= 0 || first > 4096 || padding < 0 || padding >= 1024) return
  if (globalThis.AudioDecoder && track.config) {
    try {
      const pcm = await decodePackets(track, signal)
      if (pcm.length === count) return {
        samples: pcm.subarray(first, first + length), rate: sampleRate, decoder: 'AAC packets'
      }
    } catch (error) {
      if (signal?.aborted) throw error
    }
  }
  const audio = await context.decodeAudioData(track.bytes.slice(0))
  const pcm = audio.getChannelData(0)
  const rate = audio.sampleRate
  const scaled = n => Math.round(n * rate / sampleRate)
  let skip
  if (pcm.length === scaled(count)) skip = scaled(first)
  else if (pcm.length === scaled(count - first) || pcm.length === scaled(length)) skip = 0
  else return
  return { samples: pcm.subarray(skip, skip + scaled(length)), rate, decoder: 'M4A verified' }
}

export async function decodeAudio(file, signal, buffer) {
  const bytes = buffer ?? await file.arrayBuffer()
  if (signal?.aborted) throw signal.reason
  const { offsetMs, trackMs, missing, sampleRate, mediaStartMs } = audioStart(bytes)
  if (missing) throw Error('This video has no audio track. Enable the microphone and record again, or import the original video with sound.')
  let context, audio, samples, rate, fallbackTrack, extracted
  let decoder = 'Native'
  let start = Number.isFinite(offsetMs) ? offsetMs : 0
  try {
    context = new OfflineAudioContext(1, 1, 48000)
    if (mediaStartMs > 0) {
      try {
        extracted = extractAudio(bytes)
        const verified = extracted && await editedAudio(extracted, context, signal)
        if (signal?.aborted) throw signal.reason
        if (verified) return { ...verified, start, sampleRate: extracted.sampleRate }
      } catch (error) {
        if (signal?.aborted) throw error
        // Unsupported packet layouts can still work in the native MOV reader.
      }
    }
    audio = await context.decodeAudioData(bytes)
    // Some decoders have already rendered the initial empty MP4 edit as silence.
    if (trackMs && audio.duration * 1000 > trackMs + start / 2) start = 0
  } catch (original) {
    if (signal?.aborted) throw signal.reason
    if (signal?.aborted) throw signal.reason
    try {
      // decodeAudioData can detach the input even if decoding failed.
      const track = bytes.byteLength && extracted ? extracted : extractAudio(bytes.byteLength ? bytes : await file.arrayBuffer())
      if (!track) throw original
      try {
        audio = await context.decodeAudioData(track.bytes)
        decoder = 'M4A'
      } catch (error) {
        if (!globalThis.AudioDecoder || signal?.aborted) throw error
        samples = await decodePackets(track, signal)
        decoder = 'AAC fallback'
        rate = track.sampleRate
      }
      fallbackTrack = track
    } catch (cause) {
      if (signal?.aborted) throw signal.reason
      console.warn('Audio decoding failed', original.name, cause.name)
      throw Error('The audio format could not be decoded. Try a new recording in Camera with Most Compatible selected, then import it here.', { cause })
    }
  }
  if (signal?.aborted) throw signal.reason
  samples ??= audio.getChannelData(0)
  rate ??= audio.sampleRate
  if (fallbackTrack) {
    // Web Audio can resample the M4A. Use the decoded rate for both boundaries.
    const { trimMs, editDurationMs } = fallbackTrack
    const first = Math.round(trimMs * rate / 1000)
    const end = Math.round((trimMs + editDurationMs) * rate / 1000)
    samples = samples.subarray(first, end)
  }
  return { samples, rate, start, sampleRate: sampleRate ?? rate, decoder }
}

export async function decodeTones(file, signal, frequency = 1000, sensitivity, minimumDb, buffer, slowdown = 1, plot) {
  const { samples, rate, start, sampleRate, decoder } = await decodeAudio(file, signal, buffer)
  if (plot) {
    // Keep RMS levels in real time, independent of the pitch filter.
    const size = Math.round(rate * .005)
    const levels = new Float32Array(Math.floor(samples.length / size))
    for (let i = 0; i < levels.length; i++) {
      let energy = 0
      for (let j = i * size; j < (i + 1) * size; j++) energy += samples[j] ** 2
      levels[i] = Math.sqrt(energy / size)
    }
    Object.assign(plot, { origin: start / slowdown, stepMs: size * 1000 / rate / slowdown,
      levels, frequency, minimumDb, sampleRate, decoder })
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

// Use presentation order, including variable-rate sections. HH:MM:SS is
// the second in which the containing frame began, even if it spans a second.
export function frameStamp(times, frame) {
  const seconds = Math.floor(times[frame] / 1000)
  let first = frame
  while (first > 0 && times[first - 1] >= seconds * 1000) first--
  const fields = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60, frame - first]
  return fields.map(value => String(value).padStart(2, '0')).join(':')
}

export function clipPosition(timeMs, times, sampleRate, endMs) {
  const us = Math.round(timeMs * 1000)
  const frame = times.findLastIndex(ms => Math.round(ms * 1000) <= us)
  const sample = Math.round(timeMs * sampleRate / 1000)
  if (frame < 0) return { timecode: null, frame: null, sample }
  const stamp = frameStamp(times, frame)
  // Divide the actual frame interval into 80 parts. For the last frame
  // prefer the clip end, falling back to the previous interval if unknown.
  const startUs = Math.round(times[frame] * 1000)
  const nextUs = Math.round((times[frame + 1] ?? endMs) * 1000)
  const durationUs = nextUs > startUs ? nextUs - startUs : startUs - Math.round(times[frame - 1] * 1000)
  const subframe = durationUs > 0 ? Math.min(79, Math.round(80 * (us - startUs) / durationUs)) : 0
  return { timecode: stamp + '.' + String(subframe).padStart(2, '0'), frame, sample }
}

export function measureVideo(frames, tones, sensitivity, slowdown = 1, plot) {
  // Restore both clocks before filtering pulse widths and pairing onsets.
  const corrected = slowdown === 1 ? frames : frames.map(({ timeMs, light }) => ({ timeMs: timeMs / slowdown, light }))
  const onsets = slowdown === 1 ? tones : tones.map(ms => ms / slowdown)
  // A short real-world flash can span many frames in a slow-motion export.
  const minimumMs = Math.max(30, 65 / slowdown)
  const result = measure(corrected, onsets, sensitivity, minimumMs, plot)
  if (result.matches) {
    const times = plot.frameTimes ?? frames.map(frame => frame.timeMs)
    for (const match of result.matches) {
      match.sampleRate = plot.sampleRate
      match.flashPosition = clipPosition(match.flash * slowdown, times, plot.sampleRate, plot.endMs)
      match.tonePosition = clipPosition(match.tone * slowdown, times, plot.sampleRate, plot.endMs)
    }
  }
  return result
}

export async function analyze(file, video, signal, onProgress, frequency = 1000, region = defaultRegion, sensitivity = {}, slowdown = 1) {
  if (!video.requestVideoFrameCallback) throw Error('Video analysis needs a newer browser. Try an updated version of Safari.')
  const sizeError = videoSizeError(file.size)
  if (sizeError) throw Error(sizeError)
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
    // Near-60 fps playback can skip the first bright frame on a 60 Hz display.
    if (track && (fps >= 59 || track.duration > 30 || slowdown > 1)) {
      try {
        decoded = await decodeFrames(bytes, track, local.signal, lightSampler(video, region), onProgress)
      } catch (error) {
        if (!signal.aborted) console.warn('Using native video playback', error.name)
      }
      if (signal.aborted) throw signal.reason
    }
    // Audio decoding may detach bytes, so finish reading compressed video first.
    const plot = { frameTimes: decoded ? undefined : presentationTimes(bytes, track) }
    const [frames, tones] = await Promise.all([
      decoded ?? readFrames(video, local.signal, onProgress, region, fps),
      decodeTones(file, local.signal, frequency, sensitivity.tone, sensitivity.minimumDb, bytes, slowdown, plot)
    ])
    plot.endMs = (Number.isFinite(video.duration) ? video.duration : track?.duration) * 1000
    const result = measureVideo(frames, tones, sensitivity.flash, slowdown, plot)
    result.sampledTimecode = !decoded && !plot.frameTimes
    result.audioDecoder = plot.decoder
    result.videoDecoder = decoded ? 'Direct' : 'Playback'
    if (fps) return { ...result, fps, estimated: false }
    const intervals = frames.slice(1).map((frame, i) => frame.timeMs - frames[i].timeMs)
    return { ...result, fps: 1000 / median(intervals.filter(ms => ms > 0)), estimated: true }
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
    if (video.src === url) {
      video.playbackRate = 1
      video.removeAttribute('src')
      video.load()
    }
    URL.revokeObjectURL(url)
  }
}
