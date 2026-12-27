// Stage the native engines, then build the app for the oldest macOS version
// those engines support. Homebrew binaries only run on the macOS version they
// were built for or newer, so a lower number would promise too much.
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

const shell = process.platform === 'win32'
const run = (exe, ...args) => execFileSync(exe, args, { stdio: 'inherit', shell })
execFileSync(process.execPath, ['scripts/engine.mjs'], { stdio: 'inherit' })

const args = ['--filter', '@foliokite/desktop', 'tauri', 'build']
if (process.platform === 'darwin') {
  const stage = 'apps/desktop/src-tauri/engine'
  const newest = (a, b) => (a.localeCompare(b, undefined, { numeric: true }) < 0 ? b : a)
  const minimum = readdirSync(stage)
    .filter((file) => file.endsWith('.dylib') || ['qpdf', 'tesseract'].includes(file))
    .map((file) => {
      const info = execFileSync('vtool', ['-show-build', join(stage, file)], { encoding: 'utf8' })
      const version = info.match(/^\s*(?:minos|version) ([\d.]+)$/m)?.[1]
      if (!version) throw Error('Cannot read the minimum macOS version of ' + file)
      return version
    })
    .reduce(newest)
  console.log('Minimum macOS version: ' + minimum)
  args.push('--config', JSON.stringify({ bundle: { macOS: { minimumSystemVersion: minimum } } }))
}
run('pnpm', ...args)
