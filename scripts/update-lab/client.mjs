/* eslint-disable @typescript-eslint/explicit-function-return-type -- native Node.js module */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { subscribeLocalUpdates } from '../../src/main/updates/local-notifications.ts'
import { createProvider } from '../../src/main/updates/provider.ts'
import { defaults, UpdateManager } from '../../src/main/updates/manager.ts'
import { supportsRuntime } from '../../src/main/updates/compatibility.ts'

async function download() {
  const provider = createProvider({
    url: process.env.LAB_URL,
    publicKey: process.env.LAB_KEY,
    localCertificate: process.env.LAB_CERT,
    directory: resolve('downloads')
  })
  let packages
  let authorized = false
  let held = false
  const manager = new UpdateManager('1.0.0', defaults, {
    provider,
    publish: () => undefined,
    quarantined: () => false,
    interrupted: async () => null,
    acquire: async () => {
      held = true
      return () => {
        held = false
      }
    },
    blocked: async (contract) =>
      held && supportsRuntime(contract, 'full', 45) ? null : 'not compatible',
    prepare: async (input) => {
      packages = input
      return (clean) => {
        authorized = clean
      }
    }
  })
  const snapshot = await new Promise((resolve, reject) => {
    let pending = Promise.resolve()
    const stop = subscribeLocalUpdates(process.env.LAB_URL, process.env.LAB_CERT, () => {
      pending = pending
        .then(async () => {
          const state = await manager.check(true)
          if (state.phase === 'idle') return
          clearTimeout(timeout)
          stop()
          resolve(state)
        })
        .catch(reject)
    })
    const timeout = setTimeout(() => {
      stop()
      reject(new Error('等待本机发布通知超时'))
    }, 15000)
  })
  assert.equal(snapshot.phase, 'ready', JSON.stringify(snapshot))
  assert.equal(await manager.prepareExit(), true)
  manager.finishExit(true)
  assert(authorized && held)
  process.stdout.write(JSON.stringify(packages))
}
download().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
