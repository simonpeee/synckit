import test from 'node:test'
import assert from 'node:assert/strict'
import { audioImpacts, LivePenSession, pairTaps, penContacts, tapSummary } from '../src/pen.mjs'

function tap(horizontal) {
  return Array.from({ length: 18 }, (_, i) => ({
    timeMs: i * 8, x: horizontal(i), y: Math.min(100, 60 + i * 10)
  }))
}

test('live calibration at 30 and 60 fps counts each tap once across overlapping scans', () => {
  for (const fps of [30, 60]) {
    const session = new LivePenSession(6)
    for (let i = 1; i <= 7; i++) {
      const frames = [40, 70, 100, 100, 100].map((y, j) => ({
        x: j < 3 ? 40 : j * 25, y, timeMs: i * 1000 + (j - 2) * 1000 / fps
      }))
      const levels = new Float32Array(500)
      levels[220] = .3
      const samples = { levels, stepMs: 1, origin: i * 1000 - 200, minimumDb: -45 }
      for (const delay of [100, 500, 650]) session.read(frames, [], i * 1000 + delay, 0, samples)
    }
    assert.equal(session.matches.length, 6)
    assert.equal(session.tones, 7)
    assert.equal(session.flashes, 7)
    assert.equal(tapSummary(session.matches).offset, 20)
    session.clearWindow()
    assert.equal(session.matches.length, 6)
    session.reset()
    assert.equal(session.matches.length, 0)
    assert.equal(session.tones, 0)
  }
})

test('live ignores sideways motion and quiet noise, and manual stop commits a pending tap', () => {
  const session = new LivePenSession()
  const levels = new Float32Array(500)
  levels[100] = .001
  const samples = { levels, stepMs: 1, origin: 0, minimumDb: -40 }
  session.read(tap(i => i * 10), [], 200, 0, samples)
  assert.equal(session.flashes, 0)
  assert.equal(session.tones, 0)
  levels[100] = .6
  session.read(tap(() => 20), [], 200, 0, samples)
  assert.equal(session.matches.length, 0)
  session.commit()
  assert.equal(session.matches[0].delay, 68)
})

test('a sideways slide or diagonal sweep cannot register as a vertical tap', () => {
  const sweep = tap(i => i * 10)
  assert.deepEqual(penContacts(sweep.map(f => ({ ...f, y: 100 }))), [])
  assert.deepEqual(penContacts(sweep), [])
  assert.deepEqual(penContacts(tap(i => i % 2 ? 10 : 0)), [])
})

test('a slip after impact neither shifts timing nor creates another tap', () => {
  const straight = penContacts(tap(() => 0))
  assert.deepEqual(straight, [{ timeMs: 32, frameMs: 8 }])
  assert.deepEqual(penContacts(tap(i => i < 4 ? i : 12 * i)), straight)
})

test('an incomplete approach or unstable hold does not establish contact', () => {
  const frames = tap(() => 0)
  assert.deepEqual(penContacts(frames.slice(1)), [])
  frames[6].y = 70
  assert.deepEqual(penContacts(frames), [])
})

test('audio onset includes the track offset and ringing counts once', () => {
  const samples = new Float32Array(1000)
  samples[100] = .03
  samples[102] = -.8
  samples[200] = .2
  samples[600] = .75
  assert.deepEqual(audioImpacts({ samples, start: 12, rate: 1000 }), [112, 612])
})

test('only unambiguous sound and contact pairs contribute to raw delay', () => {
  const contacts = [500, 1500, 2500, 2900].map(timeMs => ({ timeMs, frameMs: 8 }))
  assert.deepEqual(pairTaps(contacts, [495, 1400, 1600, 2700]), [
    { flash: 500, tone: 495, delay: -5, frameMs: 8 }
  ])
})

test('calibration requires six consistent taps and excludes a distant outlier', () => {
  const taps = [-7, -7, -6, -8, -7, -6, 42].map(delay => ({ delay, frameMs: 8 }))
  const summary = tapSummary(taps)
  assert.equal(summary.offset, -7)
  assert.equal(summary.included.length, 6)
  assert.equal(summary.ready, true)
  assert.equal(tapSummary(taps.slice(0, 5)).ready, false)
  assert.equal(tapSummary([]).ready, false)
})
