export function sidecarEnvironment(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...overrides }
  delete env.CATCODE_SIDECAR_PURGE_DEFAULT
  // Release unused allocator pages promptly in sessions and disposable workers.
  if (process.platform === 'darwin' && env.MIMALLOC_PURGE_DELAY === undefined) {
    env.MIMALLOC_PURGE_DELAY = '0'
    env.CATCODE_SIDECAR_PURGE_DEFAULT = '1'
  }
  return env
}
