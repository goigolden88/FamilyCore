import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { github, random, steps } from '../testing/github.ts'
import { shelf, shelfConfig, shelfSummary, type Shelf } from '../testing/shelf.ts'
import { createDb } from './db.ts'
import { ERROR_KEYS, gatherErrors, isErrorsPath, mergeErrors, parseErrors } from './errors.ts'
import { SUMMARY_PATH } from './summary.ts'
import { createSync } from './sync.ts'

/**
 * Ошибки приложения едут в репозиторий данных (Я-65): настоящие базы, настоящий
 * проход, подставной GitHub по HTTP. Главное — два устройства не переписывают
 * друг друга, а ошибка в цикле не превращается в поток коммитов.
 */

const START = Date.parse('2026-12-25T10:00:00.000Z')
const MINUTE = 60_000
const HOUR = 60 * MINUTE

const config = shelfConfig({ summary: shelfSummary })
const book = (id: string): Shelf => ({ id, updatedAt: '', name: id, order: 0 })

async function context(base: IDBFactory) {
  globalThis.indexedDB = base
  const db = createDb(config)
  await db.ready()
  return { db, sync: createSync(config, db) }
}

async function device() {
  const base = new IDBFactory()
  const page = await context(base)
  await page.sync.saveConfig({ enabled: true, repo: 'me/data', token: 'github_pat_x' })
  /** Ошибка страницы — тем же путём, каким её кладёт `ui/report.ts`. */
  const fail = async (message: string) => {
    const error = { at: new Date().toISOString(), message, where: '#/', built: '2026-12-24T00:00:00.000Z' }
    await page.db.settings.set(ERROR_KEYS.log, mergeErrors(await page.db.settings.get(ERROR_KEYS.log), [error]))
  }
  return { ...page, base, fail }
}

let server: ReturnType<typeof github>
let sent: string[]

/** Что увидело бы метаприложение. */
const seen = () =>
  gatherErrors(
    server
      .paths()
      .filter(isErrorsPath)
      .map((id) => ({ id, file: parseErrors(server.file(id))! })),
    Date.now(),
  )

const later = (ms: number) => vi.setSystemTime(Date.now() + ms)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(START)
  sent = []
  server = github(random(1), async (path, method) => {
    if (method === 'GET') sent.push(path)
  })
  vi.stubGlobal('fetch', server.fetch)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('два устройства', () => {
  it('у каждого свой файл; обмениваются по очереди — ни стирания, ни лишних коммитов', async () => {
    const [phone, laptop] = [await device(), await device()]
    await phone.fail('сломалось')
    await laptop.fail('сломалось')
    await laptop.fail('только на ноутбуке')
    for (const each of [phone, laptop]) await each.sync.syncNow()

    expect(seen().map(({ message, count }) => [message, count])).toEqual([
      ['сломалось', 2],
      ['только на ноутбуке', 1],
    ])

    const commits = server.commits()
    const files = server.paths()
    // Неделя заходов без записей: ни одного коммита сверх смены дня среза.
    const summaries = new Set([server.file(SUMMARY_PATH)])
    for (let round = 0; round < 28; round += 1) {
      later(6 * HOUR)
      for (const each of [phone, laptop, phone]) await each.sync.syncNow()
      summaries.add(server.file(SUMMARY_PATH))
    }
    expect(server.commits() - commits).toBe(summaries.size - 1)
    expect(server.paths()).toEqual(files)
    expect(seen().map(({ count }) => count)).toEqual([2, 1])
  })

  it('срез о них не знает: у телефона с ошибками он побайтно тот же, что у ноутбука без них (Я-16)', async () => {
    const [phone, laptop] = [await device(), await device()]
    await phone.fail('сломалось')
    await phone.sync.syncNow()
    const summary = server.file(SUMMARY_PATH)
    expect(summary).not.toContain('сломалось')
    const commits = server.commits()
    await laptop.sync.syncNow()
    expect(server.commits()).toBe(commits)
    expect(server.file(SUMMARY_PATH)).toBe(summary)
  })

  it('обмен разом: гонку проигрывают, ошибки обоих и записи на месте', async () => {
    let refused = 0
    for (let seed = 1; seed <= 15; seed += 1) {
      server = github(random(seed))
      vi.stubGlobal('fetch', server.fetch)
      const [phone, laptop] = [await device(), await device()]
      await phone.fail('на телефоне')
      await laptop.fail('на ноутбуке')
      await phone.db.put('shelves', book('с телефона'))
      await laptop.db.put('shelves', book('с ноутбука'))
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      let done = false
      void Promise.all([phone.sync.syncNow(), laptop.sync.syncNow()]).finally(() => (done = true))
      while (!done) {
        await vi.advanceTimersByTimeAsync(500)
        await steps(1)
      }
      vi.useFakeTimers({ toFake: ['Date'] })
      expect(seen().map(({ message }) => message).sort()).toEqual(['на ноутбуке', 'на телефоне'])
      expect(server.text()).toContain('с телефона')
      expect(server.text()).toContain('с ноутбука')
      refused += server.refused()
    }
    expect(refused).toBeGreaterThan(3)
  })

  it('чужой файл ошибок не скачивается', async () => {
    const [phone, laptop] = [await device(), await device()]
    await phone.fail('сломалось')
    await phone.sync.syncNow()
    await laptop.sync.syncNow()
    sent = []
    later(2 * HOUR)
    await phone.fail('ещё одна')
    await phone.sync.syncNow()
    sent = []
    await laptop.sync.syncNow()
    expect(sent.filter((path) => path.includes('/git/blobs/'))).toEqual([])
  })
})

describe('ошибка в цикле — не поток коммитов', () => {
  it('сто заходов за восемь часов, ошибка на каждом — один коммит; счёт доезжает с записью', async () => {
    const phone = await device()
    await phone.sync.syncNow()
    const commits = server.commits()
    for (let turn = 0; turn < 100; turn += 1) {
      await phone.fail(`нет записи ${turn}`)
      await phone.sync.syncNow()
      later(5 * MINUTE)
    }
    expect(server.commits() - commits).toBe(1)
    expect(seen()[0]?.count).toBe(1)

    await phone.db.put('shelves', book('обед'))
    await phone.sync.syncNow()
    expect(server.commits() - commits).toBe(2)
    expect(seen()[0]?.count).toBe(100)
  })

  it('каждый раз новая — не чаще раза в час', async () => {
    const phone = await device()
    await phone.sync.syncNow()
    const commits = server.commits()
    for (let turn = 0; turn < 60; turn += 1) {
      await phone.fail(`поломка ${'абвгдежзиклмнопрстуфхцчшщэюя'[turn % 28]}`)
      await phone.sync.syncNow()
      later(5 * MINUTE)
    }
    expect(server.commits() - commits).toBeLessThanOrEqual(5)
  })
})

describe('жизнь файла', () => {
  it('без ошибок файла нет вовсе', async () => {
    const phone = await device()
    await phone.db.put('shelves', book('обед'))
    await phone.sync.syncNow()
    expect(server.paths().filter(isErrorsPath)).toEqual([])
  })

  it('журнал очищен — пустеет и файл, и больше не переписывается', async () => {
    const phone = await device()
    await phone.fail('сломалось')
    await phone.sync.syncNow()
    await phone.db.settings.remove(ERROR_KEYS.log)
    later(HOUR)
    await phone.sync.syncNow()
    expect(seen()).toEqual([])
    const commits = server.commits()
    later(HOUR)
    await phone.db.settings.set(ERROR_KEYS.built, 'новая сборка')
    await phone.sync.syncNow()
    expect(server.commits()).toBe(commits)
  })

  it('отдельного обмена ошибка не просит: уезжает ближайшим', async () => {
    const phone = await device()
    await phone.sync.syncNow()
    sent = []
    await phone.fail('сломалось')
    await steps(200)
    expect(sent).toEqual([])
  })

  it('репозиторий сменили — файл ложится и в новый, часа не ждёт', async () => {
    const phone = await device()
    await phone.fail('сломалось')
    await phone.sync.syncNow()
    server = github(random(2))
    vi.stubGlobal('fetch', server.fetch)
    await phone.sync.syncNow()
    expect(seen()).toHaveLength(1)
  })

  it('работник пишет в тот же файл, что и страница', async () => {
    const phone = await device()
    await phone.fail('сломалось')
    await phone.sync.syncNow()
    const worker = await context(phone.base)
    later(HOUR)
    await phone.fail('другая')
    await worker.sync.syncNow()
    expect(server.paths().filter(isErrorsPath)).toHaveLength(1)
    expect(seen()).toHaveLength(2)
  })
})

describe('ошибки обмену не мешают', () => {
  it('устройство без ошибок чужой файл не трогает, своего не заводит', async () => {
    const phone = await device()
    await phone.fail('сломалось')
    await phone.sync.syncNow()
    const files = server.paths().filter(isErrorsPath)
    const laptop = await device()
    await laptop.db.put('shelves', book('с ноутбука'))
    await laptop.sync.syncNow()
    expect(server.text()).toContain('с ноутбука')
    expect(server.paths().filter(isErrorsPath)).toEqual(files)
    expect(seen()).toHaveLength(1)
  })

  it('не уехали одни ошибки — ни красной точки, ни потери: уедут потом', async () => {
    const phone = await device()
    await phone.sync.syncNow()
    await phone.fail('сломалось')
    const refuse = (async (url: string, init: RequestInit = {}) =>
      init.method === 'POST' ? new Response('{}', { status: 403 }) : server.fetch(url, init)) as typeof fetch
    vi.stubGlobal('fetch', refuse)
    await phone.sync.syncNow()
    expect(phone.sync.getStatus()).toMatchObject({ state: 'idle', error: '' })

    vi.stubGlobal('fetch', server.fetch)
    later(HOUR)
    await phone.sync.syncNow()
    expect(seen()).toHaveLength(1)
  })

  it('токен только на чтение — обречённая отправка раз в час, а не каждым проходом', async () => {
    const phone = await device()
    await phone.sync.syncNow()
    await phone.fail('сломалось')
    let posts = 0
    vi.stubGlobal('fetch', (async (url: string, init: RequestInit = {}) => {
      if ((init.method ?? 'GET') === 'GET') return server.fetch(url, init)
      posts += 1
      return new Response('{}', { status: 403 })
    }) as typeof fetch)
    for (let turn = 0; turn < 30; turn += 1) {
      await phone.sync.syncNow()
      later(MINUTE)
    }
    expect(posts).toBe(1)
    later(HOUR)
    await phone.sync.syncNow()
    expect(posts).toBe(2)
  })

  it.each([422, 500])('отвечает %i — одни ошибки ждут час; с записями едут сразу', async (status) => {
    const phone = await device()
    await phone.sync.syncNow()
    await phone.fail('сломалось')
    let posts = 0
    vi.stubGlobal('fetch', (async (url: string, init: RequestInit = {}) => {
      if ((init.method ?? 'GET') === 'GET') return server.fetch(url, init)
      posts += 1
      return new Response(JSON.stringify({ message: 'Repository rule violations found' }), { status })
    }) as typeof fetch)
    for (let turn = 0; turn < 30; turn += 1) {
      await phone.sync.syncNow()
      later(MINUTE)
    }
    expect(posts).toBe(1)
    vi.stubGlobal('fetch', server.fetch)
    await phone.db.put('shelves', book('обед'))
    await phone.sync.syncNow()
    expect(seen()).toHaveLength(1)
  })

  it('отказ не держит ошибки, когда едут записи', async () => {
    const phone = await device()
    await phone.sync.syncNow()
    await phone.fail('сломалось')
    const refuse = (async (url: string, init: RequestInit = {}) =>
      init.method === 'POST' ? new Response('{}', { status: 403 }) : server.fetch(url, init)) as typeof fetch
    vi.stubGlobal('fetch', refuse)
    await phone.sync.syncNow()
    vi.stubGlobal('fetch', server.fetch)
    await phone.db.put('shelves', book('обед'))
    await phone.sync.syncNow()
    expect(seen()).toHaveLength(1)
  })

  it('журнал испорчен — записи уезжают', async () => {
    const phone = await device()
    await phone.db.settings.set(ERROR_KEYS.log, { не: 'журнал' })
    await phone.db.settings.set(ERROR_KEYS.sent, 'мусор')
    await phone.db.put('shelves', book('обед'))
    await phone.sync.syncNow()
    expect(server.text()).toContain('обед')
    expect(phone.sync.getStatus().state).toBe('idle')
  })

  it('демо не отправляет ничего: синхронизации у него нет', () => {
    vi.stubGlobal('localStorage', { getItem: () => '1', setItem: () => {}, removeItem: () => {} })
    const demo = shelfConfig({ demo: () => ({ shelves: [], books: [], sessions: [], quotes: [], reviews: [] }) })
    expect(() => createSync(demo, createDb(demo))).toThrow('демо')
  })
})

// Подставное приложение без среза — чтобы файл ошибок не зависел от него.
it('приложение без среза ошибки тоже отдаёт', async () => {
  globalThis.indexedDB = new IDBFactory()
  const db = createDb(shelf)
  await db.ready()
  const sync = createSync(shelf, db)
  await sync.saveConfig({ enabled: true, repo: 'me/data', token: 'github_pat_x' })
  await db.settings.set(ERROR_KEYS.log, [{ at: new Date().toISOString(), message: 'сломалось', where: '#/' }])
  await sync.syncNow()
  expect(seen()).toHaveLength(1)
})
