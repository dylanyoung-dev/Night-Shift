// Claude API list prices in US dollars per million tokens, used to put a price on the tokens a
// ticket's runs used. On a Claude plan these runs aren't billed per token, so this is what they'd
// cost on the API: a measure of size, not a bill. Cache writes: 5-minute writes are 1.25× input,
// 1-hour writes 2× (Claude Code mostly writes 1-hour ones).
export interface Price {
  input: number
  output: number
  cacheRead: number
}

// Most specific first: a model id is priced by the first prefix it starts with.
const PRICES: [string, Price][] = [
  ['claude-fable-5-2', { input: 8, output: 40, cacheRead: 0.2 }],
  ['claude-mythos-5-2', { input: 8, output: 40, cacheRead: 0.2 }],
  ['claude-fable-5', { input: 10, output: 50, cacheRead: 1 }],
  ['claude-mythos-5', { input: 10, output: 50, cacheRead: 1 }],
  ['claude-opus-5-5', { input: 4, output: 20, cacheRead: 0.2 }],
  ['claude-opus-5', { input: 5, output: 25, cacheRead: 0.5 }],
  ['claude-opus-4', { input: 5, output: 25, cacheRead: 0.5 }],
  ['claude-sonnet-5-5', { input: 2, output: 10, cacheRead: 0.1 }],
  ['claude-sonnet-5', { input: 2, output: 10, cacheRead: 0.2 }],
  ['claude-sonnet-4', { input: 3, output: 15, cacheRead: 0.3 }],
  ['claude-haiku-5-5', { input: 0.1, output: 0.5, cacheRead: 0.01 }],
  ['claude-haiku-4', { input: 1, output: 5, cacheRead: 0.1 }]
]

export function priceOf(model: string): Price | null {
  const id = model.toLowerCase()
  return PRICES.find(([prefix]) => id.startsWith(prefix))?.[1] ?? null
}

// Dollars for one message's tokens, or null for a model with no known price.
export function costOf(model: string, input: number, output: number, write5m: number, write1h: number, cacheRead: number): number | null {
  const p = priceOf(model)
  if (!p) return null
  return (input * p.input + output * p.output + write5m * p.input * 1.25 + write1h * p.input * 2 + cacheRead * p.cacheRead) / 1_000_000
}

// Dollars for one message's tokens, split by kind of token; null for a model with no known price.
export function costParts(model: string, input: number, output: number, write5m: number, write1h: number, cacheRead: number): { input: number; output: number; cacheWrite: number; cacheRead: number } | null {
  const p = priceOf(model)
  if (!p) return null
  const M = 1_000_000
  return { input: (input * p.input) / M, output: (output * p.output) / M, cacheWrite: (write5m * p.input * 1.25 + write1h * p.input * 2) / M, cacheRead: (cacheRead * p.cacheRead) / M }
}
