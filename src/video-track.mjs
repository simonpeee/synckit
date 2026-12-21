import { mp4Reader } from './timing.mjs?v=0.85'
import { readChunks } from './audio-track.mjs?v=0.85'
import { readMetadata } from './metadata.mjs?v=0.59'

const codecs = {
  avc1: 'H.264', avc3: 'H.264', hvc1: 'HEVC', hev1: 'HEVC',
  dvhe: 'Dolby Vision', dvh1: 'Dolby Vision', av01: 'AV1',
  vp09: 'VP9', vp08: 'VP8', mp4v: 'MPEG-4 Visual'
}

// MediaInfo identifies Apple QuickTime from the media and data handler
// manufacturers. The library name itself isn't stored as a text tag.
function writingLibrary(reader, track) {
  const { box, type } = reader
  const media = box(track, 'mdia')
  const handlers = [box(media, 'hdlr'), box(box(media, 'minf'), 'hdlr')]
  const vendors = handlers.map(h => h && h.start + 16 <= h.end ? type(h.start + 12) : '')
  if (vendors.every(id => id === 'appl')) return 'Apple QuickTime'
  return vendors.find(id => id && id !== '\0\0\0\0')
}

export function likelyConvertedSloMo(info, userAgent, { requireMetadata = false } = {}) {
  const isIPhone = /\biPhone\b/i.test(userAgent)
  // iCloud can strip camera tags from ordinary 60 fps clips. Include 29.97 fps exports.
  if (!isIPhone && (!Number.isFinite(info.fps) || Math.abs(info.fps - 30) > 0.05)) return false
  let model = ''
  for (const [key, value] of info.details?.tags ?? []) {
    if (/^com\.apple\.quicktime\.camera/i.test(key)) return false
    if (/^(com\.apple\.quicktime\.model|©mod)$/i.test(key)) model = String(value ?? '').trim()
  }
  if (model) return /^iPhone/i.test(model)
  // Photos exports can retain the segment track after stripping the model.
  return Boolean(info.appleSegment) || (isIPhone && !requireMetadata)
}

// Read just the movie metadata, including when it follows a large media payload.
export async function fileVideoInfo(file, includeFrames = false) {
  const info = {}
  let at = 0
  for (let i = 0; i < 128 && at + 8 <= file.size; i++) {
    const header = new DataView(await file.slice(at, at + 16).arrayBuffer())
    // Stop at the WebM/MKV EBML signature before interpreting it as an MP4 box size.
    if (!at && header.getUint32(0) === 0x1a45dfa3) break
    const size = header.getUint32(0)
    if (size === 1 && header.byteLength < 16) break
    const length = size === 1 ? Number(header.getBigUint64(8)) : size || file.size - at
    if (length < (size === 1 ? 16 : 8) || at + length > file.size) break
    const name = header.getUint32(4)
    if (name === 0x66747970 && size >= 12) { // ftyp
      const brand = String.fromCharCode(...new Uint8Array(header.buffer, 8, 4)).trim()
      info.brand = brand
      if (brand === 'qt') info.container = 'MOV'
      else if (/^(mp4[12]|iso\d*|isom|avc1|M4V)$/.test(brand)) info.container = 'MP4'
    }
    if (name === 0x6d6f6f76) { // moov
      const bytes = await file.slice(at, at + length).arrayBuffer()
      const track = videoTrack(bytes)
      if (!track) break
      info.fps = track.fps
      if (includeFrames) info.frameTimes = presentationTimes(bytes, track)
      const { reader, table } = track
      info.writingLibrary = writingLibrary(reader, track.track)
      info.appleSegment = [...reader.boxes(reader.movie, 'trak')].some(tr => {
        const media = reader.box(tr, 'mdia')
        const handler = reader.box(media, 'hdlr')
        if (!handler || reader.type(handler.start + 8) !== 'meta') return false
        const samples = reader.box(reader.box(media, 'minf'), 'stbl')
        const desc = reader.box(samples, 'stsd')
        return Boolean(desc && new TextDecoder().decode(new Uint8Array(bytes, desc.start, desc.end - desc.start))
          .includes('com.apple.quicktime.segment-identifier'))
      })
      const description = reader.box(table, 'stsd')
      if (description && description.start + 16 <= description.end) {
        const format = reader.type(description.start + 12)
        info.codec = codecs[format] ?? format.trim()
        // The visual sample entry gives encoded dimensions before display rotation.
        const entry = description.start + 8
        if (entry + 36 <= description.end && reader.u32(entry) >= 36) {
          const view = new DataView(bytes)
          info.width = view.getUint16(entry + 32)
          info.height = view.getUint16(entry + 34)
        }
      }
      try {
        await readMetadata(file, bytes, track, info)
      } catch { /* Optional tags must not prevent previewing the clip. */ }
      break
    }
    at += length
  }
  return info
}

// The video track's time scale is independent of the movie and audio clocks.
export function videoTrack(bytes) {
  try {
    const reader = mp4Reader(new DataView(bytes))
    const { movie, boxes, box, type, field, u32 } = reader
    if (!movie) return
    for (const track of boxes(movie, 'trak')) {
      const media = box(track, 'mdia')
      const handler = box(media, 'hdlr')
      if (!handler || type(handler.start + 8) !== 'vide') continue
      const scale = u32(field(box(media, 'mdhd')))
      const table = box(box(media, 'minf'), 'stbl')
      const times = box(table, 'stts')
      let count = 0, ticks = 0, lastDelta = 0
      for (let i = 0; i < u32(times.start + 4); i++) {
        const at = times.start + 8 + i * 8
        if (at + 8 > times.end) return
        const n = u32(at)
        lastDelta = u32(at + 4)
        count += n
        ticks += n * lastDelta
      }
      // The final frame can be held to match the audio track's duration.
      if (count < 2 || !scale || ticks <= lastDelta) return
      const fps = scale * (count - 1) / (ticks - lastDelta)
      return { reader, track, table, scale, count, fps, duration: ticks / scale }
    }
  } catch { /* Native playback handles other containers and incomplete tables. */ }
}

function decoderConfig(bytes, { reader, table }) {
  const { box, type } = reader
  const description = box(table, 'stsd')
  const entry = description.start + 8
  const format = type(entry + 4)
  const avc = format === 'avc1' || format === 'avc3'
  if (!avc && format !== 'hvc1' && format !== 'hev1') return
  const config = box({ start: entry + 86, end: description.end }, avc ? 'avcC' : 'hvcC')
  const data = new Uint8Array(bytes, config.start, config.end - config.start)
  const hex = n => n.toString(16).padStart(2, '0')
  let codec
  if (avc) {
    codec = format + '.' + [...data.slice(1, 4)].map(hex).join('')
  } else {
    // HEVC compatibility flags are serialized least significant bit first in the codec string.
    const profile = ['', 'A', 'B', 'C'][data[1] >> 6] + (data[1] & 31)
    const bits = reader.u32(config.start + 2).toString(2).padStart(32, '0')
    const flags = parseInt([...bits].reverse().join(''), 2).toString(16)
    const tier = data[1] & 32 ? 'H' : 'L'
    const constraints = [...data.slice(6, 12)]
    while (constraints.at(-1) === 0) constraints.pop()
    codec = [format, profile, flags, tier + data[12], ...constraints.map(hex)].join('.')
  }
  return { codec, description: data }
}

// Expand decode durations and composition offsets in sample order. B frames
// arrive out of presentation order, so the decoder needs both timing tables.
function sampleTimes(bytes, info) {
  const { reader, track, table, scale, count } = info
  const { box, u32 } = reader
  const view = new DataView(bytes)
  const edits = box(box(track, 'edts'), 'elst')
  let time = 0
  let endUs = Infinity
  if (edits) {
    const header = box(reader.movie, 'mvhd')
    if (!header || view.getUint8(edits.start) > 1) return
    const wide = view.getUint8(edits.start) === 1
    const at = edits.start + (wide ? 16 : 12)
    if (at + (wide ? 12 : 8) > edits.end) return
    if (u32(edits.start + 4) !== 1 || u32(at + (wide ? 8 : 4)) !== 65536) return
    // Edit duration uses movie ticks, while the start uses media ticks.
    const movieScale = u32(reader.field(header))
    const duration = wide ? reader.u64(edits.start + 8) : u32(edits.start + 8)
    if (!movieScale || !duration || !Number.isSafeInteger(duration)) return
    endUs = Math.round(duration * 1e6 / movieScale)
    time = -(wide ? Number(view.getBigInt64(at)) : view.getInt32(at))
    if (time > 0) return
  }
  const timestamps = new Float64Array(count)
  for (const name of ['stts', 'ctts']) {
    const entries = box(table, name)
    if (!entries) continue
    // iPhone MOVs can store signed B-frame offsets even in version 0 ctts.
    // Treating these as unsigned pushes frames beyond the end of the edit.
    const signed = name === 'ctts'
    let index = 0
    for (let i = 0; i < u32(entries.start + 4); i++) {
      const at = entries.start + 8 + i * 8
      const end = index + u32(at)
      if (end > count || at + 8 > entries.end) return
      const delta = signed ? view.getInt32(at + 4) : u32(at + 4)
      for (; index < end; index++) {
        if (name === 'ctts') timestamps[index] += delta
        else {
          timestamps[index] = time
          time += delta
        }
      }
    }
    if (index !== count) return
  }
  return { timestamps: timestamps.map(ticks => Math.round(ticks * 1e6 / scale)), endUs }
}

// Native playback callbacks can skip frames. Use the full presentation table
// for frame numbers even when only some of those frames were sampled.
export function presentationTimes(bytes, info) {
  if (!info || info.count > 100000) return
  try {
    const timing = sampleTimes(bytes, info)
    if (!timing) return
    const times = timing.timestamps.filter(us => us >= 0 && us < timing.endUs)
    if (times.length) return times.sort().map(us => us / 1000)
  } catch { /* Fall back to sampled timestamps for unsupported tables. */ }
}

// Decode in bounded batches without waiting for a display refresh per sample.
// Return to native playback if a codec, edit or display transform is unsupported.
export async function decodeFrames(bytes, info, signal, sampleLight, progress) {
  if (!globalThis.VideoDecoder || !info.reader.track || info.count > 10000) return
  const { reader, track, table, count } = info
  const { box, u32 } = reader
  const header = box(track, 'tkhd')
  const matrix = header.start + (new DataView(bytes).getUint8(header.start) === 1 ? 52 : 40)
  // QuickTime stores portrait footage sideways with a display matrix.
  const [a, b, c, d] = [0, 4, 12, 16].map(offset => (u32(matrix + offset) | 0) / 65536)
  if (a !== d || b !== -c || Math.abs(a) + Math.abs(b) !== 1 || !Number.isInteger(a)) return
  const turns = b === 1 ? 1 : a === -1 ? 2 : b === -1 ? 3 : 0
  const config = decoderConfig(bytes, info)
  if (!config || !(await VideoDecoder.isConfigSupported(config)).supported || signal.aborted) return
  const timing = sampleTimes(bytes, info)
  if (!timing) return
  const { timestamps, endUs } = timing
  const keys = box(table, 'stss')
  const packets = []
  let key = 0
  readChunks(reader, table, (pos, size) => {
    const index = packets.length
    if (index >= count) throw Error('Unexpected video sample')
    const sync = !keys || (key < u32(keys.start + 4) && u32(keys.start + 8 + key * 4) === index + 1)
    if (sync) key++
    packets.push({ type: sync ? 'key' : 'delta', timestamp: timestamps[index], data: new Uint8Array(bytes, pos, size) })
  })
  if (packets.length !== count) return
  const frames = []
  let decoded = 0
  let failure
  let lastFrame = performance.now()
  const decoder = new VideoDecoder({
    output(frame) {
      try {
        lastFrame = performance.now()
        decoded++
        if (decoded % 12 === 0) progress(decoded / count)
        if (frame.timestamp < 0 || frame.timestamp >= endUs) return
        frames.push({ timeMs: frame.timestamp / 1000, light: sampleLight(frame, turns) })
      } catch (error) { failure = error }
      finally { frame.close() }
    },
    error(error) { failure = error }
  })
  const close = () => { if (decoder.state !== 'closed') decoder.close() }
  const watchdog = setInterval(() => {
    if (performance.now() - lastFrame > 12000) close()
  }, 1000)
  signal.addEventListener('abort', close)
  try {
    decoder.configure(config)
    for (const packet of packets) {
      while (decoder.decodeQueueSize >= 12 && decoder.state !== 'closed' && !failure && !signal.aborted) {
        await new Promise(resolve => setTimeout(resolve, 4))
      }
      if (signal.aborted || failure) return
      decoder.decode(new EncodedVideoChunk(packet))
    }
    await decoder.flush()
    if (!failure && decoded === count) {
      return frames.sort((a, b) => a.timeMs - b.timeMs)
    }
  } finally {
    clearInterval(watchdog)
    signal.removeEventListener('abort', close)
    close()
  }
}
