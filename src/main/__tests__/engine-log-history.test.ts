/** Engine log history is available to renderers that subscribe after startup. */
import { expect, test } from 'vitest'
import { getEngineLogHistory, logger } from '../engine/logger'

test('engine startup errors remain available for late renderer subscriptions', () => {
  const marker = `engine-log-history-${Date.now()}`

  logger.error(marker)

  const history = getEngineLogHistory()
  expect(history.at(-1)).toMatchObject({ level: 'error', line: marker })
})
