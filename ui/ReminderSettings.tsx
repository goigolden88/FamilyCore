import { useEffect, useState } from 'react'
import { regularTime, TEST_SECONDS, type BellPrefs } from '../bell.ts'
import type { Reminders, ReminderStatus, ReminderWindow, RemindResult, Wake } from '../notify.ts'
import { Fold } from './Fold.tsx'

/**
 * Раздел «Напоминания» в «Настройках» (Я-51) — один на всю семью вместо
 * копии в каждом приложении. О чём напоминают, говорит приложение (`about`).
 *
 * У приложения со «Звонком» — время, тихие часы, темы и «Проверить» через
 * сервер; без него, в демо и пока звонок не включён — то, что умеет браузер
 * сам: окно со звуком и журнал пробуждений.
 */

const STATUS_TEXT = {
  unsupported:
    'Этот браузер не умеет напоминать, когда приложение закрыто. Напоминания работают ' +
    'в Chrome на Android у установленного приложения.',
  denied: 'Уведомления для этого сайта запрещены в настройках браузера. Разрешить их можно только там.',
  'not-installed':
    'Уведомления разрешены, но фоновую проверку браузер не дал. Так бывает, когда приложение ' +
    'открыто во вкладке, а не установлено иконкой.',
  on: 'Включено. Браузер проверяет примерно раз в сутки, точное время выбирает сам.',
} as const

const STATUS_SUMMARY: Record<ReminderStatus, string> = {
  unsupported: 'браузер не умеет',
  denied: 'запрещены',
  off: 'выключены',
  'not-installed': 'выключены',
  on: 'включены',
}

const CHECK_TEXT: Record<RemindResult | 'denied' | 'unsupported', string> = {
  shown: 'Уведомление показано.',
  quiet: 'Уведомление показано без звука.',
  nothing: 'Напоминать не о чем — пришло пустое уведомление, чтобы было видно, что они доходят.',
  already: 'Сегодня уже напоминало.',
  failed: 'Показать уведомление не вышло.',
  denied: 'Уведомления запрещены — показать нечего.',
  unsupported: STATUS_TEXT.unsupported,
}

const WAKE_TEXT: Record<RemindResult, string> = {
  shown: 'показано со звуком',
  quiet: 'показано без звука — вне окна',
  nothing: 'напоминать было не о чем',
  already: 'сегодня уже напоминало',
  failed: 'показать не вышло',
}

function wakeText({ result, bell }: Wake): string {
  if (bell === 'waits') return 'браузер проверил, напомнит звонок'
  if (bell === 'rang') return result === 'nothing' ? 'звонок: повода уже не было' : 'звонок: показано'
  return WAKE_TEXT[result]
}

type State = { status: ReminderStatus; ringing: boolean; connected: boolean; prefs: BellPrefs | null }

export function ReminderSettings({
  reminders,
  about,
  button = 'Включить напоминания',
}: {
  reminders: Reminders
  /** О чём и когда напоминает приложение. Видно всегда: пока выключено — это ответ на «зачем включать». */
  about: string
  button?: string
}) {
  const { bell } = reminders
  const [state, setState] = useState<State | null>(null)
  const [hours, setHours] = useState<ReminderWindow | null>(null)
  const [wakes, setWakes] = useState<Wake[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')

  async function load() {
    const [status, own, connected, prefs] = await Promise.all([
      reminders.reminderStatus(),
      bell?.status(),
      bell?.connected() ?? false,
      bell?.readPrefs() ?? null,
    ])
    setState({ status, ringing: own === 'on', connected, prefs })
  }

  useEffect(() => {
    void load().catch(() => setState({ status: 'unsupported', ringing: false, connected: false, prefs: null }))
    void reminders.readWindow().then(setHours)
    void reminders
      .readWakes()
      .then(setWakes)
      .catch(() => setWakes([]))
  }, [])

  async function act(action: () => Promise<unknown>) {
    setBusy(true)
    setNote('')
    try {
      await action()
      await load()
    } catch (failure) {
      setNote(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  async function pickHours(next: ReminderWindow) {
    setHours(next)
    await reminders.saveWindow(next)
  }

  /** Поле меняется сразу, план уходит следом: сеть не должна держать экран. */
  function pick(patch: Partial<BellPrefs>) {
    if (!bell || !state?.prefs) return
    setState({ ...state, prefs: { ...state.prefs, ...patch } })
    void bell
      .savePrefs(patch)
      .then(() => bell.connected())
      .then((connected) => setState((now) => now && { ...now, connected }))
      .catch(() => undefined)
  }

  async function test() {
    if (!bell) return
    const sent = await bell.test()
    setNote(
      sent
        ? `Звонок придёт через ${TEST_SECONDS} секунд — можно заблокировать экран.`
        : 'Сервер звонков не ответил. Пока его нет, напоминает браузер.',
    )
  }

  async function check() {
    setNote(CHECK_TEXT[await reminders.checkReminder()])
  }

  const status = state?.status
  const prefs = state?.ringing ? state.prefs : null
  const usable = status !== undefined && status !== 'unsupported' && status !== 'denied'
  const summary =
    status === undefined
      ? undefined
      : status !== 'on'
        ? STATUS_SUMMARY[status]
        : prefs
          ? `включены, в ${regularTime(prefs)}`
          : hours
            ? `включены, ${hours.from}–${hours.to}`
            : STATUS_SUMMARY.on

  // Пока состояние читается, раздел без итога и без содержимого: мигать
  // «не поддерживается» на полсекунды незачем.
  return (
    <Fold id="settings:reminders" title="Напоминания" summary={summary} folded>
      {state && status !== undefined && (
        <>
          <p className="muted">
            {about}
            {bell && status === 'off' && ' В выбранный час телефон разбудит сервер: он знает только время, записи остаются здесь.'}
          </p>

          {!prefs && status !== 'off' && <p className="muted">{STATUS_TEXT[status]}</p>}

          {prefs && !state.connected && (
            <p className="muted">Сервер звонков пока не ответил — до связи напоминает браузер, примерно раз в сутки.</p>
          )}

          <div className="row row--wrap">
            {(status === 'off' || status === 'not-installed') && (
              <button type="button" className="btn" disabled={busy} onClick={() => void act(reminders.enableReminders)}>
                {button}
              </button>
            )}
            {bell && status === 'on' && !prefs && (
              <button type="button" className="btn" disabled={busy} onClick={() => void act(reminders.enableReminders)}>
                Напоминать в выбранный час
              </button>
            )}
            {status === 'on' && (
              <button type="button" className="btn" disabled={busy} onClick={() => void act(reminders.disableReminders)}>
                Выключить
              </button>
            )}
            {usable && (
              <button type="button" className="btn" disabled={busy} onClick={() => void act(prefs ? test : check)}>
                {prefs ? 'Проверить' : 'Проверить сейчас'}
              </button>
            )}
          </div>

          {note && <p className="muted">{note}</p>}

          {prefs && bell && <BellFields prefs={prefs} topics={bell.topicList} onPick={pick} />}

          {usable && !prefs && hours && (
            <>
              <div className="row row--wrap">
                <HourField label="Со звуком с" value={hours.from} onPick={(from) => void pickHours({ ...hours, from })} />
                <HourField label="до" value={hours.to} onPick={(to) => void pickHours({ ...hours, to })} />
              </div>
              <p className="muted">
                Вне этих часов уведомление приходит без звука и ждёт в шторке. Если в тот же день
                браузер проверит ещё раз уже в эти часы — повторит со звуком. Часы — по времени
                этого устройства.
              </p>
            </>
          )}

          {usable && <WakeLog wakes={wakes} />}
        </>
      )}
    </Fold>
  )
}

function BellFields({
  prefs,
  topics,
  onPick,
}: {
  prefs: BellPrefs
  topics: readonly { topic: string; label: string }[]
  onPick: (patch: Partial<BellPrefs>) => void
}) {
  const real = regularTime(prefs)
  return (
    <>
      <div className="row row--wrap">
        <label className="field">
          <span>Напоминать в</span>
          <input
            type="time"
            value={prefs.time}
            // Стёртое время — ещё не выбор: пустое не сохраняется.
            onChange={(event) => event.target.value && onPick({ time: event.target.value })}
          />
        </label>
        <HourField label="Тихо с" value={prefs.quiet.from} onPick={(from) => onPick({ quiet: { ...prefs.quiet, from } })} />
        <HourField label="до" value={prefs.quiet.to} onPick={(to) => onPick({ quiet: { ...prefs.quiet, to } })} />
      </div>
      <p className="muted">
        {real === prefs.time
          ? 'Раз в день и только если есть о чём. Соседние приложения в тот же час разойдутся на четверть часа.'
          : `Это тихие часы: напоминание придёт в ${real}.`}{' '}
        Время — по часам этого устройства.
      </p>

      {topics.length > 1 &&
        topics.map(({ topic, label }) => (
          <label key={topic} className="check">
            <input
              type="checkbox"
              checked={!prefs.off.includes(topic)}
              onChange={(event) =>
                onPick({
                  off: event.target.checked ? prefs.off.filter((each) => each !== topic) : [...prefs.off, topic],
                })
              }
            />
            {label}
          </label>
        ))}
    </>
  )
}

const HOURS = Array.from({ length: 24 }, (_, hour) => hour)

function HourField({ label, value, onPick }: { label: string; value: number; onPick: (hour: number) => void }) {
  return (
    <label className="field">
      <span>{label}</span>
      <select value={value} onChange={(event) => onPick(Number(event.target.value))}>
        {HOURS.map((hour) => (
          <option key={hour} value={hour}>{`${hour}:00`}</option>
        ))}
      </select>
    </label>
  )
}

function wakeTime(at: string): string {
  return new Date(at).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
}

/**
 * Журнал: будит ли браузер вообще, приходят ли звонки и чем это кончается.
 * Без него «ни разу не пришло само» — неразличимые случаи: не будил; будил,
 * но напоминать было не о чем; будил, но сегодня уже было.
 */
function WakeLog({ wakes }: { wakes: Wake[] | null }) {
  if (wakes === null) return null
  const last = wakes[0]
  if (!last) return <p className="muted">Фоновая проверка на этом устройстве ещё ни разу не просыпалась.</p>

  return (
    <>
      <p className="muted">
        Фоновая проверка последний раз: {wakeTime(last.at)} — {wakeText(last)}.
      </p>
      {wakes.length > 1 && (
        <Fold id="settings:reminders:wakes" title="Все пробуждения" summary={wakes.length} sub folded>
          <ul className="plain">
            {wakes.map((wake) => (
              <li key={wake.at} className="muted">
                {wakeTime(wake.at)} — {wakeText(wake)}
              </li>
            ))}
          </ul>
        </Fold>
      )}
    </>
  )
}
