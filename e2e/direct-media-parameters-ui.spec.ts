/** Real Chromium interaction for directMediaV1 parameter fields, without an engine or Electron. */
import { chromium, expect, test, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { EngineModel } from '../src/renderer/src/core/engine/models'

const root = resolve(__dirname, '..')
const executablePath = [chromium.executablePath(), 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(existsSync)
test.use({ launchOptions: { executablePath }, reducedMotion: 'reduce', viewport: { width: 1100, height: 800 } })

const video: EngineModel = {
  id: 'video-main', tenantId: 'test', provider: 'fal', modelId: 'video', modelKind: 'video', isEnabled: true,
  mediaConfig: { protocol: 'fal-queue', operation: 'text-to-video' },
  declaredMediaCapabilities: { operations: [
    { operation: 'text-to-video', aspectRatios: ['9:16'], resolutions: ['720p'], durations: ['5s'] },
    { operation: 'image-to-video', aspectRatios: ['21:9'], resolutions: ['1080p'], durations: ['12s'] }
  ] },
  apiKey: '', baseUrl: 'https://example.invalid', createdAt: 1, updatedAt: 1
}
const tts: EngineModel = {
  id: 'tts-main', tenantId: 'test', provider: 'elevenlabs', modelId: 'tts', modelKind: 'audio', isEnabled: true,
  mediaConfig: { protocol: 'elevenlabs-tts', operation: 'text-to-speech' },
  apiKey: '', baseUrl: 'https://example.invalid', createdAt: 1, updatedAt: 1
}

let script: string, css: string
test.beforeAll(async () => {
  const result = await build({
    stdin: { resolveDir: root, sourcefile: 'direct-media-parameters-fixture.tsx', loader: 'tsx', contents: `
      import { useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import '@renderer/assets/app.css'
      import { MediaTurnParameters } from '@renderer/features/composer/MediaTurnParameters'
      import { editMediaTurnDraft, mediaTurnDraftIssue } from '@renderer/core/engine/media-turn-draft'
      function Fixture() {
        const model = window.fixtureModel
        const [draft, setDraft] = useState()
        const models = { [model.modelKind === 'video' ? 'video' : 'audioTts']: model }
        const issue = mediaTurnDraftIssue(draft, models, true)
        return <>
          <MediaTurnParameters models={models} draft={draft} issue={issue} imageEdit={false} directMode disabled={false}
            onEdit={(slot, connectionId, field, value) => setDraft(before => editMediaTurnDraft(before, slot, connectionId, field, value))}
            onClear={() => setDraft(undefined)} />
          <button type="button" disabled={Boolean(issue)}>生成</button>
        </>
      }
      createRoot(document.getElementById('fixture')).render(<Fixture />)
    ` },
    bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', write: false,
    outfile: resolve(root, '.e2e-tmp/direct-media-parameters-ui/fixture.js'),
    tsconfig: resolve(root, 'tsconfig.web.json'), define: { 'process.env.NODE_ENV': '"test"' }
  })
  script = result.outputFiles.find(file => file.path.endsWith('.js'))!.text
  css = result.outputFiles.find(file => file.path.endsWith('.css'))!.text
})

async function open(page: Page, model: EngineModel): Promise<void> {
  await page.evaluate(value => { window.fixtureModel = value }, model)
  await page.setContent('<!doctype html><html lang="zh-CN" data-appearance="light"><body><main id="fixture" style="margin-top:600px"></main></body></html>')
  await page.addStyleTag({ content: css })
  await page.addScriptTag({ content: script })
  await expect(page.getByRole('group', { name: '本轮媒体参数' })).toBeVisible()
}

test('direct video shows only its slot and text-to-video declarations', async ({ page }) => {
  await open(page, video)
  await expect(page.getByRole('group', { name: '本轮视频参数' })).toBeVisible()
  await expect(page.getByRole('group', { name: '本轮配音参数' })).toHaveCount(0)
  await expect(page.getByRole('group', { name: '本轮音乐参数' })).toHaveCount(0)
  const aspect = page.getByRole('combobox', { name: '本轮视频画幅' })
  for (const input of [aspect, page.getByRole('combobox', { name: '本轮视频时长' })]) {
    await expect(input).toHaveAttribute('placeholder', '跟随模型默认')
    expect(await input.evaluate(node => node.getBoundingClientRect().width)).toBeGreaterThanOrEqual(140)
  }
  await aspect.click()
  const presets = page.getByRole('listbox', { name: '本轮视频画幅预设' })
  const [presetBounds, aspectBounds] = await Promise.all([presets.boundingBox(), aspect.boundingBox()])
  expect(presetBounds!.y + presetBounds!.height).toBeLessThanOrEqual(aspectBounds!.y)
  await expect(presets.getByRole('option', { name: '9:16 竖幅宽屏', exact: true })).toBeVisible()
  await expect(presets.getByRole('option', { name: /21:9/ })).toHaveCount(0)
  await presets.getByRole('option', { name: '9:16 竖幅宽屏', exact: true }).click()
  await expect(aspect).toHaveValue('9:16')
  await expect(page.getByRole('combobox', { name: '本轮视频时长' })).toHaveValue('')
  await expect(page.getByRole('combobox', { name: '本轮视频清晰度' })).toHaveCount(0)
  await page.getByRole('button', { name: '本轮视频更多参数', exact: true }).click()
  const more = page.getByRole('dialog', { name: '本轮视频更多参数', exact: true })
  const resolution = more.getByRole('combobox', { name: '本轮视频清晰度', exact: true })
  await resolution.focus()
  await resolution.fill('720p')
  await page.getByRole('button', { name: '关闭本轮视频更多参数', exact: true }).click()
  await expect(more).toHaveCount(0)
  await expect(page.getByRole('combobox', { name: '本轮视频画幅' })).toBeVisible()
  await expect(page.getByRole('combobox', { name: '本轮视频时长' })).toBeVisible()
  await page.getByRole('button', { name: '本轮视频更多参数', exact: true }).click()
  await expect(more.getByRole('combobox', { name: '本轮视频清晰度', exact: true })).toHaveValue('720p')
  await page.getByRole('combobox', { name: '本轮视频画幅' }).click()
  await expect(more).toHaveCount(0)
  await page.getByRole('combobox', { name: '本轮视频时长' }).click()
  await expect(page.getByRole('listbox', { name: '本轮视频时长预设' }).getByRole('option', { name: '5s', exact: true })).toBeVisible()
  await expect(page.getByRole('listbox', { name: '本轮视频时长预设' }).getByRole('option', { name: '12s', exact: true })).toHaveCount(0)
})

test('direct TTS requires a voice and limits speed presets while allowing custom values', async ({ page }) => {
  await open(page, tts)
  const send = page.getByRole('button', { name: '生成', exact: true })
  await expect(page.getByRole('status')).toContainText('请选择配音音色')
  await expect(send).toBeDisabled()
  const voice = page.getByRole('textbox', { name: '本轮配音音色 ID' })
  await voice.fill('narrator')
  await expect(send).toBeEnabled()
  await page.getByRole('button', { name: '本轮配音更多参数' }).click()
  const speed = page.getByRole('combobox', { name: '本轮配音语速' })
  await speed.click()
  const options = page.getByRole('listbox', { name: '本轮配音语速预设' }).getByRole('option')
  await expect(options).toHaveCount(4)
  await expect(options.locator('.media-preset-input__option-value')).toHaveText(['0.7×', '0.8×', '1×', '1.2×'])
  await expect(options.locator('.media-preset-input__option-note')).toHaveText(Array(4).fill('支持 0.7–1.2×，可输入自定义倍率'))
  await speed.fill('1.1')
  await expect(send).toBeEnabled()
  await speed.fill('1.21')
  await expect(send).toBeDisabled()
  await expect(page.getByRole('status')).toContainText('直接媒体生成请求无效')
})
