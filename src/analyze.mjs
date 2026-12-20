import { detectTones, measure } from './detector.mjs?v=0.2'
import { audioStart } from './timing.mjs'
import { extractAudio, decodePackets } from './audio-track.mjs'

export async function decodeTones(file, signal, frequency = 1000, sensitivity, minimumDb) {
  const bytes = await file.arrayBuffer()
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
  return detectTones(samples ?? audio.getChannelData(0), rate ?? audio.sampleRate, frequency, sensitivity, minimumDb)
    .map(ms => ms + start)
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
  return () => {
    const w = video.videoWidth, h = video.videoHeight
    const area = typeof region === 'function' ? region(w, h) : region
    ctx.drawImage(video, w * area.x, h * area.y, w * area.width, h * area.height, 0, 0, 32, 18)
    const pixels = ctx.getImageData(0, 0, 32, 18).data
    let light = 0
    for (let i = 0; i < pixels.length; i += 4) {
      light += (pixels[i] + pixels[i + 1] * 2 + pixels[i + 2]) / pixels.length
    }
    return light
  }
}

function readFrames(video, signal, onProgress, region) {
  const sampleLight = lightSampler(video, region)
  const frames = []
  return new Promise((resolve, reject) => {
    let callback
    let finished = false
    const timeout = setTimeout(() => finish(Error('Video stalled. Keep this page open and try a shorter recording.')), 42000)
    function finish(error) {
      if (finished) return
      finished = true
      clearTimeout(timeout)
      if (callback !== undefined) video.cancelVideoFrameCallback(callback)
      video.onended = video.onerror = video.onloadedmetadata = null
      signal.removeEventListener('abort', abort)
      video.pause()
      if (error) reject(error)
      else resolve(frames)
    }
    const abort = () => finish(signal.reason)
    function sample(_, { mediaTime }) {
      // Presentation timestamps keep decoding speed and UI scheduling out of the measurement.
      frames.push({ timeMs: mediaTime * 1000, light: sampleLight() })
      onProgress(mediaTime / (Number.isFinite(video.duration) ? video.duration : 15))
      if (mediaTime > 30.1) return finish(Error('Trim the video to 30 seconds or less.'))
      callback = video.requestVideoFrameCallback(sample)
    }
    signal.addEventListener('abort', abort, { once: true })
    video.onended = () => finish()
    video.onerror = () => finish(Error('Cannot play this video. Try an H.264 MP4 with sound.'))
    video.onloadedmetadata = () => {
      if (Number.isFinite(video.duration) && video.duration > 30.1) {
        finish(Error('Trim the video to 30 seconds or less.'))
      }
    }
    callback = video.requestVideoFrameCallback(sample)
    video.play().catch(() => finish(Error('Playback failed. Keep this page visible and try another video.')))
  })
}

export async function analyze(file, video, signal, onProgress, frequency = 1000, region = defaultRegion, sensitivity = {}) {
  if (!video.requestVideoFrameCallback) throw Error('Video analysis needs a newer browser. Try an updated version of Safari.')
  if (!file.size || file.size > 120 * 1024 * 1024) throw Error('Choose a nonempty video up to 120 MB and 30 seconds long.')
  const url = URL.createObjectURL(file)
  const local = new AbortController()
  const stop = () => local.abort()
  signal.addEventListener('abort', stop)
  try {
    video.muted = true
    video.src = url
    const [frames, tones] = await Promise.all([
      readFrames(video, local.signal, onProgress, region),
      decodeTones(file, local.signal, frequency, sensitivity.tone, sensitivity.minimumDb)
    ])
    return measure(frames, tones, sensitivity.flash)
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
    video.removeAttribute('src')
    video.load()
    URL.revokeObjectURL(url)
  }
}
