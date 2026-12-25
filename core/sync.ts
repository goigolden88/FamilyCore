/**
 * Синхронизация через приватный репозиторий данных.
 *
 * Принцип — local-first: запись уже лежит в базе и уже на экране, когда
 * синхронизация только начинается. Она может отставать, падать и ждать сети,
 * не ломая работу. Сеть в критическом пути записи не стоит нигде (Р-05 «Дневников»).
 *
 * Один проход:
 *
 *   1. Голова ветки и дерево файлов — два запроса
 *   2. Скачиваем только те наши файлы, чей отпечаток разошёлся с запомненным
 *   3. Вливаем их в базу по правилу Р-07 «Дневников»: по `id` побеждает поздний `updatedAt`
 *   4. Пересобираем дерево из базы целиком (Р-33 «Дневников»)
 *   5. Отправляем одним коммитом только разошедшиеся файлы (Р-32 «Дневников»);
 *      срез итогов `summary.json` едет тем же коммитом, если разошёлся (Я-16),
 *      журнал ошибок устройства — своим файлом `.errors/<метка>.json` (Я-65)
 *   6. Ветка ушла вперёд — перечитываем и сливаемся заново: три попытки
 *      с паузой, потом повтор через минуту (Р-62 «Дневников»)
 *
 * Тихий проход, когда ничего не менялось, — два запроса и ни одного коммита.
 *
 * Порядок «сначала влить чужое, потом отправить своё» обязателен: дерево
 * собирается из базы целиком, и отправка до слияния затёрла бы на сервере всё,
 * чего у нас ещё нет. Поэтому любая ошибка чтения обрывает проход до записи.
 *
 * Ядро про приложение не знает (Р-47 «Трапезы»): раскладка, версия схемы
 * и имя в сообщениях коммитов приходят конфигом, база — аргументом.
 */

import { nowIso, today } from './dates.ts'
import type { DateStr } from './dates.ts'
import { BASE_ID, family, nearby } from './db.ts'
import type { Db, DirtyRef, StoreData, Ties } from './db.ts'
import { ERROR_KEYS, deviceWord, errorsFile, sendable, sentNow, worthCommit } from './errors.ts'
import type { Sent } from './errors.ts'
import { GitHubError, blobSha, createClient, parseRepo } from './github.ts'
import type { Client, RepoInfo } from './github.ts'
import { META_PATH, README_PATH, createLayout, parseFile } from './layout.ts'
import type { RepoFile } from './layout.ts'
import type { AppConfig, StoreMap, StoreOf } from './model.ts'
import { nearbyOf } from './nearby.ts'
import { buildSummary, checkSummary, summaryFile } from './summary.ts'
import type { Summary } from './summary.ts'

// ─── Настройки ─────────────────────────────────────────────────────────────

/**
 * Ключи в хранилище `settings`. Не синхронизируются никогда: «включено»,
 * ветка и «когда я в последний раз синхронизировался» у каждого приложения
 * на каждом устройстве свои. Токен, его срок и имя репозитория — в общей
 * базе `family` (Я-35): одни на все приложения устройства.
 */
const KEYS = {
  /** Нет — «включено» вычисляется из общей базы (Я-37, Я-42). */
  enabled: 'syncEnabled',
  branch: 'syncBranch',
  lastAt: 'syncLastAt',
  lastCommit: 'syncLastCommit',
  /** Отпечатки файлов на момент последнего успешного прохода: путь → sha. */
  tree: 'syncTree',
} as const

/**
 * Где токен, срок и имя репозитория лежали до общей базы. Читаются только
 * переездом и после него удаляются (Я-41).
 */
const MOVED = {
  repo: 'syncRepo',
  token: 'syncToken',
  tokenExpires: 'syncTokenExpires',
} as const

const DEFAULT_BRANCH = 'main'

export type SyncConfig = {
  enabled: boolean
  /** `владелец/репозиторий`. Пусто — синхронизация не настроена. */
  repo: string
  token: string
  branch: string
  tokenExpires: string | null
}

/** День, когда истекает токен, — `core/token.ts` (Я-39); здесь — для прежних импортов. */
export { expiryDay } from './token.ts'

function configured(config: SyncConfig): boolean {
  return config.enabled && config.repo !== '' && config.token !== ''
}

// ─── Проверка доступа ──────────────────────────────────────────────────────

export type AccessCheck = RepoInfo & {
  /** Срок жизни токена, как его назвал GitHub. null — заголовок не пришёл. */
  tokenExpiry: string | null
}

/**
 * Кнопка «Проверить доступ» в настройках.
 *
 * Отвечает на три вопроса сразу: репозиторий найден, токен его видит, писать
 * разрешено. Читающий токен иначе вскрылся бы только при первой отправке —
 * то есть через несколько минут после настройки, уже без связи с причиной.
 */
export async function checkAccess(config: SyncConfig): Promise<AccessCheck> {
  const api = client(config)
  const info = await api.info()
  return { ...info, tokenExpiry: api.tokenExpiry() }
}

function client(config: SyncConfig, fetchImpl?: typeof globalThis.fetch): Client {
  const { owner, name } = parseRepo(config.repo)
  return createClient({
    repo: { owner, name, branch: config.branch || DEFAULT_BRANCH },
    token: config.token,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  })
}

// ─── Планирование прохода ──────────────────────────────────────────────────

export type ShaByPath = Record<string, string>

/** Что отправлять: файлы, чей отпечаток разошёлся с деревом на сервере. */
export async function planUpload(
  files: readonly RepoFile[],
  tree: ShaByPath,
): Promise<{ files: RepoFile[]; shas: ShaByPath }> {
  const changed: RepoFile[] = []
  const shas: ShaByPath = {}

  for (const file of files) {
    const sha = await blobSha(file.content)
    shas[file.path] = sha
    if (tree[file.path] !== sha) changed.push(file)
  }

  return { files: changed, shas }
}

// ─── Проход ────────────────────────────────────────────────────────────────

export type SyncResult = {
  /** Записей влито с сервера. */
  pulled: number
  /** Файлов отправлено. Ноль — коммита не было. */
  pushed: number
  commit: string | null
  /**
   * Почему срез итогов не положен: функция приложения упала или отдала
   * не ту форму. null — положен, не разошёлся или приложение среза не пишет.
   */
  summaryError: string | null
}

/**
 * Порт к хранилищу. Заведён ради тестов: IndexedDB в node нет, а проверять
 * проход целиком надо — это самый опасный код в приложении.
 */
export type Ports<R extends StoreMap = StoreMap> = {
  readAll: () => Promise<StoreData<R>>
  merge: (
    store: StoreOf<R>,
    records: readonly { id: string; updatedAt: string }[],
    ties: Ties,
  ) => Promise<number>
  listDirty: () => Promise<DirtyRef<R>[]>
  clearDirty: (refs: readonly DirtyRef<R>[]) => Promise<void>
  remembered: () => Promise<ShaByPath>
  remember: (shas: ShaByPath, commit: string | null) => Promise<void>
  /** Показать срез соседям по устройству (Я-58). Обмен этого не ждёт и об отказе не узнаёт. */
  share?: (summary: Summary) => void
  /** Журнал ошибок этого устройства для репозитория (Я-65); null — отправлять нечего. */
  errors?: () => Promise<ErrorsPart | null>
}

/** Файл ошибок устройства и всё, что проходу нужно, чтобы решить, везти ли его. */
export type ErrorsPart = {
  file: RepoFile
  /** Ошибок нет: файл нужен, только чтобы опустошить лежащий. */
  empty: boolean
  /** Стоит ли своего коммита, когда отправлять больше нечего. */
  worth: boolean
  /** Отправлено. */
  sent: () => Promise<void>
}

/** Сколько раз перечитываем и сливаемся заново, проиграв гонку (Р-62 «Дневников»). */
const ATTEMPTS = 3

/**
 * Пауза перед повтором: секунда, потом две (Р-62 «Дневников»). Сразу повторять
 * бесполезно: соседняя отправка ещё не закончилась, голова ветки у GitHub
 * обновляется не мгновенно, и повтор строится на том же устаревшем
 * родителе. Две попытки без паузы так и проигрывали обе за доли секунды.
 */
function backoff(attempt: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, attempt * 1000))
}

// ─── Состояние для экрана ──────────────────────────────────────────────────

export type SyncState = 'off' | 'idle' | 'syncing' | 'error'

export type SyncStatus = {
  state: SyncState
  /** Сколько записей ждёт отправки. */
  pending: number
  lastAt: string | null
  /** Пусто, когда всё в порядке. */
  error: string
  /** Ошибка именно в токене: он не принят или истёк. */
  badToken: boolean
  /** Проход проиграл гонку до конца и сам повторится через минуту (Р-62 «Дневников»). */
  deferred: boolean
}

/** Через сколько повторить проход, проигравший гонку до конца (Р-62 «Дневников»). Есть в справке. */
export const RETRY_MS = 60_000

/** Реже повторять не вышедший проход незачем: пауза растёт до этого (Я-56, Я-66). */
const SLOW_RETRY_MS = 30 * 60_000

// ─── Когда запускать ───────────────────────────────────────────────────────

/** Сколько ждать тишины после последней правки, прежде чем отправлять. Есть в справке. */
export const QUIET_MS = 5000

/**
 * Реже этого автоматический проход не запускается. Вкладка уходит в фон и
 * возвращается по десять раз за минуту, и каждый возврат — не повод лезть в сеть.
 * Правка пользователя этим порогом не ограничена: она идёт по тишине выше.
 */
const MIN_GAP_MS = 60_000

/** Сервер отказал самим ошибкам приложения — столько их одних не слать (Я-65). */
const ERRORS_REFUSED_MS = 60 * 60_000

// ─── Синхронизация приложения ──────────────────────────────────────────────

/**
 * Синхронизация приложения поверх его базы. Зовётся один раз — из
 * `src/app/core.ts`: состояние прохода и таймеры живут в экземпляре.
 *
 * У демо-базы синхронизации нет (Я-44): приложение собирает `sync` только
 * вне демо — `db.demo ? undefined : createSync(config, db)`. Забыло —
 * запуск падает здесь, а не везёт выдуманное в репозиторий данных.
 */
export function createSync<R extends StoreMap>(config: AppConfig<R>, db: Db<R>) {
  if (db.demo) {
    throw new Error(
      `«${config.name}» в демо: синхронизации у демо-базы нет — в app/core.ts ` +
        'создавай sync только вне демо (Я-44)',
    )
  }
  type S_ = StoreOf<R>
  const layout = createLayout(config)

  /** Переезд — один на экземпляр, то есть на запуск приложения. Провалился — повторится. */
  let moved: Promise<void> | null = null

  /** Когда сервер последний раз отказал коммиту с одними ошибками. */
  let errorsRefused = 0

  /**
   * Давние токен, срок и имя из `settings` — в общую базу (Я-35, Я-41):
   * чего там нет — переезжает, что есть — побеждает. Свои поля удаляются
   * в обоих случаях: копия токена в `settings`, которую «Забыть» не стирает,
   * при пустой общей базе переехала бы обратно следующим запуском.
   */
  function moveToFamily(): Promise<void> {
    moved ??= (async () => {
      const [token, tokenExpires, repo] = await Promise.all([
        db.settings.get<string>(MOVED.token),
        db.settings.get<string>(MOVED.tokenExpires),
        db.settings.get<string>(MOVED.repo),
      ])
      if (token === undefined && tokenExpires === undefined && repo === undefined) return
      await family.adopt(config.dbName, { token, expires: tokenExpires, repo })
      for (const key of Object.values(MOVED)) await db.settings.remove(key)
    })().catch((error: unknown) => {
      moved = null
      throw error
    })
    return moved
  }

  async function readConfig(): Promise<SyncConfig> {
    await moveToFamily()
    const [enabled, branch, shared] = await Promise.all([
      db.settings.get<boolean>(KEYS.enabled),
      db.settings.get<string>(KEYS.branch),
      family.read(),
    ])
    const repo = shared.repos[config.dbName] ?? ''
    const token = shared.token ?? ''

    return {
      // Выключил или включил человек — так и есть. Не трогал — включено, если
      // токен и своё имя уже есть (Я-37): вписал токен в одном приложении,
      // и остальные, чьё имя известно, синхронизируются сами. Вычисляется,
      // а не пишется (Я-42): сотрут имя — снова выключено. Посторонний,
      // открывший приложение, токена не имеет — у него данные в браузере
      // и никакой сети (01-Проект, «Распространение»).
      enabled: typeof enabled === 'boolean' ? enabled : token !== '' && repo !== '',
      repo,
      token,
      branch: branch || DEFAULT_BRANCH,
      tokenExpires: shared.expires,
    }
  }

  async function saveConfig(patch: Partial<SyncConfig>): Promise<void> {
    // Сначала переезд: иначе давний токен приехал бы поверх только что вписанного.
    await moveToFamily()
    if (patch.enabled !== undefined) await db.settings.set(KEYS.enabled, patch.enabled)
    if (patch.branch !== undefined) await db.settings.set(KEYS.branch, patch.branch.trim() || DEFAULT_BRANCH)
    if (patch.repo !== undefined) await family.setRepo(config.dbName, patch.repo)
    // Новый токен стирает срок прежнего (Я-42); срок из той же правки ложится после.
    if (patch.token !== undefined) await family.setToken(patch.token)
    if (patch.tokenExpires !== undefined) await family.setExpires(patch.tokenExpires)
  }

  /**
   * Забыть токен — во всех приложениях семьи на этом устройстве (Я-41).
   * Отдельно от выключения: выключить можно, не стирая доступ.
   */
  async function forgetToken(): Promise<void> {
    await moveToFamily()
    await family.forgetToken()
  }

  /**
   * Что скачивать.
   *
   * Наш файл, чей отпечаток совпал с запомненным с прошлого раза, уже влит
   * в базу — читать его незачем. Чужие файлы в репозитории (README и прочее,
   * положенное руками) не наши и не трогаются вовсе.
   *
   * `merged` — все наши пути на сервере: и скачанные сейчас, и совпавшие.
   * Именно они, и только они, могут быть перезаписаны пустыми, если месяц
   * опустел (см. `buildFiles`).
   */
  function planDownload(tree: ShaByPath, remembered: ShaByPath): { download: string[]; merged: string[] } {
    const download: string[] = []
    const merged: string[] = []

    for (const [path, sha] of Object.entries(tree)) {
      if (path !== META_PATH && layout.storeOf(path) === null) continue
      if (path !== META_PATH) merged.push(path)
      if (remembered[path] !== sha) download.push(path)
    }

    return { download: download.sort(), merged: merged.sort() }
  }

  async function runSync(
    api: Client,
    ports: Ports<R>,
    options: { pause?: (attempt: number) => Promise<void>; day?: DateStr } = {},
  ): Promise<SyncResult> {
    const pause = options.pause ?? backoff
    // Снято до начала: правки, сделанные во время прохода, останутся грязными
    // и уедут следующим. Терять их нельзя — это худший вид потери данных.
    const dirtyAtStart = await ports.listDirty()

    for (let attempt = 1; ; attempt += 1) {
      try {
        return await onePass(api, ports, dirtyAtStart, options.day ?? today())
      } catch (error) {
        const race = error instanceof GitHubError && error.conflict
        if (!race || attempt >= ATTEMPTS) throw error
        // Второе устройство отправило раньше. Читаем заново — его записи
        // войдут в слияние, и наши поверх них.
        await pause(attempt)
      }
    }
  }

  async function onePass(
    api: Client,
    ports: Ports<R>,
    dirtyAtStart: readonly DirtyRef<R>[],
    day: DateStr,
  ): Promise<SyncResult> {
    // Пустой репозиторий Git Data API не обслуживает: ему нужен хотя бы один
    // коммит. Кладём первый файл другим путём — дальше всё обычно.
    const head = (await api.head()) ?? (await bootstrap(api))
    const entries = await api.tree(head)

    const tree: ShaByPath = {}
    for (const entry of entries) tree[entry.path] = entry.sha

    const remembered = await ports.remembered()
    const { download, merged } = planDownload(tree, remembered)

    // ── Чужое к себе ──
    // `meta.json` проверяется первым: чей репозиторий и какой версии. Файл
    // более новой версии читать нельзя, а испортить базу попыткой — можно;
    // файлы другого приложения влились бы как свои (Я-24).
    //
    // Не по запомненному отпечатку, а по своему: запомненное дерево при смене
    // имени репозитория остаётся прежним, а давний `meta.json` одной версии
    // у двух приложений побайтно одинаков. Лежит ровно наш — проверять нечего.
    const remoteMeta = tree[META_PATH]
    // Равное время решает сервер, только если он в нашей версии. Миграция
    // могла дописать поле, не трогая `updatedAt`: в файле прежней версии —
    // та же запись без него, и принять её значило бы миграцию откатить.
    let ties: Ties = remoteMeta === undefined ? 'local' : 'server'
    if (remoteMeta !== undefined && remoteMeta !== (await blobSha(layout.metaFile().content))) {
      const version = layout.parseMeta(await api.blob(remoteMeta))
      checkRemoteVersion(version)
      if (version !== config.schemaVersion) ties = 'local'
    }

    let pulled = 0
    for (const path of download) {
      if (path === META_PATH) continue
      const store = layout.storeOf(path)
      if (store === null) continue
      const records = parseFile(path, await api.blob(tree[path] as string))
      pulled += await ports.merge(store, records, ties)
    }

    // ── Своё наружу ──
    const data = await ports.readAll()
    const files = layout.buildFiles(data, { merged })
    // README — только если его нет: есть — он человека (Р-69 «Делу Время»).
    if (tree[README_PATH] === undefined) files.push(layout.readmeFile())
    const { summary, error: summaryError } = summaryOf(data, day)
    if (summary) {
      files.push(summaryFile(summary))
      ports.share?.(summary)
    }
    const upload = await planUpload(files, tree)
    const own = upload.files.length
    const errors = await errorsOf(ports, tree, own > 0)

    /** Отправлять нечего: на сервере уже лежит ровно то же самое. */
    async function settled(): Promise<SyncResult> {
      // Пометки снимаются — их содержимое доехало, пусть и не этим проходом.
      await ports.remember({ ...tree, ...upload.shas }, head)
      await ports.clearDirty(dirtyAtStart)
      return { pulled, pushed: 0, commit: head, summaryError }
    }

    if (own === 0 && !errors) return settled()

    const toSend = errors ? [...upload.files, errors.part.file] : upload.files
    let commit: string
    try {
      commit = await api.commit({ parent: head, files: toSend, message: message(toSend) })
      await api.moveBranch(commit, { create: false })
    } catch (error) {
      // Не уехали одни ошибки — записи все на месте, красной точки это не стоит (Я-65).
      if (own > 0) throw error
      // Сервер ответил отказом — нет прав, правило ветки (422), сбой у него (500):
      // каждым проходом не проситься. Гонка и сеть — другое дело.
      if (error instanceof GitHubError && error.status > 0 && !error.conflict) errorsRefused = Date.now()
      return settled()
    }

    await ports.remember({ ...tree, ...upload.shas, ...(errors ? { [errors.part.file.path]: errors.sha } : {}) }, commit)
    await ports.clearDirty(dirtyAtStart)
    // Не записалось — ошибки уедут ещё раз; данные важнее.
    await errors?.part.sent().catch(() => undefined)

    return { pulled, pushed: toSend.length, commit, summaryError }
  }

  /**
   * Файл ошибок этого устройства, если его пора везти (Я-65). С коммитом
   * человека он едет попутно; своего стоит не всегда (`worthCommit`) — или когда
   * на сервере его нет вовсе. Сбой здесь — не сбой обмена.
   */
  async function errorsOf(
    ports: Ports<R>,
    tree: ShaByPath,
    riding: boolean,
  ): Promise<{ part: ErrorsPart; sha: string } | null> {
    try {
      if (!riding && Math.abs(Date.now() - errorsRefused) < ERRORS_REFUSED_MS) return null
      const part = (await ports.errors?.()) ?? null
      if (!part) return null
      const lying = tree[part.file.path]
      if (lying === undefined ? part.empty : !riding && !part.worth) return null
      const sha = await blobSha(part.file.content)
      return sha === lying ? null : { part, sha }
    } catch {
      return null
    }
  }

  /**
   * Срез итогов (Я-16): тело считает приложение по живым записям и дню,
   * форму, день и свежесть ставит ядро.
   *
   * Срез не главное, данные — главное: упавшая функция или кривая форма
   * оставляют проход без среза, но не без синхронизации. Прежний срез
   * на сервере остаётся — с прежним днём расчёта, то есть честно несвежим.
   */
  function summaryOf(data: StoreData<R>, day: DateStr): { summary: Summary | null; error: string | null } {
    if (!config.summary) return { summary: null, error: null }
    try {
      const live = {} as StoreData<R>
      for (const store of config.stores) {
        Object.assign(live, { [store]: data[store].filter((record) => !record.deleted) })
      }
      return { summary: checkSummary(buildSummary(config.summary(live, day), data, day)), error: null }
    } catch (error) {
      return { summary: null, error: error instanceof Error ? error.message : 'Неизвестная ошибка' }
    }
  }

  /**
   * Заводит репозиторий, в котором ещё ничего нет.
   *
   * Кладётся `meta.json` — версия схемы. Она всё равно нужна, и содержательного
   * файла на эту роль лучше нет: пустышка осталась бы мусором навсегда. README
   * приезжает следующим, обычным коммитом того же прохода.
   *
   * `head()` отвечает «пусто» и на 404, а 404 GitHub отдаёт и репозиторию,
   * которого токен не видит. Такой 404 и здесь — значит, репозиторий не пуст,
   * а не виден: совет про README увёл бы не туда (Журнал Штаба, 10.10.2026).
   */
  async function bootstrap(api: Client): Promise<string> {
    try {
      return await api.createFirst(layout.metaFile(), `${config.name}: заведение репозитория данных`)
    } catch (error) {
      if (error instanceof GitHubError && (error.status === 404 || error.temporary || error.conflict)) throw error
      const text = error instanceof Error ? error.message : 'Неизвестная ошибка'
      throw new Error(
        `Не вышло положить первый файл в пустой репозиторий: ${text}. ` +
          'Обходной путь — создать в нём любой файл через сайт GitHub, ' +
          'например README, и синхронизировать снова.',
      )
    }
  }

  /**
   * Совместимость схем.
   *
   * Репозиторий новее — не трогаем его вовсе: мы не знаем формы этих записей,
   * а отправка перезаписала бы файлы целиком. Репозиторий старее — те же
   * правила, что у файла-слепка (Р-24 «Дневников»): добавление модуля не мешает, изменение
   * формы записей мешает.
   */
  function checkRemoteVersion(version: number): void {
    if (version > config.schemaVersion) {
      throw new Error(
        `В репозитории данные схемы ${version}, здесь ${config.schemaVersion}. ` +
          'Обнови приложение на этом устройстве, иначе синхронизация затрёт то, ' +
          'чего не понимает.',
      )
    }
    db.checkSnapshotVersion(version)
  }

  function message(files: readonly RepoFile[]): string {
    const paths = files.map((file) => file.path).sort()
    const head = `${config.name}: ${paths.length === 1 ? paths[0] : `обновлено файлов ${paths.length}`}`
    return paths.length === 1 ? head : `${head}\n\n${paths.join('\n')}`
  }

  // ─── Порты поверх настоящей базы ─────────────────────────────────────────

  function realPorts(): Ports<R> {
    return {
      async readAll() {
        const data = {} as StoreData<R>
        for (const store of config.stores) {
          // Надгробия обязаны уехать: без них второе устройство воскресит
          // удалённое (Р-07 «Дневников»).
          Object.assign(data, { [store]: await db.getAll(store, { includeDeleted: true }) })
        }
        return data
      },

      // Тип записи здесь не проверить: файл пришёл с сервера, и всё, что о нём
      // известно, — `id` и `updatedAt`, на которых держится слияние. Тот же
      // уровень доверия, что у файла-слепка.
      merge: (store: S_, records, ties) => db.merge(store, records as never, 'remote', ties),

      listDirty: () => db.listDirty(),
      clearDirty: (refs) => db.clearDirty(refs),

      remembered: async () => (await db.settings.get<ShaByPath>(KEYS.tree)) ?? {},

      async remember(shas, commit) {
        await db.settings.set(KEYS.tree, shas)
        await db.settings.set(KEYS.lastAt, nowIso())
        if (commit) await db.settings.set(KEYS.lastCommit, commit)
      },

      share: (summary) => {
        nearby.put(config.dbName, nearbyOf(config.name, import.meta.env.BASE_URL, summary)).catch(() => undefined)
      },

      async errors() {
        const [log, built, sent, id] = await Promise.all([
          db.settings.get<unknown>(ERROR_KEYS.log),
          db.settings.get<string>(ERROR_KEYS.built),
          db.settings.get<Sent>(ERROR_KEYS.sent),
          db.meta.get<string>(BASE_ID),
        ])
        const now = Date.now()
        const errors = sendable(log, now)
        // Без метки базы файл не подписать.
        if (id === undefined) return null
        return {
          file: errorsFile(id, { device: deviceWord(navigator.userAgent), built: built ?? '', errors }),
          empty: errors.length === 0,
          worth: worthCommit(sent, errors, now),
          sent: () => db.settings.set(ERROR_KEYS.sent, sentNow(errors, now)),
        }
      },
    }
  }

  /** До среза проход не дошёл — нет токена или сети. Соседям они не нужны, считаем здесь (Я-58). */
  async function shareOffline(): Promise<void> {
    if (!config.summary) return
    try {
      const ports = realPorts()
      const { summary } = summaryOf(await ports.readAll(), today())
      if (summary) ports.share?.(summary)
    } catch {
      // Обмену это не ошибка: соседи покажут прежнее.
    }
  }

  // ─── Состояние для экрана ────────────────────────────────────────────────

  let status: SyncStatus = {
    state: 'off',
    pending: 0,
    lastAt: null,
    error: '',
    badToken: false,
    deferred: false,
  }
  const listeners = new Set<(value: SyncStatus) => void>()

  function publish(patch: Partial<SyncStatus>): void {
    status = { ...status, ...patch }
    for (const listener of listeners) listener(status)
  }

  function getStatus(): SyncStatus {
    return status
  }

  function subscribe(listener: (value: SyncStatus) => void): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  /** Пересчитывает видимое состояние, ничего не отправляя. */
  async function refreshStatus(): Promise<SyncStatus> {
    const current = await readConfig()
    const pending = (await db.listDirty()).length
    const lastAt = (await db.settings.get<string>(KEYS.lastAt)) ?? null

    if (!configured(current)) publish({ state: 'off', pending, lastAt, error: '', badToken: false })
    else if (status.state !== 'syncing') {
      publish({ state: status.error ? 'error' : 'idle', pending, lastAt })
    } else publish({ pending, lastAt })

    return status
  }

  /** Последняя ошибка среза, уже сказанная журналу. */
  let lastSummaryError: string | null = null

  /** Последняя ошибка самой базы, уже сказанная журналу. */
  let lastBaseError: string | null = null

  /** Идущий проход. Второй вызов подхватывает первый, а не запускает второй. */
  let running: Promise<SyncResult | null> | null = null

  /**
   * Синхронизировать сейчас. null — синхронизация не настроена или выключена,
   * это не ошибка.
   *
   * Ошибки не пробрасываются, а оседают в состоянии: проход запускается сам
   * по таймеру и по возврату сети, и некому их ловить. Экран показывает
   * последнюю.
   */
  async function syncNow(): Promise<SyncResult | null> {
    if (running) return running

    // Отпустить проход — на любом выходе: настройки не заполнены, проход упал,
    // база не открылась. Занятый навсегда `running` — это мёртвая
    // синхронизация до перезапуска приложения, и так уже было дважды.
    running = passNow()
      .catch(baseFailed)
      .finally(() => {
        running = null
        // Таймер правки, легшей посреди прохода, мог сработать, пока он шёл, —
        // и сгореть. Пауза прежняя: голова ветки у GitHub обновляется не мгновенно.
        if (edited) soonest(QUIET_MS)
      })

    return running
  }

  /**
   * Не прочиталась своя база или общая — занята другой вкладкой на обновлении
   * схемы, например. До сети дело не дошло, базу больше не трогаем: состояние —
   * с тем, что известно. Помеха чаще всего уходит сама, поэтому повтор.
   */
  function baseFailed(error: unknown): null {
    const text = error instanceof Error ? error.message : 'Неизвестная ошибка'
    passing = true
    publish({ state: 'error', error: text, badToken: false, deferred: false })
    retry()
    // В журнал — один раз, а не каждым повтором.
    if (text !== lastBaseError) reportError(error)
    lastBaseError = text
    return null
  }

  /** Пройдёт ли помеха сама: связь, сбой GitHub, занятая база. Токен, права и версия схемы — нет. */
  function temporary(error: unknown): boolean {
    if (error instanceof GitHubError) return error.temporary || error.conflict
    return error instanceof DOMException
  }

  async function passNow(): Promise<SyncResult | null> {
    // Раньше чтения очереди: правка, легшая после, — уже не наша.
    edited = false
    const current = await readConfig()
    lastBaseError = null
    if (!configured(current)) {
      succeeded()
      await refreshStatus()
      await shareOffline()
      return null
    }

    publish({ state: 'syncing', error: '', badToken: false })
    try {
      const api = client(current)
      const result = await runSync(api, realPorts())
      // В журнал ошибок устройства (`listenErrors`), а не в состояние
      // синхронизации: данные уехали, красная точка соврала бы. Одна и та же
      // ошибка — один раз: иначе каждый проход вытеснял бы из журнала остальные.
      if (result.summaryError && result.summaryError !== lastSummaryError) {
        reportError(new Error(`Срез итогов не положен: ${result.summaryError}`))
      }
      lastSummaryError = result.summaryError

      // Срок жизни токена приезжает заголовком ответа. Не приехал — значит
      // браузеру его читать не разрешили; тогда дата остаётся той, что
      // вписана руками в настройках. Тот же — не переписываем общую базу.
      const expiry = api.tokenExpiry()
      if (expiry && expiry !== current.tokenExpires) await family.setExpires(expiry, current.token)

      succeeded()
      publish({ state: 'idle', error: '', badToken: false, deferred: false })
      await refreshStatus()
      return result
    } catch (error) {
      // Проигранная до конца гонка — не поломка: очередь цела, соседняя
      // отправка только что прошла. Архитектура обещает «откладываем», а не
      // красную точку (Р-62 «Дневников»). Второй раз подряд — уже повод показать:
      // вечные молчаливые повторы спрятали бы настоящую поломку.
      const race = error instanceof GitHubError && error.conflict
      if (race && !status.deferred && fails === 0) {
        publish({ state: 'idle', error: '', badToken: false, deferred: true })
        fails = 1
        soonest(RETRY_MS)
        await refreshStatus()
        return null
      }

      const text = error instanceof Error ? error.message : 'Неизвестная ошибка'
      publish({
        state: 'error',
        error: text,
        badToken: error instanceof GitHubError && error.badToken,
        deferred: false,
      })
      passing = temporary(error)
      if (passing) retry()
      await refreshStatus()
      await shareOffline()
      return null
    }
  }

  // ─── Когда запускать ─────────────────────────────────────────────────────

  let timer: ReturnType<typeof setTimeout> | null = null
  /** Когда сработает `timer`. */
  let due = 0
  let lastAuto = 0
  /** Сколько повторов назначено подряд: от этого растёт пауза. */
  let fails = 0
  /** Последняя ошибка — из тех, что проходят сами. */
  let passing = true
  /** Сеть только что вернулась: первый отказ — скорее всего, от прежней или ещё не ожившей. */
  let networkBack = false
  /** Правка легла после начала последнего прохода: он её мог и не взять. */
  let edited = false

  function later(delay: number): void {
    if (timer) clearTimeout(timer)
    due = Date.now() + delay
    timer = setTimeout(() => {
      timer = null
      lastAuto = Date.now()
      void syncNow()
    }, delay)
  }

  /** То же, но уже назначенное раньше — своей правки, например, — не отодвигает. */
  function soonest(delay: number): boolean {
    const now = Date.now()
    // Просроченный таймер — устройство спало: сколько ему осталось, неизвестно.
    if (timer && due >= now && due <= now + delay) return false
    later(delay)
    return true
  }

  /**
   * Повторить самим (Я-66). Каждый следующий — вдвое позже, до получаса: повтор
   * начинает с нуля и тратит трафик. Конца у повторов нет: последний оставил бы
   * записи ждать случая, а «отложено» человек читает как «уйдёт само».
   */
  function retry(): void {
    if (networkBack) {
      networkBack = false
      soonest(QUIET_MS)
    } else if (soonest(Math.min(RETRY_MS * 2 ** fails, SLOW_RETRY_MS))) fails += 1
  }

  function succeeded(): void {
    fails = 0
    networkBack = false
  }

  /**
   * Подписывает синхронизацию на всё, после чего она может понадобиться:
   * правка в базе, возврат сети, возврат вкладки из фона, запуск приложения.
   *
   * Вызывается один раз на старте. Возвращает функцию отписки — она нужна
   * тестам и горячей перезагрузке, в жизни подписка живёт столько же, сколько
   * приложение.
   */
  function startAutoSync(): () => void {
    const unsubscribe = db.onChange((event) => {
      // Пришедшее с сервера отправлять обратно незачем — оно там и есть.
      // Записанное соседним окном отправит оно само (Я-66).
      if (event.origin === 'remote') return lookAfter()
      edited = true
      later(QUIET_MS)
    })

    /**
     * Соседнее окно могли закрыть раньше, чем оно отправило записанное.
     * Минута прошла, а очередь — она общая — не пуста: отправляем мы. Пуста —
     * в сеть не ходим.
     */
    let left: ReturnType<typeof setTimeout> | null = null
    function lookAfter(): void {
      if (left) clearTimeout(left)
      left = setTimeout(() => {
        left = null
        db.listDirty().then(
          (refs) => {
            if (refs.length > 0 && !timer && !running) later(0)
          },
          () => undefined,
        )
      }, RETRY_MS)
    }

    function wake(): void {
      const wait = lastAuto + MIN_GAP_MS - Date.now()
      // Больше минуты — часы устройства перевели назад.
      if (wait <= 0 || wait > MIN_GAP_MS) later(0)
      // Прошлый раз не вышло, а повтор мог уйти на полчаса: человек здесь — раньше.
      else if (status.state === 'error') soonest(wait)
    }

    /**
     * Сеть вернулась. Минута между проходами — для удачных: неудачный ждал
     * ровно этого (Я-66). Рвущаяся связь сообщает о себе часто, поэтому
     * не чаще, чем правки.
     */
    function online(): void {
      networkBack = true
      fails = 0
      if (status.state === 'error' && passing) later(Math.min(QUIET_MS, Math.max(0, lastAuto + QUIET_MS - Date.now())))
      else wake()
    }

    function onVisible(): void {
      if (document.visibilityState === 'visible') wake()
    }

    window.addEventListener('online', online)
    document.addEventListener('visibilitychange', onVisible)

    // Старт приложения: на другом устройстве могло накопиться за ночь.
    later(0)

    return () => {
      unsubscribe()
      window.removeEventListener('online', online)
      document.removeEventListener('visibilitychange', onVisible)
      if (left) clearTimeout(left)
      if (timer) clearTimeout(timer)
      timer = null
      edited = false
    }
  }

  return {
    readConfig,
    saveConfig,
    forgetToken,
    checkAccess,
    planDownload,
    runSync,
    getStatus,
    subscribe,
    refreshStatus,
    syncNow,
    startAutoSync,
  }
}

/**
 * Синхронизация — то, чем пользуется общий интерфейс (Я-03). Без таблицы
 * хранилищ: ни одна из этих функций от неё не зависит, и синхронизация любого
 * приложения сюда подходит.
 */
export type Sync = Pick<
  ReturnType<typeof createSync<StoreMap>>,
  'readConfig' | 'saveConfig' | 'forgetToken' | 'checkAccess' | 'getStatus' | 'subscribe' | 'refreshStatus' | 'syncNow'
>
