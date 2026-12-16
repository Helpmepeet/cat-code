import { useMemo, type ReactNode } from 'react'
import { useViewPreference, type ViewPreferenceStorage } from './viewPreference.js'
import {
  DEFAULT_WORKER_PORTRAIT_LOOK,
  readWorkerPortraitLook,
  WorkerPortraitContext,
  writeWorkerPortraitLook,
} from './workerPortraits.js'

export function WorkerPortraitProvider({ children, storage }: {
  children: ReactNode
  storage?: ViewPreferenceStorage | null
}) {
  const [look, setLook] = useViewPreference(
    storage,
    readWorkerPortraitLook,
    writeWorkerPortraitLook,
    DEFAULT_WORKER_PORTRAIT_LOOK,
  )
  const value = useMemo(() => ({ look, setLook }), [look, setLook])
  return <WorkerPortraitContext.Provider value={value}>{children}</WorkerPortraitContext.Provider>
}
