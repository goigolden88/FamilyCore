/**
 * Напоминания по звонку сервера-будильника (Я-51).
 *
 * Сервер — отдельный репозиторий `Zvonok`: знает адрес доставки, время и
 * условное имя темы (`t1`), ни текстов, ни данных. Клиент к нему приложение собирает само и отдаёт
 * сюда готовым объектом: ядро свой подмодуль не заводит и пакетов не тянет,
 * поэтому `BellClient` ниже описан по полям, а не ввозится.
 *
 * Здесь — какие будильники нужны прямо сейчас, что показать, когда звонок
 * пришёл, и когда звонку больше не верить. Без «Звонка» этот файл не
 * работает вовсе: напоминания остаются за пробуждением браузера (`notify.ts`).
 */

import type { KeyValue } from './core/db.ts'
import { addDays, toDateStr, type DateStr } from './core/dates.ts'
import type { Topic, Wake } from './notify.ts'

// ─── Клиент «Звонка» — то, чем пользуется ядро ─────────────────────────────

export type BellAlarm = { id: string; topic: string; kind: 'regular' | 'important'; at: number }

/** Что вышло из обращения к серверу: `sent` и `same` — план у него. */
export type BellAnswer = 'sent' | 'same' | 'later' | 'rejected' | 'unsupported' | 'denied' | 'off'

export type BellNotice = { title: string; options?: NotificationOptions }

export type BellRing = { at: number; alarms: BellAlarm[]; shown: 'notice' | 'again' | 'idle' }

/** Что показать по пришедшему пушу — `listen(zvonok, reminders.ring)` в работнике приложения. */
export type BellRules = {
  notice: (topic: string, alarm: BellAlarm) => Promise<BellNotice | null>
  idle: BellNotice
  onRing: (ring: BellRing) => Promise<void>
}

export type BellClient = {
  status(): Promise<'unsupported' | 'denied' | 'off' | 'on'>
  enable(): Promise<BellAnswer>
  disable(): Promise<void>
  setPlan(plan: { alarms: BellAlarm[]; quiet: { from: string; to: string } | null }): Promise<BellAnswer>
  sync(): Promise<BellAnswer>
  test(inSeconds: number, kind?: BellAlarm['kind']): Promise<BellAlarm | null>
}

// ─── Что даёт приложение ───────────────────────────────────────────────────

/** База приложения — то, что нужно плану. */
export type BellDb = {
  readonly demo: boolean
  readonly name: string
  onChange(listener: (event: { store: string }) => void): () => void
  changedOutside(store: string): void
}

/**
 * Важный момент: когда разбудить и по какой теме. Текст составляется, когда
 * звонок пришёл. Тема звонит раз в день: несколько поводов дня называет один
 * текст, а повод со своим часом в тот же день — это своя тема.
 */
export type Moment = {
  topic: string
  at: Date
  /** По умолчанию важный: будит спящий телефон и первым проходит под общий потолок. */
  kind?: BellAlarm['kind']
}

export type MomentNotice = { title: string; body: string; target: string }

export type BellSetup = {
  zvonok: BellClient
  db: BellDb
  /** Время регулярного напоминания, пока человек не выбрал своё, — «ЧЧ:ММ». */
  time: string
  /**
   * Все темы для выключателей: `topic` — `tag` регулярной темы или `topic`
   * важного момента. Имя уходит на сервер вместе с датами, поэтому условное —
   * `t1`, `t2`…: названная по делу тема сообщала бы, например, о болезни.
   * После выпуска не меняется.
   */
  topics: readonly { topic: string; label: string }[]
  /** Повода уже нет, а Chrome требует уведомления на каждый пуш: полезная строка, без звука. */
  idle: MomentNotice
  /** Важные моменты; нет — только регулярное. */
  important?: {
    /**
     * Ближайшие и прошедшие за двое суток, повод которых ещё в силе. `time` —
     * час, выбранный человеком: моменту без своего часа — `atTime(day, time)`.
     */
    list: (now: Date, time: string) => Promise<readonly Moment[]>
    /** Что показать по теме — по нынешним данным. Null — повода уже нет. */
    notice: (topic: string, now: Date) => Promise<MomentNotice | null>
  }
  /**
   * Обмен в фоне (Я-56) — `sync.syncNow`. Зовётся в работнике перед показом
   * и при каждом пробуждении, включён звонок или нет: день мог быть заполнен
   * не здесь, а своё — ждать отправки.
   */
  refresh?: () => Promise<unknown>
}

/** Настройки звонка на этом устройстве. */
export type BellPrefs = {
  time: string
  /** Тихие часы: с `from` до `to`, можно через полночь; равные — тихих часов нет. */
  quiet: { from: number; to: number }
  /** Выключенные темы. */
  off: string[]
}

// Ключи в `settings` устройства. Экран и работник пишут разные ключи: общий
// они затирали бы друг у друга.
export const BELL_KEYS = {
  time: 'reminderTime',
  quiet: 'reminderQuiet',
  off: 'reminderOff',
  /** Последний план и знает ли его сервер. */
  plan: 'reminderBellPlan',
  /** Что отзвонило: id будильника → когда. */
  rung: 'reminderBellRung',
  /** Звонок не пришёл, хотя был назначен: до открытия приложения напоминает браузер. */
  missed: 'reminderBellMissed',
} as const

export const DEFAULT_QUIET = { from: 22, to: 9 }

const HOUR = 3_600_000
/** На сколько дней вперёд ставится регулярное: дольше приложение не открывают редко, а каждый день — чтение базы. */
export const PLAN_DAYS = 14
/** Развод с соседними приложениями и повторы сервера: раньше звонок пропавшим не считается. */
const GRACE = 2 * HOUR
/** Развод с соседями может сдвинуть на столько — и вечерний окажется за началом тихих часов. */
const SPREAD = HOUR
/** Дольше важный момент не ждёт (столько же — у сервера). */
const LIFE = 48 * HOUR
/** Часы телефона могут отставать от сервера. */
const EARLY = 2 * 60_000
/** Свежее с сервера ждать не дольше: браузер даёт работнику немного времени. */
const REFRESH_LIMIT = 8_000
/** Правки идут пачкой — план пересчитывается после последней. */
const QUIET_MS = 1_000
/** Через сколько секунд звонит «Проверить». */
export const TEST_SECONDS = 10
/** Тема тестового звонка у «Звонка». */
const TEST_TOPIC = 'test'
/** Условное имя: смысла темы серверу знать незачем. */
const TOPIC_NAME = /^t\d{1,2}$/

// ─── Расчёт ────────────────────────────────────────────────────────────────

/** «ЧЧ:ММ» из настроек; кривое — умолчание. */
export function parseTime(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : fallback
}

const isHour = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 23

export function parseQuiet(value: unknown): BellPrefs['quiet'] {
  const { from, to } = (value ?? {}) as { from?: unknown; to?: unknown }
  return isHour(from) && isHour(to) ? { from, to } : DEFAULT_QUIET
}

export function isQuiet(hour: number, { from, to }: BellPrefs['quiet']): boolean {
  if (from === to) return false
  return from < to ? hour >= from && hour < to : hour >= from || hour < to
}

const clock = (hour: number): string => `${String(hour).padStart(2, '0')}:00`

/**
 * Когда регулярное придёт на деле: выбранное время в тихих часах — их конец.
 * Считается здесь, а не переносом на сервере: тот увёл бы звонок на завтра.
 */
export function regularTime({ time, quiet }: Pick<BellPrefs, 'time' | 'quiet'>): string {
  return isQuiet(Number(time.slice(0, 2)), quiet) ? clock(quiet.to) : time
}

/** День и «ЧЧ:ММ» по часам этого устройства. */
export function atTime(day: DateStr, time: string): Date {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number]
  return new Date(year, month - 1, date, Number(time.slice(0, 2)), Number(time.slice(3)))
}

/** Момент после тихих часов: раньше их конца сервер не позвонит. */
export function afterQuiet(at: number, quiet: BellPrefs['quiet']): number {
  const date = new Date(at)
  if (!isQuiet(date.getHours(), quiet)) return at
  const end = new Date(date.getFullYear(), date.getMonth(), date.getDate(), quiet.to)
  if (end.getTime() <= at) end.setDate(end.getDate() + 1)
  return end.getTime()
}

/** Назначен, срок с запасом вышел, а звонка не было. */
export function isMissed(
  alarms: readonly BellAlarm[],
  rung: Readonly<Record<string, number>>,
  now: number,
  quiet: BellPrefs['quiet'],
): boolean {
  // Сдвинутый в тихие часы придёт к их концу; остальным сдвиг покрывает запас.
  const due = (at: number) => (isQuiet(new Date(at + SPREAD).getHours(), quiet) ? afterQuiet(at + SPREAD, quiet) : at)
  return alarms.some((alarm) => !(alarm.id in rung) && due(afterQuiet(alarm.at, quiet)) < now - GRACE)
}

// Id будильника — от темы и дня, а не от минуты: сменили час или пояс — это
// тот же звонок, и дважды он не прозвучит. Знак перед днём различает важный
// момент и регулярное: `t2:2026-12-23` и `t1-2026-12-23`.
const regularId = (topic: string, day: DateStr): string => `${topic}-${day}`
const momentId = (topic: string, day: DateStr): string => `${topic}:${day}`
const ID = /^(.+)([-:])(\d{4}-\d{2}-\d{2})$/

function parseId(id: string): { topic: string; moment: boolean; day: DateStr } | null {
  const [, topic, sign, day] = ID.exec(id) ?? []
  return topic !== undefined && day !== undefined ? { topic, moment: sign === ':', day } : null
}

// ─── Звонок приложения ─────────────────────────────────────────────────────

type Look = (notice: MomentNotice & { tag: string }, loud: boolean) => BellNotice

/**
 * Собирается из `createReminders` — приложение зовёт `reminders.bell`.
 * `look` — как выглядит уведомление; он общий с пробуждением браузера.
 */
export function createBell(
  settings: KeyValue,
  rules: { topics: (day: string) => Promise<Topic[]> },
  setup: BellSetup,
  look: Look,
  record: (wake: Wake) => Promise<void>,
) {
  const { zvonok, db, important } = setup
  const known = new Set(setup.topics.map(({ topic }) => topic))
  for (const topic of known) {
    if (!TOPIC_NAME.test(topic)) throw new Error(`Тема напоминания «${topic}»: имя не подходит, нужно «t1», «t2»…`)
  }

  /** На сервер — только темы из списка: у остальных нет ни выключателя, ни условного имени. */
  function checked(alarm: BellAlarm): BellAlarm {
    if (!known.has(alarm.topic)) throw new Error(`Темы напоминания «${alarm.topic}» нет в списке topics`)
    return alarm
  }

  /** База «Звонка» не открылась — звонка всё равно что нет: напоминает браузер. */
  const status = () => zvonok.status().catch(() => 'off' as const)

  async function readPrefs(): Promise<BellPrefs> {
    const [time, quiet, off] = await Promise.all([
      settings.get<unknown>(BELL_KEYS.time),
      settings.get<unknown>(BELL_KEYS.quiet),
      settings.get<unknown>(BELL_KEYS.off),
    ])
    return {
      time: parseTime(time, setup.time),
      quiet: parseQuiet(quiet),
      off: Array.isArray(off) ? off.filter((topic) => typeof topic === 'string') : [],
    }
  }

  async function savePrefs(patch: Partial<BellPrefs>): Promise<void> {
    if (patch.time !== undefined) await settings.set(BELL_KEYS.time, patch.time)
    if (patch.quiet !== undefined) await settings.set(BELL_KEYS.quiet, patch.quiet)
    if (patch.off !== undefined) await settings.set(BELL_KEYS.off, patch.off)
    await replan()
  }

  const readRung = async () => (await settings.get<Record<string, number>>(BELL_KEYS.rung)) ?? {}
  const readPlan = async () =>
    (await settings.get<{ alarms: BellAlarm[]; ok: boolean }>(BELL_KEYS.plan)) ?? { alarms: [], ok: false }

  async function markRung(ids: readonly string[], now: number): Promise<void> {
    const next: Record<string, number> = {}
    for (const [id, at] of Object.entries(await readRung())) if (at > now - 2 * LIFE) next[id] = at
    for (const id of ids) next[id] ??= now
    await settings.set(BELL_KEYS.rung, next)
  }

  // ─── План ────────────────────────────────────────────────────────────────

  /** Включённые темы дня. О поводе, про который сегодня уже был важный звонок, — молчат. */
  async function topics(day: DateStr): Promise<Topic[]> {
    const [{ off }, rung, all] = await Promise.all([readPrefs(), readRung(), rules.topics(day)])
    const told = new Set(
      Object.entries(rung).flatMap(([id, at]) => {
        const own = parseId(id)
        return own?.moment && toDateStr(new Date(at)) === day ? [own.topic] : []
      }),
    )
    return all.filter(
      ({ tag, sameAs }) => !off.includes(tag) && !(sameAs !== undefined && !off.includes(sameAs) && told.has(sameAs)),
    )
  }

  /**
   * Чего хочется прямо сейчас. День вперёд считается по нынешним записям:
   * не откроют приложение — не изменятся и они. Повода в тот день не будет —
   * будильника нет.
   */
  async function buildPlan(now: Date): Promise<BellAlarm[]> {
    const [prefs, before, rung] = await Promise.all([readPrefs(), readPlan(), readRung()])
    /**
     * Когда звонить на деле; null — не звонить. Прошедшее — только если уже
     * ждало: звонок может быть в пути, а иначе показался бы с чужим. Час или
     * пояс увели ждавший звонок в прошлое — остаётся на прежнем месте.
     */
    const settle = (id: string, at: number): number | null => {
      if (id in rung) return null
      if (at > now.getTime()) return at
      const old = before.alarms.find((alarm) => alarm.id === id)
      return old && old.at > now.getTime() - LIFE ? old.at : null
    }

    const alarms = new Map<string, BellAlarm>()
    const time = regularTime(prefs)
    const moments = [...((await important?.list(now, time)) ?? [])].sort((a, b) => a.at.getTime() - b.at.getTime())
    for (const { topic, at: date, kind } of moments) {
      const id = momentId(topic, toDateStr(date))
      const at = settle(id, date.getTime())
      // Раз в день на тему: раньше всех — тот, что назовёт и остальные.
      if (prefs.off.includes(topic) || alarms.has(id) || at === null) continue
      alarms.set(id, checked({ id, topic, kind: kind ?? 'important', at }))
    }
    const told = new Set([...alarms.values()].map(({ topic, at }) => `${topic} ${toDateStr(new Date(at))}`))

    const first = toDateStr(now)
    for (let i = 0; i < PLAN_DAYS; i += 1) {
      const day = addDays(first, i)
      // По очереди и от сегодня: приложение вправе завести свою отметку на первом расчёте.
      for (const { notice, tag, loudKey, sameAs } of await topics(day)) {
        if (!notice || (sameAs !== undefined && told.has(`${sameAs} ${day}`))) continue
        // Сегодня уже сказано — пробуждением браузера или прежним звонком.
        if (i === 0 && (await settings.get<string>(loudKey)) === day) continue
        const id = regularId(tag, day)
        const at = settle(id, atTime(day, time).getTime())
        if (at !== null) alarms.set(id, checked({ id, topic: tag, kind: 'regular', at }))
      }
    }
    return [...alarms.values()].sort((a, b) => a.at - b.at)
  }

  // По очереди: правки приходят чаще, чем отвечает сервер.
  let tail: Promise<unknown> = Promise.resolve()

  /** Пересчитать план и отдать серверу. Истина — план у него. */
  function replan(by: 'page' | 'worker' = 'page', now?: Date): Promise<boolean> {
    const result = tail.then(() => replanNow(by, now ?? new Date()))
    tail = result.catch(() => undefined)
    return result
  }

  async function replanNow(by: 'page' | 'worker', now: Date): Promise<boolean> {
    if ((await status()) !== 'on') {
      // Выключили без сети — сервер узнаёт сейчас; иначе запроса не будет.
      await zvonok.sync().catch(() => undefined)
      return false
    }
    const [{ quiet }, alarms] = await Promise.all([readPrefs(), buildPlan(now)])
    const answer = await zvonok.setPlan({
      alarms,
      quiet: quiet.from === quiet.to ? null : { from: clock(quiet.from), to: clock(quiet.to) },
    })
    const ok = answer === 'sent' || answer === 'same'
    await settings.set(BELL_KEYS.plan, { alarms, ok })
    // Человек в приложении — пропущенное он видит сам; звонку снова верим.
    if (by === 'page') await settings.set(BELL_KEYS.missed, false)
    return ok
  }

  // ─── Свежее с других устройств ───────────────────────────────────────────

  const channel = () => (typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(`${db.name}:changed`))

  /**
   * Только в работнике. Не вышло — нет сети, токена, база занята — молча
   * дальше: показ от обмена не зависит.
   *
   * Экран мог быть открыт — о пришедших записях ему говорится сразу, у каждой:
   * синхронизация бывает дольше, чем её ждёт показ, а не знающий о пришедшем
   * экран правкой старой копии затёр бы новую.
   */
  async function refresh(): Promise<void> {
    if (!setup.refresh) return
    const out = channel()
    const off = db.onChange(({ store }) => out?.postMessage([store]))
    // Нет сети — считаем по тому, что есть.
    const done = (async () => setup.refresh?.())().catch(() => undefined)
    void done.then(() => {
      off()
      out?.close()
    })
    // Опоздавшее ляжет в базу само, просто не в этот показ.
    await Promise.race([done, new Promise((resolve) => setTimeout(resolve, REFRESH_LIMIT))])
  }

  // ─── Пробуждение браузера ────────────────────────────────────────────────

  /**
   * Браузер разбудил проверку: ждать ли звонка. Истина — напомнит он, в свой
   * час; ложь — звонок выключен, сервер плана не знает или прошлый звонок
   * пропал, и напоминает прежний путь. Свежее уже взято (`refresh`).
   */
  async function waits(now: Date): Promise<boolean> {
    if ((await status()) !== 'on') return false
    const [{ quiet }, plan, rung, before] = await Promise.all([
      readPrefs(),
      readPlan(),
      readRung(),
      settings.get<boolean>(BELL_KEYS.missed),
    ])
    const missed = before === true || isMissed(plan.alarms, rung, now.getTime(), quiet)
    const ok = await replan('worker', now)
    if (missed) await settings.set(BELL_KEYS.missed, true)
    return ok && !missed
  }

  /**
   * Важные моменты, о которых звонок не сказал, — для прежнего пути. Повод,
   * уже названный регулярной темой (`said`), второй раз не звучит.
   */
  async function lateMoments(now: Date, said: readonly Topic[]): Promise<(MomentNotice & { tag: string })[]> {
    if (!important || (await status()) !== 'on') return []
    const [{ alarms }, rung, { off }] = await Promise.all([readPlan(), readRung(), readPrefs()])
    const late = alarms.filter(
      ({ id, topic, at }) =>
        at <= now.getTime() && at > now.getTime() - LIFE && !(id in rung) && parseId(id)?.moment === true && !off.includes(topic),
    )
    const told = new Set(said.flatMap(({ notice, sameAs }) => (notice && sameAs !== undefined ? [sameAs] : [])))
    const result: (MomentNotice & { tag: string })[] = []
    for (const topic of new Set(late.map((alarm) => alarm.topic))) {
      if (told.has(topic)) continue
      const notice = await important.notice(topic, now)
      if (notice) result.push({ ...notice, tag: topic })
    }
    await markRung(late.map(({ id }) => id), now.getTime())
    return result
  }

  // ─── Звонок пришёл ───────────────────────────────────────────────────────

  /** За один пуш: свежее берётся раз, показанные темы отмечаются разом в конце. */
  let fresh: Promise<void> | null = null
  let said: { key: string; day: DateStr }[] = []

  async function notice(topic: string, alarm: BellAlarm): Promise<BellNotice | null> {
    const now = new Date()
    const today = toDateStr(now)
    if (topic === TEST_TOPIC) {
      const reason = (await topics(today)).find((each) => each.notice)?.notice
      return look(
        {
          title: 'Проверка: звонок дошёл',
          body: reason ? `Сейчас напомнило бы: ${reason.title}` : 'Сейчас напоминать не о чем.',
          target: '/settings',
          tag: 'bell-test',
        },
        true,
      )
    }
    fresh ??= refresh()
    await fresh
    const { off, quiet } = await readPrefs()
    if (off.includes(topic)) return null
    // Обычный пуш служба держит до четырёх часов — мог дойти уже ночью.
    const awake = !isQuiet(now.getHours(), quiet)
    // Развод с соседями перенёс вечерний за тихие часы, служба держала до
    // полуночи — звонок говорит о своём дне: сегодняшний впереди.
    const own = parseId(alarm.id)
    const day = own && !own.moment && own.day < today ? own.day : today
    const regular = (await rules.topics(day)).find(({ tag }) => tag === topic)
    if (!regular) {
      const found = await important?.notice(topic, now)
      return found ? look({ ...found, tag: topic }, awake) : null
    }
    if (!regular.notice) return null
    // Браузер уже напомнил: то же уведомление на том же месте, без звука.
    const again = ((await settings.get<string>(regular.loudKey)) ?? '') >= day
    // Тихое дня не закрывает — как и у пробуждения браузера.
    said.push({ key: awake ? regular.loudKey : regular.quietKey, day })
    const { title, body } = regular.notice
    return look(
      {
        title,
        body: day === today ? body : `Дошло позже, это за ${day.slice(8)}.${day.slice(5, 7)}. ${body}`.trim(),
        tag: regular.tag,
        target: regular.target,
      },
      awake && !again,
    )
  }

  async function onRing({ at, alarms, shown }: BellRing): Promise<void> {
    const marks = said
    said = []
    fresh = null
    const now = new Date(at)
    if (alarms.length > 0 && alarms.every(({ topic }) => topic === TEST_TOPIC)) return
    // День — тот, о котором сказано; отметка нового дня назад не двигается.
    for (const { key, day } of marks) {
      if (((await settings.get<string>(key)) ?? '') < day) await settings.set(key, day)
    }
    // Один пуш снимает на сервере всё наступившее (Р-09 «Звонка»).
    const due = (await readPlan()).alarms.filter((alarm) => alarm.at <= at + EARLY)
    await markRung([...alarms, ...due].map(({ id }) => id), at)
    await settings.set(BELL_KEYS.missed, false)
    await record({ at: now.toISOString(), result: shown === 'idle' ? 'nothing' : 'shown', bell: 'rang' })
    // Дальше — уже без сказанного: у темы «раз в неделю» снимутся соседние дни.
    await replan('worker')
  }

  // ─── Страница ────────────────────────────────────────────────────────────

  /**
   * План следует за данными: открытие, возврат на экран, сеть, любая правка —
   * и своя, и пришедшая с другого устройства. Зовётся раз на старте.
   */
  function start(): () => void {
    let timer: ReturnType<typeof setTimeout> | null = null
    const run = () => {
      if (timer) clearTimeout(timer)
      timer = null
      // Не вышло — повторит следующий повод; ронять приложение незачем.
      void replan().catch(() => undefined)
    }
    const later = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(run, QUIET_MS)
    }
    // Записал и сразу убрал приложение: таймер в фоне мог бы и не дойти.
    const onVisibility = () => {
      if (document.visibilityState === 'visible' || timer) run()
    }

    const off = db.onChange(later)
    const incoming = channel()
    if (incoming) {
      incoming.onmessage = ({ data }: MessageEvent<string[]>) => {
        for (const store of data) db.changedOutside(store)
      }
    }
    window.addEventListener('online', run)
    document.addEventListener('visibilitychange', onVisibility)
    run()
    return () => {
      off()
      incoming?.close()
      window.removeEventListener('online', run)
      document.removeEventListener('visibilitychange', onVisibility)
      if (timer) clearTimeout(timer)
    }
  }

  /** Включить: браузер спросит разрешение — звать только из нажатия. */
  async function enable(): Promise<BellAnswer> {
    const answer = await zvonok.enable()
    if (answer !== 'unsupported' && answer !== 'denied' && answer !== 'off') await replan()
    return answer
  }

  async function disable(): Promise<void> {
    if ((await status()) === 'on') await zvonok.disable()
  }

  return {
    topicList: setup.topics,
    status,
    enable,
    disable,
    readPrefs,
    savePrefs,
    /** Знает ли сервер нынешний план: нет — напоминает браузер. */
    connected: async () => (await readPlan()).ok,
    /** Тестовый звонок через `TEST_SECONDS`; ложь — сервер не ответил. */
    test: async () => (await zvonok.test(TEST_SECONDS)) !== null,
    start,
    replan,
    refresh,
    topics,
    waits,
    lateMoments,
    ring: { notice, idle: look({ ...setup.idle, tag: 'bell-idle' }, false), onRing } satisfies BellRules,
  }
}

export type Bell = ReturnType<typeof createBell>
