// Produce local files only. This command has no GitHub credentials or upload step.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  createReadStream,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { FILE } from './notices.mjs'

const run = (exe, ...args) => execFileSync(exe, args, { stdio: 'inherit', timeout: 240000 })
const meta = execFileSync('cargo', ['metadata', '--locked', '--no-deps', '--format-version', '1'])
const { version } = JSON.parse(meta).packages.find((pkg) => pkg.name === 'foliokite')
const os = { darwin: 'macos', win32: 'windows', linux: 'linux' }[process.platform]
if (!os || !(os === 'macos' ? ['x64', 'arm64'] : ['x64']).includes(process.arch))
  throw Error('Unsupported platform')
const platform = os + '-' + process.arch
const bundle = resolve('target/release/bundle')
const out = resolve(process.argv[2] ?? 'output/desktop/M5', platform)
const name = 'FolioKite-' + version + '-' + platform
const suffix = { macos: '.dmg', windows: '-setup.exe', linux: '.deb' }[os]
const installer = join(out, name + suffix)
mkdirSync(out, { recursive: true })
// Keep previously verified candidates intact if a build fails.
if (existsSync(installer))
  throw Error('Move the existing installer to a backup folder before building this version again.')
const work = mkdtempSync(join(out, '.test-'))
const candidate = join(work, name + suffix)
try {
  if (os === 'macos') {
    const app = join(bundle, 'macos/FolioKite.app')
    const folder = join(work, 'volume')
    mkdirSync(folder)
    run('ditto', app, join(folder, 'FolioKite.app'))
    run('codesign', '--verify', '--deep', '--strict', app)
    run(
      'lipo',
      // Older Xcode versions need the file before the command.
      join(app, 'Contents/MacOS/foliokite'),
      '-verify_arch',
      process.arch === 'x64' ? 'x86_64' : 'arm64',
    )
    symlinkSync('/Applications', join(folder, 'Applications'))
    run(
      'hdiutil',
      'create',
      '-quiet',
      '-format',
      // Smaller than the zlib format. macOS 10.15 and newer can open it.
      'ULMO',
      '-volname',
      'FolioKite',
      '-srcfolder',
      folder,
      candidate,
    )
    run('hdiutil', 'verify', '-quiet', candidate)
    const mount = join(work, 'mounted')
    mkdirSync(mount)
    run('hdiutil', 'attach', '-quiet', '-readonly', '-nobrowse', '-mountpoint', mount, candidate)
    try {
      const installed = join(work, 'Test Install — PDF/FolioKite.app')
      run('ditto', join(mount, 'FolioKite.app'), installed)
      run('codesign', '--verify', '--deep', '--strict', installed)
      run(join(installed, 'Contents/MacOS/foliokite'), '--check-install')
    } finally {
      run('hdiutil', 'detach', '-quiet', mount)
    }
    run('ditto', app, join(out, 'FolioKite.app'))
  } else {
    const dir = join(bundle, os === 'linux' ? 'deb' : 'nsis')
    const found = readdirSync(dir).filter(
      (file) =>
        file.toLowerCase().startsWith('foliokite_' + version + '_') && file.endsWith(suffix),
    )
    if (found.length !== 1) throw Error('Expected one installer for this version in ' + dir)
    copyFileSync(join(dir, found[0]), candidate)
    if (os === 'linux') run('dpkg-deb', '--info', candidate)
    else if (readFileSync(candidate).subarray(0, 2).toString() !== 'MZ')
      throw Error('Invalid Windows installer')
  }
  const notice = name + '-NOTICES.txt'
  copyFileSync(FILE, join(out, notice))
  copyFileSync(candidate, installer)
  const sums = []
  for (const file of [name + suffix, notice]) {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(join(out, file))) hash.update(chunk)
    sums.push(hash.digest('hex') + '  ' + file)
  }
  writeFileSync(join(out, name + '.sha256'), sums.join('\n') + '\n')
  console.log('Local candidate ready in ' + out)
} finally {
  // Never traverse a volume if detaching it failed.
  if (!existsSync(join(work, 'mounted', 'FolioKite.app')))
    rmSync(work, { recursive: true, force: true })
}
