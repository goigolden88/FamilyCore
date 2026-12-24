import { describe, expect, it } from 'vitest'
import {
  AHEAD_LIMIT,
  AHEAD_MONTHS,
  AHEAD_NAME,
  aboutHealth,
  aheadName,
  aheadOf,
  readAhead,
  stillAhead,
  type Ahead,
} from './ahead.ts'

// Планы вперёд в срезе — Я-63.

const DAY = '2026-12-24'

function plan(key: string, when: string, over: Partial<Ahead> = {}): Ahead {
  return { key, name: `План ${key}`, when, link: '/plans', ...over }
}

const keys = (plans: readonly Ahead[]) => aheadOf(plans, DAY).items.map((each) => each.key)

describe('что ещё впереди', () => {
  it('день — сегодня и позже, месяц — нынешний и позже', () => {
    expect(stillAhead('2026-12-24', DAY)).toBe(true)
    expect(stillAhead('2026-12-23', DAY)).toBe(false)
    expect(stillAhead('2026-12', DAY)).toBe(true)
    expect(stillAhead('2026-11', DAY)).toBe(false)
    expect(stillAhead('2027-01', DAY)).toBe(true)
  })

  it(`срок — по конец ${AHEAD_MONTHS}-го месяца, и днём, и месяцем`, () => {
    expect(
      keys([
        plan('past', '2026-12-23'),
        plan('last', '2027-06-30'),
        plan('lastMonth', '2027-06'),
        plan('far', '2027-07-01'),
        plan('farMonth', '2027-07'),
      ]),
    ).toEqual(['last', 'lastMonth'])
  })
})

describe('порядок и пределы', () => {
  it('ближние первыми, месяц без дня — после его дней, в один срок — по ключу', () => {
    const plans = [
      plan('b', '2027-01-12'),
      plan('month', '2027-01'),
      plan('feb', '2027-02-01'),
      plan('a', '2027-01-12'),
      plan('dec', '2026-12-31'),
      plan('decMonth', '2026-12'),
    ]
    const expected = ['dec', 'decMonth', 'a', 'b', 'month', 'feb']
    expect(keys(plans)).toEqual(expected)
    expect(keys([...plans].reverse())).toEqual(expected)
  })

  it('план с повтором — одной строкой, ближайшим сроком', () => {
    const { items, rest } = aheadOf([plan('p', '2027-02-10'), plan('p', '2027-01-10'), plan('p', '2027-03-10')], DAY)
    expect(items.map((each) => each.when)).toEqual(['2027-01-10'])
    expect(rest).toBe(0)
  })

  it('один ключ и срок, а название или ссылка разные — порядок входа в файле не виден', () => {
    for (const over of [{ name: 'Аист' }, { link: '/a' }]) {
      const pair = [plan('p', '2027-01-10'), plan('p', '2027-01-10', over)]
      expect(aheadOf([...pair].reverse(), DAY)).toEqual(aheadOf(pair, DAY))
    }
  })

  it('больше предела — ближние, остальные числом', () => {
    const many = Array.from({ length: AHEAD_LIMIT + 3 }, (_, n) => plan(`p${String(n).padStart(2, '0')}`, '2027-01-10'))
    const { items, rest } = aheadOf([...many, plan('far', '2028-01-01')], DAY)
    expect(items).toHaveLength(AHEAD_LIMIT)
    expect(items.at(-1)?.key).toBe('p19')
    expect(rest).toBe(3)
  })

  it('планов нет — пустой раздел, а не его отсутствие', () => {
    expect(aheadOf([], DAY)).toEqual({ items: [], rest: 0 })
  })
})

describe('в файл идут только четыре поля', () => {
  it('заметка и сумма, приехавшие вместе с планом, не попадают', () => {
    const loose = { ...plan('p', '2027-01-10'), note: 'взять анализы', money: 36_000 }
    expect(aheadOf([loose], DAY).items).toEqual([plan('p', '2027-01-10')])
  })

  it('не список вместо планов — пустой раздел, срез не падает', () => {
    for (const bad of [null, undefined, {}, 'план']) {
      expect(aheadOf(bad as unknown as Ahead[], DAY)).toEqual({ items: [], rest: 0 })
    }
  })

  it('кривое отбрасывается, остальные планы на месте', () => {
    const bad = [
      plan('noDate', 'весной'),
      plan('feb30', '2027-02-30'),
      plan('noName', '2027-01-10', { name: ' \n ' }),
      plan('invisible', '2027-01-10', { name: '\u200B' }),
      plan('dashes', '2027-01-10', { name: '-'.repeat(AHEAD_NAME + 10) }),
      plan('', '2027-01-10'),
      { ...plan('noLink', '2027-01-10'), link: undefined },
      { ...plan('noWhen', '2027-01-10'), when: undefined },
      null,
    ] as unknown as Ahead[]
    expect(keys([...bad, plan('good', '2027-01-10')])).toEqual(['good'])
  })
})

describe('название', () => {
  it('короткое — как есть, пробелы по краям и подряд убраны', () => {
    expect(aheadName('  Замена   масла ')).toBe('Замена масла')
  })

  it('первая непустая строка: ниже — уже заметка', () => {
    for (const br of ['\r\n', '\n', '\u2028', '\u2029']) {
      expect(aheadName(`\n\nПозвонить в сервис${br}спросить про ремень`)).toBe('Позвонить в сервис')
    }
  })

  it('длинное режется по слову, без знака перед многоточием и не длиннее предела', () => {
    const cut = aheadName('Дописать отчёт по проекту, проверить цифры и отправить')
    expect(cut).toBe('Дописать отчёт по проекту, проверить…')
    expect(aheadName('Дописать отчёт по проекту, — проверенному комиссией')).toBe('Дописать отчёт по проекту…')
    expect(aheadName('д'.repeat(AHEAD_NAME))).toBe('д'.repeat(AHEAD_NAME))
    expect(Array.from(aheadName('д'.repeat(AHEAD_NAME + 1)))).toHaveLength(AHEAD_NAME)
  })

  it('граница по целому слову его не теряет', () => {
    const words = `${'а'.repeat(AHEAD_NAME - 10)} ${'б'.repeat(8)}`
    expect(Array.from(words)).toHaveLength(AHEAD_NAME - 1)
    expect(aheadName(`${words} ещё`)).toBe(`${words}…`)
  })

  it('эмодзи не разрезается пополам', () => {
    const cut = aheadName('🚗'.repeat(AHEAD_NAME + 5))
    expect(Array.from(cut)).toEqual([...Array.from('🚗'.repeat(AHEAD_NAME - 1)), '…'])
  })
})

describe('о здоровье', () => {
  it('узнаёт приём, лекарство, болезнь и категорию — в любом регистре и посреди фразы', () => {
    for (const text of ['Записаться к врачу', 'ВИТАМИН D', 'Лекарства', 'Здоровье', 'Сдать анализ крови', 'К стоматологу', 'МРТ', 'купить таблетки']) {
      expect(aboutHealth(text), text).toBe(true)
    }
  })

  it('узнаёт врачей, исследования и состояния — у дела категории нет, другой проверки не будет', () => {
    for (const text of [
      'Сдача анализов', 'Результаты анализов', 'Сдать анализ', 'К гинекологу', 'Онколог 12:00', 'Кардиолог', 'Невролог', 'Уролог',
      'Окулист', 'Ортопед', 'К лору', 'Хирург', 'Психолог', 'Удалить зуб', 'Вылечить зуб', 'Рентген', 'Маммография', 'Госпитализация',
      'Диспансеризация', 'Обследование', 'Операция 14 января', 'Физиотерапия', 'Химиотерапия', 'Терапевт', 'Беременность',
      'Тест на ВИЧ', 'Инсулин', 'Антибиотик', 'Заболел', 'Стационар',
    ]) {
      expect(aboutHealth(text), text).toBe(true)
    }
  })

  it('быта не трогает: слово — с начала, а не внутри', () => {
    for (const text of [
      'Замена масла', 'Зубная щётка', 'Стрижка', 'Клининг', 'Анализ конкурентов', 'Постельное бельё', 'Мрамор', 'Узор на стену',
      'Урок', 'Технолог', 'Психология — книга', 'Стационарный телефон', 'Аптечка в машину', 'Лорд', 'Операций за месяц',
    ]) {
      expect(aboutHealth(text), text).toBe(false)
    }
  })
})

describe('чтение чужого раздела', () => {
  it('кривой план пропущен, остальные остаются', () => {
    const good = plan('p', '2027-01-10')
    expect(readAhead({ items: [good, { ...good, key: 'q', when: '31.12' }, 'план', { ...good, name: 'двойник' }], rest: 2 })).toEqual({
      items: [good],
      rest: 2,
    })
  })

  it('весь раздел кривой — будто его нет', () => {
    for (const bad of [null, 'нет', [], 7, {}, { items: 'нет' }]) expect(readAhead(bad)).toBeNull()
  })

  it('счёт не вошедших кривой — ноль', () => {
    for (const rest of [undefined, -1, 1.5, '3']) expect(readAhead({ items: [], rest })).toEqual({ items: [], rest: 0 })
  })

  it('прошедшее и сверх предела читателю не помеха: срез бывает вчерашним, а сосед — новее', () => {
    const items = Array.from({ length: AHEAD_LIMIT + 5 }, (_, n) => plan(`p${n}`, '2020-01-10', { name: 'д'.repeat(90) }))
    expect(readAhead({ items, rest: 0 })?.items).toHaveLength(AHEAD_LIMIT + 5)
  })
})
