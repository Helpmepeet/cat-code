import { test, expect } from 'bun:test'
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { BrowserPanePolicy } from './browserPanePolicy.js'
import { parseBrowserArgs } from '../shared/browserPane.js'

test('navigation rejects internet, dev origin and files outside the allowed folders', async () => {
  const policy = new BrowserPanePolicy({ folders: () => [], devOrigin: 'http://localhost:5173' })
  for (const url of ['https://localhost:3000', 'http://example.com', 'http://localhost:5173/a', 'file:///tmp/a.html']) {
    await expect(policy.navigate('a', url)).rejects.toThrow()
  }
  expect(await policy.navigate('a', 'http://127.0.0.1:3000/a')).toBe('http://127.0.0.1:3000/a')
  expect(await policy.navigate('a', 'http://[::1]:3000')).toBe('http://[::1]:3000/')
})

test('a file URL keeps page state without granting the raw file protocol or other folders', async () => {
  const root = await mkdtemp(join(tmpdir(), 'browser-file-link-'))
  try {
    const allowed = join(root, 'allowed')
    const repairs = join(allowed, 'repairs')
    await mkdir(repairs, { recursive: true })
    const policy = new BrowserPanePolicy({ folders: id => id === 'a' ? [allowed] : null, devOrigin: null })
    const page = join(repairs, 'job #8.html')
    const home = join(allowed, 'home.html')
    const privateFile = join(root, 'private.html')
    await writeFile(page, 'finance fixture')
    await writeFile(home, '')
    await writeFile(privateFile, 'outside the workspace')
    await symlink(privateFile, join(repairs, 'escape.html'))
    const source = await policy.navigate('a', home)
    const original = pathToFileURL(page)
    original.search = '?job=8&tab=money'; original.hash = '#receipt'
    const mapped = await policy.navigate('a', original.href)
    expect(new URL(mapped)).toMatchObject({ protocol: 'cat-browser-local:', search: '?job=8&tab=money', hash: '#receipt' })
    expect(await policy.localPath('a', mapped)).toBe(await policy.localPath('a', await policy.navigate('a', page)))
    expect(await (await policy.respond('a', mapped)).text()).toBe('finance fixture')
    expect(await policy.navigate('a', original.href.replace('file:///', 'file://localhost/'))).toBe(mapped)
    expect(policy.allowRequest('a', mapped.split('#', 1)[0]!, source, mapped)).toBe(true)
    expect(policy.allowRequest('a', mapped, source)).toBe(false)
    expect(policy.allowRequest('a', mapped.replace('money', 'admin'), source, mapped)).toBe(false)
    expect(policy.allowRequest('a', original.href, source, original.href)).toBe(false)
    expect((await policy.respond('a', original.href)).status).toBe(403)
    expect(await policy.localPath('b', mapped)).toBeNull()
    for (const blocked of [pathToFileURL(privateFile).href, pathToFileURL(join(repairs, 'escape.html')).href,
      original.href.replace('file:///', 'file://remote.example/'), original.href.replace('/job', '/%2fjob'), 'file:relative.html']) {
      await expect(policy.navigate('a', blocked)).rejects.toThrow()
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('the dev listener is excluded through every loopback alias for navigation and requests', async () => {
  const hosts = ['localhost', '127.0.0.1', '127.0.0.2', '[::1]', '127.1', '2130706433', '[0:0:0:0:0:0:0:1]']
  for (const devHost of ['localhost', '127.0.0.1', '[::1]']) {
    const policy = new BrowserPanePolicy({ folders: () => [], devOrigin: `http://${devHost}:5173` })
    for (const host of hosts) {
      const target = `http://${host}:5173/index.html`
      await expect(policy.navigate('a', target)).rejects.toThrow()
      expect(policy.allowRequest('a', target, 'http://localhost:3000/')).toBe(false)
      expect(policy.allowRequest('a', target, '', target)).toBe(false)
      expect(policy.allowRequest('a', target, '', 'http://localhost:3000/')).toBe(false)
      expect(await policy.navigate('a', `http://${host}:3000/`)).toBe(new URL(`http://${host}:3000/`).href)
    }
  }
  const defaultPort = new BrowserPanePolicy({ folders: () => [], devOrigin: 'http://localhost:80' })
  expect(defaultPort.loopback('http://127.0.0.1/')).toBe(false)
  expect(new BrowserPanePolicy({ folders: () => [], devOrigin: null }).loopback('http://127.0.0.1:5173/')).toBe(true)
})

test('read reports only bounded, credential-free destinations allowed for the source page', async () => {
  const policy = new BrowserPanePolicy({ folders: () => [], devOrigin: 'http://localhost:5173' })
  const source = 'http://localhost:3000/start'
  expect(await policy.readLinkDestination('a', 'http://127.0.0.1:3000/path%20name?token=secret#secret', source)).toEqual({ url: 'http://127.0.0.1:3000/path%20name', partsOmitted: true })
  expect(await policy.readLinkDestination('a', 'http://[::1]:3000/#section', source)).toEqual({ url: 'http://[::1]:3000/', partsOmitted: true })
  for (const target of [
    'http://example.com/', 'http://localhost.example.com/', 'http://127.0.0.2:5173/a', 'https://localhost:3000/',
    'http://username:password@localhost:3000/', 'file:///tmp/secret.html', 'javascript:void(0)', 'data:text/html,x', 'mailto:test@example.com',
    'cat-browser-local://unmapped/index.html', '/unresolved', 'http://localhost:3000/' + 'a'.repeat(1024),
    'http://localhost:3000/?' + 'a'.repeat(8192),
  ]) expect(await policy.readLinkDestination('a', target, source)).toBeUndefined()
})

test('local previews and their shared assets stay fresh at the same URL', async () => {
  const root = await mkdtemp(join(tmpdir(), 'browser-preview-'))
  try {
    const policy = new BrowserPanePolicy({ folders: () => [root], devOrigin: null })
    const page = join(root, 'index.html')
    await writeFile(page, '<script src="preview.js"></script>')
    const url = await policy.navigate('a', page)
    expect((await policy.respond('a', url)).headers.get('cache-control')).toBe('no-store')
    const asset = new URL('preview.js', url).href
    for (const revision of ['original', 'updated']) {
      await writeFile(join(root, 'preview.js'), revision)
      const response = await policy.respond('a', asset)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('content-type')).toBe('text/javascript')
      expect(await response.text()).toBe(revision)
    }
    policy.forget('a')
    expect((await policy.respond('a', asset)).status).toBe(403)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('local origin is per canonical directory and reads cannot escape or reach network', async () => {
  const root = await mkdtemp(join(tmpdir(), 'browser-policy-'))
  try {
    await mkdir(join(root, 'doc')); await mkdir(join(root, 'other'))
    await writeFile(join(root, 'doc', 'index.html'), 'hello')
    await writeFile(join(root, 'other', 'secret.txt'), 'secret')
    await symlink(join(root, 'other', 'secret.txt'), join(root, 'doc', 'escape.txt'))
    await symlink('/etc/hosts', join(root, 'doc', 'outside.html'))
    const policy = new BrowserPanePolicy({ folders: () => [root], devOrigin: null })
    const url = await policy.navigate('a', join(root, 'doc', 'index.html'))
    expect(await (await policy.respond('a', url)).text()).toBe('hello')
    expect((await policy.respond('a', new URL('escape.txt', url).href)).status).toBe(403)
    expect(policy.allowRequest('a', 'http://localhost:3000', url)).toBe(false)
    expect(policy.allowRequest('a', 'http://localhost:3000/', url, 'http://localhost:3000/')).toBe(true)
    expect(policy.allowRequest('a', 'http://localhost:3000/redirected', url, 'http://localhost:3000/')).toBe(true)
    expect(policy.allowRequest('a', 'http://localhost:3000/', url, url)).toBe(false)
    expect(policy.allowRequest('a', 'https://example.com/', url, 'http://localhost:3000/')).toBe(false)
    expect(policy.allowRequest('a', 'https://example.com/image.png', url)).toBe(false)
    const other = await policy.navigate('a', join(root, 'other', 'secret.txt'))
    expect(new URL(other).host).not.toBe(new URL(url).host)
    expect(policy.allowRequest('a', other, url)).toBe(false)
    expect(policy.allowRequest('b', url, url)).toBe(false)
    expect(await policy.readLinkDestination('a', url, url)).toEqual({ url, partsOmitted: false })
    expect(await policy.readLinkDestination('a', url + '?token=secret#secret', url)).toEqual({ url, partsOmitted: true })
    expect(await policy.readLinkDestination('a', 'http://localhost:3000/', url)).toBeUndefined()
    expect(await policy.readLinkDestination('a', other, url)).toBeUndefined()
    expect(await policy.readLinkDestination('b', url, url)).toBeUndefined()
    for (const path of ['escape.txt', 'outside.html', 'does-not-exist.html', '%2e%2e%2fother%2fsecret.txt']) {
      expect(await policy.readLinkDestination('a', new URL(path, url).href, url)).toBeUndefined()
    }
    const missing = new BrowserPanePolicy({ folders: () => null, devOrigin: null })
    await expect(missing.navigate('a', join(root, 'doc', 'index.html'))).rejects.toThrow()
    await expect(policy.navigate('a', '/etc/hosts')).rejects.toThrow()
    await expect(policy.navigate('a', join(root, 'doc', 'outside.html'))).rejects.toThrow()
    expect((await policy.respond('a', url.replace('index.html', '%2e%2e%2fother%2fsecret.txt'))).status).toBe(403)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('closed browser argument schemas reject unknown fields and invalid shapes', () => {
  expect(parseBrowserArgs('browser.navigate', { action: 'navigate', target: 'http://localhost' })).toEqual({ action: 'navigate', target: 'http://localhost' })
  for (const value of [{ action: 'reload', extra: true }, { action: 'navigate' }, { action: 'back', target: 'x' }]) {
    expect(() => parseBrowserArgs('browser.navigate', value)).toThrow()
  }
  expect(() => parseBrowserArgs('browser.read', { extra: true })).toThrow()
  expect(() => parseBrowserArgs('browser.act', { action: 'click', x: Infinity, y: 2 })).toThrow()
  expect(() => parseBrowserArgs('browser.act', { action: 'click' })).toThrow('Click needs a ref or point')
  expect(() => parseBrowserArgs('browser.act', { action: 'hover' })).toThrow('Hover needs a ref or point')
  expect(() => parseBrowserArgs('browser.act', { action: 'scroll', deltaY: 25 })).toThrow('Scroll needs a ref or point')
})
