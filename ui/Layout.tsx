import { useContext, useLayoutEffect, useMemo } from 'react'
import { NavLink, Outlet, UNSAFE_NavigationContext as NavigationContext } from 'react-router-dom'
import { DemoBar } from './Demo.tsx'
import { guardNavigator, watchLeave } from './leave.ts'
import { LeaveQuestion } from './LeaveQuestion.tsx'
import { ScrollButtons } from './ScrollButtons.tsx'
import { UpdateBar } from './UpdateBar.tsx'

/** Вкладка нижней панели: адрес, подпись, совпадение адреса целиком. */
export type Tab = { to: string; name: string; end: boolean }

/**
 * Нижняя панель: только то, что открывают каждый день. Вкладки прибавляются
 * вместе с экранами, по этапам.
 *
 * «Настроек» здесь нет намеренно, как и в «Дневниках»: в них заходят раз
 * в месяц, и живут они шестерёнкой в шапке главного экрана.
 *
 * Список вкладок — приложения (Р-16, Р-48 «Трапезы»): адреса и подписи у
 * каждого свои, у «Делу Время» подписи ещё и настройка устройства
 * (Р-26 «Делу Время»). Ядро рисует то, что дали.
 *
 * Здесь же — вопрос «Набранное не сохранено» (Я-64): всё внутри панели
 * переходит через навигатор, который спрашивает. Имя `UNSAFE_…` — слова самих
 * маршрутов: другой двери для этого без смены роутера у шести приложений нет.
 */
export function Layout({ tabs }: { tabs: readonly Tab[] }) {
  const routes = useContext(NavigationContext)
  const guarded = useMemo(() => ({ ...routes, navigator: guardNavigator(routes.navigator) }), [routes])
  useLayoutEffect(watchLeave, [])

  return (
    <NavigationContext.Provider value={guarded}>
      <div className="layout">
        {/* В демо — полоса над каждым экраном (Я-44); вне демо её нет. */}
        <DemoBar />
        {/* «Вышла новая версия» (Я-55): только если само не обновилось. */}
        <UpdateBar />
        <main className="content">
          <Outlet />
        </main>

        {/* «В начало» и «в конец» (Р-70 «Делу Время»): видны, пока экран листают. */}
        <ScrollButtons />

        <nav className="tabs">
          {tabs.map((tab) => (
            <NavLink
              key={tab.to}
              to={tab.to}
              end={tab.end}
              className={({ isActive }) => (isActive ? 'tab tab--active' : 'tab')}
            >
              {tab.name}
            </NavLink>
          ))}
        </nav>

        <LeaveQuestion />
      </div>
    </NavigationContext.Provider>
  )
}
