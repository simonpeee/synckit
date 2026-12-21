// decodeAudioData returns PCM beginning at the first audio sample. Video frames
// use the movie timeline, which may include a gap before that first sample.
export function audioStart(buffer) {
  const view = new DataView(buffer)
  try {
    // WebM and MKV start with the EBML signature and store audio timing in blocks instead of MP4 boxes.
    if (view.getUint32(0) === 0x1a45dfa3) return webmStart(view)
    const reader = mp4Reader(view)
    const timing = mp4Start(view, reader)
    // Web Audio may resample. Keep timecodes on the file's audio grid.
    const { box, track } = reader
    const media = box(track, 'mdia')
    const desc = box(box(box(media, 'minf'), 'stbl'), 'stsd')
    if (desc && desc.start + 44 <= desc.end) {
      const rate = view.getUint16(desc.start + 40)
      if (rate) timing.sampleRate = rate
    }
    return timing
  } catch {
    // Leave validation of unrecognized or incomplete containers to the decoder.
    return { offsetMs: 0 }
  }
}

function webmStart(view) {
  let cursor = 0
  function integer(length) {
    let n = 0
    for (let i = 0; i < length; i++) n = n * 256 + view.getUint8(cursor++)
    return n
  }
  function variable(keepMarker) {
    let byte = integer(1)
    if (!byte) throw Error('Invalid EBML length')
    const extra = Math.clz32(byte) - 24
    if (!keepMarker) byte -= 128 >> extra
    return byte * 256 ** extra + integer(extra)
  }
  let audioTrack, track, base = 0, scale = 1
  // Walk the EBML headers and skip the payloads of encoded video frames.
  while (cursor < Math.min(view.byteLength, 8 * 1024 * 1024)) {
    const id = variable(true)
    const end = variable(false) + cursor
    switch (id) {
      case 0x18538067: // Segment
      case 0x1549a966: // Info
      case 0x1654ae6b: // Tracks
      case 0x1f43b675: // Cluster
      case 0xa0: // BlockGroup
        continue
      case 0xae: track = {}; continue
      case 0xd7: track.number = integer(end - cursor); break
      case 0x83: track.type = integer(end - cursor); break
      case 0x2ad7b1: scale = integer(end - cursor) / 1e6; break
      case 0xe7: base = integer(end - cursor); break
      case 0xa3: // SimpleBlock
      case 0xa1: // Block
        if (variable(false) === audioTrack) {
          return { offsetMs: (base + view.getInt16(cursor)) * scale }
        }
    }
    if (track?.type === 2) audioTrack = track.number
    cursor = end
  }
  return { offsetMs: 0 }
}

// Shared box reader for track timing and audio-only decoding.
export function mp4Reader(view) {
  const u32 = at => view.getUint32(at)
  const u64 = at => u32(at) * 2 ** 32 + u32(at + 4)
  const type = at => String.fromCharCode(...new Uint8Array(view.buffer, at, 4))
  const root = { start: 0, end: view.byteLength }
  function* boxes(parent, name) {
    for (let at = parent.start; at + 8 <= parent.end;) {
      const short = u32(at)
      const size = short === 1 ? u64(at + 8) : short || parent.end - at
      const end = at + size
      const start = at + (short === 1 ? 16 : 8)
      if (end < start || end > parent.end) return
      if (type(at + 4) === name) yield { at, start, end }
      at = end
    }
  }
  const box = (parent, name) => parent && boxes(parent, name).next().value
  const field = ({ start }) => start + (view.getUint8(start) === 1 ? 20 : 12)
  const movie = box(root, 'moov')
  const track = movie && [...boxes(movie, 'trak')].find(tr => {
    const handler = box(box(tr, 'mdia'), 'hdlr')
    return handler && type(handler.start + 8) === 'soun'
  })
  return { u32, u64, type, root, boxes, box, field, movie, track }
}

function mp4Start(view, reader) {
  const { u32, u64, root, boxes, box, field, movie, track: tr } = reader
  if (!tr) return movie ? { offsetMs: 0, missing: true } : { offsetMs: 0 }
  const movieScale = u32(field(box(movie, 'mvhd')))
  const media = box(tr, 'mdia')
  const id = u32(field(box(tr, 'tkhd')))
  const mediaScale = u32(field(box(media, 'mdhd')))
  const edits = box(tr, 'edts')
  const list = edits && box(edits, 'elst')
  if (list && u32(list.start + 4) === 1) {
    const wide = view.getUint8(list.start) === 1
    const start = wide ? Number(view.getBigInt64(list.start + 16)) : view.getInt32(list.start + 12)
    if (start > 0) return { offsetMs: 0, mediaStartMs: start * 1000 / mediaScale }
  }
  if (list && u32(list.start + 4) >= 2) {
    const wide = view.getUint8(list.start) === 1
    const entry = list.start + 8
    if (view.getInt32(entry + (wide ? 8 : 4)) === -1) {
      const duration = wide ? u64 : u32
      return {
        offsetMs: duration(entry) * 1000 / movieScale,
        trackMs: duration(entry + (wide ? 20 : 12)) * 1000 / movieScale
      }
    }
  }
  for (const fragment of boxes(root, 'moof')) {
    for (const track of boxes(fragment, 'traf')) {
      if (u32(box(track, 'tfhd').start + 4) !== id) continue
      const time = box(track, 'tfdt').start
      return { offsetMs: (view.getUint8(time) === 1 ? u64 : u32)(time + 4) * 1000 / mediaScale }
    }
  }
  return { offsetMs: 0 }
}
