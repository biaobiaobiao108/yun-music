import { describe, expect, test } from 'bun:test'
import { PlaybackSession } from '../frontend/player/src/react/playback_session'

describe('playback session', () => {
  test('tracks the resolved source and clears only the matching song', () => {
    const session = new PlaybackSession()
    session.markResolved({
      songKey: 'wy:1',
      quality: 'flac',
      url: 'https://example.test/one.flac',
      fromCache: false,
    })

    expect(session.isResolved('wy:1')).toBe(true)
    expect(session.isResolvedFor('wy:1', 'flac')).toBe(true)
    expect(session.isResolvedFor('wy:1', '320k')).toBe(false)
    expect(session.playbackFor('wy:1')?.url).toBe('https://example.test/one.flac')
    expect(session.resolvedFor('wy:1', '320k')).toBeNull()
    expect(session.playbackFor('wy:2')).toBeNull()

    session.clearResolved('wy:2')
    expect(session.isResolved('wy:1')).toBe(true)
    session.clearResolved('wy:1')
    expect(session.isResolved('wy:1')).toBe(false)
    expect(session.isResolvedFor('wy:1', 'flac')).toBe(false)
    expect(session.playbackFor('wy:1')).toBeNull()
  })

  test('keeps recovery keys per runtime and clears them on a user reset', () => {
    const session = new PlaybackSession()
    session.markResolved({
      songKey: 'wy:1',
      quality: 'flac',
      url: 'https://example.test/one.flac',
      fromCache: false,
    })
    expect(session.hasRecovery('url-refresh:wy:1:flac')).toBe(false)
    session.markRecovery('url-refresh:wy:1:flac')
    expect(session.hasRecovery('url-refresh:wy:1:flac')).toBe(true)

    session.resetUser()
    expect(session.hasRecovery('url-refresh:wy:1:flac')).toBe(false)
    expect(session.isResolved('wy:1')).toBe(false)
    expect(session.isResolvedFor('wy:1', 'flac')).toBe(false)
    expect(session.resolvedFor('wy:1', 'flac')).toBeNull()
    expect(session.playbackFor('wy:1')).toBeNull()
  })
})
