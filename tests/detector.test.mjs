import test from 'node:test'
import assert from 'node:assert/strict'
import { detectFlashes, detectTones, measure, toneOnsets } from '../src/detector.mjs'
import { audioStart } from '../src/timing.mjs'
import { correctedDelay, LiveSession, matchSummary, toneDb } from '../src/live.mjs'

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

test('short beeps and tones with long tails register at the leading edge at both sensitivity limits', () => {
  for (const frequency of [500, 1000, 2000, 'any']) {
    const samples = new Float32Array(48000 * 2)
    const hz = frequency === 'any' ? 1350 : frequency
    for (const [start, duration, volume] of [[100, 30, .4], [600, 650, .3], [1600, 100, .006]]) {
      for (let i = 0; i < duration * 48; i++) {
        samples[start * 48 + i] = volume * Math.sin(2 * Math.PI * hz * i / 48000)
      }
    }
    for (const sensitivity of [0, 50, 100]) {
      assert.deepEqual(detectTones(samples, 48000, frequency, sensitivity), [100, 600, 1600])
    }
  }
})

test('a live tone is confirmed before it ends and does not retrigger during brief dropouts', () => {
  const levels = new Array(100).fill(0)
  levels.fill(.2, 20, 90)
  levels[22] = 0
  levels.fill(0, 40, 46)
  assert.deepEqual(toneOnsets(levels.slice(0, 26), 5), [100])
  assert.deepEqual(toneOnsets(levels, 5), [100])
})

test('isolated clicks and very brief spikes are not tones even at maximum sensitivity', () => {
  const levels = new Array(200).fill(0)
  levels[20] = 1
  levels.fill(.7, 100, 102)
  assert.deepEqual(toneOnsets(levels, 5, 100), [])
})

test('repeated rises above a steady pitched background do not require silence', () => {
  const levels = new Array(500).fill(.01)
  levels.fill(.07, 100, 130)
  levels.fill(.07, 300, 330)
  assert.deepEqual(toneOnsets(levels, 5), [500, 1500])
})

test('live readings start with one pair, update, and expire after signal loss', () => {
  const tones = pulses.map(t => t + 120)
  const session = new LiveSession()
  const first = session.read(video().slice(0, 60), tones.slice(0, 1), 2000)
  assert.equal(first.estimate.count, 1)
  assert.equal(first.estimate.delayMs, 120)
  const full = session.read(video(), tones, 9500)
  assert.equal(full.matched, 6)
  assert.equal(full.estimate.count, 5)
  assert.equal(full.estimate.delayMs, 120)
  assert.equal(session.read(video(), tones, 12000).estimate, null)
  assert.equal(new LiveSession().read(video(), [], 9500).estimate, null)
})

test('calibration subtracts the signed reference delay and preserves tenths of a millisecond', () => {
  assert.equal(correctedDelay(30, 30), 0)
  assert.equal(correctedDelay(20, 30), -10)
  assert.equal(correctedDelay(-20, -45.5), 25.5)
  assert.equal(correctedDelay(-15, 0), -15)
})

test('the average excludes early and late outliers but keeps the full range and original order', () => {
  const delays = [-310, -18, -22, -19, -21, -20, 180, -17, -23, -20]
  assert.deepEqual(matchSummary(delays.map(delay => ({ delay }))), {
    average: -20, min: -310, max: 180,
    outliers: [true, false, false, false, false, false, true, false, false, false]
  })
})

test('repeated delays retain ordinary jitter up to 20 ms and flag larger deviations', () => {
  const result = matchSummary([50, 50, 50, 50, 70, 71].map(delay => ({ delay })))
  assert.equal(result.average, 54)
  assert.deepEqual(result.outliers, [false, false, false, false, false, true])
})

test('manual and automatic stops retain matches and graph data across buffer changes', () => {
  for (const target of [0, 6, 10]) {
    const session = new LiveSession(target)
    const limit = target || 12
    const samples = { levels: new Array(400).fill(.2), origin: 0, stepMs: 5, minimumDb: -40, frequency: '500' }
    const frames = video().slice(0, 60)
    for (let i = 0; i < limit + (target ? 1 : 0); i++) {
      session.clearWindow()
      const tones = [1000 + (i % 2 ? 100 : -50)]
      session.read(frames, tones, 2000, 50, samples)
      session.read(frames, tones, 2050, 50, samples)
    }
    frames.length = samples.levels.length = 0
    assert.equal(session.totals.matched, limit)
    assert.equal(session.matches.length, limit)
    assert.deepEqual(matchSummary(session.matches), {
      average: 25, min: -50, max: 100, outliers: new Array(limit).fill(false)
    })
    for (const match of session.matches) {
      assert.ok(match.frames.some(frame => frame.timeMs === match.flash))
      assert.equal(match.levels[(match.tone - match.origin) / match.stepMs], .2)
      assert.equal(match.minimumDb, -40)
    }
    session.reset()
    assert.equal(session.matches.length, 0)
    assert.equal(session.target, target)
  }
})

test('preview badges light independently for new confirmations and clear on reset', () => {
  const session = new LiveSession()
  const frames = video().slice(0, 40)
  const flash = session.read(frames, [], 1350)
  assert.equal(flash.flashActive, true)
  assert.equal(flash.toneActive, false)
  const both = session.read(frames, [1250], 1550)
  assert.equal(both.flashActive, true)
  assert.equal(both.toneActive, true)
  const tone = session.read(frames, [1250], 1900)
  assert.equal(tone.flashActive, false)
  assert.equal(tone.toneActive, true)
  assert.equal(session.read(frames, [1250], 2100).toneActive, false)
  assert.equal(session.read([], [2200], 2450).toneActive, true)
  session.reset()
  assert.equal(session.read([], [], 0).toneActive, false)
})

test('live markers use the actual audio and video onset timestamps', () => {
  const early = pulses.map(t => t - 85)
  const session = new LiveSession()
  const reading = session.read(video(), early, 9000)
  assert.deepEqual(reading.flashTimes, pulses)
  assert.deepEqual(reading.toneTimes, early)
  session.reset()
  const cleared = session.read([], [], 0)
  assert.deepEqual(cleared.flashTimes, [])
  assert.deepEqual(cleared.toneTimes, [])
})

test('live totals survive rolling windows, repeated scans and silence until reset', () => {
  const session = new LiveSession()
  session.read(video().slice(0, 60), pulses.slice(0, 1), 2000)
  const first = session.read(video(), pulses, 9500)
  const later = session.read(video().slice(60), pulses.slice(1), 11500)
  assert.equal(later.tones, first.tones)
  assert.equal(later.flashes, first.flashes)
  assert.equal(later.matched, 6)
  const next = session.read([], [8501, 12100], 12400)
  assert.equal(next.tones, 7)
  const silent = session.read([], [], 23000)
  assert.equal(silent.tones, 7)
  assert.equal(silent.flashes, 6)
  assert.deepEqual(silent.toneTimes, [])
  assert.equal(silent.estimate, null)
  session.clearWindow()
  assert.equal(session.read([], [100], 500).tones, 8)
  session.reset()
  assert.deepEqual(session.totals, { flashes: 0, tones: 0, matched: 0 })
})

test('a minute of live pulses counts each pair once even as the audio buffer cuts into tones', () => {
  const session = new LiveSession()
  const starts = Array.from({ length: 40 }, (_, i) => 1000 + i * 1500)
  const frames = Array.from({ length: 6 }, (_, i) =>
    video().map(({ timeMs }) => {
      const ms = timeMs + i * 10000
      return { timeMs: ms, light: ms >= 1000 && (ms - 1000) % 1500 < 150 ? 200 : 30 }
    })).flat()
  for (let now = 150; now <= 60000; now += 150) {
    const first = now - 9500
    const window = frames.filter(frame => frame.timeMs >= first && frame.timeMs <= now)
    const confirmed = starts.filter(ms => ms + 120 + 175 <= now)
    const tones = confirmed.map(ms => ms + 120).filter(ms => ms + 100 >= first)
      .map(ms => Math.max(ms, first))
    const reading = session.read(window, tones, now)
    assert.equal(reading.tones, confirmed.length)
  }
  assert.deepEqual(session.totals, { flashes: 40, tones: 40, matched: 40 })
})

test('flash sensitivity changes the minimum contrast for video and live readings', () => {
  const dim = video().map(({ timeMs, light }) => ({ timeMs, light: light / 10 }))
  assert.deepEqual(detectFlashes(dim), [])
  assert.deepEqual(measure(dim, pulses, 75), { delayMs: 0, count: 6 })
  const session = new LiveSession()
  assert.equal(session.read(dim, [], 9500, 75).flashes, 6)
  assert.equal(session.read(dim, [], 9700, 25).flashes, 6)
  assert.deepEqual(detectFlashes(dim, 25), [])
})

test('tone sensitivity sets the quietest detectable pulse for selected and Any tones', () => {
  for (const frequency of [1000, 'any']) {
    const samples = new Float32Array(48000)
    for (let i = 4800; i < 12000; i++) samples[i] = .0001 * Math.sin(i * Math.PI / 24)
    assert.deepEqual(detectTones(samples, 48000, frequency), [])
    assert.deepEqual(detectTones(samples, 48000, frequency, 75), [100])
    const louder = samples.map(value => value * 2)
    assert.deepEqual(detectTones(louder, 48000, frequency), [100])
    assert.deepEqual(detectTones(louder, 48000, frequency, 25), [])
  }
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
