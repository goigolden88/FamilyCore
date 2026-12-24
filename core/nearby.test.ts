import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { github, steps } from '../testing/github.ts'
import { shelfConfig, shelfSummary } from '../testing/shelf.ts'
import { today } from './dates.ts'
import { createDb, family, nearby } from './db.ts'
import { nearbyCalls, nearbyOf, type Nearby } from './nearby.ts'
import { summaryPeriods, type Summary } from './summary.ts'
import { createSync } from './sync.ts'

const DAY = '2026-12-24'

function app(name: string, over: Partial<Nearby> = {}): Nearby {
  return {
    name,
    path: `/${name}/`,
    computedOn: DAY,
    attention: [{ label: 'Ждёт обзора', count: null, day: DAY, link: '/review' }],
    ...over,
  }
}
const calls = (rows: Record<string, unknown>, day = DAY) => nearbyCalls(rows, 'own', day)

describe('кто зовёт рядом — Я-58', () => {
  it('сосед с поводом — строкой со ссылкой на его экран; сам себя не показывает', () => {
    expect(calls({ own: app('Own'), pond: app('Pond') })).toEqual([
      { app: 'Pond', text: 'ждёт обзора', href: '/Pond/#/review' },
    ])
  })

  it('повода нет — строки нет; счёт ноль — не повод', () => {
    expect(calls({ pond: app('Pond', { attention: [] }) })).toEqual([])
    expect(calls({ pond: app('Pond', { attention: [{ label: 'Долги', count: 0, day: DAY, link: '/' }] }) })).toEqual([])
  })

  it('от приложения — один повод, первый у хозяина; счёт и чужой день названы', () => {
    const attention = [
      { label: 'Приёмы без записи', count: 2, day: '2026-12-23', link: '/week' },
      { label: 'Другое', count: null, day: DAY, link: '/' },
    ]
    expect(calls({ pond: app('Pond', { attention }) }).map(({ text }) => text)).toEqual(['приёмы без записи ·\u00a02, за\u00a023.12'])
  })

  it('не открывали больше недели — молчит', () => {
    expect(calls({ pond: app('Pond', { computedOn: '2026-12-17' }) })).toHaveLength(1)
    expect(calls({ pond: app('Pond', { computedOn: '2026-12-16' }) })).toEqual([])
  })

  it('посчитано «завтра» — часы переводили: молчит, а не зовёт неделями', () => {
    expect(calls({ pond: app('Pond', { computedOn: '2026-12-25' }) })).toEqual([])
  })

  it('не больше двух, и за три дня показываются все трое', () => {
    const rows = { a: app('A'), b: app('B'), c: app('C') }
    const seen = ['2026-12-24', '2026-12-25', '2026-12-26'].map((day) => calls(rows, day).map((call) => call.app).join(''))
    expect(seen).toEqual(['AB', 'BC', 'CA'])
  })

  it('сосед на другом ядре: непонятное пропускается, уводящий адрес — тоже', () => {
    for (const odd of [null, 5, {}, { ...app('P'), attention: 'x' }, { ...app('P'), attention: [null] }, { ...app('P'), computedOn: 'вчера' }]) {
      expect(calls({ odd })).toEqual([])
    }
    for (const path of ['https://evil.example/', '//evil.example/', 'javascript:alert(1)', '/a/../?x=']) {
      expect(calls({ odd: app('P', { path }) })).toEqual([])
    }
  })
})

describe('что приложение кладёт о себе', () => {
  it('только «требует внимания»: ни показателей с деньгами, ни оснований, ни названий', () => {
    const summary: Summary = {
      format: 1,
      computedOn: DAY,
      lastEdit: null,
      periods: summaryPeriods(DAY).map((period) => ({
        ...period,
        through: null,
        metrics: [{ key: 'spent', label: 'Потрачено', value: { money: 123_456, currency: 'PLN' }, basis: 'всего 1234,56' }],
      })),
      attention: [{ key: 'k', label: 'Не внесено', count: 3, day: DAY, link: '/plan', basis: 'на 777 zł' }],
      lists: [{ key: 'l', label: 'Смотрю', names: ['Название'], link: '/', basis: 'одно' }],
    }
    expect(nearbyOf('Пруд', '/Pond/', summary)).toEqual({
      name: 'Пруд',
      path: '/Pond/',
      computedOn: DAY,
      attention: [{ label: 'Не внесено', count: 3, day: DAY, link: '/plan' }],
    })
  })
})

describe('кладёт синхронизация — без сети и без токена', () => {
  const config = shelfConfig({ summary: shelfSummary })
  const db = createDb(config)
  const { saveConfig, syncNow } = createSync(config, db)

  beforeEach(async () => {
    await db.close().catch(() => {})
    globalThis.indexedDB = new IDBFactory()
    await db.put('books', { id: 'b', updatedAt: '', title: 'Секретное название', addedOn: null })
  })
  afterEach(async () => {
    vi.unstubAllGlobals()
    await db.close()
  })

  const lying = async () => {
    // Обмен записи в общую базу не ждёт — даём ей закончиться.
    await steps(50)
    return (await nearby.read()).polka as Nearby | undefined
  }

  it('синхронизация не настроена', async () => {
    expect(await syncNow()).toBeNull()
    expect(await lying()).toEqual({
      name: 'Полка',
      path: '/',
      computedOn: today(),
      attention: [{ label: 'Книги без даты', count: 1, day: today(), link: '/books' }],
    })
  })

  it('сети нет — всё равно свежее; общая база с токеном не тронута', async () => {
    await saveConfig({ enabled: true, repo: 'me/data', token: 'github_pat_x' })
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')))
    await syncNow()
    await db.put('books', { id: 'c', updatedAt: '', title: 'Ещё одна', addedOn: null })
    await syncNow()
    expect((await lying())?.attention[0]?.count).toBe(2)
    expect(await family.read()).toEqual({ token: 'github_pat_x', expires: null, repos: { polka: 'me/data' } })
  })

  it('два приложения пишут разом — друг друга не затирают', async () => {
    await Promise.all([nearby.put('a', app('A')), nearby.put('b', app('B'))])
    expect(Object.keys(await nearby.read())).toEqual(['a', 'b'])
  })

  it('общая база не открылась — обмен этого не замечает', async () => {
    const real = globalThis.indexedDB
    const open = real.open.bind(real)
    vi.spyOn(real, 'open').mockImplementation((name, version) => {
      if (name === 'nearby') throw new Error('нет места')
      return open(name, version)
    })
    expect(await syncNow()).toBeNull()
    expect(await lying().catch(() => 'не открылась')).toBe('не открылась')
  })

  it('общая база не отвечает — обмен её не ждёт', async () => {
    const real = globalThis.indexedDB
    const open = real.open.bind(real)
    vi.spyOn(real, 'open').mockImplementation((name, version) =>
      name === 'nearby' ? ({} as IDBOpenDBRequest) : open(name, version),
    )
    const server = github(() => 0)
    vi.stubGlobal('fetch', server.fetch)
    // Без сети и без токена срез считается отдельно — и тоже не держит.
    expect(await syncNow()).toBeNull()
    await saveConfig({ enabled: true, repo: 'me/data', token: 'github_pat_x' })
    expect(await syncNow()).toMatchObject({ summaryError: null })
    expect(server.text()).toContain('Секретное название')
  })
})
