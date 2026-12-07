import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { closeDb, getDb, initDatabase } from '../src/database'
import { indexManager, type CacheItem } from '../src/server/cacheIndex'

const item = (overrides: Partial<CacheItem> & Pick<CacheItem, 'id' | 'filename'>): CacheItem => ({
  name: '默认歌曲',
  singer: '默认歌手',
  albumName: '',
  source: 'wy',
  quality: 'flac',
  folder: 'music',
  mtime: 1,
  size: 10,
  ext: 'flac',
  ...overrides,
})

describe('cache query index', () => {
  beforeEach(() => {
    closeDb()
    initDatabase(':memory:')
  })

  afterEach(() => {
    closeDb()
  })

  it('pages both folders and searches Chinese substrings through FTS', () => {
    indexManager.update(
      'alice',
      item({ id: 'song-1', filename: 'album/晴天.flac', name: '晴天', singer: '周杰伦', albumName: '叶惠美' }),
      'music',
      'root',
    )
    indexManager.update(
      'alice',
      item({
        id: 'song-2',
        filename: 'cache/夜曲.flac',
        name: '夜曲',
        singer: '周杰伦',
        folder: 'cache',
      }),
      'cache',
      'root',
    )
    indexManager.update(
      'alice',
      item({ id: 'song-3', filename: 'album/Rain.mp3', name: 'Rain', singer: 'Other', quality: '320k' }),
      'music',
      'root',
    )

    const all = indexManager.getPage(['alice'], {
      folder: 'all',
      page: 0,
      pageSize: 2,
      query: '',
      sort: 'default',
    })
    expect(all.total).toBe(3)
    expect(all.counts).toEqual({ all: 3, cache: 1, music: 2 })
    expect(all.data).toHaveLength(2)
    expect(all.revision).toBe(3)

    const search = indexManager.getPage(['alice'], {
      folder: 'all',
      page: 0,
      pageSize: 100,
      query: '晴天',
      sort: 'default',
    })
    expect(search.filtered).toBe(1)
    expect(search.data[0]?.name).toBe('晴天')

    const albumSearch = indexManager.getPage(['alice'], {
      folder: 'all',
      page: 0,
      pageSize: 100,
      query: '叶惠美',
      sort: 'default',
    })
    expect(albumSearch.filtered).toBe(1)
    expect(albumSearch.data[0]?.name).toBe('晴天')

    indexManager.remove('alice', 'song-3', 'music', '320k', 'root')
    const afterRemove = indexManager.getPage(['alice'], {
      folder: 'all',
      page: 0,
      pageSize: 100,
      query: '',
      sort: 'default',
    })
    expect(afterRemove.counts).toEqual({ all: 2, cache: 1, music: 1 })
    expect(afterRemove.total).toBe(2)
  })

  it('finds filenames exactly and increments revision on index writes', () => {
    indexManager.update('alice', item({ id: 'song-1', filename: 'album/one.flac', name: 'One' }), 'music', 'root')
    expect(indexManager.getRevision(['alice'])).toBe(1)
    expect(indexManager.findByFilename('alice', 'album/one.flac', 'music', 'root')?.id).toBe('song-1')

    indexManager.update(
      'alice',
      item({ id: 'song-1', filename: 'album/one.flac', name: 'One', lastPlayedAt: 10 }),
      'music',
      'root',
    )
    expect(indexManager.getRevision(['alice'])).toBe(2)
    expect(getDb().query<{ count: number }, []>('SELECT COUNT(*) AS count FROM cache_index_fts').get()?.count).toBe(1)
  })

  it('falls back to indexed substring matching for one and two character queries', () => {
    indexManager.update(
      'alice',
      item({ id: 'song-1', filename: 'album/晴天.flac', name: '晴天', singer: '周杰伦' }),
      'music',
      'root',
    )

    for (const query of ['晴', '晴天']) {
      const result = indexManager.getPage(['alice'], {
        folder: 'all',
        page: 0,
        pageSize: 100,
        query,
        sort: 'default',
      })
      expect(result.filtered).toBe(1)
      expect(result.data[0]?.name).toBe('晴天')
    }
  })

  it('treats punctuation in a trigram query as text instead of FTS syntax', () => {
    indexManager.update(
      'alice',
      item({ id: 'song-1', filename: 'album/100% Love.flac', name: '100% Love', singer: 'Singer' }),
      'music',
      'root',
    )

    const result = indexManager.getPage(['alice'], {
      folder: 'all',
      page: 0,
      pageSize: 100,
      query: '100%',
      sort: 'default',
    })
    expect(result.filtered).toBe(1)
    expect(result.data[0]?.name).toBe('100% Love')
  })

  it('counts Unicode code points when routing short queries to substring matching', () => {
    indexManager.update('alice', item({ id: 'song-1', filename: 'A𠮷.flac', name: 'A𠮷' }), 'music', 'root')

    expect(indexManager.getPage(['alice'], { folder: 'all', page: 0, query: 'A𠮷', sort: 'default' }).filtered).toBe(1)
  })
})
