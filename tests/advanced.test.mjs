import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { frameAt, markerDistanceMs, markerFraction, markerReadout, rulerTicks, stepTime, waveform, zoneFromDrag, zoomWindow } from '../src/advanced.mjs'
import { fileVideoInfo } from '../src/video-track.mjs'

test('drawing a zone in either direction uses normalized picture coordinates', () => {
  const a = { x: .125, y: .25 }, b = { x: .625, y: .5 }
  const region = { ...a, width: .5, height: .25 }
  assert.deepEqual(zoneFromDrag(a, b), region)
  assert.deepEqual(zoneFromDrag(b, a), region)
  assert.deepEqual(zoneFromDrag(a, { x: 1, y: 0 }, region), { ...region, x: .5, y: 0 })
})

test('Alt steps by one second from the exact position and stops at clip boundaries', () => {
  const clip = { times: [0, 500, 1250, 1750, 2100], duration: 2500 }
  assert.equal(stepTime(clip, 1250.5, 1, true), 2250.5)
  assert.equal(stepTime(clip, 1250.5, -1, true), 250.5)
  assert.equal(stepTime(clip, 500, -1, true), 0)
  assert.equal(stepTime(clip, 2100, 1, true), 2500)
  assert.equal(stepTime(clip, 1250.5, 1), 1750)
  assert.equal(stepTime(clip, 1250.5, -1), 500)
})

test('markers keep clip time while zooming and disappear outside the visible window', () => {
  assert.equal(markerFraction(null, 0, 1000), null)
  assert.equal(markerFraction(500, 0, 1000), .5)
  assert.equal(markerFraction(500, 450, 200), .25)
  assert.equal(markerFraction(500, 500, 100), 0)
  assert.equal(markerFraction(500, 400, 100), 1)
  assert.equal(markerFraction(500, 501, 100), null)
  assert.equal(markerFraction(500, 300, 100), null)
})

test('paired markers use signed sound minus picture and subtract calibration once in either order', () => {
  const matches = [{ flash: 200, tone: 185, delay: -15 }, { flash: 600, tone: 630, delay: 30 }]
  for (const [a, b] of [[200, 185], [185, 200]]) {
    assert.deepEqual(markerReadout(a, b, matches, -8), { delta: '-7 ms', raw: '-15 ms' })
    assert.deepEqual(markerReadout(a, b, matches, 0), { delta: '-15 ms', raw: '-15 ms' })
  }
  assert.deepEqual(markerReadout(600, 630, matches, 8), { delta: '+22 ms', raw: '+30 ms' })
  assert.deepEqual(markerReadout(600, 630, matches, 30), { delta: '0 ms', raw: '+30 ms' })
  assert.deepEqual(markerReadout(630, 200, matches, -8), { delta: '-422 ms', raw: '-430 ms' })
  assert.deepEqual(markerReadout(200, 185.1, matches, -8), { delta: '-7 ms', raw: '-15 ms' })
  assert.deepEqual(markerReadout(0, 0, [], 0), { delta: '0 ms', raw: '0 ms' })
  assert.deepEqual(markerReadout(null, 185, matches, -8), { delta: '', raw: '' })
})

test('manual marker timing is signed and raw stays independent of the Video offset', () => {
  assert.deepEqual(markerReadout(200, 185, [], -8), { delta: '-7 ms', raw: '-15 ms' })
  assert.deepEqual(markerReadout(200, 185, [], 8), { delta: '-23 ms', raw: '-15 ms' })
  assert.deepEqual(markerReadout(0, 15, [], 8), { delta: '+7 ms', raw: '+15 ms' })
  assert.deepEqual(markerReadout(120, 120, [], -8), { delta: '+8 ms', raw: '0 ms' })
})

test('marker distance handles crossing, overlap, clip start and removal', () => {
  assert.equal(markerDistanceMs(0, 4.16667), 4)
  assert.equal(markerDistanceMs(501.5, 500), 2)
  assert.equal(markerDistanceMs(10.49, 10.51), 0)
  assert.equal(markerDistanceMs(0, 0), 0)
  assert.equal(markerDistanceMs(null, 0), null)
  assert.equal(markerDistanceMs(100, null), null)
})

test('advanced import reads every frame timestamp from the reference clip', async () => {
  const file = new Blob([readFileSync(new URL('../assets/sync-test.mp4', import.meta.url))])
  const { frameTimes } = await fileVideoInfo(file, true)
  assert.equal(frameTimes.length, 300)
  assert.equal(frameTimes[30], 1000)
  assert.equal(frameTimes[299], 9966.667)
})

test('scrubbing finds the containing frame across a change of cadence', () => {
  const times = Float64Array.of(0, 8.333, 16.667, 20.833, 25)
  assert.equal(frameAt(times, -10), 0)
  assert.equal(frameAt(times, 16.666), 1)
  assert.equal(frameAt(times, 16.667), 2)
  assert.equal(frameAt(times, 21), 3)
  assert.equal(frameAt(times, 30), 4)
})

test('zoom preserves the anchor, clamps to the end and resets to fit', () => {
  assert.deepEqual(zoomWindow(10000, 0, 10000, 4, .2), { start: 1500, span: 2500 })
  assert.deepEqual(zoomWindow(10000, 7500, 2500, 2, .1), { start: 5000, span: 5000 })
  assert.deepEqual(zoomWindow(10000, 1500, 2500, 1, .5), { start: 0, span: 10000 })
})

test('the overview ruler stays aligned to whole seconds after panning', () => {
  const times = Array.from({ length: 600 }, (_, i) => i * 1000 / 60)
  const ticks = rulerTicks(times, 10000, 250, 8000, 960)
  assert.deepEqual(ticks.map(t => t.ms), [1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000])
  assert.equal(ticks[0].label, '00:01')
})

test('frame and 80-subframe ticks follow variable frame boundaries', () => {
  const times = [0, 10, 20, 25, 30, 35, 40]
  const ticks = rulerTicks(times, 45, 2, 39, 700)
  assert.deepEqual(ticks.map(t => t.ms), times.slice(1))
  assert.equal(ticks[0].label, '00:00:00:01')
  const fine = rulerTicks(times, 45, 12, 14, 1400)
  assert.equal(fine.find(t => t.ms === 15).label, '00:00:00:01.40')
  assert.equal(fine.find(t => t.ms === 20).label, '00:00:00:02.00')
  assert.equal(fine.find(t => t.ms === 22.5).label, '00:00:00:02.40')
  assert.ok(fine.some(t => t.ms === 20.0625))
})

test('waveform preserves delayed audio, signed peaks and sub-block detail', () => {
  const samples = new Float32Array(384)
  samples[128] = -.5
  samples[129] = .25
  const wave = waveform({ samples, rate: 1000, start: 50 })
  assert.deepEqual(wave(0, 50), [0, 0])
  assert.deepEqual(wave(50, 434), [-1, .5])
  assert.deepEqual(wave(178, 179), [-1, 0])
  assert.deepEqual(wave(179, 180), [0, .5])
  assert.deepEqual(wave(180, 600), [0, 0])
})
