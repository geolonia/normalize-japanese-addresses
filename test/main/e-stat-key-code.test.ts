import { describe, test, before, after } from 'node:test'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import assert from 'node:assert'
import { normalize, config } from '../../src/main-node'

// 住所データ (japanese-addresses-v2) の町字に e_stat_key_code が入っていれば、
// 正規化の結果の metadata.machiAza でもそのまま返ることを確かめる (#300)。
// 実際の API の台東区の町字一覧に、v2 が付けるのと同じ値を足したものを file:// で読ませる。

async function download(file: string, destDir: string): Promise<string> {
  const resp = await fetch(
    `https://japanese-addresses-v2.geoloniamaps.com/api/${file}`,
  )
  if (!resp.ok) {
    throw new Error(`${file}: HTTP ${resp.status}`)
  }
  const outputFile = path.join(destDir, file)
  await fs.promises.mkdir(path.dirname(outputFile), { recursive: true })
  await fs.promises.writeFile(outputFile, Buffer.from(await resp.arrayBuffer()))
  return outputFile
}

type MachiAzaFile = {
  data: { oaza_cho?: string; chome?: string; e_stat_key_code?: string }[]
}

describe(`e-Stat の区域コード (e_stat_key_code)`, () => {
  let tmpdir: string
  before(async () => {
    tmpdir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'nja-e-stat-key-code-'),
    )
    await download('ja.json', tmpdir)
    const taito = await download('ja/東京都/台東区.json', tmpdir)
    const api = JSON.parse(
      await fs.promises.readFile(taito, 'utf8'),
    ) as MachiAzaFile
    for (const ma of api.data) {
      delete ma.e_stat_key_code
      if (ma.oaza_cho === '上野公園') {
        ma.e_stat_key_code = '131060060'
      }
    }
    await fs.promises.writeFile(taito, JSON.stringify(api))
    config.japaneseAddressesApi = `file://${tmpdir}/ja`
  })

  after(async () => {
    await fs.promises.rm(tmpdir, { recursive: true, force: true })
  })

  test(`町字に e_stat_key_code があれば metadata.machiAza で返す`, async () => {
    const res = await normalize('東京都台東区上野公園')
    assert.strictEqual(res.level, 3)
    assert.strictEqual(res.metadata.machiAza?.e_stat_key_code, '131060060')
  })

  test(`町字に e_stat_key_code が無ければ返さない`, async () => {
    const res = await normalize('東京都台東区上野一丁目')
    assert.strictEqual(res.level, 3)
    assert.ok(res.metadata.machiAza)
    assert.ok(!('e_stat_key_code' in res.metadata.machiAza))
  })

  test(`町字まで分からなければ metadata.machiAza は無い`, async () => {
    const res = await normalize('東京都台東区')
    assert.strictEqual(res.level, 2)
    assert.strictEqual(res.metadata.machiAza, undefined)
  })
})
