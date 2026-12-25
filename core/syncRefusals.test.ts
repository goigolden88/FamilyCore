import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { github, steps } from '../testing/github.ts'
import { shelf, type Shelf } from '../testing/shelf.ts'
import { createDb } from './db.ts'
import { createSync, QUIET_MS } from './sync.ts'

/**
 * Что повтор обмена (Я-66) делает с отказами: постоянный — не повторяет, временный
 * при первом подключении — повторяет, и сколько запросов уходит за сутки, из пяти
 * окон и при рвущейся связи. Найдено независимой проверкой 25.12.
 */

const SECOND = 1_000
const MINUTE = 60_000

const shelfOf = (id: string, name: string): Shelf => ({ id, updatedAt: '', name, order: 0 })

/** Отпечатки файлов считаются в настоящем времени, а не в поддельном: дождаться их. */
let hashing = 0
const digest = crypto.subtle.digest.bind(crypto.subtle)
crypto.subtle.digest = (...args) => {
  hashing += 1
  return digest(...args).finally(() => (hashing -= 1))
}

/** Всё начатое дошло до таймера: базе и подставной сети нужны только шаги, без часов. */
async function breathe(): Promise<void> {
  for (let quiet = 0; quiet < 40; quiet += 1) {
    await steps(1)
    if (hashing > 0) quiet = 0
  }
}

/** Время идёт понемногу, чтобы база и «сеть» успевали между таймерами. */
async function pass(ms: number): Promise<void> {
  const tick = ms > 5 * MINUTE ? 10 * SECOND : 500
  for (let left = ms; left > 0; left -= tick) {
    await vi.advanceTimersByTimeAsync(Math.min(tick, left))
    await breathe()
  }
}

type Net = 'ok' | 'none' | number

async function phone() {
  const server = github(() => 0)
  const page = new EventTarget()
  const screen = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  const world = {
    /** Сеть: есть, нет, или GitHub отвечает этим кодом. */
    net: 'ok' as Net,
    /** Сколько идёт каждый запрос. */
    delay: 0,
    headers: {} as Record<string, string>,
    /** Все запросы: метод, адрес, время. */
    calls: [] as { method: string; url: string; at: number }[],
    /** Сдвигов ветки, то есть доехавших отправок. */
    pushes: 0,
  }
  vi.stubGlobal('window', page)
  vi.stubGlobal('document', screen)
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET'
    world.calls.push({ method, url, at: Date.now() })
    if (world.delay > 0) await new Promise((resolve) => setTimeout(resolve, world.delay))
    if (world.net === 'none') throw new TypeError('Failed to fetch')
    if (typeof world.net === 'number') {
      return new Response(JSON.stringify({ message: 'сбой' }), { status: world.net, headers: world.headers })
    }
    const reply = await server.fetch(url, init)
    if (method === 'PATCH' && reply.ok) world.pushes += 1
    return reply
  })

  const db = createDb(shelf)
  await db.ready()
  const sync = createSync(shelf, db)
  await sync.saveConfig({ enabled: true, repo: 'me/data', token: 'github_pat_x' })
  const stop = sync.startAutoSync()
  stops.push(async () => {
    stop()
    await db.close()
  })
  // Проход на старте заводит README и meta.
  await pass(2 * SECOND)
  expect(sync.getStatus()).toMatchObject({ state: 'idle', error: '' })
  world.calls.length = 0
  world.pushes = 0

  return {
    db,
    sync,
    world,
    server,
    online: () => page.dispatchEvent(new Event('online')),
    look: () => screen.dispatchEvent(new Event('visibilitychange')),
    /** Проходов началось: каждый открывает голова ветки. */
    passes: () => world.calls.filter(({ url }) => url.includes('/git/ref/')).length,
  }
}

const stops: (() => Promise<void>)[] = []

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
})

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})


const old = (globalThis as any).process.env.OLD === '1'
void old
const REQ = (world: any) => world.calls.length

describe('постоянный отказ 422 (защита ветки: «Changes must be made through a pull request»)', () => {
  it('сам не повторяется сутками', async () => {
    const { db, sync, world, server, passes } = await phone()
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      world.calls.push({ method: init.method ?? 'GET', url, at: Date.now() })
      return init.method === 'PATCH'
        ? new Response(JSON.stringify({ message: 'Repository rule violations found\n\nChanges must be made through a pull request.' }), { status: 422 })
        : server.fetch(url, init)
    })
    await db.put('shelves', shelfOf('a', 'Записал'))
    await pass(24 * 60 * MINUTE)
    console.log('422 за сутки: запросов', REQ(world), 'POST', world.calls.filter((c) => c.method === 'POST').length, 'проходов', passes(), sync.getStatus().error)
    expect(passes()).toBeLessThan(20)
  }, 120000)
})

describe('пустой репозиторий: первый файл не лёг из-за временной помехи', () => {
  it.each([['обрыв', 'none'], ['502', 502], ['чужой первый коммит (422)', 422]] as const)('%s — уходит само', async (_w, how) => {
    const { db, sync, world, server } = await phone()
    let empty = true, bad = true
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      world.calls.push({ method: init.method ?? 'GET', url, at: Date.now() })
      if (init.method === 'PUT') {
        if (bad) {
          if (how === 'none') throw new TypeError('Failed to fetch')
          if (how === 422) empty = false // соседнее устройство завело первым
          return new Response('{"message":"сбой"}', { status: how })
        }
        empty = false
        return new Response(JSON.stringify({ commit: { sha: 'c0' } }), { status: 201 })
      }
      if (empty) return new Response('{"message":"Git Repository is empty."}', { status: 409 })
      return server.fetch(url, init)
    })
    await db.put('shelves', shelfOf('a', 'Первая запись'))
    await pass(QUIET_MS + 1 * SECOND)
    console.log('пустой:', how, JSON.stringify(sync.getStatus()))
    bad = false
    await pass(65 * MINUTE)
    expect(sync.getStatus()).toMatchObject({ state: 'idle', pending: 0 })
    expect(server.text()).toContain('Первая запись')
  })
})

describe('первый токен устройства с невидимым знаком', () => {
  it('человеку говорят про токен, а не про связь, и запросы не идут вечно', async () => {
    const { db, sync, world, server, passes } = await phone()
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      world.calls.push({ method: init.method ?? 'GET', url, at: Date.now() })
      new Headers(init.headers) // настоящий fetch проверяет заголовки так же
      return server.fetch(url, init)
    })
    await sync.saveConfig({ token: 'ghp_' + 'a'.repeat(36) + '\u200b' })
    await db.put('shelves', shelfOf('a', 'Запись'))
    await pass(60 * MINUTE)
    console.log('невидимый знак:', JSON.stringify(sync.getStatus()), 'проходов', passes())
    expect(sync.getStatus().error).not.toContain('Нет связи')
  })
})

describe('отказы, которые человек лечит сам', () => {
  it.each([401, 403, 404])('%i — за сутки один проход', async (code) => {
    const { db, world, passes } = await phone()
    world.net = code
    await db.put('shelves', shelfOf('a', 'Записал'))
    await pass(24 * 60 * MINUTE)
    console.log(code, 'проходов', passes(), 'запросов', REQ(world))
    expect(passes()).toBe(1)
  }, 120000)
})

describe('без сети сутки', () => {
  it('расход', async () => {
    const { db, world, passes } = await phone()
    world.net = 'none'
    await db.put('shelves', shelfOf('a', 'Записал'))
    await pass(24 * 60 * MINUTE)
    console.log('без сети за сутки: проходов', passes(), 'запросов', REQ(world))
    expect(passes()).toBeLessThan(60)
  }, 120000)
})

describe('несколько окон', () => {
  async function neighbour() {
    const db = createDb(shelf)
    await db.ready()
    const sync = createSync(shelf, db)
    const stop = sync.startAutoSync()
    let stopped = false
    const end = () => { if (!stopped) { stopped = true; stop() } }
    stops.push(async () => { end(); await db.close() })
    await pass(2 * SECOND)
    return { db, sync, stop: end }
  }
  it('пять окон: записавшее закрыли — остальные четыре отправляют один раз', async () => {
    const { world, server, passes } = await phone()
    const rest = [await neighbour(), await neighbour(), await neighbour()]
    const writer = await neighbour()
    await pass(2 * MINUTE)
    world.calls.length = 0
    world.pushes = 0
    await writer.db.put('shelves', shelfOf('a', 'Записал и закрыл'))
    writer.stop()
    await pass(30 * MINUTE)
    console.log('пять окон: проходов', passes(), 'сдвигов', world.pushes, 'запросов', REQ(world), 'отказано', server.refused())
    expect(server.text()).toContain('Записал и закрыл')
    expect(world.pushes).toBe(1)
    void rest
  })
  it('окно пишет каждые 3 секунды 5 минут — соседи не лезут', async () => {
    const { db, world, passes } = await phone()
    await neighbour(); await neighbour()
    await pass(2 * MINUTE)
    world.calls.length = 0; world.pushes = 0
    for (let i = 0; i < 100; i += 1) { await db.put('shelves', shelfOf('a' + i, 'З' + i)); await pass(3 * SECOND) }
    console.log('пишет без пауз 5 мин: проходов', passes(), 'сдвигов', world.pushes)
    await pass(10 * MINUTE)
    console.log('… и после: проходов', passes(), 'сдвигов', world.pushes)
    expect(world.pushes).toBeLessThanOrEqual(1)
  })
})

describe('рвущаяся связь при непринятом токене', () => {
  it('online каждую секунду 5 минут — не чаще минуты', async () => {
    const { db, world, passes, online } = await phone()
    world.net = 401
    await db.put('shelves', shelfOf('a', 'Записал'))
    await pass(6 * SECOND)
    const before = passes()
    for (let i = 0; i < 300; i += 1) { online(); await pass(1 * SECOND) }
    console.log('401 и online каждую секунду, 5 мин: проходов', passes() - before)
    expect(passes() - before).toBeLessThanOrEqual(6)
  })
})
