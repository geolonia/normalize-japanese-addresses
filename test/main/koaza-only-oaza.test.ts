import { describe, test, before, after } from 'node:test'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import assert from 'node:assert'
import { normalize, config } from '../../src/main-node'

const API_BASE = 'https://japanese-addresses-v2.geoloniamaps.com/api'

async function download(file: string) {
  const resp = await fetch(`${API_BASE}/${file}`)
  if (!resp.ok) throw new Error(`Failed to fetch ${file}: ${resp.status}`)
  return resp.text()
}

// 新しい住所データでは、旭市の大字「ニ」が「ニ字町」「ニ字駒形」などの小字に分かれ、
// 小字のない「ニ」の町字がなくなる (#260)。
// その形を再現するため、旭市の町字一覧を固定したデータを file:// で読ませる。
describe(`小字だけに分かれた大字 (#260)`, () => {
  let tmpdir: string
  const originalApi = config.japaneseAddressesApi
  before(async () => {
    tmpdir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'koaza-only-'))
    const write = async (file: string, body: string) => {
      const out = path.join(tmpdir, file)
      await fs.promises.mkdir(path.dirname(out), { recursive: true })
      await fs.promises.writeFile(out, body)
    }
    await write('ja.json', await download('ja.json'))

    // 旭市の町字一覧は配信データに依存させず、「ニ」が小字だけに分かれた形で固定する。
    // 配信データが同じ形に更新されても、このテストはそのまま動く。
    const point = [140.629849, 35.720513]
    const api = {
      meta: { updated: 1735102670 },
      data: [
        { machiaza_id: '0043001', oaza_cho: 'ニ', koaza: '字町', point },
        { machiaza_id: '0043002', oaza_cho: 'ニ', koaza: '字駒形', point },
      ],
    }
    await write('ja/千葉県/旭市.json', JSON.stringify(api))

    config.japaneseAddressesApi = `file://${tmpdir}/ja`
  })

  after(async () => {
    config.japaneseAddressesApi = originalApi
    await fs.promises.rm(tmpdir, { recursive: true, force: true })
  })

  test(`大字だけの入力は小字「字町」に一致しない`, async () => {
    for (const address of [
      '千葉県旭市ニ１',
      '千葉県旭市ニの１',
      '千葉県旭市ニ',
    ]) {
      const res = await normalize(address)
      assert.strictEqual(res.city, '旭市', address)
      assert.strictEqual(res.town, undefined, address)
      assert.strictEqual(res.level, 2, address)
    }
  })

  test(`小字まである入力は小字に一致する`, async () => {
    const cases: [string, string][] = [
      ['千葉県旭市ニ字町１', 'ニ字町'],
      ['千葉県旭市ニ町１', 'ニ字町'],
      ['千葉県旭市ニ字駒形１', 'ニ字駒形'],
    ]
    for (const [address, town] of cases) {
      const res = await normalize(address)
      assert.strictEqual(res.town, town, address)
      assert.strictEqual(res.other, '1', address)
      assert.strictEqual(res.level, 3, address)
    }
  })
})
