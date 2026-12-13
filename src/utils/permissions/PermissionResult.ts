// Types extracted to src/types/permissions.ts to break import cycles
import type {
  PermissionAllowDecision,
  PermissionAskDecision,
  PermissionDecision,
  PermissionDecisionReason,
  PermissionDenyDecision,
  PermissionMetadata,
  PermissionResult,
} from '../../types/permissions.js'

// Re-export for backwards compatibility
export type {
  PermissionAllowDecision,
  PermissionAskDecision,
  PermissionDecision,
  PermissionDecisionReason,
  PermissionDenyDecision,
  PermissionMetadata,
  PermissionResult,
}

type RuleAsk = PermissionAskDecision & {
  decisionReason: Extract<PermissionDecisionReason, { type: 'rule' }> & {
    rule: { ruleBehavior: 'ask' }
  }
}

type MandatorySafetyAsk = PermissionAskDecision & {
  decisionReason: Extract<PermissionDecisionReason, { type: 'safetyCheck' }> & {
    classifierApprovable: false
  }
}

export function isExplicitPermissionAsk(result: PermissionResult): result is RuleAsk {
  return result.behavior === 'ask' &&
    result.decisionReason?.type === 'rule' &&
    result.decisionReason.rule.ruleBehavior === 'ask'
}

export function isMandatorySafetyAsk(result: PermissionResult): result is MandatorySafetyAsk {
  return result.behavior === 'ask' &&
    result.decisionReason?.type === 'safetyCheck' &&
    result.decisionReason.classifierApprovable === false
}

// Helper function to get the appropriate prose description for rule behavior
export function getRuleBehaviorDescription(
  permissionResult: PermissionResult['behavior'],
): string {
  switch (permissionResult) {
    case 'allow':
      return 'allowed'
    case 'deny':
      return 'denied'
    default:
      return 'asked for confirmation for'
  }
}
