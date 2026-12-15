#!/usr/bin/env node
/**
 * vitest 启动包装脚本
 *
 * 背景：Windows 下从「小写盘符」路径启动 vitest 会触发已知问题（vitest-dev/vitest#10692）：
 * 模块 URL 大小写不一致导致 runner 注入断连。
 * 处理：用 realpathSync.native 规范化 cwd 与 vitest 入口盘符大小写后拉起，其余参数原样透传。
 */
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'

const require = createRequire(import.meta.url)
const vitestPackageJson = require.resolve('vitest/package.json')
const vitestCli = realpathSync.native(resolve(dirname(vitestPackageJson), 'vitest.mjs'))
const realCwd = realpathSync.native(process.cwd())
const args = process.argv.slice(2)

const child = spawn(process.execPath, [vitestCli, ...args], {
  cwd: realCwd,
  stdio: 'inherit'
})

child.on('error', (err) => {
  console.error('[run-vitest] 启动 vitest 失败:', err)
  process.exit(1)
})

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
  } else {
    process.exit(code ?? 0)
  }
})
