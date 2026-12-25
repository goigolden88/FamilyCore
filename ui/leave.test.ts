import { describe, expect, it } from 'vitest'
import { bareAddress, createLeave, differs } from './leave.ts'

type Entry = { at: number | null; url: string; guard?: boolean; under?: string | null }

/**
 * Браузер понарошку: история, шаги по ней — не сразу, а в `flush`, как настоящие.
 * `screen` — что показывают маршруты: они узнают только о том, что им передали.
 */
function browser({ entries = ['/'], behind = false }: { entries?: string[]; behind?: boolean } = {}) {
  let list: Entry[] = entries.map((url, at) => ({ at, url }))
  let index = list.length - 1
  let screen = list[index]!.url
  let reloads = 0
  let gone = false
  const steps: number[] = []
  let timers: { run: () => void; ms: number }[] = []

  const now = () => list[index]!
  const add = (entry: Entry) => {
    list = [...list.slice(0, index + 1), entry]
    index += 1
  }
  const kept = new Map<number, { from: string; to: string }>()
  const held: (() => void)[] = []
  const make = () => createLeave({
    at: () => now().at,
    number: (at) => void (now().at = at),
    guarded: () => now().guard === true,
    under: () => now().under ?? null,
    guard: (at) => add({ at, url: now().url, guard: true, under: now().url }),
    keep: (under) => void Object.assign(now(), { guard: true, under }),
    kept: {
      get: (at) => kept.get(at),
      set: (at, address) => void kept.set(at, address),
      delete: (at) => void kept.delete(at),
    },
    url: () => now().url,
    readdress: (url) => void (now().url = url),
    go: (delta) => void steps.push(delta),
    behind: () => behind,
    reload: () => void (reloads += 1),
    later: (run, ms) => void timers.push({ run, ms }),
    changed: () => {},
  })
  let leave = make()
  /** Как `leave`, но формы запоминаются: перезагрузка их закрывает. */
  const watched = () => ({
    ...leave,
    hold() {
      const release = leave.hold()
      held.push(release)
      return release
    },
  })

  /** Один шаг истории. Некуда — ничего, как в установленном приложении; есть куда — страница закрылась. */
  function travel(delta: number) {
    const to = index + delta
    if (to < 0 && behind) gone = true
    if (to < 0 || to >= list.length) return
    index = to
    if (!leave.moved()) screen = now().url
  }
  /** Дать всему дойти: шаги, потом таймеры не дольше `ms`. */
  function flush(ms = 0) {
    for (let guard = 0; guard < 50; guard++) {
      const delta = steps.shift()
      if (delta !== undefined) {
        travel(delta)
        continue
      }
      const due = timers.filter((each) => each.ms <= ms)
      if (due.length === 0) return
      timers = timers.filter((each) => each.ms > ms)
      for (const each of due) each.run()
    }
    throw new Error('не успокоилось')
  }
  const page = {
    leave: watched(),
    flush,
    /** Страницу перезагрузили: формы пусты, история и память вкладки — те же. */
    reopen() {
      for (const release of held.splice(0)) release()
      timers = []
      screen = now().url
      leave = make()
      page.leave = watched()
      leave.start()
      flush()
    },
    /** Таймеры без шагов: они заказаны, но ещё в пути. */
    tick() {
      const due = timers.filter((each) => each.ms === 0)
      timers = timers.filter((each) => each.ms > 0)
      for (const each of due) each.run()
    },
    /** «Назад» человека; `-3` — долгое. */
    back(delta = -1) {
      travel(delta)
      flush()
    },
    push(url: string) {
      leave.push(
        () => {
          add({ at: (now().at ?? 0) + 1, url })
          screen = url
        },
        () => {
          list[index] = { at: now().at, url }
          screen = url
        },
      )
    },
    replace(url: string) {
      leave.replace(() => (list[index] = { at: now().at, url }))
      screen = url
    },
    /** Адрес вписали руками. */
    typeUrl(url: string) {
      add({ at: null, url })
      if (!leave.moved()) screen = now().url
      flush()
    },
    get url() {
      return now().url
    },
    get screen() {
      return screen
    },
    get length() {
      return index + 1
    },
    get guarded() {
      return now().guard === true
    },
    get reloads() {
      return reloads
    },
    get gone() {
      return gone
    },
  }
  leave.start()
  flush()
  return page
}

const LONG = 5000

describe('несохранённого нет', () => {
  it('история не тронута, «Назад» и вкладка — без вопроса', () => {
    const page = browser({ entries: ['/', '/list'] })
    expect(page.length).toBe(2)
    page.back()
    expect(page.screen).toBe('/')
    page.push('/list')
    page.flush()
    expect([page.screen, page.length, page.leave.asking()]).toEqual(['/list', 2, false])
  })

  it('форма сказала и тут же передумала (StrictMode) — записи в истории нет', () => {
    const page = browser()
    page.leave.hold()()
    page.flush()
    expect([page.length, page.guarded]).toEqual([1, false])
  })
})

describe('«Назад» поверх несохранённого', () => {
  it('спрашивает; «остаться» сколько угодно раз, «уйти» — на прежний экран', () => {
    const page = browser({ entries: ['/', '/form'] })
    page.leave.hold()
    page.flush()
    for (let i = 0; i < 3; i++) {
      page.back()
      expect([page.leave.asking(), page.screen, page.url]).toEqual([true, '/form', '/form'])
      page.leave.stay()
      expect(page.leave.asking()).toBe(false)
    }
    page.back()
    page.leave.leave()
    page.flush()
    expect([page.screen, page.url]).toEqual(['/', '/'])
  })

  it('второе «Назад» поверх вопроса — «остаться»', () => {
    const page = browser({ entries: ['/', '/form'] })
    page.leave.hold()
    page.flush()
    page.back()
    page.back()
    expect([page.leave.asking(), page.screen, page.url]).toEqual([false, '/form', '/form'])
  })

  it('долгое, через три экрана: адрес и экран вместе и при «остаться», и при «уйти»', () => {
    const page = browser({ entries: ['/', '/a', '/b', '/form'] })
    page.leave.hold()
    page.flush()
    page.back(-3)
    expect([page.leave.asking(), page.screen, page.url]).toEqual([true, '/form', '/form'])
    page.leave.stay()
    page.back(-3)
    page.leave.leave()
    page.flush()
    expect([page.screen, page.url]).toEqual(['/a', '/a'])
  })

  it('первый экран установленного приложения: «уйти» закрывает форму', () => {
    const page = browser()
    page.leave.hold()
    page.flush()
    page.back()
    expect(page.leave.asking()).toBe(true)
    page.leave.leave()
    page.flush()
    expect([page.reloads, page.gone]).toEqual([1, false])
  })

  it('первый экран, а до приложения был другой сайт: «уйти» — туда', () => {
    const page = browser({ behind: true })
    page.leave.hold()
    page.flush()
    page.back()
    page.leave.leave()
    page.flush()
    expect([page.reloads, page.gone]).toEqual([0, true])
  })

  it('две формы: записалась одна — вторую всё ещё сторожим', () => {
    const page = browser({ entries: ['/', '/form'] })
    const first = page.leave.hold()
    page.leave.hold()
    page.flush()
    first()
    page.flush()
    page.back()
    expect(page.leave.asking()).toBe(true)
  })

  it('адрес вписали руками — вопрос, «остаться» возвращает', () => {
    const page = browser({ entries: ['/', '/form'] })
    page.leave.hold()
    page.flush()
    page.typeUrl('/other')
    expect([page.leave.asking(), page.screen, page.url]).toEqual([true, '/form', '/form'])
    page.leave.leave()
    page.flush()
    expect([page.screen, page.url]).toEqual(['/other', '/other'])
  })
})

describe('записалось', () => {
  it('сторож снят: лишнего «Назад» нет', () => {
    const page = browser({ entries: ['/', '/form'] })
    const saved = page.leave.hold()
    page.flush()
    expect(page.guarded).toBe(true)
    saved()
    page.flush()
    expect([page.guarded, page.length]).toEqual([false, 2])
    page.back()
    expect(page.screen).toBe('/')
  })

  it('приложение почистило адрес на стороже — прежний под ним не всплывает', () => {
    const page = browser({ entries: ['/inbox?shared=текст'] })
    const saved = page.leave.hold()
    page.flush()
    page.replace('/inbox')
    expect(page.guarded).toBe(true)
    saved()
    page.flush()
    expect([page.url, page.screen, page.length]).toEqual(['/inbox', '/inbox', 1])
  })

  it('«Назад» раньше, чем сторожа сняли, — с экрана, а не со сторожа', () => {
    const page = browser({ entries: ['/', '/form'] })
    const saved = page.leave.hold()
    page.flush()
    saved()
    page.back()
    expect([page.screen, page.url]).toEqual(['/', '/'])
  })

  it('пока открыт вопрос — идём, куда шли', () => {
    const page = browser({ entries: ['/', '/form'] })
    const saved = page.leave.hold()
    page.flush()
    page.push('/other')
    expect(page.leave.asking()).toBe(true)
    saved()
    page.flush()
    expect([page.leave.asking(), page.screen]).toEqual([false, '/other'])
  })

  it('«записано, ухожу», пока форма ещё числится несохранённой', () => {
    const page = browser({ entries: ['/', '/form'] })
    const saved = page.leave.hold()
    page.flush()
    page.leave.leaveQuietly(() => page.push('/done'))
    expect([page.leave.asking(), page.screen]).toEqual([false, '/done'])
    saved()
    page.flush(LONG)
    page.back()
    expect([page.screen, page.url]).toEqual(['/form', '/form'])
  })

  it('«записано, ухожу» назад — на экран раньше формы', () => {
    const page = browser({ entries: ['/', '/form'] })
    page.leave.hold()
    page.flush()
    page.leave.leaveQuietly(() => page.back())
    expect([page.leave.asking(), page.screen, page.url]).toEqual([false, '/', '/'])
  })
})

describe('переход внутри приложения', () => {
  it('спрашивает до перехода; «уйти» сторожа в истории не оставляет', () => {
    const page = browser({ entries: ['/', '/form'] })
    const form = page.leave.hold()
    page.flush()
    page.push('/other')
    expect([page.leave.asking(), page.screen]).toEqual([true, '/form'])
    page.leave.leave()
    form()
    page.flush(LONG)
    expect([page.screen, page.length]).toEqual(['/other', 3])
    page.back()
    expect([page.screen, page.url]).toEqual(['/form', '/form'])
  })

  it('вкладка в миг, когда сторожа снимают: открыта она, адрес её же', () => {
    const page = browser({ entries: ['/', '/form'] })
    const saved = page.leave.hold()
    page.flush()
    saved()
    page.tick()
    // Шаг назад уже заказан, но ещё не случился.
    expect(page.guarded).toBe(true)
    page.push('/other')
    page.flush(LONG)
    expect([page.screen, page.url]).toEqual(['/other', '/other'])
    page.back()
    expect([page.screen, page.url]).toEqual(['/form', '/form'])
  })

  it('форма пережила «уйти» (экран тот же) — её снова сторожим', () => {
    const page = browser({ entries: ['/', '/day'] })
    page.leave.hold()
    page.flush()
    page.push('/day?d=2')
    page.leave.leave()
    page.flush(LONG)
    page.back()
    expect(page.leave.asking()).toBe(true)
  })
})

describe('поделились: адрес с текстом', () => {
  const SHARED = '/#/inbox?shared=текст'

  it('первый экран, «уйти»: перезагрузка открывает адрес уже без текста', () => {
    const page = browser({ entries: [SHARED] })
    page.leave.hold()
    page.flush()
    page.back()
    page.leave.leave()
    page.flush()
    expect([page.reloads, page.url]).toEqual([1, '/#/inbox'])
    // Приложение открылось заново прямо на стороже: под ним тоже не должно остаться текста.
    page.reopen()
    expect([page.guarded, page.url, page.length]).toEqual([false, '/#/inbox', 1])
  })

  it('записал, вторая форма ещё набрана, ушёл вкладкой — «Назад» текст не приносит', () => {
    const page = browser({ entries: [SHARED] })
    const first = page.leave.hold()
    const second = page.leave.hold()
    page.flush()
    page.replace('/#/inbox')
    first()
    page.flush()
    page.push('/#/list')
    page.leave.leave()
    second()
    page.flush(LONG)
    expect(page.screen).toBe('/#/list')
    page.back()
    expect([page.screen, page.url]).toEqual(['/#/inbox', '/#/inbox'])
  })

  it('то же через «записано, ухожу» — и если страницу перезагрузили', () => {
    const page = browser({ entries: [SHARED] })
    const form = page.leave.hold()
    page.flush()
    page.replace('/#/inbox')
    page.leave.leaveQuietly(() => page.push('/#/list'))
    form()
    page.flush(LONG)
    page.reopen()
    page.back()
    expect([page.screen, page.url]).toEqual(['/#/inbox', '/#/inbox'])
  })

  it('записал, вторая форма набрана, ушёл «Назад» — «вперёд» текст не приносит', () => {
    const page = browser({ entries: ['/#/', SHARED] })
    const first = page.leave.hold()
    const second = page.leave.hold()
    page.flush()
    page.replace('/#/inbox')
    first()
    page.back()
    page.leave.leave()
    second()
    page.flush(LONG)
    expect(page.screen).toBe('/#/')
    page.back(1)
    expect([page.screen, page.url]).toEqual(['/#/inbox', '/#/inbox'])
  })

  it('«Назад» раньше, чем сторожа сняли, — «вперёд» текст не приносит', () => {
    const page = browser({ entries: ['/#/', SHARED] })
    const form = page.leave.hold()
    page.flush()
    page.replace('/#/inbox')
    form()
    page.back()
    page.back(1)
    expect([page.screen, page.url]).toEqual(['/#/inbox', '/#/inbox'])
  })

  it('на том же номере уже другой экран — его адрес не трогаем', () => {
    const page = browser({ entries: ['/#/', SHARED] })
    const form = page.leave.hold()
    page.flush()
    page.replace('/#/inbox')
    page.leave.leaveQuietly(() => page.push('/#/list'))
    form()
    page.flush(LONG)
    page.back(-2)
    page.push('/#/other')
    page.push('/#/more')
    page.back()
    expect([page.screen, page.url]).toEqual(['/#/other', '/#/other'])
  })

  it('bareAddress убирает только то, что после «?» внутри маршрута', () => {
    expect(bareAddress('https://x.io/App/?v=1#/inbox?shared=a')).toBe('https://x.io/App/?v=1#/inbox')
    expect(bareAddress('https://x.io/App/?v=1#/inbox')).toBe('https://x.io/App/?v=1#/inbox')
    expect(bareAddress('https://x.io/App/')).toBe('https://x.io/App/')
  })
})

describe('после перезагрузки на стороже', () => {
  it('сторож снимается сам', () => {
    const page = browser({ entries: ['/', '/form'] })
    page.leave.hold()()
    const saved = page.leave.hold()
    page.flush()
    saved()
    page.leave.start()
    page.flush()
    expect([page.guarded, page.length]).toEqual([false, 2])
  })
})

describe('differs', () => {
  it('нет поля, снятая галочка и пустой список — одно и то же', () => {
    expect(differs({}, { archived: false, symptoms: [] })).toBe(false)
    expect(differs(undefined, { name: '', list: [] })).toBe(false)
    expect(differs(['а'], ['а', ''])).toBe(false)
    expect(differs({}, { n: 0 })).toBe(true)
    expect(differs({}, { symptoms: ['кашель'] })).toBe(true)
  })
  it('пробелы и «пусто» любого вида — не правка', () => {
    expect(differs('RUB', 'RUB ')).toBe(false)
    expect(differs({ name: 'Чай', note: null }, { name: ' Чай', note: '' })).toBe(false)
    expect(differs({ name: 'Чай' }, { name: 'Чай', note: '  ' })).toBe(false)
    expect(differs('', '  ')).toBe(false)
  })
  it('правка видна в поле, в списке и в галочке', () => {
    expect(differs({ sum: 5 }, { sum: 6 })).toBe(true)
    expect(differs(['а'], ['а', 'б'])).toBe(true)
    expect(differs({ on: false }, { on: true })).toBe(true)
    expect(differs({ list: [{ id: 1 }] }, { list: [{ id: 2 }] })).toBe(true)
    expect(differs(null, 0)).toBe(true)
  })
  it('Set и Map — по составу, порядок не важен', () => {
    expect(differs(new Set(['а', 'б']), new Set(['б', 'а']))).toBe(false)
    expect(differs(new Set(['а']), new Set(['б']))).toBe(true)
    expect(differs(new Set(['а']), new Set(['а', 'б']))).toBe(true)
    expect(differs({}, { chosen: new Set() })).toBe(false)
    expect(differs({ chosen: new Set([1]) }, { chosen: new Set() })).toBe(true)
    expect(differs(new Map([['а', 1]]), new Map([['а', 2]]))).toBe(true)
    expect(differs(new Map([['а', { n: 1 }]]), new Map([['а', { n: 1 }]]))).toBe(false)
    expect(differs(new Set([{ id: 1 }]), new Set([{ id: 2 }]))).toBe(true)
    expect(differs(new Map(), null)).toBe(false)
  })
})
