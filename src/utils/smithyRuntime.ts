// In a split Bun 1.4.0 executable these CommonJS modules can lose their
// named exports on direct import(). Keep the asynchronous boundary in ESM.
export { NodeHttpHandler } from '@smithy/node-http-handler'
export { NoAuthSigner } from '@smithy/core'
