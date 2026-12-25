import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { enterDemo, leaveDemo } from './demo.ts'
import { hasUnsaved, holdUnsaved } from './leave.ts'

afterEach(() => vi.unstubAllGlobals())

/** Что видит браузер в миг перезагрузки: есть ли что терять — от этого он спрашивает сам. */
function page() {
  const seen: boolean[] = []
  vi.stubGlobal('window', {
    location: { reload: () => seen.push(hasUnsaved()) },
    addEventListener() {},
    removeEventListener() {},
  })
  return seen
}

it('вход и выход из демо перезагружают без второго вопроса: на первый уже ответили', async () => {
  const seen = page()
  const flags = new Map<string, string>()
  const storage = {
    getItem: (key: string) => flags.get(key) ?? null,
    setItem: (key: string, value: string) => void flags.set(key, value),
    removeItem: (key: string) => void flags.delete(key),
  }
  const release = holdUnsaved()
  expect(hasUnsaved()).toBe(true)
  await leaveDemo('polka', { storage })
  await enterDemo('polka', { storage })
  expect(seen).toEqual([false, false])
  release()
})
