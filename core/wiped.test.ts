import 'fake-indexeddb/auto'
import { forceCloseDatabase, IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { github, steps } from '../testing/github.ts'
import { shelf } from '../testing/shelf.ts'
import { createDb } from './db.ts'
import { createSync } from './sync.ts'

/**
 * Данные сайта стёрты, а страница жива (Я-56, п. 6): браузер закрывает
 * соединение и удаляет базы. Прежний код завёл бы на их месте пустую и отправил
 * её на сервер поверх настоящих файлов. Здесь — что этого не бывает, когда бы
 * ни стёрли и кто бы пустую базу ни завёл.
 */

const WIPED = 'Данные приложения на этом устройстве стёрты'

let opened: IDBDatabase[] = []

beforeEach(() => {
  const factory = new IDBFactory()
  globalThis.indexedDB = factory
  opened = []
  const open = factory.open.bind(factory)
  vi.spyOn(factory, 'open').mockImplementation((...args) => {
    const request = open(...args)
    request.addEventListener('success', () => opened.push(request.result))
    return request
  })
  vi.stubGlobal('reportError', () => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

/** Как в Chrome: соединения закрыты с событием `close`, баз нет. */
async function wipe(): Promise<void> {
  // Тип у подделки описан как класс, а нужна сама база.
  for (const database of opened.splice(0)) forceCloseDatabase(database as never)
  await steps(30)
  for (const name of ['polka', 'family']) await remove(name)
}

function remove(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
  })
}

async function page() {
  const db = createDb(shelf)
  const sync = createSync(shelf, db)
  await sync.saveConfig({ enabled: true, repo: 'me/data', token: 'github_pat_x' })
  return { db, sync }
}

const shelfOf = (id: string) => ({ id, updatedAt: '', name: id, order: 0 })

/** Стирает один раз — когда до сервера дойдёт запрос, подходящий под `at`. */
function wipingAt(at: (path: string, method: string) => boolean, after: () => Promise<unknown> = async () => {}) {
  const state = { armed: false }
  const server = github(
    () => 0,
    async (path, method) => {
      if (!state.armed || !at(path, method)) return
      state.armed = false
      await wipe()
      await after()
    },
  )
  vi.stubGlobal('fetch', server.fetch)
  return { server, arm: () => (state.armed = true) }
}

const blob = (path: string) => path.includes('/git/blobs/')
const commit = (path: string) => path.includes('/git/commits')

describe('данные сайта стёрты посреди обмена — на сервере всё цело', () => {
  /** На сервере лежит полка и цитата первого устройства и свежий файл второго. */
  async function filled(at: (path: string, method: string) => boolean, after?: () => Promise<unknown>) {
    const { server, arm } = wipingAt(at, after)
    const first = await page()
    await first.db.put('shelves', shelfOf('полка'))
    await first.db.put('quotes', { id: 'q', updatedAt: '', bookId: 'b', text: 'цитата' })
    await first.sync.syncNow()

    const own = globalThis.indexedDB
    globalThis.indexedDB = new IDBFactory()
    const second = await page()
    await second.db.put('sessions', { id: 's', updatedAt: '', date: '2026-12-24', bookId: 'b', minutes: 5 })
    await second.sync.syncNow()
    globalThis.indexedDB = own
    return { ...first, server, arm }
  }

  function intact(server: ReturnType<typeof github>) {
    expect(server.file('shelves.json')).toContain('полка')
    expect(server.file('quotes.json')).toContain('цитата')
  }

  it('пока качали чужое: проход останавливается и говорит почему', async () => {
    const { sync, server, arm } = await filled(blob)
    arm()
    await sync.syncNow()
    intact(server)
    expect(sync.getStatus()).toMatchObject({ state: 'error', error: expect.stringContaining(WIPED) })
  })

  it('пока отправляли: перезагрузил, вписал токен — записи вернулись с сервера', async () => {
    const { db, sync, server, arm } = await filled(commit)
    await db.put('shelves', shelfOf('ещё'))
    arm()
    await sync.syncNow()

    const again = await page()
    await again.sync.syncNow()
    intact(server)
    expect((await again.db.getAll('shelves')).map(({ id }) => id).sort()).toEqual(['ещё', 'полка'])
  })

  it('пустую базу успела завести другая вкладка — это не та база', async () => {
    const { sync, server, arm } = await filled(blob, () => createDb(shelf).ready())
    arm()
    await sync.syncNow()
    intact(server)
    expect(sync.getStatus().error).toContain(WIPED)
  })
})

describe('пустую на месте стёртой страница за свою не принимает', () => {
  it('запись отказывает словами, а перезагруженная страница пишет', async () => {
    const db = createDb(shelf)
    await db.put('shelves', shelfOf('a'))
    await wipe()
    await expect(db.put('shelves', shelfOf('b'))).rejects.toThrow(WIPED)
    await expect(db.getAll('shelves')).rejects.toThrow(WIPED)

    const reloaded = createDb(shelf)
    await reloaded.put('shelves', shelfOf('c'))
    expect((await reloaded.getAll('shelves')).map(({ id }) => id)).toEqual(['c'])
  })

  it('базу удалили без события `close` — тоже', async () => {
    const db = createDb(shelf)
    await db.put('shelves', shelfOf('a'))
    await remove('polka')
    await expect(db.getAll('shelves')).rejects.toThrow(WIPED)
  })

  it('соединение закрылось, а база на месте — работает дальше, и у прежней базы без метки', async () => {
    const before = createDb(shelf)
    await before.put('shelves', shelfOf('a'))
    await before.meta.remove('baseId')
    await before.close()

    const db = createDb(shelf)
    await db.put('shelves', shelfOf('b'))
    for (const database of opened.splice(0)) forceCloseDatabase(database as never)
    await steps(30)
    expect((await db.getAll('shelves')).map(({ id }) => id).sort()).toEqual(['a', 'b'])
  })
})

describe('место кончилось, и метка не записалась', () => {
  /** Прежняя база без метки; дальше место кончилось: запись отменяет транзакцию. */
  async function full() {
    const before = createDb(shelf)
    await before.put('shelves', shelfOf('a'))
    await before.meta.remove('baseId')
    await before.close()

    const { put } = IDBObjectStore.prototype
    return vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      const request = put.apply(this, args)
      this.transaction.abort()
      return request
    })
  }

  it('записи читаются, копия данных выгружается; место нашлось — это по-прежнему та же база', async () => {
    const quota = await full()
    const db = createDb(shelf)
    expect((await db.exportAll()).data.shelves.map(({ id }) => id)).toEqual(['a'])

    quota.mockRestore()
    // Метку тем временем поставила другая вкладка, а соединение закрылось.
    await createDb(shelf).ready()
    for (const database of opened.splice(0)) forceCloseDatabase(database as never)
    await steps(30)
    await db.put('shelves', shelfOf('b'))
    expect((await db.getAll('shelves')).map(({ id }) => id).sort()).toEqual(['a', 'b'])
  })

  it('стёрли, чтобы освободить место, — пустую базу за свою не принимает и без метки', async () => {
    const quota = await full()
    const db = createDb(shelf)
    await db.getAll('shelves')
    quota.mockRestore()
    await wipe()
    await expect(db.getAll('shelves')).rejects.toThrow(WIPED)
    await expect(db.getAll('shelves')).rejects.toThrow(WIPED)
  })
})
