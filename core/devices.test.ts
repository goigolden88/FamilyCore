import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { shelf, shelfConfig, type Shelf, type ShelfStores } from '../testing/shelf.ts'
import { createDb } from './db.ts'
import { GitHubError, blobSha } from './github.ts'
import type { Client } from './github.ts'
import { createSync } from './sync.ts'
import type { Ports, ShaByPath } from './sync.ts'

/**
 * Несколько устройств и один репозиторий: у каждого своя настоящая база ядра
 * и настоящий проход. Здесь — то, чего по одному устройству не видно:
 * доживает ли правка до второго, если часы у них разные.
 *
 * Приложение — подставная «Полка» (Р-47 «Трапезы»).
 */

/** GitHub в памяти: дерево коммитов, ветка сдвигается только «fast forward». */
function repository(): Client & { count: () => number } {
  const commits = new Map<string, { parent: string | null; files: Record<string, string> }>([
    ['c0', { parent: null, files: { 'README.md': 'x' } }],
  ])
  const blobs = new Map<string, string>()
  let head = 'c0'
  const filesOf = (commit: string) => commits.get(commit)?.files ?? {}

  return {
    /** Сколько коммитов в репозитории. */
    count: () => commits.size,
    tokenExpiry: () => null,
    info: () => Promise.reject(new Error('здесь не зовётся')),
    createFirst: () => Promise.reject(new Error('здесь не зовётся')),
    head: async () => head,
    tree: async (commit) =>
      Promise.all(
        Object.entries(filesOf(commit)).map(async ([path, content]) => {
          const sha = await blobSha(content)
          blobs.set(sha, content)
          return { path, sha, type: 'blob' as const }
        }),
      ),
    blob: async (sha) => blobs.get(sha) ?? '',
    commit: async ({ parent, files }) => {
      const id = `c${commits.size}`
      const added = Object.fromEntries(files.map((file) => [file.path, file.content]))
      commits.set(id, { parent, files: { ...filesOf(parent ?? ''), ...added } })
      return id
    },
    moveBranch: async (commit) => {
      if (commits.get(commit)?.parent !== head) throw new GitHubError('гонка', { conflict: true })
      head = commit
    },
  }
}

/** Устройство: своя фабрика баз, поэтому базы одного имени друг друга не видят. */
async function device(api: Client, config = shelf) {
  globalThis.indexedDB = new IDBFactory()
  const db = createDb(config)
  await db.ready()
  const { runSync } = createSync(config, db)
  let remembered: ShaByPath = {}
  const ports: Ports<ShelfStores> = {
    readAll: async () => (await db.exportAll()).data,
    merge: (store, records, ties) => db.merge(store, records as never, 'remote', ties),
    listDirty: db.listDirty,
    clearDirty: db.clearDirty,
    remembered: async () => remembered,
    remember: async (shas) => {
      remembered = shas
    },
  }
  return { db, sync: () => runSync(api, ports, { pause: async () => {} }) }
}

const clock = (at: string | number) => vi.setSystemTime(new Date(at))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('часы телефона впереди на два часа', () => {
  async function typo() {
    const api = repository()
    const phone = await device(api)
    const laptop = await device(api)

    clock('2026-12-23T14:00:00Z') // на деле 12:00
    await phone.db.put('shelves', { id: 'k', updatedAt: '', name: 'Опечтка', order: 0 })
    await phone.sync()
    clock('2026-12-23T12:30:00Z')
    await laptop.sync()

    const round = async () => {
      for (const each of [laptop, phone, laptop]) await each.sync()
      return Promise.all([phone, laptop].map((each) => each.db.get('shelves', 'k')))
    }
    return { phone, laptop, round }
  }

  it('исправленное на ноутбуке остаётся исправленным на обоих', async () => {
    const { laptop, round } = await typo()
    const seen = await laptop.db.get('shelves', 'k')
    await laptop.db.put('shelves', { ...(seen as Shelf), name: 'Исправлено' })
    expect((await round()).map((record) => record?.name)).toEqual(['Исправлено', 'Исправлено'])
  })

  it('удалённое на ноутбуке не возвращается', async () => {
    const { laptop, round } = await typo()
    await laptop.db.remove('shelves', 'k')
    expect((await round()).map((record) => record?.deleted)).toEqual([true, true])
  })

  it('следующая правка на телефоне — снова последняя: порядок правок сохраняется', async () => {
    const { phone, laptop, round } = await typo()
    const seen = await laptop.db.get('shelves', 'k')
    await laptop.db.put('shelves', { ...(seen as Shelf), name: 'Исправлено' })
    await round()
    clock('2026-12-23T14:45:00Z') // на деле 12:45
    await phone.db.put('shelves', { ...(seen as Shelf), name: 'Ещё лучше' })
    await phone.sync()
    expect((await round()).map((record) => record?.name)).toEqual(['Ещё лучше', 'Ещё лучше'])
  })
})

describe('возвращённое побеждает надгробие (Я-54)', () => {
  it('удалил на телефоне, разошлось, вернул на ноутбуке с отстающими часами — вернулось везде', async () => {
    const api = repository()
    const phone = await device(api)
    const laptop = await device(api)
    clock('2026-12-23T14:00:00Z')
    await phone.db.put('shelves', { id: 'k', updatedAt: '', name: 'Отпуск', order: 0 })
    await phone.db.remove('shelves', 'k')
    await phone.sync()

    clock('2026-12-23T12:30:00Z') // часы ноутбука на полтора часа позади
    await laptop.sync()
    expect((await laptop.db.get('shelves', 'k'))?.deleted).toBe(true)
    expect(await laptop.db.restore([{ store: 'shelves', id: 'k' }])).toBe(1)
    for (const each of [laptop, phone, laptop, phone]) await each.sync()

    for (const { db } of [phone, laptop]) {
      const record = await db.get('shelves', 'k')
      expect(record?.name).toBe('Отпуск')
      expect(record?.deleted).toBeUndefined()
    }
  })
})

/** Случайность с зерном: упавший прогон повторяется точь-в-точь. */
function random(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

describe('устройства сходятся', () => {
  const HOUR = 3600e3
  const NOON = Date.parse('2026-12-23T12:00:00Z')
  const OLD = '2000-01-01T00:00:00.000Z'

  it('двое без связи правят одну запись «из будущего» с одинаковой добавкой', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const api = repository()
    const phone = await device(api)
    const laptop = await device(api)
    clock(NOON + 2 * HOUR)
    await phone.db.put('shelves', { id: 'k', updatedAt: '', name: 'Опечтка', order: 0 })
    await phone.sync()
    clock(NOON)
    await laptop.sync()

    await laptop.db.put('shelves', { id: 'k', updatedAt: '', name: 'Исправлено', order: 0 })
    await phone.db.remove('shelves', 'k') // часы телефона уже поправили
    for (const each of [laptop, phone, laptop]) await each.sync()

    const settled = api.count()
    for (const each of [phone, laptop, phone]) await each.sync()
    expect(api.count()).toBe(settled)
    const [one, two] = await Promise.all([phone, laptop].map((each) => each.db.get('shelves', 'k')))
    expect(one).toEqual(two)
    expect(one).toMatchObject({ name: 'Исправлено' })
  })

  it('ничья с файлом прежней версии схемы не откатывает миграцию', async () => {
    const api = repository()
    const behind = await device(api)
    const migration = { to: 2, note: 'новое поле', additive: true, run: () => {} }
    const updated = await device(api, shelfConfig({ schemaVersion: 2, migrations: [migration] }))
    const record = { id: 'k', updatedAt: OLD, order: 0 }
    await behind.db.merge('shelves', [{ ...record, name: 'прежняя форма' }], 'imported')
    await behind.sync()
    // Миграция поменяла запись, времени не тронув.
    await updated.db.merge('shelves', [{ ...record, name: 'после миграции' }], 'imported')
    await updated.sync()
    expect(await updated.db.get('shelves', 'k')).toMatchObject({ name: 'после миграции' })
  })

  // Сокращённый прогон: полный — 400 зёрен на набор часов, и в смеси
  // с прежним ядром, — Журнал, 23.12.2026.
  it.each([
    ['верные', [0, 0, 0]],
    ['одно на два часа впереди', [2 * HOUR, 0, 0]],
    ['у всех разные', [0, -3 * HOUR, 5 * HOUR]],
  ])('случайные правки, удаления и начальные наборы трёх устройств; часы — %s', async (_, offsets) => {
    for (let seed = 1; seed <= 8; seed += 1) {
      const next = random(seed * 7919)
      vi.spyOn(Math, 'random').mockImplementation(next)
      const api = repository()
      const devices = [await device(api), await device(api), await device(api)]
      let now = NOON

      const act = async (index: number, work: (one: (typeof devices)[number]) => Promise<unknown>) => {
        const one = devices[index]
        if (!one) return
        clock(now + (offsets[index] ?? 0))
        await work(one)
      }

      for (let step = 0; step < 50; step += 1) {
        now += 1 + Math.floor(next() * HOUR * 0.3)
        const index = Math.floor(next() * 3)
        const id = `k${Math.floor(next() * 3)}`
        const what = next()
        await act(index, ({ db, sync }) => {
          if (what < 0.35) return sync()
          if (what < 0.7) return db.put('shelves', { id, updatedAt: '', name: `v${step}`, order: 0 })
          if (what < 0.85) return db.remove('shelves', id)
          // Набор у каждого устройства свой, время — одно и давнее.
          const seeded = `n${Math.floor(what * 100) % 3}`
          return db.merge('shelves', [{ id: seeded, updatedAt: OLD, name: `набор ${index}`, order: index }], 'imported')
        })
      }
      for (let round = 0; round < 3; round += 1) for (const index of [0, 1, 2]) await act(index, ({ sync }) => sync())

      const settled = api.count()
      for (const index of [0, 1, 2]) await act(index, ({ sync }) => sync())
      expect(api.count(), `зерно ${seed}: устройства переписывают друг друга`).toBe(settled)

      const [first, ...rest] = await Promise.all(
        devices.map(({ db }) => db.getAll('shelves', { includeDeleted: true })),
      )
      for (const other of rest) expect(other, `зерно ${seed}`).toEqual(first)
    }
  })
})
