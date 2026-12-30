import { useCallback, useEffect, useRef, useState } from 'react'
import { api, videoStreamUrl } from '../lib/api'

interface Options {
  enabled: boolean
  path: string
  stamp: string
  sid: string
  audioTrack: number
  muteAudio: boolean
  hasAudio: boolean
  duration: number
  videoRef: React.RefObject<HTMLVideoElement | null>
  /** Выставляет громкость / mute на `<video>` прямо перед `play()`. */
  onPreparePlay?: (video: HTMLVideoElement, realTime: number) => void
  /** Срабатывает, когда живой поток нарисовал первый кадр и взял показ на себя. */
  onShow?: (streamStart: number) => void
  /** Срабатывает при ошибке живого потока (только если поток ещё актуален). */
  onError?: (message: string) => void
}

const waitUpdateEnd = (sb: SourceBuffer) =>
  new Promise<void>((resolve) => {
    if (!sb.updating) {
      resolve()
      return
    }
    sb.addEventListener('updateend', () => resolve(), { once: true })
  })

/**
 * Управляет живым H.264 fMP4-потоком через MediaSource (MSE) для роликов,
 * с которыми нативный декодер WebView2 не справляется:
 * - H.265 с глубокой перестановкой кадров (`has_b_frames >= 3`), где системный
 *   декодер Windows после перемотки отдаёт кадры с меткой `0:00` и роняет
 *   плеер в 4 FPS на секунду;
 * - форматы, которые WebView2 не открывает вовсе (ProRes, 10-bit 4:2:2, AVI…).
 *
 * Пока поток стартует (~130 мс), под ним виден точный кадр нативного плеера
 * (или стоп-кадр JPEG), поэтому экран не моргает чёрным. Пауза и прыжки
 * внутри уже набранного ~15-секундного буфера срабатывают за 0 мс.
 */
export function useLiveVideoStream({
  enabled,
  path,
  stamp,
  sid,
  audioTrack,
  muteAudio,
  hasAudio,
  duration,
  videoRef,
  onPreparePlay,
  onShow,
  onError,
}: Options) {
  const [visible, setVisible] = useState(false)
  const [buffering, setBuffering] = useState(false)

  const streamStartRef = useRef(0)
  const hasBufferRef = useRef(false)
  const fetchAbortedRef = useRef(false)
  const eofRef = useRef(false)
  const runSeqRef = useRef(0)
  const nonceRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const objUrlRef = useRef<string | null>(null)
  const idleTimerRef = useRef<number | null>(null)
  const debounceTimerRef = useRef<number | null>(null)
  const lastLaunchAtRef = useRef(0)
  const visibleRef = useRef(false)
  visibleRef.current = visible

  const optsRef = useRef({
    path,
    stamp,
    sid,
    audioTrack,
    muteAudio,
    hasAudio,
    duration,
    onPreparePlay,
    onShow,
    onError,
  })
  optsRef.current = {
    path,
    stamp,
    sid,
    audioTrack,
    muteAudio,
    hasAudio,
    duration,
    onPreparePlay,
    onShow,
    onError,
  }

  const clearTimers = useCallback(() => {
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current)
      idleTimerRef.current = null
    }
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
  }, [])

  const teardown = useCallback(
    (stopServer = true) => {
      runSeqRef.current += 1
      clearTimers()
      if (abortRef.current) {
        abortRef.current.abort()
        abortRef.current = null
      }
      hasBufferRef.current = false
      fetchAbortedRef.current = false
      eofRef.current = false
      setVisible(false)
      setBuffering(false)
      const video = videoRef.current
      if (video) {
        video.style.opacity = '0'
        video.pause()
        video.removeAttribute('src')
        video.load()
      }
      if (objUrlRef.current) {
        URL.revokeObjectURL(objUrlRef.current)
        objUrlRef.current = null
      }
      if (stopServer) {
        void api.stopVideoStream(optsRef.current.sid).catch(() => {})
      }
    },
    [clearTimers, videoRef],
  )

  // Сбрасываем поток при смене файла, выключении режима или размонтировании.
  useEffect(() => {
    if (!enabled) {
      teardown(true)
      return
    }
    return () => {
      teardown(true)
    }
  }, [enabled, path, stamp, teardown])

  const getCurrentTime = useCallback((): number | null => {
    const video = videoRef.current
    if (!video || !hasBufferRef.current) return null
    return streamStartRef.current + (video.currentTime || 0)
  }, [videoRef])

  /** Проверяет, лежит ли секунда `target` в уже набранном буфере MSE (перемотка за 0 мс). */
  const trySeekInBuffer = useCallback(
    (target: number, autoPlay: boolean): boolean => {
      const video = videoRef.current
      if (!video || !hasBufferRef.current || video.buffered.length === 0) return false
      const rel = target - streamStartRef.current
      const dur = optsRef.current.duration
      for (let i = 0; i < video.buffered.length; i++) {
        const start = video.buffered.start(i)
        const end = video.buffered.end(i)
        const reachesEnd = eofRef.current || (dur > 0 && streamStartRef.current + end >= dur - 0.25)
        if (rel >= start - 0.02 && (rel <= end - 0.35 || (reachesEnd && rel <= end))) {
          if (idleTimerRef.current !== null) {
            window.clearTimeout(idleTimerRef.current)
            idleTimerRef.current = null
          }
          const clamped = Math.max(start, Math.min(rel, Math.max(start, end - 0.02)))
          video.currentTime = clamped
          optsRef.current.onPreparePlay?.(video, streamStartRef.current + clamped)
          if (autoPlay) {
            video.style.opacity = '1'
            setVisible(true)
            optsRef.current.onShow?.(streamStartRef.current)
            void video.play().catch(() => {})
          }
          return true
        }
      }
      return false
    },
    [videoRef],
  )

  const launchNow = useCallback(
    (at: number) => {
      const video = videoRef.current
      if (!video || typeof MediaSource === 'undefined') {
        optsRef.current.onError?.('MediaSource недоступен в этом окне')
        return
      }
      const {
        path: curPath,
        stamp: curStamp,
        sid: curSid,
        audioTrack: curTrack,
        muteAudio: curMute,
        hasAudio: curHasAudio,
        duration: curDur,
      } = optsRef.current

      const safeStart = Math.max(0, curDur > 0 ? Math.min(at, Math.max(0, curDur - 0.05)) : at)
      const mine = ++runSeqRef.current
      clearTimers()
      if (abortRef.current) {
        abortRef.current.abort()
        abortRef.current = null
      }
      hasBufferRef.current = false
      fetchAbortedRef.current = false
      eofRef.current = false
      streamStartRef.current = safeStart
      lastLaunchAtRef.current = performance.now()
      // Синхронно прячем liveVideo ДО сброса video.src — иначе браузер на 1 кадр
      // рисует чёрный прямоугольник поверх holdCanvas, пока React коммитит state.
      video.style.opacity = '0'
      setVisible(false)
      setBuffering(true)

      video.pause()
      if (objUrlRef.current) {
        URL.revokeObjectURL(objUrlRef.current)
        objUrlRef.current = null
      }

      const ac = new AbortController()
      abortRef.current = ac
      const ms = new MediaSource()
      const objUrl = URL.createObjectURL(ms)
      objUrlRef.current = objUrl
      video.src = objUrl

      const wantAudio = !curMute && curHasAudio
      const url = videoStreamUrl(curPath, safeStart, curTrack, !wantAudio, ++nonceRef.current, curSid, curStamp)

      void (async () => {
        try {
          await new Promise<void>((resolve, reject) => {
            if (ms.readyState === 'open') {
              resolve()
              return
            }
            const onOpen = () => {
              ms.removeEventListener('sourceopen', onOpen)
              resolve()
            }
            ms.addEventListener('sourceopen', onOpen)
            ac.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
              once: true,
            })
          })
          if (mine !== runSeqRef.current || ac.signal.aborted) return

          const response = await fetch(url, { signal: ac.signal })
          if (!response.ok || !response.body) {
            throw new Error(`Не удалось запустить предпросмотр (${response.status})`)
          }
          if (mine !== runSeqRef.current || ac.signal.aborted) return

          const serverHasAudio = response.headers.get('X-Has-Audio')
          const useAudio = serverHasAudio !== null ? serverHasAudio === '1' : wantAudio
          const mime = useAudio
            ? 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"'
            : 'video/mp4; codecs="avc1.42E01E"'
          if (!MediaSource.isTypeSupported(mime)) {
            throw new Error('Встроенный плеер не поддерживает формат потока H.264')
          }

          const sb = ms.addSourceBuffer(mime)
          sb.mode = 'segments'
          hasBufferRef.current = true
          const reader = response.body.getReader()
          let started = false

          const reveal = () => {
            if (mine !== runSeqRef.current) return
            video.style.opacity = '1'
            setBuffering(false)
            setVisible(true)
            optsRef.current.onShow?.(safeStart)
          }

          while (mine === runSeqRef.current && !ac.signal.aborted) {
            // Противодавление: не даём ffmpeg убегать больше чем на 14 с вперёд,
            // чтобы не нагружать процессор и не раздувать память на длинных роликах.
            while (
              mine === runSeqRef.current &&
              !ac.signal.aborted &&
              video.buffered.length > 0 &&
              video.buffered.end(video.buffered.length - 1) - video.currentTime > 14
            ) {
              await new Promise((r) => window.setTimeout(r, 120))
            }
            if (mine !== runSeqRef.current || ac.signal.aborted) break

            const { value, done } = await reader.read()
            if (done) {
              eofRef.current = true
              if (mine === runSeqRef.current && ms.readyState === 'open') {
                await waitUpdateEnd(sb)
                if (mine === runSeqRef.current && ms.readyState === 'open') {
                  try {
                    ms.endOfStream()
                  } catch {
                    /* поток уже закрыт */
                  }
                }
              }
              break
            }
            if (mine !== runSeqRef.current || ac.signal.aborted) break

            await waitUpdateEnd(sb)
            if (mine !== runSeqRef.current || ac.signal.aborted || ms.readyState !== 'open') break

            // Чистим просмотренный хвост буфера (держим ~8–12 с позади для мгновенного шага назад).
            if (video.buffered.length > 0 && video.currentTime - video.buffered.start(0) > 12) {
              try {
                sb.remove(0, Math.max(0, video.currentTime - 8))
                await waitUpdateEnd(sb)
              } catch {
                /* игнорируем, если диапазон уже очищен */
              }
            }
            if (mine !== runSeqRef.current || ac.signal.aborted || ms.readyState !== 'open') break

            try {
              sb.appendBuffer(value)
              await waitUpdateEnd(sb)
            } catch (err) {
              if ((err as DOMException)?.name === 'QuotaExceededError' && video.buffered.length > 0) {
                await waitUpdateEnd(sb)
                try {
                  sb.remove(0, Math.max(0, video.currentTime - 2))
                  await waitUpdateEnd(sb)
                  sb.appendBuffer(value)
                  await waitUpdateEnd(sb)
                } catch {
                  throw err
                }
              } else {
                throw err
              }
            }

            if (
              !started &&
              mine === runSeqRef.current &&
              video.buffered.length > 0 &&
              video.buffered.end(0) - video.buffered.start(0) >= 0.03
            ) {
              started = true
              const startPos = video.buffered.start(0)
              video.currentTime = startPos
              optsRef.current.onPreparePlay?.(video, safeStart + startPos)
              // Показываем живое видео ровно в момент отрисовки первого кадра при
              // readyState >= 2 — иначе аппаратный композитор может показать
              // прозрачный `<video>` на 1 кадр до фактической выдачи текстуры.
              let shown = false
              const showOnce = () => {
                if (shown || mine !== runSeqRef.current) return
                shown = true
                reveal()
              }
              const waitPainted = () => {
                if (shown || mine !== runSeqRef.current) return
                if (video.readyState >= 2 && video.videoWidth > 0) {
                  showOnce()
                } else if (typeof video.requestVideoFrameCallback === 'function') {
                  video.requestVideoFrameCallback(() => waitPainted())
                }
              }
              if (typeof video.requestVideoFrameCallback === 'function') {
                video.requestVideoFrameCallback(() => waitPainted())
              }
              video.addEventListener('loadeddata', () => {
                if (typeof video.requestVideoFrameCallback === 'function') {
                  video.requestVideoFrameCallback(() => waitPainted())
                } else {
                  showOnce()
                }
              }, { once: true, signal: ac.signal })
              window.setTimeout(() => {
                if (video.readyState >= 2 && video.videoWidth > 0) showOnce()
              }, 450)
              void video.play().catch(() => {})
            }
          }
        } catch (err) {
          if (mine !== runSeqRef.current) return
          if ((err as Error)?.name === 'AbortError' || ac.signal.aborted) return
          setBuffering(false)
          optsRef.current.onError?.((err as Error)?.message || String(err))
        }
      })()
    },
    [clearTimers, videoRef],
  )

  /**
   * Запускает или перематывает живое воспроизведение с точной секунды `at`.
   * Одиночный клик стартует сразу (0 мс задержки), а при быстрой протяжке
   * мышкой по таймлайну не плодит десятки процессов ffmpeg.
   */
  const playFrom = useCallback(
    (at: number, immediate = true): boolean => {
      if (trySeekInBuffer(at, true)) return true
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current)
        debounceTimerRef.current = null
      }
      const sinceLast = performance.now() - lastLaunchAtRef.current
      if (immediate && sinceLast > 140) {
        launchNow(at)
      } else {
        // При частых кликах/протяжке глушим старый поток и даём нативному
        // плееру мгновенно листать кадры; запускаем поток, как только рука замерла.
        if (abortRef.current) {
          abortRef.current.abort()
          abortRef.current = null
        }
        hasBufferRef.current = false
        if (videoRef.current) videoRef.current.style.opacity = '0'
        setVisible(false)
        setBuffering(true)
        videoRef.current?.pause()
        debounceTimerRef.current = window.setTimeout(() => {
          debounceTimerRef.current = null
          launchNow(at)
        }, 160)
      }
      return false
    },
    [trySeekInBuffer, launchNow, videoRef],
  )

  /** Ставит живой поток на паузу, оставляя набранный буфер для мгновенного Play (0 мс). */
  const pause = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    setBuffering(false)
    const video = videoRef.current
    if (video && !video.paused) {
      video.pause()
    }
    // Если человек оставил паузу надолго (>8 с) — мягко завершаем ffmpeg на
    // сервере, не трогая уже набранный ~10-секундный буфер в браузере.
    if (idleTimerRef.current !== null) window.clearTimeout(idleTimerRef.current)
    if (abortRef.current && !eofRef.current) {
      idleTimerRef.current = window.setTimeout(() => {
        idleTimerRef.current = null
        if (videoRef.current?.paused && abortRef.current) {
          fetchAbortedRef.current = true
          abortRef.current.abort()
          abortRef.current = null
          void api.stopVideoStream(optsRef.current.sid).catch(() => {})
        }
      }, 8000)
    }
  }, [videoRef])

  /** Продолжает воспроизведение с `at` (0 мс из буфера, если точка уже внутри). */
  const resumeFrom = useCallback(
    (at: number) => {
      // Если поток был отцеплен по долгой паузе и буфера осталось мало — перезапускаем с `at`.
      const video = videoRef.current
      if (fetchAbortedRef.current && video && video.buffered.length > 0) {
        const rel = at - streamStartRef.current
        const end = video.buffered.end(video.buffered.length - 1)
        if (end - rel < 2.0) {
          launchNow(at)
          return
        }
      }
      playFrom(at, true)
    },
    [launchNow, playFrom, videoRef],
  )

  /** Прячет слой живого видео, чтобы на паузе показывать точный кадр нативного плеера. */
  const hideForNative = useCallback(() => {
    if (videoRef.current) videoRef.current.style.opacity = '0'
    if (visibleRef.current) setVisible(false)
    setBuffering(false)
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    videoRef.current?.pause()
  }, [videoRef])

  /** Вызывается на `timeupdate` живого `<video>`: если поток был отцеплен по паузе
   *  и воспроизведение подошло к краю оставшегося буфера — бесшовно подхватываем дальше. */
  const checkBufferTail = useCallback(() => {
    const video = videoRef.current
    if (!video || video.paused || !fetchAbortedRef.current || eofRef.current) return
    if (video.buffered.length === 0) return
    const end = video.buffered.end(video.buffered.length - 1)
    if (end - video.currentTime < 1.2) {
      launchNow(streamStartRef.current + video.currentTime)
    }
  }, [launchNow, videoRef])

  return {
    visible,
    buffering,
    streamStartRef,
    hasBufferRef,
    getCurrentTime,
    trySeekInBuffer,
    playFrom,
    pause,
    resumeFrom,
    hideForNative,
    teardown,
    checkBufferTail,
  }
}
