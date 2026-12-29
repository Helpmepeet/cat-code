import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { basename } from 'node:path'
import { executionTargets, instrumentExecutions, transcriptMode } from './streaming-benchmark-instrumentation.js'

const here = dirname(fileURLToPath(import.meta.url))
const appRoot = resolve(here, '..')
const appSource = resolve(appRoot, 'renderer/src/App.tsx')
const rawLogSource = resolve(appRoot, 'renderer/src/rawMessageLog.ts')
const observerImport = `import { useLayoutEffect as benchmarkUseLayoutEffect } from 'react'\nimport { benchmarkObserveBatch, benchmarkObserveCommit, benchmarkWrapRawReducer } from '../../scripts/streaming-benchmark-observer.js'\n`

function checkAnchors(source: string, name: string, anchors: readonly string[]): void {
  for (const anchor of anchors) {
    if (source.split(anchor).length !== 2) throw new Error(`${name} benchmark anchor drifted: ${anchor.slice(0, 48)}`)
  }
}

function instrumentRawLog(source: string): string {
  const status = `if (next && next !== session) updated.set(sessionId, next)`
  const unknownSession = `if (!session) continue`
  const append = `appendBatchMessage(session, draft, frame.event.message, frame.replay === true, indexReplay, limits)`
  checkAnchors(source, 'rawMessageLog.ts', [status, unknownSession, append])
  return `import { benchmarkObserveRawFrame } from '../../scripts/streaming-benchmark-observer.js'\n` + source
    .replace(status, `${status}\n      benchmarkObserveRawFrame(frame, next !== undefined && next !== session)`)
    .replace(unknownSession, `if (!session) { benchmarkObserveRawFrame(frame, false); continue }`)
    .replace(append, `benchmarkObserveRawFrame(frame, ${append})`)
}

export function streamingBenchmarkTransform(): Plugin {
  return {
    name: 'catcode-streaming-benchmark-observer',
    enforce: 'pre',
    transform(source, id) {
      const path = id.split('?')[0]!
      if (!path.startsWith(resolve(appRoot, 'renderer/src') + '/')) return null
      if (path === rawLogSource) return { code: instrumentRawLog(source), map: null }
      if (path !== appSource) return executionTargets[basename(path)] ? { code: instrumentExecutions(source, basename(path)), map: null } : null
      const rawReducer = `  const [state, dispatch] = useReducer(\n    reduceRawMessageLog,\n    undefined,\n    createRawMessageLogState,\n  )`
      const subscription = `    const unsubscribe = subscribeToServerFrames(bridge, frames => {`
      const anchors = [
        `import {\n  useCallback,\n  useEffect,`,
        `export function App() {`,
        rawReducer,
        subscription,
      ]
      checkAnchors(source, 'App.tsx', anchors)
      let transformed = observerImport + source
      transformed = transformed.replace(
        rawReducer,
        `${rawReducer.replace('reduceRawMessageLog', 'benchmarkRawReducer')}\n  useBenchmarkRawCommit(state)`,
      )
      transformed = transformed.replace(`export function App() {`, `const benchmarkRawReducer = benchmarkWrapRawReducer(reduceRawMessageLog)\nfunction useBenchmarkRawCommit(state: unknown) { benchmarkUseLayoutEffect(() => { benchmarkObserveCommit(performance.now(), state) }, [state]) }\n\nexport function App() {`)
      transformed = transformed.replace(
        subscription,
        `${subscription}\n      benchmarkObserveBatch(frames)`,
      )
      const mode = transcriptMode(process.env.CATCODE_STREAMING_BENCHMARK_TRANSCRIPT_MODE)
      transformed = `localStorage.setItem('catcode.transcriptMode.v1', JSON.stringify({ version: 1, mode: '${mode}' }))\n` + instrumentExecutions(transformed, 'App.tsx')
      return { code: transformed, map: null }
    },
  }
}

const outDir = process.env.CATCODE_STREAMING_BENCHMARK_RENDERER_OUT ?? resolve(appRoot, '.streaming-benchmark-output-must-be-overridden')

export default defineConfig({
  root: resolve(appRoot, 'renderer'),
  base: './',
  plugins: [streamingBenchmarkTransform(), react(), tailwindcss()],
  build: { outDir, emptyOutDir: true },
})
