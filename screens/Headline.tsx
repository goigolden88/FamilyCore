import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import type { DateStr } from '../core/dates.ts'
import { chooseHeadline, putOff, standing, type Done, type Fact, type FactAction } from '../core/headline.ts'
import { useCore } from '../ui/core.tsx'
import { notSaved, useOnce } from '../ui/once.ts'

/** Память показа — в `settings` устройства. */
const KEY = 'headline'

/** Сколько после сработавшего тапа следующий по той же строке не считается: на месте кнопки встаёт «Отменить». */
const TAP_PAUSE_MS = 500

/** Та же ли память: лежит она копией, сравнивать ссылки нечего. */
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

type Props<F extends Fact> = {
  /**
   * Что можно сказать сегодня — всё сразу, в любом порядке: выбирает ядро.
   * null — ещё не прочитано. Половину фактов не отдавать: заголовок выберется
   * из неё и простоит до завтра.
   */
  facts: readonly F[] | null
  /**
   * День, на который собраны факты, — тот же, что у шапки (`useToday`). Свой
   * день блок не берёт: в полночь вчерашние факты записались бы сказанными
   * сегодня.
   */
  day: DateStr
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

/**
 * «Заголовок» (Я-61) — первым на главном экране: одна крупная фраза, под ней
 * строки «число, фраза, что сделать», остальное — строкой со счётом. Что
 * сказать, решает приложение списком фактов, что из них крупно — ядро
 * (`core/headline.ts`). Фактов нет — блока нет.
 */
export function Headline<F extends Fact>({ facts, day, lastEntry = null, onAct, onUndo }: Props<F>) {
  const { db } = useCore()
  /** `known: false` — память не прочитана: выбранное без неё пришлось бы менять на глазах. */
  const [saved, setSaved] = useState<{ known: boolean; value: unknown }>({ known: false, value: null })
  const [done, setDone] = useState<ReadonlyMap<string, Done<F>>>(new Map())
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  const { busy, once } = useOnce()
  const queue = useRef(Promise.resolve())
  const lastTap = useRef({ id: '', at: -Infinity })
  const block = useRef<HTMLElement>(null)
  /** Чью строку нажали и чего ждём: её кнопки сменятся, и фокус пропадёт вместе с нажатой. */
  const tapped = useRef<{ id: string; done: boolean } | null>(null)

  /**
   * Память правится поверх того, что лежит сейчас, а не что прочли утром:
   * в соседнем окне могли уже выбрать на сегодня или нажать «Не сейчас».
   * Правки — по очереди: вторая читает записанное первой.
   */
  function save(change: (current: unknown) => unknown): Promise<void> {
    const run = async () => {
      let current: unknown
      try {
        current = await db.settings.get(KEY)
      } catch {
        // Настройки не читаются — живём со своей памятью до перезапуска.
        setSaved((was) => ({ known: true, value: change(was.value) }))
        return
      }
      const value = change(current)
      setSaved({ known: true, value })
      // Не записалось — после перезапуска выберется заново, и только.
      if (value !== current) await db.settings.set(KEY, value).catch(() => undefined)
    }
    queue.current = queue.current.then(run)
    return queue.current
  }

  useEffect(() => {
    const read = () => void save((current) => current)
    read()
    const onVisible = () => {
      // Свернули — то же, что ушли с экрана: сделанное отсюда уходит.
      if (document.visibilityState === 'hidden') setDone(new Map())
      // Вернулись — в другом окне заголовок уже могли сменить.
      else read()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [db])

  useEffect(() => {
    setDone(new Map())
    setOpen(false)
  }, [day])

  const ready = facts !== null && saved.known
  const { facts: all, stands } = standing(ready ? facts : [], ready ? done : new Map(), day)
  const now = chooseHeadline(all, day, saved.value, { lastEntry, keep: new Set(stands.keys()) })

  // Факт после «Отменить» вернулся — отметка о деле больше не нужна.
  const back = ready ? facts.filter(({ id }) => done.get(id)?.undone).map(({ id }) => id) : []
  useEffect(() => {
    if (back.length > 0) unmark(...back)
  })

  const next = now.lead !== null && !same(now.state, saved.value) ? now.state : null
  useEffect(() => {
    // Лежит не то, из чего выбирали, — сначала перечитать, потом выбрать заново.
    if (next !== null) void save((current) => (same(current, saved.value) ? next : current))
  })

  useEffect(() => {
    const was = tapped.current
    if (was === null || busy || stands.has(was.id) !== was.done) return
    tapped.current = null
    if (document.activeElement !== null && document.activeElement !== document.body) return
    const place = [...(block.current?.querySelectorAll<HTMLElement>('[data-fact]') ?? [])]
    place
      .find((each) => each.dataset.fact === was.id)
      ?.querySelector<HTMLElement>('button, a')
      ?.focus({ preventScroll: true })
  })

  if (now.lead === null && now.rows.length === 0) return null

  function tap(id: string, isDone: boolean, run: () => Promise<void>) {
    const at = performance.now()
    if (lastTap.current.id === id && at - lastTap.current.at < TAP_PAUSE_MS) return
    lastTap.current = { id, at }
    setError('')
    void once(async () => {
      tapped.current = { id, done: isDone }
      try {
        await run()
      } catch (failure) {
        // Не вышло — кнопка та же, на неё и вернуться.
        tapped.current = { id, done: !isDone }
        setError(notSaved(failure))
      }
    })
  }

  const mark = (fact: F, action: FactAction | null, undone = false) =>
    setDone((was) => new Map(was).set(fact.id, { fact, action, day, undone }))
  function unmark(...ids: string[]) {
    setDone((was) => new Map([...was].filter(([id]) => !ids.includes(id))))
  }

  function act(fact: F, action: FactAction) {
    tap(fact.id, true, async () => {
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
    tap(fact.id, true, async () => {
      mark(fact, null)
      await save((current) => putOff(current, day, fact.id, true))
    })
  }

  function undo({ fact, action }: Done<F>) {
    tap(fact.id, false, async () => {
      if (action === null) {
        await save((current) => putOff(current, day, fact.id, false))
        unmark(fact.id)
        return
      }
      await onUndo?.(fact, action.id)
      // Записи приложение перечитает чуть позже: снять отметку сейчас — и на
      // этот миг факта нет нигде, а заголовок успел бы смениться до завтра.
      mark(fact, action, true)
    })
  }

  /** Кнопки под фразой: дело, ответы на вопрос дня или «Отменить». */
  function foot(fact: F, primary: boolean) {
    const finished = stands.get(fact.id)
    if (finished !== undefined) {
      // «Не сейчас» отменяет само ядро, дело — приложение.
      return (
        <div className="headline__acts">
          <span className="muted" role="status">
            {finished.undone ? 'Отменено' : finished.action === null ? 'Спрошу через неделю' : 'Готово'}
          </span>
          {!finished.undone && (finished.action === null || (onUndo && !finished.action.final)) && (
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
      <li key={id} data-fact={id} className={stands.has(id) ? 'headline__row headline__row--done' : 'headline__row'}>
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
    <section className="headline block" aria-label="Главное" ref={block}>
      {lead && (
        <div data-fact={lead.id}>
          <h2 className={stands.has(lead.id) ? 'headline__lead headline__lead--done' : 'headline__lead'}>
            {lead.link ? <Link to={lead.link}>{lead.title}</Link> : lead.title}
          </h2>
          {lead.detail && <p className="headline__detail muted">{lead.detail}</p>}
          {foot(lead, true)}
        </div>
      )}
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
