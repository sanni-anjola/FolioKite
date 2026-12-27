// Stage only app-owned copies. Never modify the system installation.
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  existsSync,
  rmSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const run = (name, ...args) => execFileSync(name, args, { encoding: 'utf8' }).trim()
const stage = fileURLToPath(new URL('../apps/desktop/src-tauri/engine/', import.meta.url))
const copy = (from, to = basename(from)) => copyFileSync(from, join(stage, to))
if (process.platform !== 'linux') {
  rmSync(stage, { recursive: true, force: true })
  mkdirSync(stage)
}
if (process.platform === 'darwin') {
  const brew = run('brew', '--prefix')
  const root = join(brew, 'opt', 'qpdf')
  const seen = new Set()
  function embed(path) {
    const name = basename(path)
    if (seen.has(name)) return
    seen.add(name)
    copy(path)
    const file = join(stage, name)
    chmodSync(file, 0o755)
    const changes = []
    if (name.endsWith('.dylib')) changes.push('-id', '@loader_path/' + name)
    for (const entry of run('otool', '-L', path).split('\n').slice(1)) {
      const dep = entry.trim().split(' (compatibility')[0]
      if (dep.startsWith('/usr/lib/') || dep.startsWith('/System/') || basename(dep) === name)
        continue
      const resolved = dep.startsWith('@rpath/')
        ? [
            join(dirname(path), basename(dep)),
            join(root, 'lib', basename(dep)),
            join(brew, 'opt/webp/lib', basename(dep)),
          ].find(existsSync)
        : dep
      if (!resolved) throw Error('Cannot resolve ' + dep)
      if (!resolved.startsWith(brew + '/')) throw Error('Unknown dynamic dependency ' + dep)
      embed(resolved)
      changes.push('-change', dep, '@loader_path/' + basename(dep))
    }
    if (changes.length) run('install_name_tool', ...changes, file)
    run('codesign', '--force', '--sign', '-', file)
  }
  embed(join(root, 'bin', 'qpdf'))
  const tess = join(brew, 'opt/tesseract')
  embed(join(tess, 'bin/tesseract'))
  mkdirSync(join(stage, 'tessdata'))
  for (const file of ['eng.traineddata', 'pdf.ttf'])
    copy(join(tess, 'share/tessdata', file), 'tessdata/' + file)
  for (const formula of [
    'tesseract',
    'leptonica',
    'libarchive',
    'libb2',
    'libpng',
    'libtiff',
    'openjpeg',
    'giflib',
    'webp',
    'xz',
    'zstd',
    'lz4',
  ]) {
    const dir = join(brew, 'opt', formula)
    if (!existsSync(dir)) continue
    for (const file of readdirSync(dir))
      if (/^(COPYING|LICENSE|NOTICE)/i.test(file)) copy(join(dir, file), formula + '-' + file)
  }
  const notice = readFileSync(
    join(brew, 'opt/leptonica/include/leptonica/allheaders.h'),
    'utf8',
  ).match(/^\s*\/\*[\s\S]*?\*\//)
  if (!notice?.[0].includes('Redistribution')) throw Error('Missing Leptonica notice')
  writeFileSync(join(stage, 'leptonica-notice.txt'), notice[0] + '\n')
  console.log(
    run(join(stage, 'tesseract'), '--list-langs', '--tessdata-dir', join(stage, 'tessdata')),
  )
  copy(join(root, 'LICENSE.txt'), 'qpdf-LICENSE.txt')
  copy(join(root, 'NOTICE.md'), 'qpdf-NOTICE.md')
  copy(join(brew, 'opt/jpeg-turbo/LICENSE.md'), 'jpeg-LICENSE.md')
  for (const formula of ['openssl@4', 'openssl@3']) {
    const license = join(brew, 'opt', formula, 'LICENSE.txt')
    if (existsSync(license)) copy(license, formula + '-LICENSE.txt')
  }
  console.log(run(join(stage, 'qpdf'), '--version'))
}
if (process.platform === 'win32') {
  const dir = process.env.QPDF_BIN || dirname(run('where.exe', 'qpdf.exe').split(/\r?\n/)[0])
  for (const file of readdirSync(dir))
    if (/^(qpdf\.exe|.*\.dll)$/i.test(file)) copy(join(dir, file))
  for (const file of ['LICENSE.txt', 'NOTICE.md']) {
    const path = join(dir, '..', file)
    if (existsSync(path)) copy(path)
  }
  console.log(run(join(stage, 'qpdf.exe'), '--version'))
}

// Keep OCR DLLs beside their executable and separate from qpdf's DLLs.
if (process.platform === 'win32') {
  const tess = process.env.TESSERACT_BIN || join(process.env.ProgramFiles, 'Tesseract-OCR')
  const target = join(stage, 'ocr')
  mkdirSync(join(target, 'tessdata'), { recursive: true })
  for (const f of readdirSync(tess, { withFileTypes: true })) {
    if (f.isFile() && /^(tesseract\.exe|.*\.dll|LICENSE.*|NOTICE.*|COPYING.*)$/i.test(f.name))
      copy(join(tess, f.name), join('ocr', f.name))
  }
  const docs = join(tess, 'doc')
  if (existsSync(docs))
    for (const f of readdirSync(docs))
      if (/^(LICENSE|NOTICE|COPYING)/i.test(f)) copy(join(docs, f), join('ocr', f))
  if (!readdirSync(target).some((f) => /^(LICENSE|COPYING)/i.test(f)))
    throw Error('Missing Tesseract license')
  for (const name of ['eng.traineddata', 'pdf.ttf'])
    copy(join(tess, 'tessdata', name), join('ocr', 'tessdata', name))
  const languages = run(
    join(target, 'tesseract.exe'),
    '--list-langs',
    '--tessdata-dir',
    join(target, 'tessdata'),
  )
  if (!/^eng\r?$/m.test(languages)) throw Error('English OCR data is missing')
}
const extension = process.platform === 'win32' ? '.exe' : ''
const qpdf = process.platform === 'linux' ? '/usr/bin/qpdf' : join(stage, 'qpdf' + extension)
const ocr =
  process.platform === 'linux'
    ? '/usr/bin/tesseract'
    : join(stage, process.platform === 'win32' ? 'ocr' : '', 'tesseract' + extension)
for (const [exe, min] of [
  [qpdf, 11],
  [ocr, 5],
]) {
  const version = run(exe, '--version').split(/\r?\n/)[0]
  if (!(Number(version.match(/(\d+)\./)?.[1]) >= min)) throw Error('Unsupported engine ' + version)
  console.log(version)
}
