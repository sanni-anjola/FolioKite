import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function notices() {
  const lines = [
    'FolioKite third-party components',
    'Review this platform inventory before redistribution.',
  ]
  const seen = new Set()
  function collect(root, label, match = /^(?:copying|licen[cs]e|notice)(?:[._-]|$)/i) {
    for (const f of readdirSync(root, { withFileTypes: true })) {
      if (!f.isFile() || !match.test(f.name)) continue
      const content = readFileSync(join(root, f.name), 'utf8').trim()
      if (!content || content.includes('\0')) continue
      const heading = label + ' / ' + f.name
      if (seen.has(content)) continue
      seen.add(content)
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
    const engine = 'apps/desktop/src-tauri/engine'
    collect(engine, 'PDF and OCR engines', /licen[cs]e|copying|notice/i)
    if (process.platform === 'win32') collect(join(engine, 'ocr'), 'Tesseract')
  } else
    lines.push(
      'System dependencies include qpdf, WebKitGTK and Tesseract. See /usr/share/doc for installed notices.',
    )
  const target = execFileSync('rustc', ['-vV'], { encoding: 'utf8' })
    .match(/^host: (.+)$/m)[1]
    .trim()
  const meta = JSON.parse(
    execFileSync(
      'cargo',
      ['metadata', '--locked', '--offline', '--format-version', '1', '--filter-platform', target],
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
