import test from 'node:test'
import assert from 'node:assert/strict'
import { detectTones, toneMeter } from '../src/detector.mjs'
import { micLevel, previewLayout, toneDb } from '../src/live.mjs'
import { fitRegion, defaultRegion, lightSampler } from '../src/analyze.mjs'

test('live preview fills the available width for portrait input without stretching', () => {
  const layout = previewLayout(720, 1280, 360, 210, defaultRegion, true)
  assert.deepEqual(layout, { width: 360, height: 640, left: 0, top: -215 })
  assert.equal(layout.top + defaultRegion.y * layout.height, 9)
})

test('fit frame shows the full image and keeps the flash overlay centered', () => {
  const layout = previewLayout(720, 1280, 360, 224, defaultRegion, false)
  assert.ok(Math.abs(layout.width - 126) < 1e-6)
  assert.equal(layout.height, 224)
  assert.equal(layout.left + layout.width / 2, 180)
  assert.equal(layout.top, 0)
})

test('fill follows an off-center area without panning past the camera edges', () => {
  const bottom = { x: .3, y: .8, width: .4, height: .2 }
  assert.equal(previewLayout(720, 1280, 360, 210, bottom, true).top, -430)
  const left = { x: 0, y: .25, width: .2, height: .5 }
  assert.equal(previewLayout(1920, 1080, 320, 270, left, true).left, 0)
  assert.deepEqual(previewLayout(1920, 1080, 480, 270, left, true),
    { width: 480, height: 270, left: 0, top: 0 })
})

test('the microphone meter responds even when the selected pitch is absent', () => {
  const samples = Float32Array.from({ length: 960 }, (_, i) => .1 * Math.sin(2 * Math.PI * 2000 * i / 48000))
  const meter = toneMeter(48000, 500)
  assert.equal(meter.level(samples, 720), 0)
  assert.equal(Math.round(toneDb(micLevel(samples, 720, 240))), -23)
})

test('quiet 1 kHz pulses at around -74 dBFS still register', () => {
  const samples = new Float32Array(48000)
  for (let i = 4800; i < 12000; i++) samples[i] = .00028 * Math.sin(i * Math.PI / 24)
  assert.deepEqual(detectTones(samples, 48000), [100])
})

test('keeps the flash area within the video and handles invalid saved settings', () => {
  assert.deepEqual(fitRegion({ x: -.5, y: .95, width: .2, height: .25 }), { x: 0, y: .75, width: .2, height: .25 })
  assert.deepEqual(fitRegion({ x: 0, y: 0, width: 0, height: 2 }), { x: 0, y: 0, width: .05, height: 1 })
  assert.deepEqual(fitRegion({ x: 'bad' }), defaultRegion)
})

test('a running sampler tracks flash area edits in full video coordinates', t => {
  const calls = []
  const ctx = {
    drawImage(video, ...args) { calls.push(args.slice(0, 4)) },
    getImageData() { return { data: [100, 100, 100, 255] } }
  }
  globalThis.document = { createElement: () => ({ getContext: () => ctx }) }
  t.after(() => { delete globalThis.document })
  const region = { ...defaultRegion }
  const sample = lightSampler({ videoWidth: 720, videoHeight: 1280 }, region)
  assert.equal(sample(), 100)
  Object.assign(region, { x: .5, y: .25, width: .25, height: .5 })
  sample()
  assert.deepEqual(calls, [[216, 448, 288, 384], [360, 320, 180, 640]])
})
