import { afterEach, describe, expect, it, vi } from 'vitest'
import { canShareFiles, copyText, deliver, shareName } from './deliver.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('shareName — «Поделиться» отдаёт .txt (Chrome на Android)', () => {
  it('.json и .md — в .txt, остальное как есть', () => {
    expect(shareName('trapeza-2026-12-21.json')).toBe('trapeza-2026-12-21.txt')
    expect(shareName('trapeza-2026-12-21.md')).toBe('trapeza-2026-12-21.txt')
    expect(shareName('trapeza-ai-2026-12-21.txt')).toBe('trapeza-ai-2026-12-21.txt')
    expect(shareName('notes.md.bak')).toBe('notes.md.bak')
  })
})

describe('canShareFiles', () => {
  it('нет navigator.canShare — false', () => {
    vi.stubGlobal('navigator', {})
    expect(canShareFiles()).toBe(false)
  })

  it('canShare бросает — false, а не падение экрана', () => {
    vi.stubGlobal('navigator', {
      canShare: () => {
        throw new TypeError('nope')
      },
    })
    expect(canShareFiles()).toBe(false)
  })

  it('canShare с файлом — true', () => {
    vi.stubGlobal('navigator', { canShare: () => true })
    expect(canShareFiles()).toBe(true)
  })
})

describe('deliver — «Поделиться»', () => {
  it('файл уходит .txt с тем же текстом', async () => {
    const share = vi.fn(async (_data: { files: File[] }) => {})
    vi.stubGlobal('navigator', { share })
    expect(await deliver('share', 'shelf-2026-12-21.md', '# Полка', 'text/markdown')).toBe(true)
    const file = share.mock.calls[0]![0].files[0]!
    expect(file.name).toBe('shelf-2026-12-21.txt')
    expect(file.type).toBe('text/plain')
    expect(await file.text()).toBe('# Полка')
  })

  it('закрытое меню — false, не ошибка', async () => {
    vi.stubGlobal('navigator', {
      share: async () => {
        throw new DOMException('closed', 'AbortError')
      },
    })
    expect(await deliver('share', 'x.txt', 'x', 'text/plain')).toBe(false)
  })

  it('прочий отказ — ошибка наружу', async () => {
    vi.stubGlobal('navigator', {
      share: async () => {
        throw new DOMException('Permission denied', 'NotAllowedError')
      },
    })
    await expect(deliver('share', 'x.txt', 'x', 'text/plain')).rejects.toThrow('Permission denied')
  })
})

describe('copyText', () => {
  it('буфер дался — true', async () => {
    const writeText = vi.fn(async (_text: string) => {})
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    expect(await copyText('вопрос')).toBe(true)
    expect(writeText).toHaveBeenCalledWith('вопрос')
  })

  it('буфера нет вовсе — false: экран покажет текст', async () => {
    vi.stubGlobal('navigator', {})
    expect(await copyText('вопрос')).toBe(false)
  })

  it('отказ в правах — false', async () => {
    vi.stubGlobal('navigator', {
      clipboard: {
        writeText: async () => {
          throw new DOMException('denied', 'NotAllowedError')
        },
      },
    })
    expect(await copyText('вопрос')).toBe(false)
  })
})
