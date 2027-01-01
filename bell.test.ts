import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { KeyValue } from './core/db.ts'
import { addDays, toDateStr } from './core/dates.ts'
import {
  afterQuiet,
  atTime,
  BELL_KEYS,
  isMissed,
  isQuiet,
  parseQuiet,
  parseTime,
  PLAN_DAYS,
  regularTime,
  type BellAlarm,
  type BellAnswer,
  type BellSetup,
  type Moment,
} from './bell.ts'
import { createReminders, DAY_KEYS, type Topic } from './notify.ts'

// Приложение и сервер выдуманные: клиент «Звонка» ядру приходит аргументом.

const DAY = '2026-12-23'
const at = (hour: number, minute = 0, day = 23) => new Date(2026, 11, day, hour, minute)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(at(15))
})
/** База клиента «Звонка» не открывается. */
let broken = false
afterEach(() => {
  broken = false
  vi.useRealTimers()
})

function memory(): KeyValue & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>()
  return {
    data,
    get: <T>(key: string) => Promise.resolve(data.get(key) as T | undefined),
    set: (key, value) => Promise.resolve(void data.set(key, value)),
    remove: (key) => Promise.resolve(void data.delete(key)),
    keys: () => Promise.resolve([...data.keys()]),
  }
}

type World = {
  /** Дни, в которые день уже записан. */
  filled: Set<string>
  moments: Moment[]
  answer: BellAnswer
  status: 'unsupported' | 'denied' | 'off' | 'on'
}

/** Приложение со звонком: тема дня, важные моменты, сервер-подделка и показанное. */
function app(over: Partial<BellSetup> & { topics?: BellSetup['topics']; extra?: (day: string) => Topic[]; ringing?: (on: boolean) => void } = {}) {
  const world: World = { filled: new Set(), moments: [], answer: 'sent', status: 'on' }
  const plans: { alarms: BellAlarm[]; quiet: unknown }[] = []
  const calls: string[] = []
  const settings = memory()
  const listeners = new Set<(event: { store: string }) => void>()
  const shown: { title: string; options: NotificationOptions }[] = []
  const registration = {
    scope: 'https://example.org/Polka/',
    showNotification: (title: string, options: NotificationOptions) => Promise.resolve(void shown.push({ title, options })),
  } as unknown as ServiceWorkerRegistration

  const { extra, ringing: heard, ...setup } = over
  const reminders = createReminders(
    settings,
    {
      topics: (day, ringing) => {
        heard?.(ringing)
        return Promise.resolve([
          {
            notice: world.filled.has(day) ? null : { title: 'День пуст', body: 'Запиши' },
            tag: 't1',
            target: '/',
            loudKey: DAY_KEYS.loud,
            quietKey: DAY_KEYS.quiet,
            sameAs: 't2',
          },
          ...(extra?.(day) ?? []),
        ])
      },
      idle: { title: 'Не о чем', body: 'Проверка руками', tag: 't1', target: '/' },
    },
    {
      zvonok: {
        status: () => (broken ? Promise.reject(new Error('idb')) : Promise.resolve(world.status)),
        enable: () => {
          calls.push('enable')
          world.status = 'on'
          return Promise.resolve('sent')
        },
        disable: () => Promise.resolve(void calls.push('disable')),
        setPlan: (plan) => {
          plans.push(plan)
          return Promise.resolve(world.answer)
        },
        sync: () => {
          calls.push('sync')
          if (broken) return Promise.reject(new Error('idb'))
          return Promise.resolve('off')
        },
        test: () => Promise.resolve(null),
      },
      db: {
        demo: false,
        name: 'polka',
        onChange: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      },
      time: '20:00',
      topics: [
        { topic: 't1', label: 'Пустой день' },
        { topic: 't2', label: 'Пора' },
        { topic: 't3', label: 'Записи' },
      ],
      idle: { title: 'День записан', body: 'Всё на месте', target: '/' },
      important: {
        list: () => Promise.resolve(world.moments),
        notice: (topic) => Promise.resolve({ title: `Пора: ${topic}`, body: 'Сегодня', target: '/due' }),
      },
      ...setup,
    },
  )
  const bell = reminders.bell
  if (!bell) throw new Error('звонка нет')
  /** Пуш пришёл: как клиент «Звонка» — спросить каждую тему, потом итог. */
  async function ring(...alarms: BellAlarm[]) {
    const notices = []
    for (const alarm of alarms) notices.push(await reminders.ring.notice(alarm.topic, alarm))
    const some = notices.some(Boolean)
    await reminders.ring.onRing({ at: Date.now(), alarms, shown: some ? 'notice' : 'idle' })
    return notices
  }
  const last = () => plans.at(-1)?.alarms ?? []
  return { world, plans, calls, settings, listeners, shown, registration, reminders, bell, ring, last }
}

const dayAlarm = (hour = 20, day = DAY): BellAlarm => ({
  id: `t1-${day}`,
  topic: 't1',
  kind: 'regular',
  at: at(hour, 0, Number(day.slice(8))).getTime(),
})

describe('часы', () => {
  it('кривое в настройках — умолчание', () => {
    expect(parseTime('21:30', '20:00')).toBe('21:30')
    expect(parseTime('24:00', '20:00')).toBe('20:00')
    expect(parseTime(undefined, '20:00')).toBe('20:00')
    expect(parseQuiet({ from: 23, to: 7 })).toEqual({ from: 23, to: 7 })
    expect(parseQuiet({ from: 23, to: 24 })).toEqual({ from: 22, to: 9 })
    expect(parseQuiet(null)).toEqual({ from: 22, to: 9 })
  })

  it('тихие часы через полночь; равные концы — тихих нет', () => {
    const quiet = { from: 22, to: 9 }
    expect([21, 22, 3, 8, 9].map((hour) => isQuiet(hour, quiet))).toEqual([false, true, true, true, false])
    expect(isQuiet(3, { from: 0, to: 0 })).toBe(false)
  })

  it('выбранное время в тихих часах — их конец того же дня', () => {
    expect(regularTime({ time: '20:00', quiet: { from: 22, to: 9 } })).toBe('20:00')
    expect(regularTime({ time: '23:15', quiet: { from: 22, to: 9 } })).toBe('09:00')
  })

  it('момент после тихих часов', () => {
    const quiet = { from: 22, to: 9 }
    expect(afterQuiet(at(15).getTime(), quiet)).toBe(at(15).getTime())
    expect(afterQuiet(at(23, 30).getTime(), quiet)).toBe(at(9, 0, 24).getTime())
    expect(afterQuiet(at(3).getTime(), quiet)).toBe(at(9).getTime())
  })

  it('пропал — назначен, срок с запасом вышел, а не отзвонил; ночной ждёт конца тишины', () => {
    const quiet = { from: 22, to: 9 }
    const alarm = dayAlarm()
    expect(isMissed([alarm], {}, at(21).getTime(), quiet)).toBe(false)
    expect(isMissed([alarm], {}, at(23).getTime(), quiet)).toBe(true)
    expect(isMissed([alarm], { [alarm.id]: 1 }, at(23).getTime(), quiet)).toBe(false)
    expect(isMissed([{ ...alarm, at: at(23).getTime() }], {}, at(3, 0, 24).getTime(), quiet)).toBe(false)
  })
})

describe('план', () => {
  it('регулярное — раз в день в выбранный час, на две недели; тихие часы — серверу', async () => {
    const { bell, plans, last } = app()
    expect(await bell.replan()).toBe(true)
    expect(last()).toHaveLength(PLAN_DAYS)
    expect(last()[0]).toEqual(dayAlarm())
    expect(last()[1]?.at).toBe(at(20, 0, 24).getTime())
    expect(plans[0]?.quiet).toEqual({ from: '22:00', to: '09:00' })
  })

  it('день записан — сегодняшнего будильника нет, завтрашний на месте', async () => {
    const { bell, world, last } = app()
    world.filled.add(DAY)
    await bell.replan()
    expect(last().map(({ id }) => id)).not.toContain(`t1-${DAY}`)
    expect(last()[0]?.id).toBe('t1-2026-12-24')
  })

  it('время прошло — сегодня уже не звонить; но ждавший звонок из плана не выпадает', async () => {
    const late = app()
    vi.setSystemTime(at(21))
    await late.bell.replan()
    expect(late.last()[0]?.id).toBe('t1-2026-12-24')

    const waiting = app()
    vi.setSystemTime(at(19, 59))
    await waiting.bell.replan()
    vi.setSystemTime(at(20, 0))
    await waiting.bell.replan()
    expect(waiting.last()[0]?.id).toBe(`t1-${DAY}`)
  })

  it('браузер сегодня уже напомнил со звуком — звонка о том же нет', async () => {
    const { bell, settings, last } = app()
    settings.data.set(DAY_KEYS.loud, DAY)
    await bell.replan()
    expect(last()[0]?.id).toBe('t1-2026-12-24')
  })

  it('выключенная тема не ставит будильник — ни регулярная, ни важная', async () => {
    const { bell, world, last } = app()
    world.moments = [{ topic: 't2', at: at(18) }]
    await bell.savePrefs({ off: ['t1'] })
    expect(last().map(({ topic }) => topic)).toEqual(['t2'])
    await bell.savePrefs({ off: ['t1', 't2'] })
    expect(last()).toEqual([])
  })

  it('новое время и тихие часы — сразу новый план', async () => {
    const { bell, plans, last } = app()
    await bell.savePrefs({ time: '19:30' })
    expect(last()[0]?.at).toBe(at(19, 30).getTime())
    await bell.savePrefs({ quiet: { from: 0, to: 0 } })
    expect(plans.at(-1)?.quiet).toBeNull()
  })

  it('важный момент: в свой день регулярное о том же молчит; одинаковые — одним звонком', async () => {
    const { bell, world, last } = app()
    world.moments = [
      { topic: 't2', at: at(10, 0, 25) },
      { topic: 't2', at: at(10, 0, 25) },
    ]
    await bell.replan()
    const ids = last().map(({ id }) => id)
    expect(ids).not.toContain('t1-2026-12-25')
    expect(ids).toContain('t1-2026-12-26')
    expect(last().filter(({ topic }) => topic === 't2')).toEqual([
      { id: 't2:2026-12-25', topic: 't2', kind: 'important', at: at(10, 0, 25).getTime() },
    ])
  })

  it('прошедший момент, которого в плане не было, не ставится: показался бы с чужим звонком', async () => {
    const { bell, world, last } = app()
    world.moments = [{ topic: 't2', at: at(10) }]
    await bell.replan()
    expect(last().map(({ topic }) => topic)).not.toContain('t2')
    // И регулярное о том же поводе сегодня не глушит.
    expect(last()[0]?.id).toBe(`t1-${DAY}`)
  })

  it('темы считаются от сегодня по порядку', async () => {
    const days: string[] = []
    const { bell } = app({
      extra: (day) => {
        days.push(day)
        return []
      },
    })
    await bell.replan()
    expect(days).toEqual(Array.from({ length: PLAN_DAYS }, (_, i) => addDays(DAY, i)))
  })

  it('звонок выключен — плана нет; выключенное без сети досылается', async () => {
    const { bell, world, plans, calls } = app()
    world.status = 'off'
    expect(await bell.replan()).toBe(false)
    expect(plans).toEqual([])
    expect(calls).toEqual(['sync'])
  })
})

describe('звонок пришёл', () => {
  it('повод в силе — со звуком, день отмечен, сегодняшнего в плане больше нет', async () => {
    const { bell, ring, settings, last, reminders } = app()
    await bell.replan()
    vi.setSystemTime(at(20, 0))
    const [notice] = await ring(dayAlarm())
    expect(notice).toMatchObject({ title: 'День пуст', options: { silent: false, tag: '/t1', data: { url: '/#/' } } })
    expect(settings.data.get(DAY_KEYS.loud)).toBe(DAY)
    expect(last()[0]?.id).toBe('t1-2026-12-24')
    expect(await reminders.readWakes()).toEqual([{ at: at(20).toISOString(), result: 'shown', bell: 'rang' }])
  })

  it('день заполнили на другом устройстве: свежее берётся до показа, повода нет — тихая строка', async () => {
    const made = app({
      refresh: () => {
        made.world.filled.add(DAY)
        return Promise.resolve()
      },
    })
    const { ring, reminders, settings } = made
    vi.setSystemTime(at(20, 0))
    expect(await ring(dayAlarm())).toEqual([null])
    expect(reminders.ring.idle).toMatchObject({ title: 'День записан', options: { silent: true } })
    expect(settings.data.has(DAY_KEYS.loud)).toBe(false)
    expect((await reminders.readWakes())[0]).toMatchObject({ result: 'nothing', bell: 'rang' })
  })

  it('без сети показывается по своим данным', async () => {
    const { ring } = app({ refresh: () => Promise.reject(new Error('нет сети')) })
    expect((await ring(dayAlarm()))[0]?.title).toBe('День пуст')
  })

  it('браузер уже напомнил сегодня — то же место, без звука', async () => {
    const { ring, settings } = app()
    settings.data.set(DAY_KEYS.loud, DAY)
    expect((await ring(dayAlarm()))[0]?.options).toMatchObject({ silent: true, tag: '/t1' })
  })

  it('пуш дошёл ночью — без звука', async () => {
    const { ring, settings } = app()
    vi.setSystemTime(at(23, 10))
    expect((await ring(dayAlarm()))[0]?.options?.silent).toBe(true)
    // Тихое дня не закрывает.
    expect(settings.data.has(DAY_KEYS.loud)).toBe(false)
    expect(settings.data.get(DAY_KEYS.quiet)).toBe(DAY)
  })

  it('важный момент — текст приложения по теме; выключенная молчит', async () => {
    const { ring, bell } = app()
    const due: BellAlarm = { id: 't2:2026-12-23', topic: 't2', kind: 'important', at: at(15).getTime() }
    expect((await ring(due))[0]).toMatchObject({ title: 'Пора: t2', options: { data: { url: '/#/due' }, tag: '/t2' } })
    await bell.savePrefs({ off: ['t2'] })
    expect(await ring(due)).toEqual([null])
  })

  it('важный отзвонил — регулярное о том же сегодня снимается', async () => {
    const { ring, bell, world, last } = app()
    world.moments = [{ topic: 't2', at: at(16) }]
    await bell.replan()
    vi.setSystemTime(at(16))
    const due = last().find(({ topic }) => topic === 't2')
    if (!due) throw new Error('момента нет')
    await ring(due)
    // Повод у приложения кончился, а сказанное сегодня — помнится.
    world.moments = []
    await bell.replan()
    expect(last()[0]?.id).toBe('t1-2026-12-24')
  })

  it('«Проверить» — отвечает, но дня не отмечает и плана не трогает', async () => {
    const { ring, settings, plans } = app()
    const [notice] = await ring({ id: 'test-1', topic: 'test', kind: 'important', at: at(15).getTime() })
    expect(notice?.title).toBe('Проверка: звонок дошёл')
    expect(notice?.options?.body).toContain('День пуст')
    expect(settings.data.has(DAY_KEYS.loud)).toBe(false)
    expect(plans).toEqual([])
  })
})

// Отзвонившим считается сказанное: соседний звонок через минуту своего ещё не сказал (Я-72).
describe('два звонка почти рядом', () => {
  const MOMENT = `t3:${DAY}`
  const ids = (alarms: readonly BellAlarm[]) => alarms.filter(({ id }) => id.endsWith(DAY)).map(({ id }) => id)
  /** Что из плана отдаст клиент «Звонка»: наступившее, а нет его — то, до чего отстали часы телефона. */
  const picked = (alarms: readonly BellAlarm[]) => {
    const now = Date.now()
    const due = alarms.filter((alarm) => alarm.at <= now)
    return due.length > 0 ? due : alarms.filter((alarm) => alarm.at <= now + 2 * 60_000)
  }

  it.each([
    ['вечернее раньше дела', 1, ['День пуст'], ['Пора: t3']],
    ['дело раньше вечернего', -1, ['Пора: t3'], ['День пуст']],
  ])('%s на минуту — приходят оба, каждое один раз', async (_name, minute, first, second) => {
    const { bell, world, ring, last } = app()
    world.moments = [{ topic: 't3', at: at(20, minute) }]
    await bell.replan()
    expect(ids(last())).toHaveLength(2)
    const shown = async () => (await ring(...picked(last()))).map((notice) => notice?.title)

    vi.setSystemTime(at(20, Math.min(0, minute)))
    expect(await shown()).toEqual(first)
    expect(ids(last())).toHaveLength(1)
    vi.setSystemTime(at(20, Math.max(0, minute)))
    expect(await shown()).toEqual(second)
    expect(ids(last())).toEqual([])
  })

  it('часы телефона отстают — клиент отдаёт оба сразу, второй раз не звонит ни один', async () => {
    const { bell, world, ring, last } = app()
    world.moments = [{ topic: 't3', at: at(20, 1) }]
    await bell.replan()
    vi.setSystemTime(at(19, 59))
    expect(await ring(...picked(last()))).toHaveLength(2)
    expect(ids(last())).toEqual([])
  })

  it('наступило оба, а отдан один — второй тоже снят: сервер его уже не пришлёт', async () => {
    const { bell, world, ring, last } = app()
    world.moments = [{ topic: 't3', at: at(20, 1) }]
    await bell.replan()
    vi.setSystemTime(at(20, 1))
    await ring(...last().filter(({ id }) => id === MOMENT))
    expect(ids(last())).toEqual([])
  })

  it('у одной темы звонки через полночь, часы отстают: отдан поздний — ранний не повторяется', async () => {
    const { bell, world, ring, last } = app()
    world.moments = [
      { topic: 't3', at: at(23, 59) },
      { topic: 't3', at: at(0, 0, 24) },
    ]
    await bell.replan()
    vi.setSystemTime(at(23, 58))
    await ring(...last().filter(({ id }) => id === 't3:2026-12-24'))
    expect(last().filter(({ topic }) => topic === 't3')).toEqual([])
  })
})

describe('звонок не за сегодня', () => {
  const night = dayAlarm(21)

  it('вчерашний утром — о вчерашнем; сегодняшний вечером остаётся', async () => {
    const { ring, settings, last } = app()
    vi.setSystemTime(at(9, 0, 24))
    const [notice] = await ring(night)
    expect(notice?.title).toBe('День пуст')
    expect(notice?.options?.body).toBe('Дошло позже, это за 23.12. Запиши')
    expect(settings.data.get(DAY_KEYS.loud)).toBe(DAY)
    expect(last()[0]).toMatchObject({ id: 't1-2026-12-24', at: at(20, 0, 24).getTime() })
  })

  it('вчера записано, сегодня пусто — о новом дне не зовёт', async () => {
    const { ring, world, settings, last } = app()
    world.filled.add(DAY)
    vi.setSystemTime(at(9, 0, 24))
    expect(await ring(night)).toEqual([null])
    expect(settings.data.has(DAY_KEYS.loud)).toBe(false)
    expect(last()[0]?.id).toBe('t1-2026-12-24')
  })

  it('дошёл после полуночи — тихо, громким не отмечен, вечером звонок будет', async () => {
    const { ring, settings, last } = app()
    vi.setSystemTime(at(0, 30, 24))
    expect((await ring(night))[0]?.options?.silent).toBe(true)
    expect(settings.data.has(DAY_KEYS.loud)).toBe(false)
    expect(settings.data.get(DAY_KEYS.quiet)).toBe(DAY)
    expect(last()[0]?.id).toBe('t1-2026-12-24')
  })

  it('отметку нового дня назад не двигает', async () => {
    const { ring, settings } = app()
    settings.data.set(DAY_KEYS.loud, '2026-12-24')
    vi.setSystemTime(at(9, 0, 24))
    expect((await ring(night))[0]?.options?.silent).toBe(true)
    expect(settings.data.get(DAY_KEYS.loud)).toBe('2026-12-24')
  })

  it('соседи сдвинули за начало тихих часов — ждём до их конца, а не считаем пропавшим', () => {
    const quiet = { from: 22, to: 9 }
    const late = [{ ...night, at: at(21, 30).getTime() }]
    expect(isMissed(late, {}, at(3, 0, 24).getTime(), quiet)).toBe(false)
    expect(isMissed(late, {}, at(11, 1, 24).getTime(), quiet)).toBe(true)
  })
})

describe('id — от темы и дня', () => {
  it('важный отзвонил, час сменили — второй раз не ставится', async () => {
    const { ring, bell, world, last } = app()
    world.moments = [{ topic: 't2', at: at(16) }]
    await bell.replan()
    vi.setSystemTime(at(16))
    const due = last().find(({ topic }) => topic === 't2')
    if (!due) throw new Error('момента нет')
    await ring(due)
    world.moments = [{ topic: 't2', at: at(19) }]
    await bell.replan()
    expect(last().map(({ topic }) => topic)).not.toContain('t2')
  })

  it('час или пояс увели ждавший звонок в прошлое — остаётся на прежнем месте', async () => {
    const { bell, world, last } = app()
    world.moments = [{ topic: 't2', at: at(18) }]
    await bell.replan()
    vi.setSystemTime(at(17))
    world.moments = [{ topic: 't2', at: at(16) }]
    await bell.replan()
    await bell.replan()
    expect(last().filter(({ topic }) => topic === 't2')).toMatchObject([{ id: `t2:${DAY}`, at: at(18).getTime() }])
  })

  it('два момента темы в один день — один звонок, раньше из них', async () => {
    const { bell, world, last } = app()
    world.moments = [
      { topic: 't2', at: at(19) },
      { topic: 't2', at: at(17) },
    ]
    await bell.replan()
    expect(last().filter(({ topic }) => topic === 't2').map((alarm) => alarm.at)).toEqual([at(17).getTime()])
  })
})

describe('база «Звонка» не открылась', () => {
  it('напоминает браузер', async () => {
    const { reminders, registration, shown, bell } = app()
    broken = true
    expect(await reminders.remind(registration, { now: at(15) })).toBe('shown')
    expect(shown.map(({ title }) => title)).toEqual(['День пуст'])
    expect(await bell.status()).toBe('off')
    expect(await bell.replan()).toBe(false)
  })
})

describe('свежее с другого устройства и открытый экран', () => {
  it('о пришедшем говорит сама база (Я-66): работник второй раз не шлёт и подписок не держит', async () => {
    const opened: string[] = []
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        constructor(name: string) {
          opened.push(name)
        }
      },
    )
    vi.useFakeTimers()
    vi.setSystemTime(at(20))
    try {
      const { ring, listeners } = app({ refresh: () => new Promise<void>(() => undefined) })
      const shown = ring(dayAlarm())
      await vi.advanceTimersByTimeAsync(8_000)
      expect((await shown)[0]?.title).toBe('День пуст')
      expect([opened, listeners.size]).toEqual([[], 0])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('обмен в фоне при пробуждении браузера (Я-56)', () => {
  it('звонок выключен — обмен всё равно идёт, и раньше показа: записанное не здесь не зовёт', async () => {
    const made = app({
      refresh: () => {
        made.world.filled.add(DAY)
        return Promise.resolve()
      },
    })
    made.world.status = 'off'
    expect(await made.reminders.remind(made.registration)).toBe('nothing')
    expect(made.shown).toEqual([])
  })

  it('упал или завис — уведомление всё равно, и не позже восьми секунд', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(at(15))
    for (const refresh of [
      () => Promise.reject(new Error('нет сети')),
      () => {
        throw new Error('база занята')
      },
      () => new Promise<void>(() => {}),
    ]) {
      const { world, reminders, registration, shown } = app({ refresh })
      world.status = 'off'
      const woken = reminders.remind(registration)
      await vi.advanceTimersByTimeAsync(8_000)
      expect(shown.map(({ title }) => title)).toEqual(['День пуст'])
      expect(await woken).toBe('shown')
    }
  })

  it('один на пробуждение; «Проверить сейчас» его не ждёт', async () => {
    let calls = 0
    const { reminders, registration } = app({ refresh: () => Promise.resolve(void (calls += 1)) })
    await reminders.remind(registration, { force: true })
    expect(calls).toBe(0)
    await reminders.remind(registration)
    expect(calls).toBe(1)
  })
})

describe('браузер разбудил — запасной путь', () => {
  it('звонок в порядке — молчит и ждёт своего часа', async () => {
    const { reminders, registration, shown, last } = app()
    expect(await reminders.remind(registration, { now: at(15) })).toBe('nothing')
    expect(shown).toEqual([])
    expect(last()[0]?.id).toBe(`t1-${DAY}`)
    expect((await reminders.readWakes())[0]).toMatchObject({ bell: 'waits' })
  })

  it('сервер плана не принял — напоминает браузер, и звонка о том же уже не будет', async () => {
    const { reminders, registration, shown, world, last } = app()
    world.answer = 'later'
    expect(await reminders.remind(registration, { now: at(15) })).toBe('shown')
    expect(shown.map(({ title }) => title)).toEqual(['День пуст'])
    expect(last()[0]?.id).toBe('t1-2026-12-24')
  })

  it('звонок пропал — прежний путь, пока человек не откроет приложение', async () => {
    const { bell, reminders, registration, shown, settings } = app()
    await bell.replan()
    vi.setSystemTime(at(11, 0, 24))
    expect(await reminders.remind(registration)).toBe('shown')
    expect(shown).toHaveLength(1)
    vi.setSystemTime(at(11, 0, 25))
    expect(await reminders.remind(registration)).toBe('shown')

    await bell.replan('page')
    expect(settings.data.get(BELL_KEYS.missed)).toBe(false)
    vi.setSystemTime(at(11, 0, 26))
    expect(await reminders.remind(registration)).toBe('nothing')
  })

  it('пропавший важный момент называет браузер — один раз', async () => {
    const { bell, reminders, registration, shown, world } = app({ topics: [{ topic: 't2', label: 'Пора' }] })
    for (let i = 0; i < 20; i += 1) world.filled.add(addDays(DAY, i))
    world.moments = [{ topic: 't2', at: at(16) }]
    world.filled.add(DAY)
    await bell.replan()
    vi.setSystemTime(at(19))
    expect(await reminders.remind(registration)).toBe('shown')
    expect(shown.map(({ title }) => title)).toEqual(['Пора: t2'])
    vi.setSystemTime(at(20))
    await reminders.remind(registration)
    expect(shown).toHaveLength(1)
  })

  it('регулярное и важное об одном — браузер говорит один раз', async () => {
    const { bell, reminders, registration, shown, world } = app()
    world.moments = [{ topic: 't2', at: at(16) }]
    await bell.replan()
    vi.setSystemTime(at(19))
    await reminders.remind(registration)
    expect(shown.map(({ title }) => title)).toEqual(['День пуст'])
  })

  it('звук — вне тихих часов человека, а не по прежнему окну', async () => {
    const { reminders, registration, world, settings } = app()
    world.answer = 'rejected'
    settings.data.set('reminderWindow', { from: 12, to: 13 })
    expect(await reminders.remind(registration, { now: at(21) })).toBe('shown')
    settings.data.delete(DAY_KEYS.loud)
    expect(await reminders.remind(registration, { now: at(23) })).toBe('quiet')
  })
})

describe('тишина и пояс', () => {
  it('бросил записывать: в плане зов только до третьего пустого дня, дальше молчание до новой записи', async () => {
    let lastEntry = '2026-12-22'
    const { bell, plans } = app({
      extra: () => [
        { notice: { title: 'Не записано', body: '' }, tag: 't3', target: '/', loudKey: 'l', quietKey: 'q', lastEntry },
      ],
    })
    const asked = () => plans.at(-1)?.alarms.flatMap(({ id }) => (id.startsWith('t3-') ? [id.slice(3)] : []))
    await bell.replan()
    expect(asked()).toEqual(['2026-12-23', '2026-12-24', '2026-12-25'])
    lastEntry = '2026-12-01'
    await bell.replan()
    expect(asked()).toEqual([])
    lastEntry = '2026-12-23'
    await bell.replan()
    expect(asked()).toEqual(['2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26'])
  })

  it('момент без своего часа — в час человека; тема знает, что звонок включён', async () => {
    const asked: boolean[] = []
    const { bell, last, world, reminders, registration } = app({
      extra: () => [],
      important: {
        list: (_, time) => Promise.resolve([{ topic: 't2', at: atTime('2026-12-25', time) }]),
        notice: () => Promise.resolve(null),
      },
      ringing: (on) => asked.push(on),
    })
    await bell.savePrefs({ time: '18:30' })
    expect(last().find(({ topic }) => topic === 't2')?.at).toBe(at(18, 30, 25).getTime())
    expect(new Set(asked)).toEqual(new Set([true]))
    asked.length = 0
    world.status = 'off'
    await reminders.remind(registration)
    expect(asked).toEqual([false])
  })

  it('пояс сменился — тот же час, но по новым часам', async () => {
    try {
      vi.stubEnv('TZ', 'Europe/Moscow')
      vi.setSystemTime(new Date('2026-12-23T09:00:00Z'))
      const { bell, last } = app()
      await bell.replan()
      expect(new Date(last()[0]?.at ?? 0).toISOString()).toBe('2026-12-23T17:00:00.000Z')
      vi.stubEnv('TZ', 'Asia/Tbilisi')
      await bell.replan()
      expect(new Date(last()[0]?.at ?? 0).toISOString()).toBe('2026-12-23T16:00:00.000Z')
      expect(last().filter(({ id }) => id === `t1-${DAY}`)).toHaveLength(1)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('важный, сказанный прежним путём, из плана уходит — звонок не повторит', async () => {
    const { bell, world, reminders, registration, shown, last, settings } = app()
    world.moments = [{ topic: 't2', at: at(16) }]
    world.filled.add(DAY)
    await bell.replan()
    vi.setSystemTime(at(19))
    settings.data.set(BELL_KEYS.missed, true)
    await reminders.remind(registration)
    expect(shown.filter(({ title }) => title === 'Пора: t2')).toHaveLength(1)
    expect(last().some(({ topic }) => topic === 't2')).toBe(false)
  })
})

describe('подключение', () => {
  it('демо — звонка нет: сервер не зовётся, напоминания прежние', async () => {
    const zvonok = new Proxy({}, { get: () => () => { throw new Error('сервер позван') } }) as never
    const db = { demo: true, name: 'polka-demo', onChange: () => () => undefined }
    const reminders = createReminders(
      memory(),
      { topics: () => Promise.resolve([]), idle: { title: '', body: '', tag: 't1', target: '/' } },
      { zvonok, db, time: '20:00', topics: [], idle: { title: '', body: '', target: '/' } },
    )
    expect(reminders.bell).toBeNull()
    await reminders.ring.onRing({ at: 0, alarms: [], shown: 'idle' })
    expect(await reminders.ring.notice('t1', dayAlarm())).toBeNull()
  })

  it('без «Звонка» — прежнее: звонка нет, темы не фильтруются, окно — своё', async () => {
    const settings = memory()
    settings.data.set(BELL_KEYS.off, ['t1'])
    const shown: string[] = []
    const reminders = createReminders(settings, {
      topics: () =>
        Promise.resolve([
          { notice: { title: 'День пуст', body: '' }, tag: 't1', target: '/', loudKey: 'l', quietKey: 'q' },
        ]),
      idle: { title: '', body: '', tag: 't1', target: '/' },
    })
    const registration = {
      scope: '/',
      showNotification: (title: string) => Promise.resolve(void shown.push(title)),
    } as unknown as ServiceWorkerRegistration
    expect(reminders.bell).toBeNull()
    expect(await reminders.remind(registration, { now: at(14) })).toBe('shown')
    expect(await reminders.readWakes()).toEqual([{ at: at(14).toISOString(), result: 'shown' }])
    expect(shown).toEqual(['День пуст'])
  })

  it('имя темы, которое сервер не примет, — ошибка сразу', () => {
    expect(() => app({ topics: [{ topic: 'пора', label: 'Пора' }] })).toThrow('имя не подходит')
    expect(() => app({ topics: [{ topic: 'test', label: 'Тест' }] })).toThrow('имя не подходит')
    // Смысл темы серверу знать незачем: дни с будильником `illness` говорили бы о болезни.
    expect(() => app({ topics: [{ topic: 'illness', label: 'Болезнь' }] })).toThrow('имя не подходит')
  })

  it('темы нет в списке — план не уходит: имя не проверено, выключателя нет', async () => {
    const { bell, plans, world } = app()
    world.moments = [{ topic: 'illness', at: at(18) }]
    await expect(bell.replan()).rejects.toThrow('нет в списке')
    expect(plans).toEqual([])
  })

  it('включение ставит план, выключение снимает', async () => {
    const { reminders, world, plans, calls } = app()
    world.status = 'off'
    await reminders.bell?.enable()
    expect(plans.length).toBeGreaterThan(0)
    await reminders.bell?.disable()
    expect(calls).toEqual(['enable', 'disable'])
    expect(toDateStr(new Date())).toBe(DAY)
  })
})

describe('страница', () => {
  it('план пересчитывается при открытии и после правки', async () => {
    vi.useRealTimers()
    vi.useFakeTimers()
    vi.setSystemTime(at(15))
    const target = new EventTarget()
    vi.stubGlobal('window', target)
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
    vi.stubGlobal('BroadcastChannel', undefined)
    try {
      const { bell, plans, listeners, world, last } = app()
      const stop = bell.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(plans).toHaveLength(1)

      world.filled.add(DAY)
      for (const listener of listeners) listener({ store: 'sessions' })
      for (const listener of listeners) listener({ store: 'sessions' })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(plans).toHaveLength(2)
      expect(last()[0]?.id).toBe('t1-2026-12-24')

      stop()
      expect(listeners.size).toBe(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
