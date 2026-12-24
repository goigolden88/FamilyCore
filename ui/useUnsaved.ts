import { useEffect } from 'react'
import { holdUnsaved } from './leave.ts'

/**
 * «В форме есть несохранённое» (Я-64) — одна строка в форме:
 *
 *   useUnsaved(differs(saved, { name, note }))
 *
 * Пока `dirty` — уход с экрана спрашивает. Записалось, стёрли, форму закрыли —
 * вопроса нет. Форма, которая после записи остаётся на экране, сравнивает
 * с записанным, а не с тем, с чем открылась.
 */
export function useUnsaved(dirty: boolean): void {
  useEffect(() => (dirty ? holdUnsaved() : undefined), [dirty])
}
