/**
 * «Спросить ИИ» (Я-50): вопрос и данные приложения за период одним текстом.
 *
 * Чистые функции: знают только даты и строки. Данные — markdown, который
 * даёт приложение (тот же, что у его выгрузки), вопросы — тоже его; ядро
 * выбирает период и собирает текст. Claude отсюда не зовётся: текст уходит
 * только тем путём, который человек выбрал кнопкой (`ui/deliver.ts`).
 */

import { addDays, formatDate, formatDateLong, formatPeriod, plural, type DateStr, type Period } from './dates.ts'

// ─── Период ────────────────────────────────────────────────────────────────

/**
 * Последние 7, 30 и 90 дней до сегодня включительно, а не календарные неделя,
 * месяц и квартал: в начале месяца календарный пуст (Я-50, п. 3, правка человека).
 * `all` — всё время (Я-60): только у приложения, чей вопрос его просит.
 */
export type AskSpan = 'week' | 'month' | 'quarter' | 'all'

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

/** Начало «всего времени»: заведомо раньше любой записи. */
const BEGINNING: DateStr = '1900-01-01'

/** Промежуток выбора: `days` дней, последний — `today`. */
export function askPeriod(span: AskSpan, today: DateStr): Period {
  return { from: span === 'all' ? BEGINNING : addDays(today, -(spanOf(span).days - 1)), to: today }
}

/**
 * «Всё время» ли это. Приложение отдаёт тогда свою выгрузку без периода:
 * в выгрузку за промежуток записи без даты не попадают.
 */
export function isAllTime(period: Period): boolean {
  return period.from === BEGINNING
}

// ─── Вопрос ────────────────────────────────────────────────────────────────

/**
 * Готовый вопрос приложения: подпись на кнопке и сам текст для ИИ.
 * `span` и `sections` — свой период и свои разделы (Я-60): «что смотреть
 * дальше» по одной неделе не ответить. Нет — неделя и все разделы.
 */
export type AskQuestion = {
  id: string
  label: string
  text: string
  span?: AskSpan
  sections?: readonly string[]
}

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

/** Периоды на выбор. «Всё время» — когда его просит хоть один вопрос приложения. */
export function askSpans(questions: readonly AskQuestion[]): readonly { span: AskSpan; label: string }[] {
  return questions.some((each) => each.span === 'all') ? [...ASK_SPANS, { span: 'all', label: 'Всё время' }] : ASK_SPANS
}

/** Выбранное человеком; null — не трогал. */
export type AskManual = { span: AskSpan | null; sections: readonly string[] | null }

export type AskChoice = {
  span: AskSpan
  sections: readonly string[]
  /**
   * Что подошло бы вопросу, когда человек выбрал другое: подписи и выбор,
   * который это вернёт, не тронув остального. null — спорить не о чем.
   */
  fits: { text: string; manual: AskManual } | null
}

/**
 * Период и разделы под вопрос (Я-60). Выбранное руками главнее и при смене
 * вопроса остаётся; нужное вопросу тогда не теряется молча — его называет `fits`.
 */
export function askChoice(
  questions: readonly AskQuestion[],
  chosen: string,
  sections: readonly { id: string; label: string }[],
  manual: AskManual,
): AskChoice {
  const question = questions.find((each) => each.id === chosen)
  const all = sections.map((each) => each.id)
  // Раздел, которого у приложения уже нет, пропускается; не осталось ни одного — все.
  const known = all.filter((id) => question?.sections?.includes(id))
  const own = { span: question?.span ?? DEFAULT_ASK_SPAN, sections: known.length > 0 ? known : all }
  const span = manual.span ?? own.span
  const picked = manual.sections ?? own.sections

  const offSpan = question?.span !== undefined && span !== own.span
  const offSections = known.length > 0 && !(picked.length === known.length && known.every((id) => picked.includes(id)))
  if (!offSpan && !offSections) return { span, sections: picked, fits: null }
  const labels = [
    ...askSpans(questions).filter((each) => offSpan && each.span === own.span),
    ...sections.filter((each) => offSections && known.includes(each.id)),
  ].map((each) => each.label)
  return {
    span,
    sections: picked,
    fits: {
      text: labels.join(', '),
      manual: { span: offSpan ? null : manual.span, sections: offSections ? null : manual.sections },
    },
  }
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
    input.span === 'all'
      ? `Период: всё время, по ${formatDateLong(input.period.to)}.`
      : `Период: ${formatPeriod(input.period)} (${spanTitle(input.span)}).`,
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
