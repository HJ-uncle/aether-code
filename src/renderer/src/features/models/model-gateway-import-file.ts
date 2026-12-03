import { CODEX_MODEL_CATALOG_MAX_BYTES, readCodexModelCatalog, readCodexModelCatalogReference } from '@shared/codex-model-catalog'
import type { CodexCatalogLookup } from '@shared/model-catalog-import'
import { MODEL_GATEWAY_FILE_LIMIT_BYTES } from '@renderer/core/engine/model-gateway-import'

export interface ModelGatewayImportFile {
  fileName: string
  text?: string
  error?: string
  reading?: boolean
  catalog?: CodexCatalogLookup & { name: string }
}

export async function readGatewayImportFile(file: File): Promise<ModelGatewayImportFile> {
  const selected: ModelGatewayImportFile = { fileName: file.name }
  if (file.size > MODEL_GATEWAY_FILE_LIMIT_BYTES) return { ...selected, error: '配置文件不能超过 512 KiB。' }
  try { selected.text = await file.text() } catch { return { ...selected, error: '无法读取配置文件，请重新选择。' } }
  if (!/\.toml$/i.test(file.name) || !selected.text.trim()) return selected
  let ref: string | undefined
  try { ref = readCodexModelCatalogReference(selected.text) }
  catch (cause) { return { ...selected, error: cause instanceof Error ? cause.message : 'config.toml 格式无效。' } }
  if (!ref) return selected
  const name = ref.split(/[\\/]/).pop() || '模型清单'
  try { selected.catalog = { ...await window.aether.modelImport.readCodexCatalog(file, ref), name } }
  catch { selected.catalog = { status: 'choose', name, message: '未能自动读取模型清单，请手动选择。' } }
  return selected
}

/** A user may explicitly pick a catalog outside the config directory. Keep no path grant. */
export async function readPickedModelCatalog(file: File): Promise<NonNullable<ModelGatewayImportFile['catalog']>> {
  const name = file.name
  if (!/\.json$/i.test(name) || file.size > CODEX_MODEL_CATALOG_MAX_BYTES) return { status: 'choose', name, message: '请选择不超过 8 MiB 的 JSON 模型清单。' }
  try { return { status: 'loaded', name, models: readCodexModelCatalog(await file.text()) } }
  catch { return { status: 'choose', name, message: '这份 JSON 不是有效的 Codex 模型清单，请检查后重新选择。' } }
}
