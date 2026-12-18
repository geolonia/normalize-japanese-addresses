import { Config } from './normalize'

// export const defaultEndpoint = 'http://localhost:8080/api/ja'
export const defaultEndpoint =
  'https://japanese-addresses-v2.geoloniamaps.com/api/ja'

export const currentConfig: Config = {
  japaneseAddressesApi: defaultEndpoint,
  cacheSize: 1_000,
}

export type FetchOptions = {
  offset?: number
  length?: number
}

export type FetchResponseLike = {
  json: () => Promise<unknown>
  text: () => Promise<string>
  ok: boolean
  /**
   * HTTP のステータスコード。
   * 再試行するべき失敗かどうかの判定に使う。ファイルシステムから読む場合など、
   * ステータスコードの概念が無い実装では省略できる。
   */
  status?: number
  /**
   * 失敗が再試行で回復しうるかどうか。
   * 省略時は status から判定する。ファイルシステムからの読み取りのように
   * 失敗が決定的な実装では false を指定する。
   */
  retryable?: boolean
  /**
   * 応答ヘッダー。429 / 503 の `Retry-After` を読むために使う。
   * ヘッダーの概念が無い実装では省略できる。
   */
  headers?: { get: (name: string) => string | null }
}

export type FetchLike = (
  input: string,
  options?: FetchOptions,
) => Promise<FetchResponseLike>

/**
 * @internal
 */
export const __internals: { fetch: FetchLike } = {
  // default fetch
  fetch: (input: string, options) => {
    const o = options || {}
    const url = new URL(`${currentConfig.japaneseAddressesApi}${input}`)
    if (currentConfig.geoloniaApiKey) {
      url.searchParams.set('geolonia-api-key', currentConfig.geoloniaApiKey)
    }
    const headers: HeadersInit = {}
    if (typeof o.length !== 'undefined' && typeof o.offset !== 'undefined') {
      headers['Range'] = `bytes=${o.offset}-${o.offset + o.length - 1}`
    }
    let globalFetch: typeof fetch
    if (typeof fetch !== 'undefined') {
      globalFetch = fetch
    } else if (typeof window !== 'undefined') {
      globalFetch = window.fetch
    } else {
      throw new Error('fetch is not available in this environment')
    }
    return globalFetch(url.toString(), {
      headers,
    })
  },
}
