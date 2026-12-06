import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { Database } from 'bun:sqlite'
import path from 'path'
import fs from 'fs'
import os from 'os'
import {
  closeDb,
  getDatabaseStorageStats,
  getDb,
  initDatabase,
  restoreDatabaseBackupCopy,
  vacuumDatabase,
} from '../src/database'
import { hashUserPassword, syncUsersToDatabase, verifyUserPassword } from '../src/user/data'
import {
  findRemainingLegacyMusicLibraryKeys,
  importLegacyMusicLibrary,
  readMediaLibraryItems,
  readMusicLibrary,
  readPlayHistory,
} from '../src/database/musicLibrary'
import { DATABASE_VERSION, runDatabaseMigrations } from '../src/database/migrations'

let testDbPath = ''
let testDataDir = ''

describe('Database (bun:sqlite) Structured Storage', () => {
  beforeEach(() => {
    testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yun-yin-database-test-'))
    ;(global as any).lx = {
      dataPath: testDataDir,
      config: {
        'list.addMusicLocationType': 'bottom',
        users: [{ name: 'testuser', password: 'pwd', 'list.addMusicLocationType': 'bottom' }],
      },
    }
    closeDb()
    testDbPath = path.join(testDataDir, 'yun-yin.db')
    initDatabase(testDbPath)
  })

  afterEach(() => {
    closeDb()
    if (testDataDir) fs.rmSync(testDataDir, { recursive: true, force: true })
    testDbPath = ''
    testDataDir = ''
  })

  it('should initialize tables with foreign keys and WAL mode', () => {
    const db = getDb()
    const journalMode = db.query('PRAGMA journal_mode;').get() as any
    expect(journalMode?.journal_mode.toLowerCase()).toBe('wal')
    const sessionSchema = db
      .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'user_sessions'")
      .get() as { sql?: string }
    expect(sessionSchema.sql).toContain('FOREIGN KEY (user_name) REFERENCES users(name)')
  })

  it('migrates legacy cache sizes across multiple pages', () => {
    const db = getDb()
    db.run('DROP TABLE cache_index')
    db.run(`CREATE TABLE cache_index (
      location TEXT NOT NULL, user_name TEXT NOT NULL, folder TEXT NOT NULL,
      song_id TEXT NOT NULL, quality TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (location, user_name, folder, song_id, quality)
    )`)
    const insert = db.prepare('INSERT INTO cache_index VALUES (?, ?, ?, ?, ?, ?, ?)')
    for (let index = 0; index < 600; index++) {
      insert.run(
        'root',
        'user',
        'cache',
        String(index),
        'flac',
        index === 300
          ? '{'
          : JSON.stringify({ size: index + 1, lyricSize: index + 2, name: `ÉCHO ${index}`, singer: 'Íris' }),
        0,
      )
    }
    insert.finalize()
    db.run('PRAGMA user_version = 3')
    closeDb()

    const migrated = initDatabase(testDbPath)
    const read = migrated.prepare<{ audio_size: number; lyric_size: number }, [string]>(
      'SELECT audio_size, lyric_size FROM cache_index WHERE song_id = ?',
    )
    expect(read.get('0')).toEqual({ audio_size: 1, lyric_size: 2 })
    expect(read.get('300')).toEqual({ audio_size: 0, lyric_size: 0 })
    expect(read.get('599')).toEqual({ audio_size: 600, lyric_size: 601 })
    expect(migrated.query('SELECT name_key, singer_key FROM cache_index WHERE song_id = ?').get('599')).toEqual({
      name_key: 'écho 599',
      singer_key: 'íris',
    })
    read.finalize()
  })

  it('upgrades version 6 while preserving existing play history', () => {
    const db = getDb()
    db.run("INSERT INTO user_settings VALUES ('alice', 'play_history', '[]', 1)")
    db.run('DROP TABLE play_history_events')
    db.run('PRAGMA user_version = 6')
    closeDb()
    const upgraded = initDatabase(testDbPath)
    expect(
      upgraded.query("SELECT value FROM user_settings WHERE user_name = 'alice' AND key = 'play_history'").get(),
    ).toBeNull()
    expect(
      upgraded.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'play_history_items'").get(),
    ).toBeTruthy()
    expect(
      upgraded.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'play_history_events'").get(),
    ).toBeTruthy()
  })

  it('accepts every supported legacy version, is idempotent, and rejects unknown versions', () => {
    for (const version of [3, 4, 5, 6, 7, 8]) {
      const db = getDb()
      db.run(`PRAGMA user_version = ${version}`)
      closeDb()
      const upgraded = initDatabase(testDbPath)
      expect(upgraded.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version).toBe(
        DATABASE_VERSION,
      )
      closeDb()
    }

    const initialized = initDatabase(testDbPath)
    expect(initialized.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version).toBe(
      DATABASE_VERSION,
    )
    initialized.run('PRAGMA user_version = 99')
    closeDb()
    expect(() => initDatabase(testDbPath)).toThrow('数据库版本不兼容')
  })

  it('should CRUD user records', async () => {
    const db = getDb()
    const now = Date.now()
    db.run(
      'INSERT OR REPLACE INTO users (name, password_hash, add_music_location_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ['alice', await hashUserPassword('secret'), 'top', now, now],
    )

    const user = db.query('SELECT name, password_hash FROM users WHERE name = ?').get('alice') as any

    expect(user).toBeDefined()
    expect(user?.name).toBe('alice')
    expect(user?.password_hash).not.toBe('secret')
    expect(await verifyUserPassword(user?.password_hash, 'secret')).toBe(true)
  })

  it('migrates version 8 music library JSON into ordered relational tables', () => {
    const db = getDb()
    const now = Date.now()
    const listData = {
      defaultList: [{ id: 'default-song', name: 'Default' }],
      loveList: [
        { id: 'favorite', name: 'Favorite' },
        { id: 'favorite', name: 'Duplicate' },
      ],
      userList: [
        {
          id: 'playlist-one',
          name: 'Playlist One',
          source: 'wy',
          sourceListId: 'source-list',
          icon: 'cloud-rain',
          img: 'https://example.com/cover.jpg',
          locationUpdateTime: 123,
          list: [{ id: 'track-a' }, { id: 'track-b' }],
        },
      ],
    }
    db.run('INSERT INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)', [
      'alice',
      'library_lists',
      JSON.stringify(listData),
      now,
    ])
    db.run('INSERT INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)', [
      'alice',
      'library_artists',
      JSON.stringify([{ id: 'artist-one', source: 'wy' }]),
      now,
    ])
    db.run('INSERT INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)', [
      'alice',
      'library_albums',
      JSON.stringify([{ id: 'album-one', source: 'tx' }]),
      now,
    ])
    db.run('DROP TABLE music_playlist_tracks')
    db.run('DROP TABLE music_playlists')
    db.run('DROP TABLE music_library_items')
    db.run('PRAGMA user_version = 8')
    closeDb()

    const upgraded = initDatabase(testDbPath)
    expect(upgraded.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version).toBe(
      DATABASE_VERSION,
    )
    expect(upgraded.query('SELECT * FROM user_settings WHERE user_name = ?').all('alice')).toEqual([])
    const lists = upgraded
      .query<{ user_name: string; playlist_id: string; position: number; track_id: string }, [string]>(
        'SELECT user_name, playlist_id, position, track_id FROM music_playlist_tracks WHERE user_name = ? ORDER BY playlist_id, position',
      )
      .all('alice')
    expect(lists).toHaveLength(5)
    expect(lists.filter(row => row.playlist_id === 'love').map(row => row.track_id)).toEqual(['favorite', 'favorite'])
    expect(readMusicLibrary(upgraded, 'alice')).toEqual(listData as unknown as LX.List.ListData)
    expect(readMediaLibraryItems(upgraded, 'alice', 'artist')).toEqual([
      { id: 'artist-one', source: 'wy' },
    ] as unknown as LX.Music.MusicInfo[])
    expect(readMediaLibraryItems(upgraded, 'alice', 'album')).toEqual([
      { id: 'album-one', source: 'tx' },
    ] as unknown as LX.Music.MusicInfo[])
  })

  it('migrates version 9 JSON rows into typed music columns', () => {
    const db = getDb()
    const now = Date.now()
    const track = {
      id: 'v9-track',
      name: 'V9 Track',
      singer: 'Singer',
      source: 'wy',
      interval: null,
      meta: { songId: 'v9-track', albumName: 'Album', qualitys: [], _qualitys: {} },
    }
    const listData = {
      defaultList: [track],
      loveList: [{ ...track, id: 'v9-favorite', meta: { ...track.meta, songId: 'v9-favorite' } }],
      userList: [
        {
          id: 'v9-list',
          name: 'V9 List',
          source: 'wy',
          sourceListId: 'source-v9',
          icon: 'cloud-rain',
          img: 'https://example.com/v9.jpg',
          locationUpdateTime: 9,
          list: [{ ...track, id: 'v9-list-track', meta: { ...track.meta, songId: 'v9-list-track' } }],
        },
      ],
    }
    db.run('DROP TABLE music_playlist_tracks')
    db.run('DROP TABLE music_playlists')
    db.run('DROP TABLE music_library_items')
    db.run(`CREATE TABLE music_playlists (
      user_name TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, source TEXT, source_list_id TEXT,
      icon TEXT, location_update_time INTEGER, position INTEGER NOT NULL, metadata TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_name, id)
    )`)
    db.run(`CREATE TABLE music_playlist_tracks (
      user_name TEXT NOT NULL, playlist_id TEXT NOT NULL, position INTEGER NOT NULL,
      track_id TEXT NOT NULL, data TEXT NOT NULL, added_at INTEGER NOT NULL,
      PRIMARY KEY (user_name, playlist_id, position)
    )`)
    db.run(`CREATE TABLE music_library_items (
      user_name TEXT NOT NULL, kind TEXT NOT NULL, position INTEGER NOT NULL,
      item_key TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_name, kind, position)
    )`)
    db.run('INSERT INTO music_playlists VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
      'alice',
      'v9-list',
      'V9 List',
      'wy',
      'source-v9',
      'cloud-rain',
      9,
      0,
      JSON.stringify({
        img: 'https://example.com/v9.jpg',
        locationUpdateTime: 9,
      }),
      now,
      now,
    ])
    const insertTrack = db.prepare(
      'INSERT INTO music_playlist_tracks (user_name, playlist_id, position, track_id, data, added_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    insertTrack.run('alice', 'default', 0, 'v9-track', JSON.stringify(listData.defaultList[0]), now)
    insertTrack.run('alice', 'love', 0, 'v9-favorite', JSON.stringify(listData.loveList[0]), now)
    insertTrack.run('alice', 'v9-list', 0, 'v9-list-track', JSON.stringify(listData.userList[0]!.list[0]), now)
    insertTrack.finalize()
    db.run('INSERT INTO music_library_items VALUES (?, ?, ?, ?, ?, ?)', [
      'alice',
      'artist',
      0,
      'wy:artist:v9-artist',
      JSON.stringify({ id: 'v9-artist', name: 'V9 Artist', source: 'wy' }),
      now,
    ])
    db.run('INSERT INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)', [
      'alice',
      'play_history',
      JSON.stringify([{ id: 'v9-recent', name: 'V9 Recent', source: 'wy', playedAt: 123 }]),
      777,
    ])
    db.run('PRAGMA user_version = 9')
    closeDb()

    const upgraded = initDatabase(testDbPath)
    expect(upgraded.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version).toBe(
      DATABASE_VERSION,
    )
    expect(readMusicLibrary(upgraded, 'alice')).toEqual(listData as unknown as LX.List.ListData)
    expect(readMediaLibraryItems(upgraded, 'alice', 'artist')).toEqual([
      { id: 'v9-artist', name: 'V9 Artist', source: 'wy' },
    ] as unknown as LX.Music.MusicInfo[])
    expect(readPlayHistory(upgraded, 'alice')).toEqual({
      items: [{ id: 'v9-recent', name: 'V9 Recent', source: 'wy', playedAt: 123 }],
      revision: 777,
    })
    expect(
      upgraded.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '_v9_music_%'").all(),
    ).toEqual([])
  })

  it('restores version 9 backups through the legacy music reader', () => {
    const sourcePath = path.join(testDataDir, 'v9-backup.db')
    const db = getDb()
    const now = Date.now()
    db.run('VACUUM INTO ?', [sourcePath])
    const source = new Database(sourcePath)
    for (const table of [
      'music_playlist_tracks',
      'music_playlists',
      'music_library_items',
      'play_history_items',
      'play_history_state',
    ])
      source.run(`DROP TABLE IF EXISTS "${table}"`)
    source.run(`CREATE TABLE music_playlists (
      user_name TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, source TEXT, source_list_id TEXT,
      icon TEXT, location_update_time INTEGER, position INTEGER NOT NULL, metadata TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_name, id)
    )`)
    source.run(`CREATE TABLE music_playlist_tracks (
      user_name TEXT NOT NULL, playlist_id TEXT NOT NULL, position INTEGER NOT NULL,
      track_id TEXT NOT NULL, data TEXT NOT NULL, added_at INTEGER NOT NULL,
      PRIMARY KEY (user_name, playlist_id, position)
    )`)
    source.run(`CREATE TABLE music_library_items (
      user_name TEXT NOT NULL, kind TEXT NOT NULL, position INTEGER NOT NULL,
      item_key TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_name, kind, position)
    )`)
    source.run('INSERT INTO music_playlists VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
      'testuser',
      'v9-backup-list',
      'V9 Backup',
      'wy',
      null,
      'music',
      12,
      0,
      JSON.stringify({ locationUpdateTime: 12 }),
      now,
      now,
    ])
    const track = {
      id: 'v9-backup-track',
      name: 'V9 Backup Track',
      singer: 'Singer',
      source: 'wy',
      interval: null,
      meta: { songId: 'v9-backup-track', albumName: 'Album', qualitys: [], _qualitys: {} },
    }
    source.run('INSERT INTO music_playlist_tracks VALUES (?, ?, ?, ?, ?, ?)', [
      'testuser',
      'love',
      0,
      'v9-backup-track',
      JSON.stringify(track),
      now,
    ])
    source.run('INSERT INTO music_library_items VALUES (?, ?, ?, ?, ?, ?)', [
      'testuser',
      'album',
      0,
      'wy:album:v9-backup-album',
      JSON.stringify({ id: 'v9-backup-album', name: 'V9 Backup Album', source: 'wy' }),
      now,
    ])
    source.run('INSERT INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)', [
      'testuser',
      'play_history',
      JSON.stringify([{ id: 'v9-backup-recent', name: 'Recent', source: 'wy', playedAt: 456 }]),
      999,
    ])
    source.run('PRAGMA user_version = 9')
    source.close()

    restoreDatabaseBackupCopy(sourcePath)
    expect(readMusicLibrary(getDb(), 'testuser')).toMatchObject({
      loveList: [track],
      userList: [{ id: 'v9-backup-list', name: 'V9 Backup', locationUpdateTime: 12, list: [] }],
    })
    expect(readMediaLibraryItems(getDb(), 'testuser', 'album')).toEqual([
      { id: 'v9-backup-album', name: 'V9 Backup Album', source: 'wy' },
    ] as unknown as LX.Music.MusicInfo[])
    expect(readPlayHistory(getDb(), 'testuser')).toEqual({
      items: [{ id: 'v9-backup-recent', name: 'Recent', source: 'wy', playedAt: 456 }],
      revision: 999,
    })
  })

  it('retries a legacy music library import left by an earlier failed migration', () => {
    const db = getDb()
    const now = Date.now()
    db.run('INSERT INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)', [
      'alice',
      'library_lists',
      '{invalid json',
      now,
    ])
    db.run('DROP TABLE music_playlist_tracks')
    db.run('DROP TABLE music_playlists')
    db.run('DROP TABLE music_library_items')
    db.run('PRAGMA user_version = 8')
    closeDb()

    const failed = initDatabase(testDbPath)
    expect(
      failed.query("SELECT value FROM user_settings WHERE user_name = 'alice' AND key = 'library_lists'").get(),
    ).toEqual({ value: '{invalid json' })
    expect(readMusicLibrary(failed, 'alice')).toEqual({ defaultList: [], loveList: [], userList: [] })

    const listData = { defaultList: [{ id: 'retry-default' }], loveList: [], userList: [] }
    failed.run("UPDATE user_settings SET value = ? WHERE user_name = 'alice' AND key = 'library_lists'", [
      JSON.stringify(listData),
    ])
    closeDb()

    const retried = initDatabase(testDbPath)
    expect(
      retried.query("SELECT value FROM user_settings WHERE user_name = 'alice' AND key = 'library_lists'").get(),
    ).toBeNull()
    expect(readMusicLibrary(retried, 'alice')).toEqual(listData as unknown as LX.List.ListData)
  })

  it('restores version 8 backups by importing their legacy music library JSON', () => {
    const sourcePath = path.join(testDataDir, 'v8-backup.db')
    const db = getDb()
    const now = Date.now()
    db.run('INSERT INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)', [
      'testuser',
      'library_lists',
      JSON.stringify({
        defaultList: [{ id: 'restored-default' }],
        loveList: [{ id: 'restored-love' }],
        userList: [{ id: 'restored-list', name: 'Restored', locationUpdateTime: 1, list: [{ id: 'restored-track' }] }],
      }),
      now,
    ])
    db.run('INSERT INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)', [
      'testuser',
      'library_artists',
      JSON.stringify([{ id: 'restored-artist' }]),
      now,
    ])
    db.run('INSERT INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)', [
      'testuser',
      'library_albums',
      JSON.stringify([{ id: 'restored-album' }]),
      now,
    ])
    db.run('VACUUM INTO ?', [sourcePath])

    const source = new Database(sourcePath)
    source.run('DROP TABLE music_playlist_tracks')
    source.run('DROP TABLE music_playlists')
    source.run('DROP TABLE music_library_items')
    source.run('PRAGMA user_version = 8')
    source.close()

    restoreDatabaseBackupCopy(sourcePath)
    expect(readMusicLibrary(getDb(), 'testuser')).toEqual({
      defaultList: [{ id: 'restored-default' }],
      loveList: [{ id: 'restored-love' }],
      userList: [
        {
          id: 'restored-list',
          name: 'Restored',
          locationUpdateTime: 1,
          list: [{ id: 'restored-track' }],
        },
      ],
    } as LX.List.ListData)
    expect(readMediaLibraryItems(getDb(), 'testuser', 'artist')).toEqual([
      { id: 'restored-artist' },
    ] as unknown as LX.Music.MusicInfo[])
    expect(readMediaLibraryItems(getDb(), 'testuser', 'album')).toEqual([
      { id: 'restored-album' },
    ] as unknown as LX.Music.MusicInfo[])
    expect(
      getDb()
        .query<{ c: number }, [string]>(
          "SELECT COUNT(*) c FROM user_settings WHERE user_name = ? AND key IN ('library_lists', 'library_artists', 'library_albums')",
        )
        .get('testuser')?.c,
    ).toBe(0)
  })

  it('restores a large version 8 playlist while preserving order and duplicate songs', () => {
    const sourcePath = path.join(testDataDir, 'v8-large-backup.db')
    const db = getDb()
    const now = Date.now()
    const largeTracks = Array.from({ length: 1500 }, (_, index) => ({
      id: `track-${index % 300}`,
      name: `Track ${index}`,
      singer: 'Singer',
      source: 'wy',
    }))
    const listData = {
      defaultList: largeTracks.slice(0, 700),
      loveList: [largeTracks[0], largeTracks[0], ...largeTracks.slice(700, 900)],
      userList: [
        {
          id: 'large-list',
          name: 'Large List',
          source: 'wy',
          sourceListId: 'large-source',
          locationUpdateTime: 1,
          list: largeTracks.slice(900),
        },
        {
          id: 'duplicate-list',
          name: 'Duplicate List',
          list: [largeTracks[0], largeTracks[1], largeTracks[0]],
        },
      ],
    }
    db.run('INSERT INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)', [
      'testuser',
      'library_lists',
      JSON.stringify(listData),
      now,
    ])
    db.run('VACUUM INTO ?', [sourcePath])

    const source = new Database(sourcePath)
    source.run('DROP TABLE music_playlist_tracks')
    source.run('DROP TABLE music_playlists')
    source.run('DROP TABLE music_library_items')
    source.run('PRAGMA user_version = 8')
    source.close()

    restoreDatabaseBackupCopy(sourcePath)

    const restored = readMusicLibrary(getDb(), 'testuser')
    expect(restored).toEqual(listData as unknown as LX.List.ListData)
    expect(restored.defaultList).toHaveLength(700)
    expect(restored.loveList.slice(0, 2).map(track => track.id)).toEqual(['track-0', 'track-0'])
    expect(restored.userList[0]?.list.map(track => track.name)).toEqual(largeTracks.slice(900).map(track => track.name))
    expect(
      getDb()
        .query<{ c: number }, [string]>(
          "SELECT COUNT(*) c FROM user_settings WHERE user_name = ? AND key = 'library_lists'",
        )
        .get('testuser')?.c,
    ).toBe(0)
  })

  it('commits migration content and the schema version atomically', () => {
    const db = getDb()
    db.run('CREATE TABLE atomic_migration_probe (value TEXT NOT NULL)')
    db.run('PRAGMA user_version = 9')

    expect(() =>
      runDatabaseMigrations(db, 9, [
        {
          version: 10,
          name: 'simulated failure',
          run: database => {
            database.run("INSERT INTO atomic_migration_probe (value) VALUES ('written')")
            database.run('PRAGMA user_version = 10')
            throw new Error('simulated migration failure')
          },
        },
      ]),
    ).toThrow('simulated migration failure')

    expect(db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version).toBe(9)
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) c FROM atomic_migration_probe').get()?.c).toBe(0)
  })

  it('rolls back the relational import and schema version together when v9 fails after importing', () => {
    const db = getDb()
    const legacy = {
      defaultList: [{ id: 'atomic-legacy-track', name: 'Atomic Legacy' }],
      loveList: [],
      userList: [],
    }
    db.run('INSERT INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)', [
      'alice',
      'library_lists',
      JSON.stringify(legacy),
      Date.now(),
    ])
    db.run('PRAGMA user_version = 8')

    expect(() =>
      runDatabaseMigrations(db, 8, [
        {
          version: 9,
          name: 'relational music library',
          run: database => {
            importLegacyMusicLibrary(database)
            throw new Error('simulated post-import failure')
          },
        },
      ]),
    ).toThrow('simulated post-import failure')

    expect(db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version).toBe(8)
    expect(readMusicLibrary(db, 'alice')).toEqual({ defaultList: [], loveList: [], userList: [] })
    expect(findRemainingLegacyMusicLibraryKeys(db)).toEqual([{ userName: 'alice', key: 'library_lists' }])
  })

  it('does not create snapshot history tables or per-user snapshot settings', () => {
    const db = getDb()
    expect(
      db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('snapshots', 'snapshot_meta')").all(),
    ).toEqual([])
    expect(
      db
        .query('PRAGMA table_info(users)')
        .all()
        .map((column: any) => column.name),
    ).not.toContain('max_snapshot_num')
  })

  it('refreshes Web user metadata without persisting passwords', async () => {
    const db = getDb()
    const users = [{ name: 'paired_user', password: 'secret', dataPath: path.join(testDataDir, 'paired_user') }]
    await syncUsersToDatabase(users)
    db.run('UPDATE users SET created_at = 123 WHERE name = ?', ['paired_user'])

    await syncUsersToDatabase([
      ...users,
      { name: 'new_user', password: 'another', dataPath: path.join(testDataDir, 'new_user') },
    ])
    await syncUsersToDatabase(users)

    const persisted = db.query('SELECT created_at, password_hash FROM users WHERE name = ?').get('paired_user') as any
    expect(persisted?.created_at).toBe(123)
    expect(persisted?.password_hash).not.toBe('secret')
    expect(await verifyUserPassword(persisted?.password_hash, 'secret')).toBe(true)
    expect(db.query('SELECT name FROM users WHERE name = ?').get('new_user')).toEqual({ name: 'new_user' })
    expect(
      db
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('devices', 'device_snapshot_state')")
        .all(),
    ).toEqual([])
  })

  it('should store and query user_settings and cache_index', () => {
    const db = getDb()
    const now = Date.now()

    db.run('INSERT OR REPLACE INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)', [
      'alice',
      'theme',
      JSON.stringify({ dark: true }),
      now,
    ])

    const setting = db
      .query('SELECT value FROM user_settings WHERE user_name = ? AND key = ?')
      .get('alice', 'theme') as any

    expect(setting).toBeDefined()
    expect(JSON.parse(setting.value)).toEqual({ dark: true })

    const cacheItem = { id: 'song_123', name: 'Test Song', singer: 'Singer', quality: '320k' }
    db.run(
      'INSERT OR REPLACE INTO cache_index (location, user_name, folder, song_id, quality, data, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ['root', 'alice', 'cache', 'song_123', '320k', JSON.stringify(cacheItem), now],
    )

    const cacheRow = db
      .query(
        'SELECT data FROM cache_index WHERE location = ? AND user_name = ? AND folder = ? AND song_id = ? AND quality = ?',
      )
      .get('root', 'alice', 'cache', 'song_123', '320k') as any

    expect(cacheRow).toBeDefined()
    expect(JSON.parse(cacheRow.data)).toEqual(cacheItem)
  })

  it('backfills cache query columns and rebuilds FTS from a version 10 cache index', () => {
    closeDb()
    const legacyPath = path.join(testDataDir, 'cache-index-v10.db')
    const legacy = new Database(legacyPath, { create: true })
    legacy.run(`
      CREATE TABLE cache_index (
        location TEXT NOT NULL,
        user_name TEXT NOT NULL,
        folder TEXT NOT NULL,
        song_id TEXT NOT NULL,
        quality TEXT NOT NULL,
        data TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        audio_size INTEGER NOT NULL DEFAULT 0,
        lyric_size INTEGER NOT NULL DEFAULT 0,
        name_key TEXT NOT NULL DEFAULT '',
        singer_key TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (location, user_name, folder, song_id, quality)
      )
    `)
    legacy.run(
      'INSERT INTO cache_index (location, user_name, folder, song_id, quality, data, updated_at, audio_size, name_key, singer_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        'root',
        'alice',
        'music',
        'legacy-song',
        'flac',
        JSON.stringify({
          id: 'legacy-song',
          name: '旧日晴天',
          singer: '测试歌手',
          albumName: '旧日专辑',
          source: 'wy',
          quality: 'flac',
          filename: 'album/old-sunny.flac',
          folder: 'music',
          mtime: 1234,
          size: 10,
          ext: 'flac',
        }),
        Date.now(),
        10,
        '旧日晴天',
        '测试歌手',
      ],
    )
    legacy.run('PRAGMA user_version = 10')
    legacy.close()

    const upgraded = initDatabase(legacyPath)
    const columns = new Set(
      upgraded
        .query<{ name: string }, []>('PRAGMA table_info(cache_index)')
        .all()
        .map(column => column.name),
    )
    expect(columns).toContain('filename')
    expect(columns).toContain('album_key')
    expect(columns).toContain('mtime_ms')
    expect(
      upgraded
        .query<{ filename: string; album_key: string; mtime_ms: number }, [string]>(
          'SELECT filename, album_key, mtime_ms FROM cache_index WHERE song_id = ?',
        )
        .get('legacy-song'),
    ).toEqual({ filename: 'album/old-sunny.flac', album_key: '旧日专辑', mtime_ms: 1234 })
    expect(
      upgraded
        .query<{ count: number }, []>(
          'SELECT COUNT(*) AS count FROM cache_index_fts WHERE cache_index_fts MATCH \'"旧日晴"\'',
        )
        .get()!.count,
    ).toBe(1)
  })

  it('should report SQLite storage usage and compact free pages on demand', () => {
    const db = getDb()
    const payload = 'x'.repeat(128 * 1024)
    const now = Date.now()
    db.run('INSERT OR REPLACE INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)', [
      'testuser',
      'large_setting',
      payload,
      now,
    ])
    const beforeDelete = getDatabaseStorageStats()
    db.run('DELETE FROM user_settings WHERE user_name = ? AND key = ?', ['testuser', 'large_setting'])
    const result = vacuumDatabase()

    expect(beforeDelete.totalBytes).toBeGreaterThan(0)
    expect(result.after.totalBytes).toBeGreaterThan(0)
    expect(result.after.freeBytes).toBeLessThanOrEqual(result.before.freeBytes)
    expect(result.reclaimedBytes).toBeGreaterThanOrEqual(0)
  })
})
