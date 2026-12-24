/**
 * Напоминания: механика.
 *
 * Механика — «Дневников», их `notify.ts` с коммита `a913dcb`, через «Делу
 * Время» с d86f0aa: окно со звуком, тихое вне окна, со звуком не чаще раза
 * в день, журнал пробуждений, разрешение и фоновая проверка. О чём
 * напоминать — правило дня и тексты — у приложения: его `src/notify.ts`
 * собирает темы и отдаёт их сюда (Р-48 «Трапезы»: `notify.ts` разделяется).
 *
 * Одна функция на два вызова: service worker зовёт её, когда браузер будит
 * его фоновой синхронизацией, а «Настройки» — по кнопке «Проверить сейчас».
 * Считают они одинаково, и разойтись это не должно.
 *
 * Без сервера веб-пуш невозможен — пуш по определению присылает сервер.
 * Отсюда и ограничения: только Chrome на Android, только установленное
 * приложение, частоту и время решает браузер (примерно раз в сутки, без
 * гарантий). Выбрать время нельзя, но можно не шуметь ночью.
 *
 * Приложение, отдавшее сюда клиент сервера-будильника (`bell`, Я-51),
 * напоминает по звонку в выбранный час (`bell.ts`), а пробуждение браузера
 * остаётся запасным: молчит, пока звонку можно верить. Без `bell` всё ниже
 * работает как прежде.
 */

import type { KeyValue } from './core/db.ts'
import { daysBetween, toDateStr, type DateStr } from './core/dates.ts'
import { createBell, type Bell, type BellNotice, type BellRules, type BellSetup } from './bell.ts'

/**
 * Имя фоновой проверки (Р-24 «Делу Время»). Общее на все напоминания
 * приложения и одинаковое у всей семьи. На установленных копиях проверка
 * заведена под этим именем — переименование выключило бы её молча.
 */
export const REMINDER_TAG = 'remind'

// Ключи в `settings`: у каждого устройства свои — напоминание на телефоне
// не отменяет напоминания на компьютере (02-Архитектура, «Локальное хранилище»).

/**
 * Дни громкого и тихого напоминания о незаполненном дне — первой темы
 * у каждого приложения семьи. Вторая тема заводит свои ключи
 * («Делу Время»: `reminderReviewDay`, `reminderReviewQuietDay`, Р-51 «Делу Время»).
 */
export const DAY_KEYS = { loud: 'reminderLastDay', quiet: 'reminderQuietDay' } as const
/** Часы со звуком. */
const WINDOW = 'reminderWindow'
/** Последние фоновые пробуждения. */
const LOG = 'reminderLog'

/** Чаще раза в полсуток браузер будить не станет, и просить незачем. */
const MIN_INTERVAL = 12 * 60 * 60 * 1000

export type RemindResult = 'shown' | 'quiet' | 'nothing' | 'already' | 'failed'

export type Notice = {
  title: string
  body: string
  /** Уведомление одной темы заменяет прежнее, а не копится стопкой. */
  tag: string
  /** Куда ведёт тап — путь хеш-роутинга. */
  target: string
}

/** О чём напоминать: текст, тема уведомления, куда ведёт тап, в какие ключи пишется день. */
export type Topic = {
  /** Null — напоминать не о чем. */
  notice: { title: string; body: string } | null
  tag: string
  target: string
  loudKey: string
  quietKey: string
  /**
   * Важный момент (`topic` у `Moment`) о том же поводе: в день, когда он
   * звонит, эта тема молчит — иначе об одном пришло бы два уведомления.
   */
  sameAs?: string
  /**
   * Для тем «не записано»: день последней записи человека (null — записей
   * нет). После `SILENT_AFTER` дней без записей тема замолкает до новой —
   * `stillAsking`. Поля нет — правило темы не касается.
   */
  lastEntry?: DateStr | null
}

/** Столько дней подряд без записей тема «не записано» ещё зовёт; последний из них — прощальный. */
export const SILENT_AFTER = 3

/**
 * Звать ли записывать: человек, бросивший учёт, от ежедневного упрёка
 * не вернётся (Я-51). `last` — сегодня в последний раз: приложению стоит
 * сказать это в тексте. Записей не было вовсе — `silent`.
 *
 * Считается от дня записи, а не от показанных уведомлений: счёт одинаков на
 * всех устройствах, и план на дни вперёд обрывается сам.
 */
export function stillAsking(day: DateStr, lastEntry: DateStr | null): 'ask' | 'last' | 'silent' {
  if (lastEntry === null) return 'silent'
  const empty = daysBetween(lastEntry, day)
  if (empty === SILENT_AFTER) return 'last'
  return empty < SILENT_AFTER ? 'ask' : 'silent'
}

/**
 * Темы, как их дальше видят оба пути — браузер и звонок.
 *
 * Общие ключи у двух тем значили бы, что громкое одной навсегда глушит
 * другую: первой ключи остаются, следующей достаются свои.
 */
export function settleTopics(topics: readonly Topic[], day: DateStr): Topic[] {
  const taken = new Set<string>()
  return topics.map((topic) => {
    const own = (key: string) => (taken.has(key) ? `${key}:${topic.tag}` : key)
    const loudKey = own(topic.loudKey)
    const quietKey = own(topic.quietKey)
    taken.add(loudKey).add(quietKey)
    const silent = topic.lastEntry !== undefined && stillAsking(day, topic.lastEntry) === 'silent'
    return { ...topic, loudKey, quietKey, notice: silent ? null : topic.notice }
  })
}

/** Что даёт приложение: свои темы на день и текст «напоминать не о чем». */
export type ReminderRules = {
  /**
   * Темы на день `day` — по своим данным и своим правилам (у «Трапезы» — Р-30
   * «Трапезы»). `ringing` — звонок включён: он приходит точно в свой день,
   * поэтому тема вправе звать не каждый день, а, скажем, на седьмой (Я-51).
   */
  topics: (day: string, ringing: boolean) => Promise<Topic[]>
  /** Уведомление «Проверить сейчас», когда напоминать не о чем: оно доказывает, что уведомления доходят. */
  idle: Notice
}

// ─── Тихие часы ────────────────────────────────────────────────────────────

/** Часы со звуком: с `from` включительно до `to` исключительно, 0..23. */
export type ReminderWindow = { from: number; to: number }

export const DEFAULT_WINDOW: ReminderWindow = { from: 12, to: 20 }

function isHour(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 23
}

/** Окно из настроек. Кривое или отсутствующее — умолчание, а не падение. */
export function parseWindow(value: unknown): ReminderWindow {
  if (typeof value !== 'object' || value === null) return DEFAULT_WINDOW
  const { from, to } = value as { from?: unknown; to?: unknown }
  return isHour(from) && isHour(to) ? { from, to } : DEFAULT_WINDOW
}

/**
 * Попадает ли час в окно. Окно через полночь — «с 22 до 8» — допустимо:
 * кто-то работает ночью. Равные концы — круглые сутки.
 */
export function inWindow(hour: number, window: ReminderWindow): boolean {
  if (window.from === window.to) return true
  if (window.from < window.to) return hour >= window.from && hour < window.to
  return hour >= window.from || hour < window.to
}

/**
 * Что делать, когда браузер разбудил проверку.
 *
 * Вне окна — без звука, а не никогда: браузер может будить проверку раз
 * в сутки и как раз ночью, и пропуск означал бы, что напоминание не приходит
 * вовсе. Тихое не закрывает день: если браузер разбудит проверку ещё раз
 * уже в окне, то же уведомление повторится со звуком.
 */
export function planWake(state: {
  day: string
  hour: number
  window: ReminderWindow
  /** День последнего напоминания со звуком. */
  loudDay: string | null
  /** День последнего тихого. */
  quietDay: string | null
}): 'loud' | 'quiet' | 'already' {
  if (state.loudDay === state.day) return 'already'
  if (inWindow(state.hour, state.window)) return 'loud'
  return state.quietDay === state.day ? 'already' : 'quiet'
}

// ─── Журнал пробуждений ────────────────────────────────────────────────────

/** Одно пробуждение фоновой проверки: когда и чем кончилось. */
export type Wake = {
  at: string
  result: RemindResult
  /** `rang` — это был звонок сервера; `waits` — браузер разбудил, но напомнит звонок (Я-51). */
  bell?: 'rang' | 'waits'
}

/** Сколько пробуждений помнить. Раз в сутки — это три недели. */
export const LOG_SIZE = 20

const RESULTS: readonly RemindResult[] = ['shown', 'quiet', 'nothing', 'already', 'failed']

function isWake(value: unknown): value is Wake {
  if (typeof value !== 'object' || value === null) return false
  const { at, result } = value as { at?: unknown; result?: unknown }
  return typeof at === 'string' && RESULTS.includes(result as RemindResult)
}

/** Новое пробуждение — первым, старые обрезаются. Мусор в настройках отбрасывается. */
export function appendWake(stored: unknown, wake: Wake, size: number = LOG_SIZE): Wake[] {
  const previous = Array.isArray(stored) ? stored.filter(isWake) : []
  return [wake, ...previous].slice(0, size)
}

/** Порядок важности итогов: у пробуждения одна строка журнала. */
const RESULT_ORDER: readonly RemindResult[] = ['failed', 'shown', 'quiet', 'already', 'nothing']

/**
 * Итог пробуждения по нескольким напоминаниям. Сбой — первым: его надо
 * увидеть; «не о чем» — только если не о чем ни по одному.
 */
export function combineResults(results: readonly RemindResult[]): RemindResult {
  return RESULT_ORDER.find((result) => results.includes(result)) ?? 'nothing'
}

/** Как выглядит уведомление. `scope` — адрес приложения целиком. */
function look(scope: string, notice: Notice, loud: boolean): BellNotice {
  // `renotify`: ночное тихое уже лежит в шторке под той же темой, и без
  // этого флага замена его громким прошла бы молча. В типах DOM флага нет.
  const options = {
    body: notice.body,
    // Тег общий на весь адрес, а на нём живёт вся семья: без имени
    // приложения одинаковые темы соседей затирали бы друг друга.
    tag: `${import.meta.env.BASE_URL}${notice.tag}`,
    icon: `${import.meta.env.BASE_URL}pwa-192x192.png`,
    lang: 'ru',
    silent: !loud,
    renotify: loud,
    // Адрес целиком: тап обрабатывает service worker, а у него нет роутера.
    data: { url: `${scope}#${notice.target}` },
  } as NotificationOptions
  return { title: notice.title, options }
}

function show(registration: ServiceWorkerRegistration, notice: Notice, loud: boolean): Promise<void> {
  const { title, options } = look(registration.scope, notice, loud)
  return registration.showNotification(title, options)
}

/** Адрес приложения без регистрации под рукой: звонок её не передаёт. */
function ownScope(): string {
  const base = import.meta.env.BASE_URL
  return typeof location === 'undefined' ? base : new URL(base, location.href).href
}

// ─── Для экрана настроек ───────────────────────────────────────────────────

/**
 * Где мы: браузер не умеет, человек запретил, выключено, включено.
 * `not-installed` — уведомления разрешены, но фоновую проверку браузер не
 * дал: так бывает у приложения, открытого во вкладке, а не установленного.
 */
export type ReminderStatus = 'unsupported' | 'denied' | 'off' | 'not-installed' | 'on'

async function registration(): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator)) return null
  return (await navigator.serviceWorker.getRegistration()) ?? null
}

function notifications(): boolean {
  return typeof Notification !== 'undefined'
}

export async function reminderStatus(): Promise<ReminderStatus> {
  const reg = await registration()
  if (!reg?.periodicSync || !notifications()) return 'unsupported'
  if (Notification.permission === 'denied') return 'denied'
  if (Notification.permission !== 'granted') return 'off'
  const tags = await reg.periodicSync.getTags()
  return tags.includes(REMINDER_TAG) ? 'on' : 'off'
}

/** Разрешение браузер спрашивает только по действию человека — отсюда кнопка. */
export async function enableReminders(): Promise<ReminderStatus> {
  const reg = await registration()
  if (!reg?.periodicSync || !notifications()) return 'unsupported'

  const permission = await Notification.requestPermission()
  if (permission === 'denied') return 'denied'
  if (permission !== 'granted') return 'off'

  try {
    await reg.periodicSync.register(REMINDER_TAG, { minInterval: MIN_INTERVAL })
  } catch {
    return 'not-installed'
  }
  return 'on'
}

export async function disableReminders(): Promise<void> {
  const reg = await registration()
  await reg?.periodicSync?.unregister(REMINDER_TAG)
}

// ─── Напоминания приложения ────────────────────────────────────────────────

/**
 * Напоминания приложения поверх его настроек устройства и его правил.
 * Собирается в `src/notify.ts` приложения; тот же объект зовут работник
 * (`remind`) и «Настройки» (остальное).
 */
export function createReminders(settings: KeyValue, rules: ReminderRules, setup?: BellSetup) {
  const settled = {
    async topics(day: DateStr): Promise<Topic[]> {
      const ringing = bell !== null && (await bell.status()) === 'on'
      return settleTopics(await rules.topics(day, ringing), day)
    },
  }
  // Демо сервера не касается: план выдуманного лёг бы поверх настоящего (Я-51).
  const bell: Bell | null =
    setup && !setup.db.demo
      ? createBell(settings, settled, setup, (notice, loud) => look(ownScope(), notice, loud), record)
      : null

  /**
   * Показывает напоминание — со звуком не чаще раза в день.
   *
   * `force` — проверка руками: показывает всегда и со звуком, даже когда
   * напоминать не о чем, иначе не понять, дошло уведомление или сломалось.
   * День не отмечает и в журнал не пишется: проверка не должна отменять
   * настоящее напоминание, а журнал заведён ради фоновых пробуждений.
   */
  async function remind(
    registration: ServiceWorkerRegistration,
    options: { force?: boolean; now?: Date } = {},
  ): Promise<RemindResult> {
    const force = options.force === true
    const now = options.now ?? new Date()
    // Обмен в фоне — до расчёта: пробуждение раз в сутки, и другого случая
    // отправить своё и забрать чужое у закрытого приложения нет (Я-56).
    if (!force) await bell?.refresh()
    if (!force && bell && (await bell.waits(now).catch(() => false))) {
      await record({ at: now.toISOString(), result: 'nothing', bell: 'waits' })
      return 'nothing'
    }
    // Упавший расчёт — тоже строка журнала: иначе кажется, что телефон не просыпался.
    const result = force
      ? await decide(registration, true, now)
      : await decide(registration, false, now).catch((): RemindResult => 'failed')
    if (!force) await record({ at: now.toISOString(), result })
    // Сказанное сейчас сегодняшнему звонку уже не повод.
    if (!force && bell && (result === 'shown' || result === 'quiet')) {
      await bell.replan('worker', now).catch(() => undefined)
    }
    return result
  }

  async function decide(registration: ServiceWorkerRegistration, force: boolean, now: Date): Promise<RemindResult> {
    const day = toDateStr(now)
    const topics = await (bell ?? settled).topics(day)

    if (force) return showAll(registration, topics)

    const window = await soundWindow()
    const results: RemindResult[] = []
    // По очереди: у каждого напоминания свои дни в настройках.
    for (const topic of topics) results.push(await remindTopic(registration, topic, day, now.getHours(), window))
    for (const notice of (await bell?.lateMoments(now, topics).catch(() => [])) ?? []) {
      const loud = inWindow(now.getHours(), window)
      results.push(await show(registration, notice, loud).then(() => (loud ? 'shown' : 'quiet'), () => 'failed'))
    }
    return combineResults(results)
  }

  /** Со звонком часы человека — одни: звук там, где не тихо. */
  async function soundWindow(): Promise<ReminderWindow> {
    const own = await bell?.status()
    if (!bell || own !== 'on') return parseWindow(await settings.get<unknown>(WINDOW))
    const { quiet } = await bell.readPrefs()
    return { from: quiet.to, to: quiet.from }
  }

  /**
   * Одно напоминание при пробуждении — со своими днями громкого и тихого:
   * громкое одной темы не глушит другую (Р-51 «Делу Время»). Окно — общее.
   */
  async function remindTopic(
    registration: ServiceWorkerRegistration,
    topic: Topic,
    day: string,
    hour: number,
    window: ReminderWindow,
  ): Promise<RemindResult> {
    if (!topic.notice) return 'nothing'
    const [loudDay, quietDay] = await Promise.all([
      settings.get<string>(topic.loudKey),
      settings.get<string>(topic.quietKey),
    ])
    const plan = planWake({ day, hour, window, loudDay: loudDay ?? null, quietDay: quietDay ?? null })
    if (plan === 'already') return 'already'

    const loud = plan === 'loud'
    try {
      await show(registration, { ...topic.notice, tag: topic.tag, target: topic.target }, loud)
    } catch {
      return 'failed'
    }
    await settings.set(loud ? topic.loudKey : topic.quietKey, day)
    return loud ? 'shown' : 'quiet'
  }

  /**
   * «Проверить сейчас»: всё, о чём есть напомнить, — со звуком. Не о чем —
   * уведомление `idle` приложения, иначе не понять, дошло оно или сломалось.
   */
  async function showAll(registration: ServiceWorkerRegistration, topics: readonly Topic[]): Promise<RemindResult> {
    try {
      let shown = false
      for (const topic of topics) {
        if (!topic.notice) continue
        await show(registration, { ...topic.notice, tag: topic.tag, target: topic.target }, true)
        shown = true
      }
      if (shown) return 'shown'
      await show(registration, rules.idle, true)
      return 'nothing'
    } catch {
      return 'failed'
    }
  }

  /** Журнал не повод ронять напоминание: не записалось — и ладно. */
  async function record(wake: Wake): Promise<void> {
    try {
      await settings.set(LOG, appendWake(await settings.get<unknown>(LOG), wake))
    } catch {
      // Уведомление уже показано, а без строки в журнале жить можно.
    }
  }

  /** «Проверить сейчас»: не ждать сутки, чтобы узнать, работает ли. */
  async function checkReminder(): Promise<RemindResult | 'denied' | 'unsupported'> {
    const reg = await registration()
    if (!reg || !notifications()) return 'unsupported'
    const permission = await Notification.requestPermission()
    if (permission !== 'granted') return 'denied'
    return remind(reg, { force: true })
  }

  /**
   * Включены ли напоминания — звонком или пробуждением браузера: человеку
   * важно, придёт ли. Чем именно — `bell.status()`.
   */
  async function status(): Promise<ReminderStatus> {
    if (!bell) return reminderStatus()
    const own = await bell.status()
    if (own === 'unsupported') return reminderStatus()
    if (own !== 'off') return own
    return (await reminderStatus()) === 'on' ? 'on' : 'off'
  }

  /** Звонок — главным, пробуждение браузера — запасным: оно включается, где дают. */
  async function enable(): Promise<ReminderStatus> {
    if (!bell) return enableReminders()
    // База «Звонка» не открылась — остаётся браузер.
    const answer = await bell.enable().catch(() => 'unsupported' as const)
    if (answer === 'denied' || answer === 'off') return answer
    const spare = await enableReminders()
    return answer === 'unsupported' ? spare : 'on'
  }

  async function disable(): Promise<void> {
    await disableReminders()
    await bell?.disable()
  }

  async function readWindow(): Promise<ReminderWindow> {
    return parseWindow(await settings.get<unknown>(WINDOW))
  }

  async function saveWindow(window: ReminderWindow): Promise<void> {
    await settings.set(WINDOW, window)
  }

  /** Журнал пробуждений, свежие сверху. */
  async function readWakes(): Promise<Wake[]> {
    const stored = await settings.get<unknown>(LOG)
    return Array.isArray(stored) ? stored.filter(isWake) : []
  }

  return {
    remind,
    checkReminder,
    reminderStatus: status,
    enableReminders: enable,
    disableReminders: disable,
    readWindow,
    saveWindow,
    readWakes,
    /** Звонок (Я-51) — «Настройкам» и старту приложения. Null — клиента не дали или это демо. */
    bell,
    /** Что показать по звонку: `listen(zvonok, reminders.ring)` в `src/sw.ts` приложения. */
    ring: bell?.ring ?? silent(),
  }

  /** Работник демо не видит, и сюда он не попадает; поле есть, чтобы звать без проверки. */
  function silent(): BellRules {
    return {
      notice: () => Promise.resolve(null),
      idle: look(ownScope(), rules.idle, false),
      onRing: () => Promise.resolve(),
    }
  }
}

/** Напоминания приложения. */
export type Reminders = ReturnType<typeof createReminders>
