/**
 * «Назад» и переход — не поверх набранного (Я-64).
 *
 * Форма живёт в состоянии экрана, а не в адресе: «Назад» и вкладка уводили
 * с экрана, на первом экране «Назад» закрывал приложение, и набранное пропадало
 * молча. Есть ли что терять, знает только форма: она говорит `useUnsaved(…)`,
 * ядро ничего не угадывает. Ни одна форма не сказала — здесь не происходит
 * ничего: ни вопроса, ни записи в истории.
 *
 * Сказала — происходит три вещи:
 *
 * — в историю ложится **сторож**, вторая запись того же адреса: «Назад» снимает
 *   его, а не экран, и есть когда спросить. Без него с первого экрана браузер
 *   ушёл бы, никого не спросив: отменить случившийся переход он не даёт;
 * — переход внутри приложения (ссылка, вкладка, `navigate`, `setParams`) ждёт
 *   ответа: `Layout` подменяет маршрутам навигатор (`guardNavigator`);
 * — перезагрузку и закрытие вкладки сторожит сам браузер (`beforeunload`).
 *
 * У каждой записи истории есть номер — `idx`, его ведут сами маршруты. По нему
 * видно, на сколько шагов ушли и как вернуться ровно туда же, — в том числе
 * после долгого «Назад» через несколько экранов.
 *
 * Без React; решение — чистой `createLeave`, проверяется тестом.
 */

import type { Navigator } from 'react-router-dom'

/** Сколько ждать собственного шага по истории: дольше он не идёт — шагать было некуда. */
const STEP_MS = 1000

/** Сколько после согласия уйти формы ещё не в счёт: экран сменится не в тот же миг. */
const LEFT_MS = 300

export type LeaveDeps = {
  /** Номер текущей записи истории; `null` — её сделали мимо маршрутов (адрес вписали руками). */
  at(): number | null
  /** Дать текущей записи номер. */
  number(at: number): void
  /** Текущая запись — сторож. */
  guarded(): boolean
  /** Положить сторожа с этим номером поверх текущей записи; он помнит адрес под собой. */
  guard(at: number): void
  /** Адрес записи под сторожем, каким он был; не сторож — `null`. */
  under(): string | null
  /** Текущую запись маршруты переписали: вернуть ей отметку сторожа. */
  keep(under: string | null): void
  /**
   * Адреса записей, которые пора поправить, когда на них вернутся: приложение
   * почистило адрес на стороже (`?shared=`), а под ним остался прежний.
   * Переживает перезагрузку: обновление приходит, пока приложение свёрнуто.
   */
  kept: {
    get(at: number): { from: string; to: string } | undefined
    set(at: number, address: { from: string; to: string }): void
    delete(at: number): void
  }
  /** Адрес сейчас и замена его в текущей записи. */
  url(): string
  readdress(url: string): void
  go(delta: number): void
  /** Есть ли в истории что-то до приложения. */
  behind(): boolean
  /** Закрыть форму, когда уходить некуда: приложение открыто на первом экране. */
  reload(): void
  later(run: () => void, ms: number): void
  /** Сменилось, есть ли несохранённое или открыт ли вопрос. */
  changed(): void
}

export function createLeave(deps: LeaveDeps) {
  const forms = new Set<object>()
  let started = false
  /** Номер записи, которую показывает экран. История бывает и не там — пока идёт наш шаг. */
  let here = 0
  /** Экран стоит на стороже. */
  let onGuard = false
  /** Куда идёт наш собственный шаг: его `popstate` — не «Назад» человека. */
  let expected: number | null = null
  /** Уходят с согласия: формы не в счёт. */
  let leaving = false
  /** Что сделать, если ответят «Уйти». */
  let asked: { go: () => void; ms: number } | null = null
  let stepNo = 0
  let leaveNo = 0

  const dirty = () => forms.size > 0

  function step(to: number, delta: number): void {
    expected = to
    const no = ++stepNo
    deps.go(delta)
    deps.later(() => {
      if (expected === null || no !== stepNo) return
      expected = null
      settle()
    }, STEP_MS)
  }

  /** На стороже сменили адрес: записи под ним достанется он же, когда на неё вернутся. */
  function note(): void {
    const from = deps.under()
    const at = deps.at()
    if (from === null || at === null) return
    const to = deps.url()
    if (from === to) deps.kept.delete(at - 1)
    else deps.kept.set(at - 1, { from, to })
  }

  /** Пришли на запись: поправить адрес, если за ней его почистили. */
  function amend(at: number): void {
    const stale = deps.kept.get(at)
    if (!stale) return
    deps.kept.delete(at)
    // Номер мог достаться другому экрану — тогда и адрес у него другой.
    if (deps.url() === stale.from) deps.readdress(stale.to)
  }

  /** Привести сторожа к делу: есть несохранённое — стоит, нет — снят. */
  function settle(): void {
    if (!started || leaving || expected !== null) return
    if (!dirty()) {
      // Пока спрашивали, форма записалась: терять нечего, идём куда шли.
      if (asked) return leave()
      if (!deps.guarded()) return
      onGuard = false
      here -= 1
      step(here, -1)
    } else if (!deps.guarded()) {
      here += 1
      onGuard = true
      deps.guard(here)
    }
  }

  function soon(): void {
    deps.later(settle, 0)
  }

  function pass(ms: number): void {
    leaving = true
    const no = ++leaveNo
    deps.later(() => {
      if (no !== leaveNo) return
      leaving = false
      // Форма пережила уход (экран тот же) — её снова сторожим.
      deps.changed()
      settle()
    }, ms)
  }

  /** `ms` — сколько дать уходу: по истории он идёт не сразу. */
  function ask(go: () => void, ms = LEFT_MS): void {
    asked = { go, ms }
    deps.changed()
  }

  function stay(): void {
    if (!asked) return
    asked = null
    deps.changed()
  }

  function leave(): void {
    if (!asked) return
    const { go, ms } = asked
    asked = null
    pass(ms)
    deps.changed()
    go()
  }

  /** Повторить «Назад», от которого вернулись. Со сторожа до прежнего экрана — на шаг дальше. */
  function repeat(delta: number): void {
    const own = onGuard && delta === -1
    if (own && here === 1 && !deps.behind()) {
      // Иначе перезагрузка открыла бы тот же текст из `?shared=`, и вопрос пошёл бы по кругу.
      deps.readdress(bareAddress(deps.url()))
      note()
      deps.reload()
      return
    }
    deps.go(own ? -2 : delta)
  }

  return {
    /** Маршруты готовы. После перезагрузки приложение может открыться прямо на стороже. */
    start(): void {
      started = true
      expected = null
      leaving = false
      const at = deps.at()
      if (at === null) deps.number(0)
      here = at ?? 0
      onGuard = deps.guarded()
      soon()
    },

    /** Форма: «у меня есть несохранённое». Вернёт — «больше нет». */
    hold(): () => void {
      const form = {}
      forms.add(form)
      if (forms.size === 1) deps.changed()
      soon()
      return () => {
        forms.delete(form)
        if (forms.size === 0) deps.changed()
        soon()
      }
    },

    /** Есть что терять — уже за вычетом согласия уйти. */
    dirty: () => dirty() && !leaving,
    asking: () => asked !== null,
    stay,
    leave,

    /** Сделать `go`, спросив, если есть что терять. */
    askToLeave(go: () => void): void {
      if (dirty() && !leaving) ask(go)
      else go()
    },

    /** Сделать `go` без вопроса: форма только что записалась. */
    leaveQuietly(go: () => void): void {
      pass(LEFT_MS)
      go()
    },

    /** История сдвинулась. `true` — маршрутам об этом не говорить. */
    moved(): boolean {
      let at = deps.at()
      if (at === null) {
        // Адрес вписали руками: запись легла сразу за текущей.
        at = here + 1
        deps.number(at)
      }

      const ours = at === expected
      if (ours) expected = null
      if (at === here) {
        amend(at)
        soon()
        return true
      }
      if (ours) {
        // Пока снимали сторожа, открыли другой экран: он на записи дальше.
        step(here, here - at)
        return true
      }

      const toOwn = onGuard && at === here - 1
      if (dirty() && !leaving) {
        const delta = at - here
        const again = asked !== null
        step(here, -delta)
        // Второе «Назад» поверх вопроса — «остаться», как у любого окна на телефоне.
        if (again) stay()
        else ask(() => repeat(delta), STEP_MS)
        return true
      }
      here = at
      onGuard = deps.guarded()
      amend(at)
      if (toOwn) {
        // Форма уже записалась, а сторожа снять не успели: «Назад» был с экрана, а не с него.
        deps.go(-1)
        return true
      }
      if (leaving) pass(LEFT_MS)
      soon()
      return false
    },

    /** Приложение открывает экран: новой записью или вместо сторожа, чтобы он не остался в истории. */
    push(push: () => void, replace: () => void): void {
      const run = () => {
        if (deps.guarded()) replace()
        else push()
        here = deps.at() ?? here + 1
        onGuard = false
        if (leaving) pass(LEFT_MS)
        soon()
      }
      if (dirty() && !leaving) ask(run)
      else run()
    },

    /** Приложение переписывает адрес текущей записи: набранного это не трогает. */
    replace(replace: () => void): void {
      const guarded = deps.guarded()
      const under = deps.under()
      replace()
      if (!guarded) return
      deps.keep(under)
      note()
    },
  }
}

// ─── Подключение к браузеру ────────────────────────────────────────────────

const GUARD = 'leaveGuard'

/** Сторож помнит адрес под собой; вместо `true` — чтобы пережить перезагрузку. */
type HistoryState = { idx?: number; [GUARD]?: string } | null

const state = () => window.history.state as HistoryState

const listeners = new Set<() => void>()

/** Где стоял экран, пока история ходит туда и обратно. */
let scroll: { x: number; y: number } | null = null

const leave = createLeave({
  at: () => state()?.idx ?? null,
  number: (at) => window.history.replaceState({ ...state(), idx: at }, ''),
  guarded: () => state()?.[GUARD] !== undefined,
  under: () => state()?.[GUARD] ?? null,
  guard(at) {
    // Обеим записям: иначе, снимая сторожа, браузер вернул бы прокрутку туда, где форму начали.
    window.history.scrollRestoration = 'manual'
    window.history.pushState({ ...state(), idx: at, [GUARD]: window.location.href }, '')
  },
  keep: (under) => window.history.replaceState({ ...state(), [GUARD]: under ?? window.location.href }, ''),
  kept: tabMemory('leaveUnder'),
  url: () => window.location.href,
  readdress: (url) => window.history.replaceState(state(), '', url),
  go: (delta) => window.history.go(delta),
  // Под сторожем первого экрана — одна запись приложения; всё сверх двух было до него.
  behind: () => window.history.length > 2,
  reload: () => window.location.reload(),
  later: (run, ms) => void setTimeout(run, ms),
  changed() {
    // Слушатель — только пока есть что терять: с ним браузер держит страницу иначе.
    if (leave.dirty()) window.addEventListener('beforeunload', beforeUnload)
    else window.removeEventListener('beforeunload', beforeUnload)
    for (const listener of listeners) listener()
  },
})

function beforeUnload(event: BeforeUnloadEvent): void {
  if (!leave.dirty()) return
  event.preventDefault()
  // Старым браузерам мало `preventDefault`.
  event.returnValue = ''
}

/**
 * Память вкладки по номеру записи истории. `sessionStorage` живёт ровно столько,
 * сколько сама история; недоступен — помним до перезагрузки.
 */
function tabMemory(key: string): LeaveDeps['kept'] {
  let known: Record<string, { from: string; to: string }> | null = null
  function read() {
    if (known) return known
    try {
      known = JSON.parse(window.sessionStorage.getItem(key) ?? '{}') as NonNullable<typeof known>
    } catch {
      known = {}
    }
    return known
  }
  function write(next: NonNullable<typeof known>): void {
    known = next
    try {
      if (Object.keys(next).length === 0) window.sessionStorage.removeItem(key)
      else window.sessionStorage.setItem(key, JSON.stringify(next))
    } catch {
      // Браузер не даёт хранить — останется в памяти страницы.
    }
  }
  return {
    get: (at) => read()[at],
    set: (at, address) => write({ ...read(), [at]: address }),
    delete(at) {
      const { [at]: gone, ...rest } = read()
      if (gone) write(rest)
    },
  }
}

let watching = false

/** Зовёт `Layout`, один раз. На захвате: раньше маршрутов, иначе экран сменился бы до вопроса. */
export function watchLeave(): void {
  if (watching) return
  watching = true
  leave.start()
  window.addEventListener(
    'popstate',
    (event) => {
      const place = scroll ?? { x: window.scrollX, y: window.scrollY }
      if (leave.moved()) {
        event.stopImmediatePropagation()
        scroll = place
        // Прокрутку записи, через которую прошли, браузер ставит после события.
        requestAnimationFrame(() => {
          if (scroll) window.scrollTo(scroll.x, scroll.y)
          scroll = null
        })
      }
      // Сторож снят — прокрутка экрана снова за браузером; не раньше, чем он закончит этот шаг.
      setTimeout(() => {
        if (!leave.dirty() && !state()?.[GUARD]) window.history.scrollRestoration = 'auto'
      }, 100)
    },
    true,
  )
  // Вернулись в страницу, которую браузер держал замороженной: история могла уйти.
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) leave.start()
  })
}

/** Навигатор маршрутов, который спрашивает. `go` не подменён: за ним следит `popstate`. */
export function guardNavigator(navigator: Navigator): Navigator {
  const guarded: Navigator = Object.create(navigator)
  guarded.push = (...args) =>
    leave.push(
      () => navigator.push(...args),
      () => {
        navigator.replace(...args)
        window.history.scrollRestoration = 'auto'
      },
    )
  guarded.replace = (...args) => leave.replace(() => navigator.replace(...args))
  return guarded
}

/** Вопрос на экране — для `LeaveQuestion`. */
export const leaveQuestion = {
  get: leave.asking,
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
  stay: leave.stay,
  leave: leave.leave,
}

/** Форма говорит, что у неё есть несохранённое; вернёт — что больше нет. В компоненте — `useUnsaved`. */
export const holdUnsaved = leave.hold

/** Сказала ли хоть одна форма, что у неё есть несохранённое. */
export const hasUnsaved = leave.dirty

/**
 * Сделать `go`, спросив, если есть несохранённое. Для того, что уводит с формы
 * мимо адреса: закрыть карточку, открыть соседнюю. Переходам не нужно — они
 * спрашивают сами.
 */
export const askToLeave = leave.askToLeave

/**
 * Сделать `go` без вопроса — «записано, ухожу». Нужно, когда уходят сразу
 * после записи: форма ещё не перерисовалась и для ядра не сохранена.
 *
 *   await db.put('notes', note)
 *   leaveQuietly(() => navigate('/'))
 */
export const leaveQuietly = leave.leaveQuietly

/** Адрес без `?…` внутри маршрута: экран тот же, а поделённого текста и открытой карточки в нём нет. */
export function bareAddress(url: string): string {
  return url.replace(/(#[^?]*)\?.*$/, '$1')
}

/**
 * Разошлось ли набранное с сохранённым — то, что форма отдаёт `useUnsaved`.
 * Пробелы по краям и пустое — не правка: `''`, `null`, снятая галочка, пустой
 * список и отсутствие поля записи не различают, и вопрос о них был бы ложным.
 * Ноль — не пустое. Порядок в списке и `45` против `'45'` — различие: приводит
 * к одному виду сама форма. `Set` и `Map` сравниваются по составу.
 */
export function differs(saved: unknown, draft: unknown): boolean {
  const a = plain(saved)
  const b = plain(draft)
  if (!isObject(a) && !isObject(b)) return !Object.is(a, b)
  if ((a !== null && !isObject(a)) || (b !== null && !isObject(b))) return true
  const left = (a ?? {}) as Record<string, unknown>
  const right = (b ?? {}) as Record<string, unknown>
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].some((key) => differs(left[key], right[key]))
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}

function plain(value: unknown): unknown {
  // У них нет своих полей: без этого любые два были бы равны, и набранное ушло бы молча.
  if (value instanceof Set) return plain(new Map([...value].map((each) => [each, true])))
  if (value instanceof Map) {
    if (value.size === 0) return null
    // Ключ-объект строкой не станет («[object Object]» у всех): тогда — списком, с порядком.
    return [...value.keys()].some(isObject) ? [...value] : Object.fromEntries(value)
  }
  const each = typeof value === 'string' ? value.trim() : value
  return each === '' || each === false || each === undefined ? null : each
}
