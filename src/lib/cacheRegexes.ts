import { toRegexPattern } from './dict'
import { kan2num } from './kan2num'
import { zen2han } from './zen2han'
import Papaparse from 'papaparse'
import { LRUCache } from 'lru-cache'
import {
  currentConfig,
  FetchOptions,
  FetchResponseLike,
  __internals,
} from '../config'
import { findKanjiNumbers, kanji2number } from '@geolonia/japanese-numeral'
import {
  cityName,
  LngLat,
  MachiAzaApi,
  machiAzaName,
  PrefectureApi,
  prefectureName,
  SingleChiban,
  SingleCity,
  SingleMachiAza,
  SinglePrefecture,
  SingleRsdt,
} from '@geolonia/japanese-addresses-v2'

export type PrefectureList = PrefectureApi
// interface SingleTown {
//   town: string
//   originalTown?: string
//   koaza: string
//   lat: string
//   lng: string
// }
type SingleTown = SingleMachiAza
export type TownList = MachiAzaApi
interface SingleAddr {
  addr: string
  lat: string | null
  lng: string | null
}
export type AddrList = SingleAddr[]

const cache = new LRUCache({
  max: currentConfig.cacheSize,
})

/** 初回の要求を含めた試行回数の上限 */
const MAX_FETCH_ATTEMPTS = 3
const FETCH_RETRY_BASE_DELAY_MS = 100
/** `Retry-After` を尊重する場合の待ち時間の上限 */
const MAX_RETRY_AFTER_MS = 30_000
/** サーバー側の一過性の不調とは限らないが、時間を置けば解決しうるもの */
const RETRYABLE_CLIENT_STATUS = new Set([408, 425, 429])

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * `Retry-After` ヘッダーの値をミリ秒に変換する。
 * 秒数と HTTP-date の両形式を受け付け、解釈できない場合は undefined を返す。
 *
 * @internal テスト用に export している
 */
export const parseRetryAfterMs = (
  value: string | null | undefined,
  now: number = Date.now(),
): number | undefined => {
  if (!value) {
    return undefined
  }
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000
  }
  // Date.parse は '-5' や 'December 2099' のような文字列まで解釈して
  // しまうため、RFC 9110 の HTTP-date 3 形式（IMF-fixdate / RFC 850 /
  // asctime）に一致するものだけを受け付ける。asctime 形式には
  // タイムゾーンが無いが RFC 9110 では UTC として扱うため、
  // Date.parse（ローカル時刻として解釈する）には渡さず、
  // 3 形式とも UTC で組み立てる
  const months: Record<string, number> = {
    Jan: 0,
    Feb: 1,
    Mar: 2,
    Apr: 3,
    May: 4,
    Jun: 5,
    Jul: 6,
    Aug: 7,
    Sep: 8,
    Oct: 9,
    Nov: 10,
    Dec: 11,
  }
  const month = '(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)'
  const time = '(\\d{2}):(\\d{2}):(\\d{2})'
  const imf = trimmed.match(
    new RegExp(
      `^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\\d{2}) ${month} (\\d{4}) ${time} GMT$`,
    ),
  )
  const rfc850 = trimmed.match(
    new RegExp(
      `^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\\d{2})-${month}-(\\d{2}) ${time} GMT$`,
    ),
  )
  const asctime = trimmed.match(
    new RegExp(
      `^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ${month} ([ \\d]\\d) ${time} (\\d{4})$`,
    ),
  )
  let day: number, mon: number, year: number
  let hour: number, minute: number, second: number
  let twoDigitYear = false
  if (imf) {
    ;[, day, mon, year, hour, minute, second] = [
      imf[0],
      Number(imf[1]),
      months[imf[2]],
      Number(imf[3]),
      Number(imf[4]),
      Number(imf[5]),
      Number(imf[6]),
    ]
  } else if (rfc850) {
    twoDigitYear = true
    const yy = Number(rfc850[3])
    // RFC 9110 §5.6.7: 2 桁年は、50 年を超えて未来になる場合に
    // 同じ下 2 桁の直近の過去年として解釈する。固定窓にすると
    // 窓の境界を過ぎた時点で未来の日付を過去に読み違えるため、
    // 現在時刻を基準に解決する
    const nowYear = new Date(now).getUTCFullYear()
    const resolvedYear = Math.floor((nowYear + 50 - yy) / 100) * 100 + yy
    ;[, day, mon, year, hour, minute, second] = [
      rfc850[0],
      Number(rfc850[1]),
      months[rfc850[2]],
      resolvedYear,
      Number(rfc850[4]),
      Number(rfc850[5]),
      Number(rfc850[6]),
    ]
  } else if (asctime) {
    ;[, mon, day, hour, minute, second, year] = [
      asctime[0],
      months[asctime[1]],
      Number(asctime[2]),
      Number(asctime[3]),
      Number(asctime[4]),
      Number(asctime[5]),
      Number(asctime[6]),
    ]
  } else {
    return undefined
  }
  // 閏秒（秒 60）は UTC の一日の最後の秒（23:59:60）にだけ挿入される。
  // それ以外の秒 60 は実在しない時刻として弾く。Date.UTC は 23:59:60 を
  // 翌日へ繰り上げてしまうため、59 秒として検証し結果に 1000ms を加える
  const leapSecond = second === 60 && hour === 23 && minute === 59
  const checkedSecond = leapSecond ? 59 : second
  const build = (y: number) =>
    Date.UTC(y, mon, day, hour, minute, checkedSecond) + (leapSecond ? 1000 : 0)
  // 2 月 31 日のような実在しない日付や範囲外の時刻は、Date.UTC が
  // 翌月・翌日へ繰り上げてしまうため、組み立て結果と突き合わせて弾く
  const isRealDate = (y: number) => {
    const parsed = new Date(Date.UTC(y, mon, day, hour, minute, checkedSecond))
    return (
      parsed.getUTCFullYear() === y &&
      parsed.getUTCMonth() === mon &&
      parsed.getUTCDate() === day &&
      parsed.getUTCHours() === hour &&
      parsed.getUTCMinutes() === minute &&
      parsed.getUTCSeconds() === checkedSecond
    )
  }
  if (!isRealDate(year)) {
    return undefined
  }
  let date = build(year)
  if (twoDigitYear) {
    // RFC 9110 §5.6.7 の 50 年判定は年だけでなく日時全体で行う。
    // 現在時刻からちょうど 50 年後の日時は未来のまま、それを超える
    // 候補だけ 100 年戻す（例: 2026-12-18 時点の 19-Dec-76 は 1976 年）
    const nowDate = new Date(now)
    const boundary = Date.UTC(
      nowDate.getUTCFullYear() + 50,
      nowDate.getUTCMonth(),
      nowDate.getUTCDate(),
      nowDate.getUTCHours(),
      nowDate.getUTCMinutes(),
      nowDate.getUTCSeconds(),
      nowDate.getUTCMilliseconds(),
    )
    if (date > boundary) {
      year -= 100
      if (!isRealDate(year)) {
        return undefined
      }
      date = build(year)
    }
  }
  return Math.max(0, date - now)
}

/**
 * 次の試行までの待ち時間を決める。
 *
 * @remarks
 * 固定のバックオフだと、並列に呼ばれている全ワーカーが揃って同じ
 * タイミングで再送してしまうため、equal jitter（上限の半分を固定、
 * 残り半分を乱数）でばらけさせる。429 / 503 に `Retry-After` が
 * 付いている場合はその値を下限として jitter 分を上乗せする
 * （下限ちょうどに揃うと分散が消えるため）。極端に長い指定で
 * 固まらないよう上限を設けるが、上限に達した場合は分散しない。
 *
 * @internal テスト用に export している
 */
export const retryDelayMs = (
  attempt: number,
  resp?: FetchResponseLike,
  random: () => number = Math.random,
): number => {
  const cap = FETCH_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1)
  const jitter = (random() * cap) / 2
  const jittered = cap / 2 + jitter
  if (resp && (resp.status === 429 || resp.status === 503)) {
    const retryAfter = parseRetryAfterMs(resp.headers?.get('retry-after'))
    if (typeof retryAfter !== 'undefined') {
      return Math.min(
        MAX_RETRY_AFTER_MS,
        Math.max(jittered, retryAfter + jitter),
      )
    }
  }
  return jittered
}

const isRetryableStatus = (status: number | undefined) => {
  // ステータスコードを返さない実装では一過性かどうかを区別できないため、再試行する
  if (typeof status === 'undefined') {
    return true
  }
  // 5xx は全て再試行する。配信元の Cloudflare は origin 側の不調に対して
  // 520 から 527 を返すため、代表的な 500 / 502 / 503 / 504 の列挙では取りこぼす。
  return status >= 500 || RETRYABLE_CLIENT_STATUS.has(status)
}

const isRetryableError = (e: unknown) => {
  const code = (e as { code?: string } | null)?.code
  // ファイルが無いことは再試行しても解決しない
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return false
  }
  // 実装側で再試行不可と印を付けられた失敗は再試行しない
  // (例: ローカルファイルの解析失敗)
  return (e as { retryable?: boolean } | null)?.retryable !== false
}

/**
 * 応答は ok だが本文が期待どおりでないことを表す。
 *
 * @remarks
 * CDN が 200 でエラーページやチャレンジページを返すことがあり、これは
 * 5xx と同じく一過性の失敗なので再試行の対象として扱う。
 */
class InvalidBodyError extends Error {}

/**
 * 本文の読み取りや解析の失敗を、再試行の対象として扱える形に変換する。
 *
 * @remarks
 * `resp.json()` は 200 で返されたエラーページに対して構文エラーを投げ、
 * `resp.text()` は本文の受信が途中で切れた場合に失敗する。どちらも 5xx と
 * 同じ一過性の失敗なので {@link InvalidBodyError} に変換する。
 * 再試行しても解決しない失敗は変換せずにそのまま伝播させる。
 */
const asInvalidBody = (e: unknown) => {
  if (!isRetryableError(e)) {
    return e
  }
  return new InvalidBodyError(e instanceof Error ? e.message : String(e), {
    cause: e,
  })
}

/**
 * Range で要求したバイト列と実際の本文の長さが食い違う理由を説明する。
 *
 * @remarks
 * 短い読み取りの原因は応答を見ないと区別できない。ステータスと長さの
 * 組み合わせから、Range の無視・要求より短い本文・別物の本文 (エラーページ
 * など) のどれに当たるかをメッセージに残す。
 */
const rangeMismatchReason = (
  resp: FetchResponseLike,
  expected: number,
  actual: number,
) => {
  const counts = `期待 ${expected} バイト、実際 ${actual} バイト`
  if (resp.status === 200) {
    // 206 でないので Range は処理されていない。本文は対象ファイルの全文か、
    // CDN のエラーページのどちらか
    return `${counts}: サーバーが Range リクエストを処理しませんでした (HTTP 200)`
  }
  if (actual < expected) {
    // 要求より短い。本文の途中切れのほか、ファイル末尾を超える範囲の要求
    // (メタデータとファイルの不一致) でも正常な 206 は短くなる
    return `${counts}: 要求より短い本文が返されました (本文の途中切れ、またはファイル末尾を超える範囲の要求の可能性があります)`
  }
  // 要求より長い本文は、別の内容 (エラーページなど) の可能性が高い
  return `${counts}: 要求した範囲より長い本文が返されました`
}

const decodeTarget = (input: string) => {
  try {
    // どのデータの取得に失敗したのかを読めるようにする
    return decodeURI(input)
  } catch {
    // デコードできない場合は元のまま使う
    return input
  }
}

const fetchError = (input: string, detail: string, cause?: unknown) => {
  const error: Error & { code?: string } = new Error(
    `[normalize-japanese-addresses] 住所データの取得に失敗しました: ${decodeTarget(input)}${detail}`,
    typeof cause === 'undefined' ? undefined : { cause },
  )
  const code = (cause as { code?: string } | null)?.code
  if (typeof code === 'string') {
    // 呼び出し側が e.code で分岐できる従来の挙動を保つ
    error.code = code
  }
  return error
}

/**
 * 住所データを取得する。
 *
 * @remarks
 * 応答が ok でない場合、一過性の失敗であれば数回まで再試行し、
 * それでも回復しなければ例外を投げる。
 *
 * 以前は ok を確認せずに本文を解析していたため、CDN が一過性のエラーを返すと
 * エラーページの中身を住所データとして読み、住所が黙って低い level に
 * 縮退していた。呼び出し側からは正常な結果と区別が付かないため、
 * ここで明示的に失敗させる。
 *
 * 本文の読み取りを呼び出し側から渡すのは、応答が ok でも本文が期待どおりで
 * ない場合を再試行の対象にするためである。`readBody` が
 * {@link InvalidBodyError} を投げた場合は 5xx と同じ扱いになる。
 *
 * @param input - 取得するデータのパス
 * @param options - Range リクエストの範囲
 * @param readBody - 応答から本文を読み取る関数
 */
async function fetchWithRetry<T>(
  input: string,
  options: FetchOptions | undefined,
  readBody: (resp: FetchResponseLike) => Promise<T>,
): Promise<T> {
  let lastDetail = ''
  let lastCause: unknown
  for (let attempt = 1; attempt <= MAX_FETCH_ATTEMPTS; attempt++) {
    let resp: FetchResponseLike
    try {
      resp = await __internals.fetch(input, options)
    } catch (e) {
      lastDetail = e instanceof Error ? `: ${e.message}` : ''
      lastCause = e
      if (attempt === MAX_FETCH_ATTEMPTS || !isRetryableError(e)) {
        throw fetchError(input, lastDetail, e)
      }
      await sleep(retryDelayMs(attempt))
      continue
    }

    if (resp.ok) {
      try {
        return await readBody(resp)
      } catch (e) {
        if (!(e instanceof InvalidBodyError)) {
          // この経路だけ fetchError を通さないと例外に対象の URI が入らない
          throw fetchError(input, e instanceof Error ? `: ${e.message}` : '', e)
        }
        lastDetail = `: ${e.message}`
        lastCause = e.cause ?? e
        if (attempt === MAX_FETCH_ATTEMPTS) {
          break
        }
        await sleep(retryDelayMs(attempt))
        continue
      }
    }

    if (typeof resp.status !== 'undefined') {
      lastDetail = ` (HTTP ${resp.status})`
      lastCause = undefined
    }
    // status 未定義の場合は直前の試行の理由 (lastDetail / lastCause) を残す
    const retryable = resp.retryable ?? isRetryableStatus(resp.status)
    if (attempt === MAX_FETCH_ATTEMPTS || !retryable) {
      break
    }
    await sleep(retryDelayMs(attempt, resp))
  }

  throw fetchError(input, lastDetail, lastCause)
}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
async function fetchFromCache<T extends {}>(
  key: string,
  fetcher: () => Promise<T>,
): Promise<T> {
  let data = cache.get(key) as T | undefined
  if (typeof data !== 'undefined') {
    return data
  }
  data = await fetcher()
  cache.set(key, data)
  return data
}

let cachedPrefecturePatterns: [SinglePrefecture, string][] | undefined =
  undefined
const cachedCityPatterns: Map<number, [SingleCity, string][]> = new Map()
let cachedPrefectures: PrefectureList | undefined = undefined
const cachedTowns: { [key: string]: TownList } = {}
let cachedSameNamedPrefectureCityRegexPatterns: [string, string][] | undefined =
  undefined

export const getPrefectures = async () => {
  if (typeof cachedPrefectures !== 'undefined') {
    return cachedPrefectures
  }

  const data = await fetchWithRetry(
    '.json', // ja.json
    {},
    async (resp) => {
      try {
        return (await resp.json()) as PrefectureApi
      } catch (e) {
        throw asInvalidBody(e)
      }
    },
  )
  return cachePrefectures(data)
}

export const cachePrefectures = (data: PrefectureList) => {
  return (cachedPrefectures = data)
}

export const getPrefectureRegexPatterns = (api: PrefectureApi) => {
  if (cachedPrefecturePatterns) {
    return cachedPrefecturePatterns
  }

  const data = api.data
  cachedPrefecturePatterns = data.map<[SinglePrefecture, string]>((pref) => {
    const _pref = pref.pref.replace(/(都|道|府|県)$/, '') // `東京` の様に末尾の `都府県` が抜けた住所に対応
    const pattern = `^${_pref}(都|道|府|県)?`
    return [pref, pattern]
  })

  return cachedPrefecturePatterns
}

export const getCityRegexPatterns = (pref: SinglePrefecture) => {
  const cachedResult = cachedCityPatterns.get(pref.code)
  if (typeof cachedResult !== 'undefined') {
    return cachedResult
  }

  const cities = pref.cities
  // 少ない文字数の地名に対してミスマッチしないように文字の長さ順にソート
  cities.sort((a, b) => {
    return cityName(a).length - cityName(b).length
  })

  const patterns = cities.map<[SingleCity, string]>((city) => {
    const name = cityName(city)
    let pattern = `^${toRegexPattern(name)}`
    if (name.match(/(町|村)$/)) {
      pattern = `^${toRegexPattern(name).replace(/(.+?)郡/, '($1郡)?')}` // 郡が省略されてるかも
    }
    return [city, pattern]
  })

  cachedCityPatterns.set(pref.code, patterns)
  return patterns
}

export const getTowns = async (
  prefObj: SinglePrefecture,
  cityObj: SingleCity,
  apiVersion: number,
) => {
  const pref = prefectureName(prefObj)
  const city = cityName(cityObj)

  const cacheKey = `${pref}-${city}`
  const cachedTown = cachedTowns[cacheKey]
  if (typeof cachedTown !== 'undefined') {
    return cachedTown
  }

  const towns = await fetchWithRetry(
    ['', encodeURI(pref), encodeURI(city) + `.json?v=${apiVersion}`].join('/'),
    {},
    async (resp) => {
      try {
        return (await resp.json()) as MachiAzaApi
      } catch (e) {
        throw asInvalidBody(e)
      }
    },
  )
  return (cachedTowns[cacheKey] = towns)
}

type MetadataRow = { start: number; length: number }

async function fetchSubresource(
  kind: '地番' | '住居表示',
  pref: SinglePrefecture,
  city: SingleCity,
  row: MetadataRow,
  apiVersion: number,
) {
  const prefN = prefectureName(pref)
  const cityN = cityName(city)
  return fetchWithRetry(
    [
      '',
      encodeURI(prefN),
      encodeURI(`${cityN}-${kind}.txt?v=${apiVersion}`),
    ].join('/'),
    {
      offset: row.start,
      length: row.length,
    },
    async (resp) => {
      let text: string
      try {
        text = await resp.text()
      } catch (e) {
        throw asInvalidBody(e)
      }
      // Range で要求した長さは既知なので、バイト長を確認するだけで
      // 200 で返されたエラーページと、Range を無視して全文が返された応答を
      // どちらも捕まえられる。ブラウザ向けの bundle にも載るため Buffer は使わない。
      const actual = new TextEncoder().encode(text).length
      if (actual !== row.length) {
        throw new InvalidBodyError(
          rangeMismatchReason(resp, row.length, actual),
        )
      }
      return text
    },
  )
}

type RsdtDataRow = {
  blk_num: string
  rsdt_num: string
  rsdt_num2: string
  lng: string
  lat: string
}
type ChibanDataRow = {
  prc_num1: string
  prc_num2: string
  prc_num3: string
  lng: string
  lat: string
}
function parseSubresource<T extends SingleRsdt | SingleChiban>(
  data: string,
): T[] {
  const firstLineEnd = data.indexOf('\n')
  // const firstLine = data.slice(0, firstLineEnd)
  const rest = data.slice(firstLineEnd + 1)
  const lines = Papaparse.parse<RsdtDataRow | ChibanDataRow>(rest, {
    header: true,
  }).data
  const out: T[] = []
  for (const line of lines) {
    const point: LngLat | undefined =
      line.lng && line.lat
        ? [parseFloat(line.lng), parseFloat(line.lat)]
        : undefined
    if ('blk_num' in line) {
      out.push({
        blk_num: line.blk_num,
        rsdt_num: line.rsdt_num,
        rsdt_num2: line.rsdt_num2,
        point: point,
      } as T)
    } else if ('prc_num1' in line) {
      out.push({
        prc_num1: line.prc_num1,
        prc_num2: line.prc_num2,
        prc_num3: line.prc_num3,
        point: point,
      } as T)
    }
  }
  return out
}

export const getRsdt = async (
  pref: SinglePrefecture,
  city: SingleCity,
  town: SingleTown,
  apiVersion: number,
) => {
  const row = town.csv_ranges?.住居表示
  if (!row) {
    return []
  }

  const parsed = await fetchFromCache(
    `住居表示-${pref.code}-${city.code}-${machiAzaName(town)}`,
    async () => {
      const data = await fetchSubresource(
        '住居表示',
        pref,
        city,
        row,
        apiVersion,
      )
      const parsed = parseSubresource<SingleRsdt>(data)
      parsed.sort((a, b) => {
        const aStr = [a.blk_num, a.rsdt_num, a.rsdt_num2]
          .filter((a) => !!a)
          .join('-')
        const bStr = [b.blk_num, b.rsdt_num, b.rsdt_num2]
          .filter((a) => !!a)
          .join('-')
        return bStr.length - aStr.length
      })
      return parsed
    },
  )
  return parsed
}

export const getChiban = async (
  pref: SinglePrefecture,
  city: SingleCity,
  town: SingleTown,
  apiVersion: number,
) => {
  const row = town.csv_ranges?.地番
  if (!row) {
    return []
  }

  const parsed = await fetchFromCache(
    `地番-${pref.code}-${city.code}-${machiAzaName(town)}`,
    async () => {
      const data = await fetchSubresource('地番', pref, city, row, apiVersion)
      const parsed = parseSubresource<SingleChiban>(data)
      parsed.sort((a, b) => {
        const aStr = [a.prc_num1, a.prc_num2, a.prc_num3]
          .filter((a) => !!a)
          .join('-')
        const bStr = [b.prc_num1, b.prc_num2, b.prc_num3]
          .filter((a) => !!a)
          .join('-')
        return bStr.length - aStr.length
      })
      return parsed
    },
  )

  return parsed
}

// 十六町 のように漢数字と町が連結しているか
const isKanjiNumberFollewedByCho = (targetTownName: string) => {
  const xCho = targetTownName.match(/.町/g)
  if (!xCho) return false
  const kanjiNumbers = findKanjiNumbers(xCho[0])
  return kanjiNumbers.length > 0
}

export const getTownRegexPatterns = async (
  pref: SinglePrefecture,
  city: SingleCity,
  apiVersion: number,
) =>
  fetchFromCache<[SingleTown, string][]>(
    `${pref.code}-${city.code}`,
    async () => {
      const api = await getTowns(pref, city, apiVersion)
      const pre_towns = api.data
      const townSet = new Set(pre_towns.map((town) => machiAzaName(town)))
      const towns: (
        SingleMachiAza | (SingleMachiAza & { originalTown: SingleMachiAza })
      )[] = []

      const isKyoto = city.city === '京都市'

      // 町丁目に「○○町」が含まれるケースへの対応
      // 通常は「○○町」のうち「町」の省略を許容し同義語として扱うが、まれに自治体内に「○○町」と「○○」が共存しているケースがある。
      // この場合は町の省略は許容せず、入力された住所は書き分けられているものとして正規化を行う。
      // 更に、「愛知県名古屋市瑞穂区十六町1丁目」漢数字を含むケースだと丁目や番地・号の正規化が不可能になる。このようなケースも除外。
      for (const town of pre_towns) {
        towns.push(town)

        const originalTown = machiAzaName(town)
        if (originalTown.indexOf('町') === -1) continue
        const townAbbr = originalTown.replace(/(?!^町)町/g, '') // NOTE: 冒頭の「町」は明らかに省略するべきではないので、除外
        if (
          !isKyoto && // 京都は通り名削除の処理があるため、意図しないマッチになるケースがある。これを除く
          !townSet.has(townAbbr) &&
          !townSet.has(`大字${townAbbr}`) && // 大字は省略されるため、大字〇〇と〇〇町がコンフリクトする。このケースを除外
          !isKanjiNumberFollewedByCho(originalTown)
        ) {
          // エイリアスとして町なしのパターンを登録
          towns.push({
            machiaza_id: town.machiaza_id,
            point: town.point,
            oaza_cho: townAbbr,
            originalTown: town,
          })
        }
      }

      // 少ない文字数の地名に対してミスマッチしないように文字の長さ順にソート
      towns.sort((a, b) => {
        let aLen = machiAzaName(a).length
        let bLen = machiAzaName(b).length

        // 大字で始まる場合、優先度を低く設定する。
        // 大字XX と XXYY が存在するケースもあるので、 XXYY を先にマッチしたい
        if (machiAzaName(a).startsWith('大字')) aLen -= 2
        if (machiAzaName(b).startsWith('大字')) bLen -= 2

        return bLen - aLen
      })

      const patterns: [SingleMachiAza, string][] = []

      // 丁目の数字だけの入力 (稲荷元町3 など) で、どの町字か一つに決まるかを調べる
      // 「若水町３丁目」と「若水三丁目」のように数字の表記だけが違う町字も同じものとして数える
      const canonicalizeNumerals = (name: string) => kan2num(zen2han(name))
      const chomeMatchPattern =
        /([^一二三四五六七八九十0-9０-９]+)([一二三四五六七八九十0-9０-９]+)(丁目?)/
      const chomeKeyCounts = new Map<string, number>()
      for (const town of towns) {
        const chomeMatch = machiAzaName(town).match(chomeMatchPattern)
        if (!chomeMatch) continue
        const key = `${chomeMatch[1]} ${canonicalizeNumerals(chomeMatch[2])}`
        chomeKeyCounts.set(key, (chomeKeyCounts.get(key) || 0) + 1)
      }
      // 同じ X丁目 を持つ町字が複数ある場合 (南郷通十丁目北 と 南郷通十丁目南、
      // 稲荷元町三丁目 と 稲荷元町三丁目字一番沼割 など) は、数字だけの入力からは決められない。
      // ただし名前が X丁目 そのものの町字 (稲荷元町三丁目 など) は、数字だけの入力の受け先として残す。
      const isUnambiguousChome = (name: string, chomeMatch: RegExpMatchArray) =>
        chomeKeyCounts.get(
          `${chomeMatch[1]} ${canonicalizeNumerals(chomeMatch[2])}`,
        ) === 1 || name === chomeMatch[0]

      for (const town of towns) {
        {
          const pattern = toRegexPattern(
            machiAzaName(town)
              // 横棒を含む場合（流通センター、など）に対応
              .replace(/[-－﹣−‐⁃‑‒–—﹘―⎯⏤ーｰ─━]/g, '[-－﹣−‐⁃‑‒–—﹘―⎯⏤ーｰ─━]')
              .replace(/大?字/g, '(大?字)?')
              // 以下住所マスターの町丁目に含まれる数字を正規表現に変換する
              // ABRデータには大文字の数字が含まれている（第１地割、など）ので、数字も一致するようにする
              .replace(
                /([壱一二三四五六七八九十]+|[１２３４５６７８９０]+)(丁目?|番(町|丁)|条|軒|線|(の|ノ)町|地割|号)/g,
                (match: string) => {
                  const patterns = []

                  patterns.push(
                    match
                      .toString()
                      .replace(
                        /(丁目?|番(町|丁)|条|軒|線|(の|ノ)町|地割|号)/,
                        '',
                      ),
                  ) // 漢数字

                  if (match.match(/^壱/)) {
                    patterns.push('一')
                    patterns.push('1')
                    patterns.push('１')
                  } else {
                    const num = match
                      .replace(/([一二三四五六七八九十]+)/g, (match) => {
                        return kan2num(match)
                      })
                      .replace(/([１２３４５６７８９０]+)/g, (match) => {
                        return kanji2number(match).toString()
                      })
                      .replace(
                        /(丁目?|番(町|丁)|条|軒|線|(の|ノ)町|地割|号)/,
                        '',
                      )

                    patterns.push(num.toString()) // 半角アラビア数字
                  }

                  // 以下の正規表現は、上のよく似た正規表現とは違うことに注意！
                  const _pattern = `(${patterns.join(
                    '|',
                  )})((丁|町)目?|番(町|丁)|条|軒|線|の町?|地割|号|[-－﹣−‐⁃‑‒–—﹘―⎯⏤ーｰ─━])`
                  // if (city === '下閉伊郡普代村' && town.machiaza_id === '0022000') {
                  //   console.log(_pattern)
                  // }
                  return _pattern // デバッグのときにめんどくさいので変数に入れる。
                },
              ),
          )
          patterns.push([
            'originalTown' in town ? town.originalTown : town,
            pattern,
          ])
        }

        // X丁目の丁目なしの数字だけの場合で、数字以外が続いたり終端が現れる場合は確度が高いので、先にマッチさせる
        // ただし数字だけでは町字が一つに決まらない場合は対象外とする。名前の長い順に並んでいるため、
        // 対象にすると 稲荷元町三丁目字一番沼割 が 稲荷元町三丁目 より先に、南郷通十丁目北 が
        // 南郷通10丁目南 の入力に一致してしまう。
        {
          const name = machiAzaName(town)
          const chomeMatch = name.match(chomeMatchPattern)
          if (!chomeMatch || !isUnambiguousChome(name, chomeMatch)) {
            continue
          }
          const chomeNamePart = chomeMatch[1]
          const chomeNum = chomeMatch[2]
          // 入力の数字は半角に揃えられているため、全角の丁目 (阿寒町徹別市街地本通２丁目 など) も半角にする
          const pattern = toRegexPattern(
            `^${chomeNamePart}${canonicalizeNumerals(chomeNum)}([-－﹣−‐⁃‑‒–—﹘―⎯⏤ーｰ─━]|(?![0-9])|$)`,
          )
          patterns.push([
            'originalTown' in town ? town.originalTown : town,
            pattern,
          ])
        }
      }

      // X丁目の丁目なしの数字だけ許容するため、最後に数字だけ追加していく
      for (const town of towns) {
        const name = machiAzaName(town)
        const chomeMatch = name.match(chomeMatchPattern)
        if (!chomeMatch || !isUnambiguousChome(name, chomeMatch)) {
          continue
        }
        const chomeNamePart = chomeMatch[1]
        const chomeNum = chomeMatch[2]
        // 数字が続く場合 (宮川筋34-15、宮川筋三四-15 など) は、先頭の数字だけを丁目として切り出さない。
        // toRegexPattern は漢数字を書き換える (二 → [ニ二] など) ため、漢数字を含む先読みは変換後に付ける
        const pattern =
          toRegexPattern(
            `^${chomeNamePart}(${chomeNum}|${canonicalizeNumerals(chomeNum)})`,
          ) + '(?![0-9〇一二三四五六七八九十百千])'
        patterns.push([
          'originalTown' in town ? town.originalTown : town,
          pattern,
        ])
      }

      return patterns
    },
  )

export const getSameNamedPrefectureCityRegexPatterns = (
  prefApi: PrefectureApi,
) => {
  if (typeof cachedSameNamedPrefectureCityRegexPatterns !== 'undefined') {
    return cachedSameNamedPrefectureCityRegexPatterns
  }

  const prefList = prefApi.data
  const _prefs = prefList.map((pref) => {
    return pref.pref.replace(/[都|道|府|県]$/, '')
  })

  cachedSameNamedPrefectureCityRegexPatterns = []
  for (const pref of prefList) {
    for (const city of pref.cities) {
      const cityN = cityName(city)

      // 「福島県石川郡石川町」のように、市の名前が別の都道府県名から始まっているケースも考慮する。
      for (let j = 0; j < _prefs.length; j++) {
        if (cityN.indexOf(_prefs[j]) === 0) {
          cachedSameNamedPrefectureCityRegexPatterns.push([
            `${pref.pref}${cityN}`,
            `^${cityN}`,
          ])
        }
      }
    }
  }

  return cachedSameNamedPrefectureCityRegexPatterns
}
