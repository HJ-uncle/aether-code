import { PROJECT_DATA_DIRECTORY } from './project-storage'

/** Keep IDE-generated files away from application-owned folders such as uploads/. */
export const ATTACHMENTS_DIRECTORY = `${PROJECT_DATA_DIRECTORY}/attachments`

export function isManagedAttachmentPath(path: string): boolean {
  const relative = path.replace(/\\/g, '/')
  return relative.startsWith(`${ATTACHMENTS_DIRECTORY}/`) || relative.startsWith('.aether/attachments/')
}
