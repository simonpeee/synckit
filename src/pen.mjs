import { median } from './detector.mjs?v=0.59'
import { decodeFrames, videoTrack } from './video-track.mjs?v=0.85'
import { decodeAudio } from './analyze.mjs?v=0.85'

// Track the lowest wide, light, neutral-coloured edge in the upright picture.
// Use the middle of the picture unless the user drew a tighter box.
export function penSampler(region) {
  const c = document.createElement('canvas')
  c.width = 160
  c.height = 240
  const ctx = c.getContext('2d', { willReadFrequently: true })
  const fixedBox = region.width === 1 && region.height === 1
    ? { x: .3, y: .35, width: .4, height: .45 } : region
  return (frame, turns = 0) => {
    const w = frame.videoWidth ?? frame.displayWidth
    const h = frame.videoHeight ?? frame.displayHeight
    if (!w || !h) return null
    const width = turns % 2 ? h : w
    const height = turns % 2 ? w : h
    const box = typeof region === 'function' ? region(width, height) : fixedBox
    ctx.setTransform(c.width / box.width, 0, 0, c.height / box.height, -box.x * c.width / box.width, -box.y * c.height / box.height)
    ctx.translate(.5, .5)
    ctx.rotate(turns * Math.PI / 2)
    ctx.drawImage(frame, -.5, -.5, 1, 1)
    const pixels = ctx.getImageData(0, 0, c.width, c.height).data
    // Express both axes in the same units even when the crop is non-square.
    const xScale = width * box.width * c.height / (height * box.height * c.width)
    for (let y = c.height - 1; y >= 0; y--) {
      let run = 0
      for (let x = 0; x <= c.width; x++) {
        const i = (y * c.width + x) * 4
        const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2]
        const min = Math.min(r, g, b)
        if (x < c.width && min > 100 && Math.max(r, g, b) - min < 50) run++
        else {
          if (run >= 8) return { x: (x - (run + 1) / 2) * xScale, y }
          run = 0
        }
      }
    }
    return null
  }
}

// Find a descent ending in a stable hold. Fit the last moving samples to the
// local resting height. The audio signal never participates in this estimate.
export function penContacts(frames, live = false) {
  const contacts = []
  const holdCount = live ? 3 : 6
  for (let i = live ? 2 : 4; i + holdCount <= frames.length; i++) {
    const end = frames[i].timeMs
    const frameMs = end - frames[i - 1].timeMs
    if (frameMs <= 0 || frameMs > (live ? 48 : 20)) continue
    const count = live && frameMs >= 12 ? 2 : 4
    if (i < count) continue
    const hold = frames.slice(i, i + holdCount).map(f => f.y)
    if (hold.some(y => !Number.isFinite(y))) continue
    const floor = median(hold)
    if (floor < 32 || floor > 234 || Math.abs(hold[0] - floor) > 4 ||
        hold.some(y => Math.abs(y - floor) > 7)) continue
    const approach = frames.slice(i - count, i)
    const last = approach.at(-1)
    if (approach.some(f => !Number.isFinite(f.x) || !Number.isFinite(f.y)) ||
        approach[0].y <= 0 || floor - last.y < 4 ||
        approach.some((f, j) => j && f.y - approach[j - 1].y < 3)) continue
    // Sideways travel can veto a descent, never create one. Do not count
    // motion along the table during the hold as part of the approach.
    let lateral = 0
    for (let j = 1; j < approach.length; j++) lateral += Math.abs(approach[j].x - approach[j - 1].x)
    const descent = last.y - approach[0].y
    if (lateral > descent / 3 || end - approach[0].timeMs > 80) continue
    if (live && (floor - approach[0].y < 18 || !Number.isFinite(frames[i].x) ||
        Math.abs(frames[i].x - last.x) > 6 + (floor - last.y) / 3)) continue
    const mean = key => approach.reduce((sum, f) => sum + f[key], 0) / approach.length
    const t = mean('timeMs'), y = mean('y')
    let covariance = 0, variance = 0
    for (const f of approach) {
      covariance += (f.timeMs - t) * (f.y - y)
      variance += (f.timeMs - t) ** 2
    }
    const speed = covariance / variance
    const contact = t + (floor - y) / speed
    if (!Number.isFinite(contact) || contact < end - frameMs || contact > end + frameMs / 2 ||
        approach.some(f => Math.abs(f.y - y - speed * (f.timeMs - t)) > 6)) continue
    if (contacts.length && contact - contacts.at(-1).timeMs < 250) continue
    contacts.push({ timeMs: contact, frameMs })
  }
  return contacts
}

// Find sharp attacks far above the preceding room noise. Ignore ringing.
export function audioImpacts({ samples, rate, start }, minimum = .005, peakFraction = .12) {
  const times = []
  let peak = 0
  for (const s of samples) peak = Math.max(peak, Math.abs(s))
  const block = Math.round(rate / 1000)
  const gate = Math.max(minimum, peak * peakFraction)
  for (let i = 30 * block; i < samples.length; i++) {
    if (Math.abs(samples[i]) < gate) continue
    let noise = 0
    for (let j = i - 30 * block; j < i - 5 * block; j++) noise = Math.max(noise, Math.abs(samples[j]))
    if (noise < gate / 2) {
      let j = i - 4 * block
      while (j < i && Math.abs(samples[j]) < Math.max(noise * 2, gate / 6)) j++
      times.push(start + j * 1000 / rate)
      i += 250 * block
    } else i += block
  }
  return times
}

export function pairTaps(contacts, sounds) {
  const matches = []
  for (const { timeMs, frameMs } of contacts) {
    const nearby = sounds.filter(ms => Math.abs(ms - timeMs) <= 300)
    if (nearby.length !== 1 || contacts.filter(c => Math.abs(c.timeMs - nearby[0]) <= 300).length !== 1) continue
    const tone = nearby[0]
    matches.push({ flash: timeMs, tone, delay: tone - timeMs, frameMs })
  }
  return matches
}

export function tapSummary(matches) {
  if (!matches.length) return { included: [], ready: false }
  const frameMs = median(matches.map(m => m.frameMs))
  const centre = median(matches.map(m => m.delay))
  const included = matches.filter(m => Math.abs(m.delay - centre) <= frameMs)
  const offset = Math.round(median(included.map(m => m.delay)))
  return { frameMs, offset, included, ready: included.length >= 6 && included.length >= .75 * matches.length }
}

// The monitor supplies the same timestamps and microphone RMS as normal Live.
// Keep recent candidates separate from confirmed pairs across overlapping reads.
export class LivePenSession {
  constructor(target = 0) {
    this.target = target
    this.pen = true
    this.reset()
  }

  reset() {
    this.matches = []
    this.flashes = this.tones = 0
    this.clearWindow()
  }

  clearWindow() {
    this.contacts = []
    this.sounds = []
    this.contactUntil = this.soundUntil = -Infinity
    this.processed = -Infinity
  }

  read(frames, _, nowMs, sensitivity, samples) {
    const recent = frames.filter(f => f.timeMs >= nowMs - 1400)
    for (const contact of penContacts(recent, true)) {
      if (contact.timeMs - (this.contacts.at(-1)?.timeMs ?? -Infinity) < 250) continue
      this.contacts.push(contact)
      this.flashes++
      this.contactUntil = nowMs + 500
    }
    if (samples) {
      const { levels, origin, stepMs, minimumDb } = samples
      const first = Math.max(0, levels.length - Math.ceil(1400 / stepMs))
      const attacks = audioImpacts({
        samples: levels.slice(first), rate: 1000 / stepMs, start: origin + first * stepMs
      }, 10 ** (minimumDb / 20), .2)
      for (const ms of attacks) {
        if (ms - (this.sounds.at(-1) ?? -Infinity) < 250) continue
        this.sounds.push(ms)
        this.tones++
        this.soundUntil = nowMs + 500
      }
    }
    this.contacts = this.contacts.filter(c => c.timeMs > nowMs - 4000)
    this.sounds = this.sounds.filter(ms => ms > nowMs - 4000)
    this.commit(nowMs - 450)
    return {
      flashes: this.flashes, tones: this.tones, matched: this.matches.length,
      flashTimes: this.contacts.map(c => c.timeMs), toneTimes: this.sounds,
      flashActive: nowMs < this.contactUntil, toneActive: nowMs < this.soundUntil
    }
  }

  // Wait for both sides of the pairing window before committing a tap.
  commit(until = Infinity) {
    for (const pair of pairTaps(this.contacts, this.sounds)) {
      if (pair.flash <= this.processed || Math.max(pair.flash, pair.tone) > until) continue
      if (this.target && this.matches.length >= this.target) break
      this.matches.push(pair)
      this.processed = pair.flash
    }
  }
}

export async function calibratePen(file, region, signal, progress) {
  const bytes = await file.arrayBuffer()
  signal.throwIfAborted()
  const track = videoTrack(bytes)
  const frames = track && await decodeFrames(bytes, track, signal, penSampler(region), progress)
  signal.throwIfAborted()
  if (!frames?.length) throw Error('Pen calibration needs frame decoding. Try a short original MOV or MP4 in a browser with WebCodecs.')
  const contacts = penContacts(frames.map(({ timeMs, light }) => ({ timeMs, ...light })))
  const sounds = audioImpacts(await decodeAudio(file, signal, bytes))
  return { matches: pairTaps(contacts, sounds), contacts: contacts.length, sounds: sounds.length }
}
