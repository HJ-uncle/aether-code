/** Engine log history is available to renderers that subscribe after startup. */
import { expect, test } from '@playwright/test'
import { getEngineLogHistory, logger } from '../src/main/engine/logger'

test('engine startup errors remain available for late renderer subscriptions', () => {
  const marker = `engine-log-history-${Date.now()}`

  logger.error(marker)

  const history = getEngineLogHistory()
  expect(history.at(-1)).toMatchObject({ level: 'error', line: marker })
})
