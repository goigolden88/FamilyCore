import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { formatDateLong, type DateStr } from '../core/dates.ts'
import { onThisDay, type FeedItem } from '../core/feed.ts'
import type { StoreMap } from '../core/model.ts'
import { useCore } from '../ui/core.tsx'
import { Fold } from '../ui/Fold.tsx'
import { useToday } from '../ui/useToday.ts'
import { useFeed, type FeedBuilder } from './useFeed.ts'

/** День, на который блок спрятан, — в `settings` устройства. */
const HIDDEN = 'onThisDayHidden'

type Props<R extends StoreMap> = {
  /**
   * Строки ленты — `feedItems` реестра приложения или своя выборка из них.
   * Постоянная функция, не новая на каждый показ.
   */
  feedItems: FeedBuilder<R>
  /** Порядок видов внутри дня, как в ленте. */
  order?: readonly string[]
  /** Подпись вида под строкой. Нет — строка без вида. */
  kindLabel?: (kind: string) => string
}

/**
 * «В этот день» (Я-57) — внизу главного экрана: что было в это число месяц,
 * полгода и год назад. Повод вспомнить, а не дело: нет записей — блока нет,
 * не хочется — «Скрыть на сегодня», и до завтра его не видно. Свернуть
 * насовсем — тапом по заголовку, как любой блок.
 *
 * Было «Год назад» «Дневников».
 */
export function OnThisDay<R extends StoreMap>(props: Props<R>) {
  const { db } = useCore()
  const day = useToday()
  /** null — ещё не прочитано: блок не должен мелькнуть и пропасть. */
  const [hidden, setHidden] = useState<DateStr | '' | null>(null)

  useEffect(() => {
    db.settings.get<DateStr>(HIDDEN).then(
      (value) => setHidden(value ?? ''),
      () => setHidden(''),
    )
  }, [db])

  // Спрятан — базу не читаем вовсе.
  if (hidden === null || hidden === day) return null

  function hide() {
    setHidden(day)
    // Не записалось — покажется при следующем открытии, и только.
    void db.settings.set(HIDDEN, day).catch(() => undefined)
  }

  return <Memories {...props} day={day} onHide={hide} />
}

function Memories<R extends StoreMap>({
  feedItems,
  order = [],
  kindLabel,
  day,
  onHide,
}: Props<R> & { day: DateStr; onHide: () => void }) {
  const feed = useFeed(feedItems)
  const found = onThisDay(feed.items, day, order)
  // Не прочиталось — тоже нет: об ошибке базы скажут экраны, которым она нужна.
  if (found.length === 0) return null

  const total = found.reduce((sum, { shown, rest }) => sum + shown.length + rest, 0)
  return (
    <Fold id="today:on-this-day" title="В этот день" summary={total}>
      {found.map(({ label, day: then, shown, rest }) => (
        <div className="then" key={label}>
          <p className="then__when muted">
            {label}, {formatDateLong(then)}
          </p>
          <ul className="then__list">
            {shown.map((item) => (
              <li key={`${item.kind}:${item.id}`}>
                <Row item={item} kind={kindLabel?.(item.kind)} />
              </li>
            ))}
          </ul>
          {rest > 0 && <p className="then__when muted">и ещё {rest}</p>}
        </div>
      ))}
      <button type="button" className="btn" onClick={onHide}>
        Скрыть на сегодня
      </button>
    </Fold>
  )
}

function Row({ item, kind }: { item: FeedItem; kind: string | undefined }) {
  const detail = [item.detail, kind].filter(Boolean).join(' · ')
  const text = (
    <>
      <span>{item.title}</span>
      {detail && <span className="then__detail muted">{detail}</span>}
    </>
  )
  return item.link ? (
    <Link className="then__row" to={item.link}>
      {text}
    </Link>
  ) : (
    <div className="then__row">{text}</div>
  )
}
