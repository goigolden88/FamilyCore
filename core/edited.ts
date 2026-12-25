/**
 * Правка формы — поверх свежей записи, а не поверх открытой (Я-68).
 *
 * Форма держит запись с той минуты, как её открыли. Тем временем ту же запись
 * правит соседнее окно или приносит обмен, — и «Сохранить» целиком стирало
 * чужое, о котором форма не знает. Здесь решается, что взять: поле, которое
 * человек изменил, — из формы, остальные — какие лежат сейчас.
 *
 * Чистая часть, без базы: читает и пишет `db.putEdited` — одной транзакцией.
 */

import { sortKeys } from './layout.ts'
import type { Base } from './model.ts'

/** Поля записи; у записи нескольких видов — любого из них. */
export type FieldOf<T> = T extends unknown ? Exclude<keyof T & string, keyof Base> : never

/** Чем кончилось «Сохранить» — из этого форма говорит человеку (`ui/edited.ts`). */
export type Edited<T> =
  /** Записано; чужие правки других полей целы. Менять было нечего — тоже сюда. */
  | { kind: 'saved'; record: T }
  /**
   * Записано, но эти поля тем временем изменили и там: осталось из формы, `was` —
   * что стёрто. `opened` — что считать открытым дальше, если форма осталась на
   * экране: прежнее открытое с правками человека, без чужих и без приведённых.
   */
  | { kind: 'over'; record: T; fields: FieldOf<T>[]; was: T; opened: T }
  /** Запись удалена: не записано ничего. `was` — надгробие; нет и его — `undefined`. */
  | { kind: 'gone'; was: T | undefined }

export type EditOptions<T> = {
  /**
   * Та же сборка из черновика, которого человек не трогал. Изменённым считается
   * отличие от неё, а не от открытой записи: форма приводит поля к своему виду
   * сама (не было — стало `''`, список — в порядке чипов), и это не правка.
   * Метка удаления сравнивается с открытой: сборка с нуля её не знает.
   */
  untouched?: T | undefined
  /**
   * Поля, верные только вместе: сумма, литры и цена литра. Изменил человек
   * одно — из формы берутся все, иначе половина была бы своя, половина чужая.
   * Группы с общим полем тянут друг друга, порядок не важен.
   */
  together?: readonly (readonly FieldOf<T>[])[]
  /** Человек согласился вернуть удалённую. Только по его ответу, не сразу. */
  revive?: boolean
}

/**
 * Одно и то же значение — тем же взглядом, каким его увидит файл репозитория:
 * порядок ключей не в счёт, `undefined` и отсутствие поля — одно. Пустая строка,
 * `false` и отсутствие — разное: где «нет поля = включено», снятая галочка —
 * правка (не как у `differs`: тот решает лишь, спрашивать ли).
 */
export function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b))
}

/** Ставит только `db`. */
const STAMPED: readonly string[] = ['id', 'updatedAt'] satisfies (keyof Base)[]
/** Правкой бывают, но человеку как «поле» не называются. */
const SERVICE: readonly string[] = ['deleted', 'movedTo'] satisfies (keyof Base)[]

const fieldsOf = (record: Base) => record as unknown as Record<string, unknown>

/**
 * `lying` — что в базе сейчас, `opened` — с чем форму открыли, `edited` — что
 * она отдаёт. Удаляет ли человек сам (`edited.deleted`) или возвращает
 * удалённое (`opened.deleted`) — это правка, а не помеха.
 */
export function applyEdit<T extends Base>(
  lying: T | undefined,
  opened: T,
  edited: T,
  { untouched = opened, together = [], revive = false }: EditOptions<T> = {},
): Edited<T> {
  // Без самих `id`: бывают из названия, а текст ошибки уходит в журнал (Я-65).
  if (opened.id !== edited.id) throw new Error('putEdited: отдана не та запись, которую открывали')

  const lost = !lying || (lying.deleted && !opened.deleted && !edited.deleted)
  if (lost && !revive) return { kind: 'gone', was: lying }
  if (!lying) return { kind: 'saved', record: edited }

  const [now, before, clean, after] = [{ ...fieldsOf(lying) }, fieldsOf(opened), fieldsOf(untouched), fieldsOf(edited)]
  const mine = new Set(
    [...Object.keys(before), ...Object.keys(clean), ...Object.keys(after)].filter(
      (field) =>
        !STAMPED.includes(field) && !sameValue((SERVICE.includes(field) ? before : clean)[field], after[field]),
    ),
  )
  for (let size = -1; size !== mine.size; ) {
    size = mine.size
    for (const group of together) if (group.some((field) => mine.has(field))) for (const field of group) mine.add(field)
  }

  /** Поля человека — поверх `under`. */
  function over(under: Record<string, unknown>): T {
    const next = { ...under }
    for (const field of mine) {
      if (after[field] === undefined) delete next[field]
      else next[field] = after[field]
    }
    return next as unknown as T
  }

  if (lost) for (const field of SERVICE) delete now[field]
  const record = over(now)
  const fields = [...mine].filter(
    (field) =>
      !SERVICE.includes(field) && !sameValue(now[field], before[field]) && !sameValue(now[field], after[field]),
  ) as FieldOf<T>[]
  return fields.length === 0 ? { kind: 'saved', record } : { kind: 'over', record, fields, was: lying, opened: over(before) }
}
