import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const FILE = 'apps/desktop/src-tauri/THIRD-PARTY-NOTICES.txt'

export function notices() {
  const lines = [
    'FolioKite third-party components',
    'FolioKite includes the software below. Each component belongs to its authors and keeps its own license.',
  ]
  const seen = new Map()
  function collect(root, label, match = /^(?:copying|licen[cs]e|notice)(?:[._-]|$)/i) {
    for (const f of readdirSync(root, { withFileTypes: true })) {
      if (!f.isFile() || !match.test(f.name)) continue
      const content = readFileSync(join(root, f.name), 'utf8').trim()
      if (!content || content.includes('\0')) continue
      const heading = label + ' / ' + f.name
      // Name every component, even when its text already appears above.
      if (seen.has(content)) {
        lines.push(heading, 'Same text as ' + seen.get(content))
        continue
      }
      seen.set(content, heading)
      lines.push(heading, content)
    }
  }
  for (const [root, names] of [
    ['apps/desktop', ['react', 'react-dom', 'pdf-lib', '@tauri-apps/api']],
    ['packages/client', ['pdfjs-dist']],
    ['packages/ui', ['lucide-react', '@fontsource-variable/dm-sans']],
  ]) {
    for (const name of names) {
      const path = join(root, 'node_modules', name)
      lines.push(name + ' ' + JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')).version)
      collect(path, name)
      if (name === 'pdfjs-dist')
        for (const sub of ['iccs', 'standard_fonts', 'cmaps', 'wasm'])
          collect(join(path, sub), name + '/' + sub)
    }
  }
  if (process.platform !== 'linux') {
    const root = 'apps/desktop/src-tauri/engine/licenses'
    const names = readdirSync(root)
    for (const name of ['qpdf', 'tesseract', 'leptonica'])
      if (!names.includes(name)) throw Error('Missing license text for ' + name)
    lines.push(
      'PDF and OCR engines',
      'FolioKite runs qpdf and Tesseract as separate programs, with the libraries they load. Some of these libraries use the GNU GPL or LGPL. The link beside each one shows where to get its source code. For Windows libraries, source packages are also at https://repo.msys2.org/mingw/sources/.',
    )
    for (const name of names) {
      lines.push(name + ' · ' + readFileSync(join(root, name, 'SOURCE'), 'utf8').trim())
      collect(join(root, name), name, /^(?!SOURCE$)/)
    }
  } else
    lines.push(
      'FolioKite uses the qpdf, WebKitGTK and Tesseract packages of your Linux system. Their notices are in /usr/share/doc.',
    )
  if (process.platform === 'linux') {
    const dir = 'apps/desktop/src-tauri/engine/licenses/signatures'
    lines.push('Digital signatures · https://pypi.org/project/pyHanko/')
    collect(dir, 'signatures', /^(?!SOURCE$)/)
  }
  const target = execFileSync('rustc', ['-vV'], { encoding: 'utf8' })
    .match(/^host: (.+)$/m)[1]
    .trim()
  const meta = JSON.parse(
    execFileSync(
      'cargo',
      ['metadata', '--locked', '--format-version', '1', '--filter-platform', target],
      { encoding: 'utf8', maxBuffer: 32 << 20 },
    ),
  )
  lines.push('Rust package inventory including build dependencies')
  for (const pkg of meta.packages.filter((p) => p.source?.startsWith('registry+'))) {
    const label = pkg.name + ' ' + pkg.version
    lines.push(label + ' · ' + (pkg.license ?? 'See package license'))
    collect(dirname(pkg.manifest_path), label)
  }
  return lines.join('\n\n') + '\n'
}
