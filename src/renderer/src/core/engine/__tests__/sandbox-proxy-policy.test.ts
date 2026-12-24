import { afterEach, describe, expect, it, vi } from 'vitest'

const mockRequest = vi.fn()

vi.mock('../client', () => ({
  request: (...args: unknown[]) => mockRequest(...args)
}))

import {
  DEFAULT_NETWORK_POLICY_CONFIG,
  getNetworkPolicy,
  normalizeNetworkPolicyConfig,
  parseDomainListInput,
  updateNetworkPolicy
} from '../security'

afterEach(() => {
  mockRequest.mockReset()
})

describe('sandbox proxy network policy client helpers', () => {
  it('parses, normalizes and deduplicates multi-format domain allowlists', () => {
    expect(
      parseDomainListInput(' https://Registry.NPMJS.org/pkg \n *.github.com, pypi.org:443; github.com.\nregistry.npmjs.org ')
    ).toEqual(['registry.npmjs.org', '*.github.com', 'pypi.org', 'github.com'])
  })

  it('normalizes partial payloads safely and preserves sandboxProxyEnabled', () => {
    const normalized = normalizeNetworkPolicyConfig({
      sandboxProxyEnabled: true,
      allowDomains: ['Registry.Npmjs.Org', ''],
      sandboxAllowedPorts: [443, 99999, -1]
    })
    expect(normalized.sandboxProxyEnabled).toBe(true)
    expect(normalized.allowDomains).toEqual(['registry.npmjs.org'])
    expect(normalized.sandboxAllowedPorts).toEqual([443])
    expect(normalized.blockPrivateIP).toBe(true)
  })

  it('gracefully degrades when legacy engines return 404/501 for /security/network-policy', async () => {
    mockRequest.mockResolvedValueOnce({
      ok: false,
      code: 404,
      message: 'Cannot GET /api/v1/security/network-policy'
    })
    const loaded = await getNetworkPolicy()
    expect(loaded).toEqual(DEFAULT_NETWORK_POLICY_CONFIG)

    mockRequest.mockResolvedValueOnce({
      ok: false,
      code: 501,
      message: 'Not Implemented'
    })
    const saved = await updateNetworkPolicy({
      sandboxProxyEnabled: true,
      allowDomains: ['registry.npmjs.org']
    })
    expect(saved.sandboxProxyEnabled).toBe(true)
    expect(saved.allowDomains).toEqual(['registry.npmjs.org'])
  })
})
