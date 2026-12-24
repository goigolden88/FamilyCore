/**
 * Обновление приложения — не посреди формы (Я-55).
 *
 * Новый работник по-прежнему встаёт сразу (`skipWaiting`, `sw.ts`), и новая
 * сборка лежит в кеше целиком. Ждёт только перезагрузка страницы:
 *
 * — человек ещё ничего не нажал, с открытия или с возвращения, — сразу;
 * — уже работает — когда приложение ушло в фон;
 * — в поле набрано и не записано — не раньше, чем поля не станет: за суммой
 *   уходят в приложение банка, и вернуться надо к той же форме.
 *
 * Чтобы ожидание не стало вечным, `UpdateBar` в `Layout` предлагает обновить
 * кнопкой: приложение вернули из фона, а форма всё не дописана, или страница
 * висит открытой `LONG_OPEN_MS`. Закрытое и открытое заново обновляется само:
 * страницу отдаёт уже новый работник. Вкладки решают каждая за себя.
 *
 * Без React; решение — чистой `createWaiting`, проверяется тестом.
 */

import { hasUnsaved, leaveQuietly } from './leave.ts'

/** Как часто спрашивать о новой сборке: холодного старта на телефоне не бывает неделями. */
const CHECK_MS = 60 * 60 * 1000

/** Тишина перед перезагрузкой: «Сохранить» и сразу «свернуть» — запись должна дойти до базы. */
export const SETTLE_MS = 1000

/** Сколько ждать молча, пока страница на виду. */
export const LONG_OPEN_MS = 10 * 60 * 1000

/** `registerSW` из `virtual:pwa-register` — то, чем пользуемся. Модуль виртуальный, есть только в сборке приложения. */
export type RegisterSW = (options: {
  immediate?: boolean
  onNeedReload?: () => void
  onRegisteredSW?: (url: string, registration: ServiceWorkerRegistration | undefined) => void
}) => unknown

/** База — ради тишины перед перезагрузкой. */
type Writes = { onChange(listener: () => void): () => void }

// ─── Когда перезагружать ───────────────────────────────────────────────────

export type WaitingDeps = {
  now(): number
  hidden(): boolean
  /** Есть ли набранное и не записанное. */
  typed(): boolean
  reload(): void
  later(run: () => void, ms: number): void
  /** Пора ли показать полосу с кнопкой. */
  offer(value: boolean): void
}

export function createWaiting({ now, hidden, typed, reload, later, offer }: WaitingDeps) {
  /** Новая версия стоит, страница прежняя. */
  let since: number | null = null
  let gone = false
  /** Нажимал ли человек с открытия или с последнего возвращения. */
  let touched = false
  /** Когда страница в последний раз жила: ушла в фон, что-то записала. */
  let busyAt = -Infinity
  /** Человек ушёл выбирать файл — это не «свернул». */
  let picking = false

  function attempt(): void {
    if (since === null || gone) return
    if ((touched && !hidden()) || picking || typed()) {
      offerIfLong()
      return
    }
    const left = busyAt + SETTLE_MS - now()
    if (left > 0) {
      later(attempt, left)
      return
    }
    go()
  }

  function go(): void {
    gone = true
    reload()
  }

  function offerIfLong(): void {
    if (since !== null && !hidden() && now() - since >= LONG_OPEN_MS) offer(true)
  }

  return {
    /** Работник новой версии встал. Повтор — другая сборка поверх ждущей: ждём как ждали. */
    ready(): void {
      if (since === null) {
        since = now()
        later(attempt, LONG_OPEN_MS)
      }
      attempt()
    },
    touch(): void {
      touched = true
      // Нажал здесь — значит, из выбора файла вернулся: не всякий браузер скажет `cancel`.
      picking = false
    },
    wrote(): void {
      busyAt = now()
    },
    picks(): void {
      picking = true
    },
    hide(): void {
      touched = false
      busyAt = now()
      attempt()
    },
    /** Вернулись. В фоне таймеры замирают, так что решать приходится и здесь. */
    show(): void {
      attempt()
      // Уже уходили, а обновить не вышло — значит, мешает набранное. Дальше — кнопкой.
      if (since !== null && !gone && typed()) offer(true)
    },
    /** Нажали «Обновить». */
    go,
  }
}

// ─── Набранное ─────────────────────────────────────────────────────────────

/** Поля, где набирают. Выбор дня, галочка и поиск — не набранное: их повторить недолго. */
const TYPED = new Set(['text', 'number', 'tel', 'url', 'email', 'password'])

type Field = { value: string; isConnected: boolean }

/**
 * Набранное и не записанное: поле ещё на экране, и в нём не то, что было до
 * правки. Форма записалась — она закрылась или опустела; человек ушёл с экрана —
 * поля нет.
 */
export function createTyped<F extends Field>() {
  const before = new WeakMap<F, string>()
  const changed = new Set<F>()
  return {
    /** В поле встали: запомнить, что в нём было. */
    enter(field: F): void {
      if (!changed.has(field)) before.set(field, field.value)
    },
    input(field: F): void {
      changed.add(field)
    },
    any(): boolean {
      for (const field of changed) {
        const empty = field.value === '' || field.value === before.get(field)
        if (empty || !field.isConnected) changed.delete(field)
      }
      return changed.size > 0
    },
  }
}

function typedField(target: EventTarget | null): HTMLInputElement | HTMLTextAreaElement | null {
  if (target instanceof HTMLTextAreaElement) return target
  return target instanceof HTMLInputElement && TYPED.has(target.type) ? target : null
}

// ─── Полоса с кнопкой ──────────────────────────────────────────────────────

let offered = false
let apply: (() => void) | null = null
let unsaved: () => boolean = () => false
const listeners = new Set<() => void>()

/** Предлагать ли обновить кнопкой — для `UpdateBar`. */
export const updateOffer = {
  get: () => offered,
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
  /** Есть что терять — перед обновлением спросить. */
  unsaved: () => unsaved(),
  accept: () => apply?.(),
}

// ─── Подключение ───────────────────────────────────────────────────────────

/**
 * Регистрирует работника и ведёт обновление. Зовётся один раз, из `main.tsx`
 * приложения, вместо своего `registerSW({ … })`:
 *
 *   import { registerSW } from 'virtual:pwa-register'
 *   updateQuietly(registerSW, db)
 */
export function updateQuietly(registerSW: RegisterSW, db: Writes): void {
  const typed = createTyped<HTMLInputElement | HTMLTextAreaElement>()
  // Набранное видно по полям, а выбранное чипом или галочкой — только со слов формы (Я-64).
  const anything = () => typed.any() || hasUnsaved()
  const waiting = createWaiting({
    now: Date.now,
    hidden: () => document.visibilityState === 'hidden',
    typed: anything,
    // Решено уже здесь: вопрос браузера поверх — лишний.
    reload: () => leaveQuietly(() => window.location.reload()),
    later: (run, ms) => void setTimeout(run, ms),
    offer(value) {
      if (offered === value) return
      offered = value
      for (const listener of listeners) listener()
    },
  })
  apply = waiting.go
  unsaved = anything
  db.onChange(waiting.wrote)

  // На захвате: до обработчиков приложения и мимо их `stopPropagation`.
  const on = (type: string, listener: (event: Event) => void) => window.addEventListener(type, listener, true)
  on('pointerdown', waiting.touch)
  on('keydown', waiting.touch)
  on('focusin', (event) => {
    const field = typedField(event.target)
    if (field) typed.enter(field)
  })
  on('input', (event) => {
    waiting.touch()
    const field = typedField(event.target)
    if (field) typed.input(field)
  })

  const isFile = (event: Event) => event.target instanceof HTMLInputElement && event.target.type === 'file'
  on('click', (event) => {
    if (isFile(event)) waiting.picks()
  })
  // Файл выбран или передумали. Выбранное экран ещё разбирает — человек снова работает.
  const picked = (event: Event) => {
    if (!isFile(event)) return
    waiting.touch()
  }
  on('change', picked)
  on('cancel', picked)

  let registration: ServiceWorkerRegistration | undefined
  let checkedAt = Date.now()
  function check(): void {
    if (Date.now() - checkedAt < CHECK_MS) return
    checkedAt = Date.now()
    // Нет сети — не ошибка: спросим через час.
    registration?.update().catch(() => {})
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') waiting.hide()
    else {
      waiting.show()
      check()
    }
  })

  // Работника могла сменить соседняя вкладка, пока эта ещё открывалась: тогда
  // `registerSW` смены не видит. Первая установка — не обновление.
  const workers = navigator.serviceWorker as ServiceWorkerContainer | undefined
  let controlled = Boolean(workers?.controller)
  workers?.addEventListener('controllerchange', () => {
    if (controlled) waiting.ready()
    controlled = true
  })

  registerSW({
    immediate: true,
    onNeedReload: waiting.ready,
    onRegisteredSW(_url, found) {
      registration = found
      setInterval(check, CHECK_MS)
    },
  })
}
