import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { github, steps } from '../testing/github.ts'
import { shelf, type Shelf } from '../testing/shelf.ts'
import { createDb, family } from './db.ts'
import { createSync, QUIET_MS, RETRY_MS } from './sync.ts'

/**
 * Записанное уходит само (Я-66): вернулась сеть, запись легла посреди прохода,
 * GitHub ответил сбоем. Настоящие `createDb` и `createSync` с автозапуском,
 * GitHub — подставной, время — поддельное.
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

describe('сеть вернулась', () => {
  it('раньше чем через минуту после отказа — запись уходит сразу, приложение не трогали', async () => {
    const { db, sync, world, server, online } = await phone()
    world.net = 'none'
    await db.put('shelves', shelfOf('a', 'Записал в лифте'))
    await pass(6 * SECOND)
    expect(sync.getStatus()).toMatchObject({ state: 'error', pending: 1 })

    await pass(20 * SECOND)
    world.net = 'ok'
    online()
    await pass(3 * SECOND)
    expect(server.text()).toContain('Записал в лифте')
    expect(sync.getStatus()).toMatchObject({ state: 'idle', error: '', pending: 0 })
    expect(world.pushes).toBe(1)
  })

  it('браузер о сети не сказал — запись всё равно уходит сама', async () => {
    const { db, sync, world, server } = await phone()
    world.net = 'none'
    await db.put('shelves', shelfOf('a', 'Записал в лифте'))
    await pass(6 * SECOND)
    world.net = 'ok'
    await pass(RETRY_MS)
    expect(server.text()).toContain('Записал в лифте')
    expect(sync.getStatus()).toMatchObject({ state: 'idle', pending: 0 })
  })

  it('сказал раньше, чем она ожила, — второй заход через секунды, а не через минуту', async () => {
    const { db, world, server, online } = await phone()
    world.net = 'none'
    await db.put('shelves', shelfOf('a', 'Записал в лифте'))
    await pass(20 * SECOND)
    online()
    await pass(1 * SECOND)
    world.net = 'ok'
    await pass(QUIET_MS + 1 * SECOND)
    expect(server.text()).toContain('Записал в лифте')
  })

  it('связь рвётся каждую секунду — не чаще прохода в пять секунд', async () => {
    const { db, world, passes, online } = await phone()
    world.net = 'none'
    await db.put('shelves', shelfOf('a', 'Записал в лифте'))
    await pass(6 * SECOND)
    const before = passes()
    for (let i = 0; i < 30; i += 1) {
      online()
      await pass(1 * SECOND)
    }
    expect(passes() - before).toBeGreaterThan(0)
    expect(passes() - before).toBeLessThanOrEqual(7)
  })

  it('прошлый проход удался — минута между проходами прежняя: и сети, и возвратам вкладки', async () => {
    const { passes, online, look } = await phone()
    for (let i = 0; i < 10; i += 1) {
      online()
      look()
      await pass(5 * SECOND)
    }
    expect(passes()).toBe(0)
    await pass(10 * SECOND)
    look()
    await pass(1 * SECOND)
    expect(passes()).toBe(1)
  })
})

describe('запись посреди прохода', () => {
  it('легла во время долгой отправки — уезжает следующей', async () => {
    const { db, sync, world, server } = await phone()
    await db.put('shelves', shelfOf('a', 'Первая'))
    world.delay = 4 * SECOND
    // Запись уходит в базу, проход начат и собрал дерево: идёт отправка.
    await pass(QUIET_MS + 9 * SECOND)
    expect(world.calls.some(({ method }) => method === 'POST')).toBe(true)
    expect(sync.getStatus().state).toBe('syncing')
    await db.put('shelves', shelfOf('b', 'Посреди отправки'))

    await pass(2 * MINUTE)
    expect(server.text()).toContain('Первая')
    expect(server.text()).toContain('Посреди отправки')
    expect(sync.getStatus()).toMatchObject({ state: 'idle', error: '', pending: 0 })
    expect(world.pushes).toBe(2)
  })

  it('легла во время долгого скачивания — «Ждут отправки» не висит, лишнего коммита нет', async () => {
    const { db, sync, world, server } = await phone()
    await db.put('shelves', shelfOf('a', 'Первая'))
    world.delay = 7 * SECOND
    await pass(QUIET_MS + 1 * SECOND)
    expect(world.calls.map(({ method }) => method)).toEqual(['GET'])
    await db.put('shelves', shelfOf('b', 'Посреди скачивания'))

    await pass(3 * MINUTE)
    expect(server.text()).toContain('Посреди скачивания')
    expect(sync.getStatus()).toMatchObject({ state: 'idle', pending: 0 })
    expect(world.pushes).toBe(1)
  })

  it('правок больше нет — и проходов больше нет', async () => {
    const { db, world, passes } = await phone()
    world.delay = 4 * SECOND
    await db.put('shelves', shelfOf('a', 'Первая'))
    await pass(QUIET_MS + 9 * SECOND)
    await db.put('shelves', shelfOf('b', 'Посреди отправки'))
    await pass(2 * MINUTE)
    const before = passes()
    await pass(30 * MINUTE)
    expect(passes()).toBe(before)
  })
})

describe('два окна', () => {
  /** Второе окно той же базы — со своим обменом. */
  async function neighbour() {
    const db = createDb(shelf)
    await db.ready()
    const sync = createSync(shelf, db)
    const stop = sync.startAutoSync()
    stops.push(() => db.close())
    await pass(2 * SECOND)
    return { db, stop }
  }

  it('записанное во втором отправляет оно, первое в сеть не ходит', async () => {
    const { world, server, passes } = await phone()
    const second = await neighbour()
    world.calls.length = 0
    await second.db.put('shelves', shelfOf('a', 'Во втором окне'))
    await pass(4 * MINUTE)
    second.stop()
    expect(server.text()).toContain('Во втором окне')
    expect([passes(), world.pushes]).toEqual([1, 1])
  })

  it('второе закрыли сразу после записи — отправляет первое', async () => {
    const { sync, world, server, passes } = await phone()
    const second = await neighbour()
    world.calls.length = 0
    await second.db.put('shelves', shelfOf('a', 'Записал и закрыл'))
    second.stop()
    await pass(RETRY_MS + 10 * SECOND)
    expect(server.text()).toContain('Записал и закрыл')
    expect(sync.getStatus()).toMatchObject({ state: 'idle', pending: 0 })
    await pass(4 * MINUTE)
    expect([passes(), world.pushes]).toEqual([1, 1])
  })
})

describe('GitHub ответил сбоем', () => {
  it.each([502, 429])('один %i — повтор сам через минуту, одной отправкой', async (code) => {
    const { db, sync, world, server } = await phone()
    world.net = code
    await db.put('shelves', shelfOf('a', 'Записал при сбое'))
    await pass(QUIET_MS + 1 * SECOND)
    expect(sync.getStatus()).toMatchObject({ state: 'error', pending: 1, badToken: false })
    world.net = 'ok'
    await pass(RETRY_MS)
    expect(server.text()).toContain('Записал при сбое')
    expect(sync.getStatus()).toMatchObject({ state: 'idle', error: '', pending: 0 })
    expect(world.pushes).toBe(1)
  })

  it('лимит на частоту приходит отказом 403 — это не беда токена', async () => {
    const { db, sync, world, server } = await phone()
    world.net = 403
    world.headers = { 'Retry-After': '60' }
    await db.put('shelves', shelfOf('a', 'Записал при лимите'))
    await pass(QUIET_MS + 1 * SECOND)
    expect(sync.getStatus()).toMatchObject({ state: 'error', badToken: false })
    world.net = 'ok'
    await pass(RETRY_MS)
    expect(server.text()).toContain('Записал при лимите')
  })

  it('сбой за сбоем — всё реже, до получаса, и без конца', async () => {
    const { db, world, passes } = await phone()
    world.net = 502
    await db.put('shelves', shelfOf('a', 'Записал при сбое'))
    await pass(QUIET_MS + 1 * SECOND)
    const at = world.calls.filter(({ url }) => url.includes('/git/ref/'))
    expect(at).toHaveLength(1)
    await pass(125 * MINUTE)
    const times = world.calls.map((call) => call.at)
    const pauses = times.slice(1).map((time, i) => Math.round((time - (times[i] ?? 0)) / MINUTE))
    expect(pauses).toEqual([1, 2, 4, 8, 16, 30, 30, 30])
    expect(passes()).toBe(9)
  })

  it('ответ на сдвиг ветки потерялся — повтор узнаёт своё, второй отправки нет', async () => {
    const { db, sync, world, server } = await phone()
    const honest = globalThis.fetch
    let lost = 0
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      const reply = await honest(url, init)
      if (init.method !== 'PATCH' || lost > 0) return reply
      lost += 1
      return new Response('{}', { status: 502 })
    })
    await db.put('shelves', shelfOf('a', 'Доехала молча'))
    await pass(QUIET_MS + 1 * SECOND)
    expect(lost).toBe(1)
    await pass(RETRY_MS + 1 * SECOND)
    expect(server.text()).toContain('Доехала молча')
    expect(sync.getStatus()).toMatchObject({ state: 'idle', pending: 0 })
    expect(world.pushes).toBe(1)
  })

  it('ответ оборвался на полпути — это связь, а не поломка: повтор сам', async () => {
    const { db, sync, server } = await phone()
    const honest = globalThis.fetch
    vi.stubGlobal('fetch', async () => new Response('{"object":{"sh'))
    await db.put('shelves', shelfOf('a', 'Записал'))
    await pass(QUIET_MS + 1 * SECOND)
    expect(sync.getStatus()).toMatchObject({ state: 'error', error: 'Нет связи с GitHub. Отправка отложена до сети' })
    vi.stubGlobal('fetch', honest)
    await pass(RETRY_MS)
    expect(server.text()).toContain('Записал')
  })

  it('гонка проиграна раз за разом — видно со второго раза, а повторы идут дальше', async () => {
    const { db, sync, world, server } = await phone()
    world.net = 409
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) =>
      world.net === 409 && init.method === 'PATCH'
        ? new Response(JSON.stringify({ message: 'Update is not a fast forward' }), { status: 422 })
        : server.fetch(url, init),
    )
    await db.put('shelves', shelfOf('a', 'Записал'))
    await pass(15 * SECOND)
    expect(sync.getStatus()).toMatchObject({ state: 'idle', deferred: true, pending: 1 })
    await pass(RETRY_MS + 5 * SECOND)
    expect(sync.getStatus()).toMatchObject({ state: 'error', deferred: false, pending: 1 })
    world.net = 'ok'
    await pass(2 * RETRY_MS)
    expect(sync.getStatus()).toMatchObject({ state: 'idle', pending: 0 })
    expect(server.text()).toContain('Записал')
  })

  it('токен не принят — сам не повторяет: без человека не пройдёт', async () => {
    const { db, sync, world, passes } = await phone()
    world.net = 401
    await db.put('shelves', shelfOf('a', 'Записал'))
    await pass(QUIET_MS + 1 * SECOND)
    expect(sync.getStatus()).toMatchObject({ state: 'error', badToken: true })
    await pass(60 * MINUTE)
    expect(passes()).toBe(1)
  })

  it('выключили синхронизацию, пока ждал повтор, — повторы кончились', async () => {
    const { db, sync, world, passes } = await phone()
    world.net = 502
    await db.put('shelves', shelfOf('a', 'Записал'))
    await pass(QUIET_MS + 1 * SECOND)
    await sync.saveConfig({ enabled: false })
    await pass(60 * MINUTE)
    expect(passes()).toBe(1)
    expect(sync.getStatus().state).toBe('off')
  })
})

describe('настройки сменили на ходу (Я-67)', () => {
  it('начатый проход доходит в том репозитории, где начат', async () => {
    const { db, sync, world } = await phone()
    await db.put('shelves', shelfOf('a', 'Первая'))
    world.delay = 4 * SECOND
    await pass(QUIET_MS + 6 * SECOND)
    expect(sync.getStatus().state).toBe('syncing')
    await sync.saveConfig({ repo: 'me/drugoe' })
    await pass(30 * SECOND)
    expect(world.pushes).toBe(1)
    expect(world.calls.every(({ url }) => url.includes('/repos/me/data/'))).toBe(true)
  })

  it.each([
    ['забыли', '', null],
    ['сменили', 'github_pat_new', null],
  ])('токен %s посреди прохода — срок прежнего к нему не пишется', async (_word, token, expires) => {
    const { db, sync, world } = await phone()
    const honest = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      const reply = await honest(url, init)
      reply.headers.set('github-authentication-token-expiration', '2027-01-01 00:00:00 UTC')
      return reply
    })
    await db.put('shelves', shelfOf('a', 'Первая'))
    world.delay = 4 * SECOND
    await pass(QUIET_MS + 6 * SECOND)
    expect(sync.getStatus().state).toBe('syncing')
    await family.setToken(token)
    await pass(30 * SECOND)
    expect(world.pushes).toBe(1)
    expect((await family.read()).expires).toBe(expires)
  })
})
