import type { ReactNode } from 'react'
import { Glyph } from './SessionActionIcons.js'
import type { SettingsCategoryId } from './settingsScope.js'
import './settingsCategoryIcon.css'

const GLYPH: Record<SettingsCategoryId, ReactNode> = {
  general: <><path d="M4 8h9M19 8h1M4 16h1M11 16h9" /><circle cx="16" cy="8" r="2.6" /><circle cx="8" cy="16" r="2.6" /></>,
  appearance: <><circle cx="12" cy="12" r="8.5" /><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" /></>,
  model: <path d="M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2z" />,
  permissions: <><path d="M12 3l7.5 3v5.2c0 4.6-3.2 8-7.5 9.8-4.3-1.8-7.5-5.2-7.5-9.800V6z" /><path d="M8.8 12l2.2 2.2 4.2-4.4" /></>,
  privacy: <><ellipse cx="12" cy="6" rx="7.5" ry="3" /><path d="M4.5 6v12c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3V6M4.5 12c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3" /></>,
  memory: <path d="M5 17.500V6a2.5 2.5 0 0 1 2.5-2.500H19v17H7.500a2.5 2.5 0 0 1 0-5H19" />,
  agents: <><rect x="4" y="8" width="16" height="12" rx="3" /><path d="M12 8V4M9 13.500v1M15 13.500v1" /></>,
  skills: <path d="M13 3L5 13.500h6L10 21l9-11h-6.500z" />,
  plugins: <path d="M9 3v5M15 3v5M6 8h12v3.500a6 6 0 0 1-12 0zM12 17.500V21" />,
  mcp: <><rect x="4" y="4" width="16" height="6.5" rx="2" /><rect x="4" y="13.5" width="16" height="6.5" rx="2" /><path d="M8 7.300v.01M8 16.800v.01" /></>,
  hooks: <path d="M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.300l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.700l1-1" />,
  remote: <path d="M4 10.500a11.5 11.5 0 0 1 16 0M7.5 14.300a6.5 6.5 0 0 1 9 0M12 18.500v.01" />,
  diagnostics: <path d="M3 12h4l3-7 4.5 14 2.5-7h4" />,
  policy: <><path d="M6 3h8.500L19 7.500V21H6z" /><path d="M9.5 12h6M9.5 16h6" /></>,
}

/** The colored tile that identifies a Settings page in the navigation. */
export function SettingsCategoryIcon({ category }: { category: SettingsCategoryId }) {
  return <span aria-hidden className="settings-category-icon" data-category={category}><Glyph size={13} strokeWidth="2">{GLYPH[category]}</Glyph></span>
}
