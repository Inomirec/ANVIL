/**
 * Подсказки при наведении — свои, а не системные.
 *
 * Обычный `title` рисует Windows, и у правого края окна подсказка уходила за
 * пределы программы, обрезаясь вместе с текстом. Здесь подсказку рисует сама
 * страница и держит её внутри окна: прижимает к краю и, если снизу места
 * нет, ставит над элементом.
 *
 * Атрибуты `title` в разметке остаются как есть: на время наведения текст
 * переезжает в `data-tip`, чтобы системная подсказка не всплыла поверх
 * нашей, а потом возвращается на место.
 */

/**
 * Включены ли подсказки. Опытному человеку они мешают — выключаются в
 * настройках. Выключенные не показываются вовсе, ни свои, ни системные:
 * системный атрибут `title` сразу переносится в `data-tip`, поэтому при
 * кликах и смене состояния кнопок нативная подсказка Windows/браузера
 * никогда не промигивает.
 */
let enabled = true
let hideNow: (() => void) | null = null

export function setTooltipsEnabled(value: boolean): void {
  enabled = value
  if (!value) hideNow?.()
}

/** Сколько ждать, прежде чем показать подсказку, — как у системной. */
const DELAY = 450
/** Отступ от края окна и от элемента. */
const GAP = 8

function absorbTitle(el: Element): void {
  const text = el.getAttribute('title')
  if (text === null) return
  if (text) el.setAttribute('data-tip', text)
  else el.removeAttribute('data-tip')
  el.removeAttribute('title')
}

function absorbTree(root: ParentNode): void {
  if (root instanceof Element && root.hasAttribute('title')) absorbTitle(root)
  root.querySelectorAll?.('[title]').forEach(absorbTitle)
}

function isAlwaysShown(el: Element | null): boolean {
  return Boolean(el && el.hasAttribute('data-always-tip'))
}

export function installTooltips(): () => void {
  const tip = document.createElement('div')
  tip.className = 'sgh-tip'
  tip.setAttribute('role', 'tooltip')
  document.body.append(tip)

  let owner: HTMLElement | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let mouse = { x: 0, y: 0 }

  const release = () => {
    if (timer) clearTimeout(timer)
    timer = null
    tip.classList.remove('sgh-tip-on')
    owner = null
  }
  hideNow = release

  // Сразу убираем все системные `title` в `data-tip` и следим за новыми/обновлёнными
  // от React: так браузер/WebView2 вообще не знает о `title` и никогда не
  // показывает системную подсказку на мгновение при смене состояния кнопки.
  absorbTree(document.body)
  const observer = new MutationObserver((records) => {
    for (const rec of records) {
      if (rec.type === 'attributes' && rec.target instanceof Element) {
        if (rec.target.hasAttribute('title')) {
          absorbTitle(rec.target)
          // Если текст обновился у активной подсказки — обновляем и её.
          if ((enabled || isAlwaysShown(rec.target)) && rec.target === owner && tip.classList.contains('sgh-tip-on')) {
            const fresh = (rec.target as HTMLElement).dataset.tip
            if (fresh) tip.textContent = fresh
            else release()
          }
        }
      } else if (rec.type === 'childList') {
        for (const node of rec.addedNodes) {
          if (node instanceof Element) absorbTree(node)
        }
      }
    }
  })
  observer.observe(document.body, {
    attributes: true,
    attributeFilter: ['title'],
    childList: true,
    subtree: true,
  })

  const place = () => {
    if (!owner || (!enabled && !isAlwaysShown(owner))) return
    const text = owner.dataset.tip
    if (!text) return
    tip.textContent = text
    tip.classList.add('sgh-tip-on')
    const box = owner.getBoundingClientRect()
    const width = tip.offsetWidth
    const height = tip.offsetHeight
    // По горизонтали — у курсора, по вертикали — под элементом; у края окна
    // прижимаемся внутрь, а не выходим за него.
    const left = Math.min(Math.max(GAP, mouse.x - width / 2), window.innerWidth - width - GAP)
    let top = box.bottom + GAP
    if (top + height > window.innerHeight - GAP) top = box.top - height - GAP
    top = Math.min(Math.max(GAP, top), window.innerHeight - height - GAP)
    tip.style.left = `${left}px`
    tip.style.top = `${top}px`
  }

  const over = (event: MouseEvent) => {
    mouse = { x: event.clientX, y: event.clientY }
    const target = (event.target as Element | null)?.closest?.('[title], [data-tip]') as HTMLElement | null
    if (target === owner) return
    release()
    if (!target) return
    if (target.hasAttribute('title')) absorbTitle(target)
    if (!enabled && !isAlwaysShown(target)) return
    const text = target.dataset.tip
    if (!text) return
    owner = target
    timer = setTimeout(place, DELAY)
  }

  const move = (event: MouseEvent) => {
    mouse = { x: event.clientX, y: event.clientY }
  }

  const leave = (event: MouseEvent) => {
    // Курсор ушёл из окна совсем.
    if (!event.relatedTarget) release()
  }

  const onFullscreen = () => {
    release()
    const host = document.fullscreenElement ?? document.body
    if (tip.parentElement !== host) host.append(tip)
  }

  document.addEventListener('mouseover', over)
  document.addEventListener('mousemove', move, { passive: true })
  document.addEventListener('mouseout', leave)
  document.addEventListener('fullscreenchange', onFullscreen)
  // Нажали, прокрутили, ушли из окна — подсказка больше не нужна.
  document.addEventListener('mousedown', release, true)
  window.addEventListener('scroll', release, true)
  window.addEventListener('blur', release)

  return () => {
    release()
    hideNow = null
    observer.disconnect()
    document.removeEventListener('mouseover', over)
    document.removeEventListener('mousemove', move)
    document.removeEventListener('mouseout', leave)
    document.removeEventListener('fullscreenchange', onFullscreen)
    document.removeEventListener('mousedown', release, true)
    window.removeEventListener('scroll', release, true)
    window.removeEventListener('blur', release)
    tip.remove()
  }
}
