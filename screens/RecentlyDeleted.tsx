import { useCallback, useEffect, useState } from 'react'
import { deletions, type DeletedRecord, type DeletedRows, type Deletion } from '../core/deleted.ts'
import type { StoreData } from '../core/db.ts'
import { plural } from '../core/dates.ts'
import type { StoreMap } from '../core/model.ts'
import { useCore } from '../ui/core.tsx'
import { Fold } from '../ui/Fold.tsx'
import { notSaved, useOnce } from '../ui/once.ts'

/** Строк за раз. Срока у списка нет: надгробия хранятся всегда, старое — кнопкой «Показать ещё». */
const PAGE = 20

/** Сколько названий перечислить, прежде чем сказать «и другие». */
const NAMES = 3

/**
 * «Недавно удалённое» (Я-54) — раздел «Настроек»: удаления списком, свежие
 * сверху, у каждого «Вернуть». Работает и в демо — со своей базой.
 *
 * `rows` — подписи записей, `soft` — поля мягких связей: и то и другое знает
 * только приложение (`core/deleted.ts`). Без них раздел тоже работает.
 */
export function RecentlyDeleted<R extends StoreMap = StoreMap>({
  rows,
  soft,
}: {
  rows?: DeletedRows<R>
  soft?: readonly string[]
}) {
  return (
    <Fold id="settings:deleted" title="Недавно удалённое" folded>
      <DeletedList rows={rows as DeletedRows<StoreMap> | undefined} soft={soft} />
    </Fold>
  )
}

/** Своим компонентом: база читается, только когда раздел развернули. */
function DeletedList({
  rows,
  soft,
}: {
  rows: DeletedRows<StoreMap> | undefined
  soft: readonly string[] | undefined
}) {
  const { config, db } = useCore()
  const [data, setData] = useState<StoreData<StoreMap> | null>(null)
  const [limit, setLimit] = useState(PAGE)
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  const { busy, once } = useOnce()

  const load = useCallback(async () => {
    try {
      setData((await db.exportAll()).data)
    } catch (failure) {
      setError(`не прочиталось: ${String(failure)}`)
    }
  }, [db])

  useEffect(() => {
    void load()
    // Одно действие — несколько событий подряд: по каждому перечитывать всю базу незачем.
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = db.onChange(() => {
      clearTimeout(timer)
      timer = setTimeout(() => void load(), 100)
    })
    return () => {
      clearTimeout(timer)
      off()
    }
  }, [db, load])

  if (error && !data) return <p className="error">{error}</p>
  if (!data) return <p className="muted">Читаю…</p>

  const { list, more } = deletions(
    data,
    { stores: config.stores, limit, ...(rows ? { rows } : {}), ...(soft ? { soft } : {}) },
    (store) => config.storeNotes?.[store] ?? 'запись',
  )

  async function back(deletion: Deletion) {
    setNote('')
    setError('')
    try {
      await once(async () => {
        const all = [...deletion.records, ...deletion.along]
        const count = await db.restore(all)
        await load()
        const name = all[0]?.title ?? ''
        if (count === 0) setNote('Уже вернулось раньше')
        else setNote(count === 1 ? `Вернулось: ${name}` : `Вернулось: ${name} и ещё ${records(count - 1)}`)
      })
    } catch (failure) {
      setError(notSaved(failure))
    }
  }

  return (
    <>
      {list.length === 0 ? (
        <p className="muted">Пусто. Удалённая запись появится здесь, и её можно будет вернуть.</p>
      ) : (
        <p className="muted">Вернётся на всех ваших устройствах — такой, какой была перед удалением.</p>
      )}
      {note && <p role="status">{note}</p>}
      {error && <p className="error">{error}</p>}
      <ul className="plain deleted">
        {list.map((each) => {
          const first = each.records[0]
          const rest = each.records.slice(1)
          const total = each.records.length + each.along.length
          return (
            <li key={`${first?.store}:${first?.id}`} className="deleted__row">
              <div className="deleted__text">
                <div>{first?.title}</div>
                <div className="muted">
                  удалено {when(each.at)}
                  {rest.length > 0 && ` · вместе — ещё ${records(rest.length)}: ${names(rest)}`}
                </div>
                {each.along.length > 0 && <div className="muted">с ней вернётся и связанное: {names(each.along)}</div>}
              </div>
              <button type="button" className="btn" disabled={busy} onClick={() => void back(each)}>
                {total > 1 ? `Вернуть все ${total}` : 'Вернуть'}
              </button>
            </li>
          )
        })}
      </ul>
      {more && (
        <button type="button" className="btn" onClick={() => setLimit(limit + PAGE)}>
          Показать ещё
        </button>
      )}
    </>
  )
}

function records(count: number): string {
  return `${count} ${plural(count, ['запись', 'записи', 'записей'])}`
}

function names(list: readonly DeletedRecord[]): string {
  const shown = list.slice(0, NAMES).map((each) => each.title)
  return shown.join('; ') + (list.length > NAMES ? ' и другие' : '')
}

function when(at: string): string {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return 'неизвестно когда'
  return date.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}
