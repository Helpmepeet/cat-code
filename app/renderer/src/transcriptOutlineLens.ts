const SLOT = 10
const POINTER_RADIUS = 24
const GRID_MIN_TICKS = 512

// At rest every button has the same height. Describe that geometry once on
// the rail so appending a prompt doesn't restyle every button and its mark.
// Blink uses 64 layout units per scaled pixel. It snaps absolute top and
// height separately. A second track accounts for the occasional one-unit
// seam between buttons without accumulating error down the rail.
function placeEvenTicks(rail: HTMLElement, ticks: HTMLButtonElement[], pitch: number, scale: number) {
  // Blink's simple px parser truncates after seven decimal places before
  // float conversion. At 2x zoom, e.g. top 292.00779727px, that can move
  // an edge by one layout unit.
  const units = (px: number) => Math.floor(Math.fround(Math.trunc(px * 1e7) / 1e7 * scale) * 64)
  const height = units(pitch)
  const slot = `${height / (64 * scale)}px`
  const snug = `${slot} 0px`
  const spaced = `${slot} ${1 / (64 * scale)}px`
  const tracks: string[] = []
  let top = 0
  for (let i = 0; i < ticks.length; i++) {
    // Mirror the midpoint calculation in the magnified layout.
    const next = units(((i + .5) * pitch + (i + 1.5) * pitch) / 2)
    tracks.push(next - top === height ? snug : spaced)
    top = next
    const style = ticks[i]!.style
    const line = String(2 * i + 1)
    if (style.gridRowStart === line && !style.top) continue
    style.gridRow = `${line} / span 1`
    style.top = ''
    style.height = '100%'
    style.removeProperty('--outline-mark-y')
  }
  rail.style.display = 'grid'
  rail.style.contain = 'strict'
  rail.style.gridTemplateRows = tracks.join(' ')
}

function lensSide(span: number, pitch: number) {
  const stretch = SLOT / pitch
  // Spend space on the three neighbors nearest the cursor. Distribute the
  // compression over the rest so the marks don't pile up at the endpoints.
  const near = Math.min(3 * pitch, span / (2 * stretch))
  const farScale = span > 0 ? (span - near * stretch) / (span - near) : 1
  return (distance: number) => distance <= near
    ? distance * stretch
    : span - (span - distance) * farScale
}

/** Lay out the real button hit boxes in one batch, without a React render. */
export function mountTranscriptOutlineLens(rail: HTMLElement, onLayout: () => void) {
  const ticks = Array.from(rail.children) as HTMLButtonElement[]
  // Non-inherited geometry avoids restyling every button before measuring the rail.
  rail.style.maxHeight = `${ticks.length * SLOT}px`
  let pitch = 0
  let scale = 0
  let pivot: number | null = null
  let focusedIndex: number | null = null
  let pointerY: number | null = null
  let frame = 0

  const paint = (release = false) => {
    const first = pitch / 2
    const last = pitch * ticks.length - first
    const center = focusedIndex === null ? pivot : (focusedIndex + .5) * pitch
    const magnified = center !== null && pitch > 0 && pitch < SLOT
    const above = magnified ? lensSide(center - first, pitch) : null
    const below = magnified ? lensSide(last - center, pitch) : null
    const position = (index: number) => {
      const rest = (index + .5) * pitch
      if (center === null || !above || !below || index === 0 || index === ticks.length - 1) return rest
      return rest < center ? center - above(center - rest) : center + below(rest - center)
    }

    rail.toggleAttribute('data-releasing', release)
    // Keep explicit positions for lens transitions and fractional zoom,
    // where converting scaled units back to CSS can move a hit box.
    if (!magnified && !release && ticks.length >= GRID_MIN_TICKS && (scale === 1 || scale === 2)) {
      placeEvenTicks(rail, ticks, pitch, scale)
      onLayout()
      return
    }
    rail.style.display = ''
    rail.style.contain = ''
    rail.style.gridTemplateRows = ''
    let start = 0
    let mark = first
    for (let i = 0; i < ticks.length; i++) {
      const next = position(i + 1)
      const end = i === ticks.length - 1 ? pitch * ticks.length : (mark + next) / 2
      const { style } = ticks[i]!
      style.top = `${start}px`
      style.height = `${end - start}px`
      style.setProperty('--outline-mark-y', `${mark - start}px`)
      start = end
      mark = next
    }
    if (!release) onLayout()
  }

  const move = (box: DOMRect) => {
    if (pointerY === null || pitch === 0 || pitch === SLOT) return
    const y = Math.max(0, Math.min(pointerY - box.top, box.height))
    const rest = (Math.min(ticks.length - 1, Math.floor(y / pitch)) + .5) * pitch
    // Let the pointer travel across the expanded buttons before moving the
    // lens. Following every pixel would compress each target back to its idle
    // pitch as soon as the pointer tried to reach the adjacent button.
    const next = pivot === null ? rest : Math.max(y - POINTER_RADIUS, Math.min(pivot, y + POINTER_RADIUS))
    const center = Math.max(pitch / 2, Math.min(next, box.height - pitch / 2))
    if (center === pivot && focusedIndex === null) return
    pivot = center
    focusedIndex = null
    paint()
  }

  const resize = () => {
    const box = rail.getBoundingClientRect()
    const next = Math.min(SLOT, box.height / ticks.length)
    if (pitch === next && scale === window.devicePixelRatio) return
    pitch = next
    scale = window.devicePixelRatio
    pivot = null
    rail.toggleAttribute('data-dense', pitch < 4)
    if (pointerY !== null && pitch > 0 && pitch < SLOT) move(box)
    else paint()
  }
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resize)
  observer?.observe(rail)
  // Moving between displays can change the scale with no CSS size change.
  const resolutions = ticks.length >= GRID_MIN_TICKS && window.matchMedia
    ? [window.matchMedia('(resolution: 1dppx)'), window.matchMedia('(resolution: 2dppx)')]
    : []
  for (const query of resolutions) query.addEventListener('change', resize)
  resize()

  return {
    pointerAt(clientY: number) {
      if (pitch === SLOT || (pointerY === clientY && focusedIndex === null)) return
      pointerY = clientY
      if (frame !== 0) return
      frame = requestAnimationFrame(() => {
        frame = 0
        move(rail.getBoundingClientRect())
      })
    },
    focus(index: number) {
      pointerY = pivot = null
      if (focusedIndex === index) return
      focusedIndex = index
      if (pitch < SLOT) paint()
    },
    release() {
      pointerY = null
      if (pivot === null && focusedIndex === null) return
      pivot = focusedIndex = null
      if (pitch < SLOT) paint(true)
    },
    dispose() {
      for (const query of resolutions) query.removeEventListener('change', resize)
      observer?.disconnect()
      if (frame !== 0) cancelAnimationFrame(frame)
    },
  }
}
