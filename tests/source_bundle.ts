import fs from 'node:fs'
import path from 'node:path'

const root = path.join(import.meta.dir, '..')
const playerViewModules = [
  'search_views.tsx',
  'collection_views.tsx',
  'immersive_lyrics_view.tsx',
  'immersive_rhythm_lyrics.tsx',
  'player_dialogs.tsx',
].map(file => `frontend/player/src/react/${file}`)
const playerComponentModules = ['controls', 'meta', 'overlays', 'song_list'].map(
  file => `frontend/player/src/react/components/${file}.tsx`,
)
const heavyViewModules = [
  'frontend/player/src/react/heavy_views/parsers.ts',
  ...['playlist_detail', 'song_list', 'leaderboard', 'local_music'].map(
    file => `frontend/player/src/react/heavy_views/${file}.tsx`,
  ),
]

const readFiles = (files: string[]) =>
  files
    .map(file => fs.readFileSync(path.join(root, file), 'utf8'))
    .join('\n')
    .replaceAll('\r\n', '\n')

/** Read a source path, expanding the split component and view bundles when tests refer to the old module names. */
export const readSource = (file: string): string => {
  if (file === 'frontend/player/src/react/components.tsx') return readFiles(playerComponentModules)
  if (file === 'frontend/player/src/react/heavy_views.tsx') return readFiles(heavyViewModules)
  const source = readFiles([file])
  if (file !== 'frontend/player/src/react/views.tsx') return source
  return `${source}\n${readFiles(playerViewModules)}`
}
