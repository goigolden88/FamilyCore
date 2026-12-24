import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  OWN_QUESTION,
  TELEGRAM_LIMIT,
  askChoice,
  askFileName,
  askPeriod,
  askSpans,
  askText,
  questionText,
  sizeText,
  type AskManual,
  type AskQuestion,
} from '../core/ask.ts'
import { today, type Period } from '../core/dates.ts'
import { useCore } from '../ui/core.tsx'
import { canShareFiles, copyText, deliver } from '../ui/deliver.ts'
import { Fold } from '../ui/Fold.tsx'
import { differs } from '../ui/leave.ts'
import { useUnsaved } from '../ui/useUnsaved.ts'

/** Раздел данных на выбор — как чипы выгрузки markdown приложения. */
export type AskSection = { id: string; label: string }

export type AskAiProps = {
  /** 2–3 готовых вопроса приложения; «Свой вопрос» ядро добавляет само. */
  questions: readonly AskQuestion[]
  /** Разделы данных. Чипы — только когда их больше одного. */
  sections?: readonly AskSection[]
  /**
   * Markdown приложения за период и разделы — тот же, что у его выгрузки.
   * Без `sections` список разделов пуст: приложение выгружает всё.
   * «Всё время» — `isAllTime(period)`: тогда выгрузка без периода (Я-60).
   */
  markdown: (period: Period, sections: readonly string[]) => Promise<string>
  /** Чего приложение не знает — строкой в шапку данных (Я-50, п. 1). */
  unknown?: string
}

/** Период и разделы человек не трогал — их задаёт вопрос (Я-60). */
const UNTOUCHED: AskManual = { span: null, sections: null }

function describe(error: unknown): string {
  return error instanceof Error ? error.message : 'Неизвестная ошибка'
}

/**
 * «Спросить ИИ» (Я-50): вопрос и данные за период одним текстом —
 * «Скопировать» или «Поделиться файлом». Маршрут — приложения (`#/ai`),
 * вход — значком `AskAiLink` в шапке главного экрана.
 *
 * Текст собирается заранее, при каждом выборе, а не по кнопке: буфер
 * и «Поделиться» в Safari работают только сразу из нажатия, без ожидания
 * базы между ними. Claude отсюда не зовётся — текст уходит только тем путём,
 * который выбрал человек.
 */
export function AskAi({ questions, sections = [], markdown, unknown }: AskAiProps) {
  const { config } = useCore()
  const [chosen, setChosen] = useState(questions[0]?.id ?? OWN_QUESTION)
  const [own, setOwn] = useState('')
  /** Свой вопрос, который уже унесли: терять в нём нечего. */
  const [given, setGiven] = useState('')
  useUnsaved(differs('', own) && differs(given, own))
  const [manual, setManual] = useState<AskManual>(UNTOUCHED)
  const [data, setData] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [byHand, setByHand] = useState(false)
  const [busy, setBusy] = useState(false)
  const [sharable] = useState(canShareFiles)
  const { span, sections: picked, fits } = askChoice(questions, chosen, sections, manual)
  const day = today()
  const period = useMemo(() => askPeriod(span, day), [span, day])
  const pickedKey = JSON.stringify(picked)
  // Функция приложения — по ссылке, а не зависимостью: стрелка, написанная
  // прямо в разметке, новая на каждой отрисовке и крутила бы сборку по кругу.
  const read = useRef(markdown)
  read.current = markdown

  // Данные — при смене периода или разделов, выбраны они руками или вопросом.
  // Разделы есть, а сняты все — выгружать нечего, кнопки молчат (как в выгрузке markdown).
  const none = sections.length > 0 && picked.length === 0

  useEffect(() => {
    let current = true
    setData(null)
    setError('')
    if (none) return
    read.current(period, JSON.parse(pickedKey) as string[]).then(
      (text) => current && setData(text),
      (failure: unknown) => current && setError(describe(failure)),
    )
    return () => {
      current = false
    }
    // Разделы — ключом-строкой: новый массив с теми же разделами данных не меняет.
  }, [period, pickedKey, none])

  const question = questionText(questions, chosen, own)
  const text =
    question === null || data === null
      ? null
      : askText({ app: config.name, question, span, period, day, unknown, data })
  const name = askFileName(config.dbName, day)

  function changed() {
    setNote('')
    setByHand(false)
  }

  async function copy() {
    if (text === null) return
    changed()
    if (await copyText(text)) {
      setGiven(own)
      setNote('Скопировано — вставь в беседу с ИИ.')
    } else {
      setByHand(true)
      setNote('Скопировать не вышло — выдели текст ниже вручную.')
    }
  }

  async function send() {
    if (text === null) return
    changed()
    setBusy(true)
    try {
      const sent = await deliver(sharable ? 'share' : 'file', name, text, 'text/plain')
      if (sent) setGiven(own)
      if (sent) setNote(sharable ? 'Файл отправлен.' : `Файл ${name} сохранён — приложи его в беседе с ИИ.`)
    } catch (failure) {
      setError(describe(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <header className="screen-head">
        <h1>Спросить ИИ</h1>
        <p className="muted">
          Вопрос и записи за период — одним текстом. Скопируй его в беседу с ИИ или отправь файлом: в
          Claude, ChatGPT, в бот. Само приложение никуда ничего не отправляет.
        </p>
      </header>

      <section className="block">
        <h2>Вопрос</h2>
        <div className="chips" role="radiogroup" aria-label="Вопрос">
          {[...questions, { id: OWN_QUESTION, label: 'Свой вопрос', text: '' }].map((each) => (
            <button
              key={each.id}
              type="button"
              role="radio"
              className={chosen === each.id ? 'chip chip--on' : 'chip'}
              aria-checked={chosen === each.id}
              onClick={() => {
                changed()
                setChosen(each.id)
              }}
            >
              {each.label}
            </button>
          ))}
        </div>
        {chosen === OWN_QUESTION ? (
          <label className="field">
            <span>Свой вопрос</span>
            <textarea
              name="ai-question"
              rows={3}
              value={own}
              placeholder="Например: что изменилось по сравнению с прошлым разом?"
              onChange={(event) => {
                changed()
                setOwn(event.target.value)
              }}
            />
          </label>
        ) : (
          question && <p className="muted">{question}</p>
        )}
      </section>

      <section className="block">
        <h2>Период</h2>
        <div className="chips" role="radiogroup" aria-label="Период">
          {askSpans(questions).map((each) => (
            <button
              key={each.span}
              type="button"
              role="radio"
              className={span === each.span ? 'chip chip--on' : 'chip'}
              aria-checked={span === each.span}
              onClick={() => {
                changed()
                setManual({ ...manual, span: each.span })
              }}
            >
              {each.label}
            </button>
          ))}
        </div>
        {/* Разделы на выбор — только когда их больше одного, как в выгрузке markdown. */}
        {sections.length > 1 && (
          <div className="chips" role="group" aria-label="Разделы">
            {sections.map((each) => {
              const on = picked.includes(each.id)
              return (
                <button
                  key={each.id}
                  type="button"
                  className={on ? 'chip chip--on' : 'chip'}
                  aria-pressed={on}
                  onClick={() => {
                    changed()
                    setManual({
                      ...manual,
                      sections: on ? picked.filter((id) => id !== each.id) : [...picked, each.id],
                    })
                  }}
                >
                  {each.label}
                </button>
              )
            })}
          </div>
        )}
        {fits && (
          <>
            <p className="muted">Выбрано тобой. К этому вопросу подходит: {fits.text}.</p>
            <button
              type="button"
              className="btn"
              onClick={() => {
                changed()
                setManual(fits.manual)
              }}
            >
              Выбрать подходящее
            </button>
          </>
        )}
      </section>

      <section className="block">
        <p className="muted">
          {text !== null
            ? `${sizeText(text)}.${text.length > TELEGRAM_LIMIT ? ' В Telegram такой текст уйдёт только файлом.' : ''}`
            : none
              ? 'Выбери хотя бы один раздел.'
              : data === null && !error
                ? 'Собираю записи…'
                : question === null
                  ? 'Напиши вопрос.'
                  : ''}
        </p>
        <div className="row row--wrap">
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => void copy()}
            disabled={text === null || busy}
          >
            Скопировать
          </button>
          <button type="button" className="btn" onClick={() => void send()} disabled={text === null || busy}>
            {sharable ? 'Поделиться файлом' : 'Сохранить файл'}
          </button>
        </div>
        {note && <p className="muted">{note}</p>}
        {error && <p className="error">{error}</p>}
        {/* Что уходит — видно целиком до отправки; не дался буфер — выделить руками. */}
        {text !== null &&
          (byHand ? (
            <pre className="prompt">{text}</pre>
          ) : (
            <Fold id="ai:text" title="Показать текст" sub folded>
              <pre className="prompt">{text}</pre>
            </Fold>
          ))}
      </section>
    </>
  )
}

/**
 * Значок «Спросить ИИ» для шапки главного экрана, рядом с шестерёнкой
 * (Я-50, п. 5): спрятанная в «Настройках» выгрузка и есть причина, почему ею
 * не пользуются. Адрес — маршрут приложения.
 */
export function AskAiLink({ to = '/ai' }: { to?: string }) {
  return (
    <Link className="gear" to={to} aria-label="Спросить ИИ">
      {/* Две искры — рисунок в цвет соседних глифов: эмодзи был бы цветным. */}
      <svg
        className="gear__icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M10 3.5l1.6 4.9 4.9 1.6-4.9 1.6-1.6 4.9-1.6-4.9-4.9-1.6 4.9-1.6z" />
        <path d="M18 14.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z" />
      </svg>
    </Link>
  )
}
