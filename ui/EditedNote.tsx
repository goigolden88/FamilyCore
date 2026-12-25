import type { Edited } from '../core/edited.ts'
import type { Base } from '../core/model.ts'
import { editedText, type FieldNames } from './edited.ts'

/**
 * Ответ на «Сохранить», когда запись тем временем изменили или удалили (Я-68).
 * Ставится в форму рядом с её строкой ошибки; без помех не рисует ничего.
 *
 * Удалённую возвращает только кнопка: `onRevive` — то же «Сохранить»
 * с `{ revive: true }`. Заменённую другой (`movedTo`) не предлагает: вышло бы
 * дважды одно и то же (Я-54). Нет `onRevive` — тоже: возвращать не к чему,
 * удалено и то, чему запись принадлежит. `onClose` — закрыть форму.
 */
export function EditedNote<T extends Base>({
  result,
  names,
  onRevive,
  onClose,
}: {
  result: Edited<T> | null
  names: FieldNames<T>
  onRevive?: (() => void) | undefined
  onClose: () => void
}) {
  if (!result || result.kind === 'saved') return null
  const gone = result.kind === 'gone'
  const revive = gone && result.was?.movedTo === undefined ? onRevive : undefined

  return (
    <div role="alert">
      <p className={gone ? 'error' : undefined}>{editedText(result, names)}</p>
      <div className="row row--wrap">
        {revive && (
          <button type="button" className="btn" onClick={revive}>
            Вернуть с моей правкой
          </button>
        )}
        <button type="button" className="btn" onClick={onClose}>
          {revive ? 'Оставить удалённой' : 'Понятно'}
        </button>
      </div>
    </div>
  )
}
