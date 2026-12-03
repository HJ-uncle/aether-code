/** Verify automatic companion reads stay with the selected TOML, project only model
 * metadata, and leave missing, relocated or oversized files for manual selection. */
import { expect, test } from '@playwright/test'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { readSelectedCodexCatalog } from '../src/main/fs/codex-catalog-import'
import { CODEX_MODEL_CATALOG_MAX_BYTES } from '../src/shared/codex-model-catalog'

const root = resolve(__dirname, '../.e2e-tmp/codex-catalog-file-access')

test('自动读取当前配置实际声明的本地清单，不传回模型说明；移位、不一致及超大的清单可手动处理', async () => {
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(join(root, 'run-'))
  try {
    const configDir = join(dir, 'config'); await mkdir(configDir)
    const config = join(configDir, 'config.toml'), list = join(configDir, 'models.json')
    const configRef = (ref: string) => writeFile(config, `model_catalog_json = ${JSON.stringify(ref)}`)
    const small = JSON.stringify({ models: [{ slug: 'demo', display_name: 'Demo', visibility: 'list', supported_in_api: true, base_instructions: 'irrelevant fixture metadata' }] })
    await writeFile(list, small); await configRef('models.json')
    const loaded = await readSelectedCodexCatalog(config, 'models.json')
    expect(loaded.status).toBe('loaded'); expect(JSON.stringify(loaded)).toContain('demo'); expect(JSON.stringify(loaded)).not.toContain('irrelevant fixture metadata')
    await configRef(list); expect(await readSelectedCodexCatalog(config, list)).toEqual(loaded)
    // A previous renderer selection must not silently switch to a different catalog.
    expect((await readSelectedCodexCatalog(config, 'unused.json')).status).toBe('choose')
    const outside = join(dir, 'external.json'); await writeFile(outside, small); await configRef('../external.json')
    expect((await readSelectedCodexCatalog(config, '../external.json')).status).toBe('choose')
    await configRef('missing.json'); expect((await readSelectedCodexCatalog(config, 'missing.json')).status).toBe('choose')
    await configRef('models.json'); await writeFile(list, Buffer.alloc(CODEX_MODEL_CATALOG_MAX_BYTES + 1))
    expect(await readSelectedCodexCatalog(config, 'models.json')).toMatchObject({ status: 'choose', message: expect.stringContaining('8 MiB') })
  } finally {
    if (dirname(await realpath(dir)) !== await realpath(root) || !basename(dir).startsWith('run-')) throw new Error('Unexpected fixture directory')
    await rm(dir, { recursive: true, force: true })
  }
})
