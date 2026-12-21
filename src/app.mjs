import { analyze, defaultRegion, fitRegion, maxPlaybackSeconds, durationError, videoSizeError } from './analyze.mjs?v=0.80'
import { fileVideoInfo, likelyConvertedSloMo } from './video-track.mjs?v=0.80'
import { formatVideoDetails } from './metadata.mjs?v=0.59'
import { configureCapture, correctedDelay, LiveSession, matchSummary, monitor, openCapture, previewCrop, previewLayout, signalGraph, trackSettings } from './live.mjs?v=0.83'
import { LivePenSession, tapSummary } from './pen.mjs?v=0.83'
import { showPenReport } from './pen-report.mjs?v=0.83'

const $ = selector => document.querySelector(selector)
const isIPhone = /\biPhone\b/i.test(navigator.userAgent)
$('#iphoneImportHint').hidden = !isIPhone
$('#appearance').value = themeChoice
$('#appearance').onchange = event => {
  themeChoice = event.target.value
  applyAppearance()
  try { localStorage.setItem('syncit-theme', themeChoice) } catch {}
}

const preview = $('#preview')
const viewer = preview.parentElement
let previewWidth = 0, previewHeight = 0
const frequency = $('#frequency')
const sensitivity = {}
let savedSensitivity
try {
  savedSensitivity = JSON.parse(localStorage.getItem('synckit-sensitivity'))
} catch { /* Keep the default thresholds. */ }

for (const key of ['flash', 'tone', 'minimumDb']) {
  const slider = $('#' + key + 'Sensitivity')
  const controls = key === 'minimumDb' ? [slider, $('#liveMinimum')] : [slider]
  function display(value) {
    sensitivity[key] = value
    const label = value + (key === 'minimumDb' ? ' dBFS' : '%')
    for (const control of controls) {
      control.value = value
      control.nextElementSibling.value = label
      control.setAttribute('aria-valuetext', label)
    }
  }
  const saved = savedSensitivity?.[key]
  display(Number.isInteger(saved) && saved >= Number(slider.min) && saved <= Number(slider.max)
    ? saved : Number(slider.defaultValue))
  for (const control of controls) {
    control.oninput = () => {
      display(control.valueAsNumber)
      try { localStorage.setItem('synckit-sensitivity', JSON.stringify(sensitivity)) } catch {}
    }
  }
}
$('#defaultSensitivity').onclick = () => {
  for (const slider of document.querySelectorAll('#sensitivityDialog input')) {
    slider.value = slider.defaultValue
    slider.oninput()
  }
}
$('#finishTuning').onclick = () => $('#sensitivityDialog').close()

const region = { ...defaultRegion }
const areaDialog = $('#areaDialog')
let previewFocus = null
try {
  const saved = JSON.parse(localStorage.getItem('syncit-preview-focus'))
  if (saved && [saved.x, saved.y, saved.zoom].every(Number.isFinite) &&
      saved.x >= 0 && saved.x <= 1 && saved.y >= 0 && saved.y <= 1 &&
      saved.zoom >= 1 && saved.zoom <= 3) previewFocus = saved
} catch { /* Follow the detection area by default. */ }
try {
  const saved = JSON.parse(localStorage.getItem('synckit-flash-area'))
  // Small selections are valid in zoomed previews. Apply the minimum once
  // the source dimensions and the corresponding preview bounds are known.
  if (saved) Object.assign(region, fitRegion(saved, undefined, 0))
} catch { /* Use the center of the frame when storage is unavailable. */ }
let liveMode = true
const offsets = { live: 0, video: 0 }
try {
  const saved = JSON.parse(localStorage.getItem('synckit-offsets'))
  for (const key of Object.keys(offsets)) {
    const value = saved?.[key]
    if (Number.isFinite(value) && Math.abs(value) <= 650) offsets[key] = correctedDelay(value, 0)
  }
} catch { /* Use uncorrected timing. */ }

function displayOffset() {
  $('#livePenSetup').hidden = !liveMode
  const value = offsets[liveMode ? 'live' : 'video']
  $('#offsetValue').textContent = signedMs(value)
  $('#offsetAmount').value = Math.abs(value)
  $('#offsetDirection').value = value < 0 ? '-1' : '1'
  $('#offsetHelp').textContent = liveMode
    ? 'For manual calibration, enter a known delay below. Choose Late (+) or Early (−).'
    : 'For Video, first measure a known in-sync event with the offset at zero. Enter the result and choose whether audio was early or late.'
}
function saveOffset(value, mode = liveMode ? 'live' : 'video') {
  offsets[mode] = value
  try { localStorage.setItem('synckit-offsets', JSON.stringify(offsets)) } catch {}
  displayOffset()
  $('#calibration').close()
}
$('#offsetForm').onsubmit = event => {
  event.preventDefault()
  saveOffset($('#offsetAmount').valueAsNumber * Number($('#offsetDirection').value))
}
$('#clearOffset').onclick = () => saveOffset(0)
displayOffset()
let fillPreview = true
let liveCamera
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

function saveMeasurement(delayMs, tone, live) {
  history.unshift({ delayMs, date: Date.now(), tone, live, offset: live ? offsets.live : offsets.video })
  history.length = Math.min(history.length, 20)
  saveHistory()
}

function formatFps(fps) {
  return Number(fps.toFixed(2)) + ' fps'
}

function adjustment(delayMs) {
  return Math.abs(delayMs) <= 20
    ? 'The difference is close to zero. Leave your settings as they are.'
    : delayMs < 0
      ? 'Increase audio delay on your receiver or TV by about ' + Math.abs(delayMs) + ' ms.'
      : 'Reduce audio delay by about ' + delayMs + ' ms. If it’s already at zero, try bypassing audio processing or delaying video.'
}

function signedMs(ms) {
  const rounded = Math.round(ms * 10) / 10
  return (rounded > 0 ? '+' : '') + rounded + ' ms'
}

function finishLive() {
  if (!current?.monitor) return
  const detections = current.detections
  const { matches } = detections
  const { fps } = current.monitor.diagnostics()
  $('#sensitivityDialog').close()
  areaDialog.close()
  cancel()
  if (detections.pen) {
    detections.commit()
    showPenReport({ matches, contacts: detections.flashes, sounds: detections.tones },
      () => offsets.live, value => saveOffset(value, 'live'))
    return
  }
  completeReport(matches, { fps, live: true })
}

function completeReport(matches, options, workspace) {
  const live = !!options.live
  const offset = live ? offsets.live : offsets.video
  const summary = matches.length ? matchSummary(matches) : null
  const pitch = value => value === 'any' ? 'Any' : value + ' Hz'
  const tone = matches.length && matches.every(m => m.frequency === matches[0].frequency) ? pitch(matches[0].frequency) : 'Mixed'
  if (matches.length >= 3) saveMeasurement(correctedDelay(summary.average, offset), tone, live)
  const show = () => showReport(matches, options, summary, tone)
  workspace?.showMatches(matches, offset, show)
  show()
}

function showReport(matches, { fps, estimated, slowdown = 1, live = false, sampledTimecode }, summary, tone) {
  const offset = live ? offsets.live : offsets.video
  $('#videoFps').hidden = live
  $('#videoFps').textContent = Number.isFinite(fps)
    ? (estimated ? 'Estimated ' : '') + formatFps(fps) + (slowdown > 1
      ? ' · 1/' + slowdown + ' speed · ' + formatFps(fps * slowdown) + ' effective'
      : ' · ' + (1000 / fps).toFixed(2) + ' ms per frame')
    : 'Frame rate unavailable'
  const dialog = $('#report')
  const details = $('#matchDetails')
  details.open = false
  details.hidden = !matches.length
  $('#reportOffset').textContent = signedMs(offset)
  $('#outlierNote').hidden = true
  $('#frameNote').hidden = !matches.length
  openDialog(dialog)
  if (!matches.length) {
    $('#meanDelay').textContent = $('#minDelay').textContent = $('#maxDelay').textContent = '—'
    $('#reportDirection').textContent = 'No matches'
    $('#reportCount').textContent = '0 pairs matched'
    $('#liveAdvice').textContent = 'Keep your settings unchanged. Frame the flash in Detection Area, check the tone frequency and try again.'
    return
  }
  const { average, min, max, outliers } = summary
  const adjust = value => correctedDelay(value, offset)
  const delay = adjust(average)
  const preliminary = matches.length < 3
  $('#reportCount').textContent = matches.length + (matches.length === 1 ? ' pair' : ' pairs') + ' matched · ' + tone
  $('#meanDelay').textContent = signedMs(delay)
  $('#reportDirection').textContent = describe(delay)
  $('#minDelay').textContent = signedMs(adjust(min))
  $('#maxDelay').textContent = signedMs(adjust(max))
  $('#liveAdvice').textContent = preliminary
    ? 'Preliminary result. Capture at least three pairs before adjusting. This run was not saved.'
    : adjustment(delay)
  const interval = fps > 0 ? 'At ' + fps.toFixed(1) + ' fps, frames are about ' + Math.round(1000 / fps) + ' ms apart.'
    : 'At 30 fps, frames are about 33 ms apart.'
  const limits = live ? interval + ' Frame timing and mic latency limit precision.'
    : 'Frame timing, camera and microphone sync, and sound travel limit precision.'
  $('#frameNote').textContent = limits + ' Retest after adjusting. If you can’t reach 0 ms, favour slightly late audio over early audio.'
  const excluded = outliers.filter(Boolean).length
  $('#outlierNote').hidden = !excluded
  $('#outlierNote').textContent = 'Average uses ' + (matches.length - excluded) + ' of ' + matches.length +
    ' matches. Min and max include all matches.'
  details.ontoggle = () => {
    if (!details.open) return
    details.ontoggle = null
    showPlots(matches, summary, adjust, offset, sampledTimecode)
  }
  dialog.onclose = () => { details.ontoggle = null }
}

function showPlots(matches, { min, max, outliers }, adjust, offset, sampledTimecode) {
  const dialog = $('#report')
  const list = $('#matchList')
  $('#plotNote').textContent = (offset ? 'Offset ' + signedMs(offset) +
    ' applied to delays and graphs. ' : '') + 'Time from flash in ms. Positive means late audio, negative means early.'
  if (matches[0].flashPosition) {
    $('#plotNote').textContent += ' Clip timecodes use H/M/F/Frame/Subframe and do not include the offset. Frames start at 0 each second, with 80 subframes (.00–.79) per frame.' +
      (sampledTimecode ? ' Frame numbers are estimates from sampled frames.' : '')
  }
  // Give every plot the same time scale, with the flash at zero.
  const span = Math.ceil((Math.max(Math.abs(adjust(min)), Math.abs(adjust(max))) + 75) / 250) * 250
  const plots = matches.map((match, i) => {
    const heading = document.createElement('h3')
    const delta = document.createElement('strong')
    delta.textContent = signedMs(Math.round(match.delay - offset))
    const label = document.createElement('span')
    label.textContent = 'Match ' + (i + 1)
    if (outliers[i]) {
      const badge = document.createElement('small')
      badge.textContent = 'Outlier'
      label.append(' ', badge)
    }
    heading.append(label, delta)
    const canvas = document.createElement('canvas')
    canvas.setAttribute('role', 'img')
    canvas.setAttribute('aria-label', 'Flash at 0 ms, tone at ' + delta.textContent)
    list.append(heading)
    if (match.flashPosition) {
      const positions = document.createElement('dl')
      positions.className = 'clipTimecodes'
      for (const [name, position] of [['Flash', match.flashPosition], ['Tone', match.tonePosition]]) {
        const term = document.createElement('dt')
        const value = document.createElement('dd')
        term.textContent = name
        value.textContent = position.timecode ?? 'Before first frame'
        positions.append(term, value)
      }
      list.append(positions)
    }
    list.append(canvas)
    const draw = signalGraph(canvas, match, offset, span)
    return () => draw(match.frames, match.levels, match.origin, match.stepMs, match.flash + span,
      { flashTimes: [match.flash], toneTimes: [match.tone] })
  })
  const redraw = () => plots.forEach(draw => draw())
  const observer = new ResizeObserver(redraw)
  systemDark.addEventListener('change', redraw)
  dialog.onclose = () => {
    systemDark.removeEventListener('change', redraw)
    observer.disconnect()
    list.replaceChildren()
    dialog.onclose = null
  }
  observer.observe(list)
}

function renderHistory() {
  $('#summary').textContent = history.length ? 'Recent measurements on this device' : 'Your measurements will appear here after your first test.'
  $('#clear').hidden = !history.length
  $('#entries').replaceChildren()
  for (const { delayMs, date, tone, live, offset } of history) {
    const entry = document.createElement('div')
    entry.className = 'entry'
    const label = document.createElement('span')
    label.textContent = new Date(date).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    if (tone) label.append(document.createElement('br'), (live ? 'Live' : 'Video') + ' · ' + tone)
    if (offset) label.append(document.createElement('br'), 'Offset ' + signedMs(offset))
    const value = document.createElement('strong')
    value.textContent = Math.abs(delayMs) + ' ms · ' + describe(delayMs)
    entry.append(label, value)
    $('#entries').append(entry)
  }
}

function openDialog(dialog) {
  dialog.showModal()
  const content = dialog.querySelector('.dialogBody')
  if (content) content.scrollTop = 0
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
    if (target === 'calibration') displayOffset()
    if (target === 'diagnostics') updateDiagnostics(current, true)
    openDialog($('#' + target))
  }
}
$('#closeReport').onclick = () => $('#report').close()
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
  $('#fitPreview').hidden = !live
  $('#start').hidden = $('#import').hidden = !idle || liveMode
  $('#importWarning').hidden = !idle || liveMode || !isIPhone
  $('#goLive').hidden = !idle || !liveMode
  $('#autoStop').hidden = !idle || !liveMode
  $('#editOffset').hidden = !idle
  $('#livePanel').hidden = $('#stopLive').hidden = !live
  $('#reference').hidden = !idle
  $('#advancedMode').disabled = $('#videoMode').disabled = $('#liveMode').disabled = !idle
  const pen = live && current?.detections?.pen
  frequency.disabled = $('#sensitivityButton').disabled = !idle && (!live || pen)
  $('#traceLabel').firstChild.nodeValue = pen ? 'Pen depth ' : 'Flash '
  $('#flashIndicator').lastChild.nodeValue = pen ? 'Contact' : 'Flash'
  $('#toneIndicator').lastChild.nodeValue = pen ? 'Sound' : 'Tone'
  $('#signalGraph').setAttribute('aria-label', pen
    ? 'Pen depth in percent and microphone level in dBFS. Dots mark contact and sound.'
    : 'Flash brightness in percent and microphone level in dBFS. Dots mark flashes and tones.')
  $('#tuningCounts').hidden = !live
  $('#finish').hidden = $('#hint').hidden = !recording
  $('#cancel').hidden = idle
  $('#notice').hidden = true
  $('nav').inert = !idle
  $('#busy').hidden = idle || recording || live
  $('#activity').textContent = name === 'waiting' ? 'Opening camera…' : 'Analyzing recording…'
  $('progress').hidden = name !== 'analyzing'
  $('progress').value = 0
  $('#status').textContent = pen ? 'Pen calibration' : live ? 'Live' : recording ? 'Recording' : 'Standby'
  $('#time').textContent = '00:00'
  if (live || recording) showSampleBox()
}

function setMode(live) {
  liveMode = live
  displayOffset()
  $('#videoMode').setAttribute('aria-pressed', String(!live))
  $('#liveMode').setAttribute('aria-pressed', String(live))
  state('idle')
}

frequency.onchange = () => {
  current?.monitor?.setFrequency(frequency.value)
  $('#notice').hidden = true
}

function drawRegion(box, area, width, height, left = 0, top = 0) {
  Object.assign(box.style, {
    left: left + area.x * width + 'px',
    top: top + area.y * height + 'px',
    width: area.width * width + 'px',
    height: area.height * height + 'px'
  })
}

function detectionRegion(width, height) {
  return fitRegion(region, previewCrop(width, height, region, previewFocus))
}

function showSampleBox() {
  $('#editArea').classList.toggle('custom', Object.keys(defaultRegion).some(key => region[key] !== defaultRegion[key]))
  const state = $('#capture').dataset.state
  if (state !== 'live' && state !== 'recording') return
  const fill = state === 'live' ? fillPreview : Boolean(previewFocus)
  previewWidth = preview.videoWidth
  previewHeight = preview.videoHeight
  if (!previewWidth || !previewHeight || !viewer.clientWidth || !viewer.clientHeight) return
  // Size the actual video layer to the source aspect. The viewer clips the
  // excess in Fill mode, and the detection box uses the very same rectangle.
  const view = viewer.getBoundingClientRect()
  const { width, height, left, top } = previewLayout(
    previewWidth, previewHeight, view.width, view.height, region, fill, previewFocus
  )
  Object.assign(preview.style, {
    width: width + 'px', height: height + 'px', left: left + 'px', top: top + 'px'
  })
  drawRegion($('#sampleBox'), detectionRegion(previewWidth, previewHeight), width, height, left, top)
}
$('#fitPreview').onclick = () => {
  fillPreview = !fillPreview
  $('#fitPreview span').textContent = fillPreview ? 'Fit frame' : 'Fill view'
  showSampleBox()
}
preview.addEventListener('resize', showSampleBox)
new ResizeObserver(showSampleBox).observe(viewer)
showSampleBox()

function formatBitrate(bits) {
  return (bits / 1e6).toFixed(2) + ' Mbps'
}

function showVideoDetails(file, clip, info) {
  const dialog = $('#videoDetails')
  const body = dialog.querySelector('.dialogBody')
  const groups = []
  body.replaceChildren()
  function group(title, fields, privateFields = false) {
    const rows = Object.entries(fields).filter(([, value]) => value != null && value !== '')
    if (!rows.length) return
    groups.push([title, rows])
    const section = document.createElement(privateFields ? 'details' : 'section')
    const heading = document.createElement(privateFields ? 'summary' : 'h3')
    heading.textContent = title
    const list = document.createElement('dl')
    for (const [name, value] of rows) {
      const row = document.createElement('div')
      const label = document.createElement('dt')
      const content = document.createElement('dd')
      label.textContent = name
      content.textContent = value
      row.append(label, content)
      list.append(row)
    }
    section.append(heading, list)
    body.append(section)
  }
  const { details, bitrate, fps } = info
  group('File', {
    Filename: file.name, 'File size': (file.size / 1e6).toFixed(2) + ' MB',
    Container: info.container ?? file.type, 'Major brand': info.brand,
    'Format profile': { qt: 'QuickTime', mp42: 'Base Media / Version 2', isom: 'Base Media' }[info.brand],
    'Writing library': info.writingLibrary || 'Not reported', Created: details?.created,
    Duration: Number.isFinite(clip.duration) ? clip.duration.toFixed(3) + ' s' : undefined,
    'Overall bitrate': clip.duration > 0 && Number.isFinite(clip.duration) ? formatBitrate(file.size * 8 / clip.duration) : undefined
  })
  group('Video', {
    Codec: info.codec, Resolution: $('#clipSize').textContent,
    'Displayed size': clip.videoWidth + ' × ' + clip.videoHeight,
    'Average rate': fps && formatFps(fps), 'Video bitrate': bitrate && formatBitrate(bitrate), ...details?.video
  })
  group('Audio', details?.audio ?? {})
  const apple = new Map(), other = new Map(), sensitive = new Map()
  for (const [key, value] of details?.tags ?? []) {
    const target = /location|identifier|uuid|gps|serial/i.test(key) ? sensitive : key.startsWith('com.apple.') ? apple : other
    target.set(key.replace(/^com\.apple\.quicktime\./, '').replace(/[._-]/g, ' '), value)
  }
  group('Apple QuickTime', Object.fromEntries(apple))
  group('Extended metadata', Object.fromEntries(other))
  group('Location and identifiers', Object.fromEntries(sensitive), true)
  const status = $('#copyStatus')
  status.textContent = sensitive.size ? 'Copy all includes location and identifiers.' : ''
  $('#copyDetails').onclick = async () => {
    const text = formatVideoDetails(groups)
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      } else {
        // Local HTTP pages may lack the Clipboard API.
        const field = document.createElement('textarea')
        field.readOnly = true
        field.value = text
        field.style.cssText = 'position:fixed;opacity:0;top:0;left:0'
        dialog.append(field)
        try {
          field.select()
          if (!document.execCommand('copy')) throw new Error('Copy unavailable')
        } finally {
          field.remove()
          $('#copyDetails').focus()
        }
      }
      status.textContent = 'All video details copied.'
    } catch {
      status.textContent = 'Copy failed. Check clipboard permissions.'
    }
  }
  openDialog(dialog)
}

function setupAreaEditor() {
  const surface = $('#areaSurface')
  const image = $('#areaImage')
  const zoom = $('#previewZoom')
  const inputs = { width: $('#areaWidth'), height: $('#areaHeight') }
  const clip = $('#areaVideo')
  const clipFps = $('#clipFps')
  let metadata
  $('#viewDetails').onclick = () => {
    clip.pause()
    showVideoDetails(reviewFile, clip, metadata)
  }
  $('#closeDetails').onclick = () => $('#videoDetails').close()
  $('#videoDetails').onclose = () => {
    $('#copyDetails').onclick = null
    $('#videoDetails .dialogBody').replaceChildren()
  }
  const position = $('#clipPosition')
  const clipSpeed = $('#clipSpeed')
  const play = $('#playClip')
  const apply = $('#applyArea')
  let draft, drag, focus, crop, editingPreview, sourceWidth, sourceHeight
  let reviewFile, clipUrl, findingEnd
  let imported = false, importRegion
  const fullFrame = { x: 0, y: 0, width: 1, height: 1 }

  function selectBox(isPreview) {
    editingPreview = isPreview
    surface.classList.toggle('movingPreview', isPreview)
    $('#moveDetection').setAttribute('aria-pressed', String(!isPreview))
    $('#movePreview').setAttribute('aria-pressed', String(isPreview))
    $('#detectionTools').hidden = isPreview
    $('#previewTools').hidden = !isPreview
    $('#areaHelp').textContent = imported
      ? 'Resize with sliders, then drag over the flash.'
      : isPreview
      ? 'Drag the teal frame to move the preview. Zoom in for more room to pan.'
      : 'Drag the purple box inside the teal preview. Width and height are percentages of the preview.'
  }
  $('#moveDetection').onclick = () => selectBox(false)
  $('#movePreview').onclick = () => selectBox(true)

  function render(area) {
    crop = imported ? fullFrame : previewCrop(sourceWidth, sourceHeight, area, focus)
    draft = fitRegion(area, crop)
    const { width, height } = surface.getBoundingClientRect()
    drawRegion($('#previewCrop'), crop, width, height)
    drawRegion($('#selection'), draft, width, height)
    zoom.value = Math.round((focus?.zoom ?? 1) * 100)
    zoom.nextElementSibling.value = zoom.value + '%'
    for (const [key, input] of Object.entries(inputs)) {
      input.value = Math.round(draft[key] / crop[key] * 100)
      input.nextElementSibling.value = input.value + '%'
    }
  }
  function positionDetection(area) {
    // Hold the current preview still when the user moves the detection box.
    focus ??= { x: crop.x + crop.width / 2, y: crop.y + crop.height / 2, zoom: 1 }
    render(area)
  }
  function setFocus(x, y, scale) {
    focus = { x, y, zoom: scale }
    render(draft)
    // Keep the center inside the image even after dragging past an edge.
    focus.x = crop.x + crop.width / 2
    focus.y = crop.y + crop.height / 2
  }
  zoom.oninput = () => setFocus(crop.x + crop.width / 2, crop.y + crop.height / 2, zoom.valueAsNumber / 100)
  $('#centerPreview').onclick = () => setFocus(.5, .5, zoom.valueAsNumber / 100)
  $('#followArea').onclick = () => {
    focus = null
    render(draft)
  }
  function moveBox(x, y) {
    if (editingPreview) setFocus(x + crop.width / 2, y + crop.height / 2, zoom.valueAsNumber / 100)
    else positionDetection({ ...draft, x, y })
  }
  new ResizeObserver(() => { if (areaDialog.open) render(draft) }).observe(surface)
  for (const [key, input] of Object.entries(inputs)) {
    input.oninput = () => {
      const pos = key === 'width' ? 'x' : 'y'
      const size = input.valueAsNumber / 100 * crop[key]
      positionDetection({ ...draft, [key]: size, [pos]: draft[pos] + (draft[key] - size) / 2 })
    }
  }
  function point(event) {
    const bounds = surface.getBoundingClientRect()
    return { x: (event.clientX - bounds.left) / bounds.width, y: (event.clientY - bounds.top) / bounds.height }
  }
  surface.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) return
    const { x, y } = point(event)
    let box = editingPreview ? crop : draft
    if (event.target !== $(editingPreview ? '#previewCrop' : '#selection')) {
      moveBox(x - box.width / 2, y - box.height / 2)
      box = editingPreview ? crop : draft
    }
    drag = { id: event.pointerId, dx: x - box.x, dy: y - box.y }
    surface.setPointerCapture(event.pointerId)
  }
  surface.onpointermove = event => {
    if (event.pointerId !== drag?.id) return
    const { x, y } = point(event)
    moveBox(x - drag.dx, y - drag.dy)
  }
  surface.onlostpointercapture = () => { drag = null }
  surface.onkeydown = event => {
    const move = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[event.key]
    if (!move) return
    event.preventDefault()
    const box = editingPreview ? crop : draft
    moveBox(box.x + move[0] * .01, box.y + move[1] * .01)
  }
  $('#defaultArea').onclick = () => positionDetection({
    x: crop.x + defaultRegion.x * crop.width, y: crop.y + defaultRegion.y * crop.height,
    width: defaultRegion.width * crop.width, height: defaultRegion.height * crop.height
  })
  $('#fullArea').onclick = () => positionDetection(crop)
  function openEditor() {
    focus = previewFocus
    areaDialog.classList.toggle('importing', imported)
    $('#area-heading').textContent = imported ? 'Analysis settings' : 'Detection Area'
    $('#detectionHeading').hidden = $('#videoHeading').hidden = !imported
    $('.areaModes').hidden = $('#previewCrop').hidden = imported
    $('#defaultArea').hidden = imported
    $('#clipInfo').hidden = $('#viewDetails').hidden = !imported
    $('#fullArea').textContent = imported ? 'Full frame' : 'Full preview'
    selectBox(false)
    areaDialog.returnValue = ''
    openDialog(areaDialog)
    render(imported ? importRegion : region)
  }
  function updateClipTime() {
    const elapsed = position.valueAsNumber.toFixed(3)
    $('#clipTime').textContent = elapsed + ' / ' + Number(position.max).toFixed(2) + ' s'
    position.setAttribute('aria-valuetext', elapsed + ' seconds')
  }
  function updateDuration() {
    if (!reviewFile || !Number.isFinite(clip.duration) || clip.duration <= 0) return
    if (clip.duration > maxPlaybackSeconds + .1) {
      areaDialog.close()
      error(durationError)
      return
    }
    position.max = clip.duration
    position.disabled = false
    updateClipTime()
  }
  clip.ondurationchange = updateDuration
  clip.onloadedmetadata = () => {
    if (!reviewFile || !areaDialog.open) return
    sourceWidth = clip.videoWidth
    sourceHeight = clip.videoHeight
    if (!sourceWidth || !sourceHeight) return clip.onerror()
    if (imported && !$('#clipSize').textContent) $('#clipSize').textContent = sourceWidth + ' × ' + sourceHeight
    render(imported ? importRegion : region)
    play.disabled = apply.disabled = false
    $('#areaNote').textContent = imported ? '' : 'Scrub to a flash. The whole clip is analyzed.'
    // MediaRecorder WebM files may omit duration until a seek reaches the end.
    findingEnd = clip.duration === Infinity
    if (findingEnd) clip.currentTime = 1e9
    else updateDuration()
  }
  clip.onseeked = () => {
    if (!findingEnd) return
    findingEnd = false
    updateDuration()
    clip.currentTime = 0
  }
  clip.onerror = () => {
    if (!reviewFile || !areaDialog.open) return
    areaDialog.close()
    error('Cannot preview this video. Try an H.264 MP4 with sound.')
  }
  clip.ontimeupdate = () => {
    if (position.disabled || findingEnd || clip.seeking) return
    position.value = clip.currentTime
    updateClipTime()
  }
  position.oninput = () => {
    clip.pause()
    clip.currentTime = position.valueAsNumber
    updateClipTime()
  }
  play.onclick = () => {
    if (!clip.paused) clip.pause()
    else clip.play().catch(() => {
      if (reviewFile && clip.paused) $('#areaNote').textContent = 'Drag the slider to preview a frame.'
    })
  }
  clip.onplay = clip.onpause = () => {
    play.classList.toggle('playing', !clip.paused)
    play.setAttribute('aria-label', clip.paused ? 'Play preview' : 'Pause preview')
  }
  function review(file, options = {}) {
    if (areaDialog.open) {
      areaDialog.addEventListener('close', () => {
        if (!document.hidden) review(file, options)
      }, { once: true })
      return
    }
    state('idle')
    const sizeError = videoSizeError(file.size)
    if (sizeError) return error(sizeError)
    reviewFile = file
    imported = Boolean(options.imported)
    $('#conversionWarning').hidden = true
    importRegion = options.importRegion ?? fullFrame
    if (imported) {
      $('#viewDetails').disabled = true
      $('#clipBitrate').textContent = ''
      $('#clipSize').textContent = ''
      $('#clipFormat').textContent = 'Reading video format…'
      clipFps.textContent = ''
      fileVideoInfo(file).catch(() => ({})).then(info => {
        if (reviewFile !== file) return
        metadata = info
        $('#viewDetails').disabled = false
        const { container, codec, fps, width, height } = info
        $('#conversionWarning').hidden = !likelyConvertedSloMo(info, navigator.userAgent)
        if (width && height) $('#clipSize').textContent = width + ' × ' + height
        const extension = file.name?.match(/\.(mov|mp4|m4v|webm|mkv|avi)$/i)?.[1].toUpperCase()
        $('#clipFormat').textContent = [container ?? extension, codec].filter(Boolean).join(' · ')
        clipFps.textContent = fps ? formatFps(fps) + ' average' : 'Frame rate unavailable'
        $('#clipBitrate').textContent = info.bitrate ? formatBitrate(info.bitrate) : ''
      })
    }
    clipSpeed.value = String(options.slowdown ?? 1)
    $('#speedRow').hidden = imported
    sourceWidth = 640
    sourceHeight = 360
    image.hidden = true
    clip.hidden = $('#clipControls').hidden = false
    position.value = 0
    position.disabled = play.disabled = apply.disabled = true
    $('#clipTime').textContent = ''
    $('#areaNote').textContent = 'Loading preview…'
    apply.textContent = 'Start analysis'
    openEditor()
    clipUrl = URL.createObjectURL(file)
    clip.src = clipUrl + '#t=0.001'
  }
  $('#editArea').onclick = () => {
    if (current?.file) {
      const file = current.file
      current.abort()
      return review(file, current.options)
    }
    const source = preview
    const ready = source.readyState >= 2 && source.videoWidth
    sourceWidth = ready ? source.videoWidth : 640
    sourceHeight = ready ? source.videoHeight : 360
    const scale = ready ? Math.min(1, 960 / Math.max(source.videoWidth, source.videoHeight)) : 1
    image.width = ready ? Math.round(source.videoWidth * scale) : 640
    image.height = ready ? Math.round(source.videoHeight * scale) : 360
    if (ready) image.getContext('2d').drawImage(source, 0, 0, image.width, image.height)
    $('#areaNote').textContent = current?.monitor ? 'Only detection changes restart the estimate. Counts are preserved.'
      : current?.recorder ? 'Recording continues while you adjust the area.'
      : 'Saved for Live and Video. Open this panel during capture or analysis to position the box on a video frame.'
    openEditor()
  }
  $('#applyArea').onclick = () => {
    if (imported) {
      importRegion = { ...draft }
      areaDialog.close('apply')
      return
    }
    const changed = Object.keys(region).some(key => region[key] !== draft[key])
    if (focus !== previewFocus && current?.monitor) {
      fillPreview = true
      $('#fitPreview span').textContent = 'Fit frame'
    }
    previewFocus = focus
    try { localStorage.setItem('syncit-preview-focus', JSON.stringify(focus)) } catch {}
    Object.assign(region, draft)
    try { localStorage.setItem('synckit-flash-area', JSON.stringify(region)) } catch {}
    showSampleBox()
    if (changed) current?.monitor?.clearWindow()
    areaDialog.close('apply')
  }
  areaDialog.onclose = () => {
    image.width = 0
    if (!reviewFile) return
    const file = reviewFile
    const slowdown = imported ? 1 : Number(clipSpeed.value)
    const options = { imported, slowdown }
    if (imported) options.importRegion = importRegion
    imported = false
    reviewFile = null
    metadata = null
    $('#videoDetails').close()
    $('#conversionWarning').hidden = true
    findingEnd = false
    clip.pause()
    clip.removeAttribute('src')
    clip.load()
    URL.revokeObjectURL(clipUrl)
    clip.hidden = $('#clipControls').hidden = $('#speedRow').hidden = true
    $('#areaNote').hidden = false
    image.hidden = apply.disabled = false
    apply.textContent = 'Apply changes'
    if (areaDialog.returnValue === 'apply' && !document.hidden) processVideo(file, options)
  }
  return review
}
const reviewVideo = setupAreaEditor()

const advancedDialog = $('#advanced')
let editor
$('#advancedMode').onclick = async () => {
  try {
    const { setupAdvanced } = await import('./advanced.mjs?v=0.83')
    if (current) return
    editor ??= setupAdvanced(processVideo, cancel)
    editor.open()
  } catch (e) {
    error('Could not open Advanced import. ' + e.message)
  }
}
$('#videoMode').onclick = () => setMode(false)
$('#liveMode').onclick = () => setMode(true)

function error(message, camera = false) {
  if (advancedDialog.open) return editor.message(message)
  $('#notice p').textContent = message
  $('#native').hidden = !camera
  $('#notice').hidden = false
}

async function processVideo(file, options) {
  const { imported, slowdown } = options
  const session = current = new AbortController()
  session.file = file
  session.options = options
  state('analyzing')
  const workspace = advancedDialog.open ? editor : null
  workspace?.busy(true)
  try {
    const progress = (progress, fps) => {
      if (session.signal.aborted) return
      if (fps) $('#activity').textContent = 'Analyzing ' + formatFps(fps) + ' video…'
      $('progress').value = progress
      workspace?.message('Analysing… ' + Math.round(progress * 100) + '%')
    }
    const pen = workspace && options.mode === 'pen'
    const result = pen
      ? await workspace.calibratePen(file, options.importRegion, session.signal, progress)
      : await analyze(file, $('#scan'), session.signal, progress, options.frequency ?? frequency.value,
          imported ? options.importRegion : detectionRegion, options.sensitivity ?? sensitivity, slowdown)
    if (!session.signal.aborted) {
      workspace?.busy(false)
      state('idle')
      if (pen) workspace.reviewTaps(result, () => offsets.video, value => saveOffset(value, 'video'))
      else completeReport(result.matches, { ...result, slowdown }, workspace)
    }
  } catch (e) {
    if (!session.signal.aborted) {
      workspace?.busy(false)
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
  $('#diagnostics').close()
  clearInterval(session.timer)
  clearTimeout(session.limit)
  session.monitor?.stop()
  stopStream(session.stream)
  session.audio?.close().catch(() => {})
  $('.meter').classList.remove('live')
  preview.srcObject = null
  preview.removeAttribute('style')
  $('#sampleBox').removeAttribute('style')
  previewWidth = previewHeight = 0
}

function cancel() {
  if (!current) return
  if (current.file) editor?.busy(false)
  current.abort()
  if (current.recorder?.state === 'recording') current.recorder.stop()
  release(current)
  current = null
  state('idle')
}

function meter(session) {
  // This meter is only for feedback. Analysis uses the recorded audio track.
  const audio = session.audio = new AudioContext()
  const input = audio.createMediaStreamSource(new MediaStream(session.stream.getAudioTracks()))
  const analyser = audio.createAnalyser()
  analyser.fftSize = 512
  const mute = audio.createGain()
  mute.gain.value = 0
  input.connect(analyser).connect(mute).connect(audio.destination)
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

function updateLive(session, readingData) {
  const { flashes, tones, matched, flashTimes, toneTimes, estimate, micDb = -80, silent } = readingData
  const { target } = session.detections
  if (target && matched >= target) {
    finishLive()
    return
  }
  $('#flashIndicator').classList.toggle('active', readingData.flashActive)
  $('#toneIndicator').classList.toggle('active', readingData.toneActive)
  // A restarted stream can settle on new dimensions after the first frame
  // without firing a video resize event.
  if (preview.videoWidth !== previewWidth || preview.videoHeight !== previewHeight) showSampleBox()
  const delay = estimate && correctedDelay(estimate.delayMs, offsets.live)
  const reading = silent ? 'No mic signal' : estimate ? Math.abs(delay) + ' ms · ' + describe(delay) : 'Listening…'
  $('#micDb').textContent = (micDb <= -80 ? '≤−80' : Math.round(micDb)) + ' dBFS'
  $('#retryMic').hidden = !silent
  if (session.detections.pen) {
    const { ready, offset } = tapSummary(session.detections.matches)
    $('#liveValue').textContent = silent ? 'No mic signal' : ready ? 'Offset ' + signedMs(offset) : 'Detecting taps…'
    $('#signals').textContent = flashes + ' contacts · ' + tones + ' sounds · ' + matched + (target ? '/' + target : '') + ' matched'
    $('#liveHint').textContent = silent ? 'Check microphone access or restart the microphone.'
      : session.monitor?.diagnostics().fps < 22 ? 'Frame rate too low. Try brighter lighting or calibrate with a faster camera.'
      : ready && !target ? 'Stop live to review your Live offset.'
      : 'Tap straight down inside the box. Keep the tip visible as it lands and pause between taps.'
    return
  }
  if ($('#liveValue').textContent !== reading) $('#liveValue').textContent = reading
  $('#tuningCounts').textContent = $('#signals').textContent = flashes + (flashes === 1 ? ' flash' : ' flashes') + ' · ' +
    tones + (tones === 1 ? ' tone' : ' tones') + ' · ' + matched + (target ? '/' + target : '') + ' matched'
  $('#liveHint').textContent = silent ? 'Check microphone access and disconnect any unused Bluetooth headset.'
    : target ? 'Auto stop after ' + target + ' matches.'
    : matched >= 3 ? 'Reset after adjusting, or stop to save.'
    : estimate ? 'Preliminary estimate. Keep going for three matches.'
    : flashTimes.length >= 2 && !toneTimes.length ? 'Check the tone frequency or raise tone sensitivity.'
    : toneTimes.length >= 2 && !flashTimes.length ? 'Check the detection area or raise flash sensitivity.'
    : 'Play the clip and keep the TV centered for three flashes.'
}

function updateDiagnostics(session, opening = false) {
  const stats = session.monitor.diagnostics()
  const format = (value, unit = '', digits = 0) =>
    Number.isFinite(value) ? value.toFixed(digits) + unit : 'Unavailable'
  const fps = format(stats.fps, ' fps', 1)
  $('#frameSummary').textContent = stats.fps ? fps : ''
  if (!opening && !$('#diagnostics').open) return
  const { capabilities, requestedFps, rejected } = session.capture
  const range = limits => Number.isFinite(limits?.min) && Number.isFinite(limits?.max)
    ? limits.min + '–' + limits.max + ' px' : 'Unavailable'
  $('#diagWidth').textContent = range(capabilities.width)
  $('#diagHeight').textContent = range(capabilities.height)
  $('#diagMinFps').textContent = format(capabilities.frameRate?.min, ' fps', 2)
  $('#diagMaxFps').textContent = format(capabilities.frameRate?.max, ' fps', 2)
  $('#diagRequested').textContent = format(requestedFps, ' fps', 2) + (rejected ? ' (rejected)' : '')
  $('#diagSize').textContent = preview.videoWidth ? preview.videoWidth + ' × ' + preview.videoHeight : 'Unavailable'
  $('#diagRate').textContent = format(trackSettings(session.stream.getVideoTracks()[0]).frameRate, ' fps', 2)
  $('#diagFps').textContent = fps
  $('#diagSource').textContent = stats.source ?? 'Unavailable'
  $('#diagDelay').textContent = format(stats.previewMs, ' ms', 1)
  $('#diagJitter').textContent = format(stats.jitterMs, ' ms', 1)
  $('#diagMissed').textContent = format(stats.missed)
  $('#diagDropped').textContent = format(stats.dropped)
  $('#diagNote').textContent = !stats.source ? 'Waiting for camera frames.'
    : stats.source === 'captureTime' ? 'Using camera capture timestamps. Rate, preview delay and jitter cover the last two seconds.'
    : 'Capture time unavailable. Live uses ' + (stats.source === 'callback' ? 'callback' : 'preview') +
      ' timing, which can include camera buffering.'
  $('#diagClock').textContent = stats.audioClock
  $('#diagSample').textContent = format(stats.rate, ' Hz')
  $('#diagMic').textContent = format(stats.micMs, ' ms', 1)
}

function startLive(session) {
  const { audio, stream } = session
  state('live')
  liveCamera = trackSettings(stream.getVideoTracks()[0])
  const offset = session.detections.pen ? 0 : offsets.live
  $('#graphOffset').hidden = !offset
  $('#graphOffset').textContent = offset ? 'Offset ' + signedMs(offset) : ''
  session.monitor = monitor(preview, audio, stream, frequency.value,
    reading => updateLive(session, reading), signalGraph($('#signalGraph'), sensitivity, offset),
    detectionRegion, sensitivity, session.detections)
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

async function record(live = false, previousDetections, pen = false) {
  const session = current = new AbortController()
  if (live) {
    const target = Number($('#autoStop input:checked').value)
    session.detections = previousDetections ?? (pen ? new LivePenSession(target) : new LiveSession(target))
  }
  state('waiting')
  try {
    if (live) {
      // Unlock Web Audio during the tap, before awaiting the permission prompt.
      session.audio = new AudioContext({ latencyHint: 'interactive' })
      session.audio.resume().catch(() => {})
    }
    const stream = await openCapture(navigator.mediaDevices, {
      live, camera: liveCamera, signal: session.signal,
      audio: previousDetections ? true : { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
    })
    if (session.signal.aborted) return stopStream(stream)
    session.stream = stream
    session.capture = await configureCapture(stream.getVideoTracks()[0], session.signal)
    if (session.signal.aborted) return
    preview.muted = true
    preview.srcObject = new MediaStream(stream.getVideoTracks())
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
      if (!session.signal.aborted) {
        startLive(session)
        update = () => updateDiagnostics(session)
        update()
      }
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
      current = null
      reviewVideo(new Blob(chunks, { type: chunks[0]?.type || recorder.mimeType }))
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
function beginLive(pen) {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    return error('Live needs camera and microphone access. Open Syncit over HTTPS, or select Video to import a recording.')
  }
  if (!preview.requestVideoFrameCallback || !window.AudioContext) {
    return error('Live requires a browser with camera frame timing and Web Audio. Try an updated version of Safari.')
  }
  record(true, null, pen)
}
$('#goLive').onclick = () => beginLive(false)
$('#startPen').onclick = () => {
  $('#calibration').close()
  beginLive(true)
}
$('#reset').onclick = () => current?.monitor?.reset()
$('#retryMic').onclick = () => {
  const detections = current.detections
  cancel()
  record(true, detections)
}
$('#stopLive').onclick = finishLive
$('#cancel').onclick = cancel
$('#import').onclick = () => $('#file').click()
$('#native').onclick = () => $('#camera').click()
for (const input of [$('#file'), $('#camera')]) {
  input.onchange = () => {
    const file = input.files[0]
    input.value = ''
    if (file) reviewVideo(file, { imported: input.id === 'file' })
  }
}
window.addEventListener('pagehide', () => {
  advancedDialog.close()
  areaDialog.close()
  cancel()
})
document.addEventListener('visibilitychange', () => {
  if (document.hidden && current?.monitor) {
    cancel()
    error('Live stopped when this page went into the background. Start again to measure sync.')
  }
})
