import { describe, it, expect } from 'vitest'
import { tokenize } from './CommandEditor'

const kinds = (src: string): string[] => tokenize(src).filter((t) => t.kind !== 'text').map((t) => `${t.kind}:${t.text}`)

describe('tokenize', () => {
  it('keeps every character, in order', () => {
    const src = 'claude -p "/build $TICKET" --permission-mode auto && npm ci 2>&1 | tee "$RUN_DIR/out.txt"'
    expect(tokenize(src).map((t) => t.text).join('')).toBe(src)
  })

  it('marks the command, flags, strings, variables and operators', () => {
    expect(kinds('claude -p "/build $TICKET" --permission-mode auto')).toEqual([
      'cmd:claude',
      'flag:-p',
      'str:"/build ',
      'var:$TICKET',
      'str:"',
      'flag:--permission-mode'
    ])
  })

  it('treats the word after an operator as a command', () => {
    expect(kinds('npm ci && npm test; git status')).toEqual(['cmd:npm', 'op:&&', 'cmd:npm', 'op:;', 'cmd:git'])
  })

  it('leaves single-quoted strings whole and knows Windows %VARS%', () => {
    expect(kinds("node -e 'console.log($X)' %NS_TICKET%")).toEqual(['cmd:node', 'flag:-e', "str:'console.log($X)'", 'var:%NS_TICKET%'])
  })

  it('copes with an unclosed quote', () => {
    const src = 'echo "half'
    expect(tokenize(src).map((t) => t.text).join('')).toBe(src)
  })
})
