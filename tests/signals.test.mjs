import test from 'node:test'
import assert from 'node:assert/strict'
import { detectTones, toneMeter } from '../src/detector.mjs'
import { configureCapture, FrameTiming, LiveSession, micLevel, monitor, openCapture, playbackCounts, previewCrop, previewLayout, signalGraph, toneDb, trackSettings } from '../src/live.mjs'
import { fitRegion, defaultRegion, lightSampler } from '../src/analyze.mjs'

test('Live and summary plots shift the mic trace and marker together while keeping the flash fixed', t => {
  globalThis.window = { devicePixelRatio: 1 }
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '#000000' })
  t.after(() => {
    delete globalThis.window
    delete globalThis.getComputedStyle
  })
  for (const span of [0, 250]) {
    for (const offset of [-50, 0, 100]) {
      const dots = [], lines = []
      const context = new Proxy({
        arc(x, y) { dots.push([x, y]) },
        lineTo(x, y) { lines.push([x, y]) }
      }, { get: (target, key) => target[key] ?? (() => {}) })
      const canvas = { clientWidth: 460, clientHeight: 135, getContext: () => context }
      const draw = signalGraph(canvas, { minimumDb: -50 }, offset, span)
      draw([{ timeMs: 2000, light: 255 }], [.001, .1, 0], 2095, 5, span ? 2250 : 4000,
        { flashTimes: [2000], toneTimes: [2100] })
      assert.deepEqual(dots[0], [230, 10])
      assert.equal(dots[1][1], 35)
      assert.ok(Math.abs(dots[1][0] - 230 - (100 - offset) * 400 / (span * 2 || 4000)) < 1e-6)
      assert.ok(lines.some(([x, y]) => x === dots[1][0] && y === dots[1][1]))
    }
  }
})

test('unavailable track and playback metadata do not interrupt Live diagnostics', () => {
  for (const read of [undefined, () => null, () => { throw new DOMException('Unsupported', 'NotSupportedError') }]) {
    assert.deepEqual(trackSettings({ getSettings: read }), {})
    assert.equal(playbackCounts({ getVideoPlaybackQuality: read }), null)
  }
  assert.equal(playbackCounts({ getVideoPlaybackQuality: () => ({ totalVideoFrames: 5 }) }), null)
  assert.equal(trackSettings({ getSettings: () => ({ latency: 0 }) }).latency, 0)
  assert.deepEqual(playbackCounts({
    getVideoPlaybackQuality: () => ({ totalVideoFrames: 5, droppedVideoFrames: 0 })
  }), { total: 5, dropped: 0 })
})

test('Live diagnostics use capture timestamps for cadence and measure preview delay separately', () => {
  const timing = new FrameTiming()
  for (const [captureTime, presentedFrames] of [[0, 10], [15, 11], [40, 14]]) {
    assert.equal(timing.record(captureTime + 45, {
      captureTime, presentationTime: captureTime + 30, presentedFrames
    }), captureTime)
  }
  assert.deepEqual(timing.read(100), {
    source: 'captureTime', fps: 50, jitterMs: 5, previewMs: 30, missed: 2
  })
  const stale = timing.read(2100)
  assert.equal(stale.fps, undefined)
  assert.equal(stale.previewMs, undefined)
  assert.equal(stale.missed, 2)
})

test('missing camera metadata uses the active fallback without inventing latency or losses', () => {
  const timing = new FrameTiming()
  assert.equal(timing.record(25, { captureTime: null, presentationTime: 20 }), 20)
  assert.deepEqual(timing.read(26), { source: 'presentationTime', missed: null })
  assert.equal(timing.record(50, {}), 50)
  assert.deepEqual(timing.read(51), { source: 'callback', missed: null })
  timing.record(70, { captureTime: 60, presentationTime: 60 })
  assert.equal(timing.read(71).previewMs, 0)
})

test('capture requests the advertised maximum and retains camera framing preferences', async () => {
  const capabilities = { frameRate: { min: 1, max: 239.76 }, width: { min: 320, max: 1920 }, height: { min: 240, max: 1080 } }
  const constraints = { width: { ideal: 1280 }, aspectRatio: { ideal: 16 / 9 }, frameRate: { ideal: 60 } }
  const requests = []
  const result = await configureCapture({
    getCapabilities: () => capabilities, getConstraints: () => constraints,
    applyConstraints: request => requests.push(request)
  })
  assert.deepEqual(requests, [{ ...constraints, frameRate: { exact: 239.76 } }])
  assert.deepEqual(result, { capabilities, requestedFps: 239.76 })
})

test('a camera already at its maximum keeps the initial request and avoids restarting', async () => {
  let calls = 0
  const result = await configureCapture({
    getConstraints: () => ({ frameRate: 30 }),
    getCapabilities: () => ({ frameRate: { max: 20 } }),
    getSettings: () => ({ frameRate: 20 }),
    applyConstraints() { calls++ }
  })
  assert.equal(calls, 0)
  assert.equal(result.requestedFps, 30)
})

test('capture falls back to an ideal rate on rejection unless cancelled', async () => {
  for (const abort of [true, false]) {
    const controller = new AbortController()
    const requests = []
    const capture = await configureCapture({
      getCapabilities: () => ({ frameRate: { max: 120 } }),
      applyConstraints({ frameRate }) {
        requests.push(frameRate)
        if (abort) controller.abort()
        if (frameRate.exact) throw new DOMException('Unsupported', 'OverconstrainedError')
      }
    }, controller.signal)
    assert.deepEqual(requests, abort ? [{ exact: 120 }] : [{ exact: 120 }, { ideal: 120 }])
    assert.equal(Boolean(capture.rejected), abort)
  }
})

test('unavailable capabilities and rejected requests leave the initial stream usable', async () => {
  const capture = await configureCapture({
    getCapabilities() { throw Error('Unavailable') },
    getConstraints: () => ({ frameRate: { ideal: 30 } })
  })
  assert.deepEqual(capture, { capabilities: {}, requestedFps: 30 })
  const rejected = await configureCapture({
    getCapabilities: () => ({ frameRate: { max: 120 } }),
    applyConstraints() { throw Error('Unavailable') }
  })
  assert.equal(rejected.rejected, true)
})

test('reopening Live prefers the previous camera and sensor format even for a portrait preview', async () => {
  const requests = []
  const devices = {
    async getUserMedia({ video }) {
      requests.push(video)
      return video.deviceId?.exact ?? (requests.length === 1 ? 'main' : 'wide')
    }
  }
  const first = await openCapture(devices, { live: true })
  const camera = { deviceId: first, width: 720, height: 960, frameRate: 30 }
  assert.equal(await openCapture(devices, { live: true, camera }), first)
  assert.deepEqual(requests[1].width, { ideal: 960 })
  assert.deepEqual(requests[1].height, { ideal: 720 })
  assert.deepEqual(requests[1].aspectRatio, { ideal: 4 / 3 })
  assert.deepEqual(requests[1].frameRate, { ideal: 30 })
  await openCapture(devices, { live: false, camera })
  assert.equal(requests[2].deviceId, undefined)
  assert.equal(requests[2].aspectRatio, undefined)
})

test('an unavailable Live camera falls back to rear capture with the requested audio settings', async () => {
  const requests = []
  const devices = {
    async getUserMedia(request) {
      requests.push(request)
      if (request.video.deviceId) throw new DOMException('Camera gone', 'OverconstrainedError')
      return 'replacement'
    }
  }
  const camera = { deviceId: 'missing', width: 640, height: 480 }
  assert.equal(await openCapture(devices, { live: true, camera, audio: true }), 'replacement')
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[1].video.facingMode, { ideal: 'environment' })
  assert.deepEqual(requests[1].video.aspectRatio, { ideal: 16 / 9 })
  assert.equal(requests[1].audio, true)
})

test('Live never retries camera access after cancellation or a permission denial', async () => {
  for (const name of ['NotAllowedError', 'NotFoundError']) {
    const controller = new AbortController()
    let attempts = 0
    const devices = {
      async getUserMedia() {
        attempts++
        if (name === 'NotFoundError') controller.abort()
        throw new DOMException('Camera unavailable', name)
      }
    }
    await assert.rejects(openCapture(devices, {
      live: true, camera: { deviceId: 'rear' }, signal: controller.signal
    }), { name })
    assert.equal(attempts, 1)
  }
})

test('the 16:9 editor overlay maps to the filled viewer across orientations and zoom levels', () => {
  for (const [width, height] of [[720, 1280], [1920, 1080], [2560, 1080], [640, 480]]) {
    for (const focus of [null, { x: 1, y: 0, zoom: 1 }, { x: .2, y: .9, zoom: 3 }]) {
      const crop = previewCrop(width, height, defaultRegion, focus)
      const view = previewLayout(width, height, 320, 180, defaultRegion, true, focus)
      assert.ok(Math.abs(crop.width * width / (crop.height * height) - 16 / 9) < 1e-8)
      assert.ok(crop.x >= 0 && crop.y >= 0 && crop.x + crop.width <= 1 && crop.y + crop.height <= 1)
      assert.ok(Math.abs(view.left + crop.x * view.width) < 1e-8)
      assert.ok(Math.abs(view.top + crop.y * view.height) < 1e-8)
      assert.ok(Math.abs(view.width * crop.width - 320) < 1e-8)
      assert.ok(Math.abs(view.height * crop.height - 180) < 1e-8)
    }
  }
})

test('manual preview framing is independent of detection and ignored in Fit mode', () => {
  const focus = { x: .75, y: .25, zoom: 2 }
  const other = { ...defaultRegion, x: 0, y: .7 }
  assert.deepEqual(previewCrop(1920, 1080, other, focus), previewCrop(1920, 1080, defaultRegion, focus))
  assert.deepEqual(previewLayout(720, 1280, 320, 180, other, false, focus),
    previewLayout(720, 1280, 320, 180, defaultRegion, false))
})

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

test('the minimum dBFS threshold rejects quiet tones even at maximum pitch sensitivity', () => {
  const samples = new Float32Array(48000)
  for (const [start, db] of [[4800, -56], [24000, -38]]) {
    const amplitude = Math.SQRT2 * 10 ** (db / 20)
    for (let i = start; i < start + 4800; i++) samples[i] = amplitude * Math.sin(i * Math.PI / 24)
  }
  for (const selection of [1000, 'any']) {
    assert.deepEqual(detectTones(samples, 48000, selection, 100, -50), [500])
    assert.deepEqual(detectTones(samples, 48000, selection, 100, -60), [100, 500])
    assert.deepEqual(detectTones(samples, 48000, selection, 100, -30), [])
  }
})

test('changing Live frequency clears prior matches from the estimate and preserves the totals', t => {
  globalThis.document = { createElement: () => ({ getContext: () => ({}) }) }
  globalThis.MediaStream = class {}
  t.after(() => {
    delete globalThis.document
    delete globalThis.MediaStream
  })
  const node = () => ({ connect: target => target, disconnect() {}, gain: {} })
  const audio = {
    currentTime: 0, sampleRate: 48000,
    createMediaStreamSource: node, createAnalyser: node, createGain: node
  }
  const video = { requestVideoFrameCallback() {}, cancelVideoFrameCallback() {} }
  const stream = { getAudioTracks: () => [{ readyState: 'live' }] }
  const session = new LiveSession()
  let reading
  const live = monitor(video, audio, stream, '500', value => { reading = value }, () => {}, defaultRegion, {}, session)
  t.after(() => live.stop())
  const frames = Array.from({ length: 30 }, (_, i) => ({
    timeMs: i * 30, light: i >= 10 && i < 15 ? 220 : 10
  }))
  assert.equal(session.read(frames, [350], 900).estimate.delayMs, 50)
  live.setFrequency('2000')
  assert.equal(reading.estimate, null)
  assert.deepEqual(reading.toneTimes, [])
  assert.deepEqual(session.totals, { flashes: 1, tones: 1, matched: 1 })
})

test('keeps the flash area within the video and handles invalid saved settings', () => {
  assert.deepEqual(fitRegion({ x: -.5, y: .95, width: .2, height: .25 }), { x: 0, y: .75, width: .2, height: .25 })
  assert.deepEqual(fitRegion({ x: 0, y: 0, width: 0, height: 2 }), { x: 0, y: 0, width: .05, height: 1 })
  assert.deepEqual(fitRegion({ x: 'bad' }), defaultRegion)
})

test('the detection box stays within the preview when dragged, resized or zoomed', () => {
  const crop = { x: .25, y: .125, width: .5, height: .25 }
  assert.deepEqual(fitRegion({ x: 0, y: 0, width: 1, height: 1 }, crop), crop)
  assert.deepEqual(fitRegion({ x: -1, y: 1, width: .25, height: .125 }, crop),
    { x: .25, y: .25, width: .25, height: .125 })
  assert.deepEqual(fitRegion({ x: .5, y: .25, width: 0, height: 0 }, crop),
    { x: .5, y: .25, width: .025, height: .0125 })
})

test('a saved full-frame selection samples only the zoomed preview after rotation', t => {
  const calls = []
  const ctx = {
    drawImage(video, ...args) { calls.push(args.slice(0, 4)) },
    getImageData() { return { data: [0, 0, 0, 255] } }
  }
  globalThis.document = { createElement: () => ({ getContext: () => ctx }) }
  t.after(() => { delete globalThis.document })
  const video = { videoWidth: 720, videoHeight: 1280 }
  const saved = { x: 0, y: 0, width: 1, height: 1 }
  const focus = { x: .75, y: .25, zoom: 2 }
  const sample = lightSampler(video, (w, h) => fitRegion(saved, previewCrop(w, h, saved, focus)))
  sample()
  Object.assign(video, { videoWidth: 1280, videoHeight: 720 })
  sample()
  assert.deepEqual(calls, [[360, 218.75, 360, 202.5], [640, 0, 640, 360]])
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

test('direct video decoding maps a portrait selection to the sideways source frame', t => {
  const calls = []
  const ctx = {
    drawImage(video, ...args) { calls.push(args.slice(0, 4)) },
    getImageData() { return { data: [0, 0, 0, 255] } }
  }
  globalThis.document = { createElement: () => ({ getContext: () => ctx }) }
  t.after(() => { delete globalThis.document })
  const frame = { displayWidth: 1280, displayHeight: 720 }
  const sample = lightSampler(null, { x: .125, y: .25, width: .25, height: .5 })
  sample(frame, 1)
  sample(frame, 3)
  assert.deepEqual(calls, [[320, 450, 640, 180], [320, 90, 640, 180]])
})
