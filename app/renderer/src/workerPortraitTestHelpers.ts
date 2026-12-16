import { createAgentFaceRegistry, type AgentFaceIdentity } from './agentFace.js'
import { workerPortraitUrl } from './workerPortraits.js'

export function portraitHref(face: AgentFaceIdentity): string {
  if (face.kind !== 'portrait') throw new Error('Expected an authored worker portrait')
  return workerPortraitUrl(face.portrait, 'coats')
}

export function preferredPortraitHref(id: string): string {
  return portraitHref(createAgentFaceRegistry().faceFor(id))
}

/** Find an independent id that asks for the same portrait in a fresh session. */
export function portraitCollision(id: string): string {
  const preferred = preferredPortraitHref(id)
  for (let index = 0; index < 4096; index += 1) {
    const candidate = `portrait-collision-${index}`
    if (candidate !== id && preferredPortraitHref(candidate) === preferred) return candidate
  }
  throw new Error(`Could not find a portrait collision for ${id}`)
}
