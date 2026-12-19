import test from 'node:test'
import assert from 'node:assert/strict'
import { detectTones, toneMeter } from '../src/detector.mjs'
import { micLevel, toneDb } from '../src/live.mjs'
import { fitRegion, defaultRegion, lightSampler } from '../src/analyze.mjs'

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
