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

const urls = new Map<WorkerPortrait, string>()
export function workerPortraitUrl(portrait: WorkerPortrait): string {
  const cached = urls.get(portrait)
  if (cached !== undefined) return cached
  const url = new URL(`./assets/worker-portraits/${portrait}-coats.svg?no-inline`, import.meta.url).href
  urls.set(portrait, url)
  return url
}
