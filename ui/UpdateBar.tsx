import { useSyncExternalStore } from 'react'
import { updateOffer } from './update.ts'

/**
 * «Вышла новая версия · Обновить» (Я-55) — над каждым экраном, её ставит
 * `Layout`. Чаще всего её не видно вовсе: обновление приходит само, когда
 * приложение свернули. Появляется, когда само не выходит (`update.ts`).
 */
export function UpdateBar() {
  const offered = useSyncExternalStore(updateOffer.subscribe, updateOffer.get, updateOffer.get)
  if (!offered) return null

  function update() {
    if (updateOffer.unsaved() && !window.confirm('Обновить сейчас? Набранное и не сохранённое пропадёт.')) return
    updateOffer.accept()
  }

  return (
    <div className="update-bar no-print" role="status">
      <span>Вышла новая версия</span>
      <button type="button" className="update-bar__btn" onClick={update}>
        Обновить
      </button>
    </div>
  )
}
