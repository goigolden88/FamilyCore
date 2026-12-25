import { describe, expect, it, vi } from 'vitest'
import { shelf } from '../testing/shelf.ts'
import {
  cleanMessage,
  cleanWhere,
  deviceWord,
  ERROR_DAYS,
  errorsFile,
  gatherErrors,
  isErrorsPath,
  isHidden,
  isNoise,
  mergeErrors,
  parseErrors,
  sendable,
  sentNow,
  settleClock,
  worthCommit,
  type AppError,
  type SentError,
} from './errors.ts'
import { createClient } from './github.ts'
import { checkConfig, type AppConfig } from './model.ts'
import type { ShelfStores } from '../testing/shelf.ts'

const NOW = Date.parse('2026-12-25T10:00:00.000Z')
const HOUR = 3_600_000
const DAY = 24 * HOUR
const ago = (ms: number) => new Date(NOW - ms).toISOString()

function error(message: string, over: Partial<AppError> = {}): AppError {
  return { at: ago(0), message, where: '#/entries', ...over }
}

describe('содержимое записей в текст ошибки не попадает', () => {
  it.each([
    // Chrome цитирует разбираемое — с кавычками внутри.
    [`SyntaxError: Unexpected token 'П', "{"note":"Пр"... is not valid JSON`, `SyntaxError: Unexpected token '…', "…" is not valid JSON`],
    [`SyntaxError: Unexpected token 'x', ..."врач "... is not valid JSON`, `SyntaxError: Unexpected token 'x', "…" is not valid JSON`],
    ['Error: Категория «Здоровье» уже есть', 'Error: Категория «…» уже есть'],
    ['Error: «Обед «У Пети»» не найден', 'Error: «…» не найден'],
    ['Error: «а «б «в» г «д»»» и «Кофе» нет', 'Error: «…» и «…» нет'],
    ['Error: текст «оборван на полусл', 'Error: текст «…'],
    ['RangeError: Cannot convert "1500 с чаевыми" to a BigInt', 'RangeError: Cannot convert "…" to a BigInt'],
    ['Error: нет «Кофе» и «amountOf»', 'Error: нет «…» и «amountOf»'],
    // Одно латинское слово — и имя, и категория: в кавычках приложения его не оставляем.
    ['Error: у «Zdrowie» нет категории', 'Error: у «…» нет категории'],
    ['SyntaxError: JSON Parse error: Unexpected identifier "Ivanova"', 'SyntaxError: JSON Parse error: Unexpected identifier "…"'],
    ["Error: нет 'Ivanova'", "Error: нет '…'"],
    ['Error: ’Аня’, ‘Боря’ и „Вася“', 'Error: ‘…’, ‘…’ и „…“'],
    ['ZodError: [{"path":["name"],"received":"Ivanova"}]', 'ZodError: {…}'],
    ['Error: ответ {"name":"Ivanova","sum":48', 'Error: ответ {…}'],
    ['Error: Не сошлось: 1 250 000 ₽ вместо 48 zł и 12,50', 'Error: Не сошлось: … вместо … и …'],
    ['Error: Не сошлось: 250000, -1500, 1500руб', 'Error: Не сошлось: …, -…, …'],
    ['Error: письмо на ivan.petrov@gmail.com не ушло', 'Error: письмо на … не ушло'],
    ['Error: телефон +7 921 555-12-34 уже есть, 8(921)555-12-34 тоже', 'Error: телефон … уже есть, … тоже'],
    ['Error: http://localhost/#/dish/Борщ и #/cat/Zdrowie', 'Error: http://localhost/#/dish/… и #/cat/…'],
  ])('%s', (raw, clean) => {
    expect(cleanMessage(raw)).toBe(clean)
  })

  it('адрес — без запроса: поделённый текст и аргументы ошибки React', () => {
    expect(cleanMessage('Error: нет экрана #/inbox?shared=%D0%BB%D0%B8%D1%87%D0%BD%D0%BE')).toBe('Error: нет экрана #/inbox')
    expect(cleanMessage('Error: Minified React error #31; visit https://react.dev/errors/31?args[]=Ivan for the full')).toBe(
      'Error: Minified React error #31; visit https://react.dev/errors/31 for the full',
    )
  })

  it('ни имени репозитория данных, ни токена', async () => {
    expect(cleanMessage('Error: GET https://api.github.com/repos/me/ZlotyData/git/trees')).not.toMatch(/me\/|ZlotyData/)
    expect(cleanMessage('Error: token github_pat_11AB_cdef и ghp_123abc')).toBe('Error: token … и …')
    // Настоящий текст клиента ядра, а не пересказ: переписали там — упадёт здесь.
    const fetch = vi.fn(async () => new Response('{}', { status: 404 }))
    const refused = await createClient({ repo: { owner: 'me', name: 'ZlotyData', branch: 'main' }, token: 't', fetch })
      .info()
      .catch((reason: Error) => reason.message)
    expect(refused).toContain('me/ZlotyData')
    expect(cleanMessage(refused as string)).not.toMatch(/ZlotyData/)
  })

  it('ключи и имя репозитория — без слов «репозиторий» и «github.com» тоже', () => {
    for (const secret of [
      'sk-ant-api03-AbCdEf-123456',
      'AIzaSyA-1234567890abcdefghijklmnopqrstuv',
      'bot123456:AAExyz_abc',
      'AKIAIOSFAbCdEXAMPLE',
      'gsk_AbCdefgh',
      '123456789:AAExyzabcAAExyzabcAAExyzabc',
      'eyJhbGciOi.eyJzdWIi.c2ln',
      'user:secret@example.com',
      'me/ZlotyData',
      'https://raw.githubusercontent.com/me/ZlotyData/main/x.json',
      'me/ZlotyData/git/trees',
    ]) {
      expect(cleanMessage(`Error: ${secret} не принят`)).not.toMatch(/AbCd|SyA|AAE|eyJ|secret|me\/|ZlotyData/)
    }
    expect(cleanMessage('Error: https://a.b/x#token=abc и password=qwe')).not.toMatch(/abc|qwe/)
  })

  it('обрезанный посреди цитаты — без цитаты; база64 и чужой текст страницу не вешают', () => {
    const noisy = Array.from({ length: 8000 }, (_, i) => 'Ab1+/xYz9'[(i * i + 7 * i) % 9]).join('')
    for (const long of [`data:image/jpeg;base64,${noisy}`, '« '.repeat(4000), '" '.repeat(4000), '1 '.repeat(4000), 'a/'.repeat(4000), `x${"'".repeat(8000)}`]) {
      const from = performance.now()
      cleanMessage(`TypeError: ${long}`)
      expect(performance.now() - from).toBeLessThan(500)
    }
    expect(cleanMessage(`SyntaxError: "Обед с Аней ${'и чай '.repeat(300)}" is not valid JSON`)).toBe('SyntaxError: "…')
    expect(cleanMessage(`Error: ${'слово '.repeat(165)} ivan.petrov@gmail.com`)).not.toContain('ivan')
  })

  it('место в тексте и версия — одно короткое число; телефон и сумма за тем же словом вымараны', () => {
    for (const message of [
      'Error: line 3 79161234567',
      'Error: line 79161234567',
      'Error: line 12\n1 250 000',
      'Error: position +7 (921) 555-12-34',
      'Error: position 48250,50',
      'Error: файл версии 3 48250,50',
      'Error: версия 48250',
      'Error: версия 25.12.1990',
      'Error: v1.48250',
    ]) {
      expect(cleanMessage(message), message).not.toMatch(/7916|250|555|1990/)
    }
  })

  it('имена из кода остаются — без них ошибку не найти', () => {
    for (const message of [
      "TypeError: undefined is not an object (evaluating 'e.items[0].name')",
      "TypeError: e.items.map is not a function. (In 'e.items.map((e)=>e.id)', 'e.items.map' is undefined)",
      "NotFoundError: Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node.",
      `TypeError: can't access property "name", x is undefined`,
      "SyntaxError: Expected ',' or '}' after property value in JSON at position 48 (line 1 column 49)",
      'SyntaxError: Unexpected end of JSON input at position 4821 (line 12 column 4822)',
      'Error: workbox v1.12.10, нужна версия 1.12.10',
      'Error: файл entries/2026-12.json: запись 3 без id',
      'Error: GitHub ответил 502',
      "TypeError: Cannot read properties of undefined (reading 'amount')",
      "DataError: Failed to execute 'put' on 'IDBObjectStore': Evaluating the object store's key path did not yield a value.",
      "ReferenceError: Can't find variable: foo, it doesn't exist",
      'Error: Срез итогов не положен: attention[0]: key «recurring.waiting» повторяется',
    ]) {
      expect(cleanMessage(message)).toBe(message)
    }
  })

  it('дважды вымаранное — то же самое: журнал чистится ещё раз при отправке', () => {
    for (const message of [`"{"a":"б"... is not valid JSON`, '«а «б»» и "в г" и «д', 'нечётная " кавычка']) {
      expect(cleanMessage(cleanMessage(message))).toBe(cleanMessage(message))
    }
  })

  it('экран — словами адреса: ни id, ни дня, ни названия', () => {
    expect(cleanWhere('#/')).toBe('#/')
    expect(cleanWhere('#/entries')).toBe('#/entries')
    expect(cleanWhere('#/cycle/01JFMZ3N8Q5W7X2K4R6T9V0B1C')).toBe('#/cycle/…')
    expect(cleanWhere('#/day/2026-12-24/edit')).toBe('#/day/…/edit')
    expect(cleanWhere('#/dish/%D0%B1%D0%BE%D1%80%D1%89')).toBe('#/dish/…')
    expect(cleanWhere('#/person/Ivanova')).toBe('#/person/…')
  })
})

describe('шум человека не зовёт', () => {
  it.each([
    'ResizeObserver loop completed with undelivered notifications.',
    'ResizeObserver loop limit exceeded',
    'Script error.',
    'TypeError: Failed to fetch',
    'TypeError: NetworkError when attempting to fetch resource.',
    'TypeError: Load failed',
    'AbortError: The user aborted a request.',
    `TypeError: Failed to update a ServiceWorker for scope ('https://a.b/') with script ('https://a.b/sw.js'): An unknown error occurred when fetching the script.`,
  ])('%s', (message) => {
    expect(isNoise(message)).toBe(true)
  })

  it('обрыв сети словами клиента ядра', async () => {
    const lost = await createClient({
      repo: { owner: 'me', name: 'data', branch: 'main' },
      token: 't',
      fetch: async () => Promise.reject(new TypeError('x')),
    })
      .head()
      .catch((reason: Error) => reason.message)
    expect(isNoise(`GitHubError: ${lost as string}`)).toBe(true)
  })

  it('расширение браузера — по верху стека; в середине нашего — ошибка наша', () => {
    const own = 'https://goigolden88.github.io/Zloty/assets/index-a1.js:1:2'
    const foreign = 'chrome-extension://abcdef/content.js:3:4'
    expect(isNoise('TypeError: x is null', `${foreign}\nTypeError: x is null\n at f (${foreign})`)).toBe(true)
    expect(isNoise('TypeError: x is null', `\nx@moz-extension://1-2/a.js:1:1`)).toBe(true)
    expect(isNoise('TypeError: x is null', `${own}\nTypeError: x is null\n at f (${own})\n at g (${foreign})`)).toBe(false)
  })

  it('настоящие — не шум', () => {
    for (const message of [
      "TypeError: Cannot read properties of null (reading 'day')",
      'QuotaExceededError: место кончилось',
      'без текста',
      // Отменилась запись в базу — у человека не сохранилось. Chrome, Safari, Firefox.
      'AbortError: The transaction was aborted, so the request cannot be fulfilled.',
      'AbortError: Transaction aborted',
      'AbortError: A request was aborted, for example through a call to IDBTransaction.abort.',
      'TimeoutError: Transaction timed out due to inactivity.',
    ]) {
      expect(isNoise(message)).toBe(false)
    }
  })
})

describe('журнал', () => {
  it('разные экраны — разные ошибки, разные id и числа — одна', () => {
    const log = mergeErrors(
      [],
      [error('нет записи 01JFMZ3N'), error('нет записи 01JFMZ4P'), error('нет записи 01JFMZ3N', { where: '#/' })],
    )
    expect(log.map(({ where, count }) => [where, count])).toEqual([
      ['#/entries', 2],
      ['#/', undefined],
    ])
  })

  it('прежний журнал — без счёта и сборки, с неприкрытым текстом — уезжает вымаранным', () => {
    const old = [
      { at: ago(DAY), message: 'Error: «Кофе с Аней» нет', where: '#/day/2026-12-24' },
      { at: ago(2 * DAY), message: 'Error: «Обед» нет', where: '#/day/2026-12-23' },
      { at: ago(DAY), message: 'TypeError: Failed to fetch', where: '#/' },
      'мусор',
    ]
    expect(sendable(old, NOW)).toEqual([
      { at: ago(DAY), message: 'Error: «…» нет', where: '#/day/…', first: ago(2 * DAY), count: 2, built: '' },
    ])
  })

  it('время впереди часов прижимается к ним, но не раньше сборки: иначе жила бы год', () => {
    const [built, ahead] = ['2026-12-20T00:00:00.000Z', '2027-12-25T10:00:00.000Z']
    const log = [error('спешили', { at: ahead, first: ahead, count: 2 }), error('вовремя'), 'мусор']
    expect(settleClock(log, NOW, built)).toEqual([error('спешили', { at: ago(0), first: ago(0), count: 2 }), error('вовремя')])
    // Часы, наоборот, отстали: вперёд уехали не ошибки, а они сами. Прижатая
    // к сборке старше месяца вчерашняя ошибка не уехала бы никогда.
    expect(settleClock([error('вовремя')], NOW - 300 * DAY, built)).toBeNull()
    expect(settleClock([error('вовремя')], NOW, built)).toBeNull()
    expect(settleClock(undefined, NOW, built)).toBeNull()
  })

  it(`не повторялась ${ERROR_DAYS} дней — уходит; время впереди часов — остаётся`, () => {
    const log = [
      error('из будущего', { at: '2030-01-01T00:00:00.000Z' }),
      error('свежая', { at: ago((ERROR_DAYS - 1) * DAY) }),
      error('давняя', { at: ago((ERROR_DAYS + 1) * DAY) }),
    ]
    expect(sendable(log, NOW).map(({ message }) => message)).toEqual(['из будущего', 'свежая'])
  })
})

describe('стоят ли ошибки своего коммита', () => {
  const [one, two] = [error('первая'), error('вторая')]

  it('ничего не отправляли: есть ошибка — да, нет — нет', () => {
    expect(worthCommit(undefined, [one], NOW)).toBe(true)
    expect(worthCommit(undefined, [], NOW)).toBe(false)
  })

  it('новая — не чаще раза в час, подросший счёт — раз в день', () => {
    const sent = sentNow([one], NOW)
    expect(worthCommit(sent, [two, one], NOW + HOUR - 1)).toBe(false)
    expect(worthCommit(sent, [two, one], NOW + HOUR)).toBe(true)
    const grown = [{ ...one, count: 40 }]
    expect(worthCommit(sent, grown, NOW + DAY - 1)).toBe(false)
    expect(worthCommit(sent, grown, NOW + DAY)).toBe(true)
  })

  it('часы перевели назад или настройка испорчена — не ждём', () => {
    expect(worthCommit(sentNow([one], NOW + 400 * DAY), [two], NOW)).toBe(true)
    for (const broken of [{ at: Number.NaN, kinds: '' }, null, 'мусор', {}]) {
      expect(worthCommit(broken as never, [two], NOW)).toBe(true)
      expect(worthCommit(broken as never, [], NOW)).toBe(broken !== null && typeof broken === 'object' && 'at' in broken)
    }
  })
})

describe('файл устройства', () => {
  const sent = (over: Partial<SentError> = {}): SentError => ({
    at: ago(0),
    message: 'сломалось',
    where: '#/',
    first: ago(DAY),
    count: 3,
    built: ago(2 * DAY),
    ...over,
  })

  it('доезжает до читателя как был', () => {
    const value = { device: 'Android, Chrome', built: ago(DAY), errors: [sent()] }
    const file = errorsFile('01J', value)
    expect(isErrorsPath(file.path)).toBe(true)
    expect(parseErrors(file.content)).toEqual(value)
  })

  it('ошибок нет — от сборки не зависит: иначе пустой уезжал бы каждым обновлением', () => {
    const empty = (built: string) => errorsFile('01J', { device: 'Mac, Safari', built, errors: [] }).content
    expect(empty(ago(0))).toBe(empty(ago(DAY)))
  })

  it('непонятное не роняет читателя', () => {
    for (const text of ['', '[]', 'null', '{"format":2,"errors":[]}', '{"format":1}']) expect(parseErrors(text)).toBeNull()
    expect(parseErrors('{"format":1,"errors":[null,{"message":1}]}')).toEqual({ device: 'устройство', built: '', errors: [] })
  })

  it('путь: чужое в той же папке — не наше', () => {
    for (const path of ['errors/a.json', 'x/.errors/a.json', '.errors/a/b.json', '.errors/a.txt', '.errors/.json']) {
      expect(isErrorsPath(path)).toBe(false)
    }
  })

  it('хранилище там лежать не может', () => {
    const at = (place: object) => () =>
      checkConfig({ ...shelf, places: { ...shelf.places, shelves: place } } as unknown as AppConfig<ShelfStores>)
    expect(at({ split: 'none', path: '.errors/a.json' })).toThrow('место ошибок')
    expect(at({ split: 'year', dir: '.errors', dateOf: () => null })).toThrow('место ошибок')
  })

  it('устройство — словами, без номера версии', () => {
    const chrome = 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36'
    expect(deviceWord(`Mozilla/5.0 (Linux; Android 10; K) ${chrome}`)).toBe('Android, Chrome')
    expect(deviceWord(`Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${chrome} Edg/142.0`)).toBe('Windows, Edge')
    expect(deviceWord('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Safari/604.1')).toBe('iPhone, Safari')
    expect(deviceWord('')).toBe('устройство')
  })

  it('одна ошибка на двух устройствах — одна строка: счёт сложен, края общие', () => {
    const files = [
      { id: 'b', file: { device: 'Windows, Chrome', built: '2', errors: [sent({ count: 2, at: ago(HOUR), first: ago(5 * DAY), built: '1' })] } },
      { id: 'a', file: { device: 'Android, Chrome', built: '2', errors: [sent({ built: '2' }), sent({ message: 'другая', at: ago(DAY) })] } },
    ]
    const all = gatherErrors(files, NOW)
    expect(all).toHaveLength(2)
    expect(all[0]).toMatchObject({
      message: 'сломалось',
      count: 5,
      first: ago(5 * DAY),
      last: ago(0),
      built: '2',
      devices: ['Android, Chrome', 'Windows, Chrome'],
      // На телефоне случилась уже на нынешней сборке.
      quiet: false,
    })
    expect(gatherErrors([...files].reverse(), NOW)).toEqual(all)
  })

  it(`давняя не показывается: файл стёртой базы никто не опустошит`, () => {
    const file = (at: string) => ({ id: at, file: { device: 'x', built: '', errors: [sent({ at })] } })
    expect(gatherErrors([file(ago((ERROR_DAYS + 1) * DAY)), file(ago(DAY))], NOW)).toMatchObject([{ count: 3, devices: ['x'] }])
    expect(gatherErrors([file(ago((ERROR_DAYS + 1) * DAY))], NOW)).toEqual([])
  })

  it('«не повторялась на новой сборке» — когда так на всех устройствах', () => {
    const at = (built: string) => ({ device: 'x', built: '3', errors: [sent({ built })] })
    expect(gatherErrors([{ id: 'a', file: at('1') }, { id: 'b', file: at('2') }], NOW)[0]?.quiet).toBe(true)
    expect(gatherErrors([{ id: 'a', file: at('1') }, { id: 'b', file: at('3') }], NOW)[0]?.quiet).toBe(false)
    expect(gatherErrors([{ id: 'a', file: at('') }], NOW)[0]?.quiet).toBe(false)
  })

  it('скрытая возвращается, когда повторилась, — и на устройстве, чьи часы отстают', () => {
    const file = (over: Partial<SentError>) => ({ device: 'x', built: '', errors: [sent(over)] })
    const before = gatherErrors([{ id: 'a', file: file({}) }, { id: 'b', file: file({ at: ago(20 * DAY) }) }], NOW)[0]!
    const seen = new Set(before.marks)
    expect(isHidden(before, seen)).toBe(true)
    const again = gatherErrors([{ id: 'a', file: file({}) }, { id: 'b', file: file({ at: ago(19 * DAY), count: 4 }) }], NOW)[0]!
    expect(isHidden(again, seen)).toBe(false)
    // Файл стёртого устройства исчез — старое от этого новым не стало.
    expect(isHidden(gatherErrors([{ id: 'a', file: file({}) }], NOW)[0]!, seen)).toBe(true)
  })
})
