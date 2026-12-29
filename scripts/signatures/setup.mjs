import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const win = process.platform === 'win32'
const env = join('scripts', 'signatures', '.venv')
const python = join(env, win ? 'Scripts/python.exe' : 'bin/python')
execFileSync(win ? 'python' : 'python3', ['-m', 'venv', env], { stdio: 'inherit' })
execFileSync(
  python,
  [
    '-m',
    'pip',
    'install',
    '--only-binary=:all:',
    '--require-hashes',
    '-r',
    'scripts/signatures/requirements.txt',
  ],
  { stdio: 'inherit' },
)
