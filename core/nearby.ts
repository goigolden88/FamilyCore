/**
 * «Рядом» (Я-58): что просит внимания в соседних приложениях устройства.
 *
 * Все приложения семьи живут на одном адресе, и у каждого, кто пишет срез
 * итогов, уже посчитано «требует внимания» (Я-18). Раз синхронизация срез
 * посчитала, она кладёт этот раздел в общую базу `nearby` — без сети и без
 * токена. Сосед читает и показывает строкой, ничего не досчитывая (Я-15).
 *
 * Чужих баз и чужих записей никто не читает: лежит только то, что хозяин
 * отдал сам. Денег здесь быть не может — у пункта для них нет поля.
 */

import { daysBetween, isDateStr, type DateStr } from './dates.ts'
import type { Attention, Summary } from './summary.ts'

/** Пункт «требует внимания» без основания: оно для подробного экрана. */
export type NearbyItem = Pick<Attention, 'label' | 'count' | 'day' | 'link'>

/** Что приложение кладёт о себе. Дальше — только новые необязательные поля. */
export type Nearby = {
  name: string
  /** Адрес приложения на общем сайте: `/Zloty/`. */
  path: string
  computedOn: DateStr
  attention: NearbyItem[]
}

/** Строка блока: одна на приложение. */
export type NearbyCall = { app: string; text: string; href: string }

/** Больше строк — уже шум. */
export const NEARBY_LIMIT = 2

/** Давнее не показывается: приложение не открывали, и о нынешних днях оно не знает. Как у «Тотального Учёта» (Р-42 «Тотального Учёта»). */
export const NEARBY_DAYS = 7

export function nearbyOf(name: string, path: string, summary: Summary): Nearby {
  return {
    name,
    path,
    computedOn: summary.computedOn,
    attention: summary.attention.map(({ label, count, day, link }) => ({ label, count, day, link })),
  }
}

/** Только своя папка на том же адресе: увести со строки на чужой сайт нельзя. */
const PATH = /^\/([\w.-]+\/)*$/

function callOf(value: unknown, today: DateStr): NearbyCall | null {
  const { name, path, computedOn, attention } = (value ?? {}) as Partial<Record<keyof Nearby, unknown>>
  if (typeof name !== 'string' || typeof path !== 'string' || !PATH.test(path)) return null
  if (typeof computedOn !== 'string' || !isDateStr(computedOn)) return null
  // Из будущего — часы переводили: такое молчало бы о своей давности неделями.
  const age = daysBetween(computedOn, today)
  if (age < 0 || age > NEARBY_DAYS) return null

  // Первый — по порядку хозяина: что важнее, знает он.
  const item = (Array.isArray(attention) ? (attention as unknown[]) : []).find(
    (each): each is NearbyItem =>
      typeof (each as NearbyItem | null)?.label === 'string' && (each as NearbyItem).label !== '' && (each as NearbyItem).count !== 0,
  )
  if (!item) return null

  const { label, count, day, link } = item
  const text = [
    `${label.charAt(0).toLowerCase()}${label.slice(1)}`,
    typeof count === 'number' ? ` ·\u00a0${count}` : '',
    typeof day === 'string' && isDateStr(day) && day !== today ? `, за\u00a0${day.slice(8)}.${day.slice(5, 7)}` : '',
  ].join('')
  return { app: name, text, href: typeof link === 'string' && link !== '' ? `${path}#${link}` : path }
}

/**
 * Кто из соседей зовёт: не больше двух, по одному поводу от приложения. Зовёт
 * больше — очередь сдвигается каждый день: иначе вечно просроченное у одного
 * закрыло бы остальных. Непонятное пропускается: сосед бывает на другом ядре.
 */
export function nearbyCalls(rows: Readonly<Record<string, unknown>>, own: string, today: DateStr): NearbyCall[] {
  const calls = Object.keys(rows)
    .filter((key) => key !== own)
    .sort()
    .flatMap((key) => callOf(rows[key], today) ?? [])
  const first = calls.length > NEARBY_LIMIT ? Number(today.slice(8)) % calls.length : 0
  return [...calls.slice(first), ...calls.slice(0, first)].slice(0, NEARBY_LIMIT)
}
