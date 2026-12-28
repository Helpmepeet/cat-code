import { realpath, stat, readFile } from 'node:fs/promises'
import { dirname, relative, isAbsolute, resolve, extname, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const BROWSER_LOCAL_SCHEME = 'cat-browser-local'
export type BrowserLinkDestination = { url: string; partsOmitted: boolean }
export type BrowserPanePolicyDependencies = { folders: (id: string) => readonly string[] | null; devOrigin: string | null }
function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(hostname)
}
function contains(root: string, file: string): boolean {
  const rel = relative(root, file)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)
}
export class BrowserPanePolicy {
  private directories = new Map<string, Map<string, string>>()
  constructor(private readonly deps: BrowserPanePolicyDependencies) {}
  loopback(value: string): boolean {
    try {
      const url = new URL(value)
      const dev = this.deps.devOrigin ? new URL(this.deps.devOrigin) : null
      // Host aliases can reach the same dev listener, so its port is reserved across loopback.
      const isDev = dev && url.protocol === dev.protocol && url.port === dev.port &&
        (url.hostname === dev.hostname || isLoopbackHost(dev.hostname))
      return url.protocol === 'http:' && !url.username && !url.password &&
        isLoopbackHost(url.hostname) && !isDev
    } catch { return false }
  }
  loopbackOrigin(value: string): string | undefined {
    return this.loopback(value) ? new URL(value).origin : undefined
  }
  private async authorized(id: string, path: string): Promise<boolean> {
    const folders = this.deps.folders(id)
    if (!folders) return false
    for (const folder of folders) {
      try { if (contains(await realpath(folder), path)) return true } catch { /* A removed folder grants nothing. */ }
    }
    return false
  }
  async navigate(id: string, target: string): Promise<string> {
    if (this.loopback(target)) return new URL(target).href
    if (target.startsWith(`${BROWSER_LOCAL_SCHEME}://`)) {
      if ((await this.resolveLocal(id, target)) === null) throw new Error('Local document is not allowed')
      return new URL(target).href
    }
    const fileUrl = /^file:\/\/(?:localhost)?\//i.test(target) ? new URL(target) : undefined
    const filePath = fileUrl ? fileURLToPath(fileUrl) : target
    if (!isAbsolute(filePath)) throw new Error('Only loopback HTTP, absolute local paths, or local file URLs are allowed')
    const path = await realpath(filePath)
    if (!await this.authorized(id, path) || !(await stat(path)).isFile()) throw new Error('Local document is outside the session folders')
    const dir = dirname(path)
    const host = createHash('sha256').update(dir).digest('hex')
    let origins = this.directories.get(id)
    if (!origins) this.directories.set(id, origins = new Map())
    origins.set(host, dir)
    return `${BROWSER_LOCAL_SCHEME}://${host}/${encodeURIComponent(relative(dir, path))}${fileUrl?.search ?? ''}${fileUrl?.hash ?? ''}`
  }
  private async resolveLocal(id: string, value: string): Promise<string | null> {
    try {
      const url = new URL(value)
      if (url.protocol !== `${BROWSER_LOCAL_SCHEME}:` || url.username || url.password || url.port) return null
      const dir = this.directories.get(id)?.get(url.hostname)
      if (!dir) return null
      const path = await realpath(resolve(dir, `.${decodeURIComponent(url.pathname)}`))
      return contains(dir, path) && await this.authorized(id, path) && (await stat(path)).isFile() ? path : null
    } catch { return null }
  }
  /** Revalidates canonical containment before exposing a local document externally. */
  localPath(id: string, url: string): Promise<string | null> { return this.resolveLocal(id, url) }
  async displayUrl(id: string, url: string): Promise<string> { return await this.localPath(id, url) ?? url }
  allowRequest(id: string, target: string, source: string, navigationTarget?: string): boolean {
    try {
      const url = new URL(target)
      const local = url.protocol === `${BROWSER_LOCAL_SCHEME}:` && !!this.directories.get(id)?.has(url.hostname)
      // Main supplies this only for top-level navigation. Requests omit fragments.
      if (navigationTarget && (target === navigationTarget ||
        local && target === navigationTarget.split('#', 1)[0] ||
        this.loopback(navigationTarget) && this.loopback(target))) source = ''
      if (source.startsWith(`${BROWSER_LOCAL_SCHEME}:`)) return local && new URL(source).host === url.host
      return local || this.loopback(target)
    } catch { return false }
  }
  /** A read-only destination hint, not an authorization to navigate. */
  async readLinkDestination(id: string, value: string, source: string): Promise<BrowserLinkDestination | undefined> {
    if (value.length > 8192) return
    try {
      const url = new URL(value)
      if (url.username || url.password) return
      const full = url.href
      url.search = ''
      url.hash = ''
      const target = url.href
      // Use the policy for page-initiated requests, without the explicit navigation exception.
      if (target.length > 1024 || !this.allowRequest(id, target, source)) return
      if (url.protocol === `${BROWSER_LOCAL_SCHEME}:` && !await this.resolveLocal(id, target)) return
      return { url: target, partsOmitted: target !== full }
    } catch { return undefined }
  }
  async respond(id: string, url: string): Promise<Response> {
    const path = await this.resolveLocal(id, url)
    if (!path) return new Response(null, { status: 403 })
    const mime: Record<string, string> = { '.html': 'text/html', '.htm': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2' }
    try {
      return new Response(await readFile(path), { headers: {
        // Local previews change in place. Chromium can reuse an iframe's
        // previous script even across a reload of the top-level document.
        'Cache-Control': 'no-store',
        'Content-Type': mime[extname(path)] ?? 'application/octet-stream',
        'Content-Security-Policy': "connect-src 'self'; form-action 'self'; frame-src 'self'",
        'X-Content-Type-Options': 'nosniff',
      } })
    } catch { return new Response(null, { status: 404 }) }
  }
  forget(id: string): void { this.directories.delete(id) }
}
