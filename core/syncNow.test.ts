import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { shelf } from '../testing/shelf.ts'
import { createDb } from './db.ts'
import { createSync, RETRY_MS } from './sync.ts'

/**
 * `syncNow` поверх настоящей базы, на подделанном IndexedDB. Сам проход
 * проверен в sync.test.ts на портах; здесь — то, что живёт вокруг него:
 * состояние для экрана и повторный вызов.
 *
 * Приложение — подставная «Полка» (`testing/shelf.ts`, Р-47 «Трапезы»).
 */

const db = createDb(shelf)
/** Своя на каждый тест: повтор, назначенный одним, не должен жить в другом. */
let { getStatus, saveConfig, syncNow } = createSync(shelf, db)

beforeEach(async () => {
  await db.close().catch(() => {})
  globalThis.indexedDB = new IDBFactory()
  ;({ getStatus, saveConfig, syncNow } = createSync(shelf, db))
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await db.close().catch(() => {})
})

describe('syncNow', () => {
  it('включённая после старта синхронизация идёт в сеть без перезапуска приложения', async () => {
    // Проход на старте: синхронизация ещё не настроена — это не ошибка.
    expect(await syncNow()).toBeNull()
    expect(getStatus().state).toBe('off')

    // Человек включил её в «Настройках» и нажал «Синхронизировать».
    await saveConfig({ enabled: true, repo: 'me/data', token: 'github_pat_x' })
    const fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    vi.stubGlobal('fetch', fetch)

    await syncNow()
    expect(fetch).toHaveBeenCalled()
    expect(getStatus().error).toBe('Нет связи с GitHub. Отправка отложена до сети')
  })

  it('база один раз не открылась — ошибка видна, обмен повторяется сам и оживает', async () => {
    await saveConfig({ enabled: true, repo: 'me/data', token: 'github_pat_x' })
    const fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    vi.stubGlobal('fetch', fetch)
    const reported = vi.fn()
    vi.stubGlobal('reportError', reported)

    const working = globalThis.indexedDB
    await db.close()
    globalThis.indexedDB = {
      open: () => {
        throw new Error('База занята другой вкладкой приложения')
      },
    } as unknown as IDBFactory

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      expect(await syncNow()).toBeNull()
      expect(getStatus()).toMatchObject({ state: 'error', error: 'База занята другой вкладкой приложения' })
      expect(await syncNow()).toBeNull()
      // В журнал ошибок — один раз, а не каждую минуту.
      expect(reported).toHaveBeenCalledTimes(1)
      expect(fetch).not.toHaveBeenCalled()

      // Помеха ушла: повтор по таймеру, человек ничего не нажимал.
      globalThis.indexedDB = working
      vi.advanceTimersByTime(RETRY_MS)
    } finally {
      vi.useRealTimers()
    }
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
    await vi.waitFor(() => expect(getStatus().error).toBe('Нет связи с GitHub. Отправка отложена до сети'))
  })
})
