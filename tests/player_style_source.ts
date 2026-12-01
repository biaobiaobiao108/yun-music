import { readFileSync } from 'node:fs'
import path from 'node:path'

const stylesDirectory = path.join(import.meta.dir, '../frontend/styles')

export const readPlayerStyleSource = () =>
  readFileSync(path.join(stylesDirectory, 'player.css'), 'utf8')
    .replace(/^@import "\.\/(player\/[^"]+\.css)";$/gm, (_, file: string) =>
      readFileSync(path.join(stylesDirectory, file), 'utf8'),
    )
    .replaceAll('\r\n', '\n')
