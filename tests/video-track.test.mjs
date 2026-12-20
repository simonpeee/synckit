import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { videoTrack, decodeFrames } from '../src/video-track.mjs'
import { measure } from '../src/detector.mjs'
import { correctedDelay } from '../src/live.mjs'
import { clipTones, measureVideo, maxPlaybackSeconds } from '../src/analyze.mjs'

const reference = readFileSync(new URL('../assets/sync-test.mp4', import.meta.url))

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
