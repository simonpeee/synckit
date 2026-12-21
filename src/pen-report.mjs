import { tapSummary } from './pen.mjs?v=0.83'

function clock(ms) {
  return new Date(Math.round(ms)).toISOString().slice(14, 23)
}

export function showPenReport({ matches, contacts, sounds }, currentOffset, applyOffset, inspect) {
  const penReport = document.querySelector('#penReport')
  const mode = inspect ? 'Video' : 'Live'
  const { included, frameMs, offset, ready } = tapSummary(matches)
  const field = id => penReport.querySelector('#' + id)
  const signed = value => (value > 0 ? '+' : '') + value + ' ms'
  const apply = field('applyPen')
  field('penHeading').textContent = mode + ' pen calibration'
  field('penCurrent').textContent = 'Current ' + mode + ' offset: ' + signed(currentOffset()) +
    '. Applying replaces it. ' + (inspect ? 'Live' : 'Video') + ' is unchanged.'
  apply.disabled = !ready || currentOffset() === offset
  apply.textContent = !ready ? 'Need 6 consistent taps' : currentOffset() === offset
    ? 'Already applied' : 'Apply ' + signed(offset) + ' to ' + mode
  field('penOffset').textContent = ready ? signed(offset) : 'Retry'
  field('penCounts').textContent = contacts + ' contacts · ' + sounds + ' sounds · ' + included.length + ' taps used'
  field('penNote').textContent = ready
    ? 'Median sound onset minus contact, before calibration. Negative means early audio. Frames are about ' +
      frameMs.toFixed(1) + ' ms apart. ' + (Math.abs(offset) < frameMs ? 'The estimate is smaller than one frame. Repeat before applying.' : 'Repeat to confirm before applying.')
    : 'Use a bright pen, a stationary camera and a darker table. Keep the tip in the box and pause between vertical taps.'
  if (included.length < matches.length) field('penNote').textContent += ' * Excluded taps differ from the median by more than one frame.'
  const rows = field('penRows')
  rows.replaceChildren()
  rows.closest('table').caption.hidden = !inspect
  rows.closest('table').hidden = !matches.length
  matches.forEach((m, index) => {
    const row = rows.insertRow()
    const cell = row.insertCell()
    if (inspect) {
      const button = document.createElement('button')
      button.textContent = index + 1
      button.title = 'Inspect tap ' + (index + 1)
      button.onclick = () => {
        penReport.close()
        inspect(m.flash)
      }
      cell.append(button)
    } else cell.textContent = index + 1
    row.insertCell().textContent = clock(m.flash)
    row.insertCell().textContent = clock(m.tone)
    const used = included.includes(m)
    row.insertCell().textContent = signed(Math.round(m.delay)) + (used ? '' : ' *')
    row.classList.toggle('excluded', !used)
  })
  apply.onclick = () => {
    if (!ready) return
    applyOffset(offset)
    penReport.close()
  }
  penReport.showModal()
  penReport.querySelector('.dialogBody').scrollTop = 0
}
