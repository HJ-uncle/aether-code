import { expect, it, vi } from 'vitest'
import { once } from 'node:events'
import { connect } from 'node:net'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listenForInstaller } from '../updates/installer-exit'
import { acquireUpdateGate, inspectUpdateBlocker } from '../updates/readiness'

vi.mock('../updates/readiness', () => ({ acquireUpdateGate: vi.fn(), inspectUpdateBlocker: vi.fn() }))

it('only quits the targeted idle client after the second check under the gate', async () => {
  const name = randomUUID()
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(tmpdir(), name)
  const quit = vi.fn(), release = vi.fn()
  const server = listenForInstaller(quit, () => false, pipe, 'fixture.exe')
  await once(server, 'listening')
  async function request(target = 'fixture.exe'): Promise<string> {
    const client = connect(pipe)
    client.write(target + '\r\n')
    let data = ''
    for await (const chunk of client) data += chunk.toString()
    return data.trim()
  }
  try {
    expect(await request('other.exe')).toBe('unknown')
    vi.mocked(inspectUpdateBlocker).mockResolvedValueOnce('任务').mockResolvedValue(null)
    expect(await request()).toBe('busy')
    expect(acquireUpdateGate).not.toHaveBeenCalled()
    vi.mocked(acquireUpdateGate).mockRejectedValueOnce(new Error('race')).mockResolvedValue(release)
    expect(await request()).toBe('unknown')
    expect(quit).not.toHaveBeenCalled()
    expect(await request()).toBe('closing')
    expect(quit).toHaveBeenCalledTimes(1)
    expect(release).not.toHaveBeenCalled()
  } finally {
    server.close()
  }
})
