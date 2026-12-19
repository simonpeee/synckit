import { analyze } from './analyze.mjs'
import { monitor, signalGraph } from './live.mjs'

const $ = selector => document.querySelector(selector)
const preview = $('#preview')
const player = $('#player video')
const frequency = $('#frequency')
let liveMode = false
let current
let history = []
try {
  const stored = JSON.parse(localStorage.getItem('synckit-results'))
  if (Array.isArray(stored)) history = stored
} catch { /* Storage is optional. */ }

function saveHistory() {
  try { localStorage.setItem('synckit-results', JSON.stringify(history)) } catch {}
}

function describe(ms) {
  if (ms === 0) return 'In sync'
  return ms > 0 ? 'Audio is late' : 'Audio is early'
}

function showResult({ delayMs, count }, live = false) {
  const tone = frequency.selectedOptions[0].text
  history.unshift({ delayMs, date: Date.now(), tone, live })
  history.length = Math.min(history.length, 20)
  saveHistory()
  $('#value').textContent = Math.abs(delayMs) + ' ms'
  $('#direction').textContent = describe(delayMs)
  $('#matches').textContent = count + ' pairs matched · ' + tone + (live ? ' · Live' : '')
  $('#result .fine').textContent = live
    ? 'Live estimates include camera and microphone latency. Confirm with a recorded video before making a fine adjustment.'
    : 'This is an estimate. Camera timing and sound travel can affect the result. Test again after adjusting.'
  $('#advice').textContent = Math.abs(delayMs) <= 20
    ? 'The difference is within about one camera frame. Leave your settings as they are.'
    : delayMs < 0
      ? 'Increase audio delay on your receiver or TV by about ' + Math.abs(delayMs) + ' ms.'
      : 'Reduce audio delay by about ' + delayMs + ' ms. If it’s already at zero, try bypassing audio processing or delaying video.'
  $('#result').showModal()
}

function renderHistory() {
  $('#summary').textContent = history.length ? 'Recent measurements on this device' : 'Your measurements will appear here after your first test.'
  $('#clear').hidden = !history.length
  $('#entries').replaceChildren()
  for (const { delayMs, date, tone, live } of history) {
    const entry = document.createElement('div')
    entry.className = 'entry'
    const label = document.createElement('span')
    label.textContent = new Date(date).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    if (tone) label.append(document.createElement('br'), (live ? 'Live' : 'Video') + ' · ' + tone)
    const value = document.createElement('strong')
    value.textContent = Math.abs(delayMs) + ' ms · ' + describe(delayMs)
    entry.append(label, value)
    $('#entries').append(entry)
  }
}

for (const dialog of document.querySelectorAll('dialog')) {
  const close = document.createElement('button')
  close.className = 'round close'
  close.setAttribute('aria-label', 'Close')
  close.innerHTML = '<svg><use href="#close"/></svg>'
  close.onclick = () => dialog.close()
  dialog.prepend(close)
  dialog.onclick = event => {
    if (event.target !== dialog) return
    const box = dialog.getBoundingClientRect()
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close()
  }
}
for (const button of document.querySelectorAll('[data-open]')) {
  button.onclick = () => {
    button.closest('dialog')?.close()
    const target = button.dataset.open
    if (target === 'history') renderHistory()
    $('#' + target).showModal()
  }
}
$('#player').onclose = () => player.pause()
$('#done').onclick = () => $('#result').close()
$('#clear').onclick = () => {
  history = []
  saveHistory()
  renderHistory()
}

function state(name) {
  const idle = name === 'idle'
  const recording = name === 'recording'
  const live = name === 'live'
  $('#capture').dataset.state = name
  $('#start').hidden = $('#import').hidden = !idle || liveMode
  $('#goLive').hidden = !idle || !liveMode
  $('#livePanel').hidden = $('#stopLive').hidden = !live
  $('#reference').hidden = !idle
  frequency.disabled = $('#videoMode').disabled = $('#liveMode').disabled = !idle
  $('#finish').hidden = $('#hint').hidden = !recording
  $('#cancel').hidden = idle
  $('#notice').hidden = true
  $('nav').inert = !idle
  $('#busy').hidden = idle || recording || live
  $('#activity').textContent = name === 'waiting' ? 'Opening camera…' : 'Analyzing recording…'
  $('progress').hidden = name !== 'analyzing'
  $('progress').value = 0
  $('#status').textContent = live ? 'Live' : recording ? 'Recording' : 'Standby'
  $('#time').textContent = '00:00'
}

function setMode(live) {
  liveMode = live
  $('#videoMode').setAttribute('aria-pressed', String(!live))
  $('#liveMode').setAttribute('aria-pressed', String(live))
  state('idle')
}

function selectTone() {
  const hz = frequency.value === 'any' ? '1000' : frequency.value
  const url = 'assets/sync-test' + (hz === '1000' ? '' : '-' + hz) + '.mp4'
  $('#clipTitle').textContent = $('#player-heading').textContent = hz + ' Hz test clip'
  if (player.getAttribute('src') !== url) player.src = url
  for (const link of document.querySelectorAll('a[download]')) {
    link.href = url
    link.download = 'SyncKit-' + hz + 'Hz.mp4'
  }
  $('#notice').hidden = true
}

$('#videoMode').onclick = () => setMode(false)
$('#liveMode').onclick = () => setMode(true)
frequency.onchange = selectTone
selectTone()

function error(message, camera = false) {
  $('#notice p').textContent = message
  $('#native').hidden = !camera
  $('#notice').hidden = false
}

async function processVideo(file) {
  const session = current = new AbortController()
  state('analyzing')
  try {
    const result = await analyze(file, $('#scan'), session.signal, progress => {
      $('progress').value = progress
    }, frequency.value)
    if (!session.signal.aborted) {
      state('idle')
      showResult(result)
    }
  } catch (e) {
    if (!session.signal.aborted) {
      state('idle')
      error(e.message)
    }
  } finally {
    if (current === session) current = null
  }
}

function stopStream(stream) {
  stream?.getTracks().forEach(track => track.stop())
}

function release(session) {
  clearInterval(session.timer)
  clearTimeout(session.limit)
  session.monitor?.stop()
  stopStream(session.stream)
  session.audio?.close().catch(() => {})
  $('.meter').classList.remove('live')
  preview.srcObject = null
}

function cancel() {
  if (!current) return
  current.abort()
  if (current.recorder?.state === 'recording') current.recorder.stop()
  release(current)
  current = null
  state('idle')
}

function meter(session) {
  // This meter is only for feedback. Analysis uses the recorded audio track.
  const audio = session.audio = new AudioContext()
  const input = audio.createMediaStreamSource(session.stream)
  const analyser = audio.createAnalyser()
  analyser.fftSize = 512
  input.connect(analyser)
  const data = new Uint8Array(analyser.fftSize)
  const bars = Array.from({ length: 31 }, () => document.createElement('i'))
  $('.meter').replaceChildren(...bars)
  $('.meter').classList.add('live')
  const levels = bars.map(() => 0)
  return () => {
    analyser.getByteTimeDomainData(data)
    levels.shift()
    levels.push(Math.min(1, Math.max(...data.map(x => Math.abs(x - 128))) / 25))
    bars.forEach((bar, i) => { bar.style.height = 3 + levels[i] * 21 + 'px' })
  }
}

function updateLive(session, { flashes, tones, estimate }) {
  const stable = estimate && estimate.count >= 3
  session.result = stable ? estimate : null
  const reading = estimate ? Math.abs(estimate.delayMs) + ' ms · ' + describe(estimate.delayMs) : 'Listening…'
  if ($('#liveValue').textContent !== reading) $('#liveValue').textContent = reading
  $('#signals').textContent = flashes + (flashes === 1 ? ' flash' : ' flashes') + ' · ' +
    tones + (tones === 1 ? ' tone' : ' tones') + ' · ' + (estimate?.count ?? 0) + ' matched'
  $('#liveHint').textContent = stable ? 'Reset after adjusting, or stop to save.'
    : estimate ? 'Preliminary estimate. Keep going for three matches.'
    : flashes >= 2 && !tones ? 'Check the volume and selected tone frequency.'
    : tones >= 2 && !flashes ? 'Center the screen and move closer to the TV.'
    : 'Play the clip and keep the TV centered for three flashes.'
}

function startLive(session) {
  const { audio, stream } = session
  state('live')
  session.monitor = monitor(preview, audio, stream, frequency.value,
    reading => updateLive(session, reading), signalGraph($('#signalGraph')))
  session.monitor.reset()
  const interrupted = () => {
    if (current !== session) return
    cancel()
    error('Live measurement was interrupted. Return to the app and start again.')
  }
  for (const track of stream.getTracks()) track.addEventListener('ended', interrupted, { once: true })
  audio.onstatechange = () => {
    if (audio.state !== 'running') interrupted()
  }
}

async function record(live = false) {
  const session = current = new AbortController()
  state('waiting')
  try {
    if (live) {
      // Unlock Web Audio during the tap, before awaiting the permission prompt.
      session.audio = new AudioContext({ latencyHint: 'interactive' })
      session.audio.resume().catch(() => {})
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60 } },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
    })
    if (session.signal.aborted) return stopStream(stream)
    session.stream = stream
    preview.muted = true
    preview.srcObject = stream
    await preview.play()
    if (session.signal.aborted) return
    const start = performance.now()
    let update
    session.timer = setInterval(() => {
      const seconds = Math.floor((performance.now() - start) / 1000)
      $('#time').textContent = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':')
      update?.()
    }, live ? 250 : 60)
    if (live) {
      if (session.audio.state !== 'running') await session.audio.resume()
      if (!session.signal.aborted) startLive(session)
      return
    }
    const chunks = []
    const recorder = session.recorder = new MediaRecorder(stream)
    recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data) }
    recorder.onerror = () => {
      if (session.signal.aborted) return
      cancel()
      error('Recording failed. Try the device camera or import a saved recording.', true)
    }
    recorder.onstop = () => {
      if (session.signal.aborted) return
      release(session)
      processVideo(new Blob(chunks, { type: chunks[0]?.type || recorder.mimeType }))
    }
    try { update = meter(session) } catch { /* Meter is optional. */ }
    recorder.start()
    state('recording')
    session.limit = setTimeout(finish, 15000)
  } catch (e) {
    if (session.signal.aborted) return
    cancel()
    error(e.name === 'NotAllowedError'
      ? 'Camera or microphone access was denied. Allow both in website settings, or import a recording.'
      : 'Couldn’t start the camera and microphone. Close other camera apps or use a saved recording.', !live)
  }
}

function finish() {
  if (current?.recorder?.state === 'recording') current.recorder.stop()
}

$('#start').onclick = () => {
  if (navigator.mediaDevices?.getUserMedia && window.MediaRecorder) record()
  else $('#camera').click()
}
$('#finish').onclick = finish
$('#goLive').onclick = () => {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    return error('Live needs camera and microphone access. Open SyncKit over HTTPS, or select Video to import a recording.')
  }
  if (!preview.requestVideoFrameCallback || !window.AudioContext) {
    return error('Live requires a browser with camera frame timing and Web Audio. Try an updated version of Safari.')
  }
  record(true)
}
$('#reset').onclick = () => current?.monitor?.reset()
$('#stopLive').onclick = () => {
  const result = current?.result
  cancel()
  if (result) showResult(result, true)
  else error('Live stopped without a stable reading. Capture at least three matching flashes and tones to save a result.')
}
$('#cancel').onclick = cancel
$('#import').onclick = () => $('#file').click()
$('#native').onclick = () => $('#camera').click()
for (const input of [$('#file'), $('#camera')]) {
  input.onchange = () => {
    const file = input.files[0]
    input.value = ''
    if (file) processVideo(file)
  }
}
window.addEventListener('pagehide', cancel)
document.addEventListener('visibilitychange', () => {
  if (document.hidden && current?.monitor) {
    cancel()
    error('Live stopped when this page went into the background. Start again to measure sync.')
  }
})
