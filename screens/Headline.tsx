import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { addDays, type DateStr } from '../core/dates.ts'
import { ASK_LATER_DAYS, chooseHeadline, type Fact, type FactAction } from '../core/headline.ts'
import { useCore } from '../ui/core.tsx'
import { notSaved, useOnce } from '../ui/once.ts'
import { useToday } from '../ui/useToday.ts'

/** Память показа — в `settings` устройства. */
const KEY = 'headline'

/** Сколько после сработавшего тапа следующий не считается: на месте кнопки встаёт «Отменить». */
const TAP_PAUSE_MS = 500

type Props<F extends Fact> = {
  /**
   * Что можно сказать сегодня — всё сразу, в любом порядке: выбирает ядро.
   * null — ещё не прочитано. Половину фактов не отдавать: заголовок выберется
   * из неё и простоит до завтра.
   */
  facts: readonly F[] | null
  /** День последней записи человека: по нему узнаётся перерыв. */
  lastEntry?: DateStr | null
  /**
   * Кнопка факта. Сбой — исключением. После дела приложение этот факт больше
   * не отдаёт; отдаёт — значит, не сделано, и кнопка на месте.
   */
  onAct?: (fact: F, action: string) => void | Promise<void>
  /** «Отменить» — той же записью факта, какой она была до кнопки. */
  onUndo?: (fact: F, action: string) => void | Promise<void>
}

/** Сделанное здесь стоит на месте, пока не ушли с экрана. `action` нет — «Не сейчас». */
type Done<F> = { fact: F; action: FactAction | null }

/**
 * «Заголовок» (Я-61) — первым на главном экране: одна крупная фраза, под ней
 * строки «число, фраза, что сделать», остальное — строкой со счётом. Что
 * сказать, решает приложение списком фактов, что из них крупно — ядро
 * (`core/headline.ts`). Фактов нет — блока нет.
 */
export function Headline<F extends Fact>({ facts, lastEntry = null, onAct, onUndo }: Props<F>) {
  const { db } = useCore()
  const day = useToday()
  /** `known: false` — память не прочитана: выбранное без неё пришлось бы менять на глазах. */
  const [saved, setSaved] = useState<{ known: boolean; value: unknown }>({ known: false, value: null })
  const [done, setDone] = useState<ReadonlyMap<string, Done<F>>>(new Map())
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  const { busy, once } = useOnce()
  const lastTap = useRef(-Infinity)

  useEffect(() => {
    let alive = true
    const read = () =>
      void db.settings.get(KEY).then(
        (value) => alive && setSaved({ known: true, value }),
        // Не прочиталось — выбираем без памяти: повтор лучше пустого места.
        () => alive && setSaved((was) => ({ known: true, value: was.value })),
      )
    read()
    const onVisible = () => {
      // Свернули — то же, что ушли с экрана: сделанное отсюда уходит.
      if (document.visibilityState === 'hidden') setDone(new Map())
      // Вернулись — в другом окне заголовок уже могли сменить.
      else read()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive = false
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [db])

  useEffect(() => {
    setDone(new Map())
    setOpen(false)
  }, [day])

  const ready = facts !== null && saved.known
  const present = new Set(facts?.map(({ id }) => id))
  const isDone = (id: string) => {
    const each = done.get(id)
    return each !== undefined && (each.action === null || !present.has(id)) ? each : undefined
  }
  const gone = [...done.values()].filter(({ fact }) => !present.has(fact.id)).map(({ fact }) => fact)
  const now = chooseHeadline(ready ? [...facts, ...gone] : [], day, saved.value, {
    lastEntry,
    keep: new Set(done.keys()),
  })

  function save(value: unknown) {
    setSaved({ known: true, value })
    // Не записалось — после перезапуска выберется заново, и только.
    void db.settings.set(KEY, value).catch(() => undefined)
  }

  const next = now.lead !== null && JSON.stringify(now.state) !== JSON.stringify(saved.value) ? now.state : null
  useEffect(() => {
    if (next !== null) save(next)
  })

  if (now.lead === null) return null

  function tap(run: () => Promise<void>) {
    const at = performance.now()
    if (at - lastTap.current < TAP_PAUSE_MS) return
    lastTap.current = at
    setError('')
    void once(run).catch((failure: unknown) => setError(notSaved(failure)))
  }

  const mark = (fact: F, action: FactAction | null) => setDone((all) => new Map(all).set(fact.id, { fact, action }))
  const unmark = (id: string) => setDone((all) => new Map([...all].filter(([each]) => each !== id)))

  function act(fact: F, action: FactAction) {
    tap(async () => {
      // До записи, а не после: иначе строка на миг пропала бы и вернулась.
      mark(fact, action)
      try {
        await onAct?.(fact, action.id)
      } catch (failure) {
        unmark(fact.id)
        throw failure
      }
    })
  }

  function later(fact: F) {
    tap(async () => {
      mark(fact, null)
      save({ ...now.state, later: { ...now.state.later, [fact.id]: addDays(day, ASK_LATER_DAYS) } })
    })
  }

  function undo({ fact, action }: Done<F>) {
    tap(async () => {
      if (action === null) {
        const { [fact.id]: _, ...rest } = now.state.later
        save({ ...now.state, later: rest })
      } else await onUndo?.(fact, action.id)
      unmark(fact.id)
    })
  }

  /** Кнопки под фразой: дело, ответы на вопрос дня или «Отменить». */
  function foot(fact: F, primary: boolean) {
    const finished = isDone(fact.id)
    if (finished !== undefined) {
      // «Не сейчас» отменяет само ядро, дело — приложение.
      return (
        <div className="headline__acts">
          <span className="muted" role="status">
            {finished.action === null ? 'Спрошу через неделю' : 'Готово'}
          </span>
          {(finished.action === null || (onUndo && !finished.action.final)) && (
            <button type="button" className="btn" disabled={busy} onClick={() => undo(finished)}>
              Отменить
            </button>
          )}
        </div>
      )
    }
    const asked = now.ask === fact.id
    // Чужой очереди вопрос не показывается, а без него и ответы ни к чему.
    if (fact.ask && !asked) return null
    const actions = fact.actions ?? []
    if (actions.length === 0 && !asked) return null
    return (
      <div className="headline__acts">
        {asked && <p className="headline__ask">{fact.ask}</p>}
        {actions.map((action, index) => (
          <button
            key={action.id}
            type="button"
            className={primary && index === 0 ? 'btn btn--primary' : 'btn'}
            disabled={busy}
            onClick={() => act(fact, action)}
          >
            {action.label}
          </button>
        ))}
        {asked && (
          <button type="button" className="btn headline__later" disabled={busy} onClick={() => later(fact)}>
            Не сейчас
          </button>
        )}
      </div>
    )
  }

  function row(fact: F) {
    const { id, num, unit, text, title, link } = fact
    const words = text ?? title
    return (
      <li key={id} className={isDone(id) ? 'headline__row headline__row--done' : 'headline__row'}>
        {num && (
          <span className="headline__num">
            {num}
            {unit && <small> {unit}</small>}
          </span>
        )}
        <div className={num ? 'headline__cell' : 'headline__cell headline__cell--wide'}>
          {link ? (
            <Link className="headline__text" to={link}>
              {words}
            </Link>
          ) : (
            <span className="headline__text">{words}</span>
          )}
          {foot(fact, false)}
        </div>
      </li>
    )
  }

  const { lead, rows, rest } = now
  return (
    <section className="headline block" aria-label="Главное">
      <h2 className={isDone(lead.id) ? 'headline__lead headline__lead--done' : 'headline__lead'}>
        {lead.link ? <Link to={lead.link}>{lead.title}</Link> : lead.title}
      </h2>
      {lead.detail && <p className="headline__detail muted">{lead.detail}</p>}
      {foot(lead, true)}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {rows.length > 0 && <ul className="headline__rows">{[...rows, ...(open ? rest : [])].map(row)}</ul>}
      {rest.length > 0 && (
        <button type="button" className="headline__rest" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span>{open ? 'Свернуть' : 'Остальное'}</span>
          {!open && <span className="muted">{rest.length} ›</span>}
        </button>
      )}
    </section>
  )
}
