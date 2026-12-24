import { expect, it } from 'vitest'
import { remoteRequestError } from '../engine/protocol'

it('allows remote deferred change reads without opening write or nested routes', () => {
  const path = '/changes/80ccba82-f284-411f-a7a4-c5391bc184fa'
  expect(remoteRequestError('remote', 'GET', path)).toBeNull()
  for (const method of ['POST', 'PUT', 'DELETE']) {
    expect(remoteRequestError('remote', method, path)).not.toBeNull()
  }
  for (const route of [`${path}/revert`, `${path}/keep`, '/changes/revert-batch', '/changes/keep-many']) {
    expect(remoteRequestError('remote', 'GET', route)).not.toBeNull()
  }
})


it('allows remote deferred conversation body reads without opening conversation mutations', () => {
  const path = '/conversation/message-body'
  expect(remoteRequestError('remote', 'GET', path)).toBeNull()
  for (const method of ['POST', 'PUT', 'DELETE']) expect(remoteRequestError('remote', method, path)).not.toBeNull()
})
