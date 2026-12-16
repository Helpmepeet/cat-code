import { MAX_WORKSPACE_OBSERVATION_BYTES, parseSavedWorkspaceMetadata, parseWorkspaceObservationRequest } from '../shared/workspaceObservation.js'
import { scanForSecrets } from '../shared/secretGuard.js'
import { bootstrapWorkerEngine, emitWorkerRecord, runDisposableWorker } from './workerRuntime.js'

process.env.CLAUDE_CODE_SIMPLE = '1'

async function main(): Promise<void> {
  const input = await Bun.stdin.text()
  if (Buffer.byteLength(input) > MAX_WORKSPACE_OBSERVATION_BYTES) throw new Error('Workspace request exceeds limit')
  const request = parseWorkspaceObservationRequest(JSON.parse(input))
  if (!request) throw new Error('Invalid workspace observation request')
  await bootstrapWorkerEngine()
  const { getLastSessionLog } = await import('../../src/utils/sessionStorage.js')
  const log = await getLastSessionLog(request.engineSessionId as `${string}-${string}-${string}-${string}-${string}`)
  if (!log) throw new Error('Conversation metadata is unavailable')
  const { worktreePath, borrowed } = log.worktreeSession ?? {}
  const lastWorkingBranch = log.gitBranch === 'HEAD' ? null : log.gitBranch
  const metadata = parseSavedWorkspaceMetadata({ worktreePath, borrowed, lastWorkingBranch })
  if (!metadata || !scanForSecrets(metadata).ok) throw new Error('Invalid saved workspace metadata')
  await emitWorkerRecord(metadata, MAX_WORKSPACE_OBSERVATION_BYTES, 'workspace observation')
  process.exit(0)
}

runDisposableWorker('workspace-observation-worker', main)
