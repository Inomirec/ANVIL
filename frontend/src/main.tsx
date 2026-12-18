import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
// Шрифты лежат в сборке: программа работает без интернета.
import '@fontsource-variable/onest'
import '@fontsource-variable/inter'
import './index.css'
import { installTooltips } from './lib/tooltips'
import { guardSliders } from './lib/noSelect'
import { flushAutosave, restoreAutosave } from './composeStore'

const container = document.getElementById('root')
if (!container) throw new Error('Не найден корневой элемент #root')

// Подсказки при наведении — свои, внутри окна (см. lib/tooltips.ts).
installTooltips()
// Ползунки не должны начинать перетаскивание выделенного текста.
guardSliders()

// Боковые кнопки мыши (Mouse 4/5 — «Назад»/«Вперёд») и Alt+←/→ не должны
// уводить окно со страницы программы на пустую заставку или чужую страницу.
for (const name of ['mousedown', 'mouseup', 'auxclick'] as const) {
  window.addEventListener(
    name,
    (event) => {
      if (event.button === 3 || event.button === 4) {
        event.preventDefault()
        event.stopPropagation()
      }
    },
    true,
  )
}
window.addEventListener(
  'keydown',
  (event) => {
    if (
      event.key === 'BrowserBack' ||
      event.key === 'BrowserForward' ||
      (event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight'))
    ) {
      event.preventDefault()
    }
  },
  true,
)

// Монтаж — из файла автосохранения; ждущая паузы запись уходит сразу, как
// только окно закрывают или прячут.
void restoreAutosave()
window.addEventListener('pagehide', flushAutosave)
window.addEventListener('beforeunload', flushAutosave)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushAutosave()
})

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
