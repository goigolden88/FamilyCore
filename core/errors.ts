/**
 * Ошибки приложения — от устройства до метаприложения (Я-65).
 *
 * Журнал ошибок у каждого устройства свой и лежит в `settings`: он не запись
 * человека и с соседним устройством не сливается. Чтобы ошибку увидели не только
 * на том телефоне, где она случилась, проход синхронизации кладёт журнал
 * в репозиторий данных **своим файлом устройства** — `.errors/<метка базы>.json`.
 * Чужой файл никто не читает и не пишет, поэтому драться двум устройствам не за
 * что, а срез итогов (Я-16) о них не знает.
 *
 * Здесь — чистая часть: что записывать, что вымарать, когда ради ошибок стоит
 * делать свой коммит и как метаприложение складывает файлы устройств. Ловит
 * ошибки страницы `ui/report.ts`, отправляет `core/sync.ts`.
 *
 * Папка начинается с точки нарочно: «Спросить ИИ» метаприложения такие пути не
 * берёт, а бот читает один `summary.json`.
 */

import { ERRORS_DIR, sortKeys } from './layout.ts'
import type { RepoFile } from './layout.ts'

// ─── Журнал устройства ─────────────────────────────────────────────────────

/** Ключи в `settings`. Не синхронизируются: у каждого устройства свои ошибки. */
export const ERROR_KEYS = {
  /** Сам журнал, новые первыми. */
  log: 'errorLog',
  /** Какая сборка здесь стоит: пишет страница, читает и работник. */
  built: 'errorBuilt',
  /** Что и когда уже отправлено: `Sent`. */
  sent: 'errorSent',
} as const

/** Одна ошибка страницы: когда, текст, на каком экране. Повторы — счётом. */
export type AppError = {
  /** Когда случилась последний раз, ISO. */
  at: string
  message: string
  where: string
  /** Когда случилась впервые; нет — тогда же. */
  first?: string
  /** Сколько раз; нет — один. */
  count?: number
  /** Сборка, на которой случилась последний раз, ISO. */
  built?: string
}

/** Сколько разных ошибок помнить. Повтор места не занимает. */
export const ERROR_LOG_SIZE = 10

/** Не повторялась столько дней — уходит из журнала, а за ним и из файла. */
export const ERROR_DAYS = 30

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000

export function isAppError(value: unknown): value is AppError {
  if (typeof value !== 'object' || value === null) return false
  const { at, message, where } = value as { at?: unknown; message?: unknown; where?: unknown }
  return typeof at === 'string' && typeof message === 'string' && typeof where === 'string'
}

/**
 * Одна ли это ошибка: тот же текст на том же экране. Слова с цифрами не в счёт —
 * иначе «нет записи 01H…» в цикле была бы каждый раз новой.
 */
export function kindOf({ message, where }: Pick<AppError, 'message' | 'where'>): string {
  return `${message.replace(/[\w-]*\d[\w-]*/g, '#')} @ ${where}`
}

function countOf({ count }: AppError): number {
  return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : 1
}

function firstOf({ first, at }: AppError): string {
  return typeof first === 'string' && first < at ? first : at
}

/**
 * Новые ошибки — поверх журнала; обе стороны — новыми вперёд. Повтор поднимает
 * строку наверх и прибавляет счёт. Мусор в настройках отбрасывается, лишнее —
 * с конца.
 */
export function mergeErrors(stored: unknown, added: readonly AppError[], size: number = ERROR_LOG_SIZE): AppError[] {
  const previous = Array.isArray(stored) ? stored.filter(isAppError) : []
  const kinds = new Map<string, AppError>()
  for (const error of [...added, ...previous]) {
    const kind = kindOf(error)
    const newer = kinds.get(kind)
    if (!newer) {
      kinds.set(kind, error)
      continue
    }
    const [one, two] = [firstOf(newer), firstOf(error)]
    kinds.set(kind, { ...newer, first: one < two ? one : two, count: countOf(newer) + countOf(error) })
  }
  return [...kinds.values()].slice(0, size)
}

// ─── Что вымарывается ──────────────────────────────────────────────────────

/** В кавычках остаётся только имя из кода: `amount`, `IDBObjectStore`, `norm.total`. */
const CODE_NAME = /^[A-Za-z_$][\w$.:-]{0,59}$/

function quoted(open: string, inside: string, close: string): string {
  return CODE_NAME.test(inside) ? `${open}${inside}${close}` : `${open}…${close}`
}

/**
 * Текст ошибки без содержимого записей, адресов и доступа. Ошибка уходит
 * в репозиторий данных и в отчёт, а отчёт — в публичный issue.
 *
 * Правило грубое: всё в кавычках, что не похоже на имя из кода, — многоточием.
 * Браузер цитирует там данные («"Привет"… is not valid JSON»), приложение —
 * названия. Потерять слово дешевле, чем показать запись.
 */
export function cleanMessage(message: string): string {
  const clean = message
    // JSON цитируется куском, с кавычками внутри: от первой до последней.
    .replace(/(?:\.{3})?"[\s\S]*"(?:\.{3})?(?= is not valid JSON)/g, '"…"')
    // Что после «?» в адресе: `#/inbox?shared=…`, аргументы ошибки React.
    .replace(/([^\s?]*[/#][^\s?]*)\?\S*/g, '$1')
    .replace(/\b(?:gh[a-z]_|github_pat_)\w+/g, '…')
    .replace(/(github\.com\/(?:repos\/)?|\/repos\/)[\w.-]+\/[\w.-]+/gi, '$1…')
    .replace(/(репозитори[а-яё]*\s+)[\w.-]+\/[\w.-]+/gi, '$1…')
    .replace(/(«)([^«»]*)(»)/g, (_, open, inside, close) => quoted(open, inside, close))
    // Вложенные «…»: после первого прохода внешние кавычки остались с многоточием внутри.
    .replace(/«[^»]*«[^»]*»[^«]*»/g, '«…»')
    .replace(/([“"])([^“”"]*)([”"])/g, (_, open, inside, close) => quoted(open, inside, close))
    .replace(/`([^`]*)`/g, (_, inside) => quoted('`', inside, '`'))
    // Одиночная кавычка — ещё и апостроф: «Can't find variable» не цитата.
    .replace(/(^|[\s([,:=])'([^'\n]*)'(?![\w'])/g, (_, before, inside) => before + quoted("'", inside, "'"))
    // Кавычка без пары — текст обрезан посреди цитаты.
    .replace(/«[^»]*$/, '«…')
  // Нечётная кавычка — туда же.
  return clean.split('"').length % 2 === 0 ? clean.replace(/"[^"]*$/, '"…') : clean
}

/**
 * Экран без частей, где бывает содержимое: id записи, день, название. Остаются
 * слова адреса — `#/entries`, `#/cycle/…`. Запроса здесь уже нет.
 */
export function cleanWhere(where: string): string {
  return where
    .split('?', 1)[0]!
    .split('/')
    .map((part) => (part === '' || part === '#' || /^[A-Za-z][A-Za-z-]{0,23}$/.test(part) ? part : '…'))
    .join('/')
}

// ─── Что не ошибка приложения ──────────────────────────────────────────────

const NOISE: readonly RegExp[] = [
  // Браузер отложил перерасчёт размеров на кадр.
  /ResizeObserver loop/i,
  // Чужой скрипт: браузер прячет и текст, и место.
  /^Script error\.?$/i,
  // Обрыв сети: Chrome, Firefox, Safari; предел ожидания; клиент GitHub ядра.
  /Failed to fetch|NetworkError when attempting|Load failed|network connection was lost|Internet connection appears/i,
  /^(?:AbortError|TimeoutError)\b/,
  /Нет связи с GitHub|GitHub не отвечает/,
  // Проверка новой версии без сети.
  /ServiceWorker[\s\S]*(?:fetching the script|failed to fetch|load failed|network)/i,
]

/**
 * Скрипт расширения браузера — по первому адресу: файл ошибки или верх стека.
 * Не по любому: расширение, обернувшее `fetch`, стоит в середине и нашего стека.
 */
const EXTENSION = /^(?:(?:chrome|moz|safari|safari-web)-extension|webkit-masked-url)$/i

/** Шум: чинить в приложении нечего. `source` — файл и стек, какие есть. */
export function isNoise(message: string, source = ''): boolean {
  const scheme = /([a-z][\w-]*):\/\//i.exec(source)?.[1] ?? ''
  return EXTENSION.test(scheme) || NOISE.some((pattern) => pattern.test(message))
}

// ─── Файл устройства ───────────────────────────────────────────────────────

/** Ошибка в файле — все поля на месте. */
export type SentError = Required<AppError>

export type DeviceErrors = {
  /** Устройство словами: «Android, Chrome». */
  device: string
  /** Сборка, которая стоит там сейчас, ISO; пусто — ошибок нет. */
  built: string
  errors: SentError[]
}

/** Версия формы файла. Новые необязательные поля — без нового номера. */
export const ERRORS_FORMAT = 1

/** Как браузер подписан в `userAgent` → как его зовут. Chrome называет себя и Safari, Edge — ещё и Chrome: редкие первыми. */
const BROWSERS: readonly (readonly [string, string])[] = [
  ['Firefox', 'Firefox'],
  ['FxiOS', 'Firefox'],
  ['Edg', 'Edge'],
  ['OPR', 'Opera'],
  ['SamsungBrowser', 'Samsung Internet'],
  ['YaBrowser', 'Яндекс Браузер'],
  ['CriOS', 'Chrome'],
  ['Chrome', 'Chrome'],
  ['Safari', 'Safari'],
]

/** Устройство словами. Не весь `userAgent`: номер версии в нём менялся бы сам. */
export function deviceWord(userAgent: string): string {
  const system = ['iPhone', 'iPad', 'Android', 'Windows', 'Macintosh', 'Linux'].find((sign) => userAgent.includes(sign))
  const browser = BROWSERS.find(([sign]) => userAgent.includes(sign))?.[1]
  return [system === 'Macintosh' ? 'Mac' : system, browser].filter(Boolean).join(', ') || 'устройство'
}

/**
 * Журнал → то, что уедет: без давно не повторявшихся и ещё раз вымаранное —
 * в журнале лежат и записанные прежней сборкой. Время впереди часов не
 * отбрасывается: врали часы, а ошибка была.
 */
export function sendable(stored: unknown, now: number): SentError[] {
  const clean = (Array.isArray(stored) ? stored.filter(isAppError) : [])
    .filter(({ at }) => !(now - Date.parse(at) > ERROR_DAYS * DAY_MS))
    .filter(({ message }) => !isNoise(message))
    .map((error) => ({ ...error, message: cleanMessage(error.message), where: cleanWhere(error.where) }))
  return mergeErrors([], clean).map((error) => ({
    at: error.at,
    message: error.message,
    where: error.where,
    first: firstOf(error),
    count: countOf(error),
    built: typeof error.built === 'string' ? error.built : '',
  }))
}

/** Файл устройства. Ошибок нет — без сборки: иначе пустой переписывался бы каждым обновлением. */
export function errorsFile(id: string, { device, built, errors }: DeviceErrors): RepoFile {
  const value = { format: ERRORS_FORMAT, device, built: errors.length === 0 ? '' : built, errors }
  return { path: `${ERRORS_DIR}/${id}.json`, content: `${JSON.stringify(sortKeys(value), null, 2)}\n` }
}

/** Когда отправлено последний раз и какие ошибки там были. */
export type Sent = { at: number; kinds: string }

export function sentNow(errors: readonly AppError[], now: number): Sent {
  return { at: now, kinds: JSON.stringify(errors.map(kindOf).sort()) }
}

/**
 * Стоят ли ошибки своего коммита. С записями человека файл едет всегда — коммит
 * и так есть; сам по себе — если ошибка новая, и то не чаще раза в час, а
 * подросший счёт прежних — раз в день. Поэтому ошибка в цикле не превращается
 * в поток коммитов.
 */
export function worthCommit(sent: Sent | undefined, errors: readonly AppError[], now: number): boolean {
  if (sent === undefined) return errors.length > 0
  const pause = sentNow(errors, now).kinds === sent.kinds ? DAY_MS : HOUR_MS
  // Часы перевели — отправленное может оказаться «в будущем»: ждать его незачем.
  return !(Math.abs(now - sent.at) < pause)
}

// ─── Читатель — метаприложение ─────────────────────────────────────────────

/** Файл ли это ошибок устройства. */
export function isErrorsPath(path: string): boolean {
  return new RegExp(`^\\${ERRORS_DIR}/[\\w-]+\\.json$`).test(path)
}

/**
 * Файл устройства; непонятный — null, непонятная ошибка в нём пропускается:
 * чужая поломка не должна спрятать остальное.
 */
export function parseErrors(text: string): DeviceErrors | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const { format, device, built, errors } = value as { [key: string]: unknown }
  if (format !== ERRORS_FORMAT || !Array.isArray(errors)) return null
  return {
    device: typeof device === 'string' ? device : 'устройство',
    built: typeof built === 'string' ? built : '',
    errors: errors.filter(isAppError).map((error) => ({
      at: error.at,
      message: error.message,
      where: error.where,
      first: firstOf(error),
      count: countOf(error),
      built: typeof error.built === 'string' ? error.built : '',
    })),
  }
}

/** Ошибка приложения по всем его устройствам. */
export type FamilyError = {
  /** Одна и та же между чтениями — ключ строки. */
  kind: string
  message: string
  where: string
  /** Сколько раз на всех устройствах. */
  count: number
  first: string
  last: string
  /** Самая поздняя сборка, на которой она случалась; пусто — неизвестна. */
  built: string
  /** Устройства словами, без повторов. */
  devices: string[]
  /** На всех её устройствах уже стоит сборка новее, и там её не было. Возможно, починена. */
  quiet: boolean
  /** Что уже видно: для «Скрыть». */
  marks: string[]
}

/** Файлы устройств одного приложения → ошибки, поздние первыми. `id` — путь файла. */
export function gatherErrors(files: readonly { id: string; file: DeviceErrors }[]): FamilyError[] {
  const kinds = new Map<string, FamilyError>()
  for (const { id, file } of [...files].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    for (const error of file.errors) {
      const kind = kindOf(error)
      const mark = JSON.stringify([id, kind, error.count, error.at])
      const quiet = error.built !== '' && file.built > error.built
      const known = kinds.get(kind)
      if (!known) {
        const { message, where, count, first, built } = error
        kinds.set(kind, { kind, message, where, count, first, last: error.at, built, devices: [file.device], quiet, marks: [mark] })
        continue
      }
      known.count += error.count
      if (error.first < known.first) known.first = error.first
      if (error.at > known.last) {
        known.last = error.at
        known.message = error.message
      }
      if (error.built > known.built) known.built = error.built
      if (!known.devices.includes(file.device)) known.devices.push(file.device)
      known.quiet = known.quiet && quiet
      known.marks.push(mark)
    }
  }
  return [...kinds.values()].sort((a, b) => (a.last === b.last ? (a.kind < b.kind ? -1 : 1) : a.last < b.last ? 1 : -1))
}

/**
 * Скрыта ли ошибка: всё, что в ней есть, человек уже видел. Повторилась где
 * угодно — отметка другая, и ошибка возвращается. По отметкам, а не по времени:
 * часы телефона могут отставать.
 */
export function isHidden(error: FamilyError, seen: ReadonlySet<string>): boolean {
  return error.marks.every((mark) => seen.has(mark))
}
