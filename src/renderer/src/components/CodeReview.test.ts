import { describe, expect, it } from 'vitest'
import type { PrFile } from '../../../shared/types'
import { fileTree, type TreeNode } from './CodeReview'

describe('fileTree', () => {
  const f = (path: string): PrFile => ({ path, status: 'modified', additions: 1, deletions: 0 })
  // "dir/" for folders, indented by depth.
  const show = (nodes: TreeNode[], depth = 0): string[] =>
    nodes.flatMap((n) => (n.kind === 'dir' ? [`${'  '.repeat(depth)}${n.name}/`, ...show(n.children, depth + 1)] : [`${'  '.repeat(depth)}${n.name}`]))

  it('nests files under folders, folders first, and merges single-folder chains', () => {
    const tree = fileTree([
      f('docs/keys-and-secrets.md'),
      f('apps/orchestrator/lib/sentry/route-segments.json'),
      f('docs/runbooks/setup-environment.md'),
      f('apps/orchestrator/app/learning/layout.tsx'),
      f('apps/orchestrator/app/learning/[[...slug]]/page.tsx'),
      f('docs/runbooks/setup-environment/create-doppler-config.md'),
      f('README.md')
    ])
    expect(show(tree)).toEqual([
      'apps/orchestrator/',
      '  app/learning/',
      '    [[...slug]]/',
      '      page.tsx',
      '    layout.tsx',
      '  lib/sentry/',
      '    route-segments.json',
      'docs/',
      '  runbooks/',
      '    setup-environment/',
      '      create-doppler-config.md',
      '    setup-environment.md',
      '  keys-and-secrets.md',
      'README.md'
    ])
    const page = tree[0].kind === 'dir' && tree[0].children[0].kind === 'dir' ? tree[0].children[0].path : ''
    expect(page).toBe('apps/orchestrator/app/learning')
  })
})
