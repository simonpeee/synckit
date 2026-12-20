function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor((sorted.length - 1) * fraction)]
}

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return (sorted[middle] + sorted[sorted.length - 1 - middle]) / 2
}

// The midpoint preserves the original thresholds. Each 25 points halves the floor.
function thresholdScale(sensitivity) {
  return 2 ** ((50 - sensitivity) / 25)
}

// Use the presentation timestamp of the first bright frame, as shown in the recording.
export function detectFlashes(frames, sensitivity = 50, minimumMs = 65) {
  if (frames.length < 10) return []
  const light = frames.map(frame => frame.light)
  const dark = percentile(light, 0.25)
  const range = percentile(light, 0.96) - dark
  if (range < 12 * thresholdScale(sensitivity)) return []
  const rise = range * (.75 - sensitivity / 200)
  const flashes = []
  let start = null
  for (let i = 1; i < frames.length; i++) {
    const { timeMs, light } = frames[i]
    const prev = frames[i - 1]
    if (start === null && light >= dark + rise && prev.light < dark + rise) {
      if (timeMs - prev.timeMs < 95) start = timeMs
    }
    if (start !== null && light <= dark + rise * .64) {
      const width = timeMs - start
      if (width >= minimumMs && width <= 360) flashes.push(start)
      start = null
    }
  }
  return flashes
}

// The live and file paths share 5 ms windows. Goertzel measures the energy at
// a given pitch. In Any mode scan the audible spectrum at the window's bin spacing.
export function toneMeter(rate, frequency = 1000, sensitivity = 50, minimumDb = -Infinity) {
  const size = Math.round(rate * .005)
  const stepMs = size * 1000 / rate
  const bins = frequency === 'any'
    ? Array.from({ length: Math.floor(Math.min(20000, rate / 2 - 1) * size / rate) }, (_, i) => (i + 1) * rate / size)
    : [Number(frequency)]
  const coefficients = bins.map(hz => 2 * Math.cos(2 * Math.PI * hz / rate))
  const scale = thresholdScale(sensitivity)
  // Match the graph's 5 ms microphone RMS before evaluating pitch.
  const minEnergy = size * Math.max(1e-8 * scale ** 2, 10 ** (minimumDb / 10))
  const minFraction = (frequency === 'any' ? .18 : .08) * Math.sqrt(scale)
  function level(samples, start) {
    const end = start + size
    let energy = 0
    for (let i = start; i < end; i++) energy += samples[i] ** 2
    if (energy < minEnergy) return 0
    let peak = 0
    for (const coefficient of coefficients) {
      let prev = 0, prev2 = 0
      for (let i = start; i < end; i++) {
        const value = samples[i] + coefficient * prev - prev2
        prev2 = prev
        prev = value
      }
      const power = 2 * (prev ** 2 + prev2 ** 2 - coefficient * prev * prev2) / size
      peak = Math.max(peak, power)
      if (peak > energy * .75) break
    }
    if (peak <= energy * minFraction) return 0
    // A longer verification window distinguishes nearby pitches such as
    // 440 Hz and 500 Hz. The short window still locates the leading edge.
    if (frequency !== 'any' && start >= 3 * size) {
      const c = coefficients[0]
      let a = 0, b = 0, total = 0
      for (let i = start - 3 * size; i < end; i++) {
        const x = samples[i]
        total += x * x
        const next = x + c * a - b
        b = a
        a = next
      }
      if (2 * (a * a + b * b - c * a * b) / (4 * size) < minFraction * total) return 0
    }
    return Math.sqrt(peak / size)
  }
  return { size, stepMs, level }
}

export function toneOnsets(levels, stepMs, sensitivity = 50) {
  const scale = thresholdScale(sensitivity)
  const floor = .0001 * scale
  const contrast = 4 * Math.sqrt(scale)
  const tones = []
  let peak = 0, quiet = 0, release = floor
  // A tone already present at the buffer boundary has no observed onset.
  for (let i = 1; i < levels.length; i++) {
    if (peak) {
      // Stay latched through momentary gaps and the decay of a ringing tone.
      peak = Math.max(peak, levels[i])
      quiet = levels[i] <= Math.max(release, peak * .1) ? quiet + 1 : 0
      if (quiet * stepMs >= 40) peak = 0
      continue
    }
    if (levels[i] <= floor || i + 3 >= levels.length) continue

    // Compare with the preceding 100 ms, so a loud beep elsewhere in the
    // recording cannot mask this one. Levels have already passed pitch checks.
    const background = median(levels.slice(Math.max(0, i - 20), i))
    const gate = Math.max(floor, background * contrast)
    if (levels[i] <= gate) continue

    // Confirm four of five 5 ms windows, retaining the first window's time.
    // A click alone cannot confirm a tone. No trailing edge is required.
    const attack = levels.slice(i, i + 5)
    const threshold = Math.max(gate, Math.max(...attack) * .12 * Math.sqrt(scale))
    if (levels[i] <= threshold || attack.filter(value => value > threshold).length < 4) continue
    tones.push(i * stepMs)
    release = Math.max(floor, background * 1.5)
    peak = levels[i]
    quiet = 0
  }
  return tones
}

export function detectTones(samples, rate, frequency = 1000, sensitivity = 50, minimumDb) {
  const meter = toneMeter(rate, frequency, sensitivity, minimumDb)
  const levels = []
  for (let start = 0; start + meter.size <= samples.length; start += meter.size) {
    levels.push(meter.level(samples, start))
  }
  return toneOnsets(levels, meter.stepMs, sensitivity)
}

// Match each pulse at most once. Clustering by offset accommodates other
// test clips and longer intervals when a video loops.
export function matchPulses(flashes, tones) {
  const pairs = []
  for (const flash of flashes) {
    for (const tone of tones) {
      const delay = tone - flash
      if (Math.abs(delay) <= 650) pairs.push({ flash, tone, delay })
    }
  }
  let best = []
  for (const anchor of pairs) {
    const sequence = []
    let prevFlash = -Infinity, prevTone = -Infinity
    for (const pair of pairs) {
      if (Math.abs(pair.delay - anchor.delay) > 55 || pair.flash <= prevFlash || pair.tone <= prevTone) continue
      sequence.push(pair)
      prevFlash = pair.flash
      prevTone = pair.tone
    }
    if (sequence.length > best.length ||
        (sequence.length === best.length && Math.abs(anchor.delay) < Math.abs(best[0].delay))) best = sequence
  }
  if (!best.length) return null
  const center = median(best.map(pair => pair.delay))
  const stable = best.filter(pair => Math.abs(pair.delay - center) <= 40)
  if (!stable.length) return null
  return {
    delayMs: Math.round(median(stable.map(pair => pair.delay)) / 5) * 5 || 0,
    count: stable.length,
    pairs: stable,
    lastMs: Math.max(stable.at(-1).flash, stable.at(-1).tone)
  }
}

// Keep a short strip of brightness and RMS samples, never the camera or audio data.
export function updateSnapshot(pair, frames, { levels, origin, stepMs }) {
  const start = Math.min(pair.flash, pair.tone) - 750
  const end = Math.max(pair.flash, pair.tone) + 750
  const first = Math.max(0, Math.floor((start - origin) / stepMs))
  const last = Math.ceil((end - origin) / stepMs) + 1
  pair.frames = frames.filter(frame => frame.timeMs >= start && frame.timeMs <= end)
  pair.levels = levels.slice(first, last)
  pair.origin = origin + first * stepMs
  pair.stepMs = stepMs
}

export function measure(frames, tones, flashSensitivity, minimumFlashMs, samples) {
  const flashes = detectFlashes(frames, flashSensitivity, minimumFlashMs)
  if (flashes.length < 3) throw Error('Too few flashes. Center the TV, move closer and record at least three flashes.')
  if (tones.length < 3) throw Error('Too few tones. Check the selected frequency and volume, then record at least three tones.')
  const match = matchPulses(flashes, tones)
  if (!match || match.count < 3 || match.count < Math.min(flashes.length, tones.length) * .6) {
    throw Error('Timing was inconsistent. Use a video with repeating flashes and tones and hold the camera steady.')
  }
  const result = { delayMs: match.delayMs, count: match.count }
  if (samples) {
    result.matches = match.pairs.map(pair => {
      const plot = { ...pair, frequency: samples.frequency, minimumDb: samples.minimumDb }
      updateSnapshot(plot, frames, samples)
      return plot
    })
  }
  return result
}
