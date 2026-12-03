import type { CodexCatalogModel } from './codex-model-catalog'

/** The renderer receives only importable model metadata, never the rest of a companion file. */
export type CodexCatalogLookup =
  | { status: 'loaded'; models: CodexCatalogModel[] }
  | { status: 'choose'; message: string }
