import { useEffect, useRef, useState } from 'react'
import { columnLayout, columnPath, visibleLabels, withinEdges, type ColumnBox } from './bars.ts'

/**
 * График столбцами — свой SVG, без библиотек (Р-57 «Делу Время»). Про данные ничего не
 * знает: столбцы, подписи и адреса ему дают готовыми.
 *
 * Один ряд — один цвет, легенды нет: что на графике, говорит заголовок.
 * Подписано только наибольшее значение; остальные — деления оси, подсказка
 * и таблица рядом. Тап — по всему слоту, а не по столбцу.
 */

export type BarItem = {
  value: number | null
  /** Подпись под столбцом: «янв». */
  label: string
  /** Подсказка и текст для чтения с экрана: что и сколько, с основанием. */
  title: string
  href?: string
  /** Подпись серым: столбца нет — месяц не наступил или без учёта. */
  muted?: boolean
}

/**
 * Поля под подписи: сверху — значение наибольшего, слева — деления, снизу —
 * подписи. Левое — наименьшее: оно растёт под самую длинную подпись делений.
 */
const MARGIN = { top: 18, bottom: 22, left: 40, right: 4 }

/** Просвет между подписью деления и сеткой. */
const TICK_GAP = 6

/** Шрифты подписей — как у `.chart__grid text` и `.chart__value` каркаса. */
const LABEL_FONT = '11px'
const VALUE_FONT = '600 12px'

let canvas: CanvasRenderingContext2D | null | undefined

/**
 * Ширина надписи в пикселях. Меряется холстом, а не числом знаков: у «150 000,00 ₽»
 * и «июн» знаки разной ширины, и у шрифта каждого устройства — своей.
 */
function textWidth(text: string, font: string, family: string): number {
  canvas ??= document.createElement('canvas').getContext('2d')
  if (!canvas) return text.length * 7
  canvas.font = `${font} ${family}`
  // У подписей цифры одной ширины (`tabular-nums`), а холст этого не умеет: меряем нулями.
  return Math.ceil(canvas.measureText(text.replace(/\d/g, '0')).width)
}

/**
 * Ширина контейнера: SVG рисуется в пикселях, чтобы шрифт не рос с экраном.
 * С ней — семейство шрифта контейнера, для замера подписей.
 */
function useWidth() {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [family, setFamily] = useState('sans-serif')
  useEffect(() => {
    const node = ref.current
    if (!node) return
    setFamily(getComputedStyle(node).fontFamily)
    const measure = () => setWidth(Math.floor(node.getBoundingClientRect().width))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  return { ref, width, family }
}

/** Индекс наибольшего положительного значения; нет такого — −1. */
function peakOf(items: readonly BarItem[]): number {
  let peak = -1
  items.forEach((item, index) => {
    if (item.value !== null && item.value > 0 && (peak < 0 || item.value > (items[peak]?.value ?? 0))) peak = index
  })
  return peak
}

export function BarChart({
  items,
  label,
  tickText,
  peakText,
  height = 180,
  ticks = 3,
  unit = 1,
}: {
  items: readonly BarItem[]
  /** Что на графике — для чтения с экрана. */
  label: string
  tickText: (value: number) => string
  peakText: (value: number) => string
  height?: number
  ticks?: number
  /** Единица делений: шаг кратен ей. */
  unit?: number
}) {
  const { ref, width, family } = useWidth()
  const values = items.map((item) => item.value)
  // Деления от левого поля не зависят: сначала они, потом поле под самую
  // длинную подпись, потом раскладка. С полем 40 «150 000,00 ₽» обрезалось.
  const probe = columnLayout(values, { width, height, ...MARGIN }, { ticks, unit })
  const longest = Math.max(0, ...probe.ticks.map((tick) => textWidth(tickText(tick.value), LABEL_FONT, family)))
  // Два пикселя — запас: с `tabular-nums` шире не только цифры.
  const left = Math.max(MARGIN.left, longest + TICK_GAP + 2)
  const box: ColumnBox = { width, height, ...MARGIN, left }
  const layout = width > 0 ? columnLayout(values, box, { ticks, unit }) : null
  const peak = peakOf(items)
  const labelled = visibleLabels(
    (layout?.columns ?? []).map((column) => ({
      center: column.x + column.width / 2,
      width: textWidth(items[column.index]?.label ?? '', LABEL_FONT, family),
    })),
  )

  return (
    <div ref={ref} className="chart">
      {layout && (
        <svg className="chart__svg" width={width} height={height} role="img" aria-label={label}>
          {layout.ticks.map((tick) => (
            <g key={tick.value} className="chart__grid">
              <line x1={left} x2={width - MARGIN.right} y1={tick.y} y2={tick.y} />
              <text x={left - TICK_GAP} y={tick.y} textAnchor="end" dominantBaseline="middle">
                {tickText(tick.value)}
              </text>
            </g>
          ))}
          {layout.columns.map((column) => {
            const item = items[column.index]
            if (!item) return null
            const center = column.x + column.width / 2
            const body = (
              <>
                <rect
                  className="chart__hit"
                  x={column.slotX}
                  y={MARGIN.top}
                  width={column.slotWidth}
                  height={height - MARGIN.top}
                />
                {column.height > 0 && <path className="chart__bar" d={columnPath(column)} />}
                {labelled.has(column.index) && (
                  <text
                    className={item.muted ? 'chart__label chart__label--muted' : 'chart__label'}
                    x={center}
                    y={height - 6}
                    textAnchor="middle"
                  >
                    {item.label}
                  </text>
                )}
                {column.index === peak && item.value !== null && (
                  <text
                    className="chart__value"
                    // Не вылезает за края: у крайних столбцов прижимается к ним.
                    x={withinEdges(center, textWidth(peakText(item.value), VALUE_FONT, family), left, width - MARGIN.right)}
                    y={column.top - 5}
                    textAnchor="middle"
                  >
                    {peakText(item.value)}
                  </text>
                )}
                <title>{item.title}</title>
              </>
            )
            return item.href ? (
              <a key={column.index} className="chart__col" href={item.href}>
                {body}
              </a>
            ) : (
              <g key={column.index} className="chart__col">
                {body}
              </g>
            )
          })}
        </svg>
      )}
    </div>
  )
}

/**
 * Малые столбики в строке таблицы: форма ряда своей шкалой, без осей.
 * Величина названа числом рядом; значения — в подсказке.
 */
export function MiniBars({
  values,
  titles,
  width = 96,
  height = 24,
}: {
  values: readonly number[]
  titles: readonly string[]
  width?: number
  height?: number
}) {
  const layout = columnLayout(values, { width, height, top: 2, bottom: 1, left: 0, right: 0 })
  return (
    <svg className="minibars" width={width} height={height}>
      <line className="minibars__base" x1={0} x2={width} y1={height - 0.5} y2={height - 0.5} />
      {layout.columns.map((column) =>
        column.height > 0 ? (
          <path key={column.index} className="chart__bar" d={columnPath(column, 2)}>
            <title>{titles[column.index] ?? ''}</title>
          </path>
        ) : null,
      )}
    </svg>
  )
}
