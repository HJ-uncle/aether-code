import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const output = process.argv[2]
  ? resolve(process.argv[2])
  : join(root, 'resources/update-helper.exe')
if (process.platform !== 'win32' || !output.endsWith('.exe'))
  throw new Error('Windows .exe output required')
mkdirSync(dirname(output), { recursive: true })
execFileSync(
  join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
  [
    '/nologo',
    '/optimize+',
    '/target:exe',
    '/platform:anycpu',
    '/warnaserror+',
    '/reference:System.Management.dll',
    '/reference:System.Web.Extensions.dll',
    `/out:${output}`,
    join(root, 'native/update-helper/Transaction.cs'),
    join(root, 'native/update-helper/Windows.cs')
  ],
  { stdio: 'inherit' }
)
