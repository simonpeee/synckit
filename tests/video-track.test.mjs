import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { formatVideoDetails } from '../src/metadata.mjs'
import { videoTrack, decodeFrames, fileVideoInfo, likelyConvertedSloMo } from '../src/video-track.mjs'
import { measure } from '../src/detector.mjs'
import { correctedDelay } from '../src/live.mjs'
import { clipTones, measureVideo, maxPlaybackSeconds, slowMotionRun } from '../src/analyze.mjs'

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

test('240 fps decoding keeps each presentation timestamp and releases frames', async t => {
  const bytes = Uint8Array.from(reference).buffer
  const { table, reader, scale } = videoTrack(bytes)
  new DataView(bytes).setUint32(reader.box(table, 'stts').start + 12, scale / 240)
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
  assert.equal(frames.length, info.count)
  assert.equal(released, info.count)
  assert.equal(frames[1].timeMs - frames[0].timeMs, 4.167)
  assert.equal(frames[240].timeMs - frames[0].timeMs, 1000)
})

test('iPhone slomo_240.MOV pattern retains short flashes with uneven spacing and skips the ends', () => {
  // Onsets and widths in playback frames from the 30 fps portrait export.
  const pulses = [[16, 3], [123, 16], [319, 14], [553, 16], [739, 14], [937, 5], [976, 3]]
  const frames = Array.from({ length: 994 }, (_, i) => ({
    timeMs: i * 1000 / 30,
    light: pulses.some(([start, width]) => i >= start && i < start + width) ? 200 : 100
  }))
  const tones = [485, 4080, 10580, 18420, 24595, 31345, 32500]
  const result = measureVideo(frames, tones, 50, 8, { start: 0, auto: true })
  assert.equal(result.count, 4)
  assert.equal(result.delayMs, -5)
  assert.equal(result.autoRange.start, 4.08)
  assert.ok(Math.abs(result.autoRange.end - 24.633) < .001)
  assert.deepEqual(measureVideo(frames, tones, 50, 8, { start: 3, end: 27 }), { count: 4, delayMs: -5 })
})

test('irregular spacing alone cannot confirm a slow section with changing widths or delays', () => {
  const flashes = [100, 850, 1800, 2600]
  assert.equal(slowMotionRun(flashes, flashes, [40, 60, 85, 110]), undefined)
  assert.equal(slowMotionRun(flashes, [100, 875, 1800, 2625], [65, 65, 65, 65]), undefined)
})

test('automatic timing selects steady slow pairs over longer runs of fast bookends', () => {
  const flashes = [100, 350, 600, 850, 1100, 1710, 2700, 3700, 4710, 5410, 5660, 5910, 6160, 6410]
  const tones = flashes.map((ms, i) => ms + (i >= 5 && i <= 8 ? -75 : -20))
  const result = slowMotionRun(flashes, tones)
  assert.equal(result.count, 4)
  assert.equal(result.delayMs, -75)
  assert.equal(result.pairs[0].flash, 1710)
  assert.equal(result.pairs.at(-1).flash, 4710)
})

test('automatic timing requires three matches with steady flash and tone spacing', () => {
  assert.equal(slowMotionRun([100, 1100], [175, 1175]), undefined)
  assert.equal(slowMotionRun([100, 600, 1400, 2400], [175, 675, 1475, 2475]), undefined)
  assert.equal(slowMotionRun([100, 600, 1100], [175, 710, 1175]), undefined)
  assert.throws(() => measureVideo([], [], 50, 4, { auto: true, start: 0 }), /No steady section/)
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
    const auto = measureVideo(frames, tones, 50, slowdown, { auto: true, start: 0 })
    assert.equal(auto.count, 10)
    assert.equal(auto.delayMs, 75)
    assert.deepEqual(auto.autoRange, { start: .5 * slowdown, end: 9.575 * slowdown })
    const section = { start: 2 * slowdown, end: 7 * slowdown }
    assert.deepEqual(measureVideo(frames, tones, 50, slowdown, section), { delayMs: 75, count: 5 })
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
