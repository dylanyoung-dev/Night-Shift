import { describe, it, expect } from 'vitest'
import { jsonAt, labelOf, parseJson } from './JsonView'

describe('JSON in comments', () => {
  it('finds an agent status line at the start of a comment', () => {
    const lines = ['{"ticket":"IGN-1123","result":"needs_input","round":1}', 'More text']
    const hit = jsonAt(lines, 0)!
    expect(hit.used).toBe(1)
    expect(hit.value).toEqual({ ticket: 'IGN-1123', result: 'needs_input', round: 1 })
  })
  it('reads JSON spread over several lines, and leaves text that only looks like it', () => {
    expect(jsonAt(['{', '  "a": [1, 2]', '}', 'after'], 0)?.used).toBe(3)
    expect(jsonAt(['{not json}'], 0)).toBeNull()
    expect(jsonAt(['[ ] a checkbox'], 0)).toBeNull()
    expect(parseJson('42')).toBeUndefined()
  })
  it('turns keys into labels', () => {
    expect(labelOf('waiting_on')).toBe('Waiting on')
    expect(labelOf('avgCostPerRun')).toBe('Avg cost per run')
  })
})
