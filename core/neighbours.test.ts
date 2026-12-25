import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { shelf, type Shelf } from '../testing/shelf.ts'
import { createDb, type Db } from './db.ts'
import { createSync, QUIET_MS } from './sync.ts'
import type { ShelfStores } from '../testing/shelf.ts'

/** Два окна одного приложения (Я-66): одна база, два соединения, канал — настоящий. */

const shelfOf = (id: string, name: string, order = 0): Shelf => ({ id, updatedAt: '', name, order })

type Seen = { store: string; origin: string }

async function open(): Promise<{ db: Db<ShelfStores>; seen: Seen[] }> {
  const db = createDb(shelf)
  const seen: Seen[] = []
  db.onChange(({ store, origin }) => seen.push({ store, origin }))
  await db.ready()
  return { db, seen }
}

/** Сообщение идёт через канал: дать ему дойти — или не дойти. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

let first: Awaited<ReturnType<typeof open>>
let second: Awaited<ReturnType<typeof open>>

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory()
  first = await open()
  second = await open()
})

afterEach(async () => {
  await first.db.close()
  await second.db.close()
  vi.unstubAllGlobals()
})

describe('соседнее окно', () => {
  it('исправленное во втором первое узнаёт — и своей правкой не стирает', async () => {
    await first.db.put('shelves', shelfOf('a', 'Опечатка'))
    // Экран первого: держит прочитанное, перечитывает по событию — как хуки приложений.
    let shown = await first.db.get('shelves', 'a')
    first.db.onChange(() => void first.db.get('shelves', 'a').then((record) => (shown = record)))

    await second.db.put('shelves', shelfOf('a', 'Исправлено'))
    await settle()
    if (shown) await first.db.put('shelves', { ...shown, order: 5 })
    expect(await second.db.get('shelves', 'a')).toMatchObject({ name: 'Исправлено', order: 5 })
  })

  it('каждый слышит другого один раз, себя — нет, и по кругу не ходит', async () => {
    await second.db.put('shelves', shelfOf('a', 'Полка'))
    await settle()
    expect(second.seen).toEqual([{ store: 'shelves', origin: 'local' }])
    expect(first.seen).toEqual([{ store: 'shelves', origin: 'remote' }])
  })

  it('пришедшее с сервера и загруженное из файла — тоже: их принесло одно окно', async () => {
    await second.db.merge('shelves', [{ ...shelfOf('a', 'С сервера'), updatedAt: '2026-01-01T00:00:00.000Z' }], 'remote')
    await second.db.merge('quotes', [{ id: 'q', updatedAt: '2026-01-01T00:00:00.000Z', bookId: 'b', text: '' }], 'imported')
    await settle()
    expect(first.seen).toEqual([
      { store: 'shelves', origin: 'remote' },
      { store: 'quotes', origin: 'remote' },
    ])
  })

  it('удалённое и возвращённое — по разу', async () => {
    await second.db.put('shelves', shelfOf('a', 'Полка'))
    await second.db.remove('shelves', 'a')
    await second.db.restore([{ store: 'shelves', id: 'a' }])
    await settle()
    expect(first.seen).toHaveLength(3)
  })

  it('ничего не записалось — молчит', async () => {
    await second.db.putMany('shelves', [])
    await second.db.restore([{ store: 'shelves', id: 'нет' }])
    await settle()
    expect(first.seen).toEqual([])
  })

  it('прежнее ядро шлёт в тот же канал тем же видом; чужое и кривое — мимо', async () => {
    const old = new BroadcastChannel('polka:changed')
    old.postMessage(['shelves'])
    old.postMessage(['settings'])
    old.postMessage('что-то')
    await settle()
    old.close()
    expect(first.seen).toEqual([{ store: 'shelves', origin: 'remote' }])
  })

  it('браузер без канала — запись как всегда', async () => {
    await first.db.close()
    vi.stubGlobal('BroadcastChannel', undefined)
    const alone = await open()
    await alone.db.put('shelves', shelfOf('a', 'Полка'))
    expect(await alone.db.count('shelves')).toBe(1)
    await alone.db.close()
  })

  it('правка соседа отправку в этом окне не запускает — отправит он сам', async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    vi.stubGlobal('fetch', fetch)
    vi.stubGlobal('window', new EventTarget())
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
    const sync = createSync(shelf, first.db)
    const stop = sync.startAutoSync()
    await settle()
    // Настроили после прохода на старте: он в сеть не ходил.
    await sync.saveConfig({ enabled: true, repo: 'me/data', token: 'github_pat_x' })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const wait = async () => {
        for (let i = 0; i < 100; i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
      }
      await second.db.put('shelves', shelfOf('a', 'Полка'))
      await wait()
      expect(first.seen).toEqual([{ store: 'shelves', origin: 'remote' }])
      await vi.advanceTimersByTimeAsync(QUIET_MS * 2)
      await wait()
      expect(fetch).not.toHaveBeenCalled()

      // Своя — запускает: иначе проверка ничего не значит.
      await first.db.put('shelves', shelfOf('b', 'Своя'))
      await vi.advanceTimersByTimeAsync(QUIET_MS)
      await wait()
      expect(fetch).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      stop()
    }
  })
})

/** Типов node в проекте нет. */
declare const setImmediate: (run: () => void) => void
