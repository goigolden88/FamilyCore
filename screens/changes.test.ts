import { describe, expect, it } from 'vitest'
import { latestChange, manyChanges, unseenChanges, type Change } from './changes.ts'

// Из `src/changes.test.ts` «Делу Время» с d86f0aa — часть про механику.
// Проверки самого списка (id подряд, даты, пустые строки) остаются
// у приложения: список его.

describe('что показать после обновления', () => {
  const list: Change[] = [
    { id: 1, date: '2026-09-11', lines: ['первое'] },
    { id: 2, date: '2026-09-20', lines: ['второе'] },
    { id: 3, date: '2026-10-01', lines: ['третье'] },
  ]

  it('свежая установка: ничего не показывать, всё отметить прочитанным', () => {
    expect(unseenChanges(list, null, true)).toEqual({ show: [], markSeen: 3 })
  })

  it('демо — свежая и с записями: прежней версии человек не видел', () => {
    expect(unseenChanges(list, null, false, true)).toEqual({ show: [], markSeen: 3 })
  })

  it('обновилась копия без ключа, данные есть: только последняя запись', () => {
    expect(unseenChanges(list, null, false)).toEqual({ show: [list[2]], markSeen: null })
  })

  it('ключ есть: всё новее прочитанного', () => {
    expect(unseenChanges(list, 1, false).show.map((change) => change.id)).toEqual([2, 3])
    expect(unseenChanges(list, 1, true).show.map((change) => change.id)).toEqual([2, 3])
  })

  it('всё прочитано — ничего', () => {
    expect(unseenChanges(list, 3, false)).toEqual({ show: [], markSeen: null })
  })

  it('«Понятно» пишет последний id; пустой список — ноль', () => {
    expect(latestChange(list)).toBe(3)
    expect(latestChange([])).toBe(0)
  })
})

describe('списком или строкой со счётом — Я-59', () => {
  const list: Change[] = Array.from({ length: 25 }, (_, i) => ({ id: i + 1, date: '2026-10-01', lines: ['правка'] }))
  const many = (seen: number | null) => manyChanges(unseenChanges(list, seen, false).show)

  it('после обычного обновления — одна-две записи — списком', () => {
    expect([many(25), many(24), many(23)]).toEqual([false, false, false])
  })

  it('три и больше — строкой, сколько бы ни накопилось', () => {
    expect([many(22), many(0)]).toEqual([true, true])
  })

  it('копия без отметки о прочитанном видит одну последнюю — списком', () => {
    expect(many(null)).toBe(false)
  })
})
