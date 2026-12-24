/**
 * Планы вперёд — раздел среза `ahead` (Я-63): ближайшее из приложения для
 * «Линии» метаприложения, одной строкой на план: когда, коротко что, куда.
 *
 * Приложение отдаёт свои планы как есть, в любом порядке и сколько угодно;
 * пределы, порядок и длину названия ставит ядро, `aheadOf`, — одинаково у всей
 * семьи и одинаково на любом устройстве.
 *
 * Единственное место среза, где есть слова человека (исключение из Я-14).
 * Поэтому писатель переносит только четыре поля: заметка, сумма или пробег,
 * приехавшие вместе с планом, в файл не попадут.
 */

import { addMonths, isDateOrMonth, isMonthStr, monthOf } from './dates.ts'
import type { DateStr, MonthStr } from './dates.ts'

/** На сколько месяцев вперёд: по конец шестого месяца после месяца расчёта. */
export const AHEAD_MONTHS = 6

/** Сколько ближайших планов одного приложения идёт в срез. */
export const AHEAD_LIMIT = 20

/** Самое длинное название, знаков вместе с многоточием. */
export const AHEAD_NAME = 40

/** План: что и когда. Просроченное сюда не идёт — это «требует внимания». */
export type Ahead = {
  /**
   * Свой у каждого плана и устойчивый между срезами: id записи. План с повтором —
   * один ключ: остаётся ближайший срок, а не все подряд.
   */
  key: string
  /** Название без пояснений: «Замена масла». Не диагноз, не симптом, не заметка. */
  name: string
  /**
   * День — или месяц, когда день неизвестен или посчитан примерно: придуманное
   * число выдавало бы догадку за срок.
   */
  when: DateStr | MonthStr
  /** Путь хеш-роутинга приложения, как у «требует внимания» (Я-31). */
  link: string
}

/** Раздел среза. Пустой `items` — планов нет; нет раздела — приложение их не отдаёт. */
export type AheadList = {
  /** Ближние первыми; месяц без дня — после его дней. */
  items: Ahead[]
  /** Сколько планов в том же сроке не поместилось. */
  rest: number
}

/** План ещё впереди: день — сегодня и позже, месяц — нынешний и позже. */
export function stillAhead(when: DateStr | MonthStr, day: DateStr): boolean {
  return isMonthStr(when) ? when >= monthOf(day) : when >= day
}

/**
 * Название для среза: первая непустая строка, пробелы — по одному, длинное —
 * по слову и с «…». Нечего назвать — пусто.
 */
export function aheadName(text: string): string {
  const line =
    text
      .split(/[\r\n\u2028\u2029]+/)
      // Знаки без ширины `\s` не считает пробелами: план из них одних был бы невидимым.
      .map((each) => each.replace(/[\u200B\u2060\uFEFF]/g, '').replace(/\s+/g, ' ').trim())
      .find((each) => each !== '') ?? ''
  // По знакам, а не по единицам UTF-16: иначе эмодзи на границе разрежется пополам.
  const letters = Array.from(line)
  if (letters.length <= AHEAD_NAME) return line
  const cut = letters.slice(0, AHEAD_NAME - 1).join('')
  const space = letters[AHEAD_NAME - 1] === ' ' ? cut.length : cut.lastIndexOf(' ')
  // Слово длиннее половины предела режется посреди: иначе от названия мало что осталось бы.
  const kept = space > AHEAD_NAME / 2 ? cut.slice(0, space) : cut
  const name = kept.replace(/[\s,;:.–—-]+$/u, '')
  return name === '' ? '' : `${name}…`
}

/** Врачи на «-олог»: списком, иначе «технолог» и «психология» тоже стали бы приёмом. */
const DOCTORS =
  '(стомат|гинек|онк|карди|невр|дермат|ур|нефр|гемат|прокт|венер|нарк|иммун|эндокрин|пульмон|гастроэнтер|аллерг|псих|травмат|ревмат|вирус)олог(?!и)'

/** Начала слов о здоровье. Сеть, а не гарантия: «Омепразол» она не узнает. */
const HEALTH = new RegExp(
  `(^|[^\\p{L}])(${[
    DOCTORS,
    'врач|доктор|ортодонт|ортопед|хирург|окулист|педиатр|офтальм|логопед|невропат|психиатр|психоанал|\\p{L}*терап',
    '(лор|лора|лору|зуб|зуба|зубы|зубов|дмс|мрт|кт|узи|экг|вич)(?!\\p{L})',
    'больни[чц]|поликлиник|клиник|стационар(?!н)|госпитал|роддом|аптек|аптечн|медицин|медосмотр|диспансер|обследовани',
    'лекарств|таблет|витамин|антибиотик|инсулин|капельниц|привив|вакцин|укол|лечени|(вы|про)?лечить|операци[яюи](?!\\p{L})',
    'анализ(ы|ов|ам|ами|ах)(?!\\p{L})|анализ (кров|моч)|сда(ть|ча) анализ|рентген|флюорогр|маммогр|гастроскоп|колоноскоп',
    'болезн|болен|заболе|здоровь|диагноз|симптом|беременн',
  ].join('|')})`,
  'iu',
)

/**
 * Похоже ли на здоровье: такой план приложение не отдаёт. Звать там, где название
 * пишет человек, — на названии и на категории: «Омепразол» выдаст «Лекарства».
 * Названия фильмов и книг не проверять: «Доктор Хаус» — не приём у врача.
 */
export function aboutHealth(text: string): boolean {
  return HEALTH.test(text)
}

/**
 * Ближние первыми, месяц — после своих дней, в один срок — по ключу, при одном
 * ключе — по названию и ссылке: порядок одинаков на любом устройстве.
 */
function compare(a: Ahead, b: Ahead): number {
  const [first, second] = [a, b].map(({ when }) => (isMonthStr(when) ? `${when}-99` : when)) as [string, string]
  if (first !== second) return first < second ? -1 : 1
  for (const field of ['key', 'name', 'link'] as const) {
    if (a[field] !== b[field]) return a[field] < b[field] ? -1 : 1
  }
  return 0
}

function isObject(value: unknown): value is { [key: string]: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** Годный ли план. Кривая дата приезжает и от приложения: запись правили руками. */
function isAhead(value: unknown): value is Ahead {
  return (
    isObject(value) &&
    isText(value.key) &&
    isText(value.name) &&
    typeof value.when === 'string' &&
    isDateOrMonth(value.when) &&
    typeof value.link === 'string'
  )
}

/** Первый план каждого ключа. */
function oncePerKey(items: readonly Ahead[]): Ahead[] {
  const taken = new Set<string>()
  return items.filter(({ key }) => !taken.has(key) && taken.add(key))
}

/**
 * Раздел из планов приложения: срок, порядок, пределы, длина названия. Прошедшее,
 * дальнее, безымянное и кривое отбрасывается молча — срез из-за плана не падает.
 */
export function aheadOf(plans: readonly Ahead[], day: DateStr): AheadList {
  const last = addMonths(monthOf(day), AHEAD_MONTHS)
  // Типы это обещают, но срез не должен падать и от ошибки в расчёте планов.
  const near = (Array.isArray(plans) ? (plans as readonly Ahead[]) : [])
    .filter(isAhead)
    .filter(({ when }) => stillAhead(when, day) && when.slice(0, 7) <= last)
    .map(({ key, name, when, link }): Ahead => ({ key, name: aheadName(name), when, link }))
    .filter(({ name }) => name !== '')
    .sort(compare)
  const items = oncePerKey(near)
  return { items: items.slice(0, AHEAD_LIMIT), rest: Math.max(0, items.length - AHEAD_LIMIT) }
}

/**
 * Раздел из чужого файла. Кривой план пропускается, остальные остаются; весь
 * раздел кривой — null, будто его нет. Числа и длины не сверяются: предел,
 * поднятый в новой сборке соседа, прежнему читателю не помеха.
 */
export function readAhead(value: unknown): AheadList | null {
  if (!isObject(value) || !Array.isArray(value.items)) return null
  const { rest } = value
  return {
    items: oncePerKey(value.items.filter(isAhead)),
    rest: Number.isSafeInteger(rest) && (rest as number) >= 0 ? (rest as number) : 0,
  }
}
