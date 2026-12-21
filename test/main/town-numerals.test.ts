import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type {
  MachiAzaApi,
  PrefectureApi,
} from '@geolonia/japanese-addresses-v2'
import { normalize, config } from '../../src/main-node'

test('matches kanji input against numeric town names without changing the returned name', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nja-town-numerals-'))
  const endpoint = config.japaneseAddressesApi
  const meta = { updated: 1 }
  const prefectures: PrefectureApi = {
    meta,
    data: [
      {
        code: 10006,
        pref: '北海道',
        pref_k: '',
        pref_r: '',
        point: [141, 43],
        cities: [
          {
            code: 11053,
            city: '札幌市',
            city_k: '',
            city_r: '',
            ward: '豊平区',
            point: [141, 43],
          },
        ],
      },
    ],
  }
  const towns: MachiAzaApi = {
    meta,
    data: [
      { machiaza_id: '0001000', oaza_cho: '豊平４条', chome: '１丁目' },
      { machiaza_id: '0002000', oaza_cho: '北1０条西' },
      { machiaza_id: '0004000', oaza_cho: '北1０２3条西' },
      { machiaza_id: '0005000', oaza_cho: '北0１条東' },
      { machiaza_id: '0008000', oaza_cho: '北一条東' },
      { machiaza_id: '0009000', oaza_cho: '北0１丁目' },
      { machiaza_id: '0006000', oaza_cho: '北0条南' },
      { machiaza_id: '0007000', oaza_cho: '北00条北' },
      { machiaza_id: '0003000', oaza_cho: '豊平' },
    ],
  }
  try {
    const townDir = join(dir, 'ja', '北海道')
    await mkdir(townDir, { recursive: true })
    await writeFile(join(dir, 'ja.json'), JSON.stringify(prefectures))
    await writeFile(join(townDir, '札幌市豊平区.json'), JSON.stringify(towns))
    config.japaneseAddressesApi = pathToFileURL(join(dir, 'ja')).href

    for (const [input, town, id] of [
      ['豊平四条一丁目', '豊平４条１丁目', '0001000'],
      ['豊平4条1丁目', '豊平４条１丁目', '0001000'],
      ['豊平４条１丁目', '豊平４条１丁目', '0001000'],
      ['北十条西', '北1０条西', '0002000'],
      ['北10条西', '北1０条西', '0002000'],
      ['北千二十三条西', '北1０２3条西', '0004000'],
      ['北1023条西', '北1０２3条西', '0004000'],
      ['北01条東', '北0１条東', '0005000'],
      ['北1条東', '北0１条東', '0005000'],
      ['北一条東', '北一条東', '0008000'],
      ['北一丁', '北0１丁目', '0009000'],
      ['北〇条南', '北0条南', '0006000'],
      ['北〇条北', '北00条北', '0007000'],
    ]) {
      const result = await normalize(`北海道札幌市豊平区${input}`, { level: 3 })
      assert.equal(result.level, 3, input)
      assert.equal(result.town, town, input)
      assert.equal(result.metadata.machiAza?.machiaza_id, id, input)
      assert.equal(result.other, '', input)
    }

    const wrongCounter = await normalize('北海道札幌市豊平区北十丁目西', {
      level: 3,
    })
    assert.equal(wrongCounter.level, 2)
    assert.equal(wrongCounter.metadata.machiAza, undefined)

    const wrongMixedDigits = await normalize('北海道札幌市豊平区北123条西', {
      level: 3,
    })
    assert.equal(wrongMixedDigits.level, 2)
    assert.equal(wrongMixedDigits.metadata.machiAza, undefined)
  } finally {
    config.japaneseAddressesApi = endpoint
    await rm(dir, { recursive: true, force: true })
  }
})
