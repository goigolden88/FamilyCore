/**
 * «Спросить ИИ» (Я-50): вопрос и данные приложения за период одним текстом.
 *
 * Чистые функции: знают только даты и строки. Данные — markdown, который
 * даёт приложение (тот же, что у его выгрузки), вопросы — тоже его; ядро
 * выбирает период и собирает текст. Claude отсюда не зовётся: текст уходит
 * только тем путём, который человек выбрал кнопкой (`ui/deliver.ts`).
 */

import { addDays, formatDate, formatPeriod, plural, type DateStr, type Period } from './dates.ts'

// ─── Период ────────────────────────────────────────────────────────────────

/**
 * Последние 7, 30 и 90 дней до сегодня включительно, а не календарные неделя,
 * месяц и квартал: в начале месяца календарный пуст (Я-50, п. 3, правка человека).
 */
export type AskSpan = 'week' | 'month' | 'quarter'

export const ASK_SPANS: readonly { span: AskSpan; label: string; days: number }[] = [
  { span: 'week', label: '7 дней', days: 7 },
  { span: 'month', label: 'Месяц', days: 30 },
  { span: 'quarter', label: 'Квартал', days: 90 },
]

/** По умолчанию — неделя: самый короткий текст, и вопрос «что было на неделе» — самый частый. */
export const DEFAULT_ASK_SPAN: AskSpan = 'week'

function spanOf(span: AskSpan) {
  // Список закрыт типом — `find` не промахнётся; запасной — неделя.
  return ASK_SPANS.find((each) => each.span === span) ?? ASK_SPANS[0]!
}

/** Промежуток выбора: `days` дней, последний — `today`. */
export function askPeriod(span: AskSpan, today: DateStr): Period {
  return { from: addDays(today, -(spanOf(span).days - 1)), to: today }
}

// ─── Вопрос ────────────────────────────────────────────────────────────────

/** Готовый вопрос приложения: подпись на кнопке и сам текст для ИИ. */
export type AskQuestion = { id: string; label: string; text: string }

/** Выбор «Свой вопрос» — id, которого нет у готовых. */
export const OWN_QUESTION = 'own'

/**
 * Текст вопроса по выбору. Свой вопрос пустой — null: без вопроса текст
 * не собирается (кнопки неактивны), иначе ИИ получит одни данные.
 */
export function questionText(questions: readonly AskQuestion[], chosen: string, own: string): string | null {
  if (chosen === OWN_QUESTION) {
    const text = own.trim()
    return text === '' ? null : text
  }
  return questions.find((each) => each.id === chosen)?.text ?? null
}

// ─── Сборка текста ─────────────────────────────────────────────────────────

export type AskInput = {
  /** Имя приложения — `config.name`. */
  app: string
  question: string
  span: AskSpan
  period: Period
  /** День выгрузки. */
  day: DateStr
  /** Чего приложение не знает — оговорка для ИИ, чтобы не делал выводов из пустоты. */
  unknown?: string
  /** Markdown приложения за период. */
  data: string
}

/**
 * Вопрос сверху, затем шапка данных, затем данные. Вопрос — первым: в беседе
 * и в боте его видно сразу, а не после тысяч строк. Шапка отделена чертами:
 * у markdown приложения свои заголовки, и граница «вопрос — данные» по ним
 * не читается.
 */
export function askText(input: AskInput): string {
  const lines = [
    input.question.trim(),
    '',
    '---',
    `Данные — выгрузка приложения «${input.app}», markdown ниже.`,
    `Период: ${formatPeriod(input.period)} (${spanTitle(input.span)}).`,
    `Выгружено: ${formatDate(input.day)}.`,
  ]
  const unknown = input.unknown?.trim()
  if (unknown) lines.push(`Чего приложение не знает: ${unknown}`)
  lines.push('---', '', input.data.trim(), '')
  return lines.join('\n')
}

/** «последние 7 дней», «последние 30 дней»… — словами для шапки. */
function spanTitle(span: AskSpan): string {
  return `последние ${spanOf(span).days} дней`
}

/** Имя файла: `trapeza-ai-2026-12-21.txt`. Префикс — `config.dbName`: он у приложения свой и латиницей. */
export function askFileName(prefix: string, day: DateStr): string {
  return `${prefix}-ai-${day}.txt`
}

// ─── Размер ────────────────────────────────────────────────────────────────

/** Предел сообщения Telegram: длиннее — в бот только файлом (Я-50, п. 4). */
export const TELEGRAM_LIMIT = 4096

/** «≈ 12 тыс. знаков», «850 знаков» — подпись под выбором. */
export function sizeText(text: string): string {
  const n = text.length
  if (n < 1000) return `${n} ${plural(n, ['знак', 'знака', 'знаков'])}`
  return `≈ ${Math.round(n / 1000)} тыс. знаков`
}
