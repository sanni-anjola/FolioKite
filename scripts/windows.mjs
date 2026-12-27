// The Windows engines come from upstream builds that ship with few or no
// license files. Bundle only the libraries each engine loads, and match every
// one to a license text in licenses/windows.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const msys = (name) => 'https://packages.msys2.org/base/mingw-w64-' + name
export const components = [
  ['qpdf', /^qpdf(\.exe|\d+\.dll)$/, 'https://github.com/qpdf/qpdf'],
  [
    'tesseract',
    /^(tesseract\.exe|libtesseract-\d+\.dll)$/,
    'https://github.com/tesseract-ocr/tesseract',
  ],
  ['leptonica', /^libleptonica-\d+\.dll$/, 'https://github.com/DanBloomberg/leptonica'],
  ['brotli', /^libbrotli(common|dec)\.dll$/, msys('brotli')],
  ['bzip2', /^libbz2-\d+\.dll$/, msys('bzip2')],
  ['curl', /^libcurl-\d+\.dll$/, msys('curl')],
  ['expat', /^libexpat-\d+\.dll$/, msys('expat')],
  ['gcc-libs', /^lib(gcc_s_seh-\d+|stdc\+\+-\d+|gomp-\d+)\.dll$/, msys('gcc')],
  ['gettext', /^libintl-\d+\.dll$/, msys('gettext')],
  ['giflib', /^libgif-\d+\.dll$/, msys('giflib')],
  ['jbigkit', /^libjbig-\d+\.dll$/, msys('jbigkit')],
  ['lerc', /^liblerc\.dll$/, msys('lerc')],
  ['libarchive', /^libarchive-\d+\.dll$/, msys('libarchive')],
  ['libb2', /^libb2-\d+\.dll$/, msys('libb2')],
  ['libdeflate', /^libdeflate\.dll$/, msys('libdeflate')],
  ['libiconv', /^libiconv-\d+\.dll$/, msys('libiconv')],
  ['libidn2', /^libidn2-\d+\.dll$/, msys('libidn2')],
  ['libjpeg-turbo', /^libjpeg-\d+\.dll$/, msys('libjpeg-turbo')],
  ['libpng', /^libpng16-\d+\.dll$/, msys('libpng')],
  ['libpsl', /^libpsl-\d+\.dll$/, msys('libpsl')],
  ['libssh2', /^libssh2-\d+\.dll$/, msys('libssh2')],
  ['libtiff', /^libtiff-\d+\.dll$/, msys('libtiff')],
  ['libunistring', /^libunistring-\d+\.dll$/, msys('libunistring')],
  ['libwebp', /^lib(webp|webpmux|sharpyuv)-\d+\.dll$/, msys('libwebp')],
  ['libwinpthread', /^libwinpthread-\d+\.dll$/, msys('winpthreads')],
  ['lz4', /^liblz4\.dll$/, msys('lz4')],
  ['openjpeg2', /^libopenjp2-\d+\.dll$/, msys('openjpeg2')],
  ['xz', /^liblzma-\d+\.dll$/, msys('xz')],
  ['zlib', /^zlib1\.dll$/, msys('zlib')],
  ['zstd', /^libzstd\.dll$/, msys('zstd')],
]

/** Names of the DLLs a 64-bit Windows binary loads at startup. */
export function imports(file) {
  const data = readFileSync(file)
  const pe = data.readUInt32LE(0x3c)
  if (data.toString('latin1', pe, pe + 4) !== 'PE\0\0' || data.readUInt16LE(pe + 24) !== 0x20b)
    throw Error('Not a 64-bit Windows binary: ' + file)
  const table = pe + 24 + data.readUInt16LE(pe + 20)
  const sections = Array.from({ length: data.readUInt16LE(pe + 6) }, (_, i) => {
    const at = table + 40 * i
    return [8, 12, 16, 20].map((field) => data.readUInt32LE(at + field))
  })
  const offset = (address) => {
    for (const [size, start, raw, position] of sections)
      if (address >= start && address < start + Math.max(size, raw))
        return address - start + position
    throw Error('Cannot read the imports of ' + file)
  }
  const names = []
  const list = data.readUInt32LE(pe + 24 + 120)
  if (!list) return names
  for (let at = offset(list); data.readUInt32LE(at + 12); at += 20) {
    const name = offset(data.readUInt32LE(at + 12))
    names.push(data.toString('latin1', name, data.indexOf(0, name)))
  }
  return names
}

/** The executable plus every library beside it that it needs, directly or not. */
export function needed(dir, exe) {
  const files = new Map(readdirSync(dir).map((name) => [name.toLowerCase(), name]))
  const found = new Set()
  const queue = [exe]
  while (queue.length) {
    // Anything not beside the executable is part of Windows. The install
    // check on a machine without the engines would catch a missing library.
    const name = files.get(queue.pop().toLowerCase())
    if (!name || found.has(name)) continue
    found.add(name)
    queue.push(...imports(join(dir, name)))
  }
  if (!found.size) throw Error('Cannot find ' + exe + ' in ' + dir)
  return [...found].sort()
}

/** License folders for the given binaries. Throws if any has none. */
export function licenses(files, root = 'licenses/windows') {
  const missing = []
  const used = new Map()
  for (const file of files) {
    const match = components.find(([, pattern]) => pattern.test(file.toLowerCase()))
    const dir = match && join(root, match[0])
    if (!match || !existsSync(dir) || !readdirSync(dir).length) missing.push(file)
    else used.set(match[0], { dir, source: match[2] })
  }
  if (missing.length)
    throw Error('No license text for ' + missing.join(', ') + '. Add it to licenses/windows.')
  return used
}
