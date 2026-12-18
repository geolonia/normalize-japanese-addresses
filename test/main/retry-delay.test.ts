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

  test(`Retry-After（HTTP-date）を固定した現在時刻で解釈する`, () => {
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
    // asctime 形式（タイムゾーンなし）も UTC として解釈する
    assert.strictEqual(parseRetryAfterMs('Wed Oct 21 07:28:03 2015', now), 3000)
    // RFC 850 形式も受け付ける
    assert.strictEqual(
      parseRetryAfterMs('Wednesday, 21-Oct-15 07:28:03 GMT', now),
      3000,
    )
    // RFC 850 の 2 桁年は固定窓ではなく現在時刻基準で解決する
    // （2026 年時点の 50 は 1950 年ではなく 2050 年、94 は 1994 年）
    const now2026 = Date.UTC(2026, 11, 18)
    assert.strictEqual(
      parseRetryAfterMs('Saturday, 01-Jan-50 00:00:00 GMT', now2026),
      Date.UTC(2050, 0, 1) - now2026,
    )
    assert.strictEqual(
      parseRetryAfterMs('Sunday, 06-Nov-94 08:49:37 GMT', now2026),
      0,
    )
    // 閏秒（秒 60）も有効な HTTP-date として受け付ける
    assert.strictEqual(
      parseRetryAfterMs(
        'Tue, 30 Jun 2015 23:59:60 GMT',
        Date.UTC(2015, 5, 30, 23, 59, 59),
      ),
      1000,
    )
    // 50 年の境界は年月日時刻全体で判定する（ちょうど 50 年後は未来の
    // まま、1 日でも超えれば 100 年戻す）
    assert.strictEqual(
      parseRetryAfterMs('Friday, 18-Dec-76 00:00:00 GMT', now2026),
      Date.UTC(2076, 11, 18) - now2026,
    )
    assert.strictEqual(
      parseRetryAfterMs('Sunday, 19-Dec-76 00:00:00 GMT', now2026),
      0,
    )
    // 秒 60 は 23:59:60 UTC の場合だけ閏秒として受け付ける
    assert.strictEqual(
      parseRetryAfterMs('Tue, 30 Jun 2015 12:00:60 GMT', now),
      undefined,
    )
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
    // HTTP-date の形式でない日付らしい文字列は受け付けない
    assert.strictEqual(parseRetryAfterMs('December 2099'), undefined)
    // 形式は合っていても実在しない日付・範囲外の時刻は受け付けない
    assert.strictEqual(
      parseRetryAfterMs('Mon, 31 Feb 2099 00:00:00 GMT'),
      undefined,
    )
    assert.strictEqual(
      parseRetryAfterMs('Wed, 21 Oct 2015 24:00:00 GMT'),
      undefined,
    )
  })
})
