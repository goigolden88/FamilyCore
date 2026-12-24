import { createContext, useContext, useEffect } from 'react'
import { holdUnsaved } from './leave.ts'

/**
 * Блок, который свернётся и унесёт форму (`Fold`): ему форма говорит то же,
 * что и ядру. Вернёт — «больше нет».
 */
export const UnsavedInside = createContext<(() => () => void) | null>(null)

/**
 * «В форме есть несохранённое» (Я-64) — одна строка в форме:
 *
 *   useUnsaved(differs(saved, { name, note }))
 *
 * Пока `dirty` — уход с экрана спрашивает, и блок `Fold`, внутри которого стоит
 * форма, тоже: свёрнутый, он её не прячет, а убирает. Записалось, стёрли, форму
 * закрыли — вопроса нет. Форма, которая после записи остаётся на экране,
 * сравнивает с записанным, а не с тем, с чем открылась.
 */
export function useUnsaved(dirty: boolean): void {
  const inside = useContext(UnsavedInside)

  useEffect(() => {
    if (!dirty) return undefined
    const free = holdUnsaved()
    const freeFold = inside?.()
    return () => {
      free()
      freeFold?.()
    }
  }, [dirty, inside])
}
