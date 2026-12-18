import { describe, test } from 'node:test'
import assert from 'node:assert'
import { parseRetryAfterMs, retryDelayMs } from '../../src/lib/cacheRegexes'
import { FetchResponseLike } from '../../src/config'

const respWith = (status: number, retryAfter?: string): FetchResponseLike => ({
  ok: false,
  status,
  json: async () => ({}),
  text: async () => '',
  headers: {
    get: (name: string) =>
      name.toLowerCase() === 'retry-after' ? (retryAfter ?? null) : null,
  },
})

describe(`リトライの待ち時間`, () => {
  test(`jitter により上限の半分から上限の間に収まる`, () => {
    // 1 回目の失敗後は上限 100ms、2 回目の失敗後は上限 200ms
    assert.strictEqual(
      retryDelayMs(1, undefined, () => 0),
      50,
    )
    assert.strictEqual(
      retryDelayMs(1, undefined, () => 1),
      100,
    )
    assert.strictEqual(
      retryDelayMs(2, undefined, () => 0),
      100,
    )
    assert.strictEqual(
      retryDelayMs(2, undefined, () => 1),
      200,
    )
  })

  test(`429 の Retry-After（秒数）を尊重する`, () => {
    assert.strictEqual(
      retryDelayMs(1, respWith(429, '2'), () => 0),
      2000,
    )
  })

  test(`503 の Retry-After（HTTP-date）を尊重する`, () => {
    const date = new Date(Date.now() + 3000).toUTCString()
    const delay = retryDelayMs(1, respWith(503, date), () => 0)
    // 秒単位に丸められるため、多少の誤差を許容する
    assert.ok(delay > 2000 && delay <= 3000, `delay=${delay}`)
  })

  test(`Retry-After が長すぎる場合は上限で打ち切る`, () => {
    assert.strictEqual(
      retryDelayMs(1, respWith(429, '3600'), () => 0),
      30000,
    )
  })

  test(`429 / 503 以外では Retry-After を見ない`, () => {
    assert.strictEqual(
      retryDelayMs(1, respWith(500, '2'), () => 0),
      50,
    )
  })

  test(`解釈できない Retry-After は無視する`, () => {
    assert.strictEqual(
      retryDelayMs(1, respWith(429, 'soon'), () => 0),
      50,
    )
    assert.strictEqual(parseRetryAfterMs(null), undefined)
    assert.strictEqual(parseRetryAfterMs(''), undefined)
    assert.strictEqual(parseRetryAfterMs('-5'), undefined)
  })
})
