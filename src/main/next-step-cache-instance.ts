import { join } from 'node:path'
import { app } from 'electron'
import { NextStepCacheStore } from './next-step-cache'

export const nextStepCacheStore = new NextStepCacheStore(
  join(app.getPath('userData'), 'next-step-recommendations.db')
)
