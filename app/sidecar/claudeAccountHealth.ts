import type { ClaudeAuthorityRead } from '../../src/services/api/claudeAccountAuthority.js'
import type { AnthropicAccountStatus } from '../shared/protocol.js'

/** Only public counters and dispositions cross the engine boundary. */
export function projectClaudeAccountHealth(
  authority: ClaudeAuthorityRead,
): Pick<AnthropicAccountStatus, 'loginGeneration' | 'credentialRevision' | 'credentialHealth'> {
  if (authority.status === 'missing') return {}
  if (!('record' in authority)) return { credentialHealth: 'sign_in_required' }
  const { record, handle } = authority
  const credentialHealth =
    record.pendingLogin ? 'persistence_pending' :
    record.credentialDisposition === 'rejected' ? 'sign_in_required' :
    record.refreshIntent?.phase === 'dispatched' || record.refreshIntent?.phase === 'uncertain' ||
      record.credentialDisposition === 'uncertain' ? 'refresh_uncertain' :
    authority.status !== 'ready' ? 'sign_in_required' : 'ready'
  return { loginGeneration: handle.generation, credentialRevision: handle.revision, credentialHealth }
}
