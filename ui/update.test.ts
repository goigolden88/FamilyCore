import { describe, expect, it } from 'vitest'
import { createTyped, createWaiting, LONG_OPEN_MS, SETTLE_MS } from './update.ts'

/** Страница понарошку: часы, экран и поле — руками. */
function page() {
  let now = 0
  let hidden = false
  let typed = false
  let timers: { at: number; run: () => void }[] = []
  const seen = { reloads: 0, offered: false }
  const waiting = createWaiting({
    now: () => now,
    hidden: () => hidden,
    typed: () => typed,
    reload: () => {
      seen.reloads += 1
    },
    later: (run, ms) => void timers.push({ at: now + ms, run }),
    offer: (value) => {
      seen.offered = value
    },
  })
  return {
    seen,
    waiting,
    type: (value = true) => {
      waiting.touch()
      typed = value
    },
    hide: () => {
      hidden = true
      waiting.hide()
    },
    /** `frozen` — таймеры в фоне стояли, как на телефоне. */
    show: () => {
      hidden = false
      waiting.show()
    },
    pass: (ms: number, frozen = false) => {
      now += ms
      if (frozen) return
      const due = timers.filter((timer) => timer.at <= now)
      timers = timers.filter((timer) => timer.at > now)
      for (const timer of due) timer.run()
    },
  }
}

describe('когда применяется новая версия', () => {
  it('ничего не нажато — сразу', () => {
    const { waiting, seen } = page()
    waiting.ready()
    expect(seen.reloads).toBe(1)
  })

  it('уже работают — не на глазах, а когда свернули', () => {
    const { waiting, seen, hide, pass } = page()
    waiting.touch()
    waiting.ready()
    pass(60_000)
    expect(seen.reloads).toBe(0)
    hide()
    expect(seen.reloads).toBe(0)
    pass(SETTLE_MS)
    expect(seen.reloads).toBe(1)
  })

  it('нашлась, пока свёрнуто, — сразу', () => {
    const { waiting, seen, hide, pass } = page()
    waiting.touch()
    hide()
    pass(60_000)
    waiting.ready()
    expect(seen.reloads).toBe(1)
  })

  it('в фоне таймеры стояли — при возвращении, до первого нажатия', () => {
    const { waiting, seen, hide, show, pass } = page()
    waiting.touch()
    waiting.ready()
    hide()
    pass(3600_000, true)
    expect(seen.reloads).toBe(0)
    show()
    expect(seen.reloads).toBe(1)
  })

  it('вернулись раньше, чем успело, и нажали — ждёт следующего раза', () => {
    const { waiting, seen, hide, show, pass } = page()
    waiting.touch()
    waiting.ready()
    hide()
    pass(SETTLE_MS / 2)
    show()
    waiting.touch()
    pass(SETTLE_MS)
    expect(seen.reloads).toBe(0)
    hide()
    pass(SETTLE_MS)
    expect(seen.reloads).toBe(1)
  })

  it('«Сохранить» и сразу свернул — после тишины в базе', () => {
    const { waiting, seen, hide, pass } = page()
    waiting.touch()
    waiting.ready()
    hide()
    pass(SETTLE_MS - 100)
    waiting.wrote()
    pass(100)
    expect(seen.reloads).toBe(0)
    pass(SETTLE_MS)
    expect(seen.reloads).toBe(1)
  })

  it('перезагрузка одна, сколько бы сборок ни пришло', () => {
    const { waiting, seen, hide, pass } = page()
    waiting.touch()
    waiting.ready()
    waiting.ready()
    hide()
    pass(SETTLE_MS)
    waiting.ready()
    expect(seen.reloads).toBe(1)
  })
})

describe('набранное', () => {
  it('ушёл за суммой в другое приложение и вернулся — форма на месте, обновить предложено', () => {
    const { waiting, seen, hide, show, pass, type } = page()
    type()
    waiting.ready()
    hide()
    pass(3600_000)
    expect(seen.reloads).toBe(0)
    expect(seen.offered).toBe(false)
    show()
    expect(seen).toEqual({ reloads: 0, offered: true })
  })

  it('записал и свернул — обновилось', () => {
    const { waiting, seen, hide, pass, type } = page()
    type()
    waiting.ready()
    type(false)
    hide()
    pass(SETTLE_MS)
    expect(seen.reloads).toBe(1)
  })

  it('кнопка обновляет и при набранном: спросил уже экран', () => {
    const { waiting, seen, type } = page()
    type()
    waiting.ready()
    waiting.go()
    expect(seen.reloads).toBe(1)
  })
})

describe('не ждёт вечно', () => {
  it('страница на виду дольше срока — кнопка, а не перезагрузка', () => {
    const { waiting, seen, pass } = page()
    waiting.touch()
    waiting.ready()
    pass(LONG_OPEN_MS - 1)
    expect(seen.offered).toBe(false)
    pass(1)
    expect(seen).toEqual({ reloads: 0, offered: true })
  })
})

describe('выбор файла — не «свернул»', () => {
  it('окно выбора закрыло страницу — она не перезагружается', () => {
    const { waiting, seen, hide, show, pass } = page()
    waiting.touch()
    waiting.picks()
    waiting.ready()
    hide()
    pass(60_000)
    show()
    expect(seen.reloads).toBe(0)
  })

  it('передумал, а браузер промолчал — следующее нажатие всё вернёт', () => {
    const { waiting, seen, hide, show, pass } = page()
    waiting.touch()
    waiting.picks()
    waiting.ready()
    hide()
    show()
    waiting.touch()
    hide()
    pass(SETTLE_MS)
    expect(seen.reloads).toBe(1)
  })
})

describe('createTyped', () => {
  const field = (value = '') => ({ value, isConnected: true })

  it('правка — набранное; вернули как было или стёрли — нет', () => {
    const typed = createTyped()
    const amount = field('500')
    typed.enter(amount)
    amount.value = '540'
    typed.input(amount)
    expect(typed.any()).toBe(true)
    amount.value = '500'
    expect(typed.any()).toBe(false)
    amount.value = ''
    typed.input(amount)
    expect(typed.any()).toBe(false)
  })

  it('форма закрылась — поля нет, терять нечего', () => {
    const typed = createTyped()
    const note = field()
    typed.enter(note)
    note.value = 'Простуда'
    typed.input(note)
    note.isConnected = false
    expect(typed.any()).toBe(false)
  })

  it('перешёл в соседнее поле и вернулся — прежнее «до правки» не забыто', () => {
    const typed = createTyped()
    const note = field()
    typed.enter(note)
    note.value = 'Простуда'
    typed.input(note)
    typed.enter(note)
    expect(typed.any()).toBe(true)
  })
})
