import { describe, expect, mock, test } from 'claude-code/testing'

// The shipped default (`enabled: false`) registers no hook. The checks themselves run
// in tests/enabled.fixture.ts through scripts/test-enabled.py, with `enabled: true`.
describe('off by default', () => {
  test('a risky command runs without a dry run or a question', async ($, on) => {
    mock.env(on, {})
    let asked = false
    let probed = false
    let didRun = false
    on('process.run', () => {
      probed = true
      return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    })
    on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
      asked = true
      return { result: { questions: e.questions, answers: { [e.questions[0]?.question ?? '']: 'Cancel' } } }
    })
    on('tool.call', { tool: 'Bash' }, () => {
      didRun = true
      return { result: { stdout: 'removed', stderr: '', interrupted: false } }
    })

    const ran = await $.tool.call({ tool: 'Bash', command: 'rm -rf build', description: 'clean' })
    expect(ran.deny).toBeUndefined()
    expect(didRun).toBe(true)
    expect(asked).toBe(false)
    expect(probed).toBe(false)
  })

  test('an unattended worker is not held to the allowlist either', async ($, on) => {
    mock.env(on, { BLAST_RADIUS_UNATTENDED: '1' })
    let didRun = false
    on('tool.call', { tool: 'Bash' }, () => {
      didRun = true
      return { result: { stdout: '', stderr: '', interrupted: false } }
    })

    const ran = await $.tool.call({ tool: 'Bash', command: 'git reset --hard', description: 'reset' })
    expect(ran.deny).toBeUndefined()
    expect(didRun).toBe(true)
  })
})
