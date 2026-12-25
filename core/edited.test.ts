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

  it('удаление и возврат самим человеком — правка, а не помеха', () => {
    const gone = meal({ deleted: true })
    expect(applyEdit(meal({ note: 'чужая' }), meal(), gone)).toEqual({
      kind: 'saved',
      record: meal({ note: 'чужая', deleted: true }),
    })
    expect(applyEdit(gone, meal(), gone)).toEqual({ kind: 'saved', record: gone })
    expect(applyEdit(gone, gone, meal())).toEqual({ kind: 'saved', record: meal() })
  })

  it('чужой id — ошибка, а не запись', () => {
    expect(() => applyEdit(meal(), meal(), { ...meal(), id: 'другая' })).toThrow('чужой записи')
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
    await expect(one.update('sessions', 's1', (fresh) => ({ ...fresh, id: 's2' }))).rejects.toThrow('чужой записи')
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
