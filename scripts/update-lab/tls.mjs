/* eslint-disable @typescript-eslint/explicit-function-return-type -- native Node.js module */
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const workspace = fileURLToPath(new URL('../../.e2e-tmp/update-lab/', import.meta.url))
const config = `[req]
prompt = no
distinguished_name = subject
x509_extensions = server
[subject]
CN = Aether local update lab
[server]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = IP:127.0.0.1
`

function issue(command, cwd, days) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [
        'req',
        '-new',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        String(days),
        '-sha256',
        '-config',
        'request.cnf',
        '-out',
        'loopback.pem'
      ],
      { cwd, windowsHide: true, timeout: 10000 },
      (error, key) => (error ? reject(error) : resolve(key))
    )
  })
}

// The key is returned on OpenSSL's stdout pipe, never written to disk.
export async function temporaryCertificate(days = 1, parent = workspace) {
  await mkdir(parent, { recursive: true })
  const cwd = await mkdtemp(join(parent, 'tls-'))
  const remove = () => rm(cwd, { recursive: true, force: true })
  try {
    let key
    await writeFile(join(cwd, 'request.cnf'), config)
    try {
      key = await issue('openssl', cwd, days)
    } catch (error) {
      if (error.code !== 'ENOENT' || process.platform !== 'win32') throw error
      key = await issue(
        join(process.env.ProgramFiles, 'Git', 'usr', 'bin', 'openssl.exe'),
        cwd,
        days
      )
    }
    const caPath = join(cwd, 'loopback.pem')
    return { key, cert: await readFile(caPath), caPath, remove }
  } catch (error) {
    await remove()
    throw error
  }
}
