import { describe, expect, it } from 'vitest'
import { shelf, type Book, type Quote, type Session, type Shelf, type ShelfStores } from '../testing/shelf.ts'
import type { StoreData } from './db.ts'
import { deletions, ONE_ACTION_MS, plainTitle, type DeletedOptions } from './deleted.ts'

const at = (ms: number) => new Date(Date.parse('2026-12-23T12:00:00.000Z') + ms).toISOString()

const kinds = {
  shelf: (id: string, ms: number, over: Partial<Shelf> = {}): Shelf => ({ id, updatedAt: at(ms), name: id, order: 0, ...over }),
  book: (id: string, ms: number, over: Partial<Book> = {}): Book => ({ id, updatedAt: at(ms), title: id, addedOn: null, ...over }),
  session: (id: string, ms: number, over: Partial<Session> = {}): Session => ({
    id, updatedAt: at(ms), date: '2026-12-20', bookId: 'нет такой', minutes: 30, ...over,
  }),
  quote: (id: string, ms: number, over: Partial<Quote> = {}): Quote => ({ id, updatedAt: at(ms), bookId: 'нет такой', text: id, ...over }),
}
const gone = { deleted: true }

function list(data: Partial<StoreData<ShelfStores>>, over: Partial<DeletedOptions<ShelfStores>> = {}) {
  const all = { shelves: [], books: [], sessions: [], quotes: [], reviews: [], ...data }
  return deletions(all, { stores: shelf.stores, limit: 20, ...over }, (store) => shelf.storeNotes[store as keyof ShelfStores])
}
const ids = (result: ReturnType<typeof list>) => result.list.map((each) => each.records.map((record) => record.id))

describe('список удалений', () => {
  it('пусто — пусто; живое не показывается', () => {
    expect(list({})).toEqual({ list: [], more: false })
    expect(list({ books: [kinds.book('жива', 0)] }).list).toEqual([])
  })

  it('свежие сверху, у каждого — когда', () => {
    const found = list({
      books: [kinds.book('давно', 0, gone), kinds.book('только что', 90_000, gone), kinds.book('вчера', 5_000, gone)],
    })
    expect(ids(found)).toEqual([['только что'], ['вчера'], ['давно']])
    expect(found.list[0]?.at).toBe(at(90_000))
  })

  it('порциями: сколько просили и есть ли ещё', () => {
    const books = Array.from({ length: 5 }, (_, n) => kinds.book(`b${n}`, n * 10_000, gone))
    expect(list({ books }, { limit: 3 })).toMatchObject({ more: true, list: { length: 3 } })
    expect(list({ books }, { limit: 5 })).toMatchObject({ more: false, list: { length: 5 } })
  })

  it('спрятанное приложением в счёт порции не идёт', () => {
    const books = Array.from({ length: 4 }, (_, n) => kinds.book(`b${n}`, n * 10_000, gone))
    const rows = { books: (book: Book) => (book.id === 'b3' ? null : book.id) }
    expect(list({ books }, { rows, limit: 3 })).toMatchObject({ more: false, list: { length: 3 } })
  })
})

describe('одно действие — одна строка', () => {
  it('книга, удалённая вместе с сеансами: главная — справочная запись', () => {
    const found = list({
      sessions: [kinds.session('s1', 0, { ...gone, bookId: 'b' }), kinds.session('s2', 0, { ...gone, bookId: 'b' })],
      books: [kinds.book('b', ONE_ACTION_MS - 1, gone)],
    })
    expect(ids(found)).toEqual([['b', 's1', 's2']])
    expect(found.list[0]?.along).toEqual([])
  })

  it('два нажатия подряд — две строки', () => {
    expect(ids(list({ books: [kinds.book('a', 0, gone), kinds.book('b', ONE_ACTION_MS + 1, gone)] }))).toEqual([['b'], ['a']])
  })
})

describe('служебное не показывается и не возвращается', () => {
  it('надгробие с переносом', () => {
    expect(list({ shelves: [kinds.shelf('слита', 0, { ...gone, movedTo: 'k' })] }).list).toEqual([])
  })

  it('заменённое: в той же пачке живая запись — слияние двойников, правка строкой заново', () => {
    const shelves = [kinds.shelf('осталась', 0), kinds.shelf('ушла', 0, gone)]
    expect(list({ shelves }).list).toEqual([])
    // Другое хранилище — не пачка: удаление, тронувшее соседей, вернуть можно.
    expect(ids(list({ shelves: [kinds.shelf('ушла', 0, gone)], books: [kinds.book('тронута', 0)] }))).toEqual([['ушла']])
  })

  it('хранилище, названное служебным, — и по ссылке тоже', () => {
    const data = { shelves: [kinds.shelf('k', 0, gone)], books: [kinds.book('b', 9_000, { ...gone, shelfId: 'k' })] }
    const found = list(data, { rows: { shelves: null } })
    expect(ids(found)).toEqual([['b']])
    expect(found.list[0]?.along).toEqual([])
  })
})

describe('связанное', () => {
  const data = {
    shelves: [kinds.shelf('k', 0, gone)],
    books: [kinds.book('b', 9_000, { ...gone, shelfId: 'k' })],
    sessions: [kinds.session('s', 18_000, { ...gone, bookId: 'b' })],
  }

  it('без чего запись не видна, вернётся с ней — по цепочке', () => {
    const [session] = list(data).list
    expect(session?.records.map((each) => each.id)).toEqual(['s'])
    expect(session?.along.map((each) => each.id)).toEqual(['b', 'k'])
  })

  it('связанное — со всем, что ушло тем же нажатием: трату удалили раньше, комнату со всеми остальными — позже', () => {
    const found = list({
      books: [kinds.book('b', 9_000, gone)],
      sessions: [
        kinds.session('раньше', 0, { ...gone, bookId: 'b' }),
        kinds.session('с книгой 1', 9_000, { ...gone, bookId: 'b' }),
        kinds.session('с книгой 2', 9_100, { ...gone, bookId: 'b' }),
        kinds.session('чужой', 30_000, gone),
      ],
    })
    const early = found.list.find((each) => each.records[0]?.id === 'раньше')
    expect(early?.records).toHaveLength(1)
    expect(early?.along.map((each) => each.id)).toEqual(['b', 'с книгой 1', 'с книгой 2'])
    // А книга удалённое до неё не тянет: его удалили отдельно и нарочно.
    expect(found.list.find((each) => each.records[0]?.id === 'b')?.along).toEqual([])
  })

  it('живое и чужое не тянется', () => {
    const [session] = list({ ...data, books: [kinds.book('b', 9_000, { shelfId: 'k' })] }).list
    expect(session?.along).toEqual([])
  })

  it('мягкая связь не тянет: `refs` — всегда, остальные — по слову приложения', () => {
    expect(list(data, { soft: ['bookId'] }).list[0]?.along).toEqual([])
    const quotes = [{ ...kinds.quote('q', 50_000, gone), refs: ['b'] }]
    expect(list({ ...data, quotes }).list[0]?.along).toEqual([])
  })

  it('кольцо ссылок не вешает', () => {
    const books = [kinds.book('a', 0, { ...gone, shelfId: 'b' }), kinds.book('b', 9_000, { ...gone, shelfId: 'a' })]
    expect(list({ books }).list.map((each) => each.along.map((one) => one.id))).toEqual([['a'], ['b']])
  })
})

describe('подпись', () => {
  it('приложения — со всеми данными, вместе с надгробиями', () => {
    const rows = {
      sessions: (session: Session, all: StoreData<ShelfStores>) =>
        `${session.minutes} мин — ${all.books.find((book) => book.id === session.bookId)?.title}`,
    }
    const found = list(
      { books: [kinds.book('b', 0, { ...gone, title: 'Остров' })], sessions: [kinds.session('s', 9_000, { ...gone, bookId: 'b' })] },
      { rows },
    )
    expect(found.list[0]?.records[0]?.title).toBe('30 мин — Остров')
  })

  it('приложения упала на давней записи — запасная, список цел', () => {
    const rows = {
      books: () => {
        throw new TypeError('нет поля')
      },
    }
    expect(list({ books: [kinds.book('b', 0, { ...gone, title: 'Остров' })] }, { rows }).list[0]?.records[0]?.title).toMatch(/^Остров/)
  })

  it('запасная: название и день, один день, ничего', () => {
    const base = { id: 'x', updatedAt: at(0) }
    expect(plainTitle({ ...base, title: 'Остров\nсокровищ', date: '2026-12-20' } as never, 'книги')).toBe('Остров сокровищ, 20.12.2026')
    expect(plainTitle({ ...base, date: '2026-12-20' } as never, 'сеансы')).toBe('сеансы: 20.12.2026')
    expect(plainTitle(base, 'сеансы')).toBe('сеансы')
  })

  it('длинный текст обрезается', () => {
    const title = list({ quotes: [kinds.quote('q', 0, { ...gone, text: 'а'.repeat(500) })] }).list[0]?.records[0]?.title
    expect(title).toHaveLength(80)
    expect(title?.endsWith('…')).toBe(true)
  })
})
