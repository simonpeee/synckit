import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { formatVideoDetails } from '../src/metadata.mjs'
import { videoTrack, decodeFrames, fileVideoInfo, likelyConvertedSloMo } from '../src/video-track.mjs'
import { measure } from '../src/detector.mjs'
import { correctedDelay } from '../src/live.mjs'
import { analyze, clipTones, measureVideo, maxPlaybackSeconds } from '../src/analyze.mjs'

const reference = readFileSync(new URL('../assets/sync-test.mp4', import.meta.url))

test('copy all preserves video detail groups including collapsed identifiers', () => {
  const groups = [
    ['Video', [['Codec', 'HEVC'], ['Rotation', 0]]],
    ['Location and identifiers', [['identifier', 'sample']]]
  ]
  assert.equal(formatVideoDetails(groups), 'Video\nCodec: HEVC\nRotation: 0\n\nLocation and identifiers\nidentifier: sample')
})

test('import preview reads frame rate before or after the video payload', async () => {
  const { reader: { movie } } = videoTrack(Uint8Array.from(reference).buffer)
  const metadata = reference.subarray(movie.at, movie.end)
  const extended = Buffer.alloc(32)
  extended.writeUInt32BE(1)
  extended.write('mdat', 4)
  extended.writeBigUInt64BE(32n, 8)
  const video = { codec: 'H.264', fps: 30, width: 1280, height: 720,
    writingLibrary: undefined, appleSegment: false }
  const { details, bitrate, brand, ...preview } = await fileVideoInfo(new Blob([reference]))
  assert.deepEqual(preview, { container: 'MP4', ...video })
  assert.equal(brand, 'isom')
  assert.equal(bitrate, 56038)
  assert.equal(details.video['Codec ID'], 'avc1')
  assert.equal(details.audio['Sample rate'], '48000 Hz')
  const after = await fileVideoInfo(new Blob([extended, metadata]))
  assert.equal(after.bitrate, bitrate)
  assert.equal(after.fps, 30)
  assert.deepEqual(await fileVideoInfo(new Blob([extended.subarray(0, 10)])), {})
})

test('iPhone warns when Apple camera tags are missing even on a QuickTime MOV', () => {
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS like Mac OS X)'
  const tags = new Map([['com.apple.quicktime.model', 'iPhone Air'],
    ['com.apple.quicktime.apple_maker_note.74', 2], ['other.camera.model', 'sample']])
  const exported = { container: 'MOV', fps: 120, writingLibrary: 'Apple QuickTime', details: { tags } }
  assert.equal(likelyConvertedSloMo(exported, iphone), true)
  assert.equal(likelyConvertedSloMo({}, iphone), true)
  assert.equal(likelyConvertedSloMo(exported, 'Mozilla/5.0 (Macintosh)'), false)
  tags.set('com.apple.quicktime.camera.lens_model', 'iPhone Air back camera')
  assert.equal(likelyConvertedSloMo(exported, iphone), false)
  assert.equal(likelyConvertedSloMo({ container: 'MP4', fps: 30, appleSegment: true, details: { tags } }, iphone), false)
})

test('video rate comes from the picture track independently of audio timing', () => {
  const bytes = Uint8Array.from(reference).buffer
  const { fps, table, reader, scale } = videoTrack(bytes)
  assert.equal(fps, 30)
  const times = reader.box(table, 'stts')
  const view = new DataView(bytes)
  for (const rate of [120, 240]) {
    view.setUint32(times.start + 12, scale / rate)
    assert.equal(videoTrack(bytes).fps, rate)
  }
  view.setUint32(times.start + 12, 0)
  assert.equal(videoTrack(bytes), undefined)
  assert.equal(videoTrack(bytes.slice(0, 16)), undefined)
})

test('a cancelled file read leaves the next video source and playback rate intact', async () => {
  const file = new Blob([reference])
  const controller = new AbortController()
  const video = {
    requestVideoFrameCallback() {},
    removeAttribute(name) { delete this[name] },
    load() { this.loaded = true }
  }
  const pending = analyze(file, video, controller.signal, () => {})
  controller.abort()
  video.src = 'blob:next'
  video.playbackRate = .25
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(video.src, 'blob:next')
  assert.equal(video.playbackRate, .25)
  assert.equal(video.loaded, undefined)
})

async function decodeTestFrames(t, bytes) {
  let released = 0
  globalThis.EncodedVideoChunk = class {
    constructor({ timestamp }) { this.timestamp = timestamp }
  }
  globalThis.VideoDecoder = class {
    static isConfigSupported() { return { supported: true } }
    constructor({ output }) { this.output = output }
    configure() {}
    decode({ timestamp }) { this.output({ timestamp, close() { released++ } }) }
    flush() {}
    close() {}
  }
  t.after(() => {
    delete globalThis.EncodedVideoChunk
    delete globalThis.VideoDecoder
  })
  const info = videoTrack(bytes)
  const frames = await decodeFrames(bytes, info, new AbortController().signal, () => 42, () => {})
  assert.equal(released, info.count)
  return frames
}

test('direct decoding includes the trim start and excludes the end in movie time', async t => {
  const bytes = Uint8Array.from(reference).buffer
  const { reader, track, scale } = videoTrack(bytes)
  const edit = reader.box(reader.box(track, 'edts'), 'elst')
  const view = new DataView(bytes)
  view.setUint32(edit.start + 8, 500)
  view.setInt32(edit.start + 12, scale)
  const frames = await decodeTestFrames(t, bytes)
  assert.equal(frames.length, 15)
  assert.equal(frames[0].timeMs, 0)
  assert.equal(frames.at(-1).timeMs, 466.667)
})

test('240 fps decoding keeps each presentation timestamp and releases frames', async t => {
  const bytes = Uint8Array.from(reference).buffer
  const { table, reader, scale, count } = videoTrack(bytes)
  new DataView(bytes).setUint32(reader.box(table, 'stts').start + 12, scale / 240)
  const frames = await decodeTestFrames(t, bytes)
  assert.equal(frames.length, count)
  assert.equal(frames[1].timeMs - frames[0].timeMs, 4.167)
  assert.equal(frames[240].timeMs - frames[0].timeMs, 1000)
})

for (const fps of [120, 240]) {
  test(fps + ' fps slow-motion exports can preserve or lower the selected tone pitch', () => {
    const slowdown = fps / 30
    const rate = 48000
    for (const pitch of [1000, 1000 / slowdown]) {
      const samples = new Float32Array(rate * 3)
      for (const onset of [.2, 1.2, 2.2]) {
        for (let i = 0; i < rate * .4; i++) {
          samples[Math.round(onset * rate) + i] = .5 * Math.sin(2 * Math.PI * pitch * i / rate)
        }
      }
      assert.deepEqual(clipTones(samples, rate, 1000, 50, -50, slowdown), [200, 1200, 2200])
    }
  })

  test('10 seconds at ' + fps + ' fps exported at 30 fps restores real-time pulse widths and delay', () => {
    const slowdown = fps / 30
    const duration = 10 * slowdown
    assert.ok(duration <= maxPlaybackSeconds)
    const frames = Array.from({ length: duration * 30 }, (_, i) => ({
      timeMs: i * 1000 / 30,
      light: i % fps >= fps / 2 && i % fps < fps * .625 ? 240 : 10
    }))
    const tones = Array.from({ length: 10 }, (_, i) => (575 + i * 1000) * slowdown)
    assert.deepEqual(measureVideo(frames, tones, 50, slowdown), { delayMs: 75, count: 10 })
  })

  test(fps + ' fps flash timing preserves a 75 ms delay before calibration', () => {
    const frames = Array.from({ length: fps * 4 }, (_, i) => ({
      timeMs: i * 1000 / fps,
      light: i % fps >= fps / 2 && i % fps < fps * .625 ? 240 : 10
    }))
    const { delayMs, count } = measure(frames, [575, 1575, 2575, 3575])
    assert.equal(count, 4)
    assert.equal(delayMs, 75)
    assert.equal(correctedDelay(delayMs, 30), 45)
    assert.equal(correctedDelay(delayMs, -30), 105)
  })
}
