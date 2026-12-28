import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { formatWeekday, formatWeekdayShort, type DateStr } from '../core/dates.ts'
import { syncDot } from './syncDot.ts'
import { useSyncStatus } from './useSync.ts'

/** Строка меню. `sync` — та, за которой настройки синхронизации: точка стоит и у неё. */
export type TopBarItem = { to: string; name: string; sync?: boolean }

/**
 * Узкая шапка главного экрана (Я-61): название, день и одно меню вместо
 * трёх-пяти значков. С «Заголовком» главное — фраза под шапкой, и крупное
 * название экрана с ней спорило бы.
 *
 * Точка синхронизации — на кнопке меню: иначе о сбое узнали бы, только
 * открыв его. `children` — свои кнопки приложения перед меню (`.gear`):
 * «Записать», соседний месяц.
 */
export function TopBar({
  title,
  day,
  items,
  children,
}: {
  title: string
  day: DateStr
  items: readonly TopBarItem[]
  children?: ReactNode
}) {
  const status = useSyncStatus()
  const dot = syncDot(status)
  const trouble = status.state === 'error' ? 'синхронизация не прошла' : 'есть неотправленное'
  const [open, setOpen] = useState(false)
  const menu = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      button.current?.focus()
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  // На узком телефоне день недели — коротко, стилями: текст строки тот же.
  const [weekday, date] = formatWeekday(day).split(', ')

  return (
    <header className="topbar">
      <div className="topbar__title">
        <h1>{title}</h1>
        <span className="muted">
          <span className="topbar__weekday" data-short={formatWeekdayShort(day)}>
            {weekday}
          </span>
          , {date}
        </span>
      </div>
      <div className="topbar__tools">
        {children}
        <div
          className="topbar__menu"
          ref={menu}
          // Табом ушли дальше — меню закрывается: за ним не видно, где фокус.
          // Ушли из окна — `relatedTarget` пуст, меню остаётся.
          onBlur={({ relatedTarget }) => {
            if (relatedTarget !== null && !menu.current?.contains(relatedTarget)) setOpen(false)
          }}
        >
          <button
            ref={button}
            type="button"
            className="gear topbar__more"
            aria-label={dot ? `Меню, ${trouble}` : 'Меню'}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <span aria-hidden="true">⋯</span>
            {dot && <span className={dot} aria-hidden="true" />}
          </button>
          {open && (
            <nav className="topbar__list" aria-label="Меню">
              {items.map(({ to, name, sync }) => (
                <Link key={to} to={to} className="topbar__item" onClick={() => setOpen(false)}>
                  <span>
                    {name}
                    {sync && dot && <small className="muted"> — {trouble}</small>}
                  </span>
                  {sync && dot && <span className={dot} aria-hidden="true" />}
                </Link>
              ))}
            </nav>
          )}
        </div>
      </div>
    </header>
  )
}
