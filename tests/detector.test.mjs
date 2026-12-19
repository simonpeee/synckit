import test from 'node:test'
import assert from 'node:assert/strict'
import { detectTones, measure } from '../src/detector.mjs'
import { audioStart } from '../src/timing.mjs'
import { liveReading, toneDb } from '../src/live.mjs'

const pulses = [1000, 2500, 4000, 5500, 7000, 8500]
function video(onsets = pulses) {
  return Array.from({ length: 300 }, (_, i) => {
    const timeMs = i * 1000 / 30
    const lit = onsets.some(start => timeMs >= start && timeMs < start + 150)
    return { timeMs, light: 30 + Math.sin(i) * 5 + (lit ? 80 : 0) }
  })
}

function audio(delay, rate, frequency = 1000, selection = 1000) {
  const samples = new Float32Array(rate * 10)
  let seed = 7
  for (let i = 0; i < samples.length; i++) {
    seed = Math.imul(seed, 16807) >>> 0
    samples[i] = (seed / 2 ** 32 - .5) * .02
  }
  for (const pulse of pulses) {
    const start = Math.round((pulse + delay) * rate / 1000)
    for (let i = 0; i < .15 * rate; i++) {
      samples[start + i] += .09 * Math.sin(2 * Math.PI * frequency * i / rate)
    }
  }
  return detectTones(samples, rate, selection)
}

for (const pitch of [500, 1000, 2000]) {
  test('selects ' + pitch + ' Hz and rejects a different tone', () => {
    assert.deepEqual(measure(video(), audio(120, 48000, pitch, String(pitch))), { delayMs: 120, count: 6 })
    assert.deepEqual(audio(0, 48000, pitch === 500 ? 440 : 500, pitch), [])
  })
}

test('Any accepts pitches outside the preset list and rejects broadband noise', () => {
  for (const pitch of [440, 735, 1650, 5000]) {
    const result = measure(video(), audio(-95, 44100, pitch, 'any'))
    assert.ok(Math.abs(result.delayMs + 95) <= 5)
  }
  assert.deepEqual(audio(0, 48000, 0, 'any'), [])
})

test('live readings start with one pair, update, and expire after signal loss', () => {
  const tones = pulses.map(t => t + 120)
  const first = liveReading(video().slice(0, 60), tones.slice(0, 1), 2000)
  assert.equal(first.estimate.count, 1)
  assert.equal(first.estimate.delayMs, 120)
  const full = liveReading(video(), tones, 9500)
  assert.equal(full.estimate.count, 5)
  assert.equal(full.estimate.delayMs, 120)
  assert.equal(liveReading(video(), tones, 12000).estimate, null)
  assert.equal(liveReading(video(), [], 9500).estimate, null)
})

test('live markers use the actual audio and video onset timestamps', () => {
  const early = pulses.map(t => t - 85)
  const reading = liveReading(video(), early, 9000)
  assert.deepEqual(reading.flashTimes, pulses)
  assert.deepEqual(reading.toneTimes, early)
  const cleared = liveReading([], [], 0)
  assert.deepEqual(cleared.flashTimes, [])
  assert.deepEqual(cleared.toneTimes, [])
})

test('the audio axis measures amplitude relative to full scale and floors silence', () => {
  assert.equal(toneDb(1), 0)
  assert.equal(toneDb(.1), -20)
  assert.equal(toneDb(.001), -60)
  assert.equal(toneDb(0), -80)
  assert.equal(toneDb(.000001), -80)
})

test('matches across the loop boundary and handles other flash intervals', () => {
  const starts = [500, 1500, 2500, 5000, 6000, 7000]
  assert.deepEqual(measure(video(starts), starts.map(t => t - 80)), { delayMs: -80, count: 6 })
})

for (const delay of [-85, 0, 120]) {
  test('measures ' + delay + ' ms with background noise', () => {
    assert.deepEqual(measure(video(), audio(delay, 48000)), { delayMs: delay, count: 6 })
  })
}

test('handles 44.1 kHz audio, missing flashes and a spurious tone', () => {
  const tones = audio(160, 44100)
  const result = measure(video(pulses.slice(1, 5)), [280, ...tones])
  assert.equal(result.count, 4)
  assert.ok(Math.abs(result.delayMs - 160) <= 5)
})

test('ignores a single mistimed pair', () => {
  assert.deepEqual(measure(video(), [900, 2400, 3900, 5700, 6900, 8400]), { delayMs: -100, count: 5 })
})

test('rejects an unrelated pitch, too few flashes and inconsistent delay', () => {
  assert.throws(() => measure(video(), audio(0, 48000, 440)), /tones/)
  assert.throws(() => measure(video(pulses.slice(0, 2)), pulses), /flashes/)
  assert.throws(() => measure(video(), pulses.map((t, i) => t + i * 100)), /inconsistent/)
})

test('reads the first WebM audio block after video has started', () => {
  const bytes = Uint8Array.from([
    0x1a,0x45,0xdf,0xa3,0x80, 0x18,0x53,0x80,0x67,0xff,
    0x16,0x54,0xae,0x6b,0x88, 0xae,0x86,0xd7,0x81,2,0x83,0x81,2,
    0x1f,0x43,0xb6,0x75,0xff, 0xe7,0x81,50,
    0xa3,0x84,0x81,0,0,0x80, 0xa3,0x84,0x82,0,70,0x80
  ])
  assert.equal(audioStart(bytes.buffer).offsetMs, 120)
})

test('preserves the leading empty edit in MP4 audio', () => {
  const uint = n => Buffer.from([n >>> 24, n >>> 16, n >>> 8, n])
  function box(type, ...children) {
    const data = Buffer.concat(children)
    return Buffer.concat([uint(data.length + 8), Buffer.from(type), data])
  }
  const head = Buffer.alloc(12)
  const bytes = box('moov', box('mvhd', head, uint(1000)),
    box('trak', box('tkhd', head, uint(2)),
      box('mdia', box('mdhd', head, uint(48000)), box('hdlr', Buffer.alloc(8), Buffer.from('soun'))),
      box('edts', box('elst', uint(0), uint(2), uint(120), uint(-1), uint(65536), uint(10000), uint(0), uint(65536)))))
  assert.deepEqual(audioStart(Uint8Array.from(bytes).buffer), { offsetMs: 120, trackMs: 10000 })
})
