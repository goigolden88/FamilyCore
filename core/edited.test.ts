import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { shelf, type Session } from '../testing/shelf.ts'
import { createDb } from './db.ts'
import { applyEdit, sameValue } from './edited.ts'
import type { Base } from './model.ts'

/**
 * Правка формы поверх свежей записи (Я-68). Два `createDb` одной базы — два окна
 * приложения: общая у них только сама база, как и в браузере.
 */

const T1 = '2026-12-25T10:00:00.000Z'

type Meal = Base & {
  name: string
  money?: { amount: number; currency: string }
  tags?: string[]
  remind?: boolean
  note?: string
  liters?: number
  price?: number
}
const meal = (over: Partial<Meal> = {}): Meal => ({ id: 'm', updatedAt: T1, name: 'Обед', ...over })

describe('что взять из формы, а что из базы', () => {
  it('изменённое человеком — из формы, остальное — свежее', () => {
    const opened = meal({ note: 'старая' })
    const lying = meal({ note: 'из соседнего окна', updatedAt: '2026-12-25T11:00:00.000Z' })
    expect(applyEdit(lying, opened, { ...opened, name: 'Ужин', updatedAt: 'форма' })).toEqual({
      kind: 'saved',
      record: { ...lying, name: 'Ужин' },
    })
  })

  it('поле, о котором форма не знала, остаётся', () => {
    const opened = meal()
    expect(applyEdit(meal({ note: 'дописали' }), opened, { ...opened, name: 'Ужин' })).toMatchObject({
      kind: 'saved',
      record: { name: 'Ужин', note: 'дописали' },
    })
  })

  it('одно поле изменили оба: осталось из формы, сказано какое и что стёрто', () => {
    const opened = meal({ note: 'старая' })
    const lying = meal({ name: 'Завтрак', note: 'чужая' })
    expect(applyEdit(lying, opened, { ...opened, name: 'Ужин' })).toEqual({
      kind: 'over',
      record: meal({ name: 'Ужин', note: 'чужая' }),
      fields: ['name'],
      was: lying,
      opened: { ...opened, name: 'Ужин' },
    })
  })

  it('изменили оба одинаково — не помеха', () => {
    expect(applyEdit(meal({ name: 'Ужин' }), meal(), meal({ name: 'Ужин' }))).toMatchObject({ kind: 'saved' })
  })

  it('вложенное и списки — по значению: порядок ключей не правка, порядок списка — правка', () => {
    const opened = meal({ money: { amount: 10, currency: 'PLN' }, tags: ['а', 'б'] })
    const lying = meal({ money: { amount: 20, currency: 'PLN' }, tags: ['а', 'б', 'в'] })
    // Форма собрала те же значения новыми объектами.
    const untouched = meal({ money: { currency: 'PLN', amount: 10 }, tags: ['а', 'б'], name: 'Ужин' })
    expect(applyEdit(lying, opened, untouched)).toEqual({ kind: 'saved', record: { ...lying, name: 'Ужин' } })
    // Тронутое — целиком: полсуммы от одного окна и валюта от другого хуже.
    expect(applyEdit(lying, opened, { ...opened, tags: ['б', 'а'] })).toMatchObject({
      kind: 'over',
      fields: ['tags'],
      record: { money: { amount: 20 }, tags: ['б', 'а'] },
    })
  })

  it('стёртое поле уходит из записи — и `undefined`, и удалённое', () => {
    const opened = meal({ note: 'была', tags: ['а'] })
    const { note: _note, ...without } = opened
    for (const edited of [without, { ...opened, note: undefined }]) {
      const result = applyEdit(opened, opened, edited)
      expect(result.kind).toBe('saved')
      expect(result.kind === 'saved' && Object.keys(result.record)).toEqual(['id', 'updatedAt', 'name', 'tags'])
    }
    // Там дописали, здесь стёрли — стёрто, но сказано.
    expect(applyEdit(meal({ note: 'дописали' }), opened, without)).toMatchObject({ kind: 'over', fields: ['note'] })
  })

  it('`undefined` и нет поля — одно; снятая галочка там, где «нет поля = включено», — правка', () => {
    expect(sameValue(meal({ note: undefined }), meal())).toBe(true)
    expect(applyEdit(meal(), meal(), meal({ remind: false }))).toMatchObject({ record: { remind: false } })
    expect(applyEdit(meal({ note: 'дописали' }), meal(), meal({ note: undefined }))).toMatchObject({
      kind: 'saved',
      record: { note: 'дописали' },
    })
  })

  it('поля, верные только вместе, берутся вместе', () => {
    const opened = meal({ liters: 10, price: 6 })
    const lying = meal({ liters: 20, price: 7, note: 'чужая' })
    const edited = { ...opened, liters: 12 }
    expect(applyEdit(lying, opened, edited, { together: [['liters', 'price']] })).toMatchObject({
      kind: 'over',
      fields: ['liters', 'price'],
      record: { liters: 12, price: 6, note: 'чужая' },
    })
    expect(applyEdit(lying, opened, { ...opened, name: 'Ужин' }, { together: [['liters', 'price']] })).toMatchObject({
      kind: 'saved',
      record: { liters: 20, price: 7 },
    })
  })

  it('группы с общим полем тянут друг друга в любом порядке', () => {
    const opened = meal({ liters: 10, price: 6, money: { amount: 60, currency: 'PLN' } })
    const lying = { ...opened, price: 7, money: { amount: 70, currency: 'PLN' } }
    const edited = { ...opened, liters: 12 }
    const groups: ('liters' | 'price' | 'money')[][] = [['liters', 'price'], ['price', 'money']]
    const direct = applyEdit(lying, opened, edited, { together: groups })
    expect(direct).toMatchObject({ kind: 'over', fields: ['price', 'money'], record: edited })
    expect(applyEdit(lying, opened, edited, { together: [...groups].reverse() })).toEqual(direct)
  })

  it('вид сменили там, поле прежнего вида вписали здесь — запись остаётся цельной', () => {
    type Entry = Base & { kind: string; station?: string; what?: string }
    const opened: Entry = { id: 'e', updatedAt: T1, kind: 'заправка' }
    const lying: Entry = { ...opened, kind: 'ремонт', what: 'масло' }
    expect(
      applyEdit(lying, opened, { ...opened, station: 'Шелл' }, { together: [['kind', 'station', 'what']] }),
    ).toMatchObject({ kind: 'over', record: { ...opened, station: 'Шелл' }, fields: ['kind', 'what'] })
  })

  it('поле вида, которое ещё и считается из другого, — в обеих группах: ни одной половины', () => {
    type Entry = Base & { kind: string; amount: number; liters?: number; price?: number; station?: string; what?: string }
    const opened: Entry = { id: 'e', updatedAt: T1, kind: 'заправка', amount: 30, liters: 5, price: 6 }
    const { liters: _liters, price: _price, ...bare } = opened
    const lying: Entry = { ...bare, kind: 'ремонт', what: 'масло', amount: 500 }
    const edited = { ...opened, price: 7, amount: 35 }
    // Группы — из чеклиста `02-Подключение-формы`.
    const result = applyEdit(lying, opened, edited, {
      together: [
        ['amount', 'liters', 'price'],
        ['kind', 'station', 'what', 'liters', 'price'],
      ],
    })
    expect(result).toMatchObject({ kind: 'over', record: edited })
    expect(result.kind === 'over' && result.record).not.toHaveProperty('what')
  })

  describe('приведённое формой к своему виду — не правка', () => {
    // Как у событий «Злотых»: пустое поле есть всегда, отмеченные — по порядку нажатий.
    type Draft = { name: string; note: string; tags: string[] }
    const draftOf = (record: Meal): Draft => ({ name: record.name, note: record.note ?? '', tags: record.tags ?? [] })
    const build = (draft: Draft, record: Meal): Meal => ({ ...record, ...draft, tags: [...draft.tags].sort() })

    const opened = meal({ tags: ['б', 'а'] })
    const lying = meal({ tags: ['б', 'а', 'в'], note: 'с телефона' })
    const start = draftOf(opened)
    const untouched = build(start, opened)

    it('с `untouched` чужое цело', () => {
      // Галочку сняли и вернули: отмеченный уехал в конец.
      const edited = build({ ...start, name: 'Ужин', tags: ['а', 'б'] }, opened)
      expect(applyEdit(lying, opened, edited, { untouched })).toEqual({ kind: 'saved', record: { ...lying, name: 'Ужин' } })
      // Без него ядру не отличить — потому он и в чеклисте.
      expect(applyEdit(lying, opened, edited)).toMatchObject({ record: { tags: ['а', 'б'], note: '' } })
    })

    it('а настоящая правка тех же полей — пишется', () => {
      const edited = build({ ...start, note: 'моя', tags: ['а'] }, opened)
      expect(applyEdit(opened, opened, edited, { untouched })).toMatchObject({
        kind: 'saved',
        record: { note: 'моя', tags: ['а'] },
      })
      expect(applyEdit(lying, opened, edited, { untouched })).toMatchObject({ kind: 'over', fields: ['tags', 'note'] })
    })

    it('после «поверх» приведённое в открытое не попадает: следующая правка того же поля — не помеха', () => {
      const there = { ...opened, name: 'Завтрак' }
      const mine = { ...start, name: 'Ужин' }
      const first = applyEdit(there, opened, build(mine, opened), { untouched })
      expect(first).toMatchObject({ kind: 'over', fields: ['name'], opened: { ...opened, name: 'Ужин' } })
      if (first.kind !== 'over') return
      expect(first.opened).not.toHaveProperty('note')

      const next = build({ ...mine, note: 'дописал', tags: ['а'] }, first.opened)
      expect(applyEdit(first.record, first.opened, next, { untouched: build(mine, first.opened) })).toMatchObject({
        kind: 'saved',
        record: { name: 'Ужин', note: 'дописал', tags: ['а'] },
      })
    })
  })

  it('удалённую не трогает; с согласия — возвращает поверх того, что в ней было', () => {
    const lying = meal({ note: 'дописали', deleted: true, movedTo: 'x' })
    const edited = meal({ name: 'Ужин' })
    expect(applyEdit(lying, meal(), edited)).toEqual({ kind: 'gone', was: lying })
    expect(applyEdit(undefined, meal(), edited)).toEqual({ kind: 'gone', was: undefined })
    expect(applyEdit(lying, meal(), edited, { revive: true })).toEqual({
      kind: 'saved',
      record: meal({ name: 'Ужин', note: 'дописали' }),
    })
    expect(applyEdit(undefined, meal(), edited, { revive: true })).toEqual({ kind: 'saved', record: edited })
  })

  it('возврат через форму со сборкой с нуля: `untouched` метки удаления не знает, а запись возвращается', () => {
    const opened = meal({ deleted: true, movedTo: 'x' })
    for (const edited of [meal(), meal({ name: 'Ужин' })]) {
      expect(applyEdit(opened, opened, edited, { untouched: meal() })).toEqual({ kind: 'saved', record: edited })
    }
    // И обратно: удаляет человек.
    expect(applyEdit(meal(), meal(), meal({ deleted: true }), { untouched: meal() })).toMatchObject({
      record: { deleted: true },
    })
  })

  it('удаление и возврат самим человеком — правка, а не помеха', () => {
    const gone = meal({ deleted: true })
    expect(applyEdit(meal({ note: 'чужая' }), meal(), gone)).toEqual({
      kind: 'saved',
      record: meal({ note: 'чужая', deleted: true }),
    })
    expect(applyEdit(gone, meal(), gone)).toEqual({ kind: 'saved', record: gone })
    expect(applyEdit(gone, gone, meal())).toEqual({ kind: 'saved', record: meal() })
  })

  it('чужой id — ошибка, а не запись; самих id в тексте нет: бывают из названия', () => {
    expect(() => applyEdit(meal(), meal(), { ...meal(), id: 'dish:обед' })).toThrow(
      /^putEdited: отдана не та запись, которую открывали$/,
    )
  })
})

describe('два окна одной базы', () => {
  const one = createDb(shelf)
  const two = createDb(shelf)
  const session = (over: Partial<Session> = {}): Session => ({
    id: 's1',
    updatedAt: '',
    bookId: 'b1',
    date: '2026-12-25',
    minutes: 30,
    ...over,
  })

  beforeEach(async () => {
    await Promise.all([one.close().catch(() => {}), two.close().catch(() => {})])
    globalThis.indexedDB = new IDBFactory()
    await one.ready()
    await two.ready()
  })
  afterEach(async () => {
    await Promise.all([one.close(), two.close()])
  })

  it('«Сохранить» двух форм разом: обе правки целы, время растёт, запись помечена к отправке', async () => {
    const opened = await one.put('sessions', session())
    await one.clearDirty(await one.listDirty())

    const results = await Promise.all([
      one.putEdited('sessions', opened, { ...opened, minutes: 45 }),
      two.putEdited('sessions', opened, { ...opened, note: 'дочитал' }),
    ])
    expect(results.map(({ kind }) => kind)).toEqual(['saved', 'saved'])

    const lying = await one.get('sessions', 's1')
    expect(lying).toMatchObject({ minutes: 45, note: 'дочитал' })
    expect(lying!.updatedAt > opened.updatedAt).toBe(true)
    // Отданное форме — ровно то, что легло.
    expect(results.map((each) => each.kind !== 'gone' && each.record)).toContainEqual(lying)
    expect(await one.listDirty()).toEqual([{ store: 'sessions', id: 's1', at: lying!.updatedAt }])
  })

  it('одно поле разом: второй узнаёт, что записал поверх', async () => {
    const opened = await one.put('sessions', session())
    const results = await Promise.all([
      one.putEdited('sessions', opened, { ...opened, minutes: 45 }),
      two.putEdited('sessions', opened, { ...opened, minutes: 60 }),
    ])
    const over = results.filter((each) => each.kind === 'over')
    expect(over).toHaveLength(1)
    expect(over[0]).toMatchObject({ fields: ['minutes'], record: await one.get('sessions', 's1') })
  })

  it('пришедшее обменом, пока форма открыта, цело — и время новее присланного', async () => {
    const opened = await one.put('sessions', session())
    const ahead = new Date(Date.now() + 60_000).toISOString()
    await two.merge('sessions', [{ ...opened, note: 'с телефона', updatedAt: ahead }], 'remote', 'server')

    const result = await one.putEdited('sessions', opened, { ...opened, minutes: 45 })
    expect(result).toMatchObject({ kind: 'saved', record: { note: 'с телефона', minutes: 45 } })
    expect(result.kind === 'saved' && result.record.updatedAt > ahead).toBe(true)
  })

  it('удалённая в другом окне не воскресает; по согласию — воскресает', async () => {
    const opened = await one.put('sessions', session())
    await two.remove('sessions', 's1')
    const grave = await two.get('sessions', 's1')
    await two.clearDirty(await two.listDirty())

    const edited = { ...opened, minutes: 45 }
    expect(await one.putEdited('sessions', opened, edited)).toEqual({ kind: 'gone', was: grave })
    expect(await one.get('sessions', 's1')).toEqual(grave)
    expect(await one.listDirty()).toEqual([])

    expect(await one.putEdited('sessions', opened, edited, { revive: true })).toMatchObject({ kind: 'saved' })
    const back = await two.get('sessions', 's1')
    expect(back).toMatchObject({ minutes: 45 })
    expect(back).not.toHaveProperty('deleted')
    expect(back!.updatedAt > grave!.updatedAt).toBe(true)
  })

  it('менять нечего — не пишет: ни времени, ни пометки, ни оповещения', async () => {
    const opened = await one.put('sessions', session())
    await two.putEdited('sessions', opened, { ...opened, note: 'чужая' })
    const lying = await two.get('sessions', 's1')
    await one.clearDirty(await one.listDirty())
    let told = 0
    const off = one.onChange(({ origin }) => origin === 'local' && told++)

    expect(await one.putEdited('sessions', opened, { ...opened })).toEqual({ kind: 'saved', record: lying })
    expect(await one.update('sessions', 's1', (fresh) => ({ ...fresh }))).toEqual(lying)
    expect(await one.update('sessions', 's1', () => null)).toEqual(lying)
    expect(await one.updateMany('sessions', (all) => all)).toEqual([])
    off()
    expect(told).toBe(0)
    expect(await one.listDirty()).toEqual([])
  })

  it('форма осталась после «поверх»: открытое — отданное ею, и возврат к прежнему значению пишется', async () => {
    const opened = await one.put('sessions', session({ minutes: 30 }))
    await two.putEdited('sessions', opened, { ...opened, minutes: 60, note: 'чужая' })
    const first = await one.putEdited('sessions', opened, { ...opened, minutes: 45 })
    expect(first.kind).toBe('over')
    const made = first.kind === 'over' ? first.opened : opened

    // Передумал — вернул 30.
    const back = { ...made, minutes: 30 }
    expect(await one.putEdited('sessions', made, back)).toMatchObject({
      kind: 'saved',
      record: { minutes: 30, note: 'чужая' },
    })
    // Нетронутого с тех пор поля второе «Сохранить» не касается.
    await two.update('sessions', 's1', (fresh) => ({ ...fresh, minutes: 50 }))
    expect(await one.putEdited('sessions', back, { ...back, date: '2026-12-24' })).toMatchObject({
      kind: 'saved',
      record: { minutes: 50, date: '2026-12-24' },
    })
  })

  it('правка на месте тоже пишется; вернула null — нет', async () => {
    await one.put('sessions', session())
    await one.update('sessions', 's1', (fresh) => {
      fresh.minutes = 99
      return null
    })
    expect((await two.get('sessions', 's1'))?.minutes).toBe(30)
    await one.update('sessions', 's1', (fresh) => {
      fresh.minutes = 40
      return fresh
    })
    expect((await two.get('sessions', 's1'))?.minutes).toBe(40)
    await one.updateMany('sessions', (all) => {
      for (const each of all) each.minutes += 1
      return all
    })
    expect((await two.get('sessions', 's1'))?.minutes).toBe(41)
  })

  it('`touch` — правка ради времени: двигает его, метит к отправке, чужого не стирает, удалённую не будит', async () => {
    await one.put('sessions', session())
    const lying = await two.update('sessions', 's1', (fresh) => ({ ...fresh, note: 'чужая' }))
    await one.clearDirty(await one.listDirty())
    const touched = await one.update('sessions', 's1', (fresh) => fresh, { touch: true })
    expect(touched).toMatchObject({ note: 'чужая' })
    expect(touched!.updatedAt > lying!.updatedAt).toBe(true)
    expect(await one.listDirty()).toHaveLength(1)
    await two.remove('sessions', 's1')
    expect(await one.update('sessions', 's1', (fresh) => fresh, { touch: true })).toBeNull()
  })

  it('`update`: двадцать тапов из двух окон складываются', async () => {
    await one.put('sessions', session({ minutes: 0 }))
    await Promise.all(
      Array.from({ length: 20 }, (_, at) =>
        (at % 2 ? one : two).update('sessions', 's1', (fresh) => ({ ...fresh, minutes: fresh.minutes + 1 })),
      ),
    )
    expect((await one.get('sessions', 's1'))?.minutes).toBe(20)
  })

  it('`update`: нет записи или удалена — null и ни следа; чужой id и сбой — ничего не записано', async () => {
    const opened = await one.put('sessions', session())
    expect(await one.update('sessions', 'нет', (fresh) => fresh)).toBeNull()
    await expect(one.update('sessions', 's1', (fresh) => ({ ...fresh, id: 's2' }))).rejects.toThrow(
      /^update: отдана не та запись, которую брали$/,
    )
    await expect(
      one.updateMany('sessions', (all) => {
        all.push(session({ id: 's3' }))
        throw new Error('не вышло')
      }),
    ).rejects.toThrow('не вышло')
    expect(await one.getAll('sessions')).toEqual([opened])

    await two.remove('sessions', 's1')
    expect(await one.update('sessions', 's1', (fresh) => ({ ...fresh, minutes: 1 }))).toBeNull()
    expect(await one.getAll('sessions')).toEqual([])
  })

  it('`updateMany`: список из нескольких записей двигают оба окна, новая заводится', async () => {
    await one.putMany('shelves', [
      { id: 'a', updatedAt: '', name: 'А', order: 0 },
      { id: 'b', updatedAt: '', name: 'Б', order: 1 },
      { id: 'x', updatedAt: '', name: 'удалённая', order: 2, deleted: true },
    ])
    const add = (name: string) => (all: { order: number }[]) => [
      { id: name, updatedAt: '', name, order: Math.max(-1, ...all.map(({ order }) => order)) + 1 },
    ]
    await Promise.all([one.updateMany('shelves', add('в')), two.updateMany('shelves', add('г'))])
    const orders = (await one.getAll('shelves')).map(({ order }) => order)
    expect(orders.sort()).toEqual([0, 1, 2, 3])

    let seen = 0
    await one.updateMany('shelves', (all) => ((seen = all.length), []), { includeDeleted: true })
    expect(seen).toBe(5)
  })

  it('соседнее окно узнаёт о записанном', async () => {
    const opened = await one.put('sessions', session())
    const told = new Promise<string>((resolve) => two.onChange(({ store }) => resolve(store)))
    await one.putEdited('sessions', opened, { ...opened, minutes: 45 })
    expect(await told).toBe('sessions')
  })
})
