import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { closeDb, getDb, initDatabase } from '@/database'
import {
  compareAndSwapMediaLibraryItems,
  findRemainingLegacyMusicLibraryKeys,
  importLegacyMusicLibrary,
  readMediaLibraryItems,
  readMusicLibrary,
  saveMediaLibraryItems,
  saveMusicLibrary,
} from '@/database/musicLibrary'

const song = (id: string, name = id): LX.Music.MusicInfo =>
  ({
    id,
    name,
    singer: 'Singer',
    source: 'wy',
    interval: null,
    meta: { songId: id, albumName: 'Album', qualitys: [], _qualitys: {} },
  }) as LX.Music.MusicInfo

const emptyLibrary = (): LX.List.ListData => ({ defaultList: [], loveList: [], userList: [] })

describe('relational music library', () => {
  beforeEach(() => {
    closeDb()
    initDatabase(':memory:')
  })

  afterEach(() => {
    closeDb()
  })

  test('persists playlists, duplicate tracks, order and list metadata without a JSON blob', () => {
    const db = getDb()
    const initial = {
      defaultList: [song('default-1')],
      loveList: [song('love-1'), song('love-1', 'Duplicate favorite')],
      userList: [
        {
          id: 'playlist-1',
          name: 'First',
          source: 'wy',
          sourceListId: 'source-1',
          icon: 'cloud-rain',
          img: 'https://example.com/cover.jpg',
          locationUpdateTime: 123,
          list: [song('track-1'), song('track-2')],
        },
        {
          id: 'playlist-2',
          name: 'Second',
          locationUpdateTime: null,
          list: [],
        },
      ],
    } as unknown as LX.List.ListData

    saveMusicLibrary(db, 'alice', emptyLibrary(), initial)
    expect(readMusicLibrary(db, 'alice')).toEqual(initial)
    expect(
      db.query<{ c: number }, [string]>('SELECT COUNT(*) c FROM user_settings WHERE user_name = ?').get('alice')?.c,
    ).toBe(0)
    const trackColumns = db
      .query<{ name: string }, []>('PRAGMA table_info(music_playlist_tracks)')
      .all()
      .map(column => column.name)
    expect(trackColumns).toContain('song_id')
    expect(trackColumns).not.toContain('data')
    const playlistColumns = db
      .query<{ name: string }, []>('PRAGMA table_info(music_playlists)')
      .all()
      .map(column => column.name)
    expect(playlistColumns).toContain('img')
    expect(playlistColumns).not.toContain('metadata')

    const updated: LX.List.ListData = {
      defaultList: [],
      loveList: [song('love-2')],
      userList: [
        {
          id: 'playlist-2',
          name: 'Second renamed',
          locationUpdateTime: 456,
          list: [song('track-2')],
        },
        {
          id: 'playlist-1',
          name: 'First',
          source: 'wy',
          sourceListId: 'source-1',
          icon: 'cloud-rain',
          locationUpdateTime: 123,
          list: [song('track-1')],
        },
      ],
    }
    saveMusicLibrary(db, 'alice', initial, updated)
    expect(readMusicLibrary(db, 'alice')).toEqual(updated)
    expect(db.query('SELECT * FROM music_playlists WHERE user_name = ? ORDER BY position').all('alice')).toHaveLength(2)
  })

  test('stores media favorites by kind and compare-and-swaps the ordered list', () => {
    const db = getDb()
    const first = [song('artist-1'), song('artist-2')]
    const next = [song('artist-2'), song('artist-3')]

    saveMediaLibraryItems(db, 'alice', 'artist', first)
    expect(readMediaLibraryItems(db, 'alice', 'artist')).toEqual(first)
    expect(readMediaLibraryItems(db, 'alice', 'album')).toEqual([])

    expect(compareAndSwapMediaLibraryItems(db, 'alice', 'artist', [song('stale')], next)).toBe(false)
    expect(readMediaLibraryItems(db, 'alice', 'artist')).toEqual(first)
    expect(compareAndSwapMediaLibraryItems(db, 'alice', 'artist', first, next)).toBe(true)
    expect(readMediaLibraryItems(db, 'alice', 'artist')).toEqual(next)
  })

  test('rolls back a partially failed legacy import and retries without deleting the source', () => {
    const db = getDb()
    const legacy = {
      defaultList: [song('first'), song('second')],
      loveList: [],
      userList: [],
    } as unknown as LX.List.ListData
    db.run('INSERT INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)', [
      'alice',
      'library_lists',
      JSON.stringify(legacy),
      Date.now(),
    ])
    db.run(`
      CREATE TRIGGER fail_second_track BEFORE INSERT ON music_playlist_tracks
      WHEN NEW.playlist_id = 'default' AND NEW.position = 1
      BEGIN
        SELECT RAISE(ABORT, 'simulated track insert failure');
      END;
    `)

    importLegacyMusicLibrary(db)

    expect(findRemainingLegacyMusicLibraryKeys(db)).toEqual([{ userName: 'alice', key: 'library_lists' }])
    expect(readMusicLibrary(db, 'alice')).toEqual(emptyLibrary())

    db.run('DROP TRIGGER fail_second_track')
    importLegacyMusicLibrary(db)

    expect(findRemainingLegacyMusicLibraryKeys(db)).toEqual([])
    expect(readMusicLibrary(db, 'alice')).toEqual(legacy)
  })

  test('preserves legacy JSON when relational rows came from later user writes', () => {
    const db = getDb()
    const userLibrary: LX.List.ListData = {
      defaultList: [song('written-after-failure')],
      loveList: [],
      userList: [],
    }
    saveMusicLibrary(db, 'alice', emptyLibrary(), userLibrary)
    const legacy = {
      defaultList: [song('legacy-only')],
      loveList: [],
      userList: [{ id: 'legacy-list', name: 'Legacy', list: [song('legacy-track')] }],
    } as unknown as LX.List.ListData
    db.run('INSERT INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)', [
      'alice',
      'library_lists',
      JSON.stringify(legacy),
      Date.now(),
    ])

    importLegacyMusicLibrary(db)

    expect(findRemainingLegacyMusicLibraryKeys(db)).toEqual([{ userName: 'alice', key: 'library_lists' }])
    expect(readMusicLibrary(db, 'alice')).toEqual(userLibrary)
  })

  test('preserves legacy media JSON when relational rows came from later user writes', () => {
    const db = getDb()
    const userArtists = [song('written-artist')]
    saveMediaLibraryItems(db, 'alice', 'artist', userArtists)
    const legacyArtists = [song('legacy-artist')]
    db.run('INSERT INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)', [
      'alice',
      'library_artists',
      JSON.stringify(legacyArtists),
      Date.now(),
    ])

    importLegacyMusicLibrary(db)

    expect(findRemainingLegacyMusicLibraryKeys(db)).toEqual([{ userName: 'alice', key: 'library_artists' }])
    expect(readMediaLibraryItems(db, 'alice', 'artist')).toEqual(userArtists)
  })
})
