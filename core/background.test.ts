import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { shelf, shelfConfig, shelfSummary, type Shelf } from '../testing/shelf.ts'
import { createDb, nearby } from './db.ts'
import { blobSha } from './github.ts'
import { createSync } from './sync.ts'

/**
 * Обмен в фоне (Я-56): работник и открытая страница — две копии одного кода
 * над одной базой, и сговориться им не о чем. Здесь — что бы они ни делали
 * разом, ничего не теряется: ни записанное человеком посреди обмена, ни
 * пришедшее с другого устройства.
 *
 * GitHub — подставной, с настоящими правилами: коммит на старом родителе
 * не сдвигает ветку. Второе устройство отправляет своё тогда же. Каждый ответ приходит через случайное число шагов, так
 * что два прохода всякий раз переплетаются по-своему; зерно — номер прогона.
 */

/** Типов node в проекте нет. */
declare const setImmediate: (run: () => void) => void

function random(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state / 2_147_483_648
  }
}

const steps = async (count: number) => {
  for (let i = 0; i < count; i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

function github(next: () => number) {
  const blobs = new Map<string, string>()
  const trees = new Map<string, Record<string, string>>([['t0', {}]])
  const commits = new Map<string, { tree: string; parent: string | null }>([['c0', { tree: 't0', parent: null }]])
  let head = 'c0'
  let refused = 0

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

  async function answer(path: string, method: string, body: Record<string, unknown>): Promise<Response> {
    const last = path.split('/').at(-1)?.split('?')[0] ?? ''
    if (path.includes('/git/ref/')) return json({ object: { sha: head } })
    if (path.includes('/git/blobs/')) {
      const bytes = new TextEncoder().encode(blobs.get(last) ?? '')
      return json({ encoding: 'base64', content: btoa(String.fromCharCode(...bytes)) })
    }
    if (path.includes('/git/trees') && method === 'GET') {
      const files = trees.get(commits.get(last)?.tree ?? '') ?? {}
      return json({ tree: Object.entries(files).map(([name, sha]) => ({ path: name, sha, type: 'blob' })) })
    }
    if (path.includes('/git/trees')) {
      const files = { ...trees.get(commits.get(body.base_tree as string)?.tree ?? '') }
      for (const file of body.tree as { path: string; content: string }[]) {
        const sha = await blobSha(file.content)
        blobs.set(sha, file.content)
        files[file.path] = sha
      }
      trees.set(`t${trees.size}`, files)
      return json({ sha: `t${trees.size - 1}` })
    }
    if (path.includes('/git/commits')) {
      commits.set(`c${commits.size}`, { tree: body.tree as string, parent: (body.parents as string[])[0] ?? null })
      return json({ sha: `c${commits.size - 1}` })
    }
    // Сдвиг ветки: только вперёд от нынешней головы.
    if (commits.get(body.sha as string)?.parent !== head) {
      refused += 1
      return json({ message: 'Update is not a fast forward' }, 422)
    }
    head = body.sha as string
    return json({})
  }

  const fetch = (async (url: string, init: RequestInit = {}) => {
    await steps(Math.floor(next() * 6))
    const reply = await answer(url, init.method ?? 'GET', init.body ? JSON.parse(init.body as string) : {})
    await steps(Math.floor(next() * 6))
    return reply
  }) as unknown as typeof globalThis.fetch

  return {
    fetch,
    refused: () => refused,
    text: () => {
      const files = trees.get(commits.get(head)?.tree ?? '') ?? {}
      return Object.values(files)
        .map((sha) => blobs.get(sha))
        .join('\n')
    },
  }
}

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
    expect((await nearby.read()).polka).toMatchObject({ attention: [{ label: 'Книги без даты', count: 1 }] })
  })
})
