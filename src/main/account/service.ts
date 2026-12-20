import { clipboard, dialog, shell, type BrowserWindow, type MessageBoxOptions, type OpenDialogOptions, type SaveDialogOptions } from 'electron'
import { randomUUID } from 'node:crypto'
import { delegatedCredential, familyChild, familyChildId, familyName, familyOverview, familyParent } from './family-contract'
import { checkChildScope, childLoginPath, childProof, loginValue, managementFields, passwordValue, recoveryValue, safeLoginInfo } from './child-login-contract'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import type { AccountBootstrapInput, AccountProfileInput, AccountProvider, AccountSession, AccountState, AccountUser } from '../../shared/account'
import { readAccountCredential, saveAccountCredential, validAccountUser, validCredential, type AccountCredential } from './credential-store'
import { getAccountTransport, saveHttpTrust } from './transport-trust'
import { remoteAuthTarget } from '../engine/remote-auth-contract'
import { classifyEngineProbeAuthFailure } from '../engine/protocol'

export interface AccountTarget { scope: string; url: string; headers: Record<string, string> }
interface Dependencies {
  target(): AccountTarget
  beforeIdentityChange?(): Promise<string | null>
  identityChanged(): Promise<void>
  transportChanged?(trusted: boolean): Promise<void>
  changed(state: AccountState): void
}
class AccountHttpError extends Error { constructor(readonly status: number, message: string) { super(message) } }
const initial = (url = ''): AccountState => ({ status: 'signed-out', user: null, providers: [], serviceUrl: url, persistence: 'none', message: null, registrationEnabled: false, firstRun: false, bootstrapAvailable: false, bootstrapRequiresInstanceToken: false })
let dependencies: Dependencies | null = null
let state = initial()
let stateScope = ''
let mutation: Promise<unknown> = Promise.resolve()
let generation = 0
let externalAbort: AbortController | null = null
const refreshing = new Map<string, Promise<void>>()
const profileRevisions = new Map<string, number>()
function changedProfile(scope: string): void { profileRevisions.set(scope, (profileRevisions.get(scope) ?? 0) + 1) }
let stateFlight: Promise<AccountState> | null = null
let stateFlightScope = ''

function dep(): Dependencies { if (!dependencies) throw new Error('账号服务尚未就绪'); return dependencies }
function target(): AccountTarget {
  const t = dep().target()
  if (!t.url) throw new Error('请先在「设置 → 引擎管理」启动本机引擎，或连接其他引擎。')
  return t
}
function assertTarget(t: AccountTarget): void {
  const current = target()
  if (current.scope !== t.scope || current.url !== t.url) throw new Error('连接已切换，本次账号操作已取消。')
}
function assertUser(t: AccountTarget, user: unknown): asserts user is AccountUser {
  const current = readAccountCredential(t.scope).credential?.user
  if (!validAccountUser(user) || !current || current.id !== user.id || current.tenantId !== user.tenantId || (current.accountKind === 'child' && user.accountKind !== 'child')) throw new Error('账号服务返回了不匹配的个人资料，已保留原登录信息。')
}
export function assertAccountTransport(value: string): void {
  if (getAccountTransport(value) !== 'http-untrusted') return
  throw new Error('此服务使用 HTTP。请先确认它属于可信内网，或改用 HTTPS 地址。')
}
function enrollmentCode(t: AccountTarget, value: unknown): string {
  const input = value as { code?: unknown; serviceUrl?: unknown } | null
  if (!input || typeof input.serviceUrl !== 'string' || input.serviceUrl !== t.url) throw new Error('开通码所属的服务已变化，请从当前服务重新发起创建。')
  if (typeof input.code !== 'string' || !/^aether_activate_[A-Za-z0-9_-]{43}$/.test(input.code)) throw new Error('请输入管理员签发的完整主账号开通码。')
  return input.code
}
async function requireEnrollmentService(t: AccountTarget): Promise<void> {
  const capabilities = await request<{ activationCodeRequired?: boolean; registrationEnabled?: boolean }>(t, '/providers')
  assertTarget(t)
  if (capabilities?.activationCodeRequired !== true) throw new Error('当前引擎不支持主账号开通码，请更新引擎后再试。')
}
function publish(t: AccountTarget, next: Partial<AccountState>): AccountState {
  if (dep().target().scope !== t.scope) return state
  if (stateScope !== t.scope) { state = initial(t.url); stateScope = t.scope }
  let recovery: AccountState['recovery'] = { available: false, exportedAt: null }
  try {
    const credential = readAccountCredential(t.scope).credential
    recovery = { available: !!credential?.recoveryKey, exportedAt: credential?.recoveryKey ? credential.exportedAt ?? null : null }
  } catch { /* An unreadable key store must not prevent publishing its recoverable error state. */ }
  state = { ...state, ...next, serviceUrl: t.url, transport: getAccountTransport(t.url),
    connectionMode: t.scope === 'embedded' ? 'embedded' : 'remote', recovery }
  dep().changed(state)
  return state
}
async function request<T>(t: AccountTarget, path: string, method = 'GET', body?: unknown, authenticated = false, signal?: AbortSignal, check?: () => void): Promise<T> {
  const headers: Record<string, string> = { ...t.headers, Accept: 'application/json' }
  if (authenticated) {
    await ensureAccountSession(t, signal)
    check?.()
    const credential = readAccountCredential(t.scope).credential
    if (!credential) throw new AccountHttpError(401, '请先登录账号。')
    headers.Authorization = `Bearer ${credential.accessToken}`
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  // Consent can change while an authenticated request waits for a shared token rotation.
  assertAccountTransport(t.url)
  const response = await fetch(`${t.url}/auth/account${path}`, {
    method, headers, redirect: 'error', body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.any([AbortSignal.timeout(20000), ...(signal ? [signal] : [])])
  })
  if (Number(response.headers.get('content-length') ?? 0) > 1024 * 1024) throw new Error('账号服务响应过大。')
  const reader = response.body?.getReader()
  if (!reader) throw new Error('账号服务返回空响应。')
  const parts: Uint8Array[] = []
  let bytes = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > 1024 * 1024) throw new Error('账号服务响应过大。')
      parts.push(chunk.value)
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock() }
  const raw = Buffer.concat(parts).toString('utf8')
  let envelope: { code?: number; message?: string; data?: T }
  try { envelope = JSON.parse(raw) } catch { throw new AccountHttpError(response.status, '服务端未提供账号接口，请部署支持登录的引擎版本。') }
  if (!response.ok || (envelope.code !== 0 && envelope.code !== 200)) {
    throw new AccountHttpError(response.status, envelope.message || `账号服务返回 HTTP ${response.status}`)
  }
  if (envelope.data === undefined || envelope.data === null) throw new Error('账号服务响应缺少数据。')
  return envelope.data
}
function exclusive<T>(action: (t: AccountTarget) => Promise<T>): Promise<T> {
  let t: AccountTarget
  try { t = target() } catch (error) { return Promise.reject(error) }
  const identityVersion = generation
  // A queued action belongs to the service selected when the user invoked it.
  // Selecting the target at dequeue time could send A's recovery key to B.
  const run = (): Promise<T> => {
    assertTarget(t)
    if (identityVersion !== generation) throw new Error('账号已切换，本次账号操作已取消。')
    return action(t)
  }
  const next = mutation.then(run, run)
  mutation = next.catch(() => undefined)
  return next
}
async function identityCleanup(): Promise<string | null> {
  try { return await dep().beforeIdentityChange?.() ?? null }
  catch (error) { return '旧账号资源清理未完成：' + (error instanceof Error ? error.message : String(error)) + '。连接恢复后可重试清理。' }
}
async function committedIdentity(): Promise<string | null> {
  // Credentials have already committed. A transport cleanup failure must not
  // report login/logout as unsuccessful while leaving the identity changed.
  try { await dep().identityChanged(); return null }
  catch (error) { return '账号已更新，连接资源清理未完成：' + (error instanceof Error ? error.message : String(error)) }
}
function familyContext(t: AccountTarget, scope: unknown) {
  const version = generation
  const check = (): AccountCredential => {
    assertTarget(t)
    if (generation !== version) throw new Error('账号已切换，请在当前账号页重试。')
    return familyParent(scope, t.url, readAccountCredential(t.scope).credential)
  }
  const parent = check()
  const send = async (path: string, method = 'GET', body?: unknown): Promise<unknown> => {
    const result = await request(t, path, method, body, true, undefined, check)
    check()
    return result
  }
  return { parent, check, send }
}
function childPasswordContext(t: AccountTarget, scope: unknown, caller: 'public' | 'child') {
  const version = generation
  const check = (): void => {
    assertTarget(t)
    if (version !== generation) throw new Error('服务或账号已切换，请在当前账号页重试。')
    const current = readAccountCredential(t.scope).credential
    checkChildScope(scope, t.url, current?.user)
    if (caller === 'public') {
      if (current && !(stateScope === t.scope && state.status === 'expired')) throw new Error('请先退出当前账号，再使用子账号密码登录或找回密码。')
    } else if (current?.user.accountKind !== 'child' || !current.user.sessionId) throw new Error('请先登录自己的子账号。')
  }
  check()
  const send = async <T>(path: string, method = 'GET', body?: unknown): Promise<T> => {
    const result = await request<T>(t, path, method, body, caller === 'child', undefined, check)
    check()
    return result
  }
  return { check, send }
}
function onlyIndependentLogin(t: AccountTarget): void {
  if (readAccountCredential(t.scope).credential?.user.accountKind === 'child') throw new Error('子账号请使用自己的密码，或联系主账号重置。')
}
async function accept(t: AccountTarget, result: AccountCredential, handoff?: () => AccountCredential, check?: () => void): Promise<AccountState> {
  assertTarget(t)
  if (!validCredential(result)) throw new Error('登录服务返回的会话无效。')
  check?.()
  handoff?.()
  const cleanupMessage = await identityCleanup()
  assertTarget(t)
  check?.()
  const previous = handoff ? handoff() : readAccountCredential(t.scope).credential
  if (handoff && cleanupMessage) throw new Error('无法安全切换，已保留主账号。' + cleanupMessage)
  if (handoff && previous?.recoveryKey && clipboard.readText() === previous.recoveryKey) clipboard.clear()
  const sameAccount = previous && previous.user.id === result.user.id && previous.user.tenantId === result.user.tenantId
  const recoveryKey = result.user.accountKind === 'child' ? undefined : result.recoveryKey || (sameAccount ? previous.recoveryKey : undefined)
  const exportedAt = sameAccount && previous.recoveryKey === recoveryKey ? previous.exportedAt : null
  const { user, accessToken, refreshToken, expiresAt } = result
  const entry = await saveAccountCredential(t.scope, { user, accessToken, refreshToken, expiresAt, recoveryKey, exportedAt })
  generation++
  const identityMessage = await committedIdentity()
  return publish(t, { status: 'authenticated', user: result.user, persistence: entry.persistence, message: cleanupMessage ?? identityMessage ?? (entry.persistence === 'session' ? '系统安全存储不可用，当前登录仅在本次运行有效。请备份登录凭证。' : null) })
}
export function configureAccountService(value: Dependencies): void {
  dependencies = value
  let lastValidation = 0
  const timer = setInterval(() => {
    let t: AccountTarget
    try { t = target() } catch { return }
    void ensureAccountSession(t).catch(() => undefined)
    if (Date.now() - lastValidation >= 60000) {
      lastValidation = Date.now()
      try {
        if (readAccountCredential(t.scope).credential && state.status !== 'expired') void accountService.getState().catch(() => undefined)
      } catch { /* A locked OS key store remains recoverable through the account UI. */ }
    }
  }, 30000)
  timer.unref()
}
/** Cancel this consumer promptly; a shared, idempotent server rotation can still finish for others. */
function waitForAccountRefresh(flight: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return flight
  return new Promise<void>((resolve, reject) => {
    const aborted = (): void => reject(signal.reason)
    signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) aborted()
    void flight.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted))
  })
}

/** A rejected access token may rotate once even if the desktop clock still considers it fresh. */
export async function ensureAccountSession(t: AccountTarget, signal?: AbortSignal, rejectedAccessToken?: string): Promise<void> {
  signal?.throwIfAborted()
  // A clock correction can make the cached token look fresh while the server
  // has already rotated it. Always join that rotation before trusting expiry.
  const running = refreshing.get(t.scope)
  if (running) return waitForAccountRefresh(running, signal)
  const entry = readAccountCredential(t.scope)
  const credential = entry.credential
  if (credential) assertAccountTransport(t.url)
  if (credential?.accessToken === 'expired_account_session') throw new AccountHttpError(401, '登录已过期，请重新登录。')
  if (!credential || (credential.accessToken !== rejectedAccessToken && Date.parse(credential.expiresAt) > Date.now() + 60000)) return
  assertAccountTransport(t.url)
  const flight = (async () => {
    try {
      const refreshRequestId = credential.refreshRequestId || randomUUID()
      // Persist before sending: after a lost response/restart the same request can be recovered.
      const pendingCredential = { ...credential, refreshRequestId }
      await saveAccountCredential(t.scope, pendingCredential)
      const refreshed = await request<AccountCredential>(t, '/refresh', 'POST', { refreshToken: credential.refreshToken, requestId: refreshRequestId })
      const current = readAccountCredential(t.scope).credential
      if (!current || current.user.id !== credential.user.id || current.user.tenantId !== credential.user.tenantId || current.refreshToken !== credential.refreshToken) return
      if (!validCredential(refreshed) || refreshed.user.id !== credential.user.id || refreshed.user.tenantId !== credential.user.tenantId) throw new Error('服务端刷新了不匹配的账号。')
      const user = { ...current.user, sessionId: refreshed.user.sessionId }
      const saved = await saveAccountCredential(t.scope, { ...refreshed, user, recoveryKey: current.recoveryKey, exportedAt: current.exportedAt })
      publish(t, { status: 'authenticated', user, persistence: saved.persistence, message: saved.persistence === 'session' ? '当前登录仅在本次运行有效，请备份登录凭证。' : null })
    } catch (error) {
      const current = readAccountCredential(t.scope).credential
      if (!current || current.user.id !== credential.user.id || current.user.tenantId !== credential.user.tenantId || current.refreshToken !== credential.refreshToken) return
      const rejected = error instanceof AccountHttpError && error.status === 401 && classifyEngineProbeAuthFailure(error.message) !== 'instance-token'
      // A network interruption must not destroy the only recoverable credential.
      if (rejected) {
        await saveAccountCredential(t.scope, { ...current, accessToken: 'expired_account_session', expiresAt: new Date(0).toISOString() })
      }
      publish(t, { status: rejected ? 'expired' : 'offline', user: current.user, message: rejected ? (current.user.accountKind === 'child' ? '登录已过期或被撤销，请使用子账号密码重新登录，或请主账号协助。' : '登录已过期或被撤销，请使用备份凭证或已绑定的第三方账号重新登录。') : '暂时无法校验登录，凭证已保留，连接恢复后会重试。' })
      throw error
    }
  })().finally(() => refreshing.delete(t.scope))
  refreshing.set(t.scope, flight)
  return waitForAccountRefresh(flight, signal)
}
async function readState(): Promise<AccountState> {
  const version = generation
  let t: AccountTarget
  try { t = target() } catch (error) { state = { ...initial(), status: 'unavailable', message: (error as Error).message }; return state }
  if (stateScope !== t.scope) { state = initial(t.url); stateScope = t.scope }
  let providerState: Pick<AccountState, 'providers' | 'registrationEnabled' | 'childPasswordAvailable' | 'firstRun' | 'bootstrapAvailable' | 'bootstrapRequiresInstanceToken'> | undefined
  try {
    const providers = await request<AccountProvider[] | { providers: AccountProvider[]; registrationEnabled: boolean; childPasswordAvailable?: boolean; firstRun?: boolean; bootstrapAvailable?: boolean; bootstrapRequiresInstanceToken?: boolean }>(t, '/providers')
    assertTarget(t)
    if (version !== generation) return state
    const list = Array.isArray(providers) ? providers : providers.providers
    if (!Array.isArray(list) || !list.every(p => p && typeof p.id === 'string' && typeof p.name === 'string' && ['oidc', 'oauth2', 'credential'].includes(p.type))) throw new Error('第三方登录列表格式无效。')
    // Provider discovery does not validate the session. Broadcasting the previous
    // signed-out snapshot here can race registration and dismiss its onboarding.
    providerState = { providers: list, registrationEnabled: Array.isArray(providers) ? true : providers.registrationEnabled, childPasswordAvailable: !Array.isArray(providers) && providers.childPasswordAvailable === true, firstRun: !Array.isArray(providers) && providers.firstRun === true, bootstrapAvailable: !Array.isArray(providers) && providers.bootstrapAvailable === true, bootstrapRequiresInstanceToken: !Array.isArray(providers) && providers.bootstrapRequiresInstanceToken === true }
    const entry = readAccountCredential(t.scope)
    if (!entry.credential) return publish(t, { ...providerState, status: 'signed-out', user: null, persistence: 'none', message: null })
    const profileRevision = profileRevisions.get(t.scope) ?? 0
    const user = await request<AccountUser>(t, '/me', 'GET', undefined, true)
    assertTarget(t)
    if (version !== generation) return state
    if (profileRevision !== (profileRevisions.get(t.scope) ?? 0)) return state
    assertUser(t, user)
    const latest = readAccountCredential(t.scope).credential
    if (!latest) return state
    const saved = await saveAccountCredential(t.scope, { ...latest, user })
    return publish(t, { ...providerState, status: 'authenticated', user, persistence: saved.persistence, message: saved.persistence === 'session' ? '当前登录仅在本次运行有效，请备份登录凭证。' : null })
  } catch (error) {
    if (version !== generation) return state
    let user: AccountUser | null = null
    try { user = readAccountCredential(t.scope).credential?.user ?? null } catch { /* Preserve unreadable encrypted data. */ }
    const unauthorized = error instanceof AccountHttpError && error.status === 401
    return publish(t, { ...providerState, status: user ? (unauthorized ? 'expired' : 'offline') : 'unavailable', user, message: error instanceof Error ? error.message : '账号服务不可用。' })
  }
}
export const accountService = {
  async setHttpTrust(serviceUrl: string, trusted: boolean, owner?: BrowserWindow | null): Promise<AccountState> {
    if (typeof serviceUrl !== 'string' || typeof trusted !== 'boolean') throw new Error('服务信任设置无效。')
    const t = target()
    if (remoteAuthTarget(serviceUrl) !== remoteAuthTarget(t.url)) throw new Error('连接已切换，请在当前服务重新确认。')
    if (trusted && getAccountTransport(t.url) === 'http-untrusted') {
      const options: MessageBoxOptions = {
        type: 'warning', title: '信任内网 HTTP 服务',
        message: '仅在你信任此网络和服务器时继续',
        detail: `${t.url}\n\nHTTP 会明文传输登录凭证及工作数据。此次确认只对这个服务地址生效。`,
        buttons: ['取消', '信任此服务'], defaultId: 0, cancelId: 0, noLink: true
      }
      const confirmed = owner && !owner.isDestroyed()
        ? await dialog.showMessageBox(owner, options)
        : await dialog.showMessageBox(options)
      if (confirmed.response !== 1) return accountService.getState()
    }
    assertTarget(t)
    saveHttpTrust(t.url, trusted)
    generation++
    stateFlight = null
    if (!trusted) externalAbort?.abort()
    const { transportChanged, identityChanged } = dep()
    if (transportChanged) await transportChanged(trusted)
    else if (!trusted) await identityChanged()
    return accountService.getState()
  },
  getState(): Promise<AccountState> {
    let scope = ''
    try { scope = target().scope } catch { /* readState supplies the actionable error */ }
    if (stateFlight && stateFlightScope === scope) return stateFlight
    stateFlightScope = scope
    const next = readState().finally(() => { if (stateFlight === next) stateFlight = null })
    stateFlight = next
    return next
  },
  family(scope: unknown) { return exclusive(async t => {
    const family = familyContext(t, scope)
    return familyOverview(await family.send('/children'), family.parent.user.id)
  }) },
  createChild(scope: unknown, name: unknown): Promise<void> { return exclusive(async t => {
    const family = familyContext(t, scope), label = familyName(name)
    const child = familyChild(await family.send('/children', 'POST', { name: label }), family.parent.user.id)
    if (child.name !== label || child.status !== 'active') throw new Error('新建子账号的结果不匹配，请刷新核对。')
  }) },
  setChildStatus(scope: unknown, childId: unknown, enabled: unknown): Promise<void> { return exclusive(async t => {
    if (typeof enabled !== 'boolean') throw new Error('子账号状态无效。')
    const family = familyContext(t, scope), id = familyChildId(childId), status = enabled ? 'active' : 'disabled'
    const child = familyChild(await family.send('/children/' + id, 'PATCH', { status }), family.parent.user.id)
    if (child.id !== id || child.status !== status) throw new Error('子账号状态与所选操作不匹配，请刷新核对。')
  }) },
  enterChild(scope: unknown, childId: unknown): Promise<AccountState> { return exclusive(async t => {
    const id = familyChildId(childId), family = familyContext(t, scope), parent = family.parent
    const backedUp = (entry: AccountCredential): boolean => !!entry.exportedAt && !!entry.recoveryKey
    let providers = new Set<string>()
    if (!backedUp(parent) && parent.user.identities.length) {
      const result = await request<AccountProvider[] | { providers?: AccountProvider[] }>(t, '/providers')
      const list = Array.isArray(result) ? result : result?.providers
      if (Array.isArray(list)) providers = new Set(list.filter(p => p && typeof p.id === 'string').map(p => p.id))
    }
    const recoverableParent = (): AccountCredential => {
      const current = family.check()
      if (!backedUp(current) && !current.user.identities.some(i => providers.has(i.providerId))) throw new Error('请先保存主账号恢复文件，或绑定可用的第三方账号，再切换此设备。')
      return current
    }
    recoverableParent()
    const result = await request(t, '/children/' + id + '/enter', 'POST', {}, true, undefined, recoverableParent)
    const next = delegatedCredential(result, parent, id)
    try { return await accept(t, next, recoverableParent) }
    catch (error) {
      // If committing locally failed, revoke only the verified, unused child session.
      if (readAccountCredential(t.scope).credential?.user.sessionId !== next.user.sessionId) try {
        await request({ ...t, headers: { ...t.headers, Authorization: 'Bearer ' + next.accessToken } }, '/logout', 'POST', { all: false })
      } catch { /* A disabled child or revoked parent also invalidates its delegated sessions. */ }
      throw error
    }
  }) },
  activatePrimary(activation: unknown): Promise<AccountState> { return exclusive(async t => {
    const code=enrollmentCode(t,activation), original=readAccountCredential(t.scope).credential
    if (!original || original.user.accountKind !== 'primary' || original.user.mainAccountActivated !== false || (activation as {userId?:unknown})?.userId!==original.user.id) throw new Error('请刷新当前个人账号后再开通。')
    await requireEnrollmentService(t)
    const before=readAccountCredential(t.scope).credential
    if (!before || before.user.id!==original.user.id || before.user.sessionId!==original.user.sessionId) throw new Error('当前登录已变化，请刷新账号状态。')
    const user=await request<AccountUser>(t,'/activation','POST',{activationCode:code},true)
    assertTarget(t); assertUser(t,user)
    const live=readAccountCredential(t.scope).credential
    if (!live || live.user.id!==original.user.id || live.user.sessionId!==user.sessionId || user.mainAccountActivated!==true) throw new Error('当前登录已变化，请刷新账号状态。')
    await saveAccountCredential(t.scope,{...live,user}); changedProfile(t.scope)
    return publish(t,{status:'authenticated',user,message:null})
  }) },
  bootstrap(input?: AccountBootstrapInput): Promise<AccountState> { return exclusive(async t => {
    if (readAccountCredential(t.scope).credential && state.status !== 'expired') throw new Error('请先退出当前账号，避免重复初始化账号。')
    if (input !== undefined && (typeof input !== 'object' || input === null || Array.isArray(input))) throw new Error('首次入住资料无效。')
    const payload = input && Object.keys(input).length > 0 ? input : {}
    return accept(t, await request<AccountCredential>(t, '/bootstrap', 'POST', payload))
  }) },
  register(activation: unknown): Promise<AccountState> { return exclusive(async t => {
    if (readAccountCredential(t.scope).credential && state.status !== 'expired') throw new Error('请先退出当前账号，避免重复创建账号。')
    const code = enrollmentCode(t, activation)
    await requireEnrollmentService(t)
    return accept(t, await request<AccountCredential>(t, '/register', 'POST', {activationCode:code}))
  }) },
  login(recoveryKey: string): Promise<AccountState> { return exclusive(async t => {
    if (typeof recoveryKey !== 'string' || !recoveryKey.trim() || recoveryKey.length > 16384) throw new Error('请输入有效登录凭证。')
    const result = await request<AccountCredential>(t, '/login', 'POST', { recoveryKey: recoveryKey.trim() })
    return accept(t, { ...result, recoveryKey: recoveryKey.trim() })
  }) },
  reauthenticate(recoveryKey: string): Promise<AccountState> { return exclusive(async t => {
    onlyIndependentLogin(t)
    if (typeof recoveryKey !== 'string' || !recoveryKey.trim() || recoveryKey.length > 4096) throw new Error('请输入有效恢复码。')
    const user = await request<AccountUser>(t, '/reauth', 'POST', { recoveryKey: recoveryKey.trim() }, true)
    assertTarget(t)
    assertUser(t, user)
    const credential = readAccountCredential(t.scope).credential
    if (!credential || !user.sessionId || user.sessionId !== credential.user.sessionId) throw new Error('重新验证返回了不同的登录会话，已保留当前登录。')
    await saveAccountCredential(t.scope, { ...credential, user })
    changedProfile(t.scope)
    return publish(t, { status: 'authenticated', user, message: null })
  }) },
  updateProfile(input: AccountProfileInput): Promise<AccountState> { return exclusive(async t => {
    const user = await request<AccountUser>(t, '/profile', 'PATCH', input, true)
    assertTarget(t)
    assertUser(t, user)
    const credential = readAccountCredential(t.scope).credential
    if (!credential) throw new Error('当前登录已结束。')
    await saveAccountCredential(t.scope, { ...credential, user })
    changedProfile(t.scope)
    return publish(t, { user })
  }) },
  logout(all = false): Promise<AccountState> {
    externalAbort?.abort()
    return exclusive(async t => {
    // DELETE needs the old account token, before /logout revokes it.
    const cleanupMessage = await identityCleanup()
    let message: string | null = null
    try { await request(t, '/logout', 'POST', { all: all === true }, true) } catch (error) {
      if (all && !(error instanceof AccountHttpError && error.status === 401)) throw error
      if (!(error instanceof AccountHttpError && error.status === 401)) message = '本机已退出；连接中断，远端会话尚未确认撤销。可从其他设备的登录设备列表撤销。'
    }
    assertTarget(t)
    generation++
    externalAbort?.abort()
    await saveAccountCredential(t.scope, null)
    const identityMessage = await committedIdentity()
    return publish(t, { status: 'signed-out', user: null, persistence: 'none', message: cleanupMessage ?? identityMessage ?? message })
  }) },
  sessions(): Promise<AccountSession[]> { return request(target(), '/sessions', 'GET', undefined, true) },
  async revokeSession(id: string): Promise<void> {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('会话标识无效。')
    await request(target(), `/sessions/${encodeURIComponent(id)}`, 'DELETE', undefined, true)
  },
  exportRecovery(owner?: BrowserWindow | null): Promise<boolean> { return exclusive(async t => {
    onlyIndependentLogin(t)
    const credential = readAccountCredential(t.scope).credential
    if (!credential) throw new Error('请先登录再备份。')
    if (!credential.recoveryKey) throw new Error('此设备没有当前恢复码，请先使用“重新生成恢复码”，再保存恢复文件。')
    const options: SaveDialogOptions = { title: '备份登录凭证（请勿分享此文件）', defaultPath: 'aether-account.json', filters: [{ name: 'Aether 账号备份', extensions: ['json'] }] }
    const picked = owner && !owner.isDestroyed() ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options)
    if (picked.canceled || !picked.filePath) return false
    assertTarget(t)
    const recoveryKey = credential.recoveryKey
    writeFileSync(picked.filePath, JSON.stringify({ version: 1, scope: t.scope === 'embedded' ? 'embedded' : 'remote', serviceUrl: t.url, userId: credential.user.id, recoveryKey }, null, 2), { mode: 0o600 })
    const latest = readAccountCredential(t.scope).credential
    if (!latest || latest.user.id !== credential.user.id || latest.recoveryKey !== recoveryKey) throw new Error('账号或恢复码已变化，请重新保存。')
    await saveAccountCredential(t.scope, { ...latest, exportedAt: new Date().toISOString() })
    publish(t, {})
    return true
  }) },
  regenerateRecovery(): Promise<AccountState> { return exclusive(async t => {
    onlyIndependentLogin(t)
    const current = readAccountCredential(t.scope).credential
    if (!current) throw new Error('请先登录再生成恢复码。')
    const result = await request<{ recoveryKey: string }>(t, '/recovery', 'POST', {}, true)
    assertTarget(t)
    const latest = readAccountCredential(t.scope).credential
    if (!latest || latest.user.id !== current.user.id || latest.user.tenantId !== current.user.tenantId || latest.user.sessionId !== current.user.sessionId) throw new Error('账号已变化，无法保存恢复码。')
    if (typeof result.recoveryKey !== 'string' || !/^aether_recovery_[A-Za-z0-9_-]{32,128}$/.test(result.recoveryKey)) throw new Error('账号服务返回的恢复码无效。')
    await saveAccountCredential(t.scope, { ...latest, recoveryKey: result.recoveryKey, exportedAt: null })
    return publish(t, { message: null })
  }) },
  copyRecovery(): Promise<void> { return exclusive(async t => {
    onlyIndependentLogin(t)
    const credential = readAccountCredential(t.scope).credential
    if (!credential?.recoveryKey) throw new Error('此设备没有当前恢复码，请先使用“重新生成恢复码”。')
    clipboard.writeText(credential.recoveryKey)
  }) },
  async importRecovery(owner?: BrowserWindow | null): Promise<AccountState | null> {
    const t = target(), originalGeneration = generation
    const options: OpenDialogOptions = { title: '导入账号备份', properties: ['openFile'], filters: [{ name: 'Aether 账号备份', extensions: ['json'] }] }
    const picked = owner && !owner.isDestroyed() ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options)
    if (picked.canceled || !picked.filePaths[0]) return null
    assertTarget(t)
    if (originalGeneration !== generation) throw new Error('账号已切换，本次导入已取消。')
    const path = picked.filePaths[0]
    if (statSync(path).size > 65536) throw new Error('备份文件过大。')
    const backup = JSON.parse(readFileSync(path, 'utf8'))
    const sameLocal = backup.scope === 'embedded' && t.scope === 'embedded'
    if (backup.version !== 1 || typeof backup.recoveryKey !== 'string' || (!sameLocal && backup.serviceUrl !== t.url)) throw new Error('备份与当前服务地址不匹配，请先连接备份对应的服务。')
    return accountService.login(backup.recoveryKey)
  },
  externalLogin(providerId: string, mode: 'login' | 'link' | 'reauth', credential?: string, activation?: unknown): Promise<AccountState> { return exclusive(async t => {
    if (typeof providerId !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(providerId) || !['login', 'link', 'reauth'].includes(mode)) throw new Error('第三方登录参数无效。')
    if (mode !== 'login') onlyIndependentLogin(t)
    if (activation !== undefined && mode !== 'login') throw new Error('开通码仅用于新建主账号。')
    const enrollment = activation === undefined ? {} : { activationCode: enrollmentCode(t, activation) }
    if (mode === 'login') {
      if (readAccountCredential(t.scope).credential && state.status !== 'expired') throw new Error('请先退出当前账号，再使用第三方登录。')
      await requireEnrollmentService(t)
    }
    const finish = async (result: AccountCredential | AccountUser): Promise<AccountState> => {
      assertTarget(t)
      if (mode === 'login') return accept(t, result as AccountCredential)
      const previous = readAccountCredential(t.scope).credential
      const user = result as AccountUser
      assertUser(t, user)
      if (!previous || user.id !== previous.user.id || user.tenantId !== previous.user.tenantId) throw new Error('绑定结果与当前账号不匹配。')
      if (mode === 'reauth' && (!user.sessionId || user.sessionId !== previous.user.sessionId)) throw new Error('重新验证返回了不同的登录会话，已保留当前登录。')
      await saveAccountCredential(t.scope, { ...previous, user })
      changedProfile(t.scope)
      return publish(t, { user, ...(mode === 'reauth' ? { status: 'authenticated' as const, message: null } : {}) })
    }
    if (credential !== undefined) {
      if (typeof credential !== 'string' || !credential.trim() || credential.length > 16384) throw new Error('第三方凭证无效。')
      return finish(await request(t, '/external/credential', 'POST', { providerId, mode, credential, ...enrollment }, mode !== 'login'))
    }
    externalAbort = new AbortController()
    const signal = externalAbort.signal
    try {
      const started = await request<{ authorizationUrl: string; flowId: string; pollToken: string }>(t, '/external/start', 'POST', { providerId, mode, ...enrollment }, mode !== 'login', signal)
      const url = new URL(started.authorizationUrl)
      if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw new Error('第三方授权地址必须使用 HTTPS。')
      await shell.openExternal(url.toString())
      const deadline = Date.now() + 5 * 60_000
      while (Date.now() < deadline) {
        assertTarget(t)
        signal.throwIfAborted()
        const result = await request<{ status: 'pending' | 'complete'; result?: AccountCredential | AccountUser }>(t, '/external/poll', 'POST', { flowId: started.flowId, pollToken: started.pollToken }, mode === 'reauth', signal)
        if (result.status === 'complete' && result.result) return finish(result.result)
        await new Promise<void>((resolve, reject) => {
          const aborted = (): void => { clearTimeout(timer); reject(new Error('已取消第三方登录。')) }
          const timer = setTimeout(() => { signal.removeEventListener('abort', aborted); resolve() }, 1500)
          signal.addEventListener('abort', aborted, { once: true })
        })
      }
      throw new Error('第三方登录已超时，请重新发起。')
    } finally { externalAbort = null }
  }) },
  async cancelExternalLogin(): Promise<void> { externalAbort?.abort() },
  childPasswordLogin(scope: unknown, name: unknown, password: unknown): Promise<AccountState> { return exclusive(async t => {
    const ctx = childPasswordContext(t, scope, 'public')
    const result = await ctx.send<unknown>('/child-password/login', 'POST', { loginName: loginValue(name), password: passwordValue(password) })
    if (!validCredential(result) || result.user.accountKind !== 'child' || !result.user.sessionId || result.user.tenantId === 'default' || Date.parse(result.expiresAt) <= Date.now()) {
      throw new Error('登录服务未返回有效的子账号会话。')
    }
    return accept(t, result, undefined, ctx.check)
  }) },
  copyChildResetCode(scope: unknown, currentPassword: unknown): Promise<void> { return exclusive(async t => {
    const ctx = childPasswordContext(t, scope, 'child')
    const response = await ctx.send<{ code: unknown }>('/child-password/reset-code', 'POST', { currentPassword: passwordValue(currentPassword) })
    ctx.check()
    clipboard.writeText(recoveryValue(response.code))
  }) },
  childPasswordRecover(scope: unknown, name: unknown, key: unknown, password: unknown): Promise<void> { return exclusive(async t => {
    await childPasswordContext(t, scope, 'public').send('/child-password/recover', 'POST', {
      loginName: loginValue(name), recoveryKey: recoveryValue(key), newPassword: passwordValue(password, true)
    })
  }) },
  getChildLoginInfo(scope: unknown, childId: unknown) { return exclusive(async t => {
    const ctx = childId === undefined ? childPasswordContext(t, scope, 'child') : familyContext(t, scope)
    return safeLoginInfo(await ctx.send(childLoginPath(childId)))
  }) },
  setManagedChildLogin(scope: unknown, childId: unknown, input: unknown) { return exclusive(async t => {
    const ctx = familyContext(t, scope)
    return safeLoginInfo(await ctx.send(childLoginPath(childId, true), 'PUT', managementFields(input)))
  }) },
  changeOwnChildPassword(scope: unknown, proof: unknown, password: unknown): Promise<void> { return exclusive(async t => {
    await childPasswordContext(t, scope, 'child').send(childLoginPath(undefined), 'POST', {
      ...childProof(proof), newPassword: passwordValue(password, true)
    })
  }) },
  unlink(providerId: string): Promise<AccountState> { return exclusive(async t => {
    onlyIndependentLogin(t)
    if (typeof providerId !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(providerId)) throw new Error('第三方标识无效。')
    const user = await request<AccountUser>(t, `/identities/${encodeURIComponent(providerId)}`, 'DELETE', undefined, true)
    const previous = readAccountCredential(t.scope).credential
    assertTarget(t)
    assertUser(t, user)
    if (!previous) throw new Error('请先登录。')
    await saveAccountCredential(t.scope, { ...previous, user })
    changedProfile(t.scope)
    return publish(t, { user })
  }) }
}
