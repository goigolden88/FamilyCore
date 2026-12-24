import { useEffect, useRef, useSyncExternalStore } from 'react'
import { leaveQuestion } from './leave.ts'

/**
 * «Набранное не сохранено» (Я-64) — своё окно, а не `confirm`: тот браузер
 * вправе заглушить, и вопрос без ответа запер бы вкладки. Ставит `Layout`.
 *
 * Окно — `<dialog>`: фокус в нём и обратно в поле, `Escape` и «Назад» телефона —
 * дело браузера, и все они значат «Остаться».
 */
export function LeaveQuestion() {
  const asking = useSyncExternalStore(leaveQuestion.subscribe, leaveQuestion.get, leaveQuestion.get)
  const dialog = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const box = dialog.current
    if (asking && !box?.open) box?.showModal()
    if (!asking && box?.open) box.close()
  }, [asking])

  return (
    <dialog
      ref={dialog}
      className="leave no-print"
      role="alertdialog"
      aria-labelledby="leave-title"
      aria-describedby="leave-text"
      // Окно уже могло открыться снова: событие приходит не в тот же миг.
      onClose={() => !dialog.current?.open && leaveQuestion.stay()}
    >
      <h2 id="leave-title">Набранное не сохранено</h2>
      <p id="leave-text" className="muted">
        Если уйти, оно пропадёт.
      </p>
      {/* «Остаться» — первой: на ней фокус, и случайный Enter ничего не сотрёт. */}
      <div className="leave__actions">
        <button type="button" className="btn btn--primary" onClick={leaveQuestion.stay}>
          Остаться
        </button>
        <button type="button" className="btn" onClick={leaveQuestion.leave}>
          Уйти без сохранения
        </button>
      </div>
    </dialog>
  )
}
