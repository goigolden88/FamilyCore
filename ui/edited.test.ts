import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Edited } from '../core/edited.ts'
import type { Session } from '../testing/shelf.ts'
import { editedText } from './edited.ts'
import { EditedNote } from './EditedNote.tsx'

const record: Session = { id: 's1', updatedAt: '2026-12-25T10:00:00.000Z', bookId: 'b1', date: '2026-12-25', minutes: 30 }
const names = { minutes: 'минуты', date: 'день' }
const over = (...fields: ('minutes' | 'date' | 'note')[]): Edited<Session> => ({ kind: 'over', record, fields, was: record, opened: record })

describe('что сказать после «Сохранить» — Я-68', () => {
  it('без помех — ничего', () => {
    expect(editedText({ kind: 'saved', record }, names)).toBe('')
  })

  it('поверх — поля их именами на форме; без имени — не техническим', () => {
    expect(editedText(over('minutes', 'date'), names)).toBe(
      'Записано. Пока форма была открыта, в другом окне или на другом устройстве изменили и это: минуты, день. Осталось ваше.',
    )
    expect(editedText(over('minutes', 'note'), names)).toContain('изменили и это: минуты и другое.')
    expect(editedText(over('note'), names)).toContain('изменили то же самое.')
    expect(editedText(over('minutes', 'date'), { minutes: 'время', date: 'время' })).toContain('и это: время.')
  })

  const buttons = (result: Edited<Session> | null) =>
    [
      ...renderToStaticMarkup(
        createElement(EditedNote<Session>, { result, names, onRevive() {}, onClose() {} }),
      ).matchAll(/<button[^>]*>([^<]*)/g),
    ].map((match) => match[1])

  it('вернуть предлагает только удалённую, а заменённую другой — нет', () => {
    expect(buttons(null)).toEqual([])
    expect(buttons({ kind: 'saved', record })).toEqual([])
    expect(buttons(over('minutes'))).toEqual(['Понятно'])
    expect(buttons({ kind: 'gone', was: undefined })).toEqual(['Вернуть с моей правкой', 'Оставить удалённой'])
    const replaced: Edited<Session> = { kind: 'gone', was: { ...record, deleted: true, movedTo: 's2' } }
    expect(buttons(replaced)).toEqual(['Понятно'])
    expect(editedText(replaced, names)).toContain('заменили другой')
  })

  it('возвращать не к чему — кнопки нет', () => {
    const html = renderToStaticMarkup(
      createElement(EditedNote<Session>, { result: { kind: 'gone', was: undefined }, names, onClose() {} }),
    )
    expect(html).toContain('Понятно')
    expect(html).not.toContain('Вернуть')
  })
})
