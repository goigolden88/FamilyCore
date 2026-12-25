import type { Edited, FieldOf } from '../core/edited.ts'
import type { Base } from '../core/model.ts'

/** Имена полей на форме, строчными: `{ amount: 'сумма', note: 'примечание' }`. */
export type FieldNames<T> = Partial<Record<FieldOf<T>, string>>

/** Чем кончилось «Сохранить» — словами (Я-68). Записано без помех — пусто. */
export function editedText<T extends Base>(result: Edited<T>, names: FieldNames<T>): string {
  if (result.kind === 'saved') return ''
  if (result.kind === 'gone') {
    const what = result.was?.movedTo ? 'эту запись заменили другой' : 'эту запись удалили'
    return `Пока форма была открыта, ${what} — в другом окне или на другом устройстве. Набранное не записано.`
  }
  // Два поля с одним именем (сумма и валюта) — одно слово; без имени — не техническое, а «и другое».
  const named = new Set(result.fields.map((field) => names[field] ?? ''))
  const rest = named.delete('')
  const list = named.size === 0 ? ' то же самое' : ` и это: ${[...named].join(', ')}${rest ? ' и другое' : ''}`
  return `Записано. Пока форма была открыта, в другом окне или на другом устройстве изменили${list}. Осталось ваше.`
}
