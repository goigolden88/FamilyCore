/**
 * «Сообщить об ошибке» (Р-66 «Делу Время»; механика «Дневников», Р-78 «Дневников»): журнал ошибок
 * и отчёт.
 *
 * Отчёт — только техника: ни записей, ни имени репозитория данных. Он уходит
 * в публичный issue или в мессенджер, и человек видит его целиком до отправки.
 * Тот же журнал проход синхронизации кладёт в репозиторий данных (Я-65) — что
 * в нём лежит, что вымарано и что туда не попадает, решает `core/errors.ts`.
 *
 * Сборка отчёта и адрес issue — чистые функции с тестами. Ниже — журнал:
 * ловля необработанных ошибок страницы и запись в `settings` базы приложения —
 * она приходит аргументом (Я-03).
 */

import type { KeyValue } from '../core/db.ts'
import { cleaned, ERROR_KEYS, ERROR_LOG_SIZE, isNoise, mergeErrors, settleClock } from '../core/errors.ts'
import type { AppError } from '../core/errors.ts'
import type { SyncState } from '../core/sync.ts'

/** Длиннее сообщение обрезается: стек минифицированной сборки ничего не скажет. */
const MESSAGE_MAX = 300

export { ERROR_LOG_SIZE }
export type { AppError }

/** Заголовок issue. Человек поправит его, прежде чем отправить. */
export const ISSUE_TITLE = 'Ошибка в приложении'

/** Новая ошибка — первой, повтор — счётом. Мусор в настройках отбрасывается. */
export function appendError(stored: unknown, error: AppError, size: number = ERROR_LOG_SIZE): AppError[] {
  return mergeErrors(stored, [error], size)
}

/** Первая строка сообщения, обрезанная. */
export function shortMessage(message: string): string {
  const first = message.split('\n')[0]?.trim() ?? ''
  const text = first === '' ? 'без текста' : first
  return text.length > MESSAGE_MAX ? `${text.slice(0, MESSAGE_MAX)}…` : text
}

// ─── Отчёт ─────────────────────────────────────────────────────────────────

export type ReportFacts = {
  /** Время сборки, ISO. */
  built: string
  schema: number
  userAgent: string
  installed: boolean
  /** Окно в CSS-пикселях и плотность экрана. */
  viewport: { width: number; height: number; ratio: number }
  /**
   * Только состояние. Текст ошибки синхронизации в отчёт не идёт: в нём
   * бывает имя репозитория данных, а issue публичный.
   */
  sync: SyncState
  errors: readonly AppError[]
}

const SYNC_WORDS: Record<SyncState, string> = {
  off: 'выключена',
  idle: 'включена, без ошибок',
  syncing: 'включена, идёт обмен',
  error: 'включена, последний обмен с ошибкой',
}

function when(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

/** Текст отчёта. Сверху — место для слов человека, ниже — техника. */
export function reportText(facts: ReportFacts): string {
  const { width, height, ratio } = facts.viewport
  const lines = [
    '**Что случилось**',
    '',
    '<что делал, чего ждал и что вышло — своими словами>',
    '',
    '---',
    '',
    `Сборка: ${when(facts.built)}`,
    `Схема данных: ${facts.schema}`,
    `Режим: ${facts.installed ? 'установлено иконкой' : 'во вкладке браузера'}`,
    `Окно: ${width}×${height}, плотность ${ratio}`,
    `Синхронизация: ${SYNC_WORDS[facts.sync]}`,
    `Браузер: ${facts.userAgent}`,
    '',
  ]

  if (facts.errors.length === 0) {
    lines.push('Ошибок приложение не записало.')
  } else {
    lines.push(`Ошибки приложения, последние ${facts.errors.length}:`)
    for (const error of facts.errors) {
      const again = (error.count ?? 1) > 1 ? ` · раз: ${error.count}, первый — ${when(error.first ?? error.at)}` : ''
      const older = error.built && error.built !== facts.built ? ` · сборка ${when(error.built)}` : ''
      lines.push(`- ${when(error.at)} · ${error.where} · ${error.message}${again}${older}`)
    }
  }

  return lines.join('\n')
}

/**
 * Адрес формы нового issue — из адреса сайта: `<владелец>.github.io/<репозиторий>/`
 * → `github.com/<владелец>/<репозиторий>`. Константы в коде нет, и форк
 * получает отчёты в свой репозиторий.
 *
 * null — сайт живёт не на GitHub Pages: разработка, свой домен. Тогда
 * остаются «Поделиться» и «Скопировать».
 */
export function issueUrl(
  place: { hostname: string; pathname: string },
  title: string,
  body: string,
): string | null {
  const owner = /^([a-z0-9-]+)\.github\.io$/i.exec(place.hostname)?.[1]
  if (!owner) return null

  // Сайт пользователя живёт в корне, и его репозиторий называется по адресу.
  const first = place.pathname.split('/').find((part) => part !== '')
  const repo = first === undefined || first.endsWith('.html') ? `${owner}.github.io` : first

  const query = new URLSearchParams({ title, body })
  return `https://github.com/${owner}/${repo}/issues/new?${query.toString()}`
}

// ─── Журнал ────────────────────────────────────────────────────────────────

/** Куда пишется журнал. Приходит в `listenErrors`; до этого ошибки ждут в памяти. */
let journal: KeyValue | null = null

/** Ещё не записанное, новое первым: копится, пока база занята или не открылась. */
let unsaved: AppError[] = []

/** Сверен ли журнал с часами: раз за запуск, вместе с первой записью. */
let settled = false

/** Идущая запись — одна: две ошибки разом не должны затереть друг друга. */
let saving: Promise<void> | null = null

/** Через сколько повторить не вышедшую запись. */
const SAVE_AGAIN_MS = 60_000

let again: ReturnType<typeof setTimeout> | null = null

/**
 * Экран, на котором случилась ошибка, — путь без запроса (Р-66 «Делу Время»). В запросе
 * здесь бывает текст из «Поделиться», `#/inbox?shared=…` (Р-16 «Делу Время»), а отчёт
 * уходит в публичный issue.
 */
export function screenPath(hash: string): string {
  const path = hash.split('?')[0] ?? ''
  return path === '' || path === '#' ? '#/' : path
}

/** Время сборки; у тестов ядра и у сборки без него — пусто. */
function buildTime(): string {
  return typeof __BUILD_TIME__ === 'string' ? __BUILD_TIME__ : ''
}

/**
 * Когда случилось. Раньше своей сборки ошибка случиться не могла: часы
 * устройства отстали, и по ним она сразу числилась бы давней.
 */
export function occurredAt(now: string, built: string): string {
  return now < built ? built : now
}

function record(message: string, source: string): void {
  if (isNoise(message, source)) return
  const built = buildTime()
  const error = cleaned({
    at: occurredAt(new Date().toISOString(), built),
    message,
    where: screenPath(location.hash),
    ...(built === '' ? {} : { built }),
  })
  // Сначала вымарать, потом резать: у обрезанной цитаты нет второй кавычки.
  unsaved = mergeErrors(unsaved, [{ ...error, message: shortMessage(error.message) }])
  void save()
}

/** Дописывает накопленное в журнал. Ошибка в цикле — одна запись в базу за раз, а не тысяча. */
function save(): Promise<void> {
  saving ??= (async () => {
    while (journal && (unsaved.length > 0 || !settled)) {
      const batch = unsaved
      unsaved = []
      try {
        const stored = await journal.get<unknown>(ERROR_KEYS.log)
        const moved = settled ? null : settleClock(stored, Date.now(), buildTime())
        if (moved || batch.length > 0) await journal.set(ERROR_KEYS.log, mergeErrors(moved ?? stored, batch))
        settled = true
      } catch {
        // Журнал — не повод падать. И не повод писать в журнал. База занята или
        // не открылась — помеха чаще уходит сама.
        unsaved = mergeErrors(batch, unsaved)
        again ??= setTimeout(() => {
          again = null
          void save()
        }, SAVE_AGAIN_MS)
        return
      }
    }
  })().then(() => {
    saving = null
    // Ошибка между концом записи и этим местом: её `save` получил уже законченную запись.
    return journal && unsaved.length > 0 && again === null ? save() : undefined
  })
  return saving
}

function stackOf(value: unknown): string {
  return value instanceof Error ? (value.stack ?? '') : ''
}

function describe(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}`
  return typeof value === 'string' ? value : 'без текста'
}

/**
 * Ловит необработанные ошибки страницы. Зовётся один раз из `main.tsx`,
 * до первого экрана: ошибка при отрисовке тоже должна попасть в журнал —
 * React 19 сообщает о ней событием `error` окна.
 *
 * `settings` — настройки базы приложения: журнал у каждого устройства свой.
 */
export function listenErrors(settings: KeyValue): void {
  journal = settings
  window.addEventListener('error', (event) => {
    record(event.error instanceof Error ? describe(event.error) : event.message, `${event.filename}\n${stackOf(event.error)}`)
  })
  window.addEventListener('unhandledrejection', (event) => {
    record(describe(event.reason), stackOf(event.reason))
  })
  void rememberBuild(settings)
  void save()
}

/** Какая сборка стоит здесь: по ней видно, повторялась ли ошибка на новой (Я-65). */
async function rememberBuild(settings: KeyValue): Promise<void> {
  const built = buildTime()
  if (built === '') return
  try {
    if ((await settings.get<string>(ERROR_KEYS.built)) !== built) await settings.set(ERROR_KEYS.built, built)
  } catch {
    // База не открылась — запишется следующим запуском.
  }
}

export async function readErrors(settings: KeyValue): Promise<AppError[]> {
  await save()
  // Отчёт уходит в публичный issue, а журнал могла записать прежняя сборка — ещё без вымарывания.
  return mergeErrors([], mergeErrors(await settings.get<unknown>(ERROR_KEYS.log), []).map(cleaned))
}

export async function clearErrors(settings: KeyValue): Promise<void> {
  await save()
  unsaved = []
  await settings.remove(ERROR_KEYS.log)
}
