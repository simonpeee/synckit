import { mp4Reader } from './timing.mjs?v=0.85'

const text = value => new TextEncoder().encode(value)

function join(parts) {
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let cursor = 0
  for (const part of parts) {
    bytes.set(part, cursor)
    cursor += part.length
  }
  return bytes
}

function words(...values) {
  const bytes = new Uint8Array(values.length * 4)
  const view = new DataView(bytes.buffer)
  values.forEach((value, i) => view.setUint32(i * 4, value))
  return bytes
}

function atom(name, ...parts) {
  const bytes = join([words(0), text(name), ...parts])
  new DataView(bytes.buffer).setUint32(0, bytes.length)
  return bytes
}

// QuickTime can nest the AAC configuration inside a 'wave' extension.
// In M4A it belongs directly in the audio sample entry.
function aacDescription(view, reader, description) {
  const entry = description.start + 8
  const version = view.getUint16(entry + 16)
  const ext = { start: entry + (version === 1 ? 52 : 36), end: description.end }
  const esds = reader.box(ext, 'esds') || reader.box(reader.box(ext, 'wave'), 'esds')
  if (!esds) return { table: new Uint8Array(view.buffer, description.at, description.end - description.at) }
  const fields = new Uint8Array(view.buffer.slice(entry + 8, entry + 36))
  fields.fill(0, 8, 16)
  fields.fill(0, 20, 24)
  const config = new Uint8Array(view.buffer, esds.at, esds.end - esds.at)
  return {
    table: atom('stsd', words(0, 1), atom('mp4a', fields, config)),
    config: new Uint8Array(view.buffer, esds.start + 4, esds.end - esds.start - 4)
  }
}

// MPEG-4 descriptors encode the length in one to four 7-bit groups.
function decoderConfig(bytes) {
  let pos = 0
  function descriptor(tag) {
    if (bytes?.[pos++] !== tag) throw Error('Missing AAC configuration')
    let size = 0
    for (let i = 0; i < 4; i++) {
      const value = bytes[pos++]
      size = size * 128 + (value & 127)
      if (!(value & 128)) return size
    }
    throw Error('Invalid descriptor length')
  }
  descriptor(3)
  pos += 2
  const flags = bytes[pos++]
  if (flags & 128) pos += 2
  if (flags & 64) pos += 1 + bytes[pos]
  if (flags & 32) pos += 2
  descriptor(4)
  pos += 13
  const size = descriptor(5)
  return bytes.slice(pos, pos + size)
}

// Photos exports usually interleave audio chunks with video. Follow the sample
// tables rather than looking for byte patterns in the compressed picture data.
export function readChunks(reader, table, append) {
  const { box, u32, u64 } = reader
  const sizes = box(table, 'stsz').start
  const count = u32(sizes + 8)
  if (!count) return
  const fixed = u32(sizes + 4)
  const wide = box(table, 'co64')
  const offsets = wide || box(table, 'stco')
  const map = box(table, 'stsc')
  let row = map.start + 8
  let sample = 0
  for (let chunk = 1; chunk <= u32(offsets.start + 4); chunk++) {
    if (row + 12 < map.end && u32(row + 12) === chunk) row += 12
    const n = u32(row + 4)
    if (!n || sample + n > count) throw Error('Invalid sample chunk')
    let pos = wide ? u64(offsets.start + 8 * chunk) : u32(offsets.start + 4 + 4 * chunk)
    for (let i = 0; i < n; i++, sample++) {
      const size = fixed || u32(sizes + 12 + 4 * sample)
      append(pos, size)
      pos += size
    }
  }
  if (sample !== count) throw Error('Incomplete track samples')
}

// Fragmented MP4 stores sample sizes and locations in track runs instead.
function readFragments(reader, append) {
  const { movie, track, field, root, boxes, box, u32, u64 } = reader
  const id = u32(field(box(track, 'tkhd')))
  const defaults = box(movie, 'mvex')
  const entry = defaults && [...boxes(defaults, 'trex')].find(item => u32(item.start + 4) === id)
  for (const fragment of boxes(root, 'moof')) {
    for (const part of boxes(fragment, 'traf')) {
      const header = box(part, 'tfhd').start
      if (u32(header + 4) !== id) continue
      const flags = u32(header)
      const base = flags & 1 ? u64(header + 8) : fragment.at
      const sizeAt = header + 8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0) + (flags & 8 ? 4 : 0)
      const fixed = flags & 16 ? u32(sizeAt) : entry && u32(entry.start + 16)
      let pos = base
      for (const run of boxes(part, 'trun')) {
        const options = u32(run.start)
        const count = u32(run.start + 4)
        let at = run.start + 8
        if (options & 1) {
          pos = base + (u32(at) | 0)
          at += 4
        }
        if (options & 4) at += 4
        for (let i = 0; i < count; i++) {
          if (options & 0x100) at += 4
          const size = options & 0x200 ? u32(at) : fixed
          if (options & 0x200) at += 4
          if (options & 0x400) at += 4
          if (options & 0x800) at += 4
          if (at > run.end) throw Error('Incomplete audio fragment')
          append(pos, size)
          pos += size
        }
      }
    }
  }
}

// Make a self-contained M4A for decoders that reject a video container.
// Keep the full AAC packets for decoding. Apply the edit to the resulting PCM
// so both fallback decoders can trim within a packet.
export function extractAudio(buffer) {
  const view = new DataView(buffer)
  const reader = mp4Reader(view)
  const { box, u32, u64, type, field, movie, track } = reader
  if (!track) return null
  const media = box(track, 'mdia')
  const table = box(box(media, 'minf'), 'stbl')
  const description = box(table, 'stsd')
  if (!description || type(description.start + 12) !== 'mp4a') return null
  const samples = []
  let length = 0
  function append(pos, size) {
    length += size
    if (!size || pos < 0 || pos + size > buffer.byteLength || length > buffer.byteLength || samples.length >= 8192) {
      throw Error('Invalid AAC sample')
    }
    samples.push(new Uint8Array(buffer, pos, size))
  }
  readChunks(reader, table, append)
  readFragments(reader, append)
  if (!samples.length) return null

  const mediaScale = u32(field(box(media, 'mdhd')))
  const movieScale = u32(field(box(movie, 'mvhd')))
  const sampleRate = view.getUint16(description.start + 40) || mediaScale
  const ticks = Math.round(mediaScale * 1024 / sampleRate)
  const duration = samples.length * ticks
  const movieDuration = Math.round(duration * movieScale / mediaScale)
  const edits = box(box(track, 'edts'), 'elst')
  let trimMs = 0, editDurationMs = Infinity
  if (edits) {
    const wide = view.getUint8(edits.start) === 1
    const readDuration = wide ? u64 : u32
    for (let i = 0; i < u32(edits.start + 4); i++) {
      const entry = edits.start + 8 + i * (wide ? 20 : 12)
      if (entry + (wide ? 20 : 12) > edits.end) break
      const at = entry + (wide ? 8 : 4)
      const mediaTime = wide ? Number(view.getBigInt64(at)) : view.getInt32(at)
      if (mediaTime === -1) continue // Leading silence is handled by audioStart.
      trimMs = mediaTime * 1000 / mediaScale
      const editTicks = readDuration(entry)
      if (editTicks > 0) editDurationMs = editTicks * 1000 / movieScale
      break
    }
  }

  const copy = part => new Uint8Array(buffer.slice(part.at, part.end))
  function header(parent, name, value) {
    const part = box(parent, name)
    const bytes = copy(part)
    const output = new DataView(bytes.buffer)
    const at = field(part) - part.at + (name === 'tkhd' ? 8 : 4)
    if (view.getUint8(part.start) === 1) output.setBigUint64(at, BigInt(value))
    else output.setUint32(at, value)
    return bytes
  }
  const brand = atom('ftyp', text('M4A '), words(0), text('M4A isommp42'))
  const aac = aacDescription(view, reader, description)
  const stbl = atom('stbl', aac.table,
    atom('stts', words(0, 1, samples.length, ticks)),
    atom('stsc', words(0, 1, 1, samples.length, 1)),
    atom('stsz', words(0, 0, samples.length, ...samples.map(sample => sample.length))),
    atom('stco', words(0, 1, brand.length + 8)))
  const data = atom('dinf', atom('dref', words(0, 1), atom('url ', words(1))))
  const minf = atom('minf', atom('smhd', words(0, 0)), data, stbl)
  const mdia = atom('mdia', header(media, 'mdhd', duration), copy(box(media, 'hdlr')), minf)
  const trak = atom('trak', header(track, 'tkhd', movieDuration), mdia)
  const moov = atom('moov', header(movie, 'mvhd', movieDuration), trak)
  return {
    bytes: join([brand, atom('mdat', ...samples), moov]).buffer,
    trimMs, editDurationMs, samples, sampleRate, config: aac.config
  }
}

// WebCodecs can consume the compressed packets directly, independently of
// Web Audio's file reader. Only the first channel is needed for tone detection.
export async function decodePackets(track, signal) {
  const description = decoderConfig(track.config)
  const channels = (description[1] >> 3) & 15
  const pcm = new Float32Array(track.samples.length * 1024)
  let written = 0
  let failure
  const decoder = new AudioDecoder({
    output(frame) {
      try {
        frame.copyTo(pcm.subarray(written, written + frame.numberOfFrames), { planeIndex: 0, format: 'f32-planar' })
        written += frame.numberOfFrames
      } catch (error) {
        failure = error
      } finally {
        frame.close()
      }
    },
    error(error) { failure = error }
  })
  try {
    decoder.configure({ codec: 'mp4a.40.2', sampleRate: track.sampleRate, numberOfChannels: channels, description })
    for (let i = 0; i < track.samples.length; i++) {
      const timestamp = Math.round(i * 1024 * 1e6 / track.sampleRate)
      decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp, data: track.samples[i] }))
      if (i % 100 === 99) {
        await decoder.flush()
        if (signal?.aborted) throw signal.reason
        if (failure) throw failure
      }
    }
    await decoder.flush()
    if (failure) throw failure
    if (!written) throw Error('Empty AAC stream')
    return pcm.subarray(0, written)
  } finally {
    if (decoder.state !== 'closed') decoder.close()
  }
}
