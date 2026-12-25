/**
 * Настройка и состояние синхронизации.
 *
 * Репозиторий и токен — поля на экране, а не константы в коде: иначе
 * приложением невозможно поделиться (Р-15 «Дневников»). Посторонний, ничего здесь не
 * заполнив, получает прежнюю работу — данные в браузере и никакой сети.
 */

import { useCallback, useEffect, useReducer, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react'
import { days, daysBetween, formatDate, isDateStr, timeSpan, today } from '../core/dates.ts'
import { parseRepo } from '../core/github.ts'
import { checkAccess, RETRY_MS } from '../core/sync.ts'
import { expiryDay, WARN_DAYS } from '../core/token.ts'
import type { SyncConfig, SyncStatus } from '../core/sync.ts'
import { accessWords } from './access.ts'
import { syncOf, useCore } from './core.tsx'
import { createDraft, wrongToken, type Draft, type DraftDeps } from './draft.ts'
import { Fold } from './Fold.tsx'
import { useSyncStatus } from './useSync.ts'
import { useUnsaved } from './useUnsaved.ts'

/** Порог предупреждения — `core/token.ts` (Я-39); здесь — для справок приложений. */
export { WARN_DAYS }

function describe(error: unknown): string {
  return error instanceof Error ? error.message : 'Неизвестная ошибка'
}

/**
 * Итог у свёрнутого раздела (Р-61 «Дневников»). Беда видна и без разворачивания:
 * ошибка прохода и токен, который вот-вот истечёт, — красным.
 */
function summaryOf(status: SyncStatus, config: SyncConfig | null): ReactNode {
  const alarm = tokenAlarm(config)
  if (alarm) return <span className="error">{alarm}</span>
  if (status.state === 'off') return 'выключена'
  if (status.state === 'error') return <span className="error">ошибка</span>
  if (status.state === 'syncing') return 'идёт обмен'
  if (status.deferred) return `отложено на ${timeSpan(RETRY_MS)}`
  if (status.pending > 0) return `ждут отправки ${status.pending}`
  if (!status.lastAt) return 'обмена не было'
  return new Date(status.lastAt).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

/** Токен истёк или истекает в пределах предупреждения. Null — всё в порядке. */
function tokenAlarm(config: SyncConfig | null): string | null {
  if (!config?.enabled || config.token === '') return null
  const day = expiryDay(config.tokenExpires)
  if (day === null) return null
  const left = daysBetween(today(), day)
  if (left < 0) return 'токен истёк'
  return left <= WARN_DAYS ? `токен истекает через ${days(left)}` : null
}

/** Почему имя репозитория записать нельзя; пустое — можно: так его убирают. */
function wrongRepo(text: string): string {
  if (text === '') return ''
  try {
    parseRepo(text)
    return ''
  } catch (failure) {
    return `${describe(failure)}. Имя не записано.`
  }
}

/** Поле, которое пишется целиком (Я-67): набранное живёт отдельно от записанного. */
function useDraft(deps: Omit<DraftDeps, 'changed'>): Draft {
  const latest = useRef(deps)
  latest.current = deps
  const [, redraw] = useReducer((count: number) => count + 1, 0)
  const [draft] = useState(() =>
    createDraft({
      saved: () => latest.current.saved(),
      wrong: (text) => latest.current.wrong(text),
      save: (text) => latest.current.save(text),
      emptyIsNothing: deps.emptyIsNothing,
      changed: redraw,
    }),
  )
  return draft
}

/** Дописал — это ушёл с поля или нажал Enter. */
function whenDone(commit: () => void) {
  return {
    onBlur(event: FocusEvent<HTMLInputElement>) {
      // Ушли не с поля, а из окна — скопировать остаток: набранное ждёт.
      if (document.activeElement !== event.currentTarget) commit()
    },
    onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
      if (event.key === 'Enter') commit()
    },
  }
}

export function SyncSettings({ onChanged }: { onChanged: () => Promise<void> }) {
  // В демо синхронизации нет (Я-44): `sync` не создан, блок скрыт — о демо
  // говорят полоса и «Демо-данные».
  if (useCore().db.demo) return null
  return <SyncForm onChanged={onChanged} />
}

function SyncForm({ onChanged }: { onChanged: () => Promise<void> }) {
  const { readConfig, saveConfig, forgetToken, syncNow, getStatus, refreshStatus } = syncOf(useCore())
  const status = useSyncStatus()
  const [config, setConfig] = useState<SyncConfig | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [error, setError] = useState('')

  // Не прочитались — база не открылась: ошибку показывает строка состояния,
  // а сменилось состояние — повтор прошёл, читаем снова.
  useEffect(() => {
    if (config === null) void readConfig().then(setConfig, () => {})
  }, [config, status.state])

  /**
   * Очередь записей настроек.
   *
   * Поле пишется, когда с него уходят, а кнопку жмут тем же движением пальца.
   * Без очереди обработчик кнопки успевает прочитать настройки раньше, чем
   * запись доехала до базы, и синхронизация видит «токена нет». Проверено
   * на телефоне: ровно так первый запуск и провалился.
   */
  const writes = useRef<Promise<void>>(Promise.resolve())

  /** `change` — что записалось: им показываем, если перечитать не вышло. Сбой записи — тому, кто звал. */
  const enqueue = useCallback((write: () => Promise<void>, change: Partial<SyncConfig>): Promise<void> => {
    const done = writes.current.then(write).then(async () => {
      const saved = await readConfig().catch(() => null)
      setConfig((shown) => saved ?? (shown && { ...shown, ...change }))
    })
    // Одна неудавшаяся запись не запирает очередь для следующих.
    writes.current = done.catch(() => {})
    return done
  }, [])

  const patch = useCallback((change: Partial<SyncConfig>) => enqueue(() => saveConfig(change), change), [])

  const failed = (failure: unknown) => setError(`Не записано: ${describe(failure)}`)

  /** Галочка и срок пишутся сразу; не вышло — сказать, а не промолчать. */
  function patchNow(change: Partial<SyncConfig>) {
    setError('')
    void patch(change).catch(failed)
  }

  const repo = useDraft({
    saved: () => config?.repo ?? '',
    wrong: wrongRepo,
    save: (text) => patch({ repo: text }),
    emptyIsNothing: false,
  })
  const branch = useDraft({
    saved: () => config?.branch ?? '',
    wrong: () => '',
    save: (text) => patch({ branch: text }),
    emptyIsNothing: false,
  })
  const token = useDraft({
    saved: () => config?.token ?? '',
    wrong: (text) => wrongToken(text, config?.token ?? ''),
    save: (text) =>
      enqueue(
        async () => {
          // Токен общий: его могли вписать рядом, пока этот экран открыт.
          const why = wrongToken(text, (await readConfig()).token)
          if (why) throw new Error(why)
          await saveConfig({ token: text })
        },
        { token: text, tokenExpires: null },
      ),
    emptyIsNothing: true,
  })
  /** Вписывают новый поверх прежнего. */
  const [replacing, setReplacing] = useState(false)

  useUnsaved(config?.enabled === true && (repo.dirty() || branch.dirty() || token.dirty()))

  async function commitToken(): Promise<boolean> {
    const done = await token.commit()
    if (done) setReplacing(false)
    return done
  }

  /**
   * Настройки, какими они лежат в базе, — вместе с набранным: на iPhone нажатие
   * на кнопку с поля не уводит. Не записалось — null: идти со старыми значило бы
   * сделать не то, что человек видит в полях.
   */
  async function settled(): Promise<SyncConfig | null> {
    const done = await Promise.all([repo.commit(), branch.commit(), commitToken()])
    await writes.current
    return done.every(Boolean) ? readConfig() : null
  }

  async function forget() {
    const sure = window.confirm(
      'Забыть токен? Синхронизация остановится во всех приложениях семьи на этом ' +
        'устройстве, пока токен не вставят снова.',
    )
    if (!sure) return
    setNote('')
    setError('')
    try {
      await enqueue(forgetToken, { token: '', tokenExpires: null })
      await refreshStatus()
    } catch (failure) {
      setError(`Токен не забыт: ${describe(failure)}`)
    }
  }

  if (!config) {
    return (
      <Fold id="settings:sync" title="Синхронизация" summary={summaryOf(status, config)} folded>
        {status.state === 'error' ? <StatusLine /> : <p className="muted">Читаю настройки…</p>}
      </Fold>
    )
  }

  async function check() {
    setBusy(true)
    setNote('')
    setError('')
    try {
      const fresh = await settled()
      if (!fresh) return
      const access = await checkAccess(fresh)
      // Пока ждали ответа, токен могли сменить или забыть — срок уже не его.
      if (access.tokenExpiry && (await readConfig()).token === fresh.token) {
        await patch({ tokenExpires: access.tokenExpiry })
      }

      // Права токена GitHub не сообщает — «можно писать» не обещается (Я-28).
      const words = accessWords(access, fresh.branch)
      setNote(words.note)
      if (words.error) setError(words.error)
    } catch (failure) {
      setError(describe(failure))
    } finally {
      setBusy(false)
    }
  }

  async function run() {
    setBusy(true)
    setNote('')
    setError('')
    try {
      const fresh = await settled()
      if (!fresh) return
      const result = await syncNow()
      await onChanged()
      // Пустой ответ означает три разные вещи, и путать их нельзя: проход
      // упал, синхронизация выключена, настройки не заполнены. Текст ошибки
      // уже показан строкой состояния, дублировать его здесь незачем.
      if (result === null) {
        if (getStatus().state === 'error' || getStatus().deferred) setNote('')
        else if (!fresh.enabled) setNote('Синхронизация выключена')
        else setNote('Не заполнены репозиторий или токен')
      } else if (result.pulled === 0 && result.pushed === 0) setNote('Всё и так совпадает')
      else {
        const parts = []
        if (result.pulled > 0) parts.push(`получено записей ${result.pulled}`)
        if (result.pushed > 0) parts.push(`отправлено файлов ${result.pushed}`)
        setNote(parts.join(', '))
      }
    } catch (failure) {
      setError(describe(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Fold id="settings:sync" title="Синхронизация" summary={summaryOf(status, config)} folded>
      <StatusLine />

      <label className="check">
        <input
          type="checkbox"
          checked={config.enabled}
          onChange={(event) => patchNow({ enabled: event.target.checked })}
        />
        <span>Синхронизировать через приватный репозиторий</span>
      </label>

      {config.enabled && (
        <div className="form">
          <label className="field">
            Репозиторий данных
            <input
              type="text"
              inputMode="url"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              placeholder="владелец/репозиторий"
              value={repo.text()}
              onChange={(event) => repo.type(event.target.value)}
              {...whenDone(() => void repo.commit())}
            />
            {repo.error() && <span className="error">{repo.error()}</span>}
          </label>

          <label className="field">
            Ветка
            <input
              type="text"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="main"
              value={branch.text()}
              onChange={(event) => branch.type(event.target.value)}
              {...whenDone(() => void branch.commit())}
            />
            {branch.error() && <span className="error">{branch.error()}</span>}
          </label>

          <TokenField
            stored={config.token !== ''}
            editing={replacing || config.token === ''}
            draft={token}
            onReplace={() => setReplacing(true)}
            onForget={() => void forget()}
            onDone={() => void commitToken()}
          />

          <div className="row row--wrap">
            <button type="button" className="btn" onClick={() => void check()} disabled={busy}>
              Проверить доступ
            </button>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => void run()}
              disabled={busy || status.state === 'syncing'}
            >
              Синхронизировать
            </button>
          </div>
        </div>
      )}

      {note && <p className="muted">{note}</p>}
      {error && <p className="error">{error}</p>}

      {config.enabled && <TokenExpiry config={config} onSave={(day) => patchNow({ tokenExpires: day })} />}

      <p className="muted">
        {config.enabled
          ? 'Токен хранится только на этом устройстве, один для всех приложений семьи, ' +
            'и в выгрузку данных не попадает. На iPhone у приложения с экрана «Домой» ' +
            'хранилище своё — там токен вписывается в каждое. ' +
            'Репозиторий должен быть приватным: в нём лежит всё, что записано в приложении.'
          : 'Пока выключено, данные живут только в этом браузере и никуда не уходят.'}
      </p>
    </Fold>
  )
}

/** Строка состояния. Видна и когда синхронизация выключена — там она молчит. */
function StatusLine() {
  const status = useSyncStatus()

  if (status.state === 'off') return null

  if (status.state === 'error') {
    return (
      <p className="error">
        {status.error}
        {status.pending > 0 && ` Ждут отправки: ${status.pending}.`}
      </p>
    )
  }

  if (status.state === 'syncing') return <p className="muted">Синхронизирую…</p>

  // Проигранная гонка (Р-62 «Дневников»): записи в очереди, делать ничего не надо.
  if (status.deferred) {
    return (
      <p className="muted">
        Другое устройство или окно отправляло в то же время. Повторю через {timeSpan(RETRY_MS)}
        {status.pending > 0 ? ` — ждут отправки ${status.pending}` : ''}.
      </p>
    )
  }

  const when = status.lastAt ? new Date(status.lastAt).toLocaleString('ru-RU') : null

  return (
    <p className="muted">
      {status.pending > 0 ? `Ждут отправки: ${status.pending}. ` : 'Всё отправлено. '}
      {when ? `Последний обмен: ${when}` : 'Обмена ещё не было'}
    </p>
  )
}

/** Токен общий (Я-35): что с ним делают здесь, то и во всех приложениях семьи устройства. */
const SHARED = 'Один для всех приложений семьи на этом устройстве'

/**
 * Токен вводится один раз и дальше не показывается.
 *
 * Показывать его нечем помочь: проверить глазами длинную строку всё равно
 * нельзя, а на чужом экране она лишняя. Заменить — вставить новый; прежний
 * действует, пока новый не записан целиком (Я-67). «Сохранён» — только когда
 * запись прошла.
 *
 * Токен лежит в общей базе семьи (Я-35): вписанный здесь, он появляется
 * в остальных приложениях, забытый — пропадает из всех. Поэтому «Забыть»
 * спрашивает (Я-41): случайное нажатие стоит токена везде.
 */
function TokenField({
  stored,
  editing,
  draft,
  onReplace,
  onForget,
  onDone,
}: {
  stored: boolean
  editing: boolean
  draft: Draft
  onReplace: () => void
  onForget: () => void
  onDone: () => void
}) {
  if (!editing) {
    return (
      <div className="field">
        Токен доступа
        <div className="row row--wrap">
          <span className="muted">Сохранён</span>
          <button type="button" className="btn" onClick={onReplace}>
            Заменить
          </button>
          <button type="button" className="btn btn--danger" onClick={onForget}>
            Забыть
          </button>
        </div>
        <span className="muted">{SHARED}: «Заменить» и «Забыть» — во всех сразу.</span>
      </div>
    )
  }

  return (
    <label className="field">
      Токен доступа — {SHARED.toLowerCase()}
      <input
        type="password"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        placeholder="github_pat_…"
        value={draft.typed()}
        onChange={(event) => draft.type(event.target.value)}
        {...whenDone(onDone)}
      />
      {draft.error() && <span className="error">{draft.error()}</span>}
      {stored && !draft.error() && <span className="muted">Прежний действует, пока новый не вставлен целиком.</span>}
    </label>
  )
}

/**
 * Срок жизни токена.
 *
 * Срок fine-grained токена выбирается при выпуске — до года или бессрочно
 * (Р-67 «Дневников»). Когда он выйдет, синхронизация просто перестанет работать,
 * и без этой строки причина будет неочевидна: приложение
 * ведь ничего не меняло. Дата берётся из заголовка ответа GitHub, а если
 * браузеру не разрешили его читать — вписывается руками один раз.
 */
function TokenExpiry({
  config,
  onSave,
}: {
  config: SyncConfig
  onSave: (day: string) => void
}) {
  const day = expiryDay(config.tokenExpires)

  if (config.token === '') return null

  if (day === null) {
    return (
      <label className="field">
        Когда истекает токен — GitHub показал дату при выдаче
        <input
          type="date"
          onChange={(event) => {
            // Год с клавиатуры набирается по цифре: 0002, 0020, 0202 — ещё не день.
            if (isDateStr(event.target.value) && event.target.value >= '2000') onSave(event.target.value)
          }}
        />
      </label>
    )
  }

  const left = daysBetween(today(), day)

  if (left < 0) {
    return (
      <p className="error">
        Токен истёк {formatDate(day)}. Перевыпусти его в GitHub и вставь новый —
        до этого синхронизация работать не будет.
      </p>
    )
  }

  return (
    <p className={left <= WARN_DAYS ? 'error' : 'muted'}>
      Токен действует до {formatDate(day)}
      {left <= WARN_DAYS && ` — осталось дней ${left}, пора перевыпускать`}.
    </p>
  )
}
