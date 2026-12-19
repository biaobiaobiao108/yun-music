import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Icon, Loading } from './components'
import { usePlaybackStore } from './store'
import { readPlaybackPosition } from './store/playback'
import {
  buildRhythmPhrases,
  isRhythmCjkCharacter,
  rhythmGlyphFrame,
  rhythmGlyphLayoutScale,
  rhythmGlyphWidth,
  rhythmNeedsSmoothFrame,
  rhythmRowFrame,
  rhythmRowShape,
  rhythmSparkFrame,
  type RhythmGlyph,
  type RhythmPhrase,
} from './lyric_rhythm'
import type { LyricLine } from './types'

const RHYTHM_SPARK_ANGLES = [0, 60, 120, 180, 240, 300] as const
const RHYTHM_INTRO_LINE: LyricLine = { time: 0, text: 'Shh... the melody is doing the talking.' }

export function findActiveLyricIndex(lines: readonly { time: number }[], time: number): number {
  let low = 0
  let high = lines.length - 1
  let active = -1
  while (low <= high) {
    const middle = low + Math.floor((high - low) / 2)
    if ((lines[middle]?.time ?? Infinity) <= time) {
      active = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return active
}

type RhythmStyleProperty = 'opacity' | 'transform' | 'color' | 'textShadow'
type RhythmNode = { node: HTMLElement; styles: Partial<Record<RhythmStyleProperty, string>>; settled?: boolean }

// Keep the last authored values: CSSOM reads can normalize colors and transforms.
function writeRhythmStyle(target: RhythmNode, property: RhythmStyleProperty, value: string) {
  if (target.styles[property] === value) return
  target.styles[property] = value
  target.node.style[property] = value
}

export function RhythmLyrics({
  open,
  lines,
  loading,
  error,
  showTranslation,
  showRoma,
  seek,
}: {
  open: boolean
  lines: LyricLine[]
  loading: boolean
  error: string
  showTranslation: boolean
  showRoma: boolean
  seek: (time: number) => void
}) {
  const isPlaying = usePlaybackStore(state => state.isPlaying)
  const duration = usePlaybackStore(state => state.duration)
  const listRef = useRef<HTMLElement | null>(null)
  const focusRef = useRef(-1)
  const [focus, setFocus] = useState(-1)
  const [reducedMotion, setReducedMotion] = useState(false)
  const currentTime = usePlaybackStore(state => (state.isPlaying && !reducedMotion ? 0 : state.currentTime))
  const [viewport, setViewport] = useState({ width: 960, height: 600 })
  const availableWidth = Math.max(1, Math.min(viewport.width * 0.86, viewport.width - 32))
  const targetFontSize = Math.min(88, Math.max(26, viewport.width * 0.06875))
  const maxPhraseWidth = availableWidth / (targetFontSize * 1.55)

  useEffect(() => {
    const list = listRef.current
    if (!open || !list) return
    const measure = () => {
      const width = list.clientWidth
      const height = list.clientHeight
      setViewport(previous => (previous.width === width && previous.height === height ? previous : { width, height }))
    }
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(list)
    window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [open])

  const getLayout = useMemo(() => {
    const cache = new Map<number, RhythmPhrase[]>()
    return (index: number) => {
      const line = lines[index]
      if (!line) return []
      let layout = cache.get(index)
      if (!layout) {
        layout = buildRhythmPhrases(
          line,
          lines[index + 1]?.time ?? (duration > line.time ? duration : line.time + 4),
          4,
          maxPhraseWidth,
        )
        cache.set(index, layout)
      }
      return layout
    }
  }, [duration, lines, maxPhraseWidth])
  const introLayouts = useMemo(() => buildRhythmPhrases(RHYTHM_INTRO_LINE, 3, 4, maxPhraseWidth), [maxPhraseWidth])
  const nodesRef = useRef<{
    previous: (RhythmNode & { start: number }) | null
    phrases: (RhythmNode & {
      start: number
      side: number
      offset: number
      y: number
      scale: number
      previous: boolean
    })[]
    words: (RhythmNode & {
      glyph: RhythmGlyph
      seed: number
      index: number
      final: boolean
      previous: boolean
      driftFrame?: number
      sparkActive?: boolean
      stars: (RhythmNode & { angle: number; size: number })[]
    })[]
    characters: (RhythmNode & { start: number; duration: number; previous: boolean })[]
  }>({ previous: null, phrases: [], words: [], characters: [] })
  useEffect(() => {
    const list = listRef.current
    const previous = list?.querySelector<HTMLElement>('.react-rhythm-previous') ?? null
    const inPrevious = (node: HTMLElement) => Boolean(previous?.contains(node))
    nodesRef.current = {
      previous: previous ? { node: previous, start: Number(previous.dataset.lineStart), styles: {} } : null,
      phrases: Array.from(list?.querySelectorAll<HTMLElement>('.react-rhythm-phrase') ?? [], node => ({
        node,
        styles: {},
        start: Number(node.dataset.start),
        side: Number(node.dataset.side),
        offset: Number(node.dataset.offset),
        y: Number(node.dataset.y),
        scale: Number(node.dataset.scale),
        previous: inPrevious(node),
      })),
      words: Array.from(list?.querySelectorAll<HTMLElement>('.react-rhythm-word') ?? [], node => ({
        node,
        styles: {},
        glyph: {
          text: node.textContent ?? '',
          time: Number(node.dataset.start),
          duration: Number(node.dataset.duration),
          spark: node.dataset.spark === 'true',
        },
        seed: Number(node.dataset.seed),
        index: Number(node.dataset.index),
        final: node.dataset.final === 'true',
        sparkActive: node.dataset.sparkActive === 'true',
        previous: inPrevious(node),
        stars: Array.from(node.querySelectorAll<HTMLElement>('.react-rhythm-spark-star'), star => ({
          node: star,
          styles: {},
          angle: Number(star.dataset.angle),
          size: Number(star.dataset.size ?? 1),
        })),
      })),
      characters: Array.from(list?.querySelectorAll<HTMLElement>('.react-rhythm-char') ?? [], node => ({
        node,
        styles: {},
        start: Number(node.dataset.start),
        duration: Math.max(0.2, Math.min(0.9, Number(node.dataset.duration))),
        previous: inPrevious(node),
      })),
    }
    // Measure all words before writing spacing; animation frames never read layout.
    const metrics = nodesRef.current.words.map(({ node: word }) => {
      const next = word.nextElementSibling
      const nextWord = next instanceof HTMLElement && next.classList.contains('react-rhythm-word') ? next : null
      return {
        word,
        width: word.offsetWidth,
        scale: Number(word.dataset.layoutScale),
        nextWidth: nextWord?.offsetWidth ?? 0,
        nextScale: Number(nextWord?.dataset.layoutScale ?? 1),
        gap: Number(word.dataset.fontSize) * 0.08,
        hasNext: Boolean(nextWord),
      }
    })
    for (const metric of metrics) {
      const growth = (metric.width * (metric.scale - 1) + metric.nextWidth * (metric.nextScale - 1)) / 2
      const margin = metric.hasNext ? Math.max(metric.gap * 2, growth + metric.gap) : 0
      metric.word.style.marginInlineEnd = `${margin.toFixed(2)}px`
    }
  }, [error, focus, getLayout, introLayouts, lines, loading, open, reducedMotion, viewport])
  const updateAt = useCallback(
    (time: number) => {
      const index = findActiveLyricIndex(lines, time)
      if (focusRef.current !== index) {
        focusRef.current = index
        setFocus(index)
        return
      }
      const reduced = reducedMotion
      const { words, phrases, characters, previous } = nodesRef.current
      if (previous) {
        const elapsed = Math.min(1, Math.max(0, (time - previous.start) / 0.4))
        const opacity = reduced ? 0 : (1 - elapsed) ** 3
        writeRhythmStyle(previous, 'opacity', String(opacity))
        writeRhythmStyle(previous, 'transform', reduced ? 'none' : `translateY(${(-12 * (1 - opacity)).toFixed(2)}px)`)
      }
      const previousHidden = previous && Number(previous.styles.opacity) <= 0.001
      phrases.forEach(target => {
        const { node: phrase, start, side, offset, y, scale, previous: wasPrevious } = target
        if (previousHidden && wasPrevious) return
        if (time >= start + 1.5 && target.settled) return
        target.settled = time >= start + 1.5
        const frame = rhythmRowFrame(start, time, side)
        const opacity = reduced ? (time >= start ? 1 : 0) : frame.opacity
        writeRhythmStyle(target, 'opacity', String(opacity))
        if (!wasPrevious) {
          const visible = opacity > 0.01
          if (phrase.tabIndex !== (visible ? 0 : -1)) phrase.tabIndex = visible ? 0 : -1
          if (visible && phrase.hasAttribute('aria-hidden')) phrase.removeAttribute('aria-hidden')
          else if (!visible && !phrase.hasAttribute('aria-hidden')) phrase.setAttribute('aria-hidden', 'true')
        }
        writeRhythmStyle(
          target,
          'transform',
          reduced
            ? 'none'
            : `translate(${(offset + frame.x).toFixed(2)}px, ${y.toFixed(2)}px) scale(${(scale * frame.scale).toFixed(3)})`,
        )
      })
      let activeSparks = 0
      for (let index = words.length - 1; index >= 0; index -= 1) {
        const target = words[index]!
        const {
          node: word,
          glyph: lyricWord,
          seed,
          index: wordIndex,
          final: finalSpark,
          previous: wasPrevious,
          stars,
        } = target
        if (previousHidden && wasPrevious) continue
        const start = lyricWord.time
        const length = lyricWord.duration
        const end = Math.max(start + length, start + 0.15)
        const after = time - end
        const settledAt = end + 5
        if (time < start - 0.08 && target.styles.opacity === '0' && !target.sparkActive) continue
        if (time >= settledAt && target.settled) continue
        target.settled = time >= settledAt
        const driftFrame = Math.floor(time * 10)
        if (after > 0.9 && target.driftFrame === driftFrame) continue
        target.driftFrame = after > 0.9 ? driftFrame : undefined
        const frame = rhythmGlyphFrame(lyricWord, time, seed, wordIndex)
        writeRhythmStyle(target, 'color', `rgb(255 255 255 / ${frame.fill.toFixed(3)})`)
        if (reduced) {
          writeRhythmStyle(target, 'opacity', time >= start ? '0.8' : '0')
          writeRhythmStyle(target, 'transform', 'none')
          writeRhythmStyle(target, 'textShadow', 'none')
          if (target.sparkActive) delete word.dataset.sparkActive
          target.sparkActive = false
          continue
        }
        writeRhythmStyle(target, 'opacity', String(frame.opacity))
        const motionScale = Math.min(1, viewport.width / 600)
        writeRhythmStyle(
          target,
          'transform',
          `translate(${(frame.x * motionScale).toFixed(2)}px, ${(frame.y * motionScale).toFixed(2)}px) rotate(${frame.rotation.toFixed(2)}deg) scale(${frame.scale.toFixed(3)})`,
        )
        writeRhythmStyle(
          target,
          'textShadow',
          frame.glow > 0.01
            ? `0 0 ${(frame.glow * 0.24).toFixed(2)}em color-mix(in srgb, var(--app-accent, #f42f4c) ${Math.round(frame.glow * 72)}%, transparent)`
            : 'none',
        )
        const spark = activeSparks < 4 ? rhythmSparkFrame(lyricWord, time, seed, wordIndex, finalSpark) : null
        if (spark) {
          activeSparks += 1
          if (!target.sparkActive) word.dataset.sparkActive = 'true'
          target.sparkActive = true
          stars.forEach(star => {
            const { angle, size } = star
            const distance = 0.12 + spark.spread * (finalSpark ? 1.3 : 1.05)
            writeRhythmStyle(star, 'opacity', spark.opacity.toFixed(3))
            writeRhythmStyle(
              star,
              'transform',
              `translate(-50%, -50%) rotate(${(angle + spark.rotation).toFixed(1)}deg) translateY(-${distance.toFixed(2)}em) rotate(${-angle}deg) scale(${(spark.scale * size).toFixed(2)})`,
            )
          })
        } else if (target.sparkActive) {
          delete word.dataset.sparkActive
          target.sparkActive = false
        }
      }
      characters.forEach(target => {
        const { start, duration, previous: wasPrevious } = target
        if (previousHidden && wasPrevious) return
        const elapsed = time - start
        if (elapsed >= duration * 2.2 && target.settled) return
        target.settled = elapsed >= duration * 2.2
        const pulse =
          elapsed < 0
            ? 0
            : elapsed <= duration
              ? Math.sin((elapsed / duration) * Math.PI)
              : 0.25 * Math.min(1, Math.max(0, (elapsed - duration) / (duration * 1.2)))
        writeRhythmStyle(target, 'transform', reduced ? 'none' : `scale(${(1 + pulse * 0.15).toFixed(3)})`)
      })
    },
    [lines, reducedMotion, viewport.width],
  )

  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const refresh = () => setReducedMotion(media.matches)
    media.addEventListener('change', refresh)
    refresh()
    return () => media.removeEventListener('change', refresh)
  }, [])

  useEffect(() => {
    if (!open) return
    let previousTime = Number.NaN
    let frame = 0
    let timer = 0
    const tick = () => {
      frame = 0
      timer = 0
      const time = readPlaybackPosition() ?? usePlaybackStore.getState().currentTime
      if (time !== previousTime) {
        previousTime = time
        updateAt(time)
      }
      const index = findActiveLyricIndex(lines, time)
      const activePhrases = index < 0 ? introLayouts : getLayout(index)
      if (rhythmNeedsSmoothFrame(activePhrases, time)) frame = window.requestAnimationFrame(tick)
      else timer = window.setTimeout(tick, 100)
    }
    if (!isPlaying || reducedMotion || !lines.length) return
    const stop = () => {
      if (frame) window.cancelAnimationFrame(frame)
      if (timer) window.clearTimeout(timer)
      frame = 0
      timer = 0
    }
    const onVisibilityChange = () => {
      stop()
      if (!document.hidden) tick()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    if (!document.hidden) tick()
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [getLayout, introLayouts, isPlaying, lines, open, reducedMotion, updateAt])

  useEffect(() => {
    if (!open) return
    const stateTime = usePlaybackStore.getState().currentTime
    // Paused and reduced-motion frames use the exact shared progress snapshot.
    const time = !isPlaying || reducedMotion ? stateTime : (readPlaybackPosition() ?? stateTime)
    updateAt(time)
  }, [currentTime, focus, getLayout, isPlaying, open, reducedMotion, updateAt, viewport])

  const displayIndex = Math.max(0, focus)
  const renderPhrases = (
    rows: RhythmPhrase[],
    lineTime: number,
    keyPrefix: string,
    previous = false,
    seekable = true,
    sparks = true,
  ) => {
    const lastSpark = sparks
      ? rows.flatMap(phrase => phrase.glyphs).findLast(glyph => glyph.spark && /[\p{L}\p{N}]/u.test(glyph.text))
      : undefined
    const widest = Math.max(
      1,
      ...rows.map(phrase => phrase.glyphs.reduce((sum, glyph) => sum + rhythmGlyphWidth(glyph.text), 0)),
    )
    const fontSize = Math.max(
      14,
      Math.min(
        targetFontSize,
        availableWidth / (widest * 1.55),
        (viewport.height * 0.68) / (Math.max(1, rows.length) * 1.55),
      ),
    )
    return rows.map((phrase, phraseIndex) => {
      const shape = rhythmRowShape(lineTime, phraseIndex)
      return (
        <button
          type="button"
          className="react-rhythm-phrase"
          key={`${keyPrefix}-${phrase.time}-${phraseIndex}`}
          data-start={phrase.time}
          data-side={shape.side}
          data-offset={shape.offset * Math.min(1, viewport.width / 600)}
          data-y={(phraseIndex - (rows.length - 1) / 2) * 2.5}
          data-scale={shape.scale}
          aria-label={phrase.glyphs.map(glyph => glyph.text).join('')}
          aria-hidden={previous || undefined}
          disabled={previous || !seekable}
          style={{ fontSize: `${fontSize}px` }}
          onClick={seekable ? () => seek(phrase.time) : undefined}
        >
          {phrase.glyphs
            .reduce<RhythmGlyph[][]>((groups, glyph) => {
              const previousGroup = groups.at(-1)
              if (glyph.group !== undefined && previousGroup?.[0]?.group === glyph.group) previousGroup.push(glyph)
              else groups.push([glyph])
              return groups
            }, [])
            .map((group, groupIndex) => {
              const first = group[0]!
              const groupId = first.group ?? groupIndex
              return (
                <span
                  className="react-rhythm-word"
                  key={`${first.groupTime ?? first.time}-${groupId}`}
                  data-start={first.groupTime ?? first.time}
                  data-duration={first.groupDuration ?? first.duration}
                  data-seed={lineTime}
                  data-index={groupId}
                  data-spark={sparks && first.groupSpark ? 'true' : undefined}
                  data-final={sparks && lastSpark && group.includes(lastSpark) ? 'true' : undefined}
                  data-layout-scale={rhythmGlyphLayoutScale(lineTime, groupId)}
                  data-font-size={fontSize}
                >
                  {sparks && first.groupSpark && (
                    <span className="react-rhythm-spark" aria-hidden="true">
                      {RHYTHM_SPARK_ANGLES.map((angle, sparkIndex) => (
                        <i
                          className="react-rhythm-spark-star"
                          key={angle}
                          data-angle={angle}
                          data-size={sparkIndex % 3 === 1 ? 0.68 : 1}
                        />
                      ))}
                    </span>
                  )}
                  {isRhythmCjkCharacter(first.text) ? (
                    <span
                      className="react-rhythm-char"
                      data-start={first.time}
                      data-duration={first.duration}
                      aria-hidden="true"
                    >
                      {group.map(glyph => glyph.text).join('')}
                    </span>
                  ) : (
                    group.map(glyph => glyph.text).join('')
                  )}
                </span>
              )
            })}
        </button>
      )
    })
  }
  const activeLine = focus >= 0 ? lines[focus] : undefined
  const translation = showTranslation ? activeLine?.translation : undefined
  const secondary = translation ? activeLine?.text : showRoma ? activeLine?.roma : undefined

  return (
    <>
      <div className="react-immersive-lyrics-grid">
        <section ref={listRef} className="react-immersive-lyrics-list" aria-label="歌词">
          {loading ? (
            <Loading label="正在加载歌词…" />
          ) : error ? (
            <p className="react-error" role="alert">
              {error}
            </p>
          ) : lines.length && focus < 0 ? (
            <div className="react-rhythm-phrases react-rhythm-current" role="group" aria-label="音乐前奏">
              {renderPhrases(introLayouts, 0, 'intro', false, false, false)}
            </div>
          ) : lines.length ? (
            <>
              {focus > 0 && (
                <div
                  className="react-rhythm-phrases react-rhythm-previous"
                  data-line-start={lines[focus]?.time}
                  aria-hidden="true"
                >
                  {renderPhrases(getLayout(focus - 1), lines[focus - 1]?.time ?? 0, `line-${focus - 1}`, true)}
                </div>
              )}
              <div className="react-rhythm-phrases react-rhythm-current">
                {renderPhrases(getLayout(displayIndex), lines[displayIndex]?.time ?? 0, `line-${displayIndex}`)}
              </div>
            </>
          ) : (
            <div className="react-empty">
              <Icon name="file-lines" />
              <p>暂无歌词</p>
            </div>
          )}
        </section>
      </div>
      <div className="react-immersive-lyrics-track-meta" aria-live="polite">
        {activeLine && <strong>{translation || activeLine.text}</strong>}
        {secondary && <small>{secondary}</small>}
      </div>
    </>
  )
}
