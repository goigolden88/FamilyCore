/**
 * «Недавно удалённое» (Я-54): из надгробий — список удалений, которые можно
 * отменить. Чистые функции: возвращает `db.restore`, рисует
 * `screens/RecentlyDeleted.tsx`.
 *
 * Новых данных нет: удаление мягкое, и надгробие хранит запись целиком
 * (договор семьи, «`Base`»). Время удаления — его `updatedAt`.
 *
 * Строка списка — не запись, а **действие**: машина уходит вместе со своими
 * заправками, «Очистить день» — это десять блоков разом. Вернуть одну машину
 * без заправок значило бы вернуть не то, что удалили.
 */

import { formatDateLoose } from './dates.ts'
import type { StoreData } from './db.ts'
import type { Base, StoreMap, StoreOf } from './model.ts'

/**
 * Подпись удалённой записи по хранилищам — `src/deleted.ts` приложения.
 *
 * Функция — как назвать запись: «Операция 540 ₽, Пятёрочка, 23.12.2026».
 * Вернула null — именно эту показывать незачем (название уже занято живой).
 * null вместо функции — хранилище служебное, его удалений не видно вовсе.
 * Нет строки — запись назовёт ядро, как сумеет (`plainTitle`).
 */
export type DeletedRows<R extends StoreMap> = {
  readonly [S in StoreOf<R>]?: ((record: R[S], data: StoreData<R>) => string | null) | null
}

export type DeletedRecord = { store: string; id: string; title: string }

/** Одно удаление: всё, что ушло тем же нажатием. */
export type Deletion = {
  /** Когда удалено, ISO. */
  at: string
  /** Что ушло. Первая — главная: её названием подписана строка. */
  records: DeletedRecord[]
  /**
   * Удалённое другим разом, на что ссылается вернувшееся: без маршрута поездки
   * не видно. Возвращается вместе — и называется до нажатия. Тоже целым
   * действием: комната без остальных своих трат показала бы чужой баланс.
   */
  along: DeletedRecord[]
}

export type DeletedOptions<R extends StoreMap> = {
  /** Хранилища по порядку конфига: справочники раньше записей. */
  stores: readonly StoreOf<R>[]
  rows?: DeletedRows<R>
  /**
   * Поля-связи, без которых запись живёт и сама: `entryId` у чека. По ним
   * удалённое следом не тянется. `refs` — мягкая связь у всей семьи.
   */
  soft?: readonly string[]
  /** Сколько строк собрать. */
  limit: number
}

/**
 * Между записями одного действия. Каскад пишется хранилище за хранилищем —
 * это десятки миллисекунд; два нажатия подряд человеку так быстро не сделать.
 */
export const ONE_ACTION_MS = 400

/** Свойства, по которым запись узнают, — от названия к заметке. */
const NAMED = ['name', 'title', 'label', 'text', 'what', 'where', 'note', 'comment'] as const

/** Длиннее в строке не читается. */
const TITLE_MAX = 80

/**
 * Подпись, когда приложение своей не дало: чем запись названа и её день, а
 * нет ни того ни другого — что лежит в хранилище (`storeNotes`).
 */
export function plainTitle(record: Base, storeNote: string): string {
  const fields = record as unknown as Record<string, unknown>
  const text = (key: string) => {
    const value = fields[key]
    return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  }
  const name = NAMED.map(text).find((value) => value !== '')
  const date = text('date')
  const day = date && formatDateLoose(date)
  const title = [name, day].filter(Boolean).join(', ')
  if (title === '') return storeNote
  return name ? title : `${storeNote}: ${day}`
}

function clip(title: string): string {
  return title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1).trimEnd()}…` : title
}

/** Все строки записи, кроме своих служебных полей и мягких связей. */
function* stringsOf(value: unknown, skip: ReadonlySet<string>): Generator<string> {
  if (typeof value === 'string') yield value
  else if (Array.isArray(value)) for (const each of value) yield* stringsOf(each, skip)
  else if (typeof value === 'object' && value !== null) {
    for (const [key, each] of Object.entries(value)) if (!skip.has(key)) yield* stringsOf(each, skip)
  }
}

type Found = { store: string; record: Base; order: number }

/**
 * Последние удаления, свежие сверху, и остались ли ещё.
 *
 * Не показываются — и не возвращаются никаким путём:
 * — надгробие с переносом, `movedTo`;
 * — заменённое: в той же пачке того же хранилища живая запись. Так пишутся
 *   слияние двойников и правка «прежнее — надгробием, новое — рядом»; пачка
 *   ставит одно время всем, и совпасть с точностью до миллисекунды случайно
 *   нельзя;
 * — то, что приложение назвало служебным.
 */
export function deletions<R extends StoreMap>(
  data: StoreData<R>,
  { stores, rows = {}, soft = [], limit }: DeletedOptions<R>,
  noteOf: (store: string) => string = (store) => store,
): { list: Deletion[]; more: boolean } {
  const found: Found[] = []
  stores.forEach((store, order) => {
    const records: readonly Base[] = data[store]
    if (rows[store] === null) return
    const alive = new Set<string>()
    for (const record of records) if (!record.deleted) alive.add(record.updatedAt)
    for (const record of records) {
      if (record.deleted && !record.movedTo && !alive.has(record.updatedAt)) found.push({ store, record, order })
    }
  })

  // Одинаковых id в двух хранилищах не бывает, кроме записей-одиночек, — на них не ссылаются.
  const byId = new Map(found.map((each) => [each.record.id, each]))
  const skip = new Set(['id', 'updatedAt', 'refs', ...soft])

  const titles = new Map<Found, string | null>()
  function titleOf(each: Found): string | null {
    const known = titles.get(each)
    if (known !== undefined) return known
    const row = rows[each.store as StoreOf<R>] as ((record: Base, data: StoreData<R>) => string | null) | undefined
    const plain = () => plainTitle(each.record, noteOf(each.store))
    let own: string | null
    try {
      own = row ? row(each.record, data) : plain()
    } catch {
      // Давняя запись без ожидаемого поля: одна подпись не должна уронить «Настройки».
      own = plain()
    }
    const title = own === null ? null : clip(own)
    titles.set(each, title)
    return title
  }

  function rowsOf(list: readonly Found[]): DeletedRecord[] {
    return list.flatMap((each) => {
      const title = titleOf(each)
      return title === null ? [] : [{ store: each.store, id: each.record.id, title }]
    })
  }

  found.sort((a, b) => (a.record.updatedAt < b.record.updatedAt ? 1 : a.record.updatedAt > b.record.updatedAt ? -1 : 0))

  /** Действия по порядку и действие каждой записи. */
  const actions: Found[][] = []
  const actionOf = new Map<Found, Found[]>()
  for (let start = 0; start < found.length; ) {
    let end = start + 1
    while (end < found.length && gap(found[end - 1], found[end]) <= ONE_ACTION_MS) end += 1
    // Справочник раньше записей, внутри — по id: он растёт со временем создания.
    const action = found.slice(start, end).sort((a, b) => a.order - b.order || (a.record.id < b.record.id ? -1 : 1))
    actions.push(action)
    for (const each of action) actionOf.set(each, action)
    start = end
  }

  /**
   * На что ссылаются — и на что ссылаются те; каждое — со всем, что ушло тем же
   * нажатием. Кольцо не страшно: пройденное помнится.
   */
  function linked(group: readonly Found[]): Found[] {
    const seen = new Set(group)
    const queue = [...group]
    const out: Found[] = []
    for (let each = queue.shift(); each; each = queue.shift()) {
      for (const text of stringsOf(each.record, skip)) {
        const target = byId.get(text)
        if (!target || seen.has(target) || titleOf(target) === null) continue
        for (const one of actionOf.get(target) ?? [target]) {
          if (seen.has(one) || titleOf(one) === null) continue
          seen.add(one)
          out.push(one)
          queue.push(one)
        }
      }
    }
    return out
  }

  const list: Deletion[] = []
  for (const action of actions) {
    const group = action.filter((each) => titleOf(each) !== null)
    if (group.length === 0) continue
    if (list.length === limit) return { list, more: true }
    const at = action.reduce((last, each) => (each.record.updatedAt > last ? each.record.updatedAt : last), '')
    list.push({ at, records: rowsOf(group), along: rowsOf(linked(group)) })
  }
  return { list, more: false }
}

function gap(later: Found | undefined, earlier: Found | undefined): number {
  const ms = Date.parse(later?.record.updatedAt ?? '') - Date.parse(earlier?.record.updatedAt ?? '')
  return Number.isNaN(ms) ? Infinity : ms
}
