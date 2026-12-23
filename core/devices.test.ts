import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { shelf, type Shelf, type ShelfStores } from '../testing/shelf.ts'
import { createDb } from './db.ts'
import { GitHubError, blobSha } from './github.ts'
import type { Client } from './github.ts'
import { createSync } from './sync.ts'
import type { Ports, ShaByPath } from './sync.ts'

/**
 * Два устройства и один репозиторий: у каждого своя настоящая база ядра
 * и настоящий проход. Здесь — то, чего по одному устройству не видно:
 * доживает ли правка до второго, если часы у них разные.
 *
 * Приложение — подставная «Полка» (Р-47 «Трапезы»).
 */

/** GitHub в памяти: дерево коммитов, ветка сдвигается только «fast forward». */
function repository(): Client {
  const commits = new Map<string, { parent: string | null; files: Record<string, string> }>([
    ['c0', { parent: null, files: { 'README.md': 'x' } }],
  ])
  const blobs = new Map<string, string>()
  let head = 'c0'
  const filesOf = (commit: string) => commits.get(commit)?.files ?? {}

  return {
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
async function device(api: Client) {
  globalThis.indexedDB = new IDBFactory()
  const db = createDb(shelf)
  await db.ready()
  const { runSync } = createSync(shelf, db)
  let remembered: ShaByPath = {}
  const ports: Ports<ShelfStores> = {
    readAll: async () => (await db.exportAll()).data,
    merge: (store, records) => db.merge(store, records as never, 'remote'),
    listDirty: db.listDirty,
    clearDirty: db.clearDirty,
    remembered: async () => remembered,
    remember: async (shas) => {
      remembered = shas
    },
  }
  return { db, sync: () => runSync(api, ports, { pause: async () => {} }) }
}

const clock = (at: string) => vi.setSystemTime(new Date(at))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
})
afterEach(() => {
  vi.useRealTimers()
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
