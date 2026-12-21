import { describe, expect, test } from 'bun:test'
import { resolve } from 'path'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { asSystemPrompt } from '../utils/systemPromptType.js'
import { withHarnessFeedback } from './harnessFeedback.js'

describe('harness feedback', () => {
  test('adds append-only guidance for incidents encountered during assigned work', () => {
    const base = asSystemPrompt(['main or worker instructions'])
    const prompt = withHarnessFeedback(base)

    expect(base).toEqual(['main or worker instructions'])
    expect(prompt[0]).toBe(base[0])
    expect(prompt).toHaveLength(2)
    expect(prompt[1]).toContain(
      JSON.stringify(resolve(getClaudeConfigHomeDir(), 'harness-feedback.md')),
    )
    expect(prompt[1]).toContain('Code Mode (Script or a child tool call)')
    expect(prompt[1]).toContain('use ReportHarnessFeedback with a short Markdown entry')
    expect(prompt[1]).toContain('denied or unnecessarily escalated for approval')
    expect(prompt[1]).toContain('comes up while you are doing your assigned work')
    expect(prompt[1]).toContain('Do not report findings from code reads, audits, or deliberately constructed probes alone')
    expect(prompt[1]).toContain('as a follow-up to that incident, not a new report')
    expect(prompt[1]).toContain('correctly enforced restrictions')
    expect(prompt[1]).toContain('even if a workaround succeeds')
    expect(prompt[1]).toContain('single append-only write')
    expect(prompt[1]).toContain('Follow normal permissions and role restrictions')
    expect(prompt[1]).toContain('Parent agents record worker reports that meet the same criteria')
    expect(prompt[1]).toContain('Reporting does not authorize the blocked action')
  })
})
