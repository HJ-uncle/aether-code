#!/usr/bin/env node
/**
 * 正式库 associations.db 及伴随状态目录的测试脏数据清理脚本（默认 dry-run，不修改任何文件）。
 *
 * 覆盖范围：
 *   1. SQLite 事务清理：删除测试租户/测试会话及其关联子代理与运行记录，并移除测试残留触发器 `fail_controller`
 *   2. 磁盘会话文件：将 ~/.aether/state/sessions/ 下的测试 JSONL/备份文件移入备份目录（不直接永久删除）
 *   3. workspace-bindings.json：剔除测试租户或指向 Temp 边界夹具的绑定项
 *
 * 用法（需使用带 node:sqlite 的 Node 22.5+ / 内置 toolchain node）：
 *   # 1. 只读预演（默认，不改动任何数据）
 *   node scripts/diagnostics/cleanup-test-pollution.mjs
 *
 *   # 2. 实际执行（务必先完全退出正式版 Aether，确保无引擎进程持有数据库）
 *   node scripts/diagnostics/cleanup-test-pollution.mjs --apply
 *
 *   # 可选参数：
 *   #   --state-dir <path>    默认 ~/.aether/state
 *   #   --backup-dir <path>   默认 ~/.aether/backups/cleanup-<时间戳>
 *   #   --vacuum              清理后执行 VACUUM 压缩数据库体积（耗时较长，默认跳过）
 *   #   --skip-jsonl          跳过 sessions/ 测试 JSONL 移出
 *   #   --skip-bindings       跳过 workspace-bindings.json 清理
 *   #   --allow-active-engine 跳过活跃引擎进程检查（不建议）
 *
 *   # 3. 一键回滚（基于本次生成的备份目录恢复全部文件）
 *   node scripts/diagnostics/cleanup-test-pollution.mjs --rollback <backup-dir>
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'

const SESSION_COLUMNS = new Set([
  'session_id',
  'parent_session_id',
  'child_session_id',
  'owner_session_id',
  'source_session_id',
  'target_session_id',
])

// 严格保护、永不触碰的表
const PROTECTED_TABLES = new Set([
  'users',
  'account_profiles',
  'account_sessions',
  'account_refresh_tokens',
  'account_identities',
  'account_auth_attempts',
  'account_audit',
  'account_external_flows',
  'account_external_limits',
  'account_access_tokens',
  'account_children',
  'account_child_quotas',
  'account_child_sessions',
  'account_activation_codes',
  'account_admin_audit_outbox',
  'account_child_passwords',
  'account_child_reset_codes',
  'engine_database_namespace',
  'model_verification_states',
  'models',
  'model_whitelists',
  'system_config',
  'security_policies',
  'network_policies',
])

// 需要移除的测试残留触发器（由 controller-contract.test.ts 误注入）
const TEST_TRIGGERS = ['fail_controller']

function parseArgs(argv) {
  const opts = {
    apply: false,
    vacuum: false,
    skipJsonl: false,
    skipBindings: false,
    allowActiveEngine: false,
    rollbackDir: null,
    stateDir: path.join(os.homedir(), '.aether', 'state'),
    backupDir: null,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--apply') opts.apply = true
    else if (arg === '--dry-run') opts.apply = false
    else if (arg === '--vacuum') opts.vacuum = true
    else if (arg === '--skip-jsonl') opts.skipJsonl = true
    else if (arg === '--skip-bindings') opts.skipBindings = true
    else if (arg === '--allow-active-engine') opts.allowActiveEngine = true
    else if (arg === '--state-dir' && argv[i + 1]) opts.stateDir = path.resolve(argv[++i])
    else if (arg === '--backup-dir' && argv[i + 1]) opts.backupDir = path.resolve(argv[++i])
    else if (arg === '--rollback' && argv[i + 1]) opts.rollbackDir = path.resolve(argv[++i])
    else if (arg === '-h' || arg === '--help') {
      console.log('用法: node cleanup-test-pollution.mjs [--dry-run | --apply] [--vacuum] [--skip-jsonl] [--skip-bindings] [--rollback <backup-dir>]')
      process.exit(0)
    } else {
      throw new Error(`未知参数: ${arg}`)
    }
  }
  if (!opts.backupDir) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    opts.backupDir = path.join(path.dirname(opts.stateDir), 'backups', `cleanup-${stamp}`)
  }
  return opts
}

function isRealTenant(tenantId) {
  return tenantId === 'default' || /^account_[0-9a-f-]{36}$/i.test(tenantId)
}

function isRealSessionPattern(sessionId) {
  return (
    /^work-home-[0-9a-f-]{36}$/i.test(sessionId) ||
    /^work-[0-9a-f-]{36}$/i.test(sessionId) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId) ||
    /^cli-[a-z0-9-]+$/i.test(sessionId) ||
    sessionId === 'model-gateway'
  )
}

function isDirtyWorkspaceBinding(binding) {
  const tenant = binding?.tenantId
  const session = binding?.sessionId
  const root = String(binding?.workspaceRoot || '')
  if (tenant && !isRealTenant(tenant)) return true
  if (session && !isRealSessionPattern(session)) return true
  if (/aether-workspace-boundary-/i.test(root)) return true
  return false
}

function detectActiveEngineProcesses() {
  if (process.platform !== 'win32') return []
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'aether-code' -or ($_.CommandLine -match 'bundled-runtimes.*dist\\\\main\\.js') } | Select-Object ProcessId, Name | ConvertTo-Json -Compress",
      ],
      { encoding: 'utf8', timeout: 8000 }
    ).trim()
    if (!out) return []
    const parsed = JSON.parse(out)
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    return []
  }
}

function sqlQuoteList(values) {
  return [...values].map(v => `'${String(v).replace(/'/g, "''")}'`).join(',')
}

function walkFiles(dir, baseDir = dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, baseDir, out)
    else out.push({ full, rel: path.relative(baseDir, full) })
  }
  return out
}

function buildTopologicalDeleteOrder(db, candidateTables) {
  const set = new Set(candidateTables)
  // child -> parents (child must be deleted before parent)
  const deps = new Map()
  for (const t of candidateTables) {
    deps.set(t, new Set())
    const fks = db.prepare(`PRAGMA foreign_key_list("${t}")`).all()
    for (const fk of fks) {
      if (fk.table !== t && set.has(fk.table)) {
        deps.get(t).add(fk.table)
      }
    }
  }
  const visited = new Set()
  const ordered = []
  function visit(t) {
    if (visited.has(t)) return
    visited.add(t)
    // First visit children that depend on t, or invert: we want child before parent
    for (const [child, parents] of deps.entries()) {
      if (parents.has(t)) visit(child)
    }
    ordered.push(t)
  }
  for (const t of candidateTables) visit(t)
  // Special: conversations AFTER DELETE trigger writes to conversation_display_revisions,
  // so conversation_display_revisions MUST be deleted AFTER conversations.
  const idxRev = ordered.indexOf('conversation_display_revisions')
  const idxConv = ordered.indexOf('conversations')
  if (idxRev !== -1 && idxConv !== -1 && idxRev < idxConv) {
    ordered.splice(idxRev, 1)
    ordered.splice(ordered.indexOf('conversations') + 1, 0, 'conversation_display_revisions')
  }
  return ordered
}

function analyzePlan(stateDir) {
  const dbPath = path.join(stateDir, 'associations.db')
  if (!fs.existsSync(dbPath)) throw new Error(`未找到数据库文件: ${dbPath}`)

  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const allTables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map(r => r.name)
      .filter(name => !name.startsWith('sqlite_') && !name.startsWith('chunks_fts_') && !PROTECTED_TABLES.has(name))

    // 区分真实子代理与测试子代理
    const realSubagentSessions = new Set()
    const testSubagentSessions = new Set()
    const testSubagentRunIds = new Set()
    if (allTables.includes('subagent_runs')) {
      for (const r of db.prepare('SELECT tenant_id, run_id, parent_session_id, child_session_id FROM subagent_runs').all()) {
        if (!isRealTenant(r.tenant_id) || !isRealSessionPattern(r.parent_session_id)) {
          if (r.child_session_id) testSubagentSessions.add(String(r.child_session_id))
          if (r.run_id) testSubagentRunIds.add(String(r.run_id))
        } else if (r.child_session_id) {
          realSubagentSessions.add(String(r.child_session_id))
        }
      }
    }

    const testTenants = new Set()
    const testSessions = new Set()
    const tableColsMap = new Map()

    for (const t of allTables) {
      const cols = db.prepare(`PRAGMA table_info("${t}")`).all().map(r => r.name)
      tableColsMap.set(t, cols)
      if (cols.includes('tenant_id')) {
        for (const r of db.prepare(`SELECT DISTINCT tenant_id FROM "${t}" WHERE tenant_id IS NOT NULL`).all()) {
          if (!isRealTenant(String(r.tenant_id))) testTenants.add(String(r.tenant_id))
        }
      }
      for (const col of cols.filter(c => SESSION_COLUMNS.has(c))) {
        for (const r of db.prepare(`SELECT DISTINCT "${col}" AS s FROM "${t}" WHERE "${col}" IS NOT NULL`).all()) {
          const s = String(r.s)
          if (isRealSessionPattern(s) || realSubagentSessions.has(s)) continue
          testSessions.add(s)
        }
      }
    }

    const testRootRunIds = new Set()
    if (allTables.includes('root_runs')) {
      for (const r of db.prepare('SELECT tenant_id, session_id, run_id FROM root_runs').all()) {
        if (testTenants.has(String(r.tenant_id)) || testSessions.has(String(r.session_id))) {
          testRootRunIds.add(String(r.run_id))
        }
      }
    }

    const allTestRunIds = new Set([...testRootRunIds, ...testSubagentRunIds])
    const tablePlans = []

    for (const t of allTables) {
      const cols = tableColsMap.get(t)
      const total = Number(db.prepare(`SELECT COUNT(*) AS c FROM "${t}"`).get().c)
      if (total === 0) continue

      const conds = []
      if (cols.includes('tenant_id') && testTenants.size > 0) {
        conds.push(`tenant_id IN (${sqlQuoteList(testTenants)})`)
      }
      for (const col of cols.filter(c => SESSION_COLUMNS.has(c))) {
        if (testSessions.size > 0) conds.push(`"${col}" IN (${sqlQuoteList(testSessions)})`)
      }
      if (cols.includes('root_run_id') && testRootRunIds.size > 0) {
        conds.push(`root_run_id IN (${sqlQuoteList(testRootRunIds)})`)
      }
      if (cols.includes('run_id') && allTestRunIds.size > 0) {
        conds.push(`run_id IN (${sqlQuoteList(allTestRunIds)})`)
      }
      if (conds.length === 0) continue

      const where = conds.join(' OR ')
      const hit = Number(db.prepare(`SELECT COUNT(*) AS c FROM "${t}" WHERE ${where}`).get().c)
      if (hit > 0) tablePlans.push({ table: t, where, hit, total })
    }

    const orderedNames = buildTopologicalDeleteOrder(db, tablePlans.map(p => p.table))
    const byName = new Map(tablePlans.map(p => [p.table, p]))
    const orderedTablePlans = orderedNames.map(name => byName.get(name))

    // 检查测试残留触发器
    const triggersToDrop = db
      .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type='trigger'")
      .all()
      .filter(r => TEST_TRIGGERS.includes(r.name))

    // 扫描 sessions/ 脏 JSONL 文件
    const sessionsDir = path.join(stateDir, 'sessions')
    const dirtySessionFiles = []
    for (const file of walkFiles(sessionsDir)) {
      const topTenant = file.rel.split(path.sep)[0]
      const baseName = path.basename(file.full).replace(/\.jsonl(\.\d+\.bak)?$|\.migrated$/i, '')
      if (!isRealTenant(topTenant) || (!isRealSessionPattern(baseName) && !realSubagentSessions.has(baseName))) {
        dirtySessionFiles.push(file)
      }
    }

    // 扫描 workspace-bindings.json 脏绑定
    const bindingsPath = path.join(stateDir, 'workspace-bindings.json')
    let bindingsTotal = 0
    let dirtyBindings = []
    if (fs.existsSync(bindingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(bindingsPath, 'utf8'))
      const list = Array.isArray(parsed.bindings) ? parsed.bindings : []
      bindingsTotal = list.length
      dirtyBindings = list.filter(isDirtyWorkspaceBinding)
    }

    return {
      dbPath,
      sessionsDir,
      bindingsPath,
      testTenants: [...testTenants].sort(),
      testSessionsCount: testSessions.size,
      testSubagentsCount: testSubagentSessions.size,
      testRootRunsCount: testRootRunIds.size,
      testSubagentRunsCount: testSubagentRunIds.size,
      tablePlans: orderedTablePlans,
      totalRowsToDelete: orderedTablePlans.reduce((sum, x) => sum + x.hit, 0),
      triggersToDrop,
      dirtySessionFiles,
      bindingsTotal,
      dirtyBindings,
    }
  } finally {
    db.close()
  }
}

function printPlan(plan, modeLabel) {
  console.log(`\n================ ${modeLabel} ================`)
  console.log(`状态目录: ${path.dirname(plan.dbPath)}`)
  console.log(`测试租户 (${plan.testTenants.length}): ${plan.testTenants.join(', ') || '(无)'}`)
  console.log(
    `测试会话: ${plan.testSessionsCount}（含子代理 ${plan.testSubagentsCount}） | ` +
      `测试 root_runs: ${plan.testRootRunsCount} | 测试 subagent_runs: ${plan.testSubagentRunsCount}`
  )
  console.log(`待移除测试触发器 (${plan.triggersToDrop.length}): ${plan.triggersToDrop.map(t => `${t.name}@${t.tbl_name}`).join(', ') || '(无)'}`)
  console.log(`\n[1] SQLite 事务删除明细（共 ${plan.tablePlans.length} 张表，${plan.totalRowsToDelete} 行，按外键删除顺序排列）:`)
  for (const item of plan.tablePlans) {
    console.log(`  - ${item.table}: 删除 ${item.hit} / ${item.total} 行`)
  }
  console.log(`\n[2] 测试会话文件移出（共 ${plan.dirtySessionFiles.length} 个文件）:`)
  for (const f of plan.dirtySessionFiles.slice(0, 12)) console.log(`  - ${f.rel}`)
  if (plan.dirtySessionFiles.length > 12) console.log(`  ... 其余 ${plan.dirtySessionFiles.length - 12} 个文件`)

  console.log(`\n[3] workspace-bindings.json 剔除测试绑定（共 ${plan.dirtyBindings.length} / ${plan.bindingsTotal} 条）:`)
  for (const b of plan.dirtyBindings) {
    console.log(`  - tenant=${b.tenantId} session=${b.sessionId} root=${b.workspaceRoot}`)
  }
}

function backupFileIfExists(src, dest) {
  if (!fs.existsSync(src)) return false
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.copyFileSync(src, dest)
  return true
}

function removeEmptyDirsUpwards(startDir, stopDir) {
  let cur = startDir
  while (cur.startsWith(stopDir) && cur !== stopDir) {
    if (fs.existsSync(cur) && fs.readdirSync(cur).length === 0) {
      fs.rmdirSync(cur)
      cur = path.dirname(cur)
    } else {
      break
    }
  }
}

function applyCleanup(plan, opts) {
  if (!opts.allowActiveEngine) {
    const active = detectActiveEngineProcesses()
    if (active.length > 0) {
      throw new Error(
        `检测到正式版 Aether 或内置引擎仍在运行（${active.map(p => `${p.Name}:${p.ProcessId}`).join(', ')}）。` +
          `请先完全退出正式版后再执行 --apply（或确需跳过时传 --allow-active-engine）。`
      )
    }
  }

  fs.mkdirSync(opts.backupDir, { recursive: true })
  const manifest = {
    createdAt: new Date().toISOString(),
    stateDir: opts.stateDir,
    backupDir: opts.backupDir,
    dbBackedUp: [],
    bindingsBackedUp: false,
    movedSessionFiles: [],
    droppedTriggers: [],
    deletedByTable: {},
  }

  // Step 0: 全量备份（先备份，再做任何写入）
  for (const suffix of ['', '-wal', '-shm']) {
    const src = plan.dbPath + suffix
    const dest = path.join(opts.backupDir, 'db', path.basename(src))
    if (backupFileIfExists(src, dest)) manifest.dbBackedUp.push(path.basename(src))
  }
  if (!opts.skipBindings && fs.existsSync(plan.bindingsPath)) {
    manifest.bindingsBackedUp = backupFileIfExists(
      plan.bindingsPath,
      path.join(opts.backupDir, 'workspace-bindings.json')
    )
  }

  // Step 1: SQLite 事务清理
  const db = new DatabaseSync(plan.dbPath)
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const trig of plan.triggersToDrop) {
        db.exec(`DROP TRIGGER IF EXISTS "${trig.name}"`)
        manifest.droppedTriggers.push(trig.name)
      }
      for (const item of plan.tablePlans) {
        const res = db.prepare(`DELETE FROM "${item.table}" WHERE ${item.where}`).run()
        manifest.deletedByTable[item.table] = Number(res.changes)
      }
      const fkViolations = db.prepare('PRAGMA foreign_key_check').all()
      if (fkViolations.length > 0) {
        throw new Error(`外键校验失败，已回滚事务（${fkViolations.length} 条冲突）：${JSON.stringify(fkViolations.slice(0, 5))}`)
      }
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch {}
      throw err
    }

    const integrity = db.prepare('PRAGMA integrity_check').all()
    const ok = integrity.length === 1 && integrity[0].integrity_check === 'ok'
    if (!ok) throw new Error(`数据库完整性校验异常: ${JSON.stringify(integrity)}`)

    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    if (opts.vacuum) db.exec('VACUUM')
  } finally {
    db.close()
  }

  // Step 2: 移出测试 JSONL 文件到备份目录（可逆移动，不直接删除）
  if (!opts.skipJsonl) {
    for (const file of plan.dirtySessionFiles) {
      if (!fs.existsSync(file.full)) continue
      const dest = path.join(opts.backupDir, 'sessions', file.rel)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.renameSync(file.full, dest)
      manifest.movedSessionFiles.push(file.rel)
      removeEmptyDirsUpwards(path.dirname(file.full), plan.sessionsDir)
    }
  }

  // Step 3: 更新 workspace-bindings.json（原子写回）
  if (!opts.skipBindings && plan.dirtyBindings.length > 0 && fs.existsSync(plan.bindingsPath)) {
    const parsed = JSON.parse(fs.readFileSync(plan.bindingsPath, 'utf8'))
    const kept = (parsed.bindings || []).filter(b => !isDirtyWorkspaceBinding(b))
    const tmp = `${plan.bindingsPath}.cleanup.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ ...parsed, bindings: kept }, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, plan.bindingsPath)
  }

  fs.writeFileSync(path.join(opts.backupDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  console.log(`\n清理已完成。备份与回滚清单保存在:\n  ${opts.backupDir}`)
  console.log(`如需回滚，退出正式版后执行:\n  node scripts/diagnostics/cleanup-test-pollution.mjs --rollback "${opts.backupDir}"`)
}

function rollbackFromBackup(backupDir, allowActiveEngine) {
  const manifestPath = path.join(backupDir, 'manifest.json')
  if (!fs.existsSync(manifestPath)) throw new Error(`未找到回滚清单: ${manifestPath}`)
  if (!allowActiveEngine) {
    const active = detectActiveEngineProcesses()
    if (active.length > 0) {
      throw new Error(`回滚前请先退出正式版 Aether（活跃进程: ${active.map(p => `${p.Name}:${p.ProcessId}`).join(', ')}）`)
    }
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const stateDir = manifest.stateDir

  // 1. 恢复数据库（先清掉当前 -wal/-shm，避免旧 WAL 污染恢复的库）
  for (const suffix of ['-wal', '-shm']) {
    const live = path.join(stateDir, `associations.db${suffix}`)
    if (fs.existsSync(live)) fs.rmSync(live, { force: true })
  }
  for (const name of manifest.dbBackedUp || []) {
    const src = path.join(backupDir, 'db', name)
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(stateDir, name))
  }

  // 2. 恢复 workspace-bindings.json
  if (manifest.bindingsBackedUp) {
    const src = path.join(backupDir, 'workspace-bindings.json')
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(stateDir, 'workspace-bindings.json'))
  }

  // 3. 移回测试会话 JSONL 文件
  let restoredFiles = 0
  for (const rel of manifest.movedSessionFiles || []) {
    const src = path.join(backupDir, 'sessions', rel)
    const dest = path.join(stateDir, 'sessions', rel)
    if (fs.existsSync(src)) {
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.renameSync(src, dest)
      restoredFiles++
    }
  }

  console.log(`回滚完成：已恢复数据库（${(manifest.dbBackedUp || []).join(', ')}）、绑定文件及 ${restoredFiles} 个会话文件。`)
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.rollbackDir) {
    rollbackFromBackup(opts.rollbackDir, opts.allowActiveEngine)
    return
  }
  const plan = analyzePlan(opts.stateDir)
  printPlan(plan, opts.apply ? '执行清理 (--apply)' : '只读预演 (DRY-RUN，未做任何修改)')
  if (!opts.apply) {
    console.log('\n[DRY-RUN] 未修改任何数据库、会话文件或配置文件。')
    console.log('确认清单无误且退出正式版 Aether 后，加 --apply 参数即可执行清理。')
    return
  }
  applyCleanup(plan, opts)
}

main()
