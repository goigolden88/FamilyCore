/**
 * Локальное хранилище.
 *
 * Единственное место в приложении, которое знает про IndexedDB. Модули,
 * экраны и синхронизация ходят только сюда — это позволяет заменить
 * хранилище правкой одного файла (docs/02-Архитектура.md, «Правила»).
 *
 * Что здесь важно и почему:
 *
 * — Удаление всегда мягкое. Запись получает `deleted: true` и остаётся
 *   навсегда. Если метки вычищать, второе устройство при следующей
 *   синхронизации воскресит запись (Р-07 «Дневников»).
 *
 * — Изменённые записи копятся в хранилище `dirty` ссылками `{store, id}`.
 *   Во что они свернутся — в файлы `cycles/2026.json` или в запросы
 *   к бэкенду — решает `sync`, не `db` (Р-18 «Дневников»).
 *
 * — У записи три разных происхождения, и путать их нельзя:
 *   правка на устройстве двигает `updatedAt` и метит запись грязной,
 *   пришедшее с сервера не делает ни того ни другого, загруженное
 *   из файла метится грязным, но `updatedAt` сохраняет чужой.
 *   `updatedAt` — то, на чём держится правило слияния, трогать его
 *   при переносе нельзя.
 *
 * Ядро про приложение не знает (Р-47 «Трапезы»): имя базы, версия схемы,
 * хранилища, индексы и миграции приходят `AppConfig`. Приложение создаёт
 * базу один раз, в `src/app/core.ts`, и дальше ходит к ней только так.
 */

import { nowIso, stampAfter, today } from './dates.ts'
import { demoDbName, isDemo } from './demo.ts'
import { applyEdit, sameValue } from './edited.ts'
import type { Edited, EditOptions } from './edited.ts'
import { ulid } from './id.ts'
import { sortKeys } from './layout.ts'
import { checkConfig } from './model.ts'
import type { AppConfig, Base, Migration, StoreMap, StoreOf } from './model.ts'

/** Откуда пришла запись. Определяет, двигать ли `updatedAt` и метить ли грязной. */
export type Origin =
  /** Правка на этом устройстве */
  | 'local'
  /** Прилетело с сервера при синхронизации */
  | 'remote'
  /** Загружено из файла экспорта */
  | 'imported'

export type DirtyRef<R extends StoreMap = StoreMap> = {
  store: StoreOf<R>
  id: string
  /** `updatedAt` записи на момент пометки. Нужен, чтобы `clearDirty`
   *  не стёр пометку, поставленную уже после начала отправки. */
  at: string
}

/** Все синхронизируемые хранилища с записями — форма слепка и чтения «всё разом». */
export type StoreData<R extends StoreMap> = { [S in StoreOf<R>]: R[S][] }

export type Snapshot<R extends StoreMap = StoreMap> = {
  /** Чья копия — `dbName` приложения (Я-52). В копиях до 23.12.2026 поля нет. */
  app?: string
  schemaVersion: number
  exportedAt: string
  data: StoreData<R>
}

/** Что и откуда записалось. Больше про изменение никто ничего не обещает. */
export type ChangeEvent<R extends StoreMap = StoreMap> = {
  store: StoreOf<R>
  origin: Origin
  /** Сколько записей затронуто. Ноль сюда не приходит. */
  count: number
}

/** Простое хранилище «ключ — значение» поверх одного объектного хранилища. */
export type KeyValue = {
  get<T>(key: string): Promise<T | undefined>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
  keys(): Promise<string[]>
}

/**
 * Что искать по индексу (Я-08): ключ — точное совпадение, диапазон — границы
 * включительно, любая может не быть. `IDBKeyRange` наружу не выходит:
 * к IndexedDB ходит только этот файл.
 */
export type IndexMatch = string | number | { from?: string | number; to?: string | number }

function keyRange(match: IndexMatch): IDBKeyRange | undefined {
  if (typeof match !== 'object') return IDBKeyRange.only(match)
  const { from, to } = match
  if (from !== undefined && to !== undefined) return IDBKeyRange.bound(from, to)
  if (from !== undefined) return IDBKeyRange.lowerBound(from)
  if (to !== undefined) return IDBKeyRange.upperBound(to)
  return undefined
}

// ─── Обёртки над IDBRequest ────────────────────────────────────────────────

function req<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('Запрос к базе не прошёл'))
  })
}

function finished(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('Транзакция не прошла'))
    tx.onabort = () => reject(tx.error ?? new Error('Транзакция отменена'))
  })
}

// ─── Версии схемы ──────────────────────────────────────────────────────────

/**
 * Можно ли принять данные со схемой `fileVersion`. Кидает с объяснением, если нет.
 *
 * Отставание схемы само по себе не мешает: добавление модуля поднимает версию,
 * но записей прошлых модулей не касается. Отвергать выгрузку месячной давности
 * из-за появления нового хранилища — терять единственную копию данных на ровном
 * месте. Мешает только изменение формы записей, и ровно его тут и ищем
 * (Р-24 «Дневников»).
 *
 * Договор семьи (02-Архитектура, «schemaVersion»): то же правило у файла-копии
 * и у репозитория данных.
 */
export function checkSnapshotVersion(
  fileVersion: number,
  steps: readonly Migration[],
  current: number,
): void {
  if (fileVersion > current) {
    throw new Error(
      `Файл сделан в более новой версии приложения (схема ${fileVersion}, ` +
        `здесь ${current}). Обновите приложение.`,
    )
  }
  if (fileVersion === current) return

  const blocking = steps.filter(
    (step) => step.to > fileVersion && step.to <= current && !step.additive,
  )
  if (blocking.length === 0) return

  throw new Error(
    `Файл со схемой ${fileVersion}, здесь ${current}. С тех пор изменилась форма ` +
      `записей (${blocking.map((step) => step.note).join('; ')}), ` +
      'а миграция содержимого файла не написана.',
  )
}

/**
 * Ключ в `meta`: с какой версии схемы код уживается с этой базой — дальше были
 * только добавления. Пишется вместе с миграциями, читает его страница, отставшая
 * от базы (Я-55).
 */
const WORKS_FROM = 'worksFrom'

/**
 * Ключ в `meta`: метка базы, своя у каждой заведённой. По ней страница узнаёт,
 * что открыла заново ту же базу, а не пустую на месте стёртой (Я-56). Ею же
 * подписан файл ошибок этого устройства (Я-65).
 */
export const BASE_ID = 'baseId'

/** Базу стёрли, пока страница открыта (Я-56). */
function wiped(): Error {
  return new Error(
    'Данные приложения на этом устройстве стёрты. Скопируйте набранное и перезагрузите страницу: ' +
      'с синхронизацией записи вернутся с сервера.',
  )
}

// ─── Чья версия победит ────────────────────────────────────────────────────

/** Чья версия остаётся при равном `updatedAt`: здешняя или с сервера (Я-53). */
export type Ties = 'local' | 'server'

/**
 * Побеждает ли пришедшая с сервера версия лежащую: поздняя, а при равном
 * времени — серверная (Я-53).
 *
 * «При ничьей оставить своё» — не правило, а развод: каждое устройство держит
 * своё и на каждом обмене переписывает файл соседа. Какая из двух лучше,
 * по записи не узнать, а сервер один на всех — на его версии и сходятся.
 * Кроме одного: живая против удалённой — остаётся живая. Лишнее удаляют ещё
 * раз, а о пропавшей правке никто не узнает.
 */
function serverWins(incoming: Base, current: Base): boolean {
  if (incoming.updatedAt !== current.updatedAt) return incoming.updatedAt > current.updatedAt
  if (!incoming.deleted !== !current.deleted) return !incoming.deleted
  // Текст — как в файле репозитория: порядок ключей у записи свой на каждом устройстве.
  return JSON.stringify(sortKeys(incoming)) !== JSON.stringify(sortKeys(current))
}

// ─── Постоянное хранилище ──────────────────────────────────────────────────

/**
 * Просит у браузера постоянное хранилище (Р-61 «Дневников»). Без него браузер вправе
 * стереть базу при нехватке места, а Safari на iPhone — и за долгое
 * неиспользование. Отказ не ошибка: работать можно и так.
 */
async function persist(): Promise<boolean> {
  try {
    if (typeof navigator === 'undefined' || typeof navigator.storage?.persist !== 'function') {
      return false
    }
    if (await navigator.storage.persisted()) return true
    return await navigator.storage.persist()
  } catch {
    return false
  }
}

/** Дал ли браузер постоянное хранилище. Null — браузер об этом не сообщает. */
async function persisted(): Promise<boolean | null> {
  try {
    if (typeof navigator === 'undefined' || typeof navigator.storage?.persisted !== 'function') {
      return null
    }
    return await navigator.storage.persisted()
  } catch {
    return null
  }
}

// ─── Общая база семьи ──────────────────────────────────────────────────────

/**
 * Имя общей базы ядра на origin (Я-35). Не приложения: в договоре,
 * «Устройство и origin», имя занято.
 */
export const FAMILY_DB = 'family'

/** Что лежит в общей базе: одно на все приложения семьи устройства. */
export type Family = {
  /** Токен «семья». null — на этом устройстве не вписан. */
  token: string | null
  /** Когда истекает: заголовок GitHub или день руками. null — неизвестно. */
  expires: string | null
  /** Имена репозиториев данных по `dbName` приложения: `владелец/имя`. */
  repos: Record<string, string>
}

/**
 * Вторая общая база (Я-58): что сейчас просит внимания в каждом приложении
 * устройства. Отдельная, потому что в `family` хранилища не добавить: она
 * открывается без номера версии (Я-40).
 */
export const NEARBY_DB = 'nearby'

/** Хранилища общих баз. */
const SHARED = { [FAMILY_DB]: ['token', 'repos'], [NEARBY_DB]: ['apps'] } as const
type SharedName = keyof typeof SHARED

/**
 * Открывает общую базу на одно действие.
 *
 * Без номера версии (Я-40): старое ядро открывает базу, поднятую новым,
 * и работает с тем, что знает. Номер у старого ядра на поднятой базе — это
 * `VersionError`, то есть сосед ломается от обновления другого приложения.
 * Поэтому дальше — только добавление хранилищ и ключей.
 */
function openShared(name: SharedName): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name)

    // Сюда попадает только свежая база: без номера версия не поднимается.
    request.onupgradeneeded = () => {
      for (const store of SHARED[name]) request.result.createObjectStore(store, { keyPath: 'key' })
    }

    request.onsuccess = () => {
      const database = request.result
      database.onversionchange = () => database.close()
      resolve(database)
    }

    request.onerror = () => reject(request.error ?? new Error(`Общая база ${name} не открылась`))
    // `onblocked` — не ошибка: соседние соединения живут одно действие,
    // запрос их дождётся.
  })
}

/** Открыл — одна транзакция — закрыл (Я-35): долгого соединения нет. */
async function inShared<T>(
  name: SharedName,
  mode: IDBTransactionMode,
  work: (tx: IDBTransaction) => Promise<T>,
): Promise<T> {
  const database = await openShared(name)
  try {
    const tx = database.transaction(SHARED[name], mode)
    const done = finished(tx)
    // Упавшая работа отменяет транзакцию — ошибка уйдёт от `work`, не отсюда.
    done.catch(() => {})
    const result = await work(tx)
    await done
    return result
  } finally {
    database.close()
  }
}

function inFamily<T>(
  mode: IDBTransactionMode,
  work: (stores: { token: IDBObjectStore; repos: IDBObjectStore }) => Promise<T>,
): Promise<T> {
  return inShared(FAMILY_DB, mode, (tx) => work({ token: tx.objectStore('token'), repos: tx.objectStore('repos') }))
}

async function valueOf(store: IDBObjectStore, key: string): Promise<string | null> {
  const row = await req<{ key: string; value: unknown } | undefined>(store.get(key))
  return typeof row?.value === 'string' && row.value !== '' ? row.value : null
}

/**
 * Общая база семьи (Я-35, Я-37, Я-40…Я-42): токен «семья», его срок и имена
 * репозиториев данных. Своего состояния нет: каждое действие читает базу.
 *
 * Синхронизация приложения (`createSync`) ходит сюда сама. Приложение без
 * синхронизации — метаприложение (Я-29) — берёт отсюда токен для чтения
 * срезов и пишет имена из своего списка в пустые места.
 */
export const family = {
  async read(): Promise<Family> {
    return inFamily('readonly', async ({ token, repos }) => {
      const [value, expires, rows] = await Promise.all([
        valueOf(token, 'token'),
        valueOf(token, 'expires'),
        req<{ key: string; value: unknown }[]>(repos.getAll()),
      ])
      const names: Record<string, string> = {}
      for (const row of rows) {
        if (typeof row.value === 'string' && row.value !== '') names[row.key] = row.value
      }
      return { token: value, expires, repos: names }
    })
  },

  /**
   * Новый токен — для всех приложений устройства. Срок прежнего стирается
   * той же транзакцией (Я-42): у нового он другой, а до первого ответа
   * GitHub неизвестен. Пустой — то же, что «Забыть».
   */
  async setToken(value: string): Promise<void> {
    const trimmed = value.trim()
    await inFamily('readwrite', async ({ token }) => {
      if (trimmed === '') token.delete('token')
      else token.put({ key: 'token', value: trimmed })
      token.delete('expires')
    })
  },

  /** `of` — чей это срок: сменили или забыли токен, пока ждали ответа, — чужой не пишется (Я-67). */
  async setExpires(value: string | null, of?: string): Promise<void> {
    await inFamily('readwrite', async ({ token }) => {
      if (of !== undefined && (await valueOf(token, 'token')) !== of) return
      if (value) token.put({ key: 'expires', value })
      else token.delete('expires')
    })
  },

  /** Забыть токен — во всех приложениях семьи на этом устройстве (Я-41). Имена остаются. */
  async forgetToken(): Promise<void> {
    await inFamily('readwrite', async ({ token }) => {
      token.delete('token')
      token.delete('expires')
    })
  },

  /**
   * Имя репозитория данных приложения. Занятое место переписывается —
   * это действие человека: своё имя на экране синхронизации или в «Семье»
   * метаприложения (Я-37). Пустое — удалить.
   */
  async setRepo(dbName: string, repo: string): Promise<void> {
    const trimmed = repo.trim()
    await inFamily('readwrite', async ({ repos }) => {
      if (trimmed === '') repos.delete(dbName)
      else repos.put({ key: dbName, value: trimmed })
    })
  },

  /**
   * Имена из списка метаприложения — только в пустые места (Я-37): занятое
   * вписал человек, и молча его не переписывают. Отдаёт, какие `dbName`
   * записаны.
   */
  async fillRepos(names: Readonly<Record<string, string>>): Promise<string[]> {
    return inFamily('readwrite', async ({ repos }) => {
      const written: string[] = []
      for (const [dbName, repo] of Object.entries(names)) {
        const trimmed = repo.trim()
        if (trimmed === '' || (await valueOf(repos, dbName)) !== null) continue
        repos.put({ key: dbName, value: trimmed })
        written.push(dbName)
      }
      return written
    })
  },

  /**
   * Переезд давних полей приложения (Я-35, Я-41): чего в общей нет — туда,
   * что есть — остаётся. Одной транзакцией: два приложения, переезжающие
   * разом, не затрут друг друга. Срок едет только вместе со своим токеном —
   * к чужому он не относится. Зовёт `createSync`; удалить свои поля после —
   * его дело.
   */
  async adopt(
    dbName: string,
    own: { token?: string | undefined; expires?: string | undefined; repo?: string | undefined },
  ): Promise<void> {
    const token = own.token?.trim() ?? ''
    const repo = own.repo?.trim() ?? ''
    await inFamily('readwrite', async (stores) => {
      if (token !== '' && (await valueOf(stores.token, 'token')) === null) {
        stores.token.put({ key: 'token', value: token })
        if (own.expires) stores.token.put({ key: 'expires', value: own.expires })
        else stores.token.delete('expires')
      }
      if (repo !== '' && (await valueOf(stores.repos, dbName)) === null) {
        stores.repos.put({ key: dbName, value: repo })
      }
    })
  },
}

/**
 * Общая база `nearby` (Я-58). Что в ней лежит и как это читать —
 * `core/nearby.ts`: сосед бывает на другом ядре, поэтому значение здесь
 * неизвестного вида и проверяется при чтении.
 */
export const nearby = {
  /** По `dbName` приложения. */
  async read(): Promise<Record<string, unknown>> {
    return inShared(NEARBY_DB, 'readonly', async (tx) => {
      const rows = await req<{ key: string; value: unknown }[]>(tx.objectStore('apps').getAll())
      return Object.fromEntries(rows.map(({ key, value }) => [key, value]))
    })
  },

  async put(dbName: string, value: unknown): Promise<void> {
    await inShared(NEARBY_DB, 'readwrite', async (tx) => {
      tx.objectStore('apps').put({ key: dbName, value })
    })
  },
}

// ─── База приложения ───────────────────────────────────────────────────────

/**
 * Стереть базу целиком — демо-базу на выходе и перед новым входом (Я-44).
 * Соединения этой страницы закрываются сами (`onversionchange`); база,
 * открытая другой вкладкой, — ошибка: стирать её молча из-под вкладки нельзя.
 */
export function deleteBase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error ?? new Error(`База ${name} не стёрлась`))
    request.onblocked = () =>
      reject(new Error('База занята другой вкладкой приложения. Закройте её и попробуйте снова.'))
  })
}

/**
 * База приложения по его конфигу. Зовётся один раз — из `src/app/core.ts`;
 * две базы одного имени на странице поделили бы соединение и слушателей
 * неправильно.
 *
 * Демо (Я-44) — по признаку `localStorage` (`core/demo.ts`), прочитанному
 * здесь один раз: база `<dbName>-demo`, настоящая не открывается. Тесты
 * передают режим сами.
 */
export function createDb<R extends StoreMap>(
  config: AppConfig<R>,
  options: { demo?: boolean } = {},
) {
  checkConfig(config)

  const demo = (options.demo ?? isDemo(config)) && config.demo !== undefined
  const name = demo ? demoDbName(config.dbName) : config.dbName

  type S_ = StoreOf<R>
  const SYNCED: readonly S_[] = config.stores

  /**
   * Оповещение об изменениях.
   *
   * `db` просто объявляет, что записал; кто на это подпишется — его дело.
   * Так синхронизация узнаёт, что пора отправлять, а экраны — что данные
   * приехали с другого устройства, и при этом `db` по-прежнему не знает
   * ни про `sync`, ни про модули.
   */
  const changeListeners = new Set<(event: ChangeEvent<R>) => void>()

  function onChange(listener: (event: ChangeEvent<R>) => void): () => void {
    changeListeners.add(listener)
    return () => {
      changeListeners.delete(listener)
    }
  }

  /**
   * Записи пришли не через это соединение: их принёс работник, пока экран был
   * открыт (Я-51), или записало соседнее окно (Я-66). База общая и уже новая —
   * экранам остаётся перечитать.
   */
  function changedOutside(store: string): void {
    if ((SYNCED as readonly string[]).includes(store)) announce({ store: store as S_, origin: 'remote', count: 1 })
  }

  function announce(event: ChangeEvent<R>): void {
    for (const listener of changeListeners) {
      // Упавший слушатель не должен ронять запись: она уже прошла.
      try {
        listener(event)
      } catch {
        // Некому сообщить: сюда попадает только ошибка самого подписчика.
      }
    }
  }

  // ─── Соседние окна ───────────────────────────────────────────────────────

  /**
   * Канал «в базе новое» между окнами и работником одного приложения (Я-66):
   * каждый говорит о записанном собой и слушает остальных. Без него окно,
   * открытое раньше, держит старую запись и первой же правкой стирает чужую.
   *
   * Объект — один на страницу, и слушает, и пишет: своего сообщения канал
   * не возвращает. Имя и вид сообщения — прежние (Я-51): рядом бывает
   * окно или работник на прежнем ядре. Нет канала у браузера — живём без него.
   */
  let neighbours: BroadcastChannel | null = null

  function listenNeighbours(): BroadcastChannel | null {
    if (neighbours || typeof BroadcastChannel === 'undefined') return neighbours
    neighbours = new BroadcastChannel(`${name}:changed`)
    neighbours.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (Array.isArray(data)) for (const store of data) changedOutside(String(store))
    }
    // В node открытый канал не дал бы процессу закончиться; у браузера метода нет.
    ;(neighbours as { unref?: () => void }).unref?.()
    return neighbours
  }

  /** Только после того, как запись легла: сосед перечитает сразу. */
  function tellNeighbours(store: S_): void {
    try {
      listenNeighbours()?.postMessage([store])
    } catch {
      // Канал закрыт вместе со страницей — запись от этого не хуже.
    }
  }

  // ─── Соединение ──────────────────────────────────────────────────────────

  let connection: Promise<IDBDatabase> | null = null

  /** Метка базы, которую эта страница уже открывала; null — ещё не открывала. */
  let known: string | null = null
  /** Открывала, а метка не записалась: место кончилось. */
  const UNMARKED = ''
  /** Базу стёрли: такой метки нет ни у какой, и страница больше ничего не примет. */
  const LOST = 'стёрта'

  /** Закрытые соединения: закрыть могут раньше, чем открывший начал работать. */
  const gone = new WeakSet<IDBDatabase>()

  function open(): Promise<IDBDatabase> {
    if (connection) return connection
    listenNeighbours()

    let created = false
    const mine: Promise<IDBDatabase> = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, config.schemaVersion)

      request.onupgradeneeded = (event) => {
        const tx = request.transaction
        if (!tx) {
          reject(new Error('Обновление базы без транзакции'))
          return
        }
        created = event.oldVersion === 0
        upgrade(request.result, tx, event.oldVersion)
        if (demo && event.oldVersion === 0) {
          try {
            fillDemo(tx)
          } catch (error) {
            tx.abort()
            reject(new Error(`Демо не собралось: ${error instanceof Error ? error.message : String(error)}`))
          }
        }
      }

      request.onsuccess = () => resolve(yielding(request.result))

      request.onerror = () => {
        const error = request.error
        if (error?.name === 'VersionError') resolve(openRaised())
        else reject(error ?? new Error('База не открылась'))
      }
      request.onblocked = () =>
        reject(new Error('База занята другой вкладкой приложения. Закройте её и обновите страницу.'))
    }).then((database) => sameBase(database, created))
    connection = mine

    // Провал не кешируем: следующий вызов должен попробовать заново. Открытое
    // тем временем другое соединение — не наше, его не трогаем.
    mine.catch(() => {
      if (connection === mine) connection = null
    })

    return mine
  }

  /**
   * Та ли это база, что была. Стёртую открытие заводит заново пустой — здесь
   * или в другой вкладке, — и проход отправил бы пустоту на сервер поверх
   * настоящих файлов. Метку ставит первый, кто открыл базу без неё.
   *
   * Не записалась — кончилось место — работаем без неё: прочитать и выгрузить
   * копию данных человек обязан мочь. Тогда чужой считается только база,
   * заведённая этим же открытием.
   *
   * Соединение могли закрыть раньше, чем оно пригодилось: страница и работник
   * новой версии стартуют разом. Тогда открываем заново.
   */
  async function sameBase(database: IDBDatabase, created: boolean): Promise<IDBDatabase> {
    if (gone.has(database)) return open()
    let id: string | undefined
    try {
      id = await markOf(database)
    } catch (error) {
      if (gone.has(database)) return open()
      if (known !== null && known !== UNMARKED) throw error
    }

    if (known !== null && (created || (known !== UNMARKED && known !== id))) {
      known = LOST
      database.close()
      throw wiped()
    }
    known = id ?? UNMARKED
    return gone.has(database) ? open() : database
  }

  /** Метка базы; нет — ставит. */
  async function markOf(database: IDBDatabase): Promise<string> {
    const tx = database.transaction('meta', 'readwrite')
    const store = tx.objectStore('meta')
    const row = await req<{ value: string } | undefined>(store.get(BASE_ID))
    const id = row?.value ?? ulid()
    if (!row) store.put({ key: BASE_ID, value: id })
    await finished(tx)
    return id
  }

  /**
   * Другая вкладка запросила версию выше. Не отпустим соединение —
   * её обновление зависнет молча, и она останется на старой схеме.
   *
   * Закрыл сам браузер — следующее обращение откроет базу заново, иначе каждая
   * запись отказывала бы до перезапуска. Стёртую не примет: `sameBase`.
   */
  function yielding(database: IDBDatabase): IDBDatabase {
    database.onversionchange = () => {
      database.close()
      gone.add(database)
      connection = null
    }
    database.onclose = () => {
      gone.add(database)
      connection = null
    }
    return database
  }

  /**
   * Базу уже подняла новая версия приложения — из другого окна или работник, —
   * а эта страница ещё прежняя: обновление ждёт, пока человек допишет (Я-55).
   * Записать набранное она обязана.
   *
   * С добавленным позже прежний код уживается — ровно это значит `additive`;
   * по какую версию так, база говорит сама (`WORKS_FROM`). Форма записей
   * изменилась — пускать нельзя: он записал бы старую поверх новой.
   */
  function openRaised(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name)
      request.onerror = () => reject(request.error ?? new Error('База не открылась'))
      request.onsuccess = () => {
        const database = yielding(request.result)
        const row = req<{ value: unknown } | undefined>(
          database.transaction('meta', 'readonly').objectStore('meta').get(WORKS_FROM),
        )
        const refuse = () => {
          database.close()
          reject(
            new Error('Приложение обновилось, а здесь открыта прежняя версия. Скопируйте набранное и обновите страницу.'),
          )
        }
        row.then((found) => {
          if (typeof found?.value === 'number' && found.value <= config.schemaVersion) resolve(database)
          else refuse()
        }, refuse)
      }
    })
  }

  /**
   * Свежая база создаётся в раскладке версии 1, после чего к ней применяются
   * все миграции по порядку. Тот же путь, что у базы, приехавшей с версии 1, —
   * значит расхождений между «поставил давно» и «поставил сегодня» не будет.
   */
  function upgrade(
    database: IDBDatabase,
    tx: IDBTransaction,
    from: number,
    to: number = config.schemaVersion,
  ): void {
    if (from < 1) createStores(database)

    for (const migration of [...config.migrations].sort((a, b) => a.to - b.to)) {
      if (migration.to > from && migration.to <= to) migration.run(database, tx)
    }

    const reshaped = config.migrations.filter((step) => !step.additive && step.to <= to).map((step) => step.to)
    tx.objectStore('meta').put({ key: WORKS_FROM, value: Math.max(1, ...reshaped) })
  }

  /**
   * База в раскладке версии `version`, с записями внутри — ровно так она лежит
   * на копии, ещё не получившей обновление. Приложение это не зовёт: нужно
   * проверке на настоящих данных (Р-72 «Дневников»), где такую базу затем открывает
   * текущий код и проводит через миграции тем же путём, что у человека.
   *
   * Возвращает хранилища, которых в той версии не было, а записи для них
   * пришли, — это расхождение копии со схемой, и промолчать о нём нельзя.
   */
  async function createLegacyBase(
    version: number,
    data: Partial<StoreData<R>>,
  ): Promise<string[]> {
    if (!Number.isInteger(version) || version < 1 || version > config.schemaVersion) {
      throw new Error(`Схемы ${version} не бывает: здесь от 1 до ${config.schemaVersion}`)
    }
    if (connection) {
      ;(await connection).close()
      connection = null
    }
    known = null

    return new Promise((resolve, reject) => {
      const skipped: string[] = []
      const request = indexedDB.open(name, version)
      request.onupgradeneeded = (event) => {
        const tx = request.transaction
        if (!tx) {
          reject(new Error('Обновление базы без транзакции'))
          return
        }
        upgrade(request.result, tx, event.oldVersion, version)
        for (const [store, records] of Object.entries(data) as [string, Base[] | undefined][]) {
          if (!request.result.objectStoreNames.contains(store)) {
            if (records && records.length > 0) skipped.push(store)
            continue
          }
          const target = tx.objectStore(store)
          for (const record of records ?? []) target.put(record)
        }
      }
      request.onsuccess = () => {
        request.result.close()
        resolve(skipped)
      }
      request.onerror = () => reject(request.error ?? new Error('База не создалась'))
    })
  }

  /**
   * Демо-записи — в той же транзакции, что создаёт демо-базу (Я-44). Ни один
   * экран не увидит её пустой: иначе приложение, которое на пустой базе
   * заводит свои справочники (категории «Делу Время»), успело бы раньше
   * демо, и справочник задвоился бы. Грязными записи не метятся — отправлять
   * их некому, `updatedAt` — тот, что дала функция демо.
   */
  function fillDemo(tx: IDBTransaction): void {
    const data = config.demo?.(today())
    if (!data) return
    for (const store of config.stores) {
      const target = tx.objectStore(store)
      for (const record of data[store] ?? []) target.put(record)
    }
  }

  /**
   * Раскладка версии 1 — заморожена (`v1Stores` конфига). Хранилища,
   * появившиеся позже, заводят только их миграции: свежая база строится как
   * версия 1 и доезжает до текущей теми же шагами, что и база установленной
   * копии. Иначе шаг миграции на свежей базе споткнулся бы о хранилище,
   * которое уже есть.
   */
  function createStores(database: IDBDatabase): void {
    for (const store of config.v1Stores) {
      const created = database.createObjectStore(store, { keyPath: 'id' })
      created.createIndex('updatedAt', 'updatedAt') // нужен слиянию
      for (const field of config.indexes[store]) created.createIndex(field, field)
    }

    database.createObjectStore('meta', { keyPath: 'key' })
    // Настройки не синхронизируются: здесь состояние устройства. Токен —
    // в общей базе `family` (Я-35), до неё лежал здесь.
    database.createObjectStore('settings', { keyPath: 'key' })
    database.createObjectStore('dirty', { keyPath: ['store', 'id'] })
  }

  // ─── Чтение ──────────────────────────────────────────────────────────────

  async function get<S extends S_>(store: S, id: string): Promise<R[S] | undefined> {
    const database = await open()
    const tx = database.transaction(store, 'readonly')
    return req<R[S] | undefined>(tx.objectStore(store).get(id))
  }

  async function getAll<S extends S_>(
    store: S,
    options: { includeDeleted?: boolean } = {},
  ): Promise<R[S][]> {
    const database = await open()
    const tx = database.transaction(store, 'readonly')
    const all = await req<R[S][]>(tx.objectStore(store).getAll())
    return options.includeDeleted ? all : all.filter((record) => !record.deleted)
  }

  /**
   * Записи, у которых поле индекса совпало с ключом или легло в диапазон,
   * границы включительно (Я-08). Месяц истории — без чтения всех лет.
   *
   * Индекс ищется в базе на устройстве, а не в конфиге: индекс хранилища,
   * заведённого миграцией, живёт только в её шаге. Записи без поля (`null`,
   * не задано) в индекс не попадают — так устроен IndexedDB.
   */
  async function getByIndex<S extends S_>(
    store: S,
    index: string,
    match: IndexMatch,
    options: { includeDeleted?: boolean } = {},
  ): Promise<R[S][]> {
    const database = await open()
    const tx = database.transaction(store, 'readonly')
    const target = tx.objectStore(store)
    if (!target.indexNames.contains(index)) {
      throw new Error(
        `У хранилища «${store}» нет индекса «${index}» на этом устройстве. ` +
          'Индекс после первого релиза заводится шагом миграции (Я-08)',
      )
    }
    const all = await req<R[S][]>(target.index(index).getAll(keyRange(match)))
    return options.includeDeleted ? all : all.filter((record) => !record.deleted)
  }

  async function count(store: S_, options: { includeDeleted?: boolean } = {}): Promise<number> {
    if (options.includeDeleted) {
      const database = await open()
      const tx = database.transaction(store, 'readonly')
      return req(tx.objectStore(store).count())
    }
    return (await getAll(store)).length
  }

  // ─── Запись ──────────────────────────────────────────────────────────────

  /**
   * Одна транзакция «прочитать — решить — записать» на всех, кто пишет записи.
   * Разница между происхождениями — во флагах, и держать её в одном месте
   * надёжнее, чем в трёх похожих функциях.
   *
   * То, что уже лежит в базе, `work` читает **той же транзакцией**: правке оно
   * нужно для времени (`stampAfter`) и чтобы не стереть чужое (Я-68), слиянию —
   * чтобы решить, чья версия останется. Между чтением и записью двумя
   * транзакциями успевала проскочить правка человека — и терялась.
   *
   * Ждать внутри `work` можно только запросы к `target`: на любом другом
   * ожидании транзакция закроется. Пишется всё или ничего.
   */
  async function transact<S extends S_, T>(
    store: S,
    origin: Origin,
    work: (target: IDBObjectStore, save: (record: R[S], was: R[S] | undefined) => R[S]) => Promise<T>,
  ): Promise<T> {
    const touch = origin === 'local'
    const markDirty = origin !== 'remote'
    // Одно на пачку: записи, внесённые разом, и правлены в одно время.
    const now = nowIso()

    const database = await open()
    const stores = markDirty ? [store, 'dirty'] : [store]
    const tx = database.transaction(stores, 'readwrite')
    const done = finished(tx)
    // Упавшая работа отменяет транзакцию — ошибка уйдёт от неё, не отсюда.
    done.catch(() => {})
    const target = tx.objectStore(store)
    const dirty = markDirty ? tx.objectStore('dirty') : null

    let count = 0
    let result: T
    try {
      result = await work(target, (record, was) => {
        const next = touch ? ({ ...record, updatedAt: stampAfter(was?.updatedAt, now) } as R[S]) : record
        target.put(next)
        dirty?.put({ store, id: next.id, at: next.updatedAt } satisfies DirtyRef<R>)
        count += 1
        return next
      })
    } catch (error) {
      try {
        tx.abort()
      } catch {
        // Уже отменена сама.
      }
      throw error
    }

    await done
    if (count > 0) {
      announce({ store, origin, count })
      tellNeighbours(store)
    }
    return result
  }

  /** Записи целиком. `wins` — чья версия останется; возвращает записанное. */
  async function write<S extends S_>(
    store: S,
    records: readonly R[S][],
    origin: Origin,
    wins?: (incoming: R[S], current: R[S]) => boolean,
  ): Promise<R[S][]> {
    if (records.length === 0) return []

    return transact(store, origin, async (target, save) => {
      /** Лежащие версии по id. Обновляются по ходу: запись бывает в пачке дважды. */
      const lying = new Map<string, R[S]>()
      if (origin === 'local' || wins) {
        const present = await Promise.all(
          records.map((record) => req<R[S] | undefined>(target.get(record.id))),
        )
        for (const record of present) if (record) lying.set(record.id, record)
      }

      const saved: R[S][] = []
      for (const record of records) {
        const was = lying.get(record.id)
        if (wins && was && !wins(record, was)) continue
        const next = save(record, was)
        lying.set(next.id, next)
        saved.push(next)
      }
      return saved
    })
  }

  /** Правка на этом устройстве: двигает `updatedAt`, метит грязной. */
  async function put<S extends S_>(store: S, record: R[S]): Promise<R[S]> {
    const saved = await write(store, [record], 'local')
    // Ровно один элемент на входе — ровно один на выходе.
    return saved[0] ?? record
  }

  async function putMany<S extends S_>(store: S, records: readonly R[S][]): Promise<R[S][]> {
    return write(store, records, 'local')
  }

  /**
   * «Сохранить» в форме правки (Я-68): поля, которые человек изменил, — поверх
   * того, что лежит в базе сейчас. `opened` — запись, с которой форму открыли,
   * `edited` — собранная из неё. Остальные поля, правленные тем временем в другом
   * окне или приехавшие обменом, остаются свежими.
   *
   * Удалённую не воскрешает: `gone` — и ничего не записано. Менять нечего —
   * тоже не пишет. Что сказать человеку — `ui/EditedNote.tsx`.
   */
  async function putEdited<S extends S_>(
    store: S,
    opened: R[S],
    edited: R[S],
    options: EditOptions<R[S]> = {},
  ): Promise<Edited<R[S]>> {
    return transact(store, 'local', async (target, save) => {
      const lying = await req<R[S] | undefined>(target.get(opened.id))
      const result = applyEdit(lying, opened, edited, options)
      if (result.kind === 'gone' || sameValue(result.record, lying)) return result
      return { ...result, record: save(result.record, lying) }
    })
  }

  /**
   * Правка без формы (Я-68) — кнопка, галочка, пункт списка внутри записи:
   * `change` получает запись, какая лежит сейчас, и возвращает новую; `null` —
   * не трогать. Два тапа подряд и два окна складываются, а не стирают друг друга.
   *
   * `change` — без ожиданий: бросит — не запишется ничего. Запись даётся копией,
   * менять её можно и на месте. Вышло то же самое — не пишет; `touch` — пишет:
   * правка без изменений, ради одного времени («Жду» «Дневников»).
   *
   * Отдаёт запись, какой она стала; `null` — записи нет или она удалена.
   */
  async function update<S extends S_>(
    store: S,
    id: string,
    change: (fresh: R[S]) => R[S] | null,
    options: { touch?: boolean } = {},
  ): Promise<R[S] | null> {
    return transact(store, 'local', async (target, save) => {
      const lying = await req<R[S] | undefined>(target.get(id))
      if (!lying || lying.deleted) return null
      const next = change(structuredClone(lying))
      if (next === null || (!options.touch && sameValue(next, lying))) return lying
      // Без самих `id`: бывают из названия, а текст ошибки уходит в журнал (Я-65).
      if (next.id !== id) throw new Error('update: отдана не та запись, которую брали')
      return save(next, lying)
    })
  }

  /**
   * То же для списка, который живёт несколькими записями (Я-68): порядок
   * категорий, «На эту неделю». `change` получает живые записи хранилища
   * и возвращает те, что изменить или завести. Отдаёт записанные.
   */
  async function updateMany<S extends S_>(
    store: S,
    change: (fresh: R[S][]) => readonly R[S][],
    options: { includeDeleted?: boolean } = {},
  ): Promise<R[S][]> {
    return transact(store, 'local', async (target, save) => {
      const all = await req<R[S][]>(target.getAll())
      const lying = new Map(all.map((record) => [record.id, record]))
      const saved: R[S][] = []
      const fresh = structuredClone(options.includeDeleted ? all : all.filter((each) => !each.deleted))
      for (const record of change(fresh)) {
        const was = lying.get(record.id)
        if (was && sameValue(record, was)) continue
        const next = save(record, was)
        lying.set(next.id, next)
        saved.push(next)
      }
      return saved
    })
  }

  /**
   * Пришло с сервера: `updatedAt` чужой и остаётся как есть, грязной запись
   * не метится. Иначе синхронизация зацикливается сама на себе — отправит
   * то, что только что получила.
   */
  async function putRemote<S extends S_>(store: S, records: readonly R[S][]): Promise<void> {
    await write(store, records, 'remote')
  }

  /**
   * Мягкое удаление. Записи не было — вернёт false, надгробие на пустом
   * месте не ставится.
   */
  async function remove<S extends S_>(store: S, id: string): Promise<boolean> {
    return transact(store, 'local', async (target, save) => {
      const existing = await req<R[S] | undefined>(target.get(id))
      if (!existing) return false
      save({ ...existing, deleted: true }, existing)
      return true
    })
  }

  /**
   * Вернуть удалённое (Я-54): те же записи без метки. Это обычная правка на
   * устройстве — время позже надгробия (Я-53), пометка на отправку, — поэтому
   * возвращённое побеждает удаление на всех устройствах.
   *
   * Все хранилища — одной транзакцией: машина без своих записей хуже, чем
   * ничего. Берётся то, что лежит в базе сейчас, а не то, что видел экран:
   * уже возвращённое другим окном не переписывается.
   *
   * Отдаёт, сколько вернулось.
   */
  async function restore(refs: readonly { store: string; id: string }[]): Promise<number> {
    const wanted = SYNCED.map((store) => ({
      store,
      ids: [...new Set(refs.filter((ref) => ref.store === store).map((ref) => ref.id))],
    })).filter(({ ids }) => ids.length > 0)
    if (wanted.length === 0) return 0

    const now = nowIso()
    const database = await open()
    const tx = database.transaction([...wanted.map(({ store }) => store), 'dirty'], 'readwrite')
    const done = finished(tx)
    const dirty = tx.objectStore('dirty')
    const back = new Map<S_, number>()

    for (const { store, ids } of wanted) {
      const target = tx.objectStore(store)
      for (const id of ids) {
        const request = target.get(id) as IDBRequest<Base | undefined>
        request.onsuccess = () => {
          const record = request.result
          if (!record?.deleted) return
          const { deleted: _deleted, movedTo: _movedTo, ...rest } = record
          const next: Base = { ...rest, updatedAt: stampAfter(record.updatedAt, now) }
          target.put(next)
          dirty.put({ store, id, at: next.updatedAt } satisfies DirtyRef<R>)
          back.set(store, (back.get(store) ?? 0) + 1)
        }
      }
    }
    await done

    let total = 0
    for (const [store, count] of back) {
      total += count
      announce({ store, origin: 'local', count })
      // Записал не экран, которому эти записи принадлежат: тем, кто своих правок
      // не перечитывает, это такое же чужое изменение, как пришедшее с сервера.
      changedOutside(store)
      tellNeighbours(store)
    }
    return total
  }

  /**
   * Слияние по правилу Р-07 «Дневников»: по `id` побеждает версия с более поздним
   * `updatedAt`. Сравнение по отдельной записи, а не по файлу целиком —
   * иначе запись с телефона затирает запись с компа. Сравнивает `write` —
   * той же транзакцией, что пишет.
   *
   * Время равно, содержимое разное — остаётся здешнее: начальные категории
   * и повторы с давним неподвижным временем приложение предлагает снова
   * и снова. Обмен передаёт `ties: 'server'` — ничью решает сервер
   * (`serverWins`), иначе устройства не сходятся.
   *
   * Возвращает, сколько записей действительно применилось.
   */
  async function merge<S extends S_>(
    store: S,
    incoming: readonly R[S][],
    origin: Exclude<Origin, 'local'>,
    ties: Ties = 'local',
  ): Promise<number> {
    const newer = (record: R[S], current: R[S]) => record.updatedAt > current.updatedAt
    return (await write(store, incoming, origin, ties === 'server' ? serverWins : newer)).length
  }

  // ─── Очередь изменений ───────────────────────────────────────────────────

  async function listDirty(): Promise<DirtyRef<R>[]> {
    const database = await open()
    const tx = database.transaction('dirty', 'readonly')
    const refs = await req<DirtyRef<R>[]>(tx.objectStore('dirty').getAll())
    // Хранилище новой версии на странице прежней (`openRaised`): пометку оставляем
    // тому, кто знает, что с ней делать.
    return refs.filter((ref) => (SYNCED as readonly string[]).includes(ref.store))
  }

  /**
   * Снимает пометки после успешной отправки.
   *
   * Пометка снимается, только если запись с тех пор не менялась: сравнивается
   * `at`. Без этой проверки правка, сделанная во время отправки, потерялась бы
   * молча — самый неприятный вид потери данных.
   */
  async function clearDirty(refs: readonly DirtyRef<R>[]): Promise<void> {
    if (refs.length === 0) return

    const database = await open()
    const tx = database.transaction('dirty', 'readwrite')
    const dirty = tx.objectStore('dirty')

    for (const ref of refs) {
      const key: [string, string] = [ref.store, ref.id]
      const current = await req<DirtyRef<R> | undefined>(dirty.get(key))
      if (current && current.at === ref.at) dirty.delete(key)
    }

    await finished(tx)
  }

  // ─── Настройки и служебное ───────────────────────────────────────────────

  function keyValue(store: 'settings' | 'meta'): KeyValue {
    return {
      async get<T>(key: string): Promise<T | undefined> {
        const database = await open()
        const tx = database.transaction(store, 'readonly')
        const row = await req<{ key: string; value: T } | undefined>(tx.objectStore(store).get(key))
        return row?.value
      },

      async set(key: string, value: unknown): Promise<void> {
        const database = await open()
        const tx = database.transaction(store, 'readwrite')
        tx.objectStore(store).put({ key, value })
        await finished(tx)
      },

      async remove(key: string): Promise<void> {
        const database = await open()
        const tx = database.transaction(store, 'readwrite')
        tx.objectStore(store).delete(key)
        await finished(tx)
      },

      async keys(): Promise<string[]> {
        const database = await open()
        const tx = database.transaction(store, 'readonly')
        const keys = await req(tx.objectStore(store).getAllKeys())
        return keys.map(String)
      },
    }
  }

  const settings = keyValue('settings')
  const meta = keyValue('meta')

  // ─── Перенос файлом ──────────────────────────────────────────────────────

  /**
   * Своя ли это копия (Я-52). Чужая влилась бы молча: `categories` есть
   * у четырёх приложений семьи, а хранилища без пары просто пропускались.
   *
   * Имя в файле есть — решает оно. Нет — копия давняя, и решают хранилища:
   * `exportAll` всегда пишет все, даже пустые, а убирать хранилище нельзя, —
   * значит в давней своей копии нет ни одного незнакомого. Меньше, чем
   * здесь, — можно: копия старше позднейшего хранилища.
   */
  function checkOwner(app: unknown, version: number, stores: readonly string[]): void {
    if (typeof app === 'string') {
      if (app === config.dbName) return
      throw new Error(
        `Это копия другого приложения (${app}), а здесь — «${config.name}». Ничего не загружено.`,
      )
    }

    const known = new Set<string>(SYNCED)
    const strange = stores.filter((store) => !known.has(store))
    if (strange.length === 0) return
    const names = strange.slice(0, 3).join(', ') + (strange.length > 3 ? '…' : '')
    throw new Error(
      version > config.schemaVersion
        ? `Файл не от этой версии «${config.name}»: в нём незнакомое (${names}). Если копия его — ` +
          'обновите приложение, если другого приложения — откройте её там. Ничего не загружено.'
        : `Это копия другого приложения, а здесь — «${config.name}»: таких данных у него нет (${names}). ` +
          'Ничего не загружено.',
    )
  }

  /**
   * Разбор файла слепка.
   *
   * Единственное место, где в базу может заехать что угодно: файл приходит
   * из файловой системы, его никто не проверял. Поэтому форма сверяется до
   * записи, и при несходстве файл отвергается целиком — половина
   * импортированных данных хуже, чем внятный отказ.
   */
  function parseSnapshot(text: string): Snapshot<R> {
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      throw new Error('Это не JSON')
    }

    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error('В файле не объект')
    }

    const raw = value as Partial<Snapshot<R>>
    if (typeof raw.schemaVersion !== 'number') {
      throw new Error(`В файле нет версии схемы — это не слепок приложения «${config.name}»`)
    }
    if (typeof raw.data !== 'object' || raw.data === null) {
      throw new Error('В файле нет данных')
    }

    const source = raw.data as Record<string, unknown>
    checkOwner(raw.app, raw.schemaVersion, Object.keys(source))
    const data = {} as StoreData<R>

    for (const store of SYNCED) {
      const records = source[store]
      // Отсутствующее хранилище — пустое. Файл мог уехать с устройства,
      // где этого модуля ещё не было, и это не повод отвергать весь слепок.
      if (records === undefined) {
        Object.assign(data, { [store]: [] })
        continue
      }
      if (!Array.isArray(records)) throw new Error(`Хранилище «${store}» не массив`)

      for (const record of records) {
        const id = (record as Partial<Base>)?.id
        const updatedAt = (record as Partial<Base>)?.updatedAt
        if (typeof id !== 'string' || !id || typeof updatedAt !== 'string' || !updatedAt) {
          throw new Error(`В хранилище «${store}» запись без id или updatedAt`)
        }
      }
      Object.assign(data, { [store]: records })
    }

    return {
      app: config.dbName,
      schemaVersion: raw.schemaVersion,
      exportedAt: typeof raw.exportedAt === 'string' ? raw.exportedAt : nowIso(),
      data,
    }
  }

  /**
   * Полный слепок синхронизируемых данных.
   * Удалённые записи включены: без надгробий второе устройство их воскресит.
   */
  async function exportAll(): Promise<Snapshot<R>> {
    const data = {} as StoreData<R>

    for (const store of SYNCED) {
      // Присваивание через промежуточную переменную — иначе TypeScript
      // не связывает ключ и тип записи.
      Object.assign(data, { [store]: await getAll(store, { includeDeleted: true }) })
    }

    return { app: config.dbName, schemaVersion: config.schemaVersion, exportedAt: nowIso(), data }
  }

  /**
   * Загрузка слепка. Сливается по Р-07 «Дневников», а не затирает: файл может быть старше
   * того, что уже есть на устройстве.
   *
   * Записи метятся грязными — они пришли из файла, а не с сервера, и должны
   * уехать в синхронизацию.
   */
  async function importAll(snapshot: Snapshot<R>): Promise<number> {
    checkVersion(snapshot.schemaVersion)

    let applied = 0
    for (const store of SYNCED) {
      applied += await merge(store, snapshot.data[store], 'imported')
    }
    return applied
  }

  /**
   * Версия файла или репозитория против текущей схемы приложения. Реестр
   * и текущая версия — параметры: иначе проверку не проверить тестами, пока
   * реестр пуст.
   */
  function checkVersion(
    fileVersion: number,
    steps: readonly Migration[] = config.migrations,
    current: number = config.schemaVersion,
  ): void {
    checkSnapshotVersion(fileVersion, steps, current)
  }

  // ─── Публичный интерфейс ─────────────────────────────────────────────────

  return {
    /** Демо-база (Я-44): синхронизации у неё нет и быть не может. */
    demo,
    /** Имя открываемой базы: `dbName` или `<dbName>-demo`. */
    name,
    get,
    getAll,
    getByIndex,
    count,
    put,
    putMany,
    putEdited,
    update,
    updateMany,
    putRemote,
    remove,
    restore,
    merge,
    listDirty,
    clearDirty,
    onChange,
    changedOutside,
    exportAll,
    importAll,
    parseSnapshot,
    checkSnapshotVersion: checkVersion,
    createLegacyBase,
    settings,
    meta,
    persist,
    persisted,

    /** Открывает базу и отмечает версию схемы. Вызывается на старте. */
    async ready(): Promise<void> {
      await open()
      await meta.set('schemaVersion', config.schemaVersion)
    },

    /** Закрывает соединение. Нужно тестам и переключению вкладок. */
    async close(): Promise<void> {
      try {
        if (connection) (await connection).close()
      } finally {
        neighbours?.close()
        neighbours = null
        connection = null
        known = null
      }
    },
  }
}

/** База приложения с таблицей хранилищ `R`. */
export type Db<R extends StoreMap = StoreMap> = ReturnType<typeof createDb<R>>
