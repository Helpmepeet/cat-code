import type { ReactNode } from 'react'
import type { FocusedToolIconName } from './focusedToolIconName.js'

const ICONS: Readonly<Record<FocusedToolIconName, { tone: string; art: ReactNode }>> = {
  web: { tone: 'web', art: <><circle cx="8" cy="8" r="6"/><path d="M2 8h12M8 2c3.4 3.25 3.4 8.75 0 12-3.4-3.25-3.4-8.75 0-12Z"/></> },
  webPage: { tone: 'web', art: <><path d="M3 1.5h7L13 4.5v10H3Z"/><path d="M5.5 7.5h5M5.5 10.5h3.5"/></> },
  peers: { tone: 'peer', art: <><path d="M5.5 4h8M5.5 8h8M5.5 12h8"/><path d="M2.4 4h.1M2.4 8h.1M2.4 12h.1" strokeWidth="2"/></> },
  peerRead: { tone: 'peer', art: <><path d="M3 1.5h7L13 4.5v10H3Z"/><path d="M5.5 7.5h5M5.5 10.5h3.5"/></> },
  peerStart: { tone: 'peer', art: <><path d="M2 3.2h12v8H7.2L4 13.8v-2.6H2Z"/><path d="M8 5v4M6 7h4"/></> },
  notice: { tone: 'peer', art: <><path d="M3.5 14V2.2M3.5 2.8h8.7l-2 3 2 3H3.5"/></> },
  mail: { tone: 'mail', art: <><rect x="1.8" y="3" width="12.4" height="10" rx="1.4"/><path d="m2.2 4 5.8 4.8L13.8 4"/></> },
  calendar: { tone: 'mail', art: <><rect x="2" y="3" width="12" height="11" rx="1.4"/><path d="M2 6.5h12M5.2 1.6v2.6M10.8 1.6v2.6"/></> },
  skill: { tone: 'skill', art: <><path d="M3 2h8.5A1.5 1.5 0 0 1 13 3.5v10.5H4.5A1.5 1.5 0 0 1 3 12.5Z"/><path d="M3 12.4c0-.8.7-1.4 1.5-1.4H13"/></> },
  tools: { tone: 'skill', art: <><path d="M5.5 1.8v3.4M10.5 1.8v3.4M3.6 5.2h8.8v2.4a4.4 4.4 0 0 1-8.8 0ZM8 12v2.4"/></> },
  question: { tone: 'accent', art: <><circle cx="8" cy="8" r="6.2"/><path d="M6.2 6.3c.2-2.3 3.7-2.2 3.7 0 0 1.3-1.9 1.4-1.9 2.8M8 11.5v.1"/></> },
  todo: { tone: 'command', art: <><path d="m2 4 1.2 1.2L5.4 3M2 11l1.2 1.2L5.4 10M8 4.2h6M8 11.2h6"/></> },
  image: { tone: 'image', art: <><rect x="1.8" y="2.6" width="12.4" height="10.8" rx="1.4"/><circle cx="5.4" cy="6" r="1.2"/><path d="m2.2 12 3.6-3.4 2.4 2.2 2.6-2.8 3.2 3.2"/></> },
  computer: { tone: 'computer', art: <><rect x="1.6" y="2.4" width="12.8" height="8.8" rx="1.4"/><path d="M5.5 14h5M8 11.4V14"/><path d="m6.6 4.6 4 2.4-1.8.4-.9 1.6Z" fill="currentColor" strokeWidth=".9"/></> },
  wait: { tone: 'command', art: <><circle cx="8" cy="8" r="6"/><path d="M8 4.7V8l2.3 1.4"/></> },
  stop: { tone: 'command', art: <><circle cx="8" cy="8" r="6"/><rect x="5.9" y="5.9" width="4.2" height="4.2" fill="currentColor" stroke="none"/></> },
  goal: { tone: 'peer', art: <><circle cx="8" cy="8" r="6"/><circle cx="8" cy="8" r="2.8"/><path d="M8 8h.01" strokeWidth="2"/></> },
  project: { tone: 'read', art: <><path d="M2 3.5h4.2l1.5 1.8H14v7.2H2Z"/><path d="M6.5 9h4M9 7.3 10.7 9 9 10.7"/></> },
  report: { tone: 'warn', art: <><path d="M8 1.9 14.4 13.4H1.6Z"/><path d="M8 6.2v3.5M8 11.6v.1"/></> },
  notebook: { tone: 'accent', art: <><rect x="3" y="1.8" width="10.5" height="12.4" rx="1.2"/><path d="M1.6 4.8h2.6M1.6 8h2.6M1.6 11.2h2.6M7 5h3.8"/></> },
  symbols: { tone: 'read', art: <><path d="M5.5 3 1.8 8l3.7 5M10.5 3l3.7 5-3.7 5"/></> },
  plan: { tone: 'read', art: <><path d="m1.8 3.6 4-1.5 4.4 1.7 4-1.5v10.1l-4 1.5-4.4-1.7-4 1.5ZM5.8 2.1v10.1M10.2 3.8v10.1"/></> },
  browser: { tone: 'browser', art: <><rect x="1.8" y="2.6" width="12.4" height="10.8" rx="1.8"/><path d="M1.8 5.8h12.4"/><path d="m7 7.6 4 2.6-1.9.4-.9 1.7Z" fill="currentColor" strokeWidth="1"/></> },
}

export function FocusedToolIcon({ name }: { name: FocusedToolIconName }) {
  const { tone, art } = ICONS[name]
  return <svg className="focused-tool-icon" data-tone={tone} width="17" height="17" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{art}</svg>
}
