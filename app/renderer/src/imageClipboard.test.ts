import { afterEach, expect, test } from 'bun:test'
import { copyImageToClipboard } from './imageClipboard.js'

const globalNames = ['Image', 'document', 'ClipboardItem', 'navigator'] as const
const originalDescriptors = globalNames.map(name =>
  Object.getOwnPropertyDescriptor(globalThis, name),
)

afterEach(() => {
  for (const [index, name] of globalNames.entries()) {
    const descriptor = originalDescriptors[index]
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
  }
})

function mockClipboard() {
  let finishEncoding!: BlobCallback
  const writes: Record<string, Blob>[][] = []
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage: () => {} }),
    toBlob: (callback: BlobCallback, type: string) => {
      expect(type).toBe('image/png')
      finishEncoding = callback
    },
  }
  const globals = {
    Image: class {
      src = ''
      naturalWidth = 640
      naturalHeight = 480
      async decode() {}
    },
    document: { createElement: () => canvas },
    ClipboardItem: class {
      constructor(readonly data: Record<string, Blob>) {}
    },
    navigator: {
      clipboard: {
        async write(items: { data: Record<string, Blob> }[]) {
          expect(canvas.width).toBe(0)
          writes.push(items.map(item => item.data))
        },
      },
    },
  }
  for (const name of globalNames) {
    Object.defineProperty(globalThis, name, { configurable: true, value: globals[name] })
  }
  return { canvas, writes, finishEncoding: (blob: Blob | null) => finishEncoding(blob) }
}

test('releases the canvas after PNG encoding and before clipboard write', async () => {
  const { canvas, writes, finishEncoding } = mockClipboard()
  const png = new Blob(['png data'], { type: 'image/png' })
  const copying = copyImageToClipboard('test-image.jpg')

  await Promise.resolve()
  expect([canvas.width, canvas.height]).toEqual([640, 480])
  expect(writes).toEqual([])

  finishEncoding(png)
  await copying
  expect(canvas.width).toBe(0)
  expect(writes).toHaveLength(1)
  expect(writes[0]).toHaveLength(1)
  expect(writes[0]![0]!['image/png']).toBe(png)
})

test('releases the canvas when PNG encoding returns a null blob', async () => {
  const { canvas, writes, finishEncoding } = mockClipboard()
  const copying = copyImageToClipboard('test-image.jpg')

  await Promise.resolve()
  expect([canvas.width, canvas.height]).toEqual([640, 480])

  finishEncoding(null)
  await expect(copying).rejects.toThrow('png encode failed')
  expect(canvas.width).toBe(0)
  expect(writes).toEqual([])
})
