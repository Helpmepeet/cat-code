// Bun reads mimalloc settings at process startup. Remove only our default
// before initializing anything that can launch a tool or MCP server.
if (process.env.CATCODE_SIDECAR_PURGE_DEFAULT === '1' && process.env.MIMALLOC_PURGE_DELAY === '0') {
  delete process.env.MIMALLOC_PURGE_DELAY
}
delete process.env.CATCODE_SIDECAR_PURGE_DEFAULT

export {}
