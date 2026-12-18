export const UPDATE_IPC = {
  snapshot: 'updates:snapshot',
  check: 'updates:check',
  download: 'updates:download',
  cancelDownload: 'updates:cancel-download',
  install: 'updates:install',
  configure: 'updates:configure',
  changed: 'updates:changed'
} as const

export interface UpdatePreferences {
  autoCheck: boolean
  autoDownload: boolean
  installOnExit: boolean
  channel: 'stable' | 'beta'
}
export interface UpdateSnapshot {
  revision: number
  currentVersion: string
  targetVersion: string | null
  phase:
    | 'disabled'
    | 'idle'
    | 'checking'
    | 'available'
    | 'downloading'
    | 'verifying'
    | 'ready'
    | 'deferred'
    | 'preparing'
    | 'failed'
  receivedBytes: number
  totalBytes: number | null
  error: string | null
  preferences: UpdatePreferences
}
export interface InstallRequest {
  mode: 'on-exit' | 'restart'
  expectedVersion: string
}
export interface UpdatesApi {
  getSnapshot(): Promise<UpdateSnapshot>
  check(): Promise<UpdateSnapshot>
  download(): Promise<UpdateSnapshot>
  cancelDownload(): Promise<UpdateSnapshot>
  configure(patch: Partial<UpdatePreferences>): Promise<UpdateSnapshot>
  install(input: InstallRequest): Promise<UpdateSnapshot>
  onChanged(listener: (snapshot: UpdateSnapshot) => void): () => void
}
