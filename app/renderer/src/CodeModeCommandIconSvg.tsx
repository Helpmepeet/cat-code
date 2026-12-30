import { useId, type ReactElement } from 'react'
import type { CodeModeCommandIconIntent, CodeModeCommandKind, CodeModeCommandPairKey } from './codeModeCommandIcon.js'

const round = (value: number) => Math.round(value * 100) / 100
const point = (x: number, y: number) => `${round(x)} ${round(y)}`
const path = (d: string, strokeWidth?: number) => <path d={d} strokeWidth={strokeWidth} />
const ring = (cx: number, cy: number, r: number) => <circle cx={round(cx)} cy={round(cy)} r={round(r)} />

function chevron(x: number, y: number, h: number) {
  return path(`M${point(x, y)} ${point(x + h * 0.52, y + h / 2)} ${point(x, y + h)}`)
}

function prompt(x: number, y: number, h: number, gap: number, w: number) {
  return <>{chevron(x, y, h)}{path(`M${point(x + h * 0.52 + gap, y + h)}h${round(w)}`)}</>
}

function lens(cx: number, cy: number, r: number, hx: number, hy: number) {
  const dx = hx - cx, dy = hy - cy
  const d = Math.hypot(dx, dy)
  return <>{ring(cx, cy, r)}{path(`M${point(cx + dx / d * r, cy + dy / d * r)} ${point(hx, hy)}`)}</>
}

function doc(x: number, y: number, w: number, h: number, cut: number) {
  return path(`M${point(x, y)}H${round(x + w - cut)}L${point(x + w, y + cut)}V${round(y + h)}H${round(x)}Z`)
}

function lines(x: number, y: number, gap: number, widths: readonly number[]) {
  return widths.map((w, i) => <path key={i} d={`M${point(x, y + i * gap)}h${round(w)}`} />)
}

function flask(cx: number, top: number, bottom: number, nh: number, bh: number, liquid?: number) {
  const sh = top + (bottom - top) * 0.31
  const hw = liquid === undefined ? 0 : nh + (liquid - sh) / (bottom - sh) * (bh - nh)
  return <>
    {path(`M${point(cx - nh - 0.85, top)}h${round(2 * nh + 1.7)}`)}
    {path(`M${point(cx - nh, top)}V${round(sh)}L${point(cx - bh, bottom)}H${round(cx + bh)}L${point(cx + nh, sh)}V${round(top)}`)}
    {liquid !== undefined && path(`M${point(cx - hw + 0.25, liquid)}H${round(cx + hw - 0.25)}`)}
  </>
}

function globe(cx: number, cy: number, r: number, rx: number, innerStroke: number) {
  return <>
    {ring(cx, cy, r)}
    <ellipse cx={cx} cy={cy} rx={rx} ry={r} strokeWidth={innerStroke} />
    {path(`M${point(cx - r, cy)}H${round(cx + r)}`, innerStroke)}
  </>
}

function branch({ tx = 4.3, top = 3.2, bot = 12.8, nr = 1.55, bx = 11.7, by = 4.6, jy = 9.3 } = {}) {
  return <>
    {ring(tx, top, nr)}{ring(tx, bot, nr)}
    {path(`M${point(tx, top + nr)}V${round(bot - nr)}`)}
    {ring(bx, by, nr)}
    {by > jy
      ? path(`M${point(tx, jy)}C${point(tx + 2.4, jy)} ${point(bx, jy + 0.6)} ${point(bx, by - nr)}`)
      : path(`M${point(bx, by + nr)}C${point(bx, jy - 0.4)} ${point(bx - 2.3, jy)} ${point(tx, jy)}`)}
  </>
}

function pen(tx: number, ty: number, len: number, w: number, band = false) {
  const ux = Math.cos(-Math.PI / 4), uy = Math.sin(-Math.PI / 4)
  const nx = -uy * w, ny = ux * w
  const cx = tx + ux * w * 1.7, cy = ty + uy * w * 1.7
  const bx = tx + ux * len, by = ty + uy * len
  let d = `M${point(tx, ty)}L${point(cx + nx, cy + ny)}L${point(bx + nx, by + ny)}L${point(bx - nx, by - ny)}L${point(cx - nx, cy - ny)}Z`
  if (band) {
    const mx = bx - ux * w * 1.65, my = by - uy * w * 1.65
    d += `M${point(mx + nx, my + ny)}L${point(mx - nx, my - ny)}`
  }
  return path(d)
}

function gitBadge(knockout = false) {
  const dot = (cx: number, cy: number) => <circle cx={cx} cy={cy} r="1.3"
    fill={knockout ? undefined : 'currentColor'} stroke={knockout ? undefined : 'none'} />
  return <>
    {dot(9.45, 8.75)}{dot(9.45, 14.65)}{dot(14.55, 10.15)}
    {path('M9.45 9.8v3.85M14.55 11.05c0 1.85-1.55 2.25-5.1 2.25', 1.35)}
  </>
}

const SCRIPT = <>
  {path('M2.2 4.1h11.2M2.2 8h5.8M2.2 11.9h4.6')}
  <path d="M10.4 7.0 14.2 9.65 10.4 12.3Z" fill="currentColor" strokeWidth="1.1" />
</>

const PURE: Record<CodeModeCommandKind, ReactElement> = {
  bash: prompt(2.8, 4.2, 7.6, 2.1, 4.7),
  search: lens(7, 7, 4.4, 13.6, 13.6),
  read: <>{doc(2.75, 1.5, 10.5, 13, 3.2)}{lines(5.25, 7.6, 2.9, [5.5, 3.8])}</>,
  edit: pen(2.6, 13.4, 13.3, 1.8, true),
  git: branch(),
  test: flask(8, 2.2, 13.8, 1.5, 5.25, 10),
  web: globe(8, 8, 5.75, 2.5, 1.35),
}

const HOST = {
  read: <>{doc(1.9, 1.3, 10.2, 12.7, 2.9)}{lines(4.3, 6.8, 2.7, [4.3, 2.9])}</>,
  git: branch({ tx: 3.6, top: 2.9, bot: 12.8, nr: 1.5, bx: 10.6, by: 3.7, jy: 8.6 }),
  web: globe(6.8, 6.8, 5.25, 2.25, 1.3),
  test: flask(6.65, 2, 13.3, 1.35, 4.85, 9.7),
}

const BADGE = {
  bash: prompt(9, 10, 4.7, 1.15, 2.45),
  search: lens(11, 11, 2.55, 14.65, 14.65),
  edit: pen(7.1, 8.9, 9.6, 1.55),
  test: flask(11.75, 8.75, 14.9, 0.95, 3.25),
  web: globe(11.45, 11.45, 3.55, 1.5, 1.15),
}

type Pair = {
  host: ReactElement
  badge: ReactElement
  knockout?: { shape: ReactElement; width: number }
}

function overlap(host: ReactElement, badge: ReactElement): Pair {
  return { host, badge, knockout: { shape: badge, width: 3.8 } }
}

const PAIRS: Record<CodeModeCommandPairKey, Pair> = {
  'bash+edit': overlap(<><rect x="1.6" y="2.8" width="10.8" height="11.4" rx="1.8" />{chevron(3.9, 6.3, 4.4)}</>, BADGE.edit),
  'bash+git': overlap(HOST.git, BADGE.bash),
  'bash+read': overlap(HOST.read, BADGE.bash),
  'bash+search': { host: lens(7, 7, 4.9, 13.8, 13.8), badge: chevron(5.55, 4.75, 4.5) },
  'bash+test': overlap(HOST.test, BADGE.bash),
  'bash+web': overlap(HOST.web, BADGE.bash),
  'edit+git': overlap(branch({ tx: 3.3, top: 2.9, bot: 13.1, nr: 1.45, bx: 10.8, by: 12.8, jy: 8.6 }), pen(7.3, 7.9, 9.1, 1.55)),
  'edit+read': overlap(<>{doc(1.75, 2.1, 10.6, 12.4, 2.9)}{lines(4.2, 10.3, 2.5, [3.6])}</>, BADGE.edit),
  'edit+search': overlap(lens(6.35, 7.25, 3.85, 1.25, 12.35), BADGE.edit),
  'edit+test': overlap(flask(6.4, 2.5, 14, 1.35, 4.95, 10.7), BADGE.edit),
  'edit+web': overlap(globe(6.6, 9.1, 5.2, 2.2, 1.25), BADGE.edit),
  'git+read': { host: HOST.read, badge: gitBadge(), knockout: { shape: gitBadge(true), width: 2.5 } },
  'git+search': overlap(HOST.git, BADGE.search),
  'git+test': overlap(HOST.git, BADGE.test),
  'git+web': overlap(HOST.git, BADGE.web),
  'read+search': overlap(HOST.read, BADGE.search),
  'read+test': overlap(HOST.read, BADGE.test),
  'read+web': overlap(HOST.read, BADGE.web),
  'search+test': overlap(HOST.test, BADGE.search),
  'search+web': overlap(HOST.web, BADGE.search),
  'test+web': overlap(HOST.web, BADGE.test),
}

/** Which of a pair's two kinds is the larger shape. */
const HOST_ORDER: readonly CodeModeCommandKind[] = ['read', 'git', 'web', 'test', 'search', 'bash']

/** `data-kind` names what each part stands for, so a surface may colour the parts separately. */
function PairMark({ pair: { host, badge, knockout }, kinds }: { pair: Pair; kinds: readonly CodeModeCommandKind[] }) {
  const hostKind = HOST_ORDER.find(kind => kinds.includes(kind))
  const id = useId()
  return <>
    {knockout && <defs>
      <mask id={id} maskUnits="userSpaceOnUse" x="0" y="0" width="16" height="16">
        <rect width="16" height="16" fill="white" stroke="none" />
        <g fill="black" stroke="black" strokeWidth={knockout.width}>{knockout.shape}</g>
      </mask>
    </defs>}
    <g data-kind={hostKind} mask={knockout ? `url(#${id})` : undefined}>{host}</g>
    <g data-kind={kinds.find(kind => kind !== hostKind)}>{badge}</g>
  </>
}

function pipeline(spots: readonly (readonly [number, number])[], kinds: readonly CodeModeCommandKind[]) {
  return <>
    <g data-kind="link" opacity="0.58" strokeWidth="1.35">{spots.slice(1).map(([x1, y1], i) => {
      const [x0, y0] = spots[i]!
      const length = Math.hypot(x1 - x0, y1 - y0)
      const dx = (x1 - x0) / length * 2.35, dy = (y1 - y0) / length * 2.35
      return <path key={i} d={`M${point(x0 + dx, y0 + dy)}L${point(x1 - dx, y1 - dy)}`} />
    })}</g>
    {spots.map(([x, y], i) => <circle key={`${x},${y}`} data-kind={kinds[i]} cx={x} cy={y} r="2.15" fill="currentColor" stroke="none" />)}
  </>
}

const PIPELINE_THREE = [[3, 12.1], [8, 3.4], [13, 12.1]] as const
const PIPELINE_FOUR = [[3.3, 3.5], [12.7, 3.5], [3.3, 12.5], [12.7, 12.5]] as const

function geometry({ key, kinds }: CodeModeCommandIconIntent) {
  switch (key) {
    case 'script': return SCRIPT
    case 'pipeline': return pipeline(kinds.length === 3 ? PIPELINE_THREE : PIPELINE_FOUR, kinds)
    case 'bash': case 'edit': case 'git': case 'read': case 'search': case 'test': case 'web': return PURE[key]
    default: return <PairMark pair={PAIRS[key]} kinds={kinds} />
  }
}

export function CodeModeCommandIcon({ icon, size }: { icon: CodeModeCommandIconIntent; size: number }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {geometry(icon)}
  </svg>
}
