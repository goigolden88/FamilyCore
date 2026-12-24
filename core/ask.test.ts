import { describe, expect, it } from 'vitest'
import {
  ASK_SPANS,
  OWN_QUESTION,
  askChoice,
  askFileName,
  askPeriod,
  askSpans,
  askText,
  isAllTime,
  questionText,
  sizeText,
  type AskQuestion,
} from './ask.ts'

const QUESTIONS: readonly AskQuestion[] = [
  { id: 'shelf', label: 'Что на полке', text: 'Что стоит на полке дольше всего?' },
  { id: 'read', label: 'Что читать', text: 'Что взять почитать?' },
]

describe('askPeriod — последние дни до сегодня включительно (Я-50, п. 3)', () => {
  it('7 дней — сегодня и шесть до него', () => {
    expect(askPeriod('week', '2026-12-21')).toEqual({ from: '2026-12-15', to: '2026-12-21' })
  })

  it('месяц — 30 дней, а не календарный: в начале месяца не пуст', () => {
    expect(askPeriod('month', '2026-12-02')).toEqual({ from: '2026-11-03', to: '2026-12-02' })
  })

  it('квартал — 90 дней через границу года', () => {
    expect(askPeriod('quarter', '2027-01-15')).toEqual({ from: '2026-10-18', to: '2027-01-15' })
  })

  it('выбор — ровно три периода, по возрастанию', () => {
    expect(ASK_SPANS.map((each) => each.days)).toEqual([7, 30, 90])
  })
})

describe('questionText', () => {
  it('готовый вопрос — его текст', () => {
    expect(questionText(QUESTIONS, 'read', 'не важно')).toBe('Что взять почитать?')
  })

  it('свой вопрос — без пробелов по краям', () => {
    expect(questionText(QUESTIONS, OWN_QUESTION, '  Сколько книг?  ')).toBe('Сколько книг?')
  })

  it('пустой свой вопрос — null: без вопроса текст не собирается', () => {
    expect(questionText(QUESTIONS, OWN_QUESTION, '   ')).toBeNull()
  })

  it('незнакомый выбор — null', () => {
    expect(questionText(QUESTIONS, 'gone', '')).toBeNull()
  })
})

describe('свой период и разделы у вопроса — Я-60', () => {
  const sections = [
    { id: 'books', label: 'Книги' },
    { id: 'shelves', label: 'Полки' },
  ]
  const questions: readonly AskQuestion[] = [
    { id: 'plain', label: 'Обычный', text: 'x' },
    { id: 'next', label: 'Что дальше', text: 'x', span: 'all', sections: ['books'] },
    { id: 'gone', label: 'Старый раздел', text: 'x', span: 'month', sections: ['убран'] },
  ]
  const untouched = { span: null, sections: null }

  it('вопрос без полей — как раньше: неделя, все разделы, три периода', () => {
    expect(askChoice(QUESTIONS, 'shelf', sections, untouched)).toEqual({ span: 'week', sections: ['books', 'shelves'], fits: null })
    expect(askChoice(QUESTIONS, 'shelf', [], untouched)).toEqual({ span: 'week', sections: [], fits: null })
    expect(askSpans(QUESTIONS)).toEqual(ASK_SPANS)
  })

  it('не трогал — период и разделы ставит вопрос, и свой вопрос их не наследует', () => {
    expect(askChoice(questions, 'next', sections, untouched)).toEqual({ span: 'all', sections: ['books'], fits: null })
    expect(askChoice(questions, OWN_QUESTION, sections, untouched)).toEqual({ span: 'week', sections: ['books', 'shelves'], fits: null })
  })

  it('выбранное руками при смене вопроса остаётся, а нужное вопросу — названо', () => {
    const manual = { span: 'quarter' as const, sections: ['shelves'] }
    expect(askChoice(questions, 'plain', sections, manual)).toEqual({ span: 'quarter', sections: ['shelves'], fits: null })
    expect(askChoice(questions, 'next', sections, manual)).toEqual({ span: 'quarter', sections: ['shelves'], fits: { text: 'Всё время, Книги', manual: untouched } })
  })

  it('тронул одно — другое по-прежнему от вопроса', () => {
    expect(askChoice(questions, 'next', sections, { span: 'week', sections: null })).toEqual({
      span: 'week',
      sections: ['books'],
      fits: { text: 'Всё время', manual: untouched },
    })
  })

  it('«Выбрать подходящее» возвращает только нужное вопросу', () => {
    const month: readonly AskQuestion[] = [{ id: 'm', label: 'Месяц', text: 'x', span: 'month' }]
    const choice = askChoice(month, 'm', sections, { span: 'week', sections: ['shelves'] })
    expect(choice.fits).toEqual({ text: 'Месяц', manual: { span: null, sections: ['shelves'] } })
  })

  it('сняты все разделы — это выбор человека, а не «все»', () => {
    expect(askChoice(questions, 'plain', sections, { span: null, sections: [] }).sections).toEqual([])
  })

  it('раздела у приложения больше нет — все разделы', () => {
    expect(askChoice(questions, 'gone', sections, untouched)).toEqual({ span: 'month', sections: ['books', 'shelves'], fits: null })
  })

  it('«всё время» — раньше любой записи, до сегодня; на выбор — только если вопрос просит', () => {
    const period = askPeriod('all', '2026-12-24')
    expect(period.to).toBe('2026-12-24')
    expect([isAllTime(period), isAllTime(askPeriod('quarter', '2026-12-24'))]).toEqual([true, false])
    expect(askSpans(questions).map((each) => each.label)).toEqual(['7 дней', 'Месяц', 'Квартал', 'Всё время'])
    const text = askText({ app: 'Полка', question: 'x', span: 'all', period, day: '2026-12-24', data: 'x' })
    expect(text).toContain('Период: всё время, по 24 декабря 2026.')
    expect(text).not.toContain('1900')
  })
})

describe('askText — вопрос, шапка, данные', () => {
  const input = {
    app: 'Полка',
    question: 'Что стоит на полке дольше всего?',
    span: 'week' as const,
    period: { from: '2026-12-15', to: '2026-12-21' },
    day: '2026-12-21',
    data: '# Полка\n\n## 15 декабря\n\n- «Мастер и Маргарита»\n',
  }

  it('вопрос — первой строкой, данные — после шапки', () => {
    const text = askText(input)
    expect(text.split('\n')[0]).toBe('Что стоит на полке дольше всего?')
    expect(text).toContain('Данные — выгрузка приложения «Полка», markdown ниже.')
    expect(text).toContain('Период: 15–21 декабря 2026 (последние 7 дней).')
    expect(text).toContain('Выгружено: 21.12.2026.')
    expect(text.indexOf('# Полка')).toBeGreaterThan(text.lastIndexOf('---'))
    expect(text.endsWith('- «Мастер и Маргарита»\n')).toBe(true)
  })

  it('«чего приложение не знает» — строкой в шапке, только если есть', () => {
    expect(askText(input)).not.toContain('Чего приложение не знает')
    expect(askText({ ...input, unknown: 'книги, взятые у друзей, не записываются' })).toContain(
      'Чего приложение не знает: книги, взятые у друзей, не записываются',
    )
    expect(askText({ ...input, unknown: '  ' })).not.toContain('Чего приложение не знает')
  })
})

describe('имя файла и размер', () => {
  it('имя — префикс приложения, «ai» и день, всегда .txt', () => {
    expect(askFileName('shelf', '2026-12-21')).toBe('shelf-ai-2026-12-21.txt')
  })

  it('размер — знаками до тысячи, дальше — тысячами', () => {
    expect(sizeText('а')).toBe('1 знак')
    expect(sizeText('а'.repeat(3))).toBe('3 знака')
    expect(sizeText('а'.repeat(11))).toBe('11 знаков')
    expect(sizeText('а'.repeat(999))).toBe('999 знаков')
    expect(sizeText('а'.repeat(12_400))).toBe('≈ 12 тыс. знаков')
  })
})
