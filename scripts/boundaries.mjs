import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

for (const root of ['packages/ui/src', 'packages/client/src']) {
  for (const file of readdirSync(root, { recursive: true })) {
    if (
      /\.tsx?$/.test(file) &&
      /@tauri-apps\/|__TAURI/.test(readFileSync(join(root, file), 'utf8'))
    )
      throw Error('Move desktop integration into the desktop adapter in ' + file)
  }
}
