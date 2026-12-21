/**
 * Отдать текст наружу: файлом, в меню «Поделиться» или в буфер (Я-50, п. 4).
 *
 * Перенесено из `Settings.tsx` «Трапезы», «Делу Время» и «Дневников» — там
 * три одинаковые копии (`canShareFiles`, `deliver`, `download`); теперь они
 * здесь, и их берут выгрузки приложений и «Спросить ИИ». Знает только
 * браузер: ни базы, ни приложения.
 */

/** Куда отдать файл: скачать или в меню «Поделиться». */
export type Via = 'file' | 'share'

/** Умеет ли браузер делиться файлами — на телефоне это меню «Поделиться». */
export function canShareFiles(): boolean {
  try {
    return (
      typeof navigator.canShare === 'function' &&
      navigator.canShare({ files: [new File([''], 'x.txt', { type: 'text/plain' })] })
    )
  } catch {
    return false
  }
}

/**
 * Имя файла для «Поделиться». Chrome на Android делится только файлами из
 * своего списка — картинки, видео, PDF, .txt; .json и .md в нём нет, и отказ
 * приходит словами «Permission denied». Поэтому делимся .txt: содержимое то же,
 * и «Восстановить из копии» принимает его как есть.
 */
export function shareName(name: string): string {
  return name.replace(/\.(json|md)$/, '.txt')
}

/**
 * Отдать текст файлом. false — человек закрыл меню «Поделиться»: это не
 * ошибка, и отметку о выгрузке ставить незачем.
 */
export async function deliver(via: Via, name: string, text: string, type: string): Promise<boolean> {
  if (via === 'file') {
    download(name, text, type)
    return true
  }
  const shared = new File([text], shareName(name), { type: 'text/plain' })
  try {
    await navigator.share({ files: [shared], title: shared.name })
    return true
  } catch (failure) {
    if (failure instanceof DOMException && failure.name === 'AbortError') return false
    throw failure
  }
}

/** Отдать текст файлом через ссылку со скачиванием. */
export function download(name: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  // Ссылка держит содержимое в памяти, пока её не отпустить.
  URL.revokeObjectURL(url)
}

/**
 * Положить текст в буфер. false — браузер не дал (нет прав, не HTTPS, старый
 * Safari): тогда экран показывает текст для ручного выделения, как промпт
 * импорта.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}
