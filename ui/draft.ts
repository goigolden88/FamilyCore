/**
 * Поле настроек, которое пишется целиком, а не по знаку (Я-67).
 *
 * Запись на каждый знак — это запись недописанного: одна набранная буква
 * затирала рабочий токен у всех приложений устройства, а обмен успевал уйти
 * в репозиторий с похожим коротким именем. Здесь набранное лежит отдельно
 * от записанного, пока его не дописали: ушли с поля, нажали Enter или кнопку.
 *
 * Без React; решение — тестом, экран — `SyncSettings.tsx`.
 */

export type DraftDeps = {
  /** Что записано сейчас. */
  saved(): string
  /** Почему набранное записать нельзя; пусто — можно. */
  wrong(text: string): string
  save(text: string): Promise<void>
  /** Пустое — это «ничего не набрал», а не «стереть записанное». */
  emptyIsNothing: boolean
  /** Сменилось набранное или ошибка. */
  changed(): void
}

export type Draft = ReturnType<typeof createDraft>

export function createDraft(deps: DraftDeps) {
  /** Набранное; null — поле не трогали или уже записали. */
  let text: string | null = null
  let error = ''
  let saving: Promise<boolean> | null = null

  function set(next: string | null, why = ''): void {
    text = next
    error = why
    deps.changed()
  }

  /** Есть ли что писать: пробелы по краям и пустое поле токена — не правка. */
  function dirty(): boolean {
    if (text === null) return false
    const trimmed = text.trim()
    return trimmed !== deps.saved() && !(deps.emptyIsNothing && trimmed === '')
  }

  /**
   * Записать набранное. false — не записано: набранное осталось в поле,
   * рядом — почему, а записанное прежде цело.
   */
  function commit(): Promise<boolean> {
    // Кнопку жмут тем же движением, каким уходят с поля: запись одна.
    if (saving) return saving.then(commit)
    if (text === null) return Promise.resolve(true)
    if (!dirty()) {
      set(null)
      return Promise.resolve(true)
    }

    const sent = text
    const why = deps.wrong(sent.trim())
    if (why !== '') {
      set(sent, why)
      return Promise.resolve(false)
    }

    saving = deps
      .save(sent.trim())
      .then(
        () => {
          // Пока писалось, набрали дальше — это уже другое, оно остаётся.
          if (text === sent) set(null)
          return true
        },
        (failure: unknown) => {
          set(text, `Не записано: ${failure instanceof Error ? failure.message : 'неизвестная ошибка'}`)
          return false
        },
      )
      .finally(() => {
        saving = null
      })
    return saving
  }

  return {
    /** Что показать в поле. */
    text: () => text ?? deps.saved(),
    /** Набранное; пусто — не набирали. Для поля, которое записанного не показывает. */
    typed: () => text ?? '',
    error: () => error,
    dirty,
    type: (next: string) => set(next),
    commit,
  }
}

/** Токены GitHub длиннее сорока знаков у всех видов; короче — недописанный или вставленный не целиком. */
const TOKEN_MIN = 40

/**
 * Годится ли набранное на место прежнего токена. Первый токен устройства
 * не проверяется: терять нечего, а отказ GitHub скажет сам.
 */
export function wrongToken(text: string, saved: string): string {
  if (saved === '') return ''
  if (text.length >= TOKEN_MIN && /^[\x21-\x7e]+$/.test(text)) return ''
  return 'Не похоже на токен целиком — прежний действует дальше. Вставь весь или сотри набранное.'
}
