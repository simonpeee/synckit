import { clipPosition, decodeAudio, durationError, fitRegion, frameStamp, maxPlaybackSeconds, videoSizeError } from './analyze.mjs?v=0.85'
import { fileVideoInfo, likelyConvertedSloMo } from './video-track.mjs?v=0.85'
import { calibratePen } from './pen.mjs?v=0.85'
import { showPenReport } from './pen-report.mjs?v=0.85'

const clamp = (value, low, high) => Math.max(low, Math.min(value, high))

export function markerFraction(ms, start, span) {
  if (ms == null || ms < start || ms > start + span) return null
  return (ms - start) / span
}

export function markerDistanceMs(a, b) {
  return a == null || b == null ? null : Math.round(Math.abs(b - a))
}

function signedDelay(ms) {
  const rounded = Math.round(ms)
  return (rounded > 0 ? '+' : '') + rounded + ' ms'
}

function audioFirst(a, b, matches, previous = false) {
  if (a == null || b == null) return false
  // Preserve the marker roles when dragging away from a reversed pair.
  if (a === b) return previous
  for (const { flash, tone } of matches) {
    if (a === flash && b === tone) return false
    if (a === tone && b === flash) return true
  }
  return previous
}

export function markerReadout(a, b, matches, offset, reversed = audioFirst(a, b, matches)) {
  if (a == null || b == null) return { delta: '', raw: '' }
  const raw = reversed ? a - b : b - a
  return { delta: signedDelay(raw - offset), raw: signedDelay(raw) }
}

// Search presentation timestamps rather than stepping by an average duration.
export function frameAt(times, ms) {
  let lo = 0, hi = times.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (times[mid] <= ms) lo = mid + 1
    else hi = mid
  }
  return Math.max(0, lo - 1)
}

export function stepTime({ times, duration }, position, direction, bySecond = false) {
  if (bySecond) return clamp(position + direction * 1000, 0, duration)
  return times[clamp(frameAt(times, position) + direction, 0, times.length - 1)]
}

export function zoomWindow(duration, start, span, factor, anchor) {
  const next = duration / factor
  return { start: clamp(start + anchor * (span - next), 0, duration - next), span: next }
}

// Cache small peak blocks for overview rendering. At high zoom retain the
// individual samples, including quiet gaps and short transients.
export function waveform({ samples, rate, start }) {
  const block = 128
  const lows = new Float32Array(Math.ceil(samples.length / block))
  const highs = new Float32Array(lows.length)
  let peak = .001
  for (let i = 0; i < samples.length; i++) {
    const j = Math.floor(i / block)
    lows[j] = Math.min(lows[j], samples[i])
    highs[j] = Math.max(highs[j], samples[i])
    peak = Math.max(peak, Math.abs(samples[i]))
  }
  return (fromMs, toMs) => {
    const first = Math.floor((fromMs - start) * rate / 1000)
    const last = Math.min(samples.length, Math.max(first + 1, Math.floor((toMs - start) * rate / 1000)))
    let low = 0, high = 0
    for (let i = Math.max(0, first); i < last;) {
      if (i % block === 0 && i + block <= last) {
        low = Math.min(low, lows[i / block])
        high = Math.max(high, highs[i / block])
        i += block
      } else {
        low = Math.min(low, samples[i])
        high = Math.max(high, samples[i])
        i++
      }
    }
    return [low / peak, high / peak]
  }
}

function clock(ms) {
  const n = Math.floor(ms / 1000)
  return [Math.floor(n / 60), n % 60].map(v => String(v).padStart(2, '0')).join(':') +
    '.' + String(Math.floor(ms % 1000)).padStart(3, '0')
}

// One independent, muted seeker builds only the thumbnails currently needed.
// A new zoom or pan replaces the queue without interrupting the main viewer.
function filmstrip(url, paint) {
  const seeker = document.createElement('video')
  seeker.muted = true
  seeker.playsInline = true
  const cache = new Map()
  let queue = [], pending, stopped = false
  function pump() {
    if (stopped || pending || !seeker.videoWidth) return
    pending = queue.find(tile => !cache.has(tile.frame))
    if (pending) seeker.currentTime = pending.ms / 1000
  }
  seeker.onloadedmetadata = pump
  seeker.onseeked = () => {
    if (!pending || stopped) return
    const thumb = document.createElement('canvas')
    thumb.height = 144
    thumb.width = Math.min(384, Math.round(144 * seeker.videoWidth / seeker.videoHeight))
    thumb.getContext('2d').drawImage(seeker, 0, 0, thumb.width, thumb.height)
    if (cache.size >= 240) cache.delete(cache.keys().next().value)
    cache.set(pending.frame, thumb)
    pending = null
    paint()
    pump()
  }
  seeker.src = url
  return {
    draw(ctx, tiles, top, height) {
      queue = tiles
      for (const { frame, x, width } of tiles) {
        const thumb = cache.get(frame)
        if (!thumb) continue
        const w = Math.min(width, height * thumb.width / thumb.height)
        ctx.drawImage(thumb, x + (width - w) / 2, top, w, height)
      }
      pump()
    },
    dispose() {
      stopped = true
      seeker.removeAttribute('src')
      seeker.load()
      cache.clear()
    }
  }
}

// Anchor the ruler to the source, so panning never shifts a tick off its frame.
export function rulerTicks(times, duration, start, span, width) {
  const ticks = []
  const end = Math.min(start + span, duration)
  const px = width / span
  const first = frameAt(times, start)
  const last = frameAt(times, end)
  const frameWidth = (Math.min(times[last + 1] ?? duration, duration) - times[first]) * px / (last - first + 1)
  if (px * 1000 < 300 && frameWidth < 100) {
    const step = [1, 2, 5, 10, 15, 30, 60].find(n => n * 1000 * px >= 78) ?? 60
    for (let sec = Math.ceil(start / 1000); sec * 1000 <= end; sec++) {
      ticks.push({ ms: sec * 1000, label: sec % step === 0 ? clock(sec * 1000).slice(0, 5) : '' })
    }
    return ticks
  }
  const subframes = frameWidth >= 240
  const stride = [1, 2, 5, 10, 15, 20, 30, 60, 120, 240].find(n => n * frameWidth >= 100) ?? 240
  let nextLabel = start
  for (let frame = first; frame <= last; frame++) {
    const ms = times[frame]
    const length = (times[frame + 1] ?? duration) - ms
    if (length <= 0) continue
    const stamp = frameStamp(times, frame)
    const number = Number(stamp.split(':').at(-1))
    if (!subframes) {
      if (ms < start || number % Math.max(1, Math.floor(stride / 5))) continue
      const label = number % stride === 0 && ms >= nextLabel ? stamp : ''
      ticks.push({ ms, label })
      if (label) nextLabel = ms + 96 / px
      continue
    }
    // Only divisors of 80 keep the same subdivisions in every frame.
    const divisions = [1, 2, 4, 5, 8, 10, 16, 20, 40, 80]
    const major = divisions.find(n => n * length * px / 80 >= 118) ?? 80
    const minor = divisions.find(n => major % n === 0 && n * length * px / 80 >= 6) ?? major
    for (let sub = 0; sub < 80; sub += minor) {
      const at = ms + length * sub / 80
      if (at < start || at > end) continue
      const label = sub % major === 0 && at >= nextLabel ? stamp + '.' + String(sub).padStart(2, '0') : ''
      ticks.push({ ms: at, label })
      if (label) nextLabel = at + 116 / px
    }
  }
  return ticks
}

function drawTimeline(canvas, source, start, span) {
  const w = canvas.clientWidth, h = canvas.clientHeight
  if (!w || !h) return
  const dpr = window.devicePixelRatio || 1
  const ctx = canvas.getContext('2d')
  canvas.width = Math.round(w * dpr)
  canvas.height = Math.round(h * dpr)
  ctx.scale(dpr, dpr)
  const ruler = parseFloat(getComputedStyle(canvas).getPropertyValue('--ruler'))
  const row = (h - ruler) / 2
  const mid = ruler + 1.5 * row
  ctx.fillStyle = '#30284b'
  ctx.fillRect(0, ruler, w, row - 2)
  ctx.fillStyle = '#3b2036'
  ctx.fillRect(0, ruler + row, w, row - 2)
  if (!source) return
  const { times, duration, strip, wave } = source
  const unit = span / w
  const x = ms => (ms - start) / unit
  ctx.font = '12px ui-monospace, monospace'
  for (const { ms, label } of rulerTicks(times, duration, start, span, w)) {
    const left = Math.round(x(ms))
    ctx.fillStyle = '#86849a'
    ctx.fillRect(left, ruler - (label ? 10 : 5), 1, label ? 10 : 5)
    if (label && left + 5 + ctx.measureText(label).width < w) {
      ctx.fillStyle = '#deddea'
      ctx.fillText(label, left + 5, 16)
    }
  }

  const tiles = []
  const tileWidth = Math.max(Math.ceil(w / 160), Math.round(clamp((row - 6) * source.aspect, 30, 164)))
  const first = frameAt(times, start)
  const last = frameAt(times, start + span)
  function tile(frame, left, right) {
    const end = times[frame + 1] ?? duration
    // Seek inside the frame to avoid rounding back to the previous picture.
    tiles.push({ frame, ms: (times[frame] + end) / 2, x: left, width: right - left - 1 })
  }
  const individual = last - first < Math.min(160, w / 56)
  if (individual) {
    for (let i = first; i <= last; i++) {
      const left = x(times[i]), right = x(times[i + 1] ?? duration)
      if (right - left < 2) continue
      tile(i, left, right)
      ctx.fillStyle = '#a58bdd'
      ctx.fillRect(Math.round(left), ruler, 1, row - 2)
    }
  } else {
    const step = tileWidth * unit
    for (let i = Math.floor(start / step); i * step < start + span; i++) {
      const left = Math.round(x(i * step))
      tile(frameAt(times, i * step), left, left + tileWidth)
    }
  }
  strip.draw(ctx, tiles, ruler + 2, row - 6)
  if (individual) {
    for (const { x, frame, width } of tiles) {
      const label = String(frame)
      const size = ctx.measureText(label).width + 10
      if (size > width) continue
      ctx.fillStyle = '#0a0916cf'
      ctx.fillRect(x + 2, ruler + row - 22, size, 17)
      ctx.fillStyle = 'white'
      ctx.fillText(label, x + 7, ruler + row - 9)
    }
  }
  ctx.fillStyle = '#ac8bfd'
  ctx.fillRect(0, ruler, w, 2)
  ctx.fillStyle = '#ef619a'
  ctx.fillRect(0, ruler + row, w, 2)
  if (!wave) return
  ctx.fillStyle = '#ff84b5'
  const gain = (row - 8) / 2
  for (let i = 0; i < w; i++) {
    const [low, high] = wave(start + i * unit, start + (i + 1) * unit)
    ctx.fillRect(i, mid - high * gain, 1, Math.max(1, (high - low) * gain))
  }
}

const fullFrame = { x: 0, y: 0, width: 1, height: 1 }

export function zoneFromDrag(from, to, moving) {
  if (moving) return fitRegion({ ...moving, x: moving.x + to.x - from.x, y: moving.y + to.y - from.y })
  return fitRegion({
    x: Math.min(from.x, to.x), y: Math.min(from.y, to.y),
    width: Math.abs(to.x - from.x), height: Math.abs(to.y - from.y)
  })
}

export function setupAdvanced(processVideo, cancel, videoOffset) {
  const dialog = document.querySelector('#advanced')
  const $ = id => dialog.querySelector('#' + id)
  const video = $('editorVideo'), canvas = $('trackCanvas')
  const scrubber = $('clipScrubber')
  const zoom = $('timelineZoom'), picker = $('advancedFile')
  const play = $('editorPlay'), pan = $('panTrack')
  let source, controller, url, drawId, playId, seeking, dragging, analyzing = false
  let position = 0, start = 0, span = 1
  const surface = $('zoneSurface'), zone = $('flashZone'), results = $('clipResults')
  const warning = $('advancedWarning')
  const warningDialog = document.querySelector('#sloMoWarning')
  const settings = document.querySelector('#clipSettings')
  const form = settings.querySelector('form')
  const penReport = document.querySelector('#penReport')
  const mode = form.elements.mode
  mode.onchange = () => {
    const pen = mode.value === 'pen'
    document.querySelector('#syncControls').hidden = pen
    document.querySelector('#penInstructions').hidden = !pen
    document.querySelector('#penRegion').textContent = zone.hidden
      ? 'Tracking the centre of the picture. For an off-centre pen, close this dialog and draw a box around its vertical path and contact point.'
      : 'Tracking your selection. Include the approach and contact point, with a little space below the table surface.'
    form.querySelector('button').textContent = pen ? 'Detect taps' : 'Start analysis'
  }
  const frequency = document.querySelector('#frequency')
  const sliders = form.querySelectorAll('input[type="range"]')
  for (const option of frequency.options) form.elements.frequency.add(option.cloneNode(true))
  for (const slider of sliders) {
    slider.oninput = () => {
      const label = slider.value + (slider.name === 'minimumDb' ? ' dBFS' : '%')
      slider.nextElementSibling.value = label
      slider.setAttribute('aria-valuetext', label)
    }
  }
  warning.querySelector('button').onclick = () => { warning.hidden = true }
  let pins = [], gesture
  let markerMatches = [], markerOffset, reversedMarkers = false

  function clearMatches() {
    penReport.close()
    document.querySelector('#penRows').replaceChildren()
    document.querySelector('#applyPen').onclick = null
    pins = []
    markerMatches = []
    markerOffset = undefined
    updateMarkers()
    $('matchLayer').replaceChildren()
    results.hidden = true
    results.onclick = null
  }
  function placeMatches() {
    if (!pins.length) return
    const width = canvas.clientWidth
    const last = { flash: -Infinity, tone: -Infinity }
    for (const { element, ms, kind } of pins) {
      const fraction = markerFraction(ms, start, span)
      element.hidden = fraction == null
      if (element.hidden) continue
      element.style.left = fraction * 100 + '%'
      const x = fraction * width
      // Keep the onset lines when the numbered labels would overlap.
      const label = element.firstElementChild
      label.hidden = x - last[kind] < 32
      if (!label.hidden) last[kind] = x
      label.style.left = clamp(-14, -x, width - x - 28) + 'px'
    }
  }
  function showMatches(matches, offset, showReport, pen = false) {
    video.pause()
    clearMatches()
    markerMatches = matches
    markerOffset = offset
    updateMarkers()
    matches.forEach((match, i) => {
      for (const kind of ['flash', 'tone']) {
        const ms = match[kind]
        const element = document.createElement('div')
        element.className = 'matchPin ' + kind
        const button = document.createElement('button')
        button.textContent = i + 1
        const delay = signedDelay(match.delay - offset)
        const label = pen ? (kind === 'flash' ? 'contact' : 'sound') : kind
        button.title = (pen ? 'Tap ' : 'Match ') + (i + 1) + ' · ' + label + ' at ' + clock(ms) + ' · ' + delay
        button.setAttribute('aria-label', button.title)
        button.onclick = () => seek(ms)
        element.append(button)
        $('matchLayer').append(element)
        pins.push({ element, ms, kind })
      }
    })
    placeMatches()
    results.textContent = 'Results (' + matches.length + ')'
    results.onclick = () => {
      video.pause()
      showReport()
    }
    results.hidden = false
  }
  function reviewTaps(result, currentOffset, applyOffset) {
    const open = () => showPenReport(result, currentOffset, applyOffset, ms => {
      seek(ms)
      magnify(Math.log2(source.duration / 500))
      moveWindow(ms - span / 2)
    })
    showMatches(result.matches, 0, open, true)
    open()
  }
  function setZone(region) {
    if (pins.length || !results.hidden) clearMatches()
    source.region = region
    const full = region.width === 1 && region.height === 1
    $('resetZone').textContent = full ? 'Drag to set zone' : 'Full frame'
    $('resetZone').disabled = full || analyzing
    zone.hidden = full
    Object.assign(zone.style, {
      left: region.x * 100 + '%', top: region.y * 100 + '%',
      width: region.width * 100 + '%', height: region.height * 100 + '%'
    })
  }
  $('resetZone').onclick = () => setZone(fullFrame)
  function point(e) {
    const rect = surface.getBoundingClientRect()
    return { x: clamp((e.clientX - rect.left) / rect.width, 0, 1), y: clamp((e.clientY - rect.top) / rect.height, 0, 1) }
  }
  surface.onpointerdown = e => {
    if (!source || analyzing || gesture || e.button !== 0) return
    video.pause()
    surface.setPointerCapture(e.pointerId)
    gesture = { id: e.pointerId, from: point(e), moving: e.target === zone.firstElementChild ? source.region : null }
  }
  surface.onpointermove = e => {
    if (gesture?.id !== e.pointerId || analyzing) return
    setZone(zoneFromDrag(gesture.from, point(e), gesture.moving))
    message('')
  }
  surface.onlostpointercapture = () => { gesture = null }

  const markers = [...dialog.querySelectorAll('.timelineMarker')].map(line => {
    const name = line.dataset.marker
    const button = $('mark' + name), remove = $('remove' + name)
    const handle = line.querySelector('button')
    const marker = { name, line, button, remove, ms: null }
    button.onclick = () => {
      if (!source) return
      if (marker.ms == null) marker.ms = position
      seek(marker.ms)
      updateMarkers()
    }
    remove.onclick = () => {
      marker.ms = null
      updateMarkers()
      button.focus()
    }
    // Use relative motion so grabbing a handle near a clip edge doesn't shift the marker.
    handle.onpointerdown = e => {
      if (!source || e.button !== 0) return
      handle.setPointerCapture(e.pointerId)
      const origin = marker.ms
      seek(origin)
      handle.onpointermove = move => {
        if (!source || move.pointerId !== e.pointerId) return
        const delta = (move.clientX - e.clientX) * span / canvas.clientWidth
        marker.ms = clamp(origin + delta, start, start + span)
        // Snap to the nearest visible detection. Shift allows precise free placement.
        if (!move.shiftKey) {
          const target = marker.ms
          let nearest = 4 * span / canvas.clientWidth
          for (const pin of pins) {
            const gap = Math.abs(pin.ms - target)
            if (!pin.element.hidden && gap < nearest) {
              nearest = gap
              marker.ms = pin.ms
            }
          }
        }
        seek(marker.ms)
        updateMarkers()
      }
    }
    handle.onlostpointercapture = () => { handle.onpointermove = null }
    handle.onkeydown = e => {
      if (e.key === 'Delete' || e.key === 'Backspace') remove.click()
    }
    handle.onclick = () => seek(marker.ms)
    return marker
  })
  function placeMarkers() {
    for (const { line, ms } of markers) {
      const fraction = markerFraction(ms, start, span)
      line.hidden = fraction == null
      if (!line.hidden) line.style.setProperty('--at', fraction * 100 + '%')
    }
  }
  function updateMarkers() {
    for (const { name, ms, button, remove } of markers) {
      remove.hidden = ms == null
      button.textContent = (ms == null ? 'Add ' : 'Go to ') + name
      button.title = ms == null ? 'Add marker ' + name + ' at playhead' : 'Go to marker ' + name + ' at ' + clock(ms)
      button.setAttribute('aria-label', button.title)
      button.title += ' (' + name + ')'
    }
    const [a, b] = markers.map(marker => marker.ms)
    reversedMarkers = audioFirst(a, b, markerMatches, reversedMarkers)
    const offset = markerOffset ?? videoOffset()
    const { delta, raw } = markerReadout(a, b, markerMatches, offset, reversedMarkers)
    $('markerDelta').value = delta ? 'Δ ' + delta : ''
    $('markerRaw').textContent = raw ? 'Raw ' + raw : ''
    $('markerRaw').title = raw ? 'Clip time before calibration (' + (reversedMarkers ? 'A − B' : 'B − A') + ')' : ''
    $('markerDelta').title = raw ? 'Raw delay minus offset (' + offset + ' ms)' : ''
    placeMarkers()
  }

  // Match the picture inside the letterboxed video element.
  function fitPreview() {
    if (!source) return
    const width = Math.min(video.clientWidth, video.clientHeight * source.aspect)
    const height = width / source.aspect
    surface.style.width = width + 'px'
    surface.style.height = height + 'px'
    surface.style.top = (video.clientHeight - height) / 2 + 'px'
    scrubber.style.width = width + 'px'
    scrubber.style.top = (video.clientHeight + height) / 2 + 'px'
  }
  new ResizeObserver(fitPreview).observe(video)
  scrubber.oninput = () => seek(scrubber.valueAsNumber)

  function message(text) {
    $('editorMessage').textContent = text
    $('editorMessage').hidden = !text
  }
  function paint() {
    if (drawId) return
    drawId = requestAnimationFrame(() => {
      drawId = 0
      drawTimeline(canvas, source, start, span)
    })
  }
  function moveWindow(left) {
    const duration = source?.duration ?? 1
    start = clamp(left, 0, duration - span)
    placeMarkers()
    placeMatches()
    // Keep a usable handle even when only a few frames of a long clip are visible.
    const width = Math.max(.02, span / duration)
    $('panWindow').style.width = width * 100 + '%'
    $('panWindow').style.marginLeft = span < duration ? start / (duration - span) * (1 - width) * 100 + '%' : '0'
    $('playhead').style.left = 'calc(' + (position - start) / span * 100 + '% - 1px)'
    paint()
  }
  function setPosition(ms) {
    if (!source) return
    const { times, duration } = source
    position = clamp(ms, 0, duration)
    if (position < start || position > start + span) moveWindow(position - span * .2)
    $('playhead').style.left = 'calc(' + (position - start) / span * 100 + '% - 1px)'
    const { timecode, frame } = clipPosition(position, times, source.sampleRate, duration)
    $('editorTime').textContent = timecode ?? clock(position)
    scrubber.value = position
    scrubber.setAttribute('aria-valuetext', $('editorTime').textContent)
    $('editorFrame').textContent = (source.estimated ? 'Approx. frame ' : 'Frame ') + (frame ?? 0)
    canvas.setAttribute('aria-valuenow', String(Math.round(position)))
    canvas.setAttribute('aria-valuetext', $('editorTime').textContent)
    $('prevFrame').disabled = $('toStart').disabled = !frame
    $('nextFrame').disabled = $('toEnd').disabled = frame === times.length - 1
  }
  function seek(ms) {
    if (!source) return
    video.pause()
    setPosition(ms)
    // Nudge only the decoder past a rounded frame boundary, keeping the readout exact.
    video.currentTime = Math.min(source.duration, position + .01) / 1000
  }
  function step(direction, bySecond) {
    if (source) seek(stepTime(source, position, direction, bySecond))
  }
  function updatePlay() {
    const paused = video.paused
    play.setAttribute('aria-label', paused ? 'Play' : 'Pause')
    play.innerHTML = paused ? '<svg><use href="#play"/></svg>' :
      '<svg viewBox="0 0 24 24"><path d="M8 5v14M16 5v14" stroke-width="4"/></svg>'
    cancelAnimationFrame(playId)
    function tick() {
      if (!video.paused && source) {
        setPosition(video.currentTime * 1000)
        playId = requestAnimationFrame(tick)
      }
    }
    tick()
  }
  video.onplay = video.onpause = updatePlay
  video.onended = () => { if (source) setPosition(source.duration) }
  function togglePlay() {
    if (!source) return
    if (!video.paused) {
      video.pause()
      setPosition(video.currentTime * 1000)
      return
    }
    if (position >= source.duration) seek(0)
    video.play().catch(e => { if (e.name !== 'AbortError') message('Playback failed. Try another video.') })
  }
  play.onclick = video.onclick = togglePlay
  $('prevFrame').onclick = () => step(-1)
  $('nextFrame').onclick = () => step(1)
  $('toStart').onclick = () => seek(0)
  $('toEnd').onclick = () => seek(source.times.at(-1))
  $('editorSpeed').onchange = e => { video.playbackRate = Number(e.target.value) }
  $('editorVolume').oninput = e => {
    video.volume = e.target.valueAsNumber
    video.muted = !video.volume
  }
  $('editorMute').onclick = () => {
    if (!video.volume) video.volume = 1
    video.muted = !video.muted
  }
  video.onvolumechange = () => {
    $('editorMute').setAttribute('aria-label', video.muted ? 'Unmute' : 'Mute')
    $('editorMute').title = video.muted ? 'Unmute (M)' : 'Mute (M)'
    $('editorMute').classList.toggle('muted', video.muted)
    $('editorVolume').value = video.muted ? 0 : video.volume
  }
  function magnify(value, anchor) {
    if (!source) return
    zoom.value = value
    const factor = 2 ** zoom.valueAsNumber
    const fraction = (position - start) / span
    const view = zoomWindow(source.duration, start, span, factor,
      anchor ?? (fraction >= 0 && fraction <= 1 ? fraction : .5))
    span = view.span
    moveWindow(view.start)
    $('zoomFactor').textContent = Number(factor.toFixed(1)) + '×'
    $('zoomOut').disabled = $('fitTimeline').disabled = factor === 1
    $('zoomIn').disabled = zoom.value === zoom.max
  }
  zoom.oninput = () => magnify(zoom.value)
  zoom.onpointerup = () => canvas.focus()
  $('zoomOut').onclick = () => magnify(zoom.valueAsNumber - 1)
  $('zoomIn').onclick = () => magnify(zoom.valueAsNumber + 1)
  $('fitTimeline').onclick = () => magnify(0)
  function fraction(e, element) {
    const box = element.getBoundingClientRect()
    return clamp((e.clientX - box.left) / box.width, 0, 1)
  }
  canvas.onpointerdown = e => {
    if (!source || e.button !== 0) return
    canvas.focus()
    canvas.setPointerCapture(e.pointerId)
    seeking = e.pointerId
    seek(start + span * fraction(e, canvas))
  }
  canvas.onpointermove = e => {
    if (source && seeking === e.pointerId) seek(start + span * fraction(e, canvas))
  }
  canvas.onlostpointercapture = () => { seeking = null }
  $('trackView').onwheel = e => {
    if (!source) return
    e.preventDefault()
    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      moveWindow(start + (e.deltaX || e.deltaY) * span / canvas.clientWidth)
    } else magnify(zoom.valueAsNumber - Math.sign(e.deltaY) * .25, fraction(e, canvas))
  }
  pan.onpointerdown = e => {
    if (!source || e.button !== 0) return
    pan.setPointerCapture(e.pointerId)
    if (e.target === pan) moveWindow(fraction(e, pan) * source.duration - span / 2)
    dragging = { x: e.clientX, start }
  }
  pan.onpointermove = e => {
    if (!source || !pan.hasPointerCapture(e.pointerId)) return
    const travel = pan.clientWidth - $('panWindow').offsetWidth
    if (travel) moveWindow(dragging.start + (e.clientX - dragging.x) / travel * (source.duration - span))
  }
  dialog.onkeydown = e => {
    if (!source || e.metaKey || e.ctrlKey || e.target.matches('input:not(#clipScrubber), select')) return
    if (e.altKey && e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key
    const action = {
      a: () => $('markA').click(), b: () => $('markB').click(),
      ArrowLeft: () => step(-1, e.altKey), ArrowRight: () => step(1, e.altKey), Home: () => seek(0),
      End: () => seek(source.times.at(-1)), ' ': togglePlay, m: () => $('editorMute').click(),
      '=': () => magnify(zoom.valueAsNumber + 1), '+': () => magnify(zoom.valueAsNumber + 1),
      '-': () => magnify(zoom.valueAsNumber - 1), '0': () => magnify(0)
    }[key]
    if (typeof action !== 'function') return
    e.preventDefault()
    if (!e.repeat || ![' ', 'a', 'b'].includes(key)) action()
  }

  function reset() {
    controller?.abort()
    video.pause()
    video.removeAttribute('src')
    video.load()
    source?.strip.dispose()
    if (url) URL.revokeObjectURL(url)
    source = url = null
    warning.hidden = true
    warningDialog.close()
    settings.close()
    gesture = null
    clearMatches()
    surface.hidden = $('resetZone').hidden = true
    for (const marker of markers) marker.ms = null
    updateMarkers()
    position = 0
    span = 1
    moveWindow(0)
    $('sourceName').textContent = $('sourceFormat').textContent = $('audioMessage').textContent = ''
    $('editorFrame').textContent = 'Frame 0'
    $('editorTime').textContent = '00:00:00:00.00'
    $('editorDuration').textContent = ''
    $('dropClip').hidden = false
    scrubber.hidden = true
    $('transport').inert = $('timeline').inert = $('inspectClip').disabled = true
    $('editorSpeed').value = '1'
    zoom.value = 0
    $('zoomFactor').textContent = '1×'
    message('')
  }
  async function load(file) {
    if (!file || analyzing) return
    const error = videoSizeError(file.size)
    if (error) return message(error)
    reset()
    controller = new AbortController()
    const { signal } = controller
    $('dropClip').hidden = true
    $('sourceName').textContent = file.name
    message('Opening video…')
    url = URL.createObjectURL(file)
    try {
      const ready = new Promise((resolve, reject) => {
        video.addEventListener('loadedmetadata', resolve, { once: true, signal })
        video.addEventListener('error', () => reject(Error('Cannot play this video. Try an H.264 MP4.')), { once: true, signal })
      })
      video.src = url
      const [info] = await Promise.all([fileVideoInfo(file, true).catch(() => ({})), ready])
      if (signal.aborted) return
      if (!Number.isFinite(video.duration) || !video.duration) throw Error('Cannot read the clip duration.')
      if (video.duration > maxPlaybackSeconds + .1) throw Error(durationError)
      const duration = video.duration * 1000
      const fps = info.fps || 30
      const times = info.frameTimes ?? Array.from({ length: Math.ceil(video.duration * fps) }, (_, i) => i * 1000 / fps)
      source = { file, duration, times, estimated: !info.frameTimes, strip: filmstrip(url, paint),
        aspect: video.videoWidth / video.videoHeight, sampleRate: 48000 }
      $('sourceFormat').textContent = [info.codec, video.videoWidth + ' × ' + video.videoHeight,
        Number(fps.toFixed(2)) + ' fps' + (source.estimated ? ' · estimated frames' : ' · ' + times.length + ' frames')].filter(Boolean).join(' · ')
      $('editorDuration').textContent = clock(duration)
      const warn = likelyConvertedSloMo(info, navigator.userAgent, { requireMetadata: true })
      if (warn) {
        const warningText = 'Video is possibly a slo-mo video that has been converted without proper timing. Use the original unconverted file for improved accuracy.'
        warning.querySelector('[role="alert"]').textContent = warningText
        warningDialog.querySelector('p').textContent = warningText
        warning.hidden = false
      }
      $('transport').inert = $('timeline').inert = $('inspectClip').disabled = false
      $('audioMessage').textContent = 'Building waveform…'
      zoom.max = String(Math.max(1, Math.ceil(Math.log2(times.length / 1.5))))
      span = duration
      scrubber.max = duration
      scrubber.hidden = false
      surface.hidden = $('resetZone').hidden = false
      setZone(fullFrame)
      fitPreview()
      canvas.setAttribute('aria-valuemax', String(Math.round(duration)))
      magnify(0)
      setPosition(0)
      canvas.focus()
      message('')
      if (warn) warningDialog.showModal()
    } catch (e) {
      if (!signal.aborted) {
        reset()
        message(e.message)
      }
      return
    }
    try {
      const audio = await decodeAudio(file, signal)
      if (signal.aborted) return
      source.sampleRate = audio.sampleRate
      source.wave = waveform(audio)
      $('audioMessage').textContent = ''
      paint()
    } catch (e) {
      if (!signal.aborted) $('audioMessage').textContent = 'Waveform unavailable · ' + e.message
    }
  }
  $('openClip').onclick = $('dropClip').onclick = () => picker.click()
  picker.onchange = () => {
    load(picker.files[0])
    picker.value = ''
  }
  dialog.ondragover = e => {
    e.preventDefault()
    if (!analyzing) dialog.classList.add('dragging')
  }
  dialog.ondragleave = e => { if (!dialog.contains(e.relatedTarget)) dialog.classList.remove('dragging') }
  dialog.ondrop = e => {
    e.preventDefault()
    dialog.classList.remove('dragging')
    load(e.dataTransfer.files[0])
  }
  $('inspectClip').onclick = () => {
    if (analyzing) return cancel()
    if (!video.paused) togglePlay()
    mode.value = source.settings?.mode ?? 'sync'
    mode.onchange()
    form.elements.frequency.value = source.settings?.frequency ?? frequency.value
    for (const slider of sliders) {
      slider.value = source.settings?.sensitivity[slider.name] ?? document.getElementById(slider.name + 'Sensitivity').value
      slider.oninput()
    }
    settings.showModal()
  }
  form.onsubmit = event => {
    event.preventDefault()
    if (!source || analyzing) return
    const sensitivity = {}
    for (const slider of sliders) sensitivity[slider.name] = slider.valueAsNumber
    source.settings = { mode: mode.value, frequency: form.elements.frequency.value, sensitivity }
    settings.close()
    processVideo(source.file, { imported: true, slowdown: 1, importRegion: source.region, ...source.settings })
  }
  new ResizeObserver(() => {
    paint()
    placeMatches()
  }).observe(canvas)
  dialog.addEventListener('close', () => {
    if (analyzing) cancel()
    reset()
  })
  reset()
  return {
    open() { dialog.showModal() },
    busy(active) {
      analyzing = active
      if (active) clearMatches()
      surface.inert = active
      $('resetZone').disabled = active || zone.hidden
      $('openClip').disabled = active
      $('inspectClip').textContent = active ? 'Cancel analysis' : 'Analyse'
      message(active ? 'Analysing…' : '')
    },
    showMatches,
    calibratePen,
    reviewTaps,
    message
  }
}
