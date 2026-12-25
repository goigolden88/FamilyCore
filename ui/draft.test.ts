import { describe, expect, it, vi } from 'vitest'
import { createDraft, wrongToken } from './draft.ts'

/** Поле настроек пишется целиком (Я-67). Здесь — решение; само поле — в прогоне приложения. */

const OLD = 'github_pat_' + 'a'.repeat(82)
const NEW = 'github_pat_' + 'b'.repeat(82)

function token(saved = OLD) {
  const world = { saved, fail: '' }
  const save = vi.fn(async (text: string) => {
    if (world.fail) throw new Error(world.fail)
    world.saved = text
  })
  const draft = createDraft({
    saved: () => world.saved,
    wrong: (text) => wrongToken(text, world.saved),
    save,
    emptyIsNothing: true,
    changed: () => undefined,
  })
  return { world, save, draft }
}

describe('поле токена', () => {
  it('набрал букву и стёр — прежний цел, записи не было', async () => {
    const { world, save, draft } = token()
    draft.type('g')
    draft.type('')
    expect(await draft.commit()).toBe(true)
    expect([world.saved, save.mock.calls.length, draft.dirty()]).toEqual([OLD, 0, false])
  })

  it('пока набирают — ничего не пишется, но несохранённое есть', () => {
    const { save, draft } = token()
    for (let i = 1; i <= NEW.length; i += 1) draft.type(NEW.slice(0, i))
    expect(save).not.toHaveBeenCalled()
    expect(draft.dirty()).toBe(true)
  })

  it.each(['g', 'github_pat_', NEW.slice(0, 30), `${NEW.slice(0, 40)} ${NEW.slice(40)}`])(
    'ушёл с недописанного «%s» — прежний цел, набранное на месте, сказано почему',
    async (text) => {
      const { world, save, draft } = token()
      draft.type(text)
      expect(await draft.commit()).toBe(false)
      expect([world.saved, save.mock.calls.length, draft.typed(), draft.dirty()]).toEqual([OLD, 0, text, true])
      expect(draft.error()).toContain('прежний действует')
      draft.type('')
      expect(draft.error()).toBe('')
    },
  )

  it('вставил целиком — записан, пробелы по краям сняты, поле пусто', async () => {
    const { world, draft } = token()
    draft.type(`  ${NEW}\n`)
    expect(await draft.commit()).toBe(true)
    expect([world.saved, draft.typed(), draft.dirty()]).toEqual([NEW, '', false])
  })

  it('первый токен устройства не проверяется: терять нечего', async () => {
    const { world, draft } = token('')
    draft.type('fake-family-token')
    expect(await draft.commit()).toBe(true)
    expect(world.saved).toBe('fake-family-token')
  })

  it('не записался — набранное в поле и причина словами; повтор возможен', async () => {
    const { world, draft } = token()
    world.fail = 'место кончилось'
    draft.type(NEW)
    expect(await draft.commit()).toBe(false)
    expect([world.saved, draft.typed(), draft.dirty(), draft.error()]).toEqual([OLD, NEW, true, 'Не записано: место кончилось'])
    world.fail = ''
    expect(await draft.commit()).toBe(true)
    expect([world.saved, draft.error()]).toEqual([NEW, ''])
  })

  it('ушёл с поля нажатием на кнопку — запись одна, и кнопка её дождалась', async () => {
    const { world, save, draft } = token()
    draft.type(NEW)
    void draft.commit()
    expect(await draft.commit()).toBe(true)
    expect([world.saved, save.mock.calls.length]).toEqual([NEW, 1])
  })

  it('пока писалось, набрали дальше — новое не пропадает', async () => {
    const { draft } = token()
    draft.type(NEW)
    const first = draft.commit()
    draft.type(`${NEW}c`)
    await first
    expect([draft.typed(), draft.dirty()]).toEqual([`${NEW}c`, true])
  })
})

describe('имя репозитория', () => {
  function repo(saved: string) {
    const world = { saved }
    const save = vi.fn(async (text: string) => void (world.saved = text))
    const draft = createDraft({ saved: () => world.saved, wrong: () => '', save, emptyIsNothing: false, changed: () => undefined })
    return { world, save, draft }
  }

  it('по знаку — ни одного похожего короткого имени, дописанное — одной записью', async () => {
    const { save, draft } = repo('')
    for (const text of ['me/D', 'me/Data', 'me/DataNew']) draft.type(text)
    expect(save).not.toHaveBeenCalled()
    await draft.commit()
    expect(save.mock.calls).toEqual([['me/DataNew']])
  })

  it('стёр и ушёл — имя стёрто: другого способа убрать его нет', async () => {
    const { world, draft } = repo('me/Data')
    draft.type('')
    expect(draft.dirty()).toBe(true)
    await draft.commit()
    expect(world.saved).toBe('')
  })

  it('вернул прежнее — записи нет', async () => {
    const { save, draft } = repo('me/Data')
    draft.type('me/Dat')
    draft.type('me/Data ')
    expect(draft.dirty()).toBe(false)
    await draft.commit()
    expect([save.mock.calls.length, draft.text()]).toEqual([0, 'me/Data'])
  })
})
