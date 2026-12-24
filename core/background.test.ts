import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { github, random, steps } from '../testing/github.ts'
import { shelf, shelfConfig, shelfSummary, type Shelf } from '../testing/shelf.ts'
import { createDb, nearby } from './db.ts'
import { createSync, RETRY_MS } from './sync.ts'

/**
 * Обмен в фоне (Я-56): работник и открытая страница — две копии одного кода
 * над одной базой, и сговориться им не о чем. Здесь — что бы они ни делали
 * разом, ничего не теряется: ни записанное человеком посреди обмена, ни
 * пришедшее с другого устройства.
 *
 * GitHub — подставной (`testing/github.ts`); второе устройство отправляет своё
 * тогда же. Каждый ответ приходит через случайное число шагов, так что два
 * прохода всякий раз переплетаются по-своему; зерно — номер прогона.
 */

/** Страница или работник: своё соединение и своё состояние прохода, база — общая. */
async function context(base: IDBFactory, config = shelf) {
  globalThis.indexedDB = base
  const db = createDb(config)
  await db.ready()
  return { db, sync: createSync(config, db) }
}

async function device(config = shelf) {
  const base = new IDBFactory()
  const page = await context(base, config)
  await page.sync.saveConfig({ enabled: true, repo: 'me/data', token: 'github_pat_x' })
  return { page, worker: await context(base, config) }
}

const shelfOf = (id: string, name: string): Shelf => ({ id, updatedAt: '', name, order: 0 })

/** Проигравший гонку проход ждёт секунду-две; здесь ждать нечего. */
async function settled(work: Promise<unknown>): Promise<void> {
  let done = false
  void work.finally(() => (done = true))
  while (!done) {
    await vi.advanceTimersByTimeAsync(500)
    await steps(1)
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('работник и открытая страница обмениваются разом', () => {
  it('ни записанное посреди обмена, ни пришедшее не теряется, очередь пуста', async () => {
    let refused = 0
    for (let seed = 1; seed <= 25; seed += 1) {
      const next = random(seed)
      const server = github(next)
      vi.stubGlobal('fetch', server.fetch)

      const laptop = await device()
      await laptop.page.db.put('shelves', shelfOf('laptop', 'С ноутбука'))
      await laptop.page.sync.syncNow()

      const { page, worker } = await device()
      await page.db.put('shelves', shelfOf('before', 'До обмена'))

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const writing = (async () => {
        for (let i = 0; i < 5; i += 1) {
          await steps(Math.floor(next() * 12))
          await page.db.put('shelves', shelfOf(`during-${i}`, `Посреди ${i}`))
          await page.db.put('shelves', shelfOf('before', `Правка ${i}`))
        }
      })()
      await laptop.page.db.put('shelves', shelfOf('laptop-2', 'С ноутбука тогда же'))
      await settled(Promise.all([page.sync.syncNow(), worker.sync.syncNow(), laptop.page.sync.syncNow(), writing]))
      // Записанное после начала прохода уезжает следующим — как и всегда.
      for (const each of [page, laptop.page, page]) await settled(each.sync.syncNow())
      vi.useRealTimers()

      const names = (await page.db.getAll('shelves')).map(({ name }) => name).sort()
      expect(names).toEqual(['Посреди 0', 'Посреди 1', 'Посреди 2', 'Посреди 3', 'Посреди 4', 'Правка 4', 'С ноутбука', 'С ноутбука тогда же'])
      expect(await page.db.listDirty()).toEqual([])
      expect(page.sync.getStatus()).toMatchObject({ state: 'idle', error: '' })
      for (const name of names) expect(server.text()).toContain(name)

      expect((await laptop.page.db.getAll('shelves')).map(({ name }) => name).sort()).toEqual(names)
      refused += server.refused()
    }
    // Иначе прогоны ничего не доказывают: гонки не было ни разу.
    expect(refused).toBeGreaterThan(5)
  })

  it('работника убили на полпути — страница отправляет всё сама', async () => {
    const server = github(random(1))
    const { page, worker } = await device()
    await page.db.put('shelves', shelfOf('k', 'Записал и закрыл'))

    // Коммит собран, а сдвинуть ветку браузер уже не дал.
    const killed = (async (url: string, init: RequestInit = {}) =>
      init.method === 'PATCH' ? new Promise(() => {}) : server.fetch(url, init)) as unknown as typeof globalThis.fetch
    vi.stubGlobal('fetch', killed)
    void worker.sync.syncNow()
    await steps(200)
    expect(server.text()).not.toContain('Записал и закрыл')

    vi.stubGlobal('fetch', server.fetch)
    await page.sync.syncNow()
    expect(server.text()).toContain('Записал и закрыл')
    expect(await page.db.listDirty()).toEqual([])
  })

  it('соседям по устройству работник кладёт уже с пришедшим (Я-58)', async () => {
    vi.stubGlobal('fetch', github(random(1)).fetch)
    const config = shelfConfig({ summary: shelfSummary })
    const laptop = await device(config)
    await laptop.page.db.put('books', { id: 'b', updatedAt: '', title: 'Без даты', addedOn: null })
    await laptop.page.sync.syncNow()

    const { worker } = await device(config)
    await worker.sync.syncNow()
    await steps(50)
    expect((await nearby.read()).polka).toMatchObject({ attention: [{ label: 'Книги без даты', count: 1 }] })
  })
})

describe('GitHub не ответил за отведённое время', () => {
  it('проход повторяется сам: сеть есть, и её возвращения не дождаться', async () => {
    const server = github(() => 0)
    const { page } = await device()
    await page.db.put('shelves', shelfOf('k', 'По плохой связи'))

    const limit = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort())
    vi.stubGlobal('fetch', () => Promise.reject(new DOMException('вышел', 'TimeoutError')))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await page.sync.syncNow()
    expect(page.sync.getStatus()).toMatchObject({ state: 'error', error: expect.stringContaining('слишком медленная') })

    limit.mockRestore()
    vi.stubGlobal('fetch', server.fetch)
    await vi.advanceTimersByTimeAsync(RETRY_MS - 1)
    await steps(200)
    expect(server.text()).not.toContain('По плохой связи')
    await vi.advanceTimersByTimeAsync(1)
    vi.useRealTimers()
    await vi.waitFor(() => expect(page.sync.getStatus().state).toBe('idle'))
    expect(server.text()).toContain('По плохой связи')
  })

  it('снова не вышло — пауза вдвое дольше, до получаса; удача возвращает минуту', async () => {
    const server = github(() => 0)
    const { page } = await device()
    await page.db.put('shelves', shelfOf('k', 'По плохой связи'))

    let tries = 0
    const slow = () => {
      vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort())
      vi.stubGlobal('fetch', () => {
        tries += 1
        return Promise.reject(new DOMException('вышел', 'TimeoutError'))
      })
    }
    /** Сколько минут до следующей попытки. */
    const pause = async () => {
      const before = tries
      for (let minutes = 1; minutes <= 60; minutes += 1) {
        await vi.advanceTimersByTimeAsync(60_000)
        await steps(100)
        if (tries > before) return minutes
      }
      return null
    }

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    slow()
    await page.sync.syncNow()
    const pauses = []
    for (let i = 0; i < 7; i += 1) pauses.push(await pause())
    expect(pauses).toEqual([1, 2, 4, 8, 16, 30, 30])

    vi.restoreAllMocks()
    vi.stubGlobal('fetch', server.fetch)
    await page.sync.syncNow()
    expect(page.sync.getStatus().state).toBe('idle')
    slow()
    await page.sync.syncNow()
    expect(await pause()).toBe(1)
  })
})
