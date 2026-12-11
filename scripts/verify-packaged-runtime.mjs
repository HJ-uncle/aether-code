/* eslint-disable @typescript-eslint/explicit-function-return-type */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Arch } from 'electron-builder'
import { afterPack as verifyWindowsRuntime } from './verify-windows-toolchains.mjs'
import { verifyMacPackagedEngine } from './macos-engine-runtime.mjs'

export function afterPack(context) {
  verifyWindowsRuntime(context)
  if (context.electronPlatformName === 'darwin') {
    const architecture =
      context.arch === Arch.x64 ? 'x64' : context.arch === Arch.arm64 ? 'arm64' : null
    if (!architecture) {
      throw new Error(`[macos-engine] Unsupported macOS packaging architecture: ${context.arch}`)
    }
    const resourcesPath = join(context.appOutDir, 'Contents', 'Resources')
    if (
      existsSync(join(resourcesPath, 'engine', `darwin-${architecture}`, 'stage-manifest.json'))
    ) {
      verifyMacPackagedEngine(resourcesPath, `darwin-${architecture}`)
    }
  }
}
