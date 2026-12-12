import { codexNamespacedToolName } from './codexToolName.js'

export const CLOCK_TIME = codexNamespacedToolName('clock', 'curr_time')
export const CLOCK_SLEEP = codexNamespacedToolName('clock', 'sleep')

export function isPersistentClockTool(name: string): boolean {
  return name === CLOCK_TIME || name === CLOCK_SLEEP
}
