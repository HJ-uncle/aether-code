import { expect, it } from 'vitest'
import { remoteRequestError } from '../engine/protocol'

it('allows only a POST for discovery on a specific saved remote model', () => {
  const route = '/models/saved-1/discover-capabilities'
  expect(remoteRequestError('remote', 'POST', route)).toBeNull()
  expect(remoteRequestError('remote', 'POST', `/api/v1${route}`)).toBeNull()
  for (const method of ['GET', 'PUT', 'DELETE']) expect(remoteRequestError('remote', method, route)).not.toBeNull()
  for (const path of ['/models/discover-capabilities', `${route}/other`, `${route}-other`]) {
    expect(remoteRequestError('remote', 'POST', path)).not.toBeNull()
  }
})
