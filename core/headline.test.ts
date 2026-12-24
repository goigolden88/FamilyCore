import { describe, expect, it } from 'vitest'
import { addDays, type DateStr } from './dates.ts'
import {
  ASK_LATER_DAYS,
  chooseHeadline,
  HEADLINE_ROWS,
  putOff,
  QUIET_DAYS,
  REST_DAYS,
  standing,
  URGENT_DAYS,
  type Done,
  type Fact,
  type FactKind,
} from './headline.ts'

const DAY = '2026-12-24'

function fact(id: string, kind: FactKind = 'due', more: Partial<Fact> = {}): Fact {
  return { id, kind, title: `Фраза ${id}`, ...more }
}

const ids = (facts: readonly Fact[]) => facts.map((each) => each.id)

/** День за днём, с памятью, как на устройстве. Ответ — что было крупно. */
function live(days: number, factsOn: (day: DateStr) => Fact[], from = DAY): string[] {
  let state: unknown
  return Array.from({ length: days }, (_, n) => {
    const day = addDays(from, n)
    const now = chooseHeadline(factsOn(day), day, state)
    state = JSON.parse(JSON.stringify(now.state))
    return now.lead?.id ?? '—'
  })
}

describe('что крупно, что строкой', () => {
  it('очередь видов: срочное, событие, пора, вывод; запасное строкой не стоит', () => {
    const facts = [fact('spare', 'spare'), fact('insight', 'insight'), fact('due'), fact('event', 'event'), fact('urgent', 'urgent')]
    const now = chooseHeadline(facts, DAY, undefined)
    expect(now.lead?.id).toBe('urgent')
    expect(ids(now.rows)).toEqual(['event', 'due', 'insight'])
    expect(now.rest).toEqual([])
  })

  it('внутри вида — важность, потом новизна, потом id: порядок фактов не значит ничего', () => {
    const facts = [
      fact('b', 'due', { since: '2026-12-01' }),
      fact('a', 'due', { since: '2026-12-01' }),
      fact('new', 'due', { since: '2026-12-20' }),
      fact('heavy', 'due', { weight: 1, since: '2026-01-01' }),
    ]
    for (const list of [facts, [...facts].reverse()]) {
      const now = chooseHeadline(list, DAY, undefined)
      expect([now.lead?.id, ...ids(now.rows)]).toEqual(['heavy', 'new', 'a', 'b'])
    }
  })

  it('строк три, четвёртая — вместо «Остальное · 1», дальше счёт', () => {
    const many = (n: number) => Array.from({ length: n + 1 }, (_, i) => fact(`f${i}`))
    const sizes = (n: number) => {
      const now = chooseHeadline(many(n), DAY, undefined)
      return [now.rows.length, now.rest.length]
    }
    expect(sizes(HEADLINE_ROWS)).toEqual([3, 0])
    expect(sizes(HEADLINE_ROWS + 1)).toEqual([4, 0])
    expect(sizes(HEADLINE_ROWS + 2)).toEqual([3, 2])
  })

  it('мелкое крупно не говорится, пока есть другое', () => {
    const small = fact('small', 'event', { small: true })
    expect(chooseHeadline([small, fact('spare', 'spare')], DAY, undefined).lead?.id).toBe('spare')
    expect(chooseHeadline([small], DAY, undefined).lead?.id).toBe('small')
  })

  it('фактов нет — сказать нечего', () => {
    const now = chooseHeadline([], DAY, undefined)
    expect([now.lead, now.rows, now.rest, now.ask]).toEqual([null, [], [], null])
  })
})

describe('смена заголовка', () => {
  const facts = [fact('a', 'due', { weight: 2 }), fact('b', 'due', { weight: 1 }), fact('i', 'insight'), fact('s', 'spare')]

  it('в тот же день — то же самое: повтор, перезапуск, другой порядок, новые факты', () => {
    const first = chooseHeadline(facts, DAY, undefined)
    const again = chooseHeadline([...facts].reverse(), DAY, JSON.parse(JSON.stringify(first.state)))
    expect(again).toEqual(first)
    const more = chooseHeadline([fact('c', 'due', { weight: 9 }), fact('e', 'event'), ...facts], DAY, first.state)
    expect(more.lead?.id).toBe('a')
  })

  it('факты на миг пропали и вернулись — заголовок тот же', () => {
    const first = chooseHeadline(facts, DAY, undefined)
    const none = chooseHeadline([], DAY, first.state)
    expect(none.state).toEqual(first.state)
    expect(chooseHeadline(facts, DAY, none.state)).toEqual(first)
  })

  it('сделал дело — сразу следующее, и не снова «пора»', () => {
    const first = chooseHeadline(facts, DAY, undefined)
    const next = chooseHeadline(facts.slice(1), DAY, first.state)
    expect(next.lead?.id).toBe('i')
  })

  it('срочное, появившееся днём, заголовок забирает', () => {
    const first = chooseHeadline(facts, DAY, undefined)
    const now = chooseHeadline([...facts, fact('u', 'urgent')], DAY, first.state)
    expect(now.lead?.id).toBe('u')
    expect(ids(now.rows)).toEqual(['a', 'b', 'i'])
  })

  it('две недели без единого дела: вчерашнее не повторяется, долги через день', () => {
    const own = [
      ...['a', 'b', 'c', 'd'].map((id) => fact(id)),
      ...['i', 'j'].map((id) => fact(id, 'insight')),
      ...['s', 't'].map((id) => fact(id, 'spare')),
    ]
    const said = live(REST_DAYS * 2, () => own)
    expect(said.slice(0, 8)).toEqual(['a', 'i', 'b', 'j', 'c', 's', 'd', 't'])
    for (let n = 1; n < said.length; n += 1) expect(said[n]).not.toBe(said[n - 1])
    const debt = said.map((id) => 'abcd'.includes(id))
    expect(debt.some((each, n) => each && debt[n + 1] === true)).toBe(false)
  })

  it('сказанное крупно «пора» остаётся строкой, сказанный вывод — нет', () => {
    const [first, second] = [facts, facts].map((list, n) => {
      const day = addDays(DAY, n)
      return n === 0 ? chooseHeadline(list, day, undefined) : chooseHeadline(list, day, chooseHeadline(list, DAY, undefined).state)
    })
    expect(second?.lead?.id).toBe('i')
    expect(ids(second?.rows ?? [])).toEqual(['a', 'b'])
    const third = chooseHeadline(facts, addDays(DAY, 2), second?.state)
    expect(third.lead?.id).toBe('b')
    expect(ids(third.rows)).toEqual(['a'])
    expect(first?.lead?.id).toBe('a')
  })

  it('событие: новый id — новая новость', () => {
    const premiere = addDays(DAY, 1)
    const said = live(3, (day) => [
      fact('s', 'spare'),
      ...(day === DAY ? [fact('film:soon', 'event')] : []),
      ...(day === premiere ? [fact('film:today', 'event')] : []),
    ])
    expect(said).toEqual(['film:soon', 'film:today', 's'])
  })

  it('срочное держится неделю, потом уступает и стоит первой строкой', () => {
    const own = [fact('u', 'urgent'), fact('a'), fact('i', 'insight')]
    const said = live(URGENT_DAYS + 2, () => own)
    expect(said).toEqual([...Array.from({ length: URGENT_DAYS }, () => 'u'), 'a', 'i'])
    const state = {
      day: addDays(DAY, -1), lead: 'u', kind: 'urgent', quiet: false, later: {}, asked: null,
      shown: { u: { days: URGENT_DAYS, day: addDays(DAY, -1) } },
    }
    expect(ids(chooseHeadline(own, DAY, state).rows)[0]).toBe('u')
  })

  it('срочное: предел — по дням, когда его показали, а не по календарю', () => {
    const own = [fact('u', 'urgent'), fact('s', 'spare')]
    // Открыли раз, вернулись через восемь дней: сказано один раз, а не неделю подряд.
    const once = chooseHeadline(own, DAY, undefined).state
    const back = chooseHeadline(own, addDays(DAY, 8), once)
    expect(back.lead?.id).toBe('u')
    // Сколько раз ни открой за день — это один день.
    let state = once
    for (let n = 0; n < 20; n += 1) state = chooseHeadline(own, DAY, state).state
    expect(state).toEqual(once)
    // Неделю отстояло — через день не возвращается, а через две недели — снова новость.
    let kept: unknown
    for (let n = 0; n < URGENT_DAYS; n += 1) kept = chooseHeadline(own, addDays(DAY, n), kept).state
    const lead = (n: number) => chooseHeadline(own, addDays(DAY, n), kept).lead?.id
    expect([lead(URGENT_DAYS), lead(URGENT_DAYS + 1), lead(URGENT_DAYS - 1 + REST_DAYS)]).toEqual(['s', 's', 'u'])
  })

  it('один вывод на много долгов не повторяется через день', () => {
    const said = live(12, () => [fact('i', 'insight'), ...['a', 'b', 'c', 'd', 'e'].map((id) => fact(id))])
    const days = said.flatMap((id, n) => (id === 'i' ? [n] : []))
    expect(days.length).toBeGreaterThan(1)
    for (let n = 1; n < days.length; n += 1) expect(days[n]! - days[n - 1]!).toBeGreaterThanOrEqual(5)
  })

  it('сказать больше нечего — то, что молчит дольше других; один факт — он и стоит', () => {
    expect(live(6, () => [fact('s', 'spare'), fact('t', 'spare')])).toEqual(['s', 't', 's', 't', 's', 't'])
    expect(live(3, () => [fact('s', 'spare')])).toEqual(['s', 's', 's'])
  })
})

describe('после перерыва', () => {
  const facts = [fact('due', 'due'), fact('insight', 'insight'), fact('spare', 'spare')]
  const seen = (days: number) => ({ day: addDays(DAY, -days), lead: 'x', kind: 'insight', shown: {}, later: {}, asked: null, quiet: false })

  it('сначала вывод, а не долг — и так весь день', () => {
    const now = chooseHeadline(facts, DAY, seen(QUIET_DAYS), { lastEntry: addDays(DAY, -QUIET_DAYS) })
    expect(now.lead?.id).toBe('insight')
    // Записал — день остался прежним: сделанное утром фразу не меняет.
    const later = chooseHeadline([facts[0]!, facts[2]!], DAY, now.state, { lastEntry: DAY })
    expect(later.lead?.id).toBe('spare')
  })

  it('перерыв — только если давно не было ни захода, ни записи', () => {
    const lead = (days: number, lastEntry?: DateStr) => chooseHeadline(facts, DAY, seen(days), { lastEntry }).lead?.id
    expect(lead(QUIET_DAYS - 1)).toBe('due')
    expect(lead(QUIET_DAYS)).toBe('insight')
    expect(lead(90, addDays(DAY, -1))).toBe('due')
    expect(lead(90, addDays(DAY, 3))).toBe('due')
    expect(lead(1, addDays(DAY, -90))).toBe('due')
    // Новое устройство: памяти нет, судим по записям.
    expect(chooseHeadline(facts, DAY, undefined, { lastEntry: addDays(DAY, -90) }).lead?.id).toBe('insight')
    expect(chooseHeadline(facts, DAY, undefined).lead?.id).toBe('due')
  })
})

describe('вопрос', () => {
  const ask = (id: string, more: Partial<Fact> = {}) => fact(id, 'due', { ask: 'Ещё смотришь?', ...more })

  it('один на блок и на день: ответил — второй не задаётся до завтра', () => {
    const facts = [fact('a', 'event'), ask('q1'), ask('q2')]
    const now = chooseHeadline(facts, DAY, undefined)
    expect(now.ask).toBe('q1')
    expect(ids(now.rows)).toEqual(['q1', 'q2'])
    const answered = chooseHeadline(facts.filter((each) => each.id !== 'q1'), DAY, now.state)
    expect(answered.ask).toBeNull()
    expect(chooseHeadline(facts.slice(0, 1).concat(ask('q2')), addDays(DAY, 1), answered.state).ask).toBe('q2')
  })

  it('без ответа назавтра спрашивается другое', () => {
    const facts = [ask('q1'), ask('q2')]
    const now = chooseHeadline(facts, DAY, undefined)
    expect(chooseHeadline(facts, addDays(DAY, 1), now.state).ask).toBe('q2')
    expect(chooseHeadline([ask('q1')], addDays(DAY, 1), now.state).ask).toBe('q1')
  })

  it('«Не сейчас» прячет на неделю; пока не ушли с экрана — на месте', () => {
    const { state } = chooseHeadline([ask('q1')], DAY, undefined)
    const saved = { ...state, later: { q1: addDays(DAY, ASK_LATER_DAYS) } }
    expect(chooseHeadline([ask('q1')], DAY, saved).lead).toBeNull()
    expect(chooseHeadline([ask('q1')], DAY, saved, { keep: new Set(['q1']) }).lead?.id).toBe('q1')
    expect(chooseHeadline([ask('q1')], addDays(DAY, ASK_LATER_DAYS - 1), saved).lead).toBeNull()
    expect(chooseHeadline([ask('q1')], addDays(DAY, ASK_LATER_DAYS), saved).ask).toBe('q1')
    // «Не сейчас» сразу после полуночи, и часы вернулись на вчера: срок — через восемь дней, тишина цела.
    expect(chooseHeadline([ask('q1')], addDays(DAY, -1), saved).lead).toBeNull()
    // Без вопроса факт не прячется: спрятали вопрос, а не дело.
    expect(chooseHeadline([fact('q1')], DAY, saved).lead?.id).toBe('q1')
  })
})

describe('вопрос дня на виду', () => {
  it('спрошенное не уходит в «Остальное», что бы ни появилось днём', () => {
    const facts = [fact('a', 'due', { weight: 2 }), fact('b', 'due', { weight: 1 }), fact('q', 'due', { ask: 'Ещё смотришь?' }), fact('z', 'insight')]
    const now = chooseHeadline(facts, DAY, undefined)
    expect(now.ask).toBe('q')
    const more = [fact('u', 'urgent'), fact('u2', 'urgent'), fact('e', 'event'), ...facts]
    const then = chooseHeadline(more, DAY, now.state)
    expect(then.ask).toBe('q')
    expect(ids(then.rows)).toEqual(['u2', 'e', 'q'])
    expect(ids(then.rest)).toEqual(['a', 'b', 'z'])
  })
})

describe('сделанное здесь', () => {
  const act = { id: 'ok', label: 'Сделал' }
  const did = (id: string, kind: FactKind = 'due', more: Partial<Done> = {}): [string, Done] => [
    id,
    { fact: fact(id, kind), action: act, day: DAY, ...more },
  ]
  /** Как в блоке: факты приложения, нажатое и память. */
  const show = (facts: Fact[], done: [string, Done][], saved: unknown, day = DAY) => {
    const { facts: all, stands } = standing(facts, new Map(done), day)
    return { ...chooseHeadline(all, day, saved, { keep: new Set(stands.keys()) }), stands: [...stands.keys()] }
  }

  it('сделанное строкой заголовком не становится, хоть оно и важнее', () => {
    const first = chooseHeadline([fact('u1', 'urgent', { weight: 1 }), fact('u2', 'urgent'), fact('d')], DAY, undefined)
    expect(first.lead?.id).toBe('u1')
    const now = show([fact('d')], [did('u2', 'urgent')], first.state)
    expect(now.lead?.id).toBe('d')
    expect(ids(now.rows)).toEqual(['u2'])
    expect(now.state.shown).not.toHaveProperty('u2')
  })

  it('сделанный заголовок стоит, пока не ушли с экрана; ушли — следующее', () => {
    const first = chooseHeadline([fact('a'), fact('s', 'spare')], DAY, undefined)
    expect(show([fact('s', 'spare')], [did('a')], first.state)).toMatchObject({ lead: { id: 'a' }, stands: ['a'] })
    expect(show([fact('s', 'spare')], [], first.state).lead?.id).toBe('s')
  })

  it('отменили, а записи ещё не перечитаны — заголовок и память те же; перечитаны — обычный факт', () => {
    const facts = [fact('a'), fact('i', 'insight')]
    const first = chooseHeadline(facts, DAY, undefined)
    const undone = [did('a', 'due', { undone: true })]
    const between = show(facts.slice(1), undone, first.state)
    expect([between.lead?.id, between.state]).toEqual(['a', first.state])
    const after = show(facts, undone, between.state)
    expect([after.lead?.id, after.stands]).toEqual(['a', []])
  })

  it('дело, которое приложение всё ещё отдаёт, — не сделано', () => {
    expect(show([fact('a')], [did('a')], undefined).stands).toEqual([])
    expect(show([fact('a')], [did('a', 'due', { action: null })], undefined).stands).toEqual(['a'])
  })

  it('сделанное в 23:59 в новый день не переходит и сказанным назавтра не записано', () => {
    const day = addDays(DAY, 1)
    const now = show([fact('b')], [did('a', 'due', {}), did('c', 'due', { action: null })], undefined, day)
    expect([now.lead?.id, ids(now.rows), now.stands]).toEqual(['b', [], []])
    expect(Object.keys(now.state.shown)).toEqual(['b'])
  })

  it('осталось только сделанное строкой — крупно ничего, строка с «Отменить» на месте', () => {
    const first = chooseHeadline([fact('e', 'event'), fact('a')], DAY, undefined)
    const now = show([], [did('a')], first.state)
    expect([now.lead, ids(now.rows), now.state]).toEqual([null, ['a'], first.state])
  })

  it('«Не сейчас» правит то, что лежит: чужое отложенное и выбранное целы', () => {
    const own = chooseHeadline([fact('q1', 'due', { ask: '?' })], DAY, undefined).state
    const other = { ...own, lead: 'x', later: { q2: addDays(DAY, 3), old: addDays(DAY, -1) } }
    const saved = putOff(other, DAY, 'q1', true)
    expect(saved).toEqual({ ...own, lead: 'x', later: { q2: addDays(DAY, 3), q1: addDays(DAY, ASK_LATER_DAYS) } })
    expect(putOff(saved, DAY, 'q1', false).later).toEqual({ q2: addDays(DAY, 3) })
    expect(putOff('мусор', DAY, 'q1', true).later).toEqual({ q1: addDays(DAY, ASK_LATER_DAYS) })
  })
})

describe('кривое', () => {
  it('даты факта: будущее молчит, прошедшее ушло, нечитаемая — факт есть, но не новый', () => {
    const facts = [
      fact('future', 'due', { since: addDays(DAY, 1) }),
      fact('past', 'due', { until: addDays(DAY, -1) }),
      fact('bad', 'due', { since: '2026-02-31', until: 'вчера' }),
      fact('ok', 'due', { since: '2020-01-01', until: DAY }),
    ]
    const now = chooseHeadline(facts, DAY, undefined)
    expect([now.lead?.id, ...ids(now.rows)]).toEqual(['ok', 'bad'])
  })

  it('повтор id и пустое — отброшены', () => {
    const facts = [fact('a', 'due'), fact('a', 'urgent'), fact(''), fact('x', 'due', { title: '' })]
    const now = chooseHeadline(facts, DAY, undefined)
    expect([now.lead?.id, ...ids(now.rows)]).toEqual(['a'])
  })

  it('память: мусор не роняет, часы, убежавшие вперёд, фразы не запрещают', () => {
    const facts = [fact('a'), fact('b')]
    for (const saved of [null, 5, 'x', [], { day: 7, shown: 3, later: [], asked: 'q' }, { shown: { a: null, b: { day: 'x' } }, later: { a: 5 } }]) {
      expect(chooseHeadline(facts, DAY, saved).lead?.id).toBe('a')
    }
    const ahead = chooseHeadline(facts, addDays(DAY, 400), undefined).state
    const now = chooseHeadline(facts, DAY, { ...ahead, later: { b: addDays(DAY, 400) } })
    expect(now.lead?.id).toBe('a')
    expect(now.state).toEqual(chooseHeadline(facts, DAY, undefined).state)
  })

  it('давнее из памяти уходит: ключ не растёт', () => {
    const { state } = chooseHeadline([fact('a')], DAY, undefined)
    const later = chooseHeadline([fact('b')], addDays(DAY, 61), state)
    expect(Object.keys(later.state.shown)).toEqual(['b'])
  })

  it('два устройства: память своя, выбор по одним правилам', () => {
    const facts = [fact('a'), fact('b'), fact('i', 'insight')]
    const phone = chooseHeadline(facts, DAY, undefined)
    expect(chooseHeadline(facts, DAY, undefined).lead?.id).toBe(phone.lead?.id)
    // Сделали на телефоне, обмен пришёл на ноутбук среди дня.
    expect(chooseHeadline(facts.slice(1), DAY, phone.state).lead?.id).toBe('i')
  })
})
