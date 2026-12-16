import { createContext } from 'react'
import { readViewPreference, writeViewPreference, type ViewPreferenceStorage } from './viewPreference.js'

export const WORKER_PORTRAIT_LOOKS = ['coats', 'ink'] as const
export type WorkerPortraitLook = (typeof WORKER_PORTRAIT_LOOKS)[number]
export const DEFAULT_WORKER_PORTRAIT_LOOK: WorkerPortraitLook = 'coats'
export const WORKER_PORTRAIT_LOOK_LABELS: Record<WorkerPortraitLook, string> = { coats: 'Coats', ink: 'Ink' }
const STORAGE_KEY = 'catcode.workerPortraitLook.v1'

type WorkerPortraitPreference = { look: WorkerPortraitLook; setLook: (look: WorkerPortraitLook) => void }
export const WorkerPortraitContext = createContext<WorkerPortraitPreference>({
  look: DEFAULT_WORKER_PORTRAIT_LOOK,
  setLook: () => {},
})

export function readWorkerPortraitLook(storage: ViewPreferenceStorage | null): WorkerPortraitLook | null {
  return readViewPreference(storage, STORAGE_KEY, 'look', value => value === 'coats' || value === 'ink' ? value : null)
}

export function writeWorkerPortraitLook(storage: ViewPreferenceStorage | null, look: WorkerPortraitLook): void {
  writeViewPreference(storage, STORAGE_KEY, 'look', look)
}

export const WORKER_PORTRAITS = [
  'pip', 'maple', 'fig', 'miso', 'sprout',
  'cool-hush', 'cool-iris', 'cool-kite', 'cool-nova',
  'cool-orbit', 'cool-polar', 'cool-pool', 'cool-rain',
  'cool-reef', 'cool-skip', 'cool-sprig', 'cool-tide',
  'express-bristle', 'express-doze', 'express-echo', 'express-giggle',
  'express-maple', 'express-marmot', 'express-pickle', 'express-plum',
  'express-pudding', 'express-swoon', 'express-swoop', 'express-tippy',
  'patch-atlas', 'patch-cloud', 'patch-dapper', 'patch-gust',
  'patch-lightning', 'patch-mochi', 'patch-peach', 'patch-pip',
  'patch-sealpoint', 'patch-skipper', 'patch-sorrel', 'patch-tuxedo',
  'warm-apricot', 'warm-biscuit', 'warm-chili', 'warm-cinnamon',
  'warm-ember', 'warm-honey', 'warm-lynx', 'warm-maple',
  'warm-marigold', 'warm-saffron', 'warm-toffee', 'warm-truffle',
] as const
export type WorkerPortrait = (typeof WORKER_PORTRAITS)[number]

const urls = new Map<string, string>()
export function workerPortraitUrl(portrait: WorkerPortrait, look: WorkerPortraitLook): string {
  const key = `${portrait}-${look}`
  const cached = urls.get(key)
  if (cached !== undefined) return cached
  const url = new URL(`./assets/worker-portraits/${key}.svg?no-inline`, import.meta.url).href
  urls.set(key, url)
  return url
}
