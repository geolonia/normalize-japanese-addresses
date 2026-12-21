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

  test(`429 の Retry-After（秒数）を下限として jitter を上乗せする`, () => {
    assert.strictEqual(
      retryDelayMs(1, respWith(429, '2'), () => 0),
      2000,
    )
    // 下限ちょうどに全ワーカーが揃わないよう、jitter 分だけばらける
    assert.strictEqual(
      retryDelayMs(1, respWith(429, '2'), () => 1),
      2050,
    )
  })

  test(`Retry-After（IMF-fixdate）を固定した現在時刻で解釈する`, () => {
    const now = Date.parse('Wed, 21 Oct 2015 07:28:00 GMT')
    assert.strictEqual(
      parseRetryAfterMs('Wed, 21 Oct 2015 07:28:03 GMT', now),
      3000,
    )
    // 過去の HTTP-date は 0 になる
    assert.strictEqual(
      parseRetryAfterMs('Wed, 21 Oct 2015 07:27:00 GMT', now),
      0,
    )
    // RFC 850 形式と asctime 形式は受け付けない（通常のバックオフに戻る）
    assert.strictEqual(
      parseRetryAfterMs('Wednesday, 21-Oct-15 07:28:03 GMT', now),
      undefined,
    )
    assert.strictEqual(
      parseRetryAfterMs('Wed Oct 21 07:28:03 2015', now),
      undefined,
    )
  })

  test(`Retry-After が上限を超える場合は再試行しない`, () => {
    // 上限（5 秒）ちょうどまでは待つ
    assert.strictEqual(
      retryDelayMs(1, respWith(429, '5'), () => 0),
      5000,
    )
    // 上限を超える指定では待たずに再試行をやめる（undefined）
    assert.strictEqual(
      retryDelayMs(1, respWith(429, '6'), () => 0),
      undefined,
    )
    assert.strictEqual(
      retryDelayMs(1, respWith(503, '120'), () => 0),
      undefined,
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
    // HTTP-date の形式でない日付らしい文字列は受け付けない
    assert.strictEqual(parseRetryAfterMs('December 2099'), undefined)
  })
})
