/**
 * «Заголовок» (Я-61): что главный экран говорит первым — одна крупная фраза,
 * под ней три-четыре строки «число, фраза, что сделать», остальное — счётом.
 *
 * Факты собирает приложение, на сегодня и по своим записям; ядро только
 * выбирает. Чистые функции: день, факты и память показа приходят снаружи.
 *
 * Главный враг — заезженный заголовок: фразу, которая стоит третий день,
 * перестают читать. Поэтому выбор помнит, что уже говорил (`HeadlineState`),
 * — на устройстве, в `settings`, а не в записях: с данными этого не случилось.
 */

import { addDays, daysBetween, isDateStr, type DateStr } from './dates.ts'

/**
 * Вид факта решает очередь и срок, а не вид записи приложения:
 * - `urgent` — опоздать дорого (платёж сегодня). Держит заголовок, пока не сделано
 * - `event` — случается в свой день: премьера завтра. Назавтра это уже не новость
 * - `due` — пора, но день-другой ничего не решит: щётка, счётчики
 * - `insight` — вывод из записей: стало больше, меньше, впервые
 * - `spare` — запасной: верен почти всегда, показывается, когда сказать больше нечего
 */
export type FactKind = 'urgent' | 'event' | 'due' | 'insight' | 'spare'

/**
 * Кнопка факта. Что она делает, знает приложение — по `id`. `final` — отменять
 * нечем: «Ещё смотрю» только сдвигает отсчёт, прежнего времени не вернуть.
 */
export type FactAction = { id: string; label: string; final?: boolean }

export type Fact = {
  /**
   * Постоянное имя новости: тот же id завтра — та же новость, и крупно её
   * не повторят. Поэтому числу дней в нём не место, а у премьеры «завтра»
   * и «сегодня» — разные id.
   */
  id: string
  kind: FactKind
  /** Важность внутри вида: больше — раньше. Нет — ноль. */
  weight?: number
  /** С какого дня верен. Из новых и равных по важности раньше тот, что новее. */
  since?: DateStr
  /** По какой день верен, включительно. */
  until?: DateStr
  /** Крупно: законченная фраза, число — внутри неё. */
  title: string
  /** Под крупной фразой: откуда это известно. */
  detail?: string
  /** Строкой: число и единица отдельно, фраза рядом. Нет `text` — берётся `title`. */
  num?: string
  unit?: string
  text?: string
  /** Куда ведёт тап. Путь хеш-роутинга. */
  link?: string
  actions?: readonly FactAction[]
  /** Вопрос к человеку; `actions` тогда — ответы. Вопрос в блоке один. */
  ask?: string
  /** Для заголовка мелко: только строкой. */
  small?: boolean
}

/** Сказанное крупно столько дней крупно не повторяется. */
export const REST_DAYS = 14

/** Сколько дней показа держит заголовок несделанное срочное. Дальше — первой строкой. */
export const URGENT_DAYS = 7

/** Столько дней без записей и без захода — перерыв: сначала не долги. */
export const QUIET_DAYS = 14

/** На сколько прячет вопрос «Не сейчас». */
export const ASK_LATER_DAYS = 7

/** Сколько строк под заголовком. Одна лишняя тоже строкой: «Остальное · 1» места не экономит. */
export const HEADLINE_ROWS = 3

/** Сколько дней помнить, что говорилось. Дольше — уже не повтор. */
const KEEP_DAYS = 60

/** Насколько часы могут отстать от себя же: полночь и другой часовой пояс — не порча памяти. */
const CLOCK_DAYS = 2

/** Память показа — в `settings` устройства, ключ `headline`. */
export type HeadlineState = {
  /** День, на который выбрано. */
  day: DateStr
  /** Что крупно в этот день и какого вида. Пусто — сказать было нечего. */
  lead: string
  kind: FactKind | ''
  /** День после перерыва: порядок у него свой до полуночи. */
  quiet: boolean
  /**
   * Что говорилось крупно: `day` — когда в последний раз, `days` — сколько
   * дней. Дней показа, а не от первого до последнего: день, когда приложение
   * не открывали, фразу не заездил.
   */
  shown: Record<string, { day: DateStr; days: number }>
  /** Последний заданный вопрос. */
  asked: { day: DateStr; id: string } | null
  /** «Не сейчас»: до какого дня факт спрятан. */
  later: Record<string, DateStr>
}

export type Headline<F extends Fact = Fact> = {
  /** Что крупно. Null — сказать нечего; строки тогда — только сделанное здесь (`keep`). */
  lead: F | null
  rows: F[]
  /** Что не влезло. */
  rest: F[]
  /** id факта, чей вопрос задаётся сегодня; у остальных вопроса не видно. */
  ask: string | null
  /** Что запомнить. Тот же день и те же факты с ним дадут тот же ответ. */
  state: HeadlineState
}

const ORDER: readonly FactKind[] = ['urgent', 'event', 'due', 'insight', 'spare']

/** После перерыва и назавтра после «пора»: сначала то, что записи уже дали, а не долги. */
const DUE_LAST: readonly FactKind[] = ['urgent', 'event', 'insight', 'spare', 'due']

/** Сколько дней прошло; null — день не читается или ещё не наступил. */
function passed(from: unknown, day: DateStr): number | null {
  if (typeof from !== 'string' || !isDateStr(from)) return null
  const days = daysBetween(from, day)
  return days < 0 ? null : days
}

// ─── Память ────────────────────────────────────────────────────────────────

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

/**
 * Память, которой можно верить. Лежит она в настройках годами, пережила
 * прежние версии и перевод часов: кривое и записанное «завтра» — выбрасывается,
 * иначе часы, убежавшие на год, запретили бы все фразы на год.
 */
function readState(value: unknown, day: DateStr): HeadlineState {
  const { day: was, lead, kind, quiet, shown, asked, later } = record(value)
  const said = Object.entries(record(shown)).flatMap(([id, each]) => {
    const { day: last, days } = record(each)
    const ago = passed(last, day)
    if (ago === null || ago > KEEP_DAYS) return []
    const count = typeof days === 'number' && days >= 1 ? days : 1
    return [[id, { day: last, days: count }] as [string, { day: DateStr; days: number }]]
  })
  const hidden = Object.entries(record(later)).filter((each): each is [string, DateStr] => {
    const until = each[1]
    if (typeof until !== 'string' || !isDateStr(until)) return false
    const left = daysBetween(day, until)
    return left > 0 && left <= ASK_LATER_DAYS + CLOCK_DAYS
  })
  const question = record(asked)
  return {
    day: passed(was, day) === null ? '' : (was as DateStr),
    lead: typeof lead === 'string' ? lead : '',
    kind: ORDER.includes(kind as FactKind) ? (kind as FactKind) : '',
    quiet: quiet === true,
    shown: Object.fromEntries(said),
    asked:
      typeof question.id === 'string' && passed(question.day, day) !== null
        ? { day: question.day as DateStr, id: question.id }
        : null,
    later: Object.fromEntries(hidden),
  }
}

/**
 * Память с «Не сейчас» на факт `id`; `hide: false` — передумали. Правится то,
 * что лежит в настройках в эту минуту, а не прочитанное утром: в соседнем окне
 * могли спрятать другой вопрос.
 */
export function putOff(saved: unknown, day: DateStr, id: string, hide: boolean): HeadlineState {
  const state = readState(saved, day)
  const { [id]: _, ...later } = state.later
  return { ...state, later: hide ? { ...later, [id]: addDays(day, ASK_LATER_DAYS) } : later }
}

/**
 * Перерыв ли: давно не заходили и давно не записывали. Нужны оба: на ноутбук
 * не заходят месяцами, а записи идут с телефона, — и наоборот.
 */
function isQuiet(state: HeadlineState, day: DateStr, lastEntry: DateStr | null): boolean {
  const gaps: number[] = []
  if (state.day !== '') gaps.push(passed(state.day, day) ?? 0)
  // Запись «завтра» — тоже свежая.
  if (lastEntry !== null && isDateStr(lastEntry)) gaps.push(passed(lastEntry, day) ?? 0)
  return gaps.length > 0 && Math.min(...gaps) >= QUIET_DAYS
}

// ─── Выбор ─────────────────────────────────────────────────────────────────

/** Факты, верные сегодня. Пустые и повторы по id отброшены: ключ в списке один. */
function trueToday<F extends Fact>(facts: readonly F[], day: DateStr): F[] {
  const seen = new Set<string>()
  return facts.filter((fact) => {
    if (!fact.id || !fact.title || seen.has(fact.id)) return false
    // Кривая дата — не повод молчать о факте: он верен, просто не новый.
    if (fact.since !== undefined && isDateStr(fact.since) && fact.since > day) return false
    if (fact.until !== undefined && isDateStr(fact.until) && fact.until < day) return false
    seen.add(fact.id)
    return true
  })
}

function compare(a: Fact, b: Fact): number {
  const since = (fact: Fact) => (fact.since !== undefined && isDateStr(fact.since) ? fact.since : '')
  return (
    ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) ||
    (b.weight ?? 0) - (a.weight ?? 0) ||
    since(b).localeCompare(since(a)) ||
    a.id.localeCompare(b.id)
  )
}

/** Можно ли сказать крупно: ещё не говорилось, давно говорилось или срочное и держится. */
function isFresh(fact: Fact, state: HeadlineState, day: DateStr): boolean {
  const said = state.shown[fact.id]
  if (said === undefined || daysBetween(said.day, day) >= REST_DAYS) return true
  return fact.kind === 'urgent' && (said.day === day || said.days < URGENT_DAYS)
}

function pickLead<F extends Fact>(
  sorted: readonly F[],
  state: HeadlineState,
  day: DateStr,
  quiet: boolean,
  keep: ReadonlySet<string>,
): F | null {
  const lead = state.day === day ? sorted.find((fact) => fact.id === state.lead) : undefined
  // Сделанное и отложенное стоит там, где стояло, но новостью не становится.
  const alive = sorted.filter((fact) => !keep.has(fact.id))
  // Мелкое — крупно, только если другого нет вовсе.
  const big = alive.filter((fact) => !fact.small)
  const pool = big.length > 0 ? big : alive

  const held = lead !== undefined && (keep.has(lead.id) || pool.includes(lead)) ? lead : undefined
  const fresh = pool.filter((fact) => isFresh(fact, state, day))
  if (held !== undefined) {
    // Держится весь день: перерисовка — не повод говорить другое. Повод — срочное.
    const urgent = held.kind === 'urgent' ? undefined : fresh.find((fact) => fact.kind === 'urgent')
    return urgent ?? held
  }

  // Прошлый раз было «пора» — теперь не «пора», если есть что сказать: десять
  // просроченных подряд превратили бы заголовок в список долгов.
  const order = quiet || state.kind === 'due' ? DUE_LAST : ORDER
  for (const kind of order) {
    const found = fresh.find((fact) => fact.kind === kind)
    if (found !== undefined) return found
  }

  // Всё уже говорилось: то, что молчит дольше других. Через день — не долг
  // и здесь, пока сказанное успевает забыться: один вывод через день надоел бы.
  const last = (fact: F) => state.shown[fact.id]?.day ?? ''
  const rested = (fact: F) => daysBetween(last(fact), day) >= REST_DAYS / 2
  const other = order === DUE_LAST ? pool.filter((fact) => fact.kind !== 'due' && rested(fact)) : []
  return [...(other.length > 0 ? other : pool)].sort((a, b) => last(a).localeCompare(last(b)))[0] ?? null
}

/** Чей вопрос задать: заданный сегодня — и только он, даже если на него уже ответили. */
function pickAsk(visible: readonly Fact[], all: readonly Fact[], state: HeadlineState, day: DateStr): string | null {
  const asking = (fact: Fact) => fact.ask !== undefined && fact.ask !== ''
  if (state.asked?.day === day) {
    const { id } = state.asked
    return all.some((fact) => fact.id === id && asking(fact)) ? id : null
  }
  const found = visible.filter(asking)
  return (found.find((fact) => fact.id !== state.asked?.id) ?? found[0])?.id ?? null
}

const NONE: ReadonlySet<string> = new Set()

/**
 * Заголовок дня.
 *
 * `saved` — что лежит в настройках, как есть; `lastEntry` — день последней
 * записи человека, если приложение его знает: по нему узнаётся перерыв.
 * `keep` — id сделанного и отложенного здесь же (`standing`): пока не ушли
 * с экрана, строка стоит на месте, но заголовком уже не станет.
 */
export function chooseHeadline<F extends Fact>(
  facts: readonly F[],
  day: DateStr,
  saved: unknown,
  { lastEntry = null, keep = NONE }: { lastEntry?: DateStr | null; keep?: ReadonlySet<string> } = {},
): Headline<F> {
  const state = readState(saved, day)
  const quiet = state.day === day ? state.quiet : isQuiet(state, day, lastEntry)
  const sorted = trueToday(facts, day)
    .filter((fact) => !fact.ask || state.later[fact.id] === undefined || keep.has(fact.id))
    .sort(compare)

  const lead = pickLead(sorted, state, day, quiet, keep)
  // Пустой миг — базу ещё читают, всё сделано — память не трогает: вернулись
  // те же факты, вернётся и заголовок.
  if (lead === null) return { lead, rows: sorted, rest: [], ask: null, state }
  // Запасное строкой не нужно, а вывод, сказанный крупно, — уже сказан.
  const others = sorted.filter(
    (fact) =>
      fact !== lead &&
      fact.kind !== 'spare' &&
      !(fact.kind === 'insight' && !fact.ask && !isFresh(fact, state, day)),
  )
  const room = others.length <= HEADLINE_ROWS + 1 ? others.length : HEADLINE_ROWS
  let rows = others.slice(0, room)
  // Спрошенное сегодня — на виду: появилось срочное, и вопрос уехал бы
  // в «Остальное» неотвеченным, а второго сегодня не зададут.
  const asked = state.asked?.day === day ? others.slice(room).find((fact) => fact.id === state.asked?.id) : undefined
  if (asked !== undefined) rows = [...rows.slice(0, -1), asked]
  const ask = pickAsk([lead, ...rows], sorted, state, day)

  const said = state.shown[lead.id]
  const again = said !== undefined && daysBetween(said.day, day) < REST_DAYS
  return {
    lead,
    rows,
    rest: others.filter((fact) => !rows.includes(fact)),
    ask,
    state: {
      day,
      lead: lead.id,
      kind: lead.kind,
      quiet,
      shown: { ...state.shown, [lead.id]: { day, days: again ? said.days + (said.day === day ? 0 : 1) : 1 } },
      asked: ask === null ? state.asked : { day, id: ask },
      later: state.later,
    },
  }
}

// ─── Сделанное здесь ───────────────────────────────────────────────────────

/**
 * Нажатое в блоке: дело или «Не сейчас» (`action` нет). `day` — день тапа:
 * сделанное в 23:59 на завтра не переходит. `undone` — уже отменили, но
 * приложение ещё не перечитало записи.
 */
export type Done<F extends Fact = Fact> = { fact: F; action: FactAction | null; day: DateStr; undone?: boolean }

/**
 * Что из нажатого стоит на месте — с «Отменить» вместо кнопок.
 *
 * Дело — только пока приложение факт не отдаёт: отдаёт — не сделано или уже
 * отменено, и это снова обычный факт. Отложенное стоит в любом случае.
 * `facts` — вместе с тем, чего у приложения уже нет.
 */
export function standing<F extends Fact>(
  facts: readonly F[],
  done: ReadonlyMap<string, Done<F>>,
  day: DateStr,
): { facts: F[]; stands: ReadonlyMap<string, Done<F>> } {
  const present = new Set(facts.map(({ id }) => id))
  const stands = new Map([...done].filter(([id, each]) => each.day === day && (each.action === null || !present.has(id))))
  const gone = [...stands.values()].filter(({ fact }) => !present.has(fact.id)).map(({ fact }) => fact)
  return { facts: [...facts, ...gone], stands }
}
