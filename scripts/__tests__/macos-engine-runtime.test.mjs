/* eslint-disable @typescript-eslint/explicit-function-return-type */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Arch } from 'electron-builder'
import { stageMacEngineRuntime, verifyMacPackagedEngine } from '../macos-engine-runtime.mjs'
import { afterPack } from '../verify-packaged-runtime.mjs'

test(
  'macOS engine verifier accepts the staged runtime and rejects changed packaged files',
  { skip: process.platform !== 'darwin' },
  () => {
    mkdirSync(join(process.cwd(), '.e2e-tmp'), { recursive: true })
    const root = mkdtempSync(join(process.cwd(), '.e2e-tmp', 'macos-engine-runtime-test-'))
    const platform = `darwin-${process.arch}`
    const engine = join(root, 'engine-bin')
    const write = (path, content) => {
      const file = join(engine, path)
      mkdirSync(file.slice(0, file.lastIndexOf('/')), { recursive: true })
      writeFileSync(file, content)
    }
    try {
      write('package.json', JSON.stringify({ name: 'aether-engine', version: '2.0.0' }))
      write('dist/main.js', 'export {}\n')
      write('dist/terminal/workspace-shell.mjs', 'export {}\n')
      write(
        'dist/runtime/build-manifest.json',
        JSON.stringify({
          buildId: 'sha256:' + 'a'.repeat(64),
          version: '2.0.0',
          protocolVersion: 1
        })
      )
      write(
        'dist/runtime/bundle-manifest.json',
        JSON.stringify({
          schemaVersion: 1,
          format: 'bundle',
          buildId: 'sha256:' + 'a'.repeat(64),
          engineVersion: '2.0.0'
        })
      )
      write('node_modules/node-pty/package.json', '{}')
      write('node_modules/node-pty/.aether-node-pty-patch.json', '{}')
      write(`node_modules/node-pty/prebuilds/${platform}/pty.node`, 'native fixture')
      write('node_modules/typescript/package.json', '{}')
      write('SKILLs/skills.config.json', '{}')
      const staged = stageMacEngineRuntime({
        appRoot: root,
        engineBin: engine,
        platform,
        nodeBinary: process.execPath
      })

      assert.equal(
        verifyMacPackagedEngine(join(root, 'resources'), platform, {
          expectedBuildId: staged.manifest.buildId
        }).buildId,
        staged.manifest.buildId
      )
      writeFileSync(join(staged.target, 'dist/main.js'), 'changed\n')
      assert.throws(
        () => verifyMacPackagedEngine(join(root, 'resources'), platform),
        /staging 清单不一致/
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
)

test(
  'quick macOS packaging does not require the full engine staging directory',
  { skip: process.platform !== 'darwin' },
  () => {
    mkdirSync(join(process.cwd(), '.e2e-tmp'), { recursive: true })
    const root = mkdtempSync(join(process.cwd(), '.e2e-tmp', 'macos-quick-pack-test-'))
    try {
      assert.doesNotThrow(() =>
        afterPack({ electronPlatformName: 'darwin', arch: Arch.arm64, appOutDir: root })
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
)
