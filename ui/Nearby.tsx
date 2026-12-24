import { useEffect, useState } from 'react'
import { nearby } from '../core/db.ts'
import { nearbyCalls } from '../core/nearby.ts'
import { useCore } from './core.tsx'
import { useToday } from './useToday.ts'

/** Показывать ли соседей — в `settings` устройства. Нет ключа — показывать. */
const SHOWN = 'nearbyShown'

/**
 * «Рядом» (Я-58) — на главном экране: кто из соседних приложений этого
 * устройства зовёт и по какому поводу. Не больше двух строк; никто не зовёт —
 * блока нет. Тап открывает соседа на нужном экране.
 *
 * В демо не показывается: рядом с выдуманным настоящее путало бы.
 */
export function Nearby() {
  const { config, db } = useCore()
  const today = useToday()
  const [rows, setRows] = useState<Record<string, unknown>>({})

  useEffect(() => {
    if (db.demo) return
    let alive = true
    async function load() {
      const shown = await db.settings.get<boolean>(SHOWN)
      const found = shown === false ? {} : await nearby.read()
      if (alive) setRows(found)
    }
    // Не прочиталось — блока нет: это повод заглянуть к соседу, а не ошибка.
    const read = () => void load().catch(() => undefined)
    // Вернулся от соседа — там уже могло стать иначе.
    const onVisible = () => {
      if (document.visibilityState === 'visible') read()
    }
    read()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive = false
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [db])

  const calls = nearbyCalls(rows, config.dbName, today)
  if (calls.length === 0) return null

  return (
    <section className="block" aria-label="Рядом">
      <h2>Рядом</h2>
      <ul className="nearby">
        {calls.map(({ app, text, href }) => (
          <li key={app}>
            <a className="nearby__row" href={href} target="_blank" rel="noopener">
              <span>
                <strong>{app}:</strong> {text}
              </span>
              <span className="muted" aria-hidden="true">
                ›
              </span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** Выключатель «Рядом» — в «Настройки» приложения. */
export function NearbySetting() {
  const { db } = useCore()
  const [shown, setShown] = useState<boolean | null>(null)

  useEffect(() => {
    db.settings.get<boolean>(SHOWN).then(
      (value) => setShown(value !== false),
      () => setShown(true),
    )
  }, [db])

  function change(value: boolean) {
    setShown(value)
    // Не записалось — галочка возвращается: иначе она врала бы.
    db.settings.set(SHOWN, value).catch(() => setShown(!value))
  }

  if (shown === null) return null
  return (
    <label className="check">
      <input type="checkbox" checked={shown} onChange={(event) => change(event.target.checked)} />
      Показывать на главном экране, что ждёт в соседних приложениях
    </label>
  )
}
