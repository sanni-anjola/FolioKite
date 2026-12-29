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
  realpathSync,
  rmSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FILE, notices } from './notices.mjs'
import { licenses, needed } from './windows.mjs'

// Test staged Windows engines without the originals on PATH, so a library that
// was left out cannot be found by accident.
const env =
  process.platform === 'win32'
    ? { ...withoutPath(process.env), PATH: join(process.env.SystemRoot, 'System32') }
    : process.env
function withoutPath(vars) {
  return Object.fromEntries(Object.entries(vars).filter(([name]) => name.toUpperCase() !== 'PATH'))
}
const run = (name, ...args) => execFileSync(name, args, { encoding: 'utf8' }).trim()
const test = (name, ...args) => execFileSync(name, args, { encoding: 'utf8', env }).trim()
const stage = fileURLToPath(new URL('../apps/desktop/src-tauri/engine/', import.meta.url))
const py = join(
  'scripts',
  'signatures',
  '.venv',
  process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
)
if (!existsSync(py)) throw Error('Run pnpm setup:signatures before staging the desktop engines.')
const copy = (from, to = basename(from)) => copyFileSync(from, join(stage, to))
// One folder of license texts per component, with a link to its source code.
function license(component, source, texts) {
  const dir = join(stage, 'licenses', component)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SOURCE'), source + '\n')
  for (const [name, text] of texts) writeFileSync(join(dir, name), text)
}
if (process.platform !== 'linux') {
  rmSync(stage, { recursive: true, force: true })
  mkdirSync(stage)
}
if (process.platform === 'darwin') {
  const brew = run('brew', '--prefix')
  const root = join(brew, 'opt', 'qpdf')
  const seen = new Set()
  const formulas = new Map()
  function embed(path) {
    const name = basename(path)
    if (seen.has(name)) return
    seen.add(name)
    const keg = realpathSync(path).match(/^(.*\/Cellar\/([^/]+)\/[^/]+)\//)
    if (!keg) throw Error('Unknown origin of ' + path)
    formulas.set(keg[2], keg[1])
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
  const missing = []
  for (const [formula, keg] of formulas) {
    const texts = readdirSync(keg)
      .filter((file) => /^(COPYING|LICEN[CS]E|NOTICE)/i.test(file))
      .map((file) => [file, readFileSync(join(keg, file), 'utf8')])
    if (formula === 'leptonica') {
      const header = readFileSync(join(keg, 'include/leptonica/allheaders.h'), 'utf8')
      const notice = header.match(/^\s*\/\*[\s\S]*?\*\//)?.[0]
      if (notice?.includes('Redistribution')) texts.push(['LICENSE', notice + '\n'])
    }
    if (!texts.length) missing.push(formula)
    license(formula, 'https://formulae.brew.sh/formula/' + formula, texts)
  }
  if (missing.length) throw Error('No license text for ' + missing.join(', '))
  console.log(
    run(join(stage, 'tesseract'), '--list-langs', '--tessdata-dir', join(stage, 'tessdata')),
  )
  console.log(run(join(stage, 'qpdf'), '--version'))
}
if (process.platform === 'win32') {
  const qpdf = process.env.QPDF_BIN || dirname(run('where.exe', 'qpdf.exe').split(/\r?\n/)[0])
  const tess = process.env.TESSERACT_BIN || join(process.env.ProgramFiles, 'Tesseract-OCR')
  mkdirSync(join(stage, 'ocr/tessdata'), { recursive: true })
  const bundled = new Set()
  // Keep OCR DLLs beside their executable and separate from qpdf's DLLs.
  for (const [dir, exe, to] of [
    [qpdf, 'qpdf.exe', ''],
    [tess, 'tesseract.exe', 'ocr'],
  ])
    for (const file of needed(dir, exe)) {
      copy(join(dir, file), join(to, file))
      bundled.add(file)
    }
  for (const [component, { dir, source }] of licenses(bundled))
    license(
      component,
      source,
      readdirSync(dir).map((file) => [file, readFileSync(join(dir, file), 'utf8')]),
    )
  for (const name of ['eng.traineddata', 'pdf.ttf'])
    copy(join(tess, 'tessdata', name), join('ocr/tessdata', name))
  console.log('Bundled ' + [...bundled].sort().join(', '))
  const languages = test(
    join(stage, 'ocr/tesseract.exe'),
    '--list-langs',
    '--tessdata-dir',
    join(stage, 'ocr/tessdata'),
  )
  if (!/^eng\r?$/m.test(languages)) throw Error('English OCR data is missing')
}
const extension = process.platform === 'win32' ? '.exe' : ''
const qpdf = process.platform === 'linux' ? '/usr/bin/qpdf' : join(stage, 'qpdf' + extension)
const ocr =
  process.platform === 'linux'
    ? '/usr/bin/tesseract'
    : join(stage, process.platform === 'win32' ? 'ocr' : '', 'tesseract' + extension)
for (const [exe, min, minor] of [
  [qpdf, 11, 7],
  [ocr, 5, 0],
]) {
  const version = test(exe, '--version').split(/\r?\n/)[0]
  const match = version.match(/(\d+)\.(\d+)/)
  if (!match || Number(match[1]) < min || (Number(match[1]) === min && Number(match[2]) < minor))
    throw Error('Unsupported engine ' + version)
  console.log(version)
}
execFileSync(py, ['scripts/signatures/build.py'], { stdio: 'inherit' })
// Written once here, then shipped inside the app and beside each installer.
writeFileSync(FILE, notices())
