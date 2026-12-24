import { useCallback, useContext, useEffect, useRef, type ReactNode } from 'react'
import { askToLeave } from './leave.ts'
import { useFold } from './useFold.ts'
import { UnsavedInside } from './useUnsaved.ts'

/**
 * Блок экрана, который сворачивается тапом по заголовку (Р-55 «Дневников», Р-61 «Дневников»).
 *
 * Рядом с заголовком всегда стоит итог — число записей или сумма, — и
 * у свёрнутого тоже: «Гигиена · 5», «Требует внимания · 2». Свёрнутое
 * не должно пропадать молча, тот же принцип, что у фильтров (Р-46 «Дневников»).
 *
 * Что свёрнуто, помнит устройство. Отдельного выключателя в настройках
 * нет: тап по заголовку короче, чем заход в настройки.
 *
 * Свёрнутое содержимое убирается с экрана, и форма внутри пропала бы вместе
 * с набранным: сказала она `useUnsaved` — блок сначала спросит (Я-64).
 *
 * `sub` — подгруппа внутри блока: «Циклы» и «Здоровье» в «Категориях
 * и названиях». Заголовок мельче, отступы короче, механика та же.
 */
export function Fold({
  id,
  title,
  summary,
  folded: byDefault = false,
  reveal = false,
  sub = false,
  children,
}: {
  /** Постоянный ключ блока: по нему устройство помнит, что свёрнуто. */
  id: string
  title: string
  summary?: ReactNode
  /** Свёрнут ли блок, пока его ни разу не трогали. */
  folded?: boolean
  /** Внутри — цель перехода: развернуть, даже если свёрнут. */
  reveal?: boolean
  /** Подгруппа внутри другого блока. */
  sub?: boolean
  children: ReactNode
}) {
  const { folded, known, toggle, set } = useFold(id, byDefault)

  // Пришли к записи, которая лежит в свёрнутом блоке (Р-56 «Дневников»): блок
  // разворачивается и остаётся развёрнутым. Спрятанная цель перехода хуже
  // лишнего раскрытого блока.
  useEffect(() => {
    if (reveal && known && folded) set(false)
  }, [reveal, known, folded, set])

  // Сколько форм внутри говорят о несохранённом. Блок в блоке передаёт наружу:
  // свернуть можно и внешний.
  const outer = useContext(UnsavedInside)
  const unsaved = useRef(0)
  const hold = useCallback(() => {
    unsaved.current += 1
    const free = outer?.()
    return () => {
      unsaved.current -= 1
      free?.()
    }
  }, [outer])

  const Head = sub ? 'h3' : 'h2'
  // Свёрнутый — строка оглавления: плотно, с линией до соседа (Р-73 «Дневников»).
  const classes = ['block', sub ? 'fold--sub' : '', known && folded ? 'fold--folded' : '']

  return (
    <section className={classes.filter(Boolean).join(' ')}>
      <Head className="fold__head">
        <button
          type="button"
          className="fold__btn"
          aria-expanded={!folded}
          onClick={() => (unsaved.current > 0 ? askToLeave(toggle) : toggle())}
        >
          {title}
        </button>
        {summary !== undefined && summary !== '' && <span className="fold__summary">· {summary}</span>}
      </Head>
      {/* Пока не прочитано, что свёрнуто, содержимого нет: иначе свёрнутый
          блок на мгновение раскрывался бы и схлопывался, и экран прыгал. */}
      {known && !folded && <UnsavedInside value={hold}>{children}</UnsavedInside>}
    </section>
  )
}
