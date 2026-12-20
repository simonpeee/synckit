const decoder = new TextDecoder()

export function formatVideoDetails(groups) {
  return groups.map(([title, rows]) =>
    [title, ...rows.map(([name, value]) => name + ': ' + value)].join('\n')
  ).join('\n\n')
}

const text = (bytes, start, end) => decoder.decode(new Uint8Array(bytes, start, Math.min(end - start, 4096))).replace(/\0+$/, '')

// Use compressed sample sizes so the video rate excludes audio and container overhead.
function bitrate(reader, table, seconds) {
  const sizes = reader.box(table, 'stsz')
  if (!sizes || sizes.start + 12 > sizes.end || !(seconds > 0)) return
  const fixed = reader.u32(sizes.start + 4), count = reader.u32(sizes.start + 8)
  let total = fixed * count
  if (!fixed) {
    if (sizes.start + 12 + count * 4 > sizes.end) return
    for (let i = 0; i < count; i++) total += reader.u32(sizes.start + 12 + i * 4)
  }
  if (total) return Math.round(total * 8 / seconds)
}

function* entries(reader, start, end) {
  for (let at = start; at + 8 <= end;) {
    const size = reader.u32(at)
    if (size < 8 || at + size > end) return
    yield { start: at + 8, end: at + size, id: reader.u32(at + 4), name: reader.type(at + 4) }
    at += size
  }
}

function tagValue(view, data) {
  const start = data.start + 8, size = data.end - start
  if (size <= 0) return
  const type = view.getUint32(data.start) & 0xffffff
  if (type === 1) return text(view.buffer, start, data.end)
  if (type === 23 && size === 4) return view.getFloat32(start)
  if (type === 24 && size === 8) return view.getFloat64(start)
  if (type === 21 || type === 22) {
    const prefix = type === 21 ? 'getInt' : 'getUint'
    if ([1, 2, 4].includes(size)) return view[prefix + size * 8](start)
    if (size === 8) return String(type === 21 ? view.getBigInt64(start) : view.getBigUint64(start))
  }
  return 'Binary (' + size + ' bytes)'
}

// QuickTime uses one-based indices into keys. iTunes-style tags use four-character names.
function readTags(meta, reader, view, tags) {
  if (!meta || meta.end - meta.start < 8) return
  const parent = reader.u32(meta.start) === 0 ? { ...meta, start: meta.start + 4 } : meta
  const keys = reader.box(parent, 'keys'), list = reader.box(parent, 'ilst')
  if (!list) return
  const names = [null]
  if (keys) {
    for (const key of entries(reader, keys.start + 8, keys.end)) names.push(text(view.buffer, key.start, key.end))
  }
  for (const item of entries(reader, list.start, list.end)) {
    const key = names[item.id] || item.name
    const data = reader.box(item, 'data')
    if (data && key !== 'covr') tags.set(key, tagValue(view, data))
  }
}

function videoFields(reader, table, view, header) {
  const fields = {}
  const entry = reader.box(table, 'stsd')
  if (!entry || entry.start + 94 > entry.end) return fields
  const ext = { start: entry.start + 94, end: entry.end }
  fields['Codec ID'] = reader.type(entry.start + 12)
  const avc = reader.box(ext, 'avcC'), hevc = reader.box(ext, 'hvcC')
  if (avc && avc.start + 4 <= avc.end) {
    const id = view.getUint8(avc.start + 1)
    const profile = { 66: 'Baseline', 77: 'Main', 88: 'Extended', 100: 'High', 110: 'High 10' }[id] ?? id
    fields['Format profile'] = profile + '@L' + view.getUint8(avc.start + 3) / 10
  } else if (hevc && hevc.start + 19 <= hevc.end) {
    const flags = view.getUint8(hevc.start + 1)
    const profile = { 1: 'Main', 2: 'Main 10', 3: 'Main Still Picture' }[flags & 31] ?? (flags & 31)
    fields['Format profile'] = profile + '@L' + view.getUint8(hevc.start + 12) / 30 + (flags & 32 ? '@High' : '@Main')
    fields['Bit depth'] = (8 + (view.getUint8(hevc.start + 17) & 7)) + ' bits'
  }
  const color = reader.box(ext, 'colr')
  if (color && color.start + 10 <= color.end && ['nclc', 'nclx'].includes(reader.type(color.start))) {
    const primaries = view.getUint16(color.start + 4)
    fields['Color primaries'] = { 1: 'BT.709', 9: 'BT.2020', 12: 'Display P3' }[primaries] ?? primaries
  }
  if (header) {
    const matrix = header.start + (view.getUint8(header.start) === 1 ? 52 : 40)
    if (matrix + 8 <= header.end) fields.Rotation = Math.round(Math.atan2(view.getInt32(matrix + 4), view.getInt32(matrix)) * 180 / Math.PI) + '° clockwise'
  }
  return fields
}

export async function readMetadata(file, bytes, track, info) {
  const { reader, table, duration, count, scale } = track
  const { box, boxes, movie, u32, field } = reader
  const view = new DataView(bytes)
  info.bitrate = bitrate(reader, table, duration)
  const details = info.details = { video: {}, audio: {}, tags: new Map() }
  details.video = {
    ...videoFields(reader, table, view, box(track.track, 'tkhd')),
    Frames: count, 'Video duration': duration.toFixed(3) + ' s', 'Time scale': scale + ' ticks/s'
  }
  const times = box(table, 'stts')
  const intervals = new Set()
  for (let at = times.start + 8; at + 8 <= times.end; at += 8) {
    if (u32(at) && u32(at + 4)) intervals.add(u32(at + 4))
  }
  details.video['Frame timing'] = intervals.size > 1 ? 'Variable' : 'Constant'
  if (intervals.size > 1 && intervals.size <= 16) {
    details.video['Frame intervals'] = [...intervals].sort((a, b) => a - b)
      .map(ticks => (ticks * 1000 / scale).toFixed(2)).join(', ') + ' ms'
  }
  const mvhd = box(movie, 'mvhd')
  if (mvhd) {
    const created = view.getUint8(mvhd.start) === 1 ? reader.u64(mvhd.start + 4) : u32(mvhd.start + 4)
    const date = new Date((created - 2082844800) * 1000)
    if (created && Number.isFinite(+date)) details.created = date.toISOString()
  }
  const udta = box(movie, 'udta')
  for (const parent of [movie, udta, ...boxes(movie, 'trak')]) {
    readTags(box(parent, 'meta'), reader, view, details.tags)
  }
  const date = box(udta, 'date')
  if (date) details.tags.set('Recording date', text(bytes, date.start, date.end))
  const location = box(udta, 'loci')
  if (location) {
    let at = location.start + 6
    while (at < location.end && view.getUint8(at)) at++
    at += 2 // terminator and role
    if (at + 8 <= location.end) {
      const coordinate = pos => (view.getInt32(pos) / 65536).toFixed(5)
      details.tags.set('Location (lat, lon)', coordinate(at + 4) + ', ' + coordinate(at))
    }
  }
  for (const tr of boxes(movie, 'trak')) {
    const media = box(tr, 'mdia')
    const samples = box(box(media, 'minf'), 'stbl')
    const desc = box(samples, 'stsd')
    if (!desc || desc.start + 16 > desc.end) continue
    const entry = desc.start + 8
    const codec = reader.type(entry + 4)
    if (tr.at === reader.track?.at && entry + 36 <= desc.end) {
      const mdhd = box(media, 'mdhd')
      const at = field(mdhd)
      const ticks = view.getUint8(mdhd.start) === 1 ? reader.u64(at + 4) : u32(at + 4)
      const rate = bitrate(reader, samples, ticks / u32(at))
      details.audio = {
        Codec: codec === 'mp4a' ? 'MPEG-4 Audio (mp4a)' : codec,
        Channels: view.getUint16(entry + 24),
        'Sample rate': view.getUint16(entry + 32) + ' Hz',
        Bitrate: rate && Math.round(rate / 1000) + ' kbps'
      }
    }
    if (codec === 'mebx' && info.appleSegment) {
      const offsets = box(samples, 'stco') || box(samples, 'co64')
      if (!offsets || !u32(offsets.start + 4)) continue
      const offset = (reader.type(offsets.at + 4) === 'co64' ? reader.u64 : u32)(offsets.start + 8)
      const id = await file.slice(offset + 8, offset + 44).text()
      if (/^[\da-f-]{36}$/i.test(id)) details.tags.set('com.apple.quicktime.segment-identifier', id)
    }
  }
}
