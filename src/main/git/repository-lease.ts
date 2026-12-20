import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { repositoryOwnerIdentity, openRepositoryProcessScope, auditRepositoryJob, type ProcessIdentity, type RepositoryProcessScope, type NativeAudit } from './repository-process.js'

export interface RepositoryLeaseOwner {
  schema: 3; protocol: 'windows-job-v1'; generation: string; acquiredAt: string; resource: string
  owner: ProcessIdentity; supervisor?: ProcessIdentity; jobName: string
  phase: 'reserved' | 'supervising' | 'quarantined'; diagnostic?: string
  access?: 'read' | 'write'
  bindingLease?: {file:string;generation:string;pid:number;root:string;epoch:string}
}
export interface RepositoryLeaseState { busy: boolean; recoverable: boolean; reason?: string; generation?: string; owner?: RepositoryLeaseOwner; native?: NativeAudit }
export interface RepositoryLease { readonly owner: RepositoryLeaseOwner; assertOwned(): void; update(patch: Pick<RepositoryLeaseOwner,'phase'> & Partial<Pick<RepositoryLeaseOwner,'supervisor'|'diagnostic'>>): void; release(): void }

export type RepositoryExecutionDisposition = 'not_started' | 'may_have_effects'
/** Only an admission refusal certifies replay safety. Native closure and lease
 * recovery certify that writers stopped, never that their changes rolled back. */
export function repositoryFailureMetadata(error: unknown): { executionDisposition: RepositoryExecutionDisposition; errorCode?: 'git-busy' | 'git-orphan' | 'git-quarantined' } {
  const value=error as {executionDisposition?:unknown;code?:unknown;errorCode?:unknown} | null
  return {executionDisposition:value?.executionDisposition==='not_started'?'not_started':'may_have_effects',
    ...(value?.code==='GIT_REPOSITORY_BUSY'?{errorCode:value.errorCode==='git-orphan'?'git-orphan' as const:'git-busy' as const}:
      value?.code==='GIT_REPOSITORY_QUARANTINED'?{errorCode:'git-quarantined' as const}:{})}
}

async function fileExistsAsync(file: string): Promise<boolean> {
  try { await fsp.access(file); return true } catch { return false }
}

function parseNativeClosure(owner: RepositoryLeaseOwner, raw: string): unknown {
  const value: unknown=JSON.parse(raw)
  if(!value || typeof value!=='object')throw new Error('Native closure receipt is invalid')
  const receipt=value as {protocol?:string;jobName?:string;ownerPid?:number;ownerBirth?:string;supervisorPid?:number;supervisorBirth?:string;activeProcesses?:number}
  if(receipt.protocol!==owner.protocol || receipt.jobName!==owner.jobName || receipt.ownerPid!==owner.owner.pid || receipt.ownerBirth!==owner.owner.birth ||
    !owner.supervisor || receipt.supervisorPid!==owner.supervisor.pid || receipt.supervisorBirth!==owner.supervisor.birth || receipt.activeProcesses!==0)throw new Error('Native closure identity does not match this lease')
  return value
}

async function nativeClosureAsync(owner: RepositoryLeaseOwner): Promise<unknown> {
  const file=`${owner.resource}.native-close-${owner.generation}.json`
  const stat=await fsp.lstat(file)
  if(stat.isSymbolicLink() || stat.size>16*1024)throw new Error('Native closure receipt is untrusted')
  return parseNativeClosure(owner, await fsp.readFile(file,'utf8'))
}

function parseOwner(raw: string, resourceFile: string): RepositoryLeaseOwner {
  const value: unknown=JSON.parse(raw)
  if(!value || typeof value!=='object') throw new Error('Repository lease metadata is untrusted')
  const item=value as Partial<RepositoryLeaseOwner>
  if(item.schema!==3 || item.protocol!=='windows-job-v1' || typeof item.generation!=='string' || !/^[0-9a-f-]{36}$/i.test(item.generation) ||
     item.jobName!==`Local\\AetherGit-${item.generation}` || typeof item.resource!=='string' || !path.isAbsolute(item.resource) ||
     !item.owner || !Number.isSafeInteger(item.owner.pid) || item.owner.pid<=0 || !/^\d{15,20}$/.test(item.owner.birth) ||
     !['reserved','supervising','quarantined'].includes(item.phase??'') || typeof item.acquiredAt!=='string') throw new Error('Repository lease is legacy or unverifiable; verified migration is required')
  if(item.supervisor && (!Number.isSafeInteger(item.supervisor.pid) || item.supervisor.pid<=0 || !/^\d{15,20}$/.test(item.supervisor.birth))) throw new Error('Repository supervisor identity is untrusted')
  if(path.resolve(item.resource)!==path.resolve(resourceFile)) throw new Error('Repository lease resource identity does not match')
  return item as RepositoryLeaseOwner
}

function readOwner(file: string, resourceFile=file): RepositoryLeaseOwner | undefined {
  try {
    const stat=fs.lstatSync(file)
    if(stat.isSymbolicLink() || stat.size>16*1024) throw new Error('Repository lease metadata is untrusted')
    return parseOwner(fs.readFileSync(file,'utf8'), resourceFile)
  } catch(error) {if((error as NodeJS.ErrnoException).code==='ENOENT') return undefined;throw error}
}

async function readOwnerAsync(file: string, resourceFile=file): Promise<RepositoryLeaseOwner | undefined> {
  try {
    const stat=await fsp.lstat(file)
    if(stat.isSymbolicLink() || stat.size>16*1024) throw new Error('Repository lease metadata is untrusted')
    return parseOwner(await fsp.readFile(file,'utf8'), resourceFile)
  } catch(error) {if((error as NodeJS.ErrnoException).code==='ENOENT') return undefined;throw error}
}
export async function recoveredRepositoryOwner(file: string, generation: string): Promise<RepositoryLeaseOwner> {
  if(!/^[0-9a-f-]{36}$/i.test(generation))throw new Error('Recovery requires the current lease generation')
  const owner=await readOwnerAsync(`${file}.recovered-${generation}.json`,file)
  if(!owner || owner.generation!==generation || !(await auditRepositoryJob(owner.jobName,owner.owner,owner.supervisor)).verified)throw new Error('Archived Git recovery is unverified')
  if(owner.supervisor)await nativeClosureAsync(owner)
  return owner
}
export async function repositoryLeaseStatus(file: string): Promise<RepositoryLeaseState> {
  let owner: RepositoryLeaseOwner | undefined
  try {owner=await readOwnerAsync(file)} catch(error) {return{busy:true,recoverable:false,reason:error instanceof Error?error.message:String(error)}}
  if(!owner) return{busy:false,recoverable:false}
  try {
    const native=await auditRepositoryJob(owner.jobName,owner.owner,owner.supervisor)
    const verified=native.verified && (owner.phase==='reserved' && !owner.supervisor || !!(await nativeClosureAsync(owner)))
    return{busy:true,recoverable:verified,generation:owner.generation,owner,native,reason:verified?'Original owner and supervisor have ended; native closure recorded zero members and the named job no longer exists.':'The original operation is still running or its process group has not been verified closed.'}
  } catch(error) {return{busy:true,recoverable:false,generation:owner.generation,owner,reason:error instanceof Error?error.message:String(error)}}
}
async function busy(file: string): Promise<Error> {
  const state=await repositoryLeaseStatus(file)
  const error=new Error(state.recoverable?'Git operation left a verified orphan lease. Recover the interrupted operation, then retry.':`Git repository is busy. Retry after the current operation ends. ${state.reason??''}`)
  Object.assign(error,{code:'GIT_REPOSITORY_BUSY',errorCode:state.recoverable?'git-orphan':'git-busy',executionDisposition:'not_started',leaseFile:file,leaseState:state})
  return error
}
export async function rejectBusyRepositoryLease(file:string):Promise<never> {throw await busy(file)}

/** Clone has no .git common directory yet. Its destination reservation is
 * outside the empty target, and remains visible until native audit and any
 * owned partial-directory cleanup finish. Ordinary operations retry/re-resolve
 * after that reservation ends rather than adopting its temporary lock path. */
export function cloneDestinationLock(target:string):string {
  const parent=fs.realpathSync(path.dirname(target))
  const canonical=path.join(parent,path.basename(target))
  const key=createHash('sha256').update(process.platform==='win32'?canonical.toLowerCase():canonical).digest('hex')
  return path.join(parent,'.ae','git-clones',`${key}.lock`)
}
export function activeCloneRepositoryLease(cwd:string):string|undefined {
  let current=fs.realpathSync(cwd)
  for(;;) {
    const file=cloneDestinationLock(current)
    if(fs.existsSync(file))return file
    const parent=path.dirname(current);if(parent===current)break;current=parent
  }
  return undefined
}
export function prepareCloneDestinationLock(target:string):string {
  const file=cloneDestinationLock(target)
  for(const directory of [path.dirname(path.dirname(file)),path.dirname(file)]) {
    try{const stat=fs.lstatSync(directory);if(stat.isSymbolicLink() || !stat.isDirectory())throw new Error('Clone reservation directory is not a physical owned directory')}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;fs.mkdirSync(directory)}
  }
  return file
}
interface SharedReadLeaseEntry {
  baseLease: RepositoryLease
  readers: number
  releasing: boolean
}

const inProcessReadLeases = new Map<string, SharedReadLeaseEntry>()
const inProcessReadPending = new Map<string, Promise<SharedReadLeaseEntry>>()

function leaseMapKey(file: string): string {
  const resolved = path.resolve(file)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function createSharedReaderHandle(key: string, entry: SharedReadLeaseEntry): RepositoryLease {
  const generation = randomUUID()
  const readerOwner: RepositoryLeaseOwner = {
    ...entry.baseLease.owner,
    generation,
    acquiredAt: new Date().toISOString(),
    jobName: `Local\\AetherGit-${generation}`,
    phase: 'reserved',
    supervisor: undefined,
    diagnostic: undefined,
    access: 'read'
  }
  let released = false
  const assertOwned = (): void => {
    if (released) throw new Error('Repository lease generation changed; operation rejected')
    entry.baseLease.assertOwned()
  }
  return {
    owner: readerOwner,
    assertOwned,
    update(patch) {
      assertOwned()
      Object.assign(readerOwner, patch)
      if (patch.phase === 'quarantined') {
        if (inProcessReadLeases.get(key) === entry) inProcessReadLeases.delete(key)
        entry.baseLease.update(patch)
      }
    },
    release() {
      if (released) return
      released = true
      entry.readers -= 1
      if (entry.readers <= 0 && !entry.releasing) {
        entry.releasing = true
        if (inProcessReadLeases.get(key) === entry) inProcessReadLeases.delete(key)
        entry.baseLease.release()
      }
    }
  }
}

async function acquirePhysicalRepositoryLease(file: string, waitMs=0, bindingLease?: RepositoryLeaseOwner['bindingLease'], access: 'read' | 'write' = 'write'): Promise<RepositoryLease> {
  const deadline=Date.now()+Math.max(0,Math.min(waitMs,30_000))
  const readerDeadline=Date.now()+30_000
  let nextOrphanAudit=0
  for(;;) {
    if(await fileExistsAsync(file+'.recovery.lock')) {if(Date.now()>=deadline)throw new Error('Git recovery is in progress; retry after it completes');await new Promise(resolve=>setTimeout(resolve,25));continue}
    const owner: RepositoryLeaseOwner={schema:3,protocol:'windows-job-v1',generation:randomUUID(),acquiredAt:new Date().toISOString(),resource:path.resolve(file),owner:{...(await repositoryOwnerIdentity())},jobName:'',phase:'reserved',access,...(bindingLease?{bindingLease}:{})}
    owner.jobName=`Local\\AetherGit-${owner.generation}`
    await fsp.mkdir(path.dirname(file),{recursive:true})
    let handle: fsp.FileHandle
    try {handle=await fsp.open(file,'wx',0o600)} catch(error) {
      if((error as NodeJS.ErrnoException).code!=='EEXIST') throw error
      // A background status/branch refresh must not make an explicit stage
      // fail. Waiting behind a reader cannot replay a preceding write. Unknown
      // or write leases remain fail-fast, including a writer replacing a read.
      const holder=await readOwnerAsync(file)
      if(!holder)continue
      const waitingForReader=access==='write' && holder.access==='read' && holder.phase!=='quarantined'
      const until=waitingForReader?readerDeadline:deadline
      const now=Date.now()
      if(now>=until)throw await busy(file)
      if(now>=nextOrphanAudit) {
        nextOrphanAudit=now+250
        if((await repositoryLeaseStatus(file)).recoverable)throw await busy(file)
      }
      await new Promise(resolve=>setTimeout(resolve,Math.min(25,until-Date.now())));continue
    }
    try {await handle.writeFile(JSON.stringify(owner)+'\n');await handle.sync()} finally {await handle.close()}
    if(await fileExistsAsync(file+'.recovery.lock')) {if((await readOwnerAsync(file))?.generation===owner.generation)await fsp.unlink(file).catch(()=>{});if(Date.now()>=deadline)throw new Error('Git recovery is in progress; retry after it completes');continue}
    let released=false
    const assertOwned=()=>{if(released || readOwner(file)?.generation!==owner.generation) throw new Error('Repository lease generation changed; operation rejected')}
    return {owner,assertOwned,update(patch) {
      assertOwned(); const next={...owner,...patch};const temporary=`${file}.${owner.generation}.tmp`
      fs.writeFileSync(temporary,JSON.stringify(next)+'\n',{flag:'wx',mode:0o600})
      try {const descriptor=fs.openSync(temporary,'r+');try{fs.fsyncSync(descriptor)}finally{fs.closeSync(descriptor)};assertOwned();fs.renameSync(temporary,file);Object.assign(owner,patch)}
      catch(error){fs.rmSync(temporary,{force:true});throw error}
    },release(){if(released)return;assertOwned();fs.unlinkSync(file);released=true}}
  }
}

export async function acquireRepositoryLease(file: string, waitMs=0, bindingLease?: RepositoryLeaseOwner['bindingLease'], access: 'read' | 'write' = 'write'): Promise<RepositoryLease> {
  if (access === 'read') {
    const key = leaseMapKey(file)
    for (;;) {
      const existing = inProcessReadLeases.get(key)
      if (existing && !existing.releasing) {
        try {
          existing.baseLease.assertOwned()
          existing.readers += 1
          return createSharedReaderHandle(key, existing)
        } catch {
          if (inProcessReadLeases.get(key) === existing) inProcessReadLeases.delete(key)
        }
      }
      const pending = inProcessReadPending.get(key)
      if (pending) {
        try {
          const entry = await pending
          if (!entry.releasing && inProcessReadLeases.get(key) === entry) {
            entry.baseLease.assertOwned()
            entry.readers += 1
            return createSharedReaderHandle(key, entry)
          }
        } catch {
          // Fall through and let this caller attempt acquisition or surface the error.
        }
        continue
      }
      const creation = acquirePhysicalRepositoryLease(file, waitMs, bindingLease, 'read').then((baseLease) => {
        const entry: SharedReadLeaseEntry = { baseLease, readers: 1, releasing: false }
        inProcessReadLeases.set(key, entry)
        return entry
      })
      inProcessReadPending.set(key, creation)
      try {
        const entry = await creation
        return createSharedReaderHandle(key, entry)
      } finally {
        if (inProcessReadPending.get(key) === creation) inProcessReadPending.delete(key)
      }
    }
  }
  return acquirePhysicalRepositoryLease(file, waitMs, bindingLease, access)
}

/** Recovery is explicit and fenced by generation. PID absence alone cannot
 * prove a detached hook stopped: the OS must also report the named job absent. */
export async function recoverRepositoryLease(file: string, expectedGeneration: string): Promise<RepositoryLeaseState> {
  if(!/^[0-9a-f-]{36}$/i.test(expectedGeneration)) throw new Error('Recovery requires the current lease generation')
  const recoveryFile=file+'.recovery.lock';let handle: fsp.FileHandle
  try {handle=await fsp.open(recoveryFile,'wx',0o600)} catch(error) {if((error as NodeJS.ErrnoException).code==='EEXIST')throw new Error('Git recovery is already running');throw error}
  try {
    await handle.writeFile(JSON.stringify({pid:process.pid,generation:expectedGeneration})+'\n');await handle.sync()
    const state=await repositoryLeaseStatus(file)
    if(!state.busy || state.generation!==expectedGeneration || !state.owner || !state.recoverable || !state.native?.verified) throw new Error(`Git lease recovery was refused: ${state.reason??'generation changed'}`)
    // Recheck immediately before moving evidence: a newly acquired lease is
    // never removed on the strength of a previous owner's audit.
    const current=await readOwnerAsync(file)
    if(current?.generation!==expectedGeneration || !(await auditRepositoryJob(current.jobName,current.owner,current.supervisor)).verified) throw new Error('Git lease recovery identity changed')
    const archive=`${file}.recovered-${expectedGeneration}.json`
    if(await fileExistsAsync(archive))throw new Error('Recovery archive already exists')
    await fsp.rename(file,archive)
    await fsp.writeFile(archive+'.audit.json',JSON.stringify({recoveredAt:new Date().toISOString(),state},null,2)+'\n',{flag:'wx',mode:0o600})
    return{busy:false,recoverable:false}
  } finally {await handle.close();await fsp.unlink(recoveryFile).catch(()=>{})}
}

export async function withRepositoryLease<T>(file: string, action: (scope: RepositoryProcessScope, assertOwned:()=>void)=>Promise<T>, waitMs=0, bindingLease?: RepositoryLeaseOwner['bindingLease'], access: 'read' | 'write' = 'write'): Promise<T> {
  const lease=await acquireRepositoryLease(file,waitMs,bindingLease,access)
  let scope: RepositoryProcessScope | undefined, result: T | undefined, failure: unknown
  try {
    scope=await openRepositoryProcessScope(lease.owner.jobName,`${file}.native-close-${lease.owner.generation}.json`,supervisor=>lease.update({phase:'supervising',supervisor}))
    const containedScope=scope
    const leasedScope:RepositoryProcessScope={...scope,run(file,args,options){
      const beforeDispatch=options.beforeDispatch
      return containedScope.run(file,args,{...options,beforeDispatch:()=>{lease.assertOwned();beforeDispatch?.()}})
    }}
    lease.assertOwned();result=await action(leasedScope,lease.assertOwned)
  } catch(error) {failure=error}
  let cleanupFailure: unknown
  try {
    if(scope) await scope.close()
    const proof=await auditRepositoryJob(lease.owner.jobName,lease.owner.owner,lease.owner.supervisor)
    if(proof.jobExists || proof.supervisorAlive || !proof.empty) throw new Error('Git process scope cleanup is unconfirmed')
    const closure=lease.owner.supervisor?await nativeClosureAsync(lease.owner):undefined
    await fsp.writeFile(file+'.last-audit.json',JSON.stringify({generation:lease.owner.generation,finishedAt:new Date().toISOString(),scopeAudits:scope?.audits??[],proof,closure,failure:failure instanceof Error?failure.message:failure?String(failure):undefined},null,2)+'\n',{mode:0o600})
    lease.release()
    if(closure)try{await fsp.rm(`${file}.native-close-${lease.owner.generation}.json`,{force:true})}catch{/* Completed proof may remain for audit if a filesystem observer briefly holds it. */}
  } catch(error) {
    cleanupFailure=error
    try {lease.update({phase:'quarantined',diagnostic:error instanceof Error?error.message:String(error)})} catch { /* Changed ownership must not overwrite the new generation. */ }
  }
  if(cleanupFailure) {const error=new Error(`Git repository remains quarantined: ${cleanupFailure instanceof Error?cleanupFailure.message:String(cleanupFailure)}`);Object.assign(error,{code:'GIT_REPOSITORY_QUARANTINED',executionDisposition:'may_have_effects',leaseFile:file,cause:failure});throw error}
  if(failure) throw Object.assign(failure instanceof Error?failure:new Error(String(failure)),{executionDisposition:'may_have_effects'})
  if(result && typeof result==='object' && 'success' in result && result.success===false)Object.assign(result,{executionDisposition:'may_have_effects'})
  return result as T
}

/** Read metadata rather than executing Git before taking its repository lock.
 * Linked worktrees resolve to their canonical shared common directory. */
export async function physicalRepositoryLock(cwd: string, prepareInit=false): Promise<string> {
  const canonical=await fsp.realpath(cwd)
  const clone=activeCloneRepositoryLease(canonical);if(clone)await rejectBusyRepositoryLease(clone)
  if(prepareInit && !(await fileExistsAsync(path.join(canonical,'.git')))) await fsp.mkdir(path.join(canonical,'.git'))
  let candidate=canonical
  for(;;) {
    const marker=path.join(candidate,'.git')
    if(await fileExistsAsync(marker)) {
      let directory: string
      if((await fsp.stat(marker)).isDirectory()) directory=await fsp.realpath(marker)
      else {const match=/^gitdir: ([^\r\n]+)\r?\n?$/.exec(await fsp.readFile(marker,'utf8'));if(!match)throw new Error('Git directory pointer is invalid');directory=await fsp.realpath(path.resolve(candidate,match[1]))}
      const commonFile=path.join(directory,'commondir')
      if(await fileExistsAsync(commonFile)) directory=await fsp.realpath(path.resolve(directory,(await fsp.readFile(commonFile,'utf8')).trim()))
      return path.join(directory,'.aether-operation.lock')
    }
    const parent=path.dirname(candidate);if(parent===candidate)break;candidate=parent
  }
  return path.join(canonical,'.ae','git-operation.lock')
}
