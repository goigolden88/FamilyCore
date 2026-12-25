import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { KeyValue } from '../core/db.ts'
import type { AppError } from '../core/errors.ts'

/**
 * Ловля ошибок страницы: от события окна до журнала (Я-65). Окна в node нет —
 * подставное; модуль у каждого теста свежий, как у каждого запуска приложения.
 */

type Listener = (event: object) => void

let listeners: Map<string, Listener>
let stored: Map<string, unknown>
let broken: boolean
let writes: number

const settings: KeyValue = {
  get: async <T>(key: string) => {
    if (broken) throw new Error('База занята другой вкладкой приложения')
    return stored.get(key) as T | undefined
  },
  set: async (key, value) => {
    writes += 1
    stored.set(key, value)
  },
  remove: async (key) => void stored.delete(key),
  keys: async () => [...stored.keys()],
}

const log = () => (stored.get('errorLog') ?? []) as AppError[]
const fail = (error: Error, filename = 'https://a.b/index.js') => listeners.get('error')?.({ error, message: error.message, filename })

async function start() {
  vi.resetModules()
  const report = await import('./report.ts')
  report.listenErrors(settings)
  return report
}

beforeEach(() => {
  listeners = new Map()
  stored = new Map()
  broken = false
  writes = 0
  vi.useFakeTimers()
  vi.stubGlobal('window', { addEventListener: (type: string, listener: Listener) => listeners.set(type, listener) })
  vi.stubGlobal('location', { hash: '#/day/2026-12-24?shared=личное' })
  vi.stubGlobal('__BUILD_TIME__', '2026-12-24T00:00:00.000Z')
  vi.setSystemTime('2026-12-25T10:00:00.000Z')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('ошибка страницы ложится в журнал', () => {
  it('без содержимого, с экраном и сборкой; сборка запомнена и для работника', async () => {
    await start()
    fail(new Error('нет «Обед с Аней»'))
    await vi.advanceTimersByTimeAsync(0)
    expect(log()).toEqual([
      { at: '2026-12-25T10:00:00.000Z', message: 'Error: нет «…»', where: '#/day/…', built: '2026-12-24T00:00:00.000Z' },
    ])
    expect(stored.get('errorBuilt')).toBe('2026-12-24T00:00:00.000Z')
  })

  it('длинная цитата с переносом вымарывается до обрезки', async () => {
    await start()
    fail(new SyntaxError(`Unexpected token 'П', "Первая строка\nвторая ${'я'.repeat(400)}" is not valid JSON`))
    await vi.advanceTimersByTimeAsync(0)
    expect(log()[0]?.message).toBe(`SyntaxError: Unexpected token '…', "…" is not valid JSON`)
  })

  it('запись в базу отменилась — не шум: у человека не сохранилось', async () => {
    await start()
    for (const name of ['AbortError', 'TimeoutError']) {
      const reason = new DOMException('The transaction was aborted, so the request cannot be fulfilled.', name)
      listeners.get('unhandledrejection')?.({ reason })
    }
    await vi.advanceTimersByTimeAsync(0)
    expect(log()).toHaveLength(2)
  })

  it('отчёт в публичный issue: записанное прежней сборкой вымарано, как и в файле', async () => {
    stored.set('errorLog', [
      { at: '2026-12-20T10:00:00.000Z', message: 'SyntaxError: "зарплата 250000" is not valid JSON', where: '#/person/Аня' },
      { at: '2026-12-19T10:00:00.000Z', message: 'SyntaxError: "отпуск 3000" is not valid JSON', where: '#/person/Боря' },
    ])
    const { readErrors } = await start()
    expect(await readErrors(settings)).toEqual([
      { at: '2026-12-20T10:00:00.000Z', message: 'SyntaxError: "…" is not valid JSON', where: '#/person/…', first: '2026-12-19T10:00:00.000Z', count: 2 },
    ])
  })

  it('часы спешили на год и поправились — ошибка не живёт этот год', async () => {
    stored.set('errorLog', [{ at: '2027-12-25T10:00:00.000Z', message: 'Error: раз', where: '#/' }])
    await start()
    await vi.advanceTimersByTimeAsync(0)
    expect(log()).toMatchObject([{ at: '2026-12-25T10:00:00.000Z', message: 'Error: раз' }])
    writes = 0
    await start()
    await vi.advanceTimersByTimeAsync(0)
    expect(writes).toBe(0)
  })

  it('шум и чужие скрипты не пишутся', async () => {
    await start()
    writes = 0
    listeners.get('unhandledrejection')?.({ reason: new TypeError('Failed to fetch') })
    listeners.get('error')?.({ error: null, message: 'ResizeObserver loop limit exceeded', filename: '' })
    fail(new Error('чужое'), 'chrome-extension://abc/content.js')
    await vi.advanceTimersByTimeAsync(0)
    expect(log()).toEqual([])
    expect(writes).toBe(0)
  })

  it('тысяча подряд — счётом и считаными записями в базу', async () => {
    await start()
    writes = 0
    for (let i = 0; i < 1000; i += 1) fail(new Error('в цикле'))
    await vi.advanceTimersByTimeAsync(0)
    expect(log()).toMatchObject([{ count: 1000 }])
    expect(writes).toBeLessThanOrEqual(2)
  })

  it('база не открылась — ошибка ждёт в памяти и ложится, когда помеха ушла', async () => {
    broken = true
    const { readErrors } = await start()
    for (let i = 0; i < 5; i += 1) fail(new Error('до базы'))
    await vi.advanceTimersByTimeAsync(0)
    expect(log()).toEqual([])
    expect(vi.getTimerCount()).toBe(1)

    broken = false
    await vi.advanceTimersByTimeAsync(60_000)
    expect(log()).toMatchObject([{ message: 'Error: до базы', count: 5 }])
    expect(await readErrors(settings)).toHaveLength(1)
  })

  it('«Очистить» убирает и то, что ждало записи', async () => {
    const { clearErrors, readErrors } = await start()
    fail(new Error('раз'))
    await clearErrors(settings)
    expect(await readErrors(settings)).toEqual([])
  })
})
